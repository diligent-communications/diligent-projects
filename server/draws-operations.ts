import { applyDrawCommand, drawCommandTypes, parseDrawCommand, type DrawCommand, type DrawCommandType } from '../src/draws/commands.ts';
import { contingencyLedger, drawHelperRows, drawTotals, findDraw, issueBlockers, parseNewBook } from '../src/draws/engine.ts';
import { DrawsError, drawsIdPattern, maxBillDocumentBytes, messageForCode, type Actor, type BillDocument, type DrawBook } from '../src/draws/model.ts';
import { canonicalJson, reprintPacket, sha256Hex, type InvoiceNumberFormatter } from '../src/draws/packet.ts';
import { lookupBills, suggestMatches, unresolvedBills } from '../src/draws/vendor-bills.ts';
import { sha256Bytes, type DrawsApplyResult, type DrawsChange, type DrawsRecord, type DrawsStore, type HistoryEntry } from './draws-store.ts';

/**
 * The Draws operation catalog. It follows the shared Estimate catalog conventions (`server/operations.ts`
 * in the agent-access work) so it can be merged into that catalog without changing callers:
 *
 * - each definition has a dotted `name` (CLI command and `POST /api/operations/<name>`), an MCP `tool`
 *   name (`draws_*`), a title, a description, the app place it matches and a JSON-schema-style `input`;
 * - unknown input fields are refused with `invalid_input` (400) before anything runs;
 * - the actor is `{ kind: 'person' | 'agent', label?: string }`;
 * - revisioned writes need `baseRevision` (missing: 428 `base_revision_required`; stale: 409
 *   `stale_base_revision` with `serverRevision`) and `requestId` (same payload again returns the first
 *   result with `replayed: true`; a different payload is 409 `request_id_reused`);
 * - every answer is `{ ok: true, operation, result }` or `{ ok: false, operation, error: { code, message, details? } }`,
 *   and `drawsHttpStatus` gives the HTTP status for a refusal.
 *
 * Writes commit through `DrawsStore.create` and `DrawsStore.apply`, which take the same request (request
 * ID, base revision, content hash, actor, operation, time) and answer the same way (accepted, conflict,
 * rejected) as the shared `JobStore.apply`. The Draw book is kept per job beside the job store, as the
 * Schedule store keeps its schedule, so Estimate snapshots and app sync never carry or overwrite it.
 *
 * The Draws rules live in one place: `drawsCommandChange` (parse the command, then `applyDrawCommand`
 * in `src/draws/commands.ts`). Every catalog write runs it, and an app route runs the same catalog
 * operation by name through `runDrawsOperation`, so the app and agents share one rule path.
 */

// ---------------------------------------------------------------------------------------------------------------
// Results and errors

export type DrawsOperationRefusal = { code: string; message: string; details?: Record<string, unknown> };

export type DrawsOperationAnswer =
  | { ok: true; operation: string; result: unknown }
  | { ok: false; operation: string; error: DrawsOperationRefusal };

export class DrawsOperationFailure extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message = messageForCode(code), details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const notFoundCodes = new Set(['unknown_operation', 'unknown_job', 'unknown_draw', 'unknown_line', 'unknown_bill', 'unknown_contingency_row', 'unknown_document']);
const conflictCodes = new Set([
  'stale_base_revision',
  'request_id_reused',
  'book_exists',
  'draw_already_issued',
  'bill_already_attached',
  'duplicate_bill',
  'draw_exists',
  'contingency_row_exists',
]);

/** HTTP status for an answer. The CLI and MCP report the same code without a status. */
export function drawsHttpStatus(answer: DrawsOperationAnswer): number {
  if (answer.ok) return 200;
  const { code } = answer.error;
  if (notFoundCodes.has(code)) return 404;
  if (code === 'base_revision_required') return 428;
  if (conflictCodes.has(code)) return 409;
  if (code === 'invalid_input' || code === 'invalid_actor') return 400;
  if (code === 'document_too_large') return 413;
  if (code === 'store_damaged' || code === 'document_write_unverified') return 503;
  // Well-formed input the Draws rules refuse (ceiling, Contingency, tax, range, duplicate field values…).
  return 422;
}

// ---------------------------------------------------------------------------------------------------------------
// Input schemas: the same small JSON Schema subset as the shared catalog, plus booleans.

export type FieldSchema =
  | { type: 'string'; description: string; pattern?: string; minLength?: number; maxLength?: number; enum?: string[] }
  | { type: 'integer'; description: string; minimum?: number; maximum?: number; nullable?: boolean }
  | { type: 'boolean'; description: string }
  | { type: 'object'; description: string };

export type InputSchema = { properties: Record<string, FieldSchema>; required: string[] };

/** The same ID rule the engine checks on every nested ID, so a stored ID can always be addressed later. */
const idPattern = drawsIdPattern.source;

