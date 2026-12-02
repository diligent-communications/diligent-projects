import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { exclusionsId, paperIds, type WordingPack, type WordingStatus } from '../src/documents/wording.ts';
import { canonicalJson } from '../src/jobs/revision.ts';
import { defaultSettings } from './billing-store.ts';
import { defaultContract } from '../src/billing/contract-wording.ts';
import { defaultWaivers } from '../src/billing/waiver.ts';
import { createJobStore } from './job-store.ts';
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
