import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { jsPDF } from 'jspdf';
import { invoiceTotals, verifyFace } from '../src/billing/engine.ts';
import { billingIdPattern, businessLetterhead, type InvoiceFace, type InvoiceLayoutVersion } from '../src/billing/model.ts';
import {
  composeContractPacket,
  ContractCompositionError,
  contractPacketFileName,
  contractPacketIdentity,
  contractPacketLayout,
  contractPacketTextMode,
  renderContractPacket,
  type ContractPacketDocument,
} from '../src/documents/contract-packet.ts';
import type { ContractPaperReadiness, ContractPaperWording } from '../src/documents/contract-paper.ts';
import {
  fillOriginalContractDocx,
  findInvalidXml10Char,
  maxTemplateInputLength,
  originalContractBindingSchema,
  OriginalTemplateError,
  originalTemplateBindingDigest,
  resolveOriginalTemplatePlaces,
  type OriginalTemplateBindingIdentity,
  type OriginalTemplateProofOptions,
  type TemplateReadinessReport,
} from '../src/documents/original-contract-template.ts';
import { approvedFormIssue, noticeToCustomerForm } from '../src/documents/notice-form.ts';
import type { ImportedPdfDocument } from '../src/documents/pdf-page-import.ts';
import { approvedFormState, approvedFormUnavailable, readApprovedFormPage } from './approved-form-store.ts';
import {
  contractTemplateIdPattern,
  decodeRenderedAgreementPdf,
  maxRenderedAgreementPdfBytes,
  nodeDocxCodecs,
  readContractTemplate,
} from './contract-template-store.ts';
import { drawInvoicePaper, drawInvoicePaperFileName, drawInvoicePaperIdentity, drawInvoiceTextMode } from '../src/documents/draw-invoice-paper.ts';
import { drawPaper, drawPaperFileName, drawPaperIdentity } from '../src/documents/draw-paper.ts';
import { invoicePaper, invoicePaperFileName, invoicePaperIdentity, invoiceTextMode } from '../src/documents/invoice-paper.ts';
import { letterheadCheck, letterheadFileName, letterheadIdentity } from '../src/documents/paper-layouts.ts';
import {
  proposalAllowanceDisclosureFromWording,
  proposalAllowanceDisclosurePaperId,
  proposalPaper,
  proposalPaperFileName,
  proposalPaperIdentity,
  proposalTextMode,
  renderProposalPaper,
  type ProposalAllowanceDisclosureInput,
  type ProposalPaperDocument,
} from '../src/documents/proposal-paper.ts';
import type { PaperEntry } from '../src/documents/wording.ts';
import type { DrawPaperFile, KeptDrawPaper, PaperDescription, PaperFile, PaperIdentity } from '../src/documents/paper.ts';
import { paperFallbackFonts, UnsupportedPaperText, type PaperFallbackFont, type PaperTextMode } from '../src/documents/paper-text.ts';
import { isBillingHeld, messageForCode, type AcceptedEstimatePacket } from '../src/draws/model.ts';
import { buildDraftPacketPreview } from '../src/draws/packet.ts';
import { estimatePacketDigest } from '../src/jobs/packet.ts';
import { readBusinessLogo } from './billing-logo.ts';
import { billingStoreFor, type BillingHistoryEntry, type BillingStore, type StoredInvoice } from './billing-store.ts';
import { idPattern, jobIdField, OperationFailure, readJobOrThrow, type Workflow } from './catalog.ts';
import { readAcceptedEstimatePacket } from './draws-operations.ts';
import { drawsStoreFor, ownValue, type DrawsStore } from './draws-store.ts';
import { estimateLockState } from './estimate-lock.ts';
import { resolvePreviewRead } from './estimate-operations.ts';
import type { JobStore } from './job-store.ts';
import { paperStore, previewDigest, type ContractPaperBinding } from './paper-store.ts';
import { isSharingError } from './rename-store-file.ts';
import { finishProgressWaiver, progressWaiverOperations } from './progress-waiver-operations.ts';
import { frameProgressWaiver, ProgressWaiverLayoutError } from '../src/documents/progress-waiver-paper.ts';

const load = createRequire(import.meta.url);
let font: Uint8Array | undefined;
const fallbackFonts = new Map<PaperFallbackFont, Uint8Array>();

function readFallbackFont(id: PaperFallbackFont): Uint8Array {
  let bytes = fallbackFonts.get(id);
  if (!bytes) {
    bytes = readFileSync(new URL(`../src/documents/fonts/${paperFallbackFonts[id].file}`, import.meta.url));
    fallbackFonts.set(id, bytes);
  }
  return bytes;
}

function unsupportedInvoiceText(error: unknown) {
  if (error instanceof UnsupportedPaperText) {
    const hex = error.codePoint.toString(16).toUpperCase().padStart(4, '0');
    throw new OperationFailure(
      'invoice_text_unsupported',
      `The invoice PDF cannot print Unicode U+${hex}. The source text is still saved.`,
      { codePoint: error.codePoint, unicode: `U+${hex}` },
    );
  }
}

export function paperProfile(store: JobStore) {
  const { business, logo } = billingStoreFor(store).readProfile();
  return {
    business,
    logo: logo ? { ...logo, bytesBase64: readBusinessLogo(store.directory, logo).bytesBase64 } : undefined,
  };
}

function paperTextMode(paper: Pick<PaperDescription, 'layout'>): PaperTextMode | undefined {
  return invoiceTextMode(paper) ?? drawInvoiceTextMode(paper);
}

/** Verify the stored Draw invoice face and frozen Draw packet paper describe the same issue before composing. */
export function bindDrawInvoicePacket(
  face: InvoiceFace,
  packetPaper: PaperDescription,
  voided = false,
  version: InvoiceLayoutVersion = 1,
): PaperDescription {
  const packet = face.packet;
  if (!packet) throw new Error('Draw invoice composite requires a frozen Draw packet.');
  if (face.issueDate !== packet.issueDate) {
    throw new Error(`Draw invoice issueDate (${face.issueDate ?? 'missing'}) does not match packet issueDate (${packet.issueDate}).`);
  }
  if (face.taxRateBps !== packet.taxRateBps) {
    throw new Error(`Draw invoice taxRateBps (${face.taxRateBps}) does not match packet taxRateBps (${packet.taxRateBps}).`);
  }
  if (packetPaper.subject !== packet.jobLabel) {
    throw new Error(`Draw packet paper subject (${packetPaper.subject}) does not match packet jobLabel (${packet.jobLabel}).`);
  }
  return drawInvoicePaper(face, packetPaper, voided, version);
}

function invoicePaperMeta(preview: PaperDescription, number: string) {
  return preview.layout.name === 'draw-invoice'
    ? { fileName: drawInvoicePaperFileName(number), identity: drawInvoicePaperIdentity(preview) }
    : { fileName: invoicePaperFileName(number), identity: invoicePaperIdentity(preview) };
}

/** Publish and read the file and its preview before a Draw or a void can refer to them. */
export function keepDrawPaper(directory: string, preview: PaperDescription, invoiceId: string, fileName: string, at: string): KeptDrawPaper {
  return keepPaper(directory, preview, invoiceId, fileName, at, drawPaperIdentity(preview), 'Draw packet');
}

/** Stage and verify an invoice PDF (standalone or Draw composite) before the ledger commits its reference. */
export function stageInvoicePaper(
  directory: string,
  preview: PaperDescription,
  invoiceId: string,
  number: string,
  at: string,
  expected?: KeptDrawPaper,
): KeptDrawPaper {
  const { fileName, identity } = invoicePaperMeta(preview, number);
  return keepPaper(directory, preview, invoiceId, fileName, at, identity, 'invoice', true, expected);
}

/** Bind and stage a Draw invoice composite PDF before the Draw and Billing stores commit its reference. */
export function stageDrawInvoicePaper(
  directory: string,
  face: InvoiceFace,
  packetPaper: PaperDescription,
  invoiceId: string,
  at: string,
  expected?: KeptDrawPaper,
  version: InvoiceLayoutVersion = 1,
): KeptDrawPaper {
  let preview: PaperDescription;
  try {
    preview = bindDrawInvoicePacket(face, packetPaper, false, version);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'draw_invoice_binding_failed';
    throw new OperationFailure('paper_not_saved', 'The invoice PDF could not be saved and verified. Nothing was issued or voided.', { reason });
  }
  return stageInvoicePaper(directory, preview, invoiceId, face.number!, at, expected);
}

function keepPaper(
  directory: string,
  preview: PaperDescription,
  invoiceId: string,
  fileName: string,
  at: string,
  identity: PaperIdentity,
  label: string,
  stage = false,
  expected?: KeptDrawPaper,
): KeptDrawPaper {
  try {
    identity.id = createHash('sha256').update(`${invoiceId}:${identity.id}`).digest('hex').slice(0, 32).toUpperCase();
    const rendered = renderFile(preview, fileName, identity, paperTextMode(preview));
    const reference = { sha256: rendered.sha256, previewSha256: previewDigest(preview) };
    if (expected && (reference.sha256 !== expected.sha256 || reference.previewSha256 !== expected.previewSha256)) {
      throw new OperationFailure('paper_file_damaged', 'The frozen invoice no longer renders its committed PDF bytes.', { invoiceId });
    }
    const files = paperStore(directory);
    files.keep(Buffer.from(rendered.bytesBase64, 'base64'), { fileName, layout: rendered.layout, madeAt: at, preview }, stage);
    if (stage) files.verifyStagedInvoice(reference);
    else files.readPreview(reference); // Also reads the PDF and checks its SHA-256 and byte count.
    return reference;
  } catch (error) {
    if (error instanceof OperationFailure && error.code === 'invoice_text_unsupported') throw error;
    if (error instanceof OperationFailure && error.code === 'paper_file_damaged' && expected) throw error;
    const reason = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'paper_write_failed';
    throw new OperationFailure('paper_not_saved', `The ${label} PDF could not be saved and verified. Nothing was issued or voided.`, { reason });
  }
}

