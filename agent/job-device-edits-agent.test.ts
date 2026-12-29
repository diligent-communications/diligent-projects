import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { type OperationAnswer, runOperation } from '../server/operations.ts';
import { setQuantity } from '../src/estimate/model.ts';
import { createMemoryStore } from '../src/jobs/memory-store.ts';
import { recordAfterTabBroadcast } from '../src/jobs/reconcile.ts';
import { withLocalSnapshot, type JobSnapshot, type LocalRecord } from '../src/jobs/revision.ts';
import { flushJob, loadApiJob, persistRecord, resetSyncForTests, sha256Bytes, useJobStorage } from '../src/jobs/sync.ts';
import { createDeviceBridgeClient, type DeviceAdapter } from '../src/offline/device-edits-bridge.ts';
import { pairTestProfile } from '../src/offline/device-pairing-fixture.ts';
import { createJobDeviceActions, storedJobAdapter, typedText, type JobWorkspace, type TypedRevertTarget } from '../src/offline/job-device-edits.ts';
import { noPendingEstimateEdits, pendingQuantityMessage, type PendingEstimateEdits } from '../src/estimate/quantity-input.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const actor = { kind: 'agent', label: 'Synthetic Job agent' } as const;
const fakeTime = Date.parse('2026-12-03T12:00:00Z');

type Call = (operation: string, input?: Record<string, unknown>) => Promise<OperationAnswer>;
type Mirror = {
  subject: string;
  version: string;
  availability: 'fresh' | 'last_seen' | 'unknown';
  actions: Array<{ action: string; label: string; token: string }>;
  value: {
    source: 'live' | 'stored';
    tab?: string;
    jobId: string;
    saveState: string;
    status: string;
    baseRevision: number | null;
    durable?: boolean;
    storedCopy?: { localRevision: number; baseRevision: number | null } | null;
    createAttempts: number;
    syncError: string | null;
    refusal: { code: string; message: string } | null;
    device: JobSnapshot;
    documents: Array<{ id: string; sha256: string; upload: string; bytesHere: boolean }>;
    comparison: { kind: 'tab' | 'api'; revision: number | null; other: JobSnapshot; differences: string[] } | null;
    typedText?: unknown[];
    reverts?: Array<TypedRevertTarget & { action: string }>;
  };
};
type Receipt = { status: string; revision?: number; appliedOnDevice?: boolean; cause?: { code: string; message: string } };

function ok<T = Record<string, unknown>>(answer: OperationAnswer) {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
}

