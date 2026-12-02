import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deviceMailboxFor } from './device-edits-mailbox.ts';
import { createJobStore } from './job-store.ts';

const owner = { profileId: 'synthetic-profile', sessionId: 'synthetic-page' };
const actor = { kind: 'agent', label: 'Synthetic agent' } as const;
const localSubject = 'schedule/synthetic-job';
const subject = `${owner.profileId}/${localSubject}`;
const snapshot = { subject: localSubject, version: 'v1', value: {}, actions: [{ action: 'check_now', label: 'Check now' }] };

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'] });
  const directory = fs.mkdtempSync(join(tmpdir(), 'projects-mailbox-rename-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const mailbox = deviceMailboxFor(createJobStore(directory));
  mailbox.exchange(owner, { status: 'ready', subjects: [snapshot] });
  const offer = mailbox.read(subject).actions[0];
  assert.ok(offer);
  const input = { subject, action: offer.action, token: offer.token, version: snapshot.version, requestId: 'synthetic-request' };
  return { mailbox, path: join(directory, 'device-edits.json'), input };
}

function observeRenames(t: TestContext, path: string, before: () => void) {
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (stage: fs.PathLike, destination: fs.PathLike) => {
    assert.equal(stage, `${path}.new`);
    assert.equal(destination, path);
    before();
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
  const attempts = observeRenames(t, path, () => {
    assert.deepEqual(fs.readFileSync(path), original);
    assert.throws(() => mailbox.result(input.requestId), { code: 'unknown_device_request' });
    const bytes = fs.readFileSync(`${path}.new`);
    staged ??= bytes;
    assert.deepEqual(bytes, staged);
    const code = errors.shift();
    if (code) throw Object.assign(new Error('rename locked'), { code });
  });
  const accepted = mailbox.accept(input, actor);
  assert.deepEqual(accepted, { requestId: input.requestId, status: 'accepted', expiresAt: chosenAt + 10_000 });
  assert.equal(attempts.callCount(), 4);
  assert.equal(fs.existsSync(`${path}.new`), false);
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

  assert.throws(() => mailbox.claim(owner, input.requestId), (error) => error === lockedError);
  assert.equal(attempts.callCount(), 5);
  assert.deepEqual(fs.readFileSync(path), original);
  assert.ok(fs.existsSync(`${path}.new`));
  assert.equal(mailbox.result(input.requestId).status, 'waiting');
  assert.deepEqual(mailbox.accept(input, actor), accepted);
  assert.throws(() => mailbox.claim({ ...owner, sessionId: 'other-page' }, input.requestId), { code: 'wrong_session' });
  assert.equal(attempts.callCount(), 5);

  locked = false;
  assert.deepEqual(mailbox.claim(owner, input.requestId), { claimed: true });
  assert.deepEqual(mailbox.claim(owner, input.requestId), { claimed: false });
  assert.equal(mailbox.result(input.requestId).status, 'claimed');
  assert.equal(fs.existsSync(`${path}.new`), false);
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
