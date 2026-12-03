import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { messageForCode } from '../draws/model.ts';
import { deriveDraft, setQuantity } from '../estimate/model.ts';
import { starterTemplate } from '../estimate/templates.ts';
import type { RecordAcceptance } from './contract-transport.ts';
import { openRecordSigned, recordSignedView, transitionRecordSigned, type RecordDraft,
  type RecordSignedEvent, type ShownPaper } from './record-signed-state.ts';

type Dialog = typeof import('./RecordSignedDialog.tsx');
type Preview = typeof import('./PreviewScreen.tsx');
type Bar = typeof import('./ContractBar.tsx');
let vite: ViteDevServer;
let dialog: Dialog;

// Exercise the mounted Preview → unmounted bar → new bar path without a DOM.
// The Vite variants substitute only the hooks that hold values or schedule effects.
let mounted: ReturnType<typeof hookFrame>;
const wiringHooks = {
  useState: <T>(initial: T | (() => T)) => mounted.state(initial),
  useRef: <T>(initial: T) => mounted.state(() => ({ current: initial }))[0],
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => mounted.effect(effect, deps),
  useLayoutEffect: (effect: () => void | (() => void), deps?: unknown[]) => mounted.effect(effect, deps),
};
const hooksKey = Symbol.for('projects.record-signed.wiring-test');

before(async () => {
  Object.assign(globalThis, { [hooksKey]: wiringHooks });
  const hooks = 'virtual:record-signed-test-hooks';
  vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent',
    appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: 'record-signed-wiring',
      enforce: 'pre',
      resolveId(id) { if (id === hooks) return '\0' + hooks; },
      load(id) {
        if (id === '\0' + hooks) return `export const { useState, useRef, useEffect, useLayoutEffect } = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(hooksKey))})];`;
      },
      transform(source, id) {
        if (!id.endsWith('?wiring')) return;
        return source.replace(/import \{ ([^}]+) \} from 'react';/, (_, imports: string) => {
          const replaced = imports.split(', ').filter((name) => name in wiringHooks);
          const kept = imports.split(', ').filter((name) => !replaced.includes(name));
          return `${kept.length ? `import { ${kept.join(', ')} } from 'react';` : ''}
            import { ${replaced.join(', ')} } from '${hooks}';`;
        }).replace(/from '(\.\/(?:ContractBar|RecordSignedDialog))';/g, "from '$1.tsx?wiring';");
      },
    }],
  });
  dialog = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as Dialog;
});
after(async () => { delete (globalThis as Record<symbol, unknown>)[hooksKey]; await vite?.close(); });

function hookFrame() {
  const slots: unknown[] = [];
  const cleanups = new Map<number, () => void>();
  const pending: Array<() => void> = [];
  let cursor = 0;
  return {
    state<T>(initial: T | (() => T)) {
      const index = cursor++;
      if (!(index in slots)) {
        let value = typeof initial === 'function' ? (initial as () => T)() : initial;
        slots[index] = [() => value, (update: T | ((current: T) => T)) => {
          value = typeof update === 'function' ? (update as (current: T) => T)(value) : update;
        }];
      }
      const [get, set] = slots[index] as [() => T, (update: T | ((current: T) => T)) => void];
      return [get(), set] as const;
    },
    effect(effect: () => void | (() => void), deps?: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (deps && previous && deps.length === previous.length && deps.every((value, i) => Object.is(value, previous[i]))) return;
      slots[index] = deps;
      pending.push(() => {
        cleanups.get(index)?.();
        const cleanup = effect();
        if (cleanup) cleanups.set(index, cleanup);
      });
    },
    render<T>(component: () => T) {
      mounted = this;
      cursor = 0;
      const tree = component();
      pending.splice(0).forEach((effect) => effect());
      return tree;
    },
    unmount() { cleanups.forEach((cleanup) => cleanup()); },
  };
}

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function nodesOf(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(nodesOf);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...Object.values(node.props).flatMap((value) => nodesOf(value as ReactNode))];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const paper = { acceptedRevision: 8, packetDigest: 'digest-a' };
const movedPaper = { acceptedRevision: 9, packetDigest: 'digest-b' };
const acceptance = { jobId: 'synthetic-job', baseRevision: 9, ...paper, amountCents: 125_000 };
const draft = { signedBy: 'Synthetic Customer', signedOn: '2020-02-29' };
const file = new File(['signed'], 'signed.pdf', { type: 'application/pdf' });
const fileDraft = { ...draft, file };
const noAnswer = 'The local API did not answer. Nothing was confirmed as saved.';

function opened(values: RecordDraft = draft, read: RecordAcceptance = acceptance, shown: ShownPaper | null = paper, id = 'req-1') {
  let state = openRecordSigned(read, shown, id, values);
  const readState = () => state;
  const dispatch = (event: RecordSignedEvent) => (state = transitionRecordSigned(state, event));
  const write = (fetcher: typeof fetch, type: 'submit' | 'retry' = 'submit') => dialog.runRecordSignedWrite({ type }, readState, dispatch, fetcher);
  const markup = () => renderForm(state);
  return { get state() { return state; }, dispatch, write, markup };
}

