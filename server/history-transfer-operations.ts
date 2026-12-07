/**
 * The Draw history transfer: carry a job's submitted Draws, their earlier versions and filed originals into a new
 * Draw book, with the submitted cents kept as they were billed. See `src/draws/history-transfer.ts` for the rules.
 *
 * Four operations, in order of use:
 * 1. `draws.keep_history_original` stores one filed original under its SHA-256 in the bill document store. It writes
 *    no record, so sending it again changes nothing. One file per call keeps each request within the request limit.
 * 2. `draws.check_history` checks the whole declared history and answers every figure and its `historyDigest`.
 *    It writes nothing.
 * 3. `draws.import_history` runs the same check, refuses unless the history is the one reviewed (`reviewedDigest`),
 *    and creates the Draw book in one store write. The same request again answers `replayed: true`.
 * 4. `draws.read_history_original` reads a filed original the book refers to, checked against its SHA-256.
 *
 * The transfer never creates a job, an invoice, a Projects paper, a contract signing, a payment or a waiver, and it
 * records no acceptance date. A job that already has a Draw book, including one from `estimate.accept`, is refused.
 */
import { buildHistoryBook, historyDigest, type StoredOriginal } from '../src/draws/history-transfer.ts';
import { findDraw } from '../src/draws/engine.ts';
import { isFiledOriginal, maxBillDocumentBytes, type CarriedOriginal } from '../src/draws/model.ts';
import { jobIdField, readJobOrThrow, requestIdField, type FieldSchema, type OperationContext, type OperationDefinition, type Workflow } from './catalog.ts';
import {
  bookFromEstimate, chargeIdFor, decodeBillDocument, drawsContext, drawsFailure, DrawsRefusal, guarded, heldDrawsSave, maxBase64Length, readOperation,
  requireOwner, storeBillBytes, writeAnswer, writeRequest,
} from './draws-operations.ts';
import { sha256Bytes, type DrawsStore } from './draws-store.ts';
import type { StoredJob } from './job-store.ts';

const sha256Field: FieldSchema = { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'SHA-256 of the file bytes, 64 lowercase hex characters.' };
const revisionField: FieldSchema = {
  type: 'integer', minimum: 1,
  description: 'The job’s saved estimate revision the history was mapped to (the revision estimate.import recorded). A different saved revision is refused with history_job_changed.',
};
const historyField: FieldSchema = {
  type: 'object',
  description: 'The declared history: { taxBasis: "line_amounts_include_tax", taxRateBps (the estimate rate, or null when the source does not state it), sourceAcceptedOn: null, contingencyFundedCents, lines: [{ lineId, approvedCents, closed?: { sourceRef, evidence } }], changeOrders: [{ changeOrderId, number, description, amountCents, taxable (or null), approvedBy, approvedOn, attributedLineId, costCode, approval?: { method: "verbal" | "written", recordedBy, signature: null, evidence }, billedOnLines?: { basis: "row_link" | "ledger_coverage", sourceRef, evidence, rows: [{ drawId, lineId, cents }] } }], draws: [{ drawId, drawNumber, submittedOn, submittedAt?, original: { fileName, mediaType, byteLength, sha256, sourceRevision? }, entries: [{ lineId, currentCents, note? }], contingencyRows: [{ rowId, description, amountCents, taxable (or null), attributedLineId, costCode }], customerChargeCents, subtotalCents, taxCents, taxRateBps (or null), approvedThen?: [{ lineId, approvedCents }], changeOrderIdsThen, contingencyFundedThen, earlierVersions: [{ submittedOn, original, customerChargeCents }] }], draft: null | { drawId, entries, contingencyRows }, archivedFigures?: [{ label, cents (signed), status: "recorded" | "approved" | "pending", sourceRef, evidence }] }. Every amount is whole cents as billed; nothing is recalculated. When the source records hold no file for a submitted revision, its original is { unavailable: true, sourceRevision, evidence }; when they do not state a Draw’s tax split, its subtotalCents and taxCents are both null, and its rows keep no present-day tax choice. Missing is never zero and never filled in. Change-order cents billed inside line rows are declared row by row from a source row link or a frozen ledger debit replayed against the frozen caps (matching totals are not a basis) and must equal each line’s overage exactly; they move that billing limit from the order to the line, so nothing bills twice. Closed lines are carried finished with no release to Contingency. Archived figures are kept as sourced history only, never as a pool, balance or acceptance. The draft is kept exactly as saved (persisting transfer.carriedDraftId as its drawId, or null when no working draft was carried); amounts past a limit are listed as held. Any of these, a missing original or an unstated tax fact sets a billing hold: no Draw issues, no invoice is issued for the job, and no active contract signing or new operative contract is accepted.',
};

