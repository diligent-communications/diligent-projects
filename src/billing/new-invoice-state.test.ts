import assert from 'node:assert/strict';
import test from 'node:test';
import {
  emptyInvoiceFields, invoiceDialogView, invoiceWrite, sendInvoiceRequest, stagedCustomerId, transitionInvoice,
  type InvoiceDialogEvent, type InvoiceDialogState,
} from './new-invoice-state.ts';
import type { InvoiceView } from './http-transport.ts';

const lose = { ok: false, kind: 'unconfirmed', code: 'server_unreachable', message: 'No answer.', details: {} } as const;
const stop = { ok: false, kind: 'refused', code: 'unknown_job', message: 'No such job.', details: {} } as const;
const refuse = { ok: false, kind: 'refused', code: 'invalid_input', message: 'Missing description.', details: { field: 'initial.lines.0.description' } } as const;
const result = { invoice: { invoiceId: 'syn-invoice' } } as InvoiceView;
const saved = { ok: true, data: result, revision: 1, replayed: false } as const;
const staged = { name: 'Synthetic Customer', phone: '', email: '', billingAddress: '' };
const draft = { ...emptyInvoiceFields, tax: '0', memo: 'Synthetic memo', lines: [
  { lineId: 'syn-line', description: 'Synthetic line', quantity: '', unitPrice: '', amount: '10.00' },
] };

test('invoice create transition and rendered actions cover every state and event', () => {
  const events = [
    { type: 'field', field: 'memo', value: 'Changed' },
    { type: 'add-line', lineId: 'new-line' },
    { type: 'line', lineId: 'syn-line', field: 'amount', value: '12.34' },
    { type: 'remove-line', lineId: 'syn-line' },
    { type: 'open-customer' },
    { type: 'customer-field', field: 'name', value: 'Synthetic Other' },
    { type: 'back' },
    { type: 'submit', requestId: 'syn-submit' },
    { type: 'answer', answer: saved },
    { type: 'answer', answer: lose },
    { type: 'answer', answer: stop },
    { type: 'answer', answer: refuse },
    { type: 'retry' },
    { type: 'close' },
  ] satisfies InvoiceDialogEvent[];
  type Kind = InvoiceDialogState['phase']['kind'];
  const table: { phase: InvoiceDialogState['phase']; targets: Kind[]; actions: (string | null)[] }[] = [
    { phase: { kind: 'editing' }, targets: ['editing', 'editing', 'editing', 'editing', 'customer', 'editing', 'editing', 'sending', 'editing', 'editing', 'editing', 'editing', 'editing', 'closed'], actions: ['Cancel', 'Create'] },
    { phase: { kind: 'customer', fields: staged }, targets: ['customer', 'customer', 'customer', 'customer', 'customer', 'customer', 'editing', 'editing', 'customer', 'customer', 'customer', 'customer', 'customer', 'closed'], actions: ['Back', 'Use customer'] },
    { phase: { kind: 'sending', body: 'stored', retry: false }, targets: ['sending', 'sending', 'sending', 'sending', 'sending', 'sending', 'sending', 'sending', 'done', 'unconfirmed', 'stopped', 'editing', 'sending', 'sending'], actions: ['Cancel', 'Create'] },
    { phase: { kind: 'unconfirmed', body: 'stored', message: lose.message }, targets: ['unconfirmed', 'unconfirmed', 'unconfirmed', 'unconfirmed', 'unconfirmed', 'unconfirmed', 'unconfirmed', 'unconfirmed', 'unconfirmed', 'unconfirmed', 'unconfirmed', 'unconfirmed', 'sending', 'closed'], actions: ['Close', 'Retry'] },
    { phase: { kind: 'sending', body: 'stored', retry: true }, targets: ['sending', 'sending', 'sending', 'sending', 'sending', 'sending', 'sending', 'sending', 'done', 'unconfirmed', 'stopped', 'editing', 'sending', 'sending'], actions: ['Close', 'Retry'] },
    { phase: { kind: 'stopped', message: stop.message }, targets: [...Array<Kind>(13).fill('stopped'), 'closed'], actions: ['Close', null] },
    { phase: { kind: 'done' }, targets: Array<Kind>(14).fill('done'), actions: [null, null] },
    { phase: { kind: 'closed' }, targets: Array<Kind>(14).fill('closed'), actions: [null, null] },
  ];
  for (const { phase, targets, actions } of table) {
    const state = { phase, draft };
    const view = invoiceDialogView(state);
    assert.deepEqual([view.dismiss, view.primary], actions);
    assert.equal(view.pending, phase.kind === 'sending');
    for (const [index, event] of events.entries()) {
      const next = transitionInvoice(state, event);
      const label = `${phase.kind} / ${event.type} #${index}`;
      assert.equal(next.phase.kind, targets[index], label);
      assert.equal(invoiceWrite(state, next) !== null, phase.kind !== 'sending' && next.phase.kind === 'sending', label);
      if (!(phase.kind === 'editing' && index < 4) && !(phase.kind === 'customer' && event.type === 'submit')) {
        assert.strictEqual(next.draft, draft, label);
      }
      if (phase.kind === 'stopped' && event.type !== 'close') assert.strictEqual(next, state, label);
    }
  }
});

