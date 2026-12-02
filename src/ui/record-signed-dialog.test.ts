import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import type { ContractStatus } from '../draws/contract.ts';
import { messageForCode } from '../draws/model.ts';
import type { ContractStanding } from './contract-transport.ts';

let vite: ViteDevServer;
before(async () => {
  vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent',
    appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
});
after(async () => { await vite?.close(); });

type Dialog = typeof import('./RecordSignedDialog.tsx');

function standing(revision = 9, acceptedRevision: number | null = 8, status: ContractStatus = 'not_signed', packetDigest: string | null = 'digest-a'): ContractStanding {
  return { jobId: 'synthetic-job', revision, data: { status, acceptedRevision, packetDigest, signings: [] } };
}

function callsOf(fetcher: typeof fetch) {
  const calls: { url: string; body: { input?: Record<string, unknown>; actor?: unknown } | null }[] = [];
  const wrapped: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as { input?: Record<string, unknown>; actor?: unknown } : null;
    calls.push({ url, body });
    return fetcher(input, init);
  };
  return { calls, fetcher: wrapped };
}

function answered(read: ContractStanding, write: Response | 'lost', charge = 125_000) {
  let writes = 0;
  return callsOf(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/operations/contract.read')) return Response.json({ ok: true, result: read });
    if (url.endsWith('/api/operations/estimate.lock_status')) {
      return Response.json({ ok: true, result: { packet: { revision: read.data.acceptedRevision, contractorChargeCents: charge } } });
    }
    if (url.endsWith('/api/operations/contract.record_signed')) {
      writes += 1;
      if (write === 'lost') {
        if (writes === 1) throw new Error('lost answer');
        return saved();
      }
      return write;
    }
    throw new Error(`unexpected ${url}`);
  });
}

const saved = () => Response.json({ ok: true, result: { replayed: false } });
const refused = (code: string, message = messageForCode(code)) => Response.json({ ok: false, error: { code, message } });

test('Cancel and Escape write nothing, and Enter does not submit a half-filled form', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const { calls, fetcher } = answered(standing(), saved());
  assert.equal(dialog.recordSignedDismissAllowed(false), true);
  assert.equal(dialog.recordSignedDismissAllowed(true), false);
  assert.equal(dialog.recordSignedSaveAllowed(true, 'Synthetic Customer', '2020-02-29', 'none'), false);
  assert.equal(dialog.recordSignedSaveAllowed(false, '  ', '2020-02-29', 'none'), false);
  assert.equal(dialog.recordSignedSaveAllowed(false, 'Synthetic Customer', '', 'none'), false);
  const ignored = await dialog.submitRecordSigned({
    shown: standing(), draft: { signedBy: '', signedOn: '' }, requestId: 'req-1', fetcher,
  });
  assert.equal(ignored.kind, 'ignored');
  assert.deepEqual(calls, []);
  const html = renderToStaticMarkup(createElement(dialog.RecordSignedForm, {
    shown: standing(), amountCents: undefined, draft: { signedBy: '', signedOn: '' }, pending: false, retry: 'none',
    footer: '', field: null, onDraft: () => undefined, onClose: () => undefined, onSubmit: () => undefined,
  }));
  assert.match(html, /<button type="button" class="button">Cancel<\/button>/);
  assert.match(html, /<button type="submit"[^>]*disabled[^>]*>Record signed<\/button>/);
  assert.match(html, /class="accept-dialog form-dialog no-print record-signed-dialog"/);
  assert.match(html, /autofocus/);
  assert.equal(html.indexOf('autofocus') < html.indexOf('type="date"'), true);
});

