import type { DrawInvoiceFact } from './client.ts';
import { applyDrawCommand, needsSavedConfirmation, type DrawCommand } from './commands.ts';
import { DrawsError, errorMessage, formatLineMarkup, formatMoney, formatRate, taxChoiceText, type DrawBook } from './model.ts';

const offlineKinds = [
  'create_draft', 'remove_draft', 'mark_draw_final', 'set_tax_rate', 'set_line_amount', 'apply_suggestion',
  'apply_percent_complete', 'add_contingency_row', 'remove_contingency_row', 'mark_line_done',
  'set_manual_cost', 'set_cost_override', 'set_markup',
  'bill_remainder', 'set_line_note',
  'finish_line', 'reopen_line',
  'record_customer_draw', 'reverse_customer_draw',
] as const;

export type OfflineDrawCommand = Extract<DrawCommand, { type: typeof offlineKinds[number] }>;
/**
 * The last saved book read, with the read facts that came with it: each issued Draw's invoice and, when the server
 * gives them, the host business day of each owner-item change (`ownerItemDays`). Both are read data, never part of the book.
 */
export type DrawsBase = { book: DrawBook; revision: number; invoices: Record<string, DrawInvoiceFact>; ownerItemDays?: Readonly<Record<string, string>> };
export type QueuedCommand = { requestId: string; command: OfflineDrawCommand; sentBaseRevision: number | null };
export type DrawsSend = { jobId: string; requestId: string; command: OfflineDrawCommand; baseRevision: number };
export type LocalDraws = {
  jobId: string;
  base: DrawsBase;
  queue: readonly QueuedCommand[];
  saveState: 'synced' | 'local' | 'sending' | 'uncertain' | 'conflict' | 'refused';
  /** The competing saved book with the read facts that came with it. */
  conflict: { serverRevision: number; serverBook: DrawBook; serverInvoices: DrawsBase['invoices']; serverOwnerItemDays?: DrawsBase['ownerItemDays'] } | null;
  refusal: { requestId: string; code: string; message: string } | null;
  retryScheduled: boolean;
  sendingAt: number | null;
};

type NewId = () => string;
const newRequestId = () => globalThis.crypto.randomUUID();

export function worksOffline(command: DrawCommand): command is OfflineDrawCommand {
  return offlineKinds.some((kind) => kind === command.type);
}

/** Applies to any separate online operation, including estimate acceptance and unlock. */
export function canRunOnline(record: LocalDraws): boolean {
  return record.queue.length === 0;
}

export function localFromServer(jobId: string, base: DrawsBase): LocalDraws {
  return { jobId, base, queue: [], saveState: 'synced', conflict: null, refusal: null, retryScheduled: false, sendingAt: null };
}

// None of the offline commands uses issue/approval facts. Supply a fixed context so replay is pure.
const previewContext = { actor: { kind: 'person' } as const, now: '', chargeId: '', requestId: '' };

export function shownBook(record: LocalDraws): DrawBook {
  let book = record.base.book;
  for (const { command } of record.queue) {
    // A confirmed transfer changes displayed allocations only after the saved receipt arrives.
    if (needsSavedConfirmation(command)) continue;
    try {
      book = applyDrawCommand(book, command, previewContext);
    } catch (error) {
      if (!(error instanceof DrawsError)) throw error;
      // After rebasing, a command can be invalid. Keep its intent in the queue and stop replay here.
      // In particular, edits after a failed create must never appear on another draft with the same ID.
      break;
    }
  }
  return book;
}

function cellKey(command: OfflineDrawCommand): string | null {
  switch (command.type) {
    case 'set_line_amount':
    case 'apply_percent_complete':
    case 'set_line_note':
      return JSON.stringify([command.type, command.drawId, command.lineId]);
    case 'mark_draw_final':
    case 'set_tax_rate':
      return JSON.stringify([command.type, command.drawId]);
    case 'mark_line_done':
    case 'set_manual_cost':
    case 'set_cost_override':
    case 'set_markup':
      return JSON.stringify([command.type, command.lineId]);
    default:
      return null;
  }
}

type EnqueueResult = { ok: true; record: LocalDraws }
  | { ok: false; record: LocalDraws; code: string; message: string };

