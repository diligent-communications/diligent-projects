import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync,
  type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';
import { isDrawsId, maxBillDocumentBytes } from '../src/draws/model.ts';
import { isSharingError } from './rename-store-file.ts';

// Custody of bill documents (vendor bill files and signed contract copies) between their stage and their
// content-addressed name `bill-documents/<jobId>/<sha256>`.
//
// Each attempt writes its stage `<sha256>.<uuid>.tmp` in the job's folder, reads it back, and then records its ownership
// in `bill-documents/.staging-bill+<uuid>`: job, length, SHA-256 and the stage's file identity taken when it was
// created. Ownership is never inferred from a file name or its bytes. A stage is removed only while its own record
// still matches it by identity, length and digest, checked again after the bytes are read; the record is removed only
// once its stage is gone. A file with no record, a damaged or mismatched record, or anything reached through a link
// stays where it is. Both names are left out of backups (`.tmp`, `.staging-`).
//
// Both folders are checked one component at a time, never through a link or junction, on every write and removal.

const schema = 'bill-stage/v1';
const intentPrefix = '.staging-bill+';
const uuidPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const intentName = new RegExp(`^\\.staging-bill\\+(${uuidPattern})$`);
const maxIntentBytes = 4096;

type Intent = { schema: typeof schema; uuid: string; jobId: string; sha256: string; byteLength: number; dev: string; ino: string };

/** What one pass did: owned stages settled (stage removed or already gone, record retired), and records kept. */
export type BillStageRecovery = { removed: number; kept: number };

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const plainFile = (info: BigIntStats | undefined): info is BigIntStats => !!info && info.isFile() && info.nlink === 1n;
const sameIdentity = (info: BigIntStats, owner: { dev: string; ino: string }) => String(info.dev) === owner.dev && String(info.ino) === owner.ino;
const unverified = () => new Error('document_write_unverified');

// The same bounded waits as the stores' shared rename retry (`renameStoreFile`), which cannot check the stage or the
// target between attempts.
const publishDelaysMs = [20, 40, 80, 160];
const publishWait = new Int32Array(new SharedArrayBuffer(4));

/**
 * The job's bill-document folder, checked one owned component at a time: `bill-documents`, then `<jobId>`. A link,
 * junction or file in place of either is refused as document_write_unverified before anything inside is read or
 * written. Returns undefined when a folder is absent and `create` is false.
 */
export function billDocumentFolder(directory: string, jobId: string, create = false): string | undefined {
  if (!isDrawsId(jobId)) throw new Error('invalid_id');
  let path = directory;
  for (const part of ['bill-documents', jobId]) {
    path = join(path, part);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) {
      if (!create) return undefined;
      mkdirSync(path);
    } else if (!info.isDirectory()) {
      throw unverified();
    }
  }
  return path;
}

/** The root folder itself, only when it is a real folder (not a link or junction). */
function rootFolder(directory: string) {
  const root = join(directory, 'bill-documents');
  return lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ? root : undefined;
}

/**
 * The file at `path` is the record's stage: a plain, singly linked file with the recorded identity and length whose
 * bytes have the recorded SHA-256, and it is still that same file at that length after the read.
 */
function holdsBytes(path: string, intent: Intent) {
  const info = stat(path);
  if (!plainFile(info) || !sameIdentity(info, intent) || info.size !== BigInt(intent.byteLength)) return false;
  const bytes = readFileSync(path);
  const after = stat(path);
  return bytes.length === intent.byteLength && digest(bytes) === intent.sha256
    && plainFile(after) && sameIdentity(after, intent) && after.size === info.size;
}

