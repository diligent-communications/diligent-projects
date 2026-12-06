import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OperationFailure } from './catalog.ts';
import { deviceMailboxFor, handleDevicePage, type DevicePageAuth } from './device-edits-mailbox.ts';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const origin = 'http://127.0.0.1:5199';
/** The paired page: set by `pair` for each fixture's own mailbox, as the projects CLI and a pairing link would. */
let owner: DevicePageAuth;
const actor = { kind: 'agent', label: 'Synthetic agent' } as const;
const localSubject = 'schedule/synthetic-job';
let subject = '';
const snapshot = { subject: localSubject, version: 'v1', value: {}, actions: [{ action: 'check_now', label: 'Check now' }] };

function pair(mailbox: ReturnType<typeof deviceMailboxFor>) {
  const paired = mailbox.enroll(origin, mailbox.handoff().handoff);
  owner = { profileId: paired.profileId, sessionId: 'synthetic-page', grant: paired.grant, installationId: paired.installationId, origin };
  subject = `${owner.profileId}/${localSubject}`;
  return mailbox;
}

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'] });
  const directory = fs.mkdtempSync(join(tmpdir(), 'projects-mailbox-rename-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const mailbox = pair(deviceMailboxFor(createJobStore(directory)));
  mailbox.exchange(owner, { status: 'ready', subjects: [snapshot] });
  const offer = mailbox.read(subject).actions[0];
  assert.ok(offer);
  const input = { subject, action: offer.action, token: offer.token, version: snapshot.version, requestId: 'synthetic-request' };
  return { mailbox, path: join(directory, 'device-edits.json'), input };
}

/** This write's own stage beside device-edits.json: `device-edits.json.<uuid>.tmp` (see jobs-stage). */
const mailboxStagePattern = /^device-edits\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
/** Any mailbox stage or ownership record left beside device-edits.json. */
const mailboxStages = (path: string) => fs.readdirSync(dirname(path))
  .filter((name) => mailboxStagePattern.test(name) || name.startsWith('.staging-device-edits+'));

function observeRenames(t: TestContext, path: string, before: (stage: string) => void) {
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (stage: fs.PathLike, destination: fs.PathLike) => {
    assert.equal(dirname(String(stage)), dirname(path));
    assert.match(basename(String(stage)), mailboxStagePattern);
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

test('mailbox rename retries preserve one command, its original lease, and same-request replay', (t) => {
  const { mailbox, path, input } = fixture(t);
  const original = fs.readFileSync(path);
  const chosenAt = Date.now();
  const errors = ['EPERM', 'EBUSY', 'EACCES'];
  let staged: Buffer | undefined;
  const attempts = observeRenames(t, path, (stage) => {
    assert.deepEqual(fs.readFileSync(path), original);
    assert.throws(() => mailbox.result(input.requestId), { code: 'unknown_device_request' });
    const bytes = fs.readFileSync(stage);
    staged ??= bytes;
    assert.deepEqual(bytes, staged);
    const code = errors.shift();
    if (code) throw Object.assign(new Error('rename locked'), { code });
  });
  const accepted = mailbox.accept(input, actor);
  assert.deepEqual(accepted, { requestId: input.requestId, status: 'accepted', expiresAt: chosenAt + 10_000 });
  assert.equal(attempts.callCount(), 4);
  assert.deepEqual(mailboxStages(path), [], 'no stage or ownership record is left');
  assert.equal(mailbox.result(input.requestId).status, 'waiting');
  assert.deepEqual(mailbox.exchange(owner, { status: 'ready', subjects: [snapshot] }).command, { ...input, expiresAt: accepted.expiresAt });
  assert.deepEqual(mailbox.accept(input, actor), accepted);
  assert.throws(() => mailbox.accept(input, { kind: 'person' }), { code: 'request_id_reused' });
  assert.equal(attempts.callCount(), 4);
});

test('mailbox rename exhaustion leaves the original claim bytes and owner, and permits the same live owner to claim after unlock', (t) => {
  const { mailbox, path, input } = fixture(t);
  const accepted = mailbox.accept(input, actor);
  const original = fs.readFileSync(path);
  const lockedError = Object.assign(new Error('claim rename still locked'), { code: 'EBUSY' });
  let locked = true;
  const attempts = observeRenames(t, path, () => { if (locked) throw lockedError; });

  // The page is told its claim was not recorded, by name; the exact rename error stays as the cause.
  assert.throws(() => mailbox.claim(owner, input.requestId),
    (error) => error instanceof OperationFailure && error.code === 'device_mailbox_busy' && error.cause === lockedError);
  assert.equal(attempts.callCount(), 5);
  assert.deepEqual(fs.readFileSync(path), original);
  // This write's own stage was removed at once, since Windows allowed it; nothing else was written beside the mailbox.
  assert.deepEqual(mailboxStages(path), []);
  assert.equal(mailbox.result(input.requestId).status, 'waiting');
  assert.deepEqual(mailbox.accept(input, actor), accepted);
  assert.throws(() => mailbox.claim({ ...owner, sessionId: 'other-page' }, input.requestId), { code: 'wrong_session' });
  assert.equal(attempts.callCount(), 5);

  locked = false;
  assert.deepEqual(mailbox.claim(owner, input.requestId), { claimed: true });
  assert.deepEqual(mailbox.claim(owner, input.requestId), { claimed: false });
  assert.equal(mailbox.result(input.requestId).status, 'claimed');
  assert.deepEqual(mailboxStages(path), []);
  assert.equal(attempts.callCount(), 6);
});

test('mailbox rename propagates other errors immediately and retains the published mirror', (t) => {
  const { mailbox, path } = fixture(t);
  const original = fs.readFileSync(path);
  const priorMirror = mailbox.read(subject);
  const error = Object.assign(new Error('mirror rename failed'), { code: 'EIO' });
  const attempts = observeRenames(t, path, () => { throw error; });
  assert.throws(() => mailbox.exchange(owner, { status: 'ready', subjects: [{ ...snapshot, version: 'v2' }] }), (caught) => caught === error);
  assert.equal(attempts.callCount(), 1);
  assert.deepEqual(fs.readFileSync(path), original);
  assert.deepEqual(mailbox.read(subject), priorMirror);
});

// ---------------------------------------------------------------------------------------------------------------
// Accepting a choice while Windows still holds device-edits.json after the shared bounded retry

/** A live page with one offered action, reached through the catalog as an agent would. */
function catalogFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'] });
  const directory = fs.mkdtempSync(join(tmpdir(), 'projects-mailbox-held-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const mailbox = pair(deviceMailboxFor(store));
  mailbox.exchange(owner, { status: 'ready', subjects: [snapshot] });
  const offer = mailbox.read(subject).actions[0];
  assert.ok(offer);
  const input = { subject, action: offer.action, token: offer.token, version: snapshot.version, requestId: 'synthetic-held-choice' };
  const act = (body: Record<string, unknown> = input) => runOperation(store, 'device_edits.act', body, actor, () => new Date(Date.now()).toISOString());
  return { directory, mailbox, path: join(directory, 'device-edits.json'), input, act };
}

function assertChoiceBusy(answer: OperationAnswer, directory: string) {
  assert.ok(!answer.ok, JSON.stringify(answer));
  assert.deepEqual([answer.error.code, httpStatus(answer), answer.error.details], ['device_choice_busy', 423, undefined]);
  assert.match(answer.error.message, /not accepted.*Nothing was sent to the device\. Send the same choice again/);
  const wire = JSON.stringify(answer);
  assert.equal(wire.includes(directory.replaceAll('\\', '\\\\')) || wire.includes('synthetic'), false, 'no local path or rename error');
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`accepting a choice held by ${code} on every attempt answers 423 device_choice_busy, delivers nothing, then the same request is accepted once and replays`, (t) => {
    const { directory, mailbox, path, input, act } = catalogFixture(t);
    const original = fs.readFileSync(path);
    let held = true;
    const attempts = observeRenames(t, path, () => {
      if (held) throw Object.assign(new Error(`synthetic ${code} replacing the mailbox`), { code });
    });

    assertChoiceBusy(act(), directory);
    assert.equal(attempts.callCount(), 5, 'the shared bounded schedule');
    // No receipt was recorded and the page is handed no command; the previous mailbox bytes stay.
    assert.deepEqual(fs.readFileSync(path), original);
    assert.deepEqual(mailboxStages(path), [], 'each refused write removed its own stage, since Windows allowed it');
    assert.throws(() => mailbox.result(input.requestId), { code: 'unknown_device_request' });
    assert.equal(mailbox.exchange(owner, { status: 'ready', subjects: [snapshot] }).command, null);
    // Existing refusals keep their answers without a write.
    for (const [body, refusal] of [
      [{ ...input, version: 'v0' }, 'device_state_changed'],
      [{ ...input, action: 'keep_mine' }, 'action_unavailable'],
      [{ ...input, token: `other-page.${input.token.split('.')[1]}` }, 'wrong_session'],
    ] as const) {
      const answer = act(body);
      assert.ok(!answer.ok);
      assert.equal(answer.error.code, refusal);
    }
    assert.equal(attempts.callCount(), 5);

    held = false;
    const accepted = act();
    assert.ok(accepted.ok, JSON.stringify(accepted));
    assert.deepEqual(accepted.result, { requestId: input.requestId, status: 'accepted', expiresAt: Date.now() + 10_000 });
    assert.equal(attempts.callCount(), 6);
    assert.deepEqual(mailbox.exchange(owner, { status: 'ready', subjects: [snapshot] }).command, { ...input, expiresAt: Date.now() + 10_000 });
    const repeat = act();
    assert.ok(repeat.ok);
    assert.deepEqual(repeat.result, accepted.result);
    assert.equal(attempts.callCount(), 6, 'a replay writes nothing');
    assert.deepEqual(mailboxStages(path), []);
    assert.equal(JSON.parse(fs.readFileSync(path, 'utf8')).receipts.length, 1);
  });
}

test('after a held acceptance, a retry meets the existing refusals when the page went quiet or its draft changed', (t) => {
  const { directory, mailbox, path, input, act } = catalogFixture(t);
  let held = true;
  const attempts = observeRenames(t, path, () => {
    if (held) throw Object.assign(new Error('synthetic EBUSY replacing the mailbox'), { code: 'EBUSY' });
  });
  assertChoiceBusy(act(), directory);
  held = false;
  // The page stops exchanging: its lease runs out and the choice is no longer live.
  t.mock.timers.tick(4_001);
  const quiet = act();
  assert.ok(!quiet.ok);
  assert.equal(quiet.error.code, 'device_not_live');
  // The page returns with a changed draft: the version the agent read is gone.
  mailbox.exchange(owner, { status: 'ready', subjects: [{ ...snapshot, version: 'v2' }] });
  const changed = act();
  assert.ok(!changed.ok);
  assert.equal(changed.error.code, 'device_state_changed');
  assert.throws(() => mailbox.result(input.requestId), { code: 'unknown_device_request' });
  assert.equal(JSON.parse(fs.readFileSync(path, 'utf8')).receipts.length, 0);
  assert.equal(attempts.callCount(), 6, 'five held acceptance attempts and one republished mirror');
});

test('a sharing-class failure staging the acceptance keeps its own error, with no rename and no receipt', (t) => {
  const { mailbox, path, input, act } = catalogFixture(t);
  const original = fs.readFileSync(path);
  const open = fs.openSync;
  const held = Object.assign(new Error('synthetic EBUSY staging the mailbox'), { code: 'EBUSY', syscall: 'open' });
  // Each write creates its own stage `device-edits.json.<uuid>.tmp`; refuse creating it.
  const stub = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (mailboxStagePattern.test(basename(String(args[0])))) throw held;
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  const attempts = observeRenames(t, path, () => {});
  let answer: OperationAnswer | undefined;
  assert.throws(() => { answer = act(); }, (error) => error === held);
  assert.equal(answer, undefined, `answered ${JSON.stringify(answer)}`);
  assert.equal(attempts.callCount(), 0);
  assert.deepEqual(fs.readFileSync(path), original);
  assert.throws(() => mailbox.result(input.requestId), { code: 'unknown_device_request' });
});

test('another acceptance rename error gets one attempt and keeps its own error', (t) => {
  const { path, act } = catalogFixture(t);
  const original = fs.readFileSync(path);
  const error = Object.assign(new Error('synthetic EIO replacing the mailbox'), { code: 'EIO' });
  const attempts = observeRenames(t, path, () => { throw error; });
  assert.throws(() => act(), (caught) => caught === error);
  assert.equal(attempts.callCount(), 1);
  assert.deepEqual(fs.readFileSync(path), original);
});

test('claim, applied and final device reports answer an exhausted sharing rename with device_mailbox_busy, keeping the exact cause', (t) => {
  const { mailbox, path, input } = fixture(t);
  mailbox.accept(input, actor);
  let held: string | null = null;
  const attempts = observeRenames(t, path, () => {
    if (held) throw Object.assign(new Error(`synthetic ${held} replacing the mailbox`), { code: held });
  });
  const pageBusy = (code: string) => (error: unknown) => error instanceof OperationFailure && error.code === 'device_mailbox_busy'
    && (error.cause as NodeJS.ErrnoException).code === code && !error.message.includes(path);
  held = 'EPERM';
  assert.throws(() => mailbox.claim(owner, input.requestId), pageBusy('EPERM'));
  held = null;
  assert.deepEqual(mailbox.claim(owner, input.requestId), { claimed: true });
  held = 'EBUSY';
  assert.throws(() => mailbox.report(owner, input.requestId, 'applied'), pageBusy('EBUSY'));
  held = 'EACCES';
  assert.throws(() => mailbox.report(owner, input.requestId, 'finish', { status: 'applied_on_device' }), pageBusy('EACCES'));
  assert.equal(attempts.callCount(), 16);
});

/** One claimed choice finished by its page with `outcome`, read back through the receipt. */
function finishWith(t: TestContext, outcome: unknown) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'projects-mailbox-saves-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const mailbox = pair(deviceMailboxFor(store));
  const page = (route: string, body: Record<string, unknown> = {}) => handleDevicePage(store, route, { ...owner, ...body }, owner.origin);
  page('exchange', { scan: { status: 'ready', subjects: [snapshot] } });
  const offer = mailbox.read(subject).actions[0]!;
  const requestId = 'synthetic-request';
  mailbox.accept({ subject, action: offer.action, token: offer.token, version: snapshot.version, requestId }, actor);
  assert.deepEqual(page('claim', { requestId }), { claimed: true });
  const finish = () => page('finish', { requestId, outcome });
  const applied = () => page('applied', { requestId });
  const read = () => {
    const { requestId: _id, requestedBy: _by, ...receipt } = mailbox.result(requestId) as Record<string, unknown>;
    return receipt;
  };
  return { finish, applied, read };
}

test('a finish may name the writes its choice committed, and older outcomes without them stay valid', (t) => {
  const first = { requestId: 'synthetic-edit-1', revision: 3 };
  const later = { requestId: 'synthetic-edit-2', revision: 5 };
  const accepted: Array<[unknown, Record<string, unknown>]> = [
    [{ status: 'applied_on_device' }, { status: 'applied_on_device' }],
    [{ status: 'saved', revision: 5 }, { status: 'saved', revision: 5 }],
    [{ status: 'outcome_unknown', appliedOnDevice: true }, { status: 'outcome_unknown', appliedOnDevice: true }],
    [{ status: 'refused', cause: { code: 'unknown_draw', message: 'No such Draw.' } }, { status: 'refused', cause: { code: 'unknown_draw', message: 'No such Draw.' } }],
    // Check now: the request it settled, then a later write, and the final revision the device reached.
    [{ status: 'saved', revision: 6, saves: [first, later], settled: first }, { status: 'saved', revision: 6, saves: [first, later], settled: first }],
    [{ status: 'refused', cause: { code: 'draw_exists', message: 'Taken.' }, saves: [first] }, { status: 'refused', cause: { code: 'draw_exists', message: 'Taken.' }, saves: [first] }],
    [{ status: 'outcome_unknown', appliedOnDevice: true, saves: [first] }, { status: 'outcome_unknown', appliedOnDevice: true, saves: [first] }],
    // Only the known fields of a named write are kept.
    [{ status: 'applied_on_device', saves: [{ ...first, extra: 'dropped' }] }, { status: 'applied_on_device', saves: [first] }],
  ];
  for (const [outcome, receipt] of accepted) {
    const choice = finishWith(t, outcome);
    choice.finish();
    assert.deepEqual(choice.read(), receipt);
    // The same finish again leaves the recorded receipt as it was.
    choice.finish();
    assert.deepEqual(choice.read(), receipt);
  }
});

test('a finish naming malformed writes is refused and records nothing', (t) => {
  const first = { requestId: 'synthetic-edit-1', revision: 3 };
  const later = { requestId: 'synthetic-edit-2', revision: 5 };
  const refused: unknown[] = [
    { status: 'saved', revision: 5, saves: [] },
    { status: 'saved', revision: 5, saves: [later, first] },
    { status: 'saved', revision: 5, saves: [first, { ...later, revision: 3 }] },
    { status: 'saved', revision: 4, saves: [first, later] },
    { status: 'saved', revision: 5, saves: [{ requestId: 'not a request id!', revision: 4 }] },
    { status: 'saved', revision: 5, saves: [{ requestId: 'synthetic-edit-1', revision: 0 }] },
    { status: 'saved', revision: 5, saves: [{ requestId: 'synthetic-edit-1', revision: 2.5 }] },
    { status: 'saved', revision: 5, saves: first },
    { status: 'saved', revision: 5, settled: first },
    { status: 'saved', revision: 5, saves: [first], settled: later },
    { status: 'saved', revision: 5, saves: [first], settled: { ...first, revision: 4 } },
    { status: 'applied_on_device', saves: 'synthetic-edit-1' },
  ];
  for (const outcome of refused) {
    const choice = finishWith(t, outcome);
    assert.throws(choice.finish, (error: unknown) => error instanceof OperationFailure && error.code === 'invalid_input', JSON.stringify(outcome));
    assert.equal(choice.read().status, 'claimed');
  }
});

test('an applied choice reads as unfinished until its finish records the final outcome', (t) => {
  const saves = [{ requestId: 'synthetic-edit-1', revision: 3 }];
  const choice = finishWith(t, { status: 'saved', revision: 3, saves });
  assert.deepEqual(choice.read(), { status: 'claimed' });
  choice.applied();
  // The page ran the choice and may still be sending its writes: never the final applied_on_device here.
  assert.deepEqual(choice.read(), { status: 'claimed', appliedOnDevice: true });
  choice.finish();
  assert.deepEqual(choice.read(), { status: 'saved', revision: 3, saves });
});
