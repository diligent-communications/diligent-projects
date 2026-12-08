import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applyScheduleEdit } from '../src/schedule/engine.ts';
import { taskById, type ScheduleDocument } from '../src/schedule/model.ts';
import { scheduleTemplates, startFromTemplate } from '../src/schedule/templates.ts';
import { createJobStore } from '../server/job-store.ts';
import { httpStatus, runOperation } from '../server/operations.ts';
import type { AuthVerifyOptions } from './auth.ts';
import { HOSTED_OPERATION_ALLOWLIST, createHostedCatalog, hostedHttpStatus, runHostedOperation } from './hosted-operations.ts';
import type { HostedEnv, R2BucketLike, SqlCursorLike, SqlValue, TransactionalStorageLike } from './types.ts';
import { handleHostedFetch, handleWorkspaceApiRequest } from './workspace-handler.ts';
import { createHostedWorkspaceStore } from './workspace-store.ts';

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

const noopR2: R2BucketLike = {
  async put() { return null; },
  async get() { return null; },
  async head() { return null; },
  async delete() {},
};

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

async function createAccessFixture() {
  const teamDomain = 'https://synthetic-schedule.cloudflareaccess.com';
  const aud = 'synthetic-schedule-aud';
  const key = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pub = { ...(await crypto.subtle.exportKey('jwk', key.publicKey)), kid: 'sched-kid-1', alg: 'RS256', use: 'sig' };
  const fetcher: typeof fetch = async (input) => {
    assert.equal(String(input), `${teamDomain}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [pub] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const nowMs = Date.UTC(2026, 11, 8, 15, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const ownerJwt = await signRs256Jwt(key.privateKey, 'sched-kid-1', {
    iss: teamDomain,
    aud: [aud],
    email: 'owner@synthetic.example',
    sub: 'owner-1',
    iat: nowSec - 60,
    exp: nowSec + 600,
  });
  const nonOwnerJwt = await signRs256Jwt(key.privateKey, 'sched-kid-1', {
    iss: teamDomain,
    aud: [aud],
    email: 'guest@synthetic.example',
    sub: 'guest-1',
    iat: nowSec - 60,
    exp: nowSec + 600,
  });
  return {
    ownerJwt,
    nonOwnerJwt,
    authOptions: { nowMs, fetcher, jwksCache: new Map() },
    env: {
      OWNER_EMAILS: 'owner@synthetic.example',
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    } satisfies Partial<HostedEnv>,
  };
}

function createHarness(dbPath: string, authOverrides: Partial<HostedEnv>, now = () => '2026-12-08T15:00:00.000Z') {
  const sqlite = createNodeSqliteStorage(dbPath);
  const store = createHostedWorkspaceStore(sqlite.storage, 'synthetic-schedule');
  const env: HostedEnv = {
    ASSETS: {
      async fetch() {
        return new Response('<!doctype html><title>Diligent Projects</title>', { status: 200, headers: { 'content-type': 'text/html' } });
      },
    },
    PROJECTS_WORKSPACE: {
      idFromName: (name) => name,
      get: () => ({
        fetch: (request) => handleWorkspaceApiRequest(store, noopR2, 'synthetic-schedule', request instanceof Request ? request : new Request(request), now),
      }),
      getByName: () => ({
        fetch: (request) => handleWorkspaceApiRequest(store, noopR2, 'synthetic-schedule', request instanceof Request ? request : new Request(request), now),
      }),
    },
    PROJECTS_FILES: noopR2,
    WORKSPACE_ID: 'synthetic-schedule',
    ...authOverrides,
  };
  return { env, store, close: sqlite.close };
}

async function postOp(
  env: HostedEnv,
  authOptions: AuthVerifyOptions,
  operation: string,
  input: Record<string, unknown>,
  options: { jwt?: string; origin?: string } = {},
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    origin: options.origin ?? 'https://projects.synthetic.test',
  };
  if (options.jwt) headers['cf-access-jwt-assertion'] = options.jwt;
  const response = await handleHostedFetch(
    new Request(`https://projects.synthetic.test/api/operations/${operation}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input, actor: { kind: 'person' } }),
    }),
    env,
    authOptions,
  );
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test('hosted Schedule workflow: auth boundaries, empty state, start, quick Start edit, confirm/tentative, done stays put, conflicts, preview datedSchedule, and SQLite restart durability', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-schedule-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const access = await createAccessFixture();

  // 1. Unconfigured Access fails closed with 503 on Schedule routes.
  const unconfigured = createHarness(dbPath, {});
  try {
    const misconfigured = await postOp(unconfigured.env, access.authOptions, 'schedule.start', {
      jobId: 'SYN-SCHED-1',
      requestId: 'req-unconfigured',
      anchorDate: '2027-03-01',
    });
    assert.equal(misconfigured.status, 503);
    assert.equal((misconfigured.body.error as { code: string }).code, 'auth_not_configured');
  } finally {
    unconfigured.close();
  }

  let harness = createHarness(dbPath, access.env);
  try {
    // 2. Unchanged access refusals at the normal boundary: 401 unauthorized, 403 forbidden, 403 foreign_origin CSRF.
    const unauth = await postOp(harness.env, access.authOptions, 'schedule.start', {
      jobId: 'SYN-SCHED-1',
      requestId: 'req-unauth',
      anchorDate: '2027-03-01',
    });
    assert.equal(unauth.status, 401);
    assert.equal((unauth.body.error as { code: string }).code, 'unauthorized');

    const forbidden = await postOp(harness.env, access.authOptions, 'schedule.start', {
      jobId: 'SYN-SCHED-1',
      requestId: 'req-forbidden',
      anchorDate: '2027-03-01',
    }, { jwt: access.nonOwnerJwt });
    assert.equal(forbidden.status, 403);
    assert.equal((forbidden.body.error as { code: string }).code, 'forbidden');

    const csrf = await postOp(harness.env, access.authOptions, 'schedule.save', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 0,
      requestId: 'req-csrf',
      schedule: {},
    }, { jwt: access.ownerJwt, origin: 'https://evil.synthetic.example' });
    assert.equal(csrf.status, 403);
    assert.equal(csrf.body.error, 'foreign_origin');

    // 3. Create synthetic job and confirm empty Schedule state (404 unknown_schedule) + templates list.
    const createdJob = await postOp(harness.env, access.authOptions, 'job.create', {
      jobId: 'SYN-SCHED-1',
      customerName: 'Synthetic Cedar Homes',
      siteLabel: '42 Synthetic Ridge Rd',
    }, { jwt: access.ownerJwt });
    assert.equal(createdJob.status, 200);

    const templatesResp = await postOp(harness.env, access.authOptions, 'schedule.templates', {}, { jwt: access.ownerJwt });
    assert.equal(templatesResp.status, 200);
    assert.equal((templatesResp.body.result as unknown[]).length, scheduleTemplates.length);

    const emptyRead = await postOp(harness.env, access.authOptions, 'schedule.read', { jobId: 'SYN-SCHED-1' }, { jwt: access.ownerJwt });
    assert.equal(emptyRead.status, 404);
    assert.equal((emptyRead.body.error as { code: string }).code, 'unknown_schedule');

    // 4. Start Schedule + idempotent replay + requestId reuse refusal + duplicate start refusal.
    const started = await postOp(harness.env, access.authOptions, 'schedule.start', {
      jobId: 'SYN-SCHED-1',
      requestId: 'req-start-1',
      anchorDate: '2027-03-01',
    }, { jwt: access.ownerJwt });
    assert.equal(started.status, 200);
    const startResult = started.body.result as { revision: number; replayed: boolean; schedule: ScheduleDocument };
    assert.equal(startResult.revision, 1);
    assert.equal(startResult.replayed, false);
    assert.equal(startResult.schedule.anchorDate, '2027-03-01');
    assert.equal(taskById(startResult.schedule, 'site-layout').start, '2027-03-01');
    assert.equal(taskById(startResult.schedule, 'excavation').start, '2027-03-02');
    assert.equal(taskById(startResult.schedule, 'excavation').confirmed, false);

    const replayedStart = await postOp(harness.env, access.authOptions, 'schedule.start', {
      jobId: 'SYN-SCHED-1',
      requestId: 'req-start-1',
      anchorDate: '2027-03-01',
    }, { jwt: access.ownerJwt });
    assert.equal(replayedStart.status, 200);
    assert.equal((replayedStart.body.result as { replayed: boolean; revision: number }).replayed, true);
    assert.equal((replayedStart.body.result as { revision: number }).revision, 1);

    const reusedStart = await postOp(harness.env, access.authOptions, 'schedule.start', {
      jobId: 'SYN-SCHED-1',
      requestId: 'req-start-1',
      anchorDate: '2027-03-08',
    }, { jwt: access.ownerJwt });
    assert.equal(reusedStart.status, 409);
    assert.equal((reusedStart.body.error as { code: string }).code, 'request_id_reused');

    const dupStart = await postOp(harness.env, access.authOptions, 'schedule.start', {
      jobId: 'SYN-SCHED-1',
      requestId: 'req-start-2',
      anchorDate: '2027-03-01',
    }, { jwt: access.ownerJwt });
    assert.equal(dupStart.status, 409);
    assert.equal((dupStart.body.error as { code: string }).code, 'schedule_exists');

    // 5. Assign & confirm framing + assign & mark excavation done.
    const assignedFraming = await postOp(harness.env, access.authOptions, 'schedule.task.assign', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 1,
      requestId: 'req-assign-framing',
      taskId: 'framing',
      assignedContact: 'Synthetic Framing Crew',
    }, { jwt: access.ownerJwt });
    assert.equal(assignedFraming.status, 200);
    assert.equal((assignedFraming.body.result as { revision: number }).revision, 2);

    const confirmedFraming = await postOp(harness.env, access.authOptions, 'schedule.task.confirmation', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 2,
      requestId: 'req-confirm-framing',
      taskId: 'framing',
      status: 'confirmed',
    }, { jwt: access.ownerJwt });
    assert.equal(confirmedFraming.status, 200);
    const rev3 = confirmedFraming.body.result as { revision: number; schedule: ScheduleDocument };
    assert.equal(rev3.revision, 3);
    assert.equal(taskById(rev3.schedule, 'framing').confirmed, true);
    const excavationBeforeDone = {
      start: taskById(rev3.schedule, 'excavation').start,
      finish: taskById(rev3.schedule, 'excavation').finish,
    };

    const completedExcavation = await postOp(harness.env, access.authOptions, 'schedule.task.completion', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 3,
      requestId: 'req-done-excavation',
      taskId: 'excavation',
      status: 'complete',
    }, { jwt: access.ownerJwt });
    assert.equal(completedExcavation.status, 200);
    assert.equal((completedExcavation.body.result as { revision: number }).revision, 4);

    // 6. Quick Start date edit on foundation shifts open framing (which keeps contractor and turns tentative),
    //    while finished excavation stays put even when job anchor date moves.
    const movedFoundation = await postOp(harness.env, access.authOptions, 'schedule.task.start', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 4,
      requestId: 'req-move-foundation',
      taskId: 'foundation',
      start: '2027-03-15',
    }, { jwt: access.ownerJwt });
    assert.equal(movedFoundation.status, 200);
    const rev5 = movedFoundation.body.result as {
      revision: number;
      schedule: ScheduleDocument;
      moves: Array<{ taskId: string; madeTentative: boolean }>;
    };
    assert.equal(rev5.revision, 5);
    assert.equal(taskById(rev5.schedule, 'foundation').scheduleMode, 'pinned');
    assert.equal(taskById(rev5.schedule, 'foundation').start, '2027-03-15');
    assert.equal(taskById(rev5.schedule, 'framing').assignedContact, 'Synthetic Framing Crew');
    assert.equal(taskById(rev5.schedule, 'framing').confirmed, false);
    assert.equal(rev5.moves.find((entry) => entry.taskId === 'framing')?.madeTentative, true);

    const movedAnchor = await postOp(harness.env, access.authOptions, 'schedule.anchor.set', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 5,
      requestId: 'req-move-anchor',
      anchorDate: '2027-04-05',
    }, { jwt: access.ownerJwt });
    assert.equal(movedAnchor.status, 200);
    const rev6 = movedAnchor.body.result as { revision: number; schedule: ScheduleDocument };
    assert.equal(rev6.revision, 6);
    assert.equal(taskById(rev6.schedule, 'excavation').complete, true);
    assert.equal(taskById(rev6.schedule, 'excavation').start, excavationBeforeDone.start);
    assert.equal(taskById(rev6.schedule, 'excavation').finish, excavationBeforeDone.finish);

    // 7. Whole-schedule save (`schedule.save`), stale conflict (409), replay, and cycle refusal (409 dependency_cycle).
    const staleSave = await postOp(harness.env, access.authOptions, 'schedule.save', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 5,
      requestId: 'req-stale-save',
      schedule: rev5.schedule,
    }, { jwt: access.ownerJwt });
    assert.equal(staleSave.status, 409);
    assert.equal((staleSave.body.error as { code: string; details: { serverRevision: number } }).code, 'stale_base_revision');
    assert.equal((staleSave.body.error as { details: { serverRevision: number } }).details.serverRevision, 6);

    const editedDoc = applyScheduleEdit(
      applyScheduleEdit(rev6.schedule, { kind: 'setDuration', taskId: 'slab', durationDays: 3 }),
      { kind: 'setConfirmed', taskId: 'framing', confirmed: true },
    );
    const savedWhole = await postOp(harness.env, access.authOptions, 'schedule.save', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 6,
      requestId: 'req-save-whole-7',
      schedule: editedDoc,
    }, { jwt: access.ownerJwt });
    assert.equal(savedWhole.status, 200);
    const rev7 = savedWhole.body.result as { revision: number; replayed: boolean; schedule: ScheduleDocument };
    assert.equal(rev7.revision, 7);
    assert.equal(rev7.replayed, false);
    assert.equal(taskById(rev7.schedule, 'framing').confirmed, true);
    assert.equal(taskById(rev7.schedule, 'slab').durationDays, 3);

    const replayedWhole = await postOp(harness.env, access.authOptions, 'schedule.save', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 6,
      requestId: 'req-save-whole-7',
      schedule: editedDoc,
    }, { jwt: access.ownerJwt });
    assert.equal(replayedWhole.status, 200);
    assert.equal((replayedWhole.body.result as { revision: number; replayed: boolean }).replayed, true);
    assert.equal((replayedWhole.body.result as { revision: number }).revision, 7);

    const cycleResp = await postOp(harness.env, access.authOptions, 'schedule.task.link', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 7,
      requestId: 'req-cycle',
      taskId: 'foundation',
      predecessorTaskId: 'framing',
      lagDays: 0,
      scheduleMode: 'dependency',
    }, { jwt: access.ownerJwt });
    assert.equal(cycleResp.status, 409);
    assert.equal((cycleResp.body.error as { code: string }).code, 'dependency_cycle');

    // 8. schedule.save with baseRevision 0 creates a schedule on a fresh job, and refuses if one already exists.
    assert.equal((await postOp(harness.env, access.authOptions, 'job.create', {
      jobId: 'SYN-SCHED-2',
      customerName: 'Synthetic Oak',
      siteLabel: '99 Synthetic Ln',
    }, { jwt: access.ownerJwt })).status, 200);
    const offlineStartDoc = startFromTemplate(scheduleTemplates[0]!, 'SYN-SCHED-2', '2027-05-03');
    const createdBySave = await postOp(harness.env, access.authOptions, 'schedule.save', {
      jobId: 'SYN-SCHED-2',
      baseRevision: 0,
      requestId: 'req-save-create-0',
      schedule: offlineStartDoc,
    }, { jwt: access.ownerJwt });
    assert.equal(createdBySave.status, 200);
    assert.equal((createdBySave.body.result as { revision: number }).revision, 1);

    const dupCreateBySave = await postOp(harness.env, access.authOptions, 'schedule.save', {
      jobId: 'SYN-SCHED-2',
      baseRevision: 0,
      requestId: 'req-save-create-dup',
      schedule: offlineStartDoc,
    }, { jwt: access.ownerJwt });
    assert.equal(dupCreateBySave.status, 409);
    assert.equal((dupCreateBySave.body.error as { code: string }).code, 'stale_base_revision');

    // 9. Prototype-name job/request IDs work cleanly in DO SQLite.
    assert.equal((await postOp(harness.env, access.authOptions, 'job.create', {
      jobId: 'constructor',
      customerName: 'Synthetic Proto',
      siteLabel: '1 Proto Way',
    }, { jwt: access.ownerJwt })).status, 200);
    const protoStart = await postOp(harness.env, access.authOptions, 'schedule.start', {
      jobId: 'constructor',
      requestId: 'toString',
      anchorDate: '2027-06-07',
    }, { jwt: access.ownerJwt });
    assert.equal(protoStart.status, 200);

    // 10. Unhosted operations still fail closed with 501 operation_not_hosted_yet (no generic writes exposed).
    for (const unhosted of ['estimate.accept', 'draws.issue_draw', 'billing.issue_invoice', 'document.attach', 'theme.save']) {
      const refused = await postOp(harness.env, access.authOptions, unhosted, {}, { jwt: access.ownerJwt });
      assert.equal(refused.status, 501, unhosted);
      assert.equal((refused.body.error as { code: string }).code, 'operation_not_hosted_yet');
    }

    // 11. Preview read picks up the saved datedSchedule from the canonical hosted Schedule store.
    assert.equal((await postOp(harness.env, access.authOptions, 'estimate.start', {
      jobId: 'SYN-SCHED-1',
      baseRevision: 1,
      requestId: 'req-est-start',
    }, { jwt: access.ownerJwt })).status, 200);
    const preview = await postOp(harness.env, access.authOptions, 'preview.read', { jobId: 'SYN-SCHED-1' }, { jwt: access.ownerJwt });
    assert.equal(preview.status, 200);
    const dated = (preview.body.result as { packet: { datedSchedule?: Array<{ tasks: unknown[] }> } }).packet.datedSchedule;
    assert.ok(Array.isArray(dated) && dated.length > 0, 'hosted preview.read should include datedSchedule');
  } finally {
    harness.close();
  }

  // 12. Cold SQLite reopen: prove full persistence across DO eviction / restart.
  harness = createHarness(dbPath, access.env);
  try {
    const reopened = await postOp(harness.env, access.authOptions, 'schedule.read', { jobId: 'SYN-SCHED-1' }, { jwt: access.ownerJwt });
    assert.equal(reopened.status, 200);
    const readResult = reopened.body.result as {
      revision: number;
      latestRevision: number;
      schedule: ScheduleDocument;
      history: Array<{ revision: number; operation: string; requestId: string }>;
    };
    assert.equal(readResult.revision, 7);
    assert.equal(readResult.latestRevision, 7);
    assert.equal(readResult.history.length, 7);
    assert.equal(taskById(readResult.schedule, 'excavation').complete, true);
    assert.equal(taskById(readResult.schedule, 'excavation').start, '2027-03-02');
    assert.equal(taskById(readResult.schedule, 'foundation').scheduleMode, 'pinned');
    assert.equal(taskById(readResult.schedule, 'foundation').start, '2027-03-15');
    assert.equal(taskById(readResult.schedule, 'framing').assignedContact, 'Synthetic Framing Crew');
    assert.equal(taskById(readResult.schedule, 'framing').confirmed, true);
    assert.equal(taskById(readResult.schedule, 'slab').durationDays, 3);

    // Historical revision 1 readback survives restart too.
    const rev1Read = await postOp(harness.env, access.authOptions, 'schedule.read', {
      jobId: 'SYN-SCHED-1',
      revision: 1,
    }, { jwt: access.ownerJwt });
    assert.equal(rev1Read.status, 200);
    assert.equal((rev1Read.body.result as { revision: number; latestRevision: number }).revision, 1);
    assert.equal((rev1Read.body.result as { latestRevision: number }).latestRevision, 7);

    // Calendar read is read-only and returns persisted confirmed/tentative markers without bumping revision.
    const cal = await postOp(harness.env, access.authOptions, 'schedule.calendar', {
      jobId: 'SYN-SCHED-1',
      month: '2027-03',
    }, { jwt: access.ownerJwt });
    assert.equal(cal.status, 200);
    assert.equal((cal.body.result as { revision: number }).revision, 7);
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hosted vs local Schedule fidelity: identical results, revisions, confirmation rules, and refusals across both adapters', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-schedule-parity-'));
  const localStore = createJobStore(join(dir, 'local'));
  const sqlite = createNodeSqliteStorage(join(dir, 'hosted.sqlite'));
  const hostedStore = createHostedWorkspaceStore(sqlite.storage, 'parity');
  const actor = { kind: 'person' as const };
  const now = () => '2026-12-08T16:00:00.000Z';

  try {
    const both = (op: string, input: Record<string, unknown>) => {
      const local = runOperation(localStore, op, input, actor, now, () => now().slice(0, 10));
      const hosted = runHostedOperation(hostedStore, op, input, actor, now);
      assert.equal(hostedHttpStatus(hosted), httpStatus(local), `${op} HTTP status must match`);
      assert.deepEqual(hosted, local, `${op} response must match local Schedule exactly`);
      return hosted;
    };

    both('job.create', { jobId: 'SYN-PARITY-1', customerName: 'Synthetic Parity', siteLabel: '10 Parity Way' });
    both('schedule.templates', {});
    both('schedule.read', { jobId: 'SYN-PARITY-1' });
    both('schedule.start', { jobId: 'SYN-PARITY-1', requestId: 'p-1', anchorDate: '2027-03-01' });
    both('schedule.start', { jobId: 'SYN-PARITY-1', requestId: 'p-1', anchorDate: '2027-03-01' });
    both('schedule.start', { jobId: 'SYN-PARITY-1', requestId: 'p-1', anchorDate: '2027-03-08' });
    both('schedule.task.assign', { jobId: 'SYN-PARITY-1', baseRevision: 1, requestId: 'p-2', taskId: 'framing', assignedContact: 'Crew A' });
    both('schedule.task.confirmation', { jobId: 'SYN-PARITY-1', baseRevision: 2, requestId: 'p-3', taskId: 'framing', status: 'confirmed' });
    both('schedule.task.completion', { jobId: 'SYN-PARITY-1', baseRevision: 3, requestId: 'p-4', taskId: 'excavation', status: 'complete' });
    both('schedule.task.start', { jobId: 'SYN-PARITY-1', baseRevision: 4, requestId: 'p-5', taskId: 'foundation', start: '2027-03-16' });
    both('schedule.anchor.set', { jobId: 'SYN-PARITY-1', baseRevision: 5, requestId: 'p-6', anchorDate: '2027-04-01' });
    both('schedule.task.duration', { jobId: 'SYN-PARITY-1', baseRevision: 6, requestId: 'p-7', taskId: 'slab', durationDays: 4 });
    both('schedule.task.mode', { jobId: 'SYN-PARITY-1', baseRevision: 7, requestId: 'p-8', taskId: 'foundation', scheduleMode: 'dependency' });
    both('schedule.task.add', {
      jobId: 'SYN-PARITY-1',
      baseRevision: 8,
      requestId: 'p-9',
      taskId: 'punch-check',
      phaseId: 'finish',
      name: 'Synthetic punch check',
      durationDays: 2,
    });
    both('schedule.task.rename', { jobId: 'SYN-PARITY-1', baseRevision: 9, requestId: 'p-10', taskId: 'punch-check', name: 'Synthetic walkthrough' });
    both('schedule.task.remove', { jobId: 'SYN-PARITY-1', baseRevision: 10, requestId: 'p-11', taskId: 'punch-check' });
    // Stale conflict & missing baseRevision refusal parity.
    both('schedule.task.duration', { jobId: 'SYN-PARITY-1', baseRevision: 2, requestId: 'p-stale', taskId: 'slab', durationDays: 5 });
    both('schedule.task.duration', { jobId: 'SYN-PARITY-1', requestId: 'p-nobase', taskId: 'slab', durationDays: 5 });
    // Read, historical revision, and calendar parity.
    both('schedule.read', { jobId: 'SYN-PARITY-1' });
    both('schedule.read', { jobId: 'SYN-PARITY-1', revision: 1 });
    both('schedule.calendar', { jobId: 'SYN-PARITY-1', month: '2027-04', date: '2027-04-01' });

    // Confirm all 17 Schedule operations are explicitly allowlisted on hosted.
    const hostedScheduleOps = [...HOSTED_OPERATION_ALLOWLIST].filter((name) => name.startsWith('schedule.'));
    assert.equal(hostedScheduleOps.length, 17);
    const catalog = createHostedCatalog();
    assert.equal(catalog.operations.filter((op) => op.name.startsWith('schedule.')).length, 17);
  } finally {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
