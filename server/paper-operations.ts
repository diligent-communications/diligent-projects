import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { jsPDF } from 'jspdf';
import { invoiceTotals, verifyFace } from '../src/billing/engine.ts';
import { billingIdPattern, businessLetterhead } from '../src/billing/model.ts';
import { drawPaper, drawPaperFileName, drawPaperIdentity } from '../src/documents/draw-paper.ts';
import { invoicePaper, invoicePaperFileName, invoicePaperIdentity, invoiceTextMode } from '../src/documents/invoice-paper.ts';
import { letterheadCheck, letterheadFileName, letterheadIdentity } from '../src/documents/paper-layouts.ts';
import type { DrawPaperFile, KeptDrawPaper, PaperDescription, PaperFile, PaperIdentity } from '../src/documents/paper.ts';
import { paperFallbackFonts, UnsupportedPaperText, type PaperFallbackFont, type PaperTextMode } from '../src/documents/paper-text.ts';
import { messageForCode } from '../src/draws/model.ts';
import { buildDraftPacketPreview } from '../src/draws/packet.ts';
import { readBusinessLogo } from './billing-logo.ts';
import { billingStoreFor, type BillingStore, type StoredInvoice } from './billing-store.ts';
import { idPattern, jobIdField, OperationFailure, type Workflow } from './catalog.ts';
import { drawsStoreFor, ownValue } from './draws-store.ts';
import type { JobStore } from './job-store.ts';
import { paperStore, previewDigest } from './paper-store.ts';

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

/** Publish and read the file and its preview before a Draw or a void can refer to them. */
export function keepDrawPaper(directory: string, preview: PaperDescription, invoiceId: string, fileName: string, at: string): KeptDrawPaper {
  return keepPaper(directory, preview, invoiceId, fileName, at, drawPaperIdentity(preview), 'Draw packet');
}

/** Stage and verify a standalone invoice PDF before the Billing ledger commits its reference. */
export function stageInvoicePaper(
  directory: string,
  preview: PaperDescription,
  invoiceId: string,
  number: string,
  at: string,
  expected?: KeptDrawPaper,
): KeptDrawPaper {
  return keepPaper(directory, preview, invoiceId, invoicePaperFileName(number), at, invoicePaperIdentity(preview), 'invoice', true, expected);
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
    const rendered = renderFile(preview, fileName, identity, invoiceTextMode(preview));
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

/** Complete only papers owned by a committed standalone invoice, reusing canonical or verified staged bytes before rendering. */
export function finishStandaloneInvoicePaper(billing: BillingStore, invoice: StoredInvoice) {
  if (invoice.kind !== 'standalone' || !invoice.issue) return;
  const { issue, invoiceId } = invoice;
  const files = paperStore(billing.directory);
  let reference = issue.paper;
  const { face, issuedAt } = issue;
  function stage(restore: () => PaperDescription, at: string, expected?: KeptDrawPaper) {
    if (!verifyFace(face, issue.digest)) {
      throw new OperationFailure('invoice_face_mismatch', 'The stored invoice face does not match its digest.', { invoiceId });
    }
    try {
      return stageInvoicePaper(billing.directory, restore(), invoiceId, face.number, at, expected);
    } catch (error) {
      if (!(error instanceof OperationFailure) || error.code !== 'paper_not_saved') throw error;
      throw new OperationFailure('paper_not_saved', 'The invoice is recorded. Its PDF could not be finished. Try reading the invoice again.', { invoiceId, ...error.details });
    }
  }
  if ((!reference && issue.invoiceLayout) || issue.paperStaged) {
    if (!reference || !files.hasInvoicePaper(reference)) {
      const staged = stage(() => invoicePaper(face, false, issue.invoiceLayout ?? 1), issuedAt, reference);
      reference ??= billing.attachInvoicePaper(invoiceId, staged);
    }
    files.publishInvoice(reference);
    billing.markInvoicePaperPublished(invoiceId, 'issue', reference.sha256);
  }
  const voided = invoice.void;
  if (reference && voided?.paper && voided.paperStaged) {
    if (!files.hasInvoicePaper(voided.paper)) {
      const original = files.readPreview(reference);
      stage(() => ({ ...original, mark: 'VOID' }), voided.voidedAt, voided.paper);
    }
    files.publishInvoice(voided.paper);
    billing.markInvoicePaperPublished(invoiceId, 'void', voided.paper.sha256);
  }
  return reference;
}

export function catchUpStandalonePapers(billing: BillingStore, onFailure: (invoiceId: string, error: unknown) => void) {
  for (const invoice of Object.values(billing.read().invoices)) {
    try {
      finishStandaloneInvoicePaper(billing, invoice);
    } catch (error) {
      onFailure(invoice.invoiceId, error);
    }
  }
}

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

export const paperWorkflow: Workflow = {
  name: 'paper',
  refusals: {
    paper_file_damaged: 500, logo_digest_mismatch: 500, paper_render_failed: 500, paper_not_saved: 503, invoice_face_mismatch: 503,
    paper_not_kept: 404, unknown_draw: 404, unknown_invoice: 404, estimate_not_accepted: 409, estimate_tax_inclusive_required: 422,
    invoice_text_unsupported: 422,
  },
  operations: [{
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
    name: 'paper.invoice', tool: 'paper_invoice', title: 'Read an invoice PDF',
    description: 'Return a saved standalone invoice PDF or a standalone draft preview. Earlier issued invoices and invoices without a kept PDF return paper_not_kept.',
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
        const kept = invoice.kind === 'standalone' ? finishStandaloneInvoicePaper(billing, invoice) : undefined;
        if (!kept) throw new OperationFailure('paper_not_kept', 'This issued invoice has no kept PDF.', { invoiceId });
        const reference = invoice.status === 'void' ? invoice.void?.paper : kept;
        if (!reference) throw new OperationFailure('paper_file_damaged', 'The kept void invoice PDF is missing.', { invoiceId });
        const files = paperStore(store.directory);
        const file = files.read(reference.sha256);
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
      const file = renderFile(paper, invoicePaperFileName(invoice.number), invoicePaperIdentity(paper), invoiceTextMode(paper));
      return preview ? { ...file, preview: paper } : file;
    },
  }, {
    name: 'paper.draw', tool: 'paper_draw', title: 'Read a Draw packet PDF',
    description: 'Render a draft or return the kept PDF of an issued Draw. Supply invoiceId for a particular issue, including a void. Old issues return paper_not_kept.',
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
        const file = files.read(reference.sha256);
        return preview ? { ...file, preview: files.readPreview(reference) } : file;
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
      return renderFile(paper, drawPaperFileName(packet.drawNumber), drawPaperIdentity(paper));
    },
  }],
};
