import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeSync,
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
// A keep into a deterministic stage (`.staging-invoice-<sha256>` or `.staging-proposal-<sha256>`, where a committed
// Billing or Draws reference is later published from) also writes, after the scratch record and before the rename, a
// stage record `paper/.staging-stage+<uuid>`: the stage kind, digest and name, and the same folder and file identities,
// lengths and SHA-256. A rename keeps those identities, so the record owns the stage from the moment it exists. When
// the rename does not happen (the name was taken first, or it failed), the keep retires that record while its folder
// still proves it never moved. When a committed reference publishes the stage by renaming it to `paper/<sha256>`,
// the publisher retires the record once that folder is the record's own. The listening writer's passes reclaim an
// owned stage that is whole and unchanged and that no committed reference names (its write was refused or stopped
// first): one rename moves it to `paper/.staging-reclaim-<uuid>`, so the deterministic name is either the whole stage
// or free for the same request's retry, and the files and folder are then removed as for scratch. A moved folder that
// an interrupted removal left behind is finished only under the same check: a readable, valid reference inventory that
// names no reference to it. A stage with no record, including every stage made by earlier versions, and a referenced,
// held, changed or linked stage stay where they are.
//
// Every name starts with `.staging-`, which backups leave out; none is ever a published paper name.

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

const stageSchema = 'paper-stage/v1';
const stageRecordPrefix = '.staging-stage+';
const stageRecordName = new RegExp(`^\\.staging-stage\\+(${uuidPattern})$`);
/** The deterministic stage a committed invoice or accepted proposal reference is published from. */
export type PaperStageKind = 'invoice' | 'proposal';
type StageRecord = {
  schema: typeof stageSchema; uuid: string; kind: PaperStageKind; sha256: string; directory: string; folder: Identity;
  files: Record<ChildName, ChildRecord>;
};
const stageName = (kind: PaperStageKind, sha256: string) => `.staging-${kind}-${sha256}`;
/** Where recovery moves an abandoned stage, in one rename, before removing its files. */
const reclaimName = (uuid: string) => `.staging-reclaim-${uuid}`;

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
  return removeRecordedFolder(join(paper, scratchName(record)), record);
}

/** Remove the recorded folder at `path` as `removeScratch` does: each recorded, unchanged file, then the empty folder. */
function removeRecordedFolder(path: string, record: Pick<ScratchRecord, 'folder' | 'files'>): boolean {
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

/** Read one owner record file named by `pattern`. Absent is undefined; unreadable as one JSON object for its own name is 'damaged'. */
function readOwnerFile(paper: string, name: string, pattern: RegExp): Record<string, unknown> | 'damaged' | undefined {
  const uuid = pattern.exec(name)?.[1];
  if (!uuid) return 'damaged';
  const info = stat(join(paper, name));
  if (!info) return undefined;
  if (!plainFile(info) || info.size > BigInt(maxRecordBytes)) return 'damaged';
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(join(paper, name), 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return 'damaged';
    throw error;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value as { uuid?: unknown }).uuid !== uuid) return 'damaged';
  return value as Record<string, unknown>;
}

/** The common part of both records: the PDF digest, the folder identity, and the recorded files (all of them when `whole`). */
function validOwner(value: Record<string, unknown>, whole: boolean): boolean {
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256) || !validIdentity(value.folder)
    || !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) return false;
  const files = value.files as Record<string, unknown>;
  if (whole && Object.keys(files).sort().join() !== [...childNames].sort().join()) return false;
  for (const [child, owner] of Object.entries(files)) {
    if (!(childNames as readonly string[]).includes(child) || !validIdentity(owner)
      || !Number.isSafeInteger((owner as ChildRecord).byteLength) || (owner as ChildRecord).byteLength < 0
      || typeof (owner as ChildRecord).sha256 !== 'string' || !/^[0-9a-f]{64}$/.test((owner as ChildRecord).sha256)) return false;
  }
  // The folder is named for the PDF's digest: a record that disagrees with itself names no folder it can claim.
  return (files['file.pdf'] as ChildRecord | undefined)?.sha256 === value.sha256;
}

/** Read one scratch record. Absent is undefined; anything that is not a whole record for its own name is 'damaged'. */
function readRecord(paper: string, name: string): ScratchRecord | 'damaged' | undefined {
  const value = readOwnerFile(paper, name, recordName);
  if (value === undefined || value === 'damaged') return value;
  return value.schema === schema && validOwner(value, false) ? value as ScratchRecord : 'damaged';
}

