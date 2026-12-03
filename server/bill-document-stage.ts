import { createHash } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, rmSync, writeSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { isDrawsId, maxBillDocumentBytes } from '../src/draws/model.ts';

// A bill document (a vendor bill file or a signed contract copy) is staged as `<sha256>.<uuid>.tmp` beside its final
// `<sha256>` name in `bill-documents/<jobId>/`; older versions staged it as `<sha256>.tmp`. The name states the content,
// so a stage is verifiably this app's own unpublished copy when it is a plain, singly linked file of a bill document's
// size whose bytes hash to that name. Its file identity is taken when it is verified and checked again immediately
// before removal, so a file put in its place meanwhile is never removed. Backups already leave out `.tmp` names.
const stageName = /^([0-9a-f]{64})(?:\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.tmp$/;

type FileIdentity = { dev: bigint; ino: bigint };

/** What one pass did: verified stages removed, and stage-named files it left in place. */
export type BillStageRecovery = { removed: number; kept: number };

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The file at `path` is a plain file with one link, and when `identity` is given, that very file. */
function plainFileAt(path: string, identity?: FileIdentity): BigIntStats | undefined {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1n) return undefined;
  if (identity && (info.dev !== identity.dev || info.ino !== identity.ino)) return undefined;
  return info;
}

/** A stage this store wrote: a plain, singly linked file of a bill document's size whose bytes match its name. */
export function ownedBillStage(path: string, sha256: string, identity?: FileIdentity): boolean {
  const info = plainFileAt(path, identity);
  if (!info || info.size === 0n || info.size > BigInt(maxBillDocumentBytes)) return false;
  return digest(readFileSync(path)) === sha256;
}

/**
 * Remove the verified stages in one job's bill-document folder once Windows allows it. Each stage is identified by its
 * file identity, its bytes are checked against the digest in its name, and it must still be that very file immediately
 * before removal. A published document never has a stage name. A changed, partial, linked or unrecognized file stays,
 * and a stage still held stays for a later attempt. A folder that cannot be inspected or listed, or one reached
 * through a link, is left alone. Never throws.
 */
export function removeOwnedBillStages(folder: string): BillStageRecovery {
  const result = { removed: 0, kept: 0 };
  let names: string[];
  try {
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return result;
    names = readdirSync(folder);
  } catch {
    return result;
  }
  for (const name of names) {
    const sha256 = stageName.exec(name)?.[1];
    if (!sha256) continue;
    const path = join(folder, name);
    try {
      const info = plainFileAt(path);
      const identity = info && { dev: info.dev, ino: info.ino };
      if (identity && ownedBillStage(path, sha256, identity) && plainFileAt(path, identity)) {
        rmSync(path);
        result.removed += 1;
        continue;
      }
    } catch {
      // Still held, or no longer readable: kept for a later attempt.
    }
    result.kept += 1;
  }
  return result;
}

/**
 * Listener maintenance for the data directory's bill-document stages: the same verified removal the next save of a
 * job's documents runs, over every job folder, so a stage Windows released after its request ended, or after the
 * process that wrote it stopped, is reclaimed without another save. Only real folders named as job IDs are entered.
 * Never throws.
 */
export function recoverBillDocumentStages(directory: string): BillStageRecovery {
  const total = { removed: 0, kept: 0 };
  try {
    const root = join(directory, 'bill-documents');
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return total;
    for (const jobId of readdirSync(root)) {
      if (!isDrawsId(jobId)) continue;
      const pass = removeOwnedBillStages(join(root, jobId));
      total.removed += pass.removed;
      total.kept += pass.kept;
    }
  } catch {
    // Maintenance only: what was not reached is tried again on the next pass.
  }
  return total;
}

/**
 * Create `stage` (never an existing file) and write all of `bytes`. If the write fails after creation, the file is
 * removed only while it is still the one this call created and holds only the start of these bytes; a file this call
 * did not create, or one replaced since, is never touched. Returns the stage's identity.
 */
export function writeBillStage(stage: string, bytes: Uint8Array): FileIdentity {
  const fd = openSync(stage, 'wx');
  let identity: FileIdentity | undefined;
  let failure: { error: unknown } | undefined;
  try {
    const created = fstatSync(fd, { bigint: true });
    identity = { dev: created.dev, ino: created.ino };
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
    const info = identity && plainFileAt(stage, identity);
    if (info && info.size <= BigInt(bytes.length) && readFileSync(stage).equals(Buffer.from(bytes).subarray(0, Number(info.size)))) rmSync(stage);
  } catch {
    // Kept; it was never published.
  }
  throw failure.error;
}