/** Complete only papers owned by a committed invoice (standalone or Draw composite), reusing canonical or verified staged bytes before rendering. */
export function finishInvoicePaper(billing: BillingStore, invoice: StoredInvoice) {
  if ((invoice.kind !== 'standalone' && invoice.kind !== 'draw') || !invoice.issue) return;
  const { issue, invoiceId } = invoice;
  const files = paperStore(billing.directory);
  let reference = issue.paper;
  const { face, issuedAt } = issue;
  function stage(restore: () => PaperDescription, at: string, expected?: KeptDrawPaper) {
    if (!verifyFace(face, issue.digest)) {
      throw new OperationFailure('invoice_face_mismatch', 'The stored invoice face does not match its digest.', { invoiceId });
    }
    let description: PaperDescription;
    try {
      description = restore();
    } catch (error) {
      if (error instanceof OperationFailure) throw error;
      const reason = error instanceof Error ? error.message : 'paper_restore_failed';
      throw new OperationFailure('paper_not_saved', 'The invoice is recorded. Its PDF could not be finished. Try reading the invoice again.', { invoiceId, reason });
    }
    try {
      return stageInvoicePaper(billing.directory, description, invoiceId, face.number, at, expected);
    } catch (error) {
      if (!(error instanceof OperationFailure) || error.code !== 'paper_not_saved') throw error;
      throw new OperationFailure('paper_not_saved', 'The invoice is recorded. Its PDF could not be finished. Try reading the invoice again.', { invoiceId, ...error.details });
    }
  }
  function restoreIssuePaper() {
    if (invoice.kind === 'standalone') return invoicePaper(face, false, issue.invoiceLayout ?? 1);
    if (!invoice.packetPaper) throw new OperationFailure('paper_file_damaged', 'The kept Draw packet PDF is missing.', { invoiceId });
    return bindDrawInvoicePacket(face, files.readPreview(invoice.packetPaper), false, issue.invoiceLayout ?? 1);
  }
  /** A path-free retryable refusal for a file another program still holds, keeping the rename error as its cause. */
  const held = (error: unknown, message: string) => {
    const reason = (error as NodeJS.ErrnoException).code;
    return Object.assign(new OperationFailure('paper_not_saved', message, { invoiceId, ...(reason ? { reason } : {}) }), { cause: error });
  };
  /**
   * Attach a restaged issue PDF's reference to an issued record that promises a kept layout but has none. When Windows
   * still holds billing.json through the Billing store's bounded retry (the store marks that error `billingSaveHeld`),
   * nothing is recorded, the verified stage stays under the app's custody for the next read or listener start, and the
   * answer is the same retryable refusal. Any other error is thrown as it is.
   */
  function attach(staged: KeptDrawPaper) {
    try {
      return billing.attachInvoicePaper(invoiceId, staged);
    } catch (error) {
      if ((error as { billingSaveHeld?: unknown } | null)?.billingSaveHeld !== true) throw error;
      throw held(error, 'The invoice is recorded. Its kept PDF could not be attached because another program is still using the Billing file. Try reading the invoice again shortly.');
    }
  }
  /**
   * Publish a committed record's verified stage, then record it as finished. When Windows still holds the stage after
   * the paper store's bounded retry, or holds billing.json through the Billing store's bounded retry while recording it
   * (the store marks that error `billingSaveHeld`), the record, its reference and the ledger stay exactly as they are
   * for the next read or listener start, and the answer is a path-free retryable refusal with the rename error kept as
   * its cause. A PDF already published stays published. Any other error is thrown as it is.
   */
  function publish(record: 'issue' | 'void', reference: KeptDrawPaper) {
    try {
      files.publishInvoice(reference);
    } catch (error) {
      if (!isSharingError(error)) throw error;
      throw held(error, record === 'issue'
        ? 'The invoice is recorded. Its kept PDF could not be finished because another program is still using the file. Try reading the invoice again shortly.'
        : 'The void is recorded. Its kept VOID PDF could not be finished because another program is still using the file. Try reading the invoice again shortly.');
    }
    try {
      billing.markInvoicePaperPublished(invoiceId, record, reference.sha256);
    } catch (error) {
      if ((error as { billingSaveHeld?: unknown } | null)?.billingSaveHeld !== true) throw error;
      throw held(error, record === 'issue'
        ? 'The invoice is recorded and its kept PDF is saved. Its finished status could not be recorded because another program is still using the Billing file. Try reading the invoice again shortly.'
        : 'The void is recorded and its kept VOID PDF is saved. Its finished status could not be recorded because another program is still using the Billing file. Try reading the invoice again shortly.');
    }
  }
  if ((!reference && issue.invoiceLayout) || issue.paperStaged) {
    if (!reference || !files.hasInvoicePaper(reference)) {
      const staged = stage(restoreIssuePaper, issuedAt, reference);
      reference ??= attach(staged);
    }
    publish('issue', reference);
  }
  const voided = invoice.void;
  if (reference && voided?.paper && voided.paperStaged) {
    if (!files.hasInvoicePaper(voided.paper)) {
      const original = files.readPreview(reference);
      stage(() => ({ ...original, mark: 'VOID' }), voided.voidedAt, voided.paper);
    }
    publish('void', voided.paper);
  }
  return reference;
}

export const finishStandaloneInvoicePaper = finishInvoicePaper;

export function catchUpInvoicePapers(billing: BillingStore, onFailure: (invoiceId: string, error: unknown) => void) {
  for (const invoice of Object.values(billing.read().invoices)) {
    try {
      finishInvoicePaper(billing, invoice);
      if (invoice.progressWaiver) finishProgressWaiver(billing.directory, invoice.progressWaiver);
    } catch (error) {
      onFailure(invoice.invoiceId, error);
    }
  }
}

export const catchUpStandalonePapers = catchUpInvoicePapers;

function renderFile(paper: PaperDescription, fileName: string, identity: PaperIdentity, textMode?: PaperTextMode): PaperFile {
  try {
    // Keep the catalog synchronous and defer the engine, its image decoders and the font until the first read.
    const engine = load('jspdf') as { jsPDF: typeof jsPDF };
    const renderer = load('../src/documents/render-paper.ts') as typeof import('../src/documents/render-paper.ts');
    font ??= readFileSync(new URL('../src/documents/fonts/AlexBrush-Regular.ttf', import.meta.url));
    const options = textMode ? { textMode, readFallbackFont } : undefined;
    const bytes = Buffer.from(renderer.renderPaper(engine.jsPDF, paper, identity, font, options));
    return {
      fileName, mediaType: 'application/pdf', byteLength: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), bytesBase64: bytes.toString('base64'), layout: paper.layout,
    };
  } catch (error) {
    unsupportedInvoiceText(error);
    throw new OperationFailure('paper_render_failed', error instanceof Error ? error.message : 'The PDF could not be made.');
  }
}

function unsupportedProposalText(error: unknown) {
  if (error instanceof UnsupportedPaperText) {
    const hex = error.codePoint.toString(16).toUpperCase().padStart(4, '0');
    throw new OperationFailure(
      'proposal_text_unsupported',
      `The proposal PDF cannot print Unicode U+${hex}. The source text is still saved.`,
      { ...(error.field ? { field: error.field } : {}), codePoint: error.codePoint, unicode: `U+${hex}` },
    );
  }
}

function renderProposalFile(paper: ProposalPaperDocument, fileName: string, identity: PaperIdentity): PaperFile {
  try {
    const engine = load('jspdf') as { jsPDF: typeof jsPDF };
    font ??= readFileSync(new URL('../src/documents/fonts/AlexBrush-Regular.ttf', import.meta.url));
    const textMode = proposalTextMode(paper);
    const bytes = Buffer.from(renderProposalPaper(engine.jsPDF, paper, identity, font, { textMode, readFallbackFont }));
    return {
      fileName, mediaType: 'application/pdf', byteLength: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), bytesBase64: bytes.toString('base64'), layout: paper.layout,
    };
  } catch (error) {
    unsupportedProposalText(error);
    throw new OperationFailure('paper_render_failed', error instanceof Error ? error.message : 'The PDF could not be made.');
  }
}

type AcceptedProposalPaperRecord = {
  estimateRevision: number;
  acceptedAt: string;
  proposalPaper?: KeptDrawPaper;
  proposalPaperStaged?: true;
  proposalLayout?: 1;
};

/** Stage and verify an accepted Condensed proposal PDF and its preview before the Draw book commits its reference. */
export function stageAcceptedProposalPaper(
  directory: string,
  preview: ProposalPaperDocument,
  jobId: string,
  acceptedAt: string,
): KeptDrawPaper {
  try {
    const rendered = renderProposalFile(preview, proposalPaperFileName(jobId, false), proposalPaperIdentity(preview));
    const reference: KeptDrawPaper = { sha256: rendered.sha256, previewSha256: previewDigest(preview) };
    const files = paperStore(directory);
    files.keep(
      Buffer.from(rendered.bytesBase64, 'base64'),
      { fileName: rendered.fileName, layout: rendered.layout, madeAt: acceptedAt, preview },
      'proposal',
    );
    files.verifyStagedProposal(reference);
    return reference;
  } catch (error) {
    if (error instanceof OperationFailure && error.code === 'proposal_text_unsupported') throw error;
    const reason = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'paper_write_failed';
    throw new OperationFailure(
      'paper_not_saved',
      'The accepted proposal PDF could not be saved and verified. The estimate was not accepted.',
      { reason },
    );
  }
}

/**
 * Promote an authorized post-commit staged proposal paper to its canonical path using only verified staged or
 * canonical bytes (never rebuilding from live Settings, Schedule, wording, or logo). Returns null for older
 * acceptances that have no kept proposal paper.
 */
