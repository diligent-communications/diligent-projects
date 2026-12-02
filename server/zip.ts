/**
 * The stored ZIP subset used by Projects. No compression, data descriptors, ZIP64,
 * extra fields or comments. The UTF-8 flag and DOS date (1980-01-01) are fixed.
 */
import { crc32 } from 'node:zlib';

export { crc32 };

export type ZipEntry = { path: string; byteLength: number; crc: number };
const maxClassicSize = 0xffff_fffe;

export function checkZipSize(path: string, byteLength: number) {
  if (!Number.isInteger(byteLength) || byteLength < 0 || byteLength > maxClassicSize) {
    throw new RangeError(path + ' exceeds the classic ZIP size limit.');
  }
}

export function planZip(entries: readonly ZipEntry[]) {
  if (entries.length >= 0xffff) throw new RangeError('The backup has too many entries for classic ZIP.');
  let offset = 0;
  const central: Buffer[] = [];
  const local = entries.map((entry) => {
    checkZipSize(entry.path, entry.byteLength);
    const name = Buffer.from(entry.path, 'utf8');
    if (name.length === 0 || name.length > 0xffff) throw new RangeError('Invalid ZIP name: ' + entry.path);

    const header = Buffer.alloc(30 + name.length);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(0x21, 12);
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(entry.byteLength, 18);
    header.writeUInt32LE(entry.byteLength, 22);
    header.writeUInt16LE(name.length, 26);
    name.copy(header, 30);

    const directory = Buffer.alloc(46 + name.length);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    header.copy(directory, 6, 4, 28);
    directory.writeUInt32LE(offset, 42);
    name.copy(directory, 46);
    central.push(directory);

    const dataOffset = offset + header.length;
    offset = dataOffset + entry.byteLength;
    checkZipSize(entry.path, offset);
    return { ...entry, header, dataOffset };
  });

  const directoryLength = central.reduce((length, part) => length + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryLength, 12);
  end.writeUInt32LE(offset, 16);
  const byteLength = offset + directoryLength + end.length;
  checkZipSize('The ZIP directory', byteLength);
  return { local, tail: [...central, end], byteLength };
}
