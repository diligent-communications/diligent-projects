import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { findOperation, type OperationAnswer } from '../server/operations.ts';
import { createDeviceBridgeClient, type DeviceAdapter } from '../src/offline/device-edits-bridge.ts';
import { completeDevicePairing, readDevicePairing, startPairingLinks, takePairingHandoff, unpairDevice } from '../src/offline/device-pairing.ts';
import { mintPairingHandoff, pageFetch, pairTestProfile } from '../src/offline/device-pairing-fixture.ts';
import { createScheduleDeviceActions } from '../src/offline/schedule-device-edits.ts';
import { httpScheduleTransport } from '../src/schedule/http-transport.ts';
import { editLocal, localFromServer, type LocalSchedule } from '../src/schedule/offline-draft.ts';
import { createScheduleDraftStorage, type KeyValueStorage } from '../src/schedule/storage.ts';
import { createScheduleSyncController, syncScheduleOnce } from '../src/schedule/sync.ts';
import { pairBrowser } from './pair.ts';

// Explicit local pairing of desktop browser profiles with the device bridge. Every profile, job, draft and agent here
// is synthetic; each test has its own disposable store and loopback listener.

const root = fileURLToPath(new URL('..', import.meta.url));
const label = 'Synthetic Pairing Agent';
const requestedBy = { kind: 'agent', label };
type Call = (operation: string, input?: Record<string, unknown>) => Promise<OperationAnswer>;
type Listed = { status: string; subjects: Array<{ subject: string; availability: string }> };
type DraftRead = { subject: string; version: string; availability: string; actions: Array<{ action: string; token: string }> };

function ok<T = Record<string, unknown>>(answer: OperationAnswer) {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
}

function refusal(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  if (!answer.ok) assert.equal(answer.error.code, code);
}

function memory(): KeyValueStorage & { keys: () => string[] } {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    keys: () => [...values.keys()],
  };
}

async function fixture(t: TestContext, before?: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-pairing-agent-'));
  before?.(directory);
  const store = createJobStore(directory);
  const server = createServer((req, res) => {
    void handleApi(store, req, res).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error) }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const child = new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api, '--actor-label', label],
  });
  const mcpClient = new Client({ name: 'synthetic-pairing-agent', version: '0.0.0' });
  t.after(async () => {
    await mcpClient.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  await mcpClient.connect(child);
  const run = (args: string[]) => new Promise<{ code: number; stdout: string }>((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], {
      cwd: root, env: { ...process.env, PROJECTS_API: api, PROJECTS_ACTOR_LABEL: label }, timeout: 10_000,
    }, (error, stdout) => resolve({ code: Number(error?.code ?? 0), stdout }));
  });
  const cli: Call = async (operation, input = {}) => {
    const { code, stdout } = await run([operation, '--input', JSON.stringify(input)]);
    const answer = JSON.parse(stdout) as OperationAnswer;
    assert.equal(code, answer.ok ? 0 : 1);
    return answer;
  };
  const mcp: Call = async (operation, input = {}) => {
    const tool = findOperation(operation);
    assert.ok(tool);
    const reply = await mcpClient.callTool({ name: tool.tool, arguments: input });
    const answer = reply.structuredContent as OperationAnswer;
    assert.equal(reply.isError === true, !answer.ok);
    return answer;
  };
  const appTransport = httpScheduleTransport((url, init) => fetch(`${api}${url}`, init));
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${api}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  /** A page request on `origin`, with the same-origin Fetch Metadata a browser sends. */
  const page = (route: string, body: unknown, origin = api) => post(`/api/device-page/${route}`, body, { origin, 'sec-fetch-site': 'same-origin' });
  return { api, directory, cli, mcp, run, mcpClient, appTransport, post, page };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** One browser profile: its own storage on the loopback origin, its own screens, and a tab's bridge if it is paired. */
