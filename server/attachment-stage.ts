import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync,
  type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';
import { maxDocumentBytes } from '../src/jobs/limits.ts';
import { renameStoreFile } from './rename-store-file.ts';

// Custody of attachment bytes between their verified stage and their saved document ID.
//
// A stage is `.staging-<uuid>` in the job's attachment folder. Once its bytes read back whole, an intent
// `.staging-intent+<slot>+<uuid>` beside jobs.json records who wrote it: job, document ID, length, SHA-256 and the
// stage's file identity. The slot is a hash of the job and the destination name, so each check reads only the intents
// for the paths it is about to use, and a damaged intent for any other destination never stops it. Both names start
// with `.staging-`, which backups already leave out.
//
// An intent is retired once its stage is gone and its bytes either never took the document ID or have their own
// verified record. Until then the listening writer retries at startup and when idle, and removes only files whose
// identity, length and digest still match. Anything it cannot verify stays where it is.

const intentPrefix = '.staging-intent+';
const pendingPrefix = '.staging-pending+';
const slotName = /^\.staging-(intent|pending)\+([0-9a-f]{32})\+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const schema = 'attachment-stage/v1';
const storageId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const maxIntentBytes = 4096;
// Windows and macOS file names ignore case, so `Plan` and `plan` share one file there and must share one slot.
const foldCase = process.platform === 'win32' || process.platform === 'darwin';

type Intent = {
  schema: typeof schema;
  uuid: string;
  jobId: string;
  documentId: string;
  byteLength: number;
  sha256: string;
  dev: string;
  ino: string;
};

export type StageOutcome = 'retired' | 'kept';

export type AttachmentStage = {
  uuid: string;
  /** The stage file. Its bytes were read back with the expected length and SHA-256 before the intent was written. */
  path: string;
  /** Move the verified stage to its destination, never replacing a file there. See `publishWithoutReplacing`. */
  publish: (destination: string) => void;
  /** Write this attempt's metadata record and move it to `destination` the same way. */
  publishRecord: (destination: string, text: string) => void;
  /** Remove what this attempt no longer needs and retire its intent when nothing it wrote is left unverified. */
  settle: () => StageOutcome;
};

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Sharing-class rename errors: Windows refuses while a scanner, indexer or reader briefly holds the file. */
const sharingCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
// The same bounded waits as the stores' shared rename retry (`renameStoreFile`), which cannot check the destination
// between attempts.
const publicationDelaysMs = [20, 40, 80, 160];
const publicationWait = new Int32Array(new SharedArrayBuffer(4));

/**
 * Publication still met a sharing violation after every bounded attempt. Nothing was published by the attempt that
 * failed. The original rename error is kept as the cause for the server; callers answer with a retryable refusal.
 */
export class AttachmentPublicationBusy extends Error {
  constructor(cause: unknown) {
    super('attachment_publication_busy', { cause });
  }
}

function isSharingError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return !!code && sharingCodes.has(code);
}

/**
 * Rename `from` onto `to` with bounded waits. Before every attempt `ready` verifies the attachment folder and the
 * source's identity, length and content, and `to` must still be absent: a file that appeared there, for example during
 * a wait, belongs to another owner and is refused with document_id_exists, never replaced. A source that changed is
 * refused by `ready` and never published.
 *
 * Only a sharing-class error is waited out: from the rename itself, or from `ready`'s read of a source that Windows is
 * holding. Either way that attempt publishes nothing. Any other error is thrown at once, after one attempt.
 *
 * This is not an atomic no-replace rename; Node has none. The check and the rename run synchronously under the
 * listening API's single writer, so nothing in this process writes between them. Another process could still create
 * `to` in that short window, and the rename would then replace it.
 */
function publishWithoutReplacing(from: string, to: string, ready: () => void) {
  for (let attempt = 0; ; attempt += 1) {
    let held: unknown;
    try {
      ready();
    } catch (error) {
      if (!isSharingError(error)) throw error;
      held = error;
    }
    if (!held) {
      if (lstatSync(to, { throwIfNoEntry: false })) throw new Error('document_id_exists');
      try {
        renameSync(from, to);
        return;
      } catch (error) {
        if (!isSharingError(error)) throw error;
        held = error;
      }
    }
    const delay = publicationDelaysMs[attempt];
    if (delay === undefined) throw new AttachmentPublicationBusy(held);
    Atomics.wait(publicationWait, 0, 0, delay);
  }
}

