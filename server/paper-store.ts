import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KeptDrawPaper, PaperDescription, PaperFile, PaperLayout } from '../src/documents/paper.ts';
import { OperationFailure } from './catalog.ts';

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

  function readEntry(sha256: string, root = join(folder, sha256)) {
    if (!/^[0-9a-f]{64}$/.test(sha256)) damaged(sha256);
    try {
      const metadata = JSON.parse(readFileSync(join(root, 'file.json'), 'utf8')) as PaperMetadata;
      const bytes = readFileSync(join(root, 'file.pdf'));
      if (metadata.sha256 !== sha256 || metadata.byteLength !== bytes.length || digest(bytes) !== sha256) damaged(sha256);
      return { metadata, bytes };
    } catch {
      return damaged(sha256);
    }
  }

  const stagedInvoice = (sha256: string) => join(folder, `.staging-invoice-${sha256}`);

  function keep(bytes: Uint8Array, { fileName, layout, madeAt, preview }: { fileName: string; layout: PaperLayout; madeAt: string; preview?: PaperDescription },
    stageInvoice = false): KeptPaper {
    const sha256 = digest(bytes);
    const destination = stageInvoice ? stagedInvoice(sha256) : join(folder, sha256);
    const reference: KeptPaper = { sha256, fileName, layout, madeAt, mediaType: 'application/pdf', byteLength: bytes.length };
    if (existsSync(destination)) return readEntry(sha256, destination).metadata;
    if (stageInvoice && existsSync(join(folder, sha256))) return readEntry(sha256).metadata;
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
        renameSync(staged, destination);
        return reference;
      } catch (error) {
        if (!existsSync(destination)) throw error;
        return readEntry(sha256, destination).metadata;
      }
    } finally {
      if (existsSync(staged)) {
        if (existsSync(pdfPath)) unlinkSync(pdfPath);
        if (existsSync(metaPath)) unlinkSync(metaPath);
        // Use the non-recursive operation: the staging directory only ever holds these two files.
        rmdirSync(staged);
      }
    }
  }

  function checkPreview(metadata: PaperMetadata, reference: KeptDrawPaper) {
    if (!metadata.preview || previewDigest(metadata.preview) !== reference.previewSha256) return damaged(reference.sha256);
    return metadata.preview;
  }

  return {
    keep,
    hasInvoicePaper(reference: KeptDrawPaper) {
      const { sha256 } = reference;
      if (!/^[0-9a-f]{64}$/.test(sha256)) return damaged(sha256);
      return existsSync(stagedInvoice(sha256)) || existsSync(join(folder, sha256));
    },
    verifyStagedInvoice(reference: KeptDrawPaper) {
      const { sha256 } = reference;
      if (!/^[0-9a-f]{64}$/.test(sha256)) return damaged(sha256);
      const staged = stagedInvoice(sha256);
      checkPreview(readEntry(sha256, existsSync(staged) ? staged : join(folder, sha256)).metadata, reference);
    },
    /** Only the committed Billing record may authorize this move out of excluded staging. */
    publishInvoice(reference: KeptDrawPaper) {
      const { sha256 } = reference;
      if (!/^[0-9a-f]{64}$/.test(sha256)) return damaged(sha256);
      const destination = join(folder, sha256);
      if (existsSync(destination)) {
        checkPreview(readEntry(sha256).metadata, reference);
        return;
      }
      const staged = stagedInvoice(sha256);
      checkPreview(readEntry(sha256, staged).metadata, reference);
      try {
        renameSync(staged, destination);
      } catch (error) {
        if (!existsSync(destination)) throw error;
        checkPreview(readEntry(sha256).metadata, reference);
      }
    },
    read(sha256: string): PaperFile {
      const { metadata, bytes } = readEntry(sha256);
      const { fileName, mediaType, byteLength, layout } = metadata;
      return { fileName, mediaType, byteLength, sha256, layout, bytesBase64: bytes.toString('base64') };
    },
    readPreview(reference: KeptDrawPaper): PaperDescription {
      const { metadata } = readEntry(reference.sha256);
      return checkPreview(metadata, reference);
    },
  };
}

export const previewDigest = (preview: PaperDescription) => digest(Buffer.from(JSON.stringify(preview)));
