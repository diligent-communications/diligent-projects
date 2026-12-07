/**
 * The Estimate workflow: jobs, their documents, the estimate and the proposal preview. Its catalog operations
 * (`estimateWorkflow`) and the app's own job routes (`checkAppCreate`, `saveAppSnapshot`, the document routes) live
 * here, so both share this file's snapshot rules, revision checks and document checks. The framework they are built
 * on is `catalog.ts`; `operations.ts` registers this workflow.
 */
import { createHash } from 'node:crypto';
import {
  EstimateInputError,
  assertEstimateAmounts,
  calculationText,
  deriveDraft,
  emptyAllowanceItems,
  estimatePendingTotal,
  estimateRows,
  estimateTotalLabel,
  estimateProjectCost,
  setEstimateOwnerItem,
  formatCents,
  hasEstimateItems,
  checkMarkupMicroPercent,
  importedScopeProblem,
  isEstimateTaxRate,
  isOversizedLegacyQuantity,
  maxEstimateLineNameLength,
  maxEstimateMarkupBps,
  maxEstimateMarkupMicroPercent,
  maxTaxableLineIds,
  moveCategory,
  moveItem,
  moveLine,
  putCategory,
  putItem,
  putLine,
  readEstimateDraft,
  reconnect,
  removeCategory,
  removeItem,
  removeLine,
  renameEstimateCategory,
  renameEstimateItem,
  renameEstimateLine,
  setDefaultMarkup,
  setEstimateTaxRate,
  setEstimateTaxable,
  setManualCost,
  setQuantity,
  setQuantityThousandths,
  type EstimateDraft,
  type EstimateTemplate,
  type StructuredEstimate,
} from '../src/estimate/model.ts';
import { estimateTemplate, starterTemplate } from '../src/estimate/templates.ts';
import { buildImportedSnapshot } from './estimate-import.ts';
import {
  maxProposalDetailLength,
  maxProposalTextLength,
  proposalContent,
  proposalDetailProblem,
  ProposalInputError,
  proposalListFields,
  proposalRowIdPattern,
  proposalShapeProblem,
  putProposalRow,
  removeProposalPlan,
  removeProposalRow,
  setProposalOverview,
  setProposalPlans,
  setProposalScheduleTemplate,
  type ProposalList,
} from '../src/estimate/proposal.ts';
import {
  documentSizeError,
  isDocumentName,
  isMediaType,
  maxDetailLength,
  maxJobNotesLength,
  maxDocumentBytes,
  maxDocumentNameLength,
  maxDocumentsPerJob,
  maxMediaTypeLength,
  maxSnapshotJsonBytes,
  mediaTypePattern,
} from '../src/jobs/limits.ts';
import { readContract } from '../src/draws/contract.ts';
import { isBillingHeld } from '../src/draws/model.ts';
import { buildPacket, contractorChargeLabel, detailsReady, packetAmountLabels } from '../src/jobs/packet.ts';
import { canonicalJson, readEstimateSnapshot, type Actor, type JobDocument, type JobSnapshot, type JobWarranty, type SubmitResult } from '../src/jobs/revision.ts';
import { findScheduleTemplate } from '../src/schedule/templates.ts';
import {
  OperationFailure,
  baseRevisionField as revisionInput,
  historyView,
  idPattern,
  invalid,
  isCalendarDate,
  jobIdField,
  readJobOrThrow,
  requestHash,
  writeFields as catalogWriteFields,
  type FieldSchema,
  type OperationContext,
  type OperationDefinition,
  type OperationErrorCode,
  type Workflow,
} from './catalog.ts';
import { hashBytes, isDocumentId, isStorageId, maxDocumentIdLength, type ApplyResult, type JobStore, type StagedDocument } from './job-store.ts';
import { checkAcceptedOwnerItems, checkEstimateGrouping, checkEstimateLock, estimateLockState, requireEstimateUnlocked } from './estimate-lock.ts';
import { readAcceptedEstimatePacket, readDatedProposalSchedule } from './draws-operations.ts';
import { drawsStoreFor } from './draws-store.ts';
import { ownerContractAmounts } from '../src/draws/owner-items.ts';
import { billingStoreFor } from './billing-store.ts';

// ---------------------------------------------------------------------------------------------------------------
// Templates

export { templates } from '../src/estimate/templates.ts';

function findTemplate(templateId: string): EstimateTemplate {
  const found = estimateTemplate(templateId);
  if (!found) throw new OperationFailure('unknown_template', `No template has the ID ${templateId}.`);
  return found;
}

/** Document IDs are shorter: the `<id>.json` record stored beside the bytes must be a valid ID too. */
const documentIdPattern = `^[A-Za-z0-9][A-Za-z0-9._-]{0,${maxDocumentIdLength - 1}}$`;

/** The default document ID for a requestId: `doc-<requestId>`, or a fixed-length hash of it when that is too long. */
export function defaultDocumentId(requestId: string) {
  const plain = `doc-${requestId}`;
  if (plain.length <= maxDocumentIdLength) return plain;
  return `doc-${createHash('sha256').update(requestId).digest('hex')}`;
}

const baseRevisionField = revisionInput('Saved revision this change is based on. A write against an older revision is refused with stale_base_revision and changes nothing.');
const lineIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Estimate line ID, such as materials.' };
const categoryIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Estimate category ID.' };
const itemIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Estimate item ID.' };
const quantityThousandthsField: FieldSchema = {
  type: 'integer', minimum: 0, nullable: true, description: 'Whole thousandths of a unit, or null when unknown. For example, 12.5 units is 12500.',
};
const revisionField: FieldSchema = { type: 'integer', minimum: 1, description: 'Saved revision to read. Defaults to the latest saved revision.' };

function writeFields(extra: Record<string, FieldSchema>): Record<string, FieldSchema> {
  return catalogWriteFields(baseRevisionField, extra);
}

