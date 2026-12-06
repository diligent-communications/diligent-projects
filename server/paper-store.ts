import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { contractPacketLayout, type ContractPacketDocument } from '../src/documents/contract-packet.ts';
import { contractPaperLayout } from '../src/documents/contract-paper.ts';
import type { KeptDrawPaper, PaperDescription, PaperFile, PaperLayout } from '../src/documents/paper.ts';
import { proposalPaperLayout, type ProposalPaperDocument } from '../src/documents/proposal-paper.ts';
import { OperationFailure } from './catalog.ts';
import { createPaperScratch, retirePublishedStage } from './paper-scratch.ts';
import { isSharingError } from './rename-store-file.ts';

/** Save this reference beside a frozen record, outside the record's existing fingerprint. */
export type KeptPaper = Omit<PaperFile, 'bytesBase64'> & { madeAt: string };
export type PaperPreviewSource = PaperDescription | ProposalPaperDocument | ContractPacketDocument;
export type PaperMetadata = KeptPaper & { preview?: PaperPreviewSource };
export type ContractPaperBinding = {
  jobId: string;
  estimateRevision: number;
  packetDigest: string;
  proposalPaper: KeptDrawPaper;
};

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const paperFolder = 'paper';
export const paperBackupFiles = { files: new RegExp('^' + paperFolder + '/[a-f0-9]{64}/file\\.(json|pdf)$') };
/** The canonical pair of one kept PDF, as data-folder paths. */
export const keptPaperPaths = (sha256: string) => ({ pdf: `${paperFolder}/${sha256}/file.pdf`, metadata: `${paperFolder}/${sha256}/file.json` });
/** The deterministic staging pair used while a standalone or Draw invoice commit is in flight. */
export const stagedInvoicePaperPaths = (sha256: string) => ({
  directory: `${paperFolder}/.staging-invoice-${sha256}`,
  pdf: `${paperFolder}/.staging-invoice-${sha256}/file.pdf`,
  metadata: `${paperFolder}/.staging-invoice-${sha256}/file.json`,
});
/** The deterministic staging pair used while an estimate acceptance proposal commit is in flight. */
export const stagedProposalPaperPaths = (sha256: string) => ({
  directory: `${paperFolder}/.staging-proposal-${sha256}`,
  pdf: `${paperFolder}/.staging-proposal-${sha256}/file.pdf`,
  metadata: `${paperFolder}/.staging-proposal-${sha256}/file.json`,
});

/** Whether metadata describes the PDF with this digest and length. Readers and the backup apply the same rule. */
export function describesKeptPdf(metadata: unknown, sha256: string, byteLength: number): metadata is PaperMetadata {
  if (!metadata || typeof metadata !== 'object') return false;
  const { sha256: named, byteLength: length, mediaType, fileName, layout } = metadata as Record<string, unknown>;
  const { name, version } = (layout && typeof layout === 'object' ? layout : {}) as Record<string, unknown>;
  return named === sha256 && length === byteLength && mediaType === 'application/pdf' && typeof fileName === 'string'
    && typeof name === 'string' && Number.isInteger(version);
}

/** Whether a committed reference's preview is the one kept beside its PDF. */
export const keepsPreview = (metadata: PaperMetadata, reference: KeptDrawPaper) =>
  !!metadata.preview && previewDigest(metadata.preview) === reference.previewSha256;

function isContractPreviewShape(preview: unknown): preview is ContractPacketDocument {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return false;
  const doc = preview as Record<string, unknown>;
  const layout = doc.layout as Record<string, unknown> | undefined;
  const contract = doc.contract as Record<string, unknown> | undefined;
  const contractLayout = contract?.layout as Record<string, unknown> | undefined;
  const proposal = doc.proposal as Record<string, unknown> | undefined;
  const proposalLayout = proposal?.layout as Record<string, unknown> | undefined;
  const acceptance = doc.acceptance as Record<string, unknown> | undefined;
  return layout?.name === contractPacketLayout.name
    && layout?.version === contractPacketLayout.version
    && contractLayout?.name === contractPaperLayout.name
    && contractLayout?.version === contractPaperLayout.version
    && proposalLayout?.name === proposalPaperLayout.name
    && proposalLayout?.version === proposalPaperLayout.version
    && !!acceptance && typeof acceptance === 'object' && !Array.isArray(acceptance);
}