/** Refusal codes of this workflow with their own status; every other Draws rule refusal is 422. */
const historyRefusals: Record<string, number> = {
  book_exists: 409,
  forbidden: 403,
  history_job_changed: 409,
  history_review_changed: 409,
  history_original_unavailable: 404,
  unknown_draw: 404,
  unknown_document: 404,
  document_too_large: 413,
  document_write_unverified: 503,
  document_write_busy: 423,
  draws_save_busy: 423,
};

/** What is stored for one original: its size, nothing, or bytes that no longer match their SHA-256. */
function storedOriginal(store: DrawsStore, jobId: string, sha256: string): StoredOriginal {
  try {
    return store.readBillDocument(jobId, sha256)?.byteLength ?? null;
  } catch {
    return 'damaged';
  }
}

/** The job, at the reviewed revision, with no Draw book; and the book its saved estimate gives, before the history. */
function transferBasis(context: OperationContext, input: Record<string, unknown>) {
  const jobId = input.jobId as string;
  const job: StoredJob = readJobOrThrow(context.store, jobId);
  if (drawsContext(context).store.read(jobId)) throw new DrawsRefusal('book_exists', 'This job already has a Draw book, so its history cannot be carried in. Nothing was saved.', { jobId });
  if (job.revision !== input.expectedEstimateRevision) {
    throw new DrawsRefusal('history_job_changed', undefined, { jobId, expectedEstimateRevision: input.expectedEstimateRevision, serverRevision: job.revision });
  }
  const { prices: _prices, ...base } = bookFromEstimate(job, null, 'fixed_price', new Set());
  return { jobId, estimateRevision: job.revision, base };
}

function build(context: OperationContext, input: Record<string, unknown>, requestId: string, at: string) {
  const { jobId, estimateRevision, base } = transferBasis(context, input);
  const store = drawsContext(context).store;
  try {
    const built = buildHistoryBook(input.history, {
      jobId, estimateRevision, base, requestId, at, actor: context.actor, today: context.today(),
      stored: (sha256) => storedOriginal(store, jobId, sha256),
      chargeIdFor: (drawId) => chargeIdFor(jobId, drawId),
    });
    return { ...built, estimateRevision, historyDigest: built.book.transfer!.historyDigest };
  } catch (error) {
    return drawsFailure(error);
  }
}