export function finishProposalPaper(
  draws: DrawsStore,
  jobId: string,
  entry: AcceptedProposalPaperRecord,
): KeptDrawPaper | null {
  if (!entry.proposalPaper && !entry.proposalLayout) return null;
  if (!entry.proposalPaper) {
    throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF reference is missing.', {
      jobId,
      revision: entry.estimateRevision,
    });
  }
  const files = paperStore(draws.directory);
  if (entry.proposalPaperStaged) {
    try {
      files.publishProposal(entry.proposalPaper);
    } catch (error) {
      if (isSharingError(error)) {
        const reason = (error as NodeJS.ErrnoException).code;
        throw Object.assign(
          new OperationFailure(
            'paper_not_saved',
            'The estimate is accepted. Its kept proposal PDF could not be finished because another program is still using the file. Try reading or downloading it again shortly.',
            { jobId, revision: entry.estimateRevision, ...(reason ? { reason } : {}) },
          ),
          { cause: error },
        );
      }
      throw error;
    }
    try {
      draws.markProposalPaperPublished(jobId, entry.estimateRevision, entry.acceptedAt, entry.proposalPaper.sha256);
    } catch (error) {
      // The PDF is published and the acceptance is committed; only recording that it is finished failed. When Windows
      // still held draws.json through the Draws store's bounded retry (it marks that error `drawsSaveHeld`), the flag
      // stays recorded and the next read, replay or startup finishes it from the published PDF without rendering or
      // publishing again. The rename error stays on the server as the cause. Any other error is thrown as it is.
      if ((error as { drawsSaveHeld?: unknown } | null)?.drawsSaveHeld !== true) throw error;
      throw Object.assign(
        new OperationFailure(
          'paper_not_saved',
          'The estimate is accepted and its kept proposal PDF is saved. Its finished status could not be recorded because another program is still using the Draws file. Try reading or downloading it again shortly.',
          { jobId, revision: entry.estimateRevision },
        ),
        { cause: error },
      );
    }
  }
  return entry.proposalPaper;
}

/** Finish every pending staged proposal paper recorded on one job's committed Draw book. */
export function finishJobProposalPapers(draws: DrawsStore, jobId: string) {
  const record = draws.read(jobId);
  const entries = (record?.book as { acceptedPackets?: AcceptedProposalPaperRecord[] } | undefined)?.acceptedPackets ?? [];
  for (const entry of entries) {
    if (entry.proposalPaperStaged) finishProposalPaper(draws, jobId, entry);
  }
}

function unsupportedContractText(error: unknown) {
  if (error instanceof UnsupportedPaperText) {
    const hex = error.codePoint.toString(16).toUpperCase().padStart(4, '0');
    throw new OperationFailure(
      'contract_text_unsupported',
      `The contract PDF cannot print Unicode U+${hex}. The source text is still saved.`,
      { ...(error.field ? { field: error.field } : {}), codePoint: error.codePoint, unicode: `U+${hex}` },
    );
  }
}

function renderContractFile(
  directory: string,
  paper: ContractPacketDocument,
  fileName: string,
  renderedOriginal?: { sha256: string; document: ImportedPdfDocument },
): PaperFile {
  try {
    const engine = load('jspdf') as { jsPDF: typeof jsPDF };
    font ??= readFileSync(new URL('../src/documents/fonts/AlexBrush-Regular.ttf', import.meta.url));
    const textMode = contractPacketTextMode(paper);
    const readApprovedForm = (sha256: string) => readApprovedFormPage(directory, noticeToCustomerForm, sha256);
    const readOriginalContractPdf = renderedOriginal
      ? (sha256: string) => {
          if (sha256 !== renderedOriginal.sha256) {
            throw new OperationFailure('rendered_agreement_pdf_invalid', 'Rendered original agreement PDF digest does not match.');
          }
          return renderedOriginal.document;
        }
      : undefined;
    const bytes = Buffer.from(
      renderContractPacket(engine.jsPDF, paper, contractPacketIdentity(paper), font, {
        textMode,
        readFallbackFont,
        readApprovedForm,
        ...(readOriginalContractPdf ? { readOriginalContractPdf } : {}),
      }),
    );
    return {
      fileName,
      mediaType: 'application/pdf',
      byteLength: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytesBase64: bytes.toString('base64'),
      layout: paper.layout,
    };
  } catch (error) {
    unsupportedContractText(error);
    if (error instanceof OperationFailure) throw error;
    if (error instanceof ContractCompositionError) {
      throw new OperationFailure(error.code, error.message, error.details);
    }
    throw new OperationFailure('paper_render_failed', error instanceof Error ? error.message : 'The PDF could not be made.');
  }
}

export type ContractComposeOptions = {
  projectName?: string;
  additionalOwnerName?: string;
  includeAdditionalOwner?: boolean;
  templateId?: string;
  templateInputs?: Record<string, string>;
  cancellationNoticeApplies?: boolean | null;
  proofOptions?: OriginalTemplateProofOptions;
  renderedAgreementPdfBase64?: string;
  renderedAgreementBindingDigest?: string;
  today?: string;
  requireCustomerReady: boolean;
  /** Read only: never set up wording.json, and read the proposal from its stage while publication is pending. */
  readOnly?: boolean;
};

export type OriginalTemplatePreviewInfo = {
  templateId: string;
  title: string;
  templateSha256: string;
  pinDigest: string;
  bindingDigest: string | null;
  binding: OriginalTemplateBindingIdentity | null;
  pdfVerification: 'none' | 'unverified_working_preview';
  keepEligible: false;
  filledDocx: {
    fileName: string;
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    byteLength: number;
    sha256: string;
    bytesBase64: string;
  } | null;
  renderedPdfSha256: string | null;
  renderedPageCount: number;
  report: TemplateReadinessReport;
};

export function parseTemplateInputs(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OperationFailure('invalid_input', 'templateInputs must be an object of string values.', { field: 'templateInputs' });
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new OperationFailure('invalid_input', `templateInputs key "${key}" is not allowed.`, { field: 'templateInputs' });
    }
    if (typeof entry !== 'string' || entry.length > maxTemplateInputLength) {
      throw new OperationFailure(
        'invalid_input',
        `templateInputs.${key} must be a string up to ${maxTemplateInputLength.toLocaleString('en-US')} characters.`,
        { field: `templateInputs.${key}`, maxLength: maxTemplateInputLength },
      );
    }
    const invalidXml = findInvalidXml10Char(entry);
    if (invalidXml) {
      throw new OperationFailure(
        'template_text_unsupported',
        `templateInputs.${key} contains an XML 1.0-incompatible ${invalidXml.label} (${invalidXml.unicode}). Remove or replace it and try again.`,
        {
          field: `templateInputs.${key}`,
          key,
          codePoint: invalidXml.codePoint,
          unicode: invalidXml.unicode,
          index: invalidXml.index,
        },
      );
    }
    out[key] = entry;
  }
  return out;
}

export function parseProofOptions(value: unknown): OriginalTemplateProofOptions | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OperationFailure('invalid_input', 'proofOptions must be an object.', { field: 'proofOptions' });
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'unusedRowMode' && key !== 'zeroAllowanceMode' && key !== 'signingBlankMode') {
      throw new OperationFailure('invalid_input', `Unknown proofOptions key "${key}".`, { field: `proofOptions.${key}` });
    }
  }
  const out: OriginalTemplateProofOptions = {};
  if (record.unusedRowMode !== undefined) {
    if (record.unusedRowMode !== 'remove' && record.unusedRowMode !== 'keep_blank') {
      throw new OperationFailure('invalid_input', 'proofOptions.unusedRowMode must be "remove" or "keep_blank".', { field: 'proofOptions.unusedRowMode' });
    }
    out.unusedRowMode = record.unusedRowMode;
  }
  if (record.zeroAllowanceMode !== undefined) {
    if (record.zeroAllowanceMode !== 'none_row' && record.zeroAllowanceMode !== 'remove') {
      throw new OperationFailure('invalid_input', 'proofOptions.zeroAllowanceMode must be "none_row" or "remove".', { field: 'proofOptions.zeroAllowanceMode' });
    }
    out.zeroAllowanceMode = record.zeroAllowanceMode;
  }
  if (record.signingBlankMode !== undefined) {
    if (record.signingBlankMode !== 'ruled_blank' && record.signingBlankMode !== 'keep_token') {
      throw new OperationFailure('invalid_input', 'proofOptions.signingBlankMode must be "ruled_blank" or "keep_token".', { field: 'proofOptions.signingBlankMode' });
    }
    out.signingBlankMode = record.signingBlankMode;
  }
  return out;
}

function loadedContractWording(store: JobStore, now: string, readOnly = false): {
  wording: ContractPaperWording;
  approvedAllowanceDisclosures: ProposalAllowanceDisclosureInput[];
} {
  const wording = billingStoreFor(store).wording;
  const db = readOnly ? wording.peek(now) : wording.read(now);
  const papers = db.papers;
  const terms = papers['contract.terms'];
  const defect = papers['contract.defect_notice'];
  const customer = papers['contract.customer_notice'];
  const approvedAllowanceDisclosures: ProposalAllowanceDisclosureInput[] = [];
  const seen = new Set<string>();
  const addDisclosure = (entry: PaperEntry | undefined) => {
    if (!entry || entry.sample) return;
    const built = proposalAllowanceDisclosureFromWording(entry);
    if (!built) return;
    const key = `${built.wordingSha256}:${built.sha256}:${built.loadedAt}:${built.source}`;
    if (seen.has(key)) return;
    seen.add(key);
    approvedAllowanceDisclosures.push(built);
  };
  addDisclosure(papers[proposalAllowanceDisclosurePaperId]);
  for (const item of db.history) {
    const prev = item.previous[proposalAllowanceDisclosurePaperId];
    if (prev && 'slots' in prev) addDisclosure(prev);
  }
  return {
    wording: {
      terms: terms ? { body: terms.slots.body, sample: terms.sample } : null,
      defectNotice: defect
        ? {
            body: defect.slots.body,
            ...(defect.slots.title !== undefined ? { title: defect.slots.title } : {}),
            ...(defect.slots.citation !== undefined ? { citation: defect.slots.citation } : {}),
            sample: defect.sample,
          }
        : null,
      customerNotice: customer
        ? {
            body: customer.slots.body,
            ...(customer.slots.title !== undefined ? { title: customer.slots.title } : {}),
            ...(customer.slots.citation !== undefined ? { citation: customer.slots.citation } : {}),
            ...(customer.slots.note !== undefined ? { note: customer.slots.note } : {}),
            sample: customer.sample,
          }
        : null,
    },
    approvedAllowanceDisclosures,
  };
}

