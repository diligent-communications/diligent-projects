import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, unlinkSync, writeSync,
  type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';

// Custody of the stage the Jobs, Draws, Billing, document wording, Appearance and Schedule stores and the device-edits
// mailbox write before they replace jobs.json, draws.json, billing.json, wording.json, theme.json, schedules.json and
// device-edits.json.
//
// Each save writes its own stage `<file>.<uuid>.tmp` (created exclusively and flushed) and then records its ownership
// beside it, in `.staging-jobs+<uuid>`, `.staging-draws+<uuid>`, `.staging-billing+<uuid>`, `.staging-wording+<uuid>`,
// `.staging-theme+<uuid>`, `.staging-schedules+<uuid>` or `.staging-device-edits+<uuid>`: length, SHA-256 and the stage's file identity taken when it was created. The stage then replaces its file with the shared bounded rename. When Windows still holds the stage after
// the last attempt, the save's own cleanup cannot remove it; the listening writer's startup and idle passes remove it
// once released, only while it still matches its record, checked again after the bytes are read. The record is retired
// only once its stage is gone. A stage is never published by recovery, only removed.
//
// A file with no record, including the fixed `<file>.tmp` of earlier versions and any lookalike, a damaged or
// mismatched record, or anything reached through a link stays where it is. Each save stages under a fresh name, so it
// never overwrites such a file and a held older stage never blocks the next save. Both names are left out of backups
// (`.tmp`, `.staging-`).

const uuidPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const maxRecordBytes = 1024;

/** One store's stage names: its file, record schema and record prefix. Each store's records name only its own stages. */
type StageKind = { file: string; schema: string; recordPrefix: string; recordName: RegExp };
const kind = (file: string, schema: string, store: string): StageKind => ({
  file, schema, recordPrefix: `.staging-${store}+`, recordName: new RegExp(`^\\.staging-${store}\\+(${uuidPattern})$`),
});
const jobsKind = kind('jobs.json', 'jobs-stage/v1', 'jobs');
const drawsKind = kind('draws.json', 'draws-stage/v1', 'draws');
const billingKind = kind('billing.json', 'billing-stage/v1', 'billing');
const wordingKind = kind('wording.json', 'wording-stage/v1', 'wording');
const themeKind = kind('theme.json', 'theme-stage/v1', 'theme');
const scheduleKind = kind('schedules.json', 'schedules-stage/v1', 'schedules');
const mailboxKind = kind('device-edits.json', 'device-edits-stage/v1', 'device-edits');

type Record = { schema: string; uuid: string; byteLength: number; sha256: string; dev: string; ino: string };

/** What one pass did: owned stages settled (stage removed or already gone, record retired), and records kept. */
export type JobsStageRecovery = { removed: number; kept: number };
export type StoreStageRecovery = JobsStageRecovery;

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const plainFile = (info: BigIntStats | undefined): info is BigIntStats => !!info && info.isFile() && info.nlink === 1n;
const sameIdentity = (info: BigIntStats, owner: { dev: string; ino: string }) => String(info.dev) === owner.dev && String(info.ino) === owner.ino;
const stageName = (stageKind: StageKind, uuid: string) => `${stageKind.file}.${uuid}.tmp`;

