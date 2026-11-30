import { applyDrawCommand, drawCommandTypes, parseDrawCommand, type DrawCommandType } from '../src/draws/commands.ts';
import { contingencyLedger, drawHelperRows, drawTotals, findDraw, issueBlockers, parseNewBook } from '../src/draws/engine.ts';
import { DrawsError, errorMessage, type Actor } from '../src/draws/model.ts';
import { canonicalJson, reprintPacket, sha256Hex, type InvoiceNumberFormatter } from '../src/draws/packet.ts';
import { lookupBills, suggestMatches, unresolvedBills } from '../src/draws/vendor-bills.ts';
import { isDrawsStorageId, type DrawsRecord, type DrawsStore } from './draws-store.ts';

/**
 * Draws operations: one definition per read or write, shared by the app's local API and the
 * agent routes (CLI and MCP), so people and agents get the same validation, records and results.
 *
 * Writes require `requestId` and (except creating a book) `baseRevision`:
 * - a missing `baseRevision` is refused with 428 `precondition_required`;
 * - a stale `baseRevision` is refused with 409 `stale_revision`;
 * - repeating a `requestId` with the same payload returns the first result (`replayed: true`)
 *   without applying it again; reusing it with a different payload is 409 `request_id_reused`.
 */

export type OperationSuccess = { ok: true; status: 200 | 201; revision: number; replayed: boolean; data: unknown };
export type OperationFailure = { ok: false; status: 400 | 404 | 409 | 422 | 428; code: string; message: string; details?: Record<string, unknown> };
export type OperationResult = OperationSuccess | OperationFailure;

export type OperationOptions = { now?: () => string; formatInvoiceNumber?: InvoiceNumberFormatter };

export type DrawsOperation = {
  name: string;
  kind: 'read' | 'write';
  summary: string;
  /** Input fields beyond `jobId` (and `requestId`/`baseRevision` for writes). */
  fields: string[];
  run: (store: DrawsStore, input: Record<string, unknown>, actor: Actor, options: OperationOptions) => OperationResult;
};

const conflictCodes = new Set(['book_exists', 'draw_already_issued', 'bill_already_attached', 'duplicate_bill', 'draw_exists', 'contingency_row_exists']);
const notFoundCodes = new Set(['unknown_job', 'unknown_draw', 'unknown_line', 'unknown_bill', 'unknown_contingency_row']);

function fail(status: OperationFailure['status'], code: string, details?: Record<string, unknown>): OperationFailure {
  return { ok: false, status, code, message: errorMessage(new DrawsError(code)), ...(details ? { details } : {}) };
}

function fromError(error: unknown): OperationFailure {
  if (error instanceof DrawsError) {
    const status = conflictCodes.has(error.code) ? 409 : notFoundCodes.has(error.code) ? 404 : 422;
    return { ok: false, status, code: error.code, message: errorMessage(error), details: error.details };
  }
  throw error;
}

function validActor(actor: unknown): actor is Actor {
  const value = actor as Actor | null;
  return !!value && (value.kind === 'person' || value.kind === 'agent') && isDrawsStorageId(value.id);
}

/** The single charge id for a Draw. A replayed or concurrent issue can never produce a second one. */
export function chargeIdFor(jobId: string, drawId: string): string {
  return `chg-${sha256Hex(`${jobId}\u0000${drawId}`).slice(0, 24)}`;
}

function payloadHash(operation: string, input: Record<string, unknown>, actor: Actor): string {
  const { requestId: _requestId, ...rest } = input;
  return sha256Hex(canonicalJson({ operation, input: rest, actor }));
}

type WriteStep = (record: DrawsRecord | null, input: Record<string, unknown>, actor: Actor, options: OperationOptions, requestId: string) => { record: DrawsRecord; data: unknown; status: 200 | 201 };