function profile(fx: Fixture) {
  const storage = memory();
  const adapters = new Map<string, DeviceAdapter>();
  const lock = async <T>(_subject: string, run: () => Promise<T>) => run();
  const tab = () => createDeviceBridgeClient({ origin: fx.api, storage, adapters, lock, fetcher: pageFetch(fx.api) });
  return { storage, adapters, tab };
}
type Profile = ReturnType<typeof profile>;

/** A mounted Schedule screen in `who`, holding `initial` with the screen's own device actions. */
function mount(t: TestContext, fx: Fixture, who: Profile, initial: LocalSchedule) {
  const storage = createScheduleDraftStorage(who.storage);
  let record: LocalSchedule | null = initial;
  storage.save(initial);
  const access = {
    get: () => record,
    set: (next: LocalSchedule) => {
      record = next;
      assert.equal(storage.save(next), true);
    },
  };
  const controller = createScheduleSyncController(access, fx.appTransport);
  t.after(() => controller.dispose());
  const actions = createScheduleDeviceActions({
    jobId: initial.jobId, storage, transport: fx.appTransport, ...access,
    clear: () => { storage.remove(initial.jobId); record = null; },
    emptyKnown: () => true, volatile: () => false, controller: () => controller, notice: () => {},
  });
  who.adapters.set(actions.adapter.subject, actions.adapter);
  return { ...access, storage, sync: () => syncScheduleOnce({ get: () => record!, set: access.set }, fx.appTransport, { retryScheduled: false }) };
}

async function seed(fx: Fixture, jobId: string) {
  ok(await fx.cli('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Street' }));
  ok(await fx.cli('schedule.start', { jobId, anchorDate: '2027-03-01' }));
  const saved = await fx.appTransport.read(jobId);
  assert.ok(saved);
  return localFromServer(jobId, saved);
}

const rename = (record: LocalSchedule, name: string) => editLocal(record, { kind: 'rename', taskId: 'excavation', name });
const excavation = (document: { tasks: Array<{ taskId: string; name: string }> }) => document.tasks.find((task) => task.taskId === 'excavation')?.name;

function inputFor(read: DraftRead, action: string, requestId: string) {
  const offer = read.actions.find((item) => item.action === action);
  assert.ok(offer, action);
  return { subject: read.subject, version: read.version, action, token: offer.token, requestId };
}

async function listed(call: Call) {
  return ok<Listed>(await call('device_edits.list'));
}

/** A conflicted Schedule draft in a paired profile: the device's rename against a competing saved rename. */
async function conflicted(t: TestContext, fx: Fixture, who: Profile, jobId: string) {
  const held = mount(t, fx, who, rename(await seed(fx, jobId), 'Device excavation'));
  ok(await fx.cli('schedule.task.rename', { jobId, taskId: 'excavation', name: 'Saved excavation', baseRevision: 1, requestId: `${jobId}-compete` }));
  await held.sync();
  return held;
}

