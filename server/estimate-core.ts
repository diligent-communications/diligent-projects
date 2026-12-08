/**
 * Runtime-portable Estimate & Job snapshot validation, transition rules, and operation helpers.
 * Shared directly by the local Node API (`server/estimate-operations.ts`) and the Cloudflare Worker
 * (`cloudflare/hosted-operations.ts`) so both runtimes enforce one canonical set of data rules.
 */
import { createHash } from 'node:crypto';
import {
  EstimateInputError,
  assertEstimateAmounts,
  calculationText,
  checkMarkupMicroPercent,
  emptyAllowanceItems,
  estimatePendingTotal,
  estimateProjectCost,
  estimateRows,
  estimateTotalLabel,
  formatCents,
  hasEstimateItems,
  importedScopeProblem,
  isEstimateTaxRate,
  isOversizedLegacyQuantity,
  maxEstimateLineNameLength,
  maxEstimateMarkupBps,
  readEstimateDraft,
  type EstimateDraft,
  type EstimateTemplate,
  type StructuredEstimate,
} from '../src/estimate/model.ts';
import { estimateTemplate } from '../src/estimate/templates.ts';
import {
  ProposalInputError,
  proposalContent,
  proposalDetailProblem,
  proposalShapeProblem,
} from '../src/estimate/proposal.ts';
import {
  documentSizeError,
  isDocumentName,
  isMediaType,
  maxDetailLength,
  maxDocumentBytes,
  maxDocumentNameLength,
  maxDocumentsPerJob,
  maxJobNotesLength,
  maxMediaTypeLength,
  maxSnapshotJsonBytes,
} from '../src/jobs/limits.ts';
import { detailsReady } from '../src/jobs/packet.ts';
import {
  canonicalJson,
  readEstimateSnapshot,
  type JobDocument,
  type JobSnapshot,
  type JobWarranty,
} from '../src/jobs/revision.ts';
import { findScheduleTemplate } from '../src/schedule/templates.ts';
import {
  OperationFailure,
  historyView,
  invalid,
  isCalendarDate,
  readJobOrThrow,
  type OperationErrorCode,
} from './catalog.ts';
import {
  isDocumentId,
  isStorageId,
  maxDocumentIdLength,
  type ApplyResult,
  type JobStore,
} from './job-store-types.ts';

/** History name of the app's whole-snapshot sync write. It is not a catalog operation: agents cannot send it. */
export const appSyncOperation = 'app.sync_snapshot';

/** The default document ID for a requestId: `doc-<requestId>`, or a fixed-length hash of it when that is too long. */
export function defaultDocumentId(requestId: string) {
  const plain = `doc-${requestId}`;
  if (plain.length <= maxDocumentIdLength) return plain;
  return `doc-${createHash('sha256').update(requestId).digest('hex')}`;
}

