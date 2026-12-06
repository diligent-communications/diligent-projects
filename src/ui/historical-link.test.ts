/**
 * The screen for an incomplete or malformed earlier-acceptance link. The component is TSX, so it is loaded through Vite's
 * server-side module loader and rendered with React's server renderer, as the Billing screen tests do.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { routeFromHash } from '../shell/routes.ts';
import { historicalMessage } from './historical-paper.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
let vite: ViteDevServer;

before(async () => {
  vite = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
  });
});
after(async () => { await vite?.close(); });

test('an incomplete earlier-acceptance link says so and offers the plain Preview, with no paper and no usable download', async () => {
  const { HistoricalLinkUnavailable } = await vite.ssrLoadModule('/src/ui/HistoricalPapers.tsx') as typeof import('./HistoricalPapers.tsx');
  const route = routeFromHash('#/job/SYN%20JOB/preview/accepted/5');
  assert.equal(route.name === 'preview' && route.unavailableAccepted, true);
  const html = renderToStaticMarkup(createElement(HistoricalLinkUnavailable, { jobId: 'SYN JOB' }));
  assert.ok(html.includes(historicalMessage.invalidLink()));
  assert.ok(html.includes('data-historical-error'));
  assert.ok(html.includes('href="#/job/SYN%20JOB/preview"'), 'the way back is the plain Preview');
  assert.match(html, /<button[^>]*disabled[^>]*>Download PDF<\/button>/);
  for (const paper of ['data-proposal-preview', 'data-contract-preview', 'data-kept-proposal-sha256', 'Loading']) {
    assert.equal(html.includes(paper), false, `no ${paper}`);
  }
});