/**
 * Whether kept metadata describes a composed contract PDF bound to the exact acceptance and kept proposal reference.
 * Shared by `paper.contract` reads and backup verification.
 */
export function describesKeptContract(
  metadata: PaperMetadata,
  reference: KeptDrawPaper,
  binding?: ContractPaperBinding,
): metadata is PaperMetadata & { preview: ContractPacketDocument } {
  if (metadata.layout.name !== contractPacketLayout.name || metadata.layout.version !== contractPacketLayout.version) {
    return false;
  }
  if (!keepsPreview(metadata, reference) || !isContractPreviewShape(metadata.preview)) {
    return false;
  }
  if (!binding) return true;
  const { acceptance, proposal } = metadata.preview;
  if (
    acceptance.jobId !== binding.jobId
    || acceptance.estimateRevision !== binding.estimateRevision
    || acceptance.packetDigest !== binding.packetDigest
  ) {
    return false;
  }
  if (
    !acceptance.proposalPaper
    || acceptance.proposalPaper.sha256 !== binding.proposalPaper.sha256
    || acceptance.proposalPaper.previewSha256 !== binding.proposalPaper.previewSha256
  ) {
    return false;
  }
  return previewDigest(proposal) === binding.proposalPaper.previewSha256;
}

// The same bounded waits as the stores' shared rename retry (`renameStoreFile`). On Windows a directory rename answers
// EPERM both while any file inside it is held open (an indexer or scanner reading a new PDF) and when the destination
// already exists, so every attempt first looks at the destination. The shared helper cannot, so it is not used here.
const publishDelaysMs = [20, 40, 80, 160];
const publishWait = new Int32Array(new SharedArrayBuffer(4));

/**
 * Rename one complete staged directory to its destination, never onto an existing one. Returns true when this call
 * published it and false when the destination appeared first: a concurrent writer that the caller verifies. A sharing
 * error is retried on the bounded schedule and the last one is thrown; any other error is thrown at once. The staged
 * directory is left as it is on a throw.
 */
function publishDirectory(staged: string, destination: string): boolean {
  for (let attempt = 0; ; attempt += 1) {
    if (existsSync(destination)) return false;
    try {
      renameSync(staged, destination);
      return true;
    } catch (error) {
      if (existsSync(destination)) return false;
      const delay = publishDelaysMs[attempt];
      if (delay === undefined || !isSharingError(error)) throw error;
      Atomics.wait(publishWait, 0, 0, delay);
    }
  }
}

