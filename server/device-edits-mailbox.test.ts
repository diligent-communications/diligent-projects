import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { DeviceScan } from '../src/offline/device-edits.ts';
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

const drawSnapshot = {
  subject: 'draws/synthetic-job', version: 'v1', value: { draftRevision: 1 },
  actions: [{ action: 'new_draw_draft', label: 'New draft' }],
};
const drawScan: DeviceScan = { status: 'ready', subjects: [drawSnapshot] };

function drawMailbox(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const directory = fs.mkdtempSync(join(tmpdir(), 'projects-mailbox-closed-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const open = () => deviceMailboxFor(createJobStore(directory));
  const mailbox = open();
  const page = { ...mailbox.enroll(origin, mailbox.handoff().handoff), sessionId: 'synthetic-draw-page', origin };
  return { mailbox, page, open, subject: `${page.profileId}/${drawSnapshot.subject}`, path: join(directory, 'device-edits.json') };
}

test('close before the first Draw exchange prevents publication even after opening a new mailbox instance', (t) => {
  const { mailbox, page, subject, open, path } = drawMailbox(t);
  assert.deepEqual(mailbox.close(page), {});
  const closed = fs.readFileSync(path);
  assert.deepEqual(mailbox.close(page), {});
  assert.deepEqual(fs.readFileSync(path), closed, 'duplicate close writes nothing');

  // No lease or published entry was present when close landed. The delayed exchange still carries valid pairing.
  const reopened = open();
  for (const target of [mailbox, reopened]) {
    assert.deepEqual(target.exchange(page, drawScan), { command: null });
    assert.deepEqual(target.list(), { status: 'unknown', subjects: [] });
    assert.deepEqual(target.read(subject), { subject, availability: 'unknown', actions: [] });
  }
  assert.deepEqual(fs.readFileSync(path), closed, 'no stale publication was persisted');
});

test('delayed Draw exchanges after close leave list and read last seen, offer no waiting choice, and let a fresh page publish', (t) => {
  const { mailbox, page, subject, path } = drawMailbox(t);
  mailbox.exchange(page, drawScan);
  const [published] = mailbox.list().subjects;
  assert.equal(published?.availability, 'fresh');
  const offer = published?.actions[0];
  assert.ok(offer);
  const input = { subject, version: drawSnapshot.version, action: offer.action, token: offer.token, requestId: 'synthetic-waiting' };
  const accepted = mailbox.accept(input, actor);
  assert.deepEqual(mailbox.exchange(page, drawScan), { command: { ...input, expiresAt: accepted.expiresAt } });

  mailbox.close(page);
  const lastSeen = { ...published, availability: 'last_seen', actions: [] };
  assert.deepEqual(mailbox.list(), { status: 'unknown', subjects: [lastSeen] });
  assert.deepEqual(mailbox.read(subject), { ...lastSeen, value: drawSnapshot.value });
  const closed = fs.readFileSync(path);
  t.mock.timers.tick(4_001); // Past the live lease, with the waiting command still eligible for delivery to a live owner.
  const unchanged = mailbox.exchange(page, drawScan);
  const changed = mailbox.exchange(page, { status: 'ready', subjects: [{ ...drawSnapshot, version: 'v2', value: { draftRevision: 2 } }] });
  assert.deepEqual({ unchanged, changed, list: mailbox.list(), read: mailbox.read(subject) }, {
    unchanged: { command: null }, changed: { command: null },
    list: { status: 'unknown', subjects: [lastSeen] }, read: { ...lastSeen, value: drawSnapshot.value },
  });
  assert.deepEqual(fs.readFileSync(path), closed);
  assert.throws(() => mailbox.claim(page, input.requestId), { code: 'device_not_live' });
  assert.throws(() => mailbox.accept({ ...input, requestId: 'synthetic-new-choice' }, actor), { code: 'device_not_live' });
  assert.deepEqual(mailbox.accept(input, actor), accepted, 'exact replay still returns its original acceptance');
  assert.equal(mailbox.result(input.requestId).status, 'waiting');

  const fresh = { ...page, sessionId: 'synthetic-fresh-page' };
  assert.deepEqual(mailbox.exchange(fresh, { status: 'ready', subjects: [{ ...drawSnapshot, version: 'v3' }] }), { command: null });
  // Another close from the old page cannot stop the fresh page or its actions.
  mailbox.close(page);
  const [current] = mailbox.list().subjects;
  assert.equal(mailbox.list().status, 'ready');
  assert.deepEqual([current?.availability, current?.version, current?.actions.length], ['fresh', 'v3', 1]);
  assert.match(current!.actions[0]!.token, /^synthetic-fresh-page\./);
  assert.deepEqual(mailbox.read(subject), { ...current, value: drawSnapshot.value });
  t.mock.timers.tick(6_000);
  assert.equal(mailbox.result(input.requestId).status, 'expired');
});

test('a closed Draw page can settle a claimed outcome and replay the exact acceptance without becoming live', (t) => {
  const { mailbox, page, subject } = drawMailbox(t);
  mailbox.exchange(page, drawScan);
  const offer = mailbox.read(subject).actions[0]!;
  const input = { subject, version: drawSnapshot.version, action: offer.action, token: offer.token, requestId: 'synthetic-claimed' };
  const accepted = mailbox.accept(input, actor);
  assert.deepEqual(mailbox.claim(page, input.requestId), { claimed: true });
  mailbox.report(page, input.requestId, 'applied');
  mailbox.close(page);
  assert.deepEqual(mailbox.result(input.requestId), { requestId: input.requestId, requestedBy: actor, status: 'outcome_unknown', appliedOnDevice: true });

  mailbox.exchange(page, drawScan);
  assert.equal(mailbox.result(input.requestId).status, 'outcome_unknown');
  const outcome = { status: 'saved', revision: 2 } as const;
  mailbox.report(page, input.requestId, 'finish', outcome);
  mailbox.report(page, input.requestId, 'finish', outcome);
  assert.deepEqual(mailbox.result(input.requestId), { requestId: input.requestId, requestedBy: actor, ...outcome });
  assert.deepEqual(mailbox.accept(input, actor), accepted);
  assert.throws(() => mailbox.accept({ ...input, version: 'v2' }, actor), { code: 'request_id_reused' });
  assert.deepEqual(mailbox.claim(page, input.requestId), { claimed: false });
  assert.deepEqual([mailbox.list().status, mailbox.read(subject).availability, mailbox.read(subject).actions], ['unknown', 'last_seen', []]);
});

test('revoking or replacing a pairing drops its closed IDs and still refuses the old page', (t) => {
  const { mailbox, page, path } = drawMailbox(t);
  mailbox.close(page);
  const renewed = mailbox.enroll(origin, mailbox.handoff().handoff, page);
  assert.throws(() => mailbox.exchange(page, drawScan), { code: 'device_pairing_revoked' });
  const replacement = { ...renewed, sessionId: page.sessionId, origin };
  assert.deepEqual(mailbox.exchange(replacement, drawScan), { command: null });
  assert.equal(mailbox.read(`${renewed.profileId}/${drawSnapshot.subject}`).availability, 'fresh');
  mailbox.close(replacement);
  mailbox.revoke(renewed.profileId);
  assert.throws(() => mailbox.exchange(replacement, drawScan), { code: 'device_pairing_revoked' });
  assert.deepEqual(mailbox.list(), { status: 'unknown', subjects: [] });
  const profiles = JSON.parse(fs.readFileSync(path, 'utf8')).pairing.profiles;
  assert.equal(profiles.length, 2);
  assert.ok(profiles.every((profile: { revokedAt?: string; closedSessions?: string[] }) => profile.revokedAt && profile.closedSessions === undefined));
});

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

test('a held close immediately fences Draw exchanges and the next mailbox write keeps it closed across reopen', (t) => {
  const { mailbox, page, subject, open, path } = drawMailbox(t);
  const second = { ...drawSnapshot, subject: 'draws/synthetic-other-job' };
  const scan: DeviceScan = { status: 'ready', subjects: [drawSnapshot, second] };
  const changed: DeviceScan = { status: 'ready', subjects: [{ ...drawSnapshot, version: 'v2', value: { draftRevision: 2 } }] };
  mailbox.exchange(page, scan);
  const published = mailbox.list().subjects;
  const [waiting, claimed] = published.map((entry, index) => ({
    subject: entry.subject, version: entry.version, action: entry.actions[0]!.action,
    token: entry.actions[0]!.token, requestId: `synthetic-close-choice-${index}`,
  }));
  assert.ok(waiting && claimed);
  const accepted = mailbox.accept(waiting, actor);
  const acceptedClaimed = mailbox.accept(claimed, actor);
  assert.deepEqual(mailbox.claim(page, claimed.requestId), { claimed: true });
  mailbox.report(page, claimed.requestId, 'applied');

  const original = fs.readFileSync(path);
  const lockedError = Object.assign(new Error('close rename still locked'), { code: 'EBUSY' });
  let held = true;
  const attempts = observeRenames(t, path, () => { if (held) throw lockedError; });
  assert.throws(() => mailbox.close(page),
    (error) => error instanceof OperationFailure && error.code === 'device_mailbox_busy' && error.cause === lockedError);
  assert.equal(attempts.callCount(), 5);
  assert.deepEqual(mailboxStages(path), []);
  assert.deepEqual(fs.readFileSync(path), original, 'a failed durable close leaves no marker on disk');

  const lastSeen = published.map((entry) => ({ ...entry, availability: 'last_seen', actions: [] }));
  const assertClosed = () => {
    assert.deepEqual({ list: mailbox.list(), read: mailbox.read(subject), liveSessions: mailbox.pairings().profiles[0]?.liveSessions }, {
      list: { status: 'unknown', subjects: lastSeen }, read: { ...lastSeen[0], value: drawSnapshot.value }, liveSessions: 0,
    });
  };
  assertClosed();
  assert.deepEqual(mailbox.exchange(page, scan), { command: null });
  assert.deepEqual(mailbox.exchange(page, changed), { command: null });
  assertClosed();
  assert.throws(() => mailbox.claim(page, waiting.requestId), { code: 'device_not_live' });
  assert.throws(() => mailbox.accept({ ...waiting, requestId: 'synthetic-after-close' }, actor), { code: 'device_not_live' });
  assert.deepEqual(mailbox.accept(waiting, actor), accepted);
  assert.equal(mailbox.result(waiting.requestId).status, 'waiting');
  assert.deepEqual(mailbox.result(claimed.requestId), {
    requestId: claimed.requestId, requestedBy: actor, status: 'outcome_unknown', appliedOnDevice: true,
  });

  held = false;
  assert.deepEqual(mailbox.exchange(page, scan), { command: null });
  assert.deepEqual(mailbox.exchange(page, changed), { command: null });
  assertClosed();
  assert.equal(attempts.callCount(), 5, 'delayed exchanges never attempt to publish or retry close');
  assert.deepEqual(fs.readFileSync(path), original);

  const fresh = { ...page, sessionId: 'synthetic-fresh-page' };
  assert.deepEqual(mailbox.exchange(fresh, changed), { command: null });
  assert.equal(attempts.callCount(), 6, 'the fresh page publishes and records the pending close in one write');
  const current = mailbox.read(subject);
  assert.ok('version' in current);
  assert.deepEqual([mailbox.list().status, current.availability, current.version, current.actions.length], ['ready', 'fresh', 'v2', 1]);
  assert.match(current.actions[0]!.token, /^synthetic-fresh-page\./);
  const reopened = open();
  const reopenedList = reopened.list();
  assert.equal(reopenedList.status, 'unknown');
  assert.deepEqual(reopened.exchange(page, scan), { command: null });
  assert.deepEqual(reopened.list(), reopenedList);
  assert.deepEqual(reopened.read(subject), { ...current, availability: 'last_seen', actions: [] });
  assert.equal(attempts.callCount(), 6);

  const outcome = { status: 'saved', revision: 2 } as const;
  mailbox.report(page, claimed.requestId, 'finish', outcome);
  mailbox.report(page, claimed.requestId, 'finish', outcome);
  assert.deepEqual(mailbox.result(claimed.requestId), { requestId: claimed.requestId, requestedBy: actor, ...outcome });
  assert.deepEqual(mailbox.accept(claimed, actor), acceptedClaimed);
  assert.equal(attempts.callCount(), 7, 'the claimed result is recorded once');
  t.mock.timers.setTime(accepted.expiresAt);
  assert.equal(mailbox.result(waiting.requestId).status, 'expired');
  assert.deepEqual(mailbox.accept(waiting, actor), accepted);
});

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
