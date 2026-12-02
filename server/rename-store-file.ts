import { renameSync } from 'node:fs';

const renameDelaysMs = [20, 40, 80, 160];
const renameWait = new Int32Array(new SharedArrayBuffer(4));

/** The listening local API is the sole writer. Keep retries synchronous so another request
 * cannot reuse the fixed stage during the wait. On exhaustion the next save still reuses it.
 */
export function renameStoreFile(tempPath: string, databasePath: string) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tempPath, databasePath);
      return;
    } catch (error) {
      const delay = renameDelaysMs[attempt];
      const { code } = error as NodeJS.ErrnoException;
      if (delay === undefined || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error;
      Atomics.wait(renameWait, 0, 0, delay);
    }
  }
}
