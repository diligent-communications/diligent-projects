import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

export function writeOutput(path: string, bytes: Buffer, byteLength: number, sha256: string) {
  if (bytes.length !== byteLength || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error('The returned file does not match its stated length and SHA-256.');
  }
  try {
    writeFileSync(path, bytes, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('--out refuses to overwrite an existing file.');
    throw new Error('The file could not be written to --out.');
  }
  return { path, byteLength, sha256 };
}