/** Compose a contract packet from one verified frozen acceptance and its verified kept proposal preview. */
export function composeAcceptedContract(
  store: JobStore,
  jobId: string,
  entry: AcceptedEstimatePacket,
  now: string,
  options: ContractComposeOptions,
): {
  composed: ContractPacketDocument;
  proposalPaper: KeptDrawPaper;
  originalTemplate?: OriginalTemplatePreviewInfo;
  renderedOriginal?: { sha256: string; document: ImportedPdfDocument };
} {
  if (!entry.proposalPaper && !entry.proposalLayout) {
    throw new OperationFailure(
      'proposal_missing',
      'This accepted estimate has no kept proposal PDF to compose into a contract.',
      { jobId, revision: entry.estimateRevision },
    );
  }
  if (!entry.proposalPaper) {
    throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF reference is missing.', {
      jobId,
      revision: entry.estimateRevision,
    });
  }
  const files = paperStore(store.directory);
  // A read-only caller sees a verified proposal that is still staged; it never publishes the stage.
  if (!options.readOnly) files.read(entry.proposalPaper.sha256);
  const proposalPreview = options.readOnly
    ? files.readProposalPreviewStagedOrCanonical(entry.proposalPaper)
    : files.readProposalPreview(entry.proposalPaper);
  const { business, logo } = paperProfile(store);
  const { wording, approvedAllowanceDisclosures } = loadedContractWording(store, now, options.readOnly);
  const noticeForm = approvedFormState(store.directory, noticeToCustomerForm);

  let originalTemplateInput: {
    templateId: string;
    title: string;
    templateSha256: string;
    pinDigest: string;
    filledDocxSha256: string | null;
    bindingDigest: string | null;
    binding: OriginalTemplateBindingIdentity | null;
    renderedPdfSha256: string | null;
    pdfVerification: 'none' | 'unverified_working_preview';
    pageCount: number;
    report: TemplateReadinessReport;
  } | undefined;
  let originalTemplateInfo: OriginalTemplatePreviewInfo | undefined;
  let renderedOriginal: { sha256: string; document: ImportedPdfDocument } | undefined;

  if (options.templateId !== undefined) {
    const installed = readContractTemplate(store.directory, options.templateId);
    const acceptedSnapshot = store.readRevision(jobId, entry.estimateRevision)?.snapshot ?? null;
    // Derive the acceptedDate matching the frozen proposal before resolving places.
    const acceptedDateMatch = proposalPreview.model.date
      ? (() => {
          const parsed = Date.parse(entry.acceptedAt);
          if (!Number.isFinite(parsed)) return entry.acceptedAt.slice(0, 10);
          const center = Date.parse(`${new Date(parsed).toISOString().slice(0, 10)}T00:00:00.000Z`);
          const fmt = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
          for (const offset of [-86400000, 0, 86400000]) {
            const iso = new Date(center + offset).toISOString().slice(0, 10);
            if (fmt.format(new Date(`${iso}T00:00:00.000Z`)) === proposalPreview.model.date) return iso;
          }
          return entry.acceptedAt.slice(0, 10);
        })()
      : entry.acceptedAt.slice(0, 10);
    const generationDate = options.today ?? now.slice(0, 10);
    try {
      const report = resolveOriginalTemplatePlaces({
        pin: installed.pin,
        accepted: {
          estimateRevision: entry.estimateRevision,
          acceptedAt: entry.acceptedAt,
          packet: entry.packet,
        },
        acceptedSnapshot,
        proposal: proposalPreview,
        business,
        acceptedDate: acceptedDateMatch,
        generationDate,
        ...(options.projectName !== undefined ? { projectName: options.projectName } : {}),
        ...(options.templateInputs !== undefined ? { explicitInputs: options.templateInputs } : {}),
        ...(options.cancellationNoticeApplies !== undefined ? { cancellationNoticeApplies: options.cancellationNoticeApplies } : {}),
        ...(options.proofOptions !== undefined ? { proofOptions: options.proofOptions } : {}),
      });

      if (!report.customerReady) {
        // Fail closed before rendering any DOCX or accepting a preview PDF while required places/checks are unresolved.
        if (
          options.requireCustomerReady
          || options.renderedAgreementPdfBase64 !== undefined
          || options.renderedAgreementBindingDigest !== undefined
        ) {
          throw new OriginalTemplateError(
            'template_fill_incomplete',
            `Cannot fill or attach a preview PDF while required template places or checks remain unresolved: ${report.issues.join(' ')}`,
            { issues: report.issues, missingExplicitInputs: report.missingExplicitInputs },
          );
        }
        originalTemplateInput = {
          templateId: installed.templateId,
          title: installed.title,
          templateSha256: installed.pin.templateSha256,
          pinDigest: installed.pinDigest,
          filledDocxSha256: null,
          bindingDigest: null,
          binding: null,
          renderedPdfSha256: null,
          pdfVerification: 'none',
          pageCount: 1,
          report,
        };
        originalTemplateInfo = {
          templateId: installed.templateId,
          title: installed.title,
          templateSha256: installed.pin.templateSha256,
          pinDigest: installed.pinDigest,
          bindingDigest: null,
          binding: null,
          pdfVerification: 'none',
          keepEligible: false,
          filledDocx: null,
          renderedPdfSha256: null,
          renderedPageCount: 0,
          report,
        };
      } else {
        const filled = fillOriginalContractDocx(installed.docxBytes, installed.pin, report, nodeDocxCodecs);
        const resolvedProjectName = options.projectName?.trim() || entry.packet.siteLabel.trim();
        const binding: OriginalTemplateBindingIdentity = {
          schema: originalContractBindingSchema,
          jobId: entry.packet.jobId,
          estimateRevision: entry.estimateRevision,
          packetDigest: entry.packet.digest,
          proposalPaper: {
            sha256: entry.proposalPaper.sha256,
            previewSha256: entry.proposalPaper.previewSha256,
          },
          templateId: installed.templateId,
          templateSha256: installed.pin.templateSha256,
          pinDigest: installed.pinDigest,
          filledDocxSha256: filled.sha256,
          projectName: resolvedProjectName,
          resolvedValues: { ...report.resolvedValues },
          cancellationNoticeApplies: options.cancellationNoticeApplies ?? null,
          proofOptions: { ...report.proofOptions },
          noticeForm: {
            formNumber: noticeToCustomerForm.formNumber,
            revision: noticeToCustomerForm.revision,
            state: noticeForm.state,
            sha256: noticeForm.state === 'verified' ? noticeToCustomerForm.sha256 : null,
          },
        };
        const bindingDigest = originalTemplateBindingDigest(binding);

        let decodedPdf: ReturnType<typeof decodeRenderedAgreementPdf> | null = null;
        if (options.renderedAgreementPdfBase64 !== undefined) {
          decodedPdf = decodeRenderedAgreementPdf(options.renderedAgreementPdfBase64);
          if (!options.renderedAgreementBindingDigest || options.renderedAgreementBindingDigest !== bindingDigest) {
            throw new OperationFailure(
              'rendered_agreement_pdf_stale',
              'The attached working preview PDF does not match the current server-owned contract binding identity. Clear and re-attach after refreshing the filled DOCX.',
              {
                templateId: installed.templateId,
                expectedBindingDigest: bindingDigest,
                suppliedBindingDigest: options.renderedAgreementBindingDigest ?? null,
              },
            );
          }
          renderedOriginal = { sha256: decodedPdf.sha256, document: decodedPdf.document };
        }

        const safeJob = jobId.trim().replace(/[^A-Za-z0-9._-]+/g, '-') || 'job';
        const pdfVerification = decodedPdf ? ('unverified_working_preview' as const) : ('none' as const);
        originalTemplateInput = {
          templateId: installed.templateId,
          title: installed.title,
          templateSha256: installed.pin.templateSha256,
          pinDigest: installed.pinDigest,
          filledDocxSha256: filled.sha256,
          bindingDigest,
          binding,
          renderedPdfSha256: decodedPdf?.sha256 ?? null,
          pdfVerification,
          pageCount: decodedPdf?.document.pages.length ?? 1,
          report,
        };
        originalTemplateInfo = {
          templateId: installed.templateId,
          title: installed.title,
          templateSha256: installed.pin.templateSha256,
          pinDigest: installed.pinDigest,
          bindingDigest,
          binding,
          pdfVerification,
          keepEligible: false,
          filledDocx: {
            fileName: `contract-${safeJob}-${installed.templateId}.docx`,
            mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            byteLength: filled.byteLength,
            sha256: filled.sha256,
            bytesBase64: Buffer.from(filled.docxBytes).toString('base64'),
          },
          renderedPdfSha256: decodedPdf?.sha256 ?? null,
          renderedPageCount: decodedPdf?.document.pages.length ?? 0,
          report,
        };
      }
    } catch (error) {
      if (error instanceof OriginalTemplateError) {
        throw new OperationFailure(error.code, error.message, error.details);
      }
      throw error;
    }
  }

  try {
    const composed = composeContractPacket({
      noticeForm,
      accepted: {
        estimateRevision: entry.estimateRevision,
        acceptedAt: entry.acceptedAt,
        packet: entry.packet,
      },
      proposal: proposalPreview,
      proposalPaper: entry.proposalPaper,
      business,
      // Preserve the proposal's frozen logo untouched when one was frozen at acceptance.
      ...(proposalPreview.letterhead.logo ? {} : logo ? { logo } : {}),
      ...(options.projectName !== undefined ? { projectName: options.projectName } : {}),
      ...(options.additionalOwnerName !== undefined ? { additionalOwnerName: options.additionalOwnerName } : {}),
      ...(options.includeAdditionalOwner !== undefined ? { includeAdditionalOwner: options.includeAdditionalOwner } : {}),
      ...(originalTemplateInput ? { originalTemplate: originalTemplateInput } : {}),
      wording,
      approvedAllowanceDisclosures,
      requireCustomerReady: options.requireCustomerReady,
    });
    return {
      composed,
      proposalPaper: entry.proposalPaper,
      ...(originalTemplateInfo ? { originalTemplate: originalTemplateInfo } : {}),
      ...(renderedOriginal ? { renderedOriginal } : {}),
    };
  } catch (error) {
    if (error instanceof ContractCompositionError) {
      throw new OperationFailure(error.code, error.message, error.details);
    }
    // A filled form value the original's field cannot print (composition measures it) is refused by name, like any contract text.
    unsupportedContractText(error);
    throw error;
  }
}