function writeOperation(name: string, summary: string, fields: string[], step: WriteStep, needsBaseRevision = true): DrawsOperation {
  return {
    name,
    kind: 'write',
    summary,
    fields,
    run(store, input, actor, options) {
      const jobId = input.jobId;
      const requestId = input.requestId;
      if (!isDrawsStorageId(jobId)) return fail(400, 'invalid_job_id');
      if (!isDrawsStorageId(requestId)) return fail(400, 'invalid_request_id');
      if (!validActor(actor)) return fail(400, 'invalid_actor');
      const hash = payloadHash(name, input, actor);
      return store.update<OperationResult>(jobId, (current) => {
        const earlier = current?.journal[requestId];
        if (earlier) {
          if (earlier.payloadHash !== hash || earlier.operation !== name) {
            return { record: null, value: fail(409, 'request_id_reused', { requestId }) };
          }
          return { record: null, value: { ok: true, status: 200, revision: earlier.revision, replayed: true, data: earlier.data } };
        }
        if (needsBaseRevision) {
          if (input.baseRevision === undefined || input.baseRevision === null) return { record: null, value: fail(428, 'precondition_required') };
          if (!current) return { record: null, value: fail(404, 'unknown_job') };
          if (input.baseRevision !== current.revision) {
            return { record: null, value: fail(409, 'stale_revision', { baseRevision: input.baseRevision, currentRevision: current.revision }) };
          }
        }
        let next: ReturnType<WriteStep>;
        try {
          next = step(current, input, actor, options, requestId);
        } catch (error) {
          return { record: null, value: fromError(error) };
        }
        const at = options.now?.() ?? new Date().toISOString();
        next.record.journal[requestId] = { operation: name, payloadHash: hash, revision: next.record.revision, data: next.data };
        next.record.history.push({ requestId, operation: name, revision: next.record.revision, actor, at });
        return { record: next.record, value: { ok: true, status: next.status, revision: next.record.revision, replayed: false, data: next.data } };
      });
    },
  };
}

function readOperation(name: string, summary: string, fields: string[], read: (record: DrawsRecord, input: Record<string, unknown>) => unknown): DrawsOperation {
  return {
    name,
    kind: 'read',
    summary,
    fields,
    run(store, input) {
      if (!isDrawsStorageId(input.jobId)) return fail(400, 'invalid_job_id');
      const record = store.read(input.jobId);
      if (!record) return fail(404, 'unknown_job');
      try {
        return { ok: true, status: 200, revision: record.revision, replayed: false, data: read(record, input) };
      } catch (error) {
        return fromError(error);
      }
    },
  };
}

function text(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== 'string') throw new DrawsError('command_field_invalid', { field });
  return value;
}

const commandFields: Record<DrawCommandType, string[]> = {
  create_draft: ['drawId'],
  remove_draft: ['drawId'],
  set_tax_rate: ['drawId', 'taxRateBps'],
  set_line_amount: ['drawId', 'lineId', 'currentCents'],
  apply_percent_complete: ['drawId', 'lineId', 'percentCompleteBps'],
  mark_line_done: ['lineId', 'done'],
  set_manual_cost: ['lineId', 'manualCostCents'],
  set_cost_override: ['lineId', 'overrideCostCents'],
  set_markup: ['lineId', 'markupBps'],
  rename_line: ['lineId', 'label'],
  fund_contingency: ['fundedCents'],
  add_contingency_row: ['drawId', 'row'],
  remove_contingency_row: ['drawId', 'rowId'],
  register_bill: ['bill', 'source'],
  attach_bill: ['billId', 'lineId'],
  reassign_bill: ['billId', 'lineId'],
  reject_bill_match: ['billId', 'lineId'],
  detach_bill: ['billId'],
  issue_draw: ['drawId'],
};

const commandSummaries: Record<DrawCommandType, string> = {
  create_draft: 'Start a draft Draw with every line at $0.',
  remove_draft: 'Delete an unissued draft Draw and release its Contingency reservation.',
  set_tax_rate: 'Choose the Draw tax rate in basis points (0 is a deliberate no-tax choice; null means not chosen).',
  set_line_amount: 'Set the amount billed on a fixed-price line in a draft (0 leaves it unbilled).',
  apply_percent_complete: 'Bill a line by percent complete: approved × percent − prior billing.',
  mark_line_done: 'Mark a line done or not done; its approved amount and unused allowance are kept.',
  set_manual_cost: 'Record hand-entered cost to date on a line (null clears it).',
  set_cost_override: 'Override the Draw Helper cost basis for a line (null reconnects to recorded cost).',
  set_markup: 'Set the desired markup in basis points used for the Draw Helper target.',
  rename_line: 'Rename a line for future Draws; issued packets keep their labels.',
  fund_contingency: 'Set the approved Contingency pool amount.',
  add_contingency_row: 'Add a described Contingency charge to a draft, optionally attributed to a line or cost code.',
  remove_contingency_row: 'Remove a Contingency charge from a draft.',
  register_bill: 'Add a vendor bill to the invoice lookup (synthetic feed or manual upload); duplicates are refused.',
  attach_bill: 'Accept a suggested match or attach a looked-up bill to a line.',
  reassign_bill: 'Move an attached bill to a different line.',
  reject_bill_match: 'Reject a line for a bill; an attached bill on that line becomes unresolved.',
  detach_bill: 'Return an attached bill to unresolved costs.',
  issue_draw: 'Issue a draft: check limits, number it, and freeze its packet and single charge.',
};

