import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { billingBackupFiles } from './billing-store.ts';
import { invalid, OperationFailure } from './catalog.ts';
import { wordingBackupFiles } from './documents-store.ts';
import { drawsBackupFiles } from './draws-store.ts';
import { jobBackupFiles } from './job-store.ts';
import { paperBackupFiles } from './paper-store.ts';
import { scheduleBackupFiles } from './schedule-store.ts';
import { themeBackupFiles } from './theme-store.ts';
import { checkZipSize, crc32, planZip } from './zip.ts';

export type BackupEntry = { path: string; byteLength: number; sha256: string };
export type BackupCounts = { jobs: number; schedules: number; drawBooks: number; invoices: number; customers: number; files: number };
export type BackupManifest = {
  schema: 'projects-backup/v1';
  madeAt: string;
  entries: BackupEntry[];
  unclaimed: { sourcePath: string; path: string; byteLength: number }[];
  leftOut: string[];
  counts: BackupCounts;
  totalBytes: number;
};

type InventoryEntry = { sourcePath: string; path: string; unclaimed: boolean };
const stores: readonly { record?: string; files?: RegExp }[] = [
  jobBackupFiles, scheduleBackupFiles, drawsBackupFiles, billingBackupFiles, wordingBackupFiles, themeBackupFiles, paperBackupFiles,
];
export const backupRangeLimit = 8_388_608;
const chunkSize = 64 * 1024;

function leftOut(path: string) {
  const name = path.split('/').at(-1)!;
  return path === 'device-edits.json' || name.endsWith('.tmp') || name.startsWith('.staging-') || name.startsWith('.meta-');
}

export function safeBackupPath(path: string) {
  return !/[\\:\x00-\x1f\x7f]/.test(path) && path.split('/').every((part) => part && part !== '.' && part !== '..');
}

function owned(path: string) {
  return stores.some((store) => path === store.record || store.files?.test(path));
}

function unreadable(path: string): never {
  throw new OperationFailure('backup_unreadable', 'Could not read ' + path + ' for the backup.', { path });
}

function unclaimedPath(sourcePath: string) {
  // Reserve percent escapes so unsafe source names cannot collide with literal escapes.
  return 'unclaimed/' + sourcePath.replace(/[%\\:\x00-\x1f\x7f]/g,
    (character) => '%' + character.charCodeAt(0).toString(16).padStart(2, '0'));
}

function inventory(directory: string) {
  const entries: InventoryEntry[] = [];
  const excluded: string[] = [];
  function visit(folder: string) {
    let items;
    try {
      items = readdirSync(join(directory, folder), { withFileTypes: true });
    } catch {
      unreadable(folder || 'the data folder');
    }
    for (const item of items) {
      const sourcePath = folder ? folder + '/' + item.name : item.name;
      if (leftOut(sourcePath)) {
        excluded.push(sourcePath);
      } else if (item.isDirectory()) {
        visit(sourcePath);
      } else if (!item.isFile()) {
        excluded.push(sourcePath);
      } else {
        const unclaimed = !safeBackupPath(sourcePath) || !owned(sourcePath);
        entries.push({ sourcePath, path: unclaimed ? unclaimedPath(sourcePath) : sourcePath, unclaimed });
      }
    }
  }
  visit('');
  return { entries: entries.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path)), excluded: excluded.sort() };
}

