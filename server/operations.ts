/**
 * The Estimate operation catalog: one list of every shipped Estimate operation, and the one place each runs.
 * The local HTTP API, the `projects` CLI and the MCP server all call `runOperation`, so validation, revision
 * checks, idempotent retries, actor history and preview building are the same whichever way a request arrives.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  EstimateInputError,
  calculationText,
  deriveDraft,
  estimateRows,
  estimateTotalLabel,
  formatCents,
  freezeTemplate,
  projectLine,
  reconnect,
  setManualCost,
  setQuantity,
  type EstimateTemplate,
} from '../src/estimate/model.ts';
import { documentSizeError, maxDocumentBytes } from '../src/jobs/limits.ts';
import { buildPacket, contractorChargeLabel, detailsReady, packetAmountLabels } from '../src/jobs/packet.ts';
import { canonicalJson, type Actor, type HistoryEntry, type JobDocument, type JobSnapshot } from '../src/jobs/revision.ts';
import { hashBytes, hashSnapshot, isStorageId, type ApplyResult, type JobStore } from './job-store.ts';

// ---------------------------------------------------------------------------------------------------------------
// Templates

const templateUrl = new URL('../src/estimate/template.json', import.meta.url);

/** Reusable templates, frozen so starting or editing an estimate can never change them. */
export const templates: readonly EstimateTemplate[] = [freezeTemplate(JSON.parse(readFileSync(templateUrl, 'utf8')) as EstimateTemplate)];

