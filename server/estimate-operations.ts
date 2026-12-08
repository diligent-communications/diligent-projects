/**
 * Local Node adapter for the shared Estimate workflow (`server/estimate-workflow.ts`).
 * Wires local disk stores (`drawsStoreFor`, `billingStoreFor`, `readDatedProposalSchedule`, and
 * local document byte verification) into the shared catalog operations and whole-snapshot app routes.
 */
import { billingStoreFor } from './billing-store.ts';
import { readDatedProposalSchedule } from './draws-operations.ts';
import { drawsStoreFor } from './draws-store.ts';
import {
  appSyncOperation,
  badSnapshot,
  decodeDocumentBase64,
  defaultDocumentId,
  snapshotProblem,
} from './estimate-core.ts';
import { createEstimateWorkflow, jobSaveRefusal, storeDocument, verifiedDocument } from './estimate-workflow.ts';
import { hashBytes } from './job-store.ts';

export { appSyncOperation, decodeDocumentBase64, defaultDocumentId, jobSaveRefusal, snapshotProblem, storeDocument, verifiedDocument };
export { templates } from '../src/estimate/templates.ts';

const localEstimate = createEstimateWorkflow({
  drawsFor: drawsStoreFor,
  readBillingSettings: (store) => billingStoreFor(store).read().settings,
  readDatedSchedule: readDatedProposalSchedule,
  verifyStoredDocument(store, jobId, document) {
    const stored = store.readDocument(jobId, document.id);
    if (!stored || stored.bytes.length !== document.byteLength || hashBytes(stored.bytes) !== document.sha256) {
      badSnapshot(`document ${document.id} must match a file already stored on the local API`);
    }
    if (stored.document.name !== document.name || stored.document.mediaType !== document.mediaType) {
      badSnapshot(`document ${document.id} name and mediaType must match the stored file`);
    }
  },
});

export const {
  workflow: estimateWorkflow,
  operations: estimateOperations,
  checkSnapshotTransition,
  checkAppCreate,
  saveAppSnapshot,
  resolvePreviewRead,
} = localEstimate;