test('the record signed dialog save path submits one contract.record_signed, with and without a file', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const draft = { signedBy: 'Synthetic Customer', signedOn: '2020-02-29' };
  const without = answered(standing(), saved());
  const plain = await dialog.submitRecordSigned({ shown: standing(), draft, requestId: 'req-1', fetcher: without.fetcher });
  assert.equal(plain.kind, 'saved');
  const [sent] = without.calls.filter((call) => call.url.endsWith('contract.record_signed'));
  assert.equal(without.calls.filter((call) => call.url.endsWith('contract.record_signed')).length, 1);
  assert.deepEqual(sent?.body?.actor, { kind: 'person' });
  assert.deepEqual(sent?.body?.input, {
    jobId: 'synthetic-job', baseRevision: 9, requestId: 'req-1', estimateRevision: 8,
    signedBy: 'Synthetic Customer', signedOn: '2020-02-29',
  });

  const file = new File(['signed'], 'signed.pdf', { type: 'application/pdf' });
  const withFile = answered(standing(), saved());
  const attached = await dialog.submitRecordSigned({
    shown: standing(), draft: { ...draft, file }, requestId: 'req-2', fetcher: withFile.fetcher,
  });
  assert.equal(attached.kind, 'saved');
  const input = withFile.calls.find((call) => call.url.endsWith('contract.record_signed'))?.body?.input;
  assert.equal(input?.requestId, 'req-2');
  assert.deepEqual(input?.document, { fileName: 'signed.pdf', mediaType: 'application/pdf' });
  assert.equal(Buffer.from(String(input?.documentBase64), 'base64').toString(), 'signed');
});

test('a future date is refused on its field and the typed values and chosen file stay', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const file = new File(['signed'], 'signed.pdf', { type: 'application/pdf' });
  const draft = { signedBy: 'Synthetic Customer', signedOn: '9999-01-01', file };
  const { fetcher } = answered(standing(), refused('signed_date_invalid'));
  const outcome = await dialog.submitRecordSigned({ shown: standing(), draft, requestId: 'req-1', fetcher });
  const next = dialog.applyRecordSave({
    shown: standing(), draft, requestId: 'req-1', amountCents: 125_000, pending: true, retry: 'none', attempt: null, refusal: null, footer: 'Saving…', field: null,
  }, outcome);
  assert.equal(next.requestId, 'req-1');
  assert.equal(next.draft.signedBy, 'Synthetic Customer');
  assert.equal(next.draft.signedOn, '9999-01-01');
  assert.equal(next.draft.file, file);
  assert.equal(next.field?.name, 'signedOn');
  assert.equal(next.field?.message, 'Enter a real signing date that is today or earlier.');
  assert.equal(next.footer, '');
  const html = renderToStaticMarkup(createElement(dialog.RecordSignedForm, {
    ...next, onDraft: () => undefined, onClose: () => undefined, onSubmit: () => undefined,
  }));
  const date = html.indexOf('value="9999-01-01"');
  const message = html.indexOf('Enter a real signing date that is today or earlier.');
  const copy = html.indexOf('signed.pdf');
  assert.equal(html.includes('value="Synthetic Customer"'), true);
  assert.equal(date < message && message < copy, true);
  assert.match(html.slice(html.lastIndexOf('<input', date), date), /type="date"/);
  assert.match(html.slice(html.lastIndexOf('<input', date), date), /aria-invalid="true"/);
});

