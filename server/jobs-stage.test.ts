import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createJobStore } from './job-store.ts';
import { recoverJobsStages } from './jobs-stage.ts';
import { backupManifest } from './backup.ts';
import { httpStatus, runOperation } from './operations.ts';

// Each Jobs save stages jobs.json under its own name `jobs.json.<uuid>.tmp`, owned by the record `.staging-jobs+<uuid>`
// (length, SHA-256 and the identity taken at creation). A stage Windows still holds after a refused save is kept with
// its record and removed once released, only while it still matches; nothing else beside jobs.json is touched.

const actor = { kind: 'agent', label: 'Synthetic jobs stage test' } as const;
const stagePattern = /^jobs\.json\.[0-9a-f-]{36}\.tmp$/;
const recordPattern = /^\.staging-jobs\+[0-9a-f-]{36}$/;

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-jobs-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor);
  const created = call('job.create', { jobId: 'SYN-JOB-1', customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Street' });
  assert.ok(created.ok, JSON.stringify(created));
  return {
    directory, call,
    restart: () => { store = createJobStore(directory); },
    jobsPath: join(directory, 'jobs.json'),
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

/** Refuse the rename onto jobs.json, and removal of a Jobs stage, the way Windows does while it holds the stage. */
function holdStage(t: TestContext, directory: string, held: () => boolean) {
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held() && String(to) === join(directory, 'jobs.json')) throw Object.assign(new Error('synthetic EBUSY replacing jobs.json'), { code: 'EBUSY' });
    return real(from, to);
  }) as typeof fs.renameSync);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (held() && stagePattern.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
}

const rename = (siteLabel: string, requestId = 'rename-site') => ({ jobId: 'SYN-JOB-1', baseRevision: 1, requestId, siteLabel });

test('a held stage keeps its record through a restart, the exact retry saves once, and it is reclaimed once released', (t) => {
  const s = setup(t);
  const previous = readFileSync(s.jobsPath);
  let held = true;
  holdStage(t, s.directory, () => held);
  const busy = s.call('job.update_details', rename('200 Synthetic Street'));
  assert.ok(!busy.ok);
  assert.deepEqual([busy.error.code, httpStatus(busy)], ['job_save_busy', 423]);
  assert.deepEqual(readFileSync(s.jobsPath), previous, 'the previous jobs.json is unchanged');
  const [stage] = s.stages();
  assert.ok(stage, 'the held stage is kept');
  assert.equal(s.records().length, 1, 'with its ownership record');

  s.restart();
  assert.deepEqual(recoverJobsStages(s.directory), { removed: 0, kept: 1 }, 'still held after a restart: kept');

  // The rename is free again but the old stage is still held: the retry stages under its own name and saves once.
  held = false;
  const stillHeld = new Set([stage!]);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (stillHeld.has(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
  const saved = s.call('job.update_details', rename('200 Synthetic Street'));
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [2, false]);
  assert.deepEqual(s.stages(), [stage], 'the older stage stays held and was never published');
  const committed = readFileSync(s.jobsPath);

  stillHeld.clear();
  assert.deepEqual(recoverJobsStages(s.directory), { removed: 1, kept: 0 });
  assert.deepEqual([s.stages(), s.records()], [[], []]);
  assert.deepEqual(readFileSync(s.jobsPath), committed, 'the new job revision is preserved');
  const replay = s.call('job.update_details', rename('200 Synthetic Street'));
  assert.ok(replay.ok && (replay.result as { replayed: boolean }).replayed, JSON.stringify(replay));
  assert.deepEqual(readFileSync(s.jobsPath), committed);
});

test('an earlier fixed jobs.json.tmp and an unowned lookalike are never overwritten or removed', (t) => {
  const s = setup(t);
  const legacy = join(s.directory, 'jobs.json.tmp');
  writeFileSync(legacy, readFileSync(s.jobsPath));
  const lookalike = join(s.directory, 'jobs.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(lookalike, readFileSync(s.jobsPath));
  const legacyBytes = readFileSync(legacy);
  const saved = s.call('job.update_details', rename('300 Synthetic Street'));
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual(recoverJobsStages(s.directory), { removed: 0, kept: 0 });
  assert.deepEqual(readFileSync(legacy), legacyBytes, 'the earlier fixed temp file is not reused or overwritten');
  assert.deepEqual(readFileSync(lookalike), legacyBytes);
  assert.equal((JSON.parse(readFileSync(s.jobsPath, 'utf8')) as { jobs: Record<string, { revision: number }> }).jobs['SYN-JOB-1']!.revision, 2);
});

test('a replaced stage, a damaged or mismatched record, or a linked data folder keeps the stage', (t) => {
  const cases: Array<[string, (stage: string, record: string) => void]> = [
    ['stage replaced by a same-content file', (stage) => {
      writeFileSync(`${stage}.replacement`, readFileSync(stage));
      renameSync(`${stage}.replacement`, stage);
    }],
    ['stage bytes changed', (stage) => writeFileSync(stage, Buffer.alloc(readFileSync(stage).length, 0x20))],
    ['damaged record', (_stage, record) => writeFileSync(record, 'not json')],
    ['record for another length', (_stage, record) => writeFileSync(record, readFileSync(record, 'utf8').replace(/"byteLength":\d+/, '"byteLength":1'))],
  ];
  for (const [name, change] of cases) {
    const s = setup(t);
    let held = true;
    holdStage(t, s.directory, () => held);
    assert.equal(s.call('job.update_details', rename('400 Synthetic Street')).ok, false);
    held = false;
    const stage = join(s.directory, s.stages()[0]!);
    const record = join(s.directory, s.records()[0]!);
    change(stage, record);
    const bytes = readFileSync(stage);
    assert.equal(recoverJobsStages(s.directory).removed, 0, name);
    assert.deepEqual(readFileSync(stage), bytes, `${name}: the stage stays`);
    assert.ok(existsSync(record), `${name}: the record stays`);
  }

  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('job.update_details', rename('500 Synthetic Street')).ok, false);
  held = false;
  const outside = mkdtempSync(join(tmpdir(), 'projects-jobs-link-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(s.directory, join(outside, 'data'), 'junction');
  assert.deepEqual(recoverJobsStages(join(outside, 'data')), { removed: 0, kept: 0 }, 'a linked data folder is not entered');
  assert.equal(s.stages().length, 1);
});

test('backups leave out Jobs stages and their records', (t) => {
  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('job.update_details', rename('600 Synthetic Street')).ok, false);
  held = false;
  const manifest = backupManifest(s.directory, '2026-12-03T00:00:00.000Z');
  assert.equal(JSON.stringify([manifest.entries, manifest.unclaimed]).includes('jobs.json.'), false);
  assert.equal(JSON.stringify([manifest.entries, manifest.unclaimed]).includes('.staging-jobs+'), false);
  assert.ok(manifest.leftOut.includes(s.stages()[0]!));
  assert.ok(manifest.leftOut.includes(s.records()[0]!));
});
