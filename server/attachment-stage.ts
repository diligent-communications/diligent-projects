import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { maxDocumentBytes } from '../src/jobs/limits.ts';
import type { JobDocument } from '../src/jobs/revision.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

// Backups exclude .staging-* directories. No committed attachment or paper lives here.
const stageFolder = '.staging-job-attachments';
const recordName = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/i;
const schema = 'job-attachment-stage/v2';
const activeStages = new Set<string>();
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

type Fingerprint = { size: number; mtime: string; ctime: string; sha256: string };
type Claim = {
  schema: typeof schema;
  id: string;
  receiptId: string;
  fileId: string;
  empty: Fingerprint;
  jobId: string;
  documentId: string;
  size: number;
  sha256: string;
};
type Receipt = { path: string; info: BigIntStats; claim: Claim; seal?: Fingerprint };
type ReceiptScan = { entries: Receipt[]; incomplete: boolean };

export class AttachmentPublicationBusy extends Error {
  constructor(cause: unknown) {
    super('attachment_publication_busy', { cause });
  }
}

function stat(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function fileId(info: BigIntStats) {
  // Node can expose signed file IDs on Windows. Both processes compare the same representation.
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function plainFile(info: BigIntStats) {
  return info.isFile() && info.nlink === 1n && info.ino !== 0n;
}

function sameFileState(a: BigIntStats, b: BigIntStats | undefined) {
  return b && plainFile(b) && fileId(a) === fileId(b) && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function reportUnverifiedStage(id: string) {
  process.emitWarning(`Attachment staging attempt ${id} did not record its current state. Inspect retained staging entries before cleanup.`, {
    code: 'ATTACHMENT_STAGE_CUSTODY_UNVERIFIED',
  });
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

/** Check the owned parents in order before inspecting anything within a job's attachment directory. */
export function attachmentDirectory(directory: string, jobId: string, create = false) {
  const documents = resolve(directory, 'documents');
  const documentsEntry = stat(documents);
  if (!documentsEntry) {
    if (!create) return;
    mkdirSync(documents);
  } else if (!documentsEntry.isDirectory()) {
    throw new Error('document_id_exists');
  }
  const folder = join(documents, jobId);
  const jobEntry = stat(folder);
  if (!jobEntry) {
    if (!create) return;
    mkdirSync(folder);
  } else if (!jobEntry.isDirectory() || !readdirSync(documents).includes(jobId)) {
    throw new Error('document_id_exists');
  }
  return folder;
}

function fingerprint(info: BigIntStats, sha256: string): Fingerprint {
  return { size: Number(info.size), mtime: info.mtimeNs.toString(), ctime: info.ctimeNs.toString(), sha256 };
}

function validDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function validSize(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maxDocumentBytes;
}

function validFingerprint(value: Fingerprint | null | undefined): value is Fingerprint {
  return !!value && validSize(value.size) && validDigest(value.sha256)
    && typeof value.mtime === 'string' && typeof value.ctime === 'string';
}

function receiptLine(value: Claim | Fingerprint) {
  const json = JSON.stringify(value);
  return `${json}\t${digest(Buffer.from(json))}\n`;
}

function parseReceiptLine(line: string): unknown {
  const tab = line.lastIndexOf('\t');
  if (tab < 0) return;
  const json = line.slice(0, tab);
  if (digest(Buffer.from(json)) === line.slice(tab + 1)) return JSON.parse(json);
}

export function parseDocumentMetadata(text: string, id: string): JobDocument | undefined {
  try {
    const item = JSON.parse(text) as JobDocument | null;
    if (item?.id === id && typeof item.name === 'string' && typeof item.mediaType === 'string'
      && validSize(item.byteLength) && validDigest(item.sha256)) return item;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

function readReceipt(root: string, name: string): Receipt | undefined {
  const id = recordName.exec(name)?.[1]?.toLowerCase();
  if (!id) return;
  const path = join(root, name);
  const info = stat(path);
  if (!info || !plainFile(info) || info.size > 2048n) return;
  const lines = readFileSync(path, 'utf8').split('\n');
  if ((lines.length !== 2 && lines.length !== 3) || lines.pop() !== '') return;
  const [claimLine, sealLine] = lines;
  const claim = parseReceiptLine(claimLine) as Claim | undefined;
  if (!claim || claim.schema !== schema || claim.id !== id || claim.receiptId !== fileId(info)
    || !validFingerprint(claim.empty) || claim.empty.size !== 0 || typeof claim.fileId !== 'string'
    || !validSize(claim.size) || !validDigest(claim.sha256)
    || typeof claim.jobId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(claim.jobId)
    || typeof claim.documentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,75}$/.test(claim.documentId)) return;
  const seal = sealLine ? parseReceiptLine(sealLine) as Fingerprint | undefined : undefined;
  if (lines.length === 2 && (!validFingerprint(seal) || seal.size > claim.size)) return;
  if (!sameFileState(info, stat(path))) return;
  return { path, info, claim, seal: seal ?? undefined };
}

function matches(path: string, info: BigIntStats, owner: Claim, written: Fingerprint, renamed = false) {
  return plainFile(info) && fileId(info) === owner.fileId && info.size === BigInt(written.size)
    && info.mtimeNs.toString() === written.mtime && (renamed || info.ctimeNs.toString() === written.ctime)
    && digest(readFileSync(path)) === written.sha256 && sameFileState(info, stat(path));
}

function forget(receipt: Receipt) {
  if (!sameFileState(receipt.info, stat(receipt.path))) throw new Error('attachment_stage_changed');
  rmSync(receipt.path);
}

function inspectReceipts(root: string): ReceiptScan {
  const scan: ReceiptScan = { entries: [], incomplete: false };
  for (const name of readdirSync(root)) {
    const id = recordName.exec(name)?.[1]?.toLowerCase();
    if (!id || activeStages.has(join(root, id + '.bytes'))) continue;
    try {
      const receipt = readReceipt(root, name);
      if (receipt) scan.entries.push(receipt);
      else scan.incomplete = true;
    } catch {
      // A UUID cannot tell us which destination an uninspected receipt might claim.
      scan.incomplete = true;
    }
  }
  return scan;
}

function sealedForPublication(receipt: Receipt) {
  const { claim, seal } = receipt;
  return seal?.size === claim.size && seal.sha256 === claim.sha256 ? seal : undefined;
}

function mayHavePublished(root: string, receipt: Receipt) {
  if (!sealedForPublication(receipt)) return false;
  const stage = stat(join(root, receipt.claim.id + '.bytes'));
  return !stage || !plainFile(stage) || fileId(stage) !== receipt.claim.fileId;
}

function metadataIsUncontested(
  root: string | undefined, scan: ReceiptScan | undefined, jobId: string, documentId: string, path: string, bytes: Buffer,
) {
  const aliasId = documentId + '.json';
  if (aliasId.length > 76) return true; // Too long to be a payload ID.
  if (scan?.incomplete) return false;
  if (root && scan?.entries.some((receipt) =>
    receipt.claim.jobId.toLowerCase() === jobId.toLowerCase()
    && receipt.claim.documentId.toLowerCase() === aliasId.toLowerCase()
    && mayHavePublished(root, receipt))) return false;

  // A fully saved alias may already have retired its receipt. Its verified sidecar still establishes its role.
  const aliasRecord = path + '.json';
  const info = stat(aliasRecord);
  if (!info) return true;
  if (!plainFile(info) || !readdirSync(dirname(path)).includes(aliasId + '.json')) return false;
  const metadata = parseDocumentMetadata(readFileSync(aliasRecord, 'utf8'), aliasId);
  return sameFileState(info, stat(aliasRecord))
    && !(metadata?.byteLength === bytes.length && metadata.sha256 === digest(bytes));
}

export function isUncontestedAttachmentMetadata(directory: string, jobId: string, documentId: string, path: string, bytes: Buffer) {
  const root = stageRoot(directory, false);
  return metadataIsUncontested(root, root ? inspectReceipts(root) : undefined, jobId, documentId, path, bytes);
}

function reclaim(root: string, receipt: Receipt, scan?: ReceiptScan) {
  if (!sameFileState(receipt.info, stat(receipt.path))) throw new Error('attachment_stage_changed');
  const stage = join(root, receipt.claim.id + '.bytes');
  const info = stat(stage);
  if (info) {
    if (!matches(stage, info, receipt.claim, receipt.seal ?? receipt.claim.empty)) throw new Error('attachment_stage_changed');
    rmSync(stage);
  } else {
    // The byte rename may already have succeeded. Keep the evidence until the store has saved metadata.
    const { claim } = receipt;
    const folder = attachmentDirectory(dirname(root), claim.jobId);
    if (!folder) {
      forget(receipt);
      return;
    }
    const destination = join(folder, claim.documentId);
    const published = stat(destination);
    if (published) {
      const seal = sealedForPublication(receipt);
      const sidecar = destination + '.json';
      const metaInfo = stat(sidecar);
      if (!seal || !metaInfo || !plainFile(metaInfo)) return;
      const names = readdirSync(folder);
      if (!names.includes(claim.documentId) || !names.includes(claim.documentId + '.json')
        || !matches(destination, published, claim, seal, true)) return;
      const bytes = readFileSync(sidecar);
      const metadata = parseDocumentMetadata(bytes.toString('utf8'), claim.documentId);
      if (metadata?.sha256 !== claim.sha256 || metadata.byteLength !== claim.size
        || !metadataIsUncontested(root, scan ?? inspectReceipts(root), claim.jobId, claim.documentId, sidecar, bytes)
        || !sameFileState(metaInfo, stat(sidecar))) return;
    }
  }
  forget(receipt);
}

/** Called by the listening writer at startup and on later attempts, between synchronous attachment writes. */
export function recoverAttachmentStages(directory: string) {
  try {
    const root = stageRoot(directory, false);
    if (!root) return;
    const scan = inspectReceipts(root);
    for (const receipt of scan.entries) {
      try {
        reclaim(root, receipt, scan);
      } catch {
        // Windows sharing can outlast this attempt. Changed or unverified files stay in place.
      }
    }
  } catch {
    // An inaccessible staging directory cannot stop the listener.
  }
}

/** A completed byte rename can be verified without treating the JSON payload itself as metadata. */
export function attachmentPublication(directory: string, jobId: string, documentId: string, destination: string) {
  const root = stageRoot(directory, false);
  if (!root) return;
  const scan = inspectReceipts(root);
  let changed = false;
  for (const receipt of scan.entries) {
    const { claim } = receipt;
    const seal = sealedForPublication(receipt);
    if (claim.jobId !== jobId || claim.documentId !== documentId || !seal) continue;
    const stage = stat(join(root, claim.id + '.bytes'));
    if (stage) {
      changed ||= !plainFile(stage) || fileId(stage) !== claim.fileId;
      continue;
    }
    const info = stat(destination);
    if (info && matches(destination, info, claim, seal, true)) {
      return {
        status: 'owned',
        complete() {
          try {
            forget(receipt);
          } catch {
            // The metadata is already saved. The listener can retire the receipt later.
          }
        },
      } as const;
    }
    changed = true;
  }
  if (changed) return { status: 'changed' } as const;
  if (scan.incomplete) return { status: 'unavailable' } as const;
}

export function stageAttachmentBytes(directory: string, jobId: string, documentId: string, bytes: Buffer, sha256: string) {
  recoverAttachmentStages(directory);
  const root = stageRoot(directory, true)!;
  const id = randomUUID();
  const stage = join(root, id + '.bytes');
  const record = join(root, id + '.json');
  let fd: number;
  try {
    fd = openSync(stage, 'wx');
  } catch (error) {
    let mayExist = true;
    try {
      mayExist = !!stat(stage);
    } catch {
      // The failed create did not establish custody, and inspection also failed.
    }
    if (mayExist) reportUnverifiedStage(id);
    throw error;
  }
  let stageInfo: BigIntStats | undefined;
  let receiptFd: number | undefined;
  let receiptId: string | undefined;
  let claimText: string | undefined;
  let claimWritten = false;
  let payloadStarted = false;
  let receipt: Receipt | undefined;

  function sealWrittenBytes() {
    if (receiptFd === undefined || !stageInfo) throw new Error('attachment_stage_unavailable');
    const info = stat(stage);
    if (!info || !plainFile(info) || fileId(info) !== fileId(stageInfo) || info.size > BigInt(bytes.length)) {
      throw new Error('attachment_stage_changed');
    }
    const written = readFileSync(stage);
    if (!written.equals(bytes.subarray(0, written.length)) || !sameFileState(info, stat(stage))) {
      throw new Error('document_write_unverified');
    }
    const seal = fingerprint(info, digest(written));
    writeFileSync(receiptFd, receiptLine(seal), { flush: true });
    return seal;
  }

  try {
    let writeFailure: { error: unknown } | undefined;
    try {
      stageInfo = fstatSync(fd, { bigint: true });
      if (!plainFile(stageInfo)) throw new Error('attachment_stage_unavailable');
      receiptFd = openSync(record, 'wx');
      const receiptInfo = fstatSync(receiptFd, { bigint: true });
      if (!plainFile(receiptInfo)) throw new Error('attachment_stage_unavailable');
      receiptId = fileId(receiptInfo);
      const claim: Claim = {
        schema, id, fileId: fileId(stageInfo), receiptId,
        empty: fingerprint(stageInfo, digest(Buffer.alloc(0))), jobId, documentId, size: bytes.length, sha256,
      };
      claimText = receiptLine(claim);
      writeFileSync(receiptFd, claimText, { flush: true });
      claimWritten = true;

      payloadStarted = true;
      writeFileSync(fd, bytes, { flush: true });
    } catch (error) {
      writeFailure = { error };
    } finally {
      try {
        closeSync(fd);
      } catch (error) {
        writeFailure ??= { error };
      }
    }

    try {
      if (claimWritten && payloadStarted) {
        const sealed = sealWrittenBytes();
        if (sealed.size !== bytes.length || sealed.sha256 !== sha256) throw new Error('document_write_unverified');
      }
    } catch (error) {
      writeFailure ??= { error };
    } finally {
      if (receiptFd !== undefined) {
        try {
          closeSync(receiptFd);
        } catch (error) {
          writeFailure ??= { error };
        }
      }
    }
    if (writeFailure) throw writeFailure.error;
    receipt = readReceipt(root, id + '.json');
    if (!receipt?.seal) throw new Error('attachment_stage_unavailable');
  } catch (error) {
    let recoverable = false;
    try {
      receipt = readReceipt(root, id + '.json');
    } catch {
      // A failed receipt write may leave only a fragment.
    }
    try {
      if (receipt) {
        recoverable = !payloadStarted || !!receipt.seal;
        reclaim(root, receipt);
      } else if (!payloadStarted && stageInfo && sameFileState(stageInfo, stat(stage))) {
        rmSync(stage);
      }
    } catch {
      // Preserve the original I/O error and any evidence that can be used for a later attempt.
    }
    try {
      if (!receipt && !payloadStarted && receiptId && claimText) {
        const info = stat(record);
        if (info && plainFile(info) && fileId(info) === receiptId && info.size <= BigInt(claimText.length)
          && claimText.startsWith(readFileSync(record, 'utf8')) && sameFileState(info, stat(record))) rmSync(record);
      }
      recoverable ||= !stat(stage) && !stat(record);
    } catch {
      // The remaining entries may still be locked or unverified.
    }
    if (!recoverable) {
      // Exclusive creation, the initial claim and the observed write are separate durable states.
      reportUnverifiedStage(id);
    }
    throw error;
  }

  const owned = receipt;
  const seal = receipt.seal!;
  activeStages.add(stage);
  let moved = false;
  let complete = false;
  let discarded = false;
  return {
    publish(destination: string) {
      if (moved || discarded || !stageRoot(directory, false)) throw new Error('attachment_stage_changed');
      const info = stat(stage);
      if (!info || !sameFileState(owned.info, stat(record)) || !matches(stage, info, owned.claim, seal)) {
        throw new Error('attachment_stage_changed');
      }
      try {
        renameStoreFile(stage, destination);
      } catch (error) {
        if (isSharingError(error)) throw new AttachmentPublicationBusy(error);
        throw error;
      }
      moved = true;
    },
    complete() {
      complete = true;
    },
    discard() {
      if (discarded) return;
      try {
        if (!stageRoot(directory, false)) throw new Error('attachment_stage_changed');
        if (!moved) reclaim(root, owned);
        else if (complete) forget(owned);
        discarded = true;
      } catch (error) {
        if (!moved) throw error;
      } finally {
        activeStages.delete(stage);
      }
    },
  };
}