function renderForm(state: ReturnType<typeof openRecordSigned>) {
  return renderToStaticMarkup(createElement(dialog.RecordSignedForm, {
    state, dispatch: () => state, onClose: () => {}, onWrite: () => {},
  }));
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

const saved = () => Response.json({ ok: true, result: { replayed: false } });
const refused = (code: string, message = messageForCode(code)) => Response.json({ ok: false, error: { code, message } });
function writes(fetcher: typeof fetch = async () => saved()) {
  return callsOf((url, init) => {
    assert.equal(url, '/api/operations/contract.record_signed');
    return fetcher(url, init);
  });
}

function assertHeld(html: string) {
  assert.match(html, /value="Synthetic Customer"/);
  assert.match(html, /value="2020-02-29"/);
  assert.match(html, /signed\.pdf/);
  assert.doesNotMatch(html, /Check again|refreshed/);
}

function assertStopped(html: string, message?: string) {
  assertHeld(html);
  assert.match(html, /The accepted estimate changed\. Close this and open Record signed again\./);
  if (message) assert.ok(html.includes(message));
  assert.deepEqual([...html.matchAll(/<button [^>]*>([^<]+)<\/button>/g)].map(([button, label]) =>
    [label, button.includes('disabled')]), [['Clear signed copy', true], ['Close', false]]);
  const inputs = html.match(/<input [^>]+>/g);
  assert.equal(inputs?.length, 3);
  assert.ok(inputs?.every((input) => input.includes('disabled')));
}

test('Cancel and Escape write nothing, and Enter does not submit a half-filled form', async () => {
  const { calls, fetcher } = writes();
  const blank = opened({ signedBy: '  ', signedOn: '' });
  for (const values of [{ ...draft, signedBy: '  ' }, { ...draft, signedOn: '' }, blank.state.draft]) {
    const session = opened(values);
    assert.equal(recordSignedView(session.state).canSubmit, false);
    assert.equal(await session.write(fetcher), undefined);
    assert.equal(session.dispatch({ type: 'close' }).closed, true);
  }
  const pending = opened();
  pending.dispatch({ type: 'submit' });
  assert.equal(pending.dispatch({ type: 'close' }).closed, false);
  assert.equal(recordSignedView(pending.state).canSubmit, false);
  assert.deepEqual(calls, []);
  const html = blank.markup();
  assert.match(html, /<button type="button" class="button">Cancel<\/button>/);
  assert.match(html, /<button type="button" class="button button-main" disabled[^>]*>Record signed<\/button>/);
  assert.match(html, /class="accept-dialog form-dialog no-print record-signed-dialog"/);
  assert.match(html, /autofocus/);
  assert.equal(html.indexOf('autofocus') < html.indexOf('type="date"'), true);
});

test('Enter in a valid name, date or file field records nothing; the Record signed button records once', async () => {
  const { calls, fetcher } = writes();
  const session = opened(fileDraft);
  let pending: Promise<unknown> = Promise.resolve();
  const onWrite = (event: { type: 'submit' | 'retry' }) => {
    pending = session.write(fetcher, event.type);
  };
  let form!: ReactElement<Record<string, unknown>>;
  function Probe() {
    form = dialog.RecordSignedForm({
      state: session.state,
      dispatch: (event) => session.dispatch(event),
      onClose: () => {},
      onWrite,
    }) as ReactElement<Record<string, unknown>>;
    return form;
  }
  renderToStaticMarkup(createElement(Probe));
  const nodes = nodesOf(form);
  const inputs = nodes.filter((node) => node.type === 'input');
  assert.deepEqual(inputs.map((input) => input.props.type ?? 'text'), ['text', 'date', 'file']);
  const onSubmit = form.props.onSubmit as () => void;
  const before = session.state;
  for (const input of inputs) {
    let prevented = false;
    const onKeyDown = input.props.onKeyDown as ((event: { key: string; nativeEvent: { isComposing: boolean }; preventDefault: () => void }) => void) | undefined;
    onKeyDown?.({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault() { prevented = true; } });
    if (!prevented) onSubmit();
    await pending;
    assert.equal(session.state, before, `Enter in the ${String(input.props.type ?? 'name')} field changed the dialog`);
    assert.deepEqual(calls, [], `Enter in the ${String(input.props.type ?? 'name')} field recorded a signing`);
  }
  const button = nodes.find((node) => node.type === 'button' && node.props.children === 'Record signed');
  assert.ok(button);
  assert.equal(button.props.disabled, false);
  if (button.props.type === 'submit' || button.props.type == null) onSubmit();
  else (button.props.onClick as () => void)();
  await pending;
  assert.equal(calls.length, 1);
  assert.equal(session.state.phase.kind, 'done');
  assert.equal(session.state.draft, fileDraft);
});

test('the record signed dialog save path submits one contract.record_signed, with and without a file', async () => {
  const without = writes();
  const plain = opened();
  assert.equal((await plain.write(without.fetcher))?.answer.kind, 'signed');
  assert.equal(plain.state.phase.kind, 'done');
  assert.equal(without.calls.filter((call) => call.url.endsWith('contract.record_signed')).length, 1);
  const [sent] = without.calls;
  assert.deepEqual(sent?.body?.actor, { kind: 'person' });
  assert.deepEqual(sent?.body?.input, {
    jobId: 'synthetic-job', baseRevision: 9, requestId: 'req-1', estimateRevision: 8, packetDigest: 'digest-a', ...draft,
  });
  const withFile = writes();
  const attached = opened(fileDraft, acceptance, paper, 'req-2');
  assert.equal((await attached.write(withFile.fetcher))?.answer.kind, 'signed');
  assert.equal(withFile.calls.length, 1);
  const input = withFile.calls[0]?.body?.input;
  assert.equal(input?.requestId, 'req-2');
  assert.deepEqual(input?.document, { fileName: 'signed.pdf', mediaType: 'application/pdf' });
  assert.equal(Buffer.from(String(input?.documentBase64), 'base64').toString(), 'signed');
});

test('a future date is refused on its field and the typed values and chosen file stay', async () => {
  const session = opened({ ...fileDraft, signedOn: '9999-01-01' });
  const { calls, fetcher } = writes(async () => refused('signed_date_invalid'));
  await session.write(fetcher);
  assert.equal(calls.length, 1);
  const next = session.state;
  assert.equal(next.phase.kind, 'editing');
  assert.equal(next.requestId, 'req-1');
  assert.equal(next.draft.signedBy, 'Synthetic Customer');
  assert.equal(next.draft.signedOn, '9999-01-01');
  assert.equal(next.draft.file, file);
  assert.equal(next.acceptance.amountCents, 125_000);
  const view = recordSignedView(next);
  assert.equal(view.field?.name, 'signedOn');
  assert.equal(view.field?.message, 'Enter a real signing date that is today or earlier.');
  assert.deepEqual(view.lines, []);
  const html = session.markup();
  const date = html.indexOf('value="9999-01-01"');
  const message = html.indexOf('Enter a real signing date that is today or earlier.');
  const copy = html.indexOf('signed.pdf');
  assert.equal(html.includes('value="Synthetic Customer"'), true);
  assert.equal(date < message && message < copy, true);
  assert.match(html.slice(html.lastIndexOf('<input', date), date), /type="date"/);
  assert.match(html.slice(html.lastIndexOf('<input', date), date), /aria-invalid="true"/);
});

test('a lost answer stays unconfirmed and Retry submits the identical prepared request', async () => {
  let reads = 0;
  const copy = new File(['signed'], 'signed.pdf', { type: 'application/pdf' });
  const read = copy.arrayBuffer.bind(copy);
  copy.arrayBuffer = () => { reads += 1; return read(); };
  const values = { ...draft, file: copy };
  const session = opened(values);
  let attempts = 0;
  const { calls, fetcher } = writes(async () => {
    if (++attempts === 1) throw new Error('lost answer');
    return saved();
  });
  const first = await session.write(fetcher);
  assert.equal(first?.answer.kind, 'no-answer');
  assert.equal(session.state.phase.kind, 'unconfirmed');
  if (session.state.phase.kind === 'unconfirmed') {
    assert.equal(session.state.phase.notice, noAnswer);
    assert.equal(session.state.phase.request.requestId, 'req-1');
  }
  assert.equal(session.state.draft, values);
  const html = session.markup();
  assertHeld(html);
  assert.ok(html.includes(noAnswer));
  assert.match(html, />Retry<\/button>/);
  assert.doesNotMatch(html, />Record signed<\/button>/);
  const second = await session.write(fetcher, 'retry');
  assert.equal(second?.answer.kind, 'signed');
  assert.equal(session.state.phase.kind, 'done');
  assert.equal(await session.write(fetcher), undefined);
  assert.equal(reads, 1);
  assert.deepEqual(calls.map((call) => call.body?.input?.requestId), ['req-1', 'req-1']);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls.every((call) => call.url === '/api/operations/contract.record_signed'), true);
});