function refused(answer: OperationAnswer, code: string) {
  if (answer.ok) assert.fail(`${answer.operation} unexpectedly succeeded`);
  assert.equal(answer.error.code, code, answer.error.message);
  return answer.error.message;
}

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: fakeTime });
  const directory = mkdtempSync(join(tmpdir(), 'projects-job-device-'));
  const jobs = createJobStore(directory);
  const server = createServer((req, res) => {
    void handleApi(jobs, req, res).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error) }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;

  // The page's job sync uses relative URLs. It reaches this API, and the test can cut it or lose one answer.
  const realFetch = globalThis.fetch;
  let cut = false;
  let loseCreateAnswer = false;
  let loseDraftAnswer = false;
  let beforeDraft: (() => Promise<void>) | null = null;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (typeof url !== 'string' || !url.startsWith('/')) return realFetch(url, init);
    if (cut) throw new TypeError('fetch failed');
    const draft = init?.method === 'POST' && url.endsWith('/draft');
    if (draft && beforeDraft) {
      const run = beforeDraft;
      beforeDraft = null;
      await run();
    }
    const response = await realFetch(`${api}${url}`, init);
    if (draft && loseDraftAnswer) {
      loseDraftAnswer = false;
      throw new TypeError('The save answer was lost');
    }
    if (loseCreateAnswer && init?.method === 'POST' && url === '/api/jobs') {
      loseCreateAnswer = false;
      throw new TypeError('The create answer was lost');
    }
    return response;
  }) as typeof fetch;
  const memory = createMemoryStore();
  resetSyncForTests();
  useJobStorage(memory.store);

  const mcpClient = new Client({ name: 'synthetic-job-device-agent', version: '0.0.0' });
  t.after(async () => {
    globalThis.fetch = realFetch;
    resetSyncForTests();
    await mcpClient.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  await mcpClient.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api, '--actor-label', actor.label],
  }));
  const cli: Call = (operation, input = {}) => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', operation, '--input', JSON.stringify(input)], {
      cwd: root, env: { ...process.env, PROJECTS_API: api, PROJECTS_ACTOR_LABEL: actor.label }, timeout: 30_000,
    }, (error, stdout) => {
      try {
        const answer = JSON.parse(stdout) as OperationAnswer;
        assert.equal(error?.code ?? 0, answer.ok ? 0 : 1);
        resolve(answer);
      } catch (failure) {
        reject(failure);
      }
    });
  });
  const mcp: Call = async (operation, input = {}) => {
    const reply = await mcpClient.callTool({ name: operation.replaceAll('.', '_'), arguments: input });
    const answer = reply.structuredContent as OperationAnswer;
    assert.equal(reply.isError === true, !answer.ok);
    return answer;
  };
  const seed = (operation: string, input: Record<string, unknown>) => ok(runOperation(jobs, operation, input, actor, () => new Date().toISOString()));
  const revision = (jobId: string) => jobs.readJob(jobId)!.revision;
  const appSaves = (jobId: string) => jobs.readJob(jobId)!.history.filter(({ operation }) => operation === 'app.sync_snapshot').map((entry) => entry.revision);

  // One browser profile: tabs share its local storage (the profile ID) and its job store, each with its own page session.
  const values = new Map<string, string>();
  const backing = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const pendingLocks = new Map<string, Promise<unknown>>();
  const lock = <T>(subject: string, run: () => Promise<T>) => {
    const work = (pendingLocks.get(subject) ?? Promise.resolve()).then(run);
    pendingLocks.set(subject, work.catch(() => {}));
    return work;
  };
  // The desktop profile is paired the way the projects CLI and a pairing link pair it.
  await pairTestProfile(api, backing);
  const bridge = (adapters: Map<string, DeviceAdapter>, origin = api) => createDeviceBridgeClient({
    origin, storage: backing, adapters, lock,
    fetcher: (url, init) => realFetch(`${api}${url}`, { ...init, headers: { ...init?.headers, origin, 'sec-fetch-site': 'same-origin' } }),
  });

  /** A tab of the desktop app: its open jobs as JobApp holds them, with the same commit as the screen. */
  function tab(name: string) {
    const writerId = `tab-${name}`;
    const adapters = new Map<string, DeviceAdapter>();
    const page = bridge(adapters);
    assert.ok(page);
    const records = new Map<string, LocalRecord | null>();
    let screenOpen = true;
    const errors: string[] = [];
    function workspace(jobId: string): JobWorkspace {
      let checking = false;
      const get = () => records.get(jobId) ?? null;
      const set = (record: LocalRecord) => void records.set(jobId, record);
      return {
        jobId, writerId, get, set,
        update: (recipe) => {
          const next = recipe(get());
          if (next) set(next);
        },
        async commit(next, purpose) {
          const stamped = { ...next, writerId };
          set(stamped);
          const saved = await persistRecord(stamped, purpose);
          const visible = saved.browserSaveError ? { ...stamped, stored: false, browserSaveError: true } : saved;
          set(visible);
          return visible;
        },
        load: (id) => memory.store.loadRecord(id),
        broadcast: () => {},
        checking: () => checking,
        setChecking: (value) => { checking = value; },
        setError: (text) => { if (text) errors.push(text); },
      };
    }
    const spaces = new Map<string, JobWorkspace>();
    const choices = new Map<string, ReturnType<typeof createJobDeviceActions>>();
    // The Estimate screen's typed text per job, and the Revert links it shows for that text, as EstimateScreen mounts them.
    const pending = new Map<string, PendingEstimateEdits>();
    const links = new Map<string, () => void>();
    // The screen's refused Manual cost messages, by job and line, each with its showing.
    const refusals = new Map<string, { message: string; shown: number }>();
    let showings = 0;
    // While set, a link answers for its text but its drop waits here, as a queued React update waits for its render.
    let queuedDrops: Array<() => void> | null = null;
    const typedOf = (jobId: string) => pending.get(jobId) ?? noPendingEstimateEdits;
    function drop(jobId: string, field: TypedRevertTarget['field'], lineId: string) {
      const current = typedOf(jobId);
      const key = field === 'quantity' ? 'quantityFields' : 'manualCostFields';
      const { [lineId]: _dropped, ...rest } = current[key] as Record<string, unknown>;
      pending.set(jobId, { ...current, [key]: rest });
      links.get(`${jobId}/${field}/${lineId}`)?.();
      links.delete(`${jobId}/${field}/${lineId}`);
    }
    function textOf(jobId: string, field: TypedRevertTarget['field'], lineId: string) {
      const current = typedOf(jobId);
      return (field === 'quantity' ? current.quantityFields[lineId] : current.manualCostFields[lineId])?.text;
    }
    return {
      writerId, page, errors,
      subject: (jobId: string) => `job.${writerId}/${jobId}`,
      record: (jobId: string) => records.get(jobId) ?? null,
      showScreen: (value: boolean) => { screenOpen = value; },
      /** Open a job as the Job page does: this browser's stored copy, else the API's copy. */
      async open(jobId: string, record?: LocalRecord) {
        const loaded = record ?? await memory.store.loadRecord(jobId) ?? await loadApiJob(jobId, writerId);
        assert.ok(loaded && typeof loaded === 'object');
        records.set(jobId, { ...loaded, writerId });
        const space = workspace(jobId);
        spaces.set(jobId, space);
        const actions = createJobDeviceActions({ workspace: space, screenOpen: () => screenOpen, pending: () => typedOf(jobId), lock });
        choices.set(jobId, actions);
        adapters.set(actions.adapter.subject, actions.adapter);
        return space;
      },
      /**
       * Text typed into a Quantity or Manual cost cell and not applied. With a message, the cell's row shows it with its
       * Revert link, which (like the screen's) drops the text only while the cell still holds the text it was offered for.
       */
      type(jobId: string, target: TypedRevertTarget | (Omit<TypedRevertTarget, 'message'> & { message: null })) {
        const current = typedOf(jobId);
        const { field, lineId, text, applied } = target;
        pending.set(jobId, field === 'quantity'
          ? { ...current, quantityFields: { ...current.quantityFields, [lineId]: { text, error: target.message ?? '', quantity: 0, committed: 0 } } }
          : { ...current, manualCostFields: { ...current.manualCostFields, [lineId]: { text, baseline: applied as number | null } } });
        const key = `${jobId}/${field}/${lineId}`;
        links.get(key)?.();
        links.delete(key);
        if (target.message === null) return;
        const { message } = target;
        links.set(key, choices.get(jobId)!.registerRevert({
          field, lineId, text, applied, message,
          revert: (expected) => {
            if (textOf(jobId, field, lineId) !== expected) return false;
            const run = () => { if (textOf(jobId, field, lineId) === expected) drop(jobId, field, lineId); };
            if (queuedDrops) queuedDrops.push(run);
            else run();
            return true;
          },
        }));
      },
      typed: (jobId: string) => typedText(typedOf(jobId)),
      /**
       * A refused Manual cost action's message on a line with no unapplied text, with the Revert link the row shows for
       * it. Each call is a new showing; the agent's Revert removes only the showing it was read for.
       */
      refuse(jobId: string, lineId: string, message: string, applied: number | null, text: string) {
        const key = `${jobId}/manual_cost_refusal/${lineId}`;
        links.get(key)?.();
        const shown = ++showings;
        refusals.set(key, { message, shown });
        links.set(key, choices.get(jobId)!.registerRevert({
          field: 'manual_cost_refusal', lineId, text, applied, message, shown,
          revert: (expected) => {
            if (refusals.get(key)?.message !== expected || refusals.get(key)?.shown !== shown) return false;
            refusals.delete(key);
            links.get(key)?.();
            links.delete(key);
            return true;
          },
          rendered: () => refusals.get(key),
        }));
      },
      /** The person's own Revert under the refused line. */
      dismiss(jobId: string, lineId: string) {
        const key = `${jobId}/manual_cost_refusal/${lineId}`;
        refusals.delete(key);
        links.get(key)?.();
        links.delete(key);
      },
      refusal: (jobId: string, lineId: string) => refusals.get(`${jobId}/manual_cost_refusal/${lineId}`),
      /** Hold each answered link's drop unrendered until `renderDrops`, as a page that has not rendered yet. */
      holdDrops() { queuedDrops = []; },
      heldDrops: () => queuedDrops?.length ?? 0,
      renderDrops() {
        const held = queuedDrops ?? [];
        queuedDrops = null;
        for (const run of held) run();
      },
      /** The Estimate screen unmounts its Revert links, as when the tab leaves the Estimate screen. */
      hideLinks() {
        for (const unregister of links.values()) unregister();
        links.clear();
      },
      /** A job in this browser's storage that this tab does not hold open. */
      shelve(jobId: string) {
        const adapter = storedJobAdapter(jobId, (id) => memory.store.loadRecord(id));
        adapters.set(adapter.subject, adapter);
      },
      /** A person's edit on this tab, committed as the screen commits it. */
      edit(jobId: string, change: Partial<JobSnapshot>) {
        const space = spaces.get(jobId)!;
        const current = space.get()!;
        return space.commit(withLocalSnapshot(current, { ...current.snapshot, ...change }), 'edit');
      },
      /** Another tab's broadcast reaches this one: the comparison shows that tab's newest copy. */
      async hear(jobId: string) {
        const stored = await memory.store.loadRecord(jobId);
        assert.ok(stored);
        records.set(jobId, recordAfterTabBroadcast(records.get(jobId)!, stored, false));
      },
      /** The screen's own flush after a change. */
      async flush(jobId: string) {
        const flushed = await flushJob(jobId);
        if (flushed) records.set(jobId, { ...flushed, writerId });
        return flushed;
      },
      async settle() {
        await page.tick();
        await page.settled();
        await page.tick();
      },
    };
  }

  const read = async (call: Call, subject: string) => {
    const list = ok<{ status: string; subjects: Array<{ subject: string }> }>(await call('device_edits.list'));
    const found = list.subjects.find((item) => item.subject.endsWith(`/${subject}`));
    assert.ok(found, `${subject} in ${JSON.stringify(list.subjects.map((item) => item.subject))}`);
    return ok<Mirror>(await call('device_edits.read', { subject: found.subject }));
  };
  let serial = 0;
  const request = (mirror: Mirror, action: string, requestId = `job-choice-${++serial}`) => {
    const offer = mirror.actions.find((item) => item.action === action);
    assert.ok(offer, `${action} in ${JSON.stringify(mirror.actions)}`);
    return { subject: mirror.subject, version: mirror.version, action: offer.action, token: offer.token, requestId };
  };
  const result = async (call: Call, receiptId: string) => ok<Receipt>(await call('device_edits.result', { receiptId }));
  const act = async (call: Call, mirror: Mirror, action: string, settle: () => Promise<void>) => {
    const input = request(mirror, action);
    ok(await call('device_edits.act', input));
    await settle();
    return result(call, input.requestId);
  };

  return {
    api, cli, mcp, seed, revision, appSaves, memory, tab, bridge, read, request, result, act, values,
    /** Run once while the next save is on its way: after anything the page read, before the API compares it. */
    beforeDraft: (run: () => Promise<void>) => { beforeDraft = run; },
    /** The next save reaches the API, but its answer does not come back. */
    loseDraftAnswer: () => { loseDraftAnswer = true; },
    cut: (value: boolean) => { cut = value; },
    loseCreateAnswer: () => { loseCreateAnswer = true; },
  };
}