export function enqueue(record: LocalDraws, command: DrawCommand, newId: NewId = newRequestId): EnqueueResult {
  if (!worksOffline(command)) {
    return { ok: false, record, code: 'online_only', message: 'This action needs a connection and no unsent Draws edits.' };
  }
  if (needsSavedConfirmation(command) && !canRunOnline(record)) {
    return { ok: false, record, code: 'draws_edits_unsent', message: 'Send or resolve the Draws edits on this device first.' };
  }
  const last = record.queue.at(-1);
  const cell = cellKey(command);
  const replacesLast = cell !== null && last?.sentBaseRevision === null && cellKey(last.command) === cell;
  const queue = replacesLast ? record.queue.slice(0, -1) : record.queue;
  try {
    applyDrawCommand(shownBook(record), command, {
      ...previewContext, baseRevision: record.base.revision, lineTransferOwner: true,
    });
    // Coalescing must leave the same edit valid on the book without the prior value.
    if (replacesLast) applyDrawCommand(shownBook({ ...record, queue }), command, previewContext);
  } catch (error) {
    if (!(error instanceof DrawsError)) throw error;
    return { ok: false, record, code: error.code, message: errorMessage(error) };
  }
  const edit = { requestId: newId(), command: structuredClone(command), sentBaseRevision: null };
  return { ok: true, record: { ...record, queue: [...queue, edit], saveState: record.saveState === 'synced' ? 'local' : record.saveState } };
}

export function nextSend(record: LocalDraws): DrawsSend | null {
  const first = record.queue[0];
  if (!first || (record.saveState !== 'local' && record.saveState !== 'uncertain')) return null;
  return { jobId: record.jobId, requestId: first.requestId, command: first.command, baseRevision: first.sentBaseRevision ?? record.base.revision };
}

export function markSending(record: LocalDraws, now: number = Date.now()): LocalDraws {
  const request = nextSend(record);
  if (!request) return record;
  const [first, ...rest] = record.queue;
  return { ...record, queue: [{ ...first!, sentBaseRevision: request.baseRevision }, ...rest], saveState: 'sending', retryScheduled: false, sendingAt: now };
}

function isSending(record: LocalDraws, requestId: string): boolean {
  return record.saveState === 'sending' && record.queue[0]?.requestId === requestId;
}

/** A write answer carries the book and revision alone, so the read facts last confirmed stay with the new base. */
export function applyAccepted(record: LocalDraws, requestId: string, accepted: Pick<DrawsBase, 'book' | 'revision'>): LocalDraws {
  if (!isSending(record, requestId) || accepted.book.jobId !== record.jobId || accepted.revision <= record.base.revision) return record;
  const queue = record.queue.slice(1);
  const base = { ...record.base, book: accepted.book, revision: accepted.revision };
  return { ...localFromServer(record.jobId, base), queue, saveState: queue.length ? 'local' : 'synced' };
}

/** Stop immediately on stale, even when the read of the saved copy has to wait for reconnection. */
export function applyStale(record: LocalDraws, requestId: string, server: DrawsBase | null = null): LocalDraws {
  if (!isSending(record, requestId)) return record;
  const waiting: LocalDraws = { ...record, saveState: 'conflict', retryScheduled: false, sendingAt: null };
  return server ? adoptNewerServer(waiting, server) : waiting;
}

export function applyRefused(record: LocalDraws, requestId: string, refusal: { code: string; message: string }): LocalDraws {
  if (!isSending(record, requestId)) return record;
  return { ...record, saveState: 'refused', refusal: { requestId, ...refusal }, retryScheduled: false, sendingAt: null };
}

export function applyUnknown(record: LocalDraws, requestId: string, retryScheduled: boolean): LocalDraws {
  if (!isSending(record, requestId)) return record;
  return { ...record, saveState: 'uncertain', retryScheduled, sendingAt: null };
}

export function adoptNewerServer(record: LocalDraws, server: DrawsBase): LocalDraws {
  if (server.book.jobId !== record.jobId) return record;
  if (server.revision === record.base.revision) {
    if (canRunOnline(record)) return { ...record, base: server };
    // Billing can void or finish an invoice without advancing Draws. The invoice facts belong to the
    // same base book, so refresh them without changing that book, the queue, or its send state.
    if (JSON.stringify(server.invoices) === JSON.stringify(record.base.invoices)
      && JSON.stringify(server.ownerItemDays) === JSON.stringify(record.base.ownerItemDays)) return record;
    return { ...record, base: { ...record.base, invoices: server.invoices, ownerItemDays: server.ownerItemDays } };
  }
  if (server.revision <= (record.conflict?.serverRevision ?? record.base.revision)) return record;
  // A newer read alone cannot tell whether the in-flight request was one of the writes.
  if (record.saveState === 'sending' || record.saveState === 'uncertain') return record;
  if (canRunOnline(record)) return localFromServer(record.jobId, server);
  return {
    ...record, saveState: 'conflict', refusal: null, retryScheduled: false, sendingAt: null,
    conflict: { serverRevision: server.revision, serverBook: server.book, serverInvoices: server.invoices, serverOwnerItemDays: server.ownerItemDays },
  };
}

