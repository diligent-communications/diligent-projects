import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { freezeCostPlusPrices } from '../src/draws/engine.ts';
import { isDrawsId, type Actor, type DrawBook } from '../src/draws/model.ts';
import { ownedBillStage, removeOwnedBillStages, writeBillStage } from './bill-document-stage.ts';
import type { JobStore } from './job-store.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

/**
 * File-backed Draws store. One JSON file holds every job's Draw book with its revision,
 * its request journal (for idempotent replay) and its write history (with actor attribution).
 *
 * Writes follow the shared job store contract (`JobStore.apply` in `server/job-store.ts`):
 * `create` and `apply` take a request ID, a content hash and the writer, check replay and the base
 * revision, and only then run the change. The change may throw to refuse the write; nothing is
 * saved then. Each write is one synchronous read, check and save, so two requests in the same
 * process can never interleave inside a change.
 */

export type JournalEntry = { operation: string; payloadHash: string; revision: number; baseRevision?: number | null; data: unknown };

export type HistoryEntry = { requestId: string; operation: string; revision: number; actor: Actor; at: string };

export type DrawsRecord = {
  revision: number;
  book: DrawBook;
  journal: Record<string, JournalEntry>;
  history: HistoryEntry[];
  /**
   * The saved book of each revision, keyed by revision number (same idea as the shared JobStore's
   * per-revision snapshots), so a replayed request returns the book its original write saved.
   */
  snapshots?: Record<string, DrawBook>;
};

/** Who wrote, through which operation, and when. Same fields as the shared job store's write meta. */
export type DrawsWriteMeta = { actor: Actor; operation: string; at: string };

/** A write request. A repeated requestId with the same contentHash replays; with another, it is refused. */
export type DrawsWriteRequest = { requestId: string; contentHash: string; meta: DrawsWriteMeta };

/** What a change returns: the next book, and any result a replay must return unchanged (such as an issued charge). */
export type DrawsChange = { book: DrawBook; data: unknown };

export type DrawsApplyResult =
  | {
      status: 'accepted';
      replayed: boolean;
      requestId: string;
      /** The revision the write was based on; null for the create. */
      baseRevision: number | null;
      revision: number;
      latestRevision: number;
      entry: HistoryEntry | null;
      data: unknown;
      /** The book this write saved (for a replay, the book its original write saved, when that revision was kept). */
      book: DrawBook;
      bookRevision: number;
    }
  | { status: 'conflict'; serverRevision: number }
  | { status: 'rejected'; reason: 'request_id_reused' | 'unknown_job' | 'book_exists' };

export type DrawsStore = {
  directory: string;
  read: (jobId: string) => DrawsRecord | null;
  /** Every job that has a Draw book. */
  jobIds: () => string[];
  /** The saved book of one revision, or null when that revision is unknown or was saved before revisions were kept. */
  readRevision: (jobId: string, revision: number) => { revision: number; book: DrawBook; entry: HistoryEntry | null } | null;
  /** Create revision 1. Replaying the same request returns its first result; any other create on an existing book is refused. */
  create: (jobId: string, request: DrawsWriteRequest, build: () => DrawsChange) => DrawsApplyResult;
  /**
   * Read, check and write one book in a single step. `next` runs only after the replay and base-revision
   * checks pass, and may throw to refuse the write; nothing is saved then.
   */
  apply: (jobId: string, request: DrawsWriteRequest & { baseRevision: number }, next: (current: DrawBook) => DrawsChange) => DrawsApplyResult;
  /**
   * Keep a bill file's bytes under its SHA-256, then read them back and check length and SHA-256.
   * Returns the digest. Throws `document_write_unverified` if the stored copy does not match.
   */
  writeBillDocument: (jobId: string, bytes: Uint8Array) => string;
  /** The stored bytes for a bill file, checked against its SHA-256, or null when none is stored. */
  readBillDocument: (jobId: string, sha256: string) => Uint8Array | null;
  /** Clear the pending-stage marker on a committed accepted proposal once its canonical PDF is verified. */
  markProposalPaperPublished: (jobId: string, estimateRevision: number, acceptedAt: string, sha256: string) => void;
};

/** A plain lookup table with no inherited keys, so IDs such as "constructor" are ordinary keys. */
export function ownTable<T>(source?: Record<string, T> | null): Record<string, T> {
  const table = Object.create(null) as Record<string, T>;
  if (source) for (const key of Object.keys(source)) table[key] = source[key] as T;
  return table;
}

