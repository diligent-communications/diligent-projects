import type { EstimateItem } from '../src/estimate/model.ts';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import { drawsStoreFor } from './draws-store.ts';
import {
  checkAcceptedOwnerItemsForRecord,
  checkEstimateGroupingForRecord,
  checkEstimateLockForRecord,
  estimateLockState,
  requireEstimateUnlockedForRecord,
} from './estimate-lock-core.ts';
import type { JobStore } from './job-store.ts';

export { estimateLockState };

export function requireEstimateUnlocked(store: JobStore, jobId: string, grouping?: Pick<EstimateItem, 'itemId' | 'name'>) {
  requireEstimateUnlockedForRecord(drawsStoreFor(store).read(jobId), grouping);
}

/** Names can change while locked. Structure, pricing inputs and proposal content are protected. */
export function checkEstimateLock(store: JobStore, before: JobSnapshot, after: JobSnapshot) {
  checkEstimateLockForRecord(drawsStoreFor(store).read(before.jobId), before, after);
}

/** App sync and catalog writes use the same saved Draw identities, including reopened issues. */
export function checkEstimateGrouping(store: JobStore, before: JobSnapshot, after: JobSnapshot) {
  checkEstimateGroupingForRecord(drawsStoreFor(store).read(before.jobId), before, after);
}

/** Unlocking accepted pricing does not open the owner-item adjustment path. */
export function checkAcceptedOwnerItems(store: JobStore, before: JobSnapshot, after: JobSnapshot) {
  checkAcceptedOwnerItemsForRecord(drawsStoreFor(store).read(before.jobId), before, after);
}
