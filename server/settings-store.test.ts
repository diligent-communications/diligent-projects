import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { defaultContract } from '../src/billing/contract-wording.ts';
import { defaultWaivers } from '../src/billing/waiver.ts';
import { createBillingStore, defaultSettings } from './billing-store.ts';
import { OperationFailure } from './catalog.ts';
import { createWordingStore, loadEntry } from './documents-store.ts';
import { createThemeStore } from './theme-store.ts';

const actor = { kind: 'person' } as const;
const at = '2026-12-02T12:00:00Z';
const requestId = 'synthetic-settings-edit';
const wording = 'Synthetic contract wording for store verification.';

/** Theme still stages at the fixed `theme.json.tmp`. */
const fixedStage = {
  isStage: (path: string, stage: string) => stage === `${path}.tmp`,
  left: (path: string) => (fs.existsSync(`${path}.tmp`) ? [`${path}.tmp`] : []),
};
/** Each Wording save stages under its own name `wording.json.<uuid>.tmp`, owned by a `.staging-wording+<uuid>` record. */
const wordingStagePattern = /^wording\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const ownedStage = {
  isStage: (path: string, stage: string) => dirname(stage) === dirname(path) && wordingStagePattern.test(basename(stage)),
  left: (path: string) => fs.readdirSync(dirname(path)).filter((name) => wordingStagePattern.test(name) || name.startsWith('.staging-wording+')),
};

const settings = [
  {
    name: 'Theme', file: 'theme.json', stage: fixedStage,
    /** The fixed temp file stays after a refused save, for the next save to reuse. */
    keptAfterRefusal: 1,
    /** Theme answers an exhausted sharing error as its retryable refusal, keeping the exact error as the cause. */
    exhausted: (error: unknown, busy: Error) => error instanceof OperationFailure && error.code === 'theme_save_busy' && error.cause === busy,
    seed(directory: string) {
      const store = createThemeStore(directory);
      store.choose({ baseRevision: 1, requestId: 'seed', hash: 'seed', mode: 'dark' }, { actor, at, operation: 'theme.choose' });
      const { id: _starterId, ...starter } = store.get('gruvbox').theme;
      const theme = { ...starter, name: 'Synthetic Workshop' };
      return () => createThemeStore(directory).save({ baseRevision: 2, requestId, hash: requestId, theme }, { actor, at, operation: 'theme.save' });
    },
  },
  {
    name: 'Wording', file: 'wording.json', stage: ownedStage,
    /** The refused save removed its own stage and record at once, since nothing still held it. */
    keptAfterRefusal: 0,
    /** Wording answers an exhausted sharing error as its retryable refusal, keeping the exact error as the cause. */
    exhausted: (error: unknown, busy: Error) => error instanceof OperationFailure && error.code === 'wording_save_busy' && error.cause === busy,
    seed(directory: string) {
      const open = () => createWordingStore(directory, () => ({
        waivers: defaultWaivers, contract: { ...defaultContract, text: 'Synthetic original terms.' },
      }));
      open().read(at);
      const request = { baseRevision: 1, requestId, hash: requestId, actor, at, operation: 'documents.load_wording' };
      return () => open().write(request, (contents) => {
        const previous = contents.papers['contract.terms']!;
        contents.papers['contract.terms'] = loadEntry({ slots: { body: wording } }, 'Synthetic test', false, at, actor);
        return { 'contract.terms': previous };
      });
    },
  },
];

function scratchDirectory(t: TestContext) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'projects-settings-rename-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function observeRenames(t: TestContext, path: string, before: (stage: string) => void, stageOf = fixedStage) {
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (stage: fs.PathLike, destination: fs.PathLike) => {
    assert.ok(stageOf.isStage(path, String(stage)), `${String(stage)} is this save's stage`);
    assert.equal(destination, path);
    before(String(stage));
    rename(stage, destination);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return stub.mock;
}

type SettingsHistory = { revision: number; history: { revision: number; requestId: string }[]; requests: Record<string, unknown> };

