/**
 * The operation catalog framework: what an operation is, how its input is checked, how its refusals are reported,
 * and how revisioned writes are keyed. It holds no workflow. Each workflow module (`estimate-operations.ts`,
 * `schedule-operations.ts`, ...) builds its operations from these pieces and exports one `Workflow`;
 * `operations.ts` registers the workflows and runs them.
 */
import { createHash } from 'node:crypto';
import { canonicalJson, type Actor, type HistoryEntry } from '../src/jobs/revision.ts';
import type { JobStore } from './job-store-types.ts';

// ---------------------------------------------------------------------------------------------------------------
// Refusals

/** Refusal codes every workflow can use. A workflow adds its own codes and their HTTP status in `Workflow.refusals`. */
export type FrameworkErrorCode =
  | 'invalid_input'
  | 'unknown_operation'
  | 'unknown_job'
  | 'unknown_revision'
  | 'unknown_template'
  | 'base_revision_required'
  | 'stale_base_revision'
  | 'request_id_reused'
  | 'job_too_large'
  /** The request body is over the local API's limit. */
  | 'payload_too_large'
  | 'store_damaged'
  /** Reported by the CLI and MCP server when the local API does not answer. */
  | 'api_unreachable';

/** A refusal code: a framework code or one a workflow declares. */
export type OperationErrorCode = FrameworkErrorCode | (string & {});

export type OperationRefusal = { code: OperationErrorCode; message: string; details?: Record<string, unknown> };

export type OperationAnswer =
  | { ok: true; operation: string; result: unknown }
  | { ok: false; operation: string; error: OperationRefusal };

export class OperationFailure extends Error {
  readonly code: OperationErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: OperationErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** HTTP status of the framework codes. Any code no table lists is 400. */
export const frameworkRefusals: Record<string, number> = {
  invalid_input: 400,
  unknown_operation: 404,
  unknown_job: 404,
  unknown_revision: 404,
  unknown_template: 404,
  base_revision_required: 428,
  /** The document wording file is shared: any workflow that sets it up on first read can meet Windows holding it. */
  wording_save_busy: 423,
  stale_base_revision: 409,
  request_id_reused: 409,
  job_too_large: 413,
  payload_too_large: 413,
  store_damaged: 503,
  api_unreachable: 503,
};

export function invalid(field: string, reason: string): never {
  throw new OperationFailure('invalid_input', `${field}: ${reason}`, { field, reason });
}

// ---------------------------------------------------------------------------------------------------------------
// Input schemas: a small JSON Schema subset, published as-is to MCP and used by the CLI to read flags.

export type FieldSchema =
  | {
      type: 'string';
      description: string;
      pattern?: string;
      minLength?: number;
      maxLength?: number;
      enum?: string[];
      /** `date`: a real calendar date written YYYY-MM-DD. */
      format?: 'date';
      nullable?: boolean;
    }
  | { type: 'integer'; description: string; minimum?: number; maximum?: number; nullable?: boolean }
  /** true or false, never coerced from text or numbers. */
  | { type: 'boolean'; description: string }
  | { type: 'array'; description: string; minItems: number; maxItems: number; items: { type: 'string'; pattern: string } }
  | { type: 'object'; description: string };

export type InputSchema = { properties: Record<string, FieldSchema>; required: string[]; additionalProperties?: boolean };

export const idPattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$';
export const datePattern = '^\\d{4}-\\d{2}-\\d{2}$';

export const jobIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Job record ID, such as SYN-JOB-1.' };
export const requestIdField: FieldSchema = {
  type: 'string',
  pattern: idPattern,
  description: 'Idempotency key. Sending the same request again with the same requestId returns the original saved result; reusing it for a different request is refused with request_id_reused.',
};

export function baseRevisionField(description: string): Extract<FieldSchema, { type: 'integer' }> {
  return { type: 'integer', minimum: 1, description };
}

/** The leading inputs of every revisioned write: jobId, baseRevision and requestId, then the operation's own. */
export function writeFields(baseRevision: FieldSchema, extra: Record<string, FieldSchema>): Record<string, FieldSchema> {
  return { jobId: jobIdField, baseRevision, requestId: requestIdField, ...extra };
}

export function jsonSchema(input: InputSchema): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(input.properties)) {
    if (field.type === 'integer' || field.type === 'string') {
      const { nullable, ...rest } = field;
      properties[name] = nullable ? { ...rest, type: [field.type, 'null'] } : rest;
    } else {
      properties[name] = field;
    }
  }
  return { type: 'object', properties, required: input.required, additionalProperties: input.additionalProperties ?? false };
}

