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

test('each state offers only its own action, and Stopped never writes', async () => {
  const dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
  const file = new File(['signed'], 'signed.pdf', { type: 'application/pdf' });
  const opened = standing();
  const draft = { signedBy: 'Synthetic Customer', signedOn: '2020-02-29', file };
  const paperA = { acceptedRevision: 8, packetDigest: 'digest-a' };
  const paperB = { acceptedRevision: 9, packetDigest: 'digest-b' };
  const editing = { ...dialog.openRecordSignedState(opened, 'req-1', draft), amountCents: 125_000 };

  assert.equal(dialog.acceptanceLine(8, undefined), 'Accepted revision 8');
  assert.equal(dialog.keepOpenedAmount(editing, 250_000).amountCents, 125_000);
  assert.equal(dialog.keepOpenedAmount({ ...editing, amountCents: undefined }, undefined).amountCents, undefined);
  assert.equal(dialog.keepOpenedAmount({ ...editing, amountCents: undefined }, 125_000).amountCents, 125_000);

  function view(state: ReturnType<Dialog['openRecordSignedState']>, paper: typeof paperA | null) {
    const viewed = dialog.applyRecordPaper(state, paper);
    const html = renderToStaticMarkup(createElement(dialog.RecordSignedForm, {
      ...viewed, paper, onDraft: () => undefined, onClose: () => undefined, onSubmit: () => undefined,
    }));
    const offered = [
      html.includes('>Cancel</button>') ? 'cancel' : '',
      html.includes('>Close</button>') ? 'close' : '',
      html.includes('>Retry</button>') ? 'retry' : '',
      />Record signed<\/button>/.test(html) ? 'record' : '',
    ].filter(Boolean);
    assert.equal(html.includes('Check again'), false);
    assert.equal(html.includes('refreshed'), false);
    assert.match(html, /value="Synthetic Customer"/);
    assert.match(html, /value="2020-02-29"/);
    assert.match(html, /signed\.pdf/);
    assert.equal(viewed.draft.file, file);
    assert.equal(viewed.amountCents, state.amountCents);
    return { phase: dialog.recordPhase(viewed), offered, html, viewed };
  }
  function gate(responses: Array<Response | 'lost'>) {
    let count = 0;
    return callsOf(async (input) => {
      const url = String(input);
      if (!url.endsWith('/api/operations/contract.record_signed')) throw new Error(`Stopped must not read ${url}`);
      const next = responses[count] ?? saved();
      count += 1;
      if (next === 'lost') throw new Error('lost answer');
      return next;
    });
  }

  const matching = view(editing, paperA);
  assert.equal(matching.phase, 'editing');
  assert.deepEqual(matching.offered, ['cancel', 'record']);

  const differed = view(editing, paperB);
  assert.equal(differed.phase, 'stopped');
  assert.deepEqual(differed.offered, ['close']);
  assert.match(differed.html, /The accepted estimate changed\. Close this and open Record signed again\./);

  const missing = view(editing, null);
  assert.equal(missing.phase, 'stopped');
  assert.deepEqual(missing.offered, ['close']);
  const missingWrite = gate([]);
  assert.equal((await dialog.recordSignedSave(missing.viewed, null, missingWrite.fetcher)).kind, 'ignored');
  assert.equal(missingWrite.calls.length, 0);

  const dated = { ...editing, draft: { ...draft, signedOn: '9999-01-01' } };
  const fieldWrite = gate([refused('signed_date_invalid')]);
  const fieldOutcome = await dialog.recordSignedSave(dated, paperA, fieldWrite.fetcher);
  const fieldState = dialog.applyRecordSave(dated, fieldOutcome);
  assert.equal(fieldState.draft.signedOn, '9999-01-01');
  assert.equal(dialog.recordPhase(fieldState), 'editing');
  assert.equal(fieldState.field?.name, 'signedOn');
  assert.equal(fieldState.draft.file, file);
  assert.equal(fieldState.amountCents, 125_000);
  assert.equal(fieldWrite.calls.length, 1);

  const staleWrite = gate([refused('estimate_revision_changed')]);
  const staleOutcome = await dialog.recordSignedSave(editing, paperA, staleWrite.fetcher);
  assert.equal(staleOutcome.kind, 'stopped');
  const stale = dialog.applyRecordSave(editing, staleOutcome);
  const staleView = view(stale, paperA);
  assert.equal(staleView.phase, 'stopped');
  assert.deepEqual(staleView.offered, ['close']);
  assert.match(staleView.html, /The saved estimate changed\. Reload it before accepting\./);
  assert.equal((await dialog.recordSignedSave(stale, paperA, staleWrite.fetcher)).kind, 'ignored');
  assert.equal(staleWrite.calls.length, 1);

  const signedWrite = gate([refused('contract_already_signed')]);
  const signedOutcome = await dialog.recordSignedSave(editing, paperA, signedWrite.fetcher);
  const signed = dialog.applyRecordSave(editing, signedOutcome);
  const signedView = view(signed, paperA);
  assert.equal(signedView.phase, 'stopped');
  assert.deepEqual(signedView.offered, ['close']);
  assert.match(signedView.html, /This accepted contract is already recorded as signed\./);
  assert.equal(signedWrite.calls.length, 1);

  const lostWrite = gate(['lost', saved()]);
  const lostOutcome = await dialog.recordSignedSave(editing, paperA, lostWrite.fetcher);
  assert.equal(lostOutcome.kind, 'unconfirmed');
  const unconfirmed = dialog.applyRecordSave(editing, lostOutcome);
  const lostView = view(unconfirmed, paperA);
  assert.equal(lostView.phase, 'unconfirmed');
  assert.deepEqual(lostView.offered, ['close', 'retry']);
  assert.match(lostView.html, /The local API did not answer\. Nothing was confirmed as saved\./);
  const retried = await dialog.recordSignedSave(unconfirmed, paperA, lostWrite.fetcher);
  assert.equal(retried.kind, 'saved');
  const ids = lostWrite.calls.map((call) => call.body?.input?.requestId);
  assert.deepEqual(ids, ['req-1', 'req-1']);
  const savedState = dialog.applyRecordSave(unconfirmed, retried);
  assert.equal(dialog.recordPhase(savedState), 'saved');
  assert.equal(dialog.heldRecordSignedDraft(savedState.draft, true), null);
  assert.equal((await dialog.recordSignedSave(savedState, paperA, lostWrite.fetcher)).kind, 'ignored');
  assert.equal(lostWrite.calls.length, 2);

  const landed = view(unconfirmed, paperB);
  assert.equal(landed.phase, 'stopped');
  assert.equal(landed.viewed.mayHaveLanded, true);
  assert.deepEqual(landed.offered, ['close']);
  assert.match(landed.html, /The earlier attempt may have been recorded\. The contract bar will show it\./);
  assert.doesNotMatch(landed.html, />Retry<\/button>/);
  const landedWrite = gate([saved()]);
  assert.equal((await dialog.recordSignedSave(landed.viewed, paperB, landedWrite.fetcher)).kind, 'ignored');
  assert.equal(landedWrite.calls.length, 0);

  const stayed = view(stale, paperA);
  assert.equal(stayed.phase, 'stopped');
  assert.deepEqual(stayed.offered, ['close']);
  const savedPaper = dialog.applyRecordPaper(savedState, paperB);
  assert.equal(dialog.recordPhase(savedPaper), 'saved');

  const held = dialog.heldRecordSignedDraft(editing.draft, false);
  assert.equal(held?.file, file);
  assert.equal(dialog.heldRecordSignedDraft(editing.draft, false, true), null);
  const reopened = dialog.reopenRecordSignedState(standing(11, 9, 'not_signed', 'digest-b'), held, 'req-2');
  assert.equal(dialog.recordPhase(reopened), 'editing');
  assert.equal(reopened.requestId, 'req-2');
  assert.equal(reopened.draft.signedBy, 'Synthetic Customer');
  assert.equal(reopened.draft.signedOn, '2020-02-29');
  assert.equal(reopened.draft.file, file);
  assert.equal(reopened.shown.data.acceptedRevision, 9);
  assert.equal(reopened.shown.data.packetDigest, 'digest-b');
  assert.equal(reopened.amountCents, undefined);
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