function slotKey(jobId: string, name: string) {
  const id = `${jobId}/${name}`;
  return digest(Buffer.from(foldCase ? id.toLowerCase() : id)).slice(0, 32);
}

function stat(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function plainFile(info: BigIntStats | undefined): info is BigIntStats {
  return !!info && info.isFile() && info.nlink === 1n;
}

function sameIdentity(a: BigIntStats, b: { dev: string; ino: string }) {
  return String(a.dev) === b.dev && String(a.ino) === b.ino;
}

/** The file at `path` is the intent's stage or published bytes: same file identity, length and SHA-256. */
function holdsBytes(path: string, intent: Intent) {
  const info = stat(path);
  if (!plainFile(info) || !sameIdentity(info, intent) || info.size !== BigInt(intent.byteLength)) return false;
  const bytes = readFileSync(path);
  const after = stat(path);
  return bytes.length === intent.byteLength && digest(bytes) === intent.sha256
    && plainFile(after) && sameIdentity(after, intent) && after.size === info.size;
}

/** The file at `path` is a metadata record for the intent's document with the same length and SHA-256. */
function recordsBytes(path: string, intent: Intent) {
  const info = stat(path);
  if (!plainFile(info) || info.size > BigInt(maxIntentBytes * 4)) return false;
  let record: Record<string, unknown> | null;
  try {
    record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  return !!record && typeof record === 'object' && record.id === intent.documentId
    && typeof record.name === 'string' && typeof record.mediaType === 'string'
    && record.byteLength === intent.byteLength && record.sha256 === intent.sha256;
}

/** A plain file at `path`: not a link, junction or folder. Nothing is read through a link at a document's own name. */
export function isPlainFile(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/** The stem of a document ID that names another document's record path, such as `plan` for `plan.json`. */
function recordStem(documentId: string) {
  const suffix = documentId.slice(-5);
  return documentId.length > 5 && (foldCase ? suffix.toLowerCase() : suffix) === '.json' ? documentId.slice(0, -5) : undefined;
}

/** The record a job's attachment folder keeps for one document: its record file, shown to name that document. */
type AttachmentRecord = Record<string, unknown>;

/**
 * Which document each file in one job's attachment folder belongs to. A file `<id>.json` is either the record of `<id>`
 * or the bytes of a document named `<id>.json`, and IDs ending in `.json` chain: `plan`, `plan.json`, `plan.json.json`.
 * Reads, downloads, draft adoption, replay, publication and recovery all ask this one question, so they agree.
 *
 * A file is a document's bytes when an intent still holds it by identity, length and digest (or an intent in its slot
 * cannot be trusted), or when it is saved whole: its own record names it, with its length and digest, and that record
 * is not itself another document's bytes. Only the slots and files along the one chain being asked about are read.
 * Answers are for one call: make a new resolver for each read or write.
 */
export function attachmentRoles(directory: string, folder: string, jobId: string) {
  let names: string[] | undefined;
  const payloads = new Map<string, boolean>();
  const sameId = (value: unknown, id: string) => typeof value === 'string' && (foldCase ? value.toLowerCase() === id.toLowerCase() : value === id);

  function readRecord(id: string): AttachmentRecord | undefined {
    const path = join(folder, `${id}.json`);
    const info = stat(path);
    if (!info?.isFile() || info.size > BigInt(maxIntentBytes * 4)) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? value as AttachmentRecord : undefined;
  }

  function heldByIntent(name: string) {
    const target = stat(join(folder, name));
    if (!target) return false;
    const prefix = `${intentPrefix}${slotKey(jobId, name)}+`;
    for (const entry of (names ??= readdirSync(directory))) {
      if (!entry.startsWith(prefix)) continue;
      const intent = readIntent(directory, entry);
      if (intent === undefined) continue;
      if (intent === 'damaged') return true;
      const ownerFolder = attachmentFolder(directory, intent.jobId);
      if (!ownerFolder) continue;
      const owned = join(ownerFolder, intent.documentId);
      const info = stat(owned);
      if (info && info.dev === target.dev && info.ino === target.ino && holdsBytes(owned, intent)) return true;
    }
    return false;
  }

  function savedWhole(id: string) {
    const bytesInfo = stat(join(folder, id));
    if (!bytesInfo?.isFile()) return false;
    const record = readRecord(id);
    if (!record || !sameId(record.id, id) || typeof record.name !== 'string' || typeof record.mediaType !== 'string'
      || typeof record.sha256 !== 'string' || !Number.isSafeInteger(record.byteLength) || BigInt(record.byteLength as number) !== bytesInfo.size) return false;
    if (isPayload(`${id}.json`)) return false;
    return digest(readFileSync(join(folder, id))) === record.sha256;
  }

  function isPayload(name: string): boolean {
    const known = payloads.get(name);
    if (known !== undefined) return known;
    const result = heldByIntent(name) || savedWhole(name);
    payloads.set(name, result);
    return result;
  }

  return {
    /**
     * The record of `id`: `<id>.json` names exactly `id` and is not another document's bytes. Its length and digest
     * are left to the caller, so a read can still report bytes that no longer match their record.
     */
    recordOf(id: string) {
      const record = readRecord(id);
      return record && record.id === id && !isPayload(`${id}.json`) ? record : undefined;
    },
  };
}

/**
 * The job's attachment folder, checked one owned parent at a time. A link, junction or file in place of either
 * folder is refused before anything inside it is read, so nothing is read or written through a redirected parent.
 */
export function attachmentFolder(directory: string, jobId: string, create = false): string | undefined {
  let path = directory;
  for (const part of ['documents', jobId]) {
    path = join(path, part);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) {
      if (!create) return undefined;
      mkdirSync(path);
    } else if (!info.isDirectory()) {
      throw new Error('document_id_exists');
    }
  }
  return path;
}

/** Read one intent. An absent file is undefined, a file that is not a whole intent for its own name is 'damaged'. Read errors are thrown. */
function readIntent(directory: string, name: string): Intent | 'damaged' | undefined {
  const parsed = slotName.exec(name);
  if (!parsed) return 'damaged';
  const path = join(directory, name);
  const info = stat(path);
  if (!info) return undefined;
  if (!info.isFile() || info.size > BigInt(maxIntentBytes)) return 'damaged';
  let value: Partial<Intent> | null;
  try {
    value = JSON.parse(readFileSync(path, 'utf8')) as Partial<Intent> | null;
  } catch (error) {
    if (error instanceof SyntaxError) return 'damaged';
    throw error;
  }
  if (!value || typeof value !== 'object' || value.schema !== schema || value.uuid !== parsed[3]
    || typeof value.jobId !== 'string' || !storageId.test(value.jobId)
    || typeof value.documentId !== 'string' || !storageId.test(value.documentId) || value.documentId.length > 76
    || !Number.isSafeInteger(value.byteLength) || value.byteLength! < 0 || value.byteLength! > maxDocumentBytes
    || typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)
    || typeof value.dev !== 'string' || !/^\d+$/.test(value.dev) || typeof value.ino !== 'string' || !/^\d+$/.test(value.ino)
    || slotKey(value.jobId, value.documentId) !== parsed[2]) return 'damaged';
  return value as Intent;
}

function settleIntent(directory: string, intent: Intent, intentPath: string, recovering: boolean): StageOutcome {
  const folder = attachmentFolder(directory, intent.jobId);
  // Every stage is written inside its job's folder, so a missing folder was moved or replaced outside the app. Its
  // stage may still exist elsewhere: keep the intent rather than give up custody of it.
  if (!folder) return 'kept';
  const stage = join(folder, `.staging-${intent.uuid}`);
  if (stat(stage)) {
    // A changed stage is not ours to remove. Keep it and its intent.
    if (!holdsBytes(stage, intent)) return 'kept';
    rmSync(stage);
  }
  const temp = join(folder, `.meta-${intent.uuid}`);
  if (stat(temp)) {
    // A request keeps a leftover record temp for the listener; recovery removes only a record of these exact bytes.
    if (!recovering) return 'kept';
    if (recordsBytes(temp, intent)) rmSync(temp);
  }
  // Published bytes keep their intent until their own record is saved: it is the evidence of which document those
  // bytes belong to. A record path that is another document's bytes is not this record, whatever it says.
  if (holdsBytes(join(folder, intent.documentId), intent)) {
    const record = attachmentRoles(directory, folder, intent.jobId).recordOf(intent.documentId);
    if (!record || typeof record.name !== 'string' || typeof record.mediaType !== 'string'
      || record.byteLength !== intent.byteLength || record.sha256 !== intent.sha256) return 'kept';
  }
  rmSync(intentPath);
  return 'retired';
}

/** Create `path` (never an existing file), write all of `bytes` and flush them. `created` runs once the file exists. */
function writeWhole(path: string, bytes: Buffer, created: () => void) {
  const fd = openSync(path, 'wx');
  created();
  try {
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
    return fstatSync(fd, { bigint: true });
  } finally {
    closeSync(fd);
  }
}

/**
 * Write and verify a stage, then make its intent visible with one rename. On any failure nothing is published, the
 * first error is thrown, and whatever could not be removed is left with enough evidence for recovery.
 */
export function createStage(directory: string, folder: string, jobId: string, documentId: string, bytes: Buffer, sha256: string): AttachmentStage {
  const uuid = randomUUID();
  const path = join(folder, `.staging-${uuid}`);
  let identity: { dev: string; ino: string } | undefined;
  let stageCreated = false;
  try {
    const written = writeWhole(path, bytes, () => { stageCreated = true; });
    identity = { dev: String(written.dev), ino: String(written.ino) };
    const readBack = readFileSync(path);
    const named = stat(path);
    if (readBack.length !== bytes.length || digest(readBack) !== sha256 || !plainFile(named) || !sameIdentity(named, identity)) {
      throw new Error('document_write_unverified');
    }
  } catch (error) {
    // No intent names this stage yet. Remove only the file this call created, and keep the first error.
    if (stageCreated) {
      try {
        rmSync(path);
      } catch {
        // Left in place; it was never published.
      }
    }
    throw error;
  }

  const intent: Intent = { schema, uuid, jobId, documentId, byteLength: bytes.length, sha256, ...identity };
  const key = slotKey(jobId, documentId);
  const pendingPath = join(directory, `${pendingPrefix}${key}+${uuid}`);
  const intentPath = join(directory, `${intentPrefix}${key}+${uuid}`);
  let pendingCreated = false;
  let renaming = false;
  try {
    writeWhole(pendingPath, Buffer.from(`${JSON.stringify(intent)}\n`), () => { pendingCreated = true; });
    renaming = true;
    // The shared bounded retry waits out a held pending intent and gives up only on a sharing-class error.
    renameStoreFile(pendingPath, intentPath);
  } catch (error) {
    try {
      rmSync(path);
      if (pendingCreated) rmSync(pendingPath);
    } catch {
      // A whole pending intent still names this stage, and recovery removes both once they can be verified.
    }
    // Windows still held the pending intent after every attempt: nothing was published, so the request may simply be
    // sent again. Any other failure, including writing the pending intent, keeps its own error.
    if (renaming && isSharingError(error)) throw new AttachmentPublicationBusy(error);
    throw error;
  }

  let published = false;
  return {
    uuid,
    path,
    publish(destination) {
      if (published) throw new Error('document_write_unverified');
      publishWithoutReplacing(path, destination, () => {
        // Only the stage this call wrote can take the document ID, through the folder it was written in, and only while
        // it is still that file with the length and SHA-256 its intent recorded. Bytes changed since they were staged,
        // even at the same length, are never published. A read Windows refuses while it holds the stage is retried.
        if (attachmentFolder(directory, jobId) !== folder || !holdsBytes(path, intent)) throw new Error('document_write_unverified');
      });
      published = true;
    },
    publishRecord(destination, text) {
      // This attempt's metadata record temp, in the same custody as the stage.
      const recordTemp = join(folder, `.meta-${uuid}`);
      writeFileSync(recordTemp, text);
      const written = stat(recordTemp);
      if (!plainFile(written)) throw new Error('document_write_unverified');
      const identity = { dev: String(written.dev), ino: String(written.ino) };
      publishWithoutReplacing(recordTemp, destination, () => {
        // As for the stage: the very file this call wrote, holding exactly this record, or it is never published.
        const info = stat(recordTemp);
        if (attachmentFolder(directory, jobId) !== folder || !plainFile(info) || !sameIdentity(info, identity)
          || info.size !== written.size || readFileSync(recordTemp, 'utf8') !== text) throw new Error('document_write_unverified');
      });
    },
    settle() {
      if (!stat(intentPath)) return 'retired';
      return settleIntent(directory, intent, intentPath, false);
    },
  };
}

/**
 * Refuse when another attempt's intent may own a file at the document's byte path or its record path. An intent owns a
 * path only while that file still has its stage's identity, length and SHA-256; an intent whose stage never moved owns
 * nothing. Only the slots for these paths are read, and for an ID ending in `.json` also the slot of the document whose
 * record path is this byte path, so a damaged intent for any other destination is never consulted. A damaged intent in
 * these slots is refused as document_id_exists, and an intent that cannot be read throws its error.
 *
 * Returns true when an earlier attempt of this same document still holds the byte path by identity, length and digest:
 * the positive evidence needed before a record is written beside bytes that have none.
 */
export function checkDestinationOwners(directory: string, folder: string, jobId: string, documentId: string, own: AttachmentStage) {
  const names = readdirSync(directory);
  const published = checkOwners(directory, folder, jobId, documentId, [documentId, `${documentId}.json`], own.uuid, names);
  const stem = recordStem(documentId);
  if (stem) {
    const prefix = `${intentPrefix}${slotKey(jobId, stem)}+`;
    for (const entry of names) {
      if (entry.startsWith(prefix) && readIntent(directory, entry) === 'damaged') throw new Error('document_id_exists');
    }
  }
  return published;
}

function checkOwners(directory: string, folder: string, jobId: string, documentId: string, paths: string[], ownUuid: string, names = readdirSync(directory)) {
  let published = false;
  for (const name of paths) {
    const prefix = `${intentPrefix}${slotKey(jobId, name)}+`;
    const target = stat(join(folder, name));
    // No file at this path: nothing there can be another attempt's, and this commit's own write cannot replace one.
    if (!target) continue;
    for (const entry of names) {
      if (!entry.startsWith(prefix) || entry === `${prefix}${ownUuid}`) continue;
      const intent = readIntent(directory, entry);
      if (intent === undefined) continue;
      if (intent === 'damaged') throw new Error('document_id_exists');
      if (intent.jobId === jobId && intent.documentId === documentId) {
        if (name === documentId && holdsBytes(join(folder, documentId), intent)) published = true;
        continue;
      }
      const ownerFolder = attachmentFolder(directory, intent.jobId);
      if (!ownerFolder) continue;
      const owned = join(ownerFolder, intent.documentId);
      const info = stat(owned);
      // Another document's published bytes at this same file: they are not this document's bytes or record.
      if (info && info.dev === target.dev && info.ino === target.ino && holdsBytes(owned, intent)) throw new Error('document_id_exists');
    }
  }
  return published;
}

export type RecoveryResult = { retired: number; kept: number; failed: number };

/**
 * Settle every intent beside the store. Called by the listening writer at startup and when idle, between requests, so
 * no attachment write is in progress. Each intent is handled on its own; one that cannot be read or verified is kept.
 */
export function recoverAttachmentStages(directory: string): RecoveryResult {
  const result: RecoveryResult = { retired: 0, kept: 0, failed: 0 };
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return result;
  }
  for (const name of names) {
    if (!slotName.test(name)) continue;
    try {
      const intent = readIntent(directory, name);
      if (intent === undefined) continue;
      if (intent === 'damaged') {
        result.kept += 1;
        continue;
      }
      // A pending intent was never renamed into place, so its stage was never published.
      result[settleIntent(directory, intent, join(directory, name), true)] += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}
