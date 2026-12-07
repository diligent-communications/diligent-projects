import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { maxDocumentBytes } from '../src/jobs/limits.ts';
import {
  canonicalJson,
  createServerJob,
  submitSnapshot,
  warrantyAt,
  type AcceptedAck,
  type Actor,
  type HistoryEntry,
  type JobDocument,
  type JobSnapshot,
  type JobWarranty,
  type ServerJob,
  type SubmitResult,
  type WriteMeta,
} from '../src/jobs/revision.ts';
import {
  attachmentFolder, attachmentRoles, checkDestinationOwners, createStage, isPlainFile, type AttachmentStage,
} from './attachment-stage.ts';
import { stageJobsDatabase } from './jobs-stage.ts';
import { renameStoreFile } from './rename-store-file.ts';

type Database = { jobs: Record<string, ServerJob> };
export const jobBackupFiles = { record: 'jobs.json', files: /^documents\/[^/]+\/[^/]+$/ };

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

/** Verified bytes waiting in a temporary file. `discard` removes the file if it was not committed, and is safe to repeat. */
export type StagedDocument = { jobId: string; documentId: string; byteLength: number; sha256: string; discard: () => void };

export function isStorageId(value: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(value);
}

/** A document ID leaves room for its `<id>.json` record beside the bytes, which is a storage ID too. */
export const maxDocumentIdLength = 76;

export function isDocumentId(value: string) {
  return value.length <= maxDocumentIdLength && isStorageId(value);
}

/** Own entries only: an ID such as `constructor` or `toString` must not find a value on the object prototype. */
function own<T>(entries: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(entries, key) ? entries[key] : undefined;
}