/** Read one file through bounded chunks and name the entry if disk I/O fails. */
function* fileChunks(directory: string, path: string, expected?: number): Generator<Buffer> {
  let fd: number | undefined;
  try {
    fd = openSync(join(directory, path), 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile() || (expected !== undefined && expected !== stat.size)) unreadable(path);
    checkZipSize(path, stat.size);
    for (let offset = 0; offset < stat.size;) {
      const bytes = Buffer.allocUnsafe(Math.min(chunkSize, stat.size - offset));
      const read = readSync(fd, bytes, 0, bytes.length, offset);
      if (!read) unreadable(path);
      offset += read;
      yield bytes.subarray(0, read);
    }
  } catch (error) {
    if (error instanceof RangeError) throw new OperationFailure('backup_too_large', error.message, { path });
    unreadable(path);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function fingerprint(directory: string, path: string, readChunk?: (bytes: Buffer, offset: number) => void) {
  const sha256 = createHash('sha256');
  let crc = 0;
  let byteLength = 0;
  for (const bytes of fileChunks(directory, path)) {
    sha256.update(bytes);
    crc = crc32(bytes, crc);
    readChunk?.(bytes, byteLength);
    byteLength += bytes.length;
  }
  return { byteLength, sha256: sha256.digest('hex'), crc };
}

function record(directory: string, entries: Set<string>, path: string): Record<string, object | undefined> {
  if (!entries.has(path)) return {};
  try {
    const value = JSON.parse(readFileSync(join(directory, path), 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Inventory found this store record. An unreadable record must fail the export.
  }
  unreadable(path);
}

function snapshot(directory: string, madeAt: string) {
  // Inventory and preflight are synchronous like the stores' writes. Every byte
  // is checked before a response can advertise the backup as a whole.
  const { entries, excluded } = inventory(directory);
  const kept = entries.map((entry) => ({ ...entry, ...fingerprint(directory, entry.sourcePath) }));
  const names = new Set(entries.filter((entry) => !entry.unclaimed).map((entry) => entry.path));
  const jobs = record(directory, names, jobBackupFiles.record);
  const schedules = record(directory, names, scheduleBackupFiles.record);
  const draws = record(directory, names, drawsBackupFiles.record);
  const billing = record(directory, names, billingBackupFiles.record);
  const count = (table: object | undefined) => Object.keys(table ?? {}).length;
  const manifest: BackupManifest = {
    schema: 'projects-backup/v1',
    madeAt,
    entries: kept.map(({ path, byteLength, sha256 }) => ({ path, byteLength, sha256 })),
    unclaimed: kept.filter((entry) => entry.unclaimed).map(({ sourcePath, path, byteLength }) => ({ sourcePath, path, byteLength })),
    leftOut: excluded,
    counts: {
      jobs: count(jobs.jobs),
      schedules: count(schedules.schedules),
      drawBooks: count(draws.jobs),
      invoices: count(billing.invoices),
      customers: count(billing.customers),
      files: [...names].filter((path) => !stores.some((store) => store.record === path)).length,
    },
    totalBytes: kept.reduce((total, entry) => total + entry.byteLength, 0),
  };
  return { manifest, kept };
}

export function backupManifest(directory: string, madeAt: string): BackupManifest {
  return snapshot(directory, madeAt).manifest;
}

export function readBackupEntry(directory: string, path: string, sha256: string, offset: number, length: number) {
  if (!safeBackupPath(path)) invalid('path', 'must be a path relative to the data folder, using /');
  const listed = inventory(directory).entries.find((entry) => entry.path === path);
  if (!listed) {
    throw new OperationFailure('backup_entry_unknown', path + ' is not in the backup.', { path });
  }
  const range: Buffer[] = [];
  const entry = fingerprint(directory, listed.sourcePath, (bytes, start) => {
    if (start < offset + length && offset < start + bytes.length) {
      range.push(bytes.subarray(Math.max(0, offset - start), offset + length - start));
    }
  });
  if (entry.sha256 !== sha256) {
    throw new OperationFailure('backup_changed', path + ' changed. Start again with backup.export.', { path });
  }
  if (offset > entry.byteLength) invalid('offset', 'must be within the entry');
  return { path, sha256, byteLength: entry.byteLength, offset, bytesBase64: Buffer.concat(range).toString('base64') };
}

export function backupZip(directory: string, now: Date) {
  const { manifest, kept } = snapshot(directory, now.toISOString());
  const manifestBytes = Buffer.from(JSON.stringify(manifest) + '\n');
  let zip: ReturnType<typeof planZip>;
  try {
    zip = planZip([{ path: 'backup.json', byteLength: manifestBytes.length, crc: crc32(manifestBytes) }, ...kept]);
  } catch (error) {
    throw new OperationFailure('backup_too_large', (error as Error).message);
  }
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const date = pad(now.getFullYear(), 4) + pad(now.getMonth() + 1) + pad(now.getDate());
  const time = pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
  const fileName = 'projects-backup-' + date + '-' + time + '.zip';
  const sources = new Map(kept.map((entry) => [entry.path, entry.sourcePath]));
  function* chunks() {
    for (const entry of zip.local) {
      yield entry.header;
      if (entry.path === 'backup.json') yield manifestBytes;
      else yield* fileChunks(directory, sources.get(entry.path)!, entry.byteLength);
    }
    yield* zip.tail;
  }
  return { manifest, fileName, byteLength: zip.byteLength, chunks };
}
