import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { DrawBook } from '../src/draws/model.ts';
import { deriveDraft, setQuantityThousandths } from '../src/estimate/model.ts';
import { starterTemplate } from '../src/estimate/templates.ts';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import { hashBytes } from '../server/job-store-types.ts';
import { createJobStore } from '../server/job-store.ts';
import { catalogView, httpStatus, runOperation } from '../server/operations.ts';
import type { DrawsRecord } from '../server/runtime-ports.ts';
import { createHostedCatalog, HOSTED_OPERATION_ALLOWLIST, hostedCatalogView } from './hosted-operations.ts';
import type { HostedEnv, R2BucketLike, R2ObjectBodyLike, R2ObjectLike, R2PutOptionsLike, SqlCursorLike, SqlValue, TransactionalStorageLike } from './types.ts';
import { handleHostedFetch, handleWorkspaceApiRequest } from './workspace-handler.ts';
import { createHostedWorkspaceStore } from './workspace-store.ts';

/**
 * Wraps Node 24's built-in `DatabaseSync` with the exact synchronous SQL + `transactionSync`
 * contract exposed by Cloudflare SQLite-backed Durable Objects (`ctx.storage`).
 */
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

/** In-memory R2 bucket faithful to conditional write-once (`onlyIf.etagDoesNotMatch === '*'`) semantics. */
function createMemoryR2(): { bucket: R2BucketLike; objects: Map<string, { bytes: Uint8Array; etag: string; contentType?: string }> } {
  const objects = new Map<string, { bytes: Uint8Array; etag: string; contentType?: string }>();
  const bucket: R2BucketLike = {
    async put(key: string, value: ArrayBuffer | ArrayBufferView | string, options?: R2PutOptionsLike): Promise<R2ObjectLike | null> {
      if (options?.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      const bytes = typeof value === 'string'
        ? new TextEncoder().encode(value)
        : value instanceof ArrayBuffer
          ? new Uint8Array(value.slice(0))
          : new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      const etag = hashBytes(bytes);
      objects.set(key, { bytes, etag, contentType: options?.httpMetadata?.contentType });
      return { key, size: bytes.byteLength, etag, httpMetadata: options?.httpMetadata, customMetadata: options?.customMetadata };
    },
    async get(key: string): Promise<R2ObjectBodyLike | null> {
      const found = objects.get(key);
      if (!found) return null;
      return {
        key,
        size: found.bytes.byteLength,
        etag: found.etag,
        httpMetadata: found.contentType ? { contentType: found.contentType } : undefined,
        async arrayBuffer() {
          return found.bytes.buffer.slice(found.bytes.byteOffset, found.bytes.byteOffset + found.bytes.byteLength) as ArrayBuffer;
        },
      };
    },
    async head(key: string): Promise<R2ObjectLike | null> {
      const found = objects.get(key);
      if (!found) return null;
      return { key, size: found.bytes.byteLength, etag: found.etag };
    },
    async delete(key: string): Promise<void> {
      objects.delete(key);
    },
  };
  return { bucket, objects };
}

function createHostedHarness(dbPath: string, bucket: R2BucketLike, authOverrides: Partial<HostedEnv>) {
  const sqlite = createNodeSqliteStorage(dbPath);
  const store = createHostedWorkspaceStore(sqlite.storage, 'synthetic-test');
  const env: HostedEnv = {
    ASSETS: {
      async fetch() {
        return new Response('<!doctype html><title>Diligent Projects</title><div id="root"></div>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    },
    PROJECTS_WORKSPACE: {
      idFromName: (name) => name,
      get: () => ({
        fetch: (request) => handleWorkspaceApiRequest(store, bucket, 'synthetic-test', request instanceof Request ? request : new Request(request)),
      }),
      getByName: () => ({
        fetch: (request) => handleWorkspaceApiRequest(store, bucket, 'synthetic-test', request instanceof Request ? request : new Request(request)),
      }),
    },
    PROJECTS_FILES: bucket,
    WORKSPACE_ID: 'synthetic-test',
    ...authOverrides,
  };
  return { env, store, close: sqlite.close };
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

async function createSyntheticAccessFixture() {
  const teamDomain = 'https://synthetic-team.cloudflareaccess.com';
  const aud = 'synthetic-aud-tag-12345';
  const key1 = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const key2 = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pub1 = { ...(await crypto.subtle.exportKey('jwk', key1.publicKey)), kid: 'kid-1', alg: 'RS256', use: 'sig' };
  const pub2 = { ...(await crypto.subtle.exportKey('jwk', key2.publicKey)), kid: 'kid-2', alg: 'RS256', use: 'sig' };
  let activeKeys = [pub1];
  let fetchCount = 0;
  const fetcher: typeof fetch = async (input) => {
    fetchCount += 1;
    assert.equal(String(input), `${teamDomain}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: activeKeys }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return {
    teamDomain,
    aud,
    key1,
    key2,
    pub1,
    pub2,
    jwksCache: new Map(),
    fetcher,
    rotateKeys() { activeKeys = [pub1, pub2]; },
    getFetchCount: () => fetchCount,
    env: {
      OWNER_EMAILS: 'owner@synthetic.example',
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    } satisfies Partial<HostedEnv>,
  };
}

function syntheticDrawRecord(jobId: string, options: { locked: boolean; signed?: boolean }): DrawsRecord {
  const digest = 'a'.repeat(64);
  const book: DrawBook = {
    jobId,
    pricing: 'fixed_price',
    taxRateBps: 0,
    customerLabel: 'Synthetic Customer',
    jobLabel: '100 Synthetic Way',
    categories: [{ categoryId: 'structure', name: 'Structure' }],
    lines: [
      {
        lineId: 'framing',
        label: 'Framing',
        categoryId: 'structure',
        approvedCents: 100_000,
        markupBps: 1000,
        manualCostCents: null,
        overrideCostCents: null,
        costCode: null,
        done: false,
      },
    ],
    contingency: { label: 'Contingency', fundedCents: null },
    changeOrders: [],
    bills: [],
    draws: [],
    estimateHistory: [
      { kind: 'accepted', estimateRevision: 2, actor: { kind: 'person' }, at: '2026-12-08T12:00:00.000Z' },
      ...(options.locked ? [] : [{ kind: 'unlocked' as const, actor: { kind: 'person' as const }, at: '2026-12-08T12:10:00.000Z', reason: 'Synthetic edit' }]),
    ],
    ...(options.signed
      ? {
          acceptedPackets: [
            {
              estimateRevision: 2,
              acceptedAt: '2026-12-08T12:00:00.000Z',
              packet: {
                schema: 'estimate-packet/v2',
                digest,
                jobId,
                customerName: 'Synthetic Customer',
                siteLabel: '100 Synthetic Way',
                revision: 2,
                contractorChargeCents: 100_000,
                lines: [],
                incomplete: [],
                specifications: [],
                ownerPaidCosts: [],
                exclusions: [],
                customerFurnished: [],
                ownerObligations: [],
                plans: [],
                scheduleTemplate: null,
                contract: {
                  title: 'Agreement',
                  text: 'Synthetic terms',
                  terms: {
                    pricing: 'fixed_price',
                    costPlusLines: [],
                    contingencyCents: null,
                    taxRateBps: 0,
                  },
                },
              } as never,
            },
          ],
          contract: {
            signings: [
              {
                signingId: 'sig-1',
                estimateRevision: 2,
                packetDigest: digest,
                signedBy: 'Synthetic Owner',
                signedOn: '2026-12-08',
                recordedAt: '2026-12-08T12:01:00.000Z',
                actor: { kind: 'person' },
                requestId: 'req-sign-1',
                document: null,
                void: null,
              },
            ],
          },
        }
      : {}),
  };
  return {
    revision: 1,
    book,
    journal: {},
    history: [{ requestId: 'accept-1', operation: 'estimate.accept', revision: 1, actor: { kind: 'person' }, at: '2026-12-08T12:00:00.000Z' }],
  };
}

test('fail-closed: hosted Worker refuses API requests with 503 when Cloudflare Access is not configured and exposes no passphrase login route', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-projects-failclosed-'));
  const { bucket } = createMemoryR2();
  const harness = createHostedHarness(join(dir, 'workspace.sqlite'), bucket, {});
  try {
    const health = await handleHostedFetch(new Request('https://projects.synthetic.test/api/health'), harness.env);
    assert.equal(health.status, 200);
    assert.equal((await health.json() as { authConfigured: boolean }).authConfigured, false);

    const session = await handleHostedFetch(new Request('https://projects.synthetic.test/api/auth/session'), harness.env);
    assert.equal(session.status, 503);
    assert.equal((await session.json() as { error: string }).error, 'auth_not_configured');

    // Network passphrase login and session-cookie logout endpoints do not exist (405 method_not_allowed).
    const postSession = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test' },
        body: JSON.stringify({ email: 'owner@synthetic.example', password: 'synthetic-password' }),
      }),
      harness.env,
    );
    assert.equal(postSession.status, 405);
    assert.equal((await postSession.json() as { error: string }).error, 'method_not_allowed');

    const deleteSession = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/auth/session', {
        method: 'DELETE',
        headers: { origin: 'https://projects.synthetic.test' },
      }),
      harness.env,
    );
    assert.equal(deleteSession.status, 405);

    const list = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/operations/job.list', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test' },
        body: JSON.stringify({ input: {}, actor: { kind: 'person' } }),
      }),
      harness.env,
    );
    assert.equal(list.status, 503);
    const listBody = await list.json() as { ok: boolean; error: { code: string } };
    assert.equal(listBody.ok, false);
    assert.equal(listBody.error.code, 'auth_not_configured');
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Cloudflare Access auth, CSRF protection, write-once R2 documents, replay/conflict, and SQLite restart durability', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-projects-access-flow-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const { bucket } = createMemoryR2();
  const access = await createSyntheticAccessFixture();
  const nowMs = Date.UTC(2026, 11, 8, 14, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const authOptions = { nowMs, fetcher: access.fetcher, jwksCache: access.jwksCache };

  const ownerJwt = await signRs256Jwt(access.key1.privateKey, 'kid-1', {
    iss: access.teamDomain,
    aud: [access.aud],
    email: 'OWNER@synthetic.example',
    sub: 'user-owner',
    iat: nowSec - 60,
    exp: nowSec + 600,
  });

  let harness = createHostedHarness(dbPath, bucket, access.env);

  try {
    // 1. Static SPA shell still loads cleanly from ASSETS.
    const page = await handleHostedFetch(new Request('https://projects.synthetic.test/'), harness.env, authOptions);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Diligent Projects/);

    // 2. Unauthenticated GET /api/auth/session reports Cloudflare Access mode without credentials.
    const unauthSession = await handleHostedFetch(new Request('https://projects.synthetic.test/api/auth/session'), harness.env, authOptions);
    assert.equal(unauthSession.status, 200);
    assert.deepEqual(await unauthSession.json(), { authenticated: false, mode: 'cloudflare_access' });

    // 3. Unauthenticated data access is refused with 401.
    const anonJobs = await handleHostedFetch(new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1'), harness.env, authOptions);
    assert.equal(anonJobs.status, 401);
    assert.equal((await anonJobs.json() as { error: string }).error, 'unauthorized');

    // 4. Cross-origin CSRF POST is refused with 403 before touching auth or store.
    const csrfAttempt = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/operations/job.create', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.synthetic.example',
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify({ actor: { kind: 'person' }, input: { jobId: 'SYN-CSRF' } }),
      }),
      harness.env,
      authOptions,
    );
    assert.equal(csrfAttempt.status, 403);
    assert.equal((await csrfAttempt.json() as { error: string }).error, 'foreign_origin');

    // 5. Non-owner Access identity is refused with 403 forbidden; bad audience / expired token refused with 401.
    const nonOwnerJwt = await signRs256Jwt(access.key1.privateKey, 'kid-1', {
      iss: access.teamDomain,
      aud: [access.aud],
      email: 'stranger@synthetic.example',
      sub: 'user-stranger',
      iat: nowSec - 60,
      exp: nowSec + 600,
    });
    const forbidden = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/operations/job.list', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': nonOwnerJwt,
        },
        body: JSON.stringify({ input: {}, actor: { kind: 'person' } }),
      }),
      harness.env,
      authOptions,
    );
    assert.equal(forbidden.status, 403);
    assert.equal((await forbidden.json() as { error: { code: string } }).error.code, 'forbidden');

    const wrongAudJwt = await signRs256Jwt(access.key1.privateKey, 'kid-1', {
      iss: access.teamDomain,
      aud: ['other-app-aud'],
      email: 'owner@synthetic.example',
      iat: nowSec - 60,
      exp: nowSec + 600,
    });
    assert.equal(
      (await handleHostedFetch(
        new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1', { headers: { 'cf-access-jwt-assertion': wrongAudJwt } }),
        harness.env,
        authOptions,
      )).status,
      401,
    );

    const expiredJwt = await signRs256Jwt(access.key1.privateKey, 'kid-1', {
      iss: access.teamDomain,
      aud: [access.aud],
      email: 'owner@synthetic.example',
      iat: nowSec - 1200,
      exp: nowSec - 600,
    });
    assert.equal(
      (await handleHostedFetch(
        new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1', { headers: { 'cf-access-jwt-assertion': expiredJwt } }),
        harness.env,
        authOptions,
      )).status,
      401,
    );

    // 6. CF_Authorization cookie works for authenticated session discovery.
    const cookieSession = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/auth/session', {
        headers: { cookie: `CF_Authorization=${ownerJwt}` },
      }),
      harness.env,
      authOptions,
    );
    assert.equal(cookieSession.status, 200);
    assert.deepEqual(await cookieSession.json(), {
      authenticated: true,
      mode: 'cloudflare_access',
      owner: { email: 'owner@synthetic.example' },
      workspaceId: 'synthetic-test',
    });
    assert.equal(access.getFetchCount(), 1);

    // 7. Create a synthetic job via the shared catalog route (same as NewJobDialog).
    const createResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/operations/job.create', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify({
          actor: { kind: 'person' },
          input: {
            jobId: 'SYN-CF-1',
            customerName: 'Synthetic Birch Homes',
            customerPhone: '555-0199',
            siteLabel: '100 Synthetic Cedar Way',
          },
        }),
      }),
      harness.env,
      authOptions,
    );
    assert.equal(createResp.status, 200);
    const created = await createResp.json() as { ok: true; result: { revision: number; snapshot: JobSnapshot } };
    assert.equal(created.ok, true);
    assert.equal(created.result.revision, 1);

    // 8. Non-integer JSON number (1.0) is refused BEFORE JSON.parse, matching server/local-api.ts.
    const badNum = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/draft', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: '{"opId":"op-bad-num","baseRevision":1.0,"snapshot":{}}',
      }),
      harness.env,
      authOptions,
    );
    assert.equal(badNum.status, 400);
    assert.equal((await badNum.json() as { error: string }).error, 'invalid_input');

    // 9. Upload a synthetic plan document to R2 and verify write-once immutable ID protection.
    const planBytes = Buffer.from('Synthetic floor plan sheet A1\n', 'utf8');
    const docUpload = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/documents', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify({
          document: { id: 'plan-a1', name: 'synthetic-plan-a1.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' },
          bytesBase64: planBytes.toString('base64'),
        }),
      }),
      harness.env,
      authOptions,
    );
    assert.equal(docUpload.status, 200);
    const uploadedDoc = (await docUpload.json() as { document: JobSnapshot['documents'][number] }).document;
    assert.equal(uploadedDoc.sha256, hashBytes(planBytes));
    assert.equal(uploadedDoc.byteLength, planBytes.byteLength);

    // Reusing the same document ID with different bytes is refused (409 document_id_exists).
    const docConflict = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/documents', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify({
          document: { id: 'plan-a1', name: 'synthetic-plan-a1.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' },
          bytesBase64: Buffer.from('DIFFERENT BYTES', 'utf8').toString('base64'),
        }),
      }),
      harness.env,
      authOptions,
    );
    assert.equal(docConflict.status, 409);
    assert.equal((await docConflict.json() as { code: string }).code, 'document_id_exists');

    // Orphaned R2 object collision: pre-populate R2 without a SQLite metadata row, then attempt to upload different bytes.
    await bucket.put('synthetic-test/documents/SYN-CF-1/orphan-doc', Buffer.from('Original orphan bytes', 'utf8'));
    const orphanConflict = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/documents', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify({
          document: { id: 'orphan-doc', name: 'orphan.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' },
          bytesBase64: Buffer.from('Replacement bytes should be refused', 'utf8').toString('base64'),
        }),
      }),
      harness.env,
      authOptions,
    );
    assert.equal(orphanConflict.status, 409);
    assert.equal((await orphanConflict.json() as { code: string }).code, 'document_id_exists');
    // Verify original R2 object bytes were NOT overwritten.
    const orphanRead = await bucket.get('synthetic-test/documents/SYN-CF-1/orphan-doc');
    assert.equal(new TextDecoder().decode(await orphanRead!.arrayBuffer()), 'Original orphan bytes');

    // 10. Save an Estimate draft + attached plan via the app's exact whole-snapshot sync route (/api/jobs/:jobId/draft).
    const startedDraft = deriveDraft(starterTemplate, 'SYN-CF-1');
    const firstLineId = startedDraft.lines[0]!.lineId;
    const editedDraft = setQuantityThousandths(startedDraft, firstLineId, 12_500);
    const nextSnapshot: JobSnapshot = {
      ...created.result.snapshot,
      draft: editedDraft,
      documents: [uploadedDoc],
    };

    const syncResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/draft', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify({ opId: 'op-save-rev-2', baseRevision: 1, snapshot: nextSnapshot }),
      }),
      harness.env,
      authOptions,
    );
    assert.equal(syncResp.status, 200);
    const ack = await syncResp.json() as { status: string; revision: number; opId: string };
    assert.equal(ack.status, 'accepted');
    assert.equal(ack.revision, 2);

    // 11. Idempotent replay with the same opId + payload returns revision 2 without creating revision 3.
    const replayResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/draft', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify({ opId: 'op-save-rev-2', baseRevision: 1, snapshot: nextSnapshot }),
      }),
      harness.env,
      authOptions,
    );
    assert.equal(replayResp.status, 200);
    assert.equal((await replayResp.json() as { revision: number }).revision, 2);

    // 12. Reusing opId with a modified snapshot is refused (409 op_id_content_mismatch).
    const mismatchResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/draft', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify({
          opId: 'op-save-rev-2',
          baseRevision: 1,
          snapshot: { ...nextSnapshot, customerName: 'Tampered Name' },
        }),
      }),
      harness.env,
      authOptions,
    );
    assert.equal(mismatchResp.status, 409);
    assert.equal((await mismatchResp.json() as { reason: string }).reason, 'op_id_content_mismatch');

    // 13. Conflicting edit at stale baseRevision 1 is refused (409 conflict) with saved revision 2 prior.
    const conflictResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/draft', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': ownerJwt,
        },
        body: JSON.stringify({
          opId: 'op-stale-edit',
          baseRevision: 1,
          snapshot: { ...nextSnapshot, customerName: 'Competing Edit' },
        }),
      }),
      harness.env,
      authOptions,
    );
    assert.equal(conflictResp.status, 409);
    const conflictBody = await conflictResp.json() as { status: string; reason: string; serverRevision: number };
    assert.equal(conflictBody.status, 'conflict');
    assert.equal(conflictBody.reason, 'stale_base_revision');
    assert.equal(conflictBody.serverRevision, 2);

    // 14. Key rotation: token signed with new kid-2 triggers one JWKS refresh and succeeds.
    access.rotateKeys();
    const rotatedJwt = await signRs256Jwt(access.key2.privateKey, 'kid-2', {
      iss: access.teamDomain,
      aud: [access.aud],
      email: 'owner@synthetic.example',
      iat: nowSec - 10,
      exp: nowSec + 600,
    });
    const rotatedResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/auth/session', {
        headers: { 'cf-access-jwt-assertion': rotatedJwt },
      }),
      harness.env,
      authOptions,
    );
    assert.equal(rotatedResp.status, 200);
    assert.equal((await rotatedResp.json() as { authenticated: boolean; mode: string }).mode, 'cloudflare_access');
    assert.equal(access.getFetchCount(), 2);
  } finally {
    harness.close();
  }

  // 15. DURABILITY PROOF: reopen a brand-new SQLite handle against the persisted file (simulating DO eviction/cold restart).
  harness = createHostedHarness(dbPath, bucket, access.env);
  try {
    const reopened = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1', {
        headers: { 'cf-access-jwt-assertion': ownerJwt },
      }),
      harness.env,
      authOptions,
    );
    assert.equal(reopened.status, 200);
    const job = await reopened.json() as { revision: number; snapshot: JobSnapshot };
    assert.equal(job.revision, 2);
    assert.equal(job.snapshot.customerName, 'Synthetic Birch Homes');
    assert.equal(job.snapshot.draft?.lines[0]?.quantityThousandths, 12_500);
    assert.equal(job.snapshot.documents.length, 1);
    assert.equal(job.snapshot.documents[0]?.id, 'plan-a1');

    // Download verified document bytes from R2 after restart.
    const download = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/documents/plan-a1', {
        headers: { 'cf-access-jwt-assertion': ownerJwt },
      }),
      harness.env,
      authOptions,
    );
    assert.equal(download.status, 200);
    assert.equal(await download.text(), 'Synthetic floor plan sheet A1\n');

    // Tampering with R2 bytes is caught by SHA-256 verification and refused (500 document_integrity_mismatch).
    const r2Key = 'synthetic-test/documents/SYN-CF-1/plan-a1';
    await bucket.put(r2Key, 'CORRUPTED BYTES');
    const tamperedDownload = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/documents/plan-a1', {
        headers: { 'cf-access-jwt-assertion': ownerJwt },
      }),
      harness.env,
      authOptions,
    );
    assert.equal(tamperedDownload.status, 500);
    assert.equal((await tamperedDownload.json() as { code: string }).code, 'document_integrity_mismatch');
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared catalog parity: hosted catalog matches local catalog definitions, shares validation/lock/stage rules, and fails closed on unhosted ops', () => {
  const localByName = new Map(catalogView().map((entry) => [entry.name, entry]));
  const hostedEntries = hostedCatalogView();

  assert.equal(hostedEntries.length, HOSTED_OPERATION_ALLOWLIST.size);
  for (const hosted of hostedEntries) {
    const local = localByName.get(hosted.name);
    assert.ok(local, `hosted operation ${hosted.name} must exist in the shared catalog`);
    assert.deepEqual(hosted, local, `hosted operation ${hosted.name} must match the shared catalog definition without drift`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'cf-projects-shared-rules-'));
  const sqlite = createNodeSqliteStorage(join(dir, 'workspace.sqlite'));
  const store = createHostedWorkspaceStore(sqlite.storage, 'synthetic-rules');
  const drawsMap = new Map<string, DrawsRecord>();
  const catalog = createHostedCatalog({
    drawsFor: () => ({
      read: (jobId) => drawsMap.get(jobId) ?? null,
      jobIds: () => [...drawsMap.keys()],
    }),
  });
  const actor = { kind: 'person' as const };
  const now = () => '2026-12-08T14:00:00.000Z';

  try {
    // 1. job.create fixes rough-bid-starter and rejects unknown templateId (matching local catalog).
    const badCreate = catalog.runOperation(store, 'job.create', { jobId: 'SYN-DRIFT-1', templateId: 'other' }, actor, now);
    assert.equal(badCreate.ok, false);
    if (!badCreate.ok) assert.equal(badCreate.error.code, 'invalid_input');

    const created = catalog.runOperation(store, 'job.create', {
      jobId: 'SYN-DRIFT-1',
      customerName: 'Synthetic Customer',
      siteLabel: '100 Synthetic Way',
    }, actor, now);
    assert.equal(created.ok, true);
    if (created.ok) {
      assert.equal((created.result as { snapshot: JobSnapshot }).snapshot.templateId, 'rough-bid-starter');
    }

    // 2. Start estimate and check estimate.put_line markupBps schema/behavior matches local catalog (no hosted-only cap).
    const started = catalog.runOperation(store, 'estimate.start', {
      jobId: 'SYN-DRIFT-1',
      baseRevision: 1,
      requestId: 'req-start',
    }, actor, now);
    assert.equal(started.ok, true);
    const rev2 = started.ok ? (started.result as { snapshot: JobSnapshot }).snapshot : null;
    assert.ok(rev2?.draft);
    const firstLineId = rev2.draft.lines[0]!.lineId;

    const putLineOk = catalog.runOperation(store, 'estimate.put_line', {
      jobId: 'SYN-DRIFT-1',
      baseRevision: 2,
      requestId: 'req-markup',
      lineId: firstLineId,
      markupBps: 1500,
    }, actor, now);
    assert.equal(putLineOk.ok, true);

    const putLineSchema = hostedEntries.find((entry) => entry.name === 'estimate.put_line')?.inputSchema as {
      properties: { markupBps: Record<string, unknown> };
    };
    assert.equal(Object.hasOwn(putLineSchema.properties.markupBps, 'maximum'), false);

    // 3. Prospect reads match local catalog refusal codes: schedule.read -> 404 unknown_schedule, draws.get_book -> 409 estimate_not_accepted.
    const schedRead = catalog.runOperation(store, 'schedule.read', { jobId: 'SYN-DRIFT-1' }, actor, now);
    assert.equal(schedRead.ok, false);
    if (!schedRead.ok) {
      assert.equal(schedRead.error.code, 'unknown_schedule');
      assert.equal(catalog.httpStatus(schedRead), 404);
    }

    const drawsRead = catalog.runOperation(store, 'draws.get_book', { jobId: 'SYN-DRIFT-1' }, actor, now);
    assert.equal(drawsRead.ok, false);
    if (!drawsRead.ok) {
      assert.equal(drawsRead.error.code, 'estimate_not_accepted');
      assert.equal(catalog.httpStatus(drawsRead), 409);
    }

    // 4. Shared estimate locking rule: once Draw book port reports accepted/locked, edits and proposal writes refuse with 409 estimate_locked, while rename_line still succeeds.
    drawsMap.set('SYN-DRIFT-1', syntheticDrawRecord('SYN-DRIFT-1', { locked: true }));

    const lockedEdit = catalog.runOperation(store, 'estimate.put_line', {
      jobId: 'SYN-DRIFT-1',
      baseRevision: 3,
      requestId: 'req-locked-edit',
      lineId: firstLineId,
      unitCostCents: 50_000,
    }, actor, now);
    assert.equal(lockedEdit.ok, false);
    if (!lockedEdit.ok) {
      assert.equal(lockedEdit.error.code, 'estimate_locked');
      assert.equal(catalog.httpStatus(lockedEdit), 409);
    }

    const lockedProposal = catalog.runOperation(store, 'proposal.set_overview', {
      jobId: 'SYN-DRIFT-1',
      baseRevision: 3,
      requestId: 'req-locked-proposal',
      overview: 'Cannot edit while locked',
    }, actor, now);
    assert.equal(lockedProposal.ok, false);
    if (!lockedProposal.ok) assert.equal(lockedProposal.error.code, 'estimate_locked');

    const latestJob = store.readJob('SYN-DRIFT-1')!;
    assert.throws(
      () => catalog.saveAppSnapshot(store, 'SYN-DRIFT-1', {
        opId: 'op-locked-sync',
        baseRevision: 3,
        snapshot: {
          ...latestJob.snapshot,
          draft: setQuantityThousandths(latestJob.snapshot.draft!, firstLineId, 99_000),
        },
      }, actor, now),
      (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'estimate_locked',
    );

    const lockedRename = catalog.runOperation(store, 'estimate.rename_line', {
      jobId: 'SYN-DRIFT-1',
      baseRevision: 3,
      requestId: 'req-locked-rename',
      lineId: firstLineId,
      name: 'Renamed While Locked',
    }, actor, now);
    assert.equal(lockedRename.ok, true);

    // 5. Shared job.list stage derivation reads Draw book standing (Prospect, Accepted, Signed, Warranty).
    assert.equal(catalog.runOperation(store, 'job.create', { jobId: 'SYN-PROSPECT', customerName: 'P', siteLabel: 'S' }, actor, now).ok, true);
    assert.equal(catalog.runOperation(store, 'job.create', { jobId: 'SYN-SIGNED', customerName: 'S', siteLabel: 'S' }, actor, now).ok, true);
    drawsMap.set('SYN-SIGNED', syntheticDrawRecord('SYN-SIGNED', { locked: true, signed: true }));

    const listed = catalog.runOperation(store, 'job.list', {}, actor, now);
    assert.equal(listed.ok, true);
    if (listed.ok) {
      const jobs = (listed.result as { jobs: Array<{ jobId: string; stage: string }> }).jobs;
      const stageById = new Map(jobs.map((entry) => [entry.jobId, entry.stage]));
      assert.equal(stageById.get('SYN-PROSPECT'), 'prospect');
      assert.equal(stageById.get('SYN-DRIFT-1'), 'accepted');
      assert.equal(stageById.get('SYN-SIGNED'), 'signed');
    }

    // 6. Operations outside the narrow hosted allowlist fail closed with 501 operation_not_hosted_yet.
    for (const unhostedName of ['draws.issue_draw', 'billing.issue_invoice', 'document.attach', 'theme.save']) {
      const refused = catalog.runOperation(store, unhostedName, {}, actor, now);
      assert.equal(refused.ok, false);
      if (!refused.ok) {
        assert.equal(refused.error.code, 'operation_not_hosted_yet');
        assert.equal(catalog.httpStatus(refused), 501);
      }
    }
  } finally {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('draws.get_book preserves typed DrawsError and store_damaged refusals on malformed or unreadable stored books', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-projects-draws-read-errors-'));
  const actor = { kind: 'person' as const };
  const now = () => '2026-12-08T03:00:00.000Z';

  try {
    // 1. Local disk store path: a stored draws.json book whose line totals overflow safe integer math
    //    must return a typed 422 amount_out_of_range refusal instead of throwing an uncaught DrawsError.
    const localStore = createJobStore(join(dir, 'local'));
    const created = runOperation(localStore, 'job.create', { jobId: 'SYN-READ-ERR', customerName: 'Synthetic Customer', siteLabel: '100 Way' }, actor, now);
    assert.equal(created.ok, true);
    const started = runOperation(localStore, 'estimate.start', { jobId: 'SYN-READ-ERR', baseRevision: 1, requestId: 'req-start' }, actor, now);
    assert.equal(started.ok, true);
    const taxed = runOperation(localStore, 'estimate.set_tax_rate', { jobId: 'SYN-READ-ERR', baseRevision: 2, requestId: 'req-tax', taxRateBps: 0 }, actor, now);
    assert.equal(taxed.ok, true);
    assert.ok(taxed.ok);
    const draft = (taxed.result as { snapshot: JobSnapshot }).snapshot.draft!;
    let rev = 3;
    for (let i = 0; i < draft.lines.length; i += 1) {
      const priced = runOperation(localStore, 'estimate.set_manual_cost', {
        jobId: 'SYN-READ-ERR',
        baseRevision: rev,
        requestId: `req-cost-${i}`,
        lineId: draft.lines[i]!.lineId,
        manualCostCents: 10_000,
      }, actor, now);
      assert.equal(priced.ok, true);
      if (priced.ok) rev = (priced.result as { revision: number }).revision;
    }
    const accepted = runOperation(localStore, 'estimate.accept', { jobId: 'SYN-READ-ERR', estimateRevision: rev, requestId: 'req-accept' }, actor, now);
    assert.equal(accepted.ok, true);

    const drawsPath = join(dir, 'local', 'draws.json');
    const savedDb = JSON.parse(readFileSync(drawsPath, 'utf8')) as {
      jobs: Record<string, { book: { lines: Array<{ approvedCents: number }> } }>;
    };
    savedDb.jobs['SYN-READ-ERR']!.book.lines[0]!.approvedCents = Number.MAX_SAFE_INTEGER;
    savedDb.jobs['SYN-READ-ERR']!.book.lines[1]!.approvedCents = Number.MAX_SAFE_INTEGER;
    writeFileSync(drawsPath, JSON.stringify(savedDb));

    const localOverflow = runOperation(localStore, 'draws.get_book', { jobId: 'SYN-READ-ERR' }, actor, now);
    assert.equal(localOverflow.ok, false);
    if (!localOverflow.ok) {
      assert.equal(localOverflow.error.code, 'amount_out_of_range');
      assert.equal(httpStatus(localOverflow), 422);
    }

    // 2. Shared hosted catalog path surfaces the exact same typed 422 amount_out_of_range refusal.
    const sqlite = createNodeSqliteStorage(join(dir, 'hosted.sqlite'));
    try {
      const hostedStore = createHostedWorkspaceStore(sqlite.storage, 'synthetic-draws-err');
      const overflowRecord = syntheticDrawRecord('SYN-READ-ERR', { locked: true });
      overflowRecord.book.lines = [
        { ...overflowRecord.book.lines[0]!, lineId: 'line-a', approvedCents: Number.MAX_SAFE_INTEGER },
        { ...overflowRecord.book.lines[0]!, lineId: 'line-b', approvedCents: Number.MAX_SAFE_INTEGER },
      ];
      const hostedCatalog = createHostedCatalog({
        drawsFor: () => ({
          read: (jobId) => (jobId === 'SYN-READ-ERR' ? overflowRecord : null),
          jobIds: () => ['SYN-READ-ERR'],
        }),
      });
      const hostedOverflow = hostedCatalog.runOperation(hostedStore, 'draws.get_book', { jobId: 'SYN-READ-ERR' }, actor, now);
      assert.equal(hostedOverflow.ok, false);
      if (!hostedOverflow.ok) {
        assert.equal(hostedOverflow.error.code, 'amount_out_of_range');
        assert.equal(hostedCatalog.httpStatus(hostedOverflow), 422);
      }
    } finally {
      sqlite.close();
    }

    // 3. Unreadable / corrupt draws.json continues to return 503 store_damaged.
    writeFileSync(drawsPath, '{not-valid-json');
    const damaged = runOperation(localStore, 'draws.get_book', { jobId: 'SYN-READ-ERR' }, actor, now);
    assert.equal(damaged.ok, false);
    if (!damaged.ok) {
      assert.equal(damaged.error.code, 'store_damaged');
      assert.equal(httpStatus(damaged), 503);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
