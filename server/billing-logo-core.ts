/**
 * Pure business logo parsing, PNG/JPEG dimension validation, and SHA-256 verification.
 * Kept free of `node:fs` so local disk (`server/billing-logo.ts`) and Cloudflare R2
 * (`cloudflare/hosted-operations.ts`) share one exact set of logo validation and integrity rules.
 */
import { maxLogoBytes, type BusinessLogo, type LogoMediaType } from '../src/billing/model.ts';
import { OperationFailure } from './catalog.ts';
import { hashBytes } from './job-store-types.ts';
import { bytesToBase64 } from './paper-render.ts';

const pngSignature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const jpegSignature = new Uint8Array([255, 216, 255]);
const hex64 = /^[0-9a-f]{64}$/;

function startsWithBytes(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.byteLength < prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function readUInt16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (((bytes[offset]! << 24) >>> 0) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}

function asciiAt(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i += 1) out += String.fromCharCode(bytes[i]!);
  return out;
}

function decodeBase64(encoded: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(encoded, 'base64'));
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function logoMediaType(bytes: Uint8Array): LogoMediaType | undefined {
  if (startsWithBytes(bytes, pngSignature)) return 'image/png';
  if (startsWithBytes(bytes, jpegSignature)) return 'image/jpeg';
  return undefined;
}

export function pngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 33 || readUInt32BE(bytes, 8) !== 13 || asciiAt(bytes, 12, 16) !== 'IHDR') return undefined;
  const width = readUInt32BE(bytes, 16);
  const height = readUInt32BE(bytes, 20);
  let imageData = false;
  for (let start = 33; start + 12 <= bytes.byteLength;) {
    const length = readUInt32BE(bytes, start);
    const end = start + length + 12;
    if (end > bytes.byteLength) return undefined;
    const type = asciiAt(bytes, start + 4, start + 8);
    if (type === 'IDAT' && length > 0) imageData = true;
    if (type === 'IEND') return imageData && length === 0 && end === bytes.byteLength ? { width, height } : undefined;
    start = end;
  }
  return undefined;
}

export function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 4 || bytes[bytes.byteLength - 2] !== 255 || bytes[bytes.byteLength - 1] !== 217) return undefined;
  let dimensions: { width: number; height: number } | undefined;
  for (let start = 2; start + 3 < bytes.byteLength;) {
    if (bytes[start++] !== 255) return undefined;
    while (bytes[start] === 255) start += 1;
    if (start + 2 >= bytes.byteLength) return undefined;
    const marker = bytes[start++]!;
    const length = readUInt16BE(bytes, start);
    const end = start + length;
    if (length < 2 || end > bytes.byteLength - 2) return undefined;
    if (marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204) {
      if (length < 11 || length !== 8 + 3 * bytes[start + 7]!) return undefined;
      dimensions = { width: readUInt16BE(bytes, start + 5), height: readUInt16BE(bytes, start + 3) };
    }
    if (marker === 218) return length >= 8 && end < bytes.byteLength - 2 ? dimensions : undefined;
    start = end;
  }
  return undefined;
}

function logoInvalid(reason: string): never {
  throw new OperationFailure('logo_invalid', reason, { reason });
}

/** Validate logo metadata, strict base64 encoding, PNG/JPEG header, and image dimensions; return immutable metadata + bytes. */
export function parseBusinessLogo(encoded: string, metadata: Record<string, unknown>): { document: BusinessLogo; bytes: Uint8Array } {
  const { fileName, mediaType } = metadata;
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 255 || /[/\\\p{Cc}]/u.test(fileName)) {
    logoInvalid('Use a file name of 1 to 255 characters without a path or control characters.');
  }
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg') logoInvalid('Choose a PNG or JPEG logo.');
  if (!encoded.length || encoded.length > Math.ceil(maxLogoBytes / 3) * 4) logoInvalid('The logo must be from 1 byte to 1 MB.');
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(encoded);
  } catch {
    logoInvalid('The logo bytes must be base64 encoded.');
  }
  if (!bytes.byteLength || bytes.byteLength > maxLogoBytes) logoInvalid('The logo must be from 1 byte to 1 MB.');
  if (bytesToBase64(bytes) !== encoded) logoInvalid('The logo bytes must be base64 encoded.');
  if (logoMediaType(bytes) !== mediaType) logoInvalid('The logo bytes do not match the stated image type.');
  const dimensions = mediaType === 'image/png' ? pngDimensions(bytes) : jpegDimensions(bytes);
  if (!dimensions?.width || !dimensions.height) logoInvalid('The logo is damaged or has invalid pixel dimensions.');

  const sha256 = hashBytes(bytes);
  return {
    document: { sha256, fileName, mediaType, byteLength: bytes.byteLength, ...dimensions },
    bytes,
  };
}

/** Verify stored logo bytes against the recorded fingerprint and length. */
export function verifyBusinessLogoBytes(document: BusinessLogo, bytes: Uint8Array): { document: BusinessLogo; bytesBase64: string } {
  const damaged = () => new OperationFailure('logo_digest_mismatch', 'The stored logo is missing or its bytes do not match its fingerprint.');
  if (!hex64.test(document.sha256)) throw damaged();
  if (bytes.byteLength !== document.byteLength || hashBytes(bytes) !== document.sha256) throw damaged();
  return { document, bytesBase64: bytesToBase64(bytes) };
}