/**
 * What is missing for the current acceptance to be kept as a contract, by the same readiness rules the app and the
 * draft preview use: the agency form first, then the rest in the readiness order (wording among them). Empty when
 * setup is complete, and when it cannot be read without writing anything; the caller then gives the plain refusal.
 */
function missingContractSetup(store: JobStore, jobId: string, entry: AcceptedEstimatePacket, now: string): string[] {
  if (!entry.proposalPaper) return [];
  try {
    const { composed } = composeAcceptedContract(store, jobId, entry, now, { requireCustomerReady: false, readOnly: true });
    const form = approvedFormIssue(noticeToCustomerForm, approvedFormState(store.directory, noticeToCustomerForm));
    const { issues } = composed.readiness;
    return form && issues.includes(form) ? [form, ...issues.filter((issue) => issue !== form)] : [...issues];
  } catch {
    return [];
  }
}

export type KeptContractReceipt = {
  reference: KeptDrawPaper;
  proposalPaper: KeptDrawPaper;
  projectName: string;
  fileName: string;
  byteLength: number;
  layout: typeof contractPacketLayout;
};

/**
 * Verify a committed kept contract PDF, its metadata, its distinct contract-composed v1 layout,
 * its preview digest, and its accepted proposal reference binding without rebuilding.
 * Shared by `paper.contract` reads and `contract.record_signed` verification.
 */
export function verifyKeptContractPaper(
  directory: string,
  jobId: string,
  entry: AcceptedEstimatePacket,
): { file: PaperFile; preview: ContractPacketDocument; proposalPaper: KeptDrawPaper } {
  const revision = entry.estimateRevision;
  if (!entry.contractPaper) {
    throw new OperationFailure('paper_file_damaged', 'The kept contract PDF reference is missing.', { jobId, revision });
  }
  if (!entry.proposalPaper) {
    throw new OperationFailure('paper_file_damaged', 'The kept contract is missing its accepted proposal reference.', {
      jobId,
      revision,
      sha256: entry.contractPaper.sha256,
    });
  }
  if (
    entry.contractProposalPaper
    && (
      entry.contractProposalPaper.sha256 !== entry.proposalPaper.sha256
      || entry.contractProposalPaper.previewSha256 !== entry.proposalPaper.previewSha256
    )
  ) {
    throw new OperationFailure('paper_file_damaged', 'The kept contract proposal reference does not match the accepted proposal.', {
      jobId,
      revision,
      sha256: entry.contractPaper.sha256,
    });
  }
  const files = paperStore(directory);
  const binding: ContractPaperBinding = {
    jobId,
    estimateRevision: entry.estimateRevision,
    packetDigest: entry.packet.digest,
    proposalPaper: entry.proposalPaper,
  };
  const file = files.read(entry.contractPaper.sha256);
  if (file.layout.name !== contractPacketLayout.name || file.layout.version !== contractPacketLayout.version) {
    throw new OperationFailure('paper_file_damaged', `Kept contract ${entry.contractPaper.sha256} has an unexpected layout.`, {
      sha256: entry.contractPaper.sha256,
    });
  }
  const keptPreview = files.readContractPreview(entry.contractPaper, binding);
  if (keptPreview.originalTemplate !== undefined) {
    throw new OperationFailure(
      'paper_file_damaged',
      `Kept contract ${entry.contractPaper.sha256} carries an unverified original-template working preview.`,
      { sha256: entry.contractPaper.sha256 },
    );
  }
  return { file, preview: keptPreview, proposalPaper: entry.proposalPaper };
}

/**
 * Compose, render, canonically publish, and read-back verify the kept contract PDF + preview pair
 * before `draws.json` commits its reference. Refuses missing/sample setup, unverified original-template PDFs,
 * or unsupported text before writing.
 */
export function keepContractPaper(
  store: JobStore,
  jobId: string,
  entry: AcceptedEstimatePacket,
  now: string,
  options: Omit<ContractComposeOptions, 'requireCustomerReady'>,
): KeptContractReceipt {
  // The kept contract carries the approved L&I original. Refuse by name, before composing, when this install's copy
  // is missing or is not that original: nothing is kept.
  const noticeForm = approvedFormState(store.directory, noticeToCustomerForm);
  if (noticeForm.state !== 'verified') throw approvedFormUnavailable(noticeToCustomerForm, noticeForm, ' Nothing was kept.');
  if (options.templateId !== undefined) {
    if (!options.renderedAgreementPdfBase64) {
      throw new OperationFailure(
        'rendered_agreement_pdf_required',
        'Original-template Keep is unavailable without a trusted rendered PDF; manually supplied PDFs are unverified working previews only. Nothing was kept.',
        { templateId: options.templateId },
      );
    }
    // Validate template custody, estimate reconciliation, filled DOCX, server-owned binding identity, and PDF bounds first
    // so stale bindings, invalid files, and unsupported estimate branches fail with their exact refusal codes before writing.
    const checked = composeAcceptedContract(store, jobId, entry, now, {
      ...options,
      requireCustomerReady: false,
    });
    // Fail closed: caller-supplied PDFs cannot prove correspondence to the filled DOCX without a trusted renderer.
    throw new OperationFailure(
      'rendered_agreement_pdf_unverified',
      'Keeping an original-template contract is blocked in this build: a manually supplied PDF is an unverified working preview only and cannot prove correspondence to the filled DOCX. Nothing was kept.',
      {
        templateId: options.templateId,
        bindingDigest: checked.originalTemplate?.bindingDigest ?? null,
        filledDocxSha256: checked.originalTemplate?.filledDocx?.sha256 ?? null,
        renderedPdfSha256: checked.originalTemplate?.renderedPdfSha256 ?? null,
        reason: 'untrusted_manual_pdf',
      },
    );
  }
  const { composed, proposalPaper, renderedOriginal } = composeAcceptedContract(store, jobId, entry, now, {
    ...options,
    requireCustomerReady: true,
  });
  const fileName = contractPacketFileName(jobId, false);
  const rendered = renderContractFile(store.directory, composed, fileName, renderedOriginal);
  const reference: KeptDrawPaper = { sha256: rendered.sha256, previewSha256: previewDigest(composed) };
  const binding: ContractPaperBinding = {
    jobId,
    estimateRevision: entry.estimateRevision,
    packetDigest: entry.packet.digest,
    proposalPaper,
  };
  try {
    const files = paperStore(store.directory);
    files.keep(
      Buffer.from(rendered.bytesBase64, 'base64'),
      { fileName, layout: rendered.layout, madeAt: now, preview: composed },
      false,
    );
    const verified = files.read(reference.sha256);
    if (verified.layout.name !== contractPacketLayout.name || verified.layout.version !== contractPacketLayout.version) {
      throw new OperationFailure('paper_file_damaged', `Kept contract ${reference.sha256} has an unexpected layout.`, {
        sha256: reference.sha256,
      });
    }
    files.readContractPreview(reference, binding);
  } catch (error) {
    const reason = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'paper_write_failed';
    throw new OperationFailure(
      'paper_not_saved',
      'The kept contract PDF could not be saved and verified. Nothing was kept.',
      { reason },
    );
  }
  return {
    reference,
    proposalPaper,
    projectName: composed.subject,
    fileName: rendered.fileName,
    byteLength: rendered.byteLength,
    layout: contractPacketLayout,
  };
}

/**
 * Where an exported paper comes from: its source record, the saved revision it was rendered or frozen from, and
 * whether it is working, frozen or void. `digest` is the frozen packet or face digest when the source has one.
 * A kept paper names the revision recorded by the write that froze it, never the record's current revision;
 * `revision` is left out only when an older record never journaled that write.
 */
export type PaperSource = {
  kind: 'estimate' | 'invoice' | 'draw';
  status: 'working' | 'frozen' | 'void';
  jobId?: string;
  drawId?: string;
  invoiceId?: string;
  revision?: number;
  digest?: string;
};

const sourced = <T extends object>(file: T, source: PaperSource): T & { source: PaperSource } => ({ ...file, source });

/** The estimate acceptance a proposal or contract was frozen from. */
const acceptedSource = (jobId: string, entry: AcceptedEstimatePacket): PaperSource => ({
  kind: 'estimate', status: 'frozen', jobId, revision: entry.estimateRevision, digest: entry.packet.digest,
});

/** The invoice revision written by the request that issued it (standalone issue or Draw invoice write). */
function invoiceIssueRevision(history: readonly BillingHistoryEntry[], invoice: StoredInvoice): number | undefined {
  const subject = `invoice:${invoice.invoiceId}`;
  const requests = new Set([invoice.issue?.requestId, `draw-invoice:${invoice.invoiceId}`]);
  return history.find((entry) => entry.subject === subject && requests.has(entry.requestId))?.revision;
}

/**
 * Select the exact accepted packet for an explicit packet digest, newest first, optionally pinned to its estimate
 * revision, and verify its fingerprint. Shared by `paper.estimate` and `paper.contract` so both refuse an unknown or
 * mismatched selector the same way and never fall back to another acceptance.
 */
function acceptedPacketByDigest(
  book: { jobId: string; acceptedPackets?: AcceptedEstimatePacket[] },
  jobId: string,
  packetDigest: string,
  revision: number | undefined,
  paper: 'proposal' | 'contract',
): AcceptedEstimatePacket {
  const matched = book.acceptedPackets?.slice().reverse().find((item) =>
    item.packet?.digest === packetDigest
    && (revision === undefined || item.estimateRevision === revision),
  ) ?? null;
  if (!matched) {
    throw new OperationFailure('paper_not_kept', `No accepted estimate packet with that digest has a kept ${paper} PDF.`, {
      jobId,
      ...(revision !== undefined ? { revision } : {}),
      packetDigest,
    });
  }
  if (
    matched.packet.jobId !== book.jobId
    || matched.packet.revision !== matched.estimateRevision
    || matched.packet.digest !== estimatePacketDigest(matched.packet)
  ) {
    throw new OperationFailure('packet_digest_mismatch', 'The accepted packet no longer matches its fingerprint.', {
      revision: matched.estimateRevision,
    });
  }
  return matched;
}

