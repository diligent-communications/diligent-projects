import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import type { CommandRequest, CommandResult } from './client.ts';
import { applyDrawCommand } from './commands.ts';
import { issueBlockers } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import type { DrawBook } from './model.ts';

// Issue 79: an Issue Draw refused because a required waiver's wording is not loaded shows one visible alert
// naming that waiver. Issue Draw stays available, the server's refusal is accepted as is, nothing is saved, and
// every other refusal keeps its existing alerts. Synthetic data only.

const root = fileURLToPath(new URL('../..', import.meta.url));
const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
const browserGlobals = {
  window, document, location: window.location, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, HTMLElement: window.HTMLElement,
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window), matchMedia: window.matchMedia.bind(window),
};
const GENERIC = 'Load the required wording in Settings before issuing this document.';

type Outcome = { ok: boolean; code: string | null; details?: Record<string, unknown> };
let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let DrawsScreen: typeof import('./DrawsScreen.tsx').DrawsScreen;
let missingWaiverAlert: (outcome: Outcome) => string | null;

before(async () => {
  Object.assign(globalThis, browserGlobals);
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ DrawsScreen, missingWaiverAlert } = await vite.ssrLoadModule('/src/draws/DrawsScreen.tsx'));
});

after(async () => {
  await vite?.close();
  await window.close();
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

function issuableBook(): DrawBook {
  const meta = { actor: { kind: 'person' as const }, requestId: 'r', now: '2026-12-01T00:00:00.000Z', chargeId: 'chg-test' };
  let book = applyDrawCommand(syntheticDrawBook(825), { type: 'create_draft', drawId: 'd1' }, meta);
  book = applyDrawCommand(book, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 100_000 }, meta);
  assert.deepEqual(issueBlockers(book, 'd1'), []);
  return book;
}

test('a missing required waiver is named; every other answer keeps its existing alert', () => {
  assert.equal(
    missingWaiverAlert({ ok: false, code: 'wording_not_loaded', details: { paper: 'waiver.conditional_progress' } }),
    'Load the Conditional progress waiver wording in Settings before issuing this Draw.',
  );
  assert.equal(
    missingWaiverAlert({ ok: false, code: 'wording_not_loaded', details: { paper: 'waiver.conditional_final' } }),
    'Load the Conditional final waiver wording in Settings before issuing this Draw.',
  );
  assert.equal(missingWaiverAlert({ ok: false, code: 'wording_not_loaded', details: { paper: 'invoice.terms' } }), null);
  assert.equal(missingWaiverAlert({ ok: false, code: 'wording_not_loaded', details: { paper: 'toString' } }), null);
  assert.equal(missingWaiverAlert({ ok: false, code: 'wording_not_loaded' }), null);
  assert.equal(missingWaiverAlert({ ok: false, code: 'stale_revision', details: { paper: 'waiver.conditional_progress' } }), null);
  assert.equal(missingWaiverAlert({ ok: true, code: null, details: { paper: 'waiver.conditional_progress' } }), null);
});

async function issueAgainstRefusal(refusal: Extract<CommandResult, { ok: false }>) {
  const book = issuableBook();
  const before = JSON.stringify(book);
  const requests: CommandRequest[] = [];
  const host = document.createElement('div');
  document.body.appendChild(host);
  const rootNode = createRoot(host as unknown as Element);
  await act(async () => {
    rootNode.render(createElement(DrawsScreen, {
      book,
      baseRevision: 4,
      initialDrawId: 'd1',
      onCommand: (request: CommandRequest) => {
        requests.push(request);
        return refusal;
      },
    }));
  });
  const buttons = () => [...host.querySelectorAll('button')] as unknown as HTMLButtonElement[];
  const button = (name: string) => {
    const found = buttons().find((item) => item.textContent?.trim() === name);
    assert.ok(found, `button ${name}`);
    return found;
  };
  const opener = button('Issue Draw…');
  assert.equal(opener.disabled, false, 'Issue Draw stays available');
  await act(async () => { opener.click(); });
  await act(async () => { button('Issue Draw').click(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const alerts = ([...host.querySelectorAll('[role="alert"]')] as unknown as HTMLElement[]).map((item) => item.textContent?.trim());
  const reopen = button('Issue Draw…');
  const result = { requests, alerts, reopenDisabled: reopen.disabled, bookUnchanged: JSON.stringify(book) === before };
  await act(async () => { rootNode.unmount(); });
  host.remove();
  return result;
}

test('Issue Draw refused for a missing progress waiver shows one visible alert naming it, and saves nothing', async () => {
  const seen = await issueAgainstRefusal({
    ok: false,
    code: 'wording_not_loaded',
    message: GENERIC,
    details: { paper: 'waiver.conditional_progress' },
  });
  assert.equal(seen.requests.length, 1);
  assert.equal(seen.requests[0]!.command.type, 'issue_draw');
  assert.equal(seen.requests[0]!.baseRevision, 4);
  assert.deepEqual(seen.alerts, ['Load the Conditional progress waiver wording in Settings before issuing this Draw.']);
  assert.equal(seen.reopenDisabled, false, 'Issue Draw is still offered after the refusal');
  assert.equal(seen.bookUnchanged, true);
});

test('an issue refusal that names no required waiver keeps its existing alerts', async () => {
  const seen = await issueAgainstRefusal({ ok: false, code: 'wording_not_loaded', message: GENERIC, details: { paper: 'invoice.terms' } });
  assert.equal(seen.requests.length, 1);
  assert.deepEqual(seen.alerts, [GENERIC, GENERIC]);
  assert.equal(seen.reopenDisabled, false);
  assert.equal(seen.bookUnchanged, true);
});