export function paperStore(directory: string) {
  const folder = join(directory, paperFolder);

  function damaged(file: string): never {
    throw new OperationFailure('paper_file_damaged', `Kept paper ${file} is missing or damaged.`, { sha256: file });
  }

  function readEntry(sha256: string, root = join(folder, sha256)) {
    if (!/^[0-9a-f]{64}$/.test(sha256)) damaged(sha256);
    try {
      const metadata = JSON.parse(readFileSync(join(root, 'file.json'), 'utf8')) as unknown;
      const bytes = readFileSync(join(root, 'file.pdf'));
      if (!describesKeptPdf(metadata, sha256, bytes.length) || digest(bytes) !== sha256) damaged(sha256);
      return { metadata, bytes };
    } catch {
      return damaged(sha256);
    }
  }

  const stagedPath = (kind: 'invoice' | 'proposal', sha256: string) =>
    join(folder, `.staging-${kind}-${sha256}`);

  function checkPreview(metadata: PaperMetadata, reference: KeptDrawPaper): PaperPreviewSource {
    if (!keepsPreview(metadata, reference)) return damaged(reference.sha256);
    return metadata.preview!;
  }

  function keep(
    bytes: Uint8Array,
    { fileName, layout, madeAt, preview }: { fileName: string; layout: PaperLayout; madeAt: string; preview?: PaperPreviewSource },
    stage: boolean | 'invoice' | 'proposal' = false,
  ): KeptPaper {
    const sha256 = digest(bytes);
    const stageKind = stage === true ? 'invoice' : stage === false ? null : stage;
    const destination = stageKind ? stagedPath(stageKind, sha256) : join(folder, sha256);
    const reference: KeptPaper = { sha256, fileName, layout, madeAt, mediaType: 'application/pdf', byteLength: bytes.length };
    if (existsSync(destination)) return readEntry(sha256, destination).metadata;
    if (stageKind && existsSync(join(folder, sha256))) return readEntry(sha256).metadata;
    // Publish one complete directory. A concurrent writer can only win with the same digest.
    mkdirSync(folder, { recursive: true });
    // This keep's own scratch folder, owned by a record once both files are written (see paper-scratch).
    const scratch = createPaperScratch(folder, sha256);
    let moved = false;
    try {
      scratch.write(bytes, JSON.stringify({ ...reference, ...(preview ? { preview } : {}) }) + '\n');
      // A deterministic stage is owned before it exists, so the listener can reclaim it if its write never commits.
      if (stageKind) scratch.own(stageKind);
      moved = publishDirectory(scratch.path, destination);
      if (moved) return reference;
      return readEntry(sha256, destination).metadata;
    } finally {
      // Best effort and fail-soft: a reader may still hold a file inside it, and a failed cleanup must not replace this
      // call's own answer or error. What stays is never read, and the listener removes it once released.
      scratch.settle(moved);
    }
  }

  function hasStagedOrCanonical(kind: 'invoice' | 'proposal', reference: KeptDrawPaper) {
    const { sha256 } = reference;
    if (!/^[0-9a-f]{64}$/.test(sha256)) return damaged(sha256);
    return existsSync(join(folder, sha256)) || existsSync(stagedPath(kind, sha256));
  }

  function verifyStaged(kind: 'invoice' | 'proposal', reference: KeptDrawPaper) {
    const { sha256 } = reference;
    if (!/^[0-9a-f]{64}$/.test(sha256)) return damaged(sha256);
    const canonical = join(folder, sha256);
    const target = existsSync(canonical) ? canonical : stagedPath(kind, sha256);
    checkPreview(readEntry(sha256, target).metadata, reference);
  }

  function publishStaged(kind: 'invoice' | 'proposal', reference: KeptDrawPaper) {
    const { sha256 } = reference;
    if (!/^[0-9a-f]{64}$/.test(sha256)) return damaged(sha256);
    const destination = join(folder, sha256);
    if (existsSync(destination)) {
      checkPreview(readEntry(sha256).metadata, reference);
      return;
    }
    const staged = stagedPath(kind, sha256);
    checkPreview(readEntry(sha256, staged).metadata, reference);
    // A failed promotion leaves the committed stage in place for the next read or listener start to finish.
    if (publishDirectory(staged, destination)) retirePublishedStage(folder, kind, sha256);
    else checkPreview(readEntry(sha256).metadata, reference);
  }

  return {
    keep,
    hasInvoicePaper(reference: KeptDrawPaper) {
      return hasStagedOrCanonical('invoice', reference);
    },
    verifyStagedInvoice(reference: KeptDrawPaper) {
      verifyStaged('invoice', reference);
    },
    /** A referenced stage needs publication only while the canonical file is absent and the stage verifies. */
    awaitingInvoicePublication(reference: KeptDrawPaper) {
      const { sha256 } = reference;
      if (!/^[0-9a-f]{64}$/.test(sha256)) return damaged(sha256);
      if (existsSync(join(folder, sha256)) || !existsSync(stagedPath('invoice', sha256))) return false;
      verifyStaged('invoice', reference);
      return true;
    },
    /** Only a committed Billing record authorizes moving staged invoice files to their canonical path. */
    publishInvoice(reference: KeptDrawPaper) {
      publishStaged('invoice', reference);
    },
    hasProposalPaper(reference: KeptDrawPaper) {
      return hasStagedOrCanonical('proposal', reference);
    },
    verifyStagedProposal(reference: KeptDrawPaper) {
      verifyStaged('proposal', reference);
    },
    /** Only a committed Draw-book acceptance authorizes moving staged proposal files to their canonical path. */
    publishProposal(reference: KeptDrawPaper) {
      publishStaged('proposal', reference);
    },
    read(sha256: string): PaperFile {
      const { metadata, bytes } = readEntry(sha256);
      const { fileName, mediaType, byteLength, layout } = metadata;
      return { fileName, mediaType, byteLength, sha256, layout, bytesBase64: bytes.toString('base64') };
    },
    readPreview(reference: KeptDrawPaper): PaperDescription {
      const { metadata } = readEntry(reference.sha256);
      const preview = checkPreview(metadata, reference);
      if (preview.layout?.name === proposalPaperLayout.name || preview.layout?.name === contractPacketLayout.name) {
        return damaged(reference.sha256);
      }
      return preview as PaperDescription;
    },
    readProposalPreview(reference: KeptDrawPaper): ProposalPaperDocument {
      const { metadata } = readEntry(reference.sha256);
      const preview = checkPreview(metadata, reference);
      if (preview.layout?.name !== proposalPaperLayout.name) return damaged(reference.sha256);
      return preview as ProposalPaperDocument;
    },
    /**
     * The verified proposal preview from the canonical folder, or from its committed stage while publication is still
     * pending. Read only: nothing is published, promoted or retired, so a reader that must write nothing may use it.
     */
    readProposalPreviewStagedOrCanonical(reference: KeptDrawPaper): ProposalPaperDocument {
      const { sha256 } = reference;
      if (!/^[0-9a-f]{64}$/.test(sha256)) return damaged(sha256);
      const canonical = join(folder, sha256);
      const { metadata } = readEntry(sha256, existsSync(canonical) ? canonical : stagedPath('proposal', sha256));
      const preview = checkPreview(metadata, reference);
      if (preview.layout?.name !== proposalPaperLayout.name) return damaged(sha256);
      return preview as ProposalPaperDocument;
    },
    /**
     * The verified proposal file and preview from the canonical folder, or from its committed stage while publication is
     * still pending. Read only: nothing is published, promoted or retired, so a history read can use it and write nothing.
     */
    readProposalStagedOrCanonical(reference: KeptDrawPaper): { file: PaperFile; preview: ProposalPaperDocument } {
      const { sha256 } = reference;
      if (!/^[0-9a-f]{64}$/.test(sha256)) return damaged(sha256);
      const canonical = join(folder, sha256);
      const { metadata, bytes } = readEntry(sha256, existsSync(canonical) ? canonical : stagedPath('proposal', sha256));
      const preview = checkPreview(metadata, reference);
      if (preview.layout?.name !== proposalPaperLayout.name) return damaged(sha256);
      const { fileName, mediaType, byteLength, layout } = metadata;
      return {
        file: { fileName, mediaType, byteLength, sha256, layout, bytesBase64: bytes.toString('base64') },
        preview: preview as ProposalPaperDocument,
      };
    },
    readContractPreview(reference: KeptDrawPaper, binding?: ContractPaperBinding): ContractPacketDocument {
      const { metadata } = readEntry(reference.sha256);
      if (!describesKeptContract(metadata, reference, binding)) return damaged(reference.sha256);
      return metadata.preview;
    },
  };
}

export const previewDigest = (preview: PaperPreviewSource) => digest(Buffer.from(JSON.stringify(preview)));