/** A real calendar date written YYYY-MM-DD, such as 2027-02-28 (not 2027-02-30). */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function validateInput(definition: OperationDefinition, raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('input', 'must be an object');
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!definition.input.additionalProperties && !Object.hasOwn(definition.input.properties, key)) invalid(key, 'is not an input of this operation');
  }
  for (const name of definition.input.required) {
    if (input[name] !== undefined) continue;
    if (name === 'baseRevision') {
      throw new OperationFailure('base_revision_required', `baseRevision is required. Read the ${definition.subject} first and send the revision your change is based on.`, { field: name });
    }
    invalid(name, 'is required');
  }
  for (const [name, field] of Object.entries(definition.input.properties)) {
    const value = input[name];
    if (value === undefined) continue;
    if (field.type === 'string') {
      if (value === null) {
        if (!field.nullable) invalid(name, 'must be a string');
        continue;
      }
      if (typeof value !== 'string') invalid(name, 'must be a string');
      if (field.minLength != null && value.length < field.minLength) invalid(name, `must be at least ${field.minLength} characters`);
      if (field.maxLength != null && value.length > field.maxLength) invalid(name, `must be at most ${field.maxLength} characters`);
      if (field.pattern && !new RegExp(field.pattern).test(value)) invalid(name, 'has characters this field does not allow');
      if (field.enum && !field.enum.includes(value)) invalid(name, `must be one of ${field.enum.join(', ')}`);
      if (field.format === 'date' && !isCalendarDate(value)) invalid(name, 'must be a real date written YYYY-MM-DD');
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
    } else if (field.type === 'array') {
      if (!Array.isArray(value) || value.length < field.minItems || value.length > field.maxItems) {
        invalid(name, `must be a list of ${field.minItems} to ${field.maxItems} entries`);
      }
      const allowed = new RegExp(field.items.pattern);
      if (value.some((item) => typeof item !== 'string' || !allowed.test(item))) {
        invalid(name, 'each entry must be text with the allowed characters');
      }
    } else if (!value || typeof value !== 'object' || Array.isArray(value)) {
      invalid(name, 'must be an object');
    }
  }
  return input;
}

// ---------------------------------------------------------------------------------------------------------------
// Operations and workflows

/**
 * What an operation can reach. `store` is the job store; a workflow with its own saved records opens its store from
 * `store.directory` (see `scheduleStoreFor`), so every workflow's records live in the one data directory.
 */
export type OperationContext = {
  store: JobStore;
  actor: Actor;
  /** Authority of the local caller, supplied by the server and never taken from operation input. */
  owner?: boolean;
  now: () => string;
  today: () => string;
};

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
  /** True when repeating the same call changes nothing more: every read, and every write keyed by requestId. */
  idempotent: boolean;
  /** True when the write can remove saved data from the latest revision (earlier revisions keep it). */
  destructive: boolean;
  /** What a missing baseRevision asks the caller to read first, such as "job" or "schedule". */
  subject: string;
  /** Where a person does the same thing in the app. */
  app: string;
  /** App HTTP routes that make the same change, besides `POST /api/operations/<name>`. They share its rules; they do not run this entry. */
  appRoutes: string[];
  input: InputSchema;
  run: (context: OperationContext, input: Record<string, unknown>) => unknown;
};

/** One workflow's part of the catalog. `operations.ts` lists every workflow; nothing else registers operations. */
export type Workflow = {
  name: string;
  operations: readonly OperationDefinition[];
  /**
   * HTTP status of this workflow's own refusal codes, for its own operations. Codes not listed here or in
   * `frameworkRefusals` get `defaultRefusalStatus`.
   */
  refusals: Record<string, number>;
  /** Status of a refusal code neither table lists. 400 when left out; Draws uses 422 for its rule refusals. */
  defaultRefusalStatus?: number;
};

