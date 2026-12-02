import { randomUUID } from 'node:crypto';
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const busyCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
const waits = [25, 50, 100, 200, 400, 800];
const sleeper = new Int32Array(new SharedArrayBuffer(4));
// Only paths this process created exclusively and failed to remove are eligible for later cleanup.
const abandoned = new Map<string, Set<string>>();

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

export function replaceStoreFile(path: string, contents: string): void {
  const destination = resolve(path);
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
    if (!removeStage(temporary)) {
      const stages = abandoned.get(destination) ?? new Set<string>();
      stages.add(temporary);
      abandoned.set(destination, stages);
    }
    throw error;
  }

  const stages = abandoned.get(destination);
  if (!stages) return;
  for (const stage of stages) {
    if (removeStage(stage)) stages.delete(stage);
  }
  if (stages.size === 0) abandoned.delete(destination);
}