test('a changed acceptance is shown and not written, then the next decision uses the new book', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const opened = standing();
  const moved = standing(10, 9, 'not_signed', 'digest-b');
  let reads = 0;
  const { calls, fetcher } = callsOf(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/operations/contract.read')) {
      reads += 1;
      return Response.json({ ok: true, result: reads === 1 ? moved : moved });
    }
    if (url.endsWith('/api/operations/estimate.lock_status')) {
      return Response.json({ ok: true, result: { packet: { revision: 9, contractorChargeCents: 250_000 } } });
    }
    if (url.endsWith('/api/operations/contract.record_signed')) return saved();
    throw new Error(`unexpected ${url}`);
  });
  const draft = { signedBy: 'Synthetic Customer', signedOn: '2020-02-29' };
  const first = await dialog.submitRecordSigned({ shown: opened, draft, requestId: 'req-1', fetcher });
  assert.equal(first.kind, 'review');
  if (first.kind !== 'review') return;
  // Changed assertion: a move found before the write is not described as a refreshed contract.
  assert.equal(first.footer, '');
  assert.equal(first.refusal, null);
  assert.equal(first.standing.revision, 10);
  assert.equal(first.standing.data.acceptedRevision, 9);
  assert.equal(first.amountCents, 250_000);
  assert.equal(calls.some((call) => call.url.endsWith('contract.record_signed')), false);
  const shown = dialog.applyRecordSave({
    shown: opened, draft, requestId: 'req-1', amountCents: 125_000, pending: false, retry: 'none', attempt: null, refusal: null, footer: '', field: null,
  }, first);
  assert.equal(shown.draft, draft);
  assert.equal(dialog.acceptanceLine(shown.shown.data.acceptedRevision, shown.amountCents), 'Accepted revision 9 · $2,500.00');
  const held = await dialog.submitRecordSigned({
    shown: shown.shown, draft: shown.draft, requestId: shown.requestId,
    paper: { acceptedRevision: 8, packetDigest: 'digest-a' }, fetcher,
  });
  assert.equal(held.kind, 'ignored');
  assert.equal(calls.some((call) => call.url.endsWith('contract.record_signed')), false);
  const second = await dialog.submitRecordSigned({
    shown: shown.shown, draft: shown.draft, requestId: shown.requestId,
    paper: { acceptedRevision: 9, packetDigest: 'digest-b' }, fetcher,
  });
  assert.equal(second.kind, 'saved');
  const input = calls.find((call) => call.url.endsWith('contract.record_signed'))?.body?.input;
  assert.equal(input?.baseRevision, 10);
  assert.equal(input?.estimateRevision, 9);
  assert.equal(input?.requestId, 'req-1');
});

test('an already signed contract is not written again, and a race keeps the original message', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const signed = standing(10, 8, 'signed_copy_pending');
  const before = answered(signed, saved());
  const draft = { signedBy: 'Synthetic Customer', signedOn: '2020-02-29' };
  const blocked = await dialog.submitRecordSigned({ shown: standing(), draft, requestId: 'req-1', fetcher: before.fetcher });
  assert.equal(blocked.kind, 'review');
  if (blocked.kind === 'review') assert.equal(blocked.footer, 'This accepted contract is already recorded as signed.');
  assert.equal(before.calls.some((call) => call.url.endsWith('contract.record_signed')), false);

  let reads = 0;
  const race = callsOf(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/operations/contract.read')) {
      reads += 1;
      return Response.json({ ok: true, result: reads === 1 ? standing() : signed });
    }
    if (url.endsWith('/api/operations/estimate.lock_status')) {
      return Response.json({ ok: true, result: { packet: { revision: 8, contractorChargeCents: 125_000 } } });
    }
    if (url.endsWith('/api/operations/contract.record_signed')) return refused('contract_already_signed');
    throw new Error(`unexpected ${url}`);
  });
  const raced = await dialog.submitRecordSigned({ shown: standing(), draft, requestId: 'req-1', fetcher: race.fetcher });
  assert.equal(raced.kind, 'review');
  if (raced.kind === 'review') {
    assert.equal(raced.footer, 'This accepted contract is already recorded as signed.');
    assert.equal(raced.standing.data.status, 'signed_copy_pending');
  }
  const kept = dialog.applyRecordSave({
    shown: standing(), draft, requestId: 'req-1', amountCents: 125_000, pending: true, retry: 'none', attempt: null, refusal: null, footer: 'Saving…', field: null,
  }, raced);
  assert.deepEqual(kept.draft, draft);
  assert.equal(race.calls.filter((call) => call.url.endsWith('contract.record_signed')).length, 1);
});

