/**
 * Hosted Cloudflare catalog runner.
 *
 * Runs enabled operations through the exact shared catalog workflows (`server/job-workflow.ts`,
 * `server/estimate-workflow.ts`, `server/draws-read.ts`, `server/schedule-workflow.ts`, `server/theme-workflow.ts`)
 * using small concrete runtime ports for the hosted Durable Object + R2 environment and a narrow
 * operation allowlist. Operations outside the allowlist fail closed with HTTP 501 (`operation_not_hosted_yet`).
 */
import type { Actor, JobSnapshot, SubmitResult } from '../src/jobs/revision.ts';
import {
  OperationFailure,
  executeOperation,
  formatCatalogView,
  workflowHttpStatus,
  type OperationAnswer,
  type OperationDefinition,
  type Workflow,
} from '../server/catalog.ts';
import { createDrawsGetBookOperation, createEstimateLockStatusOperation } from '../server/draws-read.ts';
import { badSnapshot } from '../server/estimate-core.ts';
import { createEstimateWorkflow } from '../server/estimate-workflow.ts';
import type { JobStore } from '../server/job-store-types.ts';
import { createJobWorkflow } from '../server/job-workflow.ts';
import type {
  DatedScheduleReadPort,
  DrawsReadPort,
  PreviewSettingsPort,
  ScheduleStorePort,
  StoredDocumentVerifyPort,
  ThemeStorePort,
} from '../server/runtime-ports.ts';
import { readDatedScheduleFromPort } from '../server/schedule-read.ts';
import { createScheduleWorkflow } from '../server/schedule-workflow.ts';
import { createThemeWorkflow } from '../server/theme-workflow.ts';
import type { HostedWorkspaceStore } from './workspace-store.ts';

/** Narrow hosted operation allowlist. Unlisted operations fail closed with 501 `operation_not_hosted_yet`. */
export const HOSTED_OPERATION_ALLOWLIST: ReadonlySet<string> = new Set([
  'job.list',
  'template.read',
  'job.create',
  'job.read',
  'revision.read',
  'job.update_details',
  'estimate.start',
  'estimate.read',
  'estimate.import',
  'estimate.set_quantity',
  'estimate.set_manual_cost',
  'estimate.reconnect',
  'estimate.set_default_markup',
  'estimate.set_tax_rate',
  'estimate.set_taxable',
  'estimate.put_category',
  'estimate.move_category',
  'estimate.remove_category',
  'estimate.put_item',
  'estimate.move_item',
  'estimate.remove_item',
  'estimate.put_line',
  'estimate.move_line',
  'estimate.remove_line',
  'estimate.rename_category',
  'estimate.rename_item',
  'estimate.rename_line',
  'proposal.put_row',
  'proposal.remove_row',
  'proposal.set_overview',
  'proposal.set_schedule_template',
  'proposal.set_plans',
  'preview.read',
  'estimate.lock_status',
  'draws.get_book',
  'schedule.templates',
  'schedule.read',
  'schedule.calendar',
  'schedule.start',
  'schedule.anchor.set',
  'schedule.task.start',
  'schedule.task.duration',
  'schedule.task.finish',
  'schedule.task.link',
  'schedule.task.mode',
  'schedule.task.confirmation',
  'schedule.task.assign',
  'schedule.task.completion',
  'schedule.task.rename',
  'schedule.task.add',
  'schedule.task.remove',
  'schedule.save',
  'theme.list',
  'theme.choose',
]);

export type HostedRuntimePorts = {
  drawsFor: (store: JobStore) => DrawsReadPort;
  schedulesFor: (store: JobStore) => ScheduleStorePort;
  readBillingSettings: PreviewSettingsPort;
  readDatedSchedule: DatedScheduleReadPort;
  verifyStoredDocument: StoredDocumentVerifyPort;
  themeStoreFor: (store: JobStore) => ThemeStorePort;
};

const emptyDrawsPort: DrawsReadPort = {
  read: () => null,
  jobIds: () => [],
};

function hostedScheduleStore(store: JobStore): ScheduleStorePort {
  return (store as HostedWorkspaceStore).schedules;
}

function hostedThemeStore(store: JobStore): ThemeStorePort {
  const workspace = store as HostedWorkspaceStore;
  const unsupported = (): never => {
    throw new OperationFailure('operation_not_hosted_yet', 'Custom theme management is not enabled in the hosted workspace yet.');
  };
  return {
    list: () => workspace.listAppearance(),
    get: unsupported,
    save: unsupported,
    remove: unsupported,
    choose: (write) => workspace.chooseAppearance(write),
  };
}