function findTemplate(templateId: string): EstimateTemplate {
  const found = templates.find((template) => template.id === templateId);
  if (!found) throw new OperationFailure('unknown_template', `No template has the ID ${templateId}.`);
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// Results and errors

export type OperationErrorCode =
  | 'invalid_input'
  | 'unknown_operation'
  | 'unknown_job'
  | 'unknown_revision'
  | 'unknown_document'
  | 'unknown_line'
  | 'unknown_template'
  | 'base_revision_required'
  | 'stale_base_revision'
  | 'request_id_reused'
  | 'job_exists'
  | 'document_exists'
  | 'details_required'
  | 'estimate_exists'
  | 'estimate_not_started'
  | 'document_empty'
  | 'document_too_large'
  | 'document_write_unverified'
  | 'quantity_not_whole_number'
  | 'manual_cost_not_whole_cents'
  | 'amount_out_of_range'
  | 'store_damaged'
  /** Reported by the CLI and MCP server when the local API does not answer. */
  | 'api_unreachable';

export type OperationRefusal = { code: OperationErrorCode; message: string; details?: Record<string, unknown> };

export type OperationAnswer =
  | { ok: true; operation: string; result: unknown }
  | { ok: false; operation: string; error: OperationRefusal };

class OperationFailure extends Error {
  readonly code: OperationErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: OperationErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** HTTP status for each refusal. The CLI and MCP server report the same code without a status. */
export function httpStatus(answer: OperationAnswer): number {
  if (answer.ok) return 200;
  switch (answer.error.code) {
    case 'unknown_operation':
    case 'unknown_job':
    case 'unknown_revision':
    case 'unknown_document':
    case 'unknown_template':
      return 404;
    case 'base_revision_required':
      return 428;
    case 'stale_base_revision':
    case 'request_id_reused':
    case 'job_exists':
    case 'document_exists':
    case 'estimate_exists':
    case 'estimate_not_started':
    case 'details_required':
      return 409;
    case 'document_too_large':
      return 413;
    case 'store_damaged':
    case 'document_write_unverified':
    case 'api_unreachable':
      return 503;
    default:
      return 400;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Input schemas: a small JSON Schema subset, published as-is to MCP and used by the CLI to read flags.

export type FieldSchema =
  | { type: 'string'; description: string; pattern?: string; minLength?: number; maxLength?: number; enum?: string[] }
  | { type: 'integer'; description: string; minimum?: number; nullable?: boolean }
  | { type: 'object'; description: string };

export type InputSchema = { properties: Record<string, FieldSchema>; required: string[] };

const idPattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$';

const jobIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Job record ID, such as SYN-JOB-1.' };
const baseRevisionField: FieldSchema = {
  type: 'integer',
  minimum: 1,
  description: 'Saved revision this change is based on. A write against an older revision is refused with stale_base_revision and changes nothing.',
};
const requestIdField: FieldSchema = {
  type: 'string',
  pattern: idPattern,
  description: 'Idempotency key. Sending the same request again with the same requestId returns the original saved result; reusing it for a different request is refused with request_id_reused.',
};
const lineIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Estimate line ID, such as materials.' };
const revisionField: FieldSchema = { type: 'integer', minimum: 1, description: 'Saved revision to read. Defaults to the latest saved revision.' };

function writeFields(extra: Record<string, FieldSchema>): Record<string, FieldSchema> {
  return { jobId: jobIdField, baseRevision: baseRevisionField, requestId: requestIdField, ...extra };
}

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
  throw new OperationFailure('invalid_input', `${field}: ${reason}`, { field, reason });
}

function validateInput(definition: OperationDefinition, raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('input', 'must be an object');
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(definition.input.properties, key)) invalid(key, 'is not an input of this operation');
  }
  for (const name of definition.input.required) {
    if (input[name] !== undefined) continue;
    if (name === 'baseRevision') {
      throw new OperationFailure('base_revision_required', 'baseRevision is required. Read the job first and send the revision your change is based on.', { field: name });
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
    } else if (!value || typeof value !== 'object' || Array.isArray(value)) {
      invalid(name, 'must be an object');
    }
  }
  return input;
}

// ---------------------------------------------------------------------------------------------------------------
// Snapshot validation for whole-snapshot saves (the app's sync write). It holds a saved snapshot to the same
// invariants the Estimate model enforces on each edit.

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function wholeNonNegative(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function snapshotProblem(jobId: string, value: unknown): string | null {
  if (!isRecord(value)) return 'snapshot must be an object';
  if (value.jobId !== jobId) return 'snapshot.jobId must match the job';
  for (const key of ['customerName', 'customerPhone', 'siteLabel', 'templateId'] as const) {
    if (typeof value[key] !== 'string') return `snapshot.${key} must be a string`;
  }
  if (!Array.isArray(value.documents)) return 'snapshot.documents must be a list';
  const documentIds = new Set<string>();
  for (const document of value.documents) {
    if (!isRecord(document) || typeof document.id !== 'string' || !isStorageId(document.id)) return 'each document needs a valid id';
    if (documentIds.has(document.id)) return `document ${document.id} is listed twice`;
    documentIds.add(document.id);
    if (typeof document.name !== 'string' || typeof document.mediaType !== 'string' || typeof document.sha256 !== 'string') {
      return `document ${document.id} needs a name, mediaType and sha256`;
    }
    if (!wholeNonNegative(document.byteLength)) return `document ${document.id} byteLength must be a whole number`;
  }
  if (value.draft === null) return null;
  const draft = value.draft;
  if (!isRecord(draft)) return 'snapshot.draft must be an object or null';
  if (draft.jobId !== jobId) return 'snapshot.draft.jobId must match the job';
  if (typeof draft.templateId !== 'string' || typeof draft.templateName !== 'string') return 'snapshot.draft needs its template';
  if (draft.taxApplied !== false) return 'snapshot.draft.taxApplied must be false';
  if (!Array.isArray(draft.lines)) return 'snapshot.draft.lines must be a list';
  const lineIds = new Set<string>();
  for (const line of draft.lines) {
    if (!isRecord(line) || typeof line.lineId !== 'string' || line.lineId === '') return 'each line needs a lineId';
    if (lineIds.has(line.lineId)) return `line ${line.lineId} is listed twice`;
    lineIds.add(line.lineId);
    for (const key of ['categoryId', 'name', 'unit', 'note'] as const) {
      if (typeof line[key] !== 'string') return `line ${line.lineId} ${key} must be a string`;
    }
    if (line.quantity !== null && !wholeNonNegative(line.quantity)) return `line ${line.lineId} quantity must be a whole number or null`;
    if (!wholeNonNegative(line.unitCostCents)) return `line ${line.lineId} unitCostCents must be whole cents`;
    if (!wholeNonNegative(line.markupBps)) return `line ${line.lineId} markupBps must be whole basis points`;
    if (line.manualCostCents !== null && !wholeNonNegative(line.manualCostCents)) return `line ${line.lineId} manualCostCents must be whole cents or null`;
    if (line.link !== 'calculated' && line.link !== 'overridden') return `line ${line.lineId} link must be calculated or overridden`;
    if (line.link === 'overridden' && line.manualCostCents === null) return `line ${line.lineId} is overridden without a manual cost`;
    if (projectLine(line as never).chargeStatus === 'out_of_range') return `line ${line.lineId} amount is outside the range this estimate can store`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The catalog

export type OperationContext = { store: JobStore; actor: Actor; now: () => string };

export type OperationDefinition = {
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
  run: (context: OperationContext, input: Record<string, unknown>) => unknown;
};

function requestHash(operation: string, input: Record<string, unknown>, actor: Actor) {
  const { requestId: _ignored, ...rest } = input;
  return createHash('sha256').update(canonicalJson({ operation, input: rest, actor })).digest('hex');
}

function readJobOrThrow(store: JobStore, jobId: string) {
  const job = store.readJob(jobId);
  if (!job) throw new OperationFailure('unknown_job', `No job has the ID ${jobId}.`);
  return job;
}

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
  return snapshot.draft;
}

function estimateError(error: unknown): never {
  if (error instanceof EstimateInputError) {
    if (error.code.startsWith('unknown_line:')) {
      const lineId = error.code.slice('unknown_line:'.length);
      throw new OperationFailure('unknown_line', `This estimate has no line ${lineId}.`, { lineId });
    }
    const messages: Record<string, [OperationErrorCode, string]> = {
      quantity_not_whole_number: ['quantity_not_whole_number', 'Quantity must be a whole number of 0 or more, or null when it is not known yet.'],
      manual_cost_not_whole_cents: ['manual_cost_not_whole_cents', 'Manual cost must be whole cents of 0 or more.'],
      amount_out_of_range: ['amount_out_of_range', 'This amount is outside the range this estimate can store. Nothing was saved.'],
    };
    const known = messages[error.code];
    if (known) throw new OperationFailure(known[0], known[1]);
  }
  throw error;
}

function historyView(entry: HistoryEntry | null) {
  if (!entry) return null;
  return { revision: entry.revision, requestId: entry.opId, actor: entry.actor ?? null, operation: entry.operation ?? null, at: entry.at ?? null };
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
    {
      opId: input.requestId as string,
      baseRevision: input.baseRevision as number,
      contentHash,
      meta: { actor: context.actor, operation, at: context.now() },
    },
    (current) => {
      try {
        return change(current);
      } catch (error) {
        return estimateError(error);
      }
    },
  );
  return writeAnswer(context.store, jobId, applied, input);
}

function estimateView(template: EstimateTemplate, snapshot: JobSnapshot, revision: number) {
  const draft = requireDraft(snapshot);
  const rows = estimateRows(template, draft);
  const total = estimateTotalLabel(rows);
  return {
    jobId: snapshot.jobId,
    revision,
    templateId: draft.templateId,
    taxApplied: false,
    rows: rows.map((row) => row.kind === 'category'
      ? row
      : { ...row, helper: row.projection.link === 'overridden' ? 'disconnected' : 'connected', calculation: calculationText(row) }),
    total: { ...total, formatted: formatCents(total.cents) },
  };
}

const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const operations: readonly OperationDefinition[] = [
  {
    name: 'template.read',
    tool: 'template_read',
    title: 'Read an estimate template',
    description: 'Read a reusable estimate template with its categories, lines, unit costs and markup. Starting an estimate copies it; the template itself never changes.',
    access: 'read',
    revisioned: false,
    app: 'Job screen: Start estimate uses this template',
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
    app: 'Home screen: New job',
    appRoutes: ['POST /api/jobs'],
    input: {
      properties: {
        jobId: jobIdField,
        customerName: { type: 'string', description: 'Customer name.' },
        customerPhone: { type: 'string', description: 'Customer phone.' },
        siteLabel: { type: 'string', description: 'Site address.' },
      },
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
      const created = context.store.createJob(jobId, snapshot, { actor: context.actor, at: context.now() });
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
    name: 'job.read',
    tool: 'job_read',
    title: 'Read a job',
    description: 'Read the latest saved revision of a job: customer details, documents, estimate draft, and the revision history with who (person or agent) saved each revision.',
    access: 'read',
    revisioned: false,
    app: 'Job screen (opening the job)',
    appRoutes: ['GET /api/jobs/:jobId'],
    input: { properties: { jobId: jobIdField }, required: ['jobId'] },
    run(context, input) {
      const job = readJobOrThrow(context.store, input.jobId as string);
      return {
        jobId: input.jobId,
        revision: job.revision,
        snapshot: job.snapshot,
        createdBy: job.createdBy ?? null,
        createdAt: job.createdAt ?? null,
        history: job.history.map((entry) => historyView(entry)),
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
    app: 'Draft status "Saved revision N" on the Job and Estimate screens',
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
      };
    },
  },
  {
    name: 'job.update_details',
    tool: 'job_update_details',
    title: 'Update job customer details',
    description: 'Change the customer name, phone or site address. Fields left out keep their saved value.',
    access: 'write',
    revisioned: true,
    app: 'Job screen: Customer name, Customer phone and Site address fields',
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({
        customerName: { type: 'string', description: 'Customer name.' },
        customerPhone: { type: 'string', description: 'Customer phone.' },
        siteLabel: { type: 'string', description: 'Site address.' },
      }),
      required: ['jobId', 'baseRevision', 'requestId'],
    },
    run(context, input) {
      if (input.customerName === undefined && input.customerPhone === undefined && input.siteLabel === undefined) {
        invalid('input', 'give at least one of customerName, customerPhone or siteLabel');
      }
      return revisionedWrite(context, 'job.update_details', input, (current) => ({
        ...current,
        customerName: (input.customerName as string | undefined) ?? current.customerName,
        customerPhone: (input.customerPhone as string | undefined) ?? current.customerPhone,
        siteLabel: (input.siteLabel as string | undefined) ?? current.siteLabel,
      }));
    },
  },
  {
    name: 'document.attach',
    tool: 'document_attach',
    title: 'Attach a plan or source document',
    description: 'Attach a plan or supporting file (base64 bytes, 1 byte to 8 MB). The stored bytes are read back and checked by length and SHA-256 before the job is saved.',
    access: 'write',
    revisioned: true,
    app: 'Job screen: Plans and documents file picker',
    appRoutes: ['POST /api/jobs/:jobId/documents', 'POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({
        name: { type: 'string', minLength: 1, maxLength: 255, description: 'File name, such as synthetic-plan.txt.' },
        mediaType: { type: 'string', maxLength: 255, description: 'Media type, such as text/plain. Defaults to application/octet-stream.' },
        bytesBase64: { type: 'string', description: 'File bytes, base64 encoded. The CLI fills this from --file <path>.' },
        documentId: { type: 'string', pattern: idPattern, description: 'Document record ID. Defaults to doc-<requestId>.' },
      }),
      required: ['jobId', 'baseRevision', 'requestId', 'name', 'bytesBase64'],
    },
    run(context, input) {
      const encoded = input.bytesBase64 as string;
      if (!base64Pattern.test(encoded)) invalid('bytesBase64', 'must be base64');
      if (encoded.length > Math.ceil(maxDocumentBytes / 3) * 4) {
        throw new OperationFailure('document_too_large', 'This file is over 8 MB. It was not added.');
      }
      const bytes = Buffer.from(encoded, 'base64');
      const sizeError = documentSizeError(bytes.length);
      if (sizeError) throw new OperationFailure(bytes.length === 0 ? 'document_empty' : 'document_too_large', sizeError);
      const documentId = (input.documentId as string | undefined) ?? `doc-${input.requestId as string}`;
      if (!isStorageId(documentId)) invalid('documentId', 'is too long; give a shorter documentId or requestId');
      // Hash outside the store's read-and-write step.
      const sha256 = hashBytes(bytes);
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
        let stored: JobDocument;
        try {
          stored = context.store.putDocument(current.jobId, document, bytes);
        } catch (error) {
          if (error instanceof Error && error.message === 'document_write_unverified') {
            throw new OperationFailure('document_write_unverified', 'The stored file did not read back with the same bytes. It was not attached.');
          }
          throw error;
        }
        if (stored.sha256 !== sha256 || stored.byteLength !== bytes.length) {
          throw new OperationFailure('document_write_unverified', 'The stored file did not read back with the same bytes. It was not attached.');
        }
        return { ...current, documents: [...current.documents, { ...document, sha256: stored.sha256, byteLength: stored.byteLength }] };
      });
    },
  },
  {
    name: 'document.read',
    tool: 'document_read',
    title: 'Read an attached document',
    description: 'Read an attached document\'s record and its bytes (base64), checked against the stored SHA-256.',
    access: 'read',
    revisioned: false,
    app: 'Job screen: Open on a document',
    appRoutes: ['GET /api/jobs/:jobId/documents/:documentId'],
    input: {
      properties: { jobId: jobIdField, documentId: { type: 'string', pattern: idPattern, description: 'Document record ID.' } },
      required: ['jobId', 'documentId'],
    },
    run(context, input) {
      const found = readDocumentBytes(context.store, input.jobId as string, input.documentId as string);
      const job = readJobOrThrow(context.store, input.jobId as string);
      return {
        jobId: input.jobId,
        document: found.document,
        onLatestRevision: job.snapshot.documents.some((document) => document.id === found.document.id),
        sha256Verified: hashBytes(found.bytes) === found.document.sha256,
        bytesBase64: found.bytes.toString('base64'),
      };
    },
  },
  {
    name: 'document.remove',
    tool: 'document_remove',
    title: 'Remove a document from the job',
    description: 'Remove a document from the job\'s saved list. Earlier revisions still list it, and its stored bytes are kept.',
    access: 'write',
    revisioned: true,
    app: 'Job screen: Remove on a document',
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({ documentId: { type: 'string', pattern: idPattern, description: 'Document record ID.' } }),
      required: ['jobId', 'baseRevision', 'requestId', 'documentId'],
    },
    run(context, input) {
      return revisionedWrite(context, 'document.remove', input, (current) => {
        if (!current.documents.some((document) => document.id === input.documentId)) {
          throw new OperationFailure('unknown_document', `Document ${String(input.documentId)} is not on this job.`);
        }
        return { ...current, documents: current.documents.filter((document) => document.id !== input.documentId) };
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
    app: 'Job screen: Start estimate',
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
    description: 'Read the estimate lines of a saved revision with the Estimate Helper calculation for each line: quantity times unit cost, the cost used (calculated or manual), markup, charge before tax, and whether the line is connected to the helper. Missing quantities stay unknown and are never counted as $0.',
    access: 'read',
    revisioned: false,
    app: 'Estimate screen: line table and Estimate Helper sidebar',
    appRoutes: [],
    input: { properties: { jobId: jobIdField, revision: revisionField }, required: ['jobId'] },
    run(context, input) {
      const found = savedRevision(context.store, input.jobId as string, input.revision);
      const draft = requireDraft(found.snapshot);
      return estimateView(findTemplate(draft.templateId), found.snapshot, found.revision);
    },
  },
  {
    name: 'estimate.set_quantity',
    tool: 'estimate_set_quantity',
    title: 'Set a line quantity',
    description: 'Set a line\'s quantity to a whole number of 0 or more, or null when it is not known. 0 is a real quantity and is kept as 0. A line with a manual cost keeps it; the helper recalculates beside it.',
    access: 'write',
    revisioned: true,
    app: 'Estimate screen: Quantity field (Enter)',
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({
        lineId: lineIdField,
        quantity: { type: 'integer', minimum: 0, nullable: true, description: 'Whole-number quantity, or null when unknown.' },
      }),
      required: ['jobId', 'baseRevision', 'requestId', 'lineId', 'quantity'],
    },
    run(context, input) {
      return revisionedWrite(context, 'estimate.set_quantity', input, (current) => ({
        ...current,
        draft: setQuantity(requireDraft(current), input.lineId as string, input.quantity as number | null),
      }));
    },
  },
  {
    name: 'estimate.set_manual_cost',
    tool: 'estimate_set_manual_cost',
    title: 'Override a line with a manual cost',
    description: 'Use a manual cost (whole cents) for a line instead of the calculated cost. The line disconnects from the helper and keeps this amount when quantities change, until it is reconnected.',
    access: 'write',
    revisioned: true,
    app: 'Estimate screen: Manual cost field (Apply)',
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
    app: 'Estimate Helper: Reconnect',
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
    name: 'preview.read',
    tool: 'preview_read',
    title: 'Read the proposal and contract preview',
    description: 'Build the proposal and contract preview from one saved revision, exactly as the app\'s Preview screen does. Defaults to the latest saved revision. Nothing is signed or sent.',
    access: 'read',
    revisioned: false,
    app: 'Preview screen: Proposal and Contract views (Preview saved revision)',
    appRoutes: [],
    input: { properties: { jobId: jobIdField, revision: revisionField }, required: ['jobId'] },
    run(context, input) {
      const found = savedRevision(context.store, input.jobId as string, input.revision);
      requireDetails(found.snapshot, 'preview the proposal');
      const draft = requireDraft(found.snapshot);
      const packet = buildPacket(found.snapshot, found.revision, findTemplate(draft.templateId));
      return {
        jobId: input.jobId,
        revision: found.revision,
        views: ['proposal', 'contract'],
        signed: false,
        packet,
        labels: { ...packetAmountLabels(packet), contractorCharge: contractorChargeLabel(packet.contractorChargeCents) },
      };
    },
  },
  {
    name: 'job.save_snapshot',
    tool: 'job_save_snapshot',
    title: 'Save a whole job snapshot',
    description: 'Save a whole job snapshot as the next revision. This is the write the app\'s offline sync sends; the snapshot is checked against the same estimate rules as each single edit. Prefer the single-edit operations.',
    access: 'write',
    revisioned: true,
    app: 'Background sync of every app edit to the local API',
    appRoutes: ['POST /api/jobs/:jobId/draft'],
    input: {
      properties: writeFields({ snapshot: { type: 'object', description: 'The whole job snapshot, as job.read returns it.' } }),
      required: ['jobId', 'baseRevision', 'requestId', 'snapshot'],
    },
    run(context, input) {
      const problem = snapshotProblem(input.jobId as string, input.snapshot);
      if (problem) invalid('snapshot', problem);
      const snapshot = input.snapshot as JobSnapshot;
      // Keyed by the snapshot alone, as the app's sync route is, so a retried sync replays whichever way it was sent.
      return revisionedWrite(context, 'job.save_snapshot', input, () => snapshot, hashSnapshot(snapshot));
    },
  },
];

