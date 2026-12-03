import assert from 'node:assert/strict';
import test from 'node:test';
import { totalsRows, taxRateText } from './display.ts';
import { callBillingOperation, createBillingWriter, createDocumentsWriter, readBilling, writeOutcome, type BillingAnswer } from './http-transport.ts';

type Call = { url: string; body: { input: Record<string, unknown>; actor: { kind: string } } };

function fakeFetch(answers: (BillingAnswer | 'lost')[], calls: Call[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    const next = answers.shift();
    if (next === undefined || next === 'lost') throw new TypeError('network down');
    return new Response(JSON.stringify(next), { status: next.ok ? 200 : 422, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const refused = (code: string, message: string, details: Record<string, unknown> = {}): BillingAnswer => ({ ok: false, operation: 'billing.x', error: { code, message, details } });

test('every call goes to the catalog as billing.<name>, recorded as a person', async () => {
  const calls: Call[] = [];
  await callBillingOperation('list_invoices', { status: 'void' }, fakeFetch([{ ok: true, operation: 'billing.list_invoices', result: { invoices: [] } }], calls));
  assert.equal(calls[0]!.url, '/api/operations/billing.list_invoices');
  assert.deepEqual(calls[0]!.body, { input: { status: 'void' }, actor: { kind: 'person' } });
});

test('a read answers ok with the view, or failed with the server message (never an empty value)', async () => {
  const ok = await readBilling<{ invoices: unknown[] }>('list_invoices', {}, fakeFetch([{ ok: true, operation: 'billing.list_invoices', result: { invoices: [] } }]));
  assert.deepEqual(ok, { ok: true, value: { invoices: [] } });
  const lost = await readBilling('list_invoices', {}, fakeFetch(['lost']));
  assert.equal(lost.ok, false);
  assert.ok(!lost.ok && lost.code === 'server_unreachable' && /did not answer/.test(lost.message));
  const missing = await readBilling('get_invoice', { invoiceId: 'inv-none' }, fakeFetch([refused('unknown_invoice', 'No invoice inv-none.')]));
  assert.deepEqual(missing, { ok: false, code: 'unknown_invoice', message: 'No invoice inv-none.' });
});

test('write refusals map to stale (reload), refused (message by the control) and unconfirmed (lost answer)', () => {
  const stale = writeOutcome(refused('stale_base_revision', 'This invoice is at saved revision 4, not 3.', { serverRevision: 4 }));
  assert.ok(!stale.ok && stale.kind === 'stale' && stale.details.serverRevision === 4);
  const rule = writeOutcome(refused('tax_rate_missing', 'Choose a tax rate before issuing.'));
  assert.ok(!rule.ok && rule.kind === 'refused' && rule.message === 'Choose a tax rate before issuing.');
  const conflict = writeOutcome(refused('invoice_not_draft', 'This invoice is issued or void and cannot be edited.'));
  assert.ok(!conflict.ok && conflict.kind === 'refused');
  const lost = writeOutcome(refused('server_unreachable', 'The local API did not answer.'));
  assert.ok(!lost.ok && lost.kind === 'unconfirmed');
  const done = writeOutcome<{ id: string }>({ ok: true, operation: 'billing.issue_invoice', result: { status: 'accepted', replayed: true, revision: 3, data: { id: 'x' } } });
  assert.deepEqual(done, { ok: true, data: { id: 'x' }, revision: 3, replayed: true });
});

test('a write whose answer was lost is retried with the same request ID, and a definite answer forgets it', async () => {
  const calls: Call[] = [];
  const send = createBillingWriter(fakeFetch(['lost', { ok: true, operation: 'billing.issue_invoice', result: { revision: 2, data: {} } }, { ok: true, operation: 'billing.issue_invoice', result: { revision: 3, data: {} } }], calls));
  const input = { invoiceId: 'inv-1', baseRevision: 1 };
  const first = await send('issue_invoice', input);
  assert.ok(!first.ok && first.kind === 'unconfirmed');
  await send('issue_invoice', input);
  await send('issue_invoice', input);
  const ids = calls.map((call) => call.body.input.requestId);
  assert.equal(typeof ids[0], 'string');
  assert.equal(ids[1], ids[0], 'the retry replays the lost request');
  assert.notEqual(ids[2], ids[1], 'after a definite answer a new request gets a new ID');
  assert.equal(calls[0]!.url, '/api/operations/billing.issue_invoice');
});

test('draft totals with no tax rate show "Choose tax rate" and withhold the total: no zero anywhere', () => {
  const rows = totalsRows({ subtotalCents: 125_000, taxRateBps: null, taxCents: null, totalCents: null });
  assert.deepEqual(rows.map((row) => [row.label, row.value]), [
    ['Subtotal', '$1,250.00'],
    ['Tax', 'Choose tax rate'],
    ['This invoice', '—'],
  ]);
  assert.ok(rows.every((row) => !/\$0\.00/.test(row.value)));
  const zero = totalsRows({ subtotalCents: 125_000, taxRateBps: 0, taxCents: 0, totalCents: 125_000 });
  assert.deepEqual(zero.map((row) => row.value), ['$1,250.00', '$0.00', '$1,250.00'], '0% is a deliberate no-tax choice and shows $0.00');
  assert.equal(taxRateText(825), '8.25%');
  assert.equal(taxRateText(850), '8.5%');
  assert.equal(taxRateText(800), '8%');
});

test('a held Billing save is a definite refusal that keeps its request ID for the next unchanged try only', async () => {
  const calls: Call[] = [];
  const busy = refused('billing_save_busy', 'The change could not be saved because the Billing file is in use by another program. Nothing was saved. Try again.');
  const saved = { ok: true as const, operation: 'billing.update_settings', result: { revision: 3, data: {} } };
  const send = createBillingWriter(fakeFetch([busy, busy, saved, saved], calls));
  const input = { baseRevision: 2, business: { name: 'Synthetic Builder' } };
  const first = await send('update_settings', input);
  assert.ok(!first.ok && first.kind === 'refused' && first.code === 'billing_save_busy' && /in use by another program/.test(first.message));
  // A changed input is a different request; the held one keeps its own ID for its own next try.
  await send('update_settings', { ...input, business: { name: 'Synthetic Builder Two' } });
  await send('update_settings', input);
  await send('update_settings', input);
  const ids = calls.map((call) => call.body.input.requestId);
  assert.notEqual(ids[1], ids[0], 'a different input gets its own request ID');
  assert.equal(ids[2], ids[0], 'the unchanged try reuses the held request ID');
  assert.notEqual(ids[3], ids[2], 'after it saved, a new request gets a new ID');
});

test('a held logo publication is a definite refusal that keeps its request ID for the same file only', async () => {
  const calls: Call[] = [];
  const busy = refused('logo_save_busy', 'The logo could not be saved because its file is in use by another program. Nothing was saved. Try again.');
  const saved = { ok: true as const, operation: 'billing.set_logo', result: { revision: 3, data: {} } };
  const send = createBillingWriter(fakeFetch([busy, busy, saved, saved], calls));
  const upload = { baseRevision: 2, document: { fileName: 'synthetic.png', mediaType: 'image/png' }, documentBase64: 'iVBORw0KGgo=' };
  const first = await send('set_logo', upload);
  assert.ok(!first.ok && first.kind === 'refused' && first.code === 'logo_save_busy' && /in use by another program/.test(first.message));
  await send('set_logo', { ...upload, document: { fileName: 'other.png', mediaType: 'image/png' } });
  await send('set_logo', upload);
  await send('set_logo', upload);
  const ids = calls.map((call) => call.body.input.requestId);
  assert.notEqual(ids[1], ids[0], 'a different file is a different request');
  assert.equal(ids[2], ids[0], 'the same file again reuses the held request ID');
  assert.notEqual(ids[3], ids[2], 'after it saved, a new request gets a new ID');
});

test('a held document wording file keeps its request ID for the next unchanged try, in the Billing and Documents writers', async () => {
  const busy = refused('wording_save_busy', 'The document wording file could not be set up because Windows is still using it. Try again shortly.');
  for (const [name, create, input] of [
    ['update_settings', createBillingWriter, { baseRevision: 2, business: { name: 'Synthetic Builder' } }],
    ['update_settings', createDocumentsWriter, { baseRevision: 1, waiverOnEveryDraw: true }],
  ] as const) {
    const calls: Call[] = [];
    const saved = { ok: true as const, operation: `x.${name}`, result: { revision: 3, data: {} } };
    const send = create(fakeFetch([busy, busy, saved, saved], calls));
    const first = await send(name, input);
    assert.ok(!first.ok && first.kind === 'refused' && first.code === 'wording_save_busy' && /could not be set up/.test(first.message));
    await send(name, { ...input, baseRevision: 9 });
    await send(name, input);
    await send(name, input);
    const ids = calls.map((call) => call.body.input.requestId);
    assert.notEqual(ids[1], ids[0], 'a changed input gets its own request ID');
    assert.equal(ids[2], ids[0], 'the unchanged try reuses the held request ID');
    assert.notEqual(ids[3], ids[2], 'after it saved, a new request gets a new ID');
  }
});
