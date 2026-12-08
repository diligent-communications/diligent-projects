/**
 * End-to-end hosted-session expiry, Access redirect, offline outage, 403 refusal, lost-reply replay,
 * conflict, cold re-entry, workspace isolation, connected-only boundary, and local-loopback regressions
 * across Jobs/Estimate, Schedule, and Draws draft transports and sync controllers.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { HostedEnv, R2BucketLike, SqlCursorLike, SqlValue, TransactionalStorageLike } from '../../cloudflare/types.ts';
import { handleHostedFetch, handleWorkspaceApiRequest } from '../../cloudflare/workspace-handler.ts';
import { createHostedWorkspaceStore } from '../../cloudflare/workspace-store.ts';
import { createDrawsSyncController, drawsDraftTransport, syncDrawsOnce } from '../draws/draft-sync.ts';
import { createDrawsDraftStorage } from '../draws/draft-storage.ts';
import { acceptEstimate, callDrawsOperation, readDrawsStanding } from '../draws/http-transport.ts';
import { enqueue, localFromServer as localDrawsFromServer, type LocalDraws } from '../draws/offline-draft.ts';
import { deriveDraft, setQuantity } from '../estimate/model.ts';
import { starterTemplate } from '../estimate/templates.ts';
import { createMemoryStore } from '../jobs/memory-store.ts';
import { recordAfterOnline } from '../jobs/reconcile.ts';
import { saveStatusText, withLocalSnapshot, type JobSnapshot, type LocalRecord } from '../jobs/revision.ts';
import { flushJob, persistRecord, resetSyncForTests, useJobStorage } from '../jobs/sync.ts';
import { httpScheduleTransport } from '../schedule/http-transport.ts';
import { taskById } from '../schedule/model.ts';
import { editLocal, localFromServer as localScheduleFromServer, type LocalSchedule } from '../schedule/offline-draft.ts';
import { createScheduleDraftStorage } from '../schedule/storage.ts';
import { createScheduleSyncController, syncScheduleOnce, type Timers } from '../schedule/sync.ts';
import { drawsDeviceStatus, estimateStatus, hostedSessionStatus, scheduleStatus } from '../shell/status.ts';
import {
  applyHostedSessionProbe,
  getHostedRuntimeStatus,
  isHostedSyncPaused,
  probeHostedSession,
  recheckHostedSession,
  resetHostedSessionForTests,
} from './hosted-session.ts';

type FaultMode =
  | 'ok'
  | 'expired_401'
  | 'access_redirect_302'
  | 'opaque_redirect'
  | 'arbitrary_redirect_302'
  | 'offline_network'
  | 'forbidden_403'
  | 'csrf_403'
  | 'drop_reply_after_commit';

function createNodeSqliteStorage(dbPath: string): { storage: TransactionalStorageLike; close: () => void } {
  const db = new DatabaseSync(dbPath);
  const storage: TransactionalStorageLike = {
    sql: {
      exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: SqlValue[]): SqlCursorLike<T> {
        const stmt = db.prepare(query);
        const rows = stmt.all(...(bindings as never[])) as T[];
        return {
          toArray: () => rows,
          one() {
            if (rows.length !== 1) throw new Error(`expected 1 row, got ${rows.length}`);
            return rows[0]!;
          },
        };
      },
    },
    transactionSync<T>(closure: () => T): T {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = closure();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { storage, close: () => db.close() };
}

function createMemoryR2(): R2BucketLike {
  const map = new Map<string, Uint8Array>();
  return {
    async put(key, value) {
      const bytes = value instanceof Uint8Array
        ? new Uint8Array(value)
        : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new TextEncoder().encode(String(value));
      map.set(key, bytes);
      return { key, size: bytes.byteLength, etag: 'etag-1' };
    },
    async get(key) {
      const bytes = map.get(key);
      if (!bytes) return null;
      return {
        key,
        size: bytes.byteLength,
        etag: 'etag-1',
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        },
      };
    },
    async head(key) {
      const bytes = map.get(key);
      return bytes ? { key, size: bytes.byteLength, etag: 'etag-1' } : null;
    },
    async delete(key) { map.delete(key); },
  };
}

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function signRs256Jwt(privateKey: CryptoKey, kid: string, payload: Record<string, unknown>): Promise<string> {
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })));
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${header}.${body}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(signingInput));
  return `${signingInput}.${b64url(new Uint8Array(sig))}`;
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

function fakeTimers() {
  let now = 10_000;
  let nextId = 1;
  const scheduled = new Map<number, { at: number; run: () => void }>();
  const timers: Timers = {
    now: () => now,
    setTimeout(run, ms) {
      const id = nextId++;
      scheduled.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout(handle) {
      scheduled.delete(handle as number);
    },
  };
  return { timers, pendingCount: () => scheduled.size };
}

async function createHostedFixture(t: TestContext) {
  resetHostedSessionForTests();
  resetSyncForTests();

  const dir = mkdtempSync(join(tmpdir(), 'hosted-session-recovery-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const origin = 'https://projects.synthetic.test';
  const teamDomain = 'https://synthetic-team.cloudflareaccess.com';
  const aud = 'synthetic-aud-598';
  const key = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pub = { ...(await crypto.subtle.exportKey('jwk', key.publicKey)), kid: 'k598', alg: 'RS256', use: 'sig' };
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const ownerJwt = await signRs256Jwt(key.privateKey, 'k598', {
    iss: teamDomain,
    aud: [aud],
    email: 'owner@synthetic.example',
    sub: 'owner-598',
    iat: nowSec - 60,
    exp: nowSec + 600,
  });
  const nonOwnerJwt = await signRs256Jwt(key.privateKey, 'k598', {
    iss: teamDomain,
    aud: [aud],
    email: 'intruder@synthetic.example',
    sub: 'intruder-598',
    iat: nowSec - 60,
    exp: nowSec + 600,
  });
  const authOptions = {
    nowMs,
    jwksCache: new Map(),
    fetcher: (async () => new Response(JSON.stringify({ keys: [pub] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  };

  const sqlite = createNodeSqliteStorage(dbPath);
  const store = createHostedWorkspaceStore(sqlite.storage, 'synthetic-preview');
  const bucket = createMemoryR2();
  const fontsDir = fileURLToPath(new URL('../documents/fonts/', import.meta.url));
  const env: HostedEnv = {
    ASSETS: {
      async fetch(request) {
        const url = new URL(typeof request === 'string' ? request : request.url);
        if (url.pathname.startsWith('/_paper-fonts/')) {
          const name = url.pathname.slice('/_paper-fonts/'.length);
          const bytes = readFileSync(join(fontsDir, name));
          return new Response(bytes, { status: 200, headers: { 'content-type': 'font/ttf' } });
        }
        return new Response('<!doctype html><div id="root"></div>', { status: 200 });
      },
    },
    PROJECTS_WORKSPACE: {
      idFromName: (name) => name,
      get: () => ({
        fetch: (request) => handleWorkspaceApiRequest(store, bucket, 'synthetic-preview', request instanceof Request ? request : new Request(request), { assets: env.ASSETS }),
      }),
      getByName: () => ({
        fetch: (request) => handleWorkspaceApiRequest(store, bucket, 'synthetic-preview', request instanceof Request ? request : new Request(request), { assets: env.ASSETS }),
      }),
    },
    PROJECTS_FILES: bucket,
    WORKSPACE_ID: 'synthetic-preview',
    OWNER_EMAILS: 'owner@synthetic.example',
    CF_ACCESS_TEAM_DOMAIN: teamDomain,
    CF_ACCESS_AUD: aud,
  };

  let fault: FaultMode = 'ok';
  const calls: Array<{ url: string; method: string; redirect?: RequestRedirect }> = [];

  const fetcher: typeof fetch = async (input, init) => {
    const raw = String(input);
    const fullUrl = raw.startsWith('http') ? raw : `${origin}${raw}`;
    const path = new URL(fullUrl).pathname;
    calls.push({ url: path, method: init?.method ?? 'GET', redirect: init?.redirect });

    if (fault === 'offline_network') {
      throw new TypeError('Failed to fetch');
    }
    if (fault === 'access_redirect_302') {
      assert.equal(init?.redirect, 'manual', 'API fetches must use redirect: manual so Access redirects are never followed');
      return new Response(null, {
        status: 302,
        headers: { location: `${teamDomain}/cdn-cgi/access/login/projects.synthetic.test?kid=k598` },
      });
    }
    if (fault === 'opaque_redirect') {
      assert.equal(init?.redirect, 'manual', 'API fetches must use redirect: manual');
      return {
        status: 0,
        ok: false,
        type: 'opaqueredirect',
        redirected: false,
        url: '',
        headers: new Headers(),
      } as unknown as Response;
    }
    if (fault === 'arbitrary_redirect_302') {
      assert.equal(init?.redirect, 'manual', 'API fetches must use redirect: manual');
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/steal-session' },
      });
    }

    const headers = new Headers(init?.headers);
    if (fault === 'csrf_403') {
      headers.set('origin', 'https://evil.example');
      headers.set('cf-access-jwt-assertion', ownerJwt);
    } else if (fault === 'forbidden_403') {
      headers.set('origin', origin);
      headers.set('cf-access-jwt-assertion', nonOwnerJwt);
    } else if (fault === 'expired_401') {
      headers.set('origin', origin);
    } else {
      headers.set('origin', origin);
      headers.set('cf-access-jwt-assertion', ownerJwt);
    }

    const response = await handleHostedFetch(new Request(fullUrl, { ...init, headers }), env, authOptions);
    if (fault === 'drop_reply_after_commit' && path !== '/api/auth/session') {
      // Simulate the server committing the mutation and the HTTP reply dropping before the browser receives it.
      fault = 'expired_401';
      throw new TypeError('Load failed after commit');
    }
    return response;
  };

  const localStore = memoryStorage();
  const initialProbe = await probeHostedSession(fetcher, localStore, origin);
  assert.equal(initialProbe.status, 'open');
  assert.equal(initialProbe.mode, 'cloudflare_access');
  applyHostedSessionProbe(initialProbe, origin, localStore);

  t.after(() => {
    resetHostedSessionForTests();
    resetSyncForTests();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const directOp = async (operation: string, input: Record<string, unknown>) => {
    const res = await handleHostedFetch(
      new Request(`${origin}/api/operations/${operation}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin,
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify({ input, actor: { kind: 'person' } }),
      }),
      env,
      authOptions,
    );
    return { status: res.status, body: await res.json() as { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } } };
  };

  const directDraft = async (jobId: string, body: { opId: string; baseRevision: number; snapshot: JobSnapshot }) => {
    const res = await handleHostedFetch(
      new Request(`${origin}/api/jobs/${encodeURIComponent(jobId)}/draft`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin,
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify(body),
      }),
      env,
      authOptions,
    );
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  return {
    origin,
    store,
    localStore,
    fetcher,
    calls,
    setFault(next: FaultMode) { fault = next; },
    directOp,
    directDraft,
    async verifyAndResume() {
      fault = 'ok';
      return recheckHostedSession(fetcher, localStore, origin);
    },
  };
}

test('Jobs/Estimate draft recovery: 401, Access redirect, outage, 403 refusal, arbitrary redirect, lost-reply replay, and conflict', async (t) => {
  const fx = await createHostedFixture(t);
  t.mock.method(globalThis, 'fetch', fx.fetcher);
  const mem = createMemoryStore();
  useJobStorage(mem.store);

  const jobId = 'SYN-598-EST';
  const draft = deriveDraft(starterTemplate, jobId);
  const baseSnapshot: JobSnapshot = {
    jobId,
    customerName: 'Synthetic Customer',
    customerPhone: '555-0198',
    siteLabel: '598 Recovery Lane',
    templateId: starterTemplate.id,
    draft,
    documents: [],
  };
  assert.equal(
    (await fx.directOp('job.create', {
      jobId,
      customerName: baseSnapshot.customerName,
      customerPhone: baseSnapshot.customerPhone,
      siteLabel: baseSnapshot.siteLabel,
    })).status,
    200,
  );
  // Save estimate revision 2 on server first.
  const firstRecord: LocalRecord = {
    snapshot: baseSnapshot,
    baseRevision: 1,
    pending: { opId: 'op-init-est', snapshot: baseSnapshot, submitted: false },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: true,
    browserSaveError: false,
    writerId: 'tab-1',
  };
  await persistRecord(firstRecord);
  const synced = await flushJob(jobId);
  assert.equal(synced?.saveState, 'synced');
  assert.equal(synced?.baseRevision, 2);

  // 1. Access 302 redirect during draft edit pauses with auth_required (NOT unreachable/offline) and preserves opId.
  const lineId = synced!.snapshot.draft!.lines[0]!.lineId;
  const edited1 = withLocalSnapshot(synced!, {
    ...synced!.snapshot,
    draft: setQuantity(synced!.snapshot.draft!, lineId, 12),
  });
  await persistRecord(edited1);
  const opId1 = edited1.pending!.opId;

  fx.setFault('access_redirect_302');
  const afterRedirect = await flushJob(jobId);
  assert.equal(afterRedirect?.saveState, 'offline');
  assert.equal(afterRedirect?.syncError, 'auth_required');
  assert.equal(afterRedirect?.pending?.opId, opId1);
  assert.equal(getHostedRuntimeStatus().kind, 'auth_required');
  assert.equal(isHostedSyncPaused(), true);
  assert.match(saveStatusText(afterRedirect!), /Sign in with Cloudflare Access/);
  assert.equal(estimateStatus(afterRedirect!, false, true).short, 'Sign in needed');
  assert.equal(hostedSessionStatus(getHostedRuntimeStatus(), { reenter: () => {}, recheck: () => {} })?.short, 'Sign in needed');

  // 2. Non-browser / synthetic raw 302 with non-Access Location is refused as rejected (never followed).
  // (In a real browser under redirect: 'manual', every 3xx becomes opaqueredirect without exposing Location;
  // it is still never followed and only offers same-origin re-entry.)
  await fx.verifyAndResume();
  await persistRecord(recordAfterOnline(afterRedirect!));
  fx.setFault('arbitrary_redirect_302');
  const afterEvil = await flushJob(jobId);
  assert.equal(afterEvil?.syncError, 'rejected');
  assert.equal(afterEvil?.syncRefusal?.code, 'unexpected_redirect');
  assert.equal(getHostedRuntimeStatus().kind, 'active');

  // 3. Normal network outage classifies distinctly as unreachable (not auth_required).
  await persistRecord(recordAfterOnline(afterEvil!));
  fx.setFault('offline_network');
  const afterOffline = await flushJob(jobId);
  assert.equal(afterOffline?.syncError, 'unreachable');
  assert.equal(getHostedRuntimeStatus().kind, 'active');
  assert.match(saveStatusText(afterOffline!), /unreachable/);

  // 4. 403 permission / CSRF refusal classifies distinctly as forbidden (not auth_required, not auto-retried by online).
  await persistRecord(recordAfterOnline(afterOffline!));
  fx.setFault('csrf_403');
  const afterCsrf = await flushJob(jobId);
  assert.equal(afterCsrf?.syncError, 'forbidden');
  assert.equal(afterCsrf?.syncRefusal?.code, 'foreign_origin');
  assert.equal(recordAfterOnline(afterCsrf!), afterCsrf, '403 refusal must not auto-retry on online');
  assert.equal(estimateStatus(afterCsrf!, false, true).short, 'Access refused');

  // 5. Lost reply after server commit + Access 401 expiry -> exact replay after re-entry converges without duplicating.
  await fx.verifyAndResume();
  const readyReplay: LocalRecord = { ...afterCsrf!, saveState: 'local', syncError: undefined, syncRefusal: undefined };
  await persistRecord(readyReplay);
  const replayOpId = readyReplay.pending!.opId;
  fx.setFault('drop_reply_after_commit');
  const afterDrop = await flushJob(jobId);
  assert.equal(afterDrop?.syncError, 'unreachable');
  assert.equal(afterDrop?.pending?.opId, replayOpId);
  assert.equal(afterDrop?.pending?.submitted, true);
  assert.equal(fx.store.readJob(jobId)?.revision, 3, 'server already committed revision 3 before reply dropped');

  // Now Access is expired (401) -> retry pauses as auth_required without losing opId.
  await persistRecord(recordAfterOnline(afterDrop!));
  const after401 = await flushJob(jobId);
  assert.equal(after401?.syncError, 'auth_required');
  assert.equal(after401?.pending?.opId, replayOpId);

  // Re-verify session and replay -> converges at revision 3 (NO duplicate revision 4!).
  await fx.verifyAndResume();
  await persistRecord(recordAfterOnline(after401!));
  const replayed = await flushJob(jobId);
  assert.equal(replayed?.saveState, 'synced');
  assert.equal(replayed?.baseRevision, 3);
  assert.equal(fx.store.readJob(jobId)?.revision, 3, 'idempotent replay must not duplicate revision');

  // 6. Competing server save while expired -> stale revision surfaces conflict preserving both sides.
  const localEdit = withLocalSnapshot(replayed!, { ...replayed!.snapshot, customerName: 'Local Expired Edit' });
  await persistRecord(localEdit);
  fx.setFault('expired_401');
  const pausedConflict = await flushJob(jobId);
  assert.equal(pausedConflict?.syncError, 'auth_required');

  // Another writer saves revision 4 on the server.
  const serverSnap = structuredClone(replayed!.snapshot);
  serverSnap.customerName = 'Server Competing Save';
  const competing = await fx.directDraft(jobId, { opId: 'op-competing-4', baseRevision: 3, snapshot: serverSnap });
  assert.equal(competing.status, 200);
  assert.equal(competing.body.revision, 4);

  await fx.verifyAndResume();
  await persistRecord(recordAfterOnline(pausedConflict!));
  const conflicted = await flushJob(jobId);
  assert.equal(conflicted?.saveState, 'conflict');
  assert.equal(conflicted?.conflict?.serverRevision, 4);
  assert.equal(conflicted?.snapshot.customerName, 'Local Expired Edit');
  assert.equal(conflicted?.conflict?.serverSnapshot.customerName, 'Server Competing Save');
});

test('Schedule draft recovery: 401, Access redirect, offline pause, cold reload outbox, lost-reply replay, 403 refusal, and conflict', async (t) => {
  const fx = await createHostedFixture(t);
  const jobId = 'SYN-598-SCHED';
  assert.equal((await fx.directOp('job.create', { jobId, customerName: 'Synthetic Schedule', siteLabel: '598 Way' })).status, 200);
  const started = await fx.directOp('schedule.start', { jobId, requestId: 'sched-start-1', anchorDate: '2027-04-01' });
  assert.equal(started.status, 200);
  const serverStart = fx.store.schedules.read(jobId)!;

  const backing = memoryStorage();
  const storage = createScheduleDraftStorage(backing);
  const transport = httpScheduleTransport(fx.fetcher);
  const clock = fakeTimers();

  let current: LocalSchedule = localScheduleFromServer(jobId, { revision: serverStart.revision, document: serverStart.document });
  storage.save(current);
  const controller = createScheduleSyncController(
    { get: () => current, set: (next) => { current = next; storage.save(next); } },
    transport,
    { timers: clock.timers },
  );
  t.after(() => controller.dispose());

  // 1. Simulated browser opaqueredirect pauses controller with zero spinning timers and preserves edits.
  fx.setFault('opaque_redirect');
  current = editLocal(current, { kind: 'setDuration', taskId: 'slab', durationDays: 4 }, () => 'sched-req-1');
  storage.save(current);
  await controller.checkNow();
  assert.equal(getHostedRuntimeStatus().kind, 'auth_required');
  assert.equal(current.saveState, 'uncertain');
  assert.equal(current.retryScheduled, false);
  assert.equal(clock.pendingCount(), 0, 'paused hosted session must not schedule retry timers');
  assert.equal(scheduleStatus(current, 'Paused', undefined, '', { label: 'Sign in with Cloudflare Access', run: () => {} }).short, 'Sign in needed');

  // Typing another edit while expired stays on device and fires zero fetches while paused.
  const callsBeforeEdit = fx.calls.length;
  current = editLocal(current, { kind: 'setConfirmed', taskId: 'excavation', confirmed: true }, () => 'sched-req-2');
  storage.save(current);
  controller.kick();
  assert.equal(fx.calls.length, callsBeforeEdit, 'must not spin or send while hosted session is paused');

  // 2. Cold reload from device storage preserves both the frozen request and later edit.
  const reloaded = storage.load(jobId);
  assert.equal(reloaded.status, 'loaded');
  assert.equal(reloaded.record.pending?.requestId, 'sched-req-1');
  assert.equal(taskById(reloaded.record.document, 'slab').durationDays, 4);
  assert.equal(taskById(reloaded.record.document, 'excavation').confirmed, true);
  current = reloaded.record;

  // 3. After re-entry on same workspace, controller resumes and syncs both edits in order.
  await fx.verifyAndResume();
  await controller.checkNow();
  assert.equal(current.saveState, 'synced');
  assert.equal(current.baseRevision, 3);
  const afterSync = fx.store.schedules.read(jobId)!;
  assert.equal(taskById(afterSync.document, 'slab').durationDays, 4);
  assert.equal(taskById(afterSync.document, 'excavation').confirmed, true);

  // 4. Lost reply after commit + Access 401 expiry -> converges without duplicating revision.
  current = editLocal(current, { kind: 'setDuration', taskId: 'slab', durationDays: 6 }, () => 'sched-req-lost');
  storage.save(current);
  fx.setFault('drop_reply_after_commit');
  const stepLost = await syncScheduleOnce({ get: () => current, set: (next) => { current = next; storage.save(next); } }, transport, { retryScheduled: true });
  assert.equal(stepLost, 'unknown');
  assert.equal(fx.store.schedules.read(jobId)!.revision, 4, 'server committed revision 4 before reply dropped');

  // Access is now expired (401) -> check pauses instead of spinning or refusing.
  const stepExpired = await syncScheduleOnce({ get: () => current, set: (next) => { current = next; storage.save(next); } }, transport, { retryScheduled: true });
  assert.equal(stepExpired, 'paused');
  assert.equal(current.saveState, 'uncertain');
  assert.equal(current.pending?.requestId, 'sched-req-lost');

  await fx.verifyAndResume();
  await controller.checkNow();
  assert.equal(current.saveState, 'synced');
  assert.equal(current.baseRevision, 4);
  assert.equal(fx.store.schedules.read(jobId)!.revision, 4, 'lost-reply recovery must not duplicate revision');

  // 5. 403 permission refusal stops cleanly as refused (not auth_required) and preserves device edit.
  fx.setFault('forbidden_403');
  current = editLocal(current, { kind: 'setDuration', taskId: 'slab', durationDays: 7 }, () => 'sched-req-403');
  storage.save(current);
  const step403 = await syncScheduleOnce({ get: () => current, set: (next) => { current = next; storage.save(next); } }, transport, { retryScheduled: true });
  assert.equal(step403, 'sent');
  assert.equal(current.saveState, 'refused');
  assert.equal(current.refusal?.code, 'forbidden');
  assert.equal(getHostedRuntimeStatus().kind, 'forbidden');
  assert.equal(taskById(current.document, 'slab').durationDays, 7);

  // 6. Competing server save during expiry surfaces conflict preserving both sides.
  await fx.verifyAndResume();
  const baseRev4 = fx.store.schedules.read(jobId)!;
  current = editLocal(localScheduleFromServer(jobId, { revision: baseRev4.revision, document: baseRev4.document }), { kind: 'setDuration', taskId: 'slab', durationDays: 9 }, () => 'sched-req-conflict');
  storage.save(current);
  fx.setFault('expired_401');
  await controller.checkNow();
  assert.equal(current.saveState, 'uncertain');

  const otherDoc = editLocal(localScheduleFromServer(jobId, { revision: baseRev4.revision, document: baseRev4.document }), { kind: 'setDuration', taskId: 'slab', durationDays: 11 }, () => 'sched-req-other').document;
  assert.equal((await fx.directOp('schedule.save', { jobId, baseRevision: 4, requestId: 'sched-req-other', schedule: otherDoc })).status, 200);

  await fx.verifyAndResume();
  await controller.checkNow();
  assert.equal(current.saveState, 'conflict');
  assert.equal(current.conflict?.serverRevision, 5);
  assert.equal(taskById(current.document, 'slab').durationDays, 9);
  assert.equal(taskById(current.conflict!.serverDocument, 'slab').durationDays, 11);
});

test('Draws draft recovery: 401, Access redirect, cold reload, lost-reply replay, 403 refusal, conflict, and connected-only boundary', async (t) => {
  const fx = await createHostedFixture(t);
  const jobId = 'SYN-598-DRAWS';
  const fullDraft = deriveDraft(starterTemplate, jobId);
  const firstLine = fullDraft.lines[0]!;
  const firstItem = fullDraft.items.find((item) => item.itemId === firstLine.itemId)!;
  const firstCategory = fullDraft.categories.find((cat) => cat.categoryId === firstItem.categoryId)!;
  const pricedDraft = setQuantity({
    ...fullDraft,
    taxRateBps: 0,
    categories: [firstCategory],
    items: [firstItem],
    lines: [{ ...firstLine, unitCostCents: 10_000 }],
  }, firstLine.lineId, 10);

  assert.equal((await fx.directOp('job.create', { jobId, customerName: 'Synthetic Draws', siteLabel: '598 Draw Rd' })).status, 200);
  const snap: JobSnapshot = {
    jobId,
    customerName: 'Synthetic Draws',
    customerPhone: '555-0199',
    siteLabel: '598 Draw Rd',
    templateId: starterTemplate.id,
    draft: pricedDraft,
    documents: [],
  };
  assert.equal((await fx.directDraft(jobId, { opId: 'op-draws-seed', baseRevision: 1, snapshot: snap })).status, 200);
  const accepted = await fx.directOp('estimate.accept', { jobId, requestId: 'acc-598', contingencyCents: 100_000, estimateRevision: 2, pricing: 'fixed_price' });
  assert.equal(accepted.status, 200);
  const createdDraft = await fx.directOp('draws.create_draft', { jobId, baseRevision: 1, requestId: 'd-create-1', drawId: 'draw-1' });
  assert.equal(createdDraft.status, 200);

  const backing = memoryStorage();
  const storage = createDrawsDraftStorage(backing);
  const transport = drawsDraftTransport(fx.fetcher);
  const clock = fakeTimers();

  const initialStanding = await readDrawsStanding(jobId, fx.fetcher, storage);
  assert.equal(initialStanding.kind, 'accepted');
  let current: LocalDraws = localDrawsFromServer(jobId, initialStanding.state);
  storage.save(current);

  const controller = createDrawsSyncController(
    jobId,
    { get: () => current, set: (next) => { current = next; storage.save(next); } },
    transport,
    { timers: clock.timers },
  );
  t.after(() => controller.dispose());

  // 1. Expiry (401) during working Draw edit pauses cleanly (NEVER wedges into 'refused') with zero spinning timers.
  const q1 = enqueue(current, { type: 'set_line_amount', drawId: 'draw-1', lineId: current.base.book.lines[0]!.lineId, currentCents: 25_000 }, () => 'draw-req-1');
  assert.equal(q1.ok, true);
  current = q1.record;
  storage.save(current);

  fx.setFault('expired_401');
  await controller.checkNow();
  assert.equal(getHostedRuntimeStatus().kind, 'auth_required');
  assert.equal(current.saveState, 'local', 'probe 401 pauses before sending without wedging queue as refused');
  assert.equal(current.refusal, null);
  assert.equal(current.queue.length, 1);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(drawsDeviceStatus(current, () => {}, false, { label: 'Sign in with Cloudflare Access', run: () => {} }).short, 'Sign in needed');

  // Reading Draws standing while expired still opens the preserved device copy cleanly.
  const expiredStanding = await readDrawsStanding(jobId, fx.fetcher, storage);
  assert.equal(expiredStanding.kind, 'accepted');
  assert.equal(expiredStanding.source, 'device');

  // 2. Access redirect during direct send pauses as uncertain (NEVER refused), preserves requestId across cold reload.
  await fx.verifyAndResume();
  fx.setFault('access_redirect_302');
  const sendStep = await syncDrawsOnce({ get: () => current, set: (next) => { current = next; storage.save(next); } }, transport, { retryScheduled: true });
  assert.equal(sendStep, 'paused');
  assert.equal(current.saveState, 'uncertain');
  assert.equal(current.refusal, null);
  assert.equal(current.queue[0]?.requestId, 'draw-req-1');

  const reloaded = storage.load(jobId);
  assert.equal(reloaded.status, 'loaded');
  assert.equal(reloaded.record.queue[0]?.requestId, 'draw-req-1');
  current = reloaded.record;

  // 3. Connected-only actions (estimate.accept, draws.issue_draw) keep connected-only boundary on 401/redirect and NEVER enter draft queue.
  const acceptExpired = await acceptEstimate(jobId, 'acc-expired', 0, 2, undefined, fx.fetcher);
  assert.equal(acceptExpired.ok, false);
  if (!acceptExpired.ok) assert.equal(acceptExpired.code, 'unauthorized');
  const issueExpired = await callDrawsOperation('draws.issue_draw', { jobId, drawId: 'draw-1', baseRevision: 2, requestId: 'issue-expired' }, fx.fetcher);
  assert.equal(issueExpired.ok, false);
  if (!issueExpired.ok) assert.equal(issueExpired.error.code, 'unauthorized');
  assert.equal(current.queue.length, 1, 'connected-only commands must never enter the offline draft queue');

  // 4. Resume after verified re-entry drains queued working-draft edit cleanly.
  await fx.verifyAndResume();
  await controller.checkNow();
  assert.equal(current.saveState, 'synced');
  assert.equal(current.base.revision, 3);
  assert.equal(current.queue.length, 0);

  // 5. Lost reply after server commit + Access 401 -> exact replay recovers without duplicating revision.
  const qLost = enqueue(current, { type: 'set_line_note', drawId: 'draw-1', lineId: current.base.book.lines[0]!.lineId, note: 'Synthetic note' }, () => 'draw-req-lost');
  assert.equal(qLost.ok, true);
  current = qLost.record;
  storage.save(current);

  fx.setFault('drop_reply_after_commit');
  const lostStep = await syncDrawsOnce({ get: () => current, set: (next) => { current = next; storage.save(next); } }, transport, { retryScheduled: true });
  assert.equal(lostStep, 'unknown');
  assert.equal(fx.store.draws.read(jobId)!.revision, 4, 'server committed revision 4 before reply dropped');

  // Access is now expired (401) -> pauses keeping exact requestId.
  const pausedLost = await syncDrawsOnce({ get: () => current, set: (next) => { current = next; storage.save(next); } }, transport, { retryScheduled: true });
  assert.equal(pausedLost, 'paused');
  assert.equal(current.queue[0]?.requestId, 'draw-req-lost');

  await fx.verifyAndResume();
  await controller.checkNow();
  assert.equal(current.saveState, 'synced');
  assert.equal(current.base.revision, 4);
  assert.equal(fx.store.draws.read(jobId)!.revision, 4, 'exact replay must not create revision 5');

  // 6. 403 permission refusal settles as refused (distinct from auth_required) and preserves device queue.
  fx.setFault('forbidden_403');
  const q403 = enqueue(current, { type: 'set_line_note', drawId: 'draw-1', lineId: current.base.book.lines[0]!.lineId, note: 'Forbidden note' }, () => 'draw-req-403');
  assert.equal(q403.ok, true);
  current = q403.record;
  storage.save(current);
  const step403 = await syncDrawsOnce({ get: () => current, set: (next) => { current = next; storage.save(next); } }, transport, { retryScheduled: true });
  assert.equal(step403, 'sent');
  assert.equal(current.saveState, 'refused');
  assert.equal(current.refusal?.code, 'forbidden');
  assert.equal(current.queue.length, 1);

  // 7. Competing server save during expiry surfaces conflict preserving both sides.
  await fx.verifyAndResume();
  const freshBase = await transport.read(jobId);
  current = localDrawsFromServer(jobId, freshBase);
  const qConf = enqueue(current, { type: 'set_line_amount', drawId: 'draw-1', lineId: current.base.book.lines[0]!.lineId, currentCents: 30_000 }, () => 'draw-req-conf');
  assert.equal(qConf.ok, true);
  current = qConf.record;
  storage.save(current);

  fx.setFault('expired_401');
  await controller.checkNow();
  assert.equal(getHostedRuntimeStatus().kind, 'auth_required');

  // Competing server edit advances revision to 5.
  assert.equal((await fx.directOp('draws.set_line_amount', { jobId, baseRevision: 4, requestId: 'draw-req-server-5', drawId: 'draw-1', lineId: current.base.book.lines[0]!.lineId, currentCents: 40_000 })).status, 200);

  await fx.verifyAndResume();
  await controller.checkNow();
  assert.equal(current.saveState, 'conflict');
  assert.equal(current.conflict?.serverRevision, 5);
  assert.equal(current.queue[0]?.command.type === 'set_line_amount' ? current.queue[0].command.currentCents : null, 30_000);
});

test('local loopback mode (404 /api/auth/session) never pauses sync and preserves local user controls', async () => {
  resetHostedSessionForTests();
  try {
    const storage = memoryStorage();
    const probe = await probeHostedSession(async () => new Response(JSON.stringify({ error: 'unknown_route' }), { status: 404 }), storage, 'http://127.0.0.1:5197');
    assert.deepEqual(probe, { status: 'open', mode: 'local' });
    const runtime = applyHostedSessionProbe(probe, 'http://127.0.0.1:5197', storage);
    assert.deepEqual(runtime, { kind: 'active', mode: 'local', identity: null });
    assert.equal(isHostedSyncPaused(), false);
    assert.equal(hostedSessionStatus(runtime, { reenter: () => {}, recheck: () => {} }), null);
  } finally {
    resetHostedSessionForTests();
  }
});