/** The request hash behind idempotent retries: the operation, its input without requestId, and the actor. */
export function requestHash(operation: string, input: Record<string, unknown>, actor: Actor) {
  const { requestId: _ignored, ...rest } = input;
  return createHash('sha256').update(canonicalJson({ operation, input: rest, actor })).digest('hex');
}

export function readJobOrThrow(store: JobStore, jobId: string) {
  const job = store.readJob(jobId);
  if (!job) throw new OperationFailure('unknown_job', `No job has the ID ${jobId}.`);
  return job;
}

export function historyView(entry: Pick<HistoryEntry, 'revision' | 'opId' | 'actor' | 'operation' | 'at'> | null) {
  if (!entry) return null;
  return { revision: entry.revision, requestId: entry.opId, actor: entry.actor ?? null, operation: entry.operation ?? null, at: entry.at ?? null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The actor shape every route records: `{ kind: 'person' | 'agent', label?: text up to 120 characters }`, nothing else. */
export function validActor(value: unknown): Actor | null {
  if (!isRecord(value)) return null;
  if (value.kind !== 'person' && value.kind !== 'agent') return null;
  if (Object.keys(value).some((key) => key !== 'kind' && key !== 'label')) return null;
  if (value.label === undefined) return { kind: value.kind };
  if (typeof value.label !== 'string' || value.label.length > 120) return null;
  return value.label.trim() === '' ? { kind: value.kind } : { kind: value.kind, label: value.label };
}

/** Shared catalog metadata view for any list of catalog operations (local or hosted). */
export function formatCatalogView(operations: readonly OperationDefinition[]) {
  return operations.map((operation) => ({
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

/** Resolve the HTTP status code for a catalog answer from a workflow list plus framework refusals. */
export function workflowHttpStatus(
  workflows: readonly Workflow[],
  workflowByOperation: ReadonlyMap<string, Workflow>,
  answer: OperationAnswer,
  extraRefusals?: Record<string, number>,
): number {
  if (answer.ok) return 200;
  const { code } = answer.error;
  if (extraRefusals && Object.hasOwn(extraRefusals, code)) return extraRefusals[code]!;
  const workflow = workflowByOperation.get(answer.operation);
  if (workflow && Object.hasOwn(workflow.refusals, code)) return workflow.refusals[code]!;
  if (Object.hasOwn(frameworkRefusals, code)) return frameworkRefusals[code]!;
  if (workflow) return workflow.defaultRefusalStatus ?? 400;
  for (const each of workflows) if (Object.hasOwn(each.refusals, code)) return each.refusals[code]!;
  return 400;
}

/** Execute one validated catalog operation with shared actor, input, and error handling. */
export function executeOperation(
  definition: OperationDefinition,
  store: JobStore,
  rawInput: unknown,
  actor: Actor,
  options: { now?: () => string; today?: () => string; owner?: boolean } = {},
): OperationAnswer {
  const checkedActor = validActor(actor);
  if (!checkedActor) {
    return {
      ok: false,
      operation: definition.name,
      error: { code: 'invalid_input', message: 'actor must be { "kind": "person" | "agent", "label"?: string }.', details: { field: 'actor' } },
    };
  }
  const now = options.now ?? (() => new Date().toISOString());
  const today = options.today ?? (() => now().slice(0, 10));
  const owner = options.owner ?? true;
  try {
    const input = validateInput(definition, rawInput ?? {});
    return { ok: true, operation: definition.name, result: definition.run({ store, actor: checkedActor, now, today, owner }, input) };
  } catch (error) {
    if (error instanceof OperationFailure) {
      const refusal: OperationRefusal = { code: error.code, message: error.message };
      if (error.details) refusal.details = error.details;
      return { ok: false, operation: definition.name, error: refusal };
    }
    if (error instanceof Error && error.message === 'store_damaged') {
      return { ok: false, operation: definition.name, error: { code: 'store_damaged', message: 'The local store could not be read. It was not replaced.' } };
    }
    if (error instanceof Error && error.message === 'invalid_id') {
      return { ok: false, operation: definition.name, error: { code: 'invalid_input', message: 'An ID has characters IDs do not allow.' } };
    }
    throw error;
  }
}