test('only the paired profile publishes: the unpaired profile on the same origin edits and saves while CLI and MCP never see its unsent work, and the paired choice settles once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const fx = await fixture(t);
  const paired = profile(fx);
  const ordinary = profile(fx);
  const pairing = await pairTestProfile(fx.api, paired.storage);
  assert.match(pairing.profileId, /^p-[0-9a-f-]{36}$/);
  assert.equal(ordinary.tab(), null, 'an ordinary profile on the loopback origin starts no bridge');
  const tab = paired.tab();
  assert.ok(tab);

  // The unpaired profile: a saved edit, then a further edit it has not sent.
  const own = mount(t, fx, ordinary, rename(await seed(fx, 'SYN-PAIR-ORDINARY'), 'Ordinary saved excavation'));
  await own.sync();
  assert.equal(own.get()?.saveState, 'synced');
  own.set(rename(own.get()!, 'Ordinary unsent excavation'));
  assert.equal(own.get()?.saveState, 'local');
  // It cannot publish by claiming a profile: no grant, a made-up grant, or the paired profile's ID without its grant.
  const scan = { status: 'ready', subjects: [{ subject: 'schedule/SYN-PAIR-ORDINARY', version: 'v1', value: {}, actions: [{ action: 'keep_device_copy', label: 'Keep my copy' }] }] };
  for (const claim of [
    { profileId: 'ordinary-profile', sessionId: 'ordinary-tab', scan },
    { profileId: 'ordinary-profile', sessionId: 'ordinary-tab', grant: 'G'.repeat(43), installationId: pairing.installationId, scan },
    { profileId: pairing.profileId, sessionId: 'ordinary-tab', grant: 'G'.repeat(43), installationId: pairing.installationId, scan },
  ]) {
    const answer = await fx.page('exchange', claim);
    assert.equal(answer.status, 403);
    assert.equal((await answer.json() as { code: string }).code, 'device_not_paired');
  }

  const held = await conflicted(t, fx, paired, 'SYN-PAIR-DESKTOP');
  await tab.tick();
  for (const call of [fx.cli, fx.mcp]) {
    const list = await listed(call);
    assert.equal(list.status, 'ready');
    assert.deepEqual(list.subjects.map(({ subject }) => subject), [`${pairing.profileId}/schedule/SYN-PAIR-DESKTOP`]);
    assert.equal(JSON.stringify(list).includes('SYN-PAIR-ORDINARY'), false, 'no row, subject or value of the unpaired profile');
    const guessed = ok<DraftRead>(await call('device_edits.read', { subject: 'ordinary-profile/schedule/SYN-PAIR-ORDINARY' }));
    assert.deepEqual([guessed.availability, guessed.actions], ['unknown', []]);
  }

  const read = ok<DraftRead>(await fx.mcp('device_edits.read', { subject: `${pairing.profileId}/schedule/SYN-PAIR-DESKTOP` }));
  assert.equal(read.availability, 'fresh');
  const input = inputFor(read, 'keep_device_copy', 'SYN-PAIR-keep');
  refusal(await fx.mcp('device_edits.act', { ...input, version: 'stale-version' }), 'device_state_changed');
  const accepted = ok(await fx.cli('device_edits.act', input));
  assert.deepEqual(ok(await fx.mcp('device_edits.act', input)), accepted, 'an exact replay answers the same receipt');
  refusal(await fx.mcp('device_edits.act', { ...input, action: 'use_saved_copy' }), 'request_id_reused');
  await tab.tick();
  await tab.settled();
  assert.deepEqual(ok(await fx.mcp('device_edits.result', { receiptId: input.requestId })), { requestId: input.requestId, requestedBy, status: 'saved', revision: 3 });
  assert.deepEqual(ok(await fx.cli('device_edits.result', { receiptId: input.requestId })), { requestId: input.requestId, requestedBy, status: 'saved', revision: 3 });
  assert.equal(held.get()?.saveState, 'synced');
  assert.deepEqual((await fx.appTransport.read('SYN-PAIR-DESKTOP'))!.history.map(({ revision }) => revision), [1, 2, 3]);

  // The ordinary profile still saves its own unsent edit, by itself, and stays out of the list.
  await own.sync();
  const ordinarySaved = await fx.appTransport.read('SYN-PAIR-ORDINARY');
  assert.equal(excavation(ordinarySaved!.document), 'Ordinary unsent excavation');
  assert.deepEqual(ordinarySaved!.history.map(({ revision }) => revision), [1, 2, 3]);
  await tab.tick();
  assert.equal(JSON.stringify(await listed(fx.cli)).includes('SYN-PAIR-ORDINARY'), false);
  assert.equal(ordinary.storage.keys().some((key) => key.startsWith('diligent.device-edits.')), false, 'no pairing or bridge key in the ordinary profile');
});

