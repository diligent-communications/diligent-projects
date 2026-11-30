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

export type JournalEntry = { operation: string; payloadHash: string; revision: number; data: unknown };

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
};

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
      throw new Error('draws_store_damaged');
    }
    const jobs = (parsed as { jobs?: unknown } | null)?.jobs;
    if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) throw new Error('draws_store_damaged');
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

  return {
    directory,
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