/** Estimate refusal codes and their HTTP status. */
export const estimateRefusals: Record<string, number> = {
  unknown_document: 404,
  unknown_category: 404,
  unknown_item: 404,
  unknown_line: 404,
  tax_rate_out_of_range: 422,
  category_not_empty: 409,
  unknown_row: 404,
  unknown_schedule_template: 404,
  proposal_row_limit: 422,
  job_exists: 409,
  document_exists: 409,
  estimate_exists: 409,
  estimate_not_started: 409,
  estimate_locked: 409,
  grouped_item_billed: 409,
  grouped_item_cost_plus: 409,
  accepted_revision_unavailable: 409,
  packet_digest_mismatch: 422,
  details_required: 409,
  document_id_exists: 409,
  document_too_large: 413,
  document_integrity_mismatch: 500,
  document_write_unverified: 503,
  attachment_publication_busy: 423,
  job_save_busy: 423,
  imported_scope_conflict: 409,
  warranty_unchanged: 409,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function wholeNonNegative(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const snapshotKeys = ['jobId', 'customerName', 'customerEmail', 'customerPhone', 'siteLabel', 'notes', 'templateId', 'draft', 'documents'];
const documentKeys = ['id', 'name', 'mediaType', 'byteLength', 'sha256'];
const draftKeys = ['jobId', 'templateId', 'templateName', 'taxApplied', 'taxRateBps', 'categories', 'items', 'lines', 'proposal', 'defaultMarkupBps'];
const lineFields = ['lineId', 'categoryId', 'itemId', 'name', 'unit', 'note', 'unitCostCents', 'markupBps', 'markupMicroPercent', 'manualCostCents', 'link', 'taxable', 'ownerSupplied', 'allowance'];

function unknownKey(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).find((key) => !allowed.includes(key)) ?? null;
}

export function badSnapshot(reason: string): never {
  throw new OperationFailure('invalid_input', reason, { field: 'snapshot', reason });
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && isStorageId(value);
}

export function estimateListsProblem(draft: Record<string, unknown>, lines: unknown[]): string | null {
  const hasLists = Object.hasOwn(draft, 'categories') || Object.hasOwn(draft, 'items');
  if (!hasLists) {
    for (const line of lines) {
      if (isRecord(line) && Object.hasOwn(line, 'itemId')) return `line ${String(line.lineId)} has an itemId without categories and items`;
    }
    return null;
  }
  if (!Array.isArray(draft.categories) || !Array.isArray(draft.items)) return 'snapshot.draft requires both categories and items lists';

  const categoryIds = new Set<string>();
  const itemCategories = new Map<string, string>();
  for (const [kind, entries, maxName] of [
    ['category', draft.categories, 200],
    ['item', draft.items, 500],
  ] as const) {
    const key = kind === 'category' ? 'categoryId' : 'itemId';
    const allowed = kind === 'category'
      ? ['categoryId', 'code', 'name']
      : ['itemId', 'categoryId', 'code', 'name', 'grouped', 'allowance', 'specification', 'allowanceBudget', 'customerFurnished'];
    for (const [index, entry] of entries.entries()) {
      const id: unknown = isRecord(entry) ? entry[key] : undefined;
      if (!isRecord(entry) || !validId(id)) return `${kind} at entry ${index + 1} needs a valid ${key}`;
      const extra = unknownKey(entry, allowed);
      if (extra) return `${kind} ${id} ${extra} is not a ${kind} field`;
      if (typeof entry.code !== 'string' || entry.code.length > 20) return `${kind} ${id} code must be text of at most 20 characters`;
      if (typeof entry.name !== 'string' || entry.name.length < 1 || entry.name.length > maxName) {
        return `${kind} ${id} name must be 1 to ${maxName} characters`;
      }
      if (kind === 'category') {
        if (categoryIds.has(id)) return `category ${id} is listed twice`;
        categoryIds.add(id);
      } else {
        if (Object.hasOwn(entry, 'grouped') && typeof entry.grouped !== 'boolean') return `item ${id} grouped must be a boolean`;
        if (Object.hasOwn(entry, 'allowance') && typeof entry.allowance !== 'boolean') return `item ${id} allowance must be a boolean`;
        if (Object.hasOwn(entry, 'specification') && entry.specification !== null) {
          const problem = proposalDetailProblem(entry.specification);
          if (problem) return `item ${id} specification: ${problem}`;
        }
        if (Object.hasOwn(entry, 'customerFurnished') && entry.customerFurnished !== true) return `item ${id} customerFurnished must be true or absent`;
        if (Object.hasOwn(entry, 'allowanceBudget')) {
          const budget = entry.allowanceBudget;
          if (!isRecord(budget) || unknownKey(budget, ['lineId']) || !validId(budget.lineId)) {
            return `item ${id} allowanceBudget must name its line: { lineId }`;
          }
        }
        if (itemCategories.has(id)) return `item ${id} is listed twice`;
        if (typeof entry.categoryId !== 'string' || !categoryIds.has(entry.categoryId)) return `item ${id} needs a saved category`;
        itemCategories.set(id, entry.categoryId);
      }
    }
  }
  const lineIds = new Set<string>();
  for (const [index, line] of lines.entries()) {
    if (!isRecord(line) || !validId(line.lineId)) return `line at entry ${index + 1} needs a valid lineId`;
    if (lineIds.has(line.lineId)) return `line ${line.lineId} is listed twice`;
    lineIds.add(line.lineId);
    if (line.categoryId === '') return `line ${line.lineId} needs a categoryId`;
    const category = typeof line.itemId === 'string' ? itemCategories.get(line.itemId) : undefined;
    if (category === undefined) return `line ${line.lineId} needs a saved item`;
    if (line.categoryId !== category) return `line ${line.lineId} category must match item ${String(line.itemId)}`;
  }
  return null;
}

/** The structure of a whole snapshot, before any saved state is read. Returns why it is malformed, or null. */
export function snapshotProblem(jobId: string, value: unknown): string | null {
  if (!isRecord(value)) return 'snapshot must be an object';
  const extra = unknownKey(value, snapshotKeys);
  if (extra) return `snapshot.${extra} is not a snapshot field`;
  if (value.jobId !== jobId) return 'snapshot.jobId must match the job';
  for (const key of ['customerName', 'customerPhone', 'siteLabel', 'templateId'] as const) {
    if (typeof value[key] !== 'string') return `snapshot.${key} must be a string`;
  }
  for (const key of ['customerName', 'customerPhone', 'siteLabel'] as const) {
    if ((value[key] as string).length > maxDetailLength) return `snapshot.${key} must be at most ${maxDetailLength} characters`;
  }
  for (const [key, limit] of [['customerEmail', maxDetailLength], ['notes', maxJobNotesLength]] as const) {
    if (!Object.hasOwn(value, key)) continue;
    const text = value[key];
    if (typeof text !== 'string') return `snapshot.${key} must be a string`;
    if (text.length > limit) return `snapshot.${key} must be at most ${limit} characters`;
  }
  if (!Array.isArray(value.documents)) return 'snapshot.documents must be a list';
  if (value.documents.length > maxDocumentsPerJob) return `a job may list at most ${maxDocumentsPerJob} documents`;
  const documentIds = new Set<string>();
  for (const document of value.documents) {
    if (!isRecord(document) || typeof document.id !== 'string' || !isDocumentId(document.id)) return `each document needs a valid id of at most ${maxDocumentIdLength} characters`;
    const extraDocumentKey = unknownKey(document, documentKeys);
    if (extraDocumentKey) return `document ${document.id} ${extraDocumentKey} is not a document field`;
    if (documentIds.has(document.id)) return `document ${document.id} is listed twice`;
    documentIds.add(document.id);
    if (typeof document.name !== 'string' || typeof document.mediaType !== 'string' || typeof document.sha256 !== 'string') {
      return `document ${document.id} needs a name, mediaType and sha256`;
    }
    if (document.name.length > maxDocumentNameLength) return `document ${document.id} name must be at most ${maxDocumentNameLength} characters`;
    if (!isMediaType(document.mediaType)) return `document ${document.id} mediaType must be a type/subtype of at most ${maxMediaTypeLength} characters`;
    if (!/^[0-9a-f]{64}$/.test(document.sha256)) return `document ${document.id} sha256 must be 64 lowercase hex characters`;
    if (!wholeNonNegative(document.byteLength)) return `document ${document.id} byteLength must be a whole number`;
  }
  if (value.draft === null) return null;
  const draft = value.draft;
  if (!isRecord(draft)) return 'snapshot.draft must be an object or null';
  const extraDraftKey = unknownKey(draft, draftKeys);
  if (extraDraftKey) return `snapshot.draft.${extraDraftKey} is not a draft field`;
  if (draft.jobId !== jobId) return 'snapshot.draft.jobId must match the job';
  if (typeof draft.templateId !== 'string' || typeof draft.templateName !== 'string') return 'snapshot.draft needs its template';
  if (draft.taxApplied !== false) return 'snapshot.draft.taxApplied must be false';
  if (Object.hasOwn(draft, 'taxRateBps') && !isEstimateTaxRate(draft.taxRateBps)) {
    return 'snapshot.draft.taxRateBps must be from 0 to 10000 whole basis points or null';
  }
  const newer = Object.hasOwn(draft, 'defaultMarkupBps');
  if (newer && (!wholeNonNegative(draft.defaultMarkupBps) || Number(draft.defaultMarkupBps) > maxEstimateMarkupBps)) {
    return `snapshot.draft.defaultMarkupBps must be from 0 to ${maxEstimateMarkupBps} whole basis points`;
  }
  if (newer && (!Array.isArray(draft.categories) || !Array.isArray(draft.items))) return 'snapshot.draft requires both categories and items lists';
  if (Object.hasOwn(draft, 'proposal')) {
    const problem = proposalShapeProblem(draft.proposal);
    if (problem) return `snapshot.draft.proposal: ${problem}`;
  }
  if (!Array.isArray(draft.lines)) return 'snapshot.draft.lines must be a list';
  const quantityField = newer ? 'quantityThousandths' : 'quantity';
  const lineKeys = [...lineFields, quantityField];
  for (const line of draft.lines) {
    if (!isRecord(line) || typeof line.lineId !== 'string' || line.lineId === '') return 'each line needs a lineId';
    const extraLineKey = unknownKey(line, lineKeys);
    if (extraLineKey) return `line ${line.lineId} ${extraLineKey} is not a line field`;
    if (Object.hasOwn(line, 'taxable') && typeof line.taxable !== 'boolean') return `line ${line.lineId} taxable must be true or false`;
    if (Object.hasOwn(line, 'ownerSupplied') && line.ownerSupplied !== true) return `line ${line.lineId} ownerSupplied must be true or absent`;
    if (Object.hasOwn(line, 'allowance') && line.allowance !== true) return `line ${line.lineId} allowance must be true or absent`;
    for (const key of ['categoryId', 'name', 'unit', 'note'] as const) {
      if (typeof line[key] !== 'string') return `line ${line.lineId} ${key} must be a string`;
    }
    const quantity = line[quantityField];
    if (quantity !== null && !wholeNonNegative(quantity) && !(newer && isOversizedLegacyQuantity(quantity))) {
      return `line ${line.lineId} ${quantityField} must be a whole number or null`;
    }
    if (!(newer && line.unitCostCents === null) && !wholeNonNegative(line.unitCostCents)) return `line ${line.lineId} unitCostCents must be whole cents`;
    if (!(newer && line.markupBps === null) && !wholeNonNegative(line.markupBps)) return `line ${line.lineId} markupBps must be whole basis points`;
    if (Object.hasOwn(line, 'markupMicroPercent')) {
      if (!newer || line.markupBps !== null) return `line ${line.lineId} markupMicroPercent must be its only markup, with markupBps null`;
      try {
        checkMarkupMicroPercent(line.markupMicroPercent);
      } catch (error) {
        if (error instanceof EstimateInputError) return `line ${line.lineId} ${error.code.replace(/^invalid_input:/, '')}`;
        throw error;
      }
    }
    if (newer && (String(line.name).trim() === '' || String(line.name).length > maxEstimateLineNameLength)) {
      return `line ${line.lineId} name must be 1 to ${maxEstimateLineNameLength} characters`;
    }
    if (newer && String(line.unit).length > 40) return `line ${line.lineId} unit must be at most 40 characters`;
    if (newer && String(line.note).length > 1000) return `line ${line.lineId} note must be at most 1000 characters`;
    if (line.manualCostCents !== null && !wholeNonNegative(line.manualCostCents)) return `line ${line.lineId} manualCostCents must be whole cents or null`;
    if (line.link !== 'calculated' && line.link !== 'overridden') return `line ${line.lineId} link must be calculated or overridden`;
    if (line.link === 'overridden' && line.manualCostCents === null) return `line ${line.lineId} is overridden without a manual cost`;
  }
  return estimateListsProblem(draft, draft.lines);
}

const importedItemFields = ['allowanceBudget', 'customerFurnished'] as const;

function keepImportedFields(previous: EstimateDraft, draft: StructuredEstimate): StructuredEstimate {
  const priorItems = new Map((previous.items ?? []).map((item) => [item.itemId, item]));
  const priorLines = new Map(previous.lines.map((line) => [line.lineId, line]));
  const lineIds = new Set(draft.lines.map(({ lineId }) => lineId));
  const items = draft.items.map((item) => {
    const prior = priorItems.get(item.itemId);
    let kept = item;
    for (const field of importedItemFields) {
      const saved = prior?.[field];
      if (!Object.hasOwn(item, field)) {
        const removedWithLine = field === 'allowanceBudget' && saved !== undefined && !lineIds.has((saved as { lineId: string }).lineId);
        if (saved !== undefined && !removedWithLine) kept = { ...kept, [field]: structuredClone(saved) };
      } else if (canonicalJson(item[field]) !== canonicalJson(saved)) {
        badSnapshot(`item ${item.itemId} ${field} is set only by estimate.import`);
      }
    }
    return kept;
  });
  const lines = draft.lines.map((line) => {
    const saved = priorLines.get(line.lineId)?.allowance;
    if (!Object.hasOwn(line, 'allowance')) return saved ? { ...line, allowance: true as const } : line;
    if (saved !== line.allowance) badSnapshot(`line ${line.lineId} allowance is set only by estimate.import`);
    return line;
  });
  return { ...draft, items, lines };
}

/** Every saved snapshot fits the app's sync request. */
export function checkSnapshotSize(snapshot: JobSnapshot) {
  if (snapshot.documents.length > maxDocumentsPerJob) {
    throw new OperationFailure('job_too_large', `A job may list at most ${maxDocumentsPerJob} documents. Nothing was saved.`);
  }
  if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > maxSnapshotJsonBytes) {
    throw new OperationFailure('job_too_large', 'This change would make the job larger than the app can sync. Nothing was saved.');
  }
}