test('empty and oversized copies are refused on the file field without asking the API to sign', async () => {
  const { calls, fetcher } = writes();
  const empty = new File([], 'empty.pdf', { type: 'application/pdf' });
  const huge = { size: 9_000_000, name: 'big.pdf', type: 'application/pdf' } as File;
  for (const [copy, message] of [[empty, /^File is empty \(0 bytes\)\. Choose a non-empty file\.$/], [huge, /8 MB/]] as const) {
    const session = opened({ ...draft, file: copy });
    await session.write(fetcher);
    assert.equal(session.state.phase.kind, 'editing');
    const { field } = recordSignedView(session.state);
    assert.equal(field?.name, 'file');
    assert.match(field?.message ?? '', message);
  }
  assert.deepEqual(calls, []);
});

test('the opening lock-status read supplies the write revision, paper and amount together', async () => {
  const { readRecordAcceptance } = await vite.ssrLoadModule('/src/ui/contract-transport.ts') as typeof import('./contract-transport.ts');
  for (const amountCents of [125_000, null, undefined]) {
    const { calls, fetcher } = callsOf(async () => Response.json({ ok: true, result: {
      locked: true, acceptedRevision: 9, drawRevision: 11,
      packet: { jobId: acceptance.jobId, revision: 9, digest: 'digest-b', contractorChargeCents: amountCents },
    } }));
    const read = await readRecordAcceptance(acceptance.jobId, fetcher);
    assert.deepEqual(calls, [{ url: '/api/operations/estimate.lock_status', body: { actor: { kind: 'person' }, input: { jobId: acceptance.jobId } } }]);
    assert.deepEqual(read, { ok: true, value: { jobId: acceptance.jobId, baseRevision: 11, ...movedPaper, amountCents } });
    assert.ok(read.ok);
    const session = opened(fileDraft, read.value, movedPaper, 'req-2');
    const line = amountCents == null ? 'Accepted revision 9' : 'Accepted revision 9 · $1,250.00';
    assert.equal(dialog.acceptanceLine(session.state.acceptance), line);
    const stopped = session.dispatch({ type: 'paper', paper });
    assert.equal(dialog.acceptanceLine(stopped.acceptance), line);
    assert.equal(session.dispatch({ type: 'paper', paper: movedPaper }), stopped);
  }
});

test('the rendered actions reflect mismatched or absent paper, stale and signed refusals, and a lost write', async () => {
  const matching = opened(fileDraft);
  assertHeld(matching.markup());
  assert.match(matching.markup(), />Cancel<\/button>.*>Record signed<\/button>/);
  for (const shown of [movedPaper, null]) {
    const stopped = opened(fileDraft, acceptance, shown);
    const { calls, fetcher } = writes();
    assertStopped(stopped.markup());
    assert.equal(await stopped.write(fetcher), undefined);
    assert.equal(calls.length, 0);
  }
  for (const [code, message] of [
    ['estimate_revision_changed', 'The saved estimate changed. Reload it before accepting.'],
    ['contract_already_signed', 'This accepted contract is already recorded as signed.'],
  ]) {
    const session = opened(fileDraft);
    const { calls, fetcher } = writes(async () => refused(code!));
    assert.equal((await session.write(fetcher))?.answer.kind, 'stopped');
    assertStopped(session.markup(), message);
    assert.equal(session.dispatch({ type: 'paper', paper }), session.state);
    assert.equal(await session.write(fetcher), undefined);
    assert.equal(calls.length, 1);
  }
  const lost = opened(fileDraft);
  const { calls, fetcher } = writes(async () => { throw new Error('lost answer'); });
  assert.equal((await lost.write(fetcher))?.answer.kind, 'no-answer');
  assert.match(lost.markup(), />Close<\/button>.*>Retry<\/button>/);
  lost.dispatch({ type: 'paper', paper: movedPaper });
  assertStopped(lost.markup(), 'The earlier attempt may have been recorded. The contract bar will show it.');
  assert.equal(await lost.write(fetcher, 'retry'), undefined);
  assert.equal(calls.length, 1);
});

test('same-revision reacceptance with a different packet while Record signed is open refuses estimate_revision_changed, preserves draft, and cannot write to the newer packet', async () => {
  const session = opened(fileDraft, { ...acceptance, contractPaperSha256: 'a'.repeat(64) }, { ...paper, contractPaperSha256: 'a'.repeat(64) }, 'req-same-rev-stale');
  const { calls, fetcher } = writes(async () => refused('estimate_revision_changed'));
  const result = await session.write(fetcher);
  assert.equal(result?.answer.kind, 'stopped');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.body?.input?.estimateRevision, acceptance.acceptedRevision);
  assert.equal(calls[0]?.body?.input?.packetDigest, acceptance.packetDigest);
  assert.equal(calls[0]?.body?.input?.contractPaperSha256, 'a'.repeat(64));
  assertStopped(session.markup());
  assert.equal(session.state.draft.signedBy, fileDraft.signedBy);
  assert.equal(session.state.draft.signedOn, fileDraft.signedOn);
  assert.equal(session.state.draft.file, fileDraft.file);
  assert.equal(await session.write(fetcher), undefined);
  assert.equal(calls.length, 1);
});