test('a pairing link is minted only by a local program, spent once on the loopback origin, and dies after a minute', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const fx = await fixture(t);
  // A page, on any origin including this one, sends Origin or Sec-Fetch-Site with its POST and cannot mint a link.
  for (const headers of [{ origin: fx.api }, { 'sec-fetch-site': 'same-origin' }, { origin: 'https://projects.example.test' }] as Record<string, string>[]) {
    const answer = await fx.post('/api/device-pairing/handoff', {}, headers);
    assert.equal(answer.status, 403);
    assert.deepEqual(await answer.json(), { error: 'foreign_origin' });
  }
  const handoff = await mintPairingHandoff(fx.api);
  assert.match(handoff, /^[A-Za-z0-9_-]{43}$/);
  // Spent only by a same-origin page on the loopback origin. A refused attempt there does not spend it.
  for (const [origin, site] of [['https://projects.example.test', 'same-origin'], [fx.api, 'cross-site'], ['http://192.0.2.1:5199', 'same-origin']] as const) {
    const answer = await fx.post('/api/device-page/enroll', { handoff }, { origin, 'sec-fetch-site': site });
    assert.equal(answer.status, 403);
  }
  const first = await fx.page('enroll', { handoff });
  assert.equal(first.status, 200);
  const enrolled = await first.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(enrolled).sort(), ['grant', 'installationId', 'pairedAt', 'profileId']);
  for (const again of [handoff, 'not-a-handoff', 'A'.repeat(43)]) {
    const answer = await fx.page('enroll', { handoff: again });
    assert.equal(answer.status, 403);
    assert.equal((await answer.json() as { code: string }).code, 'pairing_handoff_invalid');
  }
  const late = await mintPairingHandoff(fx.api);
  t.mock.timers.tick(60_001);
  assert.equal((await (await fx.page('enroll', { handoff: late })).json() as { code: string }).code, 'pairing_handoff_invalid');
  // Unused links are bounded.
  for (let index = 0; index < 8; index += 1) await mintPairingHandoff(fx.api);
  const busy = await fx.post('/api/device-pairing/handoff', {});
  assert.equal(busy.status, 429);
  assert.equal((await busy.json() as { code: string }).code, 'pairing_busy');
  t.mock.timers.tick(60_001);

  // The grant is kept only as a digest; the mailbox file never holds a grant or a handoff.
  const mailbox = readFileSync(join(fx.directory, 'device-edits.json'), 'utf8');
  assert.equal(mailbox.includes(enrolled.grant as string), false);
  assert.equal(mailbox.includes(handoff), false);

  // The CLI launcher: with --open false it prints the one address; otherwise it opens it and prints no handoff.
  const printed = await fx.run(['pair', '--open', 'false']);
  assert.equal(printed.code, 0);
  const result = (JSON.parse(printed.stdout) as { result: { pairUrl: string } }).result;
  assert.match(result.pairUrl, new RegExp(`^${fx.api.replaceAll('.', '\\.')}/#pair=[A-Za-z0-9_-]{43}$`));
  const opened: string[] = [];
  const launched = await pairBrowser(['--api', fx.api], {}, (url) => opened.push(url));
  assert.equal(launched.code, 0);
  assert.equal(opened.length, 1);
  assert.equal(launched.stdout.includes(opened[0]!.split('#pair=')[1]!), false, 'the opened handoff is not printed');
  assert.equal((await pairBrowser(['--open', 'maybe'], { PROJECTS_API: fx.api })).code, 2);
  assert.equal((await pairBrowser(['--api', 'http://192.0.2.1:5199'], {})).code, 2);
  // MCP has no way to mint a link.
  const tools = (await fx.mcpClient.listTools()).tools.map(({ name }) => name);
  assert.equal(tools.some((name) => /pair(?!ings)|handoff|enroll/.test(name) && name !== 'device_edits_unpair'), false, tools.join(','));

  // The page takes the handoff out of its address before it reads anything else, and lands on Agent access.
  const replaced: string[] = [];
  const history = { state: null, replaceState: (_state: unknown, _title: string, url?: string | URL | null) => void replaced.push(String(url)) };
  assert.equal(takePairingHandoff({ hash: `#pair=${'B'.repeat(43)}`, pathname: '/', search: '' }, history), 'B'.repeat(43));
  assert.equal(takePairingHandoff({ hash: '#pair=short', pathname: '/', search: '' }, history), '');
  assert.equal(takePairingHandoff({ hash: '#/settings', pathname: '/', search: '' }, history), null);
  assert.deepEqual(replaced, ['/#/settings/agents', '/#/settings/agents']);
  const storage = memory();
  assert.equal(await completeDevicePairing('', { origin: fx.api, storage, fetcher: pageFetch(fx.api) }), false);
  assert.equal(await completeDevicePairing('C'.repeat(43), { origin: 'https://projects.example.test', storage, fetcher: pageFetch(fx.api) }), false);
  assert.equal(readDevicePairing(storage), null);

  // A link opened in a tab already on the app only changes the hash: the handoff still leaves the address at once and
  // pairs the profile, and the app's own hash listener, added after, sees only Agent access.
  const tab = Object.assign(new EventTarget(), {
    location: { hash: '#/job/SYN-JOB-1/schedule', pathname: '/', search: '', origin: fx.api },
    history: { state: null, replaceState: (_state: unknown, _title: string, url?: string | URL | null) => { tab.location.hash = new URL(String(url), fx.api).hash; } },
  });
  const links = startPairingLinks(tab, storage, pageFetch(fx.api));
  assert.equal(links.settled(), null, 'an ordinary address takes nothing');
  const seen: string[] = [];
  tab.addEventListener('hashchange', () => seen.push(tab.location.hash));
  tab.location.hash = `#pair=${await mintPairingHandoff(fx.api)}`;
  tab.dispatchEvent(new Event('hashchange'));
  assert.deepEqual(seen, ['#/settings/agents']);
  assert.equal(await links.settled(), true);
  assert.ok(readDevicePairing(storage));
  links.stop();
});

