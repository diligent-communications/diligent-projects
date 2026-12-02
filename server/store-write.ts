import { randomUUID } from 'node:crypto';
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';

const busyCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
const waits = [25, 50, 100, 200, 400, 800];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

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

export function replaceStoreFile(destination: string, contents: string): void {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  const file = openSync(temporary, 'wx');
  try {
    try {
      writeFileSync(file, contents);
    } finally {
      closeSync(file);
    }
    renameStorePath(temporary, destination);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // A lock can prevent cleanup too. The next save uses its own staging file.
    }
    throw error;
  }
}