test('a lost answer stays unconfirmed, and Retry returns the same record through the same request id', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const draft = { signedBy: 'Synthetic Customer', signedOn: '2020-02-29' };
  const { calls, fetcher } = answered(standing(), 'lost');
  const first = await dialog.submitRecordSigned({ shown: standing(), draft, requestId: 'req-1', fetcher });
  assert.equal(first.kind, 'unconfirmed');
  if (first.kind !== 'unconfirmed') return;
  assert.equal(first.footer, 'The local API did not answer. Nothing was confirmed as saved.');
  assert.equal(first.attempt.requestId, 'req-1');
  const held = dialog.applyRecordSave({
    shown: standing(), draft, requestId: 'req-1', amountCents: 125_000, pending: true, retry: 'none', attempt: null, refusal: null, footer: 'Saving…', field: null,
  }, first);
  assert.equal(held.retry, 'resend');
  assert.equal(held.draft, draft);
  const html = renderToStaticMarkup(createElement(dialog.RecordSignedForm, {
    ...held, onDraft: () => undefined, onClose: () => undefined, onSubmit: () => undefined,
  }));
  assert.match(html, /The local API did not answer\. Nothing was confirmed as saved\./);
  assert.match(html, />Retry<\/button>/);
  assert.doesNotMatch(html, />Record signed<\/button>/);
  const second = await dialog.submitRecordSigned({
    shown: held.shown, draft: held.draft, requestId: held.requestId, retry: held.attempt, fetcher,
  });
  assert.equal(second.kind, 'saved');
  const ids = calls.filter((call) => call.url.endsWith('contract.record_signed')).map((call) => call.body?.input?.requestId);
  assert.deepEqual(ids, ['req-1', 'req-1']);
  assert.equal(calls.every((call) => /\/api\/operations\/(contract\.(read|record_signed)|estimate\.lock_status)$/.test(call.url)), true);
});

test('an empty or oversized copy is refused on the file field and the local API is not asked to sign', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const { calls, fetcher } = answered(standing(), saved());
  const empty = new File([], 'empty.pdf', { type: 'application/pdf' });
  const outcome = await dialog.submitRecordSigned({
    shown: standing(), draft: { signedBy: 'Synthetic Customer', signedOn: '2020-02-29', file: empty }, requestId: 'req-1', fetcher,
  });
  assert.equal(outcome.kind, 'refused');
  if (outcome.kind === 'refused') {
    assert.equal(outcome.field?.name, 'file');
    assert.equal(outcome.field?.message, 'File is empty (0 bytes). Choose a non-empty file.');
  }
  const huge = { size: 9_000_000, name: 'big.pdf', type: 'application/pdf' } as File;
  const over = await dialog.submitRecordSigned({
    shown: standing(), draft: { signedBy: 'Synthetic Customer', signedOn: '2020-02-29', file: huge }, requestId: 'req-1', fetcher,
  });
  assert.equal(over.kind, 'refused');
  if (over.kind === 'refused') assert.match(over.field?.message ?? '', /8 MB/);
  assert.equal(calls.some((call) => call.url.endsWith('contract.record_signed')), false);
});

function filled(dialog: Dialog, shown: ContractStanding, file: File) {
  return dialog.editRecordSignedDraft(dialog.openRecordSignedState(shown, 'req-1'), {
    signedBy: 'Synthetic Customer', signedOn: '2020-02-29', file,
  });
}

function formHtml(dialog: Dialog, state: { shown: ContractStanding; amountCents: number | null | undefined; draft: { signedBy: string; signedOn: string; file?: File }; pending: boolean; retry: 'none' | 'reread' | 'resend'; footer: string; field: { name: 'signedBy' | 'signedOn' | 'file'; message: string } | null; refusal: string | null; apiLost?: boolean; standingUnread?: boolean }, paper: { acceptedRevision: number | null; packetDigest: string | null } | null) {
  return renderToStaticMarkup(createElement(dialog.RecordSignedForm, {
    ...state, paper, onDraft: () => undefined, onClose: () => undefined, onSubmit: () => undefined,
  }));
}

