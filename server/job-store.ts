import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { maxDocumentBytes } from '../src/jobs/limits.ts';
import {
  canonicalJson,
  createServerJob,
  submitSnapshot,
  type AcceptedAck,
  type Actor,
  type HistoryEntry,
  type JobDocument,
  type JobSnapshot,
  type ServerJob,
  type SubmitResult,
  type WriteMeta,
} from '../src/jobs/revision.ts';
import { renameStoreFile } from './rename-store-file.ts';
import { attachmentPublication, parseDocumentMetadata, stageAttachmentBytes } from './attachment-stage.ts';

type Database = { jobs: Record<string, ServerJob> };
export const jobBackupFiles = { record: 'jobs.json', files: /^documents\/[^/]+\/[^/]+$/ };

export type StoredJob = {
  revision: number;
  snapshot: JobSnapshot;
  history: ServerJob['history'];
  createdBy?: Actor;
  createdAt?: string;
};

/** A revisioned write. It is replayed when its op ID was already saved with the same content hash, and refused when its base revision is stale. */
export type ApplyRequest = { opId: string; baseRevision: number; contentHash: string; meta?: WriteMeta };

export type ApplyResult =
  | { status: 'accepted'; ack: AcceptedAck; snapshot: JobSnapshot | null; entry: HistoryEntry | null; replayed: boolean }
  | { status: 'conflict'; serverRevision: number; prior: JobSnapshot }
  | { status: 'rejected'; reason: 'op_id_content_mismatch' | 'unknown_job' };