/** Read one record. Absent is undefined; anything that is not a whole record for its own name is 'damaged'. */
function readIntent(root: string, name: string): Intent | 'damaged' | undefined {
  const uuid = intentName.exec(name)?.[1];
  if (!uuid) return 'damaged';
  const info = stat(join(root, name));
  if (!info) return undefined;
  if (!plainFile(info) || info.size > BigInt(maxIntentBytes)) return 'damaged';
  let value: Partial<Intent> | null;
  try {
    value = JSON.parse(readFileSync(join(root, name), 'utf8')) as Partial<Intent> | null;
  } catch (error) {
    if (error instanceof SyntaxError) return 'damaged';
    throw error;
  }
  if (!value || typeof value !== 'object' || value.schema !== schema || value.uuid !== uuid
    || !isDrawsId(value.jobId) || typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)
    || !Number.isSafeInteger(value.byteLength) || value.byteLength! < 1 || value.byteLength! > maxBillDocumentBytes
    || typeof value.dev !== 'string' || !/^\d+$/.test(value.dev) || typeof value.ino !== 'string' || !/^\d+$/.test(value.ino)) return 'damaged';
  return value as Intent;
}

/**
 * Remove the record's stage if it is still exactly the recorded file, then retire the record. A stage that changed,
 * or that Windows still holds, stays with its record. A folder that is missing or not a real folder keeps the record:
 * its stage may still exist somewhere else, so custody is not given up. Throws what removal throws.
 */
function settleIntent(directory: string, intent: Intent, intentPath: string): 'retired' | 'kept' {
  let folder: string | undefined;
  try {
    folder = billDocumentFolder(directory, intent.jobId);
  } catch {
    return 'kept';
  }
  if (!folder) return 'kept';
  const stage = join(folder, `${intent.sha256}.${intent.uuid}.tmp`);
  if (stat(stage)) {
    if (!holdsBytes(stage, intent)) return 'kept';
    rmSync(stage);
  }
  // The stage is gone: nothing is left for this record to claim.
  rmSync(intentPath);
  return 'retired';
}

/**
 * Settle every bill-document stage record (or only one job's). The listening writer calls this at startup and when
 * idle, between requests, and each save of a job's documents calls it for that job first, so no bill-document write
 * is in progress. Stage-named files without a record, including those from earlier versions, are never removed.
 * Never throws.
 */
export function recoverBillDocumentStages(directory: string, jobId?: string): BillStageRecovery {
  const result = { removed: 0, kept: 0 };
  let root: string | undefined;
  let names: string[];
  try {
    root = rootFolder(directory);
    if (!root) return result;
    names = readdirSync(root);
  } catch {
    return result;
  }
  for (const name of names) {
    if (!name.startsWith(intentPrefix)) continue;
    try {
      const intent = readIntent(root, name);
      if (intent === undefined) continue;
      if (intent === 'damaged') {
        result.kept += 1;
        continue;
      }
      if (jobId !== undefined && intent.jobId !== jobId) continue;
      result[settleIntent(directory, intent, join(root, name)) === 'retired' ? 'removed' : 'kept'] += 1;
    } catch {
      // Still held, or no longer readable: kept for a later attempt.
      result.kept += 1;
    }
  }
  return result;
}

/**
 * Create `path` (never an existing file), take its identity, write all of `bytes` and flush them. If writing fails,
 * the file is removed only while it is still the file this call created, at no more than these bytes' length and
 * holding only their start, checked again after the read; the first error is thrown.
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
        rmSync(path);
      }
    }
  } catch {
    // Left in place: it was never published and nothing records it as owned.
  }
  throw failure.error;
}

/** The existing document at `path`, if any: a plain file of exactly these bytes is reused, anything else is refused. */
function existingDocument(path: string, bytes: Uint8Array, sha256: string): boolean {
  const info = stat(path);
  if (!info) return false;
  if (!info.isFile()) throw unverified();
  const back = readFileSync(path);
  if (back.length !== bytes.length || digest(back) !== sha256) throw unverified();
  return true;
}

