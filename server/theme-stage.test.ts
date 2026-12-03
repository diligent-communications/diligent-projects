import assert from 'node:assert/strict';
import fs, { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { SavedTheme } from '../src/theme/theme.js';
import { backupManifest } from './backup.ts';
import { createJobStore } from './job-store.ts';
import { recoverBillingStages, recoverDrawsStages, recoverJobsStages, recoverThemeStages, recoverWordingStages } from './jobs-stage.ts';
import { httpStatus, runOperation } from './operations.ts';

// Each Appearance save stages theme.json under its own name `theme.json.<uuid>.tmp`, owned by the record
// `.staging-theme+<uuid>` (length, SHA-256 and the identity taken at creation), the same custody as the Jobs, Draws,
// Billing and wording saves. A stage Windows still holds after a refused save is kept with its record and removed once
// released.

const actor = { kind: 'agent', label: 'Synthetic theme stage test' } as const;
const stagePattern = /^theme\.json\.[0-9a-f-]{36}\.tmp$/;
const recordPattern = /^\.staging-theme\+[0-9a-f-]{36}$/;

/** A synthetic install with one custom theme, chosen in dark mode, at revision 3. */
function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-theme-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const jobs = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) => runOperation(jobs, `theme.${name}`, input, actor, () => '2026-12-03T12:00:00.000Z');
  const must = <T = { revision: number; replayed: boolean }>(name: string, input: Record<string, unknown> = {}) => {
    const answer = call(name, input);
    assert.ok(answer.ok, JSON.stringify(answer));
    return answer.result as T;
  };
  const { id: _starter, ...copy } = must<{ theme: SavedTheme }>('get', { id: 'gruvbox' }).theme;
  const custom = must<{ theme: SavedTheme }>('save', { baseRevision: 1, requestId: 'seed-theme', theme: { ...copy, name: 'Synthetic seed' } }).theme;
  must('choose', { baseRevision: 2, requestId: 'seed-choice', mode: 'dark', theme: custom.id });
  const theme = join(directory, 'theme.json');
  const state = () => {
    const data = JSON.parse(readFileSync(theme, 'utf8')) as { revision: number; choice: unknown; customThemes: { id: string }[]; requests: Record<string, unknown>; history: { requestId: string }[] };
    return { revision: data.revision, choice: data.choice, themes: data.customThemes.map(({ id }) => id), receipts: Object.keys(data.requests).sort(), history: data.history.map(({ requestId }) => requestId) };
  };
  return {
    directory, call, must, theme, state, custom,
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

/** Refuse the rename onto theme.json, and removal of a theme stage, the way Windows does while it holds the stage. */
function holdStage(t: TestContext, directory: string, held: () => boolean) {
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held() && String(to) === join(directory, 'theme.json')) throw Object.assign(new Error('synthetic EBUSY replacing theme.json'), { code: 'EBUSY' });
    return real(from, to);
  }) as typeof fs.renameSync);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (held() && stagePattern.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
}

const choose = { baseRevision: 3, requestId: 'choose-held', mode: 'light', theme: 'gruvbox' };