function readDocumentBytes(store: JobStore, jobId: string, documentId: string) {
  readJobOrThrow(store, jobId);
  const found = store.readDocument(jobId, documentId);
  if (!found) throw new OperationFailure('unknown_document', `Job ${jobId} has no stored document ${documentId}.`);
  return found;
}

export function findOperation(name: string): OperationDefinition | undefined {
  return operations.find((operation) => operation.name === name || operation.tool === name);
}

/** The catalog without its handlers: what `GET /api/operations`, `projects catalog` and the parity doc describe. */
export function catalogView() {
  return operations.map((operation) => ({
    name: operation.name,
    title: operation.title,
    description: operation.description,
    access: operation.access,
    revisioned: operation.revisioned,
    idempotent: operation.access === 'read' || operation.revisioned || operation.name === 'job.create',
    app: operation.app,
    http: [`POST /api/operations/${operation.name}`, ...operation.appRoutes],
    cli: `projects ${operation.name}`,
    mcpTool: operation.tool,
    inputSchema: jsonSchema(operation.input),
  }));
}

export function validActor(value: unknown): Actor | null {
  if (!isRecord(value)) return null;
  if (value.kind !== 'person' && value.kind !== 'agent') return null;
  if (value.label === undefined) return { kind: value.kind };
  if (typeof value.label !== 'string' || value.label.length > 120) return null;
  return value.label.trim() === '' ? { kind: value.kind } : { kind: value.kind, label: value.label };
}

