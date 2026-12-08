/**
 * Hosted Cloudflare Slice 1 operations: Jobs, Estimate, Proposal, Preview (working), Appearance,
 * and honest Prospect standings for Draws & Schedule reads.
 *
 * Uses the exact shared domain models (`src/estimate/*`, `src/jobs/*`), shared catalog validator
 * (`server/catalog.ts`), and shared snapshot/estimate rules (`server/estimate-core.ts`) directly over
 * the Durable Object SQLite `HostedWorkspaceStore`.
 */
import {
  deriveDraft,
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
  type EstimateTemplate,
} from '../src/estimate/model.ts';
import { estimateTemplate, starterTemplate } from '../src/estimate/templates.ts';
import {
  maxProposalDetailLength,
  maxProposalTextLength,
  proposalListFields,
  proposalRowIdPattern,
  putProposalRow,
  removeProposalRow,
  setProposalOverview,
  setProposalPlans,
  setProposalScheduleTemplate,
  type ProposalList,
} from '../src/estimate/proposal.ts';
import { maxDetailLength, maxJobNotesLength } from '../src/jobs/limits.ts';
import { buildPacket, contractorChargeLabel, packetAmountLabels } from '../src/jobs/packet.ts';
import { canonicalJson, readEstimateSnapshot, type Actor, type JobSnapshot, type SubmitResult } from '../src/jobs/revision.ts';
import { findScheduleTemplate } from '../src/schedule/templates.ts';
import { themeModes, type ThemeMode } from '../src/theme/theme.js';
import {
  OperationFailure,
  baseRevisionField as revisionInput,
  frameworkRefusals,
  historyView,
  idPattern,
  invalid,
  jobIdField,
  jsonSchema,
  readJobOrThrow,
  requestHash,
  requestIdField,
  validActor,
  validateInput,
  writeFields as catalogWriteFields,
  type FieldSchema,
  type OperationAnswer,
  type OperationContext,
  type OperationDefinition,
  type OperationRefusal,
  type Workflow,
} from '../server/catalog.ts';
import {
  appSyncOperation,
  badSnapshot,
  checkBaseSnapshotTransition,
  checkImportedScope,
  checkLineName,
  checkSnapshotSize,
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
} from '../server/estimate-core.ts';
import { buildImportedSnapshot } from '../server/estimate-import.ts';
import type { HostedWorkspaceStore } from './workspace-store.ts';

function findTemplate(templateId: string): EstimateTemplate {
  const found = estimateTemplate(templateId);
  if (!found) throw new OperationFailure('unknown_template', `No template has the ID ${templateId}.`);
  return found;
}

export function checkHostedSnapshotTransition(
  store: HostedWorkspaceStore,
  jobId: string,
  previous: JobSnapshot | null,
  snapshot: JobSnapshot,
  carriedEstimate = false,
  carriedDocuments = false,
): JobSnapshot {
  return checkBaseSnapshotTransition(jobId, previous, snapshot, {
    carriedEstimate,
    carriedDocuments,
    verifyStoredDocument(id, document) {
      const stored = store.readDocumentRecord(id, document.id);
      if (!stored || stored.document.byteLength !== document.byteLength || stored.document.sha256 !== document.sha256) {
        badSnapshot(`document ${document.id} must match a file already stored on the hosted API`);
      }
      if (stored.document.name !== document.name || stored.document.mediaType !== document.mediaType) {
        badSnapshot(`document ${document.id} name and mediaType must match the stored file`);
      }
    },
  });
}

export function checkHostedAppCreate(store: HostedWorkspaceStore, jobId: string, value: unknown): JobSnapshot {
  const problem = snapshotProblem(jobId, value);
  if (problem) badSnapshot(problem);
  return checkHostedSnapshotTransition(store, jobId, null, value as JobSnapshot, true);
}

export function saveHostedAppSnapshot(
  store: HostedWorkspaceStore,
  jobId: string,
  request: { opId: string; baseRevision: number; snapshot: unknown },
  actor: Actor,
  now: () => string = () => new Date().toISOString(),
): SubmitResult {
  const problem = snapshotProblem(jobId, request.snapshot);
  if (problem) badSnapshot(problem);
  const snapshot = request.snapshot as JobSnapshot;
  const firstSyncAfterAppCreate = request.baseRevision === 1 && store.readRevision(jobId, 1)?.createdBy?.kind === 'person';
  return store.submit(
    jobId,
    { opId: request.opId, baseRevision: request.baseRevision, snapshot },
    { actor, operation: appSyncOperation, at: now() },
    (current) => checkHostedSnapshotTransition(store, jobId, current, snapshot, false, firstSyncAfterAppCreate),
  );
}