/** The value stored under `key` itself, never one inherited from Object.prototype. */
export function ownValue<T>(table: Record<string, T> | null | undefined, key: string): T | undefined {
  return table && Object.hasOwn(table, key) ? table[key] : undefined;
}

/** The book saved at `revision`, or null when that revision's book was not kept. */
export function revisionBook(record: DrawsRecord, revision: number): DrawBook | null {
  return ownValue(record.snapshots, String(revision)) ?? (revision === record.revision ? record.book : null);
}

type Database = { schema: 'draws-store/v1'; jobs: Record<string, DrawsRecord> };
export const drawsBackupFiles = { record: 'draws.json', files: /^bill-documents\/[^/]+\/[a-f0-9]{64}$/ };

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isDrawsStorageId(value: unknown): value is string {
  return isDrawsId(value);
}

function restoreRecord(record: DrawsRecord): DrawsRecord {
  const snapshots = ownTable(record.snapshots);
  const pool = record.book.contingency;
  if (pool.fundedCents == null && !pool.hadFunding &&
      Object.values(snapshots).some((book) => book.contingency.fundedCents != null)) {
    pool.hadFunding = true;
  }
  return { ...record, journal: ownTable(record.journal), snapshots };
}

export function createDrawsStore(directory: string): DrawsStore {
  mkdirSync(directory, { recursive: true });
  const databasePath = join(directory, drawsBackupFiles.record);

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
    return { schema: 'draws-store/v1', jobs: ownTable(jobs as Database['jobs']) };
  }

  function save(database: Database) {
    const tempPath = `${databasePath}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(database)}\n`);
    try {
      renameStoreFile(tempPath, databasePath);
    } catch (error) {
      // The shared bounded retry gives up with a sharing-class error only after its last attempt. Only that error, from
      // this final draws.json replacement, is marked `drawsSaveHeld` on the same object and rethrown, so a caller that
      // can answer with a retryable refusal may. The previous draws.json is still in place, nothing was committed, and
      // the next save reuses the fixed temp file. A temp-file write error and any other error are not marked.
      if (isSharingError(error)) Object.defineProperty(error, 'drawsSaveHeld', { value: true });
      throw error;
    }
  }

  function requireId(jobId: string) {
    if (!isDrawsStorageId(jobId)) throw new Error('invalid_id');
  }

  function documentPath(jobId: string, sha256: string) {
    requireId(jobId);
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('invalid_id');
    return join(directory, 'bill-documents', jobId, sha256);
  }

  function readRecord(jobId: string): DrawsRecord | null {
    requireId(jobId);
    const stored = ownValue(load().jobs, jobId);
    return stored ? restoreRecord(structuredClone(stored)) : null;
  }

  /**
   * Replay, revision check, change, journal and history, saved together. `baseRevision` is null for
   * the create. Nothing is saved when a check refuses the write or `change` throws.
   */
  function write(jobId: string, request: DrawsWriteRequest, baseRevision: number | null, change: (current: DrawsRecord | null) => DrawsChange): DrawsApplyResult {
    requireId(jobId);
    const database = load();
    const stored = ownValue(database.jobs, jobId);
    const current = stored ? restoreRecord(structuredClone(stored)) : null;
    const earlier = current ? ownValue(current.journal, request.requestId) : undefined;
    if (current && earlier) {
      if (earlier.payloadHash !== request.contentHash || earlier.operation !== request.meta.operation) return { status: 'rejected', reason: 'request_id_reused' };
      // The book saved by the original write, paired with its own revision. A record saved before
      // per-revision books were kept falls back to the current book, labelled with the current revision.
      const original = revisionBook(current, earlier.revision);
      return {
        status: 'accepted',
        replayed: true,
        requestId: request.requestId,
        baseRevision: earlier.baseRevision ?? null,
        revision: earlier.revision,
        latestRevision: current.revision,
        entry: current.history.find((item) => item.requestId === request.requestId) ?? null,
        data: earlier.data,
        book: original ?? current.book,
        bookRevision: original ? earlier.revision : current.revision,
      };
    }
    if (baseRevision === null && current) return { status: 'rejected', reason: 'book_exists' };
    if (baseRevision !== null) {
      if (!current) return { status: 'rejected', reason: 'unknown_job' };
      if (baseRevision !== current.revision) return { status: 'conflict', serverRevision: current.revision };
    }
    // Price legacy entries under the saved terms before a change (such as reacceptance) can replace them.
    if (current) freezeCostPlusPrices(current.book);
    const next = change(current);
    freezeCostPlusPrices(next.book);
    const revision = (current?.revision ?? 0) + 1;
    const entry: HistoryEntry = { requestId: request.requestId, operation: request.meta.operation, revision, actor: request.meta.actor, at: request.meta.at };
    const journal = ownTable(current?.journal);
    journal[request.requestId] = { operation: request.meta.operation, payloadHash: request.contentHash, revision, baseRevision, data: next.data };
    const snapshots = ownTable(current?.snapshots);
    snapshots[String(revision)] = next.book;
    database.jobs[jobId] = { revision, book: next.book, journal, history: [...(current?.history ?? []), entry], snapshots };
    save(database);
    return {
      status: 'accepted',
      replayed: false,
      requestId: request.requestId,
      baseRevision,
      revision,
      latestRevision: revision,
      entry,
      data: next.data,
      book: next.book,
      bookRevision: revision,
    };
  }

  return {
    directory,
    writeBillDocument(jobId, bytes) {
      const sha256 = sha256Bytes(bytes);
      const path = documentPath(jobId, sha256);
      const folder = join(directory, 'bill-documents', jobId);
      mkdirSync(folder, { recursive: true });
      // Verified stages an earlier attempt could not remove go first, once Windows allows it (see bill-document-stage).
      removeOwnedBillStages(folder);
      if (!existsSync(path)) {
        // Each attempt stages under its own name, so a stage Windows still holds never blocks the next attempt.
        const stage = `${path}.${randomUUID()}.tmp`;
        const identity = writeBillStage(stage, bytes);
        try {
          // The shared bounded retry for the final rename only. It rethrows a sharing-class error after its last
          // attempt: then nothing was published. That error becomes document_write_busy, with the rename error as its
          // cause; any other error is thrown as it is.
          renameStoreFile(stage, path);
        } catch (error) {
          // Remove this attempt's verified stage now if Windows allows it; otherwise the next save of this job's
          // documents, or the listener's startup or idle pass, removes it once it is released.
          try {
            if (ownedBillStage(stage, sha256, identity)) rmSync(stage);
          } catch {
            // Kept for a later attempt.
          }
          if (isSharingError(error)) throw Object.assign(new Error('document_write_busy'), { cause: error });
          throw error;
        }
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
    read: readRecord,
    jobIds: () => Object.keys(load().jobs),
    readRevision(jobId, revision) {
      const record = readRecord(jobId);
      if (!record) return null;
      const book = revisionBook(record, revision);
      if (!book) return null;
      return { revision, book, entry: record.history.find((item) => item.revision === revision) ?? null };
    },
    create(jobId, request, build) {
      return write(jobId, request, null, () => build());
    },
    apply(jobId, request, next) {
      return write(jobId, request, request.baseRevision, (current) => next((current as DrawsRecord).book));
    },
    markProposalPaperPublished(jobId, estimateRevision, acceptedAt, sha256) {
      requireId(jobId);
      const database = load();
      const stored = ownValue(database.jobs, jobId);
      const book = stored?.book as (Omit<DrawBook, 'acceptedPackets'> & {
        acceptedPackets?: Array<{
          estimateRevision: number;
          acceptedAt: string;
          proposalPaper?: { sha256: string; previewSha256: string };
          proposalPaperStaged?: true;
        }>;
      }) | undefined;
      const entry = book?.acceptedPackets?.find(
        (item) => item.estimateRevision === estimateRevision && item.acceptedAt === acceptedAt && item.proposalPaper?.sha256 === sha256,
      );
      if (!entry?.proposalPaperStaged) return;
      delete entry.proposalPaperStaged;
      save(database);
    },
  };
}

const drawsByJobStore = new WeakMap<JobStore, DrawsStore>();

/** The Draws store beside a job store, in the same data directory. Opened once per job store. */
export function drawsStoreFor(store: JobStore): DrawsStore {
  let found = drawsByJobStore.get(store);
  if (!found) {
    found = createDrawsStore(store.directory);
    drawsByJobStore.set(store, found);
  }
  return found;
}