export function checkLineName(name: string) {
  if (name.trim().length === 0 || name.length > maxEstimateLineNameLength) {
    invalid('name', `enter a line name with at most ${maxEstimateLineNameLength} characters`);
  }
}

export function requireDetails(snapshot: JobSnapshot, action: string) {
  if (!detailsReady(snapshot)) {
    throw new OperationFailure('details_required', `Add the customer name and site address before you ${action}.`);
  }
}

export function requireDraft(snapshot: JobSnapshot) {
  if (!snapshot.draft) throw new OperationFailure('estimate_not_started', 'Start the estimate from a template first.');
  const problem = snapshotProblem(snapshot.jobId, snapshot);
  if (problem) badSnapshot(problem);
  return readEstimateDraft(snapshot.draft);
}

/** The warranty designation an import carries, or undefined when it carries none. An unknown start date stays null. */
export function importedWarranty(value: unknown): JobWarranty | undefined {
  if (value === undefined) return undefined;
  const fields = value as Record<string, unknown>;
  const extra = Object.keys(fields).find((key) => key !== 'startDate');
  if (extra) invalid(`warranty.${extra}`, 'is not a warranty field');
  const startDate = fields.startDate ?? null;
  if (startDate !== null && (typeof startDate !== 'string' || !isCalendarDate(startDate))) {
    invalid('warranty.startDate', 'must be a real date written YYYY-MM-DD, or null when it is not known');
  }
  return { startDate };
}