test('Clear signed copy removes a refused file and keeps the name and date', async () => {
  const empty = new File([], 'empty.pdf', { type: 'application/pdf' });
  const session = opened({ ...draft, file: empty });
  const { calls, fetcher } = writes();
  await session.write(fetcher);
  assert.equal(session.state.phase.kind, 'editing');
  assert.equal(recordSignedView(session.state).field?.name, 'file');
  assert.equal(session.state.draft.file, empty);
  const html = session.markup();
  assert.match(html, /value="Synthetic Customer"/);
  assert.match(html, /value="2020-02-29"/);
  assert.match(html, /File is empty \(0 bytes\)\. Choose a non-empty file\./);
  assert.match(html, /<button type="button" class="button record-signed-clear">Clear signed copy<\/button>/);
  const cleared = session.dispatch({ type: 'file' });
  assert.equal(cleared.draft.signedBy, 'Synthetic Customer');
  assert.equal(cleared.draft.signedOn, '2020-02-29');
  assert.equal(cleared.draft.file, undefined);
  assert.equal(recordSignedView(cleared).field, undefined);
  const htmlAfter = session.markup();
  assert.match(htmlAfter, /value="Synthetic Customer"/);
  assert.match(htmlAfter, /value="2020-02-29"/);
  assert.doesNotMatch(htmlAfter, /Clear signed copy|File is empty|empty\.pdf/);
  assert.deepEqual(calls, []);
});

test('a late write answer after the paper moves and returns leaves the rendered dialog Stopped', async () => {
  for (const response of [saved(), refused('signed_date_invalid'), new Response(null)]) {
    const session = opened(fileDraft);
    const sent = deferred<void>();
    const answer = deferred<Response>();
    const { calls, fetcher } = writes(async () => { sent.resolve(); return answer.promise; });
    const flight = session.write(fetcher);
    await sent.promise;
    const stopped = session.dispatch({ type: 'paper', paper: movedPaper });
    assert.equal(session.dispatch({ type: 'paper', paper }), stopped);
    answer.resolve(response);
    await flight;
    assert.equal(session.state, stopped);
    assertStopped(session.markup(), 'The earlier attempt may have been recorded. The contract bar will show it.');
    assert.equal(calls.length, 1);
  }
});

test('a paper change during signed copy preparation prohibits the POST even when the paper returns', async () => {
  const copy = new File(['signed'], 'signed.pdf', { type: 'application/pdf' });
  const reading = deferred<void>();
  const bytes = deferred<ArrayBuffer>();
  copy.arrayBuffer = () => { reading.resolve(); return bytes.promise; };
  const session = opened({ ...draft, file: copy });
  const { calls, fetcher } = writes();
  const flight = session.write(fetcher);
  await reading.promise;
  const stopped = session.dispatch({ type: 'paper', paper: movedPaper });
  assert.equal(session.dispatch({ type: 'paper', paper }), stopped);
  bytes.resolve(new TextEncoder().encode('signed').buffer as ArrayBuffer);
  assert.equal(await flight, undefined);
  assert.deepEqual(calls, []);
  assertStopped(session.markup());
  assert.doesNotMatch(session.markup(), /may have been recorded/);
});