test('a grant works only for its own profile, origin and installation, and a page session cannot be taken over', async (t) => {
  const fx = await fixture(t);
  const first = profile(fx);
  const second = profile(fx);
  const one = await pairTestProfile(fx.api, first.storage);
  const two = await pairTestProfile(fx.api, second.storage);
  assert.notEqual(one.profileId, two.profileId);
  assert.equal(one.installationId, two.installationId);
  const scan = { status: 'ready', subjects: [] };
  const auth = { profileId: one.profileId, sessionId: 'first-tab', grant: one.grant, installationId: one.installationId };
  assert.equal((await fx.page('exchange', { ...auth, scan })).status, 200);
  for (const [body, origin, code] of [
    [{ ...auth, grant: two.grant }, fx.api, 'device_not_paired'],
    [{ ...auth, installationId: 'another-installation' }, fx.api, 'device_not_paired'],
    [auth, 'http://127.0.0.1:1', 'device_not_paired'],
  ] as const) {
    const answer = await fx.page('exchange', { ...body, scan }, origin);
    assert.equal(answer.status, 403, JSON.stringify(body));
    assert.equal((await answer.json() as { code: string }).code, code);
  }
  // The second profile's own grant cannot speak for the first profile's tab session.
  const takeover = await fx.page('exchange', { profileId: two.profileId, sessionId: 'first-tab', grant: two.grant, installationId: two.installationId, scan });
  assert.equal(takeover.status, 409);
  assert.equal((await takeover.json() as { code: string }).code, 'wrong_session');
  // The pairing list names profiles and live sessions, never grants.
  const pairings = ok<{ profiles: Array<Record<string, unknown>> }>(await fx.mcp('device_edits.pairings'));
  assert.deepEqual(pairings.profiles.map(({ profileId, liveSessions }) => [profileId, liveSessions]), [[one.profileId, 1], [two.profileId, 0]]);
  assert.equal(JSON.stringify(pairings).includes(one.grant) || JSON.stringify(pairings).includes(two.grant), false);
});

