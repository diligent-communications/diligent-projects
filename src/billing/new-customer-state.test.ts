import assert from 'node:assert/strict';
import test from 'node:test';
import {
  customerView, customerWrite, sendCustomerRequest, transitionCustomer,
  type CustomerAnswer, type CustomerEvent, type CustomerState,
} from './new-customer-state.ts';

const draft = { name: 'Synthetic Customer', phone: '555-0101', email: 'sample@example.invalid', billingAddress: '10 Sample Lane' };
const opening: CustomerState = { draft, target: { invoiceId: 'inv-sample', baseRevision: 3 }, phase: { kind: 'editing' } };
const refused = (code: string, kind: 'refused' | 'stale' | 'unconfirmed' = 'refused', field?: string): CustomerAnswer => ({
  ok: false, kind, code, message: code, details: field ? { field } : {},
});
const events = {
  field: { type: 'field', field: 'name', value: 'Another Synthetic Customer' },
  submit: { type: 'submit', requestId: 'customer-sample' },
  retry: { type: 'retry' },
  close: { type: 'close' },
  noAnswer: { type: 'answer', answer: refused('server_unreachable', 'unconfirmed') },
  busy: { type: 'answer', answer: refused('store_busy') },
  invalidName: { type: 'answer', answer: refused('invalid_input', 'refused', 'name') },
  stale: { type: 'answer', answer: refused('stale_base_revision', 'stale') },
  issuedOrVoid: { type: 'answer', answer: refused('invoice_not_draft') },
  created: { type: 'answer', answer: { ok: true, revision: 4, replayed: false, data: { customer: { ...draft, customerId: 'cus-sample', revision: 1 } } } },
} satisfies Record<string, CustomerEvent>;

const sending = transitionCustomer(opening, events.submit);
const unconfirmed = transitionCustomer(sending, events.noAnswer);
const states = {
  editing: opening,
  sending,
  unconfirmed,
  retrying: transitionCustomer(unconfirmed, events.retry),
  stopped: transitionCustomer(sending, events.stale),
  done: transitionCustomer(sending, events.created),
  closed: transitionCustomer(opening, events.close),
};
type Mode = keyof typeof states;
type Event = keyof typeof events;
const writeAnswers = { noAnswer: 'unconfirmed', busy: 'unconfirmed', invalidName: 'editing', stale: 'stopped', issuedOrVoid: 'stopped', created: 'done' } as const;
const rows: Record<Mode, Partial<Record<Event, Mode>>> = {
  editing: { submit: 'sending', close: 'closed' },
  sending: writeAnswers,
  unconfirmed: { retry: 'retrying', close: 'closed' },
  retrying: writeAnswers,
  stopped: { close: 'closed' },
  done: { close: 'closed' },
  closed: {},
};
const actions: Record<Mode, readonly unknown[]> = {
  editing: ['Cancel', 'Create', false, true],
  sending: ['Cancel', 'Create', true, false],
  unconfirmed: ['Close', 'Retry', false, false],
  retrying: ['Close', 'Retry', true, false],
  stopped: ['Close', null, false, false],
  done: [null, null, false, false],
  closed: [null, null, false, false],
};

test('every New customer state handles every event and requests writes only on submit or Retry', () => {
  for (const [mode, state] of Object.entries(states) as [Mode, CustomerState][]) {
    for (const [name, event] of Object.entries(events) as [Event, CustomerEvent][]) {
      const label = `${mode} × ${name}`;
      const next = transitionCustomer(state, event);
      const expected = rows[mode][name] ?? mode;
      assert.equal(next.phase.kind === 'sending' && next.phase.retry ? 'retrying' : next.phase.kind, expected, label);
      assert.equal(next.target, opening.target, label);
      assert.equal(next.requestId, expected === 'sending' && mode === 'editing' ? events.submit.requestId : state.requestId, label);
      if (mode === 'editing' && event.type === 'field') assert.deepEqual(next.draft, { ...draft, name: event.value }, label);
      else assert.equal(next.draft, draft, label);
      if (mode === expected && (mode === 'stopped' || mode === 'closed')) assert.equal(next, state, label);
      const { dismiss, primary, pending, editable } = customerView(next);
      assert.deepEqual([dismiss, primary, pending, editable], actions[expected], label);
      const write = customerWrite(state, next);
      assert.equal(Boolean(write), (mode === 'editing' && name === 'submit') || (mode === 'unconfirmed' && name === 'retry'), label);
      if (name === 'retry' && write && sending.phase.kind === 'sending') assert.equal(write, sending.phase.request, label);
      if (name === 'invalidName' && (mode === 'sending' || mode === 'retrying')) {
        assert.deepEqual(customerView(next).problem, { field: 'name', message: 'invalid_input' }, label);
      }
    }
  }
});

test('Retry transmits the first request body byte for byte after a lost answer', async () => {
  const first = customerWrite(opening, sending)!;
  const bodies: unknown[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(url, '/api/operations/billing.create_invoice_customer');
    bodies.push(init?.body);
    if (bodies.length === 1) throw new TypeError('Lost response');
    return Response.json({ ok: true, result: { revision: 4, replayed: true, data: events.created.answer.data } });
  };
  const lost = transitionCustomer(sending, { type: 'answer', answer: await sendCustomerRequest(first, fetcher) });
  const retry = customerWrite(lost, transitionCustomer(lost, events.retry))!;
  const replay = await sendCustomerRequest(retry, fetcher);
  assert.equal(replay.ok && replay.replayed, true);
  assert.deepEqual(bodies, [first.body, first.body]);
  assert.deepEqual(JSON.parse(first.body).input, { ...opening.target, ...draft, requestId: events.submit.requestId });
});
