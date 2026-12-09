import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { pinSyntheticNoticeForm } from '../../checks/approved-form-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../../checks/contract-paper-fixture.ts';
import {
  syntheticExplicitInputs,
  syntheticOriginalContractTemplate,
  syntheticRenderedAgreementPdf,
  syntheticZeroAllowanceInputs,
} from '../../checks/contract-template-fixture.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import { contractPacketLayout, type ContractPacketDocument } from '../documents/contract-packet.ts';
import { sha256HexBytes } from '../draws/packet.ts';
import type { LocalRecord } from '../jobs/revision.ts';
import { readContractTemplates, type InstalledContractTemplate } from './contract-transport.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
type HookedElement = ReactElement<Record<string, unknown>>;

let vite: ViteDevServer;
let mounted: ReturnType<typeof hookFrame>;
const wiringHooks = {
  useState: <T>(initial: T | (() => T)) => mounted.state(initial),
  useRef: <T>(initial: T) => mounted.state(() => ({ current: initial }))[0],
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => mounted.effect(effect, deps),
  useLayoutEffect: (effect: () => void | (() => void), deps?: unknown[]) => mounted.effect(effect, deps),
};
const hooksKey = Symbol.for('projects.original-contract-preview.wiring-test');

before(async () => {
  Object.assign(globalThis, { [hooksKey]: wiringHooks });
  const hooks = 'virtual:original-contract-preview-test-hooks';
  vite = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: 'original-contract-preview-wiring',
      enforce: 'pre',
      resolveId(id) { if (id === hooks) return '\0' + hooks; },
      load(id) {
        if (id === '\0' + hooks) {
          return `export const { useState, useRef, useEffect, useLayoutEffect } = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(hooksKey))})];`;
        }
      },
      transform(source, id) {
        if (!id.endsWith('?wiring')) return;
        return source.replace(/import \{ ([^}]+) \} from 'react';/, (_, imports: string) => {
          const replaced = imports.split(', ').filter((name) => name in wiringHooks);
          const kept = imports.split(', ').filter((name) => !replaced.includes(name));
          return `${kept.length ? `import { ${kept.join(', ')} } from 'react';` : ''}
            import { ${replaced.join(', ')} } from '${hooks}';`;
        });
      },
    }],
  });
});

after(async () => {
  delete (globalThis as Record<symbol, unknown>)[hooksKey];
  await vite?.close();
});

function elements(node: ReactNode): HookedElement[] {
  if (!node) return [];
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const element = node as HookedElement;
  return [element, ...elements(element.props.children as ReactNode)];
}

function hookFrame() {
  const slots: unknown[] = [];
  const cleanups = new Map<number, () => void>();
  const pending: Array<() => void> = [];
  let cursor = 0;
  return {
    render<T>(run: () => T) {
      cursor = 0;
      mounted = this;
      return run();
    },
    state<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void] {
      const slot = cursor++;
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const set = (next: T | ((previous: T) => T)) => {
        slots[slot] = typeof next === 'function' ? (next as (previous: T) => T)(slots[slot] as T) : next;
      };
      return [slots[slot] as T, set];
    },
    effect(effect: () => void | (() => void), deps?: unknown[]) {
      const slot = cursor++;
      const previous = slots[slot] as { deps?: unknown[] } | undefined;
      const changed = !previous || !deps || !previous.deps || deps.length !== previous.deps.length
        || deps.some((value, index) => !Object.is(value, previous.deps![index]));
      if (!changed) return;
      slots[slot] = { deps };
      pending.push(() => {
        cleanups.get(slot)?.();
        const cleanup = effect();
        if (cleanup) cleanups.set(slot, cleanup);
        else cleanups.delete(slot);
      });
    },
    flush() {
      for (const run of pending.splice(0)) run();
    },
    unmount() {
      for (const cleanup of cleanups.values()) cleanup();
      cleanups.clear();
    },
  };
}