test('turning a profile off ends its sessions, tokens and mirrors at once, while its drafts keep editing and saving in the browser', async (t) => {
  const fx = await fixture(t);
  const paired = profile(fx);
  const pairing = await pairTestProfile(fx.api, paired.storage);
  const tab = paired.tab();
  const otherTab = paired.tab();
  assert.ok(tab && otherTab);
  const held = await conflicted(t, fx, paired, 'SYN-REVOKE-DESKTOP');
  await tab.tick();
  await otherTab.tick();
  const subject = `${pairing.profileId}/schedule/SYN-REVOKE-DESKTOP`;
  const read = ok<DraftRead>(await fx.cli('device_edits.read', { subject }));
  assert.equal(read.availability, 'fresh');
  const waiting = inputFor(read, 'use_saved_copy', 'SYN-REVOKE-waiting');
  ok(await fx.mcp('device_edits.act', waiting));
  assert.equal(ok<{ profiles: Array<{ liveSessions: number }> }>(await fx.cli('device_edits.pairings')).profiles[0]!.liveSessions, 2);

  const revoked = ok<{ profileId: string; revokedAt: string }>(await fx.cli('device_edits.unpair', { profileId: pairing.profileId }));
  assert.equal(revoked.profileId, pairing.profileId);
  assert.deepEqual(ok(await fx.mcp('device_edits.unpair', { profileId: pairing.profileId })), revoked, 'turning it off again answers the same');
  refusal(await fx.mcp('device_edits.unpair', { profileId: 'p-unknown' }), 'unknown_pairing');

  for (const call of [fx.cli, fx.mcp]) {
    assert.deepEqual((await listed(call)).subjects, [], 'no mirror, fresh or last seen');
    const after = ok<DraftRead>(await call('device_edits.read', { subject }));
    assert.deepEqual([after.availability, after.actions], ['unknown', []]);
    refusal(await call('device_edits.act', inputFor(read, 'keep_device_copy', `SYN-REVOKE-late-${call === fx.cli ? 'cli' : 'mcp'}`)), 'wrong_session');
  }
  const mail = JSON.parse(readFileSync(join(fx.directory, 'device-edits.json'), 'utf8')) as { published: unknown[] };
  assert.deepEqual(mail.published, [], 'the mirror is removed from the mailbox');
  // The earlier grant and every earlier session are refused; the page stops and forgets the grant.
  const auth = { profileId: pairing.profileId, sessionId: 'revoked-tab', grant: pairing.grant, installationId: pairing.installationId };
  const refused = await fx.page('exchange', { ...auth, scan: { status: 'ready', subjects: [] } });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json() as { code: string }).code, 'device_pairing_revoked');
  await tab.tick();
  assert.equal(tab.open, false);
  assert.equal(readDevicePairing(paired.storage), null);
  await otherTab.tick();
  assert.equal(otherTab.open, false);
  assert.equal(paired.tab(), null, 'a new tab of the profile starts no bridge');
  // The choice accepted before the revocation never reached the device.
  assert.equal(ok<{ status: string }>(await fx.cli('device_edits.result', { receiptId: waiting.requestId })).status, 'waiting');
  assert.deepEqual(held.storage.peek('SYN-REVOKE-DESKTOP'), held.get(), 'the conflicted draft stays in the browser unchanged');

  // Ordinary editing and saving continue in the same profile.
  const next = mount(t, fx, paired, rename(await seed(fx, 'SYN-REVOKE-AFTER'), 'Edited after unpairing'));
  await next.sync();
  assert.equal(next.get()?.saveState, 'synced');
  assert.equal(excavation((await fx.appTransport.read('SYN-REVOKE-AFTER'))!.document), 'Edited after unpairing');

  // The page's own Unpair: the local API turns the profile off, then the page forgets its grant.
  const self = profile(fx);
  const own = await pairTestProfile(fx.api, self.storage);
  assert.equal(await unpairDevice({ storage: self.storage, fetcher: pageFetch(fx.api) }), true);
  assert.equal(readDevicePairing(self.storage), null);
  const listedProfiles = ok<{ profiles: Array<{ profileId: string; revokedAt?: string }> }>(await fx.mcp('device_edits.pairings')).profiles;
  assert.ok(listedProfiles.find(({ profileId }) => profileId === own.profileId)?.revokedAt);
});

