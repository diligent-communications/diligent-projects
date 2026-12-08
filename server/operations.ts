/**
 * The shared operation catalog: every shipped Projects operation, and the one place each runs.
 * `POST /api/operations/<name>`, the `projects` CLI and the MCP server all call `runOperation`, so validation,
 * revision checks, idempotent retries and actor history are the same whichever way a request arrives.
 *
 * Each workflow (Estimate, Schedule, Draws, Billing) owns a module that builds its operations on `catalog.ts` and exports one `Workflow`. Adding a
 * workflow means adding it to `workflows` below; nothing else registers operations.
 */
import type { Actor } from '../src/jobs/revision.ts';
import { localToday } from '../src/schedule/model.ts';
import {
  OperationFailure,
  executeOperation,
  formatCatalogView,
  validActor,
  validateInput,
  workflowHttpStatus,
  type OperationAnswer,
  type OperationDefinition,
  type OperationRefusal,
  type Workflow,
} from './catalog.ts';
import type { ContractConverterService } from './contract-converter.ts';
import { estimateWorkflow } from './estimate-operations.ts';
import { jobWorkflow } from './job-operations.ts';
import type { JobStore } from './job-store.ts';
import { scheduleWorkflow } from './schedule-operations.ts';
import { drawsWorkflow } from './draws-operations.ts';
import { historyTransferWorkflow } from './history-transfer-operations.ts';
import { billingWorkflow } from './billing-operations.ts';
import { contractWorkflow } from './contract-operations.ts';
import { documentsWorkflow } from './documents-operations.ts';
import { deviceEditsWorkflow } from './device-edits-operations.ts';
import { paperWorkflow, runPaperContractAsync } from './paper-operations.ts';
import { themeWorkflow } from './theme-operations.ts';
import { backupWorkflow } from './backup-operations.ts';

export * from './catalog.ts';
export {
  appSyncOperation,
  checkAppCreate,
  checkSnapshotTransition,
  decodeDocumentBase64,
  defaultDocumentId,
  estimateOperations,
  saveAppSnapshot,
  snapshotProblem,
  storeDocument,
  templates,
  verifiedDocument,
} from './estimate-operations.ts';
export { scheduleOperations, scheduleStoreFor } from './schedule-operations.ts';
export { drawsOperations, drawsStoreFor } from './draws-operations.ts';
export { billingOperations, billingStoreFor } from './billing-operations.ts';
export { catchUpDrawInvoices } from './draw-invoices.ts';

/** Every workflow, in catalog order. The registration point for a new workflow. */
export const workflows: readonly Workflow[] = [jobWorkflow, estimateWorkflow, scheduleWorkflow, drawsWorkflow, historyTransferWorkflow, billingWorkflow, contractWorkflow, deviceEditsWorkflow, documentsWorkflow, themeWorkflow, paperWorkflow, backupWorkflow];

export const operations: readonly OperationDefinition[] = workflows.flatMap((workflow) => workflow.operations);

const workflowByOperation = new Map<string, Workflow>(workflows.flatMap((workflow) => workflow.operations.map((operation) => [operation.name, workflow] as const)));

/**
 * HTTP status for each refusal: the answering operation's workflow table first, then the framework table, then that
 * workflow's default (400 unless it says otherwise). A code means the same thing within a workflow, so two workflows
 * may answer the same code with different statuses. The CLI and MCP server report the same code without a status.
 */
export function httpStatus(answer: OperationAnswer): number {
  return workflowHttpStatus(workflows, workflowByOperation, answer);
}

export function findOperation(name: string): OperationDefinition | undefined {
  return operations.find((operation) => operation.name === name || operation.tool === name);
}

/** The catalog without its handlers: what `GET /api/operations`, `projects catalog` and the parity doc describe. */
export function catalogView() {
  return formatCatalogView(operations);
}

/** Run one catalog operation. Every way in (HTTP, CLI, MCP) ends here. */
export function runOperation(
  store: JobStore,
  name: string,
  rawInput: unknown,
  actor: Actor,
  now: () => string = () => new Date().toISOString(),
  today: () => string = () => localToday(),
  owner = true,
): OperationAnswer {
  const definition = findOperation(name);
  if (!definition) {
    return { ok: false, operation: name, error: { code: 'unknown_operation', message: `There is no operation named ${name}. Run "projects help" to list them.` } };
  }
  return executeOperation(definition, store, rawInput, actor, { now, today, owner });
}

export type RunOperationAsyncOptions = {
  now?: () => string;
  today?: () => string;
  owner?: boolean;
  contractConverter?: ContractConverterService;
};

/**
 * Run one catalog operation with optional async server dependencies (such as the registered internal
 * original-template contract converter for `paper.contract`). Operations without an async path execute
 * identically through synchronous `executeOperation`.
 */
export async function runOperationAsync(
  store: JobStore,
  name: string,
  rawInput: unknown,
  actor: Actor,
  options: RunOperationAsyncOptions = {},
): Promise<OperationAnswer> {
  const definition = findOperation(name);
  if (!definition) {
    return { ok: false, operation: name, error: { code: 'unknown_operation', message: `There is no operation named ${name}. Run "projects help" to list them.` } };
  }
  const now = options.now ?? (() => new Date().toISOString());
  const today = options.today ?? (() => localToday());
  const owner = options.owner ?? true;
  if (definition.name !== 'paper.contract' || !options.contractConverter) {
    return executeOperation(definition, store, rawInput, actor, { now, today, owner });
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
    const result = await runPaperContractAsync({ store, actor: checkedActor, now, today, owner }, input, options.contractConverter);
    return { ok: true, operation: definition.name, result };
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