test('ContractPaperPreview renders unverified working preview clearly without verified or fidelity claims', async (t) => {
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
  call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 });

  const jobId = 'SAMPLE-UI-ORIG';
  call('job.create', { jobId, customerName: 'Alder Creek Sample Household', siteLabel: '118 Maple Court, Sampleburg, WA' });
  let rev = (call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }) as { result: { revision: number } }).result.revision;
  rev = (call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 850 }) as { result: { revision: number } }).result.revision;
  const estimate = (call('estimate.read', { jobId }) as { result: { rows: Array<{ kind: string; lineId?: string }> } }).result;
  for (const [idx, row] of estimate.rows.filter((r) => r.kind === 'line').entries()) {
    rev = (call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q${idx}`, lineId: row.lineId, quantity: 1 }) as { result: { revision: number } }).result.revision;
  }
  call('estimate.accept', { jobId, estimateRevision: rev, requestId: 'accept' });

  const explicitInputs = syntheticZeroAllowanceInputs();
  const initial = (call('paper.contract', {
    jobId, preview: true, templateId: 'sample-remodel-contract-v1', templateInputs: explicitInputs, cancellationNoticeApplies: false,
  }) as { result: { originalTemplate: { bindingDigest: string } } }).result;

  const attached = (call('paper.contract', {
    jobId, preview: true, templateId: 'sample-remodel-contract-v1',
    templateInputs: explicitInputs, cancellationNoticeApplies: false,
    renderedAgreementPdfBase64: Buffer.from(syntheticRenderedAgreementPdf()).toString('base64'),
    renderedAgreementBindingDigest: initial.originalTemplate.bindingDigest,
  }) as { result: { preview: ContractPacketDocument } }).result;

  const { ContractPaperPreview } = await vite.ssrLoadModule('/src/documents/ContractPaperPreview.tsx') as typeof import('../documents/ContractPaperPreview.tsx');
  const html = renderToStaticMarkup(createElement(ContractPaperPreview, { paper: attached.preview, logoUrl: null }));

  assert.match(html, /DRAFT WORKING PREVIEW - NOT FOR KEEP OR SIGNING/);
  assert.match(html, /Unverified working preview PDF \(4 pages/);
  assert.match(html, /Construction defect notice/);
  assert.doesNotMatch(html, /Rendered PDF verified/);
  assert.doesNotMatch(html, /prints verbatim.*preserved/i);
  assert.doesNotMatch(html, /SAMPLE BOLD CLAUSE P4/, 'Screen preview never flattens or retypes template prose');
});

test('ContractBar preserves standard UI without templates, labels unverified preview PDFs honestly, and distinguishes missing/unreadable/read_failed template states', async () => {
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as typeof import('./ContractBar.tsx');
  const baseKeep = {
    kept: false,
    verified: false,
    projectName: '118 Maple Court, Sampleburg, WA',
    defaultProjectName: '118 Maple Court, Sampleburg, WA',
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

  // No templates installed and no read error => zero template UI elements rendered.
  const withoutTemplates = renderToStaticMarkup(createElement(ContractBar, {
    jobId: 'SAMPLE-1', refreshKey: 1, locked: true, acceptedRevision: 1, signingLock: null,
    paper: null, verifiedPaper: null, draft: null, setDraft: () => {},
    contractKeep: { ...baseKeep, template: null },
  }));
  assert.doesNotMatch(withoutTemplates, /data-contract-template-select/);
  assert.doesNotMatch(withoutTemplates, /data-contract-template-controls/);

  const sampleInstalled: InstalledContractTemplate = {
    templateId: 'sample-remodel-contract-v1',
    title: 'Sample Remodel Work Contract',
    templateSha256: 'a'.repeat(64),
    pinDigest: 'b'.repeat(64),
    templateByteLength: 4096,
    bodyParagraphs: 14,
    tables: 5,
    places: 30,
    state: 'verified',
    verificationScope: 'installed_pin',
  };

  const withTemplates = renderToStaticMarkup(createElement(ContractBar, {
    jobId: 'SAMPLE-1', refreshKey: 1, locked: true, acceptedRevision: 1, signingLock: null,
    paper: null, verifiedPaper: null, draft: null, setDraft: () => {},
    contractKeep: {
      ...baseKeep,
      template: {
        templates: [sampleInstalled],
        selectedTemplateId: 'sample-remodel-contract-v1',
        selectionIssue: null,
        templatesReadError: null,
        onTemplateChange: () => {},
        templateInputs: {},
        onTemplateInputChange: () => {},
        onTemplateInputsCommit: () => {},
        cancellationNoticeApplies: null,
        onCancellationNoticeChange: () => {},
        renderedPdfName: 'working-export.pdf',
        renderedPdfPageCount: 4,
        onAttachRenderedPdf: () => {},
        onClearRenderedPdf: () => {},
        onDownloadFilledDocx: () => {},
        preview: null,
      },
    },
  }));
  assert.match(withTemplates, /data-contract-template-select/);
  assert.match(withTemplates, /Sample Remodel Work Contract/);
  assert.match(withTemplates, /Unverified working preview PDF: working-export\.pdf \(4 pages\) — not verified against filled DOCX; cannot be kept or signed\./);
  assert.doesNotMatch(withTemplates, /Rendered PDF verified/);

  // Missing template keeps selection visible and shows explicit missing alert rather than silently falling back to Standard.
  const missingHtml = renderToStaticMarkup(createElement(ContractBar, {
    jobId: 'SAMPLE-1', refreshKey: 1, locked: true, acceptedRevision: 1, signingLock: null,
    paper: null, verifiedPaper: null, draft: null, setDraft: () => {},
    contractKeep: {
      ...baseKeep,
      template: {
        templates: [],
        selectedTemplateId: 'sample-remodel-contract-v1',
        selectionIssue: { kind: 'missing', message: 'Selected template "sample-remodel-contract-v1" is missing from this install.' },
        templatesReadError: null,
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
  assert.match(missingHtml, /data-contract-template-issue="missing"/);
  assert.match(missingHtml, /Standard composed contract/);

  // Desktop & phone responsive rules stay intact in job.css.
  const css = readFileSync(join(root, 'src/ui/job.css'), 'utf8');
  assert.match(css, /\.contract-template-bar\s*\{/);
  assert.match(css, /\.contract-template-grid\s*\{/);
  assert.match(css, /@media screen and \(max-width: 700px\)[\s\S]*?\.contract-template-row\s*\{\s*display:\s*grid;/);
  assert.match(css, /@media screen and \(max-width: 700px\)[\s\S]*?\.contract-template-grid\s*\{\s*grid-template-columns:\s*1fr;/);
});

test('selection resolution, failed template-list reads, stale-attachment identity keys, and same-length PDF digests all fail closed', async () => {
  const {
    resolveTemplateSelection,
    templateAttachmentIdentityKey,
    templatePreviewQueryKey,
  } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx') as typeof import('./PreviewScreen.tsx');

  // 1. readContractTemplates never conflates a failed API read with an empty list.
  const failedFetch = (async () => new Response(JSON.stringify({
    ok: false,
    error: { code: 'server_error', message: 'Templates store unavailable.' },
  }), { status: 503, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  const failedRead = await readContractTemplates(failedFetch);
  assert.equal(failedRead.ok, false);

  // 2. resolveTemplateSelection preserves original-template selection intent and distinguishes missing, unreadable, and read_failed.
  const missingRes = resolveTemplateSelection('sample-remodel-contract-v1', { ok: true, templates: [] });
  assert.equal(missingRes.kind, 'missing');
  const unreadableRes = resolveTemplateSelection('sample-remodel-contract-v1', {
    ok: true,
    templates: [{
      templateId: 'sample-remodel-contract-v1',
      title: 'Sample Remodel Work Contract',
      templateSha256: 'a'.repeat(64),
      pinDigest: 'b'.repeat(64),
      templateByteLength: 4096,
      bodyParagraphs: 14,
      tables: 5,
      places: 30,
      state: 'unreadable',
      verificationScope: 'installed_pin',
      reason: 'pin_unreadable',
    }],
  });
  assert.equal(unreadableRes.kind, 'unreadable');
  const readFailedRes = resolveTemplateSelection('sample-remodel-contract-v1', { ok: false, message: 'API offline' });
  assert.equal(readFailedRes.kind, 'read_failed');
  assert.equal(resolveTemplateSelection('', { ok: true, templates: [] }).kind, 'standard');

  // 3. Changing any identity input changes templateAttachmentIdentityKey so stale PDFs are cleared.
  const baseIdentity = {
    acceptanceKey: 'JOB-1:4:digest-a',
    projectName: '118 Maple Court',
    templateId: 'sample-remodel-contract-v1',
    pinDigest: 'p'.repeat(64),
    templateInputs: { 'client.name': 'Alder Creek' },
    cancellationNoticeApplies: false as boolean | null,
  };
  const key0 = templateAttachmentIdentityKey(baseIdentity);
  assert.notEqual(templateAttachmentIdentityKey({ ...baseIdentity, acceptanceKey: 'JOB-1:5:digest-b' }), key0);
  assert.notEqual(templateAttachmentIdentityKey({ ...baseIdentity, projectName: '119 Maple Court' }), key0);
  assert.notEqual(templateAttachmentIdentityKey({ ...baseIdentity, templateId: 'other-template' }), key0);
  assert.notEqual(templateAttachmentIdentityKey({ ...baseIdentity, pinDigest: 'q'.repeat(64) }), key0);
  assert.notEqual(templateAttachmentIdentityKey({ ...baseIdentity, templateInputs: { 'client.name': 'Different' } }), key0);
  assert.notEqual(templateAttachmentIdentityKey({ ...baseIdentity, cancellationNoticeApplies: true }), key0);

  // 4. Same-length PDF replacement produces a different preview query key (keyed by SHA-256, never byte length!).
  const basePdfA = syntheticRenderedAgreementPdf([{ heading: 'PDF A VERSION 1', lines: ['Line 1111'] }]);
  const basePdfB = syntheticRenderedAgreementPdf([{ heading: 'PDF B VERSION 2', lines: ['Line 2222'] }]);
  const padTo = Math.max(basePdfA.byteLength, basePdfB.byteLength) + 4;
  const padPdf = (bytes: Uint8Array) => {
    const extra = padTo - bytes.byteLength;
    const comment = new TextEncoder().encode(`\n%${'x'.repeat(Math.max(0, extra - 2))}`);
    const out = new Uint8Array(bytes.byteLength + comment.byteLength);
    out.set(bytes, 0);
    out.set(comment, bytes.byteLength);
    return out;
  };
  const pdfA = padPdf(basePdfA);
  const pdfB = padPdf(basePdfB);
  assert.equal(pdfA.byteLength, pdfB.byteLength, 'Test precondition: both PDFs have identical byte length');
  const shaA = sha256HexBytes(pdfA);
  const shaB = sha256HexBytes(pdfB);
  assert.notEqual(shaA, shaB);
  const queryA = templatePreviewQueryKey({
    templateId: 'sample-remodel-contract-v1',
    pinDigest: 'p'.repeat(64),
    templateInputs: { 'client.name': 'Alder Creek' },
    cancellationNoticeApplies: false,
    renderedPdfSha256: shaA,
    renderedPdfBindingDigest: 'b'.repeat(64),
  });
  const queryB = templatePreviewQueryKey({
    templateId: 'sample-remodel-contract-v1',
    pinDigest: 'p'.repeat(64),
    templateInputs: { 'client.name': 'Alder Creek' },
    cancellationNoticeApplies: false,
    renderedPdfSha256: shaB,
    renderedPdfBindingDigest: 'b'.repeat(64),
  });
  assert.notEqual(queryA, queryB, 'Same-length PDF replacement must change preview query key via SHA-256');
});

test('mounted PreviewScreen preserves template selection and typed entries when selected template disappears on refresh, refuses Keep, and requires explicit switch to Standard', async (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const directory = mkdtempSync(join(tmpdir(), 'projects-orig-screen-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Mounted PreviewScreen test' } as const;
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
        'contract.terms': { body: syntheticContractWording.terms.body },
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
  call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 });

  const jobId = 'SAMPLE-SCREEN-JOB';
  call('job.create', { jobId, customerName: 'Alder Creek Sample Household', siteLabel: '118 Maple Court, Sampleburg, WA' });
  let rev = (call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }) as { result: { revision: number } }).result.revision;
  rev = (call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 850 }) as { result: { revision: number } }).result.revision;
  const estimate = (call('estimate.read', { jobId }) as { result: { rows: Array<{ kind: string; lineId?: string }> } }).result;
  for (const [idx, row] of estimate.rows.filter((r) => r.kind === 'line').entries()) {
    rev = (call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q${idx}`, lineId: row.lineId, quantity: 1 }) as { result: { revision: number } }).result.revision;
  }
  call('estimate.accept', { jobId, estimateRevision: rev, requestId: 'accept' });
  const savedJob = store.readJob(jobId)!;
  let record: LocalRecord = {
    snapshot: savedJob.snapshot,
    baseRevision: savedJob.revision,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: true,
    browserSaveError: false,
    writerId: 'synthetic-tab',
  };

  const prevFetch = globalThis.fetch;
  const prevWindow = (globalThis as { window?: unknown }).window;
  const listeners = new Map<string, Set<() => void>>();
  const fakeWindow = {
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) { listeners.get(type)?.delete(fn); },
    setTimeout,
    clearTimeout,
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  const calledOps: Array<{ op: string; input: Record<string, unknown> }> = [];
  const failTemplateReadRef = { fail: false };
  let hosted = false;
  const hostedBytes = syntheticRenderedAgreementPdf([{ heading: 'DRAFT WORKING PREVIEW', lines: ['Synthetic ordinary hosted Contract'] }]);
  const hostedPaper = {
    fileName: 'contract-sample-draft.pdf', mediaType: 'application/pdf', layout: contractPacketLayout,
    bytesBase64: Buffer.from(hostedBytes).toString('base64'), byteLength: hostedBytes.length, sha256: sha256HexBytes(hostedBytes),
  };
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const op = String(url).split('/api/operations/')[1] ?? '';
    const parsed = init?.body ? JSON.parse(String(init.body)) as { input?: Record<string, unknown> } : {};
    const opInput = parsed.input ?? {};
    calledOps.push({ op, input: opInput });
    if (hosted) {
      if (String(url) === '/api/operations') return Response.json({ operations: [{ name: 'paper.contract' }] });
      if (op === 'documents.template_status') return Response.json({ ok: true, result: { previewTemplates: [{
        templateId: 'sample-remodel-contract-v1', version: 1, title: pin.title, pinDigest: 'a'.repeat(64), state: 'verified',
      }] } });
      if (op === 'paper.contract' && opInput.templateId) {
        const estimate = call('paper.estimate', { jobId, revision: opInput.revision, packetDigest: opInput.packetDigest, preview: true });
        assert.ok(estimate.ok);
        return Response.json({ ok: true, result: {
          revision: opInput.revision, packetDigest: opInput.packetDigest, templateId: opInput.templateId,
          templateVersion: opInput.templateVersion, proposalSha256: (estimate.result as { sha256: string }).sha256,
          workingOnly: true, kept: false, keepEligible: false, readiness: { customerReady: false, issues: [] },
          fieldReport: { prefills: [], missingExplicitInputs: [], signingBlanksCount: 0 }, paper: hostedPaper,
        } });
      }
    }
    if (op === 'documents.template_status' && failTemplateReadRef.fail) {
      return new Response(JSON.stringify({
        ok: false,
        error: { code: 'server_error', message: 'Template status temporarily unavailable.' },
      }), { status: 503, headers: { 'content-type': 'application/json' } });
    }
    const answer: OperationAnswer = call(op, opInput);
    return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 422, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as typeof import('./PreviewScreen.tsx');
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as typeof import('./ContractBar.tsx');
  const frame = hookFrame();
  t.after(() => {
    frame.unmount();
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  });

  const refreshSavedCopy = async () => {};
  const isCurrent = (candidate: LocalRecord) => candidate === record;
  const onPin = (next: LocalRecord) => { record = next; };
  const onViewChange = () => {};
  const renderTree = () => frame.render(() => PreviewScreen({
    record,
    unsavedEdit: false,
    loadRefreshSettled: true,
    refreshSavedCopy,
    isCurrent,
    onPin,
    view: 'contract',
    onViewChange,
  }));

  async function settle() {
    let tree: ReactNode = null;
    for (let i = 0; i < 6; i += 1) {
      tree = renderTree();
      frame.flush();
      await setImmediate();
      await setImmediate();
    }
    return tree;
  }

  let tree = await settle();
  const findBar = (node: ReactNode) => elements(node).find((el) => el.type === ContractBar);
  let bar = findBar(tree)!;
  let keep = bar.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.ok(keep.template, 'Installed template selector is present');

  // 1. Select the original template and type a partial draft entry:
  //    incomplete inputs must keep filledDocx=null, bindingDigest=null, and block PDF attach & Keep!
  keep.template.onTemplateChange('sample-remodel-contract-v1');
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.selectedTemplateId, 'sample-remodel-contract-v1');
  assert.equal(keep.canKeep, false, 'Original template preview is never eligible for Keep');
  assert.equal(keep.template!.preview?.filledDocx, null, 'Incomplete inputs must not generate a filled DOCX');
  assert.equal(keep.template!.preview?.bindingDigest, null, 'Incomplete inputs must not mint a bindingDigest');

  keep.template!.onTemplateInputChange('client.name', 'Preserved Typed Client');
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.templateInputs['client.name'], 'Preserved Typed Client');
  assert.equal(keep.template!.preview?.filledDocx, null, 'Partial inputs still refuse DOCX generation');

  // 2. Remove the installed template on the server and trigger a window focus refresh.
  call('documents.remove_contract_template', { templateId: 'sample-remodel-contract-v1' });
  calledOps.length = 0;
  for (const fn of listeners.get('focus') ?? []) fn();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;

  // Selection intent MUST remain on the missing template, Keep MUST stay disabled, typed draft entry MUST be preserved,
  // and PreviewScreen MUST NOT fetch Standard composed contract silently!
  assert.equal(keep.template!.selectedTemplateId, 'sample-remodel-contract-v1');
  assert.equal(keep.template!.selectionIssue?.kind, 'missing');
  assert.equal(keep.canKeep, false);
  assert.equal(keep.template!.templateInputs['client.name'], 'Preserved Typed Client');
  assert.equal(
    calledOps.some((entry) => entry.op === 'paper.contract' && !entry.input.templateId),
    false,
    'Must not silently fall back to Standard composed contract when selected template disappears',
  );

  // 3. Reinstall the template and refresh -> typed entry is still intact!
  call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 });
  for (const fn of listeners.get('focus') ?? []) fn();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.selectionIssue, null);
  assert.equal(keep.template!.templateInputs['client.name'], 'Preserved Typed Client');

  // 3a. Complete all required explicit inputs + cancellationNoticeApplies=false so filledDocx & bindingDigest become ready.
  const completeInputs = syntheticZeroAllowanceInputs({ 'client.name': 'Preserved Typed Client' });
  for (const [key, val] of Object.entries(completeInputs)) {
    keep.template!.onTemplateInputChange(key, val);
  }
  keep.template!.onCancellationNoticeChange(false);
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.ok(keep.template!.preview?.filledDocx, 'Complete inputs produce a filled DOCX');
  assert.match(keep.template!.preview?.bindingDigest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(keep.canKeep, false);

  // 3b. Attach PDF A, then replace with same-length PDF B -> preview refreshes to PDF B's SHA-256!
  const baseA = syntheticRenderedAgreementPdf([{ heading: 'MOUNTED PDF A', lines: ['Alpha 1111'] }]);
  const baseB = syntheticRenderedAgreementPdf([{ heading: 'MOUNTED PDF B', lines: ['Bravo 2222'] }]);
  const targetLen = Math.max(baseA.byteLength, baseB.byteLength) + 4;
  const padSame = (bytes: Uint8Array) => {
    const comment = new TextEncoder().encode(`\n%${'p'.repeat(Math.max(0, targetLen - bytes.byteLength - 2))}`);
    const out = new Uint8Array(bytes.byteLength + comment.byteLength);
    out.set(bytes, 0);
    out.set(comment, bytes.byteLength);
    return out;
  };
  const sameLenA = padSame(baseA);
  const sameLenB = padSame(baseB);
  assert.equal(sameLenA.byteLength, sameLenB.byteLength);
  const fileFromBytes = (name: string, bytes: Uint8Array) => ({
    name,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  }) as unknown as File;

  keep.template!.onAttachRenderedPdf(fileFromBytes('export-a.pdf', sameLenA));
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.renderedPdfName, 'export-a.pdf');
  assert.equal(keep.template!.preview?.renderedPdfSha256, sha256HexBytes(sameLenA));

  keep.template!.onAttachRenderedPdf(fileFromBytes('export-b.pdf', sameLenB));
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.renderedPdfName, 'export-b.pdf');
  assert.equal(keep.template!.preview?.renderedPdfSha256, sha256HexBytes(sameLenB), 'Same-length PDF replacement must refresh preview to new SHA-256');
  assert.equal(keep.canKeep, false);

  // 3c. Editing any explicit input immediately clears the attached preview PDF!
  keep.template!.onTemplateInputChange('client.name', 'Edited After Attach');
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.renderedPdfName, null, 'Editing an input must clear stale PDF attachment');

  // 3d. A failed template-list read fails closed as read_failed (not empty/Standard) and preserves typed draft entries.
  failTemplateReadRef.fail = true;
  for (const fn of listeners.get('focus') ?? []) fn();
  tree = await settle();
  const readFailedKeep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(readFailedKeep.template!.selectedTemplateId, 'sample-remodel-contract-v1');
  assert.equal(readFailedKeep.template!.selectionIssue?.kind, 'read_failed');
  assert.equal(readFailedKeep.canKeep, false);
  assert.equal(readFailedKeep.template!.templateInputs['client.name'], 'Edited After Attach');
  failTemplateReadRef.fail = false;
  for (const fn of listeners.get('focus') ?? []) fn();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;

  // 4. Explicitly switch to Standard composed contract -> Standard preview loads and Keep becomes eligible!
  keep.template!.onTemplateChange('');
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.selectedTemplateId, '');
  assert.equal(keep.canKeep, true, `Explicit switch to Standard composed contract enables Keep (${JSON.stringify({ previewUpdating: keep.previewUpdating, kept: keep.kept, readiness: keep.readiness, error: keep.error, selectionIssue: keep.template!.selectionIssue, lastOps: calledOps.slice(-4).map((x) => ({ op: x.op, templateId: x.input.templateId })) })})`);

  // Model an ordinary connected workspace with the capability explicitly advertised by the test transport.
  // The default hosted catalog is still tested separately with the converter held off.
  const session = await vite.ssrLoadModule('/src/ui/hosted-session.ts') as typeof import('./hosted-session.ts');
  const { HostedContractPdf } = await vite.ssrLoadModule('/src/ui/HostedContractPdf.tsx') as typeof import('./HostedContractPdf.tsx');
  t.after(() => session.resetHostedSessionForTests());
  session.applyHostedSessionProbe({ status: 'open', mode: 'cloudflare_access', email: 'owner@example.invalid', workspaceId: 'fixture-workspace' },
    'https://projects.example.invalid', null);
  hosted = true;
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  keep.template!.onTemplateChange('sample-remodel-contract-v1');
  tree = await settle();
  const inline = elements(tree).find(el => el.type === HostedContractPdf);
  assert.deepEqual(inline?.props.paper, hostedPaper, 'Ordinary Preview passes the verified bytes to the same inline viewer');
  assert.equal((findBar(tree)!.props.contractKeep as import('./ContractBar.tsx').ContractKeepControls).canKeep, false);
});