/** Estimate refusal codes and their HTTP status. */
const estimateRefusals: Record<string, number> = {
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

// ---------------------------------------------------------------------------------------------------------------
// Whole-snapshot checks for the app's own create and sync routes. Agents never send whole snapshots; they use the
// single-edit operations. The app's routes hold each snapshot to the same rules those operations enforce: a strict
// shape with no unknown fields, the job's template, the estimate range, the customer details an estimate and its
// documents need, and document records that match bytes already stored on the local API.

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function wholeNonNegative(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const snapshotKeys = ['jobId', 'customerName', 'customerEmail', 'customerPhone', 'siteLabel', 'notes', 'templateId', 'draft', 'documents'];
const documentKeys = ['id', 'name', 'mediaType', 'byteLength', 'sha256'];
const draftKeys = ['jobId', 'templateId', 'templateName', 'taxApplied', 'taxRateBps', 'categories', 'items', 'lines', 'proposal', 'defaultMarkupBps'];
const lineFields = ['lineId', 'categoryId', 'itemId', 'name', 'unit', 'note', 'unitCostCents', 'markupBps', 'markupMicroPercent', 'manualCostCents', 'link', 'taxable', 'ownerSupplied', 'allowance'];

function unknownKey(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).find((key) => !allowed.includes(key)) ?? null;
}

function badSnapshot(reason: string): never {
  throw new OperationFailure('invalid_input', reason, { field: 'snapshot', reason });
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && isStorageId(value);
}

function estimateListsProblem(draft: Record<string, unknown>, lines: unknown[]): string | null {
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

/**
 * Item allowance budgets, line allowance flags and customer-furnished items are set only by `estimate.import`. A sync
 * from a copy that leaves them out, as an older app does when it rebuilds an edited row, keeps the saved values, except
 * a budget whose line the copy removed; a sync that adds or changes one is refused. The result is then held to
 * `importedScopeProblem` like every other write.
 */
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
        // A budget is its line: a copy that removed the line removed the budget with it, as remove_line does.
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
function checkSnapshotSize(snapshot: JobSnapshot) {
  if (snapshot.documents.length > maxDocumentsPerJob) {
    throw new OperationFailure('job_too_large', `A job may list at most ${maxDocumentsPerJob} documents. Nothing was saved.`);
  }
  if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > maxSnapshotJsonBytes) {
    throw new OperationFailure('job_too_large', 'This change would make the job larger than the app can sync. Nothing was saved.');
  }
}

/**
 * Check a structurally valid snapshot against the saved job it would replace (null for a new job). Runs inside the
 * store's read-and-write step, after the replay and revision checks, so a stale write is reported as a conflict first.
 *
 * A draft the app sends is checked as a saved estimate of its own (the job template's ID, at least one line, unique
 * line IDs, a category on each line, storable amounts), not against today's template or the saved estimate's fixed
 * values. An estimate is an independent copy of its template once started, and the app's copy may have been started
 * from an older template, offline or in a tab running an older bundle, so a later template change never strands it.
 * The same check applies to the app's create and to its sync write. A saved estimate cannot be removed.
 *
 * A newly started estimate needs the customer name and site address. On the app's create (`carriedEstimate`), the
 * draft is not newly started: the app only starts an estimate once both are filled in, and either may be cleared
 * afterwards, as `job.update_details` and the sync write allow. So the create does not ask for them again.
 *
 * Newly listed documents need them too, except on the first sync after the app's create (`carriedDocuments`). That
 * create carries no documents, so the documents of the browser's copy, each attached while both details were filled
 * in, are uploaded and listed by the sync that follows it, when restoring a job the API lost or on a browser job's
 * first sync. They are carried, not newly attached, so a detail cleared since then does not hold back that sync.
 */
export function checkSnapshotTransition(
  store: JobStore,
  jobId: string,
  previous: JobSnapshot | null,
  snapshot: JobSnapshot,
  carriedEstimate = false,
  carriedDocuments = false,
) {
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
    // As document.attach: a new or changed entry needs a name, and it must repeat the stored record exactly, so a
    // stored document ID never carries a different name or media type in the job than in document.read or the download.
    if (!isDocumentName(document.name)) badSnapshot(`document ${document.id} needs a name`);
    const stored = store.readDocument(jobId, document.id);
    if (!stored || stored.bytes.length !== document.byteLength || hashBytes(stored.bytes) !== document.sha256) {
      badSnapshot(`document ${document.id} must match a file already stored on the local API`);
    }
    if (stored.document.name !== document.name || stored.document.mediaType !== document.mediaType) {
      badSnapshot(`document ${document.id} name and mediaType must match the stored file`);
    }
  }
  let next = upgradeForSave(snapshot, previous);
  // An older tab can still rename a line in a flat estimate. Keep the names of the items that the saved lines implied.
  if (next.draft && draft && !hasEstimateItems(draft) && previous?.draft && !hasEstimateItems(previous.draft)) {
    const priorNames = new Map(readEstimateDraft(previous.draft).items.map(({ itemId, name }) => [itemId, name]));
    const items = next.draft.items.map((item) => ({ ...item, name: priorNames.get(item.itemId) ?? item.name }));
    next = { ...next, draft: { ...next.draft, items } };
  }
  if (next.draft && previousDraft?.items) {
    // Older clients rebuild edited items without specification or allowance. Explicit null or false clears them.
    const priorItems = new Map(previousDraft.items.map((item) => [item.itemId, item]));
    next = { ...next, draft: { ...next.draft, items: next.draft.items.map((item) => {
      const prior = priorItems.get(item.itemId);
      if (!prior) return item;
      let restored = item;
      if (restored.specification === undefined && prior.specification !== undefined) restored = { ...restored, specification: prior.specification };
      if (restored.allowance === undefined && prior.allowance !== undefined) restored = { ...restored, allowance: prior.allowance };
      return restored;
    }) } };
  }
  if (next.draft) {
    const savedOwnerIds = new Set(previousDraft?.lines.filter(({ ownerSupplied }) => ownerSupplied).map(({ lineId }) => lineId));
    next = { ...next, draft: { ...next.draft, lines: next.draft.lines.map((line) => {
      if (savedOwnerIds.has(line.lineId)) return line.ownerSupplied ? line : { ...line, ownerSupplied: true };
      if (line.ownerSupplied) badSnapshot('Use estimate.set_owner_item to change who supplies an estimate line.');
      return line;
    }) } };
  }
  if (next.draft && previousDraft) next = { ...next, draft: keepImportedFields(previousDraft, next.draft) };
  if (next.draft) {
    const conflict = importedScopeProblem(readEstimateDraft(next.draft));
    if (conflict) badSnapshot(conflict);
  }
  const savedFurnished = previousDraft?.proposal?.customerFurnished;
  if (next.draft?.proposal && savedFurnished && !Object.hasOwn(next.draft.proposal, 'customerFurnished')) {
    // Older clients save the proposal without Customer to furnish. Keep the saved rows; an explicit empty list clears them.
    next = { ...next, draft: { ...next.draft, proposal: { ...next.draft.proposal, customerFurnished: structuredClone(savedFurnished) } } };
  }
  if (previous) {
    checkEstimateLock(store, previous, next);
    checkEstimateGrouping(store, previous, next);
    checkAcceptedOwnerItems(store, previous, next);
  }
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

function checkLineName(name: string) {
  if (name.trim().length === 0 || name.length > maxEstimateLineNameLength) {
    invalid('name', `enter a line name with at most ${maxEstimateLineNameLength} characters`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Documents, shared by document.attach, document.read and the app's document routes.

/** The largest base64 text an 8 MB file can need. Checked before anything else reads the text. */
const maxDocumentBase64Length = Math.ceil(maxDocumentBytes / 3) * 4;

/** Decode strict base64: length first, then a linear character check, then the decoded size. */
export function decodeDocumentBase64(encoded: string): Buffer {
  if (encoded.length > maxDocumentBase64Length) throw new OperationFailure('document_too_large', 'This file is over 8 MB. It was not added.');
  // One character class and no grouping: linear time, and no stack growth on long input.
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) invalid('bytesBase64', 'must be base64');
  const bytes = Buffer.from(encoded, 'base64');
  const sizeError = documentSizeError(bytes.length);
  if (sizeError) throw new OperationFailure(bytes.length === 0 ? 'document_empty' : 'document_too_large', sizeError);
  return bytes;
}

/** A storage error from the job store's document writes, as the refusal the caller sees. */
function documentStoreFailure(error: unknown, documentId: string): unknown {
  if (error instanceof Error && error.message === 'document_write_unverified') {
    return new OperationFailure('document_write_unverified', 'The stored file did not read back with the same bytes. It was not attached.');
  }
  if (error instanceof Error && error.message === 'attachment_publication_busy') {
    // Retryable: Windows still held the file after every bounded attempt. The rename's own error stays on the server
    // as the cause; the answer names the refusal plainly. Prior bytes and the saved revision are unchanged.
    return Object.assign(new OperationFailure(
      'attachment_publication_busy',
      `Document ${documentId} could not be stored yet because Windows is still using the file. Nothing was saved. Send the same request again shortly.`,
      { documentId },
    ), { cause: error.cause });
  }
  if (error instanceof Error && error.message === 'document_id_exists') {
    return new OperationFailure(
      'document_id_exists',
      `Document ${documentId} is already stored for this job with different bytes, name or media type. Its file was not replaced. Use a new documentId.`,
      { documentId },
    );
  }
  return error;
}

/** Store a document's bytes. A document ID already stored with different bytes is refused, so retained evidence is never replaced. */
export function storeDocument(store: JobStore, jobId: string, document: JobDocument, bytes: Buffer): JobDocument {
  try {
    return store.putDocument(jobId, document, bytes);
  } catch (error) {
    throw documentStoreFailure(error, document.id);
  }
}

/** The newest saved record of a document: on the latest revision, or else the latest earlier revision that listed it. */
function listedDocument(store: JobStore, jobId: string, documentId: string) {
  // One read of the job's saved revisions, newest first.
  for (const { snapshot } of store.readSnapshots(jobId)) {
    const found = snapshot.documents.find((document) => document.id === documentId);
    if (found) return found;
  }
  return null;
}

/** A stored document whose bytes match both its stored record and the job's saved record of it. Anything else is refused. */
export function verifiedDocument(store: JobStore, jobId: string, documentId: string) {
  const job = readJobOrThrow(store, jobId);
  const found = store.readDocument(jobId, documentId);
  if (!found) throw new OperationFailure('unknown_document', `Job ${jobId} has no stored document ${documentId}.`);
  const actual = { byteLength: found.bytes.length, sha256: hashBytes(found.bytes) };
  const listed = listedDocument(store, jobId, documentId);
  const records: Array<[string, JobDocument | null]> = [['stored record', found.document], ['job revision', listed]];
  for (const [source, record] of records) {
    if (!record) continue;
    if (record.byteLength !== actual.byteLength || record.sha256 !== actual.sha256) {
      throw new OperationFailure(
        'document_integrity_mismatch',
        `The stored bytes of document ${documentId} do not match its ${source}. They were not returned.`,
        { documentId, source, expected: { byteLength: record.byteLength, sha256: record.sha256 }, actual },
      );
    }
  }
  return { document: found.document, bytes: found.bytes, onLatestRevision: job.snapshot.documents.some((document) => document.id === documentId) };
}

/**
 * The app's sync write: save a whole snapshot as the next revision. Keyed by the op ID plus a hash of the snapshot,
 * as the app's retries expect. A malformed or refused snapshot throws OperationFailure, and nothing is written.
 */
export function saveAppSnapshot(
  store: JobStore,
  jobId: string,
  request: { opId: string; baseRevision: number; snapshot: unknown },
  actor: Actor,
  now: () => string = () => new Date().toISOString(),
): SubmitResult {
  const problem = snapshotProblem(jobId, request.snapshot);
  if (problem) badSnapshot(problem);
  const snapshot = request.snapshot as JobSnapshot;
  // The check runs only when baseRevision is the saved revision, so this is the sync right after the app's create,
  // which is recorded as a person. A job created through job.create by an agent gets its documents through document.attach.
  const firstSyncAfterAppCreate = request.baseRevision === 1 && store.readRevision(jobId, 1)?.createdBy?.kind === 'person';
  return store.submit(
    jobId,
    { opId: request.opId, baseRevision: request.baseRevision, snapshot },
    { actor, operation: appSyncOperation, at: now() },
    (current) => checkSnapshotTransition(store, jobId, current, snapshot, false, firstSyncAfterAppCreate),
  );
}

/** History name of the app's whole-snapshot sync write. It is not a catalog operation: agents cannot send it. */
export const appSyncOperation = 'app.sync_snapshot';

/**
 * The app's create: the same structure and rules, against no saved job. A draft it carries is kept as the saved
 * estimate it already is, so an estimate started from an older template is created rather than stranded, and one
 * whose customer name or site address was cleared after it was started is created as it is.
 */
export function checkAppCreate(store: JobStore, jobId: string, value: unknown): JobSnapshot {
  const problem = snapshotProblem(jobId, value);
  if (problem) badSnapshot(problem);
  const snapshot = value as JobSnapshot;
  return checkSnapshotTransition(store, jobId, null, snapshot, true);
}

// ---------------------------------------------------------------------------------------------------------------
// The catalog

function savedRevision(store: JobStore, jobId: string, revision: unknown) {
  const job = readJobOrThrow(store, jobId);
  const wanted = typeof revision === 'number' ? revision : job.revision;
  const found = store.readRevision(jobId, wanted);
  if (!found) throw new OperationFailure('unknown_revision', `Job ${jobId} has no saved revision ${wanted}.`, { latestRevision: job.revision });
  return found;
}

function requireDetails(snapshot: JobSnapshot, action: string) {
  if (!detailsReady(snapshot)) {
    throw new OperationFailure('details_required', `Add the customer name and site address before you ${action}.`);
  }
}

function requireDraft(snapshot: JobSnapshot) {
  if (!snapshot.draft) throw new OperationFailure('estimate_not_started', 'Start the estimate from a template first.');
  const problem = snapshotProblem(snapshot.jobId, snapshot);
  if (problem) badSnapshot(problem);
  return readEstimateDraft(snapshot.draft);
}

/** The warranty designation an import carries, or undefined when it carries none. An unknown start date stays null. */
function importedWarranty(value: unknown): JobWarranty | undefined {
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

function upgradeForSave(snapshot: JobSnapshot, previous: JobSnapshot | null) {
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

function estimateError(error: unknown): never {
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

function writeAnswer(store: JobStore, jobId: string, applied: ApplyResult, input: Record<string, unknown>) {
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

/**
 * The refusal for a job save that Windows still held after the job store's bounded retry. Only the error the store
 * marks `jobSaveHeld` (a sharing-class failure of the final jobs.json replacement) becomes `job_save_busy`, HTTP 423:
 * nothing was committed and no receipt was recorded, so the same request can be sent again. The rename error stays on
 * the server as the cause; the answer names no local path. Any other error is returned unchanged.
 */
export function jobSaveRefusal(error: unknown, jobId: string): unknown {
  if ((error as { jobSaveHeld?: unknown } | null)?.jobSaveHeld !== true) return error;
  return Object.assign(new OperationFailure(
    'job_save_busy',
    `The job change was not committed because Windows is still using the job file. Nothing was saved to job ${jobId}. Send the same request again shortly.`,
    { jobId },
  ), { cause: error });
}

/** A single edit that would break an imported allowance budget or customer-furnished item is refused before saving. */
function checkImportedScope(snapshot: JobSnapshot) {
  const conflict = snapshot.draft && importedScopeProblem(readEstimateDraft(snapshot.draft));
  if (conflict) throw new OperationFailure('imported_scope_conflict', `${conflict} Nothing was saved.`);
}

function revisionedWrite(
  context: OperationContext,
  operation: string,
  input: Record<string, unknown>,
  change: (current: JobSnapshot) => JobSnapshot,
  contentHash = requestHash(operation, input, context.actor),
) {
  const jobId = input.jobId as string;
  let applied: ApplyResult;
  try {
    applied = context.store.apply(
      jobId,
      {
        opId: input.requestId as string,
        baseRevision: input.baseRevision as number,
        contentHash,
        meta: { actor: context.actor, operation, at: context.now() },
      },
      (current) => {
        let next: JobSnapshot;
        try {
          next = change(current);
        } catch (error) {
          return estimateError(error);
        }
        checkEstimateLock(context.store, current, next);
        checkEstimateGrouping(context.store, current, next);
        checkAcceptedOwnerItems(context.store, current, next);
        const upgraded = upgradeForSave(next, current);
        checkImportedScope(upgraded);
        checkSnapshotSize(upgraded);
        return upgraded;
      },
    );
  } catch (error) {
    throw jobSaveRefusal(error, jobId);
  }
  return writeAnswer(context.store, jobId, applied, input);
}

const proposalRowFields: Record<string, FieldSchema> = {
  list: { type: 'string', enum: Object.keys(proposalListFields), description: 'Proposal list that owns the row.' },
  rowId: { type: 'string', pattern: proposalRowIdPattern, description: 'Stable row ID, unique within its proposal list.' },
};

function proposalWrite({
  name, tool, title, description, app, destructive = false, fields, required, change,
}: Pick<OperationDefinition, 'name' | 'tool' | 'title' | 'description' | 'app'> & {
  destructive?: boolean;
  fields: Record<string, FieldSchema>;
  required: string[];
  change: (current: JobSnapshot, draft: EstimateDraft, input: Record<string, unknown>) => EstimateDraft;
}): OperationDefinition {
  return {
    name, tool, title, description, app, destructive,
    access: 'write',
    revisioned: true,
    idempotent: true,
    subject: 'job',
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: { properties: writeFields(fields), required: ['jobId', 'baseRevision', 'requestId', ...required] },
    run(context, input) {
      return revisionedWrite(context, name, input, (current) => {
        const draft = requireDraft(current);
        requireEstimateUnlocked(context.store, current.jobId);
        return { ...current, draft: change(current, draft, input) };
      });
    },
  };
}

function estimateView(template: EstimateTemplate, snapshot: JobSnapshot, revision: number) {
  const draft = requireDraft(snapshot);
  const rows = estimateRows(template, draft);
  const { amounts, ...total } = estimatePendingTotal(rows, draft);
  const emptyAllowances = new Set(emptyAllowanceItems(draft).map(({ itemId }) => itemId));
  const allowanceLines = new Set(draft.lines.flatMap((line) => line.allowance ? [line.lineId] : []));
  const categories = new Map(draft.categories.map((category) => [category.categoryId, {
    ...category, itemIds: [] as string[],
  }]));
  const linesById = new Map(draft.lines.map((line) => [line.lineId, line]));
  const items = new Map(draft.items.map((item) => {
    categories.get(item.categoryId)!.itemIds.push(item.itemId);
    // The budget's numbers are read from its line, which holds them.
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
  const lineRows = new Map(rows.flatMap((row) => row.kind === 'line' ? [[row.lineId, row] as const] : []));
  for (const line of draft.lines) {
    const item = items.get(line.itemId)!;
    item.lineIds.push(line.lineId);
    if (line.taxable) item.taxableLineCount += 1;
    if (line.link === 'overridden') item.overriddenCount += 1;
  }
  function groupAmounts(lineIds: string[], isItem: boolean, pendingAllowances = 0) {
    const { amounts, incompleteCount: missingLines } = estimateTotalLabel(lineIds.map((lineId) => lineRows.get(lineId)!));
    const incompleteCount = missingLines + pendingAllowances;
    const { afterMarkupCents, taxCents, totalCents } = amounts;
    const costCents = isItem && incompleteCount > 0 ? null : amounts.costCents;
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
    rows: rows.map((row) => row.kind === 'category'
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
        }),
    total: { ...total, cents: amounts.afterMarkupCents, formatted: formatCents(amounts.afterMarkupCents) },
  };
}

type EstimateEdit = {
  name: string;
  title: string;
  description: string;
  fields: Record<string, FieldSchema>;
  required: string[];
  change: (draft: StructuredEstimate, input: Record<string, unknown>) => StructuredEstimate;
  destructive?: boolean;
  rename?: boolean;
  app?: string;
};

function estimateEdit({ name, title, description, fields, required, change, destructive = false, rename = false, app }: EstimateEdit): OperationDefinition {
  const operation = `estimate.${name}`;
  return {
    name: operation,
    tool: `estimate_${name}`,
    title,
    description,
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive,
    subject: 'job',
    app: app ?? 'Estimate sheet: Editing planned',
    appRoutes: app ? ['POST /api/jobs/:jobId/draft'] : [],
    input: { properties: writeFields(fields), required: ['jobId', 'baseRevision', 'requestId', ...required] },
    run(context, input) {
      return revisionedWrite(context, operation, input, (current) => {
        const draft = requireDraft(current);
        if (!rename) {
          const grouping = name === 'put_item' && input.grouped === true
            ? draft.items.find((item) => item.itemId === input.itemId)
              ?? { itemId: input.itemId as string, name: input.name as string | undefined ?? String(input.itemId) }
            : undefined;
          requireEstimateUnlocked(context.store, current.jobId, grouping);
        }
        return { ...current, draft: change(draft, input) };
      });
    },
  };
}

const categoryNameField: FieldSchema = { type: 'string', minLength: 1, maxLength: 200, description: 'Category name.' };
const entryNameField: FieldSchema = { type: 'string', minLength: 1, maxLength: 500, description: 'Name of the item or line.' };
const costCodeField: FieldSchema = { type: 'string', maxLength: 20, description: 'Cost code. An empty string clears it.' };
const taxableField: FieldSchema = { type: 'boolean', description: 'Whether the line is included in the estimate’s taxable amount.' };

const estimateEdits: OperationDefinition[] = [
  estimateEdit({
    name: 'set_tax_rate', title: 'Set the estimate tax rate',
    description: 'Set the tax rate in basis points, or clear the rate with null.',
    app: 'Estimate header: Tax (in More on a phone)',
    fields: { taxRateBps: { type: 'integer', nullable: true, description: '0 to 10000 whole basis points, or null. 840 means 8.4%.' } },
    required: ['taxRateBps'],
    change: (draft, input) => setEstimateTaxRate(draft, input.taxRateBps as number | null),
  }),
  estimateEdit({
    name: 'set_taxable', title: 'Set the Tax tick on estimate lines',
    description: 'Set the Tax tick on one or more estimate lines in one revision.',
    app: 'Estimate sheet: Tax on a line or item; line panel: Tax',
    fields: {
      lineIds: { type: 'array', minItems: 1, maxItems: maxTaxableLineIds, items: { type: 'string', pattern: idPattern }, description: 'IDs of the estimate lines to change.' },
      taxable: taxableField,
    },
    required: ['lineIds', 'taxable'],
    change: (draft, input) => setEstimateTaxable(draft, input.lineIds as string[], input.taxable as boolean),
  }),
  estimateEdit({
    name: 'set_default_markup', title: 'Set the estimate default markup',
    description: 'Set markup in basis points for lines that follow the estimate default.',
    app: 'Estimate header: Markup',
    fields: { markupBps: { type: 'integer', minimum: 0, maximum: maxEstimateMarkupBps, description: 'Default markup in basis points.' } },
    required: ['markupBps'],
    change: (draft, input) => setDefaultMarkup(draft, input.markupBps as number),
  }),
  estimateEdit({
    name: 'put_category', title: 'Add or edit an estimate category',
    description: 'Add a category at the end, or edit its code and name. A new category needs a name.',
    app: 'Estimate sheet: New category and category code',
    fields: { categoryId: categoryIdField, code: costCodeField, name: categoryNameField },
    required: ['categoryId'],
    change: (draft, input) => putCategory(draft, input as Parameters<typeof putCategory>[1]),
  }),
  estimateEdit({
    name: 'move_category', title: 'Move an estimate category',
    description: 'Move the category with its items and lines before another category, or to the end.',
    app: 'Estimate sheet and Helper: category row menu, Move up, Move down or Move to',
    fields: { categoryId: categoryIdField, beforeCategoryId: { ...categoryIdField, nullable: true, description: 'Place before this category, or null for the end.' } },
    required: ['categoryId', 'beforeCategoryId'],
    change: (draft, input) => moveCategory(draft, input.categoryId as string, input.beforeCategoryId as string | null),
  }),
  estimateEdit({
    name: 'remove_category', title: 'Remove an empty estimate category',
    description: 'Remove a category after all its items have been moved or removed.',
    app: 'Estimate sheet and Helper: empty category row menu, Remove',
    fields: { categoryId: categoryIdField }, required: ['categoryId'], destructive: true,
    change: (draft, input) => removeCategory(draft, input.categoryId as string),
  }),
  estimateEdit({
    name: 'put_item', title: 'Add or edit an estimate item',
    description: 'Add an item, or edit its code, name, specification, Grouped or Allowance choice. A new item needs a category and name. Grouped items are billed as one row on fixed-price jobs. Allowance items repeat their already-included total as a proposal allowance budget.',
    app: 'Estimate sheet: New item and item Code; Helper: Code, Specification, Grouped and Allowance',
    fields: { itemId: itemIdField, categoryId: categoryIdField, code: costCodeField, name: entryNameField,
      grouped: { type: 'boolean', description: 'Bill as one item row. Defaults to false for new items. Omit to preserve the current choice.' },
      allowance: { type: 'boolean', description: 'Mark this item as an included allowance budget. Defaults to false for new items. Omit to preserve the current choice.' },
      specification: { type: 'string', maxLength: maxProposalDetailLength, nullable: true, description: 'Customer-facing item specification. Omit to preserve, or send null to clear.' } },
    required: ['itemId'],
    change: (draft, input) => putItem(draft, input as Parameters<typeof putItem>[1]),
  }),
  estimateEdit({
    name: 'move_item', title: 'Move an estimate item',
    description: 'Move an item and its lines within the same category, or into a different category.',
    app: 'Estimate sheet: Alt+Up, Alt+Down or item row menu; Helper: Move',
    fields: { itemId: itemIdField, categoryId: categoryIdField, beforeItemId: { ...itemIdField, nullable: true, description: 'Place before this item in the destination, or null for the end.' } },
    required: ['itemId', 'beforeItemId'],
    change: (draft, input) => moveItem(draft, input.itemId as string, input.categoryId as string | undefined, input.beforeItemId as string | null),
  }),
  estimateEdit({
    name: 'remove_item', title: 'Remove an estimate item',
    description: 'Remove the item and all its lines. Earlier revisions keep them.',
    app: 'Estimate sheet and Helper: item row menu, Remove item and its lines',
    fields: { itemId: itemIdField }, required: ['itemId'], destructive: true,
    change: (draft, input) => removeItem(draft, input.itemId as string),
  }),
  estimateEdit({
    name: 'put_line', title: 'Add or edit an estimate line',
    description: 'Add a line at the end of its item, or edit the supplied fields. A new line needs an item and name.',
    app: 'Estimate sheet: New line, Unit, Unit cost and Markup; Helper: Unit, Unit cost, Markup and Follow the default',
    fields: {
      lineId: lineIdField, itemId: itemIdField, name: entryNameField, quantityThousandths: quantityThousandthsField,
      unit: { type: 'string', maxLength: 40, description: 'Unit of measure.' },
      unitCostCents: { type: 'integer', minimum: 0, nullable: true, description: 'Unit cost in whole cents. Null leaves the price pending.' },
      markupBps: { type: 'integer', minimum: 0, nullable: true, description: 'Line markup in basis points. Null follows the estimate default.' },
      markupMicroPercent: {
        type: 'integer', minimum: 1, maximum: maxEstimateMarkupMicroPercent,
        description: 'An exact line markup finer than a basis point, in millionths of a percent (12.345678% is 12345678); send it instead of markupBps. A whole number of basis points is sent as markupBps. Kept on the working estimate only: acceptance refuses it.',
      },
      note: { type: 'string', maxLength: 1000, description: 'Note on this line.' },
      taxable: taxableField,
    },
    required: ['lineId'],
    change: (draft, input) => putLine(draft, input as Parameters<typeof putLine>[1]),
  }),
  estimateEdit({
    name: 'move_line', title: 'Move an estimate line',
    description: 'Move a line within its item or into a different item.',
    app: 'Estimate sheet: Alt+Up, Alt+Down or line row menu; Helper: Move',
    fields: { lineId: lineIdField, itemId: itemIdField, beforeLineId: { ...lineIdField, nullable: true, description: 'Place before this line in the destination, or null for the end.' } },
    required: ['lineId', 'beforeLineId'],
    change: (draft, input) => moveLine(draft, input.lineId as string, input.itemId as string | undefined, input.beforeLineId as string | null),
  }),
  estimateEdit({
    name: 'remove_line', title: 'Remove an estimate line',
    description: 'Remove the line. Its item remains even if it is empty.',
    app: 'Estimate sheet and Helper: line row menu, Remove',
    fields: { lineId: lineIdField }, required: ['lineId'], destructive: true,
    change: (draft, input) => removeLine(draft, input.lineId as string),
  }),
  estimateEdit({
    name: 'rename_item', title: 'Rename an estimate item',
    description: 'Change only the item name, including on an accepted estimate.',
    app: 'Estimate sheet: Item name; Helper: Item name',
    fields: { itemId: itemIdField, name: entryNameField }, required: ['itemId', 'name'], rename: true,
    change: (draft, input) => renameEstimateItem(draft, input.itemId as string, input.name as string),
  }),
  estimateEdit({
    name: 'rename_category', title: 'Rename an estimate category',
    description: 'Change only the category name, including on an accepted estimate.',
    app: 'Estimate sheet: category band name; Helper: Category name',
    fields: { categoryId: categoryIdField, name: categoryNameField }, required: ['categoryId', 'name'], rename: true,
    change: (draft, input) => renameEstimateCategory(draft, input.categoryId as string, input.name as string),
  }),
  estimateEdit({
    name: 'set_quantity', title: 'Set a line quantity',
    description: 'Set a quantity in whole thousandths, or supply whole units through quantity. Null marks it unknown and zero is kept. Manual cost stays applied.',
    app: 'Estimate sheet and Helper: Qty',
    fields: {
      lineId: lineIdField, quantityThousandths: quantityThousandthsField,
      quantity: { type: 'integer', minimum: 0, nullable: true, description: 'Legacy whole-unit quantity, or null when unknown.' },
    },
    required: ['lineId'],
    change(draft, input) {
      const whole = Object.hasOwn(input, 'quantity');
      if (whole === Object.hasOwn(input, 'quantityThousandths')) invalid('quantityThousandths', 'give exactly one of quantityThousandths or quantity');
      const lineId = input.lineId as string;
      return whole ? setQuantity(draft, lineId, input.quantity as number | null)
        : setQuantityThousandths(draft, lineId, input.quantityThousandths as number | null);
    },
  }),
];

const detailFields = (description: (name: string) => string): Record<string, FieldSchema> => ({
  customerName: { type: 'string', maxLength: maxDetailLength, description: description('Customer name') },
  customerPhone: { type: 'string', maxLength: maxDetailLength, description: description('Customer phone') },
  siteLabel: { type: 'string', maxLength: maxDetailLength, description: description('Site address') },
});

/** Resolve the proposal/contract preview packet and acceptance metadata shared by `preview.read` and `paper.estimate`. */
export function resolvePreviewRead(
  context: OperationContext,
  input: Record<string, unknown>,
  options: { includeExplicitCurrentWorkingDatedSchedule?: boolean } = {},
) {
  const jobId = input.jobId as string;
  const job = readJobOrThrow(context.store, jobId);
  const record = drawsStoreFor(context.store).read(jobId);
  const book = record?.book ?? null;
  const lock = estimateLockState(context.store, record, job);
  if (input.revision === undefined && lock.locked && lock.acceptedRevision === null) {
    throw new OperationFailure('accepted_revision_unavailable', 'The accepted estimate revision is unavailable.');
  }
  const revision = (input.revision as number | undefined) ?? (lock.locked ? lock.acceptedRevision! : job.revision);
  const frozen = readAcceptedEstimatePacket(book, revision);
  const working = input.revision === undefined && !lock.locked;
  const accepted = frozen ? !working : lock.history.some((event) => event.kind === 'accepted' && event.estimateRevision === revision);
  if (frozen && accepted) {
    return {
      jobId,
      revision,
      working,
      accepted,
      // The selected revision can have acceptance history while the Draw book is unlocked.
      currentAcceptance: lock.locked && lock.acceptedRevision === revision,
      book,
      lock,
      frozen: true as const,
      acceptedEntry: frozen,
      packet: frozen.packet,
    };
  }
  const found = savedRevision(context.store, jobId, revision);
  requireDetails(found.snapshot, 'preview the proposal');
  const draft = requireDraft(found.snapshot);
  const { business, contract } = billingStoreFor(context.store).read().settings;
  const savedPacket = buildPacket(found.snapshot, revision, findTemplate(draft.templateId), { business, contract });
  const useLiveDatedSchedule = working || (
    options.includeExplicitCurrentWorkingDatedSchedule === true &&
    !lock.locked &&
    revision === job.revision &&
    !frozen &&
    !accepted
  );
  const datedSchedule = useLiveDatedSchedule
    ? readDatedProposalSchedule(context.store, jobId, 'The saved Schedule could not be read for the working Preview.')
    : undefined;
  const packet = datedSchedule === undefined ? savedPacket : { ...savedPacket, datedSchedule };
  return {
    jobId,
    revision,
    working,
    accepted,
    // The selected revision can have acceptance history while the Draw book is unlocked.
    currentAcceptance: lock.locked && lock.acceptedRevision === revision,
    book,
    lock,
    frozen: false as const,
    packet,
  };
}

export const estimateOperations: readonly OperationDefinition[] = [
  {
    name: 'estimate.set_owner_item', tool: 'estimate_set_owner_item',
    title: 'Change who supplies an estimate item',
    description: 'Mark or return a line or a whole grouped item on an estimate that has never been accepted.',
    access: 'write', subject: 'job', revisioned: true, idempotent: true, destructive: false,
    app: 'Estimate sheet: Mark as owner item or Return to billing', appRoutes: [],
    input: { properties: writeFields({
      lineId: { type: 'string', minLength: 1, description: 'Stable ID of an ungrouped estimate line.' },
      itemId: { type: 'string', minLength: 1, description: 'Stable ID of the entire grouped estimate item.' },
      ownerSupplied: { type: 'boolean', description: 'True for owner-supplied or false to return to contractor billing.' },
    }), required: ['jobId', 'baseRevision', 'requestId', 'ownerSupplied'] },
    run(context, input) {
      if (context.owner !== true) throw new OperationFailure('forbidden', 'Only the owner can change who supplies an estimate item.');
      return revisionedWrite(context, 'estimate.set_owner_item', input, (current) => {
        if (drawsStoreFor(context.store).read(current.jobId)) {
          throw new OperationFailure('estimate_locked', 'Owner items can only be changed on an estimate that has never been accepted.');
        }
        return { ...current, draft: setEstimateOwnerItem(requireDraft(current), {
          lineId: input.lineId as string | undefined, itemId: input.itemId as string | undefined,
          ownerSupplied: input.ownerSupplied as boolean,
        }) };
      });
    },
  },
  {
    name: 'template.read',
    tool: 'template_read',
    title: 'Read an estimate template',
    description: 'Read reusable estimate categories and items with cost codes, plus their lines, unit costs and markup. Starting an estimate copies the template.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Job page: Start estimate uses this template',
    appRoutes: [],
    input: {
      properties: { templateId: { type: 'string', pattern: idPattern, description: 'Template ID. Defaults to rough-bid-starter.' } },
      required: [],
    },
    run(_context, input) {
      return findTemplate(typeof input.templateId === 'string' ? input.templateId : 'rough-bid-starter');
    },
  },
  {
    name: 'job.create',
    tool: 'job_create',
    title: 'Create a job',
    description: 'Create a job with its customer details as saved revision 1. Sending the same create again returns the same job; a different create for an existing job ID is refused with job_exists.',
    access: 'write',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Jobs: New job in the header line',
    appRoutes: ['POST /api/jobs'],
    input: {
      properties: { jobId: jobIdField, ...detailFields((name) => `${name}.`) },
      required: ['jobId'],
    },
    run(context, input) {
      const jobId = input.jobId as string;
      const snapshot: JobSnapshot = {
        jobId,
        customerName: (input.customerName as string | undefined) ?? '',
        customerPhone: (input.customerPhone as string | undefined) ?? '',
        siteLabel: (input.siteLabel as string | undefined) ?? '',
        templateId: 'rough-bid-starter',
        draft: null,
        documents: [],
      };
      let created: ReturnType<JobStore['createJob']>;
      try {
        created = context.store.createJob(jobId, snapshot, { actor: context.actor, at: context.now() });
      } catch (error) {
        throw jobSaveRefusal(error, jobId);
      }
      if (!created.created) {
        const first = context.store.readRevision(jobId, 1);
        if (!first || canonicalJson(first.snapshot) !== canonicalJson(snapshot)) {
          throw new OperationFailure('job_exists', `Job ${jobId} already exists at saved revision ${created.revision}. Nothing was changed.`, { serverRevision: created.revision });
        }
      }
      const job = readJobOrThrow(context.store, jobId);
      return {
        status: 'accepted',
        replayed: !created.created,
        jobId,
        revision: 1,
        latestRevision: job.revision,
        createdBy: job.createdBy ?? null,
        snapshot: context.store.readRevision(jobId, 1)?.snapshot ?? created.snapshot,
      };
    },
  },
  {
    name: 'estimate.import',
    tool: 'estimate_import',
    title: 'Create a job with its complete working Estimate',
    description: 'Create a new job and its whole working Estimate together as saved revision 1, with no template rows. The estimate uses the stored units: whole cents, basis points and thousandths; send null for a value that is not known. Every field is checked before anything is saved, and a value that cannot be stored exactly as sent is refused. Needs the customer name and site address. Later edits keep an allowance budget tied to its line and a customer-furnished item at an explicit zero, or are refused with imported_scope_conflict. A warranty record also sends warranty, which is saved in the same step and lists the job as Warranty without accepting, signing or billing anything. Sending the same import again returns the same job; a different import for an existing job ID is refused with job_exists.',
    access: 'write',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'No screen: agents only. The job then opens in Jobs and Estimate like any other.',
    appRoutes: [],
    input: {
      properties: {
        jobId: jobIdField,
        customerName: { type: 'string', maxLength: maxDetailLength, description: 'Customer name.' },
        customerPhone: { type: 'string', maxLength: maxDetailLength, description: 'Customer phone. Defaults to empty.' },
        siteLabel: { type: 'string', maxLength: maxDetailLength, description: 'Site address.' },
        estimate: {
          type: 'object',
          description: 'The working Estimate: defaultMarkupBps, taxRateBps (or null), categories [{categoryId, code, name}], items [{itemId, categoryId, code, name, grouped?, allowance?, specification?, allowanceBudget? {lineId, quantityThousandths, unit, unitCostCents} naming the allowance line that holds it, customerFurnished?: true}], lines [{lineId, itemId, name, unit, quantityThousandths, unitCostCents, markupBps, markupMicroPercent?, taxable, note?, allowance?: true}] and optional exclusions [{rowId, text, costCents?}]. Lists keep the order sent. See docs/AGENT_OPERATIONS.md.',
        },
        warranty: {
          type: 'object',
          description: 'Only for a warranty record: {startDate?: "YYYY-MM-DD" or null}. Leave startDate out or null when it is not known. Without warranty the job is not designated.',
        },
      },
      required: ['jobId', 'customerName', 'siteLabel', 'estimate'],
    },
    run(context, input) {
      const jobId = input.jobId as string;
      const details = {
        customerName: input.customerName as string,
        customerPhone: (input.customerPhone as string | undefined) ?? '',
        siteLabel: input.siteLabel as string,
      };
      const warranty = importedWarranty(input.warranty);
      let built: JobSnapshot;
      try {
        built = buildImportedSnapshot(jobId, details, input.estimate, findTemplate('rough-bid-starter'));
      } catch (error) {
        return estimateError(error);
      }
      const problem = snapshotProblem(jobId, built);
      if (problem) badSnapshot(problem);
      // A new job whose estimate is newly started: the same checks as any saved job, with the customer details required.
      const snapshot = checkSnapshotTransition(context.store, jobId, null, built);
      let created: ReturnType<JobStore['createJob']>;
      try {
        created = context.store.createJob(jobId, snapshot, { actor: context.actor, at: context.now() }, warranty);
      } catch (error) {
        throw jobSaveRefusal(error, jobId);
      }
      if (!created.created) {
        const first = context.store.readRevision(jobId, 1);
        if (!first || canonicalJson(first.snapshot) !== canonicalJson(snapshot)
          || canonicalJson(first.warranty ?? null) !== canonicalJson(warranty ?? null)) {
          throw new OperationFailure('job_exists', `Job ${jobId} already exists at saved revision ${created.revision}. Nothing was changed.`, { serverRevision: created.revision });
        }
      }
      const job = readJobOrThrow(context.store, jobId);
      return {
        status: 'accepted',
        replayed: !created.created,
        jobId,
        revision: 1,
        latestRevision: job.revision,
        createdBy: job.createdBy ?? null,
        snapshot: context.store.readRevision(jobId, 1)?.snapshot ?? created.snapshot,
        ...(warranty ? { warranty } : {}),
      };
    },
  },
  {
    name: 'job.read',
    tool: 'job_read',
    title: 'Read a job',
    description: 'Read the latest saved revision of a job: customer details, documents, estimate draft, and the revision history with who (person or agent) saved each revision. A job designated Warranty also returns warranty with its start date, or null when that is not known.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: "Jobs: a job's row (opening the job)",
    appRoutes: ['GET /api/jobs/:jobId'],
    input: { properties: { jobId: jobIdField }, required: ['jobId'] },
    run(context, input) {
      const job = readJobOrThrow(context.store, input.jobId as string);
      return {
        jobId: input.jobId,
        revision: job.revision,
        snapshot: { ...readEstimateSnapshot(job.snapshot), customerEmail: job.snapshot.customerEmail ?? '', notes: job.snapshot.notes ?? '' },
        createdBy: job.createdBy ?? null,
        createdAt: job.createdAt ?? null,
        history: job.history.map((entry) => historyView(entry)),
        ...(job.warranty ? { warranty: job.warranty } : {}),
      };
    },
  },
  {
    name: 'revision.read',
    tool: 'revision_read',
    title: 'Read a saved revision',
    description: 'Read the exact snapshot saved at one revision, with who saved it.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Status footer: Job or Estimate, its full line "Saved revision N"',
    appRoutes: [],
    input: { properties: { jobId: jobIdField, revision: { ...revisionField, description: 'Saved revision to read.' } }, required: ['jobId', 'revision'] },
    run(context, input) {
      const found = savedRevision(context.store, input.jobId as string, input.revision);
      return {
        jobId: input.jobId,
        revision: found.revision,
        snapshot: found.snapshot,
        savedBy: found.revision === 1 ? found.createdBy ?? null : found.entry?.actor ?? null,
        history: historyView(found.entry),
        ...(found.warranty ? { warranty: found.warranty } : {}),
      };
    },
  },
  {
    name: 'job.update_details',
    tool: 'job_update_details',
    title: 'Update job details',
    description: 'Change customer details or private notes. Fields left out keep their saved value.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Job page: Customer rows (Name, Email, Phone, Site address) and Private notes',
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({
        ...detailFields((name) => `${name}.`),
        customerEmail: { type: 'string', maxLength: maxDetailLength, description: 'Customer email.' },
        notes: { type: 'string', maxLength: maxJobNotesLength, description: 'Private job notes.' },
      }),
      required: ['jobId', 'baseRevision', 'requestId'],
    },
    run(context, input) {
      if (input.customerName === undefined && input.customerEmail === undefined && input.customerPhone === undefined
          && input.siteLabel === undefined && input.notes === undefined) {
        invalid('input', 'give at least one of customerName, customerEmail, customerPhone, siteLabel or notes');
      }
      return revisionedWrite(context, 'job.update_details', input, (current) => ({
        ...current,
        customerName: (input.customerName as string | undefined) ?? current.customerName,
        customerPhone: (input.customerPhone as string | undefined) ?? current.customerPhone,
        siteLabel: (input.siteLabel as string | undefined) ?? current.siteLabel,
        ...(typeof input.customerEmail === 'string' ? { customerEmail: input.customerEmail } : {}),
        ...(typeof input.notes === 'string' ? { notes: input.notes } : {}),
      }));
    },
  },
  {
    name: 'job.set_warranty',
    tool: 'job_set_warranty',
    title: 'Set or remove the Warranty stage',
    description: 'Designate a saved job Warranty, correct its warranty start date, or remove the designation. It changes only the listed stage: the estimate, any acceptance or signing, Draws, Billing and papers stay as they are, with the same rules as before. Removing it returns the job to Prospect, Accepted or Signed.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: true,
    subject: 'job',
    app: 'No screen: the owner or an agent sets it here. Jobs and the Job page then show Warranty.',
    appRoutes: [],
    input: {
      properties: writeFields({
        warranty: { type: 'boolean', description: 'True to designate the job Warranty, false to remove the designation.' },
        startDate: { type: 'string', format: 'date', nullable: true, description: 'Known warranty start (YYYY-MM-DD), or null for not known. Left out, a saved date is kept. Only with warranty true.' },
      }),
      required: ['jobId', 'baseRevision', 'requestId', 'warranty'],
    },
    run(context, input) {
      const jobId = input.jobId as string;
      const startDate = input.startDate as string | null | undefined;
      if (!input.warranty && startDate != null) invalid('startDate', 'is only kept while the job is designated Warranty');
      let applied: ApplyResult;
      try {
        applied = context.store.apply(jobId, {
          opId: input.requestId as string,
          baseRevision: input.baseRevision as number,
          contentHash: requestHash('job.set_warranty', input, context.actor),
          meta: { actor: context.actor, operation: 'job.set_warranty', at: context.now() },
        }, (current) => current, (existing) => {
          const next = input.warranty ? { startDate: startDate === undefined ? existing?.startDate ?? null : startDate } : null;
          if (canonicalJson(next) === canonicalJson(existing)) {
            throw new OperationFailure('warranty_unchanged', `Job ${jobId} already has that warranty setting. Nothing was saved.`);
          }
          return next;
        });
      } catch (error) {
        throw jobSaveRefusal(error, jobId);
      }
      const answer = writeAnswer(context.store, jobId, applied, input);
      return { ...answer, warranty: applied.status === 'accepted' ? applied.warranty : null };
    },
  },
  {
    name: 'document.attach',
    tool: 'document_attach',
    title: 'Attach a plan or source document',
    description: 'Attach a plan or supporting file (base64 bytes, 1 byte to 8 MB). The stored bytes are read back and checked by length and SHA-256 before the job is saved.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Job page: Plans and documents, Add a file',
    appRoutes: ['POST /api/jobs/:jobId/documents', 'POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({
        name: { type: 'string', minLength: 1, maxLength: maxDocumentNameLength, description: 'File name, such as synthetic-plan.txt. It needs at least one non-space character.' },
        mediaType: { type: 'string', maxLength: maxMediaTypeLength, pattern: mediaTypePattern, description: 'Media type, such as text/plain: type/subtype only, with no parameters. Defaults to application/octet-stream.' },
        bytesBase64: { type: 'string', description: 'File bytes, base64 encoded. The CLI fills this from --file <path>.' },
        documentId: { type: 'string', pattern: documentIdPattern, description: `Document record ID, at most ${maxDocumentIdLength} characters. Defaults to doc-<requestId>, or doc-<SHA-256 of requestId> when that would be longer.` },
      }),
      required: ['jobId', 'baseRevision', 'requestId', 'name', 'bytesBase64'],
    },
    run(context, input) {
      // The same name rule as the app's upload and /draft: a name with only spaces is refused before anything is stored.
      if (!isDocumentName(input.name)) invalid('name', 'must contain a non-space character');
      const bytes = decodeDocumentBase64(input.bytesBase64 as string);
      const documentId = (input.documentId as string | undefined) ?? defaultDocumentId(input.requestId as string);
      const jobId = input.jobId as string;
      readJobOrThrow(context.store, jobId);
      // Hash, write and read back outside the store's read-and-write step. The verified bytes wait in a temporary
      // file; they take the document ID only once every check of the new snapshot has passed.
      const sha256 = hashBytes(bytes);
      let staged: StagedDocument;
      try {
        staged = context.store.stageDocument(jobId, documentId, bytes, sha256);
      } catch (error) {
        throw documentStoreFailure(error, documentId);
      }
      try {
        return revisionedWrite(context, 'document.attach', input, (current) => {
          requireDetails(current, 'attach documents');
          if (current.documents.some((document) => document.id === documentId)) {
            throw new OperationFailure('document_exists', `Document ${documentId} is already on this job.`);
          }
          const document: JobDocument = {
            id: documentId,
            name: input.name as string,
            mediaType: (input.mediaType as string | undefined) || 'application/octet-stream',
            byteLength: bytes.length,
            sha256,
          };
          const next = { ...current, documents: [...current.documents, document] };
          // A refused size saves nothing: the bytes are not stored and the document ID stays free.
          checkSnapshotSize(next);
          // Refuses a document ID already stored with other bytes, such as one removed from the job earlier.
          let stored: JobDocument;
          try {
            stored = context.store.commitDocument(jobId, document, staged);
          } catch (error) {
            throw documentStoreFailure(error, documentId);
          }
          if (stored.sha256 !== sha256 || stored.byteLength !== bytes.length) {
            throw new OperationFailure('document_write_unverified', 'The stored file did not read back with the same bytes. It was not attached.');
          }
          return next;
        });
      } finally {
        // A held job save is answered by revisionedWrite as job_save_busy. The attachment prepared for it stays, so the
        // same request saves once when sent again.
        staged.discard();
      }
    },
  },
  {
    name: 'document.read',
    tool: 'document_read',
    title: 'Read an attached document',
    description: 'Read an attached document\'s record and its bytes (base64). The bytes are checked by length and SHA-256 against the stored record and the job\'s saved record of it; a mismatch is refused with document_integrity_mismatch.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: "Job page: Open on a document's row",
    appRoutes: ['GET /api/jobs/:jobId/documents/:documentId'],
    input: {
      properties: { jobId: jobIdField, documentId: { type: 'string', pattern: documentIdPattern, description: 'Document record ID.' } },
      required: ['jobId', 'documentId'],
    },
    run(context, input) {
      const found = verifiedDocument(context.store, input.jobId as string, input.documentId as string);
      return {
        jobId: input.jobId,
        document: found.document,
        onLatestRevision: found.onLatestRevision,
        sha256Verified: true,
        bytesBase64: found.bytes.toString('base64'),
      };
    },
  },
  {
    name: 'document.remove',
    tool: 'document_remove',
    title: 'Remove a document from the job',
    description: 'Remove a document from the job and its proposal plan list in one revision. Earlier revisions and stored bytes are kept. A plan on an accepted estimate can only be removed after unlocking.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: true,
    subject: 'job',
    app: "Job page: Remove on a document's row",
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({ documentId: { type: 'string', pattern: documentIdPattern, description: 'Document record ID.' } }),
      required: ['jobId', 'baseRevision', 'requestId', 'documentId'],
    },
    run(context, input) {
      return revisionedWrite(context, 'document.remove', input, (current) => {
        if (!current.documents.some((document) => document.id === input.documentId)) {
          throw new OperationFailure('unknown_document', `Document ${String(input.documentId)} is not on this job.`);
        }
        return {
          ...current,
          documents: current.documents.filter((document) => document.id !== input.documentId),
          draft: removeProposalPlan(current.draft, input.documentId as string),
        };
      });
    },
  },
  {
    name: 'estimate.start',
    tool: 'estimate_start',
    title: 'Start the estimate from a template',
    description: 'Start this job\'s estimate as a copy of a reusable template. The template is not changed. Needs the customer name and site address, and refuses a job that already has an estimate.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Job page: Start estimate in the header line',
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({ templateId: { type: 'string', pattern: idPattern, description: 'Template ID. Defaults to the job\'s template.' } }),
      required: ['jobId', 'baseRevision', 'requestId'],
    },
    run(context, input) {
      return revisionedWrite(context, 'estimate.start', input, (current) => {
        requireDetails(current, 'start the estimate');
        if (current.draft) throw new OperationFailure('estimate_exists', 'This job already has an estimate. Edit its lines instead.');
        const template = findTemplate((input.templateId as string | undefined) ?? current.templateId);
        return { ...current, templateId: template.id, draft: deriveDraft(template, current.jobId) };
      });
    },
  },
  {
    name: 'estimate.read',
    tool: 'estimate_read',
    title: 'Read the estimate and Estimate Helper',
    description: 'Read each saved line’s price (chargeBeforeTaxCents), taxCents and totalCents in its projection. Estimate amounts include costCents, afterMarkupCents, taxCents and totalCents. Category and item amounts include afterMarkupCents, taxCents and totalCents. Missing prices stay unknown.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Estimate: the sheet and the Estimate Helper pane',
    appRoutes: [],
    input: { properties: { jobId: jobIdField, revision: revisionField }, required: ['jobId'] },
    run(context, input) {
      const found = savedRevision(context.store, input.jobId as string, input.revision);
      const draft = requireDraft(found.snapshot);
      const projection = estimateView(estimateTemplate(draft.templateId) ?? starterTemplate, found.snapshot, found.revision);
      const book = input.revision === undefined ? drawsStoreFor(context.store).read(found.snapshot.jobId)?.book : undefined;
      return book?.ownerItemAdjustments?.length ? { ...projection, ownerContract: ownerContractAmounts(book) } : projection;
    },
  },
  {
    name: 'estimate.rename_line',
    tool: 'estimate_rename_line',
    title: 'Rename an estimate line',
    description: 'Change the line name and keep its ID and amounts. Saved job revisions retain the old name. This can be used while the estimate is accepted.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Estimate sheet: line name; Helper: Line name',
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({
        lineId: lineIdField,
        name: { type: 'string', maxLength: maxEstimateLineNameLength, description: 'New name for this estimate line.' },
      }),
      required: ['jobId', 'baseRevision', 'requestId', 'lineId', 'name'],
    },
    run(context, input) {
      return revisionedWrite(context, 'estimate.rename_line', input, (current) => {
        const name = input.name as string;
        checkLineName(name);
        return { ...current, draft: renameEstimateLine(requireDraft(current), input.lineId as string, name) };
      });
    },
  },
  ...estimateEdits,
  {
    name: 'estimate.set_manual_cost',
    tool: 'estimate_set_manual_cost',
    title: 'Override a line with a manual cost',
    description: 'Use a manual cost (whole cents) for a line instead of the calculated cost. The line disconnects from the helper and keeps this amount when quantities change, until it is reconnected.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Estimate Helper pane: Manual cost (Enter or Use manual cost)',
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({
        lineId: lineIdField,
        manualCostCents: { type: 'integer', minimum: 0, description: 'Manual cost in whole cents, such as 25000 for $250.00.' },
      }),
      required: ['jobId', 'baseRevision', 'requestId', 'lineId', 'manualCostCents'],
    },
    run(context, input) {
      return revisionedWrite(context, 'estimate.set_manual_cost', input, (current) => ({
        ...current,
        draft: setManualCost(requireDraft(current), input.lineId as string, input.manualCostCents as number),
      }));
    },
  },
  {
    name: 'estimate.reconnect',
    tool: 'estimate_reconnect',
    title: 'Reconnect a line to the helper',
    description: 'Use the Estimate Helper\'s calculated cost for a line again instead of its manual cost.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Estimate Helper pane: Reconnect',
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: { properties: writeFields({ lineId: lineIdField }), required: ['jobId', 'baseRevision', 'requestId', 'lineId'] },
    run(context, input) {
      return revisionedWrite(context, 'estimate.reconnect', input, (current) => ({
        ...current,
        draft: reconnect(requireDraft(current), input.lineId as string),
      }));
    },
  },
  proposalWrite({
    name: 'proposal.set_overview',
    tool: 'proposal_set_overview',
    title: 'Edit the proposal overview',
    description: 'Save customer-facing project overview text on the estimate. Send null to clear.',
    app: 'Estimate Proposal: Project overview',
    fields: {
      overview: { type: 'string', maxLength: maxProposalDetailLength, nullable: true, description: 'Customer-facing project overview, or null to clear.' },
    },
    required: ['overview'],
    change: (_current, draft, input) => setProposalOverview(draft, input.overview as string | null),
  }),
  proposalWrite({
    name: 'proposal.put_row',
    tool: 'proposal_put_row',
    title: 'Add or replace a proposal row',
    description: 'Save a specification, owner-paid cost, exclusion, customer-furnished item or owner obligation by row ID. An omitted or null amount on a cost row means unknown. Customer-furnished items are text only and take no amount.',
    app: 'Estimate Proposal: Add or edit a row (screen planned)',
    fields: {
      ...proposalRowFields,
      text: { type: 'string', minLength: 1, maxLength: maxProposalTextLength, description: 'Proposal row text.' },
      costCents: { type: 'integer', minimum: 0, nullable: true, description: 'Whole cents, for owner-paid costs and exclusions only. Null means unknown.' },
    },
    required: ['list', 'rowId', 'text'],
    change: (_current, draft, input) => putProposalRow(draft, input.list as ProposalList, input.rowId as string, input.text as string, input.costCents as number | null | undefined),
  }),
  proposalWrite({
    name: 'proposal.remove_row',
    tool: 'proposal_remove_row',
    title: 'Remove a proposal row',
    description: 'Remove a proposal row by its list and ID. Earlier saved revisions keep it.',
    app: 'Estimate Proposal: Remove a row (screen planned)',
    destructive: true,
    fields: proposalRowFields,
    required: ['list', 'rowId'],
    change: (_current, draft, input) => removeProposalRow(draft, input.list as ProposalList, input.rowId as string),
  }),
  proposalWrite({
    name: 'proposal.set_schedule_template',
    tool: 'proposal_set_schedule_template',
    title: 'Choose the proposal schedule template',
    description: 'Choose a reusable Schedule template, or pass null to clear it.',
    app: 'Estimate Proposal: Schedule template (screen planned)',
    fields: {
      scheduleTemplateId: { type: 'string', pattern: idPattern, nullable: true, description: 'Schedule template ID, or null to clear it.' },
    },
    required: ['scheduleTemplateId'],
    change: (_current, draft, input) => {
      const id = input.scheduleTemplateId as string | null;
      if (id !== null && !findScheduleTemplate(id)) throw new OperationFailure('unknown_schedule_template', `No Schedule template has the ID ${id}.`);
      return setProposalScheduleTemplate(draft, id);
    },
  }),
  proposalWrite({
    name: 'proposal.set_plans',
    tool: 'proposal_set_plans',
    title: 'Choose the proposal plan documents',
    description: 'Set the ordered list of documents from this job to include as plans.',
    app: 'Estimate Proposal: Plans checklist (screen planned)',
    fields: { plans: { type: 'object', description: 'Object with documentIds, an array of IDs from the job. An empty array clears the plan list.' } },
    required: ['plans'],
    change: (current, draft, input) => {
      const plans = input.plans as Record<string, unknown>;
      if (Object.keys(plans).some((key) => key !== 'documentIds')) invalid('plans', 'must contain only documentIds');
      return setProposalPlans(draft, plans.documentIds as string[], new Set(current.documents.map((document) => document.id)));
    },
  }),
  {
    name: 'preview.read',
    tool: 'preview_read',
    title: 'Read the proposal and contract preview',
    description: 'Read the frozen proposal and contract for an accepted revision, or build the preview from a saved estimate revision and current Settings. A default unlocked read uses the latest saved estimate and includes saved dated Schedule facts.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Preview: Proposal and Contract',
    appRoutes: [],
    input: { properties: { jobId: jobIdField, revision: revisionField }, required: ['jobId'] },
    run(context, input) {
      const { jobId, revision, accepted, currentAcceptance, book, lock, packet } = resolvePreviewRead(context, input);
      const signing = readContract(book, { acceptedRevision: accepted ? revision : null, packetDigest: packet.digest ?? null, locked: lock.locked });
      return {
        jobId,
        revision,
        accepted,
        currentAcceptance,
        views: ['proposal', 'contract'],
        signed: signing.status,
        ...(book && isBillingHeld(book) ? { billingHeld: true as const, billingHold: book.transfer!.billingHold! } : {}),
        packet,
        labels: { ...packetAmountLabels({ ...packet, contract: null }), contractorCharge: contractorChargeLabel(packet.contractorChargeCents) },
      };
    },
  },
];

export const estimateWorkflow: Workflow = { name: 'estimate', operations: estimateOperations, refusals: estimateRefusals };
