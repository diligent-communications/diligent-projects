import assert from 'node:assert/strict';
import fs, { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { backupManifest } from './backup.ts';
import { deviceMailboxFor, type DevicePageAuth } from './device-edits-mailbox.ts';
import { createJobStore } from './job-store.ts';
import {
  recoverBillingStages, recoverDeviceMailboxStages, recoverDrawsStages, recoverJobsStages, recoverScheduleStages, recoverThemeStages,
  recoverWordingStages,
} from './jobs-stage.ts';
import { httpStatus, runOperation } from './operations.ts';

// Each device-edits mailbox write stages device-edits.json under its own name `device-edits.json.<uuid>.tmp`, owned by
// the record `.staging-device-edits+<uuid>` (length, SHA-256 and the identity taken at creation), the same custody as the
// store saves. A stage Windows still holds after a refused write is kept with its record and removed once released.
// All mailbox content here is synthetic.

const origin = 'http://127.0.0.1:5199';
/** The paired page: enrolled for each setup's own mailbox, as the projects CLI and a pairing link would. */
let owner: DevicePageAuth;
const actor = { kind: 'agent', label: 'Synthetic agent' } as const;
const localSubject = 'schedule/synthetic-job';
let subject = '';
const snapshot = { subject: localSubject, version: 'v1', value: {}, actions: [{ action: 'check_now', label: 'Check now' }] };
const stagePattern = /^device-edits\.json\.[0-9a-f-]{36}\.tmp$/;
const recordPattern = /^\.staging-device-edits\+[0-9a-f-]{36}$/;

/** A live synthetic page with one offered action, reached through the catalog as an agent would. */
const timed = new WeakSet<TestContext>();

function setup(t: TestContext) {
  if (!timed.has(t)) {
    t.mock.timers.enable({ apis: ['Date'] });
    timed.add(t);
  }
  const directory = mkdtempSync(join(tmpdir(), 'projects-mailbox-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const mailbox = deviceMailboxFor(store);
  const paired = mailbox.enroll(origin, mailbox.handoff().handoff);
  owner = { profileId: paired.profileId, sessionId: 'synthetic-page', grant: paired.grant, installationId: paired.installationId, origin };
  subject = `${owner.profileId}/${localSubject}`;
  mailbox.exchange(owner, { status: 'ready', subjects: [snapshot] });
  const offer = mailbox.read(subject).actions[0];
  assert.ok(offer);
  const input = { subject, action: offer.action, token: offer.token, version: snapshot.version, requestId: 'synthetic-choice' };
  const act = (body: Record<string, unknown> = input) => runOperation(store, 'device_edits.act', body, actor, () => new Date(Date.now()).toISOString());
  const path = join(directory, 'device-edits.json');
  return {
    directory, mailbox, input, act, path,
    receipts: () => (JSON.parse(readFileSync(path, 'utf8')) as { receipts: { command: { requestId: string } }[] }).receipts.map((r) => r.command.requestId),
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

/** Refuse the rename onto device-edits.json, and removal of a mailbox stage, the way Windows does while it holds the stage. */
function holdStage(t: TestContext, directory: string, held: () => boolean) {
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held() && String(to) === join(directory, 'device-edits.json')) throw Object.assign(new Error('synthetic EBUSY replacing the mailbox'), { code: 'EBUSY' });
    return real(from, to);
  }) as typeof fs.renameSync);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (held() && stagePattern.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
}

test('a held choice keeps its stage and record through a restart; the exact retry is accepted once with one expiresAt; it is reclaimed once released', (t) => {
  const s = setup(t);
  const previous = readFileSync(s.path);
  let held = true;
  holdStage(t, s.directory, () => held);
  const busy = s.act();
  assert.ok(!busy.ok);
  assert.deepEqual([busy.error.code, httpStatus(busy)], ['device_choice_busy', 423]);
  assert.equal(JSON.stringify(busy).includes(s.directory.replaceAll('\\', '\\\\')), false, 'no local path');
  assert.deepEqual(readFileSync(s.path), previous, 'the previous mailbox is unchanged: no receipt');
  assert.equal(s.mailbox.exchange(owner, { status: 'ready', subjects: [snapshot] }).command, null, 'nothing was sent to the page');
  const [stage] = s.stages();
  assert.ok(stage, 'the held stage is kept');
  assert.equal(s.records().length, 1, 'with its ownership record');
  assert.deepEqual(recoverDeviceMailboxStages(s.directory), { removed: 0, kept: 1 }, 'still held after a restart: kept');

  held = false;
  const stillHeld = new Set([stage!]);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (stillHeld.has(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
  const accepted = s.act();
  assert.ok(accepted.ok, JSON.stringify(accepted));
  const result = accepted.result as { requestId: string; status: string; expiresAt: number };
  assert.deepEqual(result, { requestId: s.input.requestId, status: 'accepted', expiresAt: Date.now() + 10_000 });
  assert.deepEqual(s.receipts(), [s.input.requestId], 'accepted once');
  assert.deepEqual(s.stages(), [stage], 'the older stage stays held and was never published');
  const committed = readFileSync(s.path);

  t.mock.timers.tick(1_000);
  const replay = s.act();
  assert.ok(replay.ok);
  assert.deepEqual(replay.result, result, 'the replay keeps the original expiresAt');
  assert.deepEqual(s.mailbox.exchange(owner, { status: 'ready', subjects: [snapshot] }).command, { ...s.input, expiresAt: result.expiresAt });

  stillHeld.clear();
  assert.deepEqual(recoverDeviceMailboxStages(s.directory), { removed: 1, kept: 0 });
  assert.deepEqual([s.stages(), s.records()], [[], []]);
  assert.deepEqual(readFileSync(s.path), committed, 'the committed mailbox is preserved: cleanup never publishes');
  assert.equal(s.mailbox.result(s.input.requestId).status, 'waiting');
});

test('a held claim answers device_mailbox_busy and keeps its stage; the same live page claims on its next try', (t) => {
  const s = setup(t);
  const accepted = s.act();
  assert.ok(accepted.ok);
  const before = readFileSync(s.path);
  const lockedError = Object.assign(new Error('synthetic EBUSY replacing the mailbox'), { code: 'EBUSY' });
  let held = true;
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held && String(to) === s.path) throw lockedError;
    return real(from, to);
  }) as typeof fs.renameSync);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (held && stagePattern.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
  assert.throws(() => s.mailbox.claim(owner, s.input.requestId),
    (error) => (error as { code?: string; cause?: unknown }).code === 'device_mailbox_busy' && (error as { cause?: unknown }).cause === lockedError,
    'the claim answers by name, keeping the rename error as its cause');
  assert.deepEqual(readFileSync(s.path), before, 'nothing was claimed');
  assert.equal(s.mailbox.result(s.input.requestId).status, 'waiting');
  assert.equal(s.stages().length, 1);

  held = false;
  assert.deepEqual(s.mailbox.claim(owner, s.input.requestId), { claimed: true }, 'the next try is not blocked by the held stage');
  assert.equal(s.mailbox.result(s.input.requestId).status, 'claimed');
  assert.deepEqual(recoverDeviceMailboxStages(s.directory), { removed: 1, kept: 0 });
});

test('a held mirror publish answers device_mailbox_busy; the next exchange publishes under a new stage', (t) => {
  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.throws(() => s.mailbox.exchange(owner, { status: 'ready', subjects: [{ ...snapshot, version: 'v2' }] }),
    (error) => (error as { code?: string }).code === 'device_mailbox_busy' && ((error as { cause?: NodeJS.ErrnoException }).cause)?.code === 'EBUSY');
  const version = () => (s.mailbox.read(subject) as { version?: string }).version;
  assert.equal(version(), 'v1', 'the earlier mirror stays');
  held = false;
  s.mailbox.exchange(owner, { status: 'ready', subjects: [{ ...snapshot, version: 'v2' }] });
  assert.equal(version(), 'v2');
  assert.equal(s.stages().length, 1, 'only the held stage remains');
  assert.deepEqual(recoverDeviceMailboxStages(s.directory), { removed: 1, kept: 0 });
});

test('the earlier fixed device-edits.json.new and an unowned lookalike are never reused or removed, and backups leave the fixed stage out', (t) => {
  const s = setup(t);
  const legacy = join(s.directory, 'device-edits.json.new');
  writeFileSync(legacy, readFileSync(s.path));
  const lookalike = join(s.directory, 'device-edits.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(lookalike, readFileSync(s.path));
  const bytes = readFileSync(legacy);
  assert.ok(s.act().ok);
  assert.deepEqual(recoverDeviceMailboxStages(s.directory), { removed: 0, kept: 0 });
  assert.deepEqual(readFileSync(legacy), bytes, 'the earlier fixed stage is not reused or overwritten');
  assert.deepEqual(readFileSync(lookalike), bytes);
  const manifest = backupManifest(s.directory, '2026-12-03T00:00:00.000Z');
  const archived = [...manifest.entries, ...manifest.unclaimed].flatMap((entry) => {
    const { path, sourcePath } = entry as { path: string; sourcePath?: string };
    return [path, path.split('/').at(-1)!, ...(sourcePath ? [sourcePath] : [])];
  });
  for (const name of ['device-edits.json', 'device-edits.json.new', basename(lookalike)]) {
    assert.equal(archived.includes(name), false, `${name} is not backed up`);
    assert.ok(manifest.leftOut.includes(name), `${name} is left out`);
  }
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
    ['Schedule schema in a mailbox record', (_stage, record) => writeFileSync(record, readFileSync(record, 'utf8').replace('device-edits-stage/v1', 'schedules-stage/v1'))],
  ];
  for (const [name, change] of cases) {
    const s = setup(t);
    let held = true;
    holdStage(t, s.directory, () => held);
    assert.equal(s.act().ok, false);
    held = false;
    const stage = join(s.directory, s.stages()[0]!);
    const record = join(s.directory, s.records()[0]!);
    change(stage, record, s.directory);
    const bytes = readFileSync(stage);
    assert.equal(recoverDeviceMailboxStages(s.directory).removed, 0, name);
    assert.deepEqual(readFileSync(stage), bytes, `${name}: the stage stays`);
    assert.ok(existsSync(record), `${name}: the record stays`);
  }

  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.act().ok, false);
  held = false;
  const outside = mkdtempSync(join(tmpdir(), 'projects-mailbox-link-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(s.directory, join(outside, 'data'), 'junction');
  assert.deepEqual(recoverDeviceMailboxStages(join(outside, 'data')), { removed: 0, kept: 0 }, 'a linked data folder is not entered');
  assert.equal(s.stages().length, 1);
});

test('each store recovery settles only its own records, and backups leave out both owned mailbox names', (t) => {
  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.act().ok, false);
  held = false;
  for (const recover of [recoverJobsStages, recoverDrawsStages, recoverBillingStages, recoverWordingStages, recoverThemeStages, recoverScheduleStages]) {
    assert.deepEqual(recover(s.directory), { removed: 0, kept: 0 });
  }
  assert.equal(s.stages().length, 1);
  const manifest = backupManifest(s.directory, '2026-12-03T00:00:00.000Z');
  const archived = JSON.stringify([manifest.entries, manifest.unclaimed]);
  assert.equal(archived.includes('device-edits.json.'), false);
  assert.equal(archived.includes('.staging-device-edits+'), false);
  assert.ok(manifest.leftOut.includes(s.stages()[0]!));
  assert.ok(manifest.leftOut.includes(s.records()[0]!));
  assert.deepEqual(recoverDeviceMailboxStages(s.directory), { removed: 1, kept: 0 });
});
