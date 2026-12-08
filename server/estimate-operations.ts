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
import {
  appSyncOperation,
  badSnapshot,
  checkBaseSnapshotTransition,
  checkImportedScope,
  checkLineName,
  checkSnapshotSize,
  decodeDocumentBase64,
  defaultDocumentId,
  estimateError,
  estimateRefusals,
  estimateView,
  importedWarranty,
  requireDetails,
  requireDraft,
  savedRevision,
  snapshotProblem,
  upgradeForSave,
  writeAnswer,
} from './estimate-core.ts';
import { hashBytes, isDocumentId, isStorageId, maxDocumentIdLength, type ApplyResult, type JobStore, type StagedDocument } from './job-store.ts';
import { checkAcceptedOwnerItems, checkEstimateGrouping, checkEstimateLock, estimateLockState, requireEstimateUnlocked } from './estimate-lock.ts';
import { readAcceptedEstimatePacket, readDatedProposalSchedule } from './draws-operations.ts';
import { drawsStoreFor } from './draws-store.ts';
import { ownerContractAmounts } from '../src/draws/owner-items.ts';
import { billingStoreFor } from './billing-store.ts';

export { appSyncOperation, decodeDocumentBase64, defaultDocumentId, snapshotProblem };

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

// ---------------------------------------------------------------------------------------------------------------
// Whole-snapshot checks for the app's own create and sync routes. Agents never send whole snapshots; they use the
// single-edit operations. The app's routes hold each snapshot to the same rules those operations enforce: a strict
// shape with no unknown fields, the job's template, the estimate range, the customer details an estimate and its
// documents need, and document records that match bytes already stored on the local API.

export function checkSnapshotTransition(
  store: JobStore,
  jobId: string,
  previous: JobSnapshot | null,
  snapshot: JobSnapshot,
  carriedEstimate = false,
  carriedDocuments = false,
) {
  return checkBaseSnapshotTransition(jobId, previous, snapshot, {
    carriedEstimate,
    carriedDocuments,
    verifyStoredDocument(id, document) {
      const stored = store.readDocument(id, document.id);
      if (!stored || stored.bytes.length !== document.byteLength || hashBytes(stored.bytes) !== document.sha256) {
        badSnapshot(`document ${document.id} must match a file already stored on the local API`);
      }
      if (stored.document.name !== document.name || stored.document.mediaType !== document.mediaType) {
        badSnapshot(`document ${document.id} name and mediaType must match the stored file`);
      }
    },
    checkLock(prev, next) {
      checkEstimateLock(store, prev, next);
      checkEstimateGrouping(store, prev, next);
      checkAcceptedOwnerItems(store, prev, next);
    },
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Documents, shared by document.attach, document.read and the app's document routes.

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