/** Run one catalog operation. Every way in (HTTP, CLI, MCP) ends here. */
export function runOperation(
  store: JobStore,
  name: string,
  rawInput: unknown,
  actor: Actor,
  now: () => string = () => new Date().toISOString(),
): OperationAnswer {
  const definition = findOperation(name);
  if (!definition) {
    return { ok: false, operation: name, error: { code: 'unknown_operation', message: `There is no operation named ${name}. Run "projects help" to list them.` } };
  }
  try {
    const input = validateInput(definition, rawInput ?? {});
    return { ok: true, operation: definition.name, result: definition.run({ store, actor, now }, input) };
  } catch (error) {
    if (error instanceof OperationFailure) {
      const refusal: OperationRefusal = { code: error.code, message: error.message };
      if (error.details) refusal.details = error.details;
      return { ok: false, operation: definition.name, error: refusal };
    }
    if (error instanceof Error && error.message === 'store_damaged') {
      return { ok: false, operation: definition.name, error: { code: 'store_damaged', message: 'The local job store could not be read. It was not replaced.' } };
    }
    if (error instanceof Error && error.message === 'invalid_id') {
      return { ok: false, operation: definition.name, error: { code: 'invalid_input', message: 'An ID has characters IDs do not allow.' } };
    }
    throw error;
  }
}
