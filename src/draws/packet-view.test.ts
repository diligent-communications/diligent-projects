import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window, type HTMLButtonElement } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import { authorization, workedDrawPaper } from '../../checks/draw-paper-fixture.ts';
import { sampleBusiness } from '../../checks/paper-fixture.ts';
import { drawsStoreFor } from '../../server/draws-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import type { ReadOutcome } from '../billing/http-transport.ts';
import type { DrawPaperFile } from '../documents/paper.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
const browserGlobals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };

// Valid 1x1 PNG synthetic logo (same minimal PNG pattern used by billing logo tests).
const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let verifyPaperFile: typeof import('../documents/kept-draw-packet.tsx').verifyPaperFile;
let KeptInvoicePaper: typeof import('../documents/kept-draw-packet.tsx').KeptInvoicePaper;
let InvoiceTab: typeof import('./PacketView.tsx').InvoiceTab;
let PacketView: typeof import('./PacketView.tsx').PacketView;
let InvoiceScreen: typeof import('../billing/InvoiceScreen.tsx').InvoiceScreen;

before(async () => {
  Object.assign(globalThis, browserGlobals);
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ verifyPaperFile, KeptInvoicePaper } = await vite.ssrLoadModule('/src/documents/kept-draw-packet.tsx'));
  ({ InvoiceTab, PacketView } = await vite.ssrLoadModule('/src/draws/PacketView.tsx'));
  ({ InvoiceScreen } = await vite.ssrLoadModule('/src/billing/InvoiceScreen.tsx'));
});