function conflictBase(record: LocalDraws): DrawsBase | null {
  const conflict = record.conflict;
  // The days read with the competing book. A server or device copy that predates them keeps the days already read:
  // a change's host day never changes, and a change first seen in the newer book has none until the next read.
  return conflict && { book: conflict.serverBook, revision: conflict.serverRevision, invoices: conflict.serverInvoices,
    ownerItemDays: conflict.serverOwnerItemDays ?? record.base.ownerItemDays };
}

export function keepDeviceEdits(record: LocalDraws, newId: NewId = newRequestId): LocalDraws {
  const base = conflictBase(record);
  if (record.saveState !== 'conflict' || !base) return record;
  const first = record.queue[0];
  if (first?.command.type === 'record_customer_draw' || first?.command.type === 'reverse_customer_draw') {
    const code = 'customer_draw_confirmation_stale';
    return { ...localFromServer(record.jobId, base), queue: record.queue, saveState: 'refused',
      refusal: { requestId: first.requestId, code, message: errorMessage(new DrawsError(code)) } };
  }
  const queue = record.queue.map(({ command }) => ({ command, requestId: newId(), sentBaseRevision: null }));
  return { ...localFromServer(record.jobId, base), queue, saveState: 'local' };
}

export function useSavedCopy(record: LocalDraws): LocalDraws {
  if (record.saveState === 'refused') return localFromServer(record.jobId, record.base);
  const base = conflictBase(record);
  return record.saveState === 'conflict' && base ? localFromServer(record.jobId, base) : record;
}

/** Drop the refused head. A later command for a failed local create belongs to that discarded draft. */
export function dropEdit(record: LocalDraws, requestId: string): LocalDraws {
  const [head, ...tail] = record.queue;
  if (record.saveState !== 'refused' || head?.requestId !== requestId) return record;
  const command = head.command;
  const queue = command.type === 'create_draft'
    ? tail.filter(({ command: edit }) => !('drawId' in edit) || edit.drawId !== command.drawId)
    : tail;
  return { ...localFromServer(record.jobId, record.base), queue, saveState: queue.length ? 'local' : 'synced' };
}

export function recoverAfterReload(record: LocalDraws): LocalDraws {
  if (record.saveState === 'sending') return { ...record, saveState: 'uncertain', retryScheduled: false, sendingAt: null };
  return record.retryScheduled ? { ...record, retryScheduled: false } : record;
}

/** A live tab owns its send until the driver-provided lease expires. */
export function recoverStaleSending(record: LocalDraws, now: number, leaseMs: number): LocalDraws {
  if (record.saveState !== 'sending') return record;
  if (leaseMs > 0 && record.sendingAt !== null && now - record.sendingAt < leaseMs) return record;
  return recoverAfterReload(record);
}

function paired<T>(device: readonly T[], saved: readonly T[], key: (value: T) => string): [T | undefined, T | undefined][] {
  const onDevice = new Map(device.map((value) => [key(value), value]));
  const onServer = new Map(saved.map((value) => [key(value), value]));
  return [...new Set([...onDevice.keys(), ...onServer.keys()])].map((id) => [onDevice.get(id), onServer.get(id)]);
}