export const defaultHostedPorts: HostedRuntimePorts = {
  drawsFor: () => emptyDrawsPort,
  schedulesFor: hostedScheduleStore,
  readBillingSettings: () => undefined,
  readDatedSchedule: (store, jobId, damagedMessage) => readDatedScheduleFromPort(hostedScheduleStore(store), jobId, damagedMessage),
  verifyStoredDocument(store, jobId, document) {
    const workspace = store as HostedWorkspaceStore;
    const stored = workspace.readDocumentRecord(jobId, document.id);
    if (!stored || stored.document.byteLength !== document.byteLength || stored.document.sha256 !== document.sha256) {
      badSnapshot(`document ${document.id} must match a file already stored on the hosted API`);
    }
    if (stored.document.name !== document.name || stored.document.mediaType !== document.mediaType) {
      badSnapshot(`document ${document.id} name and mediaType must match the stored file`);
    }
  },
  themeStoreFor: hostedThemeStore,
};

const hostedRefusalOverrides: Record<string, number> = {
  operation_not_hosted_yet: 501,
};

/**
 * Assemble the hosted catalog from the shared workflows over concrete runtime ports.
 * Accepts optional port overrides so tests can exercise locked/accepted/signed Draw books and schedules
 * through the exact same hosted catalog path.
 */
export function createHostedCatalog(portOverrides?: Partial<HostedRuntimePorts>) {
  const schedulesFor = portOverrides?.schedulesFor ?? defaultHostedPorts.schedulesFor;
  const ports: HostedRuntimePorts = {
    ...defaultHostedPorts,
    ...portOverrides,
    schedulesFor,
    readDatedSchedule: portOverrides?.readDatedSchedule
      ?? ((store, jobId, damagedMessage) => readDatedScheduleFromPort(schedulesFor(store), jobId, damagedMessage)),
  };

  const jobWorkflow = createJobWorkflow({ drawsFor: ports.drawsFor });
  const estimate = createEstimateWorkflow({
    drawsFor: ports.drawsFor,
    readBillingSettings: ports.readBillingSettings,
    readDatedSchedule: ports.readDatedSchedule,
    verifyStoredDocument: ports.verifyStoredDocument,
  });
  const drawsReadWorkflow: Workflow = {
    name: 'draws',
    refusals: { estimate_not_accepted: 409, packet_digest_mismatch: 422 },
    defaultRefusalStatus: 422,
    operations: [
      createEstimateLockStatusOperation({ drawsFor: ports.drawsFor }),
      createDrawsGetBookOperation({ drawsFor: ports.drawsFor, readInvoices: () => ({}) }),
    ],
  };
  const scheduleWorkflow = createScheduleWorkflow({ scheduleStoreFor: ports.schedulesFor });
  const themeWorkflow = createThemeWorkflow({ themeStoreFor: ports.themeStoreFor });

  const workflows: readonly Workflow[] = [jobWorkflow, estimate.workflow, drawsReadWorkflow, scheduleWorkflow, themeWorkflow];
  const allOperations: readonly OperationDefinition[] = workflows.flatMap((workflow) => workflow.operations);
  const hostedOperations: readonly OperationDefinition[] = allOperations.filter((op) => HOSTED_OPERATION_ALLOWLIST.has(op.name));
  const workflowByOperation = new Map<string, Workflow>(
    workflows.flatMap((workflow) => workflow.operations.map((op) => [op.name, workflow] as const)),
  );

  function httpStatus(answer: OperationAnswer): number {
    return workflowHttpStatus(workflows, workflowByOperation, answer, hostedRefusalOverrides);
  }

  function runOperation(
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
          message: `Operation ${name} is not enabled in the hosted workspace yet.`,
        },
      };
    }
    return executeOperation(definition, store, rawInput, actor, { now, today: () => now().slice(0, 10), owner: true });
  }

  function checkAppCreate(store: HostedWorkspaceStore, jobId: string, value: unknown): JobSnapshot {
    return estimate.checkAppCreate(store, jobId, value);
  }

  function saveAppSnapshot(
    store: HostedWorkspaceStore,
    jobId: string,
    request: { opId: string; baseRevision: number; snapshot: unknown },
    actor: Actor,
    now: () => string = () => new Date().toISOString(),
  ): SubmitResult {
    return estimate.saveAppSnapshot(store, jobId, request, actor, now);
  }

  return {
    operations: hostedOperations,
    catalogView: () => formatCatalogView(hostedOperations),
    httpStatus,
    runOperation,
    checkAppCreate,
    saveAppSnapshot,
    checkSnapshotTransition: estimate.checkSnapshotTransition,
  };
}

const defaultHostedCatalog = createHostedCatalog();

export const hostedOperations = defaultHostedCatalog.operations;
export const hostedCatalogView = defaultHostedCatalog.catalogView;
export const hostedHttpStatus = defaultHostedCatalog.httpStatus;
export const runHostedOperation = defaultHostedCatalog.runOperation;
export const checkHostedAppCreate = defaultHostedCatalog.checkAppCreate;
export const saveHostedAppSnapshot = defaultHostedCatalog.saveAppSnapshot;
export const checkHostedSnapshotTransition = defaultHostedCatalog.checkSnapshotTransition;
