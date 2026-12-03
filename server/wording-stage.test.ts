import assert from 'node:assert/strict';
import fs, { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { defaultContract } from '../src/billing/contract-wording.ts';
import { defaultWaivers } from '../src/billing/waiver.ts';
import { backupManifest } from './backup.ts';
import { OperationFailure } from './catalog.ts';
import { createWordingStore } from './documents-store.ts';
import { createJobStore } from './job-store.ts';
import { recoverBillingStages, recoverDrawsStages, recoverJobsStages, recoverWordingStages } from './jobs-stage.ts';
import { httpStatus, runOperation } from './operations.ts';

// Each document wording save stages wording.json under its own name `wording.json.<uuid>.tmp`, owned by the record
// `.staging-wording+<uuid>` (length, SHA-256 and the identity taken at creation), the same custody as Jobs, Draws and
// Billing saves. A stage Windows still holds after a refused save is kept with its record and removed once released.

const actor = { kind: 'agent', label: 'Synthetic wording stage test' } as const;
const stagePattern = /^wording\.json\.[0-9a-f-]{36}\.tmp$/;
const recordPattern = /^\.staging-wording\+[0-9a-f-]{36}$/;
const paper = 'waiver.unconditional_progress';
const syntheticPack = (body: string) => ({ schema: 'wording-pack/v1', source: 'Synthetic source', papers: { [paper]: { body } } });

function setup(t: TestContext, { initialize = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-wording-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const jobs = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) => runOperation(jobs, name, input, actor, () => '2026-12-03T12:00:00.000Z', () => '2026-12-03');
  const must = (name: string, input: Record<string, unknown> = {}) => {
    const answer = call(name, input);
    assert.ok(answer.ok, JSON.stringify(answer));
    return answer.result as { revision: number; replayed: boolean };
  };
  if (initialize) must('documents.wording_status');
  const wording = join(directory, 'wording.json');
  const state = () => {
    const database = JSON.parse(readFileSync(wording, 'utf8')) as { revision: number; requests: Record<string, unknown>; history: Array<{ requestId: string }>; papers: Record<string, { slots: { body: string } }> };
    return { revision: database.revision, receipts: Object.keys(database.requests).sort(), history: database.history.map((entry) => entry.requestId), body: database.papers[paper]?.slots.body };
  };
  return {
    directory, call, must, wording, state,
    stages: () => readdirSync(directory).filter((name) => stagePattern.test(name)),
    records: () => readdirSync(directory).filter((name) => recordPattern.test(name)),
  };
}

function mockFs<K extends 'renameSync' | 'unlinkSync'>(t: TestContext, name: K, wrap: (real: typeof fs[K]) => typeof fs[K]) {
  const real = fs[name];
  const stub = t.mock.method(fs, name, wrap(real.bind(fs) as typeof fs[K]) as never);
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
}

/** Refuse the rename onto wording.json, and removal of a wording stage, the way Windows does while it holds the stage. */
function holdStage(t: TestContext, directory: string, held: () => boolean) {
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held() && String(to) === join(directory, 'wording.json')) throw Object.assign(new Error('synthetic EBUSY replacing wording.json'), { code: 'EBUSY' });
    return real(from, to);
  }) as typeof fs.renameSync);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (held() && stagePattern.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
}

const load = { baseRevision: 1, requestId: 'load-held', pack: syntheticPack('Synthetic waiver paragraph for the held-stage test.') };

