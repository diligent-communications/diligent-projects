/**
 * Carry a job's submitted Draw history into a new Draw book (`draws.check_history` and `draws.import_history`).
 *
 * Pure: the caller supplies the book built from the job's saved estimate (no Draws), what is stored for each filed
 * original, and the writer and clock. Every figure that was billed comes from the declared history, never from a
 * recalculation: approved line amounts, each Draw's rows, subtotal and tax. The whole history is checked before a book
 * is returned, so a refusal leaves nothing to save.
 *
 * What it builds: each submitted Draw as an issued Draw with no invoice and no Projects paper, holding its filed
 * original by SHA-256; each earlier submitted version as a prior issue with its own original; approved change orders
 * with their source numbers and approvals; an optional saved draft; and one `accepted` lock event marked `transferred`
 * at the transfer time, with no acceptance date and no accepted packet. Signing, invoices, payments and waivers are not
 * created.
 *
 * Gross-only evidence: when the source records hold a submitted revision's gross but not its file or its tax split, the
 * history says so explicitly. An original is then `{ unavailable: true, sourceRevision, evidence }` (no file is kept,
 * shown or made in its place), and a Draw's `subtotalCents` and `taxCents` are both `null` (missing, never zero). The
 * gross is still checked row by row and line by line against the approvals exactly as for a fully filed Draw. Such a
 * Draw keeps no present-day tax facts: its rate is the source's or null, and its rows' tax choices are left unknown.
 *
 * Unsettled history: change-order cents the source billed inside estimate line rows are declared row by row with their
 * source basis (`billedOnLines`) and move that much billing limit from the order to the line, so each cent is counted
 * once and the submitted rows stay whole. Lines the source closed are carried finished with no release to Contingency.
 * Archived contract and Contingency figures are kept as sourced history only, never as a pool or a balance. A saved
 * draft is kept exactly, with any amount past a limit listed as held, and `transfer.carriedDraftId` explicitly records
 * that carried draft ID (or `null` when no working draft was carried) so the carried-draft preservation guard protects
 * only the named carried draft. Any of these, a missing original or an unstated tax fact sets the book's billing hold:
 * no Draw issues and no invoice is issued for the job, with no release yet.
 */
import { heldHistoryView } from './sheet-figures.ts';
import { addContingencyRow, assertBookComputable, contingencyLedger, createDraft, entryCents, findDraw, issueBlockers, lineCeilingCents, priorBilledCents, setLineAmount, setLineNote } from './engine.ts';
import {
  changeOrdersCategoryId, checkedAdd, checkedSum, DrawsError, isBillingHeld, isBps, isDrawsId, isFiledOriginal, isWholeCents, maxBillDocumentBytes,
  maxCostCodeLength, maxLineNoteLength,
  type Actor, type ArchivedFigure, type CarriedApproval, type CarriedOrderUse, type CarriedOriginal, type ChangeOrder, type ContingencyRow, type Draw, type DrawBook, type DrawLine,
  type DrawPacketSnapshot, type HistoryTransfer, type PriorIssue,
} from './model.ts';
import { buildDrawPacket, canonicalJson, packetDigest, sha256Hex } from './packet.ts';

/** What is stored for a filed original: its size, `null` when nothing is stored, or `damaged` when the bytes do not match. */
export type StoredOriginal = number | null | 'damaged';

export type HistoryContext = {
  jobId: string;
  /** The job's saved estimate revision, which becomes the billing basis. */
  estimateRevision: number;
  /** The book `estimate.accept` would build from that revision, without Draws. Its approved cents are the rebuild's own. */
  base: DrawBook;
  requestId: string;
  at: string;
  actor: Actor;
  /** Today as `YYYY-MM-DD`; no carried date may be later. */
  today: string;
  stored: (sha256: string) => StoredOriginal;
  chargeIdFor: (drawId: string) => string;
};

export type HistorySummary = ReturnType<typeof summarize>;

const historySchema = 'draws-history/v1';

/** The fingerprint a reviewer approves: the job, its estimate revision and the declared history, exactly. */
export function historyDigest(jobId: string, estimateRevision: number, history: unknown): string {
  return sha256Hex(canonicalJson({ schema: historySchema, jobId, estimateRevision, history }));
}

/** A Draw carried from earlier records: issued, with a filed original and no invoice or Projects paper. */
export function isTransferredDraw(draw: Pick<Draw, 'issue'>): boolean {
  return draw.issue?.original !== undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Input shape

type Fields = Record<string, unknown>;

function invalid(field: string, reason: string): never {
  throw new DrawsError('invalid_input', { field, reason });
}

function object(value: unknown, field: string, allowed: readonly string[], required: readonly string[] = allowed): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field, 'must be an object');
  const record = value as Fields;
  for (const key of Object.keys(record)) if (!allowed.includes(key)) invalid(`${field}.${key}`, 'is not a field of this object');
  for (const key of required) if (record[key] === undefined) invalid(`${field}.${key}`, 'is required');
  return record;
}

function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) invalid(field, 'must be a list');
  return value;
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) invalid(field, `must be text of 1 to ${max} characters`);
  return value.trim();
}

function id(value: unknown, field: string): string {
  if (!isDrawsId(value)) invalid(field, 'must be an ID');
  return value;
}

/** Whole, non-negative cents. A negative amount is a credit, which the transfer does not carry. */
function cents(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value < 0) {
    throw new DrawsError('history_unsupported', { field, reason: 'negative_amount' });
  }
  if (!isWholeCents(value)) throw new DrawsError('money_not_whole_cents', { field });
  return value;
}

function taxChoice(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') invalid(field, 'choose true (Taxable) or false (Not taxable)');
  return value;
}

/** A carried tax choice: true or false as the source states it, or null when it does not (kept unknown, never guessed). */
function carriedTaxChoice(value: unknown, field: string): boolean | null {
  return value === null ? null : taxChoice(value, field);
}

/** Whole basis points, or null when the source does not state the rate. */
function carriedRate(value: unknown, field: string): number | null {
  if (value === null) return null;
  if (!isBps(value, 10000)) invalid(field, 'must be whole basis points from 0 to 10000, or null when the source does not state it');
  return value;
}

function costCode(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > maxCostCodeLength) throw new DrawsError('cost_code_invalid', { field });
  return value.trim() || null;
}

