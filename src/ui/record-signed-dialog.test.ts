import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { messageForCode } from '../draws/model.ts';
import { deriveDraft, freezeTemplate, type EstimateTemplate } from '../estimate/model.ts';
import { pinFetchedRevision, buildPacket } from '../jobs/packet.ts';
import { createMemoryStore } from '../jobs/memory-store.ts';
import { recordAfterTabBroadcast } from '../jobs/reconcile.ts';
import { shouldLoadBroadcast } from '../jobs/revision.ts';
import { broadcastStored, jobBroadcastName, persistRecord, resetSyncForTests, useJobStorage } from '../jobs/sync.ts';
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
const estimateTemplate = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);

function previewFixture(): Parameters<Preview['PreviewScreen']>[0] {
  return {
    record: {
      snapshot: { jobId: acceptance.jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: 'Synthetic Site',
        templateId: estimateTemplate.id, draft: deriveDraft(estimateTemplate, acceptance.jobId), documents: [] },
      baseRevision: 8, pending: null, conflict: null, tabNotice: null, saveState: 'synced', documentSync: {},
      documentLocal: {}, pinnedPreview: null, localRevision: 1, stored: true, browserSaveError: false, writerId: 'synthetic-tab',
    },
    unsavedEdit: false, loadRefreshSettled: true, refreshSavedCopy: async () => {},
    isCurrent: () => true, onPin: () => {}, view: 'contract', onViewChange: () => {},
  };
}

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
    jobId: 'synthetic-job', baseRevision: 9, requestId: 'req-1', estimateRevision: 8, ...draft,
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
  const props = previewFixture();
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  let openingReads = 0;
  let nextPreviewRead: ReturnType<typeof deferred<Response>> | undefined;
  let current = paper;
  const api = callsOf(async (url) => {
    const { acceptedRevision, packetDigest } = current;
    if (url === '/api/operations/estimate.lock_status') {
      openingReads += 1;
      return Response.json({ ok: true, result: { locked: true, acceptedRevision, drawRevision: acceptedRevision + 1,
        packet: { jobId: acceptance.jobId, revision: acceptedRevision, digest: packetDigest,
          contractorChargeCents: current === paper ? acceptance.amountCents : undefined } } });
    }
    if (url === '/api/operations/contract.record_signed') return saved();
    if (url === '/api/operations/revision.read') {
      return Response.json({ ok: true, result: { jobId: acceptance.jobId, revision: acceptedRevision, snapshot: props.record.snapshot } });
    }
    if (url === '/api/operations/preview.read') {
      const held = nextPreviewRead;
      nextPreviewRead = undefined;
      return held?.promise ?? paperAnswer();
    }
    assert.equal(url, '/api/operations/contract.read');
    return Response.json({ ok: true, result: { jobId: acceptance.jobId, revision: acceptedRevision + 1,
      data: { status: 'not_signed', acceptedRevision, packetDigest, signings: [] } } });
  });
  const paperAnswer = () => Response.json({ ok: true, result: {
    jobId: acceptance.jobId, revision: current.acceptedRevision, accepted: true,
    packet: { ...buildPacket(props.record.snapshot, current.acceptedRevision, estimateTemplate), digest: current.packetDigest },
  } });
  globalThis.fetch = api.fetcher;
  Object.assign(globalThis, { window: new EventTarget() });
  const renderPreview = () => elements(previewTree.render(() => PreviewScreen(props)));
  const printButton = () => nodesOf(previewTree.render(() => PreviewScreen(props)))
    .find((element) => element.type === 'button' && element.props.children === 'Print')?.props;
  type BarProps = Parameters<Bar['ContractBar']>[0];
  type DialogProps = Parameters<Dialog['RecordSignedDialog']>[0];
  type FormProps = Parameters<Dialog['RecordSignedForm']>[0];
  async function settlePreview() {
    renderPreview();
    await setImmediate();
    renderPreview();
    await setImmediate();
  }
  async function open() {
    const barTree = hookFrame();
    const renderBar = () => {
      const barProps = renderPreview().find((element) => element.type === ContractBar)?.props as BarProps;
      assert.ok(barProps);
      return elements(barTree.render(() => ContractBar(barProps)));
    };
    renderBar();
    await setImmediate();
    const button = renderBar().find((element) => element.type === 'button' && element.props.children === 'Record signed');
    assert.ok(button);
    const priorReads = openingReads;
    (button.props.onClick as () => void)();
    await setImmediate();
    assert.equal(openingReads, priorReads + 1, 'clicking Record signed makes one opening read');
    const frame = hookFrame();
    const renderDialog = () => {
      const dialogProps = renderBar().find((element) => element.type === RecordSignedDialog)?.props as DialogProps;
      assert.ok(dialogProps);
      return frame.render(() => RecordSignedDialog(dialogProps)).props as FormProps;
    };
    return { barTree, frame, renderBar, renderDialog };
  }
  try {
    // Prime the existing Preview lock read before taking the bar props.
    await settlePreview();
    const first = await open();
    const form = first.renderDialog();
    form.dispatch({ type: 'field', name: 'signedBy', value: draft.signedBy });
    form.dispatch({ type: 'field', name: 'signedOn', value: draft.signedOn });
    const held = nextPreviewRead = deferred<Response>();
    window.dispatchEvent(new Event('focus'));
    await settlePreview();
    first.renderDialog();
    const waiting = first.renderDialog();
    waiting.dispatch({ type: 'file', file });
    assert.equal(first.renderDialog().state.phase.kind, 'editing', 'file-picker focus suspends the write without ending the dialog');
    assert.equal(recordSignedView(first.renderDialog().state).canSubmit, false);
    assertHeld(renderForm(first.renderDialog().state));
    assert.equal(printButton()?.disabled, true);
    waiting.onWrite({ type: 'submit' });
    assert.equal(api.calls.some(({ url }) => url === '/api/operations/contract.record_signed'), false);
    held.resolve(paperAnswer());
    await setImmediate();
    first.renderDialog();
    const resumed = first.renderDialog().state;
    assert.equal(resumed.requestId, form.state.requestId);
    assert.equal(recordSignedView(resumed).canSubmit, true);
    assertHeld(renderForm(resumed));
    assert.equal(printButton()?.disabled, false);

    const mismatch = nextPreviewRead = deferred<Response>();
    window.dispatchEvent(new Event('focus'));
    await settlePreview();
    // The lock read still reports the original acceptance. The default paper read sees the
    // same estimate revision after unlock, before an unchanged reacceptance restores it.
    mismatch.resolve(Response.json({ ok: true, result: {
      jobId: acceptance.jobId, revision: paper.acceptedRevision, accepted: false,
      packet: buildPacket(props.record.snapshot, paper.acceptedRevision, estimateTemplate),
    } }));
    await setImmediate();
    function assertOldDialogCannotWrite() {
      first.renderDialog();
      const old = first.renderDialog();
      assert.equal(old.state.requestId, form.state.requestId);
      assertStopped(renderForm(old.state));
      old.onWrite({ type: 'submit' });
      old.onWrite({ type: 'retry' });
      assert.equal(api.calls.some(({ url }) => url === '/api/operations/contract.record_signed'), false);
    }
    assert.equal(printButton()?.disabled, true);
    assertOldDialogCannotWrite();
    window.dispatchEvent(new Event('focus'));
    await settlePreview();
    assert.equal(printButton()?.disabled, false, 'the original accepted paper is readable again');
    assertOldDialogCannotWrite();

    current = { ...paper, packetDigest: 'new-digest-at-the-same-revision' };
    window.dispatchEvent(new Event('focus'));
    await settlePreview();
    first.renderDialog();
    assertStopped(renderForm(first.renderDialog().state));
    first.renderDialog().onClose();
    first.renderBar();
    await setImmediate();
    assert.equal(api.calls.at(-1)?.url, '/api/operations/contract.read', 'Close refreshes standing');
    first.frame.unmount();
    first.barTree.unmount();
    props.view = 'proposal';
    assert.ok(!renderPreview().some((element) => element.type === ContractBar));
    props.view = 'contract';
    current = movedPaper;
    window.dispatchEvent(new Event('focus'));
    await settlePreview();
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

test('an integrity refusal hides a stored paper and Print, while loss of connection shows the last pin', async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as Preview;
  const frame = hookFrame();
  const props = previewFixture();
  props.view = 'proposal';
  const { snapshot } = props.record;
  const packet = { ...buildPacket(snapshot, 8, estimateTemplate), digest: paper.packetDigest };
  props.record = pinFetchedRevision(props.record, snapshot, packet, true);
  let reachable = true;
  let prints = 0;
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  Object.assign(globalThis, { window: Object.assign(new EventTarget(), { print: () => { prints += 1; } }) });
  globalThis.fetch = async (url) => {
    assert.equal(url, '/api/operations/estimate.lock_status');
    if (!reachable) throw new TypeError('connection lost');
    return Response.json({ ok: false, error: { code: 'packet_digest_mismatch', message: 'The accepted packet no longer matches its fingerprint.' } }, { status: 422 });
  };
  const render = () => nodesOf(frame.render(() => PreviewScreen(props)));
  const print = (nodes: ReturnType<typeof render>) => nodes.find((el) => el.type === 'button' && el.props.children === 'Print')!.props;
  try {
    render();
    await setImmediate();
    const refusedView = render();
    assert.ok(refusedView.some(({ props }) => props.children === 'The accepted packet no longer matches its fingerprint.'));
    assert.ok(!refusedView.some(({ props }) => props.packet !== undefined));
    assert.equal(print(refusedView).disabled, true);
    (print(refusedView).onClick as () => void)();
    assert.equal(prints, 0);
    reachable = false;
    window.dispatchEvent(new Event('focus'));
    render();
    await setImmediate();
    const offline = render();
    assert.ok(offline.some(({ props }) => props.children === 'Acceptance status unavailable'));
    assert.deepEqual(offline.find(({ props }) => props.packet)?.props.packet, packet);
    assert.equal(print(offline).disabled, false);
    (print(offline).onClick as () => void)();
    assert.equal(prints, 1);
  } finally {
    frame.unmount();
    globalThis.fetch = origFetch;
    Object.assign(globalThis, { window: origWindow });
  }
});

