import assert from 'node:assert/strict';
import fs, { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { backupManifest } from './backup.ts';
import { createDrawBook, drawsStoreFor } from './draws-operations.ts';
import { createJobStore } from './job-store.ts';
import { recoverDrawsStages, recoverJobsStages } from './jobs-stage.ts';
import { httpStatus, runOperation } from './operations.ts';

// Each Draws save stages draws.json under its own name `draws.json.<uuid>.tmp`, owned by the record
// `.staging-draws+<uuid>` (length, SHA-256 and the identity taken at creation), the same custody as Jobs saves. A stage
// Windows still holds after a refused save is kept with its record and removed once released, only while it matches.

const actor = { kind: 'agent', label: 'Synthetic Draws stage test' } as const;
const jobId = 'job-synthetic-1';
const stagePattern = /^draws\.json\.[0-9a-f-]{36}\.tmp$/;
const recordPattern = /^\.staging-draws\+[0-9a-f-]{36}$/;

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-draws-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const jobs = createJobStore(directory);
  createDrawBook({ store: drawsStoreFor(jobs), actor, now: () => '2026-12-03T00:00:00.000Z' }, 'draws.create_book', { jobId, requestId: 'create-book' }, syntheticDrawBook());
  return {
    directory, jobs,
    call: (name: string, input: Record<string, unknown>) => runOperation(jobs, name, input, actor),
    drawsPath: join(directory, 'draws.json'),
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

/** Refuse the rename onto draws.json, and removal of a Draws stage, the way Windows does while it holds the stage. */
function holdStage(t: TestContext, directory: string, held: () => boolean) {
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held() && String(to) === join(directory, 'draws.json')) throw Object.assign(new Error('synthetic EBUSY replacing draws.json'), { code: 'EBUSY' });
    return real(from, to);
  }) as typeof fs.renameSync);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (held() && stagePattern.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
}

const draft = { jobId, baseRevision: 1, requestId: 'draft-held', drawId: 'd1' };

test('a held Draws stage keeps its record through a restart, the exact retry saves once, and it is reclaimed once released', (t) => {
  const s = setup(t);
  const previous = readFileSync(s.drawsPath);
  let held = true;
  holdStage(t, s.directory, () => held);
  const busy = s.call('draws.create_draft', draft);
  assert.ok(!busy.ok);
  assert.deepEqual([busy.error.code, httpStatus(busy)], ['draws_save_busy', 423]);
  assert.deepEqual(readFileSync(s.drawsPath), previous, 'the previous draws.json is unchanged');
  const [stage] = s.stages();
  assert.ok(stage, 'the held stage is kept');
  assert.equal(s.records().length, 1, 'with its ownership record');
  assert.deepEqual(recoverDrawsStages(s.directory), { removed: 0, kept: 1 }, 'still held after a restart: kept');

  held = false;
  const stillHeld = new Set([stage!]);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (stillHeld.has(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
  const saved = s.call('draws.create_draft', draft);
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [2, false]);
  assert.deepEqual(s.stages(), [stage], 'the older stage stays held and was never published');
  const committed = readFileSync(s.drawsPath);

  stillHeld.clear();
  assert.deepEqual(recoverDrawsStages(s.directory), { removed: 1, kept: 0 });
  assert.deepEqual([s.stages(), s.records()], [[], []]);
  assert.deepEqual(readFileSync(s.drawsPath), committed, 'the committed revision is preserved');
  const replay = s.call('draws.create_draft', draft);
  assert.ok(replay.ok && (replay.result as { replayed: boolean }).replayed, JSON.stringify(replay));
  const record = drawsStoreFor(s.jobs).read(jobId)!;
  assert.deepEqual([record.revision, record.history.map((entry) => entry.requestId)], [2, ['create-book', 'draft-held']]);
});

test('an earlier fixed draws.json.tmp and an unowned lookalike are never overwritten or removed', (t) => {
  const s = setup(t);
  const legacy = join(s.directory, 'draws.json.tmp');
  writeFileSync(legacy, readFileSync(s.drawsPath));
  const lookalike = join(s.directory, 'draws.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(lookalike, readFileSync(s.drawsPath));
  const bytes = readFileSync(legacy);
  assert.ok(s.call('draws.create_draft', { ...draft, requestId: 'draft-legacy' }).ok);
  assert.deepEqual(recoverDrawsStages(s.directory), { removed: 0, kept: 0 });
  assert.deepEqual(readFileSync(legacy), bytes, 'the earlier fixed temp file is not reused or overwritten');
  assert.deepEqual(readFileSync(lookalike), bytes);
  assert.equal(drawsStoreFor(s.jobs).read(jobId)!.revision, 2);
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
    ['Jobs schema in a Draws record', (_stage, record) => writeFileSync(record, readFileSync(record, 'utf8').replace('draws-stage/v1', 'jobs-stage/v1'))],
  ];
  for (const [name, change] of cases) {
    const s = setup(t);
    let held = true;
    holdStage(t, s.directory, () => held);
    assert.equal(s.call('draws.create_draft', { ...draft, requestId: `draft-${name.length}` }).ok, false);
    held = false;
    const stage = join(s.directory, s.stages()[0]!);
    const record = join(s.directory, s.records()[0]!);
    change(stage, record, s.directory);
    const bytes = readFileSync(stage);
    assert.equal(recoverDrawsStages(s.directory).removed, 0, name);
    assert.deepEqual(readFileSync(stage), bytes, `${name}: the stage stays`);
    assert.ok(existsSync(record), `${name}: the record stays`);
  }

  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('draws.create_draft', draft).ok, false);
  held = false;
  const outside = mkdtempSync(join(tmpdir(), 'projects-draws-link-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(s.directory, join(outside, 'data'), 'junction');
  assert.deepEqual(recoverDrawsStages(join(outside, 'data')), { removed: 0, kept: 0 }, 'a linked data folder is not entered');
  assert.equal(s.stages().length, 1);
});

test('Jobs and Draws recovery each settle only their own records, and backups leave out both names', (t) => {
  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('draws.create_draft', draft).ok, false);
  held = false;
  assert.deepEqual(recoverJobsStages(s.directory), { removed: 0, kept: 0 }, 'Jobs recovery ignores Draws records');
  assert.equal(s.stages().length, 1);
  const manifest = backupManifest(s.directory, '2026-12-03T00:00:00.000Z');
  const archived = JSON.stringify([manifest.entries, manifest.unclaimed]);
  assert.equal(archived.includes('draws.json.'), false);
  assert.equal(archived.includes('.staging-draws+'), false);
  assert.ok(manifest.leftOut.includes(s.stages()[0]!));
  assert.ok(manifest.leftOut.includes(s.records()[0]!));
  assert.deepEqual(recoverDrawsStages(s.directory), { removed: 1, kept: 0 });
});
