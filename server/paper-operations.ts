import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { jsPDF } from 'jspdf';
import { drawPaper, drawPaperFileName, drawPaperIdentity } from '../src/documents/draw-paper.ts';
import { letterheadCheck, letterheadFileName, letterheadIdentity } from '../src/documents/paper-layouts.ts';
import type { DrawPaperFile, KeptDrawPaper, PaperDescription, PaperFile, PaperIdentity } from '../src/documents/paper.ts';
import { messageForCode } from '../src/draws/model.ts';
import { buildDraftPacketPreview } from '../src/draws/packet.ts';
import { readBusinessLogo } from './billing-logo.ts';
import { billingStoreFor } from './billing-store.ts';
import { idPattern, jobIdField, OperationFailure, type Workflow } from './catalog.ts';
import { drawsStoreFor, ownValue } from './draws-store.ts';
import type { JobStore } from './job-store.ts';
import { paperStore, previewDigest } from './paper-store.ts';

const load = createRequire(import.meta.url);
let font: Uint8Array | undefined;

export function paperProfile(store: JobStore) {
  const { business, logo } = billingStoreFor(store).readProfile();
  return {
    business,
    logo: logo ? { ...logo, bytesBase64: readBusinessLogo(store.directory, logo).bytesBase64 } : undefined,
  };
}

/** Publish and read the file and its preview before a Draw or a void can refer to them. */
export function keepDrawPaper(directory: string, preview: PaperDescription, invoiceId: string, fileName: string, at: string): KeptDrawPaper {
  try {
    const identity = drawPaperIdentity(preview);
    identity.id = createHash('sha256').update(`${invoiceId}:${identity.id}`).digest('hex').slice(0, 32).toUpperCase();
    const rendered = renderFile(preview, fileName, identity);
    const files = paperStore(directory);
    const { sha256 } = files.keep(Buffer.from(rendered.bytesBase64, 'base64'), { fileName, layout: rendered.layout, madeAt: at, preview });
    const reference = { sha256, previewSha256: previewDigest(preview) };
    files.readPreview(reference); // Also reads the PDF and checks its SHA-256 and byte count.
    return reference;
  } catch (error) {
    if (error instanceof OperationFailure && error.code === 'store_busy') {
      throw new OperationFailure(error.code, error.message, { stage: 'keep_draw_paper' });
    }
    const reason = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'paper_write_failed';
    throw new OperationFailure('paper_not_saved', 'The Draw packet PDF could not be saved and verified. Nothing was issued or voided.', { reason });
  }
}

function renderFile(paper: PaperDescription, fileName: string, identity: PaperIdentity): PaperFile {
  try {
    // Keep the catalog synchronous and defer the engine, its image decoders and the font until the first read.
    const engine = load('jspdf') as { jsPDF: typeof jsPDF };
    const renderer = load('../src/documents/render-paper.ts') as typeof import('../src/documents/render-paper.ts');
    font ??= readFileSync(new URL('../src/documents/fonts/AlexBrush-Regular.ttf', import.meta.url));
    const bytes = Buffer.from(renderer.renderPaper(engine.jsPDF, paper, identity, font));
    return {
      fileName, mediaType: 'application/pdf', byteLength: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), bytesBase64: bytes.toString('base64'), layout: paper.layout,
    };
  } catch (error) {
    throw new OperationFailure('paper_render_failed', error instanceof Error ? error.message : 'The PDF could not be made.');
  }
}

export const paperWorkflow: Workflow = {
  name: 'paper',
  refusals: {
    paper_file_damaged: 500, logo_digest_mismatch: 500, paper_render_failed: 500,
    paper_not_kept: 404, unknown_draw: 404, unknown_invoice: 404, estimate_not_accepted: 409, estimate_tax_inclusive_required: 422,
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