const details = { customerName: 'Sample Customer', customerPhone: '555-0100', siteLabel: '100 Synthetic Street' };

test('fresh CLI and MCP reads hide a stored unreachable marker on a legacy synced Job before any save', async (t) => {
  const fx = await fixture(t);
  const jobId = 'synthetic-legacy-synced';
  fx.seed('job.create', { jobId, ...details });
  const tab = fx.tab('legacy');
  const legacy: LocalRecord = {
    snapshot: { jobId, ...details, templateId: 'rough-bid-starter', draft: null, documents: [] },
    baseRevision: 1, pending: null, conflict: null, tabNotice: null, saveState: 'synced', syncError: 'unreachable',
    documentSync: {}, documentLocal: {}, pinnedPreview: null, localRevision: 1, stored: true, browserSaveError: false,
    writerId: tab.writerId,
  };
  fx.memory.records.set(jobId, legacy);
  const saveRecord = t.mock.method(fx.memory.store, 'saveRecord');
  tab.shelve(jobId);
  await tab.settle();

  const cli = await fx.read(fx.cli, `job/${jobId}`);
  const mcp = await fx.read(fx.mcp, `job/${jobId}`);
  for (const read of [cli, mcp]) {
    assert.equal(read.availability, 'fresh');
    assert.deepEqual([read.value.source, read.value.saveState, read.value.baseRevision], ['stored', 'synced', 1]);
    assert.equal(read.value.status, 'Synced to the local API, revision 1.');
    assert.equal(read.value.syncError, null);
    assert.equal(read.value.refusal, null);
    assert.deepEqual(read.actions, []);
  }
  assert.equal(saveRecord.mock.callCount(), 0);
  assert.deepEqual(await fx.memory.store.loadRecord(jobId), legacy);
  assert.equal(fx.revision(jobId), 1);
});

