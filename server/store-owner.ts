import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:net';

/**
 * The name of one data folder's owner claim. It comes from the folder's resolved path, so a junction, link, `..`, short
 * name or another casing on Windows names the same claim as the folder itself.
 */
export function storeClaimName(directory: string) {
  const real = realpathSync.native(directory);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 40);
  // A named pipe on Windows and an abstract socket on Linux: the system holds either one for exactly as long as the
  // process lives, so an ordinary stop, a closed window or a crash releases it and no record is left to go stale.
  return process.platform === 'win32' ? `\\\\.\\pipe\\diligent-projects-store-${digest}` : `\0diligent-projects-store-${digest}`;
}

/**
 * Claims a data folder for this listener before any recovery or write. Only one process can hold the claim; a second
 * gets EADDRINUSE and must not touch the folder. The claim is not a file in the folder, so backups and restores do not see it.
 */
export function claimStore(directory: string, claimed: (claim: Server) => void, refused: (error: NodeJS.ErrnoException) => void) {
  const claim = createServer((socket) => socket.destroy());
  claim.once('error', refused);
  claim.listen(storeClaimName(directory), () => {
    claim.off('error', refused);
    claim.unref();
    claimed(claim);
  });
}