/** The data folder itself, only when it is a real folder (not a link or junction). */
function realFolder(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** The file at `path` is the recorded stage: same identity and length, recorded SHA-256, unchanged after the read. */
function holdsBytes(path: string, owner: Record) {
  const info = stat(path);
  if (!plainFile(info) || !sameIdentity(info, owner) || info.size !== BigInt(owner.byteLength)) return false;
  const bytes = readFileSync(path);
  const after = stat(path);
  return bytes.length === owner.byteLength && digest(bytes) === owner.sha256
    && plainFile(after) && sameIdentity(after, owner) && after.size === info.size;
}

/**
 * Remove the record's stage while it is still exactly the recorded file, then retire the record. A stage that changed,
 * or that Windows still holds, stays with its record. Throws what removal throws.
 */
function settle(stageKind: StageKind, directory: string, record: Record, recordPath: string): 'retired' | 'kept' {
  if (!realFolder(directory)) return 'kept';
  const stage = join(directory, stageName(stageKind, record.uuid));
  if (stat(stage)) {
    if (!holdsBytes(stage, record)) return 'kept';
    unlinkSync(stage);
  }
  // The stage is gone (removed, or published as its file): nothing is left for this record to claim.
  unlinkSync(recordPath);
  return 'retired';
}

/** Read one record. Absent is undefined; anything that is not a whole record for its own name is 'damaged'. */
function readRecord(stageKind: StageKind, directory: string, name: string): Record | 'damaged' | undefined {
  const uuid = stageKind.recordName.exec(name)?.[1];
  if (!uuid) return 'damaged';
  const info = stat(join(directory, name));
  if (!info) return undefined;
  if (!plainFile(info) || info.size > BigInt(maxRecordBytes)) return 'damaged';
  let value: Partial<Record> | null;
  try {
    value = JSON.parse(readFileSync(join(directory, name), 'utf8')) as Partial<Record> | null;
  } catch (error) {
    if (error instanceof SyntaxError) return 'damaged';
    throw error;
  }
  if (!value || typeof value !== 'object' || value.schema !== stageKind.schema || value.uuid !== uuid
    || !Number.isSafeInteger(value.byteLength) || value.byteLength! < 1
    || typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)
    || typeof value.dev !== 'string' || !/^\d+$/.test(value.dev) || typeof value.ino !== 'string' || !/^\d+$/.test(value.ino)) return 'damaged';
  return value as Record;
}

/**
 * Settle every stage record of one store in the data folder. The listening writer calls this at startup and when
 * idle, between requests, so no save of that store is in progress. Never throws.
 */
function recoverStages(stageKind: StageKind, directory: string): StoreStageRecovery {
  const result = { removed: 0, kept: 0 };
  let names: string[];
  try {
    if (!realFolder(directory)) return result;
    names = readdirSync(directory);
  } catch {
    return result;
  }
  for (const name of names) {
    if (!name.startsWith(stageKind.recordPrefix)) continue;
    try {
      const record = readRecord(stageKind, directory, name);
      if (record === undefined) continue;
      if (record === 'damaged') {
        result.kept += 1;
        continue;
      }
      result[settle(stageKind, directory, record, join(directory, name)) === 'retired' ? 'removed' : 'kept'] += 1;
    } catch {
      // Still held, or no longer readable: kept for a later attempt.
      result.kept += 1;
    }
  }
  return result;
}

/**
 * Create `path` (never an existing file), take its identity, write all of `bytes` and flush them. If writing fails,
 * the file is removed only while it is still this call's file holding only the start of these bytes, checked again
 * after the read; the first error is thrown.
 */
function writeOwnedFile(path: string, bytes: Uint8Array): { dev: string; ino: string } {
  const fd = openSync(path, 'wx');
  let identity: { dev: string; ino: string } | undefined;
  let failure: { error: unknown } | undefined;
  try {
    const created = fstatSync(fd, { bigint: true });
    identity = { dev: String(created.dev), ino: String(created.ino) };
    for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
  } catch (error) {
    failure = { error };
  }
  try {
    closeSync(fd);
  } catch (error) {
    failure ??= { error };
  }
  if (!failure) return identity!;
  try {
    const info = stat(path);
    if (identity && plainFile(info) && sameIdentity(info, identity) && info.size <= BigInt(bytes.length)) {
      const start = readFileSync(path);
      const after = stat(path);
      if (start.equals(Buffer.from(bytes).subarray(0, start.length)) && plainFile(after) && sameIdentity(after, identity) && after.size === info.size) {
        unlinkSync(path);
      }
    }
  } catch {
    // Left in place: it was never published and nothing records it as owned.
  }
  throw failure.error;
}

