import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { jsPDF } from 'jspdf';
import { drawPaper, drawPaperFileName, drawPaperIdentity } from '../src/documents/draw-paper.ts';
import { letterheadCheck, letterheadFileName, letterheadIdentity } from '../src/documents/paper-layouts.ts';
import type { PaperDescription, PaperFile, PaperIdentity } from '../src/documents/paper.ts';
import { messageForCode } from '../src/draws/model.ts';
import { buildDraftPacketPreview } from '../src/draws/packet.ts';
import { readBusinessLogo } from './billing-logo.ts';
import { billingStoreFor } from './billing-store.ts';
import { idPattern, jobIdField, OperationFailure, type Workflow } from './catalog.ts';
import { drawsStoreFor } from './draws-store.ts';
import type { JobStore } from './job-store.ts';

const load = createRequire(import.meta.url);
let font: Uint8Array | undefined;

function paperProfile(store: JobStore) {
  const { business, logo } = billingStoreFor(store).readProfile();
  return {
    business,
    logo: logo ? { ...logo, bytesBase64: readBusinessLogo(store.directory, logo).bytesBase64 } : undefined,
  };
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
    paper_not_kept: 404, unknown_draw: 404, estimate_not_accepted: 409, estimate_tax_inclusive_required: 422,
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
    name: 'paper.draw', tool: 'paper_draw', title: 'Make a draft Draw packet PDF',
    description: 'Return the payment application and Schedule of Values for a draft Draw. Issued Draws without a kept PDF return paper_not_kept.',
    access: 'read', revisioned: false, idempotent: true, destructive: false,
    subject: 'Draw packet', app: 'Draws → Packet → Download PDF', appRoutes: [],
    input: {
      properties: { jobId: jobIdField, drawId: { type: 'string', pattern: idPattern, description: 'Draw ID from the job’s Draw book.' } },
      required: ['jobId', 'drawId'], additionalProperties: false,
    },
    run({ store, now }, input): PaperFile {
      const { jobId, drawId } = input as { jobId: string; drawId: string };
      const record = drawsStoreFor(store).read(jobId);
      if (!record) {
        if (store.readJob(jobId)) throw new OperationFailure('estimate_not_accepted', 'Accept the estimate before making a Draw packet.', { jobId });
        throw new OperationFailure('unknown_job', 'This job could not be found.', { jobId });
      }
      const draw = record.book.draws.find((item) => item.drawId === drawId);
      if (!draw) throw new OperationFailure('unknown_draw', 'This Draw could not be found.', { jobId, drawId });
      if (draw.status === 'issued') throw new OperationFailure('paper_not_kept', 'This issued Draw has no kept PDF.', { jobId, drawId });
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
