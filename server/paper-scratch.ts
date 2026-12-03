import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeSync,
  type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';

// Custody of the scratch folder `paperStore.keep` writes before it publishes one kept paper.
//
// Each keep writes `paper/.staging-<sha256>-<uuid>/` with `file.pdf` and `file.json`, then renames the whole folder to
// its destination. Once both files are written and flushed, an owner record `paper/.staging-scratch+<uuid>` states the
// folder's identity taken when it was created and, for each file, its identity, length and SHA-256. When Windows
// still holds a file inside the folder, the keep's own cleanup cannot finish; the listening writer's startup and idle
// passes then remove the files and the folder once released, only while each still matches its record, checked again
// after the bytes are read. Removal is never recursive: each verified file, then the empty folder. The record is
// retired only once the folder is gone. A folder with no record, a damaged or mismatched record, an unexpected or
// changed file, or anything reached through a link stays where it is.
//
// Both names start with `.staging-`, which backups leave out; neither is ever a published paper name.

const schema = 'paper-scratch/v1';
const recordPrefix = '.staging-scratch+';
const uuidPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const recordName = new RegExp(`^\\.staging-scratch\\+(${uuidPattern})$`);
const childNames = ['file.pdf', 'file.json'] as const;
type ChildName = typeof childNames[number];
const maxRecordBytes = 4096;

type Identity = { dev: string; ino: string };
type ChildRecord = Identity & { byteLength: number; sha256: string };
type ScratchRecord = { schema: typeof schema; uuid: string; sha256: string; folder: Identity; files: Partial<Record<ChildName, ChildRecord>> };

/** What one pass did: scratch folders reclaimed (or records whose folder was already gone), and records kept. */
export type ScratchRecovery = { removed: number; kept: number };

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const plainFile = (info: BigIntStats | undefined): info is BigIntStats => !!info && info.isFile() && info.nlink === 1n;
const sameIdentity = (info: BigIntStats, owner: Identity) => String(info.dev) === owner.dev && String(info.ino) === owner.ino;
const identityOf = (info: BigIntStats): Identity => ({ dev: String(info.dev), ino: String(info.ino) });
const scratchName = (record: { sha256: string; uuid: string }) => `.staging-${record.sha256}-${record.uuid}`;

/** The paper folder itself, only when it is a real folder (not a link or junction). */
function realFolder(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** The file at `path` is the recorded file: same identity and length, recorded SHA-256, and unchanged after the read. */
function holdsBytes(path: string, owner: ChildRecord) {
  const info = stat(path);
  if (!plainFile(info) || !sameIdentity(info, owner) || info.size !== BigInt(owner.byteLength)) return false;
  const bytes = readFileSync(path);
  const after = stat(path);
  return bytes.length === owner.byteLength && digest(bytes) === owner.sha256
    && plainFile(after) && sameIdentity(after, owner) && after.size === info.size;
}

/**
 * Remove the recorded scratch folder: every file in it must be one the record names and still match it, then each is
 * removed and the empty folder last, without recursion. Returns true when the folder is gone. A folder that changed,
 * holds an unexpected or changed file, or that Windows still holds stays. Throws what removal throws.
 */
function removeScratch(paper: string, record: ScratchRecord): boolean {
  if (!realFolder(paper)) return false;
  const path = join(paper, scratchName(record));
  const info = stat(path);
  if (!info) return true;
  if (!info.isDirectory() || !sameIdentity(info, record.folder)) return false;
  const names = readdirSync(path);
  for (const name of names) {
    const owner = (childNames as readonly string[]).includes(name) ? record.files[name as ChildName] : undefined;
    if (!owner || !holdsBytes(join(path, name), owner)) return false;
  }
  for (const name of names) unlinkSync(join(path, name));
  rmdirSync(path);
  return true;
}

function validIdentity(value: unknown): value is Identity {
  const item = value as Partial<Identity> | null;
  return !!item && typeof item === 'object' && typeof item.dev === 'string' && /^\d+$/.test(item.dev) && typeof item.ino === 'string' && /^\d+$/.test(item.ino);
}

/** Read one record. Absent is undefined; anything that is not a whole record for its own name is 'damaged'. */
function readRecord(paper: string, name: string): ScratchRecord | 'damaged' | undefined {
  const uuid = recordName.exec(name)?.[1];
  if (!uuid) return 'damaged';
  const info = stat(join(paper, name));
  if (!info) return undefined;
  if (!plainFile(info) || info.size > BigInt(maxRecordBytes)) return 'damaged';
  let value: Partial<ScratchRecord> | null;
  try {
    value = JSON.parse(readFileSync(join(paper, name), 'utf8')) as Partial<ScratchRecord> | null;
  } catch (error) {
    if (error instanceof SyntaxError) return 'damaged';
    throw error;
  }
  if (!value || typeof value !== 'object' || value.schema !== schema || value.uuid !== uuid
    || typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256) || !validIdentity(value.folder)
    || !value.files || typeof value.files !== 'object') return 'damaged';
  for (const [child, owner] of Object.entries(value.files)) {
    if (!(childNames as readonly string[]).includes(child) || !validIdentity(owner)
      || !Number.isSafeInteger((owner as ChildRecord).byteLength) || (owner as ChildRecord).byteLength < 0
      || typeof (owner as ChildRecord).sha256 !== 'string' || !/^[0-9a-f]{64}$/.test((owner as ChildRecord).sha256)) return 'damaged';
  }
  // The folder is named for the PDF's digest: a record that disagrees with itself names no folder it can claim.
  if (value.files['file.pdf']?.sha256 !== value.sha256) return 'damaged';
  return value as ScratchRecord;
}