export type JobsStage = {
  /** The stage to publish onto its file. */
  path: string;
  /** The stage became jobs.json: retire its record. Never throws. */
  published: () => void;
  /** The publish failed: remove the stage while it is provably this save's own, then its record. Never throws. */
  release: () => void;
};

export type StoreStage = JobsStage;

/**
 * Write one save's own stage in the data folder and record its ownership. Throws the first error, after removing
 * whatever it wrote that is provably its own; nothing it throws is a held final replacement.
 */
function stageDatabase(stageKind: StageKind, directory: string, text: string): StoreStage {
  const bytes = Buffer.from(text);
  const uuid = randomUUID();
  const path = join(directory, stageName(stageKind, uuid));
  const recordPath = join(directory, `${stageKind.recordPrefix}${uuid}`);
  const identity = writeOwnedFile(path, bytes);
  const record: Record = { schema: stageKind.schema, uuid, byteLength: bytes.length, sha256: digest(bytes), ...identity };
  try {
    writeOwnedFile(recordPath, Buffer.from(`${JSON.stringify(record)}\n`));
  } catch (error) {
    // No record names this stage, so remove it only while it is provably this save's file; otherwise it stays, unowned.
    try {
      if (holdsBytes(path, record)) unlinkSync(path);
    } catch {
      // Left in place.
    }
    throw error;
  }
  return {
    path,
    published() {
      try {
        if (!stat(path)) unlinkSync(recordPath);
      } catch {
        // Retired by the listener's next pass.
      }
    },
    release() {
      try {
        settle(stageKind, directory, record, recordPath);
      } catch {
        // Kept for the listener's startup and idle passes.
      }
    },
  };
}

/** The Jobs store's stage for jobs.json. */
export const stageJobsDatabase = (directory: string, text: string): JobsStage => stageDatabase(jobsKind, directory, text);
/** Reclaim released Jobs stages (startup and idle). Never throws. */
export const recoverJobsStages = (directory: string): JobsStageRecovery => recoverStages(jobsKind, directory);
/** The Draws store's stage for draws.json. */
export const stageDrawsDatabase = (directory: string, text: string): StoreStage => stageDatabase(drawsKind, directory, text);
/** Reclaim released Draws stages (startup and idle). Never throws. */
export const recoverDrawsStages = (directory: string): StoreStageRecovery => recoverStages(drawsKind, directory);
/** The Billing store's stage for billing.json. */
export const stageBillingDatabase = (directory: string, text: string): StoreStage => stageDatabase(billingKind, directory, text);
/** Reclaim released Billing stages (startup and idle). Never throws. */
export const recoverBillingStages = (directory: string): StoreStageRecovery => recoverStages(billingKind, directory);
/** The document wording store's stage for wording.json. */
export const stageWordingDatabase = (directory: string, text: string): StoreStage => stageDatabase(wordingKind, directory, text);
/** Reclaim released document wording stages (startup and idle). Never throws. */
export const recoverWordingStages = (directory: string): StoreStageRecovery => recoverStages(wordingKind, directory);
/** The Appearance (theme) store's stage for theme.json. */
export const stageThemeDatabase = (directory: string, text: string): StoreStage => stageDatabase(themeKind, directory, text);
/** Reclaim released Appearance stages (startup and idle). Never throws. */
export const recoverThemeStages = (directory: string): StoreStageRecovery => recoverStages(themeKind, directory);
/** The Schedule store's stage for schedules.json. */
export const stageScheduleDatabase = (directory: string, text: string): StoreStage => stageDatabase(scheduleKind, directory, text);
/** Reclaim released Schedule stages (startup and idle). Never throws. */
export const recoverScheduleStages = (directory: string): StoreStageRecovery => recoverStages(scheduleKind, directory);
/** The device-edits mailbox's stage for device-edits.json. */
export const stageDeviceMailbox = (directory: string, text: string): StoreStage => stageDatabase(mailboxKind, directory, text);
/** Reclaim released device-edits mailbox stages (startup and idle). Never throws. */
export const recoverDeviceMailboxStages = (directory: string): StoreStageRecovery => recoverStages(mailboxKind, directory);
