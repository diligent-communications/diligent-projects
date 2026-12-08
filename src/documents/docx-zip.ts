/**
 * Minimal, pure-TypeScript ZIP reader and lossless entry replacer for OOXML (.docx) templates.
 *
 * Uses injected raw DEFLATE codecs so the module has zero Node-only imports and runs identically in Node 24,
 * browsers, and Cloudflare Workers. Untouched entries keep their exact original compressed bytes and metadata;
 * only replaced parts (such as `word/document.xml`) are re-encoded.
 */

export const maxDocxArchiveBytes = 8 * 1024 * 1024;
export const maxDocxPartCount = 256;
export const maxDocxPartUncompressedBytes = 16 * 1024 * 1024;
export const maxDocxTotalUncompressedBytes = 32 * 1024 * 1024;

export type DocxZipLimits = {
  maxArchiveBytes?: number;
  maxPartCount?: number;
  maxPartUncompressedBytes?: number;
  maxTotalUncompressedBytes?: number;
};

export type RawDeflateCodecs = {
  inflateRaw: (bytes: Uint8Array, maxOutputLength?: number) => Uint8Array;
  deflateRaw: (bytes: Uint8Array) => Uint8Array;
};

export class DocxZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocxZipError';
  }
}

export type ZipPart = {
  name: string;
  compressionMethod: number;
  generalPurposeBitFlag: number;
  modTime: number;
  modDate: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  compressedBytes: Uint8Array;
};

const utf8Decode = new TextDecoder('utf-8', { fatal: true });
const utf8Encode = new TextEncoder();

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

export function crc32Bytes(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u16(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function u32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0;
}

function writeU16(out: Uint8Array, offset: number, value: number) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32(out: Uint8Array, offset: number, value: number) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
  out[offset + 2] = (value >>> 16) & 0xff;
  out[offset + 3] = (value >>> 24) & 0xff;
}

function findEocd(bytes: Uint8Array): number {
  if (bytes.length < 22) throw new DocxZipError('The DOCX archive is too short to be a valid ZIP file.');
  const minOffset = Math.max(0, bytes.length - 22 - 0xffff);
  for (let offset = bytes.length - 22; offset >= minOffset; offset -= 1) {
    if (
      bytes[offset] === 0x50
      && bytes[offset + 1] === 0x4b
      && bytes[offset + 2] === 0x05
      && bytes[offset + 3] === 0x06
    ) {
      const commentLen = u16(bytes, offset + 20);
      if (offset + 22 + commentLen === bytes.length) return offset;
    }
  }
  throw new DocxZipError('The DOCX archive is missing its ZIP central directory end record.');
}