test('mounted PreviewScreen fails closed on mismatched allowance markup in UI and unblocks DOCX fill once reconciled', async (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const directory = mkdtempSync(join(tmpdir(), 'projects-orig-alw-ui-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Mounted allowance UI test' } as const;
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
        'contract.terms': { body: syntheticContractWording.terms.body },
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
  call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 });

  const jobId = 'SAMPLE-ALW-UI';
  const imp = (call('estimate.import', {
    jobId,
    customerName: 'Alder Creek Sample Household',
    siteLabel: '118 Maple Court, Sampleburg, WA',
    estimate: {
      defaultMarkupBps: 2000,
      taxRateBps: 850,
      categories: [{ categoryId: 'cat-1', code: '100', name: 'Finish Scope' }],
      items: [
        { itemId: 'itm-base', categoryId: 'cat-1', code: '100.1', name: 'Base Scope' },
        { itemId: 'itm-alw', categoryId: 'cat-1', code: '100.2', name: 'Mixed Fixture Allowance', allowance: true },
      ],
      lines: [
        { lineId: 'ln-base', itemId: 'itm-base', name: 'Base work', unit: 'LS', quantityThousandths: 1000, unitCostCents: 200_000, markupBps: null, taxable: true },
        { lineId: 'ln-alw-a', itemId: 'itm-alw', name: 'Part A', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 1000, taxable: true, allowance: true },
        { lineId: 'ln-alw-b', itemId: 'itm-alw', name: 'Part B', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 2000, taxable: true, allowance: true },
      ],
    },
  }) as { result: { revision: number } }).result;
  call('estimate.accept', { jobId, estimateRevision: imp.revision, requestId: 'acc-ui-alw' });

  const savedJob = store.readJob(jobId)!;
  let record: LocalRecord = {
    snapshot: savedJob.snapshot,
    baseRevision: savedJob.revision,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: true,
    browserSaveError: false,
    writerId: 'synthetic-tab',
  };

  const prevFetch = globalThis.fetch;
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  };
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const op = String(url).split('/api/operations/')[1] ?? '';
    const parsed = init?.body ? JSON.parse(String(init.body)) as { input?: Record<string, unknown> } : {};
    const answer: OperationAnswer = call(op, parsed.input ?? {});
    return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 422, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as typeof import('./PreviewScreen.tsx');
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as typeof import('./ContractBar.tsx');
  const frame = hookFrame();
  t.after(() => {
    frame.unmount();
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  });

  const renderTree = () => frame.render(() => PreviewScreen({
    record,
    unsavedEdit: false,
    loadRefreshSettled: true,
    refreshSavedCopy: async () => {},
    isCurrent: (candidate: LocalRecord) => candidate === record,
    onPin: (next: LocalRecord) => { record = next; },
    view: 'contract',
    onViewChange: () => {},
  }));
  async function settle() {
    let tree: ReactNode = null;
    for (let i = 0; i < 6; i += 1) {
      tree = renderTree();
      frame.flush();
      await setImmediate();
      await setImmediate();
    }
    return tree;
  }

  let tree = await settle();
  const findBar = (node: ReactNode) => elements(node).find((el) => el.type === ContractBar);
  let keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  keep.template!.onTemplateChange('sample-remodel-contract-v1');
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;

  // Enter all fields EXCEPT with a mismatched allowance markup (20% instead of reconciling 15%):
  const badInputs = syntheticExplicitInputs({
    'allowances.row1.item': '100.2 Mixed Fixture Allowance',
    'allowances.row1.scope': 'Materials + setting',
    'allowances.row1.markup': '20%',
  });
  for (const [k, v] of Object.entries(badInputs)) keep.template!.onTemplateInputChange(k, v);
  keep.template!.onCancellationNoticeChange(false);
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;

  assert.equal(keep.template!.preview?.filledDocx, null, 'Mismatched markup must block filled DOCX generation in UI');
  assert.equal(keep.template!.preview?.bindingDigest, null, 'Mismatched markup must block bindingDigest & PDF attachment in UI');
  assert.equal(keep.canKeep, false);
  assert.ok(keep.readiness?.issues.some((issue) => /reconciles to \$2,400\.00, not included pretax allowance \(\$2,300\.00\)/.test(issue)));

  // Correct the agreed markup to 15% ($2,000 * 1.15 === $2,300) -> filledDocx & bindingDigest appear, while Keep stays disabled!
  keep.template!.onTemplateInputChange('allowances.row1.markup', '15%');
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;

  assert.ok(keep.template!.preview?.filledDocx, 'Reconciled markup generates filled DOCX');
  assert.match(keep.template!.preview?.bindingDigest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(keep.canKeep, false, 'Original template working preview never enables Keep');
});

