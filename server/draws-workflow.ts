/**
 * Shared Draws workflow core decoupled from `node:fs` via runtime ports (`server/runtime-ports.ts`).
 *
 * Used by both local Node (`server/draws-operations.ts`) and Cloudflare Workers (`cloudflare/hosted-operations.ts`)
 * so acceptance, lock/read, working draft creation/editing/notes/reopen, draft-queue history, and refusal codes
 * execute through one single business engine and catalog definition.
 */
import type { BillingSettings } from '../src/billing/model.ts';
import { wordingField } from '../src/billing/wording-fields.ts';
import {
  proposalAllowanceDisclosureFromWording,
  proposalAllowanceDisclosurePaperId,
  proposalPaper,
  proposalPaperReadiness,
  type ProposalAllowanceDisclosureInput,
  type ProposalPaperDocument,
} from '../src/documents/proposal-paper.ts';
import { applyDrawCommand, drawCommandTypes, parseDrawCommand, type DrawCommand, type DrawCommandType } from '../src/draws/commands.ts';
import { findChangeOrder } from '../src/draws/change-orders.ts';
import {
  acceptedDrawTaxRate,
  activeLineRelease,
  assertBookComputable,
  bookLineTaxChoices,
  contingencyLedger,
  costPlusEntries,
  customerDrawUsage,
  drawHelperRows,
  drawTotals,
  entryCents,
  findDraw,
  findLine,
  issueBlockers,
  lineFinishTransferCents,
  parseNewBook,
} from '../src/draws/engine.ts';
import {
  changeOrdersCategoryId,
  drawItemFields,
  DrawsError,
  drawsIdPattern,
  errorMessage,
  formatMoney,
  isBillingHeld,
  isDrawsId,
  localBusinessDate,
  maxBillDocumentBytes,
  maxChangeOrderScopeLength,
  maxLineNoteLength,
  messageForCode,
  type AcceptedEstimatePacket,
  type Actor,
  type BillDocument,
  type Draw,
  type DrawAuthorization,
  type DrawBook,
  type DrawGroup,
  type DrawLine,
  type DrawPricing,
} from '../src/draws/model.ts';
import { ownerContractAmounts, ownerItemHostDays } from '../src/draws/owner-items.ts';
import { buildDraftPacketPreview, sha256Hex } from '../src/draws/packet.ts';
import { heldHistoryView, lineFinish, wholeJobFigures } from '../src/draws/sheet-figures.ts';
import {
  acceptedLineMarkup,
  emptyAllowanceItems,
  formatCents,
  groupedEstimateAmounts,
  projectLine,
  readEstimateDraft,
  type StructuredEstimate,
} from '../src/estimate/model.ts';
import { templates } from '../src/estimate/templates.ts';
import { buildPacket, estimatePacketDigest, groupedEstimateEntries, ownerEstimateItems, type Packet } from '../src/jobs/packet.ts';
import { canonicalJson } from '../src/jobs/revision.ts';
import {
  historyView,
  invalid,
  jobIdField,
  OperationFailure,
  readJobOrThrow,
  requestHash,
  requestIdField,
  type FieldSchema,
  type OperationContext,
  type OperationDefinition,
  type Workflow,
} from './catalog.ts';
import { createDrawsGetBookOperation, createEstimateLockStatusOperation } from './draws-read.ts';
import { estimateLockState } from './estimate-lock-core.ts';
import { hashBytes, type JobStore, type StoredJob } from './job-store-types.ts';
import {
  readAcceptedEstimatePacket,
  revisionBook,
  type BusinessDatePort,
  type DatedScheduleReadPort,
  type DrawsApplyResult,
  type DrawsChange,
  type DrawsRecord,
  type DrawsSettingsReadPort,
  type DrawsStorePort,
  type KeptProposalPaperPort,
  type PaperProfilePort,
  type WordingDatabaseView,
} from './runtime-ports.ts';

// ---------------------------------------------------------------------------------------------------------------
// Refusals

/** A Draws refusal: an operation refusal whose message, when not given, is the Draws wording for its code. */
export class DrawsRefusal extends OperationFailure {
  constructor(code: string, message = messageForCode(code), details?: Record<string, unknown>) {
    super(code, message, details);
  }
}

/** Draws refusal codes with their own status. Every other Draws rule refusal (ceiling, Contingency, tax...) is 422. */
export const drawsRefusals: Record<string, number> = {
  unknown_draw: 404,
  unknown_line: 404,
  owner_item_not_billable: 409,
  customer_furnished_not_billable: 409,
  unknown_bill: 404,
  unknown_contingency_row: 404,
  unknown_change_order: 404,
  unknown_document: 404,
  book_exists: 409,
  draw_already_issued: 409,
  draw_issued_locked: 409,
  line_finish_owner_required: 403,
  forbidden: 403,
  customer_draw_confirmation_stale: 409,
  customer_draw_exists: 409,
  customer_draw_not_active: 409,
  line_finish_confirmation_stale: 409,
  line_finish_state_changed: 409,
  final_draw_exists: 409,
  final_draw_issued: 409,
  final_other_drafts_open: 409,
  bill_already_attached: 409,
  duplicate_bill: 409,
  draw_exists: 409,
  contingency_row_exists: 409,
  change_order_exists: 409,
  change_order_not_draft: 409,
  change_order_not_approved: 409,
  change_order_billed: 409,
  change_order_has_costs: 409,
  change_order_document_exists: 409,
  change_order_void: 409,
  change_order_row_fixed: 409,
  estimate_not_accepted: 409,
  estimate_incomplete: 409,
  cost_plus_markup_exact: 409,
  estimate_already_unlocked: 409,
  estimate_revision_changed: 409,
  estimate_line_billed: 409,
  estimate_line_in_use: 409,
  estimate_pricing_fixed: 409,
  grouped_item_cost_plus: 409,
  unknown_customer: 404,
  invoice_not_void: 409,
  later_draw_issued: 409,
  reopened_draw_later_open: 409,
  draw_invoice_exists: 409,
  draw_invoice_changed: 409,
  invoice_number_taken: 409,
  document_too_large: 413,
  invoice_text_unsupported: 422,
  proposal_text_unsupported: 422,
  document_write_unverified: 503,
  document_write_busy: 423,
  draws_save_busy: 423,
  draw_invoice_not_saved: 503,
  paper_not_saved: 503,
  paper_file_damaged: 500,
  paper_render_failed: 500,
  logo_digest_mismatch: 500,
  logo_unavailable: 503,
  acceptance_setup_required: 409,
  draw_transferred_original: 409,
};

/** Turn a Draws engine refusal into an operation refusal; anything else is thrown as it is. */
export function drawsFailure(error: unknown): never {
  if (error instanceof DrawsError) {
    const message = error.code === 'final_other_drafts_open' && Array.isArray(error.details.drawIds)
      ? `Issue or delete these drafts before issuing the Final Draw: ${error.details.drawIds.join(', ')}.`
      : errorMessage(error);
    throw new DrawsRefusal(error.code, message, Object.keys(error.details).length > 0 ? error.details : undefined);
  }
  throw error;
}

// ---------------------------------------------------------------------------------------------------------------
// Input schemas

const idPattern = drawsIdPattern.source;

const id = (description: string): FieldSchema => ({ type: 'string', pattern: idPattern, description });
const cents = (description: string, nullable = false): FieldSchema => ({ type: 'integer', minimum: 0, description, ...(nullable ? { nullable } : {}) });
const bps = (description: string, maximum: number, nullable = false): FieldSchema => ({ type: 'integer', minimum: 0, maximum, description, ...(nullable ? { nullable } : {}) });

export const drawsBaseRevisionField: FieldSchema = {
  type: 'integer',
  minimum: 1,
  description: 'Saved Draws revision this change is based on (from draws.get_book). A write against an older revision is refused with stale_base_revision and changes nothing.',
};
export const drawIdField = id('Draw ID, such as draft-1.');
export const lineIdField = id('Draw line ID (the estimate line ID or approved change order ID it came from).');
export const billIdField = id('Vendor bill ID.');
export const changeOrderIdField = id('Change order ID.');
const taxChoiceField: FieldSchema = { type: 'boolean', description: 'True means Taxable; false means Not taxable.' };
const lineFinishFields = {
  drawId: drawIdField,
  lineId: lineIdField,
  confirmedRevision: { ...drawsBaseRevisionField, description: 'The saved revision in the owner’s quote. Keep this unchanged on retries.' },
  confirmedCents: cents('The exact cents confirmed by the owner from draws.line_finish_quote.'),
};
const customerDrawFields = {
  customerDrawId: id('Stable ID for this customer draw, retained on replay and used to reverse it.'),
  confirmedRevision: lineFinishFields.confirmedRevision,
};