const baseRevisionField = revisionInput('Saved revision this change is based on.');
const lineIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Estimate line ID.' };
const categoryIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Estimate category ID.' };
const itemIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Estimate item ID.' };
const quantityThousandthsField: FieldSchema = { type: 'integer', minimum: 0, nullable: true, description: 'Whole thousandths of a unit, or null.' };
const revisionField: FieldSchema = { type: 'integer', minimum: 1, description: 'Saved revision to read.' };

function writeFields(extra: Record<string, FieldSchema>): Record<string, FieldSchema> {
  return catalogWriteFields(baseRevisionField, extra);
}

function revisionedWrite(
  context: OperationContext,
  operation: string,
  input: Record<string, unknown>,
  change: (current: JobSnapshot) => JobSnapshot,
  contentHash = requestHash(operation, input, context.actor),
) {
  const jobId = input.jobId as string;
  const applied = context.store.apply(
    jobId,
    { opId: input.requestId as string, baseRevision: input.baseRevision as number, contentHash, meta: { actor: context.actor, operation, at: context.now() } },
    (current) => {
      let next: JobSnapshot;
      try {
        next = upgradeForSave(change(current), current);
      } catch (error) {
        estimateError(error);
      }
      checkImportedScope(next);
      checkSnapshotSize(next);
      return next;
    },
  );
  return writeAnswer(context.store, jobId, applied, input);
}

