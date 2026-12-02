import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { maxDocumentBytes } from '../src/jobs/limits.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

// The backup already excludes .staging-* directories. No committed document or paper is stored here.
const stageFolder = '.staging-job-attachments';
const recordName = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
const schema = 'job-attachment-stage/v1';
const activeStages = new Set<string>();

type Ownership = {
  schema: typeof schema;
  id: string;
  fileId: string;
  emptyMtime: string;
  byteLength: number;
  sha256: string;
};

export class AttachmentPublicationBusy extends Error {
  constructor(cause: unknown) {
    super('attachment_publication_busy', { cause });
  }
}

function stat(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function fileId(info: BigIntStats) {
  // Node exposes signed BigInt fields on Windows. Compare the same representation in both processes.
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function plainFile(info: BigIntStats) {
  return info.isFile() && info.nlink === 1n && info.ino !== 0n;
}

function stageRoot(directory: string, create: boolean) {
  const root = resolve(directory, stageFolder);
  const info = stat(root);
  if (info) {
    if (!info.isDirectory()) throw new Error('attachment_stage_unavailable');
  } else if (create) {
    mkdirSync(root);
  } else {
    return undefined;
  }
  return root;
}

function matchesBytes(bytes: Buffer, owner: Ownership) {
  return bytes.length === owner.byteLength && createHash('sha256').update(bytes).digest('hex') === owner.sha256;
}

function reclaim(root: string, owner: Ownership) {
  const stage = join(root, owner.id + '.bytes');
  const info = stat(stage);
  if (info) {
    if (!plainFile(info) || fileId(info) !== owner.fileId) throw new Error('attachment_stage_changed');
    const originalEmptyFile = info.size === 0n && info.mtimeNs.toString() === owner.emptyMtime;
    if (!originalEmptyFile && (info.size !== BigInt(owner.byteLength) || !matchesBytes(readFileSync(stage), owner))) {
      throw new Error('attachment_stage_changed');
    }
    rmSync(stage, { force: true });
  }
  // Keep the receipt if the stage could not be inspected or removed. After a rename only the receipt remains.
  rmSync(join(root, owner.id + '.json'), { force: true });
}

/** Called by the listening writer at startup and on later attempts, between synchronous attachment writes. */
export function recoverAttachmentStages(directory: string) {
  let root: string | undefined;
  let entries: string[];
  try {
    root = stageRoot(directory, false);
    if (!root) return;
    entries = readdirSync(root);
  } catch {
    // An inaccessible staging directory cannot stop the rest of the listener.
    return;
  }
  for (const name of entries) {
    const id = recordName.exec(name)?.[1];
    if (!id || activeStages.has(join(root, id + '.bytes'))) continue;
    try {
      const path = join(root, name);
      const info = stat(path);
      if (!info || !plainFile(info) || info.size > 1024n) continue;
      const owner = JSON.parse(readFileSync(path, 'utf8')) as Ownership | null;
      if (owner?.schema === schema && owner.id === id && typeof owner.fileId === 'string'
        && typeof owner.emptyMtime === 'string' && Number.isSafeInteger(owner.byteLength)
        && owner.byteLength >= 0 && owner.byteLength <= maxDocumentBytes
        && typeof owner.sha256 === 'string' && /^[0-9a-f]{64}$/.test(owner.sha256)) {
        reclaim(root, owner);
      }
    } catch {
      // A sharing lock can outlast this attempt. Ambiguous records also stay on disk without authority to delete.
    }
  }
}

export function stageAttachmentBytes(directory: string, bytes: Buffer, sha256: string) {
  recoverAttachmentStages(directory);
  const root = stageRoot(directory, true)!;
  const id = randomUUID();
  const stage = join(root, id + '.bytes');
  const record = join(root, id + '.json');
  const fd = openSync(stage, 'wx');
  let owner: Ownership | undefined;
  let recorded = false;
  let verified: BigIntStats;
  try {
    try {
      const info = fstatSync(fd, { bigint: true });
      if (!plainFile(info)) throw new Error('attachment_stage_unavailable');
      owner = { schema, id, fileId: fileId(info), emptyMtime: info.mtimeNs.toString(), byteLength: bytes.length, sha256 };
      // Establish custody before writing any payload, and retain it across either outcome of the byte rename.
      writeFileSync(record, JSON.stringify(owner), { flag: 'wx', flush: true });
      recorded = true;
      writeFileSync(fd, bytes, { flush: true });
    } finally {
      closeSync(fd);
    }
    if (!stageRoot(directory, false)) throw new Error('attachment_stage_changed');
    const info = stat(stage);
    if (!info || !plainFile(info) || fileId(info) !== owner.fileId) throw new Error('attachment_stage_changed');
    if (!matchesBytes(readFileSync(stage), owner)) throw new Error('document_write_unverified');
    verified = info;
  } catch (error) {
    try {
      // This process opened the file exclusively and can identify its own incomplete write.
      const info = stageRoot(directory, false) && stat(stage);
      if (owner && info && plainFile(info) && fileId(info) === owner.fileId) {
        rmSync(stage, { force: true });
        if (recorded) rmSync(record, { force: true });
      }
    } catch {
      // Preserve the staging failure. An incomplete or ambiguous entry is left alone.
    }
    throw error;
  }

  activeStages.add(stage);
  let moved = false;
  let discarded = false;
  let publicationFailed = false;
  return {
    publish(destination: string) {
      try {
        if (moved || discarded || !stageRoot(directory, false)) throw new Error('attachment_stage_changed');
        const info = stat(stage);
        if (!info || !plainFile(info) || fileId(info) !== owner.fileId
          || info.size !== verified.size || info.mtimeNs !== verified.mtimeNs) throw new Error('attachment_stage_changed');
        try {
          renameStoreFile(stage, destination);
        } catch (error) {
          if (isSharingError(error)) throw new AttachmentPublicationBusy(error);
          throw error;
        }
        moved = true;
      } catch (error) {
        publicationFailed = true;
        throw error;
      }
    },
    discard() {
      if (discarded) return;
      try {
        if (!stageRoot(directory, false)) throw new Error('attachment_stage_changed');
        if (moved) rmSync(record, { force: true });
        else reclaim(root, owner);
        discarded = true;
      } catch (error) {
        // Neither a failed publication nor already-published bytes can be undone by a cleanup error.
        if (!publicationFailed && !moved) throw error;
      } finally {
        activeStages.delete(stage);
      }
    },
  };
}