export function upgradeForSave(snapshot: JobSnapshot, previous: JobSnapshot | null) {
  const next = readEstimateSnapshot(snapshot);
  if (next.draft) {
    const problem = estimateListsProblem(next.draft, next.draft.lines);
    if (problem) badSnapshot(problem);
    const oversized = next.draft.lines.filter(({ quantityThousandths }) => quantityThousandths !== null && !wholeNonNegative(quantityThousandths));
    if (oversized.length > 0) {
      const stored = previous?.draft ? readEstimateDraft(previous.draft) : null;
      const priorQuantities = new Map(stored?.lines.map(({ lineId, quantityThousandths }) => [lineId, quantityThousandths]));
      const changed = oversized.find(({ lineId, quantityThousandths }) =>
        !isOversizedLegacyQuantity(quantityThousandths) || priorQuantities.get(lineId) !== quantityThousandths);
      if (changed) {
        throw new OperationFailure('amount_out_of_range', `line ${changed.lineId} quantity is outside the range this estimate can store`);
      }
    }
  }
  return next;
}

export function estimateError(error: unknown): never {
  if (error instanceof ProposalInputError) throw new OperationFailure(error.code, error.message);
  if (error instanceof EstimateInputError) {
    const separator = error.code.indexOf(':');
    if (separator !== -1) {
      const code = error.code.slice(0, separator);
      const detail = error.code.slice(separator + 1);
      if (code === 'invalid_input') throw new OperationFailure(code, detail);
      if (code === 'category_not_empty') {
        throw new OperationFailure(code, `Category ${detail} still has items.`, { categoryId: detail });
      }
      if (code === 'unknown_category' || code === 'unknown_item' || code === 'unknown_line') {
        const kind = code.slice('unknown_'.length);
        throw new OperationFailure(code, `This estimate has no ${kind} ${detail}.`, { [`${kind}Id`]: detail });
      }
    }
    if (error.code === 'tax_rate_out_of_range' || (error.code === 'amount_out_of_range' && error.message !== error.code)) {
      throw new OperationFailure(error.code, error.message);
    }
    const messages: Record<string, [OperationErrorCode, string]> = {
      manual_cost_not_whole_cents: ['manual_cost_not_whole_cents', 'Manual cost must be whole cents of 0 or more.'],
      amount_out_of_range: ['amount_out_of_range', 'This amount is outside the range this estimate can store. Nothing was saved.'],
    };
    const known = messages[error.code];
    if (known) throw new OperationFailure(known[0], known[1]);
  }
  throw error;
}