const keepOriginal: OperationDefinition = {
  name: 'draws.keep_history_original',
  tool: 'draws_keep_history_original',
  title: 'Keep a filed Draw original',
  description: 'Store one filed original of a submitted Draw or an earlier version (1 byte to 8 MB) under its SHA-256, before draws.import_history refers to it. Writes no record: sending the same file again changes nothing. Refused with book_exists once the job has a Draw book, unless that file is already kept. Owner only.',
  access: 'write',
  revisioned: false,
  idempotent: true,
  destructive: false,
  subject: 'job',
  app: 'Agents only: the Draw history transfer',
  appRoutes: [],
  input: {
    properties: {
      jobId: jobIdField,
      sha256: sha256Field,
      byteLength: { type: 'integer', minimum: 1, maximum: maxBillDocumentBytes, description: 'Size of the file in bytes.' },
      documentBase64: { type: 'string', maxLength: maxBase64Length, description: 'The file bytes, base64 encoded.' },
    },
    required: ['jobId', 'sha256', 'byteLength', 'documentBase64'],
  },
  run(context, input) {
    requireOwner(context);
    const jobId = input.jobId as string;
    readJobOrThrow(context.store, jobId);
    const draws = drawsContext(context);
    const bytes = decodeBillDocument(input.documentBase64 as string);
    const sha256 = sha256Bytes(bytes);
    if (sha256 !== input.sha256) throw new DrawsRefusal('document_digest_mismatch', undefined, { sha256 });
    if (bytes.byteLength !== input.byteLength) throw new DrawsRefusal('document_invalid', 'The file size does not match the bytes sent.', { byteLength: bytes.byteLength });
    const before = storedOriginal(draws.store, jobId, sha256);
    const kept = before === bytes.byteLength;
    if (!kept && draws.store.read(jobId)) {
      throw new DrawsRefusal('book_exists', 'This job already has a Draw book. A filed original can only be added before its history is carried in.', { jobId });
    }
    storeBillBytes(draws, jobId, bytes);
    return { jobId, sha256, byteLength: bytes.byteLength, alreadyKept: kept };
  },
};

const checkHistory: OperationDefinition = {
  name: 'draws.check_history',
  tool: 'draws_check_history',
  title: 'Check a Draw history transfer',
  description: 'Check a declared Draw history against the job’s saved estimate and its kept originals, and answer what draws.import_history would save: each Draw’s submitted total, subtotal and tax beside the tax Projects would calculate, prior billed, billed to date and left to bill; each line’s approved, billed, draft and left cents; Contingency; the draft and its issue blockers; and the historyDigest to review. Writes nothing.',
  access: 'read',
  revisioned: false,
  idempotent: true,
  destructive: false,
  subject: 'job',
  app: 'Agents only: the Draw history transfer',
  appRoutes: [],
  input: { properties: { jobId: jobIdField, expectedEstimateRevision: revisionField, history: historyField }, required: ['jobId', 'expectedEstimateRevision', 'history'] },
  run(context, input) {
    const { summary, estimateRevision, historyDigest: digest } = build(context, input, 'check', context.now());
    return { jobId: input.jobId, estimateRevision, historyDigest: digest, expected: summary };
  },
};

const importHistory: OperationDefinition = {
  name: 'draws.import_history',
  tool: 'draws_import_history',
  title: 'Carry a Draw history in',
  description: 'Create the job’s Draw book from its checked history in one write: submitted Draws as issued with their filed originals and no invoice, earlier versions, approved change orders, the saved draft, and the saved estimate revision locked as the billing basis, marked as a transfer with no acceptance date. Refused with history_review_changed unless reviewedDigest is the historyDigest from draws.check_history. The same requestId and body answers replayed: true. Owner only.',
  access: 'write',
  revisioned: false,
  idempotent: true,
  destructive: false,
  subject: 'job',
  app: 'Agents only: the Draw history transfer',
  appRoutes: [],
  input: {
    properties: {
      jobId: jobIdField,
      requestId: requestIdField,
      expectedEstimateRevision: revisionField,
      reviewedDigest: { ...sha256Field, description: 'The historyDigest from the reviewed draws.check_history answer.' },
      history: historyField,
    },
    required: ['jobId', 'requestId', 'expectedEstimateRevision', 'reviewedDigest', 'history'],
  },
  run(context, input) {
    requireOwner(context);
    const jobId = input.jobId as string;
    const draws = drawsContext(context);
    const request = writeRequest(draws, 'draws.import_history', input);
    const applied = heldDrawsSave(jobId, () => draws.store.create(jobId, request, () => guarded(() => {
      const digest = historyDigest(jobId, input.expectedEstimateRevision as number, input.history);
      transferBasis(context, input);
      if (digest !== input.reviewedDigest) throw new DrawsRefusal('history_review_changed', undefined, { historyDigest: digest, reviewedDigest: input.reviewedDigest });
      const built = build(context, input, input.requestId as string, request.meta.at);
      return { book: built.book, data: { historyDigest: built.historyDigest, estimateRevision: built.estimateRevision, draws: built.summary.draws.length, draft: built.summary.draft?.drawId ?? null } };
    })));
    return writeAnswer(context.store, jobId, applied, input);
  },
};