test('close, Proposal, Contract and reopen use the same held values with a fresh acceptance and request ID', async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as Preview;
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx?wiring') as Bar;
  const { RecordSignedDialog } = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx?wiring') as Dialog;
  const previewTree = hookFrame();
  const props: Parameters<Preview['PreviewScreen']>[0] = {
    record: {
      snapshot: { jobId: acceptance.jobId, customerName: '', customerPhone: '', siteLabel: '', templateId: 'rough-bid-starter', draft: null, documents: [] },
      baseRevision: 8, pending: null, conflict: null, tabNotice: null, saveState: 'synced', documentSync: {},
      documentLocal: {}, pinnedPreview: null, localRevision: 1, stored: true, browserSaveError: false, writerId: 'synthetic-tab',
    },
    unsavedEdit: false, loadRefreshSettled: true, refreshSavedCopy: async () => {},
    isCurrent: () => true, onPin: (record) => { props.record = record; }, view: 'contract', onViewChange: () => {},
  };
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  let openingReads = 0;
  let current = paper;
  function show(paper: ShownPaper) {
    const { record } = props;
    props.record = { ...record, baseRevision: paper.acceptedRevision,
      pinnedPreview: { revision: paper.acceptedRevision, snapshot: record.snapshot, packet: previewReply(paper).packet } };
  }
  show(current);
  const api = callsOf(async (url) => {
    const { acceptedRevision, packetDigest } = current;
    if (url === '/api/operations/estimate.lock_status') {
      openingReads += 1;
      return Response.json({ ok: true, result: { locked: true, acceptedRevision, drawRevision: acceptedRevision + 1,
        packet: { jobId: acceptance.jobId, revision: acceptedRevision, digest: packetDigest,
          contractorChargeCents: current === paper ? acceptance.amountCents : undefined } } });
    }
    if (url === '/api/operations/preview.read') return previewResponse(current);
    if (url === '/api/operations/contract.record_signed') return saved();
    assert.equal(url, '/api/operations/contract.read');
    return Response.json({ ok: true, result: { jobId: acceptance.jobId, revision: acceptedRevision + 1,
      data: { status: 'not_signed', acceptedRevision, packetDigest, signings: [] } } });
  });
  globalThis.fetch = api.fetcher;
  Object.assign(globalThis, { window: new EventTarget() });
  const renderPreview = () => elements(previewTree.render(() => PreviewScreen(props)));
  type BarProps = Parameters<Bar['ContractBar']>[0];
  type DialogProps = Parameters<Dialog['RecordSignedDialog']>[0];
  type FormProps = Parameters<Dialog['RecordSignedForm']>[0];
  async function open() {
    const barProps = renderPreview().find((element) => element.type === ContractBar)?.props as BarProps;
    assert.ok(barProps);
    const barTree = hookFrame();
    const renderBar = () => elements(barTree.render(() => ContractBar(barProps)));
    renderBar();
    await setImmediate();
    const button = renderBar().find((element) => element.type === 'button' && element.props.children === 'Record signed');
    assert.ok(button);
    const priorReads = openingReads;
    (button.props.onClick as () => void)();
    await setImmediate();
    assert.equal(openingReads, priorReads + 1, 'clicking Record signed makes one opening read');
    const dialogProps = renderBar().find((element) => element.type === RecordSignedDialog)?.props as DialogProps;
    assert.ok(dialogProps);
    const frame = hookFrame();
    const renderDialog = () => frame.render(() => RecordSignedDialog(dialogProps)).props as FormProps;
    renderDialog();
    await setImmediate();
    renderDialog();
    return { barTree, frame, renderBar, renderDialog };
  }
  try {
    // Prime the existing Preview lock read before taking the bar props.
    renderPreview();
    await setImmediate();
    renderPreview();
    await setImmediate();
    const first = await open();
    const form = first.renderDialog();
    form.dispatch({ type: 'field', name: 'signedBy', value: draft.signedBy });
    form.dispatch({ type: 'field', name: 'signedOn', value: draft.signedOn });
    form.dispatch({ type: 'file', file });
    form.onClose();
    first.renderBar();
    await setImmediate();
    assert.equal(api.calls.at(-1)?.url, '/api/operations/contract.read', 'Close refreshes standing');
    first.frame.unmount();
    first.barTree.unmount();
    props.view = 'proposal';
    assert.ok(!renderPreview().some((element) => element.type === ContractBar));
    props.view = 'contract';
    current = movedPaper;
    show(current);
    renderPreview();
    await setImmediate();
    renderPreview();
    await setImmediate();
    const reopened = await open();
    const next = reopened.renderDialog().state;
    assert.equal(next.phase.kind, 'editing');
    assert.notEqual(next.requestId, form.state.requestId);
    assert.deepEqual(next.draft, fileDraft);
    assert.equal(next.draft.file, file);
    assert.equal(next.acceptance.acceptedRevision, 9);
    assert.equal(next.acceptance.packetDigest, 'digest-b');
    assert.equal(next.acceptance.amountCents, undefined);
    assertHeld(renderForm(next));
    assert.equal(recordSignedView(next).canSubmit, true);
    reopened.renderDialog().onWrite({ type: 'submit' });
    await setImmediate();
    assert.equal(api.calls.at(-1)?.url, '/api/operations/contract.record_signed');
    assert.equal(renderPreview().find((element) => element.type === ContractBar)?.props.draft, null);
    reopened.frame.unmount();
    reopened.barTree.unmount();
    const barProps = renderPreview().find((element) => element.type === ContractBar)?.props as BarProps;
    barProps.setDraft(fileDraft);
    props.record = { ...props.record, snapshot: { ...props.record.snapshot, jobId: 'another-synthetic-job' } };
    renderPreview();
    assert.equal(renderPreview().find((element) => element.type === ContractBar)?.props.draft, null);
  } finally {
    previewTree.unmount();
    globalThis.fetch = origFetch;
    Object.assign(globalThis, { window: origWindow });
  }
});

async function mountedSigning(check: (session: {
  form: () => Parameters<Dialog['RecordSignedForm']>[0];
  refocus: (lock: ShownPaper, packet: Promise<Response>, pinAnswer?: Response) => Promise<void>;
  pinned: () => string | undefined;
  posts: () => number;
}) => Promise<void>, { loseFirstWrite = false, initialPaper = paper, operations }: {
  loseFirstWrite?: boolean;
  initialPaper?: ShownPaper;
  operations?: (name: string, input: Record<string, unknown>) => Response;
} = {}) {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as Preview;
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx?wiring') as Bar;
  const { RecordSignedDialog } = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx?wiring') as Dialog;
  const frames = [hookFrame(), hookFrame(), hookFrame()] as const;
  const [preview, bar, dialogFrame] = frames;
  const browser = new EventTarget();
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  let lockedPaper = initialPaper;
  let answer: Promise<Response> | undefined;
  let explicitAnswer: Response | undefined;
  let postCount = 0;
  const template = starterTemplate;
  const props: Parameters<Preview['PreviewScreen']>[0] = {
    record: {
      snapshot: { jobId: acceptance.jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: 'Synthetic Site',
        templateId: template.id, draft: deriveDraft(template, acceptance.jobId), documents: [] },
      baseRevision: initialPaper.acceptedRevision, pending: null, conflict: null, tabNotice: null, saveState: 'synced', documentSync: {},
      documentLocal: {}, pinnedPreview: null, localRevision: 1, stored: true, browserSaveError: false, writerId: 'synthetic-tab',
    },
    unsavedEdit: false, loadRefreshSettled: true, refreshSavedCopy: async () => {}, isCurrent: () => true,
    onPin: (record) => { props.record = record; }, view: 'contract', onViewChange: () => {},
  };
  props.record.pinnedPreview = { revision: initialPaper.acceptedRevision, packet: previewReply(initialPaper).packet, snapshot: props.record.snapshot };

  Object.assign(globalThis, { window: browser });
  globalThis.fetch = async (url, init) => {
    const name = String(url).replace('/api/operations/', '');
    const { input } = JSON.parse(String(init?.body));
    if (name === 'preview.read') {
      const override = input.revision === undefined ? answer : explicitAnswer;
      if (override) return override;
    }
    if (name === 'contract.record_signed') {
      postCount += 1;
      if (loseFirstWrite && postCount === 1) throw new Error('lost answer');
    }
    if (operations) return operations(name, input);
    const locked = previewReply(lockedPaper);
    switch (String(url)) {
      case '/api/operations/estimate.lock_status':
        return Response.json({ ok: true, result: { locked: true, acceptedRevision: locked.revision,
          drawRevision: acceptance.baseRevision, packet: locked.packet } });
      case '/api/operations/contract.read':
        return Response.json({ ok: true, result: { jobId: acceptance.jobId, revision: acceptance.baseRevision,
          data: { status: 'not_signed', ...lockedPaper, signings: [] } } });
      case '/api/operations/preview.read':
        return previewResponse(lockedPaper);
      case '/api/operations/contract.record_signed':
        return saved();
      default: throw new Error(`Unexpected request ${String(url)}`);
    }
  };

  function renderBar() {
    const element = elements(preview.render(() => PreviewScreen(props))).find((node) => node.type === ContractBar);
    assert.ok(element);
    return elements(bar.render(() => ContractBar(element.props as Parameters<Bar['ContractBar']>[0])));
  }
  function form() {
    const element = renderBar().find((node) => node.type === RecordSignedDialog);
    assert.ok(element);
    const dialogProps = element.props as Parameters<Dialog['RecordSignedDialog']>[0];
    return dialogFrame.render(() => RecordSignedDialog(dialogProps)).props as Parameters<Dialog['RecordSignedForm']>[0];
  }
  async function refocus(lock: ShownPaper, packet: Promise<Response>, pinAnswer?: Response) {
    lockedPaper = lock;
    answer = packet;
    explicitAnswer = pinAnswer;
    browser.dispatchEvent(new Event('focus'));
    form();
    await setImmediate();
    form();
    await setImmediate();
  }
  try {
    renderBar();
    await setImmediate();
    const open = renderBar().find((node) => node.type === 'button' && node.props.children === 'Record signed');
    assert.ok(open);
    (open.props.onClick as () => void)();
    await setImmediate();
    const editing = form();
    editing.dispatch({ type: 'field', name: 'signedBy', value: draft.signedBy });
    editing.dispatch({ type: 'field', name: 'signedOn', value: draft.signedOn });
    editing.dispatch({ type: 'file', file });
    await setImmediate();
    form();
    await check({ form, refocus, pinned: () => props.record.pinnedPreview?.packet.digest, posts: () => postCount });
  } finally {
    [...frames].reverse().forEach((frame) => frame.unmount());
    globalThis.fetch = originalFetch;
    Object.assign(globalThis, { window: originalWindow });
  }
}

