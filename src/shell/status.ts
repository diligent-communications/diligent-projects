/**
 * The status footer's store. Each area publishes one item for the record it has open (the job's estimate, the
 * schedule, the Draw book, an invoice draft, Billing settings) while that record's screen is open, and takes it away
 * when the screen closes. The footer reads them. A choice the person must make stays in the page; the item only
 * points at it.
 */
import { useLayoutEffect, useSyncExternalStore } from 'react';
import { draftStatusText, screenStatusText, showLocalApiRetry, type LocalRecord } from '../jobs/revision.ts';
import type { LocalSchedule } from '../schedule/offline-draft.ts';
import { drawsSaveText, type LocalDraws } from '../draws/offline-draft.ts';
import type { HostedRuntimeStatus } from '../ui/hosted-session.ts';

export type StatusTone = 'ok' | 'busy' | 'attention';

export type StatusItem = {
  key: string;
  /** The record: Estimate, Schedule. */
  name: string;
  /** A word or two after the name: Saved, Saving, Not saved, Two versions. */
  short: string;
  /** The full line, shown when the item is opened. */
  detail: string;
  tone: StatusTone;
  /** The action the full line already offered, such as trying the local API again. */
  action?: { label: string; run: () => void };
  /** Machine-readable state for checks and agents, as the old status lines carried it. */
  state: string;
  /** The current Schedule confirmation's settled request, present briefly in the existing Saved slot. */
  scheduleReceiptId?: string;
};

const order = ['hosted-session', 'estimate', 'schedule', 'draws', 'invoice', 'billing-settings'];
const items = new Map<string, StatusItem>();
const pendingSheetEdits = new Map<string, number>();
let snapshot: StatusItem[] = [];
const listeners = new Set<() => void>();

function visibleStatus(item: StatusItem): StatusItem {
  if (!pendingSheetEdits.has(item.key) || item.short.endsWith('Not saved')) return item;
  const detail = 'A sheet edit has not been committed yet.';
  return {
    ...item,
    short: 'Not saved',
    detail: item.tone === 'ok' ? detail : `${detail} ${item.detail}`,
    state: 'unsaved',
    tone: 'attention',
    scheduleReceiptId: undefined,
  };
}

function publish() {
  snapshot = [...items.values()].map(visibleStatus).sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
  for (const listener of listeners) listener();
}

function rank(key: string) {
  const at = order.indexOf(key);
  return at < 0 ? order.length : at;
}

export function setStatusItem(item: StatusItem) {
  const before = items.get(item.key);
  if (before && before.short === item.short && before.detail === item.detail && before.tone === item.tone && before.state === item.state && before.action?.label === item.action?.label && before.name === item.name && before.scheduleReceiptId === item.scheduleReceiptId) {
    // Same words: keep the new action's closure without waking the footer.
    items.set(item.key, item);
    snapshot = snapshot.map((one) => (one.key === item.key ? visibleStatus(item) : one));
    return;
  }
  items.set(item.key, item);
  publish();
}

export function removeStatusItem(key: string) {
  if (!items.delete(key)) return;
  publish();
}

export function statusItems(): StatusItem[] {
  return snapshot;
}

export function subscribeStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useStatusItems(): StatusItem[] {
  return useSyncExternalStore(subscribeStatus, statusItems, statusItems);
}

/** On a phone, saved statuses give their space to attention statuses. */
export function phoneFooterItems(items: readonly StatusItem[]) {
  const attention = items.filter((item) => item.tone !== 'ok');
  const saved = items.filter((item) => item.tone === 'ok');
  const shown = attention.slice(0, 2);
  const remaining = attention.slice(2);
  return {
    visible: attention.length ? shown : saved.slice(0, 1),
    overflow: [...remaining, ...saved.slice(attention.length ? 0 : 1)],
    hiddenAttention: remaining.length,
  };
}

/** Publish pending text against the sheet's existing footer item until the editor settles or closes. */
export function trackPendingSheetEdit(key: string): () => void {
  const count = pendingSheetEdits.get(key) ?? 0;
  pendingSheetEdits.set(key, count + 1);
  if (count === 0 && items.has(key)) publish();
  return () => {
    const remaining = (pendingSheetEdits.get(key) ?? 1) - 1;
    if (remaining > 0) {
      pendingSheetEdits.set(key, remaining);
    } else {
      pendingSheetEdits.delete(key);
      if (items.has(key)) publish();
    }
  };
}

export function usePendingSheetEdit(key: string | undefined, pending: boolean) {
  useLayoutEffect(() => {
    if (key && pending) return trackPendingSheetEdit(key);
  }, [key, pending]);
}

export function hasPendingSheetEdit(key: string) {
  return pendingSheetEdits.has(key);
}