const id = (description: string): FieldSchema => ({ type: 'string', pattern: idPattern, description });
const cents = (description: string, nullable = false): FieldSchema => ({ type: 'integer', minimum: 0, description, ...(nullable ? { nullable } : {}) });
const bps = (description: string, maximum: number, nullable = false): FieldSchema => ({ type: 'integer', minimum: 0, maximum, description, ...(nullable ? { nullable } : {}) });

const jobIdField = id('Job record ID, such as job-synthetic-1.');
const baseRevisionField: FieldSchema = {
  type: 'integer',
  minimum: 1,
  description: 'Saved Draws revision this change is based on. A write against an older revision is refused with stale_base_revision and changes nothing.',
};
const requestIdField: FieldSchema = {
  type: 'string',
  pattern: idPattern,
  description: 'Idempotency key. Sending the same request again with the same requestId returns the original result; reusing it for a different request is refused with request_id_reused.',
};
const drawIdField = id('Draw ID, such as draft-1.');
const lineIdField = id('Draw line ID, such as ln-foundation.');
const billIdField = id('Vendor bill ID.');

export function jsonSchema(input: InputSchema): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(input.properties)) {
    if (field.type === 'integer') {
      const { nullable, ...rest } = field;
      properties[name] = nullable ? { ...rest, type: ['integer', 'null'] } : rest;
    } else {
      properties[name] = field;
    }
  }
  return { type: 'object', properties, required: input.required, additionalProperties: false };
}

function invalid(field: string, reason: string): never {
  throw new DrawsOperationFailure('invalid_input', `${field}: ${reason}`, { field, reason });
}

function validateInput(definition: DrawsOperationDefinition, raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('input', 'must be an object');
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(definition.input.properties, key)) invalid(key, 'is not an input of this operation');
  }
  for (const name of definition.input.required) {
    if (input[name] !== undefined) continue;
    if (name === 'baseRevision') {
      throw new DrawsOperationFailure('base_revision_required', undefined, { field: name });
    }
    invalid(name, 'is required');
  }
  for (const [name, field] of Object.entries(definition.input.properties)) {
    const value = input[name];
    if (value === undefined) continue;
    if (field.type === 'string') {
      if (typeof value !== 'string') invalid(name, 'must be a string');
      if (field.minLength != null && value.length < field.minLength) invalid(name, `must be at least ${field.minLength} characters`);
      if (field.maxLength != null && value.length > field.maxLength) invalid(name, `must be at most ${field.maxLength} characters`);
      if (field.pattern && !new RegExp(field.pattern).test(value)) invalid(name, 'has characters this field does not allow');
      if (field.enum && !field.enum.includes(value)) invalid(name, `must be one of ${field.enum.join(', ')}`);
    } else if (field.type === 'integer') {
      if (value === null) {
        if (!field.nullable) invalid(name, 'must be a whole number');
        continue;
      }
      // No coercion: "12", 12.5, true and NaN are refused, and 0 stays 0.
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(name, 'must be a whole number');
      if (field.minimum != null && value < field.minimum) invalid(name, `must be at least ${field.minimum}`);
      if (field.maximum != null && value > field.maximum) invalid(name, `must be at most ${field.maximum}`);
    } else if (field.type === 'boolean') {
      if (typeof value !== 'boolean') invalid(name, 'must be true or false');
    } else if (!value || typeof value !== 'object' || Array.isArray(value)) {
      invalid(name, 'must be an object');
    }
  }
  return input;
}

/**
 * Nested objects are strict too: an unknown or misspelled field (say `fundedCent`) is refused with
 * invalid_input instead of being dropped, so a value is never silently lost.
 */
function strictObject(value: unknown, field: string, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field, 'must be an object');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) invalid(`${field}.${key}`, 'is not a field of this object');
  }
  return record;
}

function strictList(value: unknown, field: string, allowed: readonly string[]) {
  if (value === undefined) return;
  if (!Array.isArray(value)) invalid(field, 'must be a list');
  value.forEach((item, index) => strictObject(item, `${field}[${index}]`, allowed));
}

const bookFields = ['jobId', 'customerLabel', 'jobLabel', 'categories', 'lines', 'contingency', 'draws', 'bills'] as const;
const categoryFields = ['categoryId', 'name'] as const;
const lineFields = ['lineId', 'categoryId', 'label', 'approvedCents', 'markupBps', 'manualCostCents', 'overrideCostCents', 'done', 'costCode'] as const;
const contingencyFields = ['label', 'fundedCents'] as const;
const rowFields = ['rowId', 'description', 'amountCents', 'attributedLineId', 'costCode'] as const;
const billFields = ['billId', 'vendorLabel', 'billNumber', 'description', 'amountCents', 'costCode', 'documentSha256', 'document'] as const;
const documentFields = ['fileName', 'mediaType', 'byteLength', 'sha256'] as const;
const billChangeFields = ['vendorLabel', 'billNumber', 'description', 'amountCents', 'costCode'] as const;

function checkNewBookShape(value: unknown) {
  const book = strictObject(value, 'book', bookFields);
  strictList(book.categories, 'book.categories', categoryFields);
  strictList(book.lines, 'book.lines', lineFields);
  if (book.contingency !== undefined && book.contingency !== null) strictObject(book.contingency, 'book.contingency', contingencyFields);
}

