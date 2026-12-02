import assert from 'node:assert/strict';
import test from 'node:test';
import { openRecordSigned, recordSignedRefusal, recordSignedView, requestedRecordWrite, transitionRecordSigned,
  type RecordSignedEvent, type RecordSignedState } from './record-signed-state.ts';
import type { RecordAcceptance, RecordSignedRequest } from './contract-transport.ts';

const file = new File(['signed'], 'signed.pdf', { type: 'application/pdf' });
const chosen = new File(['new signed copy'], 'other.pdf', { type: 'application/pdf' });
const draft = { signedBy: 'Synthetic Customer', signedOn: '2020-02-29', file };
const paper = { acceptedRevision: 8, packetDigest: 'digest-a' };
const movedPaper = { acceptedRevision: 9, packetDigest: 'digest-b' };
const request: RecordSignedRequest = {
  jobId: 'synthetic-job', baseRevision: 9, requestId: 'req-1', estimateRevision: 8,
  signedBy: draft.signedBy, signedOn: draft.signedOn, documentBase64: 'c2lnbmVk',
};
const fieldRefusal = recordSignedRefusal('signed_date_invalid', 'Check the date.');
const noAnswer = { kind: 'no-answer', message: 'The local API did not answer.' } as const;

const events = {
  name: { type: 'field', name: 'signedBy', value: 'Other Synthetic Customer' },
  date: { type: 'field', name: 'signedOn', value: '2020-03-01' },
  choose: { type: 'file', file: chosen },
  clear: { type: 'file' },
  openingPaper: { type: 'paper', paper },
  otherPaper: { type: 'paper', paper: movedPaper },
  noPaper: { type: 'paper', paper: null },
  submit: { type: 'submit' },
  dispatched: { type: 'dispatched' },
  preparationRefused: { type: 'preparation-refused', refusal: fieldRefusal },
  signed: { type: 'answer', request, answer: { kind: 'signed' } },
  fieldRefused: { type: 'answer', request, answer: fieldRefusal },
  staleAcceptance: { type: 'answer', request, answer: recordSignedRefusal('estimate_revision_changed', 'Acceptance changed.') },
  staleBook: { type: 'answer', request, answer: recordSignedRefusal('stale_base_revision', 'Book changed.') },
  alreadySigned: { type: 'answer', request, answer: recordSignedRefusal('contract_already_signed', 'Already signed.') },
  noAnswer: { type: 'answer', request, answer: noAnswer },
  retry: { type: 'retry' },
  close: { type: 'close' },
} satisfies Record<string, RecordSignedEvent>;

type Mode = 'editing' | 'preparing' | 'submitting' | 'unconfirmed' | 'retrying' | 'stopped' | 'done' | 'closed';
const views = {
  editing: ['Cancel', 'Record signed', true, true, false, false, null],
  preparing: ['Cancel', 'Record signed', false, false, true, true, 'submit'],
  submitting: ['Cancel', 'Record signed', false, false, true, true, null],
  unconfirmed: ['Close', 'Retry', true, false, false, true, null],
  retrying: ['Close', 'Retry', false, false, true, true, 'retry'],
  stopped: ['Close', null, false, false, false, true, null],
  done: [null, null, false, false, false, true, null],
  closed: [null, null, false, false, false, true, null],
} satisfies Record<Mode, readonly unknown[]>;

type EventName = keyof typeof events;
const rows = [
  ['editing', { otherPaper: 'stopped', noPaper: 'stopped', submit: 'preparing', close: 'closed' }],
  ['preparing', { otherPaper: 'stopped', noPaper: 'stopped', dispatched: 'submitting', preparationRefused: 'editing' }],
  ['submitting', { otherPaper: 'stopped', noPaper: 'stopped', signed: 'done', fieldRefused: 'editing',
    staleAcceptance: 'stopped', staleBook: 'stopped', alreadySigned: 'stopped', noAnswer: 'unconfirmed' }],
  ['unconfirmed', { otherPaper: 'stopped', noPaper: 'stopped', retry: 'retrying', close: 'closed' }],
  ['retrying', { otherPaper: 'stopped', noPaper: 'stopped', signed: 'done', fieldRefused: 'editing',
    staleAcceptance: 'stopped', staleBook: 'stopped', alreadySigned: 'stopped', noAnswer: 'unconfirmed' }],
  ['stopped', { close: 'closed' }],
  ['done', { close: 'closed' }],
  ['closed', {}],
] satisfies [Mode, Partial<Record<EventName, Mode>>][];

function fixtures(acceptance: RecordAcceptance): Record<Mode, RecordSignedState> {
  const editing = openRecordSigned(acceptance, paper, request.requestId, draft);
  const preparing = transitionRecordSigned(editing, events.submit);
  const submitting = transitionRecordSigned(preparing, events.dispatched);
  const unconfirmed = transitionRecordSigned(submitting, events.noAnswer);
  const retrying = transitionRecordSigned(unconfirmed, events.retry);
  const stopped = transitionRecordSigned(unconfirmed, events.otherPaper);
  const done = transitionRecordSigned(submitting, events.signed);
  const closed = transitionRecordSigned(stopped, events.close);
  return { editing, preparing, submitting, unconfirmed, retrying, stopped, done, closed };
}

function mode(state: RecordSignedState): Mode {
  if (state.closed) return 'closed';
  const { phase } = state;
  if (phase.kind === 'submitting' && !phase.sent) return 'preparing';
  if (phase.kind === 'unconfirmed' && phase.retrying) return 'retrying';
  return phase.kind;
}

test('every Record signed state handles every event, preserving the opening acceptance and the held draft', () => {
  for (const amountCents of [125_000, undefined]) {
    const acceptance = { jobId: request.jobId, baseRevision: request.baseRevision, ...paper, amountCents };
    const states = fixtures(acceptance);
    for (const [from, changes] of rows) {
      for (const [name, event] of Object.entries(events) as [EventName, RecordSignedEvent][]) {
        const label = `${from} × ${name}`;
        const next = transitionRecordSigned(states[from], event);
        const expected = (changes as Partial<Record<EventName, Mode>>)[name] ?? from;
        assert.equal(mode(next), expected, label);
        assert.equal(next.acceptance, acceptance, label);
        assert.equal(next.acceptance.amountCents, amountCents, label);
        assert.equal(next.requestId, request.requestId, label);
        const edited = from === 'editing' && (event.type === 'field' || event.type === 'file');
        const expectedDraft = edited
          ? { ...draft, ...(event.type === 'field' ? { [event.name]: event.value } : { file: event.file }) }
          : draft;
        assert.deepEqual(next.draft, expectedDraft, label);
        assert.equal(next.draft.file, expectedDraft.file, label);
        if (!edited) assert.equal(next.draft, draft, label);
        if ((from === 'stopped' || from === 'closed') && expected === from) assert.equal(next, states[from], label);
        const view = recordSignedView(next);
        const write = requestedRecordWrite(next);
        const expectedView = [...views[expected]];
        if (name === 'clear' && edited) expectedView[3] = false;
        assert.deepEqual([view.dismiss, view.submit, view.canSubmit, view.canClear, view.pending, view.frozen, write?.kind ?? null],
          expectedView, label);
        if (write?.kind === 'retry') assert.equal(write.request, request, label);
      }
    }
  }
});