export function strictObject(value: unknown, field: string, allowed: readonly string[]): Record<string, unknown> {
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

const bookFields = ['jobId', 'pricing', 'customerLabel', 'jobLabel', 'categories', 'lines', 'contingency', 'draws', 'bills', 'taxRateBps', 'amountsIncludeTax'] as const;
const categoryFields = ['categoryId', 'name'] as const;
const lineFields = ['lineId', 'pricing', 'categoryId', 'label', 'approvedCents', 'markupBps', 'markupMicroPercent', 'manualCostCents', 'overrideCostCents', 'done', 'costCode', 'taxable'] as const;
const contingencyFields = ['label', 'fundedCents'] as const;
const rowFields = ['rowId', 'description', 'amountCents', 'attributedLineId', 'costCode', 'taxable'] as const;
const billFields = ['billId', 'vendorLabel', 'billNumber', 'description', 'amountCents', 'costCode', 'documentSha256', 'document'] as const;
const documentFields = ['fileName', 'mediaType', 'byteLength', 'sha256'] as const;
const billChangeFields = ['vendorLabel', 'billNumber', 'description', 'amountCents', 'costCode'] as const;
const changeOrderChangeFields = ['description', 'amountCents', 'attributedLineId', 'costCode', 'taxable', 'scheduleImpactDays', 'scope'] as const;

export function checkNewBookShape(value: unknown) {
  const book = strictObject(value, 'book', bookFields);
  strictList(book.categories, 'book.categories', categoryFields);
  strictList(book.lines, 'book.lines', lineFields);
  if (book.contingency !== undefined && book.contingency !== null) strictObject(book.contingency, 'book.contingency', contingencyFields);
}

function checkTaxable(value: Record<string, unknown>, field: string, required: boolean) {
  if ((required || value.taxable !== undefined) && typeof value.taxable !== 'boolean') invalid(field, 'choose true (Taxable) or false (Not taxable)');
}

function checkNestedShape(type: DrawCommandType, values: Record<string, unknown>) {
  if (type === 'add_contingency_row') checkTaxable(strictObject(values.row, 'row', rowFields), 'row.taxable', true);
  if (type === 'register_bill') {
    const bill = strictObject(values.bill, 'bill', billFields);
    if (bill.document !== undefined && bill.document !== null) strictObject(bill.document, 'bill.document', documentFields);
  }
  if (type === 'update_bill') strictObject(values.changes, 'changes', billChangeFields);
  if (type === 'add_change_order') checkTaxable(strictObject(values.changeOrder, 'changeOrder', ['changeOrderId', 'pricing', ...changeOrderChangeFields]), 'changeOrder.taxable', true);
  if (type === 'update_change_order') checkTaxable(strictObject(values.changes, 'changes', changeOrderChangeFields), 'changes.taxable', false);
  if (type === 'attach_change_order_document') strictObject(values.document, 'document', ['fileName', 'mediaType']);
  if (type === 'attach_bill_document' && values.document !== undefined) strictObject(values.document, 'document', documentFields);
}

// ---------------------------------------------------------------------------------------------------------------
// Base64 & write helpers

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

export const maxBase64Length = Math.ceil(maxBillDocumentBytes / 3) * 4;

/** Decode bill bytes from base64 with size checks before and after decoding. */
export function decodeBillDocument(encoded: string): Uint8Array {
  if (encoded.length === 0) throw new DrawsRefusal('document_empty');
  if (encoded.length > maxBase64Length) throw new DrawsRefusal('document_too_large', undefined, { maxBytes: maxBillDocumentBytes });
  if (!isBase64(encoded)) invalid('documentBase64', 'must be base64');
  const bytes = new Uint8Array(Buffer.from(encoded, 'base64'));
  if (bytes.byteLength === 0) throw new DrawsRefusal('document_empty');
  if (bytes.byteLength > maxBillDocumentBytes) throw new DrawsRefusal('document_too_large', undefined, { maxBytes: maxBillDocumentBytes });
  return bytes;
}

export type DrawsPortContext = {
  store: DrawsStorePort;
  actor: Actor;
  now: () => string;
  requireVoidDrawInvoice?: (draw: Draw) => void;
  invoiceId?: string;
  authorization?: DrawAuthorization;
  changeOrderAuthorization?: DrawAuthorization;
  lineTransferOwner?: boolean;
};

/** The single charge id for a Draw. A replayed or concurrent issue can never produce a second one. */
export function chargeIdFor(jobId: string, drawId: string): string {
  return `chg-${sha256Hex(`${jobId}\u0000${drawId}`).slice(0, 24)}`;
}

/** The write request every Draws write sends to the store: its request ID, a hash of the request, and who sent it. */
export function writeRequest(context: Pick<DrawsPortContext, 'actor' | 'now'>, name: string, input: Record<string, unknown>) {
  return {
    requestId: input.requestId as string,
    contentHash: requestHash(name, input, context.actor),
    meta: { actor: context.actor, operation: name, at: context.now() },
  };
}

/** Run a change, turning a Draws rule refusal into an operation refusal; the store then saves nothing. */
export function guarded(change: () => DrawsChange): DrawsChange {
  try {
    return change();
  } catch (error) {
    return drawsFailure(error);
  }
}

/** A job with no Draw book: unknown, or a Prospect whose estimate is not accepted yet. */
export function noBook(jobs: JobStore | null, jobId: string): never {
  if (jobs?.readJob(jobId)) {
    throw new DrawsRefusal(
      'estimate_not_accepted',
      `Job ${jobId} is still a Prospect: its estimate is not accepted, so it has no Draws yet. Accept the estimate first (estimate.accept).`,
      { jobId },
    );
  }
  throw new DrawsRefusal('unknown_job', undefined, { jobId });
}

/** Older books omitted fixed-price terms. Expose the defaults without rewriting saved revisions or packets. */
export function bookView(book: DrawBook): DrawBook {
  const choices = bookLineTaxChoices(book);
  return {
    ...book,
    pricing: book.pricing ?? 'fixed_price',
    taxRateBps: acceptedDrawTaxRate(book),
    lines: book.lines.map((line) => {
      const taxable = choices.get(line.lineId);
      return { ...line, pricing: line.pricing ?? 'fixed_price', ...(taxable == null ? {} : { taxable }) };
    }),
  };
}

/** The shared catalog's write answer, plus the book this write saved and any result data. */
export function writeAnswer(jobs: JobStore | null, jobId: string, applied: DrawsApplyResult, input: Record<string, unknown>) {
  if (applied.status === 'rejected') {
    if (applied.reason === 'request_id_reused') throw new DrawsRefusal('request_id_reused', undefined, { requestId: input.requestId });
    if (applied.reason === 'book_exists') throw new DrawsRefusal('book_exists');
    return noBook(jobs, jobId);
  }
  if (applied.status === 'conflict') {
    throw new DrawsRefusal(
      'stale_base_revision',
      `These Draws are at saved revision ${applied.serverRevision}, not ${String(input.baseRevision)}. Nothing was saved. Read the book and apply the change to the current revision.`,
      { baseRevision: input.baseRevision, serverRevision: applied.serverRevision },
    );
  }
  const entry = applied.entry;
  return {
    status: 'accepted',
    replayed: applied.replayed,
    jobId,
    requestId: applied.requestId,
    baseRevision: applied.baseRevision,
    revision: applied.revision,
    latestRevision: applied.latestRevision,
    history: entry ? historyView({ revision: entry.revision, opId: entry.requestId, actor: entry.actor, operation: entry.operation, at: entry.at }) : null,
    data: applied.data,
    book: bookView(applied.book),
    bookRevision: applied.bookRevision,
  };
}

export function heldDrawsSave(jobId: string, write: () => DrawsApplyResult): DrawsApplyResult {
  try {
    return write();
  } catch (error) {
    if ((error as { drawsSaveHeld?: unknown } | null)?.drawsSaveHeld !== true) throw error;
    throw Object.assign(new DrawsRefusal('draws_save_busy', undefined, { jobId }), { cause: error });
  }
}

export function revisionedWrite(
  jobs: JobStore | null,
  context: DrawsPortContext,
  name: string,
  input: Record<string, unknown>,
  change: (book: DrawBook) => DrawsChange,
) {
  const jobId = input.jobId as string;
  const request = { ...writeRequest(context, name, input), baseRevision: input.baseRevision as number };
  return writeAnswer(jobs, jobId, heldDrawsSave(jobId, () => context.store.apply(jobId, request, (book) => guarded(() => change(book)))), input);
}

export function readDrawsRecord(jobs: JobStore | null, store: DrawsStorePort, jobId: string): DrawsRecord {
  const record = store.read(jobId);
  if (!record) return noBook(jobs, jobId);
  return record;
}

export function storeBillBytes(context: Pick<DrawsPortContext, 'store'>, jobId: string, bytes: Uint8Array) {
  try {
    context.store.writeBillDocument(jobId, bytes);
  } catch (error) {
    if (error instanceof Error && error.message === 'document_write_unverified') throw new DrawsRefusal('document_write_unverified');
    if (error instanceof Error && error.message === 'document_write_busy') {
      throw Object.assign(new DrawsRefusal('document_write_busy'), { cause: error.cause });
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Command definitions

export const commandInputs: Record<DrawCommandType, { properties: Record<string, FieldSchema>; required?: string[] }> = {
  create_draft: { properties: { drawId: drawIdField } },
  remove_draft: { properties: { drawId: drawIdField } },
  mark_draw_final: { properties: { drawId: drawIdField, final: { type: 'boolean', description: 'True marks this draft Final; false unmarks it.' } } },
  set_tax_rate: { properties: { drawId: drawIdField, taxRateBps: bps('Obsolete. Draws take the rate from the accepted estimate.', 10000, true) } },
  apply_suggestion: { properties: { drawId: drawIdField, lineId: lineIdField } },
  set_line_amount: { properties: { drawId: drawIdField, lineId: lineIdField, currentCents: cents('Amount billed on this line in this Draw, in cents. 0 leaves it unbilled.') } },
  bill_remainder: { properties: { drawId: drawIdField, lineId: lineIdField } },
  set_line_note: { properties: { drawId: drawIdField, lineId: lineIdField, note: { type: 'string', maxLength: maxLineNoteLength, description: 'Note for this line on this Draw. An empty string clears it.' } } },
  apply_percent_complete: {
    properties: { drawId: drawIdField, lineId: lineIdField, percentCompleteBps: bps('Percent complete in basis points (5000 = 50%). Bills approved × percent − prior billing.', 10000) },
  },
  mark_line_done: { properties: { lineId: lineIdField, done: { type: 'boolean', description: 'Done for lines outside fixed-price transfers. False also reopens a legacy line with no recorded release.' } } },
  finish_line: { properties: lineFinishFields },
  reopen_line: { properties: lineFinishFields },
  record_customer_draw: {
    properties: {
      ...customerDrawFields,
      sourceLineId: { type: 'string', pattern: drawsIdPattern.source, nullable: true, description: 'A source from draws.get_book customerDrawSources, or null for Contingency.' },
      confirmedAvailableCents: cents('The displayed saved availability for the selected source.'),
      amountCents: cents('The positive exact cents the owner confirmed.'),
      description: { type: 'string', description: 'What the customer paid for, up to 160 characters.' },
      date: { type: 'string', description: 'The customer purchase date, YYYY-MM-DD.' },
    },
  },
  reverse_customer_draw: {
    properties: {
      ...customerDrawFields,
      confirmedCents: cents('The original customer draw amount the owner confirmed returning.'),
    },
  },
  set_manual_cost: { properties: { lineId: lineIdField, manualCostCents: cents('Hand-entered cost to date in cents; null clears it.', true) } },
  set_cost_override: { properties: { lineId: lineIdField, overrideCostCents: cents('Cost basis for the Draw Helper target in cents; null goes back to recorded cost. Status and profit always use recorded cost.', true) } },
  set_markup: { properties: { lineId: lineIdField, markupBps: bps('Desired markup in basis points (2000 = 20%); null means not set.', 1_000_000, true) } },
  rename_line: { properties: { lineId: lineIdField, label: { type: 'string', minLength: 1, maxLength: 200, description: 'New line name for future Draws. Issued packets keep their names.' } } },
  fund_contingency: { properties: { fundedCents: cents('Approved Contingency pool in cents; null means not funded.', true) } },
  add_contingency_row: {
    properties: {
      drawId: drawIdField,
      row: { type: 'object', description: 'Contingency charge: { rowId, description, amountCents, taxable (required boolean), attributedLineId (or null), costCode (or null, up to 80 characters) }.' },
    },
  },
  choose_contingency_tax: { properties: { drawId: drawIdField, rowId: id('Contingency row ID.'), taxable: taxChoiceField } },
  remove_contingency_row: { properties: { drawId: drawIdField, rowId: id('Contingency row ID.') } },
  add_change_order: {
    properties: {
      changeOrder: { type: 'object', description: 'Draft change order: { changeOrderId, description, amountCents, taxable (required boolean), pricing? (fixed_price), attributedLineId?, costCode?, scheduleImpactDays? (whole days or null), scope? (text or null) }.' },
    },
  },
  update_change_order: {
    properties: {
      changeOrderId: changeOrderIdField,
      changes: { type: 'object', description: 'Draft changes: { description?, amountCents?, taxable? (boolean), attributedLineId?, costCode?, scheduleImpactDays? (whole days or null), scope? (text or null) }. Omitted fields are kept. Null clears attribution, code, days or scope.' },
    },
  },
  choose_change_order_tax: { properties: { changeOrderId: changeOrderIdField, taxable: taxChoiceField } },
  remove_change_order: { properties: { changeOrderId: changeOrderIdField } },
  approve_change_order: {
    properties: {
      changeOrderId: changeOrderIdField,
      approvedBy: { type: 'string', minLength: 1, maxLength: 200, description: 'Name of the customer who approved this outside Projects.' },
      approvedOn: { type: 'string', description: 'Approval day in YYYY-MM-DD, today or earlier.' },
      scheduleImpactDays: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, nullable: true, description: 'Optional schedule impact in whole days. Null clears it.' },
      scope: { type: 'string', maxLength: maxChangeOrderScopeLength, nullable: true, description: 'Optional longer scope for the printed order. Null clears it.' },
    },
    required: ['changeOrderId', 'approvedBy', 'approvedOn'],
  },
  void_change_order: {
    properties: {
      changeOrderId: changeOrderIdField,
      reason: { type: 'string', minLength: 1, maxLength: 300, description: 'Reason to keep in the change order’s void record.' },
    },
  },
  attach_change_order_document: {
    properties: {
      changeOrderId: changeOrderIdField,
      documentBase64: { type: 'string', maxLength: maxBase64Length, description: 'Signed copy bytes, base64 encoded (1 byte to 8 MB).' },
      document: { type: 'object', description: 'File details: { fileName, mediaType }. SHA-256 and length come from the bytes.' },
    },
  },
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
      billToCustomerId: id('Billing customer the Draw’s invoice is billed to (from billing.list_customers). Left out, the invoice bills the job’s customer name with no address.'),
    },
    required: ['drawId'],
  },
  reopen_draw: { properties: { drawId: drawIdField } },
};

export const commandText: Record<DrawCommandType, { title: string; description: string; app: string }> = {
  create_draft: { title: 'Start a draft Draw', description: 'Start a draft Draw with every line at $0. Refused while a Final Draw is issued.', app: 'Draws: New draft in the header line' },
  remove_draft: { title: 'Delete a draft Draw', description: 'Delete an unissued draft Draw and release its Contingency reservation.', app: 'Draws: Delete draft… under the totals, then confirm' },
  mark_draw_final: { title: 'Mark or unmark a Final Draw', description: 'Set or clear the Final mark on a draft. Only one draft per job may be Final.', app: 'Agents only until the Final Draws screen controls are added' },
  set_tax_rate: { title: 'Obsolete Draw tax rate edit', description: 'Refuses with tax_rate_from_estimate. Change the rate on the estimate and accept it again.', app: 'Draws totals: accepted tax rate (read-only)' },
  apply_suggestion: { title: 'Bill the suggested amount', description: 'Apply the Draw Helper suggestion calculated on the saved revision. Refused on a closed line or when no amount is suggested.', app: 'Draw Helper pane: Bill suggested' },
  set_line_amount: { title: 'Set a line amount', description: 'Set the amount billed on a line in a draft (0 leaves it unbilled). Cost-Plus limits sum the counted entries’ gross prices, with no cap at the estimate.', app: 'Draws sheet: This Draw' },
  bill_remainder: { title: 'Bill the remainder', description: 'Set this draft’s amount to the line’s billing limit less prior billing. On a fixed-price line this sets 100% complete.', app: 'Draws sheet: This Draw menu, Remainder' },
  set_line_note: { title: 'Set a Draw line note', description: 'Set or clear the note on one line of a draft Draw. Charged lines carry the note into the issued packet.', app: 'Draws sheet: Note, or the line panel on a phone' },
  apply_percent_complete: { title: 'Bill by percent complete', description: 'Bill a fixed-price line by percent complete: approved × percent − prior billing. Cost-Plus lines take an amount.', app: 'Draws sheet: %' },
  mark_line_done: { title: 'Set Done for a line outside fixed-price transfers', description: 'Set Done without moving money or reopen a legacy line with no release. For a fixed-price finish use draws.line_finish_quote and draws.finish_line.', app: 'Draws sheet: Done' },
  finish_line: { title: 'Finish a fixed-price line', description: 'With the owner’s confirmed quote, finish a line and release its unused amount to Contingency, preserving its original bid and saved billing.', app: 'Draws sheet: Line item finished' },
  reopen_line: { title: 'Reopen a finished fixed-price line', description: 'With the owner’s confirmed quote, return its exact release from available Contingency and reopen billing. A shortfall leaves the line finished.', app: 'Draws sheet: Reopen line' },
  record_customer_draw: { title: 'Record a customer draw', description: 'With the owner’s confirmation from draws.get_book, reserve exact cents from a fixed-price bid line or Contingency for a customer purchase.', app: 'Draws: Customer draws, Add customer draw from' },
  reverse_customer_draw: { title: 'Reverse a customer draw', description: 'Return the exact confirmed customer draw to working availability and retain its original receipt and reversal in history.', app: 'Draws: Customer draws, Reverse' },
  set_manual_cost: { title: 'Record hand-entered cost', description: 'Record hand-entered cost to date on a line (null clears it). Refused if Draws could not compute its target.', app: 'Draw Helper pane: Cost entered by hand' },
  set_cost_override: {
    title: 'Override the cost basis',
    description: 'Override the Draw Helper cost basis for a line (null reconnects to recorded cost). The override moves the target and suggestion only; status and profit use recorded cost.',
    app: 'Draw Helper pane: Cost to figure from',
  },
  set_markup: { title: 'Set desired markup', description: 'Set the desired markup in basis points used for a fixed-price Draw Helper target. Cost-Plus markup is fixed at acceptance.', app: 'Draw Helper pane: Markup %' },
  rename_line: { title: 'Rename a line', description: 'Rename a line for future Draws; issued packets keep their labels.', app: 'Agents only for now' },
  fund_contingency: { title: 'Fund Contingency', description: 'Set the approved Contingency pool amount.', app: 'Draws: the Contingency figure in the header line, then Approved Contingency' },
  add_contingency_row: { title: 'Add a Contingency charge', description: 'Add a described Contingency charge to a draft with an explicit tax choice, optionally attributed to a line or cost code.', app: 'Draws sheet: add in the Contingency band or its pane. The charge appears under its named line when visible, otherwise in the band.' },
  choose_contingency_tax: { title: 'Choose tax for a saved Contingency charge', description: 'Supply the missing tax choice for a draft Contingency charge saved before line tax.', app: 'Draws: Contingency charge pane, Tax' },
  remove_contingency_row: { title: 'Remove a Contingency charge', description: 'Remove a Contingency charge from a draft.', app: 'Draws sheet: Remove on a Contingency charge, or Remove in its pane' },
  add_change_order: { title: 'Draft a change order', description: 'Add a positive, fixed-price draft change order to this job’s register.', app: 'Draws sheet: Change orders band, New change order, Amount, Add. The row appears under its named line when visible, otherwise in the band.' },
  update_change_order: { title: 'Edit a change order', description: 'Edit a draft change order’s description, amount, attribution, tax choice, schedule impact or scope.', app: 'Draws: Change order pane, draft fields. The row moves under its named line when visible, otherwise to the Change orders band.' },
  choose_change_order_tax: { title: 'Choose tax for a saved approved change order', description: 'Supply the missing tax choice for an approved change order saved before line tax.', app: 'Draws: approved Change order pane, Tax' },
  remove_change_order: { title: 'Remove a draft change order', description: 'Remove a draft from the change order register.', app: 'Draws: Change order pane, Remove' },
  approve_change_order: { title: 'Record a change order approval', description: 'Record the approval and lock the schedule impact and scope with the new numbered order.', app: 'Draws: Change order pane, Approve…' },
  void_change_order: { title: 'Void an approved change order', description: 'Remove an approved change order’s billable row if it has no billing or costs. Keep its paperwork and number.', app: 'Draws: Change order pane, Void…' },
  attach_change_order_document: { title: 'Attach a signed change order', description: 'Store the signed copy once, with a verified SHA-256 and length.', app: 'Draws: Change order pane, Attach' },
  register_bill: {
    title: 'Add a vendor bill',
    description: 'Add a vendor bill to the invoice lookup (synthetic feed or manual upload with its file). Duplicates by file, or by vendor and bill number ignoring case, spaces and punctuation, are refused.',
    app: 'Vendor bills: Add a bill by hand',
  },
  attach_bill: { title: 'Attach a vendor bill', description: 'Accept a suggested match or attach a looked-up bill to a line.', app: 'Vendor bills: Accept / Attach to' },
  reassign_bill: { title: 'Move a vendor bill', description: 'Move an attached bill to a different line.', app: 'Agents only for now' },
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
  issue_draw: {
    title: 'Issue a Draw and its invoice',
    description:
      'Issue a draft and one numbered invoice with its frozen packet and waiver. Issuing a Final Draw requires final waiver wording and every other draft to be issued or deleted. A retry with the same requestId returns the same Draw and invoice number; if the invoice write was lost, that retry finishes it. The answer has invoice { invoiceId, number, status }.',
    app: 'Draws: Issue Draw… in the header line, then Bill to and Confirm issue under the sheet; Finish the invoice after an unfinished invoice',
  },
  reopen_draw: {
    title: 'Reopen an issued Draw',
    description:
      'Return the latest issued Draw to draft after its invoice was voided (billing.void_invoice), keeping its amounts, notes, change orders and Contingency rows. The draft uses the current Draw book rate and estimate line Tax choices. Refused with draw_not_issued, invoice_not_void (naming the invoice) or later_draw_issued. While it is a draft no other Draw on the job can be issued (reopened_draw_open). Issuing it again keeps its Draw number and issues a new invoice that replaces the void one.',
    app: 'Draws: void invoice banner, Reopen Draw…, then Reopen Draw; a void Draw invoice in Billing: Reopen Draw N',
  },
};

export const destructiveDrawCommands = new Set<DrawCommandType>([
  'remove_draft',
  'remove_contingency_row',
  'remove_change_order',
  'void_change_order',
  'remove_bill',
  'detach_bill',
  'reject_bill_match',
  'reopen_draw',
]);

function commandContext(context: DrawsPortContext, requestId: string, chargeId = '') {
  return {
    actor: context.actor,
    requestId,
    now: context.now(),
    chargeId,
    invoiceId: context.invoiceId,
    authorization: context.authorization,
    changeOrderAuthorization: context.changeOrderAuthorization,
  };
}

function registerBillWithDocument(current: DrawBook, input: Record<string, unknown>, context: DrawsPortContext, command: DrawCommand): DrawBook {
  if (command.type !== 'register_bill') throw new Error('unreachable');
  const encoded = input.documentBase64;
  const bill = command.bill as unknown as Record<string, unknown>;
  if (encoded === undefined) {
    if ((bill.document !== undefined && bill.document !== null) || (bill.documentSha256 !== undefined && bill.documentSha256 !== null)) {
      throw new DrawsRefusal('document_invalid', 'A bill with a file fingerprint or file details needs its file bytes in documentBase64. Add the bill without them, then attach the file.');
    }
    return applyDrawCommand(current, command, commandContext(context, ''));
  }
  if (command.source !== 'manual_upload') invalid('documentBase64', 'is only accepted for manual_upload bills');
  const bytes = decodeBillDocument(encoded as string);
  const sha256 = hashBytes(bytes);
  if (bill.documentSha256 != null && bill.documentSha256 !== sha256) throw new DrawsRefusal('document_digest_mismatch', undefined, { sha256 });
  const given = bill.document as Partial<BillDocument> | null | undefined;
  if (given != null && typeof given === 'object' && given.byteLength !== undefined && given.byteLength !== bytes.byteLength) {
    throw new DrawsRefusal('document_invalid', 'The file size does not match the bytes sent.', { byteLength: bytes.byteLength });
  }
  const document = given ?? { fileName: `bill-${sha256.slice(0, 12)}`, mediaType: 'application/octet-stream', byteLength: bytes.byteLength, sha256 };
  const withDocument: DrawCommand = { ...command, bill: { ...command.bill, documentSha256: sha256, document: document as BillDocument } };
  const book = applyDrawCommand(current, withDocument, commandContext(context, ''));
  storeBillBytes(context, book.jobId, bytes);
  return book;
}

function attachDocumentWithBytes(
  type: 'attach_bill_document' | 'attach_change_order_document',
  current: DrawBook,
  values: Record<string, unknown>,
  context: DrawsPortContext,
): DrawBook {
  const bytes = decodeBillDocument(values.documentBase64 as string);
  const sha256 = hashBytes(bytes);
  const given = (values.document ?? {}) as Partial<BillDocument>;
  if (given.sha256 !== undefined && given.sha256 !== sha256) throw new DrawsRefusal('document_digest_mismatch', undefined, { sha256 });
  if (given.byteLength !== undefined && given.byteLength !== bytes.byteLength) {
    throw new DrawsRefusal('document_invalid', 'The file size does not match the bytes sent.', { byteLength: bytes.byteLength });
  }
  const document: BillDocument = {
    fileName: typeof given.fileName === 'string' ? given.fileName : `bill-${sha256.slice(0, 12)}`,
    mediaType: typeof given.mediaType === 'string' ? given.mediaType : 'application/octet-stream',
    byteLength: bytes.byteLength,
    sha256,
  };
  const command: DrawCommand = type === 'attach_bill_document'
    ? { type, billId: values.billId as string, document }
    : {
      type,
      changeOrderId: values.changeOrderId as string,
      document: { ...document, fileName: given.fileName as string, mediaType: given.mediaType as string },
    };
  const book = applyDrawCommand(current, command, commandContext(context, ''));
  storeBillBytes(context, book.jobId, bytes);
  return book;
}

/** Shared Draws rule path for one write command. */
export function drawsCommandChange(type: DrawCommandType, book: DrawBook, values: Record<string, unknown>, context: DrawsPortContext): DrawsChange {
  checkNestedShape(type, values);
  if (type === 'attach_bill_document' || type === 'attach_change_order_document') {
    return { book: attachDocumentWithBytes(type, book, values, context), data: null };
  }
  const spec = commandInputs[type];
  const fields: Record<string, unknown> = { type };
  for (const key of Object.keys(spec.properties)) if (key !== 'documentBase64' && key in values) fields[key] = values[key];
  const command = parseDrawCommand(fields);
  if (command.type === 'reopen_draw') {
    if (!context.requireVoidDrawInvoice) throw new Error('reopen_draw needs the Billing store');
    context.requireVoidDrawInvoice(findDraw(book, command.drawId));
  }
  if (command.type === 'register_bill') return { book: registerBillWithDocument(book, values, context, command), data: null };
  if (command.type === 'void_change_order' && findChangeOrder(book, command.changeOrderId).status === 'approved') {
    const snapshots = Object.values(context.store.read(book.jobId)?.snapshots ?? {});
    if (snapshots.some((snapshot) => snapshot.draws.some((draw) => draw.status === 'issued' && entryCents(draw, command.changeOrderId) > 0))) {
      throw new DrawsError('change_order_billed', { changeOrderId: command.changeOrderId });
    }
  }
  const chargeId = command.type === 'issue_draw' ? chargeIdFor(book.jobId, command.drawId) : '';
  const next = applyDrawCommand(book, command, {
    ...commandContext(context, values.requestId as string, chargeId),
    baseRevision: values.baseRevision as number,
    lineTransferOwner: context.lineTransferOwner,
  });
  if (command.type === 'issue_draw') {
    const issue = findDraw(next, command.drawId).issue;
    return {
      book: next,
      data: {
        chargeId: issue?.chargeId,
        invoiceId: issue?.invoiceId ?? null,
        billToCustomerId: issue?.billToCustomerId ?? null,
        drawNumber: issue?.drawNumber,
        issuedAt: issue?.issuedAt,
        issueDate: issue?.snapshot.issueDate,
        snapshot: issue?.snapshot,
      },
    };
  }
  return { book: next, data: null };
}

// ---------------------------------------------------------------------------------------------------------------
// Estimate acceptance (shared core)

type FrozenEstimatePacket = AcceptedEstimatePacket['packet'];

/**
 * Narrowly factored acceptance wording check.
 * Kept isolated so proposal/contract wording rules (such as allowance disclosure checks) remain easy to preserve.
 */
export function checkAcceptWording(wording: WordingDatabaseView): void {
  if (wording.papers['contract.terms']?.sample) {
    throw new DrawsRefusal('wording_is_sample', 'Wording for contract.terms is sample wording and cannot be accepted.', { paper: 'contract.terms' });
  }
}

/**
 * Resolve versioned proposal allowance disclosure provenance for acceptance.
 * Refuses sample `proposal.allowance_disclosure` wording when the accepted packet carries allowances;
 * returns null when no allowances are present or no disclosure wording is loaded (preserving legacy v1 behavior
 * and explicit unconfigured hosted defaults).
 */
export function checkAcceptAllowanceDisclosure(
  wording: WordingDatabaseView,
  hasAllowances: boolean,
): ProposalAllowanceDisclosureInput | null {
  if (!hasAllowances) return null;
  const allowanceWording = wording.papers[proposalAllowanceDisclosurePaperId];
  if (allowanceWording?.sample) {
    throw new DrawsRefusal('wording_is_sample', undefined, { paper: proposalAllowanceDisclosurePaperId });
  }
  return proposalAllowanceDisclosureFromWording(allowanceWording);
}

export function freezeAcceptedEstimatePacket(
  job: StoredJob,
  book: DrawBook,
  settings: BillingSettings,
  acceptedAt: string,
  datedSchedule?: Packet['datedSchedule'],
  businessDate: BusinessDatePort = (at) => localBusinessDate(at),
): FrozenEstimatePacket {
  const templateId = job.snapshot.draft!.templateId;
  const template = templates.find((item) => item.id === templateId) ?? { id: templateId, name: '', categories: [], defaultMarkupBps: 0 };
  const contingencyCents = book.contingency.fundedCents;
  const date = businessDate(acceptedAt);
  const wording = settings.contract.text.replace(wordingField, (token, field: string) => {
    if (field === 'acceptedDate') return date;
    if (field === 'contingency') return contingencyCents === null ? 'Not funded' : formatCents(contingencyCents);
    return token;
  });
  const packet = buildPacket(job.snapshot, job.revision, template, { business: settings.business, contract: { ...settings.contract, text: wording } });
  const lines = new Map(book.lines.map((line) => [line.lineId, line]));
  const costPlusLines = packet.lines.flatMap(({ id: lineId, name }) => {
    const line = lines.get(lineId);
    return line?.pricing === 'cost_plus' ? [{ lineId, label: name, markupBps: line.markupBps }] : [];
  });
  const content = {
    ...packet,
    ...(datedSchedule === undefined ? {} : { datedSchedule }),
    contract: {
      wording: packet.contract?.wording ?? '',
      signerName: settings.contract.signerName,
      signerTitle: settings.contract.signerTitle,
      terms: { pricing: book.pricing ?? 'fixed_price', costPlusLines, contingencyCents },
    },
  };
  return { ...content, digest: estimatePacketDigest(content) };
}

export function bookFromEstimate(job: Pick<StoredJob, 'snapshot'>, contingencyCents: number | null, pricing: DrawPricing, costPlusIds: ReadonlySet<string>) {
  const { snapshot } = job;
  const { jobId } = snapshot;
  const draft = snapshot.draft && readEstimateDraft(snapshot.draft);
  if (!draft || draft.lines.length === 0) {
    throw new DrawsRefusal('estimate_incomplete', `Job ${jobId} has no estimate to accept yet. Start the estimate first.`, { jobId });
  }
  const exactCostPlus = draft.lines
    .filter((line) => line.markupMicroPercent !== undefined && (pricing === 'cost_plus' || costPlusIds.has(line.lineId)))
    .map(({ lineId }) => lineId);
  if (exactCostPlus.length > 0) {
    const named = exactCostPlus.length === 1 ? `Line ${exactCostPlus[0]} has a markup` : `Lines ${exactCostPlus.join(', ')} have markups`;
    throw new DrawsRefusal('cost_plus_markup_exact', `${named} with more than two decimal places, which Cost-Plus terms cannot keep. Keep ${exactCostPlus.length === 1 ? 'it' : 'them'} on Fixed-Price terms, or use at most two decimal places. Nothing was saved.`, { lineIds: exactCostPlus });
  }
  const customerLabel = snapshot.customerName.trim();
  const jobLabel = snapshot.siteLabel.trim();
  if (!customerLabel || !jobLabel) {
    throw new DrawsRefusal('estimate_incomplete', 'Enter the customer name and site before accepting the estimate; the Draw packets print them.', { jobId });
  }
  const ownerItems = ownerEstimateItems(draft);
  const furnishedIds = new Set(draft.items.filter((item) => item.customerFurnished).map(({ itemId }) => itemId));
  const billable = draft.lines.filter((line) => !line.ownerSupplied && !furnishedIds.has(line.itemId));
  if (!billable.length) throw new DrawsRefusal('estimate_incomplete', 'Keep at least one contractor line before accepting the estimate.');
  if (ownerItems.length && pricing === 'cost_plus') {
    throw new DrawsRefusal('owner_item_not_billable', 'Owner items in this estimate require Fixed-Price terms.');
  }
  const projected = billable.map((line) => ({ line, amounts: projectLine(line, draft.defaultMarkupBps, draft.taxRateBps) }));
  if (draft.taxRateBps === null && projected.some(({ line, amounts }) => line.taxable && amounts.chargeStatus === 'ready')) {
    throw new DrawsRefusal('tax_rate_missing', 'Choose a tax rate, including 0%, before accepting an estimate with taxable prices.');
  }
  const notReady = projected.filter(({ amounts }) => amounts.chargeStatus !== 'ready').map(({ line }) => line.lineId);
  if (notReady.length > 0) {
    throw new DrawsRefusal('estimate_incomplete', `Every estimate line needs a calculated amount before the estimate is accepted. Missing: ${notReady.join(', ')}.`, { lineIds: notReady });
  }
  const emptyAllowances = emptyAllowanceItems(draft);
  if (emptyAllowances.length > 0) {
    const itemIds = emptyAllowances.map(({ itemId }) => itemId);
    throw new DrawsRefusal('estimate_incomplete', `Every allowance item needs at least one priced line before the estimate is accepted. Missing: ${itemIds.join(', ')}.`, { itemIds });
  }
  const estimateCategories = new Map(draft.categories.map((category) => [category.categoryId, category]));
  const estimateItems = new Map(draft.items.map((item) => [item.itemId, item]));
  const itemsByLine = new Map(draft.lines.map((line) => [line.lineId, estimateItems.get(line.itemId)]));
  const groups = groupedEstimateEntries(draft);
  const groupFields = new Map<string, DrawGroup>();
  const prices = new Map<string, number>();
  const categoryIds = [...new Set(draft.lines.filter((line) => !furnishedIds.has(line.itemId)).map((line) => line.categoryId))];
  if (categoryIds.includes(changeOrdersCategoryId) || draft.lines.some((line) => line.lineId === changeOrdersCategoryId)) {
    throw new DrawsRefusal('estimate_reserved_id');
  }
  const estimateIds = new Set(draft.lines.map((line) => line.lineId));
  const ownerIds = new Set(ownerItems.flatMap(({ lineId, children }) => [lineId, ...children.map((child) => child.lineId)]));
  for (const lineId of costPlusIds) {
    if (ownerIds.has(lineId)) throw new DrawsRefusal('owner_item_not_billable', 'Owner items cannot be billed on Draws.', { lineId });
    if (draft.lines.some((line) => line.lineId === lineId && furnishedIds.has(line.itemId))) {
      throw new DrawsRefusal('customer_furnished_not_billable', undefined, { lineId });
    }
    if (!estimateIds.has(lineId)) throw new DrawsRefusal('unknown_line', undefined, { lineId });
  }
  for (const { item, id: groupId, children } of groups.values()) {
    if (pricing === 'cost_plus' || children.some((child) => costPlusIds.has(child.lineId))) {
      throw new DrawsRefusal('grouped_item_cost_plus', `${item.name} cannot be grouped on Cost-Plus terms.`, { itemId: item.itemId });
    }
    if (estimateIds.has(groupId)) throw new DrawsRefusal('estimate_reserved_id', `${item.name} has an ID reserved for its grouped Draw row.`, { itemId: item.itemId });
  }
  const billableRows = projected.flatMap(({ line, amounts }) => {
    const { categoryId } = line;
    const common = { categoryId, manualCostCents: null, overrideCostCents: null, done: false };
    const group = groups.get(line.itemId);
    if (group) {
      const { id: groupId, item, children } = group;
      if (prices.has(groupId)) return [];
      const groupAmounts = groupedEstimateAmounts(draft, children);
      prices.set(groupId, groupAmounts.afterMarkupCents!);
      itemsByLine.set(groupId, item);
      groupFields.set(groupId, {
        taxableGrossCents: groupAmounts.taxableGrossCents!,
        children: children.map((child) => ({
          lineId: child.lineId, name: child.name, costCents: projectLine(child, draft.defaultMarkupBps).usedCostCents!,
        })),
      });
      return [{
        ...common, lineId: groupId, label: item.name, pricing: 'fixed_price' as DrawPricing, costCode: item.code || null,
        taxable: groupAmounts.taxableGrossCents! > 0, approvedCents: groupAmounts.totalCents!, markupBps: draft.defaultMarkupBps,
      }];
    }
    prices.set(line.lineId, amounts.chargeBeforeTaxCents!);
    return [{
      ...common, lineId: line.lineId, label: line.name, pricing: costPlusIds.has(line.lineId) ? 'cost_plus' as const : pricing,
      costCode: itemsByLine.get(line.lineId)?.code || null, taxable: line.taxable, approvedCents: amounts.totalCents!,
      ...acceptedLineMarkup(line, draft.defaultMarkupBps),
    }];
  });
  const book = parseNewBook({
    jobId,
    pricing,
    amountsIncludeTax: true,
    taxRateBps: draft.taxRateBps,
    customerLabel,
    jobLabel,
    categories: categoryIds.map((categoryId) => ({ categoryId, name: estimateCategories.get(categoryId)?.name ?? categoryId })),
    lines: billableRows,
    contingency: { label: 'Contingency', fundedCents: contingencyCents },
    draws: [],
    bills: [],
    changeOrders: [],
  });
  return {
    ...book,
    ...(ownerItems.length ? { ownerItems } : {}),
    categories: book.categories.map((category) => {
      const source = estimateCategories.get(category.categoryId);
      return source ? { ...category, code: source.code } : category;
    }),
    lines: book.lines.map((line) => {
      const item = itemsByLine.get(line.lineId);
      const group = groupFields.get(line.lineId);
      return item ? { ...line, itemId: item.itemId, itemCode: item.code, itemName: item.name, ...(group ? { group } : {}) } : line;
    }),
    prices,
  };
}

function acceptancePricing(input: Record<string, unknown>, existing: DrawBook | undefined) {
  const saved = existing ? existing.pricing ?? 'fixed_price' : undefined;
  const requested = input.pricing as DrawPricing | undefined;
  if (saved && requested && saved !== requested) throw new DrawsRefusal('estimate_pricing_fixed', undefined, { pricing: saved });
  const pricing = saved ?? requested ?? 'fixed_price';
  const costPlusIds = new Set<string>();
  if (input.costPlus !== undefined) {
    if (pricing === 'cost_plus') invalid('costPlus', 'is only accepted for a fixed-price job');
    const { lineIds } = strictObject(input.costPlus, 'costPlus', ['lineIds']);
    if (!Array.isArray(lineIds) || !lineIds.every(isDrawsId)) invalid('costPlus.lineIds', 'must be a list of estimate line IDs');
    for (const lineId of lineIds) {
      const savedLine = existing?.lines.find((line) => line.lineId === lineId);
      if (savedLine && savedLine.pricing !== 'cost_plus') throw new DrawsRefusal('estimate_pricing_fixed', undefined, { lineId, pricing: 'fixed_price' });
      costPlusIds.add(lineId);
    }
  }
  return { pricing, costPlusIds };
}

export function scopeOwnerDraft(draft: StructuredEstimate, lineId: string, ownerSupplied: boolean) {
  const groups = groupedEstimateEntries(draft);
  const group = [...groups.values()].find((item) => item.id === lineId);
  const child = draft.lines.find((line) => line.lineId === lineId);
  const ids = new Set(group?.children.map((line) => line.lineId) ?? (child && !groups.has(child.itemId) ? [child.lineId] : []));
  if (!ids.size) throw new DrawsError('owner_item_target');
  return {
    ...draft,
    lines: draft.lines.map((line) => {
      if (!ids.has(line.lineId)) return line;
      const { ownerSupplied: _owner, ...basis } = line;
      return ownerSupplied ? { ...basis, ownerSupplied: true as const } : basis;
    }),
  };
}

export function firstOwnerReturn(jobs: JobStore, job: Pick<StoredJob, 'snapshot'>, record: DrawsRecord, lineId: string) {
  const initial = record.history.find(({ operation }) => operation === 'estimate.accept');
  const firstBook = initial && revisionBook(record, initial.revision);
  const frozen = readAcceptedEstimatePacket(firstBook || null, firstBook?.acceptedPackets?.[0]?.estimateRevision ?? null);
  const first = frozen && jobs.readRevision(record.book.jobId, frozen.estimateRevision);
  const firstOwner = firstBook?.ownerItems?.find((item) => item.lineId === lineId);
  if (!first?.snapshot.draft || !firstOwner?.dormant) throw new DrawsError('owner_item_unverified');
  const draft = readEstimateDraft(first.snapshot.draft);
  const owner = ownerEstimateItems(draft).find((item) => item.lineId === lineId);
  if (!owner || canonicalJson(owner) !== canonicalJson(firstOwner)) throw new DrawsError('owner_item_unverified');
  const restored = bookFromEstimate({ ...job, snapshot: { ...first.snapshot, draft: scopeOwnerDraft(draft, lineId, false) } }, null, 'fixed_price', new Set());
  const line = restored.lines.find((item) => item.lineId === lineId);
  if (!line || line.approvedCents !== firstOwner.dormant.contractorCents) throw new DrawsError('owner_item_unverified');
  return { line, index: restored.lines.indexOf(line), firstOwner, taxRateBps: restored.taxRateBps, draft };
}

/** Project the receipt scope into a new paper without changing the saved Estimate. */
export function ownerAcceptanceJob<T extends Pick<StoredJob, 'snapshot'>>(jobs: JobStore, job: T, record: DrawsRecord, count: number): T {
  if (!count || !job.snapshot.draft) return job;
  const source = readEstimateDraft(job.snapshot.draft);
  const receipts = record.book.ownerItemAdjustments!.slice(0, count);
  const last = new Map(receipts.map((receipt) => [receipt.line.lineId, receipt]));
  let draft = source;
  for (const [lineId, receipt] of last) {
    const originallyOwner = source.lines.some((line) => line.ownerSupplied &&
      (line.lineId === lineId || receipt.line.group?.children.some((child) => child.lineId === line.lineId)));
    if (receipt.action === 'mark') {
      draft = scopeOwnerDraft(draft, lineId, true);
    } else if (originallyOwner) {
      const first = firstOwnerReturn(jobs, job, record, lineId).draft;
      const ids = new Set(receipt.owner.children.map((child) => child.lineId));
      const frozen = new Map(first.lines.filter((line) => ids.has(line.lineId)).map((line) => [line.lineId, line]));
      draft = scopeOwnerDraft(draft, lineId, false);
      draft = {
        ...draft,
        lines: draft.lines.map((line) => {
          const previous = frozen.get(line.lineId);
          if (!previous) return line;
          const { unit, quantityThousandths, unitCostCents, manualCostCents, link, taxable } = previous;
          const { markupMicroPercent: _current, ...rest } = line;
          return { ...rest, unit, quantityThousandths, unitCostCents, manualCostCents, link, taxable, ...acceptedLineMarkup(previous, first.defaultMarkupBps) };
        }),
      };
    }
  }
  return { ...job, snapshot: { ...job.snapshot, draft } };
}

function carryOwnerAdjustments(current: DrawBook, proposed: DrawBook, previous: StructuredEstimate | null | undefined, draft: StructuredEstimate) {
  if (!current.ownerItemAdjustments?.length) return proposed;
  if (!previous) throw new DrawsError('owner_item_unverified');
  const originallyOwned = new Set(ownerEstimateItems(previous).map(({ lineId }) => lineId));
  const last = new Map(current.ownerItemAdjustments.map((receipt) => [receipt.line.lineId, receipt]));
  let lines = proposed.lines;
  let ownerItems = proposed.ownerItems ?? [];
  for (const [lineId, receipt] of last) {
    const originalOwner = originallyOwned.has(lineId);
    const incoming = lines.find((line) => line.lineId === lineId);
    const incomingOwner = ownerItems.find((item) => item.lineId === lineId);
    const children = (line: DrawLine) => canonicalJson(line.group?.children.map((child) => child.lineId).sort() ?? []);
    if (originalOwner ? !incomingOwner || incoming : !incoming || incomingOwner || incoming.itemId !== receipt.line.itemId ||
        incoming.approvedCents !== receipt.line.approvedCents || incoming.taxable !== receipt.line.taxable ||
        incoming.group?.taxableGrossCents !== receipt.line.group?.taxableGrossCents || children(incoming) !== children(receipt.line)) {
      throw new DrawsError('owner_item_basis_changed', { lineId });
    }
    if (receipt.line.taxable && acceptedDrawTaxRate(current) !== acceptedDrawTaxRate(proposed)) throw new DrawsError('owner_item_basis_changed', { lineId });
    if (receipt.action === 'mark' && !originalOwner) {
      const owner = ownerEstimateItems(scopeOwnerDraft(draft, lineId, true)).find((item) => item.lineId === lineId);
      if (!owner) throw new DrawsError('owner_item_unverified');
      lines = lines.filter((line) => line.lineId !== lineId);
      ownerItems = [...ownerItems, owner];
    } else if (receipt.action === 'return' && originalOwner) {
      const live = current.lines.find((line) => line.lineId === lineId);
      if (!live) throw new DrawsError('owner_item_unverified');
      lines = [...lines, { ...live, label: incomingOwner!.label }];
      ownerItems = ownerItems.filter((item) => item.lineId !== lineId);
    }
  }
  return { ...proposed, lines, ownerItems };
}

function mergeAcceptedBook(
  existing: DrawsRecord,
  accepted: DrawBook,
  previousNames: ReadonlyMap<string, string>,
  prices: ReadonlyMap<string, number>,
  priorPrices: ReadonlyMap<string, number | null>,
): DrawBook {
  const current = existing.book;
  const incoming = new Map(accepted.lines.map((line) => [line.lineId, line]));
  const groupedChildren = new Set(accepted.lines.flatMap((line) => line.group?.children.map((child) => child.lineId) ?? []));
  for (const order of current.changeOrders ?? []) {
    if (incoming.has(order.changeOrderId)) {
      throw new DrawsRefusal('estimate_line_in_use', 'An estimate line uses a change order ID. Give the estimate line a different ID.', { lineId: order.changeOrderId });
    }
  }
  const billed = new Set(current.draws.flatMap((draw) => draw.entries.filter((entry) => entry.currentCents > 0).map((entry) => entry.lineId)));
  for (const snapshot of Object.values(existing.snapshots ?? {})) {
    for (const draw of snapshot.draws) {
      if (draw.status !== 'issued') continue;
      for (const entry of draw.entries) if (entry.currentCents > 0) billed.add(entry.lineId);
    }
  }
  const lines = current.lines.flatMap((line) => {
    const next = incoming.get(line.lineId);
    incoming.delete(line.lineId);
    if (!next && !previousNames.has(line.lineId)) return [line];
    if (!previousNames.has(line.lineId)) {
      throw new DrawsRefusal('estimate_line_in_use', `${line.label} uses an ID already on the Draw book. Give the estimate line a different ID.`, { lineId: line.lineId });
    }
    const oldPrice = priorPrices.get(line.lineId) ?? (current.amountsIncludeTax ? null : line.approvedCents);
    const samePrice = Boolean(accepted.amountsIncludeTax && next && oldPrice === prices.get(line.lineId));
    const keepCarried = Boolean(current.transfer && samePrice && next?.taxable === line.taxable && accepted.taxRateBps === current.taxRateBps);
    if (customerDrawUsage(current, line.lineId) > 0 && (!next || next.approvedCents !== line.approvedCents
        || next.pricing === 'cost_plus' || accepted.pricing === 'cost_plus')) {
      throw new DrawsRefusal('estimate_line_in_use', `Reverse the customer draws on ${line.label} before changing its allocation.`, { lineId: line.lineId });
    }
    if (activeLineRelease(current, line.lineId) && (!next || next.approvedCents !== line.approvedCents
        || next.taxable !== line.taxable || next.group?.taxableGrossCents !== line.group?.taxableGrossCents
        || ((next.group?.taxableGrossCents ?? 0) > 0 || next.taxable) && accepted.taxRateBps !== current.taxRateBps)) {
      throw new DrawsRefusal('estimate_line_in_use', `Reopen ${line.label} before changing its accepted amount or tax.`, { lineId: line.lineId });
    }
    if (billed.has(line.lineId) && line.group && (next?.approvedCents !== line.approvedCents
        || next.group?.taxableGrossCents !== line.group?.taxableGrossCents
        || (line.group.taxableGrossCents > 0 && accepted.taxRateBps !== current.taxRateBps))) {
      throw new DrawsRefusal('estimate_line_billed', `${line.label} already has billing. Keep its accepted total and tax terms before accepting again.`, { lineId: line.lineId });
    }
    if (billed.has(line.lineId) && next?.approvedCents !== line.approvedCents && !samePrice) {
      throw new DrawsRefusal('estimate_line_billed', `${line.label} already has billing. Keep its approved amount at ${formatMoney(line.approvedCents)} before accepting again.`, { lineId: line.lineId, approvedCents: line.approvedCents });
    }
    if (current.transfer && billed.has(line.lineId) && next && !keepCarried && next.approvedCents !== line.approvedCents) {
      throw new DrawsRefusal('estimate_line_billed', `${line.label} was carried from earlier records with billing. Keep its price, tax choice and the tax rate, so its approved amount stays at ${formatMoney(line.approvedCents)}, before accepting again.`, { lineId: line.lineId, approvedCents: line.approvedCents });
    }
    if (!next && (
      current.bills.some((bill) => bill.attachedLineId === line.lineId) ||
      current.draws.some((draw) => draw.entries.some((entry) => entry.lineId === line.lineId) ||
        (!groupedChildren.has(line.lineId) && draw.contingencyRows.some((row) => row.attributedLineId === line.lineId)))
    )) {
      throw new DrawsRefusal('estimate_line_in_use', `${line.label} is used in the Draw book. Keep it on the estimate before accepting again.`, { lineId: line.lineId });
    }
    if (!next) return [];
    const label = next.label === previousNames.get(line.lineId) ? line.label : next.label;
    const markupBps = line.pricing === 'cost_plus' ? next.markupBps : line.markupBps;
    const approvedCents = keepCarried ? line.approvedCents : next.approvedCents;
    return [{ ...line, ...drawItemFields(next), ...(next.group ? { group: next.group } : {}), label, categoryId: next.categoryId, approvedCents, costCode: next.costCode, taxable: next.taxable, markupBps }];
  });
  const knownCategories = new Set(current.categories.map((category) => category.categoryId));
  const acceptedCategories = new Map(accepted.categories.map((category) => [category.categoryId, category]));
  const acceptedOwnerItems = new Map(accepted.ownerItems?.map((item) => [item.lineId, item]));
  const ownerItems = current.ownerItems?.map((item) => {
    const next = acceptedOwnerItems.get(item.lineId);
    return next ? { ...item, label: next.label, costCents: next.costCents, children: next.children } : item;
  });
  return {
    ...current,
    ...(ownerItems ? { ownerItems } : {}),
    pricing: current.pricing ?? 'fixed_price',
    taxRateBps: accepted.taxRateBps,
    amountsIncludeTax: accepted.amountsIncludeTax,
    categories: [
      ...current.categories.map((category) => acceptedCategories.get(category.categoryId) ?? category),
      ...accepted.categories.filter((category) => !knownCategories.has(category.categoryId)),
    ],
    lines: [...lines.filter((line) => !line.changeOrderId), ...incoming.values(), ...lines.filter((line) => line.changeOrderId)],
  };
}

export type AcceptSetupCheck = (context: {
  settings: BillingSettings;
  wording: WordingDatabaseView;
  hasAllowances: boolean;
}) => void;

export type AcceptEstimatePorts = {
  drawsFor: (store: JobStore) => DrawsStorePort;
  settings: DrawsSettingsReadPort;
  paperProfile: PaperProfilePort;
  readDatedSchedule: DatedScheduleReadPort;
  keptProposals: KeptProposalPaperPort;
  businessDate?: BusinessDatePort;
  requireAcceptSetup?: AcceptSetupCheck;
};

export type AcceptEstimatePlan = {
  jobId: string;
  jobRevision: number;
  existingRevision: number | null;
  acceptedAt: string;
  book: DrawBook;
  estimateHistory: NonNullable<DrawBook['estimateHistory']>;
  acceptedPackets: AcceptedEstimatePacket[];
  unchanged: boolean;
  newPacket?: {
    estimateRevision: number;
    acceptedAt: string;
    ownerAdjustmentCount: number;
    frozenPacket: FrozenEstimatePacket;
    proposalDoc: ProposalPaperDocument;
  };
};

/**
 * Pure domain dry-run for `estimate.accept`. Validates every lock/held/revision/readiness/wording rule
 * and computes the frozen packet + Condensed proposal document without mutating any store or blob storage.
 */
export function buildAcceptEstimatePlan(
  operationContext: OperationContext,
  input: Record<string, unknown>,
  existing: DrawsRecord | null,
  current: DrawBook | undefined,
  acceptedAt: string,
  ports: Pick<AcceptEstimatePorts, 'settings' | 'paperProfile' | 'readDatedSchedule' | 'businessDate' | 'requireAcceptSetup'>,
): AcceptEstimatePlan {
  const jobId = input.jobId as string;
  const businessDate: BusinessDatePort = ports.businessDate ?? ((at) => localBusinessDate(at));
  if (current && isBillingHeld(current)) {
    throw new DrawsRefusal('carried_billing_held', messageForCode('carried_billing_held'), { jobId });
  }
  const job = readJobOrThrow(operationContext.store, jobId);
  const lock = estimateLockState(operationContext.store, existing, job);
  if (lock.locked) throw new DrawsRefusal('book_exists', 'This estimate is already accepted. Unlock it in Settings before accepting again.');
  if (input.estimateRevision !== undefined && input.estimateRevision !== job.revision) {
    throw new DrawsRefusal('estimate_revision_changed', undefined, { serverRevision: job.revision });
  }
  const { pricing, costPlusIds } = acceptancePricing(input, existing?.book);
  const previousBook: DrawBook | null = existing?.book ?? null;
  const previousPacket = readAcceptedEstimatePacket(previousBook, job.revision);
  const { prices, ...proposed } = bookFromEstimate(job, (input.contingencyCents as number | null | undefined) ?? null, pricing, costPlusIds);
  const previous = lock.acceptedRevision === null ? null : operationContext.store.readRevision(jobId, lock.acceptedRevision);
  const previousNames = new Map(previous?.snapshot.draft?.lines.map((line) => [line.lineId, line.name]) ??
    existing?.book.lines.map((line) => [line.lineId, line.label]));
  const previousDraft = previous?.snapshot.draft && readEstimateDraft(previous.snapshot.draft);
  const priorPrices = new Map(previousDraft?.lines.map((line) => [
    line.lineId, projectLine(line, previousDraft.defaultMarkupBps).chargeBeforeTaxCents,
  ]));
  if (previousDraft) {
    for (const { id: groupId, item, children } of groupedEstimateEntries(previousDraft).values()) {
      previousNames.set(groupId, item.name);
      priorPrices.set(groupId, groupedEstimateAmounts(previousDraft, children).afterMarkupCents);
    }
  }
  const effective = current ? carryOwnerAdjustments(current, proposed, previousDraft, readEstimateDraft(job.snapshot.draft!)) : proposed;
  const book = existing && current ? mergeAcceptedBook({ ...existing, book: current }, effective, previousNames, prices, priorPrices) : effective;
  const acceptance = { kind: 'accepted' as const, estimateRevision: job.revision, actor: operationContext.actor, at: acceptedAt };
  const acceptedPackets = previousBook?.acceptedPackets ?? [];
  const wording = ports.settings.readWording(operationContext.store, acceptedAt);
  checkAcceptWording(wording);
  const settings = ports.settings.readSettings(operationContext.store, acceptedAt);

  let unchanged = previousPacket === null
    ? lock.acceptedRevision === job.revision
    : previousPacket.packet.schema === 'estimate-packet/v1';
  if (previousPacket?.packet.schema === 'estimate-packet/v2') {
    const keptJob = existing ? ownerAcceptanceJob(operationContext.store, job, existing, previousPacket.ownerAdjustmentCount ?? 0) : job;
    const rebuilt = freezeAcceptedEstimatePacket(keptJob, book, settings, previousPacket.acceptedAt, previousPacket.packet.datedSchedule, businessDate);
    const { categories: _categories, ...preCategoryContent } = rebuilt;
    const comparisonDigest = previousPacket.packet.categories === undefined
      ? estimatePacketDigest(preCategoryContent)
      : rebuilt.digest;
    unchanged = comparisonDigest === previousPacket.packet.digest;
  }

  const estimateHistory = [...lock.history, acceptance];
  if (unchanged) {
    assertBookComputable({ ...book, estimateHistory, acceptedPackets });
    return {
      jobId,
      jobRevision: job.revision,
      existingRevision: existing?.revision ?? null,
      acceptedAt,
      book,
      estimateHistory,
      acceptedPackets,
      unchanged: true,
    };
  }

  const datedSchedule = ports.readDatedSchedule(operationContext.store, jobId, 'The saved Schedule could not be read. The estimate was not accepted.');
  const ownerAdjustmentCount = book.ownerItemAdjustments?.length ?? 0;
  const acceptedJob = existing ? ownerAcceptanceJob(operationContext.store, job, existing, ownerAdjustmentCount) : job;
  const frozenPacket = freezeAcceptedEstimatePacket(acceptedJob, book, settings, acceptedAt, datedSchedule, businessDate);
  const proposalSource: Packet = { ...frozenPacket, contract: null };
  const hasAllowances = Boolean(frozenPacket.allowances?.length);
  const allowanceDisclosure = checkAcceptAllowanceDisclosure(wording, hasAllowances);
  ports.requireAcceptSetup?.({ settings, wording, hasAllowances });
  const readiness = proposalPaperReadiness({
    packet: proposalSource,
    ...(allowanceDisclosure ? { allowanceDisclosure } : {}),
  });
  if (!readiness.acceptable) {
    const emptyRegularItems = frozenPacket.categories?.flatMap((category) =>
      category.items.filter((item) => !item.allowance && (item.incomplete || item.pricedTotalCents === null)),
    ) ?? [];
    if (emptyRegularItems.length > 0) {
      const names = emptyRegularItems.map((item) => item.name.trim() || item.itemId);
      throw new DrawsRefusal(
        'estimate_incomplete',
        `Every estimate item needs at least one priced line before the estimate is accepted. Missing: ${names.join(', ')}.`,
        { itemIds: emptyRegularItems.map((item) => item.itemId) },
      );
    }
    throw new DrawsRefusal('estimate_incomplete', readiness.issues.join(' ') || 'A preliminary proposal cannot be accepted.');
  }
  assertBookComputable({ ...book, estimateHistory });
  const { business, logo } = ports.paperProfile(operationContext.store);
  const proposalDoc = proposalPaper({
    packet: proposalSource,
    business,
    logo,
    date: businessDate(acceptedAt),
    mode: 'accepted',
    requireAcceptedReady: true,
    ...(allowanceDisclosure ? { allowanceDisclosure } : {}),
  });

  return {
    jobId,
    jobRevision: job.revision,
    existingRevision: existing?.revision ?? null,
    acceptedAt,
    book,
    estimateHistory,
    acceptedPackets,
    unchanged: false,
    newPacket: {
      estimateRevision: job.revision,
      acceptedAt,
      ownerAdjustmentCount,
      frozenPacket,
      proposalDoc,
    },
  };
}

/** Shared `estimate.accept` operation over concrete runtime ports. */
export function createAcceptEstimateOperation(ports: AcceptEstimatePorts): OperationDefinition {
  return {
    name: 'estimate.accept',
    tool: 'estimate_accept',
    title: 'Accept the estimate',
    description:
      'Accept and lock a saved estimate, freeze its proposal (including saved dated Schedule tasks) and contract, and carry its tax-inclusive line totals, items and cost codes into the Draw book. Taxable prices require a chosen rate, including 0%. Set pricing for the job and optionally name Cost-Plus lines on a fixed-price job. Reacceptance refreshes terms for future cost entries and keeps existing prices, pricing modes, the Contingency pool and billed amounts.',
    access: 'write',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Estimate: Accept estimate',
    appRoutes: [],
    input: {
      additionalProperties: true,
      properties: {
        jobId: jobIdField,
        requestId: requestIdField,
        estimateRevision: { type: 'integer', minimum: 1, description: 'Estimate revision being accepted. If omitted, accept the latest saved revision.' },
        contingencyCents: cents('Approved Contingency pool in cents, entered by hand (often about 5% of the contract). Null or left out: not funded yet.', true),
        pricing: { type: 'string', enum: ['fixed_price', 'cost_plus'], description: 'Job pricing. New jobs default to fixed_price; later acceptances keep the job’s accepted pricing.' },
        costPlus: { type: 'object', description: 'Cost-Plus lines on a fixed-price job: { lineIds: [estimate line ID, ...] }. Existing pricing modes are fixed. Reacceptance updates the terms for future cost entries.' },
      },
      required: ['jobId', 'requestId'],
    },
    run(operationContext, input) {
      const store = ports.drawsFor(operationContext.store);
      const jobId = input.jobId as string;
      const existing = store.read(jobId);
      const request = writeRequest({ actor: operationContext.actor, now: operationContext.now }, 'estimate.accept', input);
      const accept = (current?: DrawBook): DrawsChange => guarded(() => {
        const plan = buildAcceptEstimatePlan(operationContext, input, existing, current, request.meta.at, ports);
        let nextAcceptedPackets = plan.acceptedPackets;
        if (!plan.unchanged && plan.newPacket) {
          const staged = ports.keptProposals.stageProposal(operationContext.store, plan.newPacket.proposalDoc, jobId, plan.acceptedAt);
          nextAcceptedPackets = [
            ...plan.acceptedPackets,
            {
              estimateRevision: plan.newPacket.estimateRevision,
              acceptedAt: plan.newPacket.acceptedAt,
              ...(plan.newPacket.ownerAdjustmentCount > 0 && { ownerAdjustmentCount: plan.newPacket.ownerAdjustmentCount }),
              packet: plan.newPacket.frozenPacket,
              proposalPaper: staged.reference,
              ...(staged.staged ? { proposalPaperStaged: true as const } : {}),
              proposalLayout: 1,
            },
          ];
        }
        const next: DrawBook = {
          ...plan.book,
          estimateHistory: plan.estimateHistory,
          acceptedPackets: nextAcceptedPackets,
        };
        assertBookComputable(next);
        return { book: next, data: null };
      });
      const applied = heldDrawsSave(jobId, () => existing
        ? store.apply(jobId, { ...request, baseRevision: existing.revision }, accept)
        : store.create(jobId, request, accept));
      if (applied.status === 'accepted' && ports.keptProposals.finishJobProposals) {
        try {
          ports.keptProposals.finishJobProposals(store, jobId);
        } catch {
          // The committed reference and verified staged bytes remain the durable recovery record.
        }
      }
      return writeAnswer(operationContext.store, jobId, applied, input);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Shared Draws workflow factory

export type DrawsWorkflowPorts = AcceptEstimatePorts & {
  ownerItemTimeZone?: string | (() => string);
  requireVoidDrawInvoice?: (store: JobStore, draw: Draw) => void;
  issueDraw?: (operationContext: OperationContext, input: Record<string, unknown>) => unknown;
  /** Optional subset of `DrawCommandType`s to register (defaults to all `drawCommandTypes`). */
  commandTypes?: readonly DrawCommandType[];
};

/**
 * Build the core Draws operations (`estimate.accept`, `estimate.lock_status`, `draws.get_book`,
 * `draws.get_draw`, `draws.line_finish_quote`, `draws.history`, and `draws.<command>`) over runtime ports.
 */
export function createDrawsCoreOperations(ports: DrawsWorkflowPorts): readonly OperationDefinition[] {
  const activeCommands = ports.commandTypes ?? drawCommandTypes;

  const readOp = (
    name: string,
    title: string,
    description: string,
    app: string,
    properties: Record<string, FieldSchema>,
    read: (record: DrawsRecord, input: Record<string, unknown>, context: OperationContext) => unknown,
    required = Object.keys(properties).filter((key) => key !== 'query'),
  ): OperationDefinition => ({
    name,
    tool: name.replace('.', '_'),
    title,
    description,
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'Draw book',
    app,
    appRoutes: [],
    input: { properties: { jobId: jobIdField, ...properties }, required: ['jobId', ...required] },
    run(operationContext, input) {
      const store = ports.drawsFor(operationContext.store);
      const record = readDrawsRecord(operationContext.store, store, input.jobId as string);
      try {
        return { jobId: input.jobId, revision: record.revision, data: read(record, input, operationContext) };
      } catch (error) {
        return drawsFailure(error);
      }
    },
  });

  const commandOperations: OperationDefinition[] = activeCommands.map((type) => {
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
      idempotent: true,
      destructive: destructiveDrawCommands.has(type),
      subject: 'Draw book',
      app: text.app,
      appRoutes: [],
      input: {
        properties: { jobId: jobIdField, baseRevision: drawsBaseRevisionField, requestId: requestIdField, ...spec.properties },
        required: ['jobId', 'baseRevision', 'requestId', ...(spec.required ?? Object.keys(spec.properties))],
      },
      run(operationContext, input) {
        if (type === 'issue_draw' && ports.issueDraw) {
          return ports.issueDraw(operationContext, input);
        }
        const ctx: DrawsPortContext = {
          store: ports.drawsFor(operationContext.store),
          actor: operationContext.actor,
          now: operationContext.now,
          lineTransferOwner: operationContext.owner !== false,
          ...(ports.requireVoidDrawInvoice ? { requireVoidDrawInvoice: (draw: Draw) => ports.requireVoidDrawInvoice!(operationContext.store, draw) } : {}),
        };
        return revisionedWrite(operationContext.store, ctx, name, input, (book) => drawsCommandChange(type, book, input, ctx));
      },
    };
  });

  return [
    createAcceptEstimateOperation(ports),
    createEstimateLockStatusOperation({
      drawsFor: ports.drawsFor,
      projectOwnerAcceptanceJob: ownerAcceptanceJob,
    }),
    ...commandOperations,
    readOp(
      'draws.line_finish_quote',
      'Quote a line finish or reopen',
      'Read the exact cents and saved revision to show the owner before sending draws.finish_line or draws.reopen_line.',
      'Draws sheet: Line item finished or Reopen line',
      { drawId: drawIdField, lineId: lineIdField },
      (record, input) => {
        const drawId = input.drawId as string;
        const line = findLine(record.book, input.lineId as string);
        return {
          drawId,
          lineId: line.lineId,
          label: line.label,
          action: line.done ? 'reopen_line' : 'finish_line',
          confirmedRevision: record.revision,
          confirmedCents: lineFinishTransferCents(record.book, drawId, line.lineId, !line.done),
        };
      },
    ),
    createDrawsGetBookOperation({
      drawsFor: ports.drawsFor,
      readInvoices: (context, book) => (ports.settings.readDrawInvoices ? ports.settings.readDrawInvoices(context.store, book) : {}),
      ownerItemFields: (record) => {
        const timeZone = typeof ports.ownerItemTimeZone === 'function' ? ports.ownerItemTimeZone() : ports.ownerItemTimeZone;
        return {
          ownerContract: ownerContractAmounts(record.book),
          ownerItemDays: timeZone ? ownerItemHostDays(record.book, timeZone) : ownerItemHostDays(record.book),
        };
      },
    }),
    readOp(
      'draws.get_draw',
      'Read one Draw',
      'Read one Draw with accepted item details, including grouped rows with approved cents and taxable gross cents, Note, Final and Difference on each Draw Helper row, whole-job figures, Draw totals, Cost-Plus costs and prices, issue blockers, invoice lines and status, and invoices voided before a reopen. On a job whose carried billing is held, the whole-job figures are null and heldHistory states that its line limits and balances are computed, not available to bill.',
      'Draws sheet and the Draw Helper pane',
      { drawId: drawIdField },
      (record, input, context) => {
        const drawId = input.drawId as string;
        const draw = findDraw(record.book, drawId);
        const rows = drawHelperRows(record.book, drawId);
        const lines = new Map(record.book.lines.map((line) => [line.lineId, line]));
        const invoice = ports.settings.readDrawInvoiceFor
          ? ports.settings.readDrawInvoiceFor(context.store, draw)
          : { invoice: null, invoiceLines: null, priorInvoices: [] };
        return {
          draw,
          ...invoice,
          invoiceLines: draw.status === 'draft' ? buildDraftPacketPreview(record.book, drawId).invoiceLines ?? null : invoice.invoiceLines,
          costEntries: costPlusEntries(record.book),
          helperRows: rows.map((row) => ({ ...row, ...lineFinish(row), ...drawItemFields(lines.get(row.lineId) ?? {}) })),
          wholeJob: wholeJobFigures(record.book, rows),
          ...(isBillingHeld(record.book) ? { heldHistory: heldHistoryView(record.book) } : {}),
          totals: drawTotals(record.book, drawId),
          blockers: issueBlockers(record.book, drawId),
          contingency: contingencyLedger(record.book),
        };
      },
    ),
    readOp(
      'draws.history',
      'Read Draws history',
      'List writes with revision, request id and person or agent.',
      'Agents only for now',
      {},
      (record) => record.history,
    ),
  ];
}

export function createDrawsWorkflow(ports: DrawsWorkflowPorts): Workflow {
  return {
    name: 'draws',
    operations: createDrawsCoreOperations(ports),
    refusals: drawsRefusals,
    defaultRefusalStatus: 422,
  };
}