function checkNestedShape(type: DrawCommandType, values: Record<string, unknown>) {
  if (type === 'add_contingency_row') strictObject(values.row, 'row', rowFields);
  if (type === 'register_bill') {
    const bill = strictObject(values.bill, 'bill', billFields);
    if (bill.document !== undefined && bill.document !== null) strictObject(bill.document, 'bill.document', documentFields);
  }
  if (type === 'update_bill') strictObject(values.changes, 'changes', billChangeFields);
  if (type === 'attach_bill_document' && values.document !== undefined) strictObject(values.document, 'document', documentFields);
}

// ---------------------------------------------------------------------------------------------------------------
// Actors

/** Same rule as the shared catalog: a kind, and an optional label of up to 120 characters (spaces allowed). */
export function validActor(value: unknown): Actor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.kind !== 'person' && record.kind !== 'agent') return null;
  if (record.label === undefined) return { kind: record.kind };
  if (typeof record.label !== 'string' || record.label.length > 120) return null;
  return record.label.trim() === '' ? { kind: record.kind } : { kind: record.kind, label: record.label };
}

// ---------------------------------------------------------------------------------------------------------------
// The catalog

export type DrawsOperationContext = { store: DrawsStore; actor: Actor; now: () => string; formatInvoiceNumber?: InvoiceNumberFormatter };

export type DrawsOperationDefinition = {
  /** Operation name. It is also the CLI command and the HTTP route `POST /api/operations/<name>`. */
  name: string;
  /** MCP tool name (MCP tool names avoid dots). */
  tool: string;
  title: string;
  description: string;
  access: 'read' | 'write';
  /** True when the write takes baseRevision and requestId. */
  revisioned: boolean;
  /** Where a person does the same thing in the app. */
  app: string;
  /** App HTTP routes that run this same operation, besides `POST /api/operations/<name>`. */
  appRoutes: string[];
  input: InputSchema;
  run: (context: DrawsOperationContext, input: Record<string, unknown>) => unknown;
};

/** The single charge id for a Draw. A replayed or concurrent issue can never produce a second one. */
export function chargeIdFor(jobId: string, drawId: string): string {
  return `chg-${sha256Hex(`${jobId}\u0000${drawId}`).slice(0, 24)}`;
}

function requestHash(operation: string, input: Record<string, unknown>, actor: Actor): string {
  const { requestId: _requestId, ...rest } = input;
  return sha256Hex(canonicalJson({ operation, input: rest, actor }));
}

function historyView(entry: HistoryEntry | undefined) {
  if (!entry) return null;
  return { revision: entry.revision, requestId: entry.requestId, actor: entry.actor, operation: entry.operation, at: entry.at };
}

function drawsFailure(error: unknown): never {
  if (error instanceof DrawsError) throw new DrawsOperationFailure(error.code, messageForCode(error.code), Object.keys(error.details).length > 0 ? error.details : undefined);
  throw error;
}

/** The write request every Draws write sends to the store: its request ID, a hash of the request, and who sent it. */
function writeRequest(context: DrawsOperationContext, name: string, input: Record<string, unknown>) {
  return { requestId: input.requestId as string, contentHash: requestHash(name, input, context.actor), meta: { actor: context.actor, operation: name, at: context.now() } };
}

/** Run a change, turning a Draws rule refusal into an operation refusal; the store then saves nothing. */
function guarded(change: () => DrawsChange): DrawsChange {
  try {
    return change();
  } catch (error) {
    return drawsFailure(error);
  }
}

/** The shared catalog's write answer, plus the book this write saved and any result data (such as an issued charge). */
function writeAnswer(jobId: string, applied: DrawsApplyResult, input: Record<string, unknown>) {
  if (applied.status === 'rejected') {
    if (applied.reason === 'request_id_reused') throw new DrawsOperationFailure('request_id_reused', undefined, { requestId: input.requestId });
    if (applied.reason === 'book_exists') throw new DrawsOperationFailure('book_exists');
    throw new DrawsOperationFailure('unknown_job', undefined, { jobId });
  }
  if (applied.status === 'conflict') {
    throw new DrawsOperationFailure(
      'stale_base_revision',
      `These Draws are at saved revision ${applied.serverRevision}, not ${String(input.baseRevision)}. Nothing was saved. Read the book and apply the change to the current revision.`,
      { baseRevision: input.baseRevision, serverRevision: applied.serverRevision },
    );
  }
  return {
    status: 'accepted',
    replayed: applied.replayed,
    jobId,
    requestId: applied.requestId,
    baseRevision: applied.baseRevision,
    revision: applied.revision,
    latestRevision: applied.latestRevision,
    history: historyView(applied.entry ?? undefined),
    data: applied.data,
    book: applied.book,
    bookRevision: applied.bookRevision,
  };
}