function previewReply(shown: ShownPaper, accepted = true) {
  const { acceptedRevision: revision, packetDigest } = shown;
  const jobId = acceptance.jobId;
  return { jobId, revision, accepted, currentAcceptance: accepted, packet: {
    schema: 'estimate-packet/v2' as const, jobId, revision, digest: packetDigest ?? undefined, contractorChargeCents: 125_000,
    customerName: '', siteLabel: '', lines: [], incomplete: [], specifications: [], ownerPaid: [], ownerPaidKnownCents: null,
    ownerPaidUnknownCount: 0, schedule: null, plans: [], exclusions: [], ownerObligations: [], business: null, contract: null,
  } };
}

test('working proposal Download PDF waits for this visit and uses the saved Schedule at the same Estimate revision', async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as Preview;
  const { ProposalPaperPreview } = await vite.ssrLoadModule('/src/documents/ProposalPaperPreview.tsx') as typeof import('../documents/ProposalPaperPreview.tsx');
  const directory = mkdtempSync(join(tmpdir(), 'projects-proposal-print-'));
  const frame = hookFrame();
  const browser = new EventTarget();
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  try {
    const store = createJobStore(directory);
    const jobId = 'synthetic-print';
    const today = () => '2040-06-01';
    const operate = (name: string, input: Record<string, unknown> = {}) => {
      const answer = runOperation(store, name, { jobId, ...input }, { kind: 'person' }, undefined, today);
      if (!answer.ok) assert.fail(`${answer.error.code}: ${answer.error.message}`);
      return answer;
    };
    operate('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' });
    operate('estimate.start', { baseRevision: 1, requestId: 'start' });
    operate('schedule.start', { templateId: 'house-build-starter', anchorDate: '2040-06-04', requestId: 'schedule' });
    const { snapshot, revision } = store.readJob(jobId)!;
    const downloads: { sha256: string; markup: string }[] = [];
    const props: Parameters<Preview['PreviewScreen']>[0] = {
      record: { snapshot, baseRevision: revision, pending: null, conflict: null, tabNotice: null, saveState: 'synced',
        documentSync: {}, documentLocal: {}, pinnedPreview: null, localRevision: 1, stored: true,
        browserSaveError: false, writerId: 'synthetic-tab' },
      unsavedEdit: false, loadRefreshSettled: true, refreshSavedCopy: async () => {},
      isCurrent: (record) => props.record === record, onPin: (record) => { props.record = record; },
      view: 'proposal', onViewChange: () => {},
      onDownloadProposal: (file) => {
        const paper = render().find((node) => node.type === ProposalPaperPreview);
        assert.ok(paper);
        downloads.push({ sha256: file.sha256, markup: renderToStaticMarkup(paper) });
      },
    };
    let nextRead: Promise<Response> | undefined;
    let nextPaper: Promise<Response> | undefined;
    let reads = 0;
    let paperReads = 0;
    globalThis.fetch = async (url, init) => {
      const operation = String(url).replace('/api/operations/', '');
      const { input } = JSON.parse(String(init?.body));
      if (operation === 'preview.read') {
        assert.deepEqual(input, { jobId });
        reads += 1;
        if (nextRead) return nextRead;
      }
      if (operation === 'paper.estimate') {
        assert.deepEqual(input, { jobId, preview: true });
        paperReads += 1;
        if (nextPaper) return nextPaper;
      }
      return Response.json(operate(operation, input));
    };
    const render = () => elements(frame.render(() => PreviewScreen(props)));
    Object.assign(globalThis, { window: Object.assign(browser, { atob: globalThis.atob, btoa: globalThis.btoa }) });
    function attemptDownload(disabled: boolean, state: string) {
      const actions = render().find((node) => node.props.actions)?.props.actions as ReactNode;
      const button = elements(actions).find((node) => node.type === 'button' && node.props.children === 'Download PDF');
      assert.ok(button, `${state}: Download PDF button`);
      const previous = downloads.length;
      (button.props.onClick as () => void)();
      assert.equal(button.props.disabled, disabled, state);
      assert.equal(downloads.length, previous + (disabled ? 0 : 1), `${state}: Download PDF handler`);
    }
    async function openVisit() {
      render();
      await setImmediate();
      render();
      await setImmediate();
    }
    function refocus() { browser.dispatchEvent(new Event('focus')); }

    await openVisit();
    attemptDownload(false, 'initial working packet');
    assert.equal(paperReads, 1);
    assert.match(downloads[0]!.markup, /Jun 4, 2040/);
    const initialPaperAnswer = operate('paper.estimate', { preview: true });
    const initialSha = (initialPaperAnswer.result as { sha256: string }).sha256;
    assert.equal(downloads[0]!.sha256, initialSha);

    operate('schedule.anchor.set', { baseRevision: 1, requestId: 'edit-date', anchorDate: '2040-06-11' });
    assert.equal(store.readJob(jobId)!.revision, revision);

    const late = deferred<Response>();
    nextRead = late.promise;
    refocus();
    attemptDownload(true, 'saved-copy and lock refresh pending');
    await openVisit();
    assert.equal(reads, 2);
    attemptDownload(true, 'working packet pending');

    const failed = deferred<Response>();
    nextRead = failed.promise;
    refocus();
    await openVisit();
    assert.equal(reads, 3);
    late.resolve(Response.json(operate('preview.read')));
    await setImmediate();
    attemptDownload(true, 'superseded response completed during the newer read');
    failed.resolve(refused('server_unreachable'));
    await setImmediate();
    attemptDownload(true, 'working read failed');

    const working = operate('preview.read');
    nextRead = Promise.resolve(Response.json({ ...working, result: {
      ...working.result as object, accepted: true, currentAcceptance: true,
    } }));
    refocus();
    await openVisit();
    attemptDownload(true, 'acceptance raced the working read, even without a digest');

    nextRead = undefined;
    nextPaper = Promise.resolve(Response.json(initialPaperAnswer));
    refocus();
    await openVisit();
    attemptDownload(true, 'stale paper.estimate snapshot mismatched preview.read');

    nextPaper = undefined;
    refocus();
    await openVisit();
    attemptDownload(false, 'verified working packet');
    assert.match(downloads[1]!.markup, /Jun 11, 2040/);
    assert.doesNotMatch(downloads[1]!.markup, /Jun 4, 2040/);
    assert.notEqual(downloads[1]!.sha256, initialSha);
  } finally {
    frame.unmount();
    globalThis.fetch = originalFetch;
    Object.assign(globalThis, { window: originalWindow });
    rmSync(directory, { recursive: true, force: true });
  }
});