/**
 * Reclaim every recorded keep scratch folder that Windows has released. The listening writer calls this at startup
 * and when idle, between requests, so no keep is in progress. A scratch folder with no record, including those from
 * earlier versions, is never removed. Never throws.
 */
export function recoverPaperScratch(directory: string): ScratchRecovery {
  const result = { removed: 0, kept: 0 };
  const paper = join(directory, 'paper');
  let names: string[];
  try {
    if (!realFolder(paper)) return result;
    names = readdirSync(paper);
  } catch {
    return result;
  }
  for (const name of names) {
    if (!name.startsWith(recordPrefix)) continue;
    try {
      const record = readRecord(paper, name);
      if (record === undefined) continue;
      if (record === 'damaged' || !removeScratch(paper, record)) {
        result.kept += 1;
        continue;
      }
      // The folder is gone: nothing is left for this record to claim.
      unlinkSync(join(paper, name));
      result.removed += 1;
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
function writeOwnedFile(path: string, bytes: Uint8Array): Identity {
  const fd = openSync(path, 'wx');
  let identity: Identity | undefined;
  let failure: { error: unknown } | undefined;
  try {
    identity = identityOf(fstatSync(fd, { bigint: true }));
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
    // Left in place: it was never published.
  }
  throw failure.error;
}

export type PaperScratch = {
  /** The scratch folder to publish by renaming it whole. */
  path: string;
  /** Write both files, then the owner record. Throws the first error; whatever was written stays owned in memory. */
  write: (pdf: Uint8Array, metadata: string) => void;
  /** Remove what this keep left, only while it is provably its own. Never throws, so it never replaces the answer. */
  settle: () => void;
};

/** Start one keep's scratch folder in the paper folder. */
export function createPaperScratch(paper: string, sha256: string): PaperScratch {
  const uuid = randomUUID();
  const record: ScratchRecord = { schema, uuid, sha256, folder: { dev: '0', ino: '0' }, files: {} };
  const path = join(paper, scratchName(record));
  mkdirSync(path);
  const created = stat(path)!;
  record.folder = identityOf(created);
  const recordPath = join(paper, `${recordPrefix}${uuid}`);
  let recordWritten = false;
  return {
    path,
    write(pdf, metadata) {
      const metaBytes = Buffer.from(metadata);
      for (const [name, bytes] of [['file.pdf', pdf], ['file.json', metaBytes]] as const) {
        const identity = writeOwnedFile(join(path, name), bytes);
        record.files[name] = { ...identity, byteLength: bytes.length, sha256: digest(bytes) };
      }
      writeOwnedFile(recordPath, Buffer.from(`${JSON.stringify(record)}\n`));
      recordWritten = true;
    },
    settle() {
      try {
        if (!removeScratch(paper, record)) return;
        if (recordWritten || stat(recordPath)) unlinkSync(recordPath);
      } catch {
        // Kept for the listener's startup and idle passes when a record names it; otherwise it is left, unowned.
      }
    },
  };
}