/** A revisioned write: the store checks replay and the base revision, then `change` runs against the saved book. */
function revisionedWrite(context: DrawsOperationContext, name: string, input: Record<string, unknown>, change: (book: DrawBook) => DrawsChange) {
  const jobId = input.jobId as string;
  const request = { ...writeRequest(context, name, input), baseRevision: input.baseRevision as number };
  return writeAnswer(jobId, context.store.apply(jobId, request, (book) => guarded(() => change(book))), input);
}

/** The create: replay is checked first, then a second book for the job is refused with book_exists. */
function createWrite(context: DrawsOperationContext, name: string, input: Record<string, unknown>, build: () => DrawsChange) {
  const jobId = input.jobId as string;
  return writeAnswer(jobId, context.store.create(jobId, writeRequest(context, name, input), () => guarded(build)), input);
}

function readRecord(store: DrawsStore, jobId: string): DrawsRecord {
  const record = store.read(jobId);
  if (!record) throw new DrawsOperationFailure('unknown_job', undefined, { jobId });
  return record;
}

function readOperation(
  name: string,
  title: string,
  description: string,
  app: string,
  properties: Record<string, FieldSchema>,
  read: (record: DrawsRecord, input: Record<string, unknown>, context: DrawsOperationContext) => unknown,
): DrawsOperationDefinition {
  return {
    name,
    tool: name.replace('.', '_'),
    title,
    description,
    access: 'read',
    revisioned: false,
    app,
    appRoutes: [],
    input: { properties: { jobId: jobIdField, ...properties }, required: ['jobId', ...Object.keys(properties).filter((key) => key !== 'query')] },
    run(context, input) {
      const record = readRecord(context.store, input.jobId as string);
      try {
        return { jobId: input.jobId, revision: record.revision, data: read(record, input, context) };
      } catch (error) {
        drawsFailure(error);
      }
    },
  };
}

// ----- base64 (checked by a single pass; no backtracking regular expression)

function isBase64(text: string): boolean {
  if (text.length === 0 || text.length % 4 !== 0) return false;
  let padding = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const isAlphabet =
      (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 43 || code === 47;
    if (code === 61) {
      padding += 1;
      if (index < text.length - 2) return false;
    } else if (!isAlphabet || padding > 0) {
      return false;
    }
  }
  return padding <= 2;
}

const maxBase64Length = Math.ceil(maxBillDocumentBytes / 3) * 4;

/** Decode bill bytes from base64 with size checks before and after decoding. */
export function decodeBillDocument(encoded: string): Uint8Array {
  if (encoded.length === 0) throw new DrawsOperationFailure('document_empty');
  if (encoded.length > maxBase64Length) throw new DrawsOperationFailure('document_too_large', undefined, { maxBytes: maxBillDocumentBytes });
  if (!isBase64(encoded)) invalid('documentBase64', 'must be base64');
  const bytes = new Uint8Array(Buffer.from(encoded, 'base64'));
  if (bytes.byteLength === 0) throw new DrawsOperationFailure('document_empty');
  if (bytes.byteLength > maxBillDocumentBytes) throw new DrawsOperationFailure('document_too_large', undefined, { maxBytes: maxBillDocumentBytes });
  return bytes;
}

// ----- commands