export function confinedPath(root: string, parts: string[]) {
  if (parts.length === 0 || parts.some((part) => !isStorageId(part))) throw new Error('invalid_id');
  const base = resolve(root);
  const target = resolve(base, ...parts);
  const rel = relative(base, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error('invalid_id');
  return target;
}

export function hashBytes(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function requireId(value: string) {
  if (!isStorageId(value)) throw new Error('invalid_id');
}

function revisionSnapshot(job: ServerJob, revision: number): JobSnapshot | null {
  return job.snapshots?.[revision] ?? (revision === job.revision ? job.snapshot : null);
}

/** Retire a committed attempt's intent now if possible. The saved result stands; a failure leaves it for the listener. */
function settleQuietly(stage: AttachmentStage) {
  try {
    stage.settle();
  } catch {
    // Kept under its intent.
  }
}

export function createJobStore(directory: string): JobStore {
  mkdirSync(directory, { recursive: true });
  const databasePath = join(directory, jobBackupFiles.record);

  function read(): Database {
    if (!existsSync(databasePath)) return { jobs: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(databasePath, 'utf8'));
    } catch {
      throw new Error('store_damaged');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('store_damaged');
    const jobs = (parsed as { jobs?: unknown }).jobs;
    if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) throw new Error('store_damaged');
    return { jobs: jobs as Database['jobs'] };
  }

  function write(database: Database) {
    // This save's own stage, owned by a record (see jobs-stage): never an earlier or unrecognized temp file.
    const stage = stageJobsDatabase(directory, `${JSON.stringify(database)}\n`);
    try {
      renameStoreFile(stage.path, databasePath);
    } catch (error) {
      // The shared bounded retry gives up with a sharing-class error only after its last attempt. That error is marked
      // `jobSaveHeld` and rethrown unchanged, so every caller still sees it; a caller that can answer with a retryable
      // refusal may. The previous jobs.json is still in place. This save's stage is removed now if Windows allows it;
      // otherwise it stays with its record for the listener's startup and idle passes.
      stage.release();
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') Object.defineProperty(error, 'jobSaveHeld', { value: true });
      throw error;
    }
    stage.published();
  }

  /** Only this store can publish a file it staged. */
  const stagedFiles = new WeakMap<StagedDocument, { stage: AttachmentStage; folder: string; attempted: () => void }>();

  function stageDocument(jobId: string, documentId: string, bytes: Buffer, sha256: string): StagedDocument {
    requireId(jobId);
    if (!isDocumentId(documentId)) throw new Error('invalid_id');
    if (bytes.length > maxDocumentBytes) throw new Error('document_too_large');
    const folder = attachmentFolder(directory, jobId, true)!;
    // A leading dot is not a storage ID, so a stage never shares a name with a document.
    const stage = createStage(directory, folder, jobId, documentId, bytes, sha256);
    // Once a commit has been attempted, its error is the one the caller sees. A stage that cannot be removed then
    // stays under its intent for the listener to retry.
    let attempted = false;
    let retired = false;
    const staged: StagedDocument = {
      jobId,
      documentId,
      byteLength: bytes.length,
      sha256,
      discard: () => {
        stagedFiles.delete(staged);
        if (retired) return;
        try {
          retired = stage.settle() === 'retired';
        } catch (error) {
          if (!attempted) throw error;
        }
      },
    };
    stagedFiles.set(staged, { stage, folder, attempted: () => { attempted = true; } });
    return staged;
  }

  function commitDocument(jobId: string, document: JobDocument, staged: StagedDocument): JobDocument {
    const file = stagedFiles.get(staged);
    if (!file || staged.jobId !== jobId || staged.documentId !== document.id) throw new Error('document_not_staged');
    // One commit per stage. Whatever happens next, a failed discard cannot replace this commit's own error.
    stagedFiles.delete(staged);
    file.attempted();
    const { stage, folder } = file;
    const bytesPath = join(folder, document.id);
    const metaName = `${document.id}.json`;
    requireId(metaName);
    const metaPath = join(folder, metaName);
    const stored: JobDocument = { ...document, byteLength: staged.byteLength, sha256: staged.sha256 };
    const writeMeta = () => stage.publishRecord(metaPath, `${JSON.stringify(stored)}\n`);
    // The folder was checked when staged; a link put in its place since then is refused before anything is read.
    if (attachmentFolder(directory, jobId) !== folder) throw new Error('document_id_exists');
    // Either name held by a link or a folder is refused: nothing is read through it, and no rename replaces it.
    const bytesFound = lstatSync(bytesPath, { throwIfNoEntry: false });
    const metaFound = lstatSync(metaPath, { throwIfNoEntry: false });
    if ((bytesFound && !bytesFound.isFile()) || (metaFound && !metaFound.isFile())) throw new Error('document_id_exists');
    let metadata: string | undefined;
    if (metaFound) {
      try {
        metadata = readFileSync(metaPath, 'utf8');
      } catch (error) {
        // A failed read can hide the name and media type of an already-owned ID.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    // A document ID names one file forever. Earlier revisions may still list it after it is removed from the job,
    // so stored bytes are never replaced: the same bytes are accepted as a repeat, different bytes are refused.
    if (bytesFound || metadata !== undefined) {
      let existing: Buffer | null = null;
      try {
        existing = bytesFound ? readFileSync(bytesPath) : null;
      } catch {
        existing = null;
      }
      if (!existing || existing.length !== staged.byteLength || hashBytes(existing) !== staged.sha256) throw new Error('document_id_exists');
      // The bytes match. Before using the record path, refuse when another attempt's published bytes may be there.
      const published = checkDestinationOwners(directory, folder, jobId, document.id, stage);
      if (metadata !== undefined) {
        let kept: JobDocument;
        try {
          kept = JSON.parse(metadata) as JobDocument;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          // This path can also hold the payload of an attachment whose ID ends in ".json".
          // Only an absent sidecar can be repaired without replacing an existing file.
          throw new Error('document_id_exists');
        }
        // The same ID also keeps its name and media type, so the job, document.read and the app's download never disagree.
        // A record of other bytes is not this document's record, even when its ID and name match. Nor is a record path
        // that is itself another saved document's bytes, shown by that document's own verified record.
        if (!kept || kept.id !== document.id || kept.name !== document.name || kept.mediaType !== document.mediaType
          || kept.byteLength !== staged.byteLength || kept.sha256 !== staged.sha256
          || !attachmentRoles(directory, folder, jobId).recordOf(document.id)) {
          throw new Error('document_id_exists');
        }
        settleQuietly(stage);
        return kept;
      }
      // Bytes without a record are repaired only when an intent of this same document shows they are its own
      // publication. Without that evidence they may be another document's record (this ID ending in `.json`), or an
      // older interrupted write; they stay as they are.
      if (!published) throw new Error('document_id_exists');
      writeMeta();
      settleQuietly(stage);
      return stored;
    }
    // The bytes were verified when staged; one rename puts them in place whole, or not at all.
    stage.publish(bytesPath);
    writeMeta();
    settleQuietly(stage);
    return stored;
  }

  function apply(jobId: string, request: ApplyRequest, next: (current: JobSnapshot) => JobSnapshot, designate?: WarrantyChange): ApplyResult {
    requireId(jobId);
    if (!isStorageId(request.opId)) throw new Error('invalid_id');
    const database = read();
    const existing = own(database.jobs, jobId);
    if (!existing) return { status: 'rejected', reason: 'unknown_job' };
    const saved = own(existing.operations, request.opId);
    if (saved) {
      if (saved.contentHash !== request.contentHash) return { status: 'rejected', reason: 'op_id_content_mismatch' };
      const entry = existing.history.find((item) => item.opId === request.opId) ?? null;
      return {
        status: 'accepted', ack: saved.ack, snapshot: revisionSnapshot(existing, saved.ack.revision), entry, replayed: true,
        warranty: warrantyAt(existing, saved.ack.revision),
      };
    }
    if (existing.revision !== request.baseRevision) {
      return { status: 'conflict', serverRevision: existing.revision, prior: existing.snapshot };
    }
    const snapshot = next(structuredClone(existing.snapshot));
    const warranty = designate?.(warrantyAt(existing));
    const submitted = submitSnapshot(existing, { opId: request.opId, baseRevision: request.baseRevision, snapshot }, request.contentHash, request.meta);
    // The replay and revision checks above ran on this same read, so anything but an accepted write is refused unwritten.
    if (submitted.result.status !== 'accepted') throw new Error('store_write_refused');
    const job = warranty === undefined ? submitted.job
      : { ...submitted.job, warrantyChanges: { ...submitted.job.warrantyChanges, [submitted.job.revision]: warranty } };
    database.jobs[jobId] = job;
    write(database);
    const entry = job.history[job.history.length - 1] ?? null;
    return { status: 'accepted', ack: submitted.result, snapshot: job.snapshot, entry, replayed: false, warranty: warrantyAt(job) };
  }

  return {
    directory,
    createJob(jobId, snapshot, meta, warranty) {
      requireId(jobId);
      const database = read();
      const existing = own(database.jobs, jobId);
      if (existing) return { created: false, revision: existing.revision, snapshot: existing.snapshot };
      const stored = structuredClone(snapshot);
      stored.jobId = jobId;
      database.jobs[jobId] = createServerJob(stored, meta, warranty);
      write(database);
      return { created: true, revision: 1, snapshot: stored };
    },
    readJob(jobId) {
      requireId(jobId);
      const existing = own(read().jobs, jobId);
      if (!existing) return null;
      const job: StoredJob = { revision: existing.revision, snapshot: existing.snapshot, history: existing.history };
      if (existing.createdBy) job.createdBy = existing.createdBy;
      if (existing.createdAt) job.createdAt = existing.createdAt;
      const warranty = warrantyAt(existing);
      if (warranty) job.warranty = warranty;
      return job;
    },
    listJobs() {
      return Object.values(read().jobs).map((job) => {
        const { jobId, customerName, siteLabel } = job.snapshot;
        const warranty = warrantyAt(job);
        return { jobId, customerName, siteLabel, ...(warranty ? { warranty } : {}) };
      });
    },
    readRevision(jobId, revision) {
      requireId(jobId);
      const existing = own(read().jobs, jobId);
      if (!existing || !Number.isSafeInteger(revision) || revision < 1 || revision > existing.revision) return null;
      const snapshot = revisionSnapshot(existing, revision);
      if (!snapshot) return null;
      const entry = existing.history.find((item) => item.revision === revision) ?? null;
      const found: NonNullable<ReturnType<JobStore['readRevision']>> = { revision, snapshot, entry };
      if (revision === 1 && existing.createdBy) found.createdBy = existing.createdBy;
      const warranty = warrantyAt(existing, revision);
      if (warranty) found.warranty = warranty;
      return found;
    },
    apply,
    submit(jobId, request, meta, prepare) {
      // Keyed like a catalog write: the same op ID with any difference in snapshot, base revision or actor is refused.
      const contentHash = createHash('sha256')
        .update(canonicalJson({ snapshot: request.snapshot, baseRevision: request.baseRevision, actor: meta?.actor ?? null }))
        .digest('hex');
      const result = apply(jobId, { opId: request.opId, baseRevision: request.baseRevision, contentHash, meta },
        (current) => prepare ? prepare(current) : request.snapshot);
      if (result.status === 'rejected') return { status: 'rejected', reason: result.reason, opId: request.opId };
      if (result.status === 'conflict') {
        return {
          status: 'conflict',
          reason: 'stale_base_revision',
          granularity: 'whole-draft',
          productionChoice: false,
          opId: request.opId,
          baseRevision: request.baseRevision,
          serverRevision: result.serverRevision,
          prior: result.prior,
          attempted: request.snapshot,
        };
      }
      return result.ack;
    },
    readSnapshots(jobId) {
      requireId(jobId);
      const existing = own(read().jobs, jobId);
      if (!existing) return [];
      const found: Array<{ revision: number; snapshot: JobSnapshot }> = [];
      for (let revision = existing.revision; revision >= 1; revision -= 1) {
        const snapshot = revisionSnapshot(existing, revision);
        if (snapshot) found.push({ revision, snapshot });
      }
      return found;
    },
    stageDocument,
    commitDocument,
    putDocument(jobId, document, bytes) {
      const staged = stageDocument(jobId, document.id, bytes, hashBytes(bytes));
      try {
        return commitDocument(jobId, document, staged);
      } finally {
        staged.discard();
      }
    },
    readDocument(jobId, documentId) {
      requireId(jobId);
      if (!isDocumentId(documentId)) throw new Error('invalid_id');
      const metaName = `${documentId}.json`;
      requireId(metaName);
      try {
        // The same plain folders and plain files as a write: nothing is read through a link.
        const folder = attachmentFolder(directory, jobId);
        if (!folder || !isPlainFile(join(folder, metaName)) || !isPlainFile(join(folder, documentId))) return null;
        // Only this document's own record: not another document's bytes that happen to sit at its record path.
        const document = attachmentRoles(directory, folder, jobId).recordOf(documentId) as JobDocument | undefined;
        if (!document) return null;
        const bytes = readFileSync(join(folder, documentId));
        return { document, bytes };
      } catch (error) {
        if (error instanceof Error && error.message === 'invalid_id') throw error;
        return null;
      }
    },
  };
}