test('mounted PreviewScreen preserves template selection and typed draft across Settings navigation, reload, external re-acceptance, and template replacement without leaking across jobs or sessions', async (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const directory = mkdtempSync(join(tmpdir(), 'projects-orig-f1-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Mounted F1 persistence test' } as const;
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
        'contract.terms': { body: syntheticContractWording.terms.body },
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
  call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 });

  function makeAcceptedJob(jobId: string, customerName: string, siteLabel: string) {
    call('estimate.import', {
      jobId,
      customerName,
      siteLabel,
      estimate: {
        defaultMarkupBps: 2000,
        taxRateBps: 850,
        categories: [{ categoryId: 'cat-1', code: '100', name: 'General Scope' }],
        items: [{ itemId: 'itm-1', categoryId: 'cat-1', code: '100.1', name: 'Base Scope' }],
        lines: [{ lineId: 'ln-1', itemId: 'itm-1', name: 'Base work', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: null, taxable: true }],
      },
    });
    call('estimate.accept', { jobId, estimateRevision: 1, requestId: `acc-${jobId}-1` });
    const saved = store.readJob(jobId)!;
    const record: LocalRecord = {
      snapshot: saved.snapshot,
      baseRevision: saved.revision,
      pending: null,
      conflict: null,
      tabNotice: null,
      saveState: 'synced',
      documentSync: {},
      documentLocal: {},
      pinnedPreview: null,
      localRevision: 1,
      stored: true,
      browserSaveError: false,
      writerId: 'synthetic-tab',
    };
    return record;
  }

  const jobA = 'JOB-F1-TEMPLATE';
  const jobB = 'JOB-F1-STANDARD';
  let recordA = makeAcceptedJob(jobA, 'Alder Creek Sample Household', '118 Maple Court, Sampleburg, WA');
  let recordB = makeAcceptedJob(jobB, 'Birch Lane Standard Household', '224 Birch Lane, Sampleburg, WA');

  function makeMemoryStorage() {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
      removeItem: (key: string) => { map.delete(key); },
    };
  }

  const sessionA = makeMemoryStorage();
  const prevFetch = globalThis.fetch;
  const prevWindow = (globalThis as { window?: unknown }).window;
  const listeners = new Map<string, Set<() => void>>();
  const fakeWindow = {
    sessionStorage: sessionA,
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) { listeners.get(type)?.delete(fn); },
    setTimeout,
    clearTimeout,
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  const calledOps: Array<{ op: string; input: Record<string, unknown> }> = [];
  let forceServerValidationError: { code: string; message: string } | null = null;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const op = String(url).split('/api/operations/')[1] ?? '';
    const parsed = init?.body ? JSON.parse(String(init.body)) as { input?: Record<string, unknown> } : {};
    const opInput = parsed.input ?? {};
    calledOps.push({ op, input: opInput });
    if (op === 'paper.contract' && forceServerValidationError) {
      return new Response(JSON.stringify({
        ok: false,
        operation: op,
        error: forceServerValidationError,
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    const answer: OperationAnswer = call(op, opInput);
    return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 422, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as typeof import('./PreviewScreen.tsx');
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as typeof import('./ContractBar.tsx');
  let activeFrame = hookFrame();
  t.after(() => {
    activeFrame.unmount();
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  });

  let activeRecord = recordA;
  const refreshSavedCopy = async () => {};
  const onViewChange = () => {};
  const isCurrent = (candidate: LocalRecord) => candidate === activeRecord;
  const onPin = (next: LocalRecord) => {
    activeRecord = next;
    if (next.snapshot.jobId === jobA) recordA = next;
    else recordB = next;
  };
  const findBar = (node: ReactNode) => elements(node).find((el) => el.type === ContractBar);
  async function settle() {
    let tree: ReactNode = null;
    for (let i = 0; i < 6; i += 1) {
      tree = activeFrame.render(() => PreviewScreen({
        record: activeRecord,
        unsavedEdit: false,
        loadRefreshSettled: true,
        refreshSavedCopy,
        isCurrent,
        onPin,
        view: 'contract',
        onViewChange,
      }));
      activeFrame.flush();
      await setImmediate();
      await setImmediate();
    }
    return tree;
  }

  // 1. Select template on Job A, complete entries, attach working preview PDF on revision 1.
  let tree = await settle();
  let keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  keep.template!.onTemplateChange('sample-remodel-contract-v1');
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  const completeInputs = syntheticZeroAllowanceInputs({ 'client.name': 'Private Draft Client A' });
  for (const [k, v] of Object.entries(completeInputs)) keep.template!.onTemplateInputChange(k, v);
  keep.onProjectNameChange('Maple Court Remodel Draft');
  keep.template!.onCancellationNoticeChange(false);
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  keep.onProjectNameCommit();
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.ok(keep.template!.preview?.filledDocx);
  assert.equal(keep.canKeep, false);

  const pdfBytes = syntheticRenderedAgreementPdf([{ heading: 'REV 1 WORKING PDF', lines: ['Sample'] }]);
  keep.template!.onAttachRenderedPdf({
    name: 'rev1-preview.pdf',
    arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
  } as unknown as File);
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(
    keep.template!.renderedPdfName,
    'rev1-preview.pdf',
    `Attach failed: ${JSON.stringify({ bindingDigest: keep.template!.preview?.bindingDigest, renderedSha: keep.template!.preview?.renderedPdfSha256, error: keep.error, previewUpdating: keep.previewUpdating, lastOps: calledOps.slice(-3).map((x) => ({ op: x.op, hasPdf: Boolean(x.input.renderedAgreementPdfBase64), projectName: x.input.projectName })) })}`,
  );
  assert.equal(keep.canKeep, false);

  // Verify raw PDF base64 bytes are never stored in sessionStorage.
  for (const storedValue of sessionA.map.values()) {
    assert.equal(storedValue.includes('JVBERi0'), false, 'Raw PDF bytes must not be persisted to sessionStorage');
  }

  // 2. Simulate visiting Settings then pressing Back (unmount + remount PreviewScreen with same sessionStorage).
  calledOps.length = 0;
  activeFrame.unmount();
  activeFrame = hookFrame();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.selectedTemplateId, 'sample-remodel-contract-v1', 'Settings->Back must preserve selected template');
  assert.equal(keep.template!.templateInputs['client.name'], 'Private Draft Client A', 'Settings->Back must preserve typed entries');
  assert.equal(keep.projectName, 'Maple Court Remodel Draft', 'Settings->Back must preserve edited project name');
  assert.equal(keep.template!.cancellationNoticeApplies, false, 'Settings->Back must preserve cancellation choice');
  assert.equal(keep.canKeep, false, 'Settings->Back must not silently enable Standard Keep');
  assert.equal(keep.template!.renderedPdfName, null, 'Temporary PDF bytes are not reused after unmount/reload');
  assert.equal(keep.template!.draftReview?.kind, 'temporary_pdf_cleared');
  assert.equal(
    calledOps.some((entry) => entry.op === 'paper.contract' && !entry.input.templateId),
    false,
    'Must not silently fetch Standard contract on Settings->Back restore',
  );

  // 3. Re-attach working PDF, then externally unlock + edit + re-accept Job A (revision 1 -> revision 2) and trigger focus!
  keep.template!.onAttachRenderedPdf({
    name: 'rev1-again.pdf',
    arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
  } as unknown as File);
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.renderedPdfName, 'rev1-again.pdf');

  // External unlock -> quantity change -> re-accept at revision 2.
  const lock1 = (call('estimate.lock_status', { jobId: jobA }) as { result: { drawRevision: number } }).result;
  call('estimate.unlock', { jobId: jobA, baseRevision: lock1.drawRevision, requestId: 'unlock-1', reason: 'Update scope' });
  const qRev = (call('estimate.set_quantity', { jobId: jobA, baseRevision: 1, requestId: 'qty-2', lineId: 'ln-1', quantity: 2 }) as { result: { revision: number } }).result.revision;
  call('estimate.accept', { jobId: jobA, estimateRevision: qRev, requestId: 'acc-2' });
  const savedAfter = store.readJob(jobA)!;
  recordA = { ...recordA, snapshot: savedAfter.snapshot, baseRevision: savedAfter.revision };
  activeRecord = recordA;

  calledOps.length = 0;
  for (const fn of listeners.get('focus') ?? []) fn();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;

  // F1 core check: re-acceptance MUST keep original template selected, preserve typed entries, clear stale PDF, show review notice, and NOT enable Standard Keep!
  assert.equal(keep.template!.selectedTemplateId, 'sample-remodel-contract-v1', 'Re-acceptance must not fall back to Standard');
  assert.equal(keep.template!.templateInputs['client.name'], 'Private Draft Client A', 'Re-acceptance must preserve typed entries');
  assert.equal(keep.template!.renderedPdfName, null, 'Re-acceptance must invalidate stale attached PDF');
  assert.equal(keep.canKeep, false, 'Re-acceptance must not enable Standard Keep');
  assert.equal(keep.template!.draftReview?.kind, 'acceptance_changed');
  assert.match(keep.template!.draftReview?.message ?? '', /revision 1 to revision 2/i);
  assert.equal(
    calledOps.some((entry) => entry.op === 'paper.contract' && !entry.input.templateId),
    false,
    'Re-acceptance must not silently fetch Standard composed contract',
  );
  assert.equal(
    calledOps.some((entry) => entry.op === 'paper.contract' && Boolean(entry.input.renderedAgreementPdfBase64)),
    false,
    'Re-acceptance must not resend stale PDF bytes to server',
  );

  // Verify ContractBar renders the acceptance_changed review banner and disables preview PDF attachment until reviewed.
  const reviewBarHtml = renderToStaticMarkup(createElement(ContractBar, {
    jobId: jobA,
    refreshKey: 1,
    locked: true,
    acceptedRevision: 2,
    signingLock: null,
    paper: null,
    verifiedPaper: null,
    draft: null,
    setDraft: () => {},
    contractKeep: keep,
  }));
  assert.match(reviewBarHtml, /data-contract-template-review="acceptance_changed"/);
  assert.match(reviewBarHtml, /Mark reviewed/);

  // 4. Reload after re-acceptance STILL keeps selection, typed entries, review notice, and Keep disabled.
  activeFrame.unmount();
  activeFrame = hookFrame();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.selectedTemplateId, 'sample-remodel-contract-v1');
  assert.equal(keep.template!.templateInputs['client.name'], 'Private Draft Client A');
  assert.equal(keep.template!.draftReview?.kind, 'acceptance_changed');
  assert.equal(keep.canKeep, false);

  // Attempting to attach a working PDF before acknowledging review is refused client-side (no stale reuse).
  keep.template!.onAttachRenderedPdf({
    name: 'unreviewed.pdf',
    arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
  } as unknown as File);
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.renderedPdfName, null, 'Must not attach working PDF while acceptance_changed review is unacknowledged');

  // Acknowledging review clears the acceptance_changed notice while keeping template selected & Keep disabled.
  keep.template!.onAcknowledgeDraftReview!();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.draftReview, null);
  assert.equal(keep.canKeep, false);

  // 5. Replacing the installed template under the same ID (new pinDigest) invalidates binding/PDF and flags template_changed review!
  const updatedPin = { ...pin, title: 'Sample Remodel Work Contract v2' };
  call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin: updatedPin, docxBase64 });
  for (const fn of listeners.get('focus') ?? []) fn();
  tree = await settle();
  const keepAfterReplace = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keepAfterReplace.template!.selectedTemplateId, 'sample-remodel-contract-v1');
  assert.equal(keepAfterReplace.template!.templateInputs['client.name'], 'Private Draft Client A');
  assert.equal(keepAfterReplace.template!.draftReview?.kind, 'template_changed');
  assert.equal(keepAfterReplace.canKeep, false);

  // Explicit switch to Standard enables Keep on Job A only after operator chooses Standard; switching back preserves entries.
  keepAfterReplace.template!.onTemplateChange('');
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.selectedTemplateId, '');
  assert.equal(keep.canKeep, true, `Explicit switch to Standard enables Standard Keep (${JSON.stringify({ previewUpdating: keep.previewUpdating, kept: keep.kept, readiness: keep.readiness, error: keep.error, validationSummaryError: keep.template!.validationSummaryError, lastOps: calledOps.slice(-4) })})`);
  keep.template!.onTemplateChange('sample-remodel-contract-v1');
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.templateInputs['client.name'], 'Private Draft Client A');
  assert.equal(keep.canKeep, false);

  // 6. Cross-job isolation: opening Job B in the same session sees ZERO private draft data from Job A and remains Standard-keepable!
  activeRecord = recordB;
  calledOps.length = 0;
  tree = await settle();
  const keepB = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keepB.template!.selectedTemplateId, '', 'Ordinary Standard job must not inherit another job template selection');
  assert.deepEqual(keepB.template!.templateInputs, {}, 'Private typed inputs must not leak across jobs');
  assert.equal(keepB.canKeep, true, 'Ordinary Standard-only job remains keepable');

  // Keeping Job B as a Standard contract leaves the kept contract unaffected by any template drafts!
  keepB.onKeep();
  tree = await settle();
  const keptBarB = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keptBarB.kept, true, 'Ordinary Standard job keeps normally');
  assert.equal(keptBarB.verified, true);

  // 7. Cross-session isolation: opening Job A in a brand-new browser session (fresh empty sessionStorage) leaks ZERO private draft data!
  fakeWindow.sessionStorage = makeMemoryStorage();
  activeRecord = recordA;
  activeFrame.unmount();
  activeFrame = hookFrame();
  tree = await settle();
  const keepNewSession = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keepNewSession.template!.selectedTemplateId, '', 'New browser session must not leak prior session draft');
  assert.deepEqual(keepNewSession.template!.templateInputs, {}, 'New browser session must not leak prior typed inputs');
});

