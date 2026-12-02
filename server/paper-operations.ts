import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { jsPDF } from 'jspdf';
import { letterheadCheck, letterheadFileName, letterheadIdentity } from '../src/documents/paper-layouts.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { readBusinessLogo } from './billing-logo.ts';
import { billingStoreFor } from './billing-store.ts';
import { OperationFailure, type Workflow } from './catalog.ts';

const load = createRequire(import.meta.url);
let font: Uint8Array | undefined;

export const paperWorkflow: Workflow = {
  name: 'paper',
  refusals: { paper_file_damaged: 500, logo_digest_mismatch: 500, paper_render_failed: 500 },
  operations: [{
    name: 'paper.letterhead', tool: 'paper_letterhead', title: 'Make a letterhead check PDF',
    description: 'Return the sample letterhead and signature as a one-page PDF from the current business profile.',
    access: 'read', revisioned: false, idempotent: true, destructive: false,
    subject: 'Business profile', app: 'Settings → Business → Letterhead: Preview… and PDF', appRoutes: [],
    input: { properties: {}, required: [], additionalProperties: false },
    run({ store }): PaperFile {
      const { business, logo } = billingStoreFor(store).readProfile();
      const paper = letterheadCheck(business, logo
        ? { ...logo, bytesBase64: readBusinessLogo(store.directory, logo).bytesBase64 }
        : undefined);
      try {
        // Keep the catalog synchronous and defer the engine, its image decoders and the font until the first read.
        const engine = load('jspdf') as { jsPDF: typeof jsPDF };
        const renderer = load('../src/documents/render-paper.ts') as typeof import('../src/documents/render-paper.ts');
        font ??= readFileSync(new URL('../src/documents/fonts/AlexBrush-Regular.ttf', import.meta.url));
        const bytes = Buffer.from(renderer.renderPaper(engine.jsPDF, paper, letterheadIdentity(paper), font));
        return {
          fileName: letterheadFileName, mediaType: 'application/pdf', byteLength: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'), bytesBase64: bytes.toString('base64'), layout: paper.layout,
        };
      } catch (error) {
        throw new OperationFailure('paper_render_failed', error instanceof Error ? error.message : 'The letterhead PDF could not be made.');
      }
    },
  }],
};
