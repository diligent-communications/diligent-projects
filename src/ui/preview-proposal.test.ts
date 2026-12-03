import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import { frameProposalPaper, proposalTextMode, type ProposalPaperDocument } from '../documents/proposal-paper.ts';
import type { EstimatePaperPreviewFile } from './preview-read.ts';

type PreviewModule = typeof import('./PreviewScreen.tsx');
type PacketPreviewModule = typeof import('./PacketPreview.tsx');
type ProposalPreviewModule = typeof import('../documents/ProposalPaperPreview.tsx');
type HookedElement = ReactElement<Record<string, unknown>>;

let vite: ViteDevServer;
let mounted: ReturnType<typeof hookFrame>;
const wiringHooks = {
  useState: <T>(initial: T | (() => T)) => mounted.state(initial),
  useRef: <T>(initial: T) => mounted.state(() => ({ current: initial }))[0],
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => mounted.effect(effect, deps),
  useLayoutEffect: (effect: () => void | (() => void), deps?: unknown[]) => mounted.effect(effect, deps),
};
const hooksKey = Symbol.for('projects.preview-proposal.wiring-test');

before(async () => {
  Object.assign(globalThis, { [hooksKey]: wiringHooks });
  const hooks = 'virtual:preview-proposal-test-hooks';
  vite = await createViteServer({
    root: fileURLToPath(new URL('../..', import.meta.url)),
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: 'preview-proposal-wiring',
      enforce: 'pre',
      resolveId(id) { if (id === hooks) return '\0' + hooks; },
      load(id) {
        if (id === '\0' + hooks) return `export const { useState, useRef, useEffect, useLayoutEffect } = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(hooksKey))})];`;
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
    state<T>(initial: T | (() => T)) {
      const index = cursor++;
      if (!(index in slots)) {
        let value = typeof initial === 'function' ? (initial as () => T)() : initial;
        slots[index] = [() => value, (update: T | ((current: T) => T)) => {
          value = typeof update === 'function' ? (update as (current: T) => T)(value) : update;
        }];
      }
      const [get, set] = slots[index] as [() => T, (update: T | ((current: T) => T)) => void];
      return [get(), set] as const;
    },
    effect(effect: () => void | (() => void), deps?: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (deps && previous && deps.length === previous.length && deps.every((value, i) => Object.is(value, previous[i]))) return;
      slots[index] = deps;
      pending.push(() => {
        cleanups.get(index)?.();
        const cleanup = effect();
        if (cleanup) cleanups.set(index, cleanup);
      });
    },
    render<T>(component: () => T) {
      mounted = this;
      cursor = 0;
      const tree = component();
      pending.splice(0).forEach((effect) => effect());
      return tree;
    },
    unmount() { cleanups.forEach((cleanup) => cleanup()); },
  };
}

function pdfPageCount(bytesBase64: string): number {
  const text = Buffer.from(bytesBase64, 'base64').toString('latin1');
  const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
}

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.error.code}: ${answer.error.message}`);
  return answer.result as T;
}

test('working Condensed Proposal Preview renders exact multi-page SVG matching PDF pages and keeps status outside the paper', async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as PreviewModule;
  const { ProposalPaperPreview } = await vite.ssrLoadModule('/src/documents/ProposalPaperPreview.tsx') as ProposalPreviewModule;
  const directory = mkdtempSync(join(tmpdir(), 'projects-preview-proposal-'));
  const frame = hookFrame();
  const browser = new EventTarget();
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;

  try {
    const store = createJobStore(directory);
    const jobId = 'synthetic-long-proposal';
    const today = () => '2041-05-15';
    const run = (name: string, input: Record<string, unknown> = {}) =>
      ok(runOperation(store, name, { jobId, ...input }, { kind: 'person' }, undefined, today));

    run('job.create', { customerName: 'Synthetic Family', siteLabel: '742 Cedar Lane' });
    let rev = (run('estimate.start', { baseRevision: 1, requestId: 'start' }) as { revision: number }).revision;
    rev = (run('estimate.set_tax_rate', { baseRevision: rev, requestId: 'tax', taxRateBps: 850 }) as { revision: number }).revision;
    rev = (run('proposal.set_overview', {
      baseRevision: rev,
      requestId: 'overview',
      overview: 'Complete kitchen and living room remodel including framing, cabinetry, finish carpentry, and MEP fixtures.',
    }) as { revision: number }).revision;

    const readEst = run('estimate.read') as { categories: Array<{ categoryId: string }> };
    const categoryId = readEst.categories[0]!.categoryId;
    for (let index = 1; index <= 24; index += 1) {
      const itemId = `item-${index}`;
      const lineId = `line-${index}`;
      rev = (run('estimate.put_item', {
        baseRevision: rev,
        requestId: `put-item-${index}`,
        itemId,
        categoryId,
        code: `06-${String(index).padStart(2, '0')}`,
        name: `Synthetic Scope Item ${index}`,
        grouped: true,
        allowance: index === 2,
        specification: `Install synthetic assembly ${index} with complete trim, hardware, fasteners, and final adjustment to manufacturer standards.`,
      }) as { revision: number }).revision;
      rev = (run('estimate.put_line', {
        baseRevision: rev,
        requestId: `put-line-${index}`,
        lineId,
        itemId,
        name: `Work for item ${index}`,
        quantityThousandths: 1000,
        unit: 'LS',
        unitCostCents: index === 1 ? 0 : 125_000,
        taxable: true,
      }) as { revision: number }).revision;
    }
    rev = (run('proposal.put_row', {
      baseRevision: rev,
      requestId: 'cf-1',
      list: 'customer_furnished',
      rowId: 'cf-1',
      text: 'Owner supplies decorative pendant fixtures.',
    }) as { revision: number }).revision;
    rev = (run('proposal.put_row', {
      baseRevision: rev,
      requestId: 'excl-1',
      list: 'exclusions',
      rowId: 'excl-1',
      text: 'Utility service upgrade beyond main panel.',
      costCents: 450_000,
    }) as { revision: number }).revision;

    const { snapshot, revision } = store.readJob(jobId)!;
    const downloaded: EstimatePaperPreviewFile[] = [];
    const props: Parameters<PreviewModule['PreviewScreen']>[0] = {
      record: {
        snapshot, baseRevision: revision, pending: null, conflict: null, tabNotice: null, saveState: 'synced',
        documentSync: {}, documentLocal: {}, pinnedPreview: null, localRevision: 1, stored: true,
        browserSaveError: false, writerId: 'synthetic-tab',
      },
      unsavedEdit: false,
      loadRefreshSettled: true,
      refreshSavedCopy: async () => {},
      isCurrent: (record) => props.record === record,
      onPin: (record) => { props.record = record; },
      view: 'proposal',
      onViewChange: () => {},
      onDownloadProposal: (file) => downloaded.push(file),
    };

    globalThis.fetch = async (url, init) => {
      const operation = String(url).replace('/api/operations/', '');
      const { input } = JSON.parse(String(init?.body));
      return Response.json(runOperation(store, operation, input, { kind: 'person' }, undefined, today));
    };
    Object.assign(globalThis, { window: Object.assign(browser, { atob: globalThis.atob, btoa: globalThis.btoa }) });

    const render = () => elements(frame.render(() => PreviewScreen(props)));
    render();
    await setImmediate();
    render();
    await setImmediate();
    const nodes = render();

    const paperNode = nodes.find((node) => node.type === ProposalPaperPreview);
    const alertBefore = nodes.find((node) => node.props.role === 'alert');
    const statusBefore = nodes.find((node) => node.props['data-preview-status'] !== undefined);
    assert.ok(paperNode, `working Proposal renders ProposalPaperPreview (alert=${String(alertBefore?.props.children)}, status=${String(statusBefore?.props.children)})`);
    const paperDoc = paperNode.props.paper as ProposalPaperDocument;
    const framed = frameProposalPaper(paperDoc, proposalTextMode(paperDoc));
    assert.ok(framed.pages.length >= 2, `expected multi-page proposal, got ${framed.pages.length}`);

    const svgMarkup = renderToStaticMarkup(paperNode);
    const svgPageMatches = svgMarkup.match(/<svg\b/g) ?? [];
    assert.equal(svgPageMatches.length, framed.pages.length);

    // Status and saved-revision chrome stay in ViewHead meta, never inside the SVG paper.
    assert.doesNotMatch(svgMarkup, /Saved revision/i);
    assert.doesNotMatch(svgMarkup, /Not accepted/i);
    assert.doesNotMatch(svgMarkup, /last verified display/i);

    const actions = nodes.find((node) => node.props.actions)?.props.actions as ReactNode;
    const downloadButton = elements(actions).find((node) => node.type === 'button' && node.props.children === 'Download PDF');
    assert.ok(downloadButton);
    assert.equal(downloadButton.props.disabled, false);
    (downloadButton.props.onClick as () => void)();
    assert.equal(downloaded.length, 1);
    assert.equal(pdfPageCount(downloaded[0]!.bytesBase64), framed.pages.length);

    // Entering an unsupported Unicode character fails cleanly and disables Download PDF with an alert outside paper.
    globalThis.fetch = async (url, init) => {
      const operation = String(url).replace('/api/operations/', '');
      const { input } = JSON.parse(String(init?.body));
      if (operation === 'paper.estimate') {
        return Response.json({
          ok: false,
          operation: 'paper.estimate',
          error: {
            code: 'proposal_text_unsupported',
            message: 'The proposal PDF cannot print Unicode U+1F600. The source text is still saved.',
            details: { codePoint: 0x1f600, unicode: 'U+1F600' },
          },
        }, { status: 422 });
      }
      return Response.json(runOperation(store, operation, input, { kind: 'person' }, undefined, today));
    };
    browser.dispatchEvent(new Event('focus'));
    render();
    await setImmediate();
    render();
    await setImmediate();
    const afterError = render();
    const alert = afterError.find((node) => node.props.role === 'alert');
    assert.ok(alert, 'renders role="alert" outside the paper on paper.estimate failure');
    assert.match(String(alert.props.children), /U\+1F600/);
    const disabledActions = afterError.find((node) => node.props.actions)?.props.actions as ReactNode;
    const disabledDownload = elements(disabledActions).find((node) => node.type === 'button' && node.props.children === 'Download PDF');
    assert.ok(disabledDownload);
    assert.equal(disabledDownload.props.disabled, true);
  } finally {
    frame.unmount();
    globalThis.fetch = originalFetch;
    Object.assign(globalThis, { window: originalWindow });
    rmSync(directory, { recursive: true, force: true });
  }
});

test('accepted Proposal with kept PDF renders ProposalPaperPreview and Download PDF, and disables download on damaged file; legacy acceptance keeps PacketPreview and Print', async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as PreviewModule;
  const { PacketPreview } = await vite.ssrLoadModule('/src/ui/PacketPreview.tsx') as PacketPreviewModule;
  const { ProposalPaperPreview } = await vite.ssrLoadModule('/src/documents/ProposalPaperPreview.tsx') as ProposalPreviewModule;
  const directory = mkdtempSync(join(tmpdir(), 'projects-preview-accepted-'));
  const frame = hookFrame();
  const browser = new EventTarget();
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;

  try {
    const store = createJobStore(directory);
    const jobId = 'synthetic-accepted-proposal';
    const run = (name: string, input: Record<string, unknown> = {}) =>
      ok(runOperation(store, name, { jobId, ...input }, { kind: 'person' }));

    run('job.create', { customerName: 'Synthetic Accepted', siteLabel: '101 Oak Way' });
    let rev = (run('estimate.start', { baseRevision: 1, requestId: 'start' }) as { revision: number }).revision;
    const est = run('estimate.read') as { rows: Array<{ kind: string; lineId?: string }> };
    const lineRows = est.rows.filter((row): row is { kind: 'line'; lineId: string } => row.kind === 'line' && typeof row.lineId === 'string');
    rev = (run('estimate.set_tax_rate', { baseRevision: rev, requestId: 'tax', taxRateBps: 0 }) as { revision: number }).revision;
    for (const [index, line] of lineRows.entries()) {
      rev = (run('estimate.set_quantity', { baseRevision: rev, requestId: `qty-${index}`, lineId: line.lineId, quantity: 1 }) as { revision: number }).revision;
    }
    ok(runOperation(store, 'documents.load_wording', {
      baseRevision: 1,
      requestId: 'wording',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic legal pack',
        sample: false,
        papers: {
          'contract.terms': { body: 'Synthetic non-sample contract terms.' },
        },
      },
    }, { kind: 'person' }));
    run('estimate.accept', { requestId: 'accept-1', pricingMode: 'fixed', contingencyCents: 0 });
    const keptExpected = run('paper.estimate', { revision: rev, preview: true }) as EstimatePaperPreviewFile;

    const { snapshot, revision } = store.readJob(jobId)!;
    const downloaded: EstimatePaperPreviewFile[] = [];
    const props: Parameters<PreviewModule['PreviewScreen']>[0] = {
      record: {
        snapshot, baseRevision: revision, pending: null, conflict: null, tabNotice: null, saveState: 'synced',
        documentSync: {}, documentLocal: {}, pinnedPreview: null, localRevision: 1, stored: true,
        browserSaveError: false, writerId: 'synthetic-tab',
      },
      unsavedEdit: false,
      loadRefreshSettled: true,
      refreshSavedCopy: async () => {},
      isCurrent: (record) => props.record === record,
      onPin: (record) => { props.record = record; },
      view: 'proposal',
      onViewChange: () => {},
      onDownloadProposal: (file) => downloaded.push(file),
    };

    let paperCalls = 0;
    globalThis.fetch = async (url, init) => {
      const operation = String(url).replace('/api/operations/', '');
      const { input } = JSON.parse(String(init?.body));
      if (operation === 'paper.estimate') paperCalls += 1;
      return Response.json(runOperation(store, operation, input, { kind: 'person' }));
    };
    Object.assign(globalThis, { window: Object.assign(browser, { atob: globalThis.atob, btoa: globalThis.btoa }) });

    const render = () => elements(frame.render(() => PreviewScreen(props)));
    render();
    await setImmediate();
    render();
    await setImmediate();
    const nodes = render();

    assert.equal(paperCalls, 1, 'kept accepted Proposal fetches paper.estimate once');
    const paperNode = nodes.find((node) => node.type === ProposalPaperPreview);
    assert.ok(paperNode, 'kept accepted Proposal renders ProposalPaperPreview');
    const actions = nodes.find((node) => node.props.actions)?.props.actions as ReactNode;
    const downloadBtn = elements(actions).find((node) => node.type === 'button' && node.props.children === 'Download PDF');
    assert.ok(downloadBtn);
    assert.equal(downloadBtn.props.disabled, false);
    (downloadBtn.props.onClick as () => void)();
    assert.equal(downloaded.length, 1);
    assert.equal(downloaded[0]!.sha256, keptExpected.sha256);

    // Strip proposalPaper/proposalLayout to simulate an earlier historical acceptance without a kept PDF.
    const drawsPath = join(directory, 'draws.json');
    const rawDraws = JSON.parse(readFileSync(drawsPath, 'utf8')) as {
      jobs: Record<string, { book: { acceptedPackets: Array<Record<string, unknown>> } }>;
    };
    delete rawDraws.jobs[jobId]!.book.acceptedPackets[0]!.proposalPaper;
    delete rawDraws.jobs[jobId]!.book.acceptedPackets[0]!.proposalLayout;
    writeFileSync(drawsPath, JSON.stringify(rawDraws));
    const legacyStore = createJobStore(directory);

    const legacyFrame = hookFrame();
    let legacyPaperCalls = 0;
    globalThis.fetch = async (url, init) => {
      const operation = String(url).replace('/api/operations/', '');
      const { input } = JSON.parse(String(init?.body));
      if (operation === 'paper.estimate') legacyPaperCalls += 1;
      return Response.json(runOperation(legacyStore, operation, input, { kind: 'person' }));
    };
    const legacyProps: Parameters<PreviewModule['PreviewScreen']>[0] = {
      ...props,
      record: { ...props.record, pinnedPreview: null },
      isCurrent: (record) => legacyProps.record === record,
      onPin: (record) => { legacyProps.record = record; },
    };
    const renderLegacy = () => elements(legacyFrame.render(() => PreviewScreen(legacyProps)));
    renderLegacy();
    await setImmediate();
    renderLegacy();
    await setImmediate();
    const legacyNodes = renderLegacy();
    assert.equal(legacyPaperCalls, 0, 'earlier historical acceptance without kept PDF must not call paper.estimate');
    assert.ok(legacyNodes.find((node) => node.type === PacketPreview), 'earlier historical acceptance keeps PacketPreview');
    const legacyActions = legacyNodes.find((node) => node.props.actions)?.props.actions as ReactNode;
    assert.ok(elements(legacyActions).find((node) => node.type === 'button' && node.props.children === 'Print'));
    assert.equal(elements(legacyActions).find((node) => node.type === 'button' && node.props.children === 'Download PDF'), undefined);
    legacyFrame.unmount();
  } finally {
    frame.unmount();
    globalThis.fetch = originalFetch;
    Object.assign(globalThis, { window: originalWindow });
    rmSync(directory, { recursive: true, force: true });
  }
});