/** Parse all ZIP entries using the authoritative central directory (supports data-descriptor Word exports). */
export function readDocxZip(bytes: Uint8Array, limits?: DocxZipLimits): ZipPart[] {
  const archiveCap = limits?.maxArchiveBytes ?? maxDocxArchiveBytes;
  const partCountCap = limits?.maxPartCount ?? maxDocxPartCount;
  const partUncompressedCap = limits?.maxPartUncompressedBytes ?? maxDocxPartUncompressedBytes;
  const totalUncompressedCap = limits?.maxTotalUncompressedBytes ?? maxDocxTotalUncompressedBytes;
  if (bytes.byteLength > archiveCap) {
    throw new DocxZipError(`DOCX archive (${bytes.byteLength} bytes) exceeds the ${archiveCap}-byte limit.`);
  }
  const eocd = findEocd(bytes);
  const diskNumber = u16(bytes, eocd + 4);
  const cdDisk = u16(bytes, eocd + 6);
  const entryCount = u16(bytes, eocd + 10);
  const cdSize = u32(bytes, eocd + 12);
  const cdOffset = u32(bytes, eocd + 16);
  if (diskNumber !== 0 || cdDisk !== 0) throw new DocxZipError('Multi-disk ZIP archives are not supported.');
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new DocxZipError('ZIP64 DOCX archives are not supported.');
  }
  if (entryCount > partCountCap) {
    throw new DocxZipError(`DOCX archive has ${entryCount} entries, exceeding the ${partCountCap}-entry limit.`);
  }
  if (cdOffset + cdSize > eocd) throw new DocxZipError('The DOCX ZIP central directory is truncated.');

  const parts: ZipPart[] = [];
  const seen = new Set<string>();
  let totalDeclaredUncompressed = 0;
  let cursor = cdOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > cdOffset + cdSize || u32(bytes, cursor) !== 0x02014b50) {
      throw new DocxZipError(`Corrupt ZIP central directory entry at index ${index}.`);
    }
    const flags = u16(bytes, cursor + 8);
    if ((flags & 0x0001) !== 0) throw new DocxZipError('Encrypted DOCX archives are not supported.');
    const method = u16(bytes, cursor + 10);
    if (method !== 0 && method !== 8) {
      throw new DocxZipError(`Unsupported ZIP compression method ${method} in DOCX archive.`);
    }
    const modTime = u16(bytes, cursor + 12);
    const modDate = u16(bytes, cursor + 14);
    const crc = u32(bytes, cursor + 16);
    const compressedSize = u32(bytes, cursor + 20);
    const uncompressedSize = u32(bytes, cursor + 24);
    const nameLen = u16(bytes, cursor + 28);
    const extraLen = u16(bytes, cursor + 30);
    const commentLen = u16(bytes, cursor + 32);
    const localOffset = u32(bytes, cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new DocxZipError(`Truncated ZIP central directory entry at index ${index}.`);
    }
    const name = utf8Decode.decode(bytes.subarray(nameStart, nameEnd));
    if (seen.has(name)) throw new DocxZipError(`Duplicate ZIP entry "${name}" in DOCX archive.`);
    seen.add(name);
    if (uncompressedSize > partUncompressedCap) {
      throw new DocxZipError(`DOCX entry "${name}" uncompressed size (${uncompressedSize} bytes) exceeds the ${partUncompressedCap}-byte limit.`);
    }
    totalDeclaredUncompressed += uncompressedSize;
    if (totalDeclaredUncompressed > totalUncompressedCap) {
      throw new DocxZipError(`DOCX archive declared uncompressed total exceeds the ${totalUncompressedCap}-byte limit.`);
    }

    if (localOffset + 30 > cdOffset || u32(bytes, localOffset) !== 0x04034b50) {
      throw new DocxZipError(`Missing ZIP local header for "${name}".`);
    }
    const localNameLen = u16(bytes, localOffset + 26);
    const localExtraLen = u16(bytes, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) throw new DocxZipError(`Truncated ZIP entry data for "${name}".`);

    parts.push({
      name,
      compressionMethod: method,
      // Clear bit 3 (data descriptor) when re-emitting because we write exact sizes in the local header.
      generalPurposeBitFlag: flags & ~0x0008,
      modTime,
      modDate,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      compressedBytes: bytes.subarray(dataStart, dataEnd),
    });
    cursor = nameEnd + extraLen + commentLen;
  }
  return parts;
}

/** Decompress and CRC-verify a single ZIP part with bounded output expansion. */
export function extractZipPart(
  part: ZipPart,
  codecs: Pick<RawDeflateCodecs, 'inflateRaw'>,
  limits?: Pick<DocxZipLimits, 'maxPartUncompressedBytes'>,
): Uint8Array {
  const partCap = limits?.maxPartUncompressedBytes ?? maxDocxPartUncompressedBytes;
  if (part.uncompressedSize > partCap) {
    throw new DocxZipError(`DOCX entry "${part.name}" uncompressed size (${part.uncompressedSize} bytes) exceeds the ${partCap}-byte limit.`);
  }
  let out: Uint8Array;
  if (part.compressionMethod === 0) {
    if (part.compressedBytes.length > partCap) {
      throw new DocxZipError(`DOCX entry "${part.name}" exceeds the ${partCap}-byte limit.`);
    }
    out = part.compressedBytes.slice();
  } else if (part.compressionMethod === 8) {
    const maxOutputLength = Math.min(part.uncompressedSize, partCap);
    try {
      out = codecs.inflateRaw(part.compressedBytes, maxOutputLength);
    } catch {
      throw new DocxZipError(`Could not decompress "${part.name}" within its ${maxOutputLength}-byte expansion limit.`);
    }
  } else {
    throw new DocxZipError(`Unsupported ZIP compression method ${part.compressionMethod} for "${part.name}".`);
  }
  if (out.length > partCap) {
    throw new DocxZipError(`DOCX entry "${part.name}" expanded past the ${partCap}-byte limit.`);
  }
  if (out.length !== part.uncompressedSize) {
    throw new DocxZipError(`Decompressed size mismatch for "${part.name}".`);
  }
  if (crc32Bytes(out) !== part.crc32) {
    throw new DocxZipError(`CRC-32 mismatch for "${part.name}".`);
  }
  return out;
}

