import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { drawsStoreFor } from './draws-operations.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { runOperation } from './operations.ts';

// The device page's own mailbox writes (exchange, claim, applied, finish) answer an exhausted sharing-class final
// replacement of device-edits.json with the path-free 423 device_mailbox_busy through the real routes: nothing that
// write carried was recorded, its own stage stays with its record, and the page can send the same request again.
// Accepting a choice keeps device_choice_busy. All data here is synthetic.

const actor = { kind: 'agent', label: 'Synthetic agent' } as const;
/** The paired page's session and grant: enrolled for each setup through the real handoff and enroll routes. */
let owner: Record<string, unknown> = {};
const jobId = 'job-synthetic-1';
const localSubject = `schedule/${jobId}`;
let subject = '';
const scan = (version = 'v1') => ({ status: 'ready', subjects: [{ subject: localSubject, version, value: {}, actions: [{ action: 'keep_device_copy', label: 'Keep my copy' }] }] });
const stagePattern = /^device-edits\.json\.[0-9a-f-]{36}\.tmp$/;

async function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-mailbox-page-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const op = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor);
  assert.ok(op('job.create', { jobId, customerName: 'Synthetic Job', siteLabel: 'Synthetic site' }).ok);
  assert.ok(op('schedule.start', { jobId, requestId: 'seed-schedule', anchorDate: '2026-12-01' }).ok);
  const drawsCreated = drawsStoreFor(store).create(jobId, { requestId: 'seed-book', contentHash: 'seed-book', meta: { actor, operation: 'draws.create_book', at: '2026-12-03T12:00:00.000Z' } },
    () => ({ book: syntheticDrawBook(), data: null }));
  assert.equal(drawsCreated.status, 'accepted');
  const server = createServer((req, res) => {
    handleApi(store, req, res).catch((error: unknown) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { if (server.listening) server.close(); });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  const send = (path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = request(`http://127.0.0.1:${port}${path}`, { method: 'POST', agent: false, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  const page = (route: string, body: Record<string, unknown> = {}, who = owner) => send(`/api/device-page/${route}`, { ...who, ...body },
    { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' });
  const minted = await send('/api/device-pairing/handoff', {});
  const paired = (await page('enroll', { handoff: minted.body.handoff }, {})).body;
  owner = { profileId: paired.profileId, sessionId: 'synthetic-page', grant: paired.grant, installationId: paired.installationId };
  subject = `${owner.profileId as string}/${localSubject}`;
  const operation = async (name: string, input: Record<string, unknown>) => (await send(`/api/operations/${name}`, { input, actor })).body as { ok: boolean; result?: Record<string, unknown>; error?: { code: string } };
  const mailboxPath = join(directory, 'device-edits.json');
  const files = {
    mailbox: () => readFileSync(mailboxPath),
    schedules: () => readFileSync(join(directory, 'schedules.json')),
    draws: () => readFileSync(join(directory, 'draws.json')),
  };
  const receipt = (requestId: string) => (JSON.parse(readFileSync(mailboxPath, 'utf8')) as { receipts: { command: { requestId: string }; claimedAt?: number; appliedOnDevice?: boolean; outcome?: unknown }[] })
    .receipts.find((entry) => entry.command.requestId === requestId);
  const owned = () => readdirSync(directory).filter((name) => stagePattern.test(name) || name.startsWith('.staging-device-edits+')).length;
  assert.equal((await page('exchange', { scan: scan() })).status, 200);
  const read = await operation('device_edits.read', { subject });
  const offer = (read.result as { actions: { action: string; token: string }[] }).actions[0]!;
  const choice = (requestId: string) => ({ subject, requestId, version: 'v1', action: offer.action, token: offer.token });
  return { directory, op, page, operation, files, receipt, owned, choice };
}

/** Refuse the rename onto device-edits.json (and removal of a mailbox stage) the way Windows does while it holds the stage. */
function holdMailbox(t: TestContext, directory: string, code: () => string | null) {
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  const renames = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const held = code();
    if (held && String(to) === join(directory, 'device-edits.json')) throw Object.assign(new Error(`synthetic ${held} replacing the mailbox`), { code: held });
    return rename(from, to);
  });
  const unlinks = t.mock.method(fs, 'unlinkSync', (path: fs.PathLike) => {
    if (code() === 'EBUSY' && stagePattern.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return unlink(path);
  });
  syncBuiltinESMExports();
  t.after(() => {
    renames.mock.restore();
    unlinks.mock.restore();
    syncBuiltinESMExports();
  });
}

function assertMailboxBusy(answer: { status: number; body: Record<string, unknown> }, directory: string) {
  assert.equal(answer.status, 423, JSON.stringify(answer.body));
  assert.deepEqual([answer.body.error, answer.body.code], ['device_mailbox_busy', 'device_mailbox_busy']);
  assert.equal(answer.body.reason, 'The device mailbox was not updated because Windows is still using its file. Nothing was recorded. Send the same request again shortly.');
  const wire = JSON.stringify(answer.body);
  assert.equal(wire.includes(directory.replaceAll('\\', '\\\\')) || wire.includes('synthetic'), false, 'no local path or rename error');
}

test('held exchange, claim and applied each answer 423 device_mailbox_busy, record nothing, keep their stage, and succeed when sent again', async (t) => {
  const s = await setup(t);
  assert.ok((await s.operation('device_edits.act', s.choice('choice-1'))).ok);
  let held: string | null = 'EBUSY';
  holdMailbox(t, s.directory, () => held);

  const mailbox = s.files.mailbox();
  assertMailboxBusy(await s.page('exchange', { scan: scan('v2') }), s.directory);
  assert.deepEqual(s.files.mailbox(), mailbox, 'the changed mirror was not published');
  assertMailboxBusy(await s.page('claim', { requestId: 'choice-1' }), s.directory);
  assert.equal(s.receipt('choice-1')?.claimedAt, undefined, 'nothing was claimed');
  assert.equal(s.owned(), 4, 'each held write keeps its own stage and record');

  held = null;
  assert.deepEqual((await s.page('claim', { requestId: 'choice-1' })).body, { claimed: true }, 'the same claim succeeds when sent again');
  held = 'EBUSY';
  assertMailboxBusy(await s.page('applied', { requestId: 'choice-1' }), s.directory);
  assert.equal(s.receipt('choice-1')?.appliedOnDevice, undefined, 'the applied checkpoint was not recorded');
  held = null;
  assert.deepEqual((await s.page('applied', { requestId: 'choice-1' })).body, {});
  assert.equal(s.receipt('choice-1')?.appliedOnDevice, true);
  assert.equal((await s.page('exchange', { scan: scan('v2') })).status, 200, 'the next exchange publishes');
});

test('a held finish after a committed device-applied save answers 423, keeps the subject fresh and the saved bytes; the same finish then records once', async (t) => {
  const s = await setup(t);
  assert.ok((await s.operation('device_edits.act', s.choice('choice-1'))).ok);
  assert.deepEqual((await s.page('claim', { requestId: 'choice-1' })).body, { claimed: true });
  // The device's own synced request commits the Schedule change before the page reports its outcome.
  const saved = s.op('schedule.anchor.set', { jobId, baseRevision: 1, requestId: 'device-sync-1', anchorDate: '2026-12-08' });
  assert.ok(saved.ok);
  const outcome = { status: 'saved', revision: (saved.result as { revision: number }).revision };
  const schedules = s.files.schedules();
  const draws = s.files.draws();
  const mailbox = s.files.mailbox();

  let held: string | null = 'EBUSY';
  holdMailbox(t, s.directory, () => held);
  assertMailboxBusy(await s.page('finish', { requestId: 'choice-1', outcome }), s.directory);
  assert.deepEqual(s.files.mailbox(), mailbox, 'no outcome was recorded');
  assert.equal(s.receipt('choice-1')?.outcome, undefined);
  assert.equal(s.owned(), 2, 'the held finish stage stays with its record');
  const fresh = await s.operation('device_edits.read', { subject });
  assert.equal((fresh.result as { availability: string }).availability, 'fresh', 'an unrecorded finish leaves the session subject as it was');

  held = null;
  assert.deepEqual((await s.page('finish', { requestId: 'choice-1', outcome })).body, {}, 'the same finish, sent again, is recorded');
  assert.deepEqual(s.receipt('choice-1')?.outcome, outcome);
  const result = await s.operation('device_edits.result', { receiptId: 'choice-1' });
  assert.deepEqual([(result.result as { status: string }).status, (result.result as { revision: number }).revision], ['saved', 2]);
  const recorded = s.files.mailbox();
  assert.deepEqual((await s.page('finish', { requestId: 'choice-1', outcome: { status: 'outcome_unknown', appliedOnDevice: true } })).body, {}, 'a repeat is a no-op');
  assert.deepEqual(s.files.mailbox(), recorded, 'the first recorded outcome stays');
  const after = await s.operation('device_edits.read', { subject });
  assert.equal((after.result as { availability: string }).availability, 'last_seen', 'a recorded finish requires a new scan');
  assert.deepEqual(s.files.schedules(), schedules, 'the committed Schedule bytes are untouched');
  assert.deepEqual(s.files.draws(), draws, 'the Draws bytes are untouched');
});

test('only an exhausted sharing-class rename is device_mailbox_busy: EIO, stage creation, session, validation and order keep their answers', async (t) => {
  const s = await setup(t);
  assert.ok((await s.operation('device_edits.act', s.choice('choice-1'))).ok);
  // A finish before any claim is a no-op, as before.
  assert.deepEqual((await s.page('finish', { requestId: 'choice-1', outcome: { status: 'applied_on_device' } })).body, {});
  assert.deepEqual((await s.page('claim', { requestId: 'choice-1' })).body, { claimed: true });

  let held: string | null = 'EIO';
  holdMailbox(t, s.directory, () => held);
  const eio = await s.page('finish', { requestId: 'choice-1', outcome: { status: 'applied_on_device' } });
  assert.equal(eio.status, 500, 'EIO keeps its own error');
  assert.match(String(eio.body.error), /synthetic EIO/);
  assert.equal(s.receipt('choice-1')?.outcome, undefined);
  held = null;

  const open = fs.openSync;
  const creating = Object.assign(new Error('synthetic EBUSY creating the mailbox stage'), { code: 'EBUSY', syscall: 'open' });
  let refuseStage = true;
  const stub = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (refuseStage && stagePattern.test(basename(String(args[0])))) throw creating;
    return open(...args);
  });
  syncBuiltinESMExports();
  const staging = await s.page('applied', { requestId: 'choice-1' });
  assert.equal(staging.status, 500, 'a stage-creation error keeps its own error');
  assert.match(String(staging.body.error), /synthetic EBUSY creating/);
  refuseStage = false;
  stub.mock.restore();
  syncBuiltinESMExports();

  assert.equal((await s.page('finish', { requestId: 'choice-1', outcome: { status: 'applied_on_device' } }, { ...owner, sessionId: 'other-page' })).status, 409, 'wrong_session');
  const invalid = await s.page('finish', { requestId: 'choice-1', outcome: { status: 'saved' } });
  assert.deepEqual([invalid.status, invalid.body.error], [400, 'invalid_input']);
  assert.deepEqual((await s.page('claim', { requestId: 'choice-1' })).body, { claimed: false }, 'an already claimed choice is not claimed again');

  // Accepting a choice keeps its own refusal. Finish the first choice and let the page scan again so a new choice is offered.
  assert.deepEqual((await s.page('finish', { requestId: 'choice-1', outcome: { status: 'applied_on_device' } })).body, {});
  assert.equal((await s.page('exchange', { scan: scan() })).status, 200);
  held = 'EBUSY';
  const busyChoice = await s.operation('device_edits.act', s.choice('choice-2'));
  assert.equal(busyChoice.error?.code, 'device_choice_busy');
});
