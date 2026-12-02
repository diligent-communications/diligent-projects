import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const busyCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
const waits = [25, 50, 100, 200, 400, 800];
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const receiptSuffix = '.failed.tmp';
const stageId = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const receiptFormat = /^projects-store-stage\/v1:\d+:\d+:-?\d+\n$/;
// Retain the existing in-process fallback when the directory won't accept a receipt yet.
const pendingReceipts = new Map<string, Map<string, string>>();

/** Keep the store's synchronous read, revision check and save together during a short Windows file lock. */
function renameStorePath(temporary: string, destination: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, destination);
      return;
    } catch (error) {
      const wait = waits[attempt];
      if (wait === undefined || !busyCodes.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      Atomics.wait(sleeper, 0, 0, wait);
    }
  }
}

function removeStage(temporary: string): boolean {
  try {
    rmSync(temporary, { force: true });
    return true;
  } catch {
    return false;
  }
}

function stageIdentity(stat: BigIntStats): string {
  return `projects-store-stage/v1:${stat.dev}:${stat.ino}:${stat.birthtimeNs}\n`;
}

function writeReceipt(stage: string, identity: string): boolean {
  try {
    writeFileSync(stage + receiptSuffix, identity, { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

function reclaim(stage: string, identity: string): boolean {
  const file = lstatSync(stage, { bigint: true, throwIfNoEntry: false });
  return !file || (file.isFile() && stageIdentity(file) === identity && removeStage(stage));
}

/** Only a writer that has finished with its stage leaves a receipt. Unmarked files can still be live. */
function reclaimFailedStages(destination: string): void {
  const pending = pendingReceipts.get(destination);
  if (pending) {
    for (const [stage, identity] of pending) {
      try {
        if (reclaim(stage, identity) || writeReceipt(stage, identity)) pending.delete(stage);
      } catch {
        // A later save can retry cleanup if the file is still inaccessible.
      }
    }
    if (pending.size === 0) pendingReceipts.delete(destination);
  }

  const directory = dirname(destination);
  const prefix = `${basename(destination)}.`;
  const suffix = `.tmp${receiptSuffix}`;
  try {
    for (const file of readdirSync(directory, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.startsWith(prefix) || !file.name.endsWith(suffix)
        || !stageId.test(file.name.slice(prefix.length, -suffix.length))) continue;
      const receipt = join(directory, file.name);
      try {
        const identity = readFileSync(receipt, 'utf8');
        const stage = receipt.slice(0, -receiptSuffix.length);
        if (receiptFormat.test(identity) && reclaim(stage, identity)) removeStage(receipt);
      } catch {
        // Another process may have removed the receipt, or the file may still be busy.
      }
    }
  } catch {
    // Cleanup is best effort even when the directory can't be read.
  }
}

export function replaceStoreFile(path: string, contents: string): void {
  const destination = resolve(path);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  const file = openSync(temporary, 'wx');
  let identity: string | undefined;
  try {
    try {
      try {
        const stat = fstatSync(file, { bigint: true });
        if (stat.ino !== 0n) identity = stageIdentity(stat);
      } catch {
        // Failure to capture cleanup ownership should not prevent publication.
      }
      writeFileSync(file, contents);
    } finally {
      closeSync(file);
    }
    renameStorePath(temporary, destination);
  } catch (error) {
    if (!removeStage(temporary) && identity && !writeReceipt(temporary, identity)) {
      const stages = pendingReceipts.get(destination) ?? new Map<string, string>();
      stages.set(temporary, identity);
      pendingReceipts.set(destination, stages);
    }
    throw error;
  }

  reclaimFailedStages(destination);
}