test('pairing a profile again ends its earlier enrollment, so Turn off leaves nothing of either while another profile keeps its own access', async (t) => {
  // Page sessions stay live for seconds; the clock is held so slow CLI and MCP runs cannot age them.
  t.mock.timers.enable({ apis: ['Date'] });
  const fx = await fixture(t);
  const browser = profile(fx);
  const first = await pairTestProfile(fx.api, browser.storage);
  const firstTab = browser.tab();
  assert.ok(firstTab);
  const held = await conflicted(t, fx, browser, 'SYN-REPAIR-HELD');
  await firstTab.tick();
  const firstSubject = `${first.profileId}/schedule/SYN-REPAIR-HELD`;
  const firstRead = ok<DraftRead>(await fx.cli('device_edits.read', { subject: firstSubject }));
  assert.equal(firstRead.availability, 'fresh');

  // A separately paired profile on the same origin, with its own unsent draft.
  const other = profile(fx);
  const otherPairing = await pairTestProfile(fx.api, other.storage);
  const otherTab = other.tab();
  assert.ok(otherTab);
  await conflicted(t, fx, other, 'SYN-REPAIR-OTHER');
  await otherTab.tick();

  // A predecessor whose grant does not check out ends nothing.
  const forged = await fx.page('enroll', {
    handoff: await mintPairingHandoff(fx.api),
    predecessor: { profileId: first.profileId, grant: 'F'.repeat(43), installationId: first.installationId },
  });
  assert.equal(forged.status, 200);
  const pairings = async () => ok<{ profiles: Array<{ profileId: string; revokedAt?: string }> }>(await fx.mcp('device_edits.pairings')).profiles;
  assert.equal((await pairings()).find(({ profileId }) => profileId === first.profileId)?.revokedAt, undefined);

  // Pairing the same browser again: the page sends the enrollment it holds, and the local API ends it in the same step.
  const second = await pairTestProfile(fx.api, browser.storage);
  assert.notEqual(second.profileId, first.profileId);
  const afterRepair = await pairings();
  assert.ok(afterRepair.find(({ profileId }) => profileId === first.profileId)?.revokedAt, 'the earlier enrollment is turned off');
  assert.equal(afterRepair.find(({ profileId }) => profileId === second.profileId)?.revokedAt, undefined);
  for (const call of [fx.cli, fx.mcp]) {
    assert.equal((await listed(call)).subjects.some(({ subject }) => subject.startsWith(`${first.profileId}/`)), false);
    const gone = ok<DraftRead>(await call('device_edits.read', { subject: firstSubject }));
    assert.deepEqual([gone.availability, gone.actions], ['unknown', []]);
    refusal(await call('device_edits.act', inputFor(firstRead, 'keep_device_copy', `SYN-REPAIR-old-${call === fx.cli ? 'cli' : 'mcp'}`)), 'wrong_session');
  }
  const mailbox = () => JSON.parse(readFileSync(join(fx.directory, 'device-edits.json'), 'utf8')) as { published: Array<{ owner: { profileId: string } }> };
  assert.equal(mailbox().published.some(({ owner }) => owner.profileId === first.profileId), false, 'its mirrors leave the mailbox');
  // A tab still running on the earlier grant stops, and leaves the new pairing in place.
  await firstTab.tick();
  assert.equal(firstTab.open, false);
  assert.equal(readDevicePairing(browser.storage)?.profileId, second.profileId);
  const secondTab = browser.tab();
  assert.ok(secondTab);
  await secondTab.tick();
  const secondSubject = `${second.profileId}/schedule/SYN-REPAIR-HELD`;
  assert.equal(ok<DraftRead>(await fx.cli('device_edits.read', { subject: secondSubject })).availability, 'fresh');

  // Turn off in Settings: nothing from either enrollment of this browser is left to any agent.
  assert.equal(await unpairDevice({ storage: browser.storage, fetcher: pageFetch(fx.api) }), true);
  await otherTab.tick();
  for (const call of [fx.cli, fx.mcp]) {
    const subjects = (await listed(call)).subjects.map(({ subject }) => subject);
    assert.equal(subjects.some((subject) => subject.startsWith(`${first.profileId}/`) || subject.startsWith(`${second.profileId}/`)), false, subjects.join(','));
    for (const subject of [firstSubject, secondSubject]) {
      assert.equal(ok<DraftRead>(await call('device_edits.read', { subject })).availability, 'unknown');
    }
    // The other profile keeps its own access.
    const kept = ok<DraftRead>(await call('device_edits.read', { subject: `${otherPairing.profileId}/schedule/SYN-REPAIR-OTHER` }));
    assert.equal(kept.availability, 'fresh');
    assert.deepEqual(kept.actions.map(({ action }) => action), ['keep_device_copy', 'use_saved_copy']);
  }
  assert.deepEqual([...new Set(mailbox().published.map(({ owner }) => owner.profileId))], [otherPairing.profileId]);
  assert.deepEqual(held.storage.peek('SYN-REPAIR-HELD'), held.get(), 'the draft stays in the browser unchanged');
  const next = mount(t, fx, browser, rename(await seed(fx, 'SYN-REPAIR-AFTER'), 'Edited after turning off'));
  await next.sync();
  assert.equal(next.get()?.saveState, 'synced');
});

