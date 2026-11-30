import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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

type Database = { jobs: Record<string, ServerJob> };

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
  /** The saved snapshot of one revision, or null when that revision is unknown or was saved before revisions were kept. */
  readRevision: (jobId: string, revision: number) => { revision: number; snapshot: JobSnapshot; entry: HistoryEntry | null; createdBy?: Actor } | null;
  /**
   * Read, check and write one job in a single step. `next` runs only after the replay and base-revision checks pass,
   * and may throw to refuse the write; nothing is written then.
   */
  apply: (jobId: string, request: ApplyRequest, next: (current: JobSnapshot) => JobSnapshot) => ApplyResult;
  /** A whole-snapshot write. `check` runs after the replay and revision checks and may throw to refuse it unwritten. */
  submit: (
    jobId: string,
    request: { opId: string; baseRevision: number; snapshot: JobSnapshot },
    meta?: WriteMeta,
    check?: (current: JobSnapshot) => void,
  ) => SubmitResult;
  putDocument: (jobId: string, document: JobDocument, bytes: Buffer) => JobDocument;
  readDocument: (jobId: string, documentId: string) => { document: JobDocument; bytes: Buffer } | null;
};

export function isStorageId(value: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(value);
}

export function confinedPath(root: string, parts: string[]) {
  if (parts.length === 0 || parts.some((part) => !isStorageId(part))) throw new Error('invalid_id');
  const base = resolve(root);
  const target = resolve(base, ...parts);
  const rel = relative(base, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error('invalid_id');
  return target;
}

export function hashSnapshot(snapshot: JobSnapshot) {
  return createHash('sha256').update(canonicalJson(snapshot)).digest('hex');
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

export function createJobStore(directory: string): JobStore {
  mkdirSync(directory, { recursive: true });
  const databasePath = join(directory, 'jobs.json');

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
    renameSync(tempPath, databasePath);
  }

  function apply(jobId: string, request: ApplyRequest, next: (current: JobSnapshot) => JobSnapshot): ApplyResult {
    requireId(jobId);
    if (!isStorageId(request.opId)) throw new Error('invalid_id');
    const database = read();
    const existing = database.jobs[jobId];
    if (!existing) return { status: 'rejected', reason: 'unknown_job' };
    const saved = existing.operations[request.opId];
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
      const existing = database.jobs[jobId];
      if (existing) return { created: false, revision: existing.revision, snapshot: existing.snapshot };
      const stored = structuredClone(snapshot);
      stored.jobId = jobId;
      database.jobs[jobId] = createServerJob(stored, meta);
      write(database);
      return { created: true, revision: 1, snapshot: stored };
    },
    readJob(jobId) {
      requireId(jobId);
      const existing = read().jobs[jobId];
      if (!existing) return null;
      const job: StoredJob = { revision: existing.revision, snapshot: existing.snapshot, history: existing.history };
      if (existing.createdBy) job.createdBy = existing.createdBy;
      if (existing.createdAt) job.createdAt = existing.createdAt;
      return job;
    },
    readRevision(jobId, revision) {
      requireId(jobId);
      const existing = read().jobs[jobId];
      if (!existing || !Number.isSafeInteger(revision) || revision < 1 || revision > existing.revision) return null;
      const snapshot = revisionSnapshot(existing, revision);
      if (!snapshot) return null;
      const entry = existing.history.find((item) => item.revision === revision) ?? null;
      const found: { revision: number; snapshot: JobSnapshot; entry: HistoryEntry | null; createdBy?: Actor } = { revision, snapshot, entry };
      if (revision === 1 && existing.createdBy) found.createdBy = existing.createdBy;
      return found;
    },
    apply,
    submit(jobId, request, meta, check) {
      const contentHash = hashSnapshot(request.snapshot);
      const result = apply(jobId, { opId: request.opId, baseRevision: request.baseRevision, contentHash, meta }, (current) => {
        check?.(current);
        return request.snapshot;
      });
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
    putDocument(jobId, document, bytes) {
      requireId(jobId);
      requireId(document.id);
      if (bytes.length > maxDocumentBytes) throw new Error('document_too_large');
      // Hash before anything is written, then confirm the stored bytes read back with the same length and hash.
      const sha256 = hashBytes(bytes);
      const stored = { ...document, byteLength: bytes.length, sha256 };
      const folder = confinedPath(directory, ['documents', jobId]);
      const bytesPath = confinedPath(directory, ['documents', jobId, document.id]);
      const metaName = `${document.id}.json`;
      requireId(metaName);
      const metaPath = confinedPath(directory, ['documents', jobId, metaName]);
      mkdirSync(folder, { recursive: true });
      // A document ID names one file forever. Earlier revisions may still list it after it is removed from the job,
      // so stored bytes are never replaced: the same bytes are accepted as a repeat, different bytes are refused.
      if (existsSync(bytesPath) || existsSync(metaPath)) {
        let existing: Buffer | null = null;
        try {
          existing = readFileSync(bytesPath);
        } catch {
          existing = null;
        }
        if (!existing || existing.length !== bytes.length || hashBytes(existing) !== sha256) throw new Error('document_id_exists');
        if (existsSync(metaPath)) {
          try {
            return JSON.parse(readFileSync(metaPath, 'utf8')) as JobDocument;
          } catch {
            // The sidecar is unreadable; rewrite it from the verified bytes below.
          }
        }
        writeFileSync(metaPath, `${JSON.stringify(stored)}\n`);
        return stored;
      }
      writeFileSync(bytesPath, bytes);
      const readBack = readFileSync(bytesPath);
      if (readBack.length !== bytes.length || hashBytes(readBack) !== sha256) throw new Error('document_write_unverified');
      writeFileSync(metaPath, `${JSON.stringify(stored)}\n`);
      return stored;
    },
    readDocument(jobId, documentId) {
      requireId(jobId);
      requireId(documentId);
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