test('a held wording stage keeps its record through a restart; the exact retry saves once; it is reclaimed once released', (t) => {
  const s = setup(t);
  const previous = readFileSync(s.wording);
  let held = true;
  holdStage(t, s.directory, () => held);
  const busy = s.call('documents.load_wording', load);
  assert.ok(!busy.ok);
  assert.deepEqual([busy.error.code, httpStatus(busy)], ['wording_save_busy', 423]);
  assert.equal(JSON.stringify(busy).includes(s.directory.replaceAll('\\', '\\\\')), false, 'no local path');
  assert.deepEqual(readFileSync(s.wording), previous, 'the previous wording.json is unchanged: no wording, revision, receipt or history');
  const [stage] = s.stages();
  assert.ok(stage, 'the held stage is kept');
  assert.equal(s.records().length, 1, 'with its ownership record');
  assert.deepEqual(recoverWordingStages(s.directory), { removed: 0, kept: 1 }, 'still held after a restart: kept');

  held = false;
  const stillHeld = new Set([stage!]);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (stillHeld.has(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
  const saved = s.must('documents.load_wording', load);
  assert.deepEqual([saved.revision, saved.replayed], [2, false]);
  const after = s.state();
  assert.deepEqual([after.revision, after.receipts, after.history, after.body],
    [2, ['load-held'], ['load-held'], 'Synthetic waiver paragraph for the held-stage test.'], 'saved once');
  assert.deepEqual(s.stages(), [stage], 'the older stage stays held and was never published');
  const committed = readFileSync(s.wording);

  stillHeld.clear();
  assert.deepEqual(recoverWordingStages(s.directory), { removed: 1, kept: 0 });
  assert.deepEqual([s.stages(), s.records()], [[], []]);
  assert.deepEqual(readFileSync(s.wording), committed, 'the committed wording is preserved');
  const replay = s.must('documents.load_wording', load);
  assert.deepEqual([replay.revision, replay.replayed], [2, true]);
  assert.deepEqual(s.state().receipts, ['load-held'], 'one receipt');
});

test('a held first-read setup answers 423 wording_save_busy with the exact cause; its stage is kept and the next read sets it up once', (t) => {
  const s = setup(t, { initialize: false });
  let held = true;
  holdStage(t, s.directory, () => held);
  const busy = s.call('documents.wording_status');
  assert.ok(!busy.ok);
  assert.deepEqual([busy.error.code, httpStatus(busy), busy.error.details], ['wording_save_busy', 423, undefined]);
  assert.equal(JSON.stringify(busy).includes(s.directory.replaceAll('\\', '\\\\')), false, 'no local path');
  // The store keeps the exact rename error as the refusal's cause.
  assert.throws(() => createWordingStore(s.directory, () => ({ waivers: defaultWaivers, contract: defaultContract })).read('2026-12-03T12:00:00.000Z'),
    (error) => error instanceof OperationFailure && error.code === 'wording_save_busy'
      && (error.cause as Error).message === 'synthetic EBUSY replacing wording.json' && (error.cause as NodeJS.ErrnoException).code === 'EBUSY');
  assert.equal(existsSync(s.wording), false, 'nothing was published');
  assert.equal(s.stages().length, 2, 'each held setup stage is kept');
  assert.equal(s.records().length, 2);

  held = false;
  s.must('documents.wording_status');
  assert.deepEqual(s.state().revision, 1);
  assert.equal(s.stages().length, 2, 'the older stages are not reused');
  assert.deepEqual(recoverWordingStages(s.directory), { removed: 2, kept: 0 });
  assert.deepEqual([s.stages(), s.records()], [[], []]);
  assert.deepEqual(s.state().revision, 1);
});

test('an earlier fixed wording.json.tmp and an unowned lookalike are never overwritten or removed', (t) => {
  const s = setup(t);
  const legacy = join(s.directory, 'wording.json.tmp');
  writeFileSync(legacy, readFileSync(s.wording));
  const lookalike = join(s.directory, 'wording.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(lookalike, readFileSync(s.wording));
  const bytes = readFileSync(legacy);
  s.must('documents.load_wording', load);
  assert.deepEqual(recoverWordingStages(s.directory), { removed: 0, kept: 0 });
  assert.deepEqual(readFileSync(legacy), bytes, 'the earlier fixed temp file is not reused or overwritten');
  assert.deepEqual(readFileSync(lookalike), bytes);
});

test('a replaced, changed or hard-linked stage, a damaged or mismatched record, or a linked data folder keeps the stage', (t) => {
  const cases: Array<[string, (stage: string, record: string, directory: string) => void]> = [
    ['stage replaced by a same-content file', (stage) => {
      writeFileSync(`${stage}.replacement`, readFileSync(stage));
      renameSync(`${stage}.replacement`, stage);
    }],
    ['stage bytes changed', (stage) => writeFileSync(stage, Buffer.alloc(readFileSync(stage).length, 0x20))],
    ['stage with a second link', (stage, _record, directory) => linkSync(stage, join(directory, 'outside-link'))],
    ['damaged record', (_stage, record) => writeFileSync(record, 'not json')],
    ['record for another length', (_stage, record) => writeFileSync(record, readFileSync(record, 'utf8').replace(/"byteLength":\d+/, '"byteLength":1'))],
    ['Billing schema in a wording record', (_stage, record) => writeFileSync(record, readFileSync(record, 'utf8').replace('wording-stage/v1', 'billing-stage/v1'))],
  ];
  for (const [name, change] of cases) {
    const s = setup(t);
    let held = true;
    holdStage(t, s.directory, () => held);
    assert.equal(s.call('documents.load_wording', load).ok, false);
    held = false;
    const stage = join(s.directory, s.stages()[0]!);
    const record = join(s.directory, s.records()[0]!);
    change(stage, record, s.directory);
    const bytes = readFileSync(stage);
    assert.equal(recoverWordingStages(s.directory).removed, 0, name);
    assert.deepEqual(readFileSync(stage), bytes, `${name}: the stage stays`);
    assert.ok(existsSync(record), `${name}: the record stays`);
  }

  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('documents.load_wording', load).ok, false);
  held = false;
  const outside = mkdtempSync(join(tmpdir(), 'projects-wording-link-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(s.directory, join(outside, 'data'), 'junction');
  assert.deepEqual(recoverWordingStages(join(outside, 'data')), { removed: 0, kept: 0 }, 'a linked data folder is not entered');
  assert.equal(s.stages().length, 1);
});

test('Jobs, Draws, Billing and wording recovery each settle only their own records, and backups leave out both wording names', (t) => {
  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('documents.load_wording', load).ok, false);
  held = false;
  assert.deepEqual(recoverJobsStages(s.directory), { removed: 0, kept: 0 });
  assert.deepEqual(recoverDrawsStages(s.directory), { removed: 0, kept: 0 });
  assert.deepEqual(recoverBillingStages(s.directory), { removed: 0, kept: 0 });
  assert.equal(s.stages().length, 1);
  const manifest = backupManifest(s.directory, '2026-12-03T00:00:00.000Z');
  const archived = JSON.stringify([manifest.entries, manifest.unclaimed]);
  assert.equal(archived.includes('wording.json.'), false);
  assert.equal(archived.includes('.staging-wording+'), false);
  assert.ok(manifest.leftOut.includes(s.stages()[0]!));
  assert.ok(manifest.leftOut.includes(s.records()[0]!));
  assert.deepEqual(recoverWordingStages(s.directory), { removed: 1, kept: 0 });
});