test('local staging preserves the invoice and only the final Create sends a request', () => {
  const original: InvoiceDialogState = { draft: { ...draft, customerId: 'existing' }, phase: { kind: 'editing' } };
  let customer = transitionInvoice(original, { type: 'open-customer' });
  const empty = transitionInvoice(customer, { type: 'submit' });
  assert.equal(invoiceDialogView(empty).problem?.field, 'name');
  customer = transitionInvoice(empty, { type: 'customer-field', field: 'name', value: staged.name });
  const back = transitionInvoice(customer, { type: 'back' });
  assert.strictEqual(back.draft, original.draft);
  assert.equal(back.draft.customerId, 'existing');
  const revisit = transitionInvoice(back, { type: 'open-customer' });
  assert.ok(revisit.phase.kind === 'customer');
  assert.deepEqual(revisit.phase.fields, staged);
  const next = transitionInvoice(customer, { type: 'submit' });
  assert.equal(invoiceWrite(customer, next), null);
  assert.equal(next.draft.customerId, stagedCustomerId);
  assert.equal(next.draft.memo, original.draft.memo);
  assert.deepEqual(next.draft.lines, original.draft.lines);
  const sending = transitionInvoice(next, { type: 'submit', requestId: 'syn-staged' });
  const { input } = JSON.parse(invoiceWrite(next, sending)!);
  assert.equal(input.customerId, undefined);
  assert.deepEqual(input.initial.newCustomer, staged);
  const invalid = transitionInvoice(sending, { type: 'answer', answer: { ...refuse, details: { field: 'initial.newCustomer.email' } } });
  assert.equal(invoiceDialogView(invalid).problem?.field, 'email');
  assert.deepEqual(invalid.draft, next.draft);
});

test('Retry uses the first serialized request and blocks another send or dismissal while pending', async () => {
  const original: InvoiceDialogState = { draft, phase: { kind: 'editing' } };
  const sent = transitionInvoice(original, { type: 'submit', requestId: 'syn-replay' });
  assert.strictEqual(transitionInvoice(sent, { type: 'submit', requestId: 'second' }), sent);
  assert.strictEqual(transitionInvoice(sent, { type: 'close' }), sent);
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(url, '/api/operations/billing.create_invoice');
    calls.push(String(init?.body));
    if (calls.length === 1) throw new TypeError('Synthetic lost reply');
    return Response.json({ ok: true, result: { data: result, revision: 1, replayed: true } });
  };
  const first = invoiceWrite(original, sent)!;
  const waiting = transitionInvoice(sent, { type: 'answer', answer: await sendInvoiceRequest(first, fetcher) });
  assert.equal(invoiceDialogView(waiting).primary, 'Retry');
  assert.strictEqual(transitionInvoice(waiting, { type: 'field', field: 'memo', value: 'Unsaved change' }), waiting);
  const retry = transitionInvoice(waiting, { type: 'retry' });
  const reply = await sendInvoiceRequest(invoiceWrite(waiting, retry)!, fetcher);
  assert.deepEqual(calls, [first, first]);
  assert.deepEqual(JSON.parse(first).actor, { kind: 'person' });
  assert.equal(JSON.parse(first).input.requestId, 'syn-replay');
  assert.ok(reply.ok && reply.replayed);
  assert.equal(transitionInvoice(retry, { type: 'answer', answer: reply }).phase.kind, 'done');
  const correction = transitionInvoice(sent, { type: 'answer', answer: refuse });
  assert.equal(invoiceDialogView(correction).problem?.field, 'syn-line-description');
  const edited = transitionInvoice(correction, { type: 'line', lineId: 'syn-line', field: 'description', value: 'Corrected' });
  const correctedBody = invoiceWrite(edited, transitionInvoice(edited, { type: 'submit', requestId: 'unused' }))!;
  assert.notEqual(correctedBody, first);
  assert.equal(JSON.parse(correctedBody).input.requestId, 'syn-replay');
});
