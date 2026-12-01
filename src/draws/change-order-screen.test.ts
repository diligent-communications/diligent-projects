import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';
import { activeChangeOrderConfirmation, emptyContingencyForm, operationRequestFor, type ChangeOrderConfirmation } from './client.ts';
import { drawsScreenHooks } from './http-transport.ts';
import { sha256HexBytes } from './packet.ts';

let vite: ViteDevServer;
before(async () => {
  vite = await createServer({
    configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
});
after(async () => { await vite?.close(); });

test('confirmation only applies to its own order and while that order is eligible', () => {
  const approval: ChangeOrderConfirmation = { type: 'approve_change_order', changeOrderId: 'co-a', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30' };
  const order = { changeOrderId: 'co-a', status: 'draft' } as const;
  assert.equal(activeChangeOrderConfirmation(approval, order, false), approval);
  assert.equal(activeChangeOrderConfirmation(approval, { ...order, changeOrderId: 'co-b' }, false), null);
  assert.equal(activeChangeOrderConfirmation(approval, { ...order, status: 'approved' }, false), null);
  const voiding: ChangeOrderConfirmation = { type: 'void_change_order', changeOrderId: 'co-a', reason: 'Scope changed' };
  assert.equal(activeChangeOrderConfirmation(voiding, { ...order, status: 'approved' }, true), voiding);
  assert.equal(activeChangeOrderConfirmation(voiding, { ...order, status: 'approved' }, false), null);
  const removal: ChangeOrderConfirmation = { type: 'remove_change_order', changeOrderId: 'co-a' };
  assert.equal(activeChangeOrderConfirmation(removal, order, false), removal);
  assert.equal(activeChangeOrderConfirmation(removal, { ...order, changeOrderId: 'co-b' }, false), null);
  assert.equal(activeChangeOrderConfirmation(removal, { ...order, status: 'approved' }, true), null);
  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /key=\{JSON\.stringify\(\[draw\.drawId, paneOrder\.changeOrderId\]\)\}/);
  const pane = readFileSync(new URL('./ChangeOrderPane.tsx', import.meta.url), 'utf8');
  assert.match(pane, /<button type="button"[^>]+disabled=\{busy\}\s+onClick=\{async \(\) => \{ const refusal = await controls\.apply\(active\)/);
});

test('change-order refusals produce a message underneath only their own sheet row', async () => {
  const { changeOrderMessageRow } = await vite.ssrLoadModule('/src/draws/ChangeOrderPane.tsx') as typeof import('./ChangeOrderPane.tsx');
  const controls = {
    errors: { 'line:co-a': 'This order has already billed.' },
    setProblem: () => {},
    addRow: { form: { ...emptyContingencyForm(), error: 'Enter an amount.' }, edit: () => {}, discard: () => {}, add: () => {} },
  };
  assert.deepEqual(changeOrderMessageRow('line:co-b', controls), []);
  assert.deepEqual(changeOrderMessageRow('line:co-a', controls).map(({ key, fallback }) => [key, fallback]), [['line:co-a:change-order-message', 'This order has already billed.']]);
  assert.deepEqual(changeOrderMessageRow('change-orders-add', controls).map(({ key, fallback }) => [key, fallback]), [['change-orders-add:change-order-message', 'Enter an amount.']]);
});

test('signed copies go through the catalog and open only if the read matches the saved fingerprint', async () => {
  const bytes = new TextEncoder().encode('Synthetic signed copy');
  const sha256 = sha256HexBytes(bytes);
  const document = { fileName: 'signed-synthetic.txt', mediaType: 'text/plain', byteLength: bytes.length, sha256 };
  const bytesBase64 = Buffer.from(bytes).toString('base64');
  assert.deepEqual(operationRequestFor('job-synthetic', {
    command: { type: 'attach_change_order_document', changeOrderId: 'co-a', document }, requestId: 'req-a', baseRevision: 7, documentBytes: bytes,
  }), {
    name: 'draws.attach_change_order_document',
    input: { jobId: 'job-synthetic', requestId: 'req-a', baseRevision: 7, changeOrderId: 'co-a', documentBase64: bytesBase64, document: { fileName: document.fileName, mediaType: document.mediaType } },
  });
  const fetcher: typeof fetch = async (address, init) => {
    assert.equal(address, '/api/operations/draws.read_change_order_document');
    assert.deepEqual(JSON.parse(String(init?.body)), { input: { jobId: 'job-synthetic', changeOrderId: 'co-a' }, actor: { kind: 'person' } });
    return Response.json({ ok: true, result: { data: { document, sha256, bytesBase64 } } });
  };
  const { onReadChangeOrderDocument } = drawsScreenHooks('job-synthetic', fetcher);
  assert.deepEqual(await onReadChangeOrderDocument('co-a', sha256), { name: document.fileName, mediaType: document.mediaType, bytes });
  assert.equal(await onReadChangeOrderDocument('co-a', '0'.repeat(64)), null);
});
