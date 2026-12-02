import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';
import { createJobStore } from '../../server/job-store.ts';
import { checkAppCreate, runOperation } from '../../server/operations.ts';
import { createMemoryStore } from '../jobs/memory-store.ts';
import { detailsReady } from '../jobs/packet.ts';
import { flushJob, persistRecord, resetSyncForTests, useJobStorage } from '../jobs/sync.ts';
import type { JobCreateInput } from './NewJobDialog.tsx';

let vite: ViteDevServer;
let dialog: typeof import('./NewJobDialog.tsx');
const details = { customerName: 'Synthetic Customer', customerPhone: '555-0100', siteLabel: '100 Synthetic Street' };

before(async () => {
  vite = await createServer({
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  dialog = (await vite.ssrLoadModule('/src/ui/NewJobDialog.tsx')) as typeof dialog;
});

after(async () => { await vite?.close(); });

test('job dialog state and events preserve fields and only retry the original request', async () => {
  const { jobDialogActions, jobDialogRequest, sendJobCreate } = dialog;
  const input = { jobId: 'SYN-DIALOG-1', ...details };
  const refusal = (code: string, message: string, field?: string) =>
    Response.json({ ok: false, error: { code, message, details: { field } } });
  const cases = [
    { name: 'valid', response: () => Response.json({ ok: true, result: { jobId: input.jobId, revision: 1 } }),
      kind: 'created', dismiss: null, submit: null, request: null },
    { name: 'field refusal', response: () => refusal('invalid_input', 'Check the phone.', 'customerPhone'),
      kind: 'edit', dismiss: 'Cancel', submit: 'Create', request: input },
    { name: 'stale refusal', response: () => refusal('stale_revision', 'Revision moved.'),
      kind: 'stopped', dismiss: 'Close', submit: null, request: null },
    { name: 'exists refusal', response: () => refusal('job_exists', 'Job already exists.'),
      kind: 'stopped', dismiss: 'Close', submit: null, request: null },
    { name: 'busy store', response: () => refusal('store_busy', 'The saved file is busy. Try saving again.'),
      kind: 'retry', dismiss: 'Cancel', submit: 'Retry', request: input },
    { name: 'no answer', response: () => new Response(''),
      kind: 'retry', dismiss: 'Cancel', submit: 'Retry', request: input },
  ];
  for (const row of cases) {
    const requests: string[] = [];
    const send: typeof fetch = async (url, init) => {
      assert.equal(url, '/api/operations/job.create');
      requests.push(String(init?.body));
      return requests.length === 1 ? row.response() : Response.json({ ok: true, result: { jobId: input.jobId, revision: 1 } });
    };
    const result = await sendJobCreate(input, send);
    assert.equal(result.kind, row.kind, row.name);
    assert.deepEqual(JSON.parse(requests[0]!), { actor: { kind: 'person' }, input });
    if (result.kind === 'created') continue;
    const { dismiss, submit } = jobDialogActions(result);
    assert.deepEqual({ dismiss, submit }, { dismiss: row.dismiss, submit: row.submit }, row.name);
    const next = jobDialogRequest(result, result.kind === 'retry' ? dialog.emptyJobDetails : details, () => input.jobId);
    assert.deepEqual(next, row.request, row.name);
    if (result.kind === 'edit') {
      assert.equal(result.field, 'customerPhone');
      assert.equal(result.message, 'Check the phone.');
    }
    if (result.kind === 'retry' && next) {
      assert.equal((await sendJobCreate(next, send)).kind, 'created');
      assert.equal(requests[1], requests[0]);
    }
    if (result.kind === 'stopped') {
      assert.equal(requests.length, 1);
      assert.deepEqual(jobDialogRequest({ kind: 'edit' }, details, () => 'SYN-DIALOG-2'), { ...details, jobId: 'SYN-DIALOG-2' });
    }
  }
  assert.equal(jobDialogActions({ kind: 'sending' }).busy, true);
  assert.equal(jobDialogRequest({ kind: 'sending' }, details, () => assert.fail('second submit allocated an ID')), null);
});

test('job.create saves all three optional fields on revision 1, replays identical content and refuses another job at the same ID', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-dialog-'));
  const store = createJobStore(directory);
  try {
    const fields = [null, 'customerName', 'customerPhone', 'siteLabel'] as const;
    for (const [index, blank] of fields.entries()) {
      const input = { ...details, jobId: `SYN-DIALOG-${index}`, ...(blank ? { [blank]: '' } : {}) };
      const fetcher: typeof fetch = async (_url, init) => {
        const { input, actor } = JSON.parse(String(init?.body));
        return Response.json(runOperation(store, 'job.create', input, actor));
      };
      assert.equal(store.readJob(input.jobId), null, 'opening and typing are local');
      const create = () => dialog.sendJobCreate(input, fetcher);
      assert.deepEqual(await create(), { kind: 'created', revision: 1 });
      const snapshot = store.readRevision(input.jobId, 1)!.snapshot;
      assert.deepEqual(snapshot, { ...input, templateId: 'rough-bid-starter', draft: null, documents: [] });
      assert.equal(detailsReady(snapshot), blank !== 'customerName' && blank !== 'siteLabel');
      assert.deepEqual(await create(), { kind: 'created', revision: 1 });
      assert.equal((await dialog.sendJobCreate({ ...input, customerName: 'Other Synthetic Customer' }, fetcher)).kind, 'stopped');
      assert.equal(store.readJob(input.jobId)!.revision, 1);
      assert.deepEqual(store.readRevision(input.jobId, 1)!.snapshot, snapshot);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an unedited offline job syncs through the existing job queue with the catalog revision 1 snapshot', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-dialog-sync-'));
  const store = createJobStore(directory);
  const originalFetch = globalThis.fetch;
  try {
    const input: JobCreateInput = { ...details, jobId: 'SYN-DIALOG-OFFLINE' };
    const answer = await dialog.sendJobCreate(input, async () => new Response('', { status: 502 }));
    assert.deepEqual(answer, { kind: 'created', revision: null });
    resetSyncForTests();
    useJobStorage(createMemoryStore().store);
    const snapshot = { ...input, templateId: 'rough-bid-starter', draft: null, documents: [] };
    await persistRecord({
      snapshot, baseRevision: null, pending: null, conflict: null, tabNotice: null,
      saveState: 'local', documentSync: {}, documentLocal: {}, pinnedPreview: null,
      localRevision: 0, stored: false, browserSaveError: false, writerId: 'SYN-DIALOG-TAB',
    });
    globalThis.fetch = async () => { throw new TypeError('Connection refused'); };
    assert.equal((await flushJob(input.jobId))?.saveState, 'offline');
    assert.equal(store.readJob(input.jobId), null);
    globalThis.fetch = async (url, init) => {
      assert.equal(url, '/api/jobs');
      const request = JSON.parse(String(init?.body));
      assert.deepEqual(request.snapshot, snapshot);
      const created = store.createJob(request.jobId, checkAppCreate(store, request.jobId, request.snapshot));
      return Response.json(created);
    };
    assert.equal((await flushJob(input.jobId))?.saveState, 'synced');
    const replay = runOperation(store, 'job.create', input, { kind: 'agent' });
    assert.equal(replay.ok, true);
    if (replay.ok) assert.equal((replay.result as { replayed: boolean }).replayed, true);
    assert.deepEqual(store.readRevision(input.jobId, 1)!.snapshot, snapshot);
  } finally {
    globalThis.fetch = originalFetch;
    resetSyncForTests();
    useJobStorage();
    rmSync(directory, { recursive: true, force: true });
  }
});
