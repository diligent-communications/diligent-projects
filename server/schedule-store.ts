/**
 * Revisioned Schedule storage: one schedule per job in `schedules.json` beside the job store.
 *
 * Every write names the revision it is based on (optimistic concurrency) and a requestId. A repeated requestId with
 * the same content returns the original result without writing again; with different content it is refused.
 * Each saved revision keeps who made it (person or agent), which operation, and when.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ScheduleDocument } from '../src/schedule/model.ts';
import { stageScheduleDatabase } from './jobs-stage.ts';
import { renameStoreFile } from './rename-store-file.ts';

export type ScheduleActor = { kind: 'person' | 'agent'; label?: string };

export type ScheduleHistoryEntry = {
  requestId: string;
  revision: number;
  actor: ScheduleActor;
  operation: string;
  at: string;
};

export type ScheduleAck = { requestId: string; baseRevision: number; revision: number; contentHash: string };

type StoredSchedule = {
  revision: number;
  document: ScheduleDocument;
  /** Saved document of every revision, keyed by revision number. */
  revisions: Record<string, ScheduleDocument>;
  requests: Record<string, ScheduleAck>;
  history: ScheduleHistoryEntry[];
};

type Database = { schedules: Record<string, StoredSchedule> };
export const scheduleBackupFiles = { record: 'schedules.json' };

export type ScheduleWriteMeta = { actor: ScheduleActor; operation: string; at: string };

export type ScheduleApplyResult =
  | { status: 'accepted'; ack: ScheduleAck; document: ScheduleDocument; previous: ScheduleDocument | null; entry: ScheduleHistoryEntry; replayed: boolean }
  | { status: 'conflict'; serverRevision: number; serverDocument: ScheduleDocument }
  | { status: 'rejected'; reason: 'request_id_reused' | 'unknown_schedule' | 'schedule_exists' };

export type ScheduleView = { jobId: string; revision: number; document: ScheduleDocument; history: ScheduleHistoryEntry[] };

export type ScheduleStore = {
  directory: string;
  read: (jobId: string) => ScheduleView | null;
  readRevision: (jobId: string, revision: number) => { revision: number; document: ScheduleDocument; entry: ScheduleHistoryEntry | null } | null;
  /** Create revision 1. Replaying the same requestId returns the first result; a different request on an existing schedule is refused. */
  create: (jobId: string, request: { requestId: string; contentHash: string; meta: ScheduleWriteMeta }, document: () => ScheduleDocument) => ScheduleApplyResult;
  /**
   * Read, check and write one schedule in a single step. `next` runs only after the replay and base-revision checks
   * pass, and may throw to refuse the write; nothing is written then.
   */
  apply: (
    jobId: string,
    request: { requestId: string; baseRevision: number; contentHash: string; meta: ScheduleWriteMeta },
    next: (current: ScheduleDocument) => ScheduleDocument,
  ) => ScheduleApplyResult;
};

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export function isScheduleStorageId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}

function requireId(value: string) {
  if (!isScheduleStorageId(value)) throw new Error('invalid_id');
}

/**
 * Own-property lookup. Stored maps come from JSON, so they inherit from Object.prototype; a plain `map[key]` would
 * find `constructor` or `toString` for IDs with those names.
 */