after(async () => {
  await vite?.close();
  await window.close();
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation} refused ${answer.error.code}: ${answer.error.message}`);
  return answer.result as T;
}

function seedDrawComposite(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-packet-view-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'person' } as const;
  const now = () => '2041-04-07T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, now);
  const { progress } = workedDrawPaper();
  const jobId = progress.jobId;
  ok(call('job.create', { jobId, customerName: 'Synthetic Book Customer', siteLabel: '1 Training Lane' }));
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));
  ok(call('billing.set_logo', {
    baseRevision: 2, requestId: 'logo', documentBase64: tinyPngBase64, document: { fileName: 'logo.png', mediaType: 'image/png' },
  }));
  ok(call('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Synthetic Buyer', billingAddress: '10 Oak St' }));
  ok(call('documents.load_wording', {
    baseRevision: 1, requestId: 'wording',
    pack: {
      schema: 'wording-pack/v1', source: 'Synthetic', sample: false,
      papers: {
        'draw.authorization': { body: authorization.body },
        'waiver.conditional_progress': {
          title: 'Training progress release', citation: 'Training citation',
          body: 'A practice entry for {customer} at {jobSite}.\nThe practice amount is {amount} through {throughDate}.',
          note: 'Training reference note.',
        },
      },
    },
  }));
  drawsStoreFor(store).create(jobId, { requestId: 'seed', contentHash: 'seed', meta: { actor, operation: 'seed', at: now() } },
    () => ({ book: progress, data: null }));
  const issued = ok<{ invoice: { invoiceId: string; number: string } }>(call('draws.issue_draw', {
    jobId, drawId: 'second', baseRevision: 1, requestId: 'issue-2', issueDate: '2041-04-07', billToCustomerId: 'buyer',
  }));
  const issuedComposite = ok<DrawPaperFile>(call('paper.invoice', { invoiceId: issued.invoice.invoiceId, preview: true }));
  const issuedPacket = ok<DrawPaperFile>(call('paper.draw', { jobId, drawId: 'second', preview: true }));
  return { store, call, jobId, drawId: 'second', invoiceId: issued.invoice.invoiceId, number: issued.invoice.number, issuedComposite, issuedPacket };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean, label: () => string) {
  for (let i = 0; i < 60; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await flush();
    });
  }
  assert.fail(`Timed out waiting for ${label()}`);
}

test('verifyPaperFile enforces mediaType, byteLength, SHA-256, layout, preview and issued/void mark parity', (t) => {
  const { issuedComposite, issuedPacket } = seedDrawComposite(t);
  const valid = verifyPaperFile(issuedComposite, {
    expectedSha256: issuedComposite.sha256,
    expectedLayout: 'draw-invoice',
    expectedStatus: 'issued',
    requirePreview: true,
  });
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(sha256(valid.value.bytes), issuedComposite.sha256);

  // Corrupted PDF byte (same length, wrong SHA-256).
  const raw = Buffer.from(issuedComposite.bytesBase64, 'base64');
  raw[raw.length - 2] ^= 1;
  const tampered = verifyPaperFile({ ...issuedComposite, bytesBase64: raw.toString('base64') }, { requirePreview: true });
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.equal(tampered.code, 'paper_file_unverified');

  // Length mismatch.
  const wrongLen = verifyPaperFile({ ...issuedComposite, byteLength: issuedComposite.byteLength + 1 });
  assert.equal(wrongLen.ok, false);

  // Wrong mediaType, missing preview, wrong layout, wrong expectedSha256, void mark mismatch.
  assert.equal(verifyPaperFile({ ...issuedComposite, mediaType: 'text/plain' } as unknown as DrawPaperFile).ok, false);
  assert.equal(verifyPaperFile({ ...issuedComposite, preview: undefined }, { requirePreview: true }).ok, false);
  assert.equal(verifyPaperFile(issuedPacket, { expectedLayout: 'draw-invoice' }).ok, false);
  assert.equal(verifyPaperFile(issuedComposite, { expectedSha256: '0'.repeat(64) }).ok, false);
  assert.equal(verifyPaperFile(issuedComposite, { unexpectedSha256: issuedComposite.sha256 }).ok, false);
  const wrongMark = verifyPaperFile(issuedComposite, { expectedStatus: 'void', requirePreview: true });
  assert.equal(wrongMark.ok, false);
  if (!wrongMark.ok) assert.equal(wrongMark.code, 'paper_status_mismatch');
});

test('Draws InvoiceTab shows kept composite with packet-only logo, downloads verified bytes, switches to Draw packet, guards stale responses, and retries cleanly on failure', async (t) => {
  const { call, jobId, drawId, invoiceId, number, issuedComposite, issuedPacket } = seedDrawComposite(t);
  ok(call('billing.void_invoice', { invoiceId, baseRevision: 1, requestId: 'void-2', reason: 'Synthetic screen void' }));
  const voidComposite = ok<DrawPaperFile>(call('paper.invoice', { invoiceId, preview: true }));

  const host = document.createElement('div');
  document.body.appendChild(host);
  const rootNode = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => { rootNode.unmount(); });
    host.remove();
  });

  // 1. Stale response guard: issue read hangs while status switches to void; late issued response must never replace void view.
  const firstRead = deferred<ReadOutcome<DrawPaperFile>>();
  const secondRead = deferred<ReadOutcome<DrawPaperFile>>();
  let calls = 0;
  const reads: Array<Promise<ReadOutcome<DrawPaperFile>>> = [firstRead.promise, secondRead.promise];
  const downloaded: Array<{ fileName: string; sha: string }> = [];
  const fakeLogoUrl = async () => 'data:image/png;base64,' + tinyPngBase64;
  const legacyNever = async () => { assert.fail('kept composite must never fall back to billing.reprint_invoice'); };

  await act(async () => {
    rootNode.render(createElement(InvoiceTab, {
      jobId, drawId, invoiceId, invoiceNumber: number, status: 'issued',
      keptComposite: true, expectedCompositeSha256: issuedComposite.sha256, packetPaperSha256: issuedPacket.sha256,
      readInvoice: legacyNever,
      readPaper: () => reads[calls++]!,
      logoUrlFor: fakeLogoUrl,
      onDownload: (file, bytes) => downloaded.push({ fileName: file.fileName, sha: sha256(bytes) }),
    }));
    await flush();
  });
  assert.match(host.textContent ?? '', /Loading invoice…/);

  // Switch status to void before firstRead resolves.
  await act(async () => {
    rootNode.render(createElement(InvoiceTab, {
      jobId, drawId, invoiceId, invoiceNumber: number, status: 'void',
      keptComposite: true, expectedCompositeSha256: issuedComposite.sha256, packetPaperSha256: issuedPacket.sha256,
      readInvoice: legacyNever,
      readPaper: () => reads[calls++]!,
      logoUrlFor: fakeLogoUrl,
      onDownload: (file, bytes) => downloaded.push({ fileName: file.fileName, sha: sha256(bytes) }),
    }));
    await flush();
  });

  // Resolve the newer void read first, then resolve the stale issued read afterwards.
  await act(async () => {
    secondRead.resolve({ ok: true, value: voidComposite });
    await flush();
  });
  await act(async () => {
    firstRead.resolve({ ok: true, value: issuedComposite });
    await flush();
  });

  const svgs = [...host.querySelectorAll('.paper-preview svg')];
  assert.equal(svgs.length, 5, 'composite renders invoice page + 4 packet pages');
  // Page 1 (Invoice) has NO logo; trailing packet pages carry the grayscale logo image.
  assert.equal(svgs[0]!.querySelectorAll('image').length, 0, 'invoice page draws no logo');
  assert.ok(svgs[1]!.querySelectorAll('image').length >= 1, 'packet cover page draws frozen grayscale logo');
  // Every page carries VOID mark because status is void (stale issued read was ignored).
  assert.ok(svgs.every((svg) => (svg.textContent ?? '').includes('VOID')), 'every page displays VOID');
  // Billing link and View Draw packet control are present.
  const billingLink = host.querySelector(`a[href="#/billing/invoice/${invoiceId}"]`);
  assert.ok(billingLink && (billingLink.textContent ?? '').includes(`Open ${number} in Billing`));
  const downloadBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Download PDF') as HTMLButtonElement | undefined;
  assert.ok(downloadBtn);
  await act(async () => { downloadBtn.click(); });
  assert.deepEqual(downloaded, [{ fileName: voidComposite.fileName, sha: voidComposite.sha256 }]);

  // Switch to separate Draw packet view via "View Draw packet" and return via "Back to invoice".
  const voidPacket = ok<DrawPaperFile>(call('paper.draw', { jobId, drawId, preview: true }));
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0]) => {
    assert.equal(String(url), '/api/operations/paper.draw');
    return new Response(JSON.stringify({ ok: true, operation: 'paper.draw', result: voidPacket }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  const realCreateObjectURL = URL.createObjectURL;
  const realRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:packet-logo';
  URL.revokeObjectURL = () => undefined;
  t.after(() => {
    URL.createObjectURL = realCreateObjectURL;
    URL.revokeObjectURL = realRevokeObjectURL;
  });
  const packetBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'View Draw packet') as HTMLButtonElement | undefined;
  assert.ok(packetBtn);
  await act(async () => {
    packetBtn.click();
  });
  await waitFor(() => host.querySelectorAll('.paper-preview svg').length === 4, () => `4 Draw packet pages (${host.textContent ?? ''})`);
  assert.equal(host.querySelectorAll('.paper-preview svg').length, 4, 'separate Draw packet renders 4 packet pages');
  const backBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Back to invoice') as HTMLButtonElement | undefined;
  assert.ok(backBtn);
  await act(async () => {
    reads.push(Promise.resolve({ ok: true, value: voidComposite }));
    backBtn.click();
    await flush();
  });
  assert.equal(host.querySelectorAll('.paper-preview svg').length, 5, 'returning to invoice renders all 5 composite pages');

  // 2. Corrupted bytes or server error shows named retryable failure with NO silent fallback to InvoiceFace, and recovers on Retry.
  let failOnce = true;
  await act(async () => {
    rootNode.render(createElement(KeptInvoicePaper, {
      invoiceId, cacheKey: 'retry-check', expectedStatus: 'void', expectedLayout: 'draw-invoice',
      readPaper: async (): Promise<ReadOutcome<DrawPaperFile>> => {
        if (failOnce) {
          failOnce = false;
          return { ok: false, code: 'paper_file_damaged', message: 'The kept PDF is damaged.' };
        }
        return { ok: true, value: voidComposite };
      },
      logoUrlFor: fakeLogoUrl,
      onDownload: () => undefined,
    }));
    await flush();
  });
  const alert = host.querySelector('[role="alert"]');
  assert.ok(alert && (alert.textContent ?? '').includes('The kept PDF is damaged.'));
  assert.equal(alert.getAttribute('data-error-code'), 'paper_file_damaged');
  assert.equal(host.querySelectorAll('.paper-preview svg').length, 0);
  assert.equal(host.querySelectorAll('.invoice-face').length, 0);
  const retryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Retry') as HTMLButtonElement | undefined;
  assert.ok(retryBtn);
  await act(async () => { retryBtn.click(); await flush(); });
  assert.equal(host.querySelectorAll('.paper-preview svg').length, 5);
});

test('Billing InvoiceScreen renders kept Draw composite (issued and void) with paperView kept and preserves legacy Draw InvoiceFace', async (t) => {
  const { call, invoiceId, number, issuedComposite } = seedDrawComposite(t);
  const fetchCalls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const operation = String(url).replace(/^\/api\/operations\//, '');
    fetchCalls.push(operation);
    const { input } = JSON.parse(String(options?.body)) as { input: Record<string, unknown> };
    const answer = call(operation, input);
    return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 500, headers: { 'content-type': 'application/json' } });
  });
  const realCreateObjectURL = URL.createObjectURL;
  const realRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:synthetic-logo';
  URL.revokeObjectURL = () => undefined;
  t.after(() => {
    URL.createObjectURL = realCreateObjectURL;
    URL.revokeObjectURL = realRevokeObjectURL;
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const rootNode = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => { rootNode.unmount(); });
    host.remove();
  });

  await act(async () => {
    rootNode.render(createElement(InvoiceScreen, {
      invoiceId,
      jobIds: [],
      send: async () => ({ ok: false as const, kind: 'refused' as const, code: 'unused', message: 'unused', details: {} }),
    }));
  });
  await waitFor(() => host.querySelectorAll('.paper-preview svg').length === 5, () => `5 composite pages (${host.textContent ?? ''})`);

  assert.ok(fetchCalls.includes('paper.invoice'), 'Billing fetches kept Draw composite via paper.invoice');
  const svgs = [...host.querySelectorAll('.paper-preview svg')];
  assert.equal(svgs.length, 5, 'Billing renders all 5 pages of the kept Draw composite');
  assert.equal(svgs[0]!.querySelectorAll('image').length, 0, 'leading invoice page has no logo');
  assert.ok(svgs[1]!.querySelectorAll('image').length >= 1, 'trailing packet cover carries frozen logo');
  assert.equal(host.querySelectorAll('.invoice-face').length, 0, 'does not render legacy web InvoiceFace for kept composite');
  const buttons = [...host.querySelectorAll('button')].map((b) => b.textContent);
  assert.equal(buttons.includes('Print'), false, 'Print is hidden when paperView is kept');
  assert.equal(buttons.includes('Download PDF'), true, 'Download PDF downloads composite');
  assert.equal(buttons.includes('Download Draw packet'), true, 'separate Download Draw packet stays in Billing header');
  assert.match(host.textContent ?? '', new RegExp(`Fingerprint [a-f0-9]{12}`));
  assert.ok(issuedComposite.sha256.length === 64);
  assert.ok(number.startsWith('INV-'));

  // Legacy Draw invoice (no paperView): renders InvoiceFace + Print + Download Draw packet and never calls paper.invoice.
  const legacyCalls: string[] = [];
  const legacyViewAnswer = call('billing.get_invoice', { invoiceId });
  assert.equal(legacyViewAnswer.ok, true);
  const legacyView = structuredClone(legacyViewAnswer.result as Record<string, unknown>);
  delete legacyView.paperView;
  delete legacyView.paperSha256;
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const operation = String(url).replace(/^\/api\/operations\//, '');
    legacyCalls.push(operation);
    if (operation === 'billing.get_invoice') {
      return new Response(JSON.stringify({ ok: true, operation, result: legacyView }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    const { input } = JSON.parse(String(options?.body)) as { input: Record<string, unknown> };
    const answer = call(operation, input);
    return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 500, headers: { 'content-type': 'application/json' } });
  });
  await act(async () => {
    rootNode.render(createElement(InvoiceScreen, {
      key: 'legacy',
      invoiceId,
      jobIds: [],
      send: async () => ({ ok: false as const, kind: 'refused' as const, code: 'unused', message: 'unused', details: {} }),
    }));
  });
  await waitFor(() => host.querySelectorAll('.invoice-face').length === 1, () => `legacy InvoiceFace (${host.textContent ?? ''})`);
  assert.equal(legacyCalls.includes('paper.invoice'), false, 'legacy Draw invoice must not call paper.invoice');
  assert.equal(host.querySelectorAll('.invoice-face').length, 1, 'legacy Draw renders InvoiceFace');
  assert.equal(host.querySelectorAll('.paper-preview svg').length, 0);
  const legacyButtons = [...host.querySelectorAll('button')].map((b) => b.textContent);
  assert.equal(legacyButtons.includes('Print'), true, 'legacy Draw keeps Print');
  assert.equal(legacyButtons.includes('Download Draw packet'), true, 'legacy Draw with packetPaper keeps Download Draw packet');
});

test('working DraftPaperView renders Han/Latin Extended fallback preview, matches server paper.draw bytes on Download PDF, and surfaces actionable error on unsupported Unicode', async (t) => {
  const { progress } = workedDrawPaper();
  const directory = mkdtempSync(join(tmpdir(), 'projects-draft-packet-view-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'person' } as const;
  const now = () => '2041-04-07T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, now);
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));

  const book = structuredClone(progress);
  book.jobLabel = '松木屋頂 — Łukasz Řezivo';
  book.lines[0]!.label = '松木木材 Řezivo';
  const draft = book.draws.find((item) => item.drawId === 'second')!;
  draft.entries[0]!.note = '備註：木材與 Łukasz Řezivo';

  drawsStoreFor(store).create(book.jobId, { requestId: 'seed-uni', contentHash: 'seed-uni', meta: { actor, operation: 'seed', at: now() } },
    () => ({ book, data: null }));
  const serverPdf = ok<DrawPaperFile>(call('paper.draw', { jobId: book.jobId, drawId: 'second' }));

  // Intercept browser FontFace registration and asset fetches so DraftPaperView + renderBrowserDrawPaper run cleanly in happy-dom.
  const prevFontFace = (globalThis as { FontFace?: unknown }).FontFace;
  const prevFonts = (document as unknown as { fonts?: unknown }).fonts;
  (globalThis as { FontFace?: unknown }).FontFace = class FakeFontFace {
    async load() { return this; }
  };
  Object.defineProperty(document, 'fonts', { value: { add() {} }, configurable: true });
  t.after(() => {
    if (prevFontFace === undefined) Reflect.deleteProperty(globalThis, 'FontFace');
    else (globalThis as { FontFace?: unknown }).FontFace = prevFontFace;
    Object.defineProperty(document, 'fonts', { value: prevFonts, configurable: true });
  });

  const downloadedBlobs: Uint8Array[] = [];
  const realCreateObjectURL = URL.createObjectURL;
  const realRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = (blob: Blob) => {
    void blob.arrayBuffer().then((buf) => downloadedBlobs.push(new Uint8Array(buf)));
    return 'blob:draft-draw-pdf';
  };
  URL.revokeObjectURL = () => undefined;
  t.after(() => {
    URL.createObjectURL = realCreateObjectURL;
    URL.revokeObjectURL = realRevokeObjectURL;
  });

  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const raw = String(url);
    if (raw.includes('.ttf')) {
      const match = /([A-Za-z0-9_-]+\.ttf)/.exec(raw);
      assert.ok(match, `unexpected font asset URL: ${raw}`);
      const bytes = readFileSync(join(root, 'src', 'documents', 'fonts', match[1]!));
      return new Response(bytes, { status: 200, headers: { 'content-type': 'font/ttf' } });
    }
    const operation = raw.replace(/^\/api\/operations\//, '');
    const { input } = JSON.parse(String(options?.body)) as { input: Record<string, unknown> };
    const answer = call(operation, input);
    return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 422, headers: { 'content-type': 'application/json' } });
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const rootNode = createRoot(host as unknown as Element);
  t.after(async () => {
    await act(async () => { rootNode.unmount(); });
    host.remove();
  });

  await act(async () => {
    rootNode.render(createElement(PacketView, { book, draw: draft }));
  });
  await waitFor(() => host.querySelectorAll('.paper-preview svg').length >= 2, () => `draft SVG preview (${host.textContent ?? ''})`);

  // Preview uses positioned fallback <tspan> runs with Projects Han Core / Projects Latin font families.
  const tspans = [...host.querySelectorAll('.paper-preview svg tspan')];
  assert.ok(tspans.some((el) => el.getAttribute('font-family') === 'Projects Han Core'), 'preview must render Han fallback font runs');
  assert.ok(tspans.some((el) => el.getAttribute('font-family') === 'Projects Latin'), 'preview must render Latin Extended fallback font runs');

  // Download PDF button renders browser PDF byte-identical to server paper.draw.
  const downloadBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Download PDF') as HTMLButtonElement | undefined;
  assert.ok(downloadBtn);
  await act(async () => { downloadBtn.click(); });
  await waitFor(() => downloadedBlobs.length === 1, () => `downloaded PDF blob (${host.textContent ?? ''})`);
  assert.equal(sha256(downloadedBlobs[0]!), serverPdf.sha256, 'browser Download PDF must match server paper.draw byte-for-byte');

  // Unsupported Unicode scalar in working draft surfaces actionable alert instead of garbling.
  const badBook = structuredClone(book);
  badBook.draws.find((item) => item.drawId === 'second')!.entries[0]!.note = 'Unsupported emoji 😀';
  const badDraft = badBook.draws.find((item) => item.drawId === 'second')!;
  await act(async () => {
    rootNode.render(createElement(PacketView, { book: badBook, draw: badDraft }));
  });
  await waitFor(() => Boolean(host.querySelector('[role="alert"]')), () => `unsupported text alert (${host.textContent ?? ''})`);
  const alertText = host.querySelector('[role="alert"]')?.textContent ?? '';
  assert.match(alertText, /U\+1F600/);
  assert.match(alertText, /source text is still saved/i);
});