/**
 * The original a Draw refers to: its current submission, or the earlier version with this SHA-256. The current
 * submission can be one the source records hold no file for; an earlier version without a file has no SHA-256 to ask by.
 */
function referencedOriginal(draw: ReturnType<typeof findDraw>, sha256: string | undefined): { version: 'current' | 'earlier'; submittedOn: string; original: CarriedOriginal } | null {
  const current = draw.issue?.original;
  if (!current) return null;
  if (sha256 === undefined || (isFiledOriginal(current) && sha256 === current.sha256)) return { version: 'current', submittedOn: draw.issue!.snapshot.issueDate, original: current };
  const earlier = (draw.priorIssues ?? []).find((prior) => isFiledOriginal(prior.original) && prior.original.sha256 === sha256);
  return earlier ? { version: 'earlier', submittedOn: earlier.issueDate, original: earlier.original! } : null;
}

const readOriginal = readOperation(
  'draws.read_history_original',
  'Read a filed Draw original',
  'Read the filed original of a Draw carried from earlier records, or of one of its earlier versions by sha256, with its bytes (base64) checked against the SHA-256. Refused with unknown_document when the Draw has no such original, and history_original_unavailable when its file is missing or does not match, or (reason not_in_source) when the Draw was carried without one.',
  'Draws: a carried Draw’s Packet view, Open or Download the filed original',
  { drawId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$', description: 'Draw ID.' }, sha256: { ...sha256Field, description: 'An earlier version’s SHA-256. Left out, the current submission.' } },
  (record, input, context) => {
    const draw = findDraw(record.book, input.drawId as string);
    const found = referencedOriginal(draw, input.sha256 as string | undefined);
    if (!found) throw new DrawsRefusal('unknown_document', 'This Draw has no filed original with that SHA-256.', { drawId: draw.drawId, sha256: input.sha256 ?? null });
    const { original, version, submittedOn } = found;
    if (!isFiledOriginal(original)) {
      throw new DrawsRefusal('history_original_unavailable', `Draw ${draw.issue!.drawNumber} was carried without its original: the source records hold no file for revision ${original.sourceRevision}. Projects keeps no copy and makes none in its place.`,
        { drawId: draw.drawId, drawNumber: draw.issue!.drawNumber, sourceRevision: original.sourceRevision, reason: 'not_in_source' });
    }
    const details = { drawId: draw.drawId, drawNumber: draw.issue!.drawNumber, fileName: original.fileName, sha256: original.sha256 };
    let bytes: Uint8Array | null;
    try {
      bytes = context.store.readBillDocument(record.book.jobId, original.sha256);
    } catch {
      throw new DrawsRefusal('history_original_unavailable', `The filed original ${original.fileName} of Draw ${details.drawNumber} does not match its SHA-256, so it is not shown. Restore it from a backup.`, { ...details, reason: 'damaged' });
    }
    if (!bytes) throw new DrawsRefusal('history_original_unavailable', `The filed original ${original.fileName} of Draw ${details.drawNumber} is not stored. Restore it from a backup.`, { ...details, reason: 'missing' });
    if (bytes.byteLength !== original.byteLength) {
      throw new DrawsRefusal('history_original_unavailable', `The filed original ${original.fileName} of Draw ${details.drawNumber} is not the recorded size, so it is not shown. Restore it from a backup.`, { ...details, reason: 'damaged' });
    }
    return {
      ...details, version, submittedOn, document: original,
      mediaType: original.mediaType, byteLength: original.byteLength, bytesBase64: Buffer.from(bytes).toString('base64'),
    };
  },
  ['drawId'],
);

export const historyTransferOperations: readonly OperationDefinition[] = [keepOriginal, checkHistory, importHistory, readOriginal];

export const historyTransferWorkflow: Workflow = { name: 'draws-history', operations: historyTransferOperations, refusals: historyRefusals, defaultRefusalStatus: 422 };
