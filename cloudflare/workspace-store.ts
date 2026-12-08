/**
 * Authoritative SQLite-backed workspace store for Cloudflare Durable Objects.
 *
 * Implements the shared `JobStore` contract synchronously over `ctx.storage.sql` + `ctx.storage.transactionSync()`
 * so every create, revisioned save, and idempotency journal entry commits in one ACID SQLite transaction inside
 * the workspace's single-writer Durable Object.
 */
import { approvedSourceStore, initApprovedSourceSchema } from './approved-source-store.ts';
import {
  canonicalJson,
  createServerJob,
  submitSnapshot,
  warrantyAt,
  type Actor,
  type HistoryEntry,
  type JobDocument,
  type JobSnapshot,
  type JobWarranty,
  type ServerJob,
  type SubmitResult,
  type WriteMeta,
} from '../src/jobs/revision.ts';
import { themePresets } from '../src/theme/presets.js';
import { defaultChoice, themeModes, type ThemeList, type ThemeMode } from '../src/theme/theme.js';
import { freezeCostPlusPrices } from '../src/draws/engine.ts';
import { isDrawsId, type DrawBook } from '../src/draws/model.ts';
import type { LogoMediaType } from '../src/billing/model.ts';
import type { PaperLayout } from '../src/documents/paper.ts';
import type { exclusionsId, ListEntry, PaperEntry, PaperId } from '../src/documents/wording.ts';
import type { ScheduleDocument } from '../src/schedule/model.ts';
import { OperationFailure } from '../server/catalog.ts';
import { defaultSettings, settingsWithWording, storedSettings, type LegacyBillingSettings } from '../server/billing-settings-workflow.ts';
import { wordingStatusView } from '../server/hosted-reads.ts';
import {
  hashBytes,
  isDocumentId,
  isStorageId,
  type ApplyRequest,
  type ApplyResult,
  type JobStore,
  type StoredJob,
  type WarrantyChange,
} from '../server/job-store-types.ts';
import {
  ownTable,
  ownValue,
  revisionBook,
  type BillingSettingsHistoryEntry,
  type BillingSettingsStorePort,
  type DrawsApplyResult,
  type DrawsChange,
  type DrawsRecord,
  type DrawsStorePort,
  type DrawsWriteRequest,
  type HistoryEntry as DrawsHistoryEntry,
  type JournalEntry as DrawsJournalEntry,
  type PaperPreviewSource,
  type ScheduleAck,
  type ScheduleApplyResult,
  type ScheduleReadHistoryEntry,
  type ScheduleStorePort,
  type StoredBillingSettings,
  type WordingContents,
  type WordingDatabaseView,
  type WordingHistoryEntry,
  type WordingStorePort,
  type WordingWriteEntry,
  type WordingWriteResult,
} from '../server/runtime-ports.ts';
import type { TransactionalStorageLike } from './types.ts';

export type StoredDocumentRecord = {
  document: JobDocument;
  r2Key: string;
  createdAt: string;
};

export type StoredKeptPaperRecord = {
  sha256: string;
  fileName: string;
  mediaType: 'application/pdf';
  byteLength: number;
  layout: PaperLayout;
  previewSha256: string | null;
  preview: PaperPreviewSource | null;
  r2Key: string;
  createdAt: string;
};

export type StoredDrawsFileRecord = {
  jobId: string;
  sha256: string;
  byteLength: number;
  r2Key: string;
  createdAt: string;
};

export type StoredLogoRecord = {
  sha256: string;
  mediaType: LogoMediaType;
  byteLength: number;
  width: number;
  height: number;
  r2Key: string;
  createdAt: string;
};

export type StoredBillingSettingsRequest = {
  requestId: string;
  operation: string;
  payloadHash: string;
  subject: string;
  revision: number;
  data: unknown;
};

type JobRow = {
  job_id: string;
  revision: number;
  snapshot_json: string;
  created_by_json: string | null;
  created_at: string | null;
  warranty_changes_json: string;
};

type RevisionRow = {
  revision: number;
  snapshot_json: string;
  history_entry_json: string | null;
};

type OperationRow = {
  op_id: string;
  content_hash: string;
  ack_json: string;
};

type DocumentRow = {
  document_id: string;
  name: string;
  media_type: string;
  byte_length: number;
  sha256: string;
  r2_key: string;
  created_at: string;
};

type AppearanceRow = {
  revision: number;
  choice_json: string;
  journal_json: string;
};

type ScheduleRow = {
  job_id: string;
  revision: number;
  document_json: string;
};

type ScheduleRevisionRow = {
  revision: number;
  document_json: string;
  history_entry_json: string;
};

type ScheduleRequestRow = {
  request_id: string;
  base_revision: number;
  revision: number;
  content_hash: string;
};

type DrawsBookRow = {
  job_id: string;
  revision: number;
  book_json: string;
};

type DrawsRevisionRow = {
  revision: number;
  book_json: string;
  history_entry_json: string;
};

type DrawsRequestRow = {
  request_id: string;
  operation: string;
  payload_hash: string;
  base_revision: number | null;
  revision: number;
  data_json: string;
};

type DrawsFileRow = {
  job_id: string;
  sha256: string;
  byte_length: number;
  r2_key: string;
  created_at: string;
};

type KeptPaperRow = {
  sha256: string;
  file_name: string;
  media_type: string;
  byte_length: number;
  layout_json: string;
  preview_sha256: string | null;
  preview_json: string | null;
  r2_key: string;
  created_at: string;
};

type BillingSettingsRow = {
  revision: number;
  settings_json: string;
};

type BillingSettingsRequestRow = {
  request_id: string;
  operation: string;
  payload_hash: string;
  subject: string;
  revision: number;
  data_json: string;
};

type BillingSettingsHistoryRow = {
  request_id: string;
  operation: string;
  actor_json: string;
  at: string;
  subject: string;
  revision: number;
};

type BillingLogoRow = {
  sha256: string;
  media_type: string;
  byte_length: number;
  width: number;
  height: number;
  r2_key: string;
  created_at: string;
};

type WordingStateRow = {
  revision: number;
  waiver_on_every_draw: number;
  papers_json: string;
  lists_json: string;
};

type WordingRequestRow = {
  request_id: string;
  hash: string;
  result_json: string;
};

type WordingHistoryRow = {
  revision: number;
  request_id: string;
  operation: string;
  actor_json: string;
  at: string;
  previous_json: string;
};

type AppearanceChoice = { mode: ThemeMode; theme: string };
type AppearanceJournalEntry = { hash: string; revision: number; choice: AppearanceChoice };

const starterThemes = themePresets.map(({ id, name, source }) => ({ id, name, source, kind: 'starter' as const }));
const starterIds = new Set(starterThemes.map((item) => item.id));
const sha256Pattern = /^[0-9a-f]{64}$/;

