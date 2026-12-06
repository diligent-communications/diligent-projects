import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { drawHelperRows } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { acceptEstimate } from './http-transport.ts';

let vite: ViteDevServer;
before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL('../..', import.meta.url)),
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
});
after(async () => { await vite?.close(); });

test('acceptance sends fixed, mixed, and whole-job terms through estimate.accept, and keeps saved pricing on reacceptance', async () => {
  const requests: unknown[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(url, '/api/operations/estimate.accept');
    const payload = JSON.parse(String(init?.body));
    requests.push(payload);
    if (payload.input.requestId === 'reaccept') {
      return Response.json({ ok: false, error: {
        code: 'estimate_line_billed', message: 'Foundation already has billing.', details: { lineId: 'ln-foundation' },
      } });
    }
    return Response.json({ ok: true, result: { revision: 1, book: syntheticDrawBook() } });
  };
  await acceptEstimate('synthetic-job', 'fixed', null, 8, { pricing: 'fixed_price', costPlusLineIds: [] }, fetcher);
  await acceptEstimate('synthetic-job', 'mixed', 50_000, 8, { pricing: 'fixed_price', costPlusLineIds: ['ln-foundation'] }, fetcher);
  await acceptEstimate('synthetic-job', 'whole', null, 8, { pricing: 'cost_plus', costPlusLineIds: ['ln-foundation'] }, fetcher);
  const refused = await acceptEstimate('synthetic-job', 'reaccept', 50_000, 9, undefined, fetcher);
  assert.deepEqual(requests, [
    { actor: { kind: 'person' }, input: { jobId: 'synthetic-job', requestId: 'fixed', contingencyCents: null, estimateRevision: 8, pricing: 'fixed_price' } },
    { actor: { kind: 'person' }, input: { jobId: 'synthetic-job', requestId: 'mixed', contingencyCents: 50_000, estimateRevision: 8, pricing: 'fixed_price', costPlus: { lineIds: ['ln-foundation'] } } },
    { actor: { kind: 'person' }, input: { jobId: 'synthetic-job', requestId: 'whole', contingencyCents: null, estimateRevision: 8, pricing: 'cost_plus' } },
    { actor: { kind: 'person' }, input: { jobId: 'synthetic-job', requestId: 'reaccept', contingencyCents: 50_000, estimateRevision: 9 } },
  ]);
  assert.deepEqual(refused, { ok: false, code: 'estimate_line_billed', message: 'Foundation already has billing.', lineId: 'ln-foundation' });
});

test('the first acceptance step offers both prices and a line checklist; saved terms are read-only', async () => {
  const { AcceptEstimateAction } = await vite.ssrLoadModule('/src/ui/AcceptEstimateDialog.tsx') as typeof import('../ui/AcceptEstimateDialog.tsx');
  const book = syntheticDrawBook();
  book.lines[0]!.pricing = 'cost_plus';
  const initial = {
    jobId: book.jobId, estimateRevision: 8, blocked: null,
    lines: [{ lineId: 'ln-foundation', name: 'Foundation' }], onAccepted: () => {},
  };
  const first = renderToStaticMarkup(createElement(AcceptEstimateAction, initial));
  assert.match(first, /<select>.*Fixed-Price.*Cost-Plus.*<\/select>/);
  assert.match(first, /Approved Contingency/);
  assert.match(first, /Cost-Plus lines.*type="checkbox".*Foundation/);
  assert.match(first, />Continue</);
  const again = renderToStaticMarkup(createElement(AcceptEstimateAction, { ...initial, existingBook: book }));
  assert.match(again, /Pricing · Fixed-Price/);
  assert.match(again, /Cost-Plus lines.*<p>Foundation<\/p>/);
  assert.doesNotMatch(again, /<select|type="checkbox"|Approved Contingency/);
});

test('Cost-Plus helper shows recorded cost, rounded markup, billable and an immutable rate', async () => {
  const { DrawHelperPanel } = await vite.ssrLoadModule('/src/draws/DrawHelperPanel.tsx') as typeof import('./DrawHelperPanel.tsx');
  const { DraftContext } = await vite.ssrLoadModule('/src/draws/useDraft.ts') as typeof import('./useDraft.ts');
  const book = syntheticDrawBook();
  const line = book.lines[0]!;
  Object.assign(line, { pricing: 'cost_plus', manualCostCents: 5, markupBps: 1000 });
  book.draws = [{ drawId: 'draw-1', status: 'draft', taxRateBps: 0, entries: [], contingencyRows: [], issue: null }];
  const row = drawHelperRows(book, 'draw-1')[0]!;
  const noop = () => {};
  const html = renderToStaticMarkup(createElement(DraftContext.Provider, {
    value: { drafts: {}, setDraft: noop, updateDraft: noop },
  }, createElement(DrawHelperPanel, {
    row, locked: false, onManualCost: noop, onOverride: noop, onMarkup: noop, onUseSuggestion: noop,
  })));
  assert.match(html, /Cost to date<\/dt><dd><span[^>]*>\$0\.05/);
  assert.match(html, /Markup<\/dt><dd><span[^>]*>\$0\.01/);
  assert.match(html, /Billable to date<\/dt><dd><span[^>]*>\$0\.06/);
  assert.match(html, /Markup %<\/dt><dd>10%<\/dd>/);
  assert.doesNotMatch(html, /Markup %<input/);
  assert.match(html, /Bill suggested \$0\.06/);
});

test('a Fixed-Price helper shows an exact accepted markup with every decimal place, never as not chosen', async () => {
  const { DrawHelperPanel } = await vite.ssrLoadModule('/src/draws/DrawHelperPanel.tsx') as typeof import('./DrawHelperPanel.tsx');
  const { DraftContext } = await vite.ssrLoadModule('/src/draws/useDraft.ts') as typeof import('./useDraft.ts');
  const book = syntheticDrawBook();
  Object.assign(book.lines[0]!, { markupBps: null, markupMicroPercent: 12_345_678, manualCostCents: 100_000 });
  book.draws = [{ drawId: 'draw-1', status: 'draft', taxRateBps: 0, entries: [], contingencyRows: [], issue: null }];
  const noop = () => {};
  const render = (row: ReturnType<typeof drawHelperRows>[number]) => renderToStaticMarkup(createElement(DraftContext.Provider, {
    value: { drafts: {}, setDraft: noop, updateDraft: noop },
  }, createElement(DrawHelperPanel, { row, locked: false, onManualCost: noop, onOverride: noop, onMarkup: noop, onUseSuggestion: noop })));
  const html = render(drawHelperRows(book, 'draw-1')[0]!);
  assert.match(html, /Markup %<input[^>]*placeholder="12\.345678%"/);
  // 1,000.00 × 1.12345678 = 1,123.46: the target is priced at the exact rate.
  assert.match(html, /Target<\/dt><dd><span[^>]*>\$1,123\.46/);
  Object.assign(book.lines[0]!, { markupBps: null, markupMicroPercent: undefined });
  delete (book.lines[0] as { markupMicroPercent?: number }).markupMicroPercent;
  assert.match(render(drawHelperRows(book, 'draw-1')[0]!), /Markup %<input[^>]*placeholder="—"/);
});