test('F4 & F5 UI: recovers stored 4,001-char, over-10,000-char, and invalid fields without Standard Keep fallback or stale PDF, keeps entries editable without repeat validation loops, and surfaces editable XML 1.0 errors', async (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const directory = mkdtempSync(join(tmpdir(), 'projects-orig-f4f5-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Mounted F4/F5 test' } as const;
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
        'contract.terms': { body: syntheticContractWording.terms.body },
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
  const loadedTemplate = (call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }) as {
    result: { template: { pinDigest: string } };
  }).result;

  const jobId = 'JOB-F4-RECOVERY';
  const stdJobId = 'JOB-F4-STANDARD-CONTROL';
  function makeJob(id: string, customerName: string, siteLabel: string) {
    call('estimate.import', {
      jobId: id,
      customerName,
      siteLabel,
      estimate: {
        defaultMarkupBps: 2000,
        taxRateBps: 850,
        categories: [{ categoryId: 'cat-1', code: '100', name: 'General Scope' }],
        items: [{ itemId: 'itm-1', categoryId: 'cat-1', code: '100.1', name: 'Base Scope' }],
        lines: [{ lineId: 'ln-1', itemId: 'itm-1', name: 'Base work', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: null, taxable: true }],
      },
    });
    call('estimate.accept', { jobId: id, estimateRevision: 1, requestId: `acc-${id}` });
    const saved = store.readJob(id)!;
    const lock = (call('estimate.lock_status', { jobId: id }) as { result: { packet: { digest: string } } }).result;
    const rec: LocalRecord = {
      snapshot: saved.snapshot,
      baseRevision: saved.revision,
      pending: null,
      conflict: null,
      tabNotice: null,
      saveState: 'synced',
      documentSync: {},
      documentLocal: {},
      pinnedPreview: null,
      localRevision: 1,
      stored: true,
      browserSaveError: false,
      writerId: 'synthetic-tab',
    };
    return { rec, digest: lock.packet.digest };
  }

  const primary = makeJob(jobId, 'Alder Creek Sample Household', '118 Maple Court, Sampleburg, WA');
  const stdControl = makeJob(stdJobId, 'Cedar Lane Control Household', '330 Cedar Lane, Sampleburg, WA');

  const sessionMap = new Map<string, string>();
  const sessionStore = {
    getItem: (key: string) => sessionMap.get(key) ?? null,
    setItem: (key: string, value: string) => { sessionMap.set(key, value); },
    removeItem: (key: string) => { sessionMap.delete(key); },
  };
  const listeners = new Map<string, Set<() => void>>();
  const prevFetch = globalThis.fetch;
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    sessionStorage: sessionStore,
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) { listeners.get(type)?.delete(fn); },
    setTimeout,
    clearTimeout,
  };
  const calledOps: Array<{ op: string; input: Record<string, unknown> }> = [];
  let forceServerValidationError: { code: string; message: string } | null = null;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const op = String(url).split('/api/operations/')[1] ?? '';
    const parsed = init?.body ? JSON.parse(String(init.body)) as { input?: Record<string, unknown> } : {};
    const opInput = parsed.input ?? {};
    calledOps.push({ op, input: opInput });
    if (op === 'paper.contract' && forceServerValidationError) {
      return new Response(JSON.stringify({
        ok: false,
        operation: op,
        error: forceServerValidationError,
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    const answer: OperationAnswer = call(op, opInput);
    return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 422, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as typeof import('./PreviewScreen.tsx');
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as typeof import('./ContractBar.tsx');
  let activeFrame = hookFrame();
  t.after(() => {
    activeFrame.unmount();
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  });

  let activeRecord = primary.rec;
  const refreshSavedCopy = async () => {};
  const onViewChange = () => {};
  const isCurrent = (candidate: LocalRecord) => candidate === activeRecord;
  const onPin = (next: LocalRecord) => { activeRecord = next; };
  const findBar = (node: ReactNode) => elements(node).find((el) => el.type === ContractBar);
  async function settle() {
    let tree: ReactNode = null;
    for (let i = 0; i < 6; i += 1) {
      tree = activeFrame.render(() => PreviewScreen({
        record: activeRecord,
        unsavedEdit: false,
        loadRefreshSettled: true,
        refreshSavedCopy,
        isCurrent,
        onPin,
        view: 'contract',
        onViewChange,
      }));
      activeFrame.flush();
      await setImmediate();
      await setImmediate();
    }
    return tree;
  }

  function renderBarHtml(keep: NonNullable<import('./ContractBar.tsx').ContractKeepControls>, targetJobId = jobId) {
    return renderToStaticMarkup(createElement(ContractBar, {
      jobId: targetJobId,
      refreshKey: 1,
      locked: true,
      acceptedRevision: 1,
      signingLock: null,
      paper: null,
      verifiedPaper: null,
      draft: null,
      setDraft: () => {},
      contractKeep: keep,
    }));
  }

  const baseInputs = syntheticZeroAllowanceInputs({ 'client.name': 'Saved Draft Client F4' });

  // --- 1. Pre-existing stored draft with OVER-10,000 field (12,500 chars) + non-string corrupt field + hadAttachedPdf=true ---
  sessionMap.set(`projects.contract-template-draft.v1:${jobId}`, JSON.stringify({
    version: 1,
    record: {
      jobId,
      selectedTemplateId: 'sample-remodel-contract-v1',
      templates: {
        'sample-remodel-contract-v1': {
          templateId: 'sample-remodel-contract-v1',
          acceptanceKey: `${jobId}:1:${primary.digest}`,
          estimateRevision: 1,
          packetDigest: primary.digest,
          pinDigest: loadedTemplate.template.pinDigest,
          projectName: 'Maple Remodel Over10K',
          templateInputs: {
            ...baseInputs,
            'scope.summary': 'L'.repeat(12_500),
            'corrupt.nonstring': 12345,
          },
          cancellationNoticeApplies: false,
          hadAttachedPdf: true,
          lastAttachedPdfName: 'stale-before-reload.pdf',
        },
      },
    },
  }));

  calledOps.length = 0;
  let tree = await settle();
  let keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.selectedTemplateId, 'sample-remodel-contract-v1', 'Over-10,000 stored field must NOT drop template selection or fall back to Standard');
  assert.equal(keep.canKeep, false, 'Over-10,000 recovery must NEVER expose Standard Keep');
  assert.equal(keep.template!.renderedPdfName, null, 'Stale PDF must NOT be restored on recovery reload');
  assert.equal(keep.projectName, 'Maple Remodel Over10K', 'Unrelated projectName must be preserved');
  assert.equal(keep.template!.templateInputs['client.name'], 'Saved Draft Client F4', 'Unrelated fields must be preserved');
  assert.ok((keep.template!.templateInputs['scope.summary']?.length ?? 0) > 4000, 'Recovered oversized field remains >4,000 so it cannot silently pass as valid');
  assert.equal(keep.template!.preview?.filledDocx ?? null, null, 'No filled DOCX while field exceeds 4,000 chars');
  assert.equal(keep.template!.preview?.bindingDigest ?? null, null, 'No bindingDigest while field exceeds 4,000 chars');
  assert.equal(
    calledOps.some((entry) => entry.op === 'paper.contract' && !entry.input.templateId),
    false,
    'Must not fetch Standard composed contract after over-10,000 recovery',
  );
  assert.equal(
    calledOps.some((entry) => entry.op === 'paper.contract' && Boolean(entry.input.templateInputs)),
    false,
    'Must not send known-invalid >4,000 templateInputs to server',
  );
  // Rendered ContractBar MUST keep the entry fields visible and editable with a clear limit message.
  const over10kHtml = renderBarHtml(keep);
  assert.match(over10kHtml, /data-contract-template-inputs/, 'Entry inputs panel must remain rendered and editable');
  assert.match(over10kHtml, /4,000/, 'Clear 4,000-character limit message must be shown');
  assert.doesNotMatch(over10kHtml, /Download filled DOCX/, 'Download filled DOCX must not be offered while over limit');

  // --- 2. 4,001-character state: survives reload, survives Standard->back, stops repeat validation loops, unblocks on shorten ---
  keep.template!.onTemplateInputChange('scope.summary', 'S'.repeat(4001));
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.templateInputs['scope.summary']?.length, 4001, '4,001-char raw text preserved for correction');
  assert.equal(keep.canKeep, false);
  assert.equal(keep.template!.preview?.filledDocx ?? null, null);
  const html4001 = renderBarHtml(keep);
  assert.match(html4001, /data-contract-template-inputs/, 'Entries stay editable at 4,001 chars');
  assert.match(html4001, /4,001/, 'Error communicates current length vs 4,000 limit');

  // Reload with 4,001-char draft saved in sessionStorage.
  calledOps.length = 0;
  activeFrame.unmount();
  activeFrame = hookFrame();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.selectedTemplateId, 'sample-remodel-contract-v1');
  assert.equal(keep.template!.templateInputs['scope.summary']?.length, 4001);
  assert.equal(keep.template!.templateInputs['client.name'], 'Saved Draft Client F4');
  assert.equal(keep.canKeep, false);
  assert.match(renderBarHtml(keep), /data-contract-template-inputs/, 'Entries stay editable after reload with 4,001 chars');

  // Refocusing does NOT repeat-send invalid templateInputs to paper.contract.
  const paperCallsBeforeFocus = calledOps.filter((entry) => entry.op === 'paper.contract').length;
  for (const fn of listeners.get('focus') ?? []) fn();
  tree = await settle();
  const paperCallsAfterFocus = calledOps.filter((entry) => entry.op === 'paper.contract').length;
  assert.equal(paperCallsAfterFocus, paperCallsBeforeFocus, 'Focus must not trigger repeat validation loops on invalid entries');

  // Switch explicitly to Standard and back -> 4,001-char entry and other entries stay editable, no trap.
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  keep.template!.onTemplateChange('');
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.selectedTemplateId, '');
  assert.equal(keep.canKeep, true, 'Explicit switch to Standard enables Standard Keep');
  keep.template!.onTemplateChange('sample-remodel-contract-v1');
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.templateInputs['scope.summary']?.length, 4001);
  assert.equal(keep.canKeep, false);
  assert.match(renderBarHtml(keep), /data-contract-template-inputs/, 'Entries stay editable after switching to Standard and back');

  // --- 2b. Live paste of >10,000 chars preserves full raw text in memory while keeping sessionStorage bounded, and survives reload ---
  keep.template!.onTemplateInputChange('scope.summary', 'P'.repeat(12_345));
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.templateInputs['scope.summary']?.length, 12_345, 'Live input preserves full pasted raw text for correction');
  const rawStored = sessionMap.get(`projects.contract-template-draft.v1:${jobId}`) ?? '';
  const parsedStored = JSON.parse(rawStored) as { record: { templates: Record<string, { templateInputs: Record<string, string> }> } };
  assert.equal(parsedStored.record.templates['sample-remodel-contract-v1']!.templateInputs['scope.summary']!.length, 10_000, 'Persisted sessionStorage value stays bounded at 10,000 chars');
  activeFrame.unmount();
  activeFrame = hookFrame();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.selectedTemplateId, 'sample-remodel-contract-v1', 'Reload after live >10,000 paste keeps template selected');
  assert.equal(keep.canKeep, false, 'Reload after live >10,000 paste never falls back to Standard Keep');
  assert.equal(keep.template!.templateInputs['scope.summary']?.length, 10_000, 'Bounded value remains >4,000 and editable after reload');
  assert.match(renderBarHtml(keep), /data-contract-template-inputs/, 'Entries stay editable after reload of live >10,000 paste');

  // --- 3. F5 in UI: vertical tab (U+000B) in Scope reference preserves raw text, blocks DOCX, stays editable, recovers once fixed ---
  keep.template!.onTemplateInputChange('scope.summary', 'Scope line 1\u000bScope line 2');
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.templateInputs['scope.summary'], 'Scope line 1\u000bScope line 2', 'Raw pasted text must not be silently stripped');
  assert.equal(keep.template!.preview?.filledDocx ?? null, null, 'XML-invalid character must block filled DOCX');
  assert.equal(keep.canKeep, false);
  const xmlErrHtml = renderBarHtml(keep);
  assert.match(xmlErrHtml, /data-contract-template-inputs/, 'Entries stay editable on XML 1.0 character error');
  assert.match(xmlErrHtml, /U\+000B/, 'Specific XML 1.0 character error must be communicated');
  assert.doesNotMatch(xmlErrHtml, /Download filled DOCX/);

  // Fix Scope reference to clean text <=4,000 chars -> DOCX generates cleanly while Keep remains disabled for original template.
  keep.template!.onTemplateInputChange('scope.summary', 'Clean synthetic scope reference');
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.ok(keep.template!.preview?.filledDocx, 'Shortening/cleaning invalid entry unblocks filled DOCX');
  assert.match(keep.template!.preview?.bindingDigest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(keep.canKeep, false, 'Original template preview never enables Keep');

  // --- 3b. Server validation refusal (400 invalid_input) keeps entries editable and stops repeat validation loops on focus ---
  forceServerValidationError = { code: 'invalid_input', message: 'templateInputs.scope.summary refused by server validation.' };
  keep.template!.onTemplateInputChange('scope.summary', 'Trigger server validation refusal');
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  keep = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keep.template!.preview, null, 'Server validation refusal must not offer stale DOCX');
  assert.equal(keep.canKeep, false);
  assert.match(renderBarHtml(keep), /data-contract-template-inputs/, 'Entries stay visible and editable on server validation error');
  const serverErrCallsBeforeFocus = calledOps.filter((entry) => entry.op === 'paper.contract').length;
  for (const fn of listeners.get('focus') ?? []) fn();
  tree = await settle();
  assert.equal(
    calledOps.filter((entry) => entry.op === 'paper.contract').length,
    serverErrCallsBeforeFocus,
    'Focus must not repeat-loop a pinned server validation refusal until edited',
  );
  forceServerValidationError = null;
  keep.template!.onTemplateInputChange('scope.summary', 'Recovered after server refusal');
  keep.template!.onTemplateInputsCommit();
  tree = await settle();
  const keepRecovered = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.ok(keepRecovered.template!.preview?.filledDocx, 'Editing after server validation refusal triggers a fresh preview and recovers DOCX');

  // --- 4. Ordinary Standard-only job control remains unaffected and keepable ---
  activeRecord = stdControl.rec;
  activeFrame.unmount();
  activeFrame = hookFrame();
  tree = await settle();
  const keepStd = findBar(tree)!.props.contractKeep as NonNullable<import('./ContractBar.tsx').ContractKeepControls>;
  assert.equal(keepStd.template!.selectedTemplateId, '');
  assert.equal(keepStd.canKeep, true, 'Ordinary Standard-only job stays keepable');
});