export type HostedWorkspaceStore = JobStore & {
  /** Authoritative server-side workspace ID for this Durable Object. */
  readonly workspaceId: string;
  /** Execute a synchronous closure inside one SQLite transaction (re-entrant without nested BEGIN). */
  transaction: <T>(closure: () => T) => T;
  readDocumentRecord: (jobId: string, documentId: string) => StoredDocumentRecord | null;
  commitDocumentRecord: (jobId: string, document: JobDocument, r2Key: string, at: string) => JobDocument;
  draws: DrawsStorePort;
  readKeptPaperRecord: (sha256: string) => StoredKeptPaperRecord | null;
  commitKeptPaperRecord: (record: StoredKeptPaperRecord) => StoredKeptPaperRecord;
  readDrawsFileRecord: (jobId: string, sha256: string) => StoredDrawsFileRecord | null;
  commitDrawsFileRecord: (jobId: string, sha256: string, byteLength: number, r2Key: string, at: string) => StoredDrawsFileRecord;
  billingSettings: BillingSettingsStorePort;
  readBillingSettingsRequest: (requestId: string) => StoredBillingSettingsRequest | null;
  readBillingSettingsHistory: () => BillingSettingsHistoryEntry[];
  readLogoRecord: (sha256: string) => StoredLogoRecord | null;
  approvedSources: ReturnType<typeof approvedSourceStore>;
  commitLogoRecord: (record: StoredLogoRecord) => StoredLogoRecord;
  wording: WordingStorePort;
  readWordingHistory: () => WordingHistoryEntry[];
  schedules: ScheduleStorePort;
  listAppearance: () => ThemeList;
  chooseAppearance: (write: { baseRevision: number; requestId: string; hash: string; mode: ThemeMode; theme?: string }) => {
    revision: number;
    choice: AppearanceChoice;
    requestId: string;
    replayed: boolean;
  };
};

function requireId(value: string) {
  if (!isStorageId(value)) throw new Error('invalid_id');
}

function requireDrawsId(value: string) {
  if (!isDrawsId(value)) throw new Error('invalid_id');
}

function requireSha256(value: string) {
  if (!sha256Pattern.test(value)) throw new Error('invalid_id');
}

function parseJson<T>(raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error('store_damaged');
  }
}

