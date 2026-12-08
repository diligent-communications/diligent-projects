/**
 * Small runtime ports decoupling shared catalog workflows from local disk stores (`node:fs`).
 * Both the local Node listener (`server/*-operations.ts`) and the Cloudflare Worker (`cloudflare/hosted-operations.ts`)
 * run the exact same catalog definitions and validation rules over concrete implementations of these ports.
 */
import type { BillingSettings, Business, BusinessLogo } from '../src/billing/model.ts';
import type { ContractPacketDocument } from '../src/documents/contract-packet.ts';
import type { KeptDrawPaper, PaperDescription, PaperFile, PaperLogo } from '../src/documents/paper.ts';
import type { PaperFallbackFont } from '../src/documents/paper-text.ts';
import type { ProposalPaperDocument } from '../src/documents/proposal-paper.ts';
import type { exclusionsId, ListEntry, PaperEntry, PaperId, WordingId, WordingStatus } from '../src/documents/wording.ts';
import type { Actor as DrawsActor, Draw, DrawBook } from '../src/draws/model.ts';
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

/** Who wrote a Draws revision, through which operation, and when. */
export type DrawsWriteMeta = { actor: DrawsActor; operation: string; at: string };

/** A write request. A repeated requestId with the same contentHash replays; with another, it is refused. */
export type DrawsWriteRequest = { requestId: string; contentHash: string; meta: DrawsWriteMeta };

/** What a Draws change returns: the next book, and any result a replay must return unchanged. */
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

/** Minimal Draws persistence port shared by local disk (`draws-store.ts`) and hosted DO SQLite (`workspace-store.ts`). */
export type DrawsStorePort = DrawsReadPort & {
  readRevision: (jobId: string, revision: number) => { revision: number; book: DrawBook; entry: HistoryEntry | null } | null;
  create: (jobId: string, request: DrawsWriteRequest, build: () => DrawsChange) => DrawsApplyResult;
  apply: (
    jobId: string,
    request: DrawsWriteRequest & { baseRevision: number },
    next: (current: DrawBook) => DrawsChange,
  ) => DrawsApplyResult;
  writeBillDocument: (jobId: string, bytes: Uint8Array) => string;
  readBillDocument: (jobId: string, sha256: string) => Uint8Array | null;
  markProposalPaperPublished?: (jobId: string, estimateRevision: number, acceptedAt: string, sha256: string) => void;
};

export type PaperPreviewSource = PaperDescription | ProposalPaperDocument | ContractPacketDocument;

export type PaperFontPort = {
  signatureFont: () => Uint8Array;
  fallbackFont: (id: PaperFallbackFont) => Uint8Array;
};

export type AcceptedProposalPaperRecord = {
  estimateRevision: number;
  acceptedAt: string;
  proposalPaper?: KeptDrawPaper;
  proposalPaperStaged?: true;
  proposalLayout?: 1;
};

/** Read-only wording database view shared by local wording-store and hosted empty read-only defaults. */
export type WordingDatabaseView = {
  revision: number;
  waiverOnEveryDraw: boolean;
  papers: Partial<Record<PaperId, PaperEntry>>;
  lists: { [exclusionsId]?: ListEntry };
};

export type PaperProfilePort = (store: JobStore) => { business: Business; logo?: PaperLogo };

/** Minimal kept-proposal custody port: stage before commit, finish after commit, and read verified bytes + preview. */
export type KeptProposalPaperPort = {
  stageProposal: (
    store: JobStore,
    preview: ProposalPaperDocument,
    jobId: string,
    acceptedAt: string,
  ) => { reference: KeptDrawPaper; staged?: true };
  finishJobProposals?: (draws: DrawsStorePort, jobId: string) => void;
  finishProposal?: (draws: DrawsStorePort, jobId: string, entry: AcceptedProposalPaperRecord) => KeptDrawPaper | null;
  readProposal: (
    store: JobStore,
    reference: KeptDrawPaper,
    options?: { readOnly?: boolean },
  ) => { file: PaperFile; preview: ProposalPaperDocument };
};

/** Minimal read-only Billing/Wording/Invoice port for Draws and Paper workflows. */
export type DrawsSettingsReadPort = {
  readSettings: (store: JobStore, at: string) => BillingSettings;
  readWording: (store: JobStore, at: string) => WordingDatabaseView;
  readDrawInvoices?: (store: JobStore, book: DrawBook) => Record<string, unknown>;
  readDrawInvoiceFor?: (store: JobStore, draw: Draw) => { invoice: unknown; invoiceLines: unknown; priorInvoices?: unknown };
};

/** Formats an ISO instant into the workspace's YYYY-MM-DD business date. */
export type BusinessDatePort = (at: string) => string;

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

/** Stored Business/Billing settings fields (wording aliases are composed from WordingStorePort). */
export type StoredBillingSettings = Omit<BillingSettings, 'waivers' | 'contract'>;

export type BillingSettingsHistoryEntry = {
  requestId: string;
  operation: string;
  actor: Actor;
  at: string;
  subject: string;
  revision: number;
};

export type BillingSettingsWriteRequest = {
  requestId: string;
  contentHash: string;
  meta: { actor: Actor; operation: string; at: string };
};

export type BillingSettingsWriteResult =
  | {
      status: 'accepted';
      replayed: boolean;
      requestId: string;
      subject: string;
      revision: number;
      entry: BillingSettingsHistoryEntry | null;
      data: unknown;
    }
  | { status: 'rejected'; reason: 'request_id_reused' };

/** Narrow Business Settings & Logo store port shared by local disk (`billing-store.ts`) and hosted DO SQLite + R2. */
export type BillingSettingsStorePort = {
  readSettings: (at: string) => BillingSettings;
  readStoredSettings: () => StoredBillingSettings;
  readWording: (at: string) => WordingDatabaseView;
  writeSettings: (
    request: BillingSettingsWriteRequest,
    change: (current: StoredBillingSettings) => { settings: StoredBillingSettings; revision: number; data: unknown },
  ) => BillingSettingsWriteResult;
  storeLogo: (encoded: string, metadata: Record<string, unknown>) => BusinessLogo;
  readLogo: (document: BusinessLogo) => { document: BusinessLogo; bytesBase64: string };
};

export type WordingContents = {
  papers: Partial<Record<PaperId, PaperEntry>>;
  lists: { [exclusionsId]?: ListEntry };
  waiverOnEveryDraw: boolean;
};

export type WordingWriteEntry = {
  requestId: string;
  operation: string;
  actor: Actor;
  at: string;
  revision: number;
};

export type WordingWriteRequest = Omit<WordingWriteEntry, 'revision'> & {
  hash: string;
  baseRevision: number;
};

export type WordingHistoryEntry = WordingWriteEntry & {
  previous: Partial<Record<WordingId, PaperEntry | ListEntry>>;
};

export type WordingWriteResult = {
  status: 'accepted';
  replayed: boolean;
  requestId: string;
  revision: number;
  history: WordingWriteEntry;
  data: WordingStatus & { waiverEnabled: boolean };
};

/** Narrow Document Wording store port shared by local disk (`documents-store.ts`) and hosted DO SQLite. */
export type WordingStorePort = {
  read: (at: string) => WordingDatabaseView;
  peek: (at: string) => WordingDatabaseView;
  write: (
    request: WordingWriteRequest,
    change: (contents: WordingContents) => Partial<Record<WordingId, PaperEntry | ListEntry>>,
  ) => WordingWriteResult;
};