const commandInputs: Record<DrawCommandType, { properties: Record<string, FieldSchema>; required?: string[] }> = {
  create_draft: { properties: { drawId: drawIdField } },
  remove_draft: { properties: { drawId: drawIdField } },
  set_tax_rate: { properties: { drawId: drawIdField, taxRateBps: bps('Tax rate in basis points (825 = 8.25%). 0 is a deliberate no-tax choice; null means not chosen and blocks issue.', 10000, true) } },
  set_line_amount: { properties: { drawId: drawIdField, lineId: lineIdField, currentCents: cents('Amount billed on this line in this Draw, in cents. 0 leaves it unbilled.') } },
  apply_percent_complete: {
    properties: { drawId: drawIdField, lineId: lineIdField, percentCompleteBps: bps('Percent complete in basis points (5000 = 50%). Bills approved × percent − prior billing.', 10000) },
  },
  mark_line_done: { properties: { lineId: lineIdField, done: { type: 'boolean', description: 'True marks the line done; its approved amount and unused allowance are kept.' } } },
  set_manual_cost: { properties: { lineId: lineIdField, manualCostCents: cents('Hand-entered cost to date in cents; null clears it.', true) } },
  set_cost_override: { properties: { lineId: lineIdField, overrideCostCents: cents('Cost basis for the Draw Helper target in cents; null goes back to recorded cost. Status and profit always use recorded cost.', true) } },
  set_markup: { properties: { lineId: lineIdField, markupBps: bps('Desired markup in basis points (2000 = 20%); null means not set.', 1_000_000, true) } },
  rename_line: { properties: { lineId: lineIdField, label: { type: 'string', minLength: 1, maxLength: 200, description: 'New line name for future Draws. Issued packets keep their names.' } } },
  fund_contingency: { properties: { fundedCents: cents('Approved Contingency pool in cents; null means not funded.', true) } },
  add_contingency_row: {
    properties: {
      drawId: drawIdField,
      row: { type: 'object', description: 'Contingency charge: { rowId, description, amountCents, attributedLineId (or null), costCode (or null, up to 80 characters) }.' },
    },
  },
  remove_contingency_row: { properties: { drawId: drawIdField, rowId: id('Contingency row ID.') } },
  register_bill: {
    properties: {
      bill: {
        type: 'object',
        description:
          'Vendor bill: { billId, vendorLabel, billNumber, description, amountCents, costCode?, documentSha256?, document? }. document is { fileName, mediaType, byteLength, sha256 } for an uploaded file.',
      },
      source: { type: 'string', enum: ['synthetic_feed', 'manual_upload'], description: 'Where the bill came from.' },
      documentBase64: {
        type: 'string',
        maxLength: maxBase64Length,
        description: 'Uploaded bill file bytes, base64 encoded (1 byte to 8 MB). The stored copy is read back and checked by length and SHA-256 before the bill is saved.',
      },
    },
    required: ['bill', 'source'],
  },
  attach_bill: { properties: { billId: billIdField, lineId: lineIdField } },
  reassign_bill: { properties: { billId: billIdField, lineId: lineIdField } },
  reject_bill_match: { properties: { billId: billIdField, lineId: lineIdField } },
  detach_bill: { properties: { billId: billIdField } },
  update_bill: {
    properties: {
      billId: billIdField,
      changes: { type: 'object', description: 'Corrected fields of an unattached bill: { vendorLabel?, billNumber?, description?, amountCents?, costCode? }. Omitted fields keep their value.' },
    },
  },
  remove_bill: { properties: { billId: billIdField } },
  attach_bill_document: {
    properties: {
      billId: billIdField,
      documentBase64: {
        type: 'string',
        maxLength: maxBase64Length,
        description: 'The bill file bytes, base64 encoded (1 byte to 8 MB). The SHA-256 and size are computed from these bytes, and the stored copy is read back before the bill is saved.',
      },
      document: { type: 'object', description: 'Optional file name and type: { fileName, mediaType }. byteLength and sha256, if sent, must match the bytes.' },
    },
    required: ['billId', 'documentBase64'],
  },
  issue_draw: {
    properties: {
      drawId: drawIdField,
      issueDate: {
        type: 'string',
        pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$',
        description: 'Business issue date printed on the packet (YYYY-MM-DD, the issuer’s local day). It must be within one day of the moment of issue. Left out, it is the server’s local day.',
      },
    },
    required: ['drawId'],
  },
};

const commandText: Record<DrawCommandType, { title: string; description: string; app: string }> = {
  create_draft: { title: 'Start a draft Draw', description: 'Start a draft Draw with every line at $0.', app: 'Draws: New draft Draw' },
  remove_draft: { title: 'Delete a draft Draw', description: 'Delete an unissued draft Draw and release its Contingency reservation.', app: 'Draws: Delete draft' },
  set_tax_rate: { title: 'Choose the Draw tax rate', description: 'Choose the Draw tax rate in basis points (0 is a deliberate no-tax choice; null means not chosen).', app: 'Draws: Tax rate %' },
  set_line_amount: { title: 'Set a line amount', description: 'Set the amount billed on a fixed-price line in a draft (0 leaves it unbilled).', app: 'Draws sheet: This Draw' },
  apply_percent_complete: { title: 'Bill by percent complete', description: 'Bill a line by percent complete: approved × percent − prior billing.', app: 'Draws sheet: % complete' },
  mark_line_done: { title: 'Mark a line done', description: 'Mark a line done or not done; its approved amount and unused allowance are kept.', app: 'Draws sheet: Done' },
  set_manual_cost: { title: 'Record hand-entered cost', description: 'Record hand-entered cost to date on a line (null clears it). Refused if Draws could not compute its target.', app: 'Draw Helper: Cost entered by hand' },
  set_cost_override: {
    title: 'Override the cost basis',
    description: 'Override the Draw Helper cost basis for a line (null reconnects to recorded cost). The override moves the target and suggestion only; status and profit use recorded cost.',
    app: 'Draw Helper: Override cost basis',
  },
  set_markup: { title: 'Set desired markup', description: 'Set the desired markup in basis points used for the Draw Helper target.', app: 'Draw Helper: Desired markup %' },
  rename_line: { title: 'Rename a line', description: 'Rename a line for future Draws; issued packets keep their labels.', app: 'Estimate line name' },
  fund_contingency: { title: 'Fund Contingency', description: 'Set the approved Contingency pool amount.', app: 'Draws: Approved Contingency' },
  add_contingency_row: { title: 'Add a Contingency charge', description: 'Add a described Contingency charge to a draft, optionally attributed to a line or cost code.', app: 'Draws: Add Contingency row' },
  remove_contingency_row: { title: 'Remove a Contingency charge', description: 'Remove a Contingency charge from a draft.', app: 'Draws: Contingency row Remove' },
  register_bill: {
    title: 'Add a vendor bill',
    description: 'Add a vendor bill to the invoice lookup (synthetic feed or manual upload with its file). Duplicates by file, or by vendor and bill number ignoring case, spaces and punctuation, are refused.',
    app: 'Vendor bills: Add a bill by hand',
  },
  attach_bill: { title: 'Attach a vendor bill', description: 'Accept a suggested match or attach a looked-up bill to a line.', app: 'Vendor bills: Accept / Attach to' },
  reassign_bill: { title: 'Move a vendor bill', description: 'Move an attached bill to a different line.', app: 'Vendor bills: Attach to' },
  reject_bill_match: { title: 'Reject a bill match', description: 'Reject a line for a bill; an attached bill on that line becomes unresolved.', app: 'Vendor bills: Reject' },
  detach_bill: { title: 'Return a bill to unresolved', description: 'Return an attached bill to unresolved costs.', app: 'Vendor bills: Return to unresolved' },
  update_bill: {
    title: 'Correct a vendor bill',
    description: 'Correct the vendor, number, description, amount or cost code of an unattached bill. The corrected bill is checked for duplicates again.',
    app: 'Vendor bills: Edit',
  },
  remove_bill: { title: 'Remove a vendor bill', description: 'Remove an unattached bill from the invoice lookup, for example one entered by mistake.', app: 'Vendor bills: Remove' },
  attach_bill_document: {
    title: 'Add a file to a vendor bill',
    description: 'Store the file behind a bill that has none yet. Its SHA-256 comes from the bytes, and a file already on another bill is refused as a duplicate.',
    app: 'Vendor bills: Attach file',
  },
  issue_draw: { title: 'Issue a Draw', description: 'Issue a draft: check limits, number it, and freeze its packet and single charge.', app: 'Draws: Issue Draw, then Confirm issue' },
};