export type JobStore = {
  directory: string;
  createJob: (jobId: string, snapshot: JobSnapshot, meta?: { actor: Actor; at: string }) => { created: boolean; revision: number; snapshot: JobSnapshot };
  readJob: (jobId: string) => StoredJob | null;
  listJobs: () => Array<Pick<JobSnapshot, 'jobId' | 'customerName' | 'siteLabel'>>;
  /** The saved snapshot of one revision, or null when that revision is unknown or was saved before revisions were kept. */
  readRevision: (jobId: string, revision: number) => { revision: number; snapshot: JobSnapshot; entry: HistoryEntry | null; createdBy?: Actor } | null;
  /**
   * Read, check and write one job in a single step. `next` runs only after the replay and base-revision checks pass,
   * and may throw to refuse the write; nothing is written then.
   */
  apply: (jobId: string, request: ApplyRequest, next: (current: JobSnapshot) => JobSnapshot) => ApplyResult;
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

export function withStagedDocument<T>(staged: StagedDocument, work: () => T): T {
  let result: T;
  try {
    result = work();
  } catch (error) {
    try {
      staged.discard();
    } catch {
      // A failed cleanup must preserve the original refusal and leave custody for recovery.
    }
    throw error;
  }
  staged.discard();
  return result;
}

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

function unchangedDocumentFile(path: string, original: BigIntStats) {
  const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return now?.isFile() && now.dev === original.dev && now.ino === original.ino
    && now.birthtimeNs === original.birthtimeNs && now.size === original.size
    && now.mtimeNs === original.mtimeNs && now.ctimeNs === original.ctimeNs && now.nlink === original.nlink;
}

function requireId(value: string) {
  if (!isStorageId(value)) throw new Error('invalid_id');
}

function revisionSnapshot(job: ServerJob, revision: number): JobSnapshot | null {
  return job.snapshots?.[revision] ?? (revision === job.revision ? job.snapshot : null);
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
    const tempPath = `${databasePath}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(database)}\n`);
    renameStoreFile(tempPath, databasePath);
  }

  /** Only this store can publish a file it staged. */
  const stagedFiles = new WeakMap<StagedDocument, ReturnType<typeof stageAttachmentBytes>>();

  function stageDocument(jobId: string, documentId: string, bytes: Buffer, sha256: string): StagedDocument {
    requireId(jobId);
    if (!isDocumentId(documentId)) throw new Error('invalid_id');
    if (bytes.length > maxDocumentBytes) throw new Error('document_too_large');
    const file = stageAttachmentBytes(directory, jobId, documentId, bytes, sha256);
    const staged: StagedDocument = {
      jobId,
      documentId,
      byteLength: bytes.length,
      sha256,
      discard: file.discard,
    };
    stagedFiles.set(staged, file);
    return staged;
  }

  function commitDocument(jobId: string, document: JobDocument, staged: StagedDocument): JobDocument {
    const file = stagedFiles.get(staged);
    if (!file || staged.jobId !== jobId || staged.documentId !== document.id) throw new Error('document_not_staged');
    const bytesPath = confinedPath(directory, ['documents', jobId, document.id]);
    const metaName = `${document.id}.json`;
    requireId(metaName);
    const metaPath = confinedPath(directory, ['documents', jobId, metaName]);
    const documents = confinedPath(directory, ['documents']);
    const folder = confinedPath(directory, ['documents', jobId]);
    const documentsEntry = lstatSync(documents, { throwIfNoEntry: false });
    if (!documentsEntry) mkdirSync(documents);
    else if (!documentsEntry.isDirectory()) throw new Error('document_id_exists');
    const jobEntry = lstatSync(folder, { throwIfNoEntry: false });
    if (!jobEntry) mkdirSync(folder);
    else if (!jobEntry.isDirectory() || !readdirSync(documents).includes(jobId)) throw new Error('document_id_exists');

    // Only ENOENT means an available name. lstat also sees links and aliases that existsSync or an unsuccessful
    // read could confuse with absence. An occupied name must belong to this exact ID, including its casing.
    const bytesEntry = lstatSync(bytesPath, { bigint: true, throwIfNoEntry: false });
    const metaEntry = lstatSync(metaPath, { bigint: true, throwIfNoEntry: false });
    if (bytesEntry || metaEntry) {
      const names = readdirSync(folder);
      if ((bytesEntry && (!bytesEntry.isFile() || !names.includes(document.id)))
        || (metaEntry && (!metaEntry.isFile() || !names.includes(metaName)))) throw new Error('document_id_exists');
    }
    const stored: JobDocument = { ...document, byteLength: staged.byteLength, sha256: staged.sha256 };
    const writeMeta = () => {
      const metaTemp = join(folder, `.meta-${randomUUID()}`);
      writeFileSync(metaTemp, `${JSON.stringify(stored)}\n`);
      renameSync(metaTemp, metaPath);
    };
    // If an occupied metadata path cannot be read, the caller must not repair it.
    const metadata = metaEntry ? readFileSync(metaPath, 'utf8') : undefined;
    // A document ID names one file forever. Earlier revisions may still list it after it is removed from the job,
    // so stored bytes are never replaced: the same bytes are accepted as a repeat, different bytes are refused.
    if (bytesEntry || metaEntry) {
      if (!bytesEntry) throw new Error('document_id_exists');
      let existing: Buffer | null = null;
      try {
        existing = readFileSync(bytesPath);
      } catch {
        existing = null;
      }
      if (!existing || existing.length !== staged.byteLength || hashBytes(existing) !== staged.sha256) throw new Error('document_id_exists');
      if (!unchangedDocumentFile(bytesPath, bytesEntry)) throw new Error('document_id_exists');
      if (metadata !== undefined && metaEntry) {
        if (!unchangedDocumentFile(metaPath, metaEntry)) throw new Error('document_id_exists');
        const kept = parseDocumentMetadata(metadata, document.id);
        // The same ID also keeps its name and media type, so the job, document.read and the app's download never disagree.
        if (!kept || kept.name !== document.name || kept.mediaType !== document.mediaType
          || kept.byteLength !== staged.byteLength || kept.sha256 !== staged.sha256) {
          throw new Error('document_id_exists');
        }
        // An attachment can itself occupy this name. Its own sidecar (or pending byte publication)
        // establishes that role even when its contents also look like this document's metadata.
        if (isDocumentId(metaName)) {
          const otherPublication = attachmentPublication(directory, jobId, metaName, metaPath);
          const otherRecordPath = confinedPath(folder, [metaName + '.json']);
          const otherEntry = lstatSync(otherRecordPath, { throwIfNoEntry: false });
          if (otherPublication) throw new Error('document_id_exists');
          if (otherEntry?.isFile() && readdirSync(folder).includes(metaName + '.json')) {
            const other = parseDocumentMetadata(readFileSync(otherRecordPath, 'utf8'), metaName);
            const metadataBytes = Buffer.from(metadata);
            if (other?.byteLength === metadataBytes.length && other.sha256 === hashBytes(metadataBytes)) {
              throw new Error('document_id_exists');
            }
          }
        }
        staged.discard();
        return kept;
      }
      const publication = attachmentPublication(directory, jobId, document.id, bytesPath);
      if (publication?.changed) throw new Error('document_id_exists');
      // A genuine sidecar is a complete metadata record. A payload may contain any JSON, including a
      // matching ID or even all metadata fields. A receipt for the exact renamed file settles that case.
      if (!publication && /\.json$/i.test(document.id)
        && parseDocumentMetadata(existing.toString('utf8'), document.id.slice(0, -5))) {
        throw new Error('document_id_exists');
      }
      staged.discard();
      if (!unchangedDocumentFile(bytesPath, bytesEntry) || lstatSync(metaPath, { throwIfNoEntry: false })) {
        throw new Error('document_id_exists');
      }
      writeMeta();
      publication?.complete();
      return stored;
    }
    // The bytes were verified when staged; one rename puts them in place whole, or not at all.
    file.publish(bytesPath);
    stagedFiles.delete(staged);
    writeMeta();
    file.complete();
    return stored;
  }

  function apply(jobId: string, request: ApplyRequest, next: (current: JobSnapshot) => JobSnapshot): ApplyResult {
    requireId(jobId);
    if (!isStorageId(request.opId)) throw new Error('invalid_id');
    const database = read();
    const existing = own(database.jobs, jobId);
    if (!existing) return { status: 'rejected', reason: 'unknown_job' };
    const saved = own(existing.operations, request.opId);
    if (saved) {
      if (saved.contentHash !== request.contentHash) return { status: 'rejected', reason: 'op_id_content_mismatch' };
      const entry = existing.history.find((item) => item.opId === request.opId) ?? null;
      return { status: 'accepted', ack: saved.ack, snapshot: revisionSnapshot(existing, saved.ack.revision), entry, replayed: true };
    }
    if (existing.revision !== request.baseRevision) {
      return { status: 'conflict', serverRevision: existing.revision, prior: existing.snapshot };
    }
    const snapshot = next(structuredClone(existing.snapshot));
    const submitted = submitSnapshot(existing, { opId: request.opId, baseRevision: request.baseRevision, snapshot }, request.contentHash, request.meta);
    // The replay and revision checks above ran on this same read, so anything but an accepted write is refused unwritten.
    if (submitted.result.status !== 'accepted') throw new Error('store_write_refused');
    database.jobs[jobId] = submitted.job;
    write(database);
    const entry = submitted.job.history[submitted.job.history.length - 1] ?? null;
    return { status: 'accepted', ack: submitted.result, snapshot: submitted.job.snapshot, entry, replayed: false };
  }

  return {
    directory,
    createJob(jobId, snapshot, meta) {
      requireId(jobId);
      const database = read();
      const existing = own(database.jobs, jobId);
      if (existing) return { created: false, revision: existing.revision, snapshot: existing.snapshot };
      const stored = structuredClone(snapshot);
      stored.jobId = jobId;
      database.jobs[jobId] = createServerJob(stored, meta);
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
      return job;
    },
    listJobs() {
      return Object.values(read().jobs).map(({ snapshot: { jobId, customerName, siteLabel } }) => ({
        jobId, customerName, siteLabel,
      }));
    },
    readRevision(jobId, revision) {
      requireId(jobId);
      const existing = own(read().jobs, jobId);
      if (!existing || !Number.isSafeInteger(revision) || revision < 1 || revision > existing.revision) return null;
      const snapshot = revisionSnapshot(existing, revision);
      if (!snapshot) return null;
      const entry = existing.history.find((item) => item.revision === revision) ?? null;
      const found: { revision: number; snapshot: JobSnapshot; entry: HistoryEntry | null; createdBy?: Actor } = { revision, snapshot, entry };
      if (revision === 1 && existing.createdBy) found.createdBy = existing.createdBy;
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
      return withStagedDocument(staged, () => commitDocument(jobId, document, staged));
    },
    readDocument(jobId, documentId) {
      requireId(jobId);
      if (!isDocumentId(documentId)) throw new Error('invalid_id');
      const metaName = `${documentId}.json`;
      requireId(metaName);
      try {
        const document = JSON.parse(readFileSync(confinedPath(directory, ['documents', jobId, metaName]), 'utf8')) as JobDocument;
        const bytes = readFileSync(confinedPath(directory, ['documents', jobId, documentId]));
        return { document, bytes };
      } catch (error) {
        if (error instanceof Error && error.message === 'invalid_id') throw error;
        return null;
      }
    },
  };
}