function own<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** A map with no prototype, so any valid ID is an ordinary key. */
function emptyMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function setOwn<T>(map: Record<string, T>, key: string, value: T) {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

export function createScheduleStore(directory: string): ScheduleStore {
  mkdirSync(directory, { recursive: true });
  const databasePath = join(directory, scheduleBackupFiles.record);

  function load(): Database {
    if (!existsSync(databasePath)) return { schedules: emptyMap() };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(databasePath, 'utf8'));
    } catch {
      throw new Error('store_damaged');
    }
    const schedules = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as { schedules?: unknown }).schedules : undefined;
    if (!schedules || typeof schedules !== 'object' || Array.isArray(schedules)) throw new Error('store_damaged');
    return { schedules: schedules as Database['schedules'] };
  }

  function save(database: Database) {
    // This save's own stage, owned by a record (see jobs-stage): never an earlier or unrecognized temp file.
    const stage = stageScheduleDatabase(directory, `${JSON.stringify(database)}\n`);
    try {
      renameStoreFile(stage.path, databasePath);
    } catch (error) {
      // Remove this save's stage while Windows allows it; a stage it still holds stays with its record for the
      // listener's startup and idle passes.
      stage.release();
      // The shared bounded retry gives up with a sharing-class error only after its last attempt. That error is marked
      // `scheduleSaveHeld` and rethrown unchanged, so every caller still sees it; a caller that can answer with a
      // retryable refusal may. The previous schedules.json is still in place, and the next save stages under its own
      // name even while this stage is held.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') Object.defineProperty(error, 'scheduleSaveHeld', { value: true });
      throw error;
    }
    stage.published();
  }

  function replay(stored: StoredSchedule, requestId: string, contentHash: string): ScheduleApplyResult | null {
    const ack = own(stored.requests, requestId);
    if (!ack) return null;
    if (ack.contentHash !== contentHash) return { status: 'rejected', reason: 'request_id_reused' };
    const entry = stored.history.find((item) => item.requestId === requestId)!;
    const previous = own(stored.revisions, String(ack.revision - 1)) ?? null;
    return { status: 'accepted', ack, document: structuredClone(own(stored.revisions, String(ack.revision))!), previous, entry, replayed: true };
  }

  return {
    directory,
    read(jobId) {
      requireId(jobId);
      const stored = own(load().schedules, jobId);
      if (!stored) return null;
      return { jobId, revision: stored.revision, document: stored.document, history: stored.history };
    },
    readRevision(jobId, revision) {
      requireId(jobId);
      const stored = own(load().schedules, jobId);
      const document = stored ? own(stored.revisions, String(revision)) : undefined;
      if (!stored || !document) return null;
      return { revision, document, entry: stored.history.find((item) => item.revision === revision) ?? null };
    },
    create(jobId, request, build) {
      requireId(jobId);
      requireId(request.requestId);
      const database = load();
      const existing = own(database.schedules, jobId);
      if (existing) return replay(existing, request.requestId, request.contentHash) ?? { status: 'rejected', reason: 'schedule_exists' };
      const document = build();
      const ack: ScheduleAck = { requestId: request.requestId, baseRevision: 0, revision: 1, contentHash: request.contentHash };
      const entry: ScheduleHistoryEntry = { requestId: request.requestId, revision: 1, ...request.meta };
      const revisions = emptyMap<ScheduleDocument>();
      setOwn(revisions, '1', structuredClone(document));
      const requests = emptyMap<ScheduleAck>();
      setOwn(requests, request.requestId, ack);
      setOwn(database.schedules, jobId, { revision: 1, document: structuredClone(document), revisions, requests, history: [entry] });
      save(database);
      return { status: 'accepted', ack, document, previous: null, entry, replayed: false };
    },
    apply(jobId, request, next) {
      requireId(jobId);
      requireId(request.requestId);
      const database = load();
      const stored = own(database.schedules, jobId);
      if (!stored) return { status: 'rejected', reason: 'unknown_schedule' };
      const replayed = replay(stored, request.requestId, request.contentHash);
      if (replayed) return replayed;
      if (stored.revision !== request.baseRevision) {
        return { status: 'conflict', serverRevision: stored.revision, serverDocument: structuredClone(stored.document) };
      }
      const previous = structuredClone(stored.document);
      const document = next(structuredClone(stored.document));
      const revision = stored.revision + 1;
      const ack: ScheduleAck = { requestId: request.requestId, baseRevision: request.baseRevision, revision, contentHash: request.contentHash };
      const entry: ScheduleHistoryEntry = { requestId: request.requestId, revision, ...request.meta };
      stored.revision = revision;
      stored.document = structuredClone(document);
      setOwn(stored.revisions, String(revision), structuredClone(document));
      setOwn(stored.requests, request.requestId, ack);
      stored.history.push(entry);
      save(database);
      return { status: 'accepted', ack, document, previous, entry, replayed: false };
    },
  };
}