function registerBillWithDocument(current: DrawBook, input: Record<string, unknown>, context: DrawsOperationContext, command: DrawCommand): DrawBook {
  if (command.type !== 'register_bill') throw new Error('unreachable');
  const encoded = input.documentBase64;
  const bill = command.bill as unknown as Record<string, unknown>;
  if (encoded === undefined) {
    // A fingerprint without stored bytes would point at nothing and block the real file as a duplicate later.
    if ((bill.document !== undefined && bill.document !== null) || (bill.documentSha256 !== undefined && bill.documentSha256 !== null)) {
      throw new DrawsOperationFailure('document_invalid', 'A bill with a file fingerprint or file details needs its file bytes in documentBase64. Add the bill without them, then attach the file.');
    }
    return applyDrawCommand(current, command, commandContext(context, ''));
  }
  if (command.source !== 'manual_upload') invalid('documentBase64', 'is only accepted for manual_upload bills');
  const bytes = decodeBillDocument(encoded as string);
  const sha256 = sha256Bytes(bytes);
  if (bill.documentSha256 != null && bill.documentSha256 !== sha256) throw new DrawsOperationFailure('document_digest_mismatch', undefined, { sha256 });
  const given = bill.document as Partial<BillDocument> | null | undefined;
  if (given != null && typeof given === 'object' && given.byteLength !== undefined && given.byteLength !== bytes.byteLength) {
    throw new DrawsOperationFailure('document_invalid', 'The file size does not match the bytes sent.', { byteLength: bytes.byteLength });
  }
  const document = given ?? { fileName: `bill-${sha256.slice(0, 12)}`, mediaType: 'application/octet-stream', byteLength: bytes.byteLength, sha256 };
  // registerBill checks every document field; a partial or wrong record is refused there.
  const withDocument: DrawCommand = { ...command, bill: { ...command.bill, documentSha256: sha256, document: document as BillDocument } };
  const book = applyDrawCommand(current, withDocument, commandContext(context, ''));
  // Keep the bytes only once the bill itself is accepted, and confirm the stored copy reads back.
  storeBillBytes(context, book.jobId, bytes);
  return book;
}

function storeBillBytes(context: DrawsOperationContext, jobId: string, bytes: Uint8Array) {
  try {
    context.store.writeBillDocument(jobId, bytes);
  } catch (error) {
    if (error instanceof Error && error.message === 'document_write_unverified') throw new DrawsOperationFailure('document_write_unverified');
    throw error;
  }
}

/** Attach a file to an existing bill: the fingerprint and size always come from the bytes sent. */
function attachDocumentWithBytes(current: DrawBook, values: Record<string, unknown>, context: DrawsOperationContext): DrawBook {
  const bytes = decodeBillDocument(values.documentBase64 as string);
  const sha256 = sha256Bytes(bytes);
  const given = (values.document ?? {}) as Partial<BillDocument>;
  if (given.sha256 !== undefined && given.sha256 !== sha256) throw new DrawsOperationFailure('document_digest_mismatch', undefined, { sha256 });
  if (given.byteLength !== undefined && given.byteLength !== bytes.byteLength) {
    throw new DrawsOperationFailure('document_invalid', 'The file size does not match the bytes sent.', { byteLength: bytes.byteLength });
  }
  const document: BillDocument = {
    fileName: typeof given.fileName === 'string' ? given.fileName : `bill-${sha256.slice(0, 12)}`,
    mediaType: typeof given.mediaType === 'string' ? given.mediaType : 'application/octet-stream',
    byteLength: bytes.byteLength,
    sha256,
  };
  const command: DrawCommand = { type: 'attach_bill_document', billId: values.billId as string, document };
  const book = applyDrawCommand(current, command, commandContext(context, ''));
  storeBillBytes(context, book.jobId, bytes);
  return book;
}