test('a held theme stage keeps its record through a restart; the exact retry saves once; it is reclaimed once released', (t) => {
  const s = setup(t);
  const previous = readFileSync(s.theme);
  let held = true;
  holdStage(t, s.directory, () => held);
  const busy = s.call('choose', choose);
  assert.ok(!busy.ok);
  assert.deepEqual([busy.error.code, httpStatus(busy)], ['theme_save_busy', 423]);
  assert.equal(JSON.stringify(busy).includes(s.directory.replaceAll('\\', '\\\\')), false, 'no local path');
  assert.deepEqual(readFileSync(s.theme), previous, 'the previous theme.json is unchanged: no choice, revision, receipt or history');
  const [stage] = s.stages();
  assert.ok(stage, 'the held stage is kept');
  assert.equal(s.records().length, 1, 'with its ownership record');
  assert.deepEqual(recoverThemeStages(s.directory), { removed: 0, kept: 1 }, 'still held after a restart: kept');

  held = false;
  const stillHeld = new Set([stage!]);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (stillHeld.has(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
  const saved = s.must('choose', choose);
  assert.deepEqual([saved.revision, saved.replayed], [4, false]);
  const after = s.state();
  assert.deepEqual([after.revision, after.choice, after.themes, after.history],
    [4, { mode: 'light', theme: 'gruvbox' }, [s.custom.id], ['seed-theme', 'seed-choice', 'choose-held']], 'saved once; the custom theme is kept');
  assert.deepEqual(s.stages(), [stage], 'the older stage stays held and was never published');
  const committed = readFileSync(s.theme);

  stillHeld.clear();
  assert.deepEqual(recoverThemeStages(s.directory), { removed: 1, kept: 0 });
  assert.deepEqual([s.stages(), s.records()], [[], []]);
  assert.deepEqual(readFileSync(s.theme), committed, 'the committed choice is preserved');
  const replay = s.must('choose', choose);
  assert.deepEqual([replay.revision, replay.replayed], [4, true]);
  assert.deepEqual(s.state().receipts.filter((id) => id === 'choose-held'), ['choose-held'], 'one receipt');
});

test('save and remove also keep a held stage, then the exact retry saves once and replays', (t) => {
  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  const remove = { baseRevision: 3, requestId: 'remove-held', id: s.custom.id };
  const busy = s.call('remove', remove);
  assert.ok(!busy.ok && busy.error.code === 'theme_save_busy', JSON.stringify(busy));
  assert.equal(s.stages().length, 1);
  held = false;
  const removed = s.must('remove', remove);
  assert.deepEqual([removed.revision, removed.replayed], [4, false]);
  assert.deepEqual(s.state().themes, []);

  const { id: _starter, ...copy } = s.must<{ theme: SavedTheme }>('get', { id: 'gruvbox' }).theme;
  const create = { baseRevision: 4, requestId: 'save-held', theme: { ...copy, name: 'Synthetic held save' } };
  held = true;
  const busySave = s.call('save', create);
  assert.ok(!busySave.ok && busySave.error.code === 'theme_save_busy', JSON.stringify(busySave));
  assert.deepEqual(s.state().history, ['seed-theme', 'seed-choice', 'remove-held'], 'no save receipt or history');
  assert.equal(s.stages().length, 2, 'both held stages are kept');
  held = false;
  const created = s.must<{ revision: number; replayed: boolean; theme: SavedTheme }>('save', create);
  assert.deepEqual([created.revision, created.replayed, created.theme.name], [5, false, 'Synthetic held save']);
  assert.deepEqual(s.must('save', create), { ...created, replayed: true });
  assert.deepEqual(s.state().themes, [created.theme.id]);
  assert.deepEqual(recoverThemeStages(s.directory), { removed: 2, kept: 0 });
  assert.deepEqual([s.stages(), s.records()], [[], []]);
});

test('an earlier fixed theme.json.tmp and an unowned lookalike are never overwritten or removed', (t) => {
  const s = setup(t);
  const legacy = join(s.directory, 'theme.json.tmp');
  writeFileSync(legacy, readFileSync(s.theme));
  const lookalike = join(s.directory, 'theme.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(lookalike, readFileSync(s.theme));
  const bytes = readFileSync(legacy);
  s.must('choose', choose);
  assert.deepEqual(recoverThemeStages(s.directory), { removed: 0, kept: 0 });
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
    ['wording schema in a theme record', (_stage, record) => writeFileSync(record, readFileSync(record, 'utf8').replace('theme-stage/v1', 'wording-stage/v1'))],
  ];
  for (const [name, change] of cases) {
    const s = setup(t);
    let held = true;
    holdStage(t, s.directory, () => held);
    assert.equal(s.call('choose', choose).ok, false);
    held = false;
    const stage = join(s.directory, s.stages()[0]!);
    const record = join(s.directory, s.records()[0]!);
    change(stage, record, s.directory);
    const bytes = readFileSync(stage);
    assert.equal(recoverThemeStages(s.directory).removed, 0, name);
    assert.deepEqual(readFileSync(stage), bytes, `${name}: the stage stays`);
    assert.ok(existsSync(record), `${name}: the record stays`);
  }

  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('choose', choose).ok, false);
  held = false;
  const outside = mkdtempSync(join(tmpdir(), 'projects-theme-link-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(s.directory, join(outside, 'data'), 'junction');
  assert.deepEqual(recoverThemeStages(join(outside, 'data')), { removed: 0, kept: 0 }, 'a linked data folder is not entered');
  assert.equal(s.stages().length, 1);
});

test('each store recovery settles only its own records, and backups leave out both theme names', (t) => {
  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('choose', choose).ok, false);
  held = false;
  for (const recover of [recoverJobsStages, recoverDrawsStages, recoverBillingStages, recoverWordingStages]) {
    assert.deepEqual(recover(s.directory), { removed: 0, kept: 0 });
  }
  assert.equal(s.stages().length, 1);
  const manifest = backupManifest(s.directory, '2026-12-03T00:00:00.000Z');
  const archived = JSON.stringify([manifest.entries, manifest.unclaimed]);
  assert.equal(archived.includes('theme.json.'), false);
  assert.equal(archived.includes('.staging-theme+'), false);
  assert.ok(manifest.leftOut.includes(s.stages()[0]!));
  assert.ok(manifest.leftOut.includes(s.records()[0]!));
  assert.deepEqual(recoverThemeStages(s.directory), { removed: 1, kept: 0 });
});