export function drawsDifferences(device: DrawBook, saved: DrawBook): string[] {
  const differences: string[] = [];
  function compare(label: string, onDevice: string, onServer: string) {
    if (onDevice !== onServer) differences.push(`${label} ${onDevice} on this device, ${onServer} saved`);
  }
  function comparePresence(label: string, onDevice: unknown, onServer: unknown) {
    if (!onDevice || !onServer) differences.push(`${label}: only ${onDevice ? 'on this device' : 'in the saved copy'}`);
    else if (JSON.stringify(onDevice) !== JSON.stringify(onServer)) differences.push(`${label}: differs from the saved copy`);
  }
  compare('Contingency funding:', formatMoney(device.contingency.fundedCents), formatMoney(saved.contingency.fundedCents));
  for (const [local, server] of paired(device.customerDraws ?? [], saved.customerDraws ?? [], (entry) => entry.customerDrawId)) {
    comparePresence(`Customer draw · ${(server ?? local)!.description}`, local, server);
  }
  for (const [left, right] of paired(device.lines, saved.lines, (line) => line.lineId)) {
    const label = right?.label ?? left!.label;
    if (!left || !right) {
      comparePresence(label, left, right);
      continue;
    }
    compare(`${label}: Name`, left.label, right.label);
    compare(`${label}: Approved`, formatMoney(left.approvedCents), formatMoney(right.approvedCents));
    compare(`${label}: Manual cost`, formatMoney(left.manualCostCents), formatMoney(right.manualCostCents));
    compare(`${label}: Cost override`, formatMoney(left.overrideCostCents), formatMoney(right.overrideCostCents));
    compare(`${label}: Markup`, formatLineMarkup(left), formatLineMarkup(right));
    compare(`${label}:`, left.done ? 'Done' : 'Open', right.done ? 'Done' : 'Open');
  }
  const lines = new Map([...device.lines, ...saved.lines].map((line) => [line.lineId, line.label]));
  for (const order of [...device.changeOrders ?? [], ...saved.changeOrders ?? []]) {
    if (!lines.has(order.changeOrderId)) lines.set(order.changeOrderId, order.description);
  }
  for (const [left, right] of paired(device.draws, saved.draws, (draw) => draw.drawId)) {
    const label = `Draft ${(right ?? left!).drawId}`;
    if (!left || !right) {
      comparePresence(label, left, right);
      continue;
    }
    compare(`${label}:`, left.status === 'issued' ? 'Issued' : 'Draft', right.status === 'issued' ? 'Issued' : 'Draft');
    compare(`${label}:`, left.final ? 'Final' : 'Progress', right.final ? 'Final' : 'Progress');
    // Formerly queued per-Draw rates are still addressable, but never affect a total.
    for (const [localEntry, savedEntry] of paired(left.entries, right.entries, (entry) => entry.lineId)) {
      const line = (savedEntry ?? localEntry!).lineId;
      const name = `${label} · ${lines.get(line) ?? line}:`;
      compare(`${name} This Draw`, formatMoney(localEntry?.currentCents ?? null), formatMoney(savedEntry?.currentCents ?? null));
      compare(`${name} Percent complete`, formatRate(localEntry?.percentCompleteBps ?? null), formatRate(savedEntry?.percentCompleteBps ?? null));
      compare(`${name} Note`, localEntry?.note ? JSON.stringify(localEntry.note) : '—', savedEntry?.note ? JSON.stringify(savedEntry.note) : '—');
    }
    for (const [localRow, savedRow] of paired(left.contingencyRows, right.contingencyRows, (row) => row.rowId)) {
      const name = `${label} · Contingency · ${(savedRow ?? localRow!).description}`;
      if (localRow && savedRow && localRow.taxable !== savedRow.taxable) {
        compare(`${name}: Tax`, taxChoiceText(localRow.taxable), taxChoiceText(savedRow.taxable));
      }
      if (localRow && savedRow && localRow.amountCents !== savedRow.amountCents) {
        compare(`${name}:`, formatMoney(localRow.amountCents), formatMoney(savedRow.amountCents));
      } else comparePresence(name, localRow, savedRow);
    }
  }
  for (const [left, right] of paired(device.bills, saved.bills, (bill) => bill.billId)) {
    const bill = right ?? left!;
    comparePresence(`Vendor bill ${bill.vendorLabel} ${bill.billNumber}`, left, right);
  }
  for (const [left, right] of paired(device.changeOrders ?? [], saved.changeOrders ?? [], (order) => order.changeOrderId)) {
    comparePresence(`Change order · ${(right ?? left!).description}`, left, right);
  }
  return differences;
}

export function drawsSaveText(record: LocalDraws): string {
  switch (record.saveState) {
    case 'synced': return `Saved, revision ${record.base.revision}.`;
    case 'local': return `${record.queue.length} ${record.queue.length === 1 ? 'change is' : 'changes are'} on this device and not sent yet.`;
    case 'sending': return 'Sending…';
    case 'uncertain': return record.retryScheduled
      ? 'The last save was not confirmed. Your edits are on this device. It will check the server again shortly, or use Check now.'
      : 'The last save was not confirmed. Your edits are on this device. Reconnect to check whether it saved.';
    case 'conflict': return record.conflict
      ? `Revision ${record.conflict.serverRevision} was saved elsewhere while this device had unsent edits.`
      : 'A revision was saved elsewhere. Reconnect to see the saved copy.';
    case 'refused': return `The server refused this edit: ${record.refusal?.message ?? 'no reason given'}`;
  }
}