function commandContext(context: DrawsOperationContext, requestId: string, chargeId = '') {
  return { actor: context.actor, requestId, now: context.now(), chargeId, formatInvoiceNumber: context.formatInvoiceNumber };
}

/**
 * The Draws rules for one write command, in one place: check the nested input, parse the command, then
 * apply it to the saved book with `applyDrawCommand`. Uploaded bill files are stored only after the bill
 * itself is accepted. Every catalog write runs this; an app route reaches it through `runDrawsOperation`.
 * Throws `DrawsError` or `DrawsOperationFailure` to refuse; nothing is saved then.
 */
export function drawsCommandChange(type: DrawCommandType, book: DrawBook, values: Record<string, unknown>, context: DrawsOperationContext): DrawsChange {
  checkNestedShape(type, values);
  if (type === 'attach_bill_document') return { book: attachDocumentWithBytes(book, values, context), data: null };
  const spec = commandInputs[type];
  const fields: Record<string, unknown> = { type };
  for (const key of Object.keys(spec.properties)) if (key !== 'documentBase64' && key in values) fields[key] = values[key];
  const command = parseDrawCommand(fields);
  if (command.type === 'register_bill') return { book: registerBillWithDocument(book, values, context, command), data: null };
  const chargeId = command.type === 'issue_draw' ? chargeIdFor(book.jobId, command.drawId) : '';
  const next = applyDrawCommand(book, command, commandContext(context, values.requestId as string, chargeId));
  if (command.type === 'issue_draw') {
    const issue = findDraw(next, command.drawId).issue;
    return {
      book: next,
      data: { chargeId: issue?.chargeId, invoiceNumber: issue?.invoiceNumber, drawNumber: issue?.drawNumber, issuedAt: issue?.issuedAt, issueDate: issue?.snapshot.issueDate, snapshot: issue?.snapshot },
    };
  }
  return { book: next, data: null };
}

const commandOperations: DrawsOperationDefinition[] = drawCommandTypes.map((type) => {
  const spec = commandInputs[type];
  const text = commandText[type];
  const name = `draws.${type}`;
  return {
    name,
    tool: `draws_${type}`,
    title: text.title,
    description: text.description,
    access: 'write',
    revisioned: true,
    app: text.app,
    appRoutes: [],
    input: {
      properties: { jobId: jobIdField, baseRevision: baseRevisionField, requestId: requestIdField, ...spec.properties },
      required: ['jobId', 'baseRevision', 'requestId', ...(spec.required ?? Object.keys(spec.properties))],
    },
    run(context, input) {
      return revisionedWrite(context, name, input, (book) => drawsCommandChange(type, book, input, context));
    },
  };
});