/** A single edit that would break an imported allowance budget or customer-furnished item is refused before saving. */
export function checkImportedScope(snapshot: JobSnapshot) {
  const conflict = snapshot.draft && importedScopeProblem(readEstimateDraft(snapshot.draft));
  if (conflict) throw new OperationFailure('imported_scope_conflict', `${conflict} Nothing was saved.`);
}

export type SnapshotTransitionHooks = {
  carriedEstimate?: boolean;
  carriedDocuments?: boolean;
  verifyStoredDocument: (jobId: string, document: JobDocument) => void;
  checkLock?: (previous: JobSnapshot, next: JobSnapshot) => void;
};

/**
 * Runtime-portable whole-snapshot transition checks shared by local Node and Cloudflare Durable Object stores.
 */
export function checkBaseSnapshotTransition(
  jobId: string,
  previous: JobSnapshot | null,
  snapshot: JobSnapshot,
  hooks: SnapshotTransitionHooks,
): JobSnapshot {
  const { carriedEstimate = false, carriedDocuments = false, verifyStoredDocument, checkLock } = hooks;
  if (previous?.draft?.defaultMarkupBps !== undefined && snapshot.draft && snapshot.draft.defaultMarkupBps === undefined) {
    badSnapshot('this estimate has newer fields; reload the app');
  }
  if (previous?.draft && hasEstimateItems(previous.draft) && snapshot.draft && !hasEstimateItems(snapshot.draft)) {
    badSnapshot('this estimate has items; reload the app');
  }
  if (previous?.draft?.proposal && !snapshot.draft?.proposal) badSnapshot('snapshot.draft.proposal cannot remove the saved proposal');
  const template = estimateTemplate(snapshot.templateId);
  if (!template) return badSnapshot(`templateId ${snapshot.templateId} is not a known template`);
  const draft = snapshot.draft;
  const previousDraft = previous?.draft;
  if (previousDraft && draft && (previousDraft.taxRateBps !== undefined || previousDraft.lines.some((line) => line.taxable !== undefined))
    && (draft.taxRateBps === undefined || draft.lines.some((line) => line.taxable === undefined))) {
    badSnapshot('this estimate has newer fields; reload the app');
  }
  if (previous?.draft && !draft) badSnapshot('snapshot.draft cannot remove the saved estimate');
  if (draft?.proposal) {
    const { scheduleTemplateId, planDocumentIds } = draft.proposal;
    if (scheduleTemplateId !== null && !findScheduleTemplate(scheduleTemplateId)) {
      badSnapshot(`Schedule template ${scheduleTemplateId} is not known`);
    }
    const availableIds = new Set(snapshot.documents.map((document) => document.id));
    const missing = planDocumentIds.find((id) => !availableIds.has(id));
    if (missing !== undefined) badSnapshot(`Proposal plan ${missing} is not a document on this job`);
  }
  if (draft) {
    if (draft.templateId !== snapshot.templateId) badSnapshot('snapshot.draft must use the job template');
    if (draft.defaultMarkupBps === undefined && draft.lines.length === 0) badSnapshot('snapshot.draft needs at least one line');
    const lineIds = new Set<string>();
    const previousNames = new Map(previous?.draft?.lines.map((line) => [line.lineId, line.name]));
    for (const line of draft.lines) {
      if (lineIds.has(line.lineId)) badSnapshot(`line ${line.lineId} is listed twice`);
      lineIds.add(line.lineId);
      if (line.categoryId === '') badSnapshot(`line ${line.lineId} needs a categoryId`);
      if (previousNames.has(line.lineId) && previousNames.get(line.lineId) !== line.name) checkLineName(line.name);
    }
    if (!previous?.draft && !carriedEstimate) requireDetails(snapshot, 'start the estimate');
  }
  const kept = new Set((previous?.documents ?? []).map((document) => canonicalJson(document)));
  for (const document of snapshot.documents) {
    if (kept.has(canonicalJson(document))) continue;
    if (!carriedDocuments) requireDetails(snapshot, 'attach documents');
    if (!isDocumentName(document.name)) badSnapshot(`document ${document.id} needs a name`);
    verifyStoredDocument(jobId, document);
  }
  let next = upgradeForSave(snapshot, previous);
  if (next.draft && draft && !hasEstimateItems(draft) && previous?.draft && !hasEstimateItems(previous.draft)) {
    const priorNames = new Map(readEstimateDraft(previous.draft).items.map(({ itemId, name }) => [itemId, name]));
    const items = next.draft.items.map((item) => ({ ...item, name: priorNames.get(item.itemId) ?? item.name }));
    next = { ...next, draft: { ...next.draft, items } };
  }
  if (next.draft && previousDraft?.items) {
    const priorItems = new Map(previousDraft.items.map((item) => [item.itemId, item]));
    next = {
      ...next,
      draft: {
        ...next.draft,
        items: next.draft.items.map((item) => {
          const prior = priorItems.get(item.itemId);
          if (!prior) return item;
          let restored = item;
          if (restored.specification === undefined && prior.specification !== undefined) restored = { ...restored, specification: prior.specification };
          if (restored.allowance === undefined && prior.allowance !== undefined) restored = { ...restored, allowance: prior.allowance };
          return restored;
        }),
      },
    };
  }
  if (next.draft) {
    const savedOwnerIds = new Set(previousDraft?.lines.filter(({ ownerSupplied }) => ownerSupplied).map(({ lineId }) => lineId));
    next = {
      ...next,
      draft: {
        ...next.draft,
        lines: next.draft.lines.map((line) => {
          if (savedOwnerIds.has(line.lineId)) return line.ownerSupplied ? line : { ...line, ownerSupplied: true };
          if (line.ownerSupplied) badSnapshot('Use estimate.set_owner_item to change who supplies an estimate line.');
          return line;
        }),
      },
    };
  }
  if (next.draft && previousDraft) next = { ...next, draft: keepImportedFields(previousDraft, next.draft) };
  if (next.draft) {
    const conflict = importedScopeProblem(readEstimateDraft(next.draft));
    if (conflict) badSnapshot(conflict);
  }
  const savedFurnished = previousDraft?.proposal?.customerFurnished;
  if (next.draft?.proposal && savedFurnished && !Object.hasOwn(next.draft.proposal, 'customerFurnished')) {
    next = { ...next, draft: { ...next.draft, proposal: { ...next.draft.proposal, customerFurnished: structuredClone(savedFurnished) } } };
  }
  if (previous && checkLock) checkLock(previous, next);
  if (next.draft) {
    try {
      assertEstimateAmounts(next.draft);
    } catch (error) {
      if (draft?.defaultMarkupBps === undefined && error instanceof EstimateInputError) badSnapshot(error.message);
      estimateError(error);
    }
  }
  checkSnapshotSize(next);
  return next;
}