test('Check again covers a moved paper before submit and a stale write whose paper never loads', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const file = new File(['signed'], 'signed.pdf', { type: 'application/pdf' });
  const opened = standing();
  const moved = standing(10, 9, 'not_signed', 'digest-b');
  const paperA = { acceptedRevision: 8, packetDigest: 'digest-a' };
  const paperB = { acceptedRevision: 9, packetDigest: 'digest-b' };
  const draftOf = (state: { draft: { signedBy: string; signedOn: string; file?: File } }) => {
    assert.equal(state.draft.signedBy, 'Synthetic Customer');
    assert.equal(state.draft.signedOn, '2020-02-29');
    assert.equal(state.draft.file, file);
  };

  let reads = 0;
  const beforeSubmit = callsOf(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/operations/contract.read')) {
      reads += 1;
      return Response.json({ ok: true, result: moved });
    }
    if (url.endsWith('/api/operations/estimate.lock_status')) {
      return Response.json({ ok: true, result: { packet: { revision: 9, contractorChargeCents: 250_000 } } });
    }
    if (url.endsWith('/api/operations/contract.record_signed')) return saved();
    throw new Error(`unexpected ${url}`);
  });
  const focused = { ...filled(dialog, opened, file), amountCents: 125_000 };
  assert.equal(dialog.recordSignedAction(focused, paperA).kind, 'record');
  const waiting = dialog.recordSignedAction(focused, paperB);
  assert.equal(waiting.kind, 'check');
  if (waiting.kind === 'check') assert.equal(waiting.line, dialog.recordSignedWaitingCopy);
  const waitingHtml = formHtml(dialog, focused, paperB);
  assert.match(waitingHtml, />Check again<\/button>/);
  assert.doesNotMatch(waitingHtml, />Record signed<\/button>/);
  assert.doesNotMatch(waitingHtml, /refreshed/);
  draftOf(focused);
  const checked = await dialog.checkRecordSignedAgain(focused, async () => true, beforeSubmit.fetcher);
  draftOf(checked);
  assert.equal(checked.shown.data.acceptedRevision, 9);
  assert.equal(checked.shown.data.packetDigest, 'digest-b');
  assert.equal(checked.amountCents, 250_000);
  assert.equal(beforeSubmit.calls.some((call) => call.url.endsWith('contract.record_signed')), false);
  assert.equal(dialog.recordSignedAction(checked, paperA).kind, 'check');
  assert.equal(dialog.recordSignedAction(checked, paperB).kind, 'record');
  const releasedHtml = formHtml(dialog, checked, paperB);
  assert.match(releasedHtml, /<button type="submit"(?![^>]*disabled)[^>]*>Record signed<\/button>/);
  assert.doesNotMatch(releasedHtml, /Check again/);
  const written = await dialog.recordSignedSave(checked, paperB, beforeSubmit.fetcher);
  assert.equal(written.kind, 'saved');
  const signed = beforeSubmit.calls.find((call) => call.url.endsWith('contract.record_signed'))?.body?.input;
  assert.equal(signed?.estimateRevision, 9);
  assert.equal(signed?.baseRevision, 10);

  let staleReads = 0;
  let staleWrites = 0;
  const stale = callsOf(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/operations/contract.read')) {
      staleReads += 1;
      if (staleReads === 1) return Response.json({ ok: true, result: opened });
      if (staleReads === 2) throw new Error('lost answer');
      if (staleReads === 3) throw new Error('lost answer');
      return Response.json({ ok: true, result: moved });
    }
    if (url.endsWith('/api/operations/estimate.lock_status')) {
      if (staleReads < 4) throw new Error('lost answer');
      return Response.json({ ok: true, result: { packet: { revision: 9, contractorChargeCents: 250_000 } } });
    }
    if (url.endsWith('/api/operations/contract.record_signed')) {
      staleWrites += 1;
      return staleWrites === 1 ? refused('estimate_revision_changed') : saved();
    }
    throw new Error(`unexpected ${url}`);
  });
  const ready = { ...filled(dialog, opened, file), amountCents: 125_000 };
  const lostRead = await dialog.recordSignedSave(ready, paperA, stale.fetcher);
  assert.equal(lostRead.kind, 'review');
  if (lostRead.kind !== 'review') return;
  assert.equal(lostRead.refusal, 'The saved estimate changed. Reload it before accepting.');
  assert.equal(lostRead.apiLost, true);
  const kept = dialog.applyRecordSave(ready, lostRead);
  draftOf(kept);
  // Changed assertion: a failed re-read keeps the opened acceptance by value. The transport returns a parsed copy.
  assert.deepEqual(kept.shown, opened);
  assert.equal(kept.amountCents, 125_000);
  assert.equal(dialog.acceptanceLine(kept.shown.data.acceptedRevision, kept.amountCents), 'Accepted revision 8 · $1,250.00');
  const lostHtml = formHtml(dialog, kept, paperA);
  assert.match(lostHtml, /The saved estimate changed\. Reload it before accepting\./);
  assert.match(lostHtml, /The local API did not answer\. Nothing was confirmed as saved\./);
  assert.match(lostHtml, />Check again<\/button>/);
  assert.doesNotMatch(lostHtml, />Record signed<\/button>|refreshed/);
  const stillLost = await dialog.checkRecordSignedAgain(kept, async () => false, stale.fetcher);
  draftOf(stillLost);
  // Changed assertion: Check again that gets no answer keeps that same opened acceptance.
  assert.deepEqual(stillLost.shown, opened);
  assert.equal(stillLost.amountCents, 125_000);
  assert.equal(stillLost.apiLost, true);
  assert.equal(stillLost.refusal, kept.refusal);
  assert.equal(dialog.recordSignedAction(stillLost, paperA).kind, 'check');
  const recovered = await dialog.checkRecordSignedAgain(stillLost, async () => false, stale.fetcher);
  draftOf(recovered);
  assert.equal(recovered.shown.data.acceptedRevision, 9);
  assert.equal(recovered.refusal, 'The saved estimate changed. Reload it before accepting.');
  assert.equal(recovered.apiLost, true);
  assert.doesNotMatch(formHtml(dialog, recovered, null), /refreshed/);
  assert.match(formHtml(dialog, recovered, null), />Check again<\/button>/);
  const matched = { ...recovered, apiLost: false };
  assert.equal(dialog.recordSignedAction(matched, paperB).kind, 'record');
  assert.match(formHtml(dialog, matched, paperB), /The saved estimate changed\. Reload it before accepting\./);
  const finished = await dialog.recordSignedSave(matched, paperB, stale.fetcher);
  assert.equal(finished.kind, 'saved');
  assert.equal(stale.calls.filter((call) => call.url.endsWith('contract.record_signed')).length, 2);
});

