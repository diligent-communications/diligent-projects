/**
 * Local Node adapter for the shared Schedule workflow (`server/schedule-workflow.ts`).
 *
 * Schedules keep their own revision sequence in `schedules.json`, beside the job store in the same data directory.
 */
import type { JobStore } from './job-store.ts';
import { createScheduleStore, type ScheduleStore } from './schedule-store.ts';
import { checkScheduleWrite, createScheduleWorkflow } from './schedule-workflow.ts';

export { checkScheduleWrite };

const schedulesByJobStore = new WeakMap<JobStore, ScheduleStore>();

/** The schedule store beside a job store, in the same data directory. Opened once per job store. */
export function scheduleStoreFor(store: JobStore): ScheduleStore {
  let found = schedulesByJobStore.get(store);
  if (!found) {
    found = createScheduleStore(store.directory);
    schedulesByJobStore.set(store, found);
  }
  return found;
}

export const scheduleWorkflow = createScheduleWorkflow({ scheduleStoreFor });
export const scheduleOperations = scheduleWorkflow.operations;
