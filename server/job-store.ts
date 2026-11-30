import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

function hashSnapshot(snapshot: JobSnapshot) {
  return createHash('sha256').update(canonicalJson(snapshot)).digest('hex');
}

function hashBytes(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function createJobStore(directory: string): JobStore {
  mkdirSync(directory, { recursive: true });
  const databasePath = join(directory, 'jobs.json');

  function read(): Database {
    try {
      return JSON.parse(readFileSync(databasePath, 'utf8')) as Database;
    } catch {
      return { jobs: {} };
    }
  }

  function write(database: Database) {
    writeFileSync(databasePath, `${JSON.stringify(database)}\n`);
  }

  return {
    directory,
    createJob(jobId, snapshot) {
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
      const existing = read().jobs[jobId];
      if (!existing) return null;
      return { revision: existing.revision, snapshot: existing.snapshot, history: existing.history };
    },
    submit(jobId, request) {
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
      const stored = { ...document, byteLength: bytes.length, sha256: hashBytes(bytes) };
      const folder = join(directory, 'documents', jobId);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, document.id), bytes);
      writeFileSync(join(folder, `${document.id}.json`), `${JSON.stringify(stored)}\n`);
      return stored;
    },
    readDocument(jobId, documentId) {
      try {
        const folder = join(directory, 'documents', jobId);
        const document = JSON.parse(readFileSync(join(folder, `${documentId}.json`), 'utf8')) as JobDocument;
        const bytes = readFileSync(join(folder, documentId));
        return { document, bytes };
      } catch {
        return null;
      }
    },
  };
}