test('every mismatch offers Check again and keeps the typed name, date and file', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const file = new File(['signed'], 'signed.pdf', { type: 'application/pdf' });
  const opened = standing();
  const base = { ...filled(dialog, opened, file), amountCents: 125_000, refusal: 'The saved estimate changed. Reload it before accepting.' };
  const papers: ({ acceptedRevision: number | null; packetDigest: string | null } | null)[] = [
    null,
    { acceptedRevision: 8, packetDigest: 'digest-b' },
    { acceptedRevision: 9, packetDigest: 'digest-a' },
    { acceptedRevision: 8, packetDigest: 'digest-a' },
  ];
  for (const paper of papers) {
    for (const apiLost of [false, true]) {
      for (const standingUnread of [false, true]) {
      const matches = paper?.acceptedRevision === 8 && paper.packetDigest === 'digest-a';
      if (matches && !apiLost && !standingUnread) continue;
      const state = { ...base, apiLost, standingUnread };
      const action = dialog.recordSignedAction(state, paper);
      assert.equal(action.kind, 'check');
      const html = formHtml(dialog, state, paper);
      assert.match(html, />Check again<\/button>/);
      assert.match(html, /value="Synthetic Customer"/);
      assert.match(html, /value="2020-02-29"/);
      assert.match(html, /signed\.pdf/);
      assert.match(html, /The saved estimate changed\. Reload it before accepting\./);
      assert.doesNotMatch(html, />Record signed<\/button>|refreshed/);
      assert.equal(state.draft.file, file);
      }
    }
  }
});

