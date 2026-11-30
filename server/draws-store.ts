import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Actor, DrawBook } from '../src/draws/model.ts';

/**
 * File-backed Draws store. One JSON file holds every job's Draw book with its revision,
 * its request journal (for idempotent replay) and its write history (with actor attribution).
 *
 * Every change runs as one synchronous read–modify–write, so two requests in the same
 * process can never interleave inside a change.
 */

export type JournalEntry = { operation: string; payloadHash: string; revision: number; baseRevision?: number | null; data: unknown };

export type HistoryEntry = { requestId: string; operation: string; revision: number; actor: Actor; at: string };

export type DrawsRecord = {
  revision: number;
  book: DrawBook;
  journal: Record<string, JournalEntry>;
  history: HistoryEntry[];
};

type Database = { schema: 'draws-store/v1'; jobs: Record<string, DrawsRecord> };

export type DrawsStore = {
  directory: string;
  read: (jobId: string) => DrawsRecord | null;
  /** Run `change` against the current record (or null) and save what it returns. Returning null saves nothing. */
  update: <T>(jobId: string, change: (record: DrawsRecord | null) => { record: DrawsRecord | null; value: T }) => T;
  /**
   * Keep a bill file's bytes under its SHA-256, then read them back and check length and SHA-256.
   * Returns the digest. Throws `document_write_unverified` if the stored copy does not match.
   */
  writeBillDocument: (jobId: string, bytes: Uint8Array) => string;
  /** The stored bytes for a bill file, checked against its SHA-256, or null when none is stored. */
  readBillDocument: (jobId: string, sha256: string) => Uint8Array | null;
};

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isDrawsStorageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(value);
}

export function createDrawsStore(directory: string): DrawsStore {
  mkdirSync(directory, { recursive: true });
  const databasePath = join(directory, 'draws.json');

  function load(): Database {
    if (!existsSync(databasePath)) return { schema: 'draws-store/v1', jobs: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(databasePath, 'utf8'));
    } catch {
      throw new Error('store_damaged');
    }
    const jobs = (parsed as { jobs?: unknown } | null)?.jobs;
    if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) throw new Error('store_damaged');
    return { schema: 'draws-store/v1', jobs: jobs as Database['jobs'] };
  }

  function save(database: Database) {
    const tempPath = `${databasePath}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(database)}\n`);
    renameSync(tempPath, databasePath);
  }

  function requireId(jobId: string) {
    if (!isDrawsStorageId(jobId)) throw new Error('invalid_id');
  }

  function documentPath(jobId: string, sha256: string) {
    requireId(jobId);
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('invalid_id');
    return join(directory, 'bill-documents', jobId, sha256);
  }

  return {
    directory,
    writeBillDocument(jobId, bytes) {
      const sha256 = sha256Bytes(bytes);
      const path = documentPath(jobId, sha256);
      mkdirSync(join(directory, 'bill-documents', jobId), { recursive: true });
      if (!existsSync(path)) {
        writeFileSync(`${path}.tmp`, bytes);
        renameSync(`${path}.tmp`, path);
      }
      const back = readFileSync(path);
      if (back.length !== bytes.length || sha256Bytes(back) !== sha256) throw new Error('document_write_unverified');
      return sha256;
    },
    readBillDocument(jobId, sha256) {
      const path = documentPath(jobId, sha256);
      if (!existsSync(path)) return null;
      const bytes = readFileSync(path);
      if (sha256Bytes(bytes) !== sha256) throw new Error('store_damaged');
      return new Uint8Array(bytes);
    },
    read(jobId) {
      requireId(jobId);
      const record = load().jobs[jobId];
      return record ? structuredClone(record) : null;
    },
    update(jobId, change) {
      requireId(jobId);
      const database = load();
      const current = database.jobs[jobId];
      const { record, value } = change(current ? structuredClone(current) : null);
      if (record) {
        database.jobs[jobId] = record;
        save(database);
      }
      return value;
    },
  };
}