function previewResponse(shown: ShownPaper, accepted = true) {
  return Response.json({ ok: true, result: previewReply(shown, accepted) });
}

const changedDigest = { ...paper, packetDigest: 'digest-b' };

for (const [name, lock, reply] of [
  ['a working packet between the lock and Preview reads', paper, () => previewResponse({ ...paper, packetDigest: null }, false)],
  ['a different accepted digest between the lock and Preview reads', paper, () => previewResponse(changedDigest)],
  ['a newly verified accepted digest', changedDigest, () => previewResponse(changedDigest)],
] as const) {
  test(`${name} permanently stops its own editing dialog`, async () => mountedSigning(async ({ form, refocus, posts }) => {
    assert.equal(recordSignedView(form().state).canSubmit, true, 'Submit is enabled before this event');
    const packet = deferred<Response>();
    await refocus(lock, packet.promise);
    assert.equal(form().state.phase.kind, 'editing', 'awaiting the packet only holds the dialog');
    assert.equal(recordSignedView(form().state).canSubmit, false);
    packet.resolve(reply());
    await setImmediate();
    const stopped = form();
    assertStopped(renderForm(stopped.state));
    await refocus(paper, Promise.resolve(previewResponse(paper)));
    assertStopped(renderForm(form().state));
    form().onWrite({ type: 'submit' });
    form().onWrite({ type: 'retry' });
    await setImmediate();
    assert.equal(posts(), 0);
  }));
}

test('the main Preview verifies B while the dialog read is unavailable, then A cannot revive that dialog', async () =>
  mountedSigning(async ({ form, refocus, pinned, posts }) => {
    const opening = form().state;
    assert.equal(recordSignedView(opening).canSubmit, true);
    const unavailable = deferred<Response>();
    await refocus(changedDigest, unavailable.promise, refused('server_unreachable'));
    assert.equal(pinned(), paper.packetDigest, 'the failed pin read has left A in storage');
    assert.equal(form().state.phase.kind, 'editing', 'a lock for B and an absent or unverified pin only hold');
    assert.equal(recordSignedView(form().state).canSubmit, false);
    unavailable.resolve(refused('server_unreachable'));
    await setImmediate();

    await refocus(changedDigest, Promise.resolve(refused('server_unreachable')));
    assert.equal(pinned(), changedDigest.packetDigest, 'the successful explicit read pinned B');
    form();
    assertStopped(renderForm(form().state));
    assert.equal(form().state.draft, opening.draft);
    await refocus(paper, Promise.resolve(previewResponse(paper)));
    assert.equal(pinned(), paper.packetDigest, 'Preview really returned to A');
    assertStopped(renderForm(form().state));
    form().onWrite({ type: 'submit' });
    form().onWrite({ type: 'retry' });
    await setImmediate();
    assert.equal(posts(), 0);
  }));

