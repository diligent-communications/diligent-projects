import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { maxDocumentBytes } from '../src/jobs/limits.ts';
import {
  canonicalJson,
  createServerJob,
  submitSnapshot,
  type JobDocument,
  type JobSnapshot,
  type ServerJob,
  type SubmitResult,
} from '../src/jobs/revision.ts';

type Database = { jobs: Record<string, ServerJob> };

export type JobStore = {
  directory: string;
  createJob: (jobId: string, snapshot: JobSnapshot) => { created: boolean; revision: number; snapshot: JobSnapshot };
  readJob: (jobId: string) => { revision: number; snapshot: JobSnapshot; history: ServerJob['history'] } | null;
  submit: (jobId: string, request: { opId: string; baseRevision: number; snapshot: JobSnapshot }) => SubmitResult;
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

function hashSnapshot(snapshot: JobSnapshot) {
  return createHash('sha256').update(canonicalJson(snapshot)).digest('hex');
}

function hashBytes(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function requireId(value: string) {
  if (!isStorageId(value)) throw new Error('invalid_id');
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

  return {
    directory,
    createJob(jobId, snapshot) {
      requireId(jobId);
      const database = read();
      const existing = database.jobs[jobId];
      if (existing) return { created: false, revision: existing.revision, snapshot: existing.snapshot };
      const stored = structuredClone(snapshot);
      stored.jobId = jobId;
      database.jobs[jobId] = createServerJob(stored);
      write(database);
      return { created: true, revision: 1, snapshot: stored };
    },
    readJob(jobId) {
      requireId(jobId);
      const existing = read().jobs[jobId];
      if (!existing) return null;
      return { revision: existing.revision, snapshot: existing.snapshot, history: existing.history };
    },
    submit(jobId, request) {
      requireId(jobId);
      if (!isStorageId(request.opId)) throw new Error('invalid_id');
      const database = read();
      const existing = database.jobs[jobId];
      if (!existing) {
        return { status: 'rejected', reason: 'unknown_job', opId: request.opId };
      }
      const next = submitSnapshot(existing, request, hashSnapshot(request.snapshot));
      database.jobs[jobId] = next.job;
      write(database);
      return next.result;
    },
    putDocument(jobId, document, bytes) {
      requireId(jobId);
      requireId(document.id);
      if (bytes.length > maxDocumentBytes) throw new Error('document_too_large');
      const stored = { ...document, byteLength: bytes.length, sha256: hashBytes(bytes) };
      const folder = confinedPath(directory, ['documents', jobId]);
      const bytesPath = confinedPath(directory, ['documents', jobId, document.id]);
      const metaName = `${document.id}.json`;
      requireId(metaName);
      const metaPath = confinedPath(directory, ['documents', jobId, metaName]);
      mkdirSync(folder, { recursive: true });
      writeFileSync(bytesPath, bytes);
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
