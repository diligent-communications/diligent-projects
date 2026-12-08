import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { syntheticContractBusiness } from '../../checks/contract-paper-fixture.ts';
import {
  syntheticExplicitInputs,
  syntheticOriginalContractTemplate,
  syntheticRenderedAgreementPdf,
} from '../../checks/contract-template-fixture.ts';
import { pinSyntheticNoticeForm } from '../../checks/approved-form-fixture.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContractPacketDocument } from '../documents/contract-packet.ts';
import { syntheticContractWording } from '../../checks/contract-paper-fixture.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
let vite: ViteDevServer;

before(async () => {
  vite = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
});

after(async () => {
  await vite?.close();
});

test('ContractPaperPreview renders original-template agreement pages cleanly without retyping original wording', async (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const directory = mkdtempSync(join(tmpdir(), 'projects-orig-ui-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'UI test' } as const;
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => '2026-12-05T16:00:00.000Z', () => '2026-12-05');

  const settings = (call('billing.get_settings') as { result: { revision: number } }).result;
  call('billing.update_settings', { baseRevision: settings.revision, requestId: 'biz', business: syntheticContractBusiness });
  call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'wording',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic notices',
      sample: false,
      papers: {
        'contract.defect_notice': {
          title: syntheticContractWording.defectNotice.title,
          citation: syntheticContractWording.defectNotice.citation,
          body: syntheticContractWording.defectNotice.body,
        },
      },
    },
  });
  call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 });
  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  call('documents.load_contract_template', { templateId: 'synthetic-agreement-v1', pin, docxBase64 });

  const jobId = 'SYN-UI-ORIG';
  call('job.create', { jobId, customerName: 'Synthetic Family', siteLabel: '742 Cedar Lane' });
  let rev = (call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }) as { result: { revision: number } }).result.revision;
  rev = (call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 850 }) as { result: { revision: number } }).result.revision;
  const estimate = (call('estimate.read', { jobId }) as { result: { rows: Array<{ kind: string; lineId?: string }> } }).result;
  for (const [idx, row] of estimate.rows.filter((r) => r.kind === 'line').entries()) {
    rev = (call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q${idx}`, lineId: row.lineId, quantity: 1 }) as { result: { revision: number } }).result.revision;
  }
  const accepted = (call('estimate.accept', { jobId, estimateRevision: rev, requestId: 'accept' }) as { result: { revision: number } }).result;
  const packetDigest = (call('estimate.lock_status', { jobId }) as { result: { packet: { digest: string } } }).result.packet.digest;

  const renderedAgreementBase64 = Buffer.from(syntheticRenderedAgreementPdf()).toString('base64');
  call('contract.keep_paper', {
    jobId, baseRevision: accepted.revision, requestId: 'keep', estimateRevision: rev, packetDigest,
    templateId: 'synthetic-agreement-v1',
    templateInputs: syntheticExplicitInputs({ 'allowance[1].basis': 'None' }),
    cancellationNoticeApplies: false,
    renderedAgreementPdfBase64: renderedAgreementBase64,
  });

  const kept = (call('paper.contract', { jobId, preview: true }) as { result: { preview: ContractPacketDocument } }).result;
  const { ContractPaperPreview } = await vite.ssrLoadModule('/src/documents/ContractPaperPreview.tsx') as typeof import('../documents/ContractPaperPreview.tsx');
  const html = renderToStaticMarkup(createElement(ContractPaperPreview, { paper: kept.preview, logoUrl: null }));

  assert.match(html, /Original agreement page 1 of 9/);
  assert.match(html, /Original agreement page 9 of 9/);
  assert.match(html, /Pretax subtotal/);
  assert.match(html, /Signing blanks preserved/);
  assert.match(html, /Construction defect notice/);
  assert.match(html, /Washington L&amp;I form F625-030-000/);
  assert.doesNotMatch(html, /SYNTHETIC BOLD NOTICE CLAUSE P40/, 'Screen preview never flattens or retypes template prose');
});

test('ContractBar preserves standard UI when no templates are installed and exposes responsive controls when installed', async () => {
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as typeof import('./ContractBar.tsx');
  const baseKeep = {
    kept: false,
    verified: false,
    projectName: '742 Cedar Lane',
    defaultProjectName: '742 Cedar Lane',
    readiness: null,
    previewUpdating: false,
    busy: false,
    canKeep: false,
    retryable: false,
    error: null,
    onProjectNameChange: () => {},
    onProjectNameCommit: () => {},
    onKeep: () => {},
  };

  // No templates installed => zero template UI elements rendered.
  const withoutTemplates = renderToStaticMarkup(createElement(ContractBar, {
    jobId: 'SYN-1', refreshKey: 1, locked: true, acceptedRevision: 1, signingLock: null,
    paper: null, verifiedPaper: null, draft: null, setDraft: () => {},
    contractKeep: { ...baseKeep, template: null },
  }));
  assert.doesNotMatch(withoutTemplates, /data-contract-template-select/);
  assert.doesNotMatch(withoutTemplates, /data-contract-template-controls/);

  // Installed template selected => selector, cancellation notice, attach PDF, and explicit entries disclosure render cleanly.
  const withTemplates = renderToStaticMarkup(createElement(ContractBar, {
    jobId: 'SYN-1', refreshKey: 1, locked: true, acceptedRevision: 1, signingLock: null,
    paper: null, verifiedPaper: null, draft: null, setDraft: () => {},
    contractKeep: {
      ...baseKeep,
      template: {
        templates: [{
          templateId: 'synthetic-agreement-v1',
          title: 'Synthetic Original Construction Agreement',
          templateSha256: 'a'.repeat(64),
          templateByteLength: 4096,
          bodyParagraphs: 60,
          tables: 10,
          places: 95,
          state: 'verified',
        }],
        selectedTemplateId: 'synthetic-agreement-v1',
        onTemplateChange: () => {},
        templateInputs: {},
        onTemplateInputChange: () => {},
        onTemplateInputsCommit: () => {},
        cancellationNoticeApplies: null,
        onCancellationNoticeChange: () => {},
        renderedPdfName: null,
        renderedPdfPageCount: 0,
        onAttachRenderedPdf: () => {},
        onClearRenderedPdf: () => {},
        onDownloadFilledDocx: () => {},
        preview: null,
      },
    },
  }));
  assert.match(withTemplates, /data-contract-template-select/);
  assert.match(withTemplates, /Synthetic Original Construction Agreement/);
  assert.match(withTemplates, /Cancellation notice/);
  assert.match(withTemplates, /Attach rendered PDF/);

  // Desktop & phone responsive rules exist in job.css.
  const css = readFileSync(join(root, 'src/ui/job.css'), 'utf8');
  assert.match(css, /\.contract-template-bar\s*\{/);
  assert.match(css, /\.contract-template-grid\s*\{/);
  assert.match(css, /@media screen and \(max-width: 700px\)[\s\S]*?\.contract-template-row\s*\{\s*display:\s*grid;/);
  assert.match(css, /@media screen and \(max-width: 700px\)[\s\S]*?\.contract-template-grid\s*\{\s*grid-template-columns:\s*1fr;/);
});
