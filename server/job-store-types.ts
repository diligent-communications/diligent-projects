import { createHash } from 'node:crypto';
import type {
  AcceptedAck,
  Actor,
  HistoryEntry,
  JobDocument,
  JobSnapshot,
  JobWarranty,
  ServerJob,
  SubmitResult,
  WriteMeta,
} from '../src/jobs/revision.ts';

export type StoredJob = {
  revision: number;
  snapshot: JobSnapshot;
  history: ServerJob['history'];
  createdBy?: Actor;
  createdAt?: string;
  /** Present only while the job is designated Warranty. */
  warranty?: JobWarranty;
};

/** The designation after a write: given the current one, return the next (null removes it), or throw to refuse. */
export type WarrantyChange = (current: JobWarranty | null) => JobWarranty | null;

/** A revisioned write. It is replayed when its op ID was already saved with the same content hash, and refused when its base revision is stale. */
export type ApplyRequest = { opId: string; baseRevision: number; contentHash: string; meta?: WriteMeta };

export type ApplyResult =
  | { status: 'accepted'; ack: AcceptedAck; snapshot: JobSnapshot | null; entry: HistoryEntry | null; replayed: boolean; warranty: JobWarranty | null }
  | { status: 'conflict'; serverRevision: number; prior: JobSnapshot }
  | { status: 'rejected'; reason: 'op_id_content_mismatch' | 'unknown_job' };

/** Verified bytes waiting in a temporary file. `discard` removes the file if it was not committed, and is safe to repeat. */
export type StagedDocument = { jobId: string; documentId: string; byteLength: number; sha256: string; discard: () => void };

export type JobStore = {
  directory: string;
  createJob: (jobId: string, snapshot: JobSnapshot, meta?: { actor: Actor; at: string }, warranty?: JobWarranty) => { created: boolean; revision: number; snapshot: JobSnapshot };
  readJob: (jobId: string) => StoredJob | null;
  listJobs: () => Array<Pick<JobSnapshot, 'jobId' | 'customerName' | 'siteLabel'> & { warranty?: JobWarranty }>;
  /** The saved snapshot of one revision, or null when that revision is unknown or was saved before revisions were kept. */
  readRevision: (jobId: string, revision: number) => { revision: number; snapshot: JobSnapshot; entry: HistoryEntry | null; createdBy?: Actor; warranty?: JobWarranty } | null;
  /**
   * Read, check and write one job in a single step. `next` runs only after the replay and base-revision checks pass,
   * and may throw to refuse the write; nothing is written then. `designate` changes the warranty designation in the
   * same step, under the same checks; without it the designation is kept.
   */
  apply: (jobId: string, request: ApplyRequest, next: (current: JobSnapshot) => JobSnapshot, designate?: WarrantyChange) => ApplyResult;
  /** A whole-snapshot write. `prepare` can upgrade the copy after replay and revision checks or throw to refuse it. */
  submit: (
    jobId: string,
    request: { opId: string; baseRevision: number; snapshot: JobSnapshot },
    meta?: WriteMeta,
    prepare?: (current: JobSnapshot) => JobSnapshot,
  ) => SubmitResult;
  /** The saved snapshots of a job's revisions, newest first, from one read. Revisions saved before snapshots were kept are left out. */
  readSnapshots: (jobId: string) => Array<{ revision: number; snapshot: JobSnapshot }>;
  /**
   * Write a document's bytes to a temporary file and confirm they read back with the same length and SHA-256. Runs
   * outside any read-and-write step. Nothing is stored under the document ID until `commitDocument`.
   */
  stageDocument: (jobId: string, documentId: string, bytes: Buffer, sha256: string) => StagedDocument;
  /** Move staged bytes into place under their document ID with one rename, then save the record beside them. */
  commitDocument: (jobId: string, document: JobDocument, staged: StagedDocument) => JobDocument;
  /** stageDocument then commitDocument, with a discard attempt for unpublished bytes. */
  putDocument: (jobId: string, document: JobDocument, bytes: Buffer) => JobDocument;
  readDocument: (jobId: string, documentId: string) => { document: JobDocument; bytes: Buffer } | null;
};

export function isStorageId(value: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(value);
}

/** A document ID leaves room for its `<id>.json` record beside the bytes, which is a storage ID too. */
export const maxDocumentIdLength = 76;

export function isDocumentId(value: string) {
  return value.length <= maxDocumentIdLength && isStorageId(value);
}

export function hashBytes(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}