test('a job only this browser has, with a file waiting to upload, survives a lost create answer and Retry sends it with its original hash', async (t) => {
  const fx = await fixture(t);
  const jobId = 'synthetic-local-job';
  const a = fx.tab('a');
  const b = fx.tab('b');
  const space = await a.open(jobId, {
    snapshot: { jobId, ...details, templateId: 'rough-bid-starter', draft: null, documents: [] },
    baseRevision: null, pending: null, conflict: null, tabNotice: null, saveState: 'local',
    documentSync: {}, documentLocal: {}, pinnedPreview: null, localRevision: 0, stored: false, browserSaveError: false,
  });
  await space.commit(space.get()!, 'edit');
  const bytes = new TextEncoder().encode('synthetic plan bytes for a job not sent yet').buffer;
  const document = { id: 'doc-synthetic-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: bytes.byteLength, sha256: await sha256Bytes(bytes) };
  await fx.memory.store.saveFile(jobId, document.id, bytes);
  const attached = withLocalSnapshot(space.get()!, { ...space.get()!.snapshot, documents: [document] });
  attached.documentSync = { [document.id]: 'browser' };
  attached.documentLocal = { [document.id]: true };
  await space.commit(attached, 'edit');
  fx.cut(true);
  assert.equal((await a.flush(jobId))?.saveState, 'offline');
  fx.cut(false);
  b.shelve(jobId);
  await a.settle();
  await b.settle();

  const local = await fx.read(fx.mcp, a.subject(jobId));
  assert.equal(local.availability, 'fresh');
  assert.equal(local.value.source, 'live');
  assert.equal(local.value.baseRevision, null);
  assert.equal(local.value.status, 'Saved in this browser. The local API is unreachable.');
  assert.equal(local.value.syncError, 'unreachable');
  assert.deepEqual(local.value.documents.map(({ id, upload, bytesHere, sha256 }) => ({ id, upload, bytesHere, sha256 })),
    [{ id: document.id, upload: 'waiting', bytesHere: true, sha256: document.sha256 }]);
  assert.deepEqual(local.actions.map(({ action, label }) => [action, label]), [['retry', 'Try the local API again']]);
  assert.equal(JSON.stringify(local).includes(Buffer.from(bytes).toString('base64')), false, 'file bytes are never published');
  const stored = await fx.read(fx.cli, `job/${jobId}`);
  assert.deepEqual([stored.value.source, stored.value.baseRevision, stored.actions], ['stored', null, []]);
  assert.equal(stored.value.syncError, 'unreachable');
  const saved = ok<{ jobs: Array<{ jobId: string }> }>(await fx.cli('job.list'));
  assert.equal(saved.jobs.some((job) => job.jobId === jobId), false, 'the API has not seen this job');

  // The create reaches the API, but its answer is lost on the way back.
  fx.loseCreateAnswer();
  const lost = await fx.act(fx.mcp, local, 'retry', a.settle);
  assert.equal(lost.status, 'refused');
  assert.equal(lost.cause?.code, 'api_unreachable');
  assert.equal(fx.revision(jobId), 1);
  const unknown = await fx.read(fx.mcp, a.subject(jobId));
  assert.deepEqual([unknown.value.baseRevision, unknown.value.createAttempts], [null, 1]);

  const firstSave: { record?: LocalRecord | null } = {};
  fx.beforeDraft(async () => { firstSave.record = await fx.memory.store.loadRecord(jobId); });
  const retried = await fx.act(fx.cli, unknown, 'retry', a.settle);
  assert.deepEqual([retried.status, retried.revision], ['saved', 2]);
  assert.equal(fx.revision(jobId), 2, 'the lost create was recognized, not made again');
  const job = ok<{ revision: number; snapshot: JobSnapshot }>(await fx.mcp('job.read', { jobId }));
  assert.equal(job.revision, retried.revision);
  assert.deepEqual(job.snapshot.documents, [document]);
  const read = ok<{ document: { sha256: string }; sha256Verified: boolean; bytesBase64: string }>(await fx.cli('document.read', { jobId, documentId: document.id }));
  assert.deepEqual([read.document.sha256, read.sha256Verified], [document.sha256, true]);
  assert.equal(read.bytesBase64, Buffer.from(bytes).toString('base64'));
  const after = await fx.read(fx.mcp, a.subject(jobId));
  assert.deepEqual([after.value.saveState, after.value.baseRevision, after.value.documents[0]?.upload, after.actions], ['synced', 2, 'uploaded', []]);
  assert.deepEqual([after.value.syncError, (await fx.read(fx.cli, a.subject(jobId))).value.syncError], [null, null]);
  const settled = await fx.memory.store.loadRecord(jobId);
  assert.ok(settled);
  assert.deepEqual([settled.syncError, settled.syncRefusal], [undefined, undefined]);
  assert.ok(firstSave.record?.pending?.submitted);
  assert.deepEqual([firstSave.record.baseRevision, firstSave.record.syncError, firstSave.record.syncRefusal], [1, undefined, undefined]);
});

test('two tabs: only the tab showing the comparison offers it, Keep this tab saves once through the CLI, and Use the other tab works through MCP', async (t) => {
  const fx = await fixture(t);
  const a = fx.tab('a');
  const b = fx.tab('b');
  const competing = async (jobId: string) => {
    fx.seed('job.create', { jobId, ...details });
    await a.open(jobId);
    await b.open(jobId);
    await b.edit(jobId, { customerPhone: '555-0199' });
    const kept = await a.edit(jobId, { siteLabel: '200 Sample Avenue' });
    assert.ok(kept.tabNotice, 'the later tab meets the other tab\'s save');
    await a.settle();
    await b.settle();
  };

  const keepId = 'synthetic-two-tabs';
  await competing(keepId);
  const other = await fx.read(fx.mcp, b.subject(keepId));
  assert.deepEqual(other.actions, [], 'the tab that saved has nothing to choose');
  const shown = await fx.read(fx.mcp, a.subject(keepId));
  assert.equal(shown.value.comparison?.kind, 'tab');
  assert.deepEqual(shown.value.comparison?.differences, [
    'Phone: this tab has "555-0100", the other copy has "555-0199".',
    'Site: this tab has "200 Sample Avenue", the other copy has "100 Synthetic Street".',
  ]);
  assert.deepEqual(shown.actions.map(({ action, label }) => [action, label]),
    [['keep_this_tab', "Keep this tab's copy"], ['use_other_tab', 'Use the other tab']]);

  // A's token never settles B's subject.
  refused(await fx.cli('device_edits.act', { ...fx.request(shown, 'keep_this_tab'), subject: other.subject }), 'wrong_session');

  // B saves again: the version A's choice named is gone.
  await b.edit(keepId, { customerPhone: '555-0177' });
  await a.settle();
  refused(await fx.cli('device_edits.act', fx.request(shown, 'keep_this_tab')), 'device_state_changed');

  // B moves between the accepted choice and the page claiming it: the page refuses it and keeps both copies.
  await a.hear(keepId);
  await a.settle();
  const fresh = await fx.read(fx.cli, a.subject(keepId));
  const raced = fx.request(fresh, 'keep_this_tab');
  ok(await fx.cli('device_edits.act', raced));
  await b.edit(keepId, { customerPhone: '555-0155' });
  await a.settle();
  const racedResult = await fx.result(fx.mcp, raced.requestId);
  assert.deepEqual([racedResult.status, racedResult.cause?.code], ['refused', 'device_state_changed']);
  assert.equal(a.record(keepId)?.snapshot.siteLabel, '200 Sample Avenue');
  assert.equal(fx.revision(keepId), 1);

  await a.hear(keepId);
  await a.settle();
  const current = await fx.read(fx.cli, a.subject(keepId));
  const keep = fx.request(current, 'keep_this_tab');
  const accepted = ok(await fx.cli('device_edits.act', keep));
  // The same request from the other client is the same receipt; a second agent's choice is refused while it runs.
  assert.deepEqual(ok(await fx.mcp('device_edits.act', keep)), accepted);
  refused(await fx.mcp('device_edits.act', { ...keep, requestId: 'second-agent' }), 'action_unavailable');
  await a.settle();
  const saved = await fx.result(fx.cli, keep.requestId);
  assert.deepEqual([saved.status, saved.revision], ['saved', 2]);
  assert.equal(fx.revision(keepId), 2, 'one revision for the confirmed save');
  const job = ok<{ snapshot: JobSnapshot }>(await fx.mcp('job.read', { jobId: keepId }));
  assert.deepEqual([job.snapshot.siteLabel, job.snapshot.customerPhone], ['200 Sample Avenue', '555-0100']);
  assert.deepEqual((await fx.read(fx.mcp, a.subject(keepId))).actions, []);

  const useId = 'synthetic-two-tabs-other';
  await competing(useId);
  const used = await fx.act(fx.mcp, await fx.read(fx.cli, a.subject(useId)), 'use_other_tab', a.settle);
  assert.equal(used.status, 'applied_on_device');
  assert.deepEqual([a.record(useId)?.snapshot.siteLabel, a.record(useId)?.snapshot.customerPhone, a.record(useId)?.tabNotice],
    [details.siteLabel, '555-0199', null]);
  assert.equal(fx.revision(useId), 1, 'using the other tab saves nothing by itself');
  await b.flush(useId);
  const after = ok<{ snapshot: JobSnapshot }>(await fx.cli('job.read', { jobId: useId }));
  assert.deepEqual([fx.revision(useId), after.snapshot.customerPhone], [2, '555-0199']);
});

test('an API comparison: a newer API revision is compared again, Keep this browser keeps the estimate, plans and file, and Use the API copy adopts it', async (t) => {
  const fx = await fixture(t);
  const a = fx.tab('a');
  const planBytes = Buffer.from('synthetic plan sheet');
  const estimated = (jobId: string) => {
    fx.seed('job.create', { jobId, ...details });
    fx.seed('estimate.start', { jobId, baseRevision: 1, requestId: `${jobId}-start` });
    fx.seed('estimate.set_manual_cost', { jobId, baseRevision: 2, requestId: `${jobId}-cost`, lineId: 'carpet', manualCostCents: 200_500 });
    fx.seed('document.attach', { jobId, baseRevision: 3, requestId: `${jobId}-plan`, documentId: 'doc-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', bytesBase64: planBytes.toString('base64') });
    fx.seed('proposal.set_plans', { jobId, baseRevision: 4, requestId: `${jobId}-plans`, plans: { documentIds: ['doc-plan'] } });
    return fx.revision(jobId);
  };
  const compared = async (jobId: string) => {
    const base = estimated(jobId);
    await a.open(jobId);
    await a.edit(jobId, { customerPhone: '555-0142' });
    ok(await fx.cli('job.update_details', { jobId, baseRevision: base, requestId: `${jobId}-elsewhere`, siteLabel: '300 Example Road' }));
    const flushed = await a.flush(jobId);
    assert.equal(flushed?.saveState, 'conflict');
    await a.settle();
    return base + 1;
  };
  const moveApi = async (jobId: string, siteLabel: string) => {
    ok(await fx.mcp('job.update_details', { jobId, baseRevision: fx.revision(jobId), requestId: `${jobId}-${siteLabel.length}`, siteLabel }));
  };

  const keepId = 'synthetic-api-keep';
  const apiRevision = await compared(keepId);
  const shown = await fx.read(fx.mcp, a.subject(keepId));
  assert.deepEqual([shown.value.comparison?.kind, shown.value.comparison?.revision], ['api', apiRevision]);
  assert.deepEqual(shown.value.comparison?.differences, [
    'Phone: this tab has "555-0142", the other copy has "555-0100".',
    'Site: this tab has "100 Synthetic Street", the other copy has "300 Example Road".',
  ]);
  assert.deepEqual(shown.actions.map(({ action, label }) => [action, label]),
    [['keep_browser_copy', "Keep this browser's copy"], ['use_api_copy', 'Use the API copy']]);

  // The API moves after the read: the kept copy is not written over it, and the next comparison names the new revision.
  await moveApi(keepId, '400 Example Road');
  const stale = await fx.act(fx.mcp, shown, 'keep_browser_copy', a.settle);
  assert.deepEqual([stale.status, stale.cause?.code], ['refused', 'device_state_changed']);
  assert.equal(fx.revision(keepId), apiRevision + 1);
  const again = await fx.read(fx.cli, a.subject(keepId));
  assert.equal(again.value.comparison?.revision, apiRevision + 1);

  const kept = await fx.act(fx.mcp, again, 'keep_browser_copy', a.settle);
  assert.deepEqual([kept.status, kept.revision], ['saved', apiRevision + 2]);
  const job = ok<{ snapshot: JobSnapshot }>(await fx.cli('job.read', { jobId: keepId }));
  assert.equal(job.snapshot.customerPhone, '555-0142');
  assert.equal(job.snapshot.draft?.lines.find((line) => line.lineId === 'carpet')?.manualCostCents, 200_500, 'the previous amount is kept to the cent');
  assert.deepEqual(job.snapshot.draft?.proposal?.planDocumentIds, ['doc-plan'], 'the plan link is kept');
  const plan = ok<{ document: { sha256: string }; bytesBase64: string }>(await fx.mcp('document.read', { jobId: keepId, documentId: 'doc-plan' }));
  assert.equal(plan.bytesBase64, planBytes.toString('base64'));
  assert.equal(plan.document.sha256, await sha256Bytes(planBytes.buffer.slice(planBytes.byteOffset, planBytes.byteOffset + planBytes.byteLength)));

  const useId = 'synthetic-api-use';
  const useRevision = await compared(useId);
  const before = await fx.read(fx.cli, a.subject(useId));
  await moveApi(useId, '500 Example Road');
  const moved = await fx.act(fx.cli, before, 'use_api_copy', a.settle);
  assert.deepEqual([moved.status, moved.cause?.code], ['refused', 'device_state_changed']);
  assert.equal(a.record(useId)?.snapshot.customerPhone, '555-0142', 'nothing was replaced');
  const refreshed = await fx.read(fx.mcp, a.subject(useId));
  assert.equal(refreshed.value.comparison?.revision, useRevision + 1);
  const adopted = await fx.act(fx.cli, refreshed, 'use_api_copy', a.settle);
  assert.equal(adopted.status, 'applied_on_device');
  const record = a.record(useId)!;
  assert.deepEqual([record.saveState, record.baseRevision, record.snapshot.siteLabel, record.snapshot.customerPhone, record.conflict],
    ['synced', useRevision + 1, '500 Example Road', '555-0100', null]);
  assert.equal(fx.revision(useId), useRevision + 1, 'using the API copy writes no revision');
  assert.deepEqual((await fx.read(fx.mcp, a.subject(useId))).actions, []);
});

/** A job whose estimate this tab changed while another writer saved first: the tab shows the API comparison. */
async function estimateComparison(fx: Awaited<ReturnType<typeof fixture>>, a: ReturnType<Awaited<ReturnType<typeof fixture>>['tab']>, jobId: string) {
  fx.seed('job.create', { jobId, ...details });
  fx.seed('estimate.start', { jobId, baseRevision: 1, requestId: `${jobId}-start` });
  await a.open(jobId);
  await a.edit(jobId, { draft: setQuantity(a.record(jobId)!.snapshot.draft!, 'exterior-doors', 7) });
  ok(await fx.cli('job.update_details', { jobId, baseRevision: 2, requestId: `${jobId}-elsewhere`, customerPhone: '555-0199' }));
  assert.equal((await a.flush(jobId))?.saveState, 'conflict');
  await a.settle();
}

/** What a refused or unanswered choice must leave as it found it. */
const beforeChoice = (record: LocalRecord) => structuredClone({
  snapshot: record.snapshot, baseRevision: record.baseRevision, pending: record.pending,
  documentSync: record.documentSync, documentLocal: record.documentLocal,
});
const doors = (snapshot: JobSnapshot) => snapshot.draft?.lines.find((line) => line.lineId === 'exterior-doors')?.quantityThousandths;

test('a Keep the API refuses as stale puts nothing on the device: the copy, pending write and base stay, only the comparison is new', async (t) => {
  const fx = await fixture(t);
  const a = fx.tab('a');
  const jobId = 'synthetic-keep-refused';
  await estimateComparison(fx, a, jobId);
  const before = beforeChoice(a.record(jobId)!);
  assert.deepEqual([before.baseRevision, before.pending?.submitted, doors(before.snapshot)], [2, true, 7000]);
  a.type(jobId, { field: 'quantity', lineId: 'materials', text: '12x', applied: '10', message: pendingQuantityMessage(10_000) });
  await a.settle();

  const shown = await fx.read(fx.mcp, a.subject(jobId));
  const input = fx.request(shown, 'keep_browser_copy');
  let midway: Receipt | undefined;
  fx.beforeDraft(async () => {
    ok(await fx.mcp('job.update_details', { jobId, baseRevision: 3, requestId: 'moved-in-flight', siteLabel: '400 Example Road' }));
    midway = await fx.result(fx.cli, input.requestId);
  });
  ok(await fx.cli('device_edits.act', input));
  await a.settle();

  assert.deepEqual([midway?.status, midway?.appliedOnDevice], ['claimed', undefined], 'nothing is reported as applied while the API has not answered');
  const receipt = await fx.result(fx.mcp, input.requestId);
  assert.deepEqual([receipt.status, receipt.cause?.code, receipt.appliedOnDevice], ['refused', 'device_state_changed', undefined]);
  assert.deepEqual([fx.revision(jobId), fx.appSaves(jobId)], [4, []], 'the refused choice wrote no revision');
  const shownRecord = a.record(jobId)!;
  assert.deepEqual(beforeChoice(shownRecord), before);
  assert.deepEqual(beforeChoice((await fx.memory.store.loadRecord(jobId))!), before);
  assert.deepEqual([shownRecord.saveState, shownRecord.conflict?.serverRevision, shownRecord.conflict?.serverSnapshot.siteLabel],
    ['conflict', 4, '400 Example Road']);
  assert.deepEqual(a.typed(jobId).map(({ text }) => text), ['12x']);

  const again = await fx.read(fx.cli, a.subject(jobId));
  assert.equal(again.value.comparison?.revision, 4);
  assert.deepEqual(again.actions.map(({ action }) => action).filter((action) => !action.startsWith('revert')), ['keep_browser_copy', 'use_api_copy']);
  refused(await fx.cli('device_edits.act', { ...fx.request(shown, 'keep_browser_copy', 'old-read') }), 'device_state_changed');
  const kept = await fx.act(fx.cli, again, 'keep_browser_copy', a.settle);
  assert.deepEqual([kept.status, kept.revision], ['saved', 5]);
  assert.deepEqual([fx.revision(jobId), fx.appSaves(jobId)], [5, [5]], 'one revision for the fresh choice');
  const job = ok<{ snapshot: JobSnapshot }>(await fx.mcp('job.read', { jobId }));
  assert.deepEqual([job.snapshot.siteLabel, job.snapshot.customerPhone, doors(job.snapshot)], [details.siteLabel, '555-0100', 7000], 'the whole kept copy');
});

test('a Keep whose save answer is lost is unknown, never refused, and Retry settles it with the same write', async (t) => {
  const fx = await fixture(t);
  const a = fx.tab('a');
  const jobId = 'synthetic-keep-lost-answer';
  await estimateComparison(fx, a, jobId);

  fx.loseDraftAnswer();
  const lost = await fx.act(fx.mcp, await fx.read(fx.cli, a.subject(jobId)), 'keep_browser_copy', a.settle);
  assert.deepEqual([lost.status, lost.appliedOnDevice, lost.cause], ['outcome_unknown', false, undefined]);
  assert.deepEqual([fx.revision(jobId), fx.appSaves(jobId)], [4, [4]], 'the API had committed it');
  const sent = a.record(jobId)!.pending!;

  const waiting = await fx.read(fx.mcp, a.subject(jobId));
  assert.deepEqual(waiting.actions.map(({ action }) => action), ['retry']);
  assert.equal(waiting.value.syncError, 'unreachable');
  const retried = await fx.act(fx.cli, waiting, 'retry', a.settle);
  assert.deepEqual([retried.status, retried.revision], ['saved', 4]);
  assert.deepEqual([fx.revision(jobId), fx.appSaves(jobId)], [4, [4]], 'the replay writes nothing more');
  const settled = (await fx.memory.store.loadRecord(jobId))!;
  assert.deepEqual([settled.pending, settled.baseRevision, settled.keep], [null, 4, undefined]);
  assert.deepEqual([settled.syncError, settled.syncRefusal], [undefined, undefined]);
  assert.ok(sent.submitted);
});

test('a Keep that never reached the API goes back to the copy it replaced once the API proves it stale', async (t) => {
  const fx = await fixture(t);
  const a = fx.tab('a');
  const jobId = 'synthetic-keep-unsent';
  await estimateComparison(fx, a, jobId);
  const before = beforeChoice(a.record(jobId)!);

  const shown = await fx.read(fx.cli, a.subject(jobId));
  fx.cut(true);
  const unsent = await fx.act(fx.mcp, shown, 'keep_browser_copy', a.settle);
  assert.deepEqual([unsent.status, unsent.appliedOnDevice], ['outcome_unknown', false]);
  fx.cut(false);
  ok(await fx.cli('job.update_details', { jobId, baseRevision: 3, requestId: 'moved-offline', siteLabel: '400 Example Road' }));
  await a.settle();
  const retried = await fx.act(fx.cli, await fx.read(fx.mcp, a.subject(jobId)), 'retry', a.settle);
  assert.deepEqual([retried.status, retried.cause?.code, retried.appliedOnDevice], ['refused', 'device_state_changed', undefined]);
  assert.deepEqual(beforeChoice(a.record(jobId)!), before);
  assert.deepEqual([a.record(jobId)!.conflict?.serverRevision, fx.revision(jobId), fx.appSaves(jobId)], [4, 4, []]);
});

test('a locked estimate refuses the sync by name, Retry keeps that refusal, and the accepted amount stays', async (t) => {
  const fx = await fixture(t);
  const a = fx.tab('a');
  const jobId = 'synthetic-locked-job';
  fx.seed('job.create', { jobId, ...details });
  fx.seed('estimate.start', { jobId, baseRevision: 1, requestId: 'locked-start' });
  fx.seed('estimate.set_manual_cost', { jobId, baseRevision: 2, requestId: 'locked-cost', lineId: 'carpet', manualCostCents: 20_000 });
  fx.seed('estimate.set_quantity', { jobId, baseRevision: 3, requestId: 'locked-quantity', lineId: 'exterior-doors', quantity: 1 });
  fx.seed('estimate.set_tax_rate', { jobId, baseRevision: 4, requestId: 'locked-tax', taxRateBps: 0 });
  fx.seed('estimate.accept', { jobId, requestId: 'locked-accept', contingencyCents: 100_000 });
  const accepted = fx.revision(jobId);
  const space = await a.open(jobId);
  const draft = space.get()!.snapshot.draft!;
  await a.edit(jobId, { draft: setQuantity(draft, 'exterior-doors', 3) });
  const flushed = await a.flush(jobId);
  assert.deepEqual([flushed?.saveState, flushed?.syncError], ['offline', 'rejected']);
  await a.settle();

  const shown = await fx.read(fx.mcp, a.subject(jobId));
  assert.equal(shown.value.refusal?.code, 'estimate_locked');
  const cli = await fx.read(fx.cli, a.subject(jobId));
  assert.deepEqual([cli.value.saveState, cli.value.syncError, cli.value.refusal], ['offline', 'rejected', shown.value.refusal]);
  assert.deepEqual(shown.actions.map(({ action }) => action), ['retry']);
  const retried = await fx.act(fx.cli, shown, 'retry', a.settle);
  assert.deepEqual([retried.status, retried.cause?.code], ['refused', 'estimate_locked']);
  assert.equal(fx.revision(jobId), accepted);
  const job = ok<{ snapshot: JobSnapshot }>(await fx.mcp('job.read', { jobId }));
  assert.equal(job.snapshot.draft?.lines.find((line) => line.lineId === 'exterior-doors')?.quantityThousandths, 1000);
});

test('a volatile save is unknown, failed storage reads are unknown, a closed tab is last seen, and an unpaired page never registers', async (t) => {
  const fx = await fixture(t);
  const a = fx.tab('a');
  const b = fx.tab('b');
  const jobId = 'synthetic-device-limits';
  fx.seed('job.create', { jobId, ...details });
  await a.open(jobId);
  await b.open(jobId);
  await b.edit(jobId, { customerPhone: '555-0199' });
  await a.edit(jobId, { siteLabel: '200 Sample Avenue' });

  // Off the Job, Estimate and Preview screens the comparison is published without choices.
  a.showScreen(false);
  await a.settle();
  const hidden = await fx.read(fx.mcp, a.subject(jobId));
  assert.equal(hidden.value.comparison?.kind, 'tab');
  assert.deepEqual(hidden.actions, []);
  a.showScreen(true);
  await a.settle();

  // This browser cannot store the kept copy: it stays on the tab only, and the outcome is not claimed.
  fx.memory.setFailSaves(true);
  const offered = await fx.read(fx.cli, a.subject(jobId));
  const volatile = await fx.act(fx.cli, offered, 'keep_this_tab', a.settle);
  assert.deepEqual([volatile.status, volatile.appliedOnDevice], ['outcome_unknown', true]);
  fx.memory.setFailSaves(false);
  const memoryOnly = await fx.read(fx.mcp, a.subject(jobId));
  assert.equal(memoryOnly.value.durable, false);
  assert.equal(fx.revision(jobId), 1);

  // A storage read that fails makes the scan unknown, never an empty inventory.
  const load = fx.memory.store.loadRecord;
  fx.memory.store.loadRecord = async () => { throw new Error('browser_store_unreadable'); };
  await a.settle();
  const unknown = ok<{ status: string }>(await fx.mcp('device_edits.list'));
  assert.equal(unknown.status, 'unknown');
  assert.equal((await fx.read(fx.cli, a.subject(jobId))).availability, 'unknown');
  fx.memory.store.loadRecord = load;

  assert.equal(fx.bridge(new Map(), 'http://192.0.2.1:55000'), null, 'a page on another origin, such as a phone, has no bridge');
  await a.page.close();
  await b.page.close();
  const closed = await fx.read(fx.mcp, a.subject(jobId));
  assert.deepEqual([closed.availability, closed.actions], ['last_seen', []]);
  refused(await fx.cli('device_edits.act', fx.request(offered, 'use_other_tab', 'after-close')), 'device_not_live');
});

test('Revert drops exactly one typed Quantity or Manual cost value through the CLI and MCP, on the tab that shows it, and nothing else', async (t) => {
  const fx = await fixture(t);
  const a = fx.tab('a');
  const b = fx.tab('b');
  const jobId = 'synthetic-typed-revert';
  fx.seed('job.create', { jobId, ...details });
  fx.seed('estimate.start', { jobId, baseRevision: 1, requestId: 'revert-start' });
  fx.seed('estimate.set_manual_cost', { jobId, baseRevision: 2, requestId: 'revert-cost', lineId: 'carpet', manualCostCents: 27_500 });
  const savedRevision = fx.revision(jobId);
  const savedJob = ok<{ revision: number; snapshot: JobSnapshot }>(await fx.cli('job.read', { jobId }));
  await a.open(jobId);
  await b.open(jobId);
  const quantity = (lineId: string, text: string, applied: string) =>
    ({ field: 'quantity', lineId, text, applied, message: pendingQuantityMessage(applied === '' ? null : Number(applied) * 1000) }) as const;
  const cells = () => a.typed(jobId).map((entry) => [entry.field, 'lineId' in entry ? entry.lineId : entry.key, entry.text]);
  const holds = (lineId: string, text: string) => cells().some(([, id, typed]) => id === lineId && typed === text);
  const manual = (text: string) => ({ field: 'manual_cost', lineId: 'carpet', text, applied: 27_500, message: `Manual cost ${text} not applied` }) as const;
  a.type(jobId, quantity('materials', '12x', '10'));
  a.type(jobId, manual('290.00'));
  a.type(jobId, quantity('exterior-doors', '3 doors', ''));
  const tabRecord = structuredClone(a.record(jobId));
  await a.settle();
  await b.settle();

  // Each Revert link on tab A is one action, bound to its cell, text and applied value. Tab B shows none.
  const shown = await fx.read(fx.mcp, a.subject(jobId));
  assert.deepEqual(shown.value.reverts, [
    { action: 'revert_manual_cost_1', ...manual('290.00') },
    { action: 'revert_quantity_1', ...quantity('exterior-doors', '3 doors', '') },
    { action: 'revert_quantity_2', ...quantity('materials', '12x', '10') },
  ]);
  assert.deepEqual(shown.actions.map(({ action, label }) => [action, label]),
    [['revert_manual_cost_1', 'Revert'], ['revert_quantity_1', 'Revert'], ['revert_quantity_2', 'Revert']]);
  const other = await fx.read(fx.mcp, b.subject(jobId));
  assert.deepEqual([other.actions, other.value.reverts], [[], []]);
  refused(await fx.cli('device_edits.act', { ...fx.request(shown, 'revert_quantity_2'), subject: other.subject }), 'wrong_session');

  // Quantity through the CLI: only the materials text goes; the saved estimate, the tab's copy and other typed text stay.
  const first = fx.request(shown, 'revert_quantity_2');
  const accepted = ok(await fx.cli('device_edits.act', first));
  await a.settle();
  assert.equal((await fx.result(fx.mcp, first.requestId)).status, 'applied_on_device');
  assert.deepEqual(cells(), [['quantity', 'exterior-doors', '3 doors'], ['manual_cost', 'carpet', '290.00']]);
  assert.deepEqual(a.record(jobId), tabRecord, 'the tab\'s copy, revisions and documents are untouched');
  const reverted = await fx.read(fx.cli, a.subject(jobId));
  assert.deepEqual(reverted.value.reverts?.map(({ action, lineId }) => [action, lineId]),
    [['revert_manual_cost_1', 'carpet'], ['revert_quantity_1', 'exterior-doors']]);

  // The person types new text in the same cell. The same request again, from either client, is the same receipt and
  // never runs again, so the newer text stays.
  a.type(jobId, quantity('materials', '15x', '10'));
  assert.deepEqual(ok(await fx.mcp('device_edits.act', first)), accepted);
  await a.settle();
  assert.equal((await fx.result(fx.cli, first.requestId)).status, 'applied_on_device');
  assert.ok(holds('materials', '15x'));

  // The typed text changes between the read and the act: the page refuses, and keeps the newer text.
  const beforeChange = await fx.read(fx.mcp, a.subject(jobId));
  const stale = fx.request(beforeChange, 'revert_manual_cost_1');
  a.type(jobId, manual('295.00'));
  ok(await fx.mcp('device_edits.act', stale));
  await a.settle();
  const staleResult = await fx.result(fx.mcp, stale.requestId);
  assert.deepEqual([staleResult.status, staleResult.cause?.code], ['refused', 'device_state_changed']);
  assert.ok(holds('carpet', '295.00'));

  // Typing that lands while the page re-reads the job also changes what was read.
  const raceRead = await fx.read(fx.cli, a.subject(jobId));
  const raced = fx.request(raceRead, 'revert_manual_cost_1');
  ok(await fx.cli('device_edits.act', raced));
  const load = fx.memory.store.loadRecord;
  let typedDuringRead = false;
  fx.memory.store.loadRecord = async (id) => {
    if (!typedDuringRead) {
      typedDuringRead = true;
      a.type(jobId, manual('296.00'));
    }
    return load(id);
  };
  await a.settle();
  fx.memory.store.loadRecord = load;
  const racedResult = await fx.result(fx.cli, raced.requestId);
  assert.deepEqual([racedResult.status, racedResult.cause?.code], ['refused', 'device_state_changed']);
  assert.ok(holds('carpet', '296.00'));

  // Manual cost through MCP on a fresh read.
  const fresh = await fx.read(fx.mcp, a.subject(jobId));
  assert.deepEqual(fresh.value.reverts?.find(({ field }) => field === 'manual_cost'), { action: 'revert_manual_cost_1', ...manual('296.00') });
  const manualReverted = await fx.act(fx.mcp, fresh, 'revert_manual_cost_1', a.settle);
  assert.equal(manualReverted.status, 'applied_on_device');
  assert.deepEqual(cells(), [['quantity', 'exterior-doors', '3 doors'], ['quantity', 'materials', '15x']]);

  // The Revert link goes away between the act and the page claiming it: nothing is dropped.
  const beforeHide = await fx.read(fx.cli, a.subject(jobId));
  const gone = fx.request(beforeHide, 'revert_quantity_1');
  ok(await fx.cli('device_edits.act', gone));
  a.hideLinks();
  await a.settle();
  const goneResult = await fx.result(fx.mcp, gone.requestId);
  assert.deepEqual([goneResult.status, goneResult.cause?.code], ['refused', 'device_state_changed']);
  assert.equal(a.typed(jobId).length, 2);

  // Off the Estimate screen the typed text is still listed, with no Revert.
  a.type(jobId, quantity('materials', '15x', '10'));
  a.showScreen(false);
  await a.settle();
  const offScreen = await fx.read(fx.mcp, a.subject(jobId));
  assert.deepEqual([offScreen.actions, offScreen.value.reverts, offScreen.value.typedText?.length], [[], [], 2]);
  a.showScreen(true);
  await a.settle();
  const onScreen = await fx.read(fx.cli, a.subject(jobId));
  assert.deepEqual(onScreen.actions.map(({ action }) => action), ['revert_quantity_1']);

  // A closed tab offers nothing, and its last Revert is refused.
  await a.page.close();
  await b.page.close();
  const closed = await fx.read(fx.mcp, a.subject(jobId));
  assert.deepEqual([closed.availability, closed.actions], ['last_seen', []]);
  refused(await fx.cli('device_edits.act', fx.request(onScreen, 'revert_quantity_1', 'revert-after-close')), 'device_not_live');

  // Saved amounts and revisions never moved.
  assert.equal(fx.revision(jobId), savedRevision);
  assert.deepEqual(ok<{ revision: number; snapshot: JobSnapshot }>(await fx.mcp('job.read', { jobId })), savedJob);
  assert.deepEqual(a.record(jobId), tabRecord);
});

test('a Revert whose drop has not rendered within its wait is unknown and never claims application, through the CLI, MCP and a closed tab', async (t) => {
  const fx = await fixture(t);
  const a = fx.tab('a');
  const jobId = 'synthetic-revert-unrendered';
  fx.seed('job.create', { jobId, ...details });
  fx.seed('estimate.start', { jobId, baseRevision: 1, requestId: 'unrendered-start' });
  const savedJob = ok<{ revision: number; snapshot: JobSnapshot }>(await fx.cli('job.read', { jobId }));
  await a.open(jobId);
  const quantity = (lineId: string, text: string) =>
    ({ field: 'quantity', lineId, text, applied: '10', message: pendingQuantityMessage(10_000) }) as const;
  a.type(jobId, quantity('materials', '12x'));
  a.type(jobId, quantity('exterior-doors', '3 doors'));
  const tabRecord = structuredClone(a.record(jobId));
  await a.settle();
  /** Wait, in real time, until the page has claimed the act and its link has answered. */
  const answered = async () => {
    for (let tries = 0; a.heldDrops() === 0; tries += 1) {
      assert.ok(tries < 2_000, 'the page claimed the act and the link answered');
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };

  // The link answers, but the page renders nothing before the wait ends.
  a.holdDrops();
  const shown = await fx.read(fx.mcp, a.subject(jobId));
  const input = fx.request(shown, shown.value.reverts!.find(({ lineId }) => lineId === 'materials')!.action);
  const accepted = ok(await fx.cli('device_edits.act', input));
  const settling = a.settle();
  await answered();
  t.mock.timers.tick(2_001);
  await settling;
  const unknown = ['outcome_unknown', false];
  const outcome = (receipt: Receipt) => [receipt.status, receipt.appliedOnDevice];
  assert.deepEqual(outcome(await fx.result(fx.cli, input.requestId)), unknown);
  assert.deepEqual(outcome(await fx.result(fx.mcp, input.requestId)), unknown);

  // The same request again is the same receipt and never runs again. The page's later render still drops only that
  // cell; the receipt does not change to claim it.
  assert.deepEqual(ok(await fx.mcp('device_edits.act', input)), accepted);
  await a.settle();
  assert.equal(a.heldDrops(), 1);
  a.renderDrops();
  assert.deepEqual(a.typed(jobId).map((entry) => 'lineId' in entry && entry.lineId), ['exterior-doors']);
  assert.deepEqual(outcome(await fx.result(fx.cli, input.requestId)), unknown);
  await a.settle();

  // The tab closes while its drop waits: the receipt is unknown and does not claim application either.
  a.holdDrops();
  const before = await fx.read(fx.cli, a.subject(jobId));
  const closing = fx.request(before, 'revert_quantity_1');
  ok(await fx.mcp('device_edits.act', closing));
  const closingSettle = a.settle();
  await answered();
  const closed = a.page.close();
  t.mock.timers.tick(2_001);
  await Promise.all([closingSettle, closed]);
  assert.deepEqual(outcome(await fx.result(fx.mcp, closing.requestId)), unknown);

  assert.deepEqual(a.record(jobId), tabRecord, 'the tab copy and its revisions are untouched');
  assert.deepEqual(ok<{ revision: number; snapshot: JobSnapshot }>(await fx.cli('job.read', { jobId })), savedJob);
});

test('a refused Reconnect Revert with no typed value clears only that message through the CLI and MCP, on its own tab and showing', async (t) => {
  const fx = await fixture(t);
  const a = fx.tab('a');
  const b = fx.tab('b');
  const jobId = 'synthetic-refused-reconnect';
  fx.seed('job.create', { jobId, ...details });
  fx.seed('estimate.start', { jobId, baseRevision: 1, requestId: 'refusal-start' });
  fx.seed('estimate.set_manual_cost', { jobId, baseRevision: 2, requestId: 'refusal-cost', lineId: 'exterior-doors', manualCostCents: 100 });
  fx.seed('estimate.set_quantity', { jobId, baseRevision: 3, requestId: 'refusal-qty', lineId: 'exterior-doors', quantityThousandths: 20_000_000_000 });
  const savedJob = ok<{ revision: number; snapshot: JobSnapshot }>(await fx.cli('job.read', { jobId }));
  await a.open(jobId);
  await b.open(jobId);
  const message = 'The calculated cost is outside the range this estimate can store. The line keeps its manual cost.';
  a.type(jobId, { field: 'quantity', lineId: 'materials', text: '12x', applied: '10', message: pendingQuantityMessage(10_000) });
  a.refuse(jobId, 'exterior-doors', message, 100, '1.00');
  const tabRecord = structuredClone(a.record(jobId));
  await a.settle();
  await b.settle();

  const shown = await fx.read(fx.mcp, a.subject(jobId));
  const offered = shown.value.reverts?.find(({ field }) => field === 'manual_cost_refusal');
  assert.deepEqual(offered, { action: 'revert_manual_cost_refusal_1', field: 'manual_cost_refusal', lineId: 'exterior-doors', text: '1.00', applied: 100, message, shown: 1 });
  assert.deepEqual(await fx.read(fx.cli, a.subject(jobId)), shown, 'the CLI and MCP read the same');
  const other = await fx.read(fx.mcp, b.subject(jobId));
  assert.deepEqual([other.actions, other.value.reverts], [[], []]);
  refused(await fx.cli('device_edits.act', { ...fx.request(shown, 'revert_manual_cost_refusal_1'), subject: other.subject }), 'wrong_session');

  // A read taken before the person reverted and pressed Reconnect again names the old showing: refused, newer message kept.
  a.dismiss(jobId, 'exterior-doors');
  a.refuse(jobId, 'exterior-doors', message, 100, '1.00');
  const stale = fx.request(shown, 'revert_manual_cost_refusal_1');
  ok(await fx.cli('device_edits.act', stale));
  await a.settle();
  const staleResult = await fx.result(fx.mcp, stale.requestId);
  assert.deepEqual([staleResult.status, staleResult.cause?.code], ['refused', 'device_state_changed']);
  assert.equal(a.refusal(jobId, 'exterior-doors')?.shown, 2);

  // The current showing through the CLI: only the message goes.
  const current = await fx.read(fx.cli, a.subject(jobId));
  const input = fx.request(current, 'revert_manual_cost_refusal_1');
  const accepted = ok(await fx.cli('device_edits.act', input));
  await a.settle();
  assert.equal((await fx.result(fx.mcp, input.requestId)).status, 'applied_on_device');
  assert.equal(a.refusal(jobId, 'exterior-doors'), undefined);
  assert.deepEqual(a.typed(jobId).map(({ field, text }) => [field, text]), [['quantity', '12x']], 'other typed text stays');
  assert.deepEqual(a.record(jobId), tabRecord, 'the tab copy, manual cost and revision are untouched');
  const after = await fx.read(fx.mcp, a.subject(jobId));
  assert.deepEqual(after.value.reverts?.map(({ field }) => field), ['quantity']);

  // The person presses Reconnect again. The same request from either client is the same receipt and never runs again.
  a.refuse(jobId, 'exterior-doors', message, 100, '1.00');
  assert.deepEqual(ok(await fx.mcp('device_edits.act', input)), accepted);
  await a.settle();
  assert.equal((await fx.result(fx.cli, input.requestId)).status, 'applied_on_device');
  assert.equal(a.refusal(jobId, 'exterior-doors')?.shown, 3, 'the newer message stays');

  // Off the Estimate screen, and once the tab closes, nothing is offered.
  a.showScreen(false);
  await a.settle();
  assert.deepEqual((await fx.read(fx.cli, a.subject(jobId))).actions, []);
  a.showScreen(true);
  await a.settle();
  const last = await fx.read(fx.mcp, a.subject(jobId));
  await a.page.close();
  await b.page.close();
  refused(await fx.mcp('device_edits.act', fx.request(last, 'revert_manual_cost_refusal_1', 'refusal-after-close')), 'device_not_live');

  assert.deepEqual(ok<{ revision: number; snapshot: JobSnapshot }>(await fx.mcp('job.read', { jobId })), savedJob);
});