const commandOperations = drawCommandTypes.map((type) =>
  writeOperation(`draws.${type}`, commandSummaries[type], commandFields[type], (current, input, actor, options, requestId) => {
    if (!current) throw new DrawsError('unknown_job');
    const command = parseDrawCommand({ ...pick(input, commandFields[type]), type });
    const chargeId = command.type === 'issue_draw' ? chargeIdFor(current.book.jobId, command.drawId) : '';
    const book = applyDrawCommand(current.book, command, {
      actor,
      requestId,
      now: options.now?.() ?? new Date().toISOString(),
      chargeId,
      formatInvoiceNumber: options.formatInvoiceNumber,
    });
    const record: DrawsRecord = { ...current, revision: current.revision + 1, book };
    if (command.type === 'issue_draw') {
      const issue = findDraw(book, command.drawId).issue;
      return { record, status: 200, data: { chargeId: issue?.chargeId, invoiceNumber: issue?.invoiceNumber, drawNumber: issue?.drawNumber, snapshot: issue?.snapshot } };
    }
    return { record, status: 200, data: null };
  }),
);

function pick(input: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) if (field in input) out[field] = input[field];
  return out;
}

export const drawsOperations: DrawsOperation[] = [
  writeOperation(
    'draws.create_book',
    'Create the Draw book for a job from its accepted estimate lines and Contingency amount.',
    ['book'],
    (current, input) => {
      if (current) throw new DrawsError('book_exists');
      const book = parseNewBook(input.book);
      if (book.jobId !== input.jobId) throw new DrawsError('book_job_mismatch');
      return { record: { revision: 1, book, journal: {}, history: [] }, status: 201, data: null };
    },
    false,
  ),
  ...commandOperations,
  readOperation('draws.get_book', 'Read the Draw book, its revision and the Contingency balance.', [], (record) => ({
    book: record.book,
    contingency: contingencyLedger(record.book),
    unresolved: unresolvedBills(record.book),
  })),
  readOperation('draws.get_draw', 'Read one Draw with Draw Helper rows, totals and anything blocking issue.', ['drawId'], (record, input) => {
    const drawId = text(input, 'drawId');
    const draw = findDraw(record.book, drawId);
    return {
      draw,
      helperRows: drawHelperRows(record.book, drawId),
      totals: drawTotals(record.book, drawId),
      blockers: issueBlockers(record.book, drawId),
      contingency: contingencyLedger(record.book),
    };
  }),
  readOperation('draws.reprint_packet', 'Reprint an issued Draw packet exactly as issued.', ['drawId'], (record, input) =>
    reprintPacket(record.book, text(input, 'drawId')),
  ),
  readOperation('draws.suggest_bill_matches', 'Suggest Draw Helper lines for a vendor bill.', ['billId'], (record, input) =>
    suggestMatches(record.book, text(input, 'billId')),
  ),
  readOperation('draws.lookup_bills', 'Search the invoice lookup by vendor, number, description or cost code.', ['query'], (record, input) =>
    lookupBills(record.book, typeof input.query === 'string' ? input.query : ''),
  ),
  readOperation('draws.unresolved_costs', 'List vendor bills not yet counted on any line.', [], (record) => unresolvedBills(record.book)),
  readOperation('draws.history', 'List writes with revision, request id and person or agent.', [], (record) => record.history),
];

const byName = new Map(drawsOperations.map((operation) => [operation.name, operation]));

export function runDrawsOperation(
  store: DrawsStore,
  name: string,
  input: Record<string, unknown>,
  actor: Actor,
  options: OperationOptions = {},
): OperationResult {
  const operation = byName.get(name);
  if (!operation) return fail(404, 'unknown_operation', { name });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail(400, 'input_invalid');
  return operation.run(store, input, actor, options);
}