/** Promote all pending staged accepted proposal PDFs across every Draw book on startup. */
export function catchUpProposalPapers(
  draws: DrawsStore,
  onFailure: (jobId: string, revision: number, error: unknown) => void,
) {
  for (const jobId of draws.jobIds()) {
    const record = draws.read(jobId);
    const entries = (record?.book as { acceptedPackets?: AcceptedProposalPaperRecord[] } | undefined)?.acceptedPackets ?? [];
    for (const entry of entries) {
      if (!entry.proposalPaperStaged && !(entry.proposalLayout && !entry.proposalPaper)) continue;
      try {
        finishProposalPaper(draws, jobId, entry);
      } catch (error) {
        onFailure(jobId, entry.estimateRevision, error);
      }
    }
  }
}

const standaloneWaiverOperations = progressWaiverOperations((facts, slots, business, invoiceNumber, drawNumber, bindingDigest, madeAt, logo) => {
  try {
    const engine = load('jspdf') as { jsPDF: typeof jsPDF };
    const renderer = load('../src/documents/render-paper.ts') as typeof import('../src/documents/render-paper.ts');
    font ??= readFileSync(new URL('../src/documents/fonts/AlexBrush-Regular.ttf', import.meta.url));
    const frame = frameProgressWaiver(facts, slots, business, invoiceNumber, drawNumber, logo);
    return Buffer.from(renderer.renderPaperFrame(engine.jsPDF, frame, { id: bindingDigest.slice(0, 32), creationDate: madeAt }, font, logo, readFallbackFont));
  } catch (error) {
    if (error instanceof UnsupportedPaperText || error instanceof ProgressWaiverLayoutError) {
      throw new OperationFailure('waiver_layout_invalid', 'The approved waiver could not fit or print the supplied text.', { field: error.field });
    }
    throw new OperationFailure('paper_render_failed', 'The progress waiver PDF could not be made.');
  }
});