const hostedWorkflow: Workflow = {
  name: 'hosted-slice-1',
  refusals: {
    ...estimateRefusals,
    estimate_not_accepted: 409,
    schedule_not_started: 409,
    unknown_theme: 404,
    operation_not_hosted_yet: 501,
  },
  operations: [
    {
      name: 'job.list',
      tool: 'job_list',
      title: 'List jobs',
      description: 'List every saved job with its stage, customer name and site address.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Jobs',
      appRoutes: [],
      input: { properties: {}, required: [] },
      run({ store }) {
        return {
          jobs: store.listJobs().map((job) => ({
            jobId: job.jobId,
            customerName: job.customerName.trim() || null,
            siteLabel: job.siteLabel.trim() || null,
            stage: job.warranty ? 'warranty' as const : 'prospect' as const,
            ...(job.warranty ? { contractStage: 'prospect' as const, warranty: job.warranty } : {}),
          })),
        };
      },
    },
    {
      name: 'template.read',
      tool: 'template_read',
      title: 'Read estimate template',
      description: 'Read the starter estimate template.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'template',
      app: 'Job page: Start estimate',
      appRoutes: [],
      input: { properties: { templateId: { type: 'string', description: 'Optional template ID.' } }, required: [] },
      run(_ctx, input) {
        return { template: findTemplate((input.templateId as string | undefined) ?? starterTemplate.id) };
      },
    },
    {
      name: 'job.create',
      tool: 'job_create',
      title: 'Create a job',
      description: 'Create a new job at saved revision 1.',
      access: 'write',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Jobs: New job',
      appRoutes: ['POST /api/jobs'],
      input: {
        properties: {
          jobId: jobIdField,
          customerName: { type: 'string', maxLength: maxDetailLength, description: 'Customer name.' },
          customerEmail: { type: 'string', maxLength: maxDetailLength, description: 'Optional email.' },
          customerPhone: { type: 'string', maxLength: maxDetailLength, description: 'Optional phone.' },
          siteLabel: { type: 'string', maxLength: maxDetailLength, description: 'Site address or label.' },
          notes: { type: 'string', maxLength: maxJobNotesLength, description: 'Optional private notes.' },
          templateId: { type: 'string', description: 'Optional template ID.' },
        },
        required: ['jobId'],
      },
      run({ store, actor, now }, input) {
        const jobId = input.jobId as string;
        const template = findTemplate((input.templateId as string | undefined) ?? starterTemplate.id);
        const snapshot: JobSnapshot = {
          jobId,
          customerName: (input.customerName as string | undefined) ?? '',
          ...(input.customerEmail !== undefined ? { customerEmail: input.customerEmail as string } : {}),
          customerPhone: (input.customerPhone as string | undefined) ?? '',
          siteLabel: (input.siteLabel as string | undefined) ?? '',
          ...(input.notes !== undefined ? { notes: input.notes as string } : {}),
          templateId: template.id,
          draft: null,
          documents: [],
        };
        checkSnapshotSize(snapshot);
        const created = store.createJob(jobId, snapshot, { actor, at: now() });
        if (!created.created) {
          const first = store.readRevision(jobId, 1);
          const replay = first != null && canonicalJson(first.snapshot) === canonicalJson(snapshot);
          if (!replay) throw new OperationFailure('job_exists', `Job ${jobId} already exists.`);
          return { jobId, created: false, replayed: true, revision: created.revision, snapshot: created.snapshot };
        }
        return { jobId, created: true, replayed: false, revision: created.revision, snapshot: created.snapshot };
      },
    },
    {
      name: 'job.read',
      tool: 'job_read',
      title: 'Read a job',
      description: 'Read a saved job at its latest revision.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Job page',
      appRoutes: ['GET /api/jobs/:jobId'],
      input: { properties: { jobId: jobIdField }, required: ['jobId'] },
      run({ store }, input) {
        const job = readJobOrThrow(store, input.jobId as string);
        return {
          jobId: job.snapshot.jobId,
          revision: job.revision,
          snapshot: { ...readEstimateSnapshot(job.snapshot), customerEmail: job.snapshot.customerEmail ?? '', notes: job.snapshot.notes ?? '' },
          createdBy: job.createdBy ?? null,
          createdAt: job.createdAt ?? null,
          history: job.history.map(historyView),
          ...(job.warranty ? { warranty: job.warranty } : {}),
        };
      },
    },
    {
      name: 'revision.read',
      tool: 'revision_read',
      title: 'Read a saved revision',
      description: 'Read one saved revision snapshot.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Status footer',
      appRoutes: [],
      input: { properties: { jobId: jobIdField, revision: revisionField }, required: ['jobId', 'revision'] },
      run({ store }, input) {
        const found = savedRevision(store, input.jobId as string, input.revision);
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
      description: 'Update customer name, email, phone, site address or private notes.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Job page',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          customerName: { type: 'string', maxLength: maxDetailLength, description: 'Customer name.' },
          customerEmail: { type: 'string', maxLength: maxDetailLength, description: 'Customer email.' },
          customerPhone: { type: 'string', maxLength: maxDetailLength, description: 'Phone.' },
          siteLabel: { type: 'string', maxLength: maxDetailLength, description: 'Site address.' },
          notes: { type: 'string', maxLength: maxJobNotesLength, description: 'Private notes.' },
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
      name: 'estimate.start',
      tool: 'estimate_start',
      title: 'Start an estimate',
      description: 'Start a working estimate from the job template.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Job page: Start estimate',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({ templateId: { type: 'string', pattern: idPattern, description: 'Optional template ID.' } }),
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
      title: 'Read an estimate',
      description: 'Read derived estimate lines, totals and helper text.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: [],
      input: { properties: { jobId: jobIdField, revision: revisionField }, required: ['jobId'] },
      run({ store }, input) {
        const found = savedRevision(store, input.jobId as string, input.revision);
        const draft = requireDraft(found.snapshot);
        return estimateView(estimateTemplate(draft.templateId) ?? starterTemplate, found.snapshot, found.revision);
      },
    },
    {
      name: 'estimate.import',
      tool: 'estimate_import',
      title: 'Import a working estimate',
      description: 'Create a job with its complete working Estimate at revision 1.',
      access: 'write',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Agents only',
      appRoutes: [],
      input: {
        properties: {
          jobId: jobIdField,
          customerName: { type: 'string', maxLength: maxDetailLength, description: 'Customer name.' },
          customerPhone: { type: 'string', maxLength: maxDetailLength, description: 'Optional phone.' },
          siteLabel: { type: 'string', maxLength: maxDetailLength, description: 'Site address.' },
          estimate: { type: 'object', description: 'Complete working estimate.' },
          warranty: { type: 'object', description: 'Optional warranty designation.' },
        },
        required: ['jobId', 'customerName', 'siteLabel', 'estimate'],
      },
      run({ store, actor, now }, input) {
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
        const snapshot = checkHostedSnapshotTransition(store as HostedWorkspaceStore, jobId, null, built);
        const created = store.createJob(jobId, snapshot, { actor, at: now() }, warranty);
        if (!created.created) {
          const first = store.readRevision(jobId, 1);
          const sameWarranty = canonicalJson(first?.warranty ?? null) === canonicalJson(warranty ?? null);
          const replay = first != null && canonicalJson(first.snapshot) === canonicalJson(snapshot) && sameWarranty;
          if (!replay) throw new OperationFailure('job_exists', `Job ${jobId} already exists at saved revision ${created.revision}. Nothing was changed.`, { serverRevision: created.revision });
        }
        const job = readJobOrThrow(store, jobId);
        return {
          status: 'accepted',
          replayed: !created.created,
          jobId,
          revision: 1,
          latestRevision: job.revision,
          createdBy: job.createdBy ?? null,
          snapshot: store.readRevision(jobId, 1)?.snapshot ?? created.snapshot,
          ...(warranty ? { warranty } : {}),
        };
      },
    },
    {
      name: 'estimate.set_quantity',
      tool: 'estimate_set_quantity',
      title: 'Set line quantity',
      description: 'Set quantity or quantityThousandths on an estimate line.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          lineId: lineIdField,
          quantity: { type: 'integer', minimum: 0, nullable: true, description: 'Whole units.' },
          quantityThousandths: quantityThousandthsField,
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'lineId'],
      },
      run(context, input) {
        const hasQty = Object.hasOwn(input, 'quantity');
        const hasTh = Object.hasOwn(input, 'quantityThousandths');
        if (hasQty === hasTh) invalid('quantityThousandths', 'give exactly one of quantityThousandths or quantity');
        return revisionedWrite(context, 'estimate.set_quantity', input, (current) => {
          const draft = requireDraft(current);
          const lineId = input.lineId as string;
          const nextDraft = hasTh
            ? setQuantityThousandths(draft, lineId, input.quantityThousandths as number | null)
            : setQuantity(draft, lineId, input.quantity as number | null);
          return { ...current, draft: nextDraft };
        });
      },
    },
    {
      name: 'estimate.set_manual_cost',
      tool: 'estimate_set_manual_cost',
      title: 'Set manual cost',
      description: 'Override a line with a manual cost in whole cents.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate Helper',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          lineId: lineIdField,
          manualCostCents: { type: 'integer', minimum: 0, description: 'Manual cost in whole cents.' },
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
      title: 'Reconnect line',
      description: 'Return an overridden line to its calculated cost.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate Helper',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: { properties: writeFields({ lineId: lineIdField }), required: ['jobId', 'baseRevision', 'requestId', 'lineId'] },
      run(context, input) {
        return revisionedWrite(context, 'estimate.reconnect', input, (current) => ({
          ...current,
          draft: reconnect(requireDraft(current), input.lineId as string),
        }));
      },
    },
    {
      name: 'estimate.set_default_markup',
      tool: 'estimate_set_default_markup',
      title: 'Set default markup',
      description: 'Set default markup in whole basis points.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate header',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          defaultMarkupBps: { type: 'integer', minimum: 0, maximum: maxEstimateMarkupBps, description: 'Whole basis points.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'defaultMarkupBps'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.set_default_markup', input, (current) => ({
          ...current,
          draft: setDefaultMarkup(requireDraft(current), input.defaultMarkupBps as number),
        }));
      },
    },
    {
      name: 'estimate.set_tax_rate',
      tool: 'estimate_set_tax_rate',
      title: 'Set estimate tax rate',
      description: 'Set sales tax rate in whole basis points (0..10000) or null.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate header',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          taxRateBps: { type: 'integer', minimum: 0, maximum: 10_000, nullable: true, description: 'Whole basis points or null.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'taxRateBps'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.set_tax_rate', input, (current) => ({
          ...current,
          draft: setEstimateTaxRate(requireDraft(current), input.taxRateBps as number | null),
        }));
      },
    },
    {
      name: 'estimate.set_taxable',
      tool: 'estimate_set_taxable',
      title: 'Set line taxable',
      description: 'Set taxable flag on 1 to 500 estimate lines.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          lineIds: { type: 'array', minItems: 1, maxItems: maxTaxableLineIds, items: { type: 'string', pattern: idPattern }, description: 'Line IDs.' },
          taxable: { type: 'boolean', description: 'True if taxable.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'lineIds', 'taxable'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.set_taxable', input, (current) => ({
          ...current,
          draft: setEstimateTaxable(requireDraft(current), input.lineIds as string[], input.taxable as boolean),
        }));
      },
    },
    {
      name: 'estimate.put_category',
      tool: 'estimate_put_category',
      title: 'Add or update category',
      description: 'Add or update an estimate category.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          categoryId: categoryIdField,
          code: { type: 'string', maxLength: 20, description: 'Code.' },
          name: { type: 'string', minLength: 1, maxLength: 200, description: 'Name.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'categoryId'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.put_category', input, (current) => ({
          ...current,
          draft: putCategory(requireDraft(current), input as Parameters<typeof putCategory>[1]),
        }));
      },
    },
    {
      name: 'estimate.move_category',
      tool: 'estimate_move_category',
      title: 'Move category',
      description: 'Move an estimate category.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          categoryId: categoryIdField,
          beforeCategoryId: { ...categoryIdField, nullable: true, description: 'Place before this category, or null for the end.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'categoryId', 'beforeCategoryId'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.move_category', input, (current) => ({
          ...current,
          draft: moveCategory(requireDraft(current), input.categoryId as string, input.beforeCategoryId as string | null),
        }));
      },
    },
    {
      name: 'estimate.remove_category',
      tool: 'estimate_remove_category',
      title: 'Remove category',
      description: 'Remove an empty estimate category.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: true,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: { properties: writeFields({ categoryId: categoryIdField }), required: ['jobId', 'baseRevision', 'requestId', 'categoryId'] },
      run(context, input) {
        return revisionedWrite(context, 'estimate.remove_category', input, (current) => ({
          ...current,
          draft: removeCategory(requireDraft(current), input.categoryId as string),
        }));
      },
    },
    {
      name: 'estimate.put_item',
      tool: 'estimate_put_item',
      title: 'Add or update item',
      description: 'Add or update an estimate item.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          itemId: itemIdField,
          categoryId: categoryIdField,
          code: { type: 'string', maxLength: 20, description: 'Code.' },
          name: { type: 'string', minLength: 1, maxLength: 500, description: 'Name.' },
          grouped: { type: 'boolean', description: 'Grouped item.' },
          allowance: { type: 'boolean', description: 'Allowance item.' },
          specification: { type: 'string', maxLength: maxProposalDetailLength, nullable: true, description: 'Specification.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'itemId'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.put_item', input, (current) => ({
          ...current,
          draft: putItem(requireDraft(current), input as Parameters<typeof putItem>[1]),
        }));
      },
    },
    {
      name: 'estimate.move_item',
      tool: 'estimate_move_item',
      title: 'Move item',
      description: 'Move an estimate item.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          itemId: itemIdField,
          categoryId: categoryIdField,
          beforeItemId: { ...itemIdField, nullable: true, description: 'Place before this item, or null for the end.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'itemId', 'beforeItemId'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.move_item', input, (current) => ({
          ...current,
          draft: moveItem(requireDraft(current), input.itemId as string, input.categoryId as string | undefined, input.beforeItemId as string | null),
        }));
      },
    },
    {
      name: 'estimate.remove_item',
      tool: 'estimate_remove_item',
      title: 'Remove item',
      description: 'Remove an estimate item and its lines.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: true,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: { properties: writeFields({ itemId: itemIdField }), required: ['jobId', 'baseRevision', 'requestId', 'itemId'] },
      run(context, input) {
        return revisionedWrite(context, 'estimate.remove_item', input, (current) => ({
          ...current,
          draft: removeItem(requireDraft(current), input.itemId as string),
        }));
      },
    },
    {
      name: 'estimate.put_line',
      tool: 'estimate_put_line',
      title: 'Add or update line',
      description: 'Add or update an estimate cost line.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          lineId: lineIdField,
          itemId: itemIdField,
          name: { type: 'string', minLength: 1, maxLength: maxEstimateLineNameLength, description: 'Line name.' },
          unit: { type: 'string', maxLength: 40, description: 'Unit.' },
          note: { type: 'string', maxLength: 1000, description: 'Note.' },
          quantityThousandths: quantityThousandthsField,
          unitCostCents: { type: 'integer', minimum: 0, nullable: true, description: 'Unit cost cents.' },
          markupBps: { type: 'integer', minimum: 0, maximum: maxEstimateMarkupBps, nullable: true, description: 'Line markup bps.' },
          markupMicroPercent: { type: 'integer', minimum: 1, maximum: maxEstimateMarkupMicroPercent, description: 'Exact markup in millionths of a percent.' },
          taxable: { type: 'boolean', description: 'Taxable flag.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'lineId'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.put_line', input, (current) => ({
          ...current,
          draft: putLine(requireDraft(current), input as Parameters<typeof putLine>[1]),
        }));
      },
    },
    {
      name: 'estimate.move_line',
      tool: 'estimate_move_line',
      title: 'Move line',
      description: 'Move an estimate line.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          lineId: lineIdField,
          itemId: itemIdField,
          beforeLineId: { ...lineIdField, nullable: true, description: 'Place before this line, or null for the end.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'lineId', 'beforeLineId'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.move_line', input, (current) => ({
          ...current,
          draft: moveLine(requireDraft(current), input.lineId as string, input.itemId as string | undefined, input.beforeLineId as string | null),
        }));
      },
    },
    {
      name: 'estimate.remove_line',
      tool: 'estimate_remove_line',
      title: 'Remove line',
      description: 'Remove an estimate line.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: true,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: { properties: writeFields({ lineId: lineIdField }), required: ['jobId', 'baseRevision', 'requestId', 'lineId'] },
      run(context, input) {
        return revisionedWrite(context, 'estimate.remove_line', input, (current) => ({
          ...current,
          draft: removeLine(requireDraft(current), input.lineId as string),
        }));
      },
    },
    {
      name: 'estimate.rename_category',
      tool: 'estimate_rename_category',
      title: 'Rename category',
      description: 'Rename an estimate category.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({ categoryId: categoryIdField, name: { type: 'string', minLength: 1, maxLength: 200, description: 'New name.' } }),
        required: ['jobId', 'baseRevision', 'requestId', 'categoryId', 'name'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.rename_category', input, (current) => ({
          ...current,
          draft: renameEstimateCategory(requireDraft(current), input.categoryId as string, input.name as string),
        }));
      },
    },
    {
      name: 'estimate.rename_item',
      tool: 'estimate_rename_item',
      title: 'Rename item',
      description: 'Rename an estimate item.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({ itemId: itemIdField, name: { type: 'string', minLength: 1, maxLength: 500, description: 'New name.' } }),
        required: ['jobId', 'baseRevision', 'requestId', 'itemId', 'name'],
      },
      run(context, input) {
        return revisionedWrite(context, 'estimate.rename_item', input, (current) => ({
          ...current,
          draft: renameEstimateItem(requireDraft(current), input.itemId as string, input.name as string),
        }));
      },
    },
    {
      name: 'estimate.rename_line',
      tool: 'estimate_rename_line',
      title: 'Rename line',
      description: 'Rename an estimate line.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate sheet',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({ lineId: lineIdField, name: { type: 'string', maxLength: maxEstimateLineNameLength, description: 'New name.' } }),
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
    {
      name: 'proposal.put_row',
      tool: 'proposal_put_row',
      title: 'Add or update proposal row',
      description: 'Add or update a proposal specification, exclusion, owner-paid cost, customer-furnished item or owner obligation.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate Proposal',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          list: { type: 'string', enum: Object.keys(proposalListFields), description: 'Proposal list.' },
          rowId: { type: 'string', pattern: proposalRowIdPattern, description: 'Row ID.' },
          text: { type: 'string', minLength: 1, maxLength: maxProposalTextLength, description: 'Row text.' },
          costCents: { type: 'integer', minimum: 0, nullable: true, description: 'Optional cost cents.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'list', 'rowId', 'text'],
      },
      run(context, input) {
        return revisionedWrite(context, 'proposal.put_row', input, (current) => ({
          ...current,
          draft: putProposalRow(
            requireDraft(current),
            input.list as ProposalList,
            input.rowId as string,
            input.text as string,
            Object.hasOwn(input, 'costCents') ? (input.costCents as number | null) : undefined,
          ),
        }));
      },
    },
    {
      name: 'proposal.remove_row',
      tool: 'proposal_remove_row',
      title: 'Remove proposal row',
      description: 'Remove a proposal row.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: true,
      subject: 'job',
      app: 'Estimate Proposal',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          list: { type: 'string', enum: Object.keys(proposalListFields), description: 'Proposal list.' },
          rowId: { type: 'string', pattern: proposalRowIdPattern, description: 'Row ID.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'list', 'rowId'],
      },
      run(context, input) {
        return revisionedWrite(context, 'proposal.remove_row', input, (current) => ({
          ...current,
          draft: removeProposalRow(requireDraft(current), input.list as ProposalList, input.rowId as string),
        }));
      },
    },
    {
      name: 'proposal.set_overview',
      tool: 'proposal_set_overview',
      title: 'Set proposal overview',
      description: 'Save or clear the project overview on the proposal.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate Proposal',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({ overview: { type: 'string', maxLength: maxProposalDetailLength, nullable: true, description: 'Overview text or null.' } }),
        required: ['jobId', 'baseRevision', 'requestId', 'overview'],
      },
      run(context, input) {
        return revisionedWrite(context, 'proposal.set_overview', input, (current) => ({
          ...current,
          draft: setProposalOverview(requireDraft(current), input.overview as string | null),
        }));
      },
    },
    {
      name: 'proposal.set_schedule_template',
      tool: 'proposal_set_schedule_template',
      title: 'Set proposal schedule template',
      description: 'Select or clear the schedule template shown on the proposal.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate Proposal',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({ scheduleTemplateId: { type: 'string', pattern: idPattern, nullable: true, description: 'Template ID or null.' } }),
        required: ['jobId', 'baseRevision', 'requestId', 'scheduleTemplateId'],
      },
      run(context, input) {
        return revisionedWrite(context, 'proposal.set_schedule_template', input, (current) => {
          const id = input.scheduleTemplateId as string | null;
          if (id !== null && !findScheduleTemplate(id)) {
            throw new OperationFailure('unknown_schedule_template', `No Schedule template has the ID ${id}.`);
          }
          return { ...current, draft: setProposalScheduleTemplate(requireDraft(current), id) };
        });
      },
    },
    {
      name: 'proposal.set_plans',
      tool: 'proposal_set_plans',
      title: 'Set proposal plans',
      description: 'Select marked-up plan document IDs for the proposal.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Estimate Proposal',
      appRoutes: ['POST /api/jobs/:jobId/draft'],
      input: {
        properties: writeFields({
          plans: { type: 'object', description: 'Object with documentIds array.' },
        }),
        required: ['jobId', 'baseRevision', 'requestId', 'plans'],
      },
      run(context, input) {
        return revisionedWrite(context, 'proposal.set_plans', input, (current) => {
          const plans = input.plans as Record<string, unknown>;
          if (Object.keys(plans).some((key) => key !== 'documentIds')) invalid('plans', 'must contain only documentIds');
          return {
            ...current,
            draft: setProposalPlans(requireDraft(current), plans.documentIds as string[], new Set(current.documents.map((d) => d.id))),
          };
        });
      },
    },
    {
      name: 'preview.read',
      tool: 'preview_read',
      title: 'Read preview packet',
      description: 'Build the working Proposal/Contract preview packet for a saved revision.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Preview',
      appRoutes: [],
      input: { properties: { jobId: jobIdField, revision: revisionField }, required: ['jobId'] },
      run({ store }, input) {
        const found = savedRevision(store, input.jobId as string, input.revision);
        requireDetails(found.snapshot, 'preview the proposal');
        const draft = requireDraft(found.snapshot);
        const packet = buildPacket(found.snapshot, found.revision, findTemplate(draft.templateId));
        return {
          jobId: found.snapshot.jobId,
          revision: found.revision,
          accepted: false,
          currentAcceptance: false,
          views: ['proposal', 'contract'],
          signed: 'not_accepted',
          packet,
          labels: { ...packetAmountLabels({ ...packet, contract: null }), contractorCharge: contractorChargeLabel(packet.contractorChargeCents) },
        };
      },
    },
    {
      name: 'estimate.lock_status',
      tool: 'estimate_lock_status',
      title: 'Read estimate lock status',
      description: 'Read whether the estimate is locked by an accepted Draw book.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'draws',
      app: 'Estimate & Job screens',
      appRoutes: [],
      input: { properties: { jobId: jobIdField }, required: ['jobId'] },
      run({ store }, input) {
        readJobOrThrow(store, input.jobId as string);
        return {
          locked: false,
          canSetOwnerItems: false,
          canAdjustOwnerItems: false,
          acceptedRevision: null,
          drawRevision: null,
          contingencyCents: null,
          history: [],
          acceptedDraft: null,
          packet: null,
          acceptances: [],
          proposalPaper: null,
          contractPaper: null,
          contractProjectName: null,
        };
      },
    },
    {
      name: 'draws.get_book',
      tool: 'draws_get_book',
      title: 'Read Draw book standing',
      description: 'Slice 1 returns Prospect standing (`estimate_not_accepted`) for existing jobs until Draws slice 2 lands.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'draws',
      app: 'Job & Draws screens',
      appRoutes: [],
      input: { properties: { jobId: jobIdField }, required: ['jobId'] },
      run({ store }, input) {
        readJobOrThrow(store, input.jobId as string);
        throw new OperationFailure('estimate_not_accepted', 'This job does not have an accepted Draw book yet.');
      },
    },
    {
      name: 'schedule.read',
      tool: 'schedule_read',
      title: 'Read job schedule standing',
      description: 'Slice 1 reports schedule not started for existing jobs until Schedule hosting lands.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'schedule',
      app: 'Job & Schedule screens',
      appRoutes: [],
      input: { properties: { jobId: jobIdField }, required: ['jobId'] },
      run({ store }, input) {
        readJobOrThrow(store, input.jobId as string);
        throw new OperationFailure('schedule_not_started', 'This job does not have a saved schedule yet.');
      },
    },
    {
      name: 'theme.list',
      tool: 'theme_list',
      title: 'List themes',
      description: 'Read the workspace appearance choice and starter themes.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'appearance',
      app: 'Settings → Appearance',
      appRoutes: [],
      input: { properties: {}, required: [] },
      run({ store }) {
        return (store as HostedWorkspaceStore).listAppearance();
      },
    },
    {
      name: 'theme.choose',
      tool: 'theme_choose',
      title: 'Choose appearance',
      description: 'Choose an installed theme and mode.',
      access: 'write',
      revisioned: true,
      idempotent: true,
      destructive: false,
      subject: 'appearance',
      app: 'Settings → Appearance',
      appRoutes: [],
      input: {
        properties: {
          baseRevision: revisionInput('Appearance revision from theme.list.'),
          requestId: requestIdField,
          mode: { type: 'string', enum: [...themeModes], description: 'system, light or dark.' },
          theme: { type: 'string', description: 'Optional starter theme ID.' },
        },
        required: ['baseRevision', 'requestId', 'mode'],
      },
      run({ store, actor }, input) {
        const hash = requestHash('theme.choose', input, actor);
        return (store as HostedWorkspaceStore).chooseAppearance({
          baseRevision: input.baseRevision as number,
          requestId: input.requestId as string,
          hash,
          mode: input.mode as ThemeMode,
          theme: input.theme as string | undefined,
        });
      },
    },
  ],
};

