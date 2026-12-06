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
  const digest = 'b'.repeat(64);
  // Every address that is not the plain Preview and not an exact selector routes to the unavailable screen, with no selection
  // to read and no plain-Preview route to fall back to. JobApp shows this screen for exactly that route.
  for (const hash of [
    '#/job/SYN%20JOB/preview/accepted/5', `#/job/SYN%20JOB/preview/%61ccepted/5/${digest}`, `#/job/SYN%20JOB/preview/acepted/5/${digest}`,
    `#/job/SYN%20JOB/preview/accepted/5/${digest}/x`, '#/job/SYN%20JOB/preview/whatever',
  ]) {
    const route = routeFromHash(hash);
    assert.deepEqual(route, { name: 'preview', jobId: 'SYN JOB', unavailableAccepted: true }, hash);
    assert.equal('accepted' in route, false, `${hash} selects nothing`);
  }
  assert.deepEqual(routeFromHash('#/job/SYN%20JOB/preview'), { name: 'preview', jobId: 'SYN JOB' });
  const html = renderToStaticMarkup(createElement(HistoricalLinkUnavailable, { jobId: 'SYN JOB' }));
  assert.ok(html.includes(historicalMessage.invalidLink()));
  assert.ok(html.includes('data-historical-error'));
  assert.ok(html.includes('href="#/job/SYN%20JOB/preview"'), 'the way back is the plain Preview');
  assert.match(html, /<button[^>]*disabled[^>]*>Download PDF<\/button>/);
  for (const paper of ['data-proposal-preview', 'data-contract-preview', 'data-kept-proposal-sha256', 'Loading']) {
    assert.equal(html.includes(paper), false, `no ${paper}`);
  }
});
