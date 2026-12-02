import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KeptDrawPaper, PaperDescription, PaperFile, PaperLayout } from '../src/documents/paper.ts';
import { OperationFailure } from './catalog.ts';
import { cleanStoreStages, discardStoreStage, renameStorePath } from './store-write.ts';

/** Save this reference beside a frozen record, outside the record's existing fingerprint. */
export type KeptPaper = Omit<PaperFile, 'bytesBase64'> & { madeAt: string };
type PaperMetadata = KeptPaper & { preview?: PaperDescription };

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const paperFolder = 'paper';
export const paperBackupFiles = { files: new RegExp('^' + paperFolder + '/[a-f0-9]{64}/file\\.(json|pdf)$') };

export function paperStore(directory: string) {
  const folder = join(directory, paperFolder);

  function damaged(file: string): never {
    throw new OperationFailure('paper_file_damaged', `Kept paper ${file} is missing or damaged.`, { sha256: file });
  }

  function readEntry(sha256: string) {
    if (!/^[0-9a-f]{64}$/.test(sha256)) damaged(sha256);
    try {
      const root = join(folder, sha256);
      const metadata = JSON.parse(readFileSync(join(root, 'file.json'), 'utf8')) as PaperMetadata;
      const bytes = readFileSync(join(root, 'file.pdf'));
      if (metadata.sha256 !== sha256 || metadata.byteLength !== bytes.length || digest(bytes) !== sha256) damaged(sha256);
      return { metadata, bytes };
    } catch {
      return damaged(sha256);
    }
  }

  return {
    keep(bytes: Uint8Array, { fileName, layout, madeAt, preview }: { fileName: string; layout: PaperLayout; madeAt: string; preview?: PaperDescription }): KeptPaper {
      const sha256 = digest(bytes);
      const destination = join(folder, sha256);
      const reference: KeptPaper = { sha256, fileName, layout, madeAt, mediaType: 'application/pdf', byteLength: bytes.length };
      if (existsSync(destination)) {
        const saved = readEntry(sha256).metadata;
        cleanStoreStages(destination);
        return saved;
      }
      // Publish one complete directory. A concurrent writer can only win with the same digest.
      mkdirSync(folder, { recursive: true });
      const staged = join(folder, `.staging-${sha256}-${randomUUID()}`);
      mkdirSync(staged);
      const pdfPath = join(staged, 'file.pdf');
      const metaPath = join(staged, 'file.json');
      try {
        writeFileSync(pdfPath, bytes);
        writeFileSync(metaPath, JSON.stringify({ ...reference, ...(preview ? { preview } : {}) }) + '\n');
        try {
          renameStorePath(staged, destination);
          return reference;
        } catch (error) {
          if (!existsSync(destination)) throw error;
          return readEntry(sha256).metadata;
        }
      } finally {
        discardStoreStage(staged, destination, () => {
          if (!existsSync(staged)) return;
          if (existsSync(pdfPath)) unlinkSync(pdfPath);
          if (existsSync(metaPath)) unlinkSync(metaPath);
          rmdirSync(staged);
        });
      }
    },
    read(sha256: string): PaperFile {
      const { metadata, bytes } = readEntry(sha256);
      const { fileName, mediaType, byteLength, layout } = metadata;
      return { fileName, mediaType, byteLength, sha256, layout, bytesBase64: bytes.toString('base64') };
    },
    readPreview(reference: KeptDrawPaper): PaperDescription {
      const { metadata } = readEntry(reference.sha256);
      if (!metadata.preview || previewDigest(metadata.preview) !== reference.previewSha256) return damaged(reference.sha256);
      return metadata.preview;
    },
  };
}

export const previewDigest = (preview: PaperDescription) => digest(Buffer.from(JSON.stringify(preview)));