/** Shell status footer item when a hosted Cloudflare Access session needs sign-in, is refused, or mismatched. */
export function hostedSessionStatus(
  runtime: HostedRuntimeStatus,
  actions: { reenter: () => void; recheck: () => void },
): StatusItem | null {
  if (runtime.kind === 'active') return null;
  if (runtime.kind === 'auth_required') {
    return {
      key: 'hosted-session',
      name: 'Session',
      short: 'Sign in needed',
      detail: `${runtime.message} Your device drafts stay on this device.`,
      tone: 'attention',
      state: 'auth_required',
      action: { label: 'Sign in with Cloudflare Access', run: actions.reenter },
    };
  }
  if (runtime.kind === 'workspace_mismatch') {
    return {
      key: 'hosted-session',
      name: 'Session',
      short: 'Different workspace',
      detail: runtime.message,
      tone: 'attention',
      state: 'workspace_mismatch',
      action: { label: 'Check session', run: actions.recheck },
    };
  }
  return {
    key: 'hosted-session',
    name: 'Session',
    short: 'Access refused',
    detail: `${runtime.message} Your device drafts stay on this device.`,
    tone: 'attention',
    state: 'forbidden',
    action: { label: 'Check session', run: actions.recheck },
  };
}

/** The job record's item: its estimate, or the job's details before there is one. */
export function estimateStatus(
  record: LocalRecord,
  unsavedEdit: boolean,
  onEstimateScreen: boolean,
  retry?: () => void,
  jobPage = false,
  hostedAuthAction?: StatusItem['action'],
  awaitingConnection = false,
): StatusItem {
  const detail = `${draftStatusText(record)}. ${screenStatusText(record, unsavedEdit, onEstimateScreen)}`;
  const state = unsavedEdit ? 'unsaved' : record.saveState;
  const base = { key: 'estimate', name: !jobPage && record.snapshot.draft ? 'Estimate' : 'Job', detail, state };
  const action = retry && showLocalApiRetry(record) ? { label: 'Try the local API again', run: retry } : undefined;
  if (unsavedEdit || record.browserSaveError) return { ...base, short: 'Not saved', tone: 'attention', action };
  if (record.saveState === 'damaged') return { ...base, short: 'Store unreadable', tone: 'attention', action };
  if (record.conflict || record.tabNotice) return { ...base, short: 'Two versions', tone: 'attention', action };
  if (record.saveState === 'offline' && record.syncError === 'auth_required') {
    return { ...base, short: 'Sign in needed', tone: 'attention', action: hostedAuthAction ?? action };
  }
  if (record.saveState === 'offline' && record.syncError === 'forbidden') {
    return { ...base, short: 'Access refused', tone: 'attention', action };
  }
  if (hostedAuthAction && (record.saveState === 'offline' || record.saveState === 'local' || record.pending || record.baseRevision == null)) {
    return {
      ...base,
      short: 'Sign in needed',
      detail: `${draftStatusText(record)}. Saved in this browser. Sign in with Cloudflare Access to sync your changes.`,
      tone: 'attention',
      action: hostedAuthAction,
    };
  }
  // A draft already on this device, with no connection to send it over, is not being saved anywhere right now.
  if (awaitingConnection && record.stored && record.syncError !== 'rejected' && (record.saveState === 'local' || record.saveState === 'offline' || record.pending)) {
    return {
      ...base,
      short: 'Waiting to send',
      detail: `${draftStatusText(record)}. Saved in this browser. Waiting for a connection to sync your changes.`,
      tone: 'attention',
      action,
    };
  }
  if (record.saveState === 'offline') return { ...base, short: 'Waiting to send', tone: 'attention', action };
  if (!record.stored || record.saveState === 'local' || record.pending) return { ...base, short: 'Saving', tone: 'busy', action };
  return { ...base, short: 'Saved', tone: 'ok', action };
}

/** The schedule's item, from its device record and the words its screen used to show under the toolbar. */
export function scheduleStatus(
  record: LocalSchedule,
  detail: string,
  checkNow?: () => void,
  cellRefusal = '',
  hostedAuthAction?: StatusItem['action'],
  receiptId?: string,
): StatusItem {
  const base = { key: 'schedule', name: 'Schedule', detail, state: record.saveState };
  if (cellRefusal) return { ...base, detail: `${cellRefusal} ${detail}`, state: 'unsaved', short: 'Not saved', tone: 'attention' };
  if (hostedAuthAction && (record.saveState === 'local' || record.saveState === 'uncertain')) {
    return { ...base, short: 'Sign in needed', tone: 'attention', action: hostedAuthAction };
  }
  const status = deviceStatus(base, record.saveState, checkNow);
  return receiptId && status.state === 'synced' ? { ...status, scheduleReceiptId: receiptId } : status;
}

function deviceStatus(base: Pick<StatusItem, 'key' | 'name' | 'detail' | 'state'>, state: LocalSchedule['saveState'], checkNow?: () => void): StatusItem {
  switch (state) {
    case 'synced': return { ...base, short: 'Saved', tone: 'ok' };
    case 'local': return { ...base, short: 'Not sent', tone: 'busy' };
    case 'sending': return { ...base, short: 'Sending', tone: 'busy', action: checkNow ? { label: 'Check now', run: checkNow } : undefined };
    case 'uncertain': return { ...base, short: 'Not confirmed', tone: 'attention', action: checkNow ? { label: 'Check now', run: checkNow } : undefined };
    case 'conflict': return { ...base, short: 'Two versions', tone: 'attention' };
    case 'refused': return { ...base, short: 'Refused', tone: 'attention' };
  }
}

