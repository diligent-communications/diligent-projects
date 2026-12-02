import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { OperationFailure } from './catalog.ts';

const busyCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
const waits = [25, 50, 100, 200, 400, 800];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Keep the synchronous read/check/write sequence intact while Windows releases a file handle. */
export function renameStorePath(temporary: string, destination: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, destination);
      return;
    } catch (error) {
      if (!busyCodes.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      const wait = waits[attempt];
      if (wait === undefined) {
        throw new OperationFailure('store_busy', 'The saved file is busy. Try saving again.');
      }
      Atomics.wait(sleeper, 0, 0, wait);
    }
  }
}

export function replaceStoreFile(temporary: string, destination: string, contents?: string | Uint8Array): void {
  try {
    if (contents !== undefined) writeFileSync(temporary, contents);
    renameStorePath(temporary, destination);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } finally {
      // Preserve the save refusal even if an external handle is still blocking removal of the staging file.
      throw error;
    }
  }
}
