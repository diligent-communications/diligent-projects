import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { maxLogoBytes, type BusinessLogo, type LogoMediaType } from '../src/billing/model.ts';
import { OperationFailure } from './catalog.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpegSignature = Buffer.from([255, 216, 255]);

export function logoMediaType(bytes: Buffer): LogoMediaType | undefined {
  if (bytes.subarray(0, pngSignature.length).equals(pngSignature)) return 'image/png';
  if (bytes.subarray(0, jpegSignature.length).equals(jpegSignature)) return 'image/jpeg';
}

function pngDimensions(bytes: Buffer) {
  if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  let imageData = false;
  for (let start = 33; start + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(start);
    const end = start + length + 12;
    if (end > bytes.length) return;
    const type = bytes.toString('ascii', start + 4, start + 8);
    if (type === 'IDAT' && length > 0) imageData = true;
    if (type === 'IEND') return imageData && length === 0 && end === bytes.length ? { width, height } : undefined;
    start = end;
  }
}

function jpegDimensions(bytes: Buffer) {
  if (bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return;
  let dimensions: { width: number; height: number } | undefined;
  for (let start = 2; start + 3 < bytes.length;) {
    if (bytes[start++] !== 255) return;
    while (bytes[start] === 255) start++;
    if (start + 2 >= bytes.length) return;
    const marker = bytes[start++]!;
    const length = bytes.readUInt16BE(start);
    const end = start + length;
    if (length < 2 || end > bytes.length - 2) return;
    if (marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204) {
      if (length < 11 || length !== 8 + 3 * bytes[start + 7]!) return;
      dimensions = { width: bytes.readUInt16BE(start + 5), height: bytes.readUInt16BE(start + 3) };
    }
    if (marker === 218) return length >= 8 && end < bytes.length - 2 ? dimensions : undefined;
    start = end;
  }
}

function logoInvalid(reason: string): never {
  throw new OperationFailure('logo_invalid', reason, { reason });
}

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// A logo is staged as `<sha256>.<uuid>.tmp` (or, from older versions, `<sha256>.tmp`) beside its final `<sha256>` name.
// The name states the content, so a stage is verifiably the app's own when it is a plain, singly linked file whose
// bytes hash to that name. Backups already leave out `.tmp` names.
const stageName = /^([0-9a-f]{64})(?:\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.tmp$/;

type FileIdentity = { dev: bigint; ino: bigint };

/** The file at `path` is a plain file with one link, and when `identity` is given, that very file. */
function plainFileAt(path: string, identity?: FileIdentity): BigIntStats | undefined {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1n) return undefined;
  if (identity && (info.dev !== identity.dev || info.ino !== identity.ino)) return undefined;
  return info;
}

/** A stage this module wrote: a plain file with one link whose bytes match the digest in its name. */
function ownedStage(path: string, sha256: string, identity?: FileIdentity) {
  const info = plainFileAt(path, identity);
  if (!info || info.size > BigInt(maxLogoBytes)) return false;
  return digest(readFileSync(path)) === sha256;
}

/** What one maintenance pass did: stages removed, and stage-named files it left in place. */
export type LogoStageRecovery = { removed: number; kept: number };

/**
 * Remove stages that Windows kept from an earlier save once they can be removed. Only verified stages go: the stage
 * is identified by its file identity, its bytes are checked against the digest in its name, and it must still be that
 * very file immediately before removal. A partial, changed or unrecognized one stays, and a stage still held stays for
 * a later attempt. This is maintenance only: a folder that cannot be inspected or listed, or one reached through a
 * link, is left alone and the request's own logo handling answers.
 */
function removeOwnedStages(folder: string): LogoStageRecovery {
  const result = { removed: 0, kept: 0 };
  let names: string[];
  try {
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return result;
    names = readdirSync(folder);
  } catch {
    return result;
  }
  for (const name of names) {
    const sha256 = stageName.exec(name)?.[1];
    if (!sha256) continue;
    const path = join(folder, name);
    try {
      const info = plainFileAt(path);
      const identity = info && { dev: info.dev, ino: info.ino };
      if (identity && ownedStage(path, sha256, identity) && plainFileAt(path, identity)) {
        rmSync(path);
        result.removed += 1;
        continue;
      }
    } catch {
      // Still held, or no longer readable: kept for a later attempt.
    }
    result.kept += 1;
  }
  return result;
}

/**
 * Listener maintenance for the data directory's logo stages: the same verified removal the next logo save runs, so a
 * stage Windows released after its request ended, or after the process that wrote it stopped, is reclaimed without
 * another save. Never throws.
 */
export function recoverLogoStages(directory: string): LogoStageRecovery {
  try {
    return removeOwnedStages(join(directory, 'billing-logos'));
  } catch {
    return { removed: 0, kept: 0 };
  }
}

/**
 * Create `stage` (never an existing file) and write all of `bytes`. If the write fails after creation, the file is
 * removed only while it is still the one this call created and holds only the start of these bytes; a file this
 * call did not create, or one replaced since, is never touched. Returns the stage's identity.
 */
export function writeStage(stage: string, bytes: Buffer): FileIdentity {
  const fd = openSync(stage, 'wx');
  let identity: FileIdentity | undefined;
  let failure: { error: unknown } | undefined;
  try {
    const created = fstatSync(fd, { bigint: true });
    identity = { dev: created.dev, ino: created.ino };
    for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
  } catch (error) {
    failure = { error };
  }
  try {
    closeSync(fd);
  } catch (error) {
    failure ??= { error };
  }
  if (!failure) return identity!;
  try {
    const info = identity && plainFileAt(stage, identity);
    if (info && info.size <= BigInt(bytes.length) && readFileSync(stage).equals(bytes.subarray(0, Number(info.size)))) rmSync(stage);
  } catch {
    // Kept; it was never published.
  }
  throw failure.error;
}

/** Save the validated bytes before Billing commits their settings reference. The name on disk is always the digest. */
export function storeBusinessLogo(directory: string, encoded: string, metadata: Record<string, unknown>): BusinessLogo {
  const { fileName, mediaType } = metadata;
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 255 || /[/\\\p{Cc}]/u.test(fileName)) {
    logoInvalid('Use a file name of 1 to 255 characters without a path or control characters.');
  }
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg') logoInvalid('Choose a PNG or JPEG logo.');
  if (!encoded.length || encoded.length > Math.ceil(maxLogoBytes / 3) * 4) logoInvalid('The logo must be from 1 byte to 1 MB.');
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > maxLogoBytes) logoInvalid('The logo must be from 1 byte to 1 MB.');
  if (bytes.toString('base64') !== encoded) logoInvalid('The logo bytes must be base64 encoded.');
  if (logoMediaType(bytes) !== mediaType) logoInvalid('The logo bytes do not match the stated image type.');
  const dimensions = mediaType === 'image/png' ? pngDimensions(bytes) : jpegDimensions(bytes);
  if (!dimensions?.width || !dimensions.height) logoInvalid('The logo is damaged or has invalid pixel dimensions.');

  const sha256 = digest(bytes);
  const folder = join(directory, 'billing-logos');
  const path = join(folder, sha256);
  removeOwnedStages(folder);
  if (!existsSync(path)) {
    mkdirSync(folder, { recursive: true });
    // Each attempt stages under its own name, so a stage Windows still holds never blocks the next attempt.
    const stage = `${path}.${randomUUID()}.tmp`;
    const identity = writeStage(stage, bytes);
    try {
      // The shared bounded retry: a scanner or indexer briefly holding the stage is waited out, other errors are not.
      renameStoreFile(stage, path);
    } catch (error) {
      // Nothing was published and the settings keep their previous logo. Remove this attempt's verified stage now if
      // Windows allows it; otherwise the next save removes it once it is released. The rename's error is the answer.
      try {
        if (ownedStage(stage, sha256, identity)) rmSync(stage);
      } catch {
        // Kept for a later save.
      }
      // Only the shared retry's last sharing-class error, from this final rename, is marked `logoSaveHeld` on the same
      // object, so set_logo can answer with its retryable refusal. A stage write error and any other error are not.
      if (isSharingError(error)) Object.defineProperty(error, 'logoSaveHeld', { value: true });
      throw error;
    }
  }
  return { sha256, fileName, mediaType, byteLength: bytes.length, ...dimensions };
}

export function readBusinessLogo(directory: string, document: BusinessLogo) {
  const damaged = () => new OperationFailure('logo_digest_mismatch', 'The stored logo is missing or its bytes do not match its fingerprint.');
  if (!/^[0-9a-f]{64}$/.test(document.sha256)) throw damaged();
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(directory, 'billing-logos', document.sha256));
  } catch {
    throw damaged();
  }
  if (bytes.length !== document.byteLength || digest(bytes) !== document.sha256) throw damaged();
  return { document, bytesBase64: bytes.toString('base64') };
}