export function drawsDeviceStatus(
  record: LocalDraws,
  checkNow: () => void,
  persistFailed: boolean,
  hostedAuthAction?: StatusItem['action'],
): StatusItem {
  const count = record.queue.length;
  const saveText = hostedAuthAction && (record.saveState === 'local' || record.saveState === 'uncertain' || (record.saveState === 'conflict' && !record.conflict))
    ? 'Your Cloudflare Access session ended. Your edits are kept on this device and paused until you sign in.'
    : drawsSaveText(record);
  const queueDetail = count > 0 && record.saveState !== 'local'
    ? ` ${count} ${count === 1 ? 'edit is' : 'edits are'} waiting on this device.`
    : '';
  const warning = persistFailed && count > 0 ? ' Keep this page open. This device could not store the latest edits.' : '';
  const base = { key: 'draws', name: 'Draws', detail: saveText + queueDetail + warning, state: record.saveState };
  if (hostedAuthAction && (record.saveState === 'local' || record.saveState === 'uncertain' || (record.saveState === 'conflict' && !record.conflict))) {
    return { ...base, short: 'Sign in needed', tone: 'attention', action: hostedAuthAction };
  }
  const status = deviceStatus(base, record.saveState, checkNow);
  return record.saveState === 'local' || (record.saveState === 'conflict' && !record.conflict)
    ? { ...status, action: { label: 'Check now', run: checkNow } }
    : status;
}

/** The Draw book's item combines its device queue, writer and unsubmitted add rows. */
export function drawsStatus({ sending, error, pendingAdd, device, reload, reloadLabel = 'Reload Draws' }: {
  sending: number;
  error: string | null;
  pendingAdd?: boolean;
  device?: StatusItem;
  reload?: () => void;
  reloadLabel?: string;
}): StatusItem {
  const base = { key: 'draws', name: 'Draws' };
  const action = reload ? { label: reloadLabel, run: reload } : device?.action;
  const deviceDetail = device && device.state !== 'synced' ? device.detail : null;
  if (pendingAdd || error) {
    const detail = [error ?? 'An add row has not been added yet.', deviceDetail].filter(Boolean).join(' ');
    if (!pendingAdd && deviceDetail && device) return { ...device, detail, action };
    return { ...base, short: 'Not saved', detail, tone: 'attention', state: error ? 'failed' : 'unsaved', action };
  }
  if (device && (device.state !== 'synced' || sending === 0)) return device;
  if (sending > 0) return { ...base, short: 'Saving', detail: sending === 1 ? 'One change is being saved.' : `${sending} changes are being saved.`, tone: 'busy', state: 'sending' };
  return { ...base, short: 'Saved', detail: 'Every change to these Draws is saved.', tone: 'ok', state: 'saved' };
}

/** An open invoice draft's item: edits still out, an edit that failed, or text typed and not left yet. */
export function invoiceDraftStatus({ sending, problem, unsaved, revision }: { sending: number; problem: string | null; unsaved: readonly string[]; revision?: number }): StatusItem {
  const base = { key: 'invoice', name: 'Invoice draft' };
  if (problem) return { ...base, short: 'Not saved', detail: problem, tone: 'attention', state: 'failed' };
  if (sending > 0) return { ...base, short: 'Saving', detail: 'An edit to this draft is being saved.', tone: 'busy', state: 'sending' };
  if (unsaved.length > 0) return { ...base, short: 'Not saved', detail: `Not saved yet: ${unsaved.join(', ')}.`, tone: 'attention', state: 'unsaved' };
  return { ...base, short: 'Saved', detail: revision != null ? `Saved, revision ${revision}.` : 'Saved.', tone: 'ok', state: 'saved' };
}

/*
 * Counts beside a job's tabs, published by the screen that knows them: Schedule's tasks still to confirm. A count
 * is known once that screen has read its record in this session.
 */
let counts: Readonly<Record<string, number>> = {};
const countListeners = new Set<() => void>();
const countMotion = new Map<string, { from: number }>();

export function setTabCount(key: string, count: number | null, motionFrom?: number) {
  if (count === null ? !(key in counts) : counts[key] === count) return;
  const next = { ...counts };
  if (motionFrom !== undefined && counts[key] === motionFrom) countMotion.set(key, { from: motionFrom });
  else countMotion.delete(key);
  if (count === null) delete next[key];
  else next[key] = count;
  counts = next;
  for (const listener of countListeners) listener();
}

export function tabCountMotion(key: string) {
  return countMotion.get(key);
}

export function clearTabCountMotion(key: string, expected?: { from: number }) {
  if (expected && countMotion.get(key) !== expected) return;
  if (!countMotion.delete(key)) return;
  counts = { ...counts };
  for (const listener of countListeners) listener();
}

export function tabCounts(): Readonly<Record<string, number>> {
  return counts;
}

export function useTabCounts(): Readonly<Record<string, number>> {
  return useSyncExternalStore((listener) => {
    countListeners.add(listener);
    return () => countListeners.delete(listener);
  }, tabCounts, tabCounts);
}