function day(value: unknown, field: string, today: string): string {
  const parsed = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00.000Z`) : Number.NaN;
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) throw new DrawsError('history_date', { field });
  if ((value as string) > today) throw new DrawsError('history_date', { field, reason: 'future' });
  return value as string;
}

const originalFields = ['fileName', 'mediaType', 'byteLength', 'sha256', 'sourceRevision'] as const;
const unavailableFields = ['unavailable', 'sourceRevision', 'evidence'] as const;

function original(value: unknown, field: string, context: HistoryContext, drawNumber: number): CarriedOriginal {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'unavailable' in value) {
    // The source names the submitted revision but holds no file for it: say so, and keep nothing in its place.
    const given = object(value, field, unavailableFields);
    if (given.unavailable !== true) invalid(`${field}.unavailable`, 'must be true, or leave it out and give the filed original');
    return { unavailable: true, sourceRevision: text(given.sourceRevision, `${field}.sourceRevision`, 200), evidence: text(given.evidence, `${field}.evidence`, 300) };
  }
  const given = object(value, field, originalFields, ['fileName', 'mediaType', 'byteLength', 'sha256']);
  const fileName = text(given.fileName, `${field}.fileName`, 255);
  const mediaType = text(given.mediaType, `${field}.mediaType`, 120);
  if (!Number.isSafeInteger(given.byteLength) || (given.byteLength as number) < 1 || (given.byteLength as number) > maxBillDocumentBytes) {
    throw new DrawsError('history_original', { field: `${field}.byteLength`, drawNumber, reason: 'size' });
  }
  if (typeof given.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(given.sha256)) throw new DrawsError('document_digest_invalid', { field: `${field}.sha256` });
  const byteLength = given.byteLength as number;
  const sha256 = given.sha256;
  const stored = context.stored(sha256);
  if (stored === null) throw new DrawsError('history_original', { field, drawNumber, sha256, reason: 'missing' });
  if (stored === 'damaged') throw new DrawsError('history_original', { field, drawNumber, sha256, reason: 'damaged' });
  if (stored !== byteLength) throw new DrawsError('history_original', { field, drawNumber, sha256, reason: 'size', byteLength: stored });
  return {
    fileName, mediaType, byteLength, sha256,
    ...(given.sourceRevision === undefined ? {} : { sourceRevision: text(given.sourceRevision, `${field}.sourceRevision`, 200) }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Parsed history

type HistoryEntry = { lineId: string; currentCents: number; note?: string };
type HistoryDraw = {
  drawId: string; drawNumber: number; submittedOn: string; submittedAt: string | null; original: CarriedOriginal;
  entries: HistoryEntry[]; contingencyRows: ContingencyRow[];
  /** Both null when the source states the gross but not its split; never one without the other. */
  customerChargeCents: number; subtotalCents: number | null; taxCents: number | null; taxRateBps: number | null;
  approvedThen: Map<string, number> | null; changeOrderIdsThen: Set<string>; contingencyFundedThen: number | null;
  earlierVersions: { submittedOn: string; original: CarriedOriginal; customerChargeCents: number | null }[];
};

const historyFields = ['taxBasis', 'taxRateBps', 'sourceAcceptedOn', 'contingencyFundedCents', 'lines', 'changeOrders', 'draws', 'draft', 'archivedFigures'] as const;
const changeOrderFields = ['changeOrderId', 'number', 'description', 'amountCents', 'taxable', 'approvedBy', 'approvedOn', 'attributedLineId', 'costCode', 'approval', 'billedOnLines'] as const;
const drawFields = ['drawId', 'drawNumber', 'submittedOn', 'submittedAt', 'original', 'entries', 'contingencyRows', 'customerChargeCents', 'subtotalCents',
  'taxCents', 'taxRateBps', 'approvedThen', 'changeOrderIdsThen', 'contingencyFundedThen', 'earlierVersions', 'final'] as const;
const drawRequired = ['drawId', 'drawNumber', 'submittedOn', 'original', 'entries', 'contingencyRows', 'customerChargeCents', 'subtotalCents', 'taxCents',
  'taxRateBps', 'changeOrderIdsThen', 'contingencyFundedThen', 'earlierVersions'] as const;
const entryFields = ['lineId', 'currentCents', 'note'] as const;
const rowFields = ['rowId', 'description', 'amountCents', 'taxable', 'attributedLineId', 'costCode'] as const;
const versionFields = ['submittedOn', 'original', 'customerChargeCents'] as const;

function entries(value: unknown, field: string): HistoryEntry[] {
  const seen = new Set<string>();
  return list(value, field).flatMap((item, index) => {
    const given = object(item, `${field}[${index}]`, entryFields, ['lineId', 'currentCents']);
    const lineId = id(given.lineId, `${field}[${index}].lineId`);
    if (seen.has(lineId)) throw new DrawsError('history_lines', { field: `${field}[${index}]`, lineId, reason: 'duplicate' });
    seen.add(lineId);
    const currentCents = cents(given.currentCents, `${field}[${index}].currentCents`);
    let note: string | undefined;
    if (given.note !== undefined) {
      if (typeof given.note !== 'string' || given.note.length > maxLineNoteLength) invalid(`${field}[${index}].note`, `must be text of up to ${maxLineNoteLength} characters`);
      note = given.note.trim() || undefined;
    }
    return currentCents === 0 ? [] : [{ lineId, currentCents, ...(note ? { note } : {}) }];
  });
}

function rows(value: unknown, field: string): ContingencyRow[] {
  return list(value, field).map((item, index) => {
    const at = `${field}[${index}]`;
    const given = object(item, at, rowFields);
    const amountCents = cents(given.amountCents, `${at}.amountCents`);
    if (amountCents === 0) throw new DrawsError('contingency_amount_zero', { field: `${at}.amountCents` });
    const taxable = carriedTaxChoice(given.taxable, `${at}.taxable`);
    return {
      rowId: id(given.rowId, `${at}.rowId`),
      ...(taxable === null ? {} : { taxable }),
      description: text(given.description, `${at}.description`, 300),
      amountCents,
      attributedLineId: given.attributedLineId === null ? null : id(given.attributedLineId, `${at}.attributedLineId`),
      costCode: costCode(given.costCode, `${at}.costCode`),
    };
  });
}

function parseDraw(value: unknown, field: string, context: HistoryContext): HistoryDraw {
  const given = object(value, field, drawFields, drawRequired);
  if (given.final !== undefined) {
    if (given.final === true) throw new DrawsError('history_unsupported', { field: `${field}.final`, reason: 'final_draw' });
    if (given.final !== false) invalid(`${field}.final`, 'must be false or left out');
  }
  if (!Number.isSafeInteger(given.drawNumber) || (given.drawNumber as number) < 1) throw new DrawsError('history_draw_numbers', { field: `${field}.drawNumber` });
  const drawNumber = given.drawNumber as number;
  const submittedOn = day(given.submittedOn, `${field}.submittedOn`, context.today);
  let submittedAt: string | null = null;
  if (given.submittedAt !== undefined && given.submittedAt !== null) {
    const at = given.submittedAt;
    if (typeof at !== 'string' || !at.startsWith(`${submittedOn}T`) || Number.isNaN(Date.parse(at))) {
      throw new DrawsError('history_date', { field: `${field}.submittedAt`, reason: 'not_on_submitted_day' });
    }
    if (Date.parse(at) > Date.parse(context.at)) throw new DrawsError('history_date', { field: `${field}.submittedAt`, reason: 'future' });
    submittedAt = at;
  }
  const drawRate = carriedRate(given.taxRateBps, `${field}.taxRateBps`);
  let approvedThen: Map<string, number> | null = null;
  if (given.approvedThen !== undefined) {
    approvedThen = new Map();
    list(given.approvedThen, `${field}.approvedThen`).forEach((item, index) => {
      const at = `${field}.approvedThen[${index}]`;
      const line = object(item, at, ['lineId', 'approvedCents']);
      const lineId = id(line.lineId, `${at}.lineId`);
      if (approvedThen!.has(lineId)) throw new DrawsError('history_lines', { field: at, lineId, reason: 'duplicate' });
      approvedThen!.set(lineId, cents(line.approvedCents, `${at}.approvedCents`));
    });
  }
  const changeOrderIdsThen = new Set(list(given.changeOrderIdsThen, `${field}.changeOrderIdsThen`).map((item, index) => id(item, `${field}.changeOrderIdsThen[${index}]`)));
  const funded = given.contingencyFundedThen === null ? null : cents(given.contingencyFundedThen, `${field}.contingencyFundedThen`);
  let previousVersionDay = '';
  const earlierVersions = list(given.earlierVersions, `${field}.earlierVersions`).map((item, index) => {
    const at = `${field}.earlierVersions[${index}]`;
    const version = object(item, at, versionFields);
    const versionDay = day(version.submittedOn, `${at}.submittedOn`, context.today);
    if (versionDay > submittedOn || versionDay < previousVersionDay) throw new DrawsError('history_date', { field: `${at}.submittedOn`, reason: 'order' });
    previousVersionDay = versionDay;
    return {
      submittedOn: versionDay,
      original: original(version.original, `${at}.original`, context, drawNumber),
      customerChargeCents: version.customerChargeCents === null ? null : cents(version.customerChargeCents, `${at}.customerChargeCents`),
    };
  });
  // The tax split is stated in full or explicitly unavailable (both null); half a split is never completed by calculation.
  if ((given.subtotalCents === null) !== (given.taxCents === null)) {
    throw new DrawsError('history_totals', { field: `${field}.${given.subtotalCents === null ? 'taxCents' : 'subtotalCents'}`, drawNumber, reason: 'split_partial' });
  }
  const splitStated = given.subtotalCents !== null;
  return {
    drawId: id(given.drawId, `${field}.drawId`), drawNumber, submittedOn, submittedAt,
    original: original(given.original, `${field}.original`, context, drawNumber),
    entries: entries(given.entries, `${field}.entries`), contingencyRows: rows(given.contingencyRows, `${field}.contingencyRows`),
    customerChargeCents: cents(given.customerChargeCents, `${field}.customerChargeCents`),
    subtotalCents: splitStated ? cents(given.subtotalCents, `${field}.subtotalCents`) : null,
    taxCents: splitStated ? cents(given.taxCents, `${field}.taxCents`) : null,
    taxRateBps: drawRate, approvedThen, changeOrderIdsThen, contingencyFundedThen: funded, earlierVersions,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Building

/**
 * The book as it stood when one Draw was submitted: the approved amounts, change orders and pool in force then, and the
 * change-order cents billed inside line rows through that Draw. A Draw whose tax split the source does not state keeps
 * no present-day tax choice on its rows: they are left unknown.
 */
function asOfBook(book: DrawBook, source: HistoryDraw, issued: Draw[], uses: readonly CarriedOrderUse[]): DrawBook {
  const through = new Set([...issued.map((draw) => draw.drawId), source.drawId]);
  const usesThen = uses.filter((use) => through.has(use.drawId));
  const lines = book.lines
    .filter((line) => !line.changeOrderId || source.changeOrderIdsThen.has(line.changeOrderId))
    .map((line) => line.changeOrderId ? line : { ...line, approvedCents: source.approvedThen?.get(line.lineId) ?? line.approvedCents })
    .map((line) => {
      if (source.subtotalCents !== null) return line;
      const { taxable: _today, ...unknown } = line;
      return unknown;
    });
  const draft: Draw = {
    drawId: source.drawId, status: 'draft', contingencyRows: source.contingencyRows, issue: null,
    entries: lines.map((line) => {
      const entry = source.entries.find((item) => item.lineId === line.lineId);
      return { lineId: line.lineId, currentCents: entry?.currentCents ?? 0, percentCompleteBps: null, ...(entry?.note ? { note: entry.note } : {}) };
    }),
  };
  return {
    ...book, taxRateBps: source.taxRateBps, lines,
    changeOrders: (book.changeOrders ?? []).filter((order) => source.changeOrderIdsThen.has(order.changeOrderId)),
    contingency: { ...book.contingency, fundedCents: source.contingencyFundedThen },
    draws: [...issued, draft],
    ...(usesThen.length ? { carriedOrderUses: usesThen } : {}),
  };
}

/**
 * The submitted packet: the row layout from the one packet builder, with the submitted subtotal and tax (null when the
 * source does not state them), and no paper or invoice lines.
 */
function submittedSnapshot(asOf: DrawBook, source: HistoryDraw, issuedAt: string, chargeId: string) {
  const view = buildDrawPacket(asOf, source.drawId, { drawNumber: source.drawNumber, chargeId, issuedAt, issueDate: source.submittedOn });
  const { paper: _paper, invoiceCharges: _charges, invoiceLines: _lines, ...rest } = view;
  const { taxableCents: _taxable, ...totals } = view.totals;
  if (view.totals.customerChargeCents !== source.customerChargeCents) {
    throw new DrawsError('history_totals', { drawNumber: source.drawNumber, rowsCents: view.totals.customerChargeCents, statedCents: source.customerChargeCents });
  }
  const content = {
    ...rest,
    taxRateBps: source.taxRateBps,
    totals: { ...totals, subtotalCents: source.subtotalCents, taxCents: source.taxCents, customerChargeCents: source.customerChargeCents },
  } as Omit<DrawPacketSnapshot, 'digest'>;
  return { snapshot: { ...content, digest: packetDigest(content) } as DrawPacketSnapshot, rebuildTaxCents: view.totals.taxCents };
}

function changeOrders(value: unknown, book: DrawBook, context: HistoryContext): { orders: ChangeOrder[]; lines: DrawLine[]; uses: CarriedOrderUse[] } {
  const lineIds = new Set(book.lines.map((line) => line.lineId));
  const uses: CarriedOrderUse[] = [];
  const numbers = new Set<number>();
  const ids = new Set<string>();
  const orders: ChangeOrder[] = [];
  const lines: DrawLine[] = [];
  list(value, 'history.changeOrders').forEach((item, index) => {
    const at = `history.changeOrders[${index}]`;
    const given = object(item, at, changeOrderFields, ['changeOrderId', 'amountCents', 'attributedLineId', 'costCode']);
    const changeOrderId = id(given.changeOrderId, `${at}.changeOrderId`);
    if (ids.has(changeOrderId) || lineIds.has(changeOrderId) || changeOrderId === changeOrdersCategoryId) {
      throw new DrawsError('history_change_order', { field: `${at}.changeOrderId`, changeOrderId, reason: 'id_in_use' });
    }
    ids.add(changeOrderId);
    if (!Number.isSafeInteger(given.number) || (given.number as number) < 1 || numbers.has(given.number as number)) {
      throw new DrawsError('history_change_order', { field: `${at}.number`, changeOrderId, reason: 'number' });
    }
    const number = given.number as number;
    numbers.add(number);
    const missing = (['description', 'approvedBy', 'approvedOn'] as const).find((key) => typeof given[key] !== 'string' || !(given[key] as string).trim());
    if (missing || (typeof given.taxable !== 'boolean' && given.taxable !== null)) {
      throw new DrawsError('history_change_order', { field: `${at}.${missing ?? 'taxable'}`, changeOrderId, reason: 'approval_facts' });
    }
    const description = text(given.description, `${at}.description`, 300);
    const amountCents = cents(given.amountCents, `${at}.amountCents`);
    if (amountCents === 0) throw new DrawsError('change_order_amount_zero', { field: `${at}.amountCents` });
    const approvedBy = text(given.approvedBy, `${at}.approvedBy`, 200);
    const approvedOn = day(given.approvedOn, `${at}.approvedOn`, context.today);
    const attributedLineId = given.attributedLineId === null ? null : id(given.attributedLineId, `${at}.attributedLineId`);
    if (attributedLineId !== null && !lineIds.has(attributedLineId)) throw new DrawsError('history_lines', { field: `${at}.attributedLineId`, lineId: attributedLineId });
    const code = costCode(given.costCode, `${at}.costCode`);
    const taxable = given.taxable === null ? {} : { taxable: given.taxable as boolean };
    const carried = given.approval === undefined ? {} : { carried: carriedApproval(given.approval, `${at}.approval`, changeOrderId) };
    if (given.billedOnLines !== undefined) uses.push(...billedOnLines(given.billedOnLines, `${at}.billedOnLines`, changeOrderId, lineIds));
    orders.push({
      changeOrderId, number, status: 'approved', description, amountCents, ...taxable, pricing: 'fixed_price', attributedLineId, costCode: code, document: null, void: null,
      approval: { approvedBy, approvedOn, recordedAt: context.at, actor: context.actor, requestId: context.requestId, ...carried },
    });
    lines.push({
      lineId: changeOrderId, changeOrderId, pricing: 'fixed_price', categoryId: changeOrdersCategoryId, ...taxable,
      label: `CO ${number} · ${description}`, approvedCents: amountCents,
      markupBps: null, manualCostCents: null, overrideCostCents: null, done: false, costCode: code,
    });
  });
  return { orders: orders.sort((a, b) => (a.number ?? 0) - (b.number ?? 0)), lines, uses };
}

/** How the source says an order was approved and who recorded it. No signed copy is ever claimed for a carried order. */
function carriedApproval(value: unknown, field: string, changeOrderId: string): CarriedApproval {
  const given = object(value, field, ['method', 'recordedBy', 'signature', 'evidence']);
  if (given.method !== 'verbal' && given.method !== 'written') invalid(`${field}.method`, 'must be verbal or written');
  if (given.signature !== null) throw new DrawsError('history_change_order', { field: `${field}.signature`, changeOrderId, reason: 'signature_not_carried' });
  return { method: given.method, recordedBy: text(given.recordedBy, `${field}.recordedBy`, 200), signature: null, evidence: text(given.evidence, `${field}.evidence`, 300) };
}

const useBases = ['row_link', 'ledger_coverage'] as const;

/**
 * The order's cents billed inside submitted estimate line rows, declared row by row with the source basis that shows
 * it. Matching totals are not a basis: only a row link in the source packet, or a frozen ledger debit of the order tied
 * to the rows by replaying the source's frozen caps.
 */
function billedOnLines(value: unknown, field: string, changeOrderId: string, lineIds: ReadonlySet<string>): CarriedOrderUse[] {
  const given = object(value, field, ['basis', 'sourceRef', 'evidence', 'rows']);
  if (!useBases.includes(given.basis as typeof useBases[number])) {
    throw new DrawsError('history_change_order', { field: `${field}.basis`, changeOrderId, reason: 'attribution_basis' });
  }
  const basis = given.basis as CarriedOrderUse['basis'];
  const sourceRef = text(given.sourceRef, `${field}.sourceRef`, 200);
  const evidence = text(given.evidence, `${field}.evidence`, 300);
  const seen = new Set<string>();
  const rows = list(given.rows, `${field}.rows`);
  if (!rows.length) invalid(`${field}.rows`, 'must name at least one row');
  return rows.map((item, index) => {
    const at = `${field}.rows[${index}]`;
    const row = object(item, at, ['drawId', 'lineId', 'cents']);
    const drawId = id(row.drawId, `${at}.drawId`);
    const lineId = id(row.lineId, `${at}.lineId`);
    if (!lineIds.has(lineId)) throw new DrawsError('history_lines', { field: `${at}.lineId`, lineId, reason: 'not_a_billable_estimate_line' });
    if (seen.has(`${drawId}/${lineId}`)) throw new DrawsError('history_lines', { field: at, lineId, reason: 'duplicate' });
    seen.add(`${drawId}/${lineId}`);
    const usedCents = cents(row.cents, `${at}.cents`);
    if (usedCents === 0) invalid(`${at}.cents`, 'must be more than zero');
    return { changeOrderId, drawId, lineId, cents: usedCents, basis, sourceRef, evidence };
  });
}

/** Archived contract and Contingency figures: signed whole cents with their status and source, never used as money. */
function archivedFigures(value: unknown): ArchivedFigure[] {
  if (value === undefined) return [];
  return list(value, 'history.archivedFigures').map((item, index) => {
    const at = `history.archivedFigures[${index}]`;
    const given = object(item, at, ['label', 'cents', 'status', 'sourceRef', 'evidence']);
    if (typeof given.cents !== 'number' || !Number.isSafeInteger(given.cents)) throw new DrawsError('money_not_whole_cents', { field: `${at}.cents` });
    if (given.status !== 'recorded' && given.status !== 'approved' && given.status !== 'pending') invalid(`${at}.status`, 'must be recorded, approved or pending');
    return {
      label: text(given.label, `${at}.label`, 200), cents: given.cents, status: given.status,
      sourceRef: text(given.sourceRef, `${at}.sourceRef`, 200), evidence: text(given.evidence, `${at}.evidence`, 300),
    };
  });
}

/**
 * Check the declared history against the saved estimate and build the book it describes, with a summary of every
 * figure for review. Throws `DrawsError` to refuse; nothing is returned to save then.
 */
export function buildHistoryBook(history: unknown, context: HistoryContext) {
  const given = object(history, 'history', historyFields, ['taxBasis', 'taxRateBps', 'sourceAcceptedOn', 'contingencyFundedCents', 'lines', 'changeOrders', 'draws', 'draft']);
  if (given.taxBasis !== 'line_amounts_include_tax') throw new DrawsError('history_unsupported', { field: 'history.taxBasis', reason: 'tax_basis' });
  if (given.sourceAcceptedOn !== null) throw new DrawsError('history_unsupported', { field: 'history.sourceAcceptedOn', reason: 'acceptance_date' });
  const historyRate = carriedRate(given.taxRateBps, 'history.taxRateBps');
  const { base } = context;
  if (base.lines.some((line) => line.group)) throw new DrawsError('history_unsupported', { reason: 'grouped_items', lineIds: base.lines.filter((line) => line.group).map((line) => line.lineId) });
  if (base.lines.some((line) => line.pricing === 'cost_plus')) throw new DrawsError('history_unsupported', { reason: 'cost_plus' });
  // A stated rate must be the estimate's: the carried figures and new Draws then share one basis. A rate the source does
  // not state stays null; new Draws still use the estimate's rate.
  if (historyRate !== null && historyRate !== base.taxRateBps) {
    throw new DrawsError('history_unsupported', { field: 'history.taxRateBps', reason: 'tax_rate_differs_from_estimate', estimateTaxRateBps: base.taxRateBps ?? null });
  }
  const funded = given.contingencyFundedCents === null ? null : cents(given.contingencyFundedCents, 'history.contingencyFundedCents');

  // Approved amounts: every billable estimate line exactly once, in the source's cents.
  const estimateCents = new Map(base.lines.map((line) => [line.lineId, line.approvedCents]));
  const approved = new Map<string, number>();
  const closedLines: NonNullable<HistoryTransfer['closedLines']> = [];
  list(given.lines, 'history.lines').forEach((item, index) => {
    const at = `history.lines[${index}]`;
    const line = object(item, at, ['lineId', 'approvedCents', 'closed'], ['lineId', 'approvedCents']);
    const lineId = id(line.lineId, `${at}.lineId`);
    if (!estimateCents.has(lineId)) throw new DrawsError('history_lines', { field: `${at}.lineId`, lineId, reason: 'not_a_billable_estimate_line' });
    if (approved.has(lineId)) throw new DrawsError('history_lines', { field: `${at}.lineId`, lineId, reason: 'duplicate' });
    approved.set(lineId, cents(line.approvedCents, `${at}.approvedCents`));
    if (line.closed !== undefined) {
      // Closed in the source: carried finished, so it takes no more billing, and nothing is released to Contingency.
      const closed = object(line.closed, `${at}.closed`, ['sourceRef', 'evidence']);
      closedLines.push({ lineId, sourceRef: text(closed.sourceRef, `${at}.closed.sourceRef`, 200), evidence: text(closed.evidence, `${at}.closed.evidence`, 300) });
    }
  });
  const figures = archivedFigures(given.archivedFigures);
  const unmapped = base.lines.filter((line) => !approved.has(line.lineId)).map((line) => line.lineId);
  if (unmapped.length) throw new DrawsError('history_lines', { field: 'history.lines', lineIds: unmapped, reason: 'missing' });

  let book: DrawBook = {
    ...base,
    contingency: { ...base.contingency, fundedCents: funded },
    lines: base.lines.map((line) => ({ ...line, approvedCents: approved.get(line.lineId)!, ...(closedLines.some((closed) => closed.lineId === line.lineId) ? { done: true } : {}) })),
    draws: [],
    bills: [],
  };
  const { orders, lines: orderLines, uses } = changeOrders(given.changeOrders, book, context);
  if (orders.length) {
    book = {
      ...book,
      categories: [...book.categories.filter((category) => category.categoryId !== changeOrdersCategoryId), { categoryId: changeOrdersCategoryId, name: 'Change orders' }],
      lines: [...book.lines, ...orderLines],
      changeOrders: orders,
    };
  } else {
    book = { ...book, changeOrders: [] };
  }
  const orderById = new Map(orders.map((order) => [order.changeOrderId, order]));
  const lineIds = new Set(book.lines.map((line) => line.lineId));

  // Submitted Draws, numbered 1..N.
  const sources = list(given.draws, 'history.draws').map((item, index) => parseDraw(item, `history.draws[${index}]`, context));
  sources.sort((a, b) => a.drawNumber - b.drawNumber);
  sources.forEach((source, index) => {
    if (source.drawNumber !== index + 1) throw new DrawsError('history_draw_numbers', { drawNumbers: sources.map((item) => item.drawNumber) });
  });
  // One file is the original of one submitted revision only: a file named again for another Draw or version would stand
  // in for a revision it is not.
  const fileUses = new Map<string, number>();
  for (const source of sources) {
    for (const file of [source.original, ...source.earlierVersions.map((version) => version.original)]) {
      if (!isFiledOriginal(file)) continue;
      const firstDraw = fileUses.get(file.sha256);
      if (firstDraw !== undefined) throw new DrawsError('history_original', { drawNumber: source.drawNumber, sha256: file.sha256, alsoDrawNumber: firstDraw, reason: 'reused' });
      fileUses.set(file.sha256, source.drawNumber);
    }
  }
  checkOrderUses(uses, sources, orderById);
  const drawIds = new Set<string>();
  const rowIds = new Set<string>();
  let lastDay = '';
  let lastOrders = new Set<string>();
  const issued: Draw[] = [];
  const reports: { drawNumber: number; rebuildTaxCents: number | null }[] = [];
  for (const source of sources) {
    const where = { drawNumber: source.drawNumber };
    if (drawIds.has(source.drawId)) throw new DrawsError('history_draw_numbers', { ...where, drawId: source.drawId, reason: 'duplicate_draw_id' });
    drawIds.add(source.drawId);
    if (source.submittedOn < lastDay) throw new DrawsError('history_date', { ...where, reason: 'order' });
    lastDay = source.submittedOn;
    // A stated split was taxed at the stated rate, which is the estimate's; a rate given without a split must agree too.
    if (source.subtotalCents !== null && (source.taxRateBps === null || historyRate === null)) {
      invalid(`history.draws[${source.drawNumber - 1}].taxRateBps`, 'a Draw with a stated tax split needs its rate and the history rate');
    }
    if (source.taxRateBps !== null && historyRate !== null && source.taxRateBps !== historyRate) throw new DrawsError('history_unsupported', { ...where, reason: 'tax_rate_changed' });
    for (const [lineId] of source.approvedThen ?? []) {
      if (!estimateCents.has(lineId)) throw new DrawsError('history_lines', { ...where, lineId, reason: 'approved_then_not_a_line' });
    }
    // Approvals as of a Draw are stated for every line or for none: a partial list would mix that date's basis with today's.
    for (const lineId of source.approvedThen ? estimateCents.keys() : []) {
      if (!source.approvedThen!.has(lineId)) throw new DrawsError('history_lines', { ...where, lineId, reason: 'approved_then_incomplete' });
    }
    for (const changeOrderId of source.changeOrderIdsThen) {
      const order = orderById.get(changeOrderId);
      if (!order) throw new DrawsError('history_change_order', { ...where, changeOrderId, reason: 'unknown' });
      if (order.approval!.approvedOn > source.submittedOn) throw new DrawsError('history_change_order', { ...where, changeOrderId, reason: 'approved_after_draw' });
    }
    for (const changeOrderId of lastOrders) {
      if (!source.changeOrderIdsThen.has(changeOrderId)) throw new DrawsError('history_change_order', { ...where, changeOrderId, reason: 'dropped_after_approval' });
    }
    lastOrders = source.changeOrderIdsThen;
    for (const entry of source.entries) {
      if (!lineIds.has(entry.lineId)) throw new DrawsError('history_lines', { ...where, lineId: entry.lineId, reason: 'not_a_line' });
      if (orderById.has(entry.lineId) && !source.changeOrderIdsThen.has(entry.lineId)) {
        throw new DrawsError('history_change_order', { ...where, changeOrderId: entry.lineId, reason: 'billed_before_approval' });
      }
    }
    for (const row of source.contingencyRows) {
      if (rowIds.has(row.rowId)) throw new DrawsError('contingency_row_exists', { ...where, rowId: row.rowId });
      rowIds.add(row.rowId);
      if (row.attributedLineId !== null && !lineIds.has(row.attributedLineId)) throw new DrawsError('history_lines', { ...where, lineId: row.attributedLineId, reason: 'attributed_line' });
    }
    if (source.contingencyRows.length && source.contingencyFundedThen === null) throw new DrawsError('history_over_approved', { ...where, reason: 'contingency_not_funded' });
    const rowsCents = checkedAdd(checkedSum(source.entries.map((entry) => entry.currentCents)), checkedSum(source.contingencyRows.map((row) => row.amountCents)));
    if (rowsCents === 0) throw new DrawsError('history_totals', { ...where, reason: 'empty' });
    if (rowsCents !== source.customerChargeCents) throw new DrawsError('history_totals', { ...where, rowsCents, statedCents: source.customerChargeCents });
    if (source.subtotalCents !== null && source.taxCents !== null && checkedAdd(source.subtotalCents, source.taxCents) !== source.customerChargeCents) {
      throw new DrawsError('history_totals', { ...where, subtotalCents: source.subtotalCents, taxCents: source.taxCents, statedCents: source.customerChargeCents });
    }
    const issuedAt = source.submittedAt ?? source.submittedOn;
    const chargeId = context.chargeIdFor(source.drawId);
    const asOf = asOfBook(book, source, issued, uses);
    checkWithinApprovedThen(asOf, issued, source, where);
    const { snapshot, rebuildTaxCents } = submittedSnapshot(asOf, source, issuedAt, chargeId);
    const priorIssues: PriorIssue[] = source.earlierVersions.map((version) => ({
      invoiceId: null, drawNumber: source.drawNumber, issueDate: version.submittedOn, requestId: context.requestId,
      original: version.original, customerChargeCents: version.customerChargeCents,
    }));
    const asOfLines = asOf.lines;
    issued.push({
      drawId: source.drawId, status: 'issued',
      entries: asOfLines.map((line) => {
        const entry = source.entries.find((item) => item.lineId === line.lineId);
        return { lineId: line.lineId, currentCents: entry?.currentCents ?? 0, percentCompleteBps: null, ...(entry?.note ? { note: entry.note } : {}) };
      }),
      contingencyRows: source.contingencyRows,
      issue: { chargeId, drawNumber: source.drawNumber, issuedAt, actor: context.actor, requestId: context.requestId, snapshot, original: source.original },
      ...(priorIssues.length ? { priorIssues } : {}),
    });
    reports.push({ drawNumber: source.drawNumber, rebuildTaxCents });
  }
  book = { ...book, draws: issued, ...(uses.length ? { carriedOrderUses: uses } : {}) };
  // The declared cents move exactly each line's billed overage: none unused and none invented.
  for (const line of book.lines.filter((item) => !item.changeOrderId)) {
    const attributedCents = checkedSum(uses.filter((use) => use.lineId === line.lineId).map((use) => use.cents));
    const overageCents = Math.max(0, priorBilledCents(book, line.lineId) - line.approvedCents);
    if (attributedCents !== overageCents) throw new DrawsError('history_change_order', { lineId: line.lineId, overageCents, attributedCents, reason: 'attribution_not_overage' });
  }

  // The saved draft, checked with the history before anything is saved. On a history that leaves the basis unsettled
  // (and so is held), the draft is kept exactly as saved, with any amount past a limit listed as held; otherwise it must
  // fit within every limit, as before.
  const historyHold = billingHoldReasons(book, figures, closedLines, sources);
  let draftId: string | null = null;
  if (given.draft !== null) {
    const draft = object(given.draft, 'history.draft', ['drawId', 'entries', 'contingencyRows']);
    draftId = id(draft.drawId, 'history.draft.drawId');
    if (drawIds.has(draftId)) throw new DrawsError('history_draw_numbers', { drawId: draftId, reason: 'duplicate_draw_id' });
    const draftEntries = entries(draft.entries, 'history.draft.entries');
    const draftRows = rows(draft.contingencyRows, 'history.draft.contingencyRows');
    for (const entry of draftEntries) if (!lineIds.has(entry.lineId)) throw new DrawsError('history_lines', { drawId: draftId, lineId: entry.lineId, reason: 'not_a_line' });
    for (const row of draftRows) {
      if (rowIds.has(row.rowId)) throw new DrawsError('contingency_row_exists', { drawId: draftId, rowId: row.rowId });
      rowIds.add(row.rowId);
    }
    if (!historyHold.length) {
      checkWithinApproved(book, draftEntries, draftRows);
      book = createDraft(book, draftId);
      for (const entry of draftEntries) {
        book = setLineAmount(book, draftId, entry.lineId, entry.currentCents);
        if (entry.note) book = setLineNote(book, draftId, entry.lineId, entry.note);
      }
      for (const row of draftRows) book = addContingencyRow(book, draftId, row);
    } else {
      for (const row of draftRows) {
        if (row.attributedLineId !== null && !lineIds.has(row.attributedLineId)) throw new DrawsError('history_lines', { drawId: draftId, lineId: row.attributedLineId, reason: 'attributed_line' });
      }
      checkWithinApproved(book, [], []);
      // Kept exactly as saved. The billing hold and the issue blockers keep it from issuing; a draft is never prior billing.
      book = createDraft(book, draftId);
      const kept = findDraw(book, draftId);
      for (const entry of draftEntries) {
        const slot = kept.entries.find((item) => item.lineId === entry.lineId)!;
        slot.currentCents = entry.currentCents;
        if (entry.note) slot.note = entry.note;
      }
      kept.contingencyRows = draftRows;
    }
  } else {
    checkWithinApproved(book, [], []);
  }

  const holdReasons = [...historyHold];
  if (draftId && findDraw(book, draftId).contingencyRows.some((row) => row.taxable === undefined) && !holdReasons.includes('tax_choice_unstated')) {
    holdReasons.push('tax_choice_unstated');
  }
  if (draftId && heldDraftRows(book, draftId).length) holdReasons.push('held_draft_amounts');
  book = {
    ...book,
    estimateHistory: [{ kind: 'accepted', estimateRevision: context.estimateRevision, actor: context.actor, at: context.at, transferred: true }],
    transfer: {
      requestId: context.requestId, at: context.at, actor: context.actor, estimateRevision: context.estimateRevision,
      historyDigest: historyDigest(context.jobId, context.estimateRevision, history), sourceAcceptedOn: null,
      ...(holdReasons.length ? {
        billingHold: { reason: 'contract_and_funding_basis_pending' as const, at: context.at },
        carriedDraftId: draftId,
      } : {}),
      ...(figures.length ? { archivedFigures: figures } : {}),
      ...(closedLines.length ? { closedLines } : {}),
    },
  };
  assertBookComputable(book);
  return { book, summary: summarize(book, estimateCents, reports, draftId, holdReasons) };
}

/**
 * Check each declared change-order use against the submitted rows: a known Draw that billed the order after its approval,
 * no more than the row's submitted cents across orders, and no more than the order's amount in all.
 */
function checkOrderUses(uses: readonly CarriedOrderUse[], sources: readonly HistoryDraw[], orderById: ReadonlyMap<string, ChangeOrder>) {
  const byDraw = new Map(sources.map((source) => [source.drawId, source]));
  const perRow = new Map<string, number>();
  const perOrder = new Map<string, number>();
  for (const use of uses) {
    const source = byDraw.get(use.drawId);
    if (!source) throw new DrawsError('history_change_order', { changeOrderId: use.changeOrderId, drawId: use.drawId, reason: 'billed_on_unknown_draw' });
    const where = { changeOrderId: use.changeOrderId, drawNumber: source.drawNumber, lineId: use.lineId };
    if (!source.changeOrderIdsThen.has(use.changeOrderId)) throw new DrawsError('history_change_order', { ...where, reason: 'billed_before_approval' });
    const rowCents = source.entries.find((entry) => entry.lineId === use.lineId)?.currentCents ?? 0;
    const key = `${use.drawId}/${use.lineId}`;
    const rowUsed = checkedAdd(perRow.get(key) ?? 0, use.cents);
    if (rowUsed > rowCents) throw new DrawsError('history_change_order', { ...where, rowCents, attributedCents: rowUsed, reason: 'attributed_beyond_row' });
    perRow.set(key, rowUsed);
    const orderUsed = checkedAdd(perOrder.get(use.changeOrderId) ?? 0, use.cents);
    const amountCents = orderById.get(use.changeOrderId)!.amountCents;
    if (orderUsed > amountCents) throw new DrawsError('history_change_order', { ...where, amountCents, attributedCents: orderUsed, reason: 'attributed_beyond_order' });
    perOrder.set(use.changeOrderId, orderUsed);
  }
}

/** Why the carried job's billing is held: every way the history leaves its contract or funding basis unsettled. */
function billingHoldReasons(book: DrawBook, figures: readonly ArchivedFigure[], closedLines: readonly unknown[], sources: readonly HistoryDraw[]) {
  const issued = book.draws.filter((draw) => draw.status === 'issued');
  const reasons: string[] = [];
  if (evidenceGaps(issued).some((gap) => gap.missing === 'original')) reasons.push('original_unavailable');
  if (sources.some((source) => source.subtotalCents === null)) reasons.push('tax_split_unstated');
  if (sources.some((source) => source.taxRateBps === null)) reasons.push('tax_rate_unstated');
  if ((book.changeOrders ?? []).some((order) => order.taxable === undefined)
    || book.draws.some((draw) => draw.contingencyRows.some((row) => row.taxable === undefined))) reasons.push('tax_choice_unstated');
  if (book.carriedOrderUses?.length) reasons.push('change_order_billed_within_lines');
  if ((book.changeOrders ?? []).some((order) => order.approval?.carried)) reasons.push('approval_from_source_register');
  if (figures.length) reasons.push('archived_figures');
  if (closedLines.length) reasons.push('closed_lines');
  return reasons;
}

/**
 * Saved draft amounts past what their line (or, with `lineId` null, the Contingency pool) can still bill: kept as saved,
 * and listed so they read as held.
 */
function heldDraftRows(book: DrawBook, draftId: string) {
  const draft = findDraw(book, draftId);
  const held: { lineId: string | null; savedCents: number; maxCurrentCents: number }[] = book.lines.flatMap((line) => {
    const savedCents = entryCents(draft, line.lineId);
    const maxCurrentCents = Math.max(0, lineCeilingCents(book, line)! - priorBilledCents(book, line.lineId));
    return savedCents > maxCurrentCents ? [{ lineId: line.lineId, savedCents, maxCurrentCents }] : [];
  });
  const poolCents = checkedSum(draft.contingencyRows.map((row) => row.amountCents));
  const ledger = contingencyLedger(book);
  const poolLeft = ledger.allocatedCents === null ? 0 : Math.max(0, ledger.allocatedCents - ledger.issuedCents - ledger.customerUsedCents);
  if (poolCents > poolLeft) held.push({ lineId: null, savedCents: poolCents, maxCurrentCents: poolLeft });
  return held;
}

/** Each place the carried history states less than a full record, in Draw order: a missing file or an unstated tax split. */
function evidenceGaps(issued: Draw[]) {
  return issued.flatMap((draw) => {
    const { drawNumber, original: file, snapshot } = draw.issue!;
    const gaps: { drawNumber: number; version: 'current' | 'earlier'; submittedOn: string; missing: 'original' | 'tax_split'; sourceRevision?: string; evidence?: string }[] = [];
    const missingFile = (version: 'current' | 'earlier', submittedOn: string, carried: CarriedOriginal | undefined) => {
      if (carried && !isFiledOriginal(carried)) gaps.push({ drawNumber, version, submittedOn, missing: 'original', sourceRevision: carried.sourceRevision, evidence: carried.evidence });
    };
    missingFile('current', snapshot.issueDate, file);
    if (snapshot.totals.taxCents === null) gaps.push({ drawNumber, version: 'current', submittedOn: snapshot.issueDate, missing: 'tax_split' });
    for (const prior of draw.priorIssues ?? []) missingFile('earlier', prior.issueDate, prior.original);
    return gaps;
  });
}

/**
 * Billing through one Draw within the approvals in force when it was submitted: each line (with the change-order cents
 * declared as billed inside its rows by then), each change order approved by then (less those cents), and the pool
 * funded then. A Draw that billed past them cannot be carried as submitted, so it is refused by name.
 */
function checkWithinApprovedThen(asOf: DrawBook, issued: Draw[], source: HistoryDraw, where: Record<string, unknown>) {
  const before = { ...asOf, draws: issued };
  for (const line of asOf.lines) {
    const currentCents = source.entries.find((entry) => entry.lineId === line.lineId)?.currentCents ?? 0;
    const billedCents = checkedAdd(priorBilledCents(before, line.lineId), currentCents);
    const limitCents = lineCeilingCents(asOf, line)!;
    if (billedCents > limitCents) {
      throw new DrawsError('history_over_approved', {
        ...where, lineId: line.lineId, approvedCents: line.approvedCents, ...(limitCents === line.approvedCents ? {} : { limitCents }), billedCents, reason: 'over_approved_then',
      });
    }
  }
  const poolCents = checkedAdd(contingencyLedger(before).issuedCents, checkedSum(source.contingencyRows.map((row) => row.amountCents)));
  const funded = source.contingencyFundedThen;
  if (poolCents > 0 && (funded === null || poolCents > funded)) {
    throw new DrawsError('history_over_approved', { ...where, lineId: null, fundedCents: funded, billedCents: poolCents, reason: 'over_funded_then' });
  }
}

/** Cumulative billing, with the draft given, within today's billing limit on every line and within the funded pool. */
function checkWithinApproved(book: DrawBook, draftEntries: HistoryEntry[], draftRows: ContingencyRow[]) {
  for (const line of book.lines) {
    const draftCents = draftEntries.find((entry) => entry.lineId === line.lineId)?.currentCents ?? 0;
    const billedCents = checkedAdd(priorBilledCents(book, line.lineId), draftCents);
    if (billedCents > lineCeilingCents(book, line)!) {
      throw new DrawsError('history_over_approved', { lineId: line.lineId, approvedCents: line.approvedCents, billedCents });
    }
  }
  const poolCents = checkedAdd(contingencyLedger(book).issuedCents, checkedSum(draftRows.map((row) => row.amountCents)));
  const funded = book.contingency.fundedCents;
  if (poolCents > 0 && (funded === null || poolCents > funded)) {
    throw new DrawsError('history_over_approved', { lineId: null, fundedCents: funded, billedCents: poolCents });
  }
}

/** The held draft amounts, listed only when there are any, so an ordinary draft reads as before. */
function heldListing(book: DrawBook, draftId: string) {
  const heldRows = heldDraftRows(book, draftId);
  return heldRows.length ? { heldRows } : {};
}

function carriedUses(book: DrawBook, match: (use: CarriedOrderUse) => boolean): number {
  return checkedSum((book.carriedOrderUses ?? []).filter(match).map((use) => use.cents));
}

function summarize(book: DrawBook, estimateCents: ReadonlyMap<string, number>, reports: { drawNumber: number; rebuildTaxCents: number | null }[], draftId: string | null, holdReasons: string[]) {
  const draft = draftId ? findDraw(book, draftId) : null;
  const ledger = contingencyLedger(book);
  const left = (approvedCents: number, lineId: string) => approvedCents - checkedAdd(priorBilledCents(book, lineId), draft ? entryCents(draft, lineId) : 0);
  return {
    jobId: book.jobId,
    taxRateBps: book.taxRateBps ?? null,
    lines: book.lines.filter((line) => !line.changeOrderId).map((line) => ({
      lineId: line.lineId, label: line.label, taxable: line.taxable ?? null, approvedCents: line.approvedCents,
      estimateCents: estimateCents.get(line.lineId) ?? null,
      billedCents: priorBilledCents(book, line.lineId), draftCents: draft ? entryCents(draft, line.lineId) : 0,
      changeOrderCents: carriedUses(book, (use) => use.lineId === line.lineId),
      leftCents: left(lineCeilingCents(book, line)!, line.lineId), closed: line.done,
    })),
    changeOrders: (book.changeOrders ?? []).map((order) => ({
      changeOrderId: order.changeOrderId, number: order.number, approvedOn: order.approval?.approvedOn ?? null,
      amountCents: order.amountCents, billedCents: priorBilledCents(book, order.changeOrderId),
      billedWithinLinesCents: carriedUses(book, (use) => use.changeOrderId === order.changeOrderId),
      draftCents: draft ? entryCents(draft, order.changeOrderId) : 0,
      leftCents: left(lineCeilingCents(book, book.lines.find((line) => line.lineId === order.changeOrderId)!)!, order.changeOrderId),
      taxable: order.taxable ?? null, approval: order.approval?.carried ?? null,
    })),
    changeOrderUses: book.carriedOrderUses ?? [],
    contingency: { fundedCents: ledger.fundedCents, issuedCents: ledger.issuedCents, draftCents: ledger.reservedDraftCents, leftCents: ledger.remainingCents },
    draws: book.draws.filter((draw) => draw.status === 'issued').map((draw) => {
      const { snapshot, original: file, drawNumber, issuedAt } = draw.issue!;
      const rebuildTaxCents = reports.find((report) => report.drawNumber === drawNumber)?.rebuildTaxCents ?? null;
      return {
        drawId: draw.drawId, drawNumber, submittedOn: snapshot.issueDate, issuedAt,
        totalCents: snapshot.totals.customerChargeCents, subtotalCents: snapshot.totals.subtotalCents, taxCents: snapshot.totals.taxCents, taxRateBps: snapshot.taxRateBps,
        taxSplit: snapshot.totals.taxCents === null ? 'unavailable' as const : 'stated' as const,
        rebuildTaxCents, taxDifferenceCents: rebuildTaxCents === null || snapshot.totals.taxCents === null ? null : snapshot.totals.taxCents - rebuildTaxCents,
        priorBilledCents: snapshot.totals.priorBilledCents ?? null, billedToDateCents: snapshot.totals.billedToDateCents ?? null,
        leftToBillCents: snapshot.totals.balanceCents ?? null, original: file!,
        earlierVersions: (draw.priorIssues ?? []).map((prior) => ({ submittedOn: prior.issueDate, customerChargeCents: prior.customerChargeCents ?? null, original: prior.original! })),
      };
    }),
    draft: draft ? { drawId: draft.drawId, numberWhenIssued: book.draws.filter((draw) => draw.status === 'issued').length + 1,
      totalCents: checkedAdd(checkedSum(draft.entries.map((entry) => entry.currentCents)), checkedSum(draft.contingencyRows.map((row) => row.amountCents))),
      ...heldListing(book, draft.drawId), blockers: issueBlockers(book, draft.drawId) } : null,
    evidenceGaps: evidenceGaps(book.draws.filter((draw) => draw.status === 'issued')),
    billingHold: holdReasons.length ? { reason: 'contract_and_funding_basis_pending' as const, because: holdReasons } : null,
    archivedFigures: book.transfer?.archivedFigures ?? [],
    closedLines: book.transfer?.closedLines ?? [],
    ...(isBillingHeld(book) ? { heldHistory: heldHistoryView(book) } : {}),
    notCarried: ['acceptance date', 'accepted proposal or contract paper', 'contract signing', 'invoices', 'payments and balances', 'progress waivers', 'draft change orders'],
  };
}