for (const { name, file, seed, exhausted, stage: stageOf, keptAfterRefusal } of settings) {
  test(`${name} retries the three lock errors, saves one revision, and replays the same result`, (t) => {
    const directory = scratchDirectory(t);
    const path = join(directory, file);
    const publish = seed(directory);
    const original = fs.readFileSync(path);
    const previous = JSON.parse(original.toString('utf8')) as SettingsHistory;
    const errors = ['EPERM', 'EBUSY', 'EACCES'];
    let staged: Buffer | undefined;
    const attempts = observeRenames(t, path, (stage) => {
      assert.deepEqual(fs.readFileSync(path), original);
      const bytes = fs.readFileSync(stage);
      staged ??= bytes;
      assert.deepEqual(bytes, staged);
      const code = errors.shift();
      if (code) throw Object.assign(new Error('rename locked'), { code });
    }, stageOf);

    const saved = publish();
    assert.equal(saved.revision, previous.revision + 1);
    assert.equal(saved.replayed, false);
    assert.equal(attempts.callCount(), 4);
    assert.deepEqual(fs.readFileSync(path), staged);
    assert.deepEqual(stageOf.left(path), []);
    const committed = JSON.parse(fs.readFileSync(path, 'utf8')) as SettingsHistory;
    assert.deepEqual(committed.history.slice(0, -1), previous.history);
    assert.equal(committed.history.at(-1)?.requestId, requestId);
    assert.deepEqual(Object.keys(committed.requests), [...Object.keys(previous.requests), requestId]);
    assert.deepEqual(publish(), { ...saved, replayed: true });
    assert.equal(attempts.callCount(), 4);
  });

  test(`${name} preserves the committed file and exact error after exhaustion, then saves after reopen`, (t) => {
    const directory = scratchDirectory(t);
    const path = join(directory, file);
    const publish = seed(directory);
    const original = fs.readFileSync(path);
    const previous = JSON.parse(original.toString('utf8')) as SettingsHistory;
    const busy = Object.assign(new Error('rename still locked'), { code: 'EBUSY' });
    let locked = true;
    const attempts = observeRenames(t, path, () => {
      if (locked) throw busy;
    }, stageOf);
    assert.throws(publish, (error) => exhausted(error, busy));
    assert.equal(attempts.callCount(), 5);
    assert.deepEqual(fs.readFileSync(path), original);
    assert.equal(stageOf.left(path).length, keptAfterRefusal);

    locked = false;
    const saved = publish();
    assert.equal(saved.revision, previous.revision + 1);
    assert.equal(saved.replayed, false);
    assert.deepEqual(stageOf.left(path), []);
    assert.deepEqual(publish(), { ...saved, replayed: true });
    assert.equal(attempts.callCount(), 6);
  });

  test(`${name} propagates an unrelated rename error immediately`, (t) => {
    const directory = scratchDirectory(t);
    const path = join(directory, file);
    const publish = seed(directory);
    const original = fs.readFileSync(path);
    const error = Object.assign(new Error('rename failed for another reason'), { code: 'EIO' });
    const attempts = observeRenames(t, path, () => { throw error; }, stageOf);
    assert.throws(publish, (caught) => caught === error);
    assert.equal(attempts.callCount(), 1);
    assert.deepEqual(fs.readFileSync(path), original);
  });
}

test('the first Wording read retries publishing its legacy import and leaves Billing bytes intact', (t) => {
  const directory = scratchDirectory(t);
  const path = join(directory, 'wording.json');
  const billingPath = join(directory, 'billing.json');
  fs.writeFileSync(billingPath, JSON.stringify({
    schema: 'billing-store/v1', customers: {}, invoices: {}, requests: {}, history: [],
    settings: { ...defaultSettings(), contract: { ...defaultContract, text: wording } },
  }));
  const billingBytes = fs.readFileSync(billingPath);
  let locked = true;
  const attempts = observeRenames(t, path, () => {
    assert.equal(fs.existsSync(path), false);
    if (locked) {
      locked = false;
      throw Object.assign(new Error('legacy import stage locked'), { code: 'EACCES' });
    }
  }, ownedStage);
  const imported = createBillingStore(directory).wording.read(at);
  assert.equal(imported.revision, 1);
  assert.equal(imported.papers['contract.terms']?.slots.body, wording);
  assert.deepEqual(imported.history.map(({ requestId }) => requestId), ['legacy-settings']);
  assert.deepEqual(createBillingStore(directory).wording.read(at), imported);
  assert.deepEqual(fs.readFileSync(billingPath), billingBytes);
  assert.equal(attempts.callCount(), 2);
});