/** Write a ZIP archive from parts, keeping untouched compressed payloads intact. */
export function writeDocxZip(parts: readonly ZipPart[]): Uint8Array {
  if (parts.length >= 0xffff) throw new DocxZipError('Too many ZIP entries for classic ZIP.');
  const localRecords: { part: ZipPart; nameBytes: Uint8Array; offset: number }[] = [];
  let offset = 0;
  for (const part of parts) {
    const nameBytes = utf8Encode.encode(part.name);
    if (nameBytes.length === 0 || nameBytes.length > 0xffff) throw new DocxZipError(`Invalid ZIP entry name "${part.name}".`);
    localRecords.push({ part, nameBytes, offset });
    offset += 30 + nameBytes.length + part.compressedBytes.length;
  }
  const cdOffset = offset;
  let cdSize = 0;
  for (const { nameBytes } of localRecords) cdSize += 46 + nameBytes.length;

  const totalSize = cdOffset + cdSize + 22;
  const out = new Uint8Array(totalSize);

  for (const { part, nameBytes, offset: start } of localRecords) {
    writeU32(out, start, 0x04034b50);
    writeU16(out, start + 4, 20);
    writeU16(out, start + 6, part.generalPurposeBitFlag);
    writeU16(out, start + 8, part.compressionMethod);
    writeU16(out, start + 10, part.modTime);
    writeU16(out, start + 12, part.modDate);
    writeU32(out, start + 14, part.crc32);
    writeU32(out, start + 18, part.compressedSize);
    writeU32(out, start + 22, part.uncompressedSize);
    writeU16(out, start + 26, nameBytes.length);
    writeU16(out, start + 28, 0);
    out.set(nameBytes, start + 30);
    out.set(part.compressedBytes, start + 30 + nameBytes.length);
  }

  let cursor = cdOffset;
  for (const { part, nameBytes, offset: localOffset } of localRecords) {
    writeU32(out, cursor, 0x02014b50);
    writeU16(out, cursor + 4, 20);
    writeU16(out, cursor + 6, 20);
    writeU16(out, cursor + 8, part.generalPurposeBitFlag);
    writeU16(out, cursor + 10, part.compressionMethod);
    writeU16(out, cursor + 12, part.modTime);
    writeU16(out, cursor + 14, part.modDate);
    writeU32(out, cursor + 16, part.crc32);
    writeU32(out, cursor + 20, part.compressedSize);
    writeU32(out, cursor + 24, part.uncompressedSize);
    writeU16(out, cursor + 28, nameBytes.length);
    writeU16(out, cursor + 30, 0);
    writeU16(out, cursor + 32, 0);
    writeU16(out, cursor + 34, 0);
    writeU16(out, cursor + 36, 0);
    writeU32(out, cursor + 38, 0);
    writeU32(out, cursor + 42, localOffset);
    out.set(nameBytes, cursor + 46);
    cursor += 46 + nameBytes.length;
  }

  writeU32(out, cursor, 0x06054b50);
  writeU16(out, cursor + 4, 0);
  writeU16(out, cursor + 6, 0);
  writeU16(out, cursor + 8, parts.length);
  writeU16(out, cursor + 10, parts.length);
  writeU32(out, cursor + 12, cdSize);
  writeU32(out, cursor + 16, cdOffset);
  writeU16(out, cursor + 20, 0);
  return out;
}

/** Replace one named entry in a DOCX archive while preserving every other entry verbatim. */
export function replaceDocxZipEntry(
  bytes: Uint8Array,
  entryName: string,
  replacement: Uint8Array,
  codecs: Pick<RawDeflateCodecs, 'deflateRaw'>,
): Uint8Array {
  const parts = readDocxZip(bytes);
  let replaced = false;
  const compressed = codecs.deflateRaw(replacement);
  const crc = crc32Bytes(replacement);
  const next = parts.map((part): ZipPart => {
    if (part.name !== entryName) return part;
    replaced = true;
    return {
      ...part,
      compressionMethod: 8,
      generalPurposeBitFlag: 0x0800,
      crc32: crc,
      compressedSize: compressed.length,
      uncompressedSize: replacement.length,
      compressedBytes: compressed,
    };
  });
  if (!replaced) throw new DocxZipError(`DOCX archive has no "${entryName}" entry.`);
  return writeDocxZip(next);
}

/** Build a deterministic DOCX ZIP archive from plain UTF-8 or binary entries (used for synthetic test fixtures). */
export function createDocxZip(
  entries: readonly { name: string; content: string | Uint8Array }[],
  codecs: Pick<RawDeflateCodecs, 'deflateRaw'>,
): Uint8Array {
  const parts: ZipPart[] = entries.map(({ name, content }) => {
    const raw = typeof content === 'string' ? utf8Encode.encode(content) : content;
    const compressed = codecs.deflateRaw(raw);
    return {
      name,
      compressionMethod: 8,
      generalPurposeBitFlag: 0x0800,
      modTime: 0,
      modDate: 0x0021,
      crc32: crc32Bytes(raw),
      compressedSize: compressed.length,
      uncompressedSize: raw.length,
      compressedBytes: compressed,
    };
  });
  return writeDocxZip(parts);
}