/** Read one stage record. Absent is undefined; a record that does not name its own kind, digest and stage is 'damaged'. */
function readStageRecord(paper: string, name: string): StageRecord | 'damaged' | undefined {
  const value = readOwnerFile(paper, name, stageRecordName);
  if (value === undefined || value === 'damaged') return value;
  const kind = value.kind;
  return value.schema === stageSchema && (kind === 'invoice' || kind === 'proposal') && validOwner(value, true)
    && value.directory === stageName(kind, value.sha256 as string) ? value as StageRecord : 'damaged';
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

/** The stage folder holds exactly the two recorded files, each whole and unchanged. */
function holdsWholeStage(path: string, record: StageRecord) {
  const names = readdirSync(path).sort();
  return names.length === 2 && names[0] === 'file.json' && names[1] === 'file.pdf'
    && holdsBytes(join(path, 'file.pdf'), record.files['file.pdf']) && holdsBytes(join(path, 'file.json'), record.files['file.json']);
}

/**
 * Settle one recorded stage. Returns true when the owned folder is gone from both its stage name and its reclaim
 * name, so the record has nothing left to claim, and false when it is kept: still at its name and committed,
 * changed, held, or the references could not be read.
 */
function reclaimStage(paper: string, record: StageRecord, committed: () => ReadonlySet<string> | undefined): boolean {
  if (!realFolder(paper)) return false;
  // Every removal, including one an earlier pass started, needs a readable inventory that names no reference to it.
  const unreferenced = () => {
    const references = committed();
    return !!references && !references.has(record.sha256);
  };
  // An earlier pass already moved this stage out of its deterministic name: only the removal is left. The move alone
  // never authorizes it.
  const reclaim = join(paper, reclaimName(record.uuid));
  if (stat(reclaim)) return unreferenced() && removeRecordedFolder(reclaim, record);
  const stage = join(paper, record.directory);
  const info = stat(stage);
  // The owned folder is not at its name: published under its digest, or never moved there. Whatever is there is not
  // this record's, and stays.
  if (!info || !info.isDirectory() || !sameIdentity(info, record.folder)) return true;
  if (!holdsWholeStage(stage, record) || !unreferenced()) return false;
  // One rename takes the whole stage out of its deterministic name, so a removal interrupted by a hold or a stop never
  // leaves a partial stage there for the same request's retry to read as damaged. Windows refuses the rename while a
  // file inside is held, and the stage then stays whole.
  renameSync(stage, reclaim);
  return removeRecordedFolder(reclaim, record);
}

/**
 * Reclaim each recorded deterministic invoice or proposal stage that no committed Billing or Draws reference names:
 * a stage whose write was refused or stopped before it committed. `committedDigests` is read at most once per pass,
 * only when a recorded stage could be reclaimed; undefined, or a throw, keeps every stage. A stage with no record,
 * including every stage from earlier versions, is never touched. The listening writer calls this at startup and when
 * idle, between requests, so no keep or commit is in progress. Never throws.
 */
export function recoverPaperStages(directory: string, committedDigests: () => ReadonlySet<string> | undefined): ScratchRecovery {
  const result = { removed: 0, kept: 0 };
  const paper = join(directory, 'paper');
  let names: string[];
  try {
    if (!realFolder(paper)) return result;
    names = readdirSync(paper);
  } catch {
    return result;
  }
  let references: { value: ReadonlySet<string> | undefined } | undefined;
  const committed = () => {
    if (!references) {
      try {
        references = { value: committedDigests() };
      } catch {
        references = { value: undefined };
      }
    }
    return references.value;
  };
  for (const name of names) {
    if (!name.startsWith(stageRecordPrefix)) continue;
    try {
      const record = readStageRecord(paper, name);
      if (record === undefined) continue;
      if (record === 'damaged' || !reclaimStage(paper, record, committed)) {
        result.kept += 1;
        continue;
      }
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
 * After a committed stage was published by its own rename to `paper/<sha256>`: retire the record that owned it, only
 * while that canonical folder is the record's own folder and neither its stage name nor its reclaim name still holds
 * it. Anything else waits for the listener's pass. Never throws, so it never replaces the publication's answer.
 */
export function retirePublishedStage(paper: string, kind: PaperStageKind, sha256: string) {
  try {
    if (!realFolder(paper)) return;
    const published = stat(join(paper, sha256));
    if (!published?.isDirectory()) return;
    for (const name of readdirSync(paper)) {
      if (!name.startsWith(stageRecordPrefix)) continue;
      const record = readStageRecord(paper, name);
      if (!record || record === 'damaged' || record.kind !== kind || record.sha256 !== sha256 || !sameIdentity(published, record.folder)) continue;
      const stage = stat(join(paper, record.directory));
      if ((stage && sameIdentity(stage, record.folder)) || stat(join(paper, reclaimName(record.uuid)))) continue;
      unlinkSync(join(paper, name));
    }
  } catch {
    // Kept: the listener's pass retires it once it finds the stage name does not hold its folder.
  }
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
  /**
   * After `write`, before the folder moves to its deterministic stage name: write and flush the stage record that
   * makes that stage this keep's own. Throws when it cannot, and the keep then publishes nothing.
   */
  own: (kind: PaperStageKind) => void;
  /**
   * Remove what this keep left, only while it is provably its own. `moved` is true only when this keep's own rename
   * published the folder; otherwise the stage record is retired while the folder still proves it never moved. Never
   * throws, so it never replaces the answer.
   */
  settle: (moved?: boolean) => void;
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
  const stageRecordPath = join(paper, `${stageRecordPrefix}${uuid}`);
  let recordWritten = false;
  let stageRecordWritten = false;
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
    own(kind) {
      const pdf = record.files['file.pdf'];
      const json = record.files['file.json'];
      if (!recordWritten || !pdf || !json) throw new Error('paper_stage_unwritten');
      const stage: StageRecord = {
        schema: stageSchema, uuid, kind, sha256, directory: stageName(kind, sha256), folder: record.folder,
        files: { 'file.pdf': pdf, 'file.json': json },
      };
      writeOwnedFile(stageRecordPath, Buffer.from(`${JSON.stringify(stage)}\n`));
      stageRecordWritten = true;
    },
    settle(moved = false) {
      try {
        // The folder is still at its scratch name with its own identity, so this record never owned the stage name.
        const info = stageRecordWritten && !moved ? stat(path) : undefined;
        if (info?.isDirectory() && sameIdentity(info, record.folder)) unlinkSync(stageRecordPath);
      } catch {
        // Kept: recovery retires it once it finds the stage name does not hold this folder.
      }
      try {
        if (!removeScratch(paper, record)) return;
        if (recordWritten || stat(recordPath)) unlinkSync(recordPath);
      } catch {
        // Kept for the listener's startup and idle passes when a record names it; otherwise it is left, unowned.
      }
    },
  };
}