test('mirrors and requests recorded before pairing existed are never shown, chosen or handed to a page', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const now = Date.now();
  const legacyOwner = { profileId: 'legacy-profile', sessionId: 'legacy-session' };
  const fx = await fixture(t, (directory) => writeFileSync(join(directory, 'device-edits.json'), JSON.stringify({
    published: [{
      subject: 'schedule/SYN-LEGACY', version: 'v1', value: { saveState: 'conflict' }, observedAt: now, owner: legacyOwner,
      actions: [{ action: 'keep_device_copy', label: 'Keep my copy', token: 'legacy-session.synthetic-token' }],
    }],
    receipts: [{
      command: { requestId: 'SYN-LEGACY-request', subject: 'legacy-profile/schedule/SYN-LEGACY', version: 'v1', action: 'keep_device_copy', token: 'legacy-session.synthetic-token', expiresAt: now + 10_000 },
      owner: legacyOwner, actor: { kind: 'agent', label },
    }],
  })));
  for (const call of [fx.cli, fx.mcp]) {
    assert.deepEqual((await listed(call)).subjects, []);
    const read = ok<DraftRead>(await call('device_edits.read', { subject: 'legacy-profile/schedule/SYN-LEGACY' }));
    assert.deepEqual([read.availability, read.actions], ['unknown', []]);
    refusal(await call('device_edits.act', {
      subject: 'legacy-profile/schedule/SYN-LEGACY', version: 'v1', action: 'keep_device_copy', token: 'legacy-session.synthetic-token', requestId: `SYN-LEGACY-new-${call === fx.cli ? 'cli' : 'mcp'}`,
    }), 'wrong_session');
  }
  // The earlier page, with no grant, is refused; its earlier request reads as before and is never handed out.
  const legacyPage = await fx.page('exchange', { ...legacyOwner, scan: { status: 'ready', subjects: [] } });
  assert.equal(legacyPage.status, 403);
  assert.equal(ok<{ status: string }>(await fx.cli('device_edits.result', { receiptId: 'SYN-LEGACY-request' })).status, 'waiting');
  const paired = profile(fx);
  const pairing = await pairTestProfile(fx.api, paired.storage);
  const answer = await fx.page('exchange', { profileId: pairing.profileId, sessionId: 'new-tab', grant: pairing.grant, installationId: pairing.installationId, scan: { status: 'ready', subjects: [] } });
  assert.deepEqual(await answer.json(), { command: null });
  const mail = JSON.parse(readFileSync(join(fx.directory, 'device-edits.json'), 'utf8')) as { published: unknown[]; receipts: unknown[] };
  assert.deepEqual(mail.published, [], 'the earlier mirror is dropped with the next write');
  assert.equal(mail.receipts.length, 1, 'the earlier receipt is kept for its reader');
  t.mock.timers.tick(10_000);
  assert.equal(ok<{ status: string }>(await fx.mcp('device_edits.result', { receiptId: 'SYN-LEGACY-request' })).status, 'expired');
});