export function initWorkspaceSchema(storage: TransactionalStorageLike): void {
  initApprovedSourceSchema(storage);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      job_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_by_json TEXT,
      created_at TEXT,
      warranty_changes_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS job_revisions (
      job_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL,
      history_entry_json TEXT,
      PRIMARY KEY (job_id, revision)
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS job_operations (
      job_id TEXT NOT NULL,
      op_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      ack_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (job_id, op_id)
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS job_documents (
      job_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      name TEXT NOT NULL,
      media_type TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      r2_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (job_id, document_id)
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS appearance_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      revision INTEGER NOT NULL,
      choice_json TEXT NOT NULL,
      journal_json TEXT NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS schedules (
      job_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      document_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS schedule_revisions (
      job_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      document_json TEXT NOT NULL,
      history_entry_json TEXT NOT NULL,
      PRIMARY KEY (job_id, revision)
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS schedule_requests (
      job_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      base_revision INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (job_id, request_id)
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS draws_books (
      job_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      book_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS draws_revisions (
      job_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      book_json TEXT NOT NULL,
      history_entry_json TEXT NOT NULL,
      PRIMARY KEY (job_id, revision)
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS draws_requests (
      job_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      base_revision INTEGER,
      revision INTEGER NOT NULL,
      data_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (job_id, request_id)
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS draws_files (
      job_id TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      r2_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (job_id, sha256)
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS kept_papers (
      sha256 TEXT PRIMARY KEY,
      file_name TEXT NOT NULL,
      media_type TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      layout_json TEXT NOT NULL,
      preview_sha256 TEXT,
      preview_json TEXT,
      r2_key TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS billing_settings (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      revision INTEGER NOT NULL,
      settings_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS billing_settings_requests (
      request_id TEXT PRIMARY KEY,
      operation TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      subject TEXT NOT NULL,
      revision INTEGER NOT NULL,
      data_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS billing_settings_history (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      at TEXT NOT NULL,
      subject TEXT NOT NULL,
      revision INTEGER NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS billing_logos (
      sha256 TEXT PRIMARY KEY,
      media_type TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      r2_key TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS wording_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      revision INTEGER NOT NULL,
      waiver_on_every_draw INTEGER NOT NULL,
      papers_json TEXT NOT NULL,
      lists_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS wording_requests (
      request_id TEXT PRIMARY KEY,
      hash TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS wording_history (
      revision INTEGER PRIMARY KEY,
      request_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      at TEXT NOT NULL,
      previous_json TEXT NOT NULL
    )
  `);
}

function restoreDrawsRecord(record: DrawsRecord): DrawsRecord {
  const snapshots = ownTable(record.snapshots);
  const pool = record.book.contingency;
  if (
    pool
    && pool.fundedCents == null
    && !pool.hadFunding
    && Object.values(snapshots).some((book) => book.contingency?.fundedCents != null)
  ) {
    pool.hadFunding = true;
  }
  return { ...record, journal: ownTable(record.journal), snapshots };
}

export function createHostedWorkspaceStore(storage: TransactionalStorageLike, workspaceId = 'default'): HostedWorkspaceStore {
  initWorkspaceSchema(storage);

  let txDepth = 0;
  function transaction<T>(closure: () => T): T {
    if (txDepth > 0) return closure();
    txDepth += 1;
    try {
      return storage.transactionSync(closure);
    } finally {
      txDepth -= 1;
    }
  }

  function readJobRow(jobId: string): JobRow | null {
    const rows = storage.sql.exec<JobRow>(
      'SELECT job_id, revision, snapshot_json, created_by_json, created_at, warranty_changes_json FROM jobs WHERE job_id = ?',
      jobId,
    ).toArray();
    return rows[0] ?? null;
  }

  function loadHistory(jobId: string): HistoryEntry[] {
    const rows = storage.sql.exec<RevisionRow>(
      'SELECT revision, snapshot_json, history_entry_json FROM job_revisions WHERE job_id = ? ORDER BY revision ASC',
      jobId,
    ).toArray();
    const history: HistoryEntry[] = [];
    for (const row of rows) {
      if (row.history_entry_json) history.push(parseJson<HistoryEntry>(row.history_entry_json));
    }
    return history;
  }

  function reconstructServerJob(row: JobRow): ServerJob {
    const snapshot = parseJson<JobSnapshot>(row.snapshot_json);
    const warrantyChanges = parseJson<Record<string, JobWarranty | null>>(row.warranty_changes_json);
    const revRows = storage.sql.exec<RevisionRow>(
      'SELECT revision, snapshot_json, history_entry_json FROM job_revisions WHERE job_id = ? ORDER BY revision ASC',
      row.job_id,
    ).toArray();
    const opRows = storage.sql.exec<OperationRow>(
      'SELECT op_id, content_hash, ack_json FROM job_operations WHERE job_id = ?',
      row.job_id,
    ).toArray();
    const snapshots: Record<string, JobSnapshot> = {};
    const history: HistoryEntry[] = [];
    for (const rev of revRows) {
      snapshots[String(rev.revision)] = parseJson<JobSnapshot>(rev.snapshot_json);
      if (rev.history_entry_json) history.push(parseJson<HistoryEntry>(rev.history_entry_json));
    }
    const operations: ServerJob['operations'] = {};
    for (const op of opRows) {
      operations[op.op_id] = { contentHash: op.content_hash, ack: parseJson(op.ack_json) };
    }
    const job: ServerJob = {
      revision: row.revision,
      snapshot,
      operations,
      history,
      snapshots,
    };
    if (row.created_by_json) job.createdBy = parseJson<Actor>(row.created_by_json);
    if (row.created_at) job.createdAt = row.created_at;
    if (Object.keys(warrantyChanges).length > 0) job.warrantyChanges = warrantyChanges;
    return job;
  }

  function apply(
    jobId: string,
    request: ApplyRequest,
    next: (current: JobSnapshot) => JobSnapshot,
    designate?: WarrantyChange,
  ): ApplyResult {
    requireId(jobId);
    if (!isStorageId(request.opId)) throw new Error('invalid_id');
    return transaction(() => {
      const row = readJobRow(jobId);
      if (!row) return { status: 'rejected', reason: 'unknown_job' };

      const existingOp = storage.sql.exec<OperationRow>(
        'SELECT op_id, content_hash, ack_json FROM job_operations WHERE job_id = ? AND op_id = ?',
        jobId,
        request.opId,
      ).toArray()[0];

      if (existingOp) {
        if (existingOp.content_hash !== request.contentHash) {
          return { status: 'rejected', reason: 'op_id_content_mismatch' };
        }
        const ack = parseJson<ServerJob['operations'][string]['ack']>(existingOp.ack_json);
        const revRow = storage.sql.exec<RevisionRow>(
          'SELECT revision, snapshot_json, history_entry_json FROM job_revisions WHERE job_id = ? AND revision = ?',
          jobId,
          ack.revision,
        ).toArray()[0];
        const serverJob = reconstructServerJob(row);
        return {
          status: 'accepted',
          ack,
          snapshot: revRow ? parseJson<JobSnapshot>(revRow.snapshot_json) : null,
          entry: revRow?.history_entry_json ? parseJson<HistoryEntry>(revRow.history_entry_json) : null,
          replayed: true,
          warranty: warrantyAt(serverJob, ack.revision),
        };
      }

      const currentSnapshot = parseJson<JobSnapshot>(row.snapshot_json);
      if (row.revision !== request.baseRevision) {
        return { status: 'conflict', serverRevision: row.revision, prior: currentSnapshot };
      }

      const existing = reconstructServerJob(row);
      const nextSnapshot = next(structuredClone(existing.snapshot));
      const warranty = designate?.(warrantyAt(existing));
      const submitted = submitSnapshot(
        existing,
        { opId: request.opId, baseRevision: request.baseRevision, snapshot: nextSnapshot },
        request.contentHash,
        request.meta,
      );
      if (submitted.result.status !== 'accepted') throw new Error('store_write_refused');

      const nextJob = warranty === undefined
        ? submitted.job
        : { ...submitted.job, warrantyChanges: { ...submitted.job.warrantyChanges, [submitted.job.revision]: warranty } };
      const entry = nextJob.history[nextJob.history.length - 1] ?? null;
      const nowIso = request.meta?.at ?? new Date().toISOString();

      storage.sql.exec(
        'UPDATE jobs SET revision = ?, snapshot_json = ?, warranty_changes_json = ?, updated_at = ? WHERE job_id = ?',
        nextJob.revision,
        JSON.stringify(nextJob.snapshot),
        JSON.stringify(nextJob.warrantyChanges ?? {}),
        nowIso,
        jobId,
      );
      storage.sql.exec(
        'INSERT INTO job_revisions (job_id, revision, snapshot_json, history_entry_json) VALUES (?, ?, ?, ?)',
        jobId,
        nextJob.revision,
        JSON.stringify(nextJob.snapshot),
        entry ? JSON.stringify(entry) : null,
      );
      storage.sql.exec(
        'INSERT INTO job_operations (job_id, op_id, content_hash, ack_json, created_at) VALUES (?, ?, ?, ?, ?)',
        jobId,
        request.opId,
        request.contentHash,
        JSON.stringify(submitted.result),
        nowIso,
      );

      return {
        status: 'accepted',
        ack: submitted.result,
        snapshot: nextJob.snapshot,
        entry,
        replayed: false,
        warranty: warrantyAt(nextJob),
      };
    });
  }

  function readDocumentRecord(jobId: string, documentId: string): StoredDocumentRecord | null {
    requireId(jobId);
    if (!isDocumentId(documentId)) throw new Error('invalid_id');
    const row = storage.sql.exec<DocumentRow>(
      'SELECT document_id, name, media_type, byte_length, sha256, r2_key, created_at FROM job_documents WHERE job_id = ? AND document_id = ?',
      jobId,
      documentId,
    ).toArray()[0];
    if (!row) return null;
    return {
      document: {
        id: row.document_id,
        name: row.name,
        mediaType: row.media_type,
        byteLength: row.byte_length,
        sha256: row.sha256,
      },
      r2Key: row.r2_key,
      createdAt: row.created_at,
    };
  }

  function commitDocumentRecord(jobId: string, document: JobDocument, r2Key: string, at: string): JobDocument {
    requireId(jobId);
    if (!isDocumentId(document.id)) throw new Error('invalid_id');
    return transaction(() => {
      if (!readJobRow(jobId)) throw new OperationFailure('unknown_job', `No job has the ID ${jobId}.`);
      const existing = readDocumentRecord(jobId, document.id);
      if (existing) {
        const same = existing.document.name === document.name
          && existing.document.mediaType === document.mediaType
          && existing.document.byteLength === document.byteLength
          && existing.document.sha256 === document.sha256;
        if (!same) throw new Error('document_id_exists');
        return existing.document;
      }
      storage.sql.exec(
        'INSERT INTO job_documents (job_id, document_id, name, media_type, byte_length, sha256, r2_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        jobId,
        document.id,
        document.name,
        document.mediaType,
        document.byteLength,
        document.sha256,
        r2Key,
        at,
      );
      return document;
    });
  }

  function readAppearanceState(): { revision: number; choice: AppearanceChoice; journal: Record<string, AppearanceJournalEntry> } {
    const row = storage.sql.exec<AppearanceRow>(
      'SELECT revision, choice_json, journal_json FROM appearance_state WHERE singleton = 1',
    ).toArray()[0];
    if (!row) return { revision: 1, choice: { ...defaultChoice }, journal: {} };
    return {
      revision: row.revision,
      choice: parseJson<AppearanceChoice>(row.choice_json),
      journal: parseJson<Record<string, AppearanceJournalEntry>>(row.journal_json),
    };
  }

  function readScheduleRow(jobId: string): ScheduleRow | null {
    return storage.sql.exec<ScheduleRow>(
      'SELECT job_id, revision, document_json FROM schedules WHERE job_id = ?',
      jobId,
    ).toArray()[0] ?? null;
  }

  function replaySchedule(jobId: string, requestId: string, contentHash: string): ScheduleApplyResult | null {
    const req = storage.sql.exec<ScheduleRequestRow>(
      'SELECT request_id, base_revision, revision, content_hash FROM schedule_requests WHERE job_id = ? AND request_id = ?',
      jobId,
      requestId,
    ).toArray()[0];
    if (!req) return null;
    if (req.content_hash !== contentHash) return { status: 'rejected', reason: 'request_id_reused' };
    const revRow = storage.sql.exec<ScheduleRevisionRow>(
      'SELECT revision, document_json, history_entry_json FROM schedule_revisions WHERE job_id = ? AND revision = ?',
      jobId,
      req.revision,
    ).toArray()[0];
    if (!revRow) throw new Error('store_damaged');
    const prevRow = req.revision > 1
      ? storage.sql.exec<ScheduleRevisionRow>(
        'SELECT revision, document_json, history_entry_json FROM schedule_revisions WHERE job_id = ? AND revision = ?',
        jobId,
        req.revision - 1,
      ).toArray()[0]
      : undefined;
    const ack: ScheduleAck = {
      requestId: req.request_id,
      baseRevision: req.base_revision,
      revision: req.revision,
      contentHash: req.content_hash,
    };
    return {
      status: 'accepted',
      ack,
      document: parseJson<ScheduleDocument>(revRow.document_json),
      previous: prevRow ? parseJson<ScheduleDocument>(prevRow.document_json) : null,
      entry: parseJson<ScheduleReadHistoryEntry>(revRow.history_entry_json),
      replayed: true,
    };
  }

  const schedules: ScheduleStorePort = {
    read(jobId) {
      requireId(jobId);
      const row = readScheduleRow(jobId);
      if (!row) return null;
      const historyRows = storage.sql.exec<Pick<ScheduleRevisionRow, 'history_entry_json'>>(
        'SELECT history_entry_json FROM schedule_revisions WHERE job_id = ? ORDER BY revision ASC',
        jobId,
      ).toArray();
      return {
        jobId,
        revision: row.revision,
        document: parseJson<ScheduleDocument>(row.document_json),
        history: historyRows.map((entry) => parseJson<ScheduleReadHistoryEntry>(entry.history_entry_json)),
      };
    },
    readRevision(jobId, revision) {
      requireId(jobId);
      if (!Number.isSafeInteger(revision) || revision < 1) return null;
      const row = storage.sql.exec<ScheduleRevisionRow>(
        'SELECT revision, document_json, history_entry_json FROM schedule_revisions WHERE job_id = ? AND revision = ?',
        jobId,
        revision,
      ).toArray()[0];
      if (!row) return null;
      return {
        revision: row.revision,
        document: parseJson<ScheduleDocument>(row.document_json),
        entry: parseJson<ScheduleReadHistoryEntry>(row.history_entry_json),
      };
    },
    create(jobId, request, build) {
      requireId(jobId);
      requireId(request.requestId);
      return transaction(() => {
        const existing = readScheduleRow(jobId);
        if (existing) {
          return replaySchedule(jobId, request.requestId, request.contentHash) ?? { status: 'rejected', reason: 'schedule_exists' };
        }
        const document = build();
        const storedDocument = structuredClone(document);
        const ack: ScheduleAck = { requestId: request.requestId, baseRevision: 0, revision: 1, contentHash: request.contentHash };
        const entry: ScheduleReadHistoryEntry = { requestId: request.requestId, revision: 1, ...request.meta };
        const serializedDocument = JSON.stringify(storedDocument);
        const serializedEntry = JSON.stringify(entry);
        storage.sql.exec(
          'INSERT INTO schedules (job_id, revision, document_json, updated_at) VALUES (?, ?, ?, ?)',
          jobId,
          1,
          serializedDocument,
          request.meta.at,
        );
        storage.sql.exec(
          'INSERT INTO schedule_revisions (job_id, revision, document_json, history_entry_json) VALUES (?, ?, ?, ?)',
          jobId,
          1,
          serializedDocument,
          serializedEntry,
        );
        storage.sql.exec(
          'INSERT INTO schedule_requests (job_id, request_id, base_revision, revision, content_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          jobId,
          request.requestId,
          0,
          1,
          request.contentHash,
          request.meta.at,
        );
        return { status: 'accepted', ack, document: storedDocument, previous: null, entry, replayed: false };
      });
    },
    apply(jobId, request, next) {
      requireId(jobId);
      requireId(request.requestId);
      return transaction(() => {
        const row = readScheduleRow(jobId);
        if (!row) return { status: 'rejected', reason: 'unknown_schedule' };
        const replayed = replaySchedule(jobId, request.requestId, request.contentHash);
        if (replayed) return replayed;
        const currentDocument = parseJson<ScheduleDocument>(row.document_json);
        if (row.revision !== request.baseRevision) {
          return { status: 'conflict', serverRevision: row.revision, serverDocument: currentDocument };
        }
        const previous = structuredClone(currentDocument);
        const document = next(structuredClone(currentDocument));
        const storedDocument = structuredClone(document);
        const nextRevision = row.revision + 1;
        const ack: ScheduleAck = {
          requestId: request.requestId,
          baseRevision: request.baseRevision,
          revision: nextRevision,
          contentHash: request.contentHash,
        };
        const entry: ScheduleReadHistoryEntry = { requestId: request.requestId, revision: nextRevision, ...request.meta };
        const serializedDocument = JSON.stringify(storedDocument);
        const serializedEntry = JSON.stringify(entry);
        storage.sql.exec(
          'UPDATE schedules SET revision = ?, document_json = ?, updated_at = ? WHERE job_id = ?',
          nextRevision,
          serializedDocument,
          request.meta.at,
          jobId,
        );
        storage.sql.exec(
          'INSERT INTO schedule_revisions (job_id, revision, document_json, history_entry_json) VALUES (?, ?, ?, ?)',
          jobId,
          nextRevision,
          serializedDocument,
          serializedEntry,
        );
        storage.sql.exec(
          'INSERT INTO schedule_requests (job_id, request_id, base_revision, revision, content_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          jobId,
          request.requestId,
          request.baseRevision,
          nextRevision,
          request.contentHash,
          request.meta.at,
        );
        return { status: 'accepted', ack, document: storedDocument, previous, entry, replayed: false };
      });
    },
  };

  function readDrawsBookRow(jobId: string): DrawsBookRow | null {
    return storage.sql.exec<DrawsBookRow>(
      'SELECT job_id, revision, book_json FROM draws_books WHERE job_id = ?',
      jobId,
    ).toArray()[0] ?? null;
  }

  function readDrawsRecord(jobId: string): DrawsRecord | null {
    requireDrawsId(jobId);
    const row = readDrawsBookRow(jobId);
    if (!row) return null;
    const book = parseJson<DrawBook>(row.book_json);
    const revRows = storage.sql.exec<DrawsRevisionRow>(
      'SELECT revision, book_json, history_entry_json FROM draws_revisions WHERE job_id = ? ORDER BY revision ASC',
      jobId,
    ).toArray();
    const reqRows = storage.sql.exec<DrawsRequestRow>(
      'SELECT request_id, operation, payload_hash, base_revision, revision, data_json FROM draws_requests WHERE job_id = ?',
      jobId,
    ).toArray();
    const snapshots = ownTable<DrawBook>();
    const history: DrawsHistoryEntry[] = [];
    for (const rev of revRows) {
      snapshots[String(rev.revision)] = parseJson<DrawBook>(rev.book_json);
      history.push(parseJson<DrawsHistoryEntry>(rev.history_entry_json));
    }
    const journal = ownTable<DrawsJournalEntry>();
    for (const req of reqRows) {
      journal[req.request_id] = {
        operation: req.operation,
        payloadHash: req.payload_hash,
        revision: req.revision,
        baseRevision: req.base_revision,
        data: parseJson<unknown>(req.data_json),
      };
    }
    return restoreDrawsRecord({ revision: row.revision, book, journal, history, snapshots });
  }

  function writeDraws(
    jobId: string,
    request: DrawsWriteRequest,
    baseRevision: number | null,
    change: (current: DrawsRecord | null) => DrawsChange,
  ): DrawsApplyResult {
    requireDrawsId(jobId);
    requireDrawsId(request.requestId);
    return transaction(() => {
      const current = readDrawsRecord(jobId);
      const earlier = current ? ownValue(current.journal, request.requestId) : undefined;
      if (current && earlier) {
        if (earlier.payloadHash !== request.contentHash || earlier.operation !== request.meta.operation) {
          return { status: 'rejected', reason: 'request_id_reused' };
        }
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
      if (current) freezeCostPlusPrices(current.book);
      const next = change(current);
      freezeCostPlusPrices(next.book);
      const storedBook = structuredClone(next.book);
      const revision = (current?.revision ?? 0) + 1;
      const entry: DrawsHistoryEntry = {
        requestId: request.requestId,
        operation: request.meta.operation,
        revision,
        actor: request.meta.actor,
        at: request.meta.at,
      };
      const serializedBook = JSON.stringify(storedBook);
      const serializedEntry = JSON.stringify(entry);
      const serializedData = JSON.stringify(next.data === undefined ? null : next.data);
      if (current) {
        storage.sql.exec(
          'UPDATE draws_books SET revision = ?, book_json = ?, updated_at = ? WHERE job_id = ?',
          revision,
          serializedBook,
          request.meta.at,
          jobId,
        );
      } else {
        storage.sql.exec(
          'INSERT INTO draws_books (job_id, revision, book_json, updated_at) VALUES (?, ?, ?, ?)',
          jobId,
          revision,
          serializedBook,
          request.meta.at,
        );
      }
      storage.sql.exec(
        'INSERT INTO draws_revisions (job_id, revision, book_json, history_entry_json) VALUES (?, ?, ?, ?)',
        jobId,
        revision,
        serializedBook,
        serializedEntry,
      );
      storage.sql.exec(
        'INSERT INTO draws_requests (job_id, request_id, operation, payload_hash, base_revision, revision, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        jobId,
        request.requestId,
        request.meta.operation,
        request.contentHash,
        baseRevision,
        revision,
        serializedData,
        request.meta.at,
      );
      return {
        status: 'accepted',
        replayed: false,
        requestId: request.requestId,
        baseRevision,
        revision,
        latestRevision: revision,
        entry,
        data: next.data,
        book: storedBook,
        bookRevision: revision,
      };
    });
  }

  const draws: DrawsStorePort = {
    read: readDrawsRecord,
    jobIds() {
      return storage.sql.exec<{ job_id: string }>('SELECT job_id FROM draws_books ORDER BY job_id ASC').toArray().map((row) => row.job_id);
    },
    readRevision(jobId, revision) {
      requireDrawsId(jobId);
      if (!Number.isSafeInteger(revision) || revision < 1) return null;
      const record = readDrawsRecord(jobId);
      if (!record) return null;
      const book = revisionBook(record, revision);
      if (!book) return null;
      return { revision, book, entry: record.history.find((item) => item.revision === revision) ?? null };
    },
    create(jobId, request, build) {
      return writeDraws(jobId, request, null, () => build());
    },
    apply(jobId, request, next) {
      return writeDraws(jobId, request, request.baseRevision, (current) => next((current as DrawsRecord).book));
    },
    writeBillDocument() {
      throw new OperationFailure('operation_not_hosted_yet', 'Uploading vendor bill or history files is not enabled in the hosted workspace yet.');
    },
    readBillDocument() {
      return null;
    },
  };

  function readKeptPaperRecord(sha256: string): StoredKeptPaperRecord | null {
    requireSha256(sha256);
    const row = storage.sql.exec<KeptPaperRow>(
      'SELECT sha256, file_name, media_type, byte_length, layout_json, preview_sha256, preview_json, r2_key, created_at FROM kept_papers WHERE sha256 = ?',
      sha256,
    ).toArray()[0];
    if (!row) return null;
    if (row.media_type !== 'application/pdf') {
      throw new OperationFailure('paper_file_damaged', 'The kept paper record has an unexpected media type.', { sha256 });
    }
    try {
      return {
        sha256: row.sha256,
        fileName: row.file_name,
        mediaType: 'application/pdf',
        byteLength: row.byte_length,
        layout: JSON.parse(row.layout_json) as PaperLayout,
        previewSha256: row.preview_sha256,
        preview: row.preview_json === null ? null : (JSON.parse(row.preview_json) as PaperPreviewSource),
        r2Key: row.r2_key,
        createdAt: row.created_at,
      };
    } catch {
      throw new OperationFailure('paper_file_damaged', 'The kept paper metadata is damaged.', { sha256 });
    }
  }

  function commitKeptPaperRecord(record: StoredKeptPaperRecord): StoredKeptPaperRecord {
    requireSha256(record.sha256);
    if (record.previewSha256 !== null) requireSha256(record.previewSha256);
    return transaction(() => {
      const existing = readKeptPaperRecord(record.sha256);
      if (existing) {
        const same = existing.mediaType === record.mediaType
          && existing.byteLength === record.byteLength
          && canonicalJson(existing.layout) === canonicalJson(record.layout)
          && existing.previewSha256 === record.previewSha256
          && (existing.preview === null ? null : JSON.stringify(existing.preview))
            === (record.preview === null ? null : JSON.stringify(record.preview))
          && existing.r2Key === record.r2Key;
        if (!same) {
          throw new OperationFailure('paper_file_damaged', 'The kept paper metadata does not match the stored file.', { sha256: record.sha256 });
        }
        return existing;
      }
      storage.sql.exec(
        'INSERT INTO kept_papers (sha256, file_name, media_type, byte_length, layout_json, preview_sha256, preview_json, r2_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        record.sha256,
        record.fileName,
        record.mediaType,
        record.byteLength,
        JSON.stringify(record.layout),
        record.previewSha256,
        record.preview === null ? null : JSON.stringify(record.preview),
        record.r2Key,
        record.createdAt,
      );
      return record;
    });
  }

  function readDrawsFileRecord(jobId: string, sha256: string): StoredDrawsFileRecord | null {
    requireDrawsId(jobId);
    requireSha256(sha256);
    const row = storage.sql.exec<DrawsFileRow>(
      'SELECT job_id, sha256, byte_length, r2_key, created_at FROM draws_files WHERE job_id = ? AND sha256 = ?',
      jobId,
      sha256,
    ).toArray()[0];
    if (!row) return null;
    return {
      jobId: row.job_id,
      sha256: row.sha256,
      byteLength: row.byte_length,
      r2Key: row.r2_key,
      createdAt: row.created_at,
    };
  }

  function commitDrawsFileRecord(
    jobId: string,
    sha256: string,
    byteLength: number,
    r2Key: string,
    at: string,
  ): StoredDrawsFileRecord {
    requireDrawsId(jobId);
    requireSha256(sha256);
    return transaction(() => {
      const existing = readDrawsFileRecord(jobId, sha256);
      if (existing) {
        if (existing.byteLength !== byteLength || existing.r2Key !== r2Key) {
          throw new Error('store_damaged');
        }
        return existing;
      }
      storage.sql.exec(
        'INSERT INTO draws_files (job_id, sha256, byte_length, r2_key, created_at) VALUES (?, ?, ?, ?, ?)',
        jobId,
        sha256,
        byteLength,
        r2Key,
        at,
      );
      return { jobId, sha256, byteLength, r2Key, createdAt: at };
    });
  }

  function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function readWordingState(): WordingDatabaseView {
    const row = storage.sql.exec<WordingStateRow>(
      'SELECT revision, waiver_on_every_draw, papers_json, lists_json FROM wording_state WHERE singleton = 1',
    ).toArray()[0];
    if (!row) {
      return { revision: 1, waiverOnEveryDraw: false, papers: {}, lists: {} };
    }
    if (
      !Number.isSafeInteger(row.revision)
      || row.revision < 1
      || (row.waiver_on_every_draw !== 0 && row.waiver_on_every_draw !== 1)
    ) {
      throw new Error('store_damaged');
    }
    const papers = parseJson<unknown>(row.papers_json);
    const lists = parseJson<unknown>(row.lists_json);
    if (!isPlainRecord(papers) || !isPlainRecord(lists)) {
      throw new Error('store_damaged');
    }
    return {
      revision: row.revision,
      waiverOnEveryDraw: row.waiver_on_every_draw === 1,
      papers: papers as Partial<Record<PaperId, PaperEntry>>,
      lists: lists as { [exclusionsId]?: ListEntry },
    };
  }

  function readWordingHistory(): WordingHistoryEntry[] {
    const rows = storage.sql.exec<WordingHistoryRow>(
      'SELECT revision, request_id, operation, actor_json, at, previous_json FROM wording_history ORDER BY revision ASC',
    ).toArray();
    return rows.map((row) => ({
      revision: row.revision,
      requestId: row.request_id,
      operation: row.operation,
      actor: parseJson<Actor>(row.actor_json),
      at: row.at,
      previous: parseJson<WordingHistoryEntry['previous']>(row.previous_json),
    }));
  }

  const wording: WordingStorePort = {
    read: () => readWordingState(),
    peek: () => readWordingState(),
    write(request, change): WordingWriteResult {
      return transaction(() => {
        const earlier = storage.sql.exec<WordingRequestRow>(
          'SELECT request_id, hash, result_json FROM wording_requests WHERE request_id = ?',
          request.requestId,
        ).toArray()[0];
        if (earlier) {
          if (earlier.hash !== request.hash) {
            throw new OperationFailure('request_id_reused', 'This requestId was already used for a different request. Nothing was saved.');
          }
          const saved = parseJson<{ history: WordingWriteEntry; data: WordingWriteResult['data'] }>(earlier.result_json);
          return {
            status: 'accepted',
            replayed: true,
            requestId: request.requestId,
            revision: saved.history.revision,
            history: saved.history,
            data: saved.data,
          };
        }
        const current = readWordingState();
        if (request.baseRevision !== current.revision) {
          throw new OperationFailure('stale_base_revision', 'Document wording changed. Reload it before saving.', {
            serverRevision: current.revision,
          });
        }
        const working: WordingContents = {
          papers: structuredClone(current.papers),
          lists: structuredClone(current.lists),
          waiverOnEveryDraw: current.waiverOnEveryDraw,
        };
        const enabledBefore = working.waiverOnEveryDraw;
        const previous = change(working);
        const nextRevision = current.revision + 1;
        const nextDatabase: WordingDatabaseView = {
          revision: nextRevision,
          waiverOnEveryDraw: working.waiverOnEveryDraw,
          papers: working.papers,
          lists: working.lists,
        };
        const history: WordingWriteEntry = {
          requestId: request.requestId,
          operation: request.operation,
          actor: request.actor,
          at: request.at,
          revision: nextRevision,
        };
        const result = {
          history,
          data: {
            ...wordingStatusView(nextDatabase),
            waiverEnabled: !enabledBefore && working.waiverOnEveryDraw && request.operation === 'documents.load_wording',
          },
        };
        storage.sql.exec(
          `INSERT INTO wording_state (singleton, revision, waiver_on_every_draw, papers_json, lists_json, updated_at)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT(singleton) DO UPDATE SET
             revision = excluded.revision,
             waiver_on_every_draw = excluded.waiver_on_every_draw,
             papers_json = excluded.papers_json,
             lists_json = excluded.lists_json,
             updated_at = excluded.updated_at`,
          nextRevision,
          working.waiverOnEveryDraw ? 1 : 0,
          JSON.stringify(working.papers),
          JSON.stringify(working.lists),
          request.at,
        );
        storage.sql.exec(
          'INSERT INTO wording_history (revision, request_id, operation, actor_json, at, previous_json) VALUES (?, ?, ?, ?, ?, ?)',
          nextRevision,
          request.requestId,
          request.operation,
          JSON.stringify(request.actor),
          request.at,
          JSON.stringify(previous),
        );
        storage.sql.exec(
          'INSERT INTO wording_requests (request_id, hash, result_json, created_at) VALUES (?, ?, ?, ?)',
          request.requestId,
          request.hash,
          JSON.stringify(result),
          request.at,
        );
        return {
          status: 'accepted',
          replayed: false,
          requestId: request.requestId,
          revision: nextRevision,
          history,
          data: result.data,
        };
      });
    },
  };

  function readStoredBillingSettings(): StoredBillingSettings {
    const row = storage.sql.exec<BillingSettingsRow>(
      'SELECT revision, settings_json FROM billing_settings WHERE singleton = 1',
    ).toArray()[0];
    if (!row) return defaultSettings();
    const parsed = parseJson<unknown>(row.settings_json);
    if (
      !isPlainRecord(parsed)
      || !Number.isSafeInteger(row.revision)
      || row.revision < 1
      || parsed.revision !== row.revision
      || typeof parsed.prefix !== 'string'
      || typeof parsed.nextNumber !== 'number'
      || !Number.isSafeInteger(parsed.nextNumber)
      || parsed.nextNumber < 1
      || !isPlainRecord(parsed.business)
    ) {
      throw new Error('store_damaged');
    }
    return storedSettings(parsed as unknown as LegacyBillingSettings);
  }

  function readBillingSettingsRequest(requestId: string): StoredBillingSettingsRequest | null {
    const row = storage.sql.exec<BillingSettingsRequestRow>(
      'SELECT request_id, operation, payload_hash, subject, revision, data_json FROM billing_settings_requests WHERE request_id = ?',
      requestId,
    ).toArray()[0];
    if (!row) return null;
    return {
      requestId: row.request_id,
      operation: row.operation,
      payloadHash: row.payload_hash,
      subject: row.subject,
      revision: row.revision,
      data: parseJson<unknown>(row.data_json),
    };
  }

  function readBillingSettingsHistory(): BillingSettingsHistoryEntry[] {
    const rows = storage.sql.exec<BillingSettingsHistoryRow>(
      'SELECT request_id, operation, actor_json, at, subject, revision FROM billing_settings_history ORDER BY seq ASC',
    ).toArray();
    return rows.map((row) => ({
      requestId: row.request_id,
      operation: row.operation,
      actor: parseJson<Actor>(row.actor_json),
      at: row.at,
      subject: row.subject,
      revision: row.revision,
    }));
  }

  function readLogoRecord(sha256: string): StoredLogoRecord | null {
    requireSha256(sha256);
    const row = storage.sql.exec<BillingLogoRow>(
      'SELECT sha256, media_type, byte_length, width, height, r2_key, created_at FROM billing_logos WHERE sha256 = ?',
      sha256,
    ).toArray()[0];
    if (!row) return null;
    if (row.media_type !== 'image/png' && row.media_type !== 'image/jpeg') {
      throw new OperationFailure('logo_digest_mismatch', 'The stored logo record has an unexpected image type.');
    }
    return {
      sha256: row.sha256,
      mediaType: row.media_type,
      byteLength: row.byte_length,
      width: row.width,
      height: row.height,
      r2Key: row.r2_key,
      createdAt: row.created_at,
    };
  }

  function commitLogoRecord(record: StoredLogoRecord): StoredLogoRecord {
    requireSha256(record.sha256);
    return transaction(() => {
      const existing = readLogoRecord(record.sha256);
      if (existing) {
        const same = existing.mediaType === record.mediaType
          && existing.byteLength === record.byteLength
          && existing.width === record.width
          && existing.height === record.height
          && existing.r2Key === record.r2Key;
        if (!same) {
          throw new OperationFailure('logo_digest_mismatch', 'The stored logo metadata does not match the verified image.');
        }
        return existing;
      }
      storage.sql.exec(
        'INSERT INTO billing_logos (sha256, media_type, byte_length, width, height, r2_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        record.sha256,
        record.mediaType,
        record.byteLength,
        record.width,
        record.height,
        record.r2Key,
        record.createdAt,
      );
      return record;
    });
  }

  const billingSettings: BillingSettingsStorePort = {
    readSettings: (at) => settingsWithWording(readStoredBillingSettings(), wording.read(at)),
    readStoredSettings: readStoredBillingSettings,
    readWording: (at) => wording.read(at),
    writeSettings(request, change) {
      return transaction(() => {
        const earlier = readBillingSettingsRequest(request.requestId);
        if (earlier) {
          if (earlier.payloadHash !== request.contentHash || earlier.operation !== request.meta.operation) {
            return { status: 'rejected', reason: 'request_id_reused' };
          }
          const historyRow = storage.sql.exec<BillingSettingsHistoryRow>(
            'SELECT request_id, operation, actor_json, at, subject, revision FROM billing_settings_history WHERE request_id = ? ORDER BY seq ASC LIMIT 1',
            request.requestId,
          ).toArray()[0];
          const entry: BillingSettingsHistoryEntry | null = historyRow
            ? {
                requestId: historyRow.request_id,
                operation: historyRow.operation,
                actor: parseJson<Actor>(historyRow.actor_json),
                at: historyRow.at,
                subject: historyRow.subject,
                revision: historyRow.revision,
              }
            : null;
          return {
            status: 'accepted',
            replayed: true,
            requestId: request.requestId,
            subject: earlier.subject,
            revision: earlier.revision,
            entry,
            data: earlier.data,
          };
        }
        const current = readStoredBillingSettings();
        const next = change(structuredClone(current));
        const normalized = storedSettings(next.settings);
        const entry: BillingSettingsHistoryEntry = {
          requestId: request.requestId,
          operation: request.meta.operation,
          actor: request.meta.actor,
          at: request.meta.at,
          subject: 'settings',
          revision: next.revision,
        };
        storage.sql.exec(
          `INSERT INTO billing_settings (singleton, revision, settings_json, updated_at)
           VALUES (1, ?, ?, ?)
           ON CONFLICT(singleton) DO UPDATE SET
             revision = excluded.revision,
             settings_json = excluded.settings_json,
             updated_at = excluded.updated_at`,
          normalized.revision,
          JSON.stringify(normalized),
          request.meta.at,
        );
        storage.sql.exec(
          'INSERT INTO billing_settings_requests (request_id, operation, payload_hash, subject, revision, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          request.requestId,
          request.meta.operation,
          request.contentHash,
          'settings',
          next.revision,
          JSON.stringify(next.data === undefined ? null : next.data),
          request.meta.at,
        );
        storage.sql.exec(
          'INSERT INTO billing_settings_history (request_id, operation, actor_json, at, subject, revision) VALUES (?, ?, ?, ?, ?, ?)',
          entry.requestId,
          entry.operation,
          JSON.stringify(entry.actor),
          entry.at,
          entry.subject,
          entry.revision,
        );
        return {
          status: 'accepted',
          replayed: false,
          requestId: request.requestId,
          subject: 'settings',
          revision: next.revision,
          entry,
          data: next.data,
        };
      });
    },
    storeLogo() {
      throw new OperationFailure('logo_save_busy', 'The business logo must be stored and verified in private R2 custody before SQLite commit.');
    },
    readLogo() {
      throw new OperationFailure('logo_unavailable', 'The stored business logo must be prefetched and verified from private R2 custody.');
    },
  };

  return {
    workspaceId,
    directory: `cloudflare-do:${workspaceId}`,
    transaction,
    createJob(jobId, snapshot, meta, warranty) {
      requireId(jobId);
      return transaction(() => {
        const existing = readJobRow(jobId);
        if (existing) {
          return {
            created: false,
            revision: existing.revision,
            snapshot: parseJson<JobSnapshot>(existing.snapshot_json),
          };
        }
        const stored = structuredClone(snapshot);
        stored.jobId = jobId;
        const job = createServerJob(stored, meta, warranty);
        const nowIso = meta?.at ?? new Date().toISOString();
        storage.sql.exec(
          'INSERT INTO jobs (job_id, revision, snapshot_json, created_by_json, created_at, warranty_changes_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          jobId,
          job.revision,
          JSON.stringify(job.snapshot),
          job.createdBy ? JSON.stringify(job.createdBy) : null,
          job.createdAt ?? null,
          JSON.stringify(job.warrantyChanges ?? {}),
          nowIso,
        );
        storage.sql.exec(
          'INSERT INTO job_revisions (job_id, revision, snapshot_json, history_entry_json) VALUES (?, ?, ?, ?)',
          jobId,
          1,
          JSON.stringify(job.snapshot),
          null,
        );
        return { created: true, revision: 1, snapshot: stored };
      });
    },
    readJob(jobId) {
      requireId(jobId);
      const row = readJobRow(jobId);
      if (!row) return null;
      const snapshot = parseJson<JobSnapshot>(row.snapshot_json);
      const history = loadHistory(jobId);
      const job: StoredJob = { revision: row.revision, snapshot, history };
      if (row.created_by_json) job.createdBy = parseJson<Actor>(row.created_by_json);
      if (row.created_at) job.createdAt = row.created_at;
      const warrantyChanges = parseJson<Record<string, JobWarranty | null>>(row.warranty_changes_json);
      const warranty = warrantyAt({ revision: row.revision, snapshot, operations: {}, history, warrantyChanges });
      if (warranty) job.warranty = warranty;
      return job;
    },
    listJobs() {
      const rows = storage.sql.exec<JobRow>(
        'SELECT job_id, revision, snapshot_json, created_by_json, created_at, warranty_changes_json FROM jobs ORDER BY job_id ASC',
      ).toArray();
      return rows.map((row) => {
        const snapshot = parseJson<JobSnapshot>(row.snapshot_json);
        const warrantyChanges = parseJson<Record<string, JobWarranty | null>>(row.warranty_changes_json);
        const warranty = warrantyAt({ revision: row.revision, snapshot, operations: {}, history: [], warrantyChanges });
        return {
          jobId: snapshot.jobId,
          customerName: snapshot.customerName,
          siteLabel: snapshot.siteLabel,
          ...(warranty ? { warranty } : {}),
        };
      });
    },
    readRevision(jobId, revision) {
      requireId(jobId);
      if (!Number.isSafeInteger(revision) || revision < 1) return null;
      const row = readJobRow(jobId);
      if (!row || revision > row.revision) return null;
      const revRow = storage.sql.exec<RevisionRow>(
        'SELECT revision, snapshot_json, history_entry_json FROM job_revisions WHERE job_id = ? AND revision = ?',
        jobId,
        revision,
      ).toArray()[0];
      if (!revRow) return null;
      const snapshot = parseJson<JobSnapshot>(revRow.snapshot_json);
      const entry = revRow.history_entry_json ? parseJson<HistoryEntry>(revRow.history_entry_json) : null;
      const found: NonNullable<ReturnType<JobStore['readRevision']>> = { revision, snapshot, entry };
      if (revision === 1 && row.created_by_json) found.createdBy = parseJson<Actor>(row.created_by_json);
      const warrantyChanges = parseJson<Record<string, JobWarranty | null>>(row.warranty_changes_json);
      const warranty = warrantyAt({ revision: row.revision, snapshot, operations: {}, history: [], warrantyChanges }, revision);
      if (warranty) found.warranty = warranty;
      return found;
    },
    apply,
    submit(jobId, request, meta, prepare): SubmitResult {
      const contentHash = hashBytes(
        new TextEncoder().encode(canonicalJson({ snapshot: request.snapshot, baseRevision: request.baseRevision, actor: meta?.actor ?? null })),
      );
      const result = apply(
        jobId,
        { opId: request.opId, baseRevision: request.baseRevision, contentHash, meta },
        (current) => (prepare ? prepare(current) : request.snapshot),
      );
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
      const rows = storage.sql.exec<RevisionRow>(
        'SELECT revision, snapshot_json, history_entry_json FROM job_revisions WHERE job_id = ? ORDER BY revision DESC',
        jobId,
      ).toArray();
      return rows.map((row) => ({ revision: row.revision, snapshot: parseJson<JobSnapshot>(row.snapshot_json) }));
    },
    stageDocument() {
      throw new Error('use_r2_document_custody');
    },
    commitDocument() {
      throw new Error('use_r2_document_custody');
    },
    putDocument() {
      throw new Error('use_r2_document_custody');
    },
    readDocument() {
      return null;
    },
    readDocumentRecord,
    commitDocumentRecord,
    draws,
    readKeptPaperRecord,
    commitKeptPaperRecord,
    readDrawsFileRecord,
    commitDrawsFileRecord,
    billingSettings,
    readBillingSettingsRequest,
    readBillingSettingsHistory,
    readLogoRecord,
    approvedSources: approvedSourceStore(storage),
    commitLogoRecord,
    wording,
    readWordingHistory,
    schedules,
    listAppearance(): ThemeList {
      const state = readAppearanceState();
      return { revision: state.revision, choice: state.choice, themes: [...starterThemes] };
    },
    chooseAppearance(write) {
      if (!themeModes.includes(write.mode)) {
        throw new OperationFailure('invalid_input', 'mode must be system, light or dark.');
      }
      return transaction(() => {
        const state = readAppearanceState();
        const prior = Object.hasOwn(state.journal, write.requestId) ? state.journal[write.requestId] : undefined;
        if (prior) {
          if (prior.hash !== write.hash) {
            throw new OperationFailure('request_id_reused', 'This requestId was already used for a different request.');
          }
          return { revision: prior.revision, choice: prior.choice, requestId: write.requestId, replayed: true };
        }
        if (state.revision !== write.baseRevision) {
          throw new OperationFailure('stale_base_revision', `Appearance is at revision ${state.revision}, not ${write.baseRevision}.`, {
            baseRevision: write.baseRevision,
            serverRevision: state.revision,
          });
        }
        const nextTheme = write.theme ?? state.choice.theme;
        if (!starterIds.has(nextTheme)) {
          throw new OperationFailure('unknown_theme', 'That theme is unavailable. Read theme.list for the available themes.');
        }
        const nextRevision = state.revision + 1;
        const nextChoice: AppearanceChoice = { mode: write.mode, theme: nextTheme };
        const nextJournal = {
          ...state.journal,
          [write.requestId]: { hash: write.hash, revision: nextRevision, choice: nextChoice },
        };
        storage.sql.exec(
          `INSERT INTO appearance_state (singleton, revision, choice_json, journal_json)
           VALUES (1, ?, ?, ?)
           ON CONFLICT(singleton) DO UPDATE SET revision = excluded.revision, choice_json = excluded.choice_json, journal_json = excluded.journal_json`,
          nextRevision,
          JSON.stringify(nextChoice),
          JSON.stringify(nextJournal),
        );
        return { revision: nextRevision, choice: nextChoice, requestId: write.requestId, replayed: false };
      });
    },
  };
}
