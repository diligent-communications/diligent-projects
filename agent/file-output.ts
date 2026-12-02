import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, open, rename, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { safeBackupPath, type BackupCounts, type BackupManifest } from '../server/backup.ts';
import { crc32, planZip, type ZipEntry } from '../server/zip.ts';
import { OperationFailure } from '../server/catalog.ts';

type FileReceipt = { path: string; byteLength: number; sha256: string; counts?: BackupCounts } & Record<string, unknown>;

function badFile(message: string): never {
  throw new OperationFailure('file_unverified', message);
}

async function readAt(file: FileHandle, offset: number, size: number) {
  const bytes = Buffer.allocUnsafe(size);
  let filled = 0;
  while (filled < size) {
    const { bytesRead } = await file.read(bytes, filled, size - filled, offset + filled);
    if (bytesRead === 0) badFile('The downloaded ZIP ended early.');
    filled += bytesRead;
  }
  return bytes;
}

async function destinationExists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Check the stored entries and ZIP directory using only the manifest and bounded chunks. */
async function verifyBackup(path: string) {
  const file = await open(path, 'r');
  try {
    const { size: byteLength } = await file.stat();
    const firstHeader = await readAt(file, 0, 41);
    const manifestSize = firstHeader.readUInt32LE(18);
    if (firstHeader.readUInt32LE(0) !== 0x04034b50 || firstHeader.toString('utf8', 30) !== 'backup.json'
      || manifestSize > byteLength - 41 || manifestSize > 32 * 1024 * 1024) {
      badFile('The downloaded ZIP has no valid backup.json.');
    }
    const manifestBytes = await readAt(file, 41, manifestSize);
    let manifest: BackupManifest;
    try {
      manifest = JSON.parse(manifestBytes.toString('utf8'));
    } catch {
      badFile('Could not read backup.json in the downloaded ZIP.');
    }
    if (manifest?.schema !== 'projects-backup/v1' || !Array.isArray(manifest.entries) || !manifest.counts) {
      badFile('The downloaded ZIP has an invalid backup manifest.');
    }
    const digest = createHash('sha256').update(firstHeader).update(manifestBytes);
    const entries: ZipEntry[] = [{ path: 'backup.json', byteLength: manifestSize, crc: crc32(manifestBytes) }];
    const names = new Set(['backup.json']);
    let position = 41 + manifestSize;
    let total = 0;
    for (const entry of manifest.entries) {
      if (!entry || typeof entry.path !== 'string' || !safeBackupPath(entry.path) || names.has(entry.path)
        || !Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0 || typeof entry.sha256 !== 'string') {
        badFile('The manifest contains an invalid ZIP entry.');
      }
      names.add(entry.path);
      total += entry.byteLength;
      const local = await readAt(file, position, 30 + Buffer.byteLength(entry.path));
      digest.update(local);
      position += local.length;
      if (entry.byteLength > byteLength - position) badFile('The ZIP is missing bytes for ' + entry.path + '.');
      let crc = 0;
      const hash = createHash('sha256');
      for (let remaining = entry.byteLength; remaining > 0;) {
        const bytes = await readAt(file, position, Math.min(64 * 1024, remaining));
        crc = crc32(bytes, crc);
        hash.update(bytes);
        digest.update(bytes);
        position += bytes.length;
        remaining -= bytes.length;
      }
      if (hash.digest('hex') !== entry.sha256) badFile('The SHA-256 does not match for ' + entry.path + '.');
      entries.push({ path: entry.path, byteLength: entry.byteLength, crc });
    }
    const zip = planZip(entries);
    if (byteLength !== zip.byteLength || total !== manifest.totalBytes) badFile('The backup ZIP lengths do not match.');
    for (const entry of zip.local) {
      if (!entry.header.equals(await readAt(file, entry.dataOffset - entry.header.length, entry.header.length))) {
        badFile('The ZIP header does not match for ' + entry.path + '.');
      }
    }
    for (const part of zip.tail) {
      if (!part.equals(await readAt(file, position, part.length))) badFile('The ZIP directory does not match the manifest.');
      digest.update(part);
      position += part.length;
    }
    return { byteLength, sha256: digest.digest('hex'), counts: manifest.counts };
  } finally {
    await file.close();
  }
}

function fileExists(path: string) {
  return new OperationFailure('file_exists', 'The output file already exists: ' + path + '. --out refuses to overwrite it.');
}

async function publishExclusive(temporary: string, path: string) {
  try {
    await link(temporary, path);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
  }
  // Some USB drives and shares cannot link. Own the destination before copying
  // so we can remove a failed copy without touching a file created by someone else.
  const destination = await open(path, 'wx', 0o600);
  try {
    await pipeline(createReadStream(temporary), destination.createWriteStream());
  } catch (error) {
    await destination.close().catch(() => {});
    await unlink(path);
    throw error;
  }
}

export async function saveFileOutput(
  destination: string,
  overwrite: boolean,
  getFile: () => Promise<unknown>,
  downloadZip?: () => Promise<Response>,
): Promise<FileReceipt> {
  const path = resolve(destination);
  const temporary = join(dirname(path), '.projects-output-' + randomUUID() + '.tmp');
  try {
    if (!overwrite && await destinationExists(path)) throw fileExists(path);
    let verified: Pick<FileReceipt, 'byteLength' | 'sha256' | 'counts'> & Record<string, unknown>;
    if (downloadZip) {
      const response = await downloadZip();
      if (!response.ok || !response.body) {
        const error = await response.json().catch(() => null) as { code?: string; reason?: string } | null;
        throw new OperationFailure(error?.code ?? 'file_unavailable', error?.reason ?? 'The local API did not return a backup ZIP.');
      }
      await pipeline(response.body, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      verified = await verifyBackup(temporary);
    } else {
      const file = await getFile() as Record<string, unknown> | null;
      if (typeof file?.bytesBase64 !== 'string' || typeof file.byteLength !== 'number' || typeof file.sha256 !== 'string') {
        badFile('This operation did not return bytesBase64, byteLength and sha256.');
      }
      const { bytesBase64, ...metadata } = file;
      const bytes = Buffer.from(bytesBase64, 'base64');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (bytesBase64 !== bytes.toString('base64') || bytes.length !== file.byteLength || sha256 !== file.sha256) {
        badFile('The returned file length or SHA-256 does not match.');
      }
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      verified = { ...metadata, byteLength: bytes.length, sha256 };
    }
    if (overwrite) await rename(temporary, path);
    else await publishExclusive(temporary, path);
    return { ...verified, path };
  } catch (error) {
    if (error instanceof OperationFailure) throw error;
    const disk = error as NodeJS.ErrnoException;
    if (disk.code === 'EEXIST') throw fileExists(path);
    if (disk.syscall) throw new OperationFailure('file_destination_unwritable', 'Could not write the output file to ' + path + '.');
    throw new OperationFailure('file_output_failed', 'Could not save the file at ' + path + '.');
  } finally {
    await unlink(temporary).catch(() => {});
  }
}
