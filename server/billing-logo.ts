import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { maxLogoBytes, type BusinessLogo } from '../src/billing/model.ts';
import { logoMediaType, parseBusinessLogo, verifyBusinessLogoBytes } from './billing-logo-core.ts';
import { OperationFailure } from './catalog.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

export { logoMediaType };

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
  const { document, bytes: parsedBytes } = parseBusinessLogo(encoded, metadata);
  const bytes = Buffer.from(parsedBytes.buffer, parsedBytes.byteOffset, parsedBytes.byteLength);
  const { sha256 } = document;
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
  return document;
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
  return verifyBusinessLogoBytes(document, bytes);
}