export const drawsOperations: readonly DrawsOperationDefinition[] = [
  {
    name: 'draws.create_book',
    tool: 'draws_create_book',
    title: 'Create the Draw book',
    description: 'Create the Draw book for a job from its accepted estimate lines and Contingency amount, as saved revision 1. A second book for the same job is refused with book_exists.',
    access: 'write',
    revisioned: false,
    app: 'Estimate accepted: Draws opens',
    appRoutes: [],
    input: {
      properties: { jobId: jobIdField, requestId: requestIdField, book: { type: 'object', description: 'New Draw book: jobId, labels, categories, lines and Contingency, with no Draws or bills.' } },
      required: ['jobId', 'requestId', 'book'],
    },
    run(context, input) {
      return createWrite(context, 'draws.create_book', input, () => {
        checkNewBookShape(input.book);
        const book = parseNewBook(input.book);
        if (book.jobId !== input.jobId) throw new DrawsError('book_job_mismatch');
        return { book, data: null };
      });
    },
  },
  ...commandOperations,
  readOperation('draws.get_book', 'Read the Draw book', 'Read the Draw book, its revision and the Contingency balance.', 'Draws screen', {}, (record) => ({
    book: record.book,
    contingency: contingencyLedger(record.book),
    unresolved: unresolvedBills(record.book),
  })),
  readOperation(
    'draws.get_draw',
    'Read one Draw',
    'Read one Draw with Draw Helper rows, totals and anything blocking issue.',
    'Draws sheet and Draw Helper',
    { drawId: drawIdField },
    (record, input) => {
      const drawId = input.drawId as string;
      return {
        draw: findDraw(record.book, drawId),
        helperRows: drawHelperRows(record.book, drawId),
        totals: drawTotals(record.book, drawId),
        blockers: issueBlockers(record.book, drawId),
        contingency: contingencyLedger(record.book),
      };
    },
  ),
  readOperation('draws.reprint_packet', 'Reprint an issued packet', 'Reprint an issued Draw packet exactly as issued.', 'Draws: Issued packet', { drawId: drawIdField }, (record, input) =>
    reprintPacket(record.book, input.drawId as string),
  ),
  readOperation('draws.suggest_bill_matches', 'Suggest bill matches', 'Suggest Draw Helper lines for a vendor bill.', 'Vendor bills: Review matches', { billId: billIdField }, (record, input) =>
    suggestMatches(record.book, input.billId as string),
  ),
  readOperation(
    'draws.lookup_bills',
    'Look up vendor bills',
    'Search the invoice lookup by vendor, number, description or cost code.',
    'Vendor bills: Invoice lookup',
    { query: { type: 'string', maxLength: 200, description: 'Search text. Empty lists every bill.' } },
    (record, input) => lookupBills(record.book, typeof input.query === 'string' ? input.query : ''),
  ),
  readOperation('draws.read_bill_document', 'Read a bill file', "Read an uploaded bill's file record and its bytes (base64), checked against the stored SHA-256.", 'Vendor bills: file', { billId: billIdField }, (record, input, context) => {
    const bill = record.book.bills.find((item) => item.billId === input.billId);
    if (!bill) throw new DrawsError('unknown_bill', { billId: input.billId });
    if (!bill.documentSha256) throw new DrawsError('unknown_document', { billId: bill.billId });
    let bytes: Uint8Array | null;
    try {
      bytes = context.store.readBillDocument(record.book.jobId, bill.documentSha256);
    } catch {
      throw new DrawsOperationFailure('store_damaged');
    }
    if (!bytes) throw new DrawsError('unknown_document', { billId: bill.billId });
    return { billId: bill.billId, document: bill.document, sha256: bill.documentSha256, bytesBase64: Buffer.from(bytes).toString('base64') };
  }),
  readOperation('draws.unresolved_costs', 'List unresolved costs', 'List vendor bills not yet counted on any line.', 'Vendor bills: unresolved', {}, (record) => unresolvedBills(record.book)),
  readOperation('draws.history', 'Read Draws history', 'List writes with revision, request id and person or agent.', 'Draws history', {}, (record) => record.history),
];

export function findDrawsOperation(name: string): DrawsOperationDefinition | undefined {
  return drawsOperations.find((operation) => operation.name === name || operation.tool === name);
}

/** The catalog without its handlers, in the same shape as the shared catalog view. */
export function drawsCatalogView() {
  return drawsOperations.map((operation) => ({
    name: operation.name,
    title: operation.title,
    description: operation.description,
    access: operation.access,
    revisioned: operation.revisioned,
    idempotent: true,
    app: operation.app,
    http: [`POST /api/operations/${operation.name}`, ...operation.appRoutes],
    cli: `projects ${operation.name}`,
    mcpTool: operation.tool,
    inputSchema: jsonSchema(operation.input),
  }));
}

export type DrawsRunOptions = { now?: () => string; formatInvoiceNumber?: InvoiceNumberFormatter };

/** Run one Draws operation. Every way in (HTTP, CLI, MCP, the app) ends here. */
export function runDrawsOperation(store: DrawsStore, name: string, rawInput: unknown, actor: unknown, options: DrawsRunOptions = {}): DrawsOperationAnswer {
  const definition = findDrawsOperation(name);
  if (!definition) return { ok: false, operation: name, error: { code: 'unknown_operation', message: messageForCode('unknown_operation'), details: { name } } };
  try {
    const checkedActor = validActor(actor);
    if (!checkedActor) throw new DrawsOperationFailure('invalid_actor');
    const input = validateInput(definition, rawInput ?? {});
    const context: DrawsOperationContext = { store, actor: checkedActor, now: options.now ?? (() => new Date().toISOString()), formatInvoiceNumber: options.formatInvoiceNumber };
    return { ok: true, operation: definition.name, result: definition.run(context, input) };
  } catch (error) {
    if (error instanceof DrawsOperationFailure) {
      const refusal: DrawsOperationRefusal = { code: error.code, message: error.message };
      if (error.details) refusal.details = error.details;
      return { ok: false, operation: definition.name, error: refusal };
    }
    if (error instanceof DrawsError) {
      return { ok: false, operation: definition.name, error: { code: error.code, message: messageForCode(error.code), ...(Object.keys(error.details).length ? { details: error.details } : {}) } };
    }
    if (error instanceof Error && error.message === 'store_damaged') {
      return { ok: false, operation: definition.name, error: { code: 'store_damaged', message: messageForCode('store_damaged') } };
    }
    if (error instanceof Error && error.message === 'invalid_id') {
      return { ok: false, operation: definition.name, error: { code: 'invalid_input', message: messageForCode('invalid_id') } };
    }
    throw error;
  }
}