test('two clean Preview tabs revalidate the same broadcast pin without saving it again', { timeout: 10_000 }, async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as Preview;
  const first = previewFixture();
  const second = previewFixture();
  first.view = second.view = 'proposal';
  second.record.writerId = 'synthetic-second-tab';
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  await memory.store.saveRecord(first.record, 'edit');
  const channel = new BroadcastChannel(jobBroadcastName(acceptance.jobId));
  const frames = [hookFrame(), hookFrame()];
  const packet = { ...buildPacket(first.record.snapshot, 8, estimateTemplate), digest: paper.packetDigest };
  const adopted = deferred<void>();
  const saves: Promise<unknown>[] = [];
  const secondWriter = second.record.writerId;
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  let paperReads = 0;
  Object.assign(globalThis, { window: new EventTarget() });
  globalThis.fetch = async (url) => {
    if (url === '/api/operations/estimate.lock_status') return Response.json({ ok: true, result: { ...paper, locked: true, packet } });
    assert.equal(url, '/api/operations/preview.read');
    paperReads += 1;
    return Response.json({ ok: true, result: { jobId: acceptance.jobId, revision: 8, accepted: true, packet } });
  };
  channel.onmessage = async ({ data }) => {
    if (data.writerId === secondWriter || !shouldLoadBroadcast(second.record, data.localRevision, data.baseRevision)) return;
    const stored = await memory.store.loadRecord(acceptance.jobId);
    assert.ok(stored);
    second.record = recordAfterTabBroadcast(second.record, stored, false);
    adopted.resolve();
  };
  for (const tab of [first, second]) {
    const writerId = tab.record.writerId;
    tab.isCurrent = (record) => tab.record === record;
    tab.onPin = (next) => {
      saves.push(persistRecord({ ...next, writerId }).then((stored) => { tab.record = stored; broadcastStored(stored); }));
    };
  }
  async function readTab(index: number) {
    const props = [first, second][index]!;
    for (let step = 0; step < 3; step += 1) {
      frames[index]!.render(() => PreviewScreen(props));
      await setImmediate();
    }
  }
  try {
    await readTab(0);
    assert.equal(saves.length, 1);
    await adopted.promise;
    assert.deepEqual(second.record.pinnedPreview, first.record.pinnedPreview);
    const storedRevision = second.record.localRevision;
    await readTab(1);
    assert.equal(paperReads, 2, 'each tab verifies the same saved accepted paper');
    assert.equal(saves.length, 1, 'the second verified read neither saves nor broadcasts another pin');
    assert.equal((await memory.store.loadRecord(acceptance.jobId))?.localRevision, storedRevision);
  } finally {
    channel.close();
    frames.forEach((frame) => frame.unmount());
    globalThis.fetch = originalFetch;
    Object.assign(globalThis, { window: originalWindow });
    resetSyncForTests();
  }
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