export const hostedOperations: readonly OperationDefinition[] = hostedWorkflow.operations;

export function hostedCatalogView() {
  return hostedOperations.map((operation) => ({
    name: operation.name,
    title: operation.title,
    description: operation.description,
    access: operation.access,
    revisioned: operation.revisioned,
    idempotent: operation.idempotent,
    destructive: operation.destructive,
    app: operation.app,
    http: [`POST /api/operations/${operation.name}`, ...operation.appRoutes],
    cli: `projects ${operation.name}`,
    mcpTool: operation.tool,
    inputSchema: jsonSchema(operation.input),
  }));
}

export function hostedHttpStatus(answer: OperationAnswer): number {
  if (answer.ok) return 200;
  const { code } = answer.error;
  if (Object.hasOwn(hostedWorkflow.refusals, code)) return hostedWorkflow.refusals[code]!;
  if (Object.hasOwn(frameworkRefusals, code)) return frameworkRefusals[code]!;
  return 400;
}

export function runHostedOperation(
  store: HostedWorkspaceStore,
  name: string,
  rawInput: unknown,
  actor: Actor,
  now: () => string = () => new Date().toISOString(),
): OperationAnswer {
  const definition = hostedOperations.find((op) => op.name === name || op.tool === name);
  if (!definition) {
    return {
      ok: false,
      operation: name,
      error: {
        code: 'operation_not_hosted_yet',
        message: `Operation ${name} is not enabled in the first hosted Jobs & Estimate slice.`,
      },
    };
  }
  const checkedActor = validActor(actor);
  if (!checkedActor) {
    return {
      ok: false,
      operation: definition.name,
      error: { code: 'invalid_input', message: 'actor must be { "kind": "person" | "agent", "label"?: string }.', details: { field: 'actor' } },
    };
  }
  try {
    const input = validateInput(definition, rawInput ?? {});
    const today = () => now().slice(0, 10);
    return { ok: true, operation: definition.name, result: definition.run({ store, actor: checkedActor, now, today, owner: true }, input) };
  } catch (error) {
    if (error instanceof OperationFailure) {
      const refusal: OperationRefusal = { code: error.code, message: error.message };
      if (error.details) refusal.details = error.details;
      return { ok: false, operation: definition.name, error: refusal };
    }
    if (error instanceof Error && error.message === 'store_damaged') {
      return { ok: false, operation: definition.name, error: { code: 'store_damaged', message: 'The hosted store could not be read.' } };
    }
    if (error instanceof Error && error.message === 'invalid_id') {
      return { ok: false, operation: definition.name, error: { code: 'invalid_input', message: 'An ID has characters IDs do not allow.' } };
    }
    throw error;
  }
}