test('a real pre-freeze unlock between the reads stops that dialog even when the same paper returns', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-signing-pre-freeze-'));
  try {
    const store = createJobStore(directory);
    const { jobId } = acceptance;
    const operate = (name: string, input: Record<string, unknown> = {}) => {
      const answer = runOperation(store, name, { jobId, ...input }, { kind: 'person' });
      if (!answer.ok) assert.fail(`${answer.error.code}: ${answer.error.message}`);
      return answer;
    };
    operate('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' });
    operate('estimate.start', { baseRevision: 1, requestId: 'start' });
    const { snapshot } = store.readJob(jobId)!;
    const priced = { ...setQuantity(snapshot.draft!, 'exterior-doors', 3), taxRateBps: 0 };
    assert.equal(store.submit(jobId, { baseRevision: 2, opId: 'price', snapshot: { ...snapshot, draft: priced } }).status, 'accepted');
    operate('estimate.accept', { requestId: 'accept' });
    const path = join(directory, 'draws.json');
    const old = JSON.parse(readFileSync(path, 'utf8'));
    delete old.jobs[jobId].book.acceptedPackets;
    delete old.jobs[jobId].snapshots['1'].acceptedPackets;
    writeFileSync(path, JSON.stringify(old));

    const initialPaper = { acceptedRevision: 3, packetDigest: null };
    const original = operate('preview.read').result as {
      revision: number; accepted: boolean; currentAcceptance: boolean; packet: { digest?: string };
    };
    assert.equal(original.packet.digest, undefined);
    await mountedSigning(async ({ form, refocus, posts }) => {
      const opening = form().state;
      assert.equal(opening.acceptance.packetDigest, null);
      assert.equal(recordSignedView(opening).canSubmit, true, 'the unchanged revision-only acceptance can be signed');
      const packet = deferred<Response>();
      await refocus(initialPaper, packet.promise);
      assert.equal(form().state.phase.kind, 'editing');
      assert.equal(recordSignedView(form().state).canSubmit, false);
      operate('estimate.unlock', { baseRevision: 1, requestId: 'unlock', reason: 'Synthetic review' });
      const working = operate('preview.read');
      const historical = operate('preview.read', { revision: 3 }).result as typeof original;
      assert.equal(store.readJob(jobId)!.revision, original.revision);
      assert.deepEqual(working.result, historical, 'the default and explicit reads still produce the same legacy packet');
      assert.equal(historical.accepted, true);
      assert.deepEqual(historical.packet, original.packet);
      packet.resolve(Response.json(working));
      await setImmediate();
      form();
      assertStopped(renderForm(form().state));
      assert.equal(original.currentAcceptance, true);
      assert.equal(historical.currentAcceptance, false);
      assert.equal(form().state.draft, opening.draft);

      operate('estimate.accept', { requestId: 'return-to-original' });
      const restored = operate('preview.read');
      assert.deepEqual(restored.result, original, 'real reacceptance restores the same revision-only paper');
      await refocus(initialPaper, Promise.resolve(Response.json(restored)));
      assertStopped(renderForm(form().state));
      form().onWrite({ type: 'submit' });
      form().onWrite({ type: 'retry' });
      await setImmediate();
      assert.equal(posts(), 0);
    }, { initialPaper, operations: (name, input) => Response.json(operate(name, input)) });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('refocus and an unavailable Preview hold Submit and Retry until the same accepted paper returns', async () =>
  mountedSigning(async ({ form, refocus, posts }) => {
    const opening = form().state;
    assert.equal(recordSignedView(opening).canSubmit, true);
    const packet = deferred<Response>();
    await refocus(paper, packet.promise);
    assert.equal(recordSignedView(form().state).canSubmit, false, 'Submit is held before the read answers');
    form().onWrite({ type: 'submit' });
    packet.resolve(refused('server_unreachable'));
    await setImmediate();
    assert.equal(form().state.phase.kind, 'editing');
    assert.equal(recordSignedView(form().state).canSubmit, false);
    assert.equal(posts(), 0);

    await refocus(paper, Promise.resolve(previewResponse(paper)));
    assert.equal(form().state.requestId, opening.requestId);
    assert.equal(form().state.draft, opening.draft);
    assert.equal(recordSignedView(form().state).canSubmit, true);
    form().onWrite({ type: 'submit' });
    await setImmediate();
    assert.equal(recordSignedView(form().state).submit, 'Retry');
    assert.equal(recordSignedView(form().state).canSubmit, true);
    await refocus(paper, Promise.resolve(refused('server_unreachable')));
    assert.equal(recordSignedView(form().state).submit, 'Retry');
    assert.equal(recordSignedView(form().state).canSubmit, false);
    form().onWrite({ type: 'retry' });
    await setImmediate();
    assert.equal(posts(), 1);
    await refocus(paper, Promise.resolve(previewResponse(paper)));
    assert.equal(form().state.requestId, opening.requestId);
    assert.equal(recordSignedView(form().state).canSubmit, true);
    form().onWrite({ type: 'retry' });
    await setImmediate();
    assert.equal(posts(), 2);
  }, { loseFirstWrite: true }));

test('a confirmed change removes an available Retry even when the original paper returns', async () =>
  mountedSigning(async ({ form, refocus, posts }) => {
    form().onWrite({ type: 'submit' });
    await setImmediate();
    assert.equal(recordSignedView(form().state).submit, 'Retry');
    assert.equal(recordSignedView(form().state).canSubmit, true);
    await refocus(changedDigest, Promise.resolve(refused('server_unreachable')));
    form();
    assertStopped(renderForm(form().state));
    assert.match(renderForm(form().state), /The earlier attempt may have been recorded/);
    await refocus(paper, Promise.resolve(previewResponse(paper)));
    assertStopped(renderForm(form().state));
    form().onWrite({ type: 'retry' });
    await setImmediate();
    assert.equal(posts(), 1);
  }, { loseFirstWrite: true }));

test('the record signed dialog scrolls its body and keeps the actions inside the screen', () => {
  const css = readFileSync(new URL('./record-signed-dialog.css', import.meta.url), 'utf8');
  const shell = readFileSync(new URL('../shell/form-dialog.css', import.meta.url), 'utf8');
  const block = (selector: string) => css.slice(css.indexOf(selector), css.indexOf('}', css.indexOf(selector)));
  assert.match(block('.record-signed-dialog'), /overflow:\s*hidden/);
  assert.match(block('.record-signed-body'), /overflow:\s*auto/);
  assert.match(block('.record-signed-dialog form'), /grid-template-rows:\s*auto minmax\(0, 1fr\) auto/);
  assert.match(block('.record-signed-dialog'), /max-height:\s*calc\(100dvh - var\(--base-size-32\)\)/);
  assert.match(shell, /width:\s*min\(480px, calc\(100vw - var\(--base-size-32\)\)\)/);
  assert.match(shell, /--dialog-padding:\s*var\(--base-size-20\)/);
  assert.match(shell, /--dialog-field-height:\s*var\(--control-small-size\)/);
  const tokens = readFileSync(new URL('../design/tokens.css', import.meta.url), 'utf8');
  assert.match(tokens, /--control-small-size:\s*1\.75rem/);
  assert.match(shell, /height:\s*var\(--dialog-field-height\)/);
  assert.match(shell, /\.dialog-actions button\s*\{\s*width:\s*100%/);
  assert.match(shell, /\.dialog-actions :is\(\.button-main, button\[type="submit"\]\)\s*\{\s*order:\s*-1/);
  assert.match(shell, /max-width:\s*600px/);
  assert.match(shell, /width:\s*100%/);
  assert.match(shell, /margin-block:\s*auto var\(--status-room\)/);
  assert.doesNotMatch(shell, /::before|content:\s*["']×|close-dialog/);
});