test('Clear signed copy removes a refused file and keeps the name and date', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const empty = new File([], 'empty.pdf', { type: 'application/pdf' });
  const draft = { signedBy: 'Synthetic Customer', signedOn: '2020-02-29', file: empty };
  const paper = { acceptedRevision: 8, packetDigest: 'digest-a' };
  const { calls, fetcher } = answered(standing(), saved());
  const base = {
    shown: standing(), draft, requestId: 'req-1', amountCents: 125_000, pending: false, retry: 'none' as const,
    attempt: null, refusal: null, footer: '', field: null,
  };
  const outcome = await dialog.recordSignedSave(base, paper, fetcher);
  assert.equal(outcome.kind, 'refused');
  const refusedState = dialog.applyRecordSave(base, outcome);
  assert.equal(refusedState.field?.name, 'file');
  assert.equal(refusedState.draft.file, empty);
  const html = renderToStaticMarkup(createElement(dialog.RecordSignedForm, {
    ...refusedState, onDraft: () => undefined, onClose: () => undefined, onSubmit: () => undefined,
  }));
  assert.match(html, /value="Synthetic Customer"/);
  assert.match(html, /value="2020-02-29"/);
  assert.match(html, /File is empty \(0 bytes\)\. Choose a non-empty file\./);
  assert.match(html, /<button type="button" class="button record-signed-clear">Clear signed copy<\/button>/);
  const cleared = dialog.editRecordSignedDraft(refusedState, { file: undefined });
  assert.equal(cleared.draft.signedBy, 'Synthetic Customer');
  assert.equal(cleared.draft.signedOn, '2020-02-29');
  assert.equal(cleared.draft.file, undefined);
  assert.equal(cleared.field, null);
  const after = renderToStaticMarkup(createElement(dialog.RecordSignedForm, {
    ...cleared, onDraft: () => undefined, onClose: () => undefined, onSubmit: () => undefined,
  }));
  assert.match(after, /value="Synthetic Customer"/);
  assert.match(after, /value="2020-02-29"/);
  assert.doesNotMatch(after, /Clear signed copy/);
  assert.doesNotMatch(after, /File is empty/);
  assert.doesNotMatch(after, /empty\.pdf/);
  assert.equal(calls.some((call) => call.url.endsWith('contract.record_signed')), false);
});

test('the record signed dialog scrolls its body and keeps the actions inside the screen', () => {
  const css = readFileSync(new URL('./record-signed-dialog.css', import.meta.url), 'utf8');
  const shell = readFileSync(new URL('../shell/form-dialog.css', import.meta.url), 'utf8');
  const block = (selector: string) => css.slice(css.indexOf(selector), css.indexOf('}', css.indexOf(selector)));
  assert.match(block('.record-signed-dialog'), /overflow:\s*hidden/);
  assert.match(block('.record-signed-body'), /overflow:\s*auto/);
  assert.match(block('.record-signed-dialog form'), /grid-template-rows:\s*auto minmax\(0, 1fr\) auto/);
  assert.match(block('.record-signed-dialog'), /max-height:\s*calc\(100dvh - var\(--base-size-32\)\)/);
  assert.match(shell, /width:\s*min\(480px, calc\(100vw - var\(--base-size-32\)\)\)/);
  assert.match(shell, /max-width:\s*600px/);
  assert.match(shell, /width:\s*100%/);
  assert.match(shell, /margin-block:\s*auto var\(--status-room\)/);
  assert.doesNotMatch(shell, /::before|content:\s*["']×|close-dialog/);
});
