import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/**
 * How a platform claims a data folder. Each is held by the system for exactly as long as the process lives, so an
 * ordinary stop, a closed window or a crash releases it, nothing is left to go stale and nothing is ever unlinked.
 * - `pipe`: Windows. A named pipe, created as its first instance only.
 * - `abstract`: Linux. An abstract socket; it exists only in the kernel, never on disk.
 * - `file`: macOS and every other system. Abstract sockets are Linux-only, so libuv refuses the name there. Instead the
 *   claim is an exclusive SQLite lock (fcntl on POSIX) on an empty file inside the folder.
 */
export type ClaimKind = 'pipe' | 'abstract' | 'file';

export function claimKind(platform: NodeJS.Platform = process.platform): ClaimKind {
  if (platform === 'win32') return 'pipe';
  return platform === 'linux' ? 'abstract' : 'file';
}

/**
 * The `file` claim, inside the folder itself, so every name for the folder reaches the same file. It stays empty and
 * ends in `.tmp`, which backups leave out.
 */
export const claimFileName = '.listener-claim.tmp';

/**
 * The name of one data folder's `pipe` or `abstract` claim. It comes from the folder's resolved path, so a junction,
 * link, `..`, short name or another casing on Windows names the same claim as the folder itself.
 */
export function storeClaimName(directory: string, platform: NodeJS.Platform = process.platform) {
  const kind = claimKind(platform);
  if (kind === 'file') throw new Error(`a ${platform} claim is the file ${claimFileName} in the folder, not a name`);
  const real = realpathSync.native(directory);
  const key = kind === 'pipe' ? real.toLowerCase() : real;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 40);
  return kind === 'pipe' ? `\\\\.\\pipe\\diligent-projects-store-${digest}` : `\0diligent-projects-store-${digest}`;
}

/** What a claim holds open. Kept here for the life of the process, so the claim is never collected and released. */
const held: unknown[] = [];

/** How long a start waits on a folder whose claim is being taken at the same moment by another start. */
const claimWaitMs = 1000;

function claimFile(directory: string): DatabaseSync {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) throw new Error('this Node.js has no node:sqlite to claim the folder with');
  const database = new sqlite.DatabaseSync(join(directory, claimFileName), { timeout: claimWaitMs });
  try {
    // An in-memory journal keeps the claim to one empty file. The transaction is never ended: its exclusive lock is the
    // claim, and the system drops it with the process.
    database.exec('PRAGMA journal_mode = MEMORY');
    database.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    database.close();
    throw error;
  }
  return database;
}

/**
 * Claims a data folder for this listener before any recovery or write. Only one process can hold it. Another start,
 * by any name for the folder, gets `inUse` and must not touch the folder. No claim is written into the folder's
 * records, so backups and restores do not see it.
 */
export function claimStore(
  directory: string,
  claimed: () => void,
  refused: (error: Error, inUse: boolean) => void,
  platform: NodeJS.Platform = process.platform,
) {
  if (claimKind(platform) === 'file') {
    let database: DatabaseSync;
    try {
      database = claimFile(directory);
    } catch (error) {
      const busy = (error as { errcode?: number }).errcode === 5; // SQLITE_BUSY: another process holds the lock.
      refused(error instanceof Error ? error : new Error(String(error)), busy);
      return;
    }
    held.push(database);
    claimed();
    return;
  }
  const claim = createServer((socket) => socket.destroy());
  const fail = (error: NodeJS.ErrnoException) => refused(error, error.code === 'EADDRINUSE');
  claim.once('error', fail);
  claim.listen(storeClaimName(directory, platform), () => {
    claim.off('error', fail);
    claim.unref();
    held.push(claim);
    claimed();
  });
}