export const paperWorkflow: Workflow = {
  name: 'paper',
  refusals: {
    paper_file_damaged: 500, logo_digest_mismatch: 500, paper_render_failed: 500, paper_not_saved: 503, invoice_face_mismatch: 503,
    paper_not_kept: 404, unknown_draw: 404, unknown_invoice: 404, estimate_not_accepted: 409, estimate_unlocked: 409,
    estimate_tax_inclusive_required: 422, carried_billing_held: 422, invoice_text_unsupported: 422, proposal_text_unsupported: 422, contract_text_unsupported: 422,
    packet_digest_mismatch: 422, legacy_packet_unsupported: 422, mixed_pricing_unsupported: 422, cost_plus_allowances_unsupported: 422,
    cost_plus_fee_missing: 422, cost_plus_fee_ambiguous: 422, cost_plus_lines_mismatch: 422, allowance_mismatch: 422,
    proposal_damaged: 422, proposal_mismatch: 422, logo_conflict: 422, wording_invalid: 422, acceptance_invalid: 422,
    composed_document_invalid: 422, notice_form_unavailable: 409, notice_form_value_too_long: 422, details_required: 409, estimate_not_started: 409, accepted_revision_unavailable: 409,
    forbidden: 403, billing_save_busy: 423, wording_not_loaded: 409, wording_is_sample: 409,
    waiver_confirmation_changed: 409, waiver_already_kept: 409, waiver_receipt_changed: 409,
    waiver_source_damaged: 503, waiver_source_ineligible: 422, waiver_payment_unconfirmed: 422,
    waiver_full_payment_required: 422, waiver_layout_invalid: 422, unknown_document: 404, document_integrity_mismatch: 503,
    contract_template_unavailable: 404, contract_template_unverified: 422, rendered_agreement_pdf_required: 422, rendered_agreement_pdf_invalid: 422,
    rendered_agreement_pdf_stale: 409, rendered_agreement_pdf_unverified: 422,
    cost_plus_cap_unsupported: 422, contingency_not_supported_in_template: 422, tax_rate_missing: 422,
    reconciliation_mismatch: 422, sov_reconciliation_mismatch: 422, allowance_reconciliation_mismatch: 422,
    template_pin_invalid: 422, template_digest_mismatch: 422, template_structure_mismatch: 422, template_token_not_found: 422, template_docx_invalid: 422, template_fill_incomplete: 422, template_text_unsupported: 422,
  },
  operations: [...standaloneWaiverOperations, {
    name: 'paper.letterhead', tool: 'paper_letterhead', title: 'Make a letterhead check PDF',
    description: 'Return the sample letterhead and signature as a one-page PDF from the current business profile.',
    access: 'read', revisioned: false, idempotent: true, destructive: false,
    subject: 'Business profile', app: 'Settings → Business → Letterhead: Preview… and PDF', appRoutes: [],
    input: { properties: {}, required: [], additionalProperties: false },
    run({ store }): PaperFile {
      const { business, logo } = paperProfile(store);
      const paper = letterheadCheck(business, logo);
      return renderFile(paper, letterheadFileName, letterheadIdentity(paper));
    },
  }, {
    name: 'paper.estimate', tool: 'paper_estimate', title: 'Read a proposal PDF',
    description: 'Return the kept Condensed proposal PDF for an accepted estimate revision or render a working Condensed proposal PDF from a saved working revision and current Settings. Default unlocked reads and explicit reads of the current unlocked, unaccepted revision include the live dated Schedule; older working revisions omit live Schedule dates, and earlier acceptances without a kept proposal PDF return paper_not_kept. Pass packetDigest to read the exact kept proposal of one acceptance, including a superseded same-revision reacceptance; an unknown or mismatched digest returns paper_not_kept and never falls back to another acceptance or a working render. Add readOnly: true with packetDigest for a read that writes nothing: a proposal still waiting for its publication is read from its verified stage, and the next ordinary read or startup finishes it.',
    access: 'read', revisioned: false, idempotent: true, destructive: false,
    subject: 'job', app: 'Preview → Proposal → Download PDF', appRoutes: [],
    input: {
      properties: {
        jobId: jobIdField,
        revision: { type: 'integer', minimum: 1, description: 'Saved revision to read. Defaults to the accepted revision while locked or the latest saved working revision while unlocked; passing the current unlocked, unaccepted revision matches the default working read. With packetDigest, the selected acceptance must be of this revision.' },
        packetDigest: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Optional accepted estimate packet SHA-256 digest to select the exact kept proposal of one acceptance, including when the same estimate revision was reaccepted with a different packet.' },
        preview: { type: 'boolean', description: 'Include the Condensed proposal layout source and revision metadata for the app preview.' },
        readOnly: { type: 'boolean', description: 'Only with packetDigest: read the exact kept proposal without finishing a pending publication. A proposal still staged is read from its verified stage and nothing is promoted or rewritten. The app uses this for an earlier-acceptance selection.' },
      },
      required: ['jobId'], additionalProperties: false,
    },
    run(context, input): PaperFile & {
      preview?: ProposalPaperDocument;
      revision?: number;
      packetDigest?: string;
      accepted?: boolean;
      currentAcceptance?: boolean;
    } {
      const { preview, packetDigest: requestedDigest, revision: requestedRevision, readOnly } = input as {
        jobId: string;
        revision?: number;
        packetDigest?: string;
        preview?: boolean;
        readOnly?: boolean;
      };
      if (readOnly && requestedDigest === undefined) {
        throw new OperationFailure('invalid_input', 'readOnly needs packetDigest.', { field: 'readOnly' });
      }
      // Verified kept bytes only: finishing promotes already-staged bytes and never renders.
      const readKept = (jobId: string, entry: AcceptedProposalPaperRecord | null, revision: number, details: Record<string, unknown> = {}) => {
        const kept = entry ? finishProposalPaper(drawsStoreFor(context.store), jobId, entry) : null;
        if (!kept) {
          throw new OperationFailure('paper_not_kept', 'This accepted estimate has no kept proposal PDF.', { jobId, revision, ...details });
        }
        const files = paperStore(context.store.directory);
        return { file: files.read(kept.sha256), keptPreview: files.readProposalPreview(kept) };
      };
      if (requestedDigest !== undefined) {
        const jobId = input.jobId as string;
        const job = readJobOrThrow(context.store, jobId);
        const record = drawsStoreFor(context.store).read(jobId);
        if (!record) {
          throw new OperationFailure('estimate_not_accepted', 'Accept the estimate before reading a kept proposal PDF.', { jobId });
        }
        const entry = acceptedPacketByDigest(record.book, jobId, requestedDigest, requestedRevision, 'proposal');
        let keptRead: { file: PaperFile; keptPreview: ProposalPaperDocument };
        if (readOnly) {
          // A read-only selection (the app's earlier-acceptance view): a proposal still staged after an interrupted
          // publication is read from its verified stage and is not promoted, and its Draws flag is not rewritten. The
          // ordinary read and startup keep finishing it.
          if (!entry.proposalPaper && !entry.proposalLayout) {
            throw new OperationFailure('paper_not_kept', 'This accepted estimate has no kept proposal PDF.', {
              jobId, revision: entry.estimateRevision, packetDigest: requestedDigest,
            });
          }
          if (!entry.proposalPaper) {
            throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF reference is missing.', {
              jobId, revision: entry.estimateRevision,
            });
          }
          const stagedOrKept = paperStore(context.store.directory).readProposalStagedOrCanonical(entry.proposalPaper);
          keptRead = { file: stagedOrKept.file, keptPreview: stagedOrKept.preview };
        } else {
          keptRead = readKept(jobId, entry, entry.estimateRevision, { packetDigest: requestedDigest });
        }
        const file = sourced(keptRead.file, acceptedSource(jobId, entry));
        const keptPreview = keptRead.keptPreview;
        if (!preview) return file;
        const lock = estimateLockState(context.store, record, job);
        const latestCurrent = lock.locked && lock.acceptedRevision !== null
          ? readAcceptedEstimatePacket(record.book, lock.acceptedRevision)
          : null;
        return {
          ...file,
          preview: keptPreview,
          revision: entry.estimateRevision,
          packetDigest: entry.packet.digest,
          accepted: true,
          currentAcceptance: lock.locked
            && lock.acceptedRevision === entry.estimateRevision
            && latestCurrent?.packet.digest === entry.packet.digest,
        };
      }
      const resolved = resolvePreviewRead(context, input, { includeExplicitCurrentWorkingDatedSchedule: true });
      if (resolved.frozen || resolved.currentAcceptance || (!resolved.working && resolved.accepted)) {
        const acceptedEntry = resolved.frozen ? resolved.acceptedEntry : null;
        const kept = readKept(resolved.jobId, acceptedEntry, resolved.revision);
        const file = sourced(kept.file, acceptedSource(resolved.jobId, acceptedEntry!));
        const keptPreview = kept.keptPreview;
        return preview
          ? {
              ...file,
              preview: keptPreview,
              revision: resolved.revision,
              accepted: true,
              currentAcceptance: resolved.currentAcceptance,
            }
          : file;
      }
      const { business, logo } = paperProfile(context.store);
      const allowanceWording = resolved.packet.allowances?.length
        ? billingStoreFor(context.store).wording.peek(context.now()).papers[proposalAllowanceDisclosurePaperId]
        : undefined;
      const allowanceDisclosure = proposalAllowanceDisclosureFromWording(allowanceWording);
      const paper = proposalPaper({
        packet: resolved.packet,
        business,
        logo,
        date: context.today(),
        mode: 'working',
        ...(allowanceDisclosure ? { allowanceDisclosure } : {}),
      });
      const file = sourced(
        renderProposalFile(paper, proposalPaperFileName(resolved.jobId, paper.preliminary), proposalPaperIdentity(paper)),
        { kind: 'estimate', status: 'working', jobId: resolved.jobId, revision: resolved.revision },
      );
      return preview
        ? {
            ...file,
            preview: paper,
            revision: resolved.revision,
            accepted: resolved.working ? false : resolved.accepted,
            currentAcceptance: resolved.currentAcceptance,
          }
        : file;
    },
  }, {
    name: 'paper.contract', tool: 'paper_contract', title: 'Read a contract PDF',
    description: 'Return the verified kept contract PDF (contract-composed v1) for an accepted estimate revision, or with preview: true render a non-persisted draft preview identifying missing or sample setup for the current locked acceptance before first keep. Pass packetDigest to read an exact historical acceptance even when the same revision was reaccepted with a different packet. Unkept acceptances return paper_not_kept unless preview: true is requested for the current locked acceptance (or carried_billing_held when carried billing is held); while setup is missing for the current acceptance the refusal names it (details.missing, the form first, then the wording). A DRAFT preview shows a labelled placeholder for the agency page, never the filled original; damaged or mismatched kept files return paper_file_damaged without rebuilding.',
    access: 'read', revisioned: false, idempotent: true, destructive: false,
    subject: 'job', app: 'Preview → Contract → Download PDF', appRoutes: [],
    input: {
      properties: {
        jobId: jobIdField,
        revision: { type: 'integer', minimum: 1, description: 'Accepted estimate revision to read. Defaults to the current locked acceptance while locked; pass an earlier accepted revision to read a historical kept contract.' },
        packetDigest: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Optional accepted estimate packet SHA-256 digest to select an exact historical acceptance, including when the same estimate revision was reaccepted with a different packet.' },
        preview: { type: 'boolean', description: 'Include the composed contract layout source, readiness, and custody metadata. For an unkept current locked acceptance, renders a non-persisted draft preview identifying missing or sample setup.' },
        projectName: { type: 'string', maxLength: 200, description: 'Optional project name for an unkept draft preview only. Ignored once the contract is kept.' },
        additionalOwnerName: { type: 'string', maxLength: 200, description: 'Optional additional owner name for an unkept draft preview only. Ignored once the contract is kept.' },
        includeAdditionalOwner: { type: 'boolean', description: 'Whether to include the optional additional owner line on an unkept draft preview only. Ignored once the contract is kept.' },
        templateId: { type: 'string', pattern: contractTemplateIdPattern.source, description: 'Optional installed original contract template ID for an unkept draft preview. Omit to use the standard composed contract.' },
        templateInputs: { type: 'object', description: 'Optional operator-confirmed explicit_input entries keyed by pin field key (for original-template preview).' },
        cancellationNoticeApplies: { type: 'boolean', description: 'Operator confirmation on whether a statutory cancellation notice applies to this signing (for original-template preview).' },
        proofOptions: { type: 'object', description: 'Optional proof-stage presentation choices: unusedRowMode, zeroAllowanceMode, signingBlankMode.' },
        renderedAgreementPdfBase64: { type: 'string', maxLength: Math.ceil(maxRenderedAgreementPdfBytes / 3) * 4, description: 'Optional base64 US Letter PDF for an unverified working preview only. Must be paired with the current server-owned renderedAgreementBindingDigest.' },
        renderedAgreementBindingDigest: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Server-owned bindingDigest returned for the exact approval revision, template pin, filled DOCX, resolved inputs, and notice/attachment options.' },
      },
      required: ['jobId'], additionalProperties: false,
    },
    run(context, input): PaperFile & {
      preview?: ContractPacketDocument;
      kept?: boolean;
      revision?: number;
      packetDigest?: string;
      proposalSha256?: string;
      keptAt?: string | null;
      projectName?: string;
      accepted?: boolean;
      currentAcceptance?: boolean;
      readiness?: ContractPaperReadiness;
      originalTemplate?: OriginalTemplatePreviewInfo;
    } {
      const {
        jobId, revision: requestedRevision, packetDigest: requestedDigest, preview,
        projectName, additionalOwnerName, includeAdditionalOwner,
        templateId, templateInputs, cancellationNoticeApplies, proofOptions, renderedAgreementPdfBase64, renderedAgreementBindingDigest,
      } = input as {
        jobId: string;
        revision?: number;
        packetDigest?: string;
        preview?: boolean;
        projectName?: string;
        additionalOwnerName?: string;
        includeAdditionalOwner?: boolean;
        templateId?: string;
        templateInputs?: unknown;
        cancellationNoticeApplies?: boolean;
        proofOptions?: unknown;
        renderedAgreementPdfBase64?: string;
        renderedAgreementBindingDigest?: string;
      };
      const job = readJobOrThrow(context.store, jobId);
      const draws = drawsStoreFor(context.store);
      const record = draws.read(jobId);
      if (!record) {
        throw new OperationFailure('estimate_not_accepted', 'Accept the estimate before reading a contract PDF.', { jobId });
      }
      const lock = estimateLockState(context.store, record, job);
      let entry: AcceptedEstimatePacket | null = null;
      let revision: number;
      if (requestedDigest !== undefined) {
        entry = acceptedPacketByDigest(record.book, jobId, requestedDigest, requestedRevision, 'contract');
        revision = entry.estimateRevision;
      } else {
        if (requestedRevision === undefined) {
          if (!lock.locked) {
            if (lock.acceptedRevision === null && lock.history.length === 0) {
              throw new OperationFailure('estimate_not_accepted', 'Accept the estimate before reading a contract PDF.', { jobId });
            }
            throw new OperationFailure(
              'estimate_unlocked',
              'The estimate is unlocked. Pass revision to read a previously kept contract, or accept the estimate first.',
              { jobId },
            );
          }
          if (lock.acceptedRevision === null) {
            throw new OperationFailure('accepted_revision_unavailable', 'The accepted estimate revision is unavailable.', { jobId });
          }
          revision = lock.acceptedRevision;
        } else {
          revision = requestedRevision;
        }
        entry = readAcceptedEstimatePacket(record.book, revision);
      }
      if (!entry) {
        const wasAccepted = lock.history.some((event) => event.kind === 'accepted' && event.estimateRevision === revision);
        if (wasAccepted) {
          if (isBillingHeld(record.book)) {
            throw new OperationFailure('carried_billing_held', messageForCode('carried_billing_held'), { jobId, revision });
          }
          throw new OperationFailure('paper_not_kept', 'This accepted estimate has no kept contract PDF.', { jobId, revision });
        }
        throw new OperationFailure('estimate_not_accepted', `Revision ${revision} of job ${jobId} is not an accepted estimate.`, { jobId, revision });
      }
      const latestCurrent = lock.locked && lock.acceptedRevision !== null
        ? readAcceptedEstimatePacket(record.book, lock.acceptedRevision)
        : null;
      const currentAcceptance = lock.locked
        && lock.acceptedRevision === revision
        && latestCurrent?.packet.digest === entry.packet.digest;

      if (entry.contractPaper !== undefined || entry.contractLayout !== undefined) {
        const verified = verifyKeptContractPaper(context.store.directory, jobId, entry);
        const { preview: keptPreview, proposalPaper } = verified;
        const file = sourced(verified.file, acceptedSource(jobId, entry));
        return preview
          ? {
              ...file,
              preview: keptPreview,
              kept: true,
              revision: entry.estimateRevision,
              packetDigest: entry.packet.digest,
              proposalSha256: proposalPaper.sha256,
              keptAt: entry.contractKeptAt ?? null,
              projectName: entry.contractProjectName ?? keptPreview.subject,
              accepted: true,
              currentAcceptance,
              readiness: keptPreview.readiness,
            }
          : file;
      }

      if (isBillingHeld(record.book)) {
        throw new OperationFailure('carried_billing_held', messageForCode('carried_billing_held'), { jobId, revision });
      }

      if (!preview || !currentAcceptance) {
        // Only the current acceptance can still be kept, so only it has setup to report. Nothing is written here.
        const missing = currentAcceptance ? missingContractSetup(context.store, jobId, entry, context.now()) : [];
        if (missing.length > 0) {
          throw new OperationFailure(
            'paper_not_kept',
            `This accepted estimate has no kept contract PDF. Setup is missing: ${missing.join(' ')}`,
            { jobId, revision, missing },
          );
        }
        throw new OperationFailure('paper_not_kept', 'This accepted estimate has no kept contract PDF.', { jobId, revision });
      }
      if (!entry.proposalPaper && !entry.proposalLayout) {
        throw new OperationFailure('paper_not_kept', 'This accepted estimate has no kept proposal PDF to preview a contract.', {
          jobId,
          revision,
        });
      }
      finishProposalPaper(draws, jobId, entry);
      const parsedInputs = parseTemplateInputs(templateInputs);
      const parsedProof = parseProofOptions(proofOptions);
      const { composed, proposalPaper, originalTemplate, renderedOriginal } = composeAcceptedContract(context.store, jobId, entry, context.now(), {
        ...(projectName !== undefined ? { projectName } : {}),
        ...(additionalOwnerName !== undefined ? { additionalOwnerName } : {}),
        ...(includeAdditionalOwner !== undefined ? { includeAdditionalOwner } : {}),
        ...(templateId !== undefined ? { templateId } : {}),
        ...(parsedInputs !== undefined ? { templateInputs: parsedInputs } : {}),
        ...(cancellationNoticeApplies !== undefined ? { cancellationNoticeApplies } : {}),
        ...(parsedProof !== undefined ? { proofOptions: parsedProof } : {}),
        ...(renderedAgreementPdfBase64 !== undefined ? { renderedAgreementPdfBase64 } : {}),
        ...(renderedAgreementBindingDigest !== undefined ? { renderedAgreementBindingDigest } : {}),
        today: context.today(),
        requireCustomerReady: false,
      });
      const file = sourced(
        renderContractFile(context.store.directory, composed, contractPacketFileName(jobId, true), renderedOriginal),
        { ...acceptedSource(jobId, entry), status: 'working' },
      );
      return {
        ...file,
        preview: composed,
        kept: false,
        revision: entry.estimateRevision,
        packetDigest: entry.packet.digest,
        proposalSha256: proposalPaper.sha256,
        keptAt: null,
        projectName: composed.subject,
        accepted: true,
        currentAcceptance: true,
        readiness: composed.readiness,
        ...(originalTemplate ? { originalTemplate } : {}),
      };
    },
  }, {
    name: 'paper.invoice', tool: 'paper_invoice', title: 'Read an invoice PDF',
    description: 'Return a saved issued invoice PDF (standalone invoice or Draw invoice composite) or a standalone draft preview. Earlier issued invoices and invoices without a kept PDF return paper_not_kept.',
    access: 'read', revisioned: false, idempotent: true, destructive: false,
    subject: 'Invoice', app: 'Invoices → Preview or issued standalone invoice → Download PDF', appRoutes: [],
    input: {
      properties: {
        invoiceId: { type: 'string', pattern: billingIdPattern.source, description: 'Invoice ID from the Billing register.' },
        preview: { type: 'boolean', description: 'Include the layout source for the app preview.' },
      },
      required: ['invoiceId'], additionalProperties: false,
    },
    run({ store }, input): DrawPaperFile {
      const { invoiceId, preview } = input as { invoiceId: string; preview?: boolean };
      const billing = billingStoreFor(store);
      const database = billing.read();
      const invoice = ownValue(database.invoices, invoiceId);
      if (!invoice) throw new OperationFailure('unknown_invoice', 'This invoice could not be found.', { invoiceId });
      if (invoice.issue) {
        const { face, digest } = invoice.issue;
        if (!verifyFace(face, digest)) {
          throw new OperationFailure('invoice_face_mismatch', 'The stored invoice face does not match its digest.', { invoiceId });
        }
        const kept = finishInvoicePaper(billing, invoice);
        if (!kept) throw new OperationFailure('paper_not_kept', 'This issued invoice has no kept PDF.', { invoiceId });
        const reference = invoice.status === 'void' ? invoice.void?.paper : kept;
        if (!reference) throw new OperationFailure('paper_file_damaged', 'The kept void invoice PDF is missing.', { invoiceId });
        const files = paperStore(store.directory);
        const revision = invoiceIssueRevision(database.history, invoice);
        const file = sourced(files.read(reference.sha256), {
          kind: 'invoice', status: invoice.status === 'void' ? 'void' : 'frozen', invoiceId,
          ...(revision !== undefined ? { revision } : {}), digest,
        });
        return preview ? { ...file, preview: files.readPreview(reference) } : file;
      }
      const { draft } = invoice;
      const customer = draft.customerId ? ownValue(database.customers, draft.customerId) : null;
      const job = draft.jobId ? store.readJob(draft.jobId)?.snapshot : null;
      const replaced = invoice.replacesInvoiceId ? ownValue(database.invoices, invoice.replacesInvoiceId) : null;
      const paper = invoicePaper({
        kind: invoice.kind,
        number: null,
        issueDate: null,
        billTo: customer ? { name: customer.name, billingAddress: customer.billingAddress } : null,
        seller: businessLetterhead(database.settings.business),
        job: draft.jobId ? { jobId: draft.jobId, siteLabel: job?.siteLabel ?? '' } : null,
        lines: draft.lines,
        memo: draft.memo,
        ...invoiceTotals(draft),
        replacesNumber: replaced?.number ?? null,
      });
      const file = sourced(
        renderFile(paper, invoicePaperFileName(invoice.number), invoicePaperIdentity(paper), invoiceTextMode(paper)),
        { kind: 'invoice', status: 'working', invoiceId, revision: invoice.revision },
      );
      return preview ? { ...file, preview: paper } : file;
    },
  }, {
    name: 'paper.draw', tool: 'paper_draw', title: 'Read a Draw packet PDF',
    description: 'Render a draft or return the kept PDF of an issued Draw. Supply invoiceId for a particular issue, including a void. Old issues return paper_not_kept; drafts on a book with billing held return carried_billing_held.',
    access: 'read', revisioned: false, idempotent: true, destructive: false,
    subject: 'Draw packet', app: 'Draws → Packet → Download PDF', appRoutes: [],
    input: {
      properties: { jobId: jobIdField, drawId: { type: 'string', pattern: idPattern, description: 'Draw ID from the job’s Draw book.' },
        invoiceId: { type: 'string', pattern: idPattern, description: 'Optional invoice of this Draw, to select a particular issue.' },
        preview: { type: 'boolean', description: 'Include the frozen preview source for a kept PDF.' } },
      required: ['jobId', 'drawId'], additionalProperties: false,
    },
    run({ store, now }, input): DrawPaperFile {
      const { jobId, drawId, invoiceId, preview } = input as { jobId: string; drawId: string; invoiceId?: string; preview?: boolean };
      const record = drawsStoreFor(store).read(jobId);
      if (!record) {
        if (store.readJob(jobId)) throw new OperationFailure('estimate_not_accepted', 'Accept the estimate before making a Draw packet.', { jobId });
        throw new OperationFailure('unknown_job', 'This job could not be found.', { jobId });
      }
      const draw = record.book.draws.find((item) => item.drawId === drawId);
      if (!draw && !invoiceId) throw new OperationFailure('unknown_draw', 'This Draw could not be found.', { jobId, drawId });
      if (invoiceId || draw?.status === 'issued') {
        const invoices = billingStoreFor(store).read().invoices;
        const invoice = ownValue(invoices, invoiceId ?? draw?.issue?.invoiceId ?? '');
        if (invoiceId && (invoice?.source?.jobId !== jobId || invoice?.source?.drawId !== drawId)) {
          throw new OperationFailure('unknown_invoice', 'This invoice does not belong to this Draw.', { jobId, drawId, invoiceId });
        }
        const reference = invoice?.status === 'void' ? invoice.void?.packetPaper : invoiceId ? invoice?.packetPaper : draw?.issue?.paper;
        if (!reference) throw new OperationFailure('paper_not_kept', 'This issued Draw has no kept PDF.', { jobId, drawId });
        const files = paperStore(store.directory);
        // The Draw issue this packet was frozen by: the current issue, or the earlier issue a reopen kept by invoice.
        const selectedInvoiceId = invoiceId ?? draw?.issue?.invoiceId;
        const issueRequestId = draw?.issue && (!invoiceId || draw.issue.invoiceId === invoiceId)
          ? draw.issue.requestId
          : draw?.priorIssues?.find((prior) => prior.invoiceId === selectedInvoiceId)?.requestId;
        const revision = issueRequestId === undefined ? undefined : ownValue(record.journal, issueRequestId)?.revision;
        const digest = (invoice?.issue?.face.packet ?? draw?.issue?.snapshot)?.digest;
        const file = sourced(files.read(reference.sha256), {
          kind: 'draw', status: invoice?.status === 'void' ? 'void' : 'frozen', jobId, drawId,
          ...(selectedInvoiceId ? { invoiceId: selectedInvoiceId } : {}),
          ...(revision !== undefined ? { revision } : {}),
          ...(digest ? { digest } : {}),
        });
        return preview ? { ...file, preview: files.readPreview(reference) } : file;
      }
      if (isBillingHeld(record.book)) {
        const code = 'carried_billing_held';
        throw new OperationFailure(code, messageForCode(code), { jobId, drawId });
      }
      if (!record.book.amountsIncludeTax) {
        const code = 'estimate_tax_inclusive_required';
        throw new OperationFailure(code, messageForCode(code), { jobId, drawId });
      }
      const { business, logo } = paperProfile(store);
      const wordings = billingStoreFor(store).wording.read(now()).papers;
      const wording = wordings['draw.authorization'];
      const orderWording = wordings['change_order.authorization'];
      const packet = buildDraftPacketPreview(record.book, drawId,
        wording && { body: wording.slots.body, sample: wording.sample },
        orderWording && { body: orderWording.slots.body, sample: orderWording.sample });
      const paper = drawPaper(packet, business, logo);
      return sourced(renderFile(paper, drawPaperFileName(packet.drawNumber), drawPaperIdentity(paper)), {
        kind: 'draw', status: 'working', jobId, drawId, revision: record.revision,
      });
    },
  }],
};
