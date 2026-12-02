import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { OperationFailure } from './catalog.ts';

const busyCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
const waits = [25, 50, 100, 200, 400, 800];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Keep the synchronous read/check/write sequence intact while Windows releases a file handle. */
export function renameStorePath(temporary: string, destination: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, destination);
    } catch (error) {
      if (!busyCodes.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      const wait = waits[attempt];
      if (wait === undefined) {
        throw new OperationFailure('store_busy', 'The saved file is busy. Try saving again.');
      }
      Atomics.wait(sleeper, 0, 0, wait);
      continue;
    }
    cleanStoreStages(destination);
    return;
  }
}

// Only retry cleanup of stages this process has abandoned, never a stage another writer may still need.
const abandoned = new Map<string, Map<string, () => void>>();

export function discardStoreStage(temporary: string, destination: string, remove = () => rmSync(temporary, { force: true })): void {
  const folder = dirname(destination);
  const stages = abandoned.get(folder) ?? new Map<string, () => void>();
  try {
    remove();
    stages.delete(temporary);
    if (stages.size === 0) abandoned.delete(folder);
  } catch {
    stages.set(temporary, remove);
    abandoned.set(folder, stages);
  }
}

export function cleanStoreStages(destination: string): void {
  for (const [temporary, remove] of abandoned.get(dirname(destination)) ?? []) {
    discardStoreStage(temporary, destination, remove);
  }
}

export function replaceStoreFile(destination: string, contents: string | Uint8Array): void {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { flag: 'wx' });
    renameStorePath(temporary, destination);
  } catch (error) {
    discardStoreStage(temporary, destination);
    throw error;
  }
}
