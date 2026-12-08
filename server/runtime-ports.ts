/**
 * Small runtime ports decoupling shared catalog workflows from local disk stores (`node:fs`).
 * Both the local Node listener (`server/*-operations.ts`) and the Cloudflare Worker (`cloudflare/hosted-operations.ts`)
 * run the exact same catalog definitions and validation rules over concrete implementations of these ports.
 */
import type { Actor as DrawsActor, DrawBook } from '../src/draws/model.ts';
import { buildPacket, estimatePacketDigest, type Packet } from '../src/jobs/packet.ts';
import type { Actor, JobDocument, WriteMeta } from '../src/jobs/revision.ts';
import type { ScheduleDocument } from '../src/schedule/model.ts';
import type { ThemeList, ThemeMode } from '../src/theme/theme.js';
import { OperationFailure } from './catalog.ts';
import type { JobStore } from './job-store-types.ts';

export type JournalEntry = {
  operation: string;
  payloadHash: string;
  revision: number;
  baseRevision?: number | null;
  data: unknown;
};

export type HistoryEntry = {
  requestId: string;
  operation: string;
  revision: number;
  actor: DrawsActor;
  at: string;
};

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

/** Verify and return the frozen accepted proposal/contract packet for a given estimate revision, if any. */
export function readAcceptedEstimatePacket(book: DrawBook | null, revision: number | null) {
  const accepted = book?.acceptedPackets?.slice().reverse().find((entry) => entry.estimateRevision === revision);
  if (!accepted) return null;
  const { packet } = accepted;
  if (!packet || packet.jobId !== book?.jobId || packet.revision !== revision || packet.digest !== estimatePacketDigest(packet)) {
    throw new OperationFailure('packet_digest_mismatch', 'The accepted packet no longer matches its fingerprint.', { revision });
  }
  return accepted;
}

export type DrawsReadPort = {
  read: (jobId: string) => DrawsRecord | null;
  jobIds: () => string[];
};

export type ScheduleReadHistoryEntry = {
  requestId: string;
  revision: number;
  actor: Actor;
  operation: string;
  at: string;
};

export type ScheduleReadRecord = {
  jobId: string;
  revision: number;
  document: ScheduleDocument;
  history: ScheduleReadHistoryEntry[];
};

export type ScheduleReadPort = {
  read: (jobId: string) => ScheduleReadRecord | null;
  readRevision: (jobId: string, revision: number) => {
    revision: number;
    document: ScheduleDocument;
    entry: ScheduleReadHistoryEntry | null;
  } | null;
};

export type ScheduleAck = {
  requestId: string;
  baseRevision: number;
  revision: number;
  contentHash: string;
};

export type ScheduleWriteMeta = {
  actor: Actor;
  operation: string;
  at: string;
};

export type ScheduleApplyResult =
  | { status: 'accepted'; ack: ScheduleAck; document: ScheduleDocument; previous: ScheduleDocument | null; entry: ScheduleReadHistoryEntry; replayed: boolean }
  | { status: 'conflict'; serverRevision: number; serverDocument: ScheduleDocument }
  | { status: 'rejected'; reason: 'request_id_reused' | 'unknown_schedule' | 'schedule_exists' };

export type ScheduleStorePort = ScheduleReadPort & {
  /** Create revision 1. Replaying the same requestId returns the first result; a different request on an existing schedule is refused. */
  create: (
    jobId: string,
    request: { requestId: string; contentHash: string; meta: ScheduleWriteMeta },
    document: () => ScheduleDocument,
  ) => ScheduleApplyResult;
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

export type PreviewSettingsPort = (store: JobStore) => Parameters<typeof buildPacket>[3];

export type DatedScheduleReadPort = (
  store: JobStore,
  jobId: string,
  damagedMessage?: string,
) => Packet['datedSchedule'];

export type StoredDocumentVerifyPort = (
  store: JobStore,
  jobId: string,
  document: JobDocument,
) => void;

export type ThemeWriteInput = {
  baseRevision: number;
  requestId: string;
  hash: string;
};

export type ThemeStorePort = {
  list: () => ThemeList;
  get: (id: string) => unknown;
  save: (
    change: ThemeWriteInput & { theme: Record<string, unknown> },
    meta: WriteMeta,
  ) => {
    revision: number;
    theme?: unknown;
    colours?: unknown;
    warnings?: unknown;
    requestId: string;
    replayed: boolean;
  };
  remove: (change: ThemeWriteInput & { id: string }, meta: WriteMeta) => unknown;
  choose: (change: ThemeWriteInput & { mode: ThemeMode; theme?: string }, meta: WriteMeta) => unknown;
};