test('ContractPaperPreview and ContractBar render verified working preview honestly with original L&I fields, manual attachment preserved, and Keep blocked', async (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const directory = mkdtempSync(join(tmpdir(), 'projects-orig-ui-verified-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Verified UI test' } as const;
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => '2026-12-08T12:00:00.000Z', () => '2026-12-08');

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
  call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 });

  const jobId = 'SAMPLE-UI-VERIFIED';
  call('job.create', { jobId, customerName: 'Alder Creek Sample Household', siteLabel: '118 Maple Court, Sampleburg, WA' });
  let rev = (call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }) as { result: { revision: number } }).result.revision;
  rev = (call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 850 }) as { result: { revision: number } }).result.revision;
  const estimate = (call('estimate.read', { jobId }) as { result: { rows: Array<{ kind: string; lineId?: string }> } }).result;
  for (const [idx, row] of estimate.rows.filter((r) => r.kind === 'line').entries()) {
    rev = (call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q${idx}`, lineId: row.lineId, quantity: 1 }) as { result: { revision: number } }).result.revision;
  }
  call('estimate.accept', { jobId, estimateRevision: rev, requestId: 'accept' });

  const explicitInputs = syntheticZeroAllowanceInputs();
  const base = (call('paper.contract', {
    jobId, preview: true, templateId: 'sample-remodel-contract-v1', templateInputs: explicitInputs, cancellationNoticeApplies: false,
  }) as {
    result: {
      preview: ContractPacketDocument;
      readiness: ContractPacketDocument['readiness'];
      originalTemplate: {
        templateId: string;
        title: string;
        templateSha256: string;
        pinDigest: string;
        bindingDigest: string;
        filledDocx: { sha256: string; bytesBase64: string; fileName: string; mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'; byteLength: number };
        report: import('../documents/original-contract-template.ts').TemplateReadinessReport;
      };
    };
  }).result;

  const { verifiedWorkingPreviewKeepBlockedIssue } = await import('../documents/contract-packet.ts');
  const { renderedContractCompletenessSchema } = await import('../documents/rendered-contract-completeness.ts');
  const receiptDigest = '1'.repeat(64);
  const renderedPdfSha256 = '2'.repeat(64);
  const verifiedReceipt = {
    schema: renderedContractCompletenessSchema,
    templateSha256: base.originalTemplate.templateSha256,
    filledDocxSha256: base.originalTemplate.filledDocx.sha256,
    renderedPdfSha256,
    bindingDigest: base.originalTemplate.bindingDigest,
    planSha256: '3'.repeat(64),
    evidenceSha256: '4'.repeat(64),
    extractor: {
      name: 'pypdfium2',
      version: '5.15.2/pdfium-159.0.8149.0@sourcebuild-toolchained',
      clipAware: true as const,
      visibilityAware: true as const,
      rasterVisibilityVerified: true,
      clipGeometryVerified: true,
    },
    pageCount: 3,
    paragraphsVerified: 14,
    tablesVerified: 5,
    rowsVerified: 20,
    linesVerified: 50,
    headerFooterLinesIsolated: 3,
    splitCantSplitRows: [],
    receiptDigest,
  };

  const verifiedPaper: ContractPacketDocument = {
    ...base.preview,
    readiness: {
      customerReady: false,
      draft: false,
      sample: false,
      issues: [verifiedWorkingPreviewKeepBlockedIssue],
    },
    originalTemplate: {
      ...base.preview.originalTemplate!,
      renderedPdfSha256,
      pdfVerification: 'verified_working_preview',
      verificationReceipt: verifiedReceipt,
      pageCount: 3,
    },
  };

  const { ContractPaperPreview } = await vite.ssrLoadModule('/src/documents/ContractPaperPreview.tsx') as typeof import('../documents/ContractPaperPreview.tsx');
  const previewHtml = renderToStaticMarkup(createElement(ContractPaperPreview, { paper: verifiedPaper, logoUrl: null }));
  assert.match(previewHtml, /Working preview page 1 of 3/);
  assert.match(previewHtml, /Working preview page 3 of 3/);
  assert.match(previewHtml, /Verified working preview — checked against filled DOCX \(receipt 111111111111\); not eligible for Keep or signing\./);
  assert.match(previewHtml, /Construction defect notice/);
  assert.match(previewHtml, /The original agency page prints here in the PDF, unchanged, with these fields filled in:/);
  assert.doesNotMatch(previewHtml, /DRAFT PLACEHOLDER - NOT THE AGENCY FORM/);
  assert.doesNotMatch(previewHtml, /SAMPLE BOLD CLAUSE P4/, 'Screen preview never flattens or retypes template prose');

  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as typeof import('./ContractBar.tsx');
  const barHtml = renderToStaticMarkup(createElement(ContractBar, {
    jobId, refreshKey: 1, locked: true, acceptedRevision: rev, signingLock: null,
    paper: null, verifiedPaper: null, draft: null, setDraft: () => {},
    contractKeep: {
      kept: false,
      verified: false,
      projectName: '118 Maple Court, Sampleburg, WA',
      defaultProjectName: '118 Maple Court, Sampleburg, WA',
      readiness: verifiedPaper.readiness,
      previewUpdating: false,
      busy: false,
      canKeep: false,
      retryable: false,
      error: null,
      onProjectNameChange: () => {},
      onProjectNameCommit: () => {},
      onKeep: () => {},
      template: {
        templates: [{
          templateId: 'sample-remodel-contract-v1',
          title: base.originalTemplate.title,
          templateSha256: base.originalTemplate.templateSha256,
          pinDigest: base.originalTemplate.pinDigest,
          templateByteLength: 4096,
          bodyParagraphs: 14,
          tables: 5,
          places: 36,
          state: 'verified',
          verificationScope: 'installed_pin',
        }],
        selectedTemplateId: 'sample-remodel-contract-v1',
        selectionIssue: null,
        templatesReadError: null,
        onTemplateChange: () => {},
        templateInputs: explicitInputs,
        onTemplateInputChange: () => {},
        onTemplateInputsCommit: () => {},
        cancellationNoticeApplies: false,
        onCancellationNoticeChange: () => {},
        renderedPdfName: null,
        renderedPdfPageCount: 3,
        onAttachRenderedPdf: () => {},
        onClearRenderedPdf: () => {},
        onDownloadFilledDocx: () => {},
        preview: {
          templateId: base.originalTemplate.templateId,
          title: base.originalTemplate.title,
          templateSha256: base.originalTemplate.templateSha256,
          pinDigest: base.originalTemplate.pinDigest,
          bindingDigest: base.originalTemplate.bindingDigest,
          binding: null,
          pdfVerification: 'verified_working_preview',
          verificationReceipt: verifiedReceipt,
          keepEligible: false,
          filledDocx: base.originalTemplate.filledDocx,
          renderedPdfSha256,
          renderedPageCount: 3,
          report: base.originalTemplate.report,
        },
      },
    },
  }));
  assert.match(barHtml, /data-contract-verified-preview/);
  assert.match(barHtml, /Verified working preview PDF \(3 pages · receipt 111111111111\) — checked against filled DOCX; working preview only, cannot be kept or signed\./);
  assert.match(barHtml, /Attach preview PDF \(unverified\)/, 'Manual attachment control stays available');
  assert.match(barHtml, /Download filled DOCX/);
  assert.match(barHtml, /<button type="button" class="button button-main" disabled="">Keep contract<\/button>/, 'Keep contract stays disabled');
});