/** The largest base64 text an 8 MB file can need. Checked before anything else reads the text. */
const maxDocumentBase64Length = Math.ceil(maxDocumentBytes / 3) * 4;

/** Decode strict base64: length first, then a linear character check, then the decoded size. */
export function decodeDocumentBase64(encoded: string): Buffer {
  if (encoded.length > maxDocumentBase64Length) throw new OperationFailure('document_too_large', 'This file is over 8 MB. It was not added.');
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) invalid('bytesBase64', 'must be base64');
  const bytes = Buffer.from(encoded, 'base64');
  const sizeError = documentSizeError(bytes.length);
  if (sizeError) throw new OperationFailure(bytes.length === 0 ? 'document_empty' : 'document_too_large', sizeError);
  return bytes;
}

export function savedRevision(store: JobStore, jobId: string, revision: unknown) {
  const job = readJobOrThrow(store, jobId);
  const wanted = typeof revision === 'number' ? revision : job.revision;
  const found = store.readRevision(jobId, wanted);
  if (!found) throw new OperationFailure('unknown_revision', `Job ${jobId} has no saved revision ${wanted}.`, { latestRevision: job.revision });
  return found;
}

export function estimateView(template: EstimateTemplate, snapshot: JobSnapshot, revision: number) {
  const draft = requireDraft(snapshot);
  const rows = estimateRows(template, draft);
  const { amounts, ...total } = estimatePendingTotal(rows, draft);
  const emptyAllowances = new Set(emptyAllowanceItems(draft).map(({ itemId }) => itemId));
  const allowanceLines = new Set(draft.lines.flatMap((line) => (line.allowance ? [line.lineId] : [])));
  const categories = new Map(draft.categories.map((category) => [category.categoryId, {
    ...category, itemIds: [] as string[],
  }]));
  const linesById = new Map(draft.lines.map((line) => [line.lineId, line]));
  const items = new Map(draft.items.map((item) => {
    categories.get(item.categoryId)!.itemIds.push(item.itemId);
    const budgetLine = item.allowanceBudget && linesById.get(item.allowanceBudget.lineId);
    const allowanceBudget = budgetLine ? {
      allowanceBudget: {
        lineId: budgetLine.lineId, quantityThousandths: budgetLine.quantityThousandths, unit: budgetLine.unit, unitCostCents: budgetLine.unitCostCents,
      },
    } : {};
    return [item.itemId, {
      ...item, ...allowanceBudget, lineIds: [] as string[], overriddenCount: 0, taxableLineCount: 0,
    }];
  }));
  const lineRows = new Map(rows.flatMap((row) => (row.kind === 'line' ? [[row.lineId, row] as const] : [])));
  for (const line of draft.lines) {
    const item = items.get(line.itemId)!;
    item.lineIds.push(line.lineId);
    if (line.taxable) item.taxableLineCount += 1;
    if (line.link === 'overridden') item.overriddenCount += 1;
  }
  function groupAmounts(lineIds: string[], isItem: boolean, pendingAllowances = 0) {
    const { amounts: groupAmt, incompleteCount: missingLines } = estimateTotalLabel(lineIds.map((lineId) => lineRows.get(lineId)!));
    const incompleteCount = missingLines + pendingAllowances;
    const { afterMarkupCents, taxCents, totalCents } = groupAmt;
    const costCents = isItem && incompleteCount > 0 ? null : groupAmt.costCents;
    const chargeCents = costCents === null ? null : afterMarkupCents;
    return {
      costCents, chargeCents, markupCents: costCents === null || chargeCents === null ? null : chargeCents - costCents,
      incompleteCount, amounts: { afterMarkupCents, taxCents, totalCents },
    };
  }
  return {
    jobId: snapshot.jobId,
    revision,
    templateId: draft.templateId,
    defaultMarkupBps: draft.defaultMarkupBps,
    taxApplied: false,
    taxRateBps: draft.taxRateBps,
    amounts,
    projectCost: estimateProjectCost(rows, draft),
    proposal: proposalContent(draft),
    categories: [...categories.values()].map((category) => ({
      ...category,
      ...groupAmounts(
        category.itemIds.flatMap((itemId) => items.get(itemId)!.lineIds),
        false,
        category.itemIds.filter((itemId) => emptyAllowances.has(itemId)).length,
      ),
    })),
    items: [...items.values()].map((item) => ({
      ...item,
      grouped: item.grouped ?? false,
      allowance: item.allowance ?? false,
      ...groupAmounts(item.lineIds, true, emptyAllowances.has(item.itemId) ? 1 : 0),
    })),
    rows: rows.map((row) => (row.kind === 'category'
      ? row
      : {
          kind: row.kind, lineId: row.lineId, categoryId: row.categoryId, name: row.name, unit: row.unit, note: row.note,
          unitCostCents: row.unitCostCents, markupBps: row.markupBps,
          ...(row.markupMicroPercent === undefined ? {} : { markupMicroPercent: row.markupMicroPercent }),
          markupSource: row.markupSource, taxable: row.taxable, projection: row.projection,
          ...(row.ownerSupplied ? { ownerSupplied: true } : {}),
          ...(allowanceLines.has(row.lineId) ? { allowance: true } : {}),
          quantityThousandths: row.projection.quantityThousandths,
          helper: row.projection.link === 'overridden' ? 'disconnected' : 'connected',
          calculation: calculationText(row),
        })),
    total: { ...total, cents: amounts.afterMarkupCents, formatted: formatCents(amounts.afterMarkupCents) },
  };
}

export function writeAnswer(store: JobStore, jobId: string, applied: ApplyResult, input: Record<string, unknown>) {
  if (applied.status === 'rejected') {
    if (applied.reason === 'unknown_job') throw new OperationFailure('unknown_job', `No job has the ID ${jobId}.`);
    throw new OperationFailure('request_id_reused', 'This requestId was already used for a different request. Nothing was saved. Use a new requestId for a new change.', {
      requestId: input.requestId,
    });
  }
  if (applied.status === 'conflict') {
    throw new OperationFailure(
      'stale_base_revision',
      `Job ${jobId} is at saved revision ${applied.serverRevision}, not ${String(input.baseRevision)}. Nothing was saved. Read the job and apply the change to the current revision.`,
      { baseRevision: input.baseRevision, serverRevision: applied.serverRevision },
    );
  }
  const latest = store.readJob(jobId);
  return {
    status: 'accepted',
    replayed: applied.replayed,
    jobId,
    requestId: applied.ack.opId,
    baseRevision: applied.ack.baseRevision,
    revision: applied.ack.revision,
    latestRevision: latest?.revision ?? applied.ack.revision,
    history: historyView(applied.entry),
    snapshot: applied.snapshot,
  };
}
