import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exclusionsId, paperIds, type WordingPack, type WordingStatus } from '../src/documents/wording.ts';
import { canonicalJson } from '../src/jobs/revision.ts';
import { defaultSettings } from './billing-store.ts';
import { defaultContract } from '../src/billing/contract-wording.ts';
import { defaultWaivers } from '../src/billing/waiver.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const progress = 'waiver.conditional_progress';
const final = 'waiver.conditional_final';
const unconditional = 'waiver.unconditional_progress';
const terms = 'contract.terms';
const body = 'Synthetic waiver paragraph for tests.';
const actor = { kind: 'agent', label: 'Synthetic Loader' } as const;
const at = '2026-11-30T15:00:00Z';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-wording-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) => runOperation(store, name, input, actor, () => at);
  return { directory, store, call };
}

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation} refused ${answer.error.code}: ${answer.error.message}`);
  return answer.result as T;
}

function refusal(answer: OperationAnswer, status: number, code: string) {
  if (answer.ok) assert.fail(`${answer.operation} accepted; expected ${code}`);
  assert.equal(answer.error.code, code);
  assert.equal(httpStatus(answer), status);
  return answer.error;
}

type Saved = { revision: number; replayed: boolean; data: WordingStatus & { waiverEnabled: boolean }; history: { actor: typeof actor } };
const pack = (extra: Partial<WordingPack>): WordingPack => ({ schema: 'wording-pack/v1', source: 'Synthetic source', ...extra });

test('Documents operations retain wording and replay each write at its original revision', (t) => {
  const { call, directory } = fixture(t);
  const status = () => ok<WordingStatus>(call('documents.wording_status'));
  const initial = status();
  assert.equal(initial.revision, 1);
  assert.equal(initial.waiverOnEveryDraw, false);
  assert.deepEqual(Object.keys(initial.papers), paperIds);
  assert.ok(Object.values(initial.papers).every((paper) => !paper.loaded && paper.sha256 === null));
  const id = { paper: unconditional };
  refusal(call('documents.read_wording', id), 404, 'wording_not_loaded');
  refusal(call('documents.read_wording', { paper: 'toString' }), 400, 'invalid_input');
  refusal(call('documents.remove_wording', { ...id, baseRevision: 1, requestId: 'remove-unloaded' }), 404, 'wording_not_loaded');
  const slots = { body: `${body}\n\nA second synthetic paragraph.`, title: 'Synthetic title', citation: 'Synthetic citation', note: 'Synthetic note' };
  const load = { baseRevision: 1, requestId: 'load', pack: pack({ papers: { [unconditional]: slots } }) };
  refusal(call('documents.load_wording', { ...load, baseRevision: undefined }), 428, 'base_revision_required');
  const loaded = ok<Saved>(call('documents.load_wording', load));
  assert.equal(loaded.revision, 2);
  assert.equal(loaded.data.waiverEnabled, false);
  assert.equal(loaded.data.waiverOnEveryDraw, false);
  assert.deepEqual(loaded.history.actor, actor);
  const summary = status().papers[unconditional];
  const sha256 = createHash('sha256').update(canonicalJson(slots)).digest('hex');
  assert.deepEqual(summary, { loaded: true, sample: false, source: 'Synthetic source', loadedAt: at, loadedBy: actor, sha256, filledSlots: ['body', 'title', 'citation', 'note'] });
  assert.equal(JSON.stringify(status()).includes(body), false);
  assert.deepEqual(ok(call('documents.read_wording', id)), { ...summary, ...id, slots });
  refusal(call('documents.update_settings', { baseRevision: 1, requestId: 'stale', waiverOnEveryDraw: false }), 409, 'stale_base_revision');
  refusal(call('documents.load_wording', { ...load, pack: pack({ papers: { [unconditional]: { body } } }) }), 409, 'request_id_reused');
  const change = { baseRevision: 2, requestId: 'replace', pack: pack({ papers: { [unconditional]: { body } } }) };
  assert.equal(ok<Saved>(call('documents.load_wording', change)).data.waiverEnabled, false);
  const remove = { ...id, baseRevision: 3, requestId: 'remove' };
  assert.equal(ok<Saved>(call('documents.remove_wording', remove)).data.papers[unconditional].loaded, false);
  refusal(call('documents.read_wording', id), 404, 'wording_not_loaded');
  const off = { baseRevision: 4, requestId: 'switch', waiverOnEveryDraw: false };
  assert.equal(ok<Saved>(call('documents.update_settings', off)).data.waiverOnEveryDraw, false);
  for (const [name, input, revision] of [['load_wording', load, 2], ['remove_wording', remove, 4], ['update_settings', off, 5]] as const) {
    const replay = ok<Saved>(call(`documents.${name}`, input));
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, revision);
  }
  const stored = JSON.parse(readFileSync(join(directory, 'wording.json'), 'utf8'));
  assert.deepEqual(stored.history[1].previous[unconditional].slots, slots);
  assert.equal(stored.history[2].previous[unconditional].slots.body, body);
  assert.equal(stored.history.length, 4);
  assert.equal(stored.requests.switch.result.history.at, at);
});

test('pack entry and slot limits are checked before a change is saved', (t) => {
  const { call } = fixture(t);
  const load = (value: unknown) => call('documents.load_wording', { baseRevision: 1, requestId: 'validate', pack: value });
  const valid = pack({ papers: { [progress]: { body } } });
  for (const invalid of [
    { ...valid, schema: 'wording-pack/v2' }, { ...valid, source: 'x'.repeat(201) }, { ...valid, extra: true }, { ...valid, sample: 'true' },
    { ...valid, papers: [] }, { ...valid, papers: {} }, { ...valid, papers: { bogus: { body } } }, { ...valid, lists: { bogus: [body] } },
    { ...valid, papers: { [progress]: { title: body } } }, { ...valid, papers: { [progress]: { body: '  ' } } },
    { ...valid, papers: { [progress]: { body, title: 100 } } }, { ...valid, papers: { [progress]: { body: 'x'.repeat(8001) } } },
    ...Object.entries({ title: 201, citation: 201, note: 2001 }).map(([slot, size]) => ({ ...valid, papers: { [progress]: { body, [slot]: 'x'.repeat(size) } } })),
    { ...valid, papers: { [terms]: { body, note: 'Synthetic note' } } },
  ]) refusal(load(invalid), 400, 'invalid_input');
  for (const [paper, slot, code] of [[progress, 'title', 'waiver_text_invalid'], [terms, 'body', 'contract_text_invalid']] as const) {
    const error = refusal(load({ ...valid, papers: { [paper]: { body, [slot]: 'Synthetic {amout}' } } }), 422, code);
    assert.deepEqual(error.details, { paper, slot, field: 'amout' });
    assert.match(error.message, /\{amout\}/);
  }
  assert.equal(ok<WordingStatus>(call('documents.wording_status')).revision, 1);
});

test('the standard exclusions list loads, replaces and removes intact, with row-only status', (t) => {
  const { call, directory } = fixture(t);
  const id = { paper: exclusionsId };
  const rows = ['Synthetic exclusion one.', 'Synthetic exclusion two.'];
  const load = (baseRevision: number, requestId: string, items: string[], sample = false) => call('documents.load_wording', {
    baseRevision, requestId, pack: pack({ sample, lists: { [exclusionsId]: items } }),
  });
  for (const invalid of [Array(51).fill(body) as string[], [''], ['Synthetic {field}'], ['x'.repeat(501)]]) {
    refusal(load(1, 'bad-list', invalid), 400, 'invalid_input');
  }
  const loaded = ok<Saved>(load(1, 'load-list', rows));
  assert.equal(loaded.data.lists[exclusionsId].rowCount, 2);
  assert.equal(loaded.data.waiverOnEveryDraw, false);
  assert.deepEqual(ok<{ rows: string[] }>(call('documents.read_wording', id)).rows, rows);
  assert.equal(JSON.stringify(loaded.data).includes(rows[0]!), false);
  const replaced = ok<Saved>(load(2, 'replace-list', [body], true));
  assert.equal(replaced.data.lists[exclusionsId].sample, true);
  assert.deepEqual(ok<{ rows: string[] }>(call('documents.read_wording', id)).rows, [body]);
  const removed = ok<Saved>(call('documents.remove_wording', { ...id, baseRevision: 3, requestId: 'remove-list' }));
  assert.equal(removed.data.lists[exclusionsId].loaded, false);
  refusal(call('documents.read_wording', id), 404, 'wording_not_loaded');
  const stored = JSON.parse(readFileSync(join(directory, 'wording.json'), 'utf8'));
  assert.deepEqual(stored.history[1].previous[exclusionsId].rows, rows);
  assert.deepEqual(stored.history[2].previous[exclusionsId].rows, [body]);
});

test('first open carries over legacy wording once and never rewrites Billing', (t) => {
  const { call, directory } = fixture(t);
  const settings = {
    ...defaultSettings(),
    waivers: { ...defaultWaivers, finalText: 'Synthetic legacy final.' },
    contract: { ...defaultContract, text: 'Synthetic legacy terms.' },
  };
  const path = join(directory, 'billing.json');
  const original = JSON.stringify({ schema: 'billing-store/v1', customers: {}, invoices: {}, requests: {}, history: [], settings }, null, 2);
  writeFileSync(path, original);
  const status = ok<WordingStatus>(call('documents.wording_status'));
  assert.equal(status.waiverOnEveryDraw, true);
  assert.equal(status.papers[progress].loaded, false);
  for (const [id, body] of [[final, settings.waivers.finalText], [terms, settings.contract.text]]) {
    const paper = ok<{ slots: { body: string }; source: string; sample: boolean }>(call('documents.read_wording', { paper: id }));
    assert.deepEqual(paper.slots, { body });
    assert.equal(paper.source, 'Typed in Settings');
    assert.equal(paper.sample, false);
  }
  assert.equal(readFileSync(path, 'utf8'), original);
  ok(call('documents.remove_wording', { paper: final, requestId: 'remove-import', baseRevision: 1 }));
  refusal(call('documents.read_wording', { paper: final }), 404, 'wording_not_loaded');
  assert.equal(ok<typeof settings>(call('billing.get_settings')).waivers.finalText, '');
  assert.equal(readFileSync(path, 'utf8'), original);
});

test('Washington contract notices support loaded, absent and sample states, slot checks, and older wording packs', (t) => {
  const { call, directory } = fixture(t);
  const defectNotice = 'contract.defect_notice';
  const customerNotice = 'contract.customer_notice';

  const initial = ok<WordingStatus>(call('documents.wording_status'));
  assert.equal(initial.papers[defectNotice].loaded, false);
  assert.equal(initial.papers[customerNotice].loaded, false);
  refusal(call('documents.read_wording', { paper: defectNotice }), 404, 'wording_not_loaded');
  refusal(call('documents.read_wording', { paper: customerNotice }), 404, 'wording_not_loaded');

  // Reject disallowed slots and unknown {field} tokens with contract_text_invalid (422)
  refusal(call('documents.load_wording', {
    baseRevision: 1, requestId: 'bad-defect-slot',
    pack: pack({ papers: { [defectNotice]: { body: 'Synthetic defect notice.', note: 'Not allowed here.' } } }),
  }), 400, 'invalid_input');
  for (const [noticeId, field] of [
    [defectNotice, 'contractAmount'],
    [defectNotice, 'contingency'],
    [defectNotice, 'business'],
    [customerNotice, 'unknownField'],
  ] as const) {
    const error = refusal(call('documents.load_wording', {
      baseRevision: 1, requestId: `bad-field-${noticeId}-${field}`,
      pack: pack({ papers: { [noticeId]: { body: `Synthetic {${field}} notice.` } } }),
    }), 422, 'contract_text_invalid');
    assert.deepEqual(error.details, { paper: noticeId, slot: 'body', field });
  }
  assert.equal(ok<WordingStatus>(call('documents.wording_status')).revision, 1);
  refusal(call('documents.read_wording', { paper: defectNotice }), 404, 'wording_not_loaded');

  // Older wording pack without the new notice IDs still imports and leaves notices unloaded
  const olderPack = ok<Saved>(call('documents.load_wording', {
    baseRevision: 1, requestId: 'older-pack',
    pack: pack({ papers: { [terms]: { body: 'Synthetic contract terms for {customer}.' } } }),
  }));
  assert.equal(olderPack.data.papers[terms].loaded, true);
  assert.equal(olderPack.data.papers[defectNotice].loaded, false);
  assert.equal(olderPack.data.papers[customerNotice].loaded, false);

  // Sample state
  const sampleDefectSlots = { title: 'Synthetic Defect Title', citation: 'Synthetic Citation A', body: 'Synthetic defect body.' };
  const sampleCustomerSlots = {
    title: 'Synthetic Customer Notice Title', citation: 'Synthetic Citation B',
    body: 'Synthetic customer notice body.', note: 'Synthetic receipt acknowledgment.',
  };
  const sampleLoaded = ok<Saved>(call('documents.load_wording', {
    baseRevision: 2, requestId: 'load-sample-notices',
    pack: pack({ sample: true, papers: { [defectNotice]: sampleDefectSlots, [customerNotice]: sampleCustomerSlots } }),
  }));
  assert.equal(sampleLoaded.data.papers[defectNotice].loaded, true);
  assert.equal(sampleLoaded.data.papers[defectNotice].sample, true);
  assert.deepEqual(sampleLoaded.data.papers[defectNotice].filledSlots, ['title', 'citation', 'body']);
  assert.equal(sampleLoaded.data.papers[customerNotice].loaded, true);
  assert.equal(sampleLoaded.data.papers[customerNotice].sample, true);
  assert.deepEqual(sampleLoaded.data.papers[customerNotice].filledSlots, ['title', 'citation', 'body', 'note']);

  // Non-sample replacement and readback
  const realDefectSlots = { title: 'Synthetic Final Defect Title', citation: 'Synthetic Ref 1', body: 'Synthetic non-sample defect text.' };
  const realCustomerSlots = { title: 'Synthetic Final Customer Title', citation: 'Synthetic Ref 2', body: 'Synthetic non-sample customer text.', note: 'Synthetic receipt line.' };
  const realLoaded = ok<Saved>(call('documents.load_wording', {
    baseRevision: 3, requestId: 'load-real-notices',
    pack: pack({ sample: false, papers: { [defectNotice]: realDefectSlots, [customerNotice]: realCustomerSlots } }),
  }));
  assert.equal(realLoaded.data.papers[defectNotice].sample, false);
  assert.equal(realLoaded.data.papers[customerNotice].sample, false);
  assert.deepEqual(ok<{ slots: typeof realDefectSlots }>(call('documents.read_wording', { paper: defectNotice })).slots, realDefectSlots);
  assert.deepEqual(ok<{ slots: typeof realCustomerSlots }>(call('documents.read_wording', { paper: customerNotice })).slots, realCustomerSlots);

  // Remove one notice and verify absent state
  const removed = ok<Saved>(call('documents.remove_wording', { baseRevision: 4, requestId: 'remove-defect', paper: defectNotice }));
  assert.equal(removed.data.papers[defectNotice].loaded, false);
  assert.equal(removed.data.papers[customerNotice].loaded, true);
  refusal(call('documents.read_wording', { paper: defectNotice }), 404, 'wording_not_loaded');

  // Existing wording.json written before the two notice IDs existed still reads cleanly
  const stored = JSON.parse(readFileSync(join(directory, 'wording.json'), 'utf8'));
  delete stored.papers[defectNotice];
  delete stored.papers[customerNotice];
  writeFileSync(join(directory, 'wording.json'), JSON.stringify(stored));
  const legacyRead = ok<WordingStatus>(call('documents.wording_status'));
  assert.equal(legacyRead.papers[terms].loaded, true);
  assert.equal(legacyRead.papers[defectNotice].loaded, false);
  assert.equal(legacyRead.papers[customerNotice].loaded, false);
});

// ---------------------------------------------------------------------------------------------------------------
// A wording.json replacement that Windows still holds after the store's bounded retry

/** Count and optionally fail every rename onto wording.json; `decide` returns the code to fail with, or null. */
/** Each save's own stage beside wording.json, `wording.json.<uuid>.tmp`, and its ownership record (see jobs-stage). */
const wordingStagePattern = /^wording\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const wordingStages = (directory: string) => fs.readdirSync(directory).filter((name) => wordingStagePattern.test(name) || name.startsWith('.staging-wording+'));

function heldWordingSave(t: TestContext, directory: string, decide: () => string | null) {
  const destination = join(directory, 'wording.json');
  const rename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === destination) {
      attempts += 1;
      const code = decide();
      if (code) throw Object.assign(new Error(`synthetic ${code} replacing ${destination}`), { code, syscall: 'rename' });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return { attempts: () => attempts };
}

/** A synthetic install with the unconditional waiver loaded at revision 2. */
function wordingInstall(t: TestContext) {
  const { directory, store, call } = fixture(t);
  ok(call('documents.wording_status'));
  ok(call('documents.load_wording', { baseRevision: 1, requestId: 'seed', pack: pack({ papers: { [unconditional]: { body } } }) }));
  const disk = () => {
    const bytes = readFileSync(join(directory, 'wording.json'));
    const data = JSON.parse(bytes.toString('utf8')) as { revision: number; waiverOnEveryDraw: boolean; papers: Record<string, unknown>; lists: Record<string, unknown>; requests: Record<string, unknown>; history: { requestId: string }[] };
    return { bytes, revision: data.revision, waiverOnEveryDraw: data.waiverOnEveryDraw, papers: data.papers, lists: data.lists,
      receipts: Object.keys(data.requests).sort(), history: data.history.map(({ requestId }) => requestId) };
  };
  return { directory, store, call, disk };
}

function assertWordingSaveBusy(answer: OperationAnswer, directory: string) {
  const error = refusal(answer, 423, 'wording_save_busy');
  assert.equal(error.details, undefined);
  assert.match(error.message, /not saved.*Nothing changed\. Send the same change again/);
  const wire = JSON.stringify(answer);
  assert.equal(wire.includes(directory.replaceAll('\\', '\\\\')) || wire.includes('synthetic'), false, 'no local path or rename error');
}

const synthetic = 'Synthetic replacement waiver paragraph for the held-save test.';

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`wording writes held by ${code} on every attempt answer 423 wording_save_busy, then each same request saves once and replays`, (t) => {
    const { directory, call, disk } = wordingInstall(t);
    let held = false;
    const save = heldWordingSave(t, directory, () => (held ? code : null));
    const writes = [
      ['load_wording', { requestId: 'held-load', pack: pack({ papers: { [unconditional]: { body: synthetic } } }) }],
      ['remove_wording', { requestId: 'held-remove', paper: unconditional }],
      ['update_settings', { requestId: 'held-switch', waiverOnEveryDraw: true }],
    ] as const;
    let attempts = 0;
    for (const [name, fields] of writes) {
      const before = disk();
      const input = { ...fields, baseRevision: before.revision };
      held = true;
      assertWordingSaveBusy(call(`documents.${name}`, input), directory);
      attempts += 5;
      assert.equal(save.attempts(), attempts, 'the store\'s bounded schedule');
      // The previous wording.json bytes, entries and load facts, switch, revision, receipts and history are unchanged.
      // This save's own stage was removed at once, since Windows allowed it; nothing else was written beside wording.json.
      assert.deepEqual(disk(), before);
      assert.deepEqual(wordingStages(directory), []);
      // Validation, missing wording, stale and reused-request refusals keep their answers without a save attempt.
      refusal(call('documents.load_wording', { ...input, requestId: 'held-bad-pack', pack: { schema: 'wording-pack/v0' } }), 400, 'invalid_input');
      refusal(call('documents.remove_wording', { baseRevision: before.revision, requestId: 'held-missing', paper: terms }), 404, 'wording_not_loaded');
      refusal(call(`documents.${name}`, { ...input, baseRevision: before.revision - 1, requestId: 'held-stale' }), 409, 'stale_base_revision');
      refusal(call(`documents.${name}`, { ...input, requestId: 'seed' }), 409, 'request_id_reused');
      assert.equal(save.attempts(), attempts);

      held = false;
      const saved = ok<Saved>(call(`documents.${name}`, input));
      assert.deepEqual([saved.revision, saved.replayed], [before.revision + 1, false]);
      const replay = ok<Saved>(call(`documents.${name}`, input));
      assert.deepEqual({ ...replay, replayed: false }, saved);
      assert.equal(replay.replayed, true);
      attempts += 1;
      assert.equal(save.attempts(), attempts, 'one save for the commit, none for the replay');
      assert.deepEqual(wordingStages(directory), [], 'no stage or ownership record is left');
    }
    const after = disk();
    assert.deepEqual([after.revision, after.history], [5, ['seed', 'held-load', 'held-remove', 'held-switch']]);
    assert.deepEqual([Object.keys(after.papers), after.waiverOnEveryDraw], [[], true]);
  });
}

test('a sharing-class failure writing the temporary wording file keeps its own error; only an exhausted final rename is wording_save_busy', (t) => {
  const { directory, call, disk } = wordingInstall(t);
  const before = disk();
  const open = fs.openSync;
  const held = Object.assign(new Error('synthetic EBUSY writing the temporary file'), { code: 'EBUSY', syscall: 'open' });
  let tempWrites = 0;
  // Each save creates its own stage `wording.json.<uuid>.tmp`; refuse creating it.
  const stub = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (wordingStagePattern.test(String(args[0]).split(/[\\/]/).pop()!)) {
      tempWrites += 1;
      throw held;
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  const save = heldWordingSave(t, directory, () => null);
  for (const [name, input] of [
    ['documents.load_wording', { baseRevision: 2, requestId: 'temp-load', pack: pack({ papers: { [unconditional]: { body: synthetic } } }) }],
    ['documents.remove_wording', { baseRevision: 2, requestId: 'temp-remove', paper: unconditional }],
    ['documents.update_settings', { baseRevision: 2, requestId: 'temp-switch', waiverOnEveryDraw: true }],
  ] as const) {
    // The exact original error propagates, not the named refusal: no rename was attempted.
    let answer: OperationAnswer | undefined;
    assert.throws(() => { answer = call(name, input); }, (error) => error === held);
    assert.equal(answer, undefined, `${name} answered ${JSON.stringify(answer)}`);
  }
  assert.equal(tempWrites, 3);
  assert.equal(save.attempts(), 0, 'no rename was attempted');
  // No revision, receipt, history or wording changed.
  assert.deepEqual(disk(), before);
});

test('a wording write held briefly is waited out and saves one revision', (t) => {
  const { directory, call, disk } = wordingInstall(t);
  let failures = 2;
  const save = heldWordingSave(t, directory, () => (failures-- > 0 ? 'EBUSY' : null));
  const saved = ok<Saved>(call('documents.remove_wording', { baseRevision: 2, requestId: 'brief-remove', paper: unconditional }));
  assert.deepEqual([saved.revision, saved.replayed], [3, false]);
  assert.equal(save.attempts(), 3);
  assert.deepEqual(disk().history, ['seed', 'brief-remove']);
});

test('another wording save error gets one attempt and keeps its own error', (t) => {
  const { directory, call, disk } = wordingInstall(t);
  const before = disk();
  const save = heldWordingSave(t, directory, () => 'EIO');
  assert.throws(() => call('documents.remove_wording', { baseRevision: 2, requestId: 'eio-remove', paper: unconditional }),
    (error) => (error as NodeJS.ErrnoException).code === 'EIO' && (error as Error).message.startsWith('synthetic EIO'));
  assert.equal(save.attempts(), 1);
  assert.deepEqual(disk(), before);
});

test('setting up a missing wording.json held on every attempt answers 423 wording_save_busy; the same read then sets it up once', (t) => {
  const { directory, call } = fixture(t);
  let held = true;
  const save = heldWordingSave(t, directory, () => (held ? 'EBUSY' : null));
  const answer = call('documents.wording_status');
  const error = refusal(answer, 423, 'wording_save_busy');
  assert.equal(error.details, undefined);
  assert.match(error.message, /could not be set up because Windows is still using it\. Try again shortly\./);
  assert.equal(/Nothing|saved|change/.test(error.message), false, 'no claim about any earlier request');
  const wire = JSON.stringify(answer);
  assert.equal(wire.includes(directory.replaceAll('\\', '\\\\')) || wire.includes('synthetic'), false, 'no local path or rename error');
  assert.equal(save.attempts(), 5, 'the store\'s bounded schedule');
  assert.equal(existsSync(join(directory, 'wording.json')), false, 'wording.json was not created');
  assert.equal(wordingStages(directory).length, 0, 'the stage Windows let go is removed with its record');

  held = false;
  assert.equal(ok<WordingStatus>(call('documents.wording_status')).revision, 1);
  assert.equal(save.attempts(), 6, 'set up once');
  assert.equal(ok<WordingStatus>(call('documents.wording_status')).revision, 1);
  assert.equal(save.attempts(), 6, 'a later read only reads');
});

test('setting up a missing wording.json keeps an EIO rename error and a stage-creation error as they are', (t) => {
  const { directory, call } = fixture(t);
  const save = heldWordingSave(t, directory, () => 'EIO');
  assert.throws(() => call('documents.wording_status'), (error) => (error as NodeJS.ErrnoException).code === 'EIO');
  assert.equal(save.attempts(), 1, 'another error gets one attempt');
  assert.equal(existsSync(join(directory, 'wording.json')), false);

  const open = fs.openSync;
  const creating = Object.assign(new Error('synthetic EBUSY creating the wording stage'), { code: 'EBUSY', syscall: 'open' });
  const stub = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (wordingStagePattern.test(String(args[0]).split(/[\\/]/).pop()!)) throw creating;
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  assert.throws(() => call('documents.wording_status'), (error) => error === creating);
  assert.equal(save.attempts(), 1, 'no rename was attempted');
});

const root = fileURLToPath(new URL('..', import.meta.url));

function runProjects(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], {
      cwd: root, env: { ...process.env, ...env }, timeout: 30_000,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

test('over the local API and the projects CLI, a held wording save answers 423 wording_save_busy, then the same request saves once', async (t) => {
  const { directory, store, disk } = wordingInstall(t);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { if (server.listening) server.close(); });
  const address = server.address();
  const api = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  // Plain node:http with no pooled agent: fetch's pooled socket can trip a libuv assertion under --test-force-exit on Windows.
  const post = (name: string, input: Record<string, unknown>) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sent = httpRequest(`${api}/api/operations/${name}`, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (answer) => {
      let text = '';
      answer.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => resolve({ status: answer.statusCode ?? 0, text }));
    });
    sent.on('error', reject);
    sent.end(JSON.stringify({ input, actor: { kind: 'person' } }));
  });
  let held = true;
  const save = heldWordingSave(t, directory, () => (held ? 'EPERM' : null));
  const before = disk();
  const appLoad = { baseRevision: 2, requestId: 'app-load', pack: pack({ papers: { [unconditional]: { body: synthetic } } }) };
  const busy = await post('documents.load_wording', appLoad);
  assert.equal(busy.status, 423);
  assertWordingSaveBusy(JSON.parse(busy.text) as OperationAnswer, directory);
  const env = { PROJECTS_API: api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
  const cliRemove = ['documents.remove_wording', '--input', JSON.stringify({ baseRevision: 2, requestId: 'cli-remove', paper: unconditional })];
  const cliBusy = await runProjects(cliRemove, env);
  assert.equal(cliBusy.code, 1);
  assert.match(cliBusy.stderr, /^wording_save_busy: /);
  assert.equal(save.attempts(), 10);
  assert.deepEqual(disk(), before);

  held = false;
  // The agent's exact request commits once and then replays.
  const removed = await runProjects(cliRemove, env);
  assert.equal(removed.code, 0, removed.stderr);
  assert.deepEqual([JSON.parse(removed.stdout).result.revision, JSON.parse(removed.stdout).result.replayed], [3, false]);
  assert.equal(JSON.parse((await runProjects(cliRemove, env)).stdout).result.replayed, true);
  // The app's held load was based on revision 2, so its exact repeat now meets the existing stale rule.
  const stale = await post('documents.load_wording', appLoad);
  assert.equal(stale.status, 409);
  assert.equal(save.attempts(), 11);
  assert.deepEqual(disk().history, ['seed', 'cli-remove']);
  const closed = once(server, 'close');
  server.close();
  await closed;
});