/**
 * Keep `bytes` under their SHA-256 in the job's bill-document folder and confirm the stored copy. Returns the digest.
 *
 * - An existing plain file with exactly these bytes is reused; damaged bytes, a folder, or a live or dangling link at
 *   that name are refused as document_write_unverified and never replaced or read through.
 * - Otherwise this attempt stages its own owned copy and publishes it with bounded waits. Before every attempt the
 *   folders are checked again, the stage must still be the recorded file with the recorded bytes, and the target must
 *   still be absent. A target that appears meanwhile is never replaced: it is reused only when it is a plain file with
 *   exactly these bytes. A sharing-class error on the last attempt is document_write_busy with that error as its
 *   cause; any other error is thrown after one attempt.
 * - Whatever this attempt cannot remove stays with its record for the listener's startup and idle passes.
 *
 * Node has no atomic no-replace rename. The checks and the rename run synchronously in the listening API's single
 * writer, so nothing in this process writes between them; another process could still act in the moment between a
 * check and the call that follows it.
 */
export function storeBillDocument(directory: string, jobId: string, bytes: Uint8Array): string {
  const sha256 = digest(bytes);
  const folder = billDocumentFolder(directory, jobId, true)!;
  // Released stages of this job's earlier attempts go first.
  recoverBillDocumentStages(directory, jobId);
  const path = join(folder, sha256);
  if (existingDocument(path, bytes, sha256)) return sha256;

  const uuid = randomUUID();
  const root = join(directory, 'bill-documents');
  const stage = join(folder, `${sha256}.${uuid}.tmp`);
  const intentPath = join(root, `${intentPrefix}${uuid}`);
  const identity = writeOwnedFile(stage, bytes);
  const intent: Intent = { schema, uuid, jobId, sha256, byteLength: bytes.length, ...identity };

  // Give up this attempt's stage and record, removing each only while it is provably this attempt's own.
  const release = () => {
    try {
      settleIntent(directory, intent, intentPath);
    } catch {
      // Kept for the listener's startup and idle passes.
    }
  };

  // Record ownership at once, from the identity taken at creation and the length and digest of the bytes sent. The
  // stage's own bytes are read back inside the bounded loop below, so a reader that opens it straight away is waited
  // out; a record never removes a stage whose bytes do not match it.
  try {
    writeOwnedFile(intentPath, Buffer.from(`${JSON.stringify(intent)}\n`));
  } catch (error) {
    // No record names this stage (a failed record write removes its own partial file), so remove the stage only while
    // it is provably this attempt's file; otherwise it stays, unowned, and is never removed by maintenance.
    try {
      if (holdsBytes(stage, intent)) rmSync(stage);
    } catch {
      // Left in place.
    }
    throw error;
  }

  for (let attempt = 0; ; attempt += 1) {
    let held: unknown;
    try {
      if (billDocumentFolder(directory, jobId) !== folder || !holdsBytes(stage, intent)) throw unverified();
    } catch (error) {
      if (!isSharingError(error)) {
        release();
        throw error;
      }
      held = error;
    }
    if (!held) {
      if (stat(path)) {
        // Another writer's document appeared at this name: never replaced, reused only when it is exactly these bytes.
        release();
        if (existingDocument(path, bytes, sha256)) return sha256;
        throw unverified();
      }
      try {
        renameSync(stage, path);
        break;
      } catch (error) {
        if (!isSharingError(error)) {
          release();
          throw error;
        }
        held = error;
      }
    }
    const delay = publishDelaysMs[attempt];
    if (delay === undefined) {
      // Nothing was published. Remove this attempt's stage now if Windows allows it; otherwise it stays with its record.
      release();
      throw Object.assign(new Error('document_write_busy'), { cause: held });
    }
    Atomics.wait(publishWait, 0, 0, delay);
  }

  // Published: the stage name is gone, so the record has nothing left to claim.
  try {
    rmSync(intentPath);
  } catch {
    // Retired by the listener's next pass.
  }
  if (!existingDocument(path, bytes, sha256)) throw unverified();
  return sha256;
}
