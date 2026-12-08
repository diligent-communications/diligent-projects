import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { deriveDraft, setQuantityThousandths } from '../src/estimate/model.ts';
import { starterTemplate } from '../src/estimate/templates.ts';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import { hashBytes } from '../server/job-store-types.ts';
import { hashPassword, SESSION_COOKIE_NAME } from './auth.ts';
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

test('fail-closed: hosted Worker refuses all API data requests with 503 when auth is not configured', async () => {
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

test('owner session auth: verifies PBKDF2 login, sets HttpOnly cookie, refuses unauthenticated/tampered/expired/CSRF calls, and persists a synthetic job + Estimate across SQLite restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-projects-session-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const { bucket } = createMemoryR2();
  const passphrase = 'synthetic-owner-passphrase-2026!';
  const passwordHash = await hashPassword(passphrase);
  const authEnv: Partial<HostedEnv> = {
    OWNER_EMAILS: 'owner@synthetic.example',
    OWNER_PASSWORD_HASH: passwordHash,
    SESSION_SIGNING_SECRET: 'synthetic-hmac-signing-secret-at-least-32-bytes-long',
    SESSION_TTL_SECONDS: '3600',
  };

  let harness = createHostedHarness(dbPath, bucket, authEnv);
  let sessionCookie = '';

  try {
    // 1. Static SPA shell still loads cleanly from ASSETS.
    const page = await handleHostedFetch(new Request('https://projects.synthetic.test/'), harness.env);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Diligent Projects/);

    // 2. Unauthenticated data access is refused with 401.
    const anonJobs = await handleHostedFetch(new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1'), harness.env);
    assert.equal(anonJobs.status, 401);
    assert.equal((await anonJobs.json() as { error: string }).error, 'unauthorized');

    // 3. Cross-origin CSRF POST is refused with 403 before touching auth or store.
    const csrfAttempt = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.synthetic.example' },
        body: JSON.stringify({ email: 'owner@synthetic.example', password: passphrase }),
      }),
      harness.env,
    );
    assert.equal(csrfAttempt.status, 403);
    assert.equal((await csrfAttempt.json() as { error: string }).error, 'foreign_origin');

    // 4. Wrong passphrase & non-owner email are refused with 401.
    for (const bad of [
      { email: 'owner@synthetic.example', password: 'wrong-passphrase-value' },
      { email: 'stranger@synthetic.example', password: passphrase },
    ]) {
      const denied = await handleHostedFetch(
        new Request('https://projects.synthetic.test/api/auth/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test' },
          body: JSON.stringify(bad),
        }),
        harness.env,
      );
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get('set-cookie'), null);
    }

    // 5. Valid owner login establishes signed HttpOnly Secure SameSite=Lax cookie.
    const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
    const login = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/auth/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test' },
        body: JSON.stringify({ email: 'OWNER@synthetic.example', password: passphrase }),
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(login.status, 200);
    const setCookie = login.headers.get('set-cookie') ?? '';
    assert.match(setCookie, new RegExp(`^${SESSION_COOKIE_NAME}=v1\\.`));
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Secure/);
    sessionCookie = setCookie.split(';')[0]!;

    // 6. Tampered cookie and expired cookie are refused with 401.
    const tampered = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1', {
        headers: { cookie: `${sessionCookie}tampered` },
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(tampered.status, 401);

    const expired = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1', {
        headers: { cookie: sessionCookie },
      }),
      harness.env,
      { nowMs: nowMs + 3601 * 1000 },
    );
    assert.equal(expired.status, 401);

    // 7. Create a synthetic job via the real catalog route (same as NewJobDialog).
    const createResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/operations/job.create', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test', cookie: sessionCookie },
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
      { nowMs },
    );
    assert.equal(createResp.status, 200);
    const created = await createResp.json() as { ok: true; result: { revision: number; snapshot: JobSnapshot } };
    assert.equal(created.ok, true);
    assert.equal(created.result.revision, 1);

    // 8. Non-integer JSON number (1.0) is refused BEFORE JSON.parse, matching server/local-api.ts.
    const badNum = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test', cookie: sessionCookie },
        body: '{"opId":"op-bad-num","baseRevision":1.0,"snapshot":{}}',
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(badNum.status, 400);
    assert.equal((await badNum.json() as { error: string }).error, 'invalid_input');

    // 9. Upload a synthetic plan document to R2 and verify immutable ID protection.
    const planBytes = Buffer.from('Synthetic floor plan sheet A1\n', 'utf8');
    const docUpload = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test', cookie: sessionCookie },
        body: JSON.stringify({
          document: { id: 'plan-a1', name: 'synthetic-plan-a1.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' },
          bytesBase64: planBytes.toString('base64'),
        }),
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(docUpload.status, 200);
    const uploadedDoc = (await docUpload.json() as { document: JobSnapshot['documents'][number] }).document;
    assert.equal(uploadedDoc.sha256, hashBytes(planBytes));
    assert.equal(uploadedDoc.byteLength, planBytes.byteLength);

    // Reusing the same document ID with different bytes is refused (409 document_id_exists).
    const docConflict = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test', cookie: sessionCookie },
        body: JSON.stringify({
          document: { id: 'plan-a1', name: 'synthetic-plan-a1.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' },
          bytesBase64: Buffer.from('DIFFERENT BYTES', 'utf8').toString('base64'),
        }),
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(docConflict.status, 409);
    assert.equal((await docConflict.json() as { code: string }).code, 'document_id_exists');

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
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test', cookie: sessionCookie },
        body: JSON.stringify({ opId: 'op-save-rev-2', baseRevision: 1, snapshot: nextSnapshot }),
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(syncResp.status, 200);
    const ack = await syncResp.json() as { status: string; revision: number; opId: string };
    assert.equal(ack.status, 'accepted');
    assert.equal(ack.revision, 2);

    // 11. Idempotent replay with the same opId + payload returns revision 2 without creating revision 3.
    const replayResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test', cookie: sessionCookie },
        body: JSON.stringify({ opId: 'op-save-rev-2', baseRevision: 1, snapshot: nextSnapshot }),
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(replayResp.status, 200);
    assert.equal((await replayResp.json() as { revision: number }).revision, 2);

    // 12. Reusing opId with a modified snapshot is refused (409 op_id_content_mismatch).
    const mismatchResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test', cookie: sessionCookie },
        body: JSON.stringify({
          opId: 'op-save-rev-2',
          baseRevision: 1,
          snapshot: { ...nextSnapshot, customerName: 'Tampered Name' },
        }),
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(mismatchResp.status, 409);
    assert.equal((await mismatchResp.json() as { reason: string }).reason, 'op_id_content_mismatch');

    // 13. Conflicting edit at stale baseRevision 1 is refused (409 conflict) with saved revision 2 prior.
    const conflictResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test', cookie: sessionCookie },
        body: JSON.stringify({
          opId: 'op-stale-edit',
          baseRevision: 1,
          snapshot: { ...nextSnapshot, customerName: 'Competing Edit' },
        }),
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(conflictResp.status, 409);
    const conflictBody = await conflictResp.json() as { status: string; reason: string; serverRevision: number };
    assert.equal(conflictBody.status, 'conflict');
    assert.equal(conflictBody.reason, 'stale_base_revision');
    assert.equal(conflictBody.serverRevision, 2);

    // 14. Out-of-slice operation returns honest 501 operation_not_hosted_yet.
    const unhosted = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/operations/draws.issue_draw', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://projects.synthetic.test', cookie: sessionCookie },
        body: JSON.stringify({ actor: { kind: 'person' }, input: {} }),
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(unhosted.status, 501);
    assert.equal((await unhosted.json() as { error: { code: string } }).error.code, 'operation_not_hosted_yet');
  } finally {
    harness.close();
  }

  // 15. DURABILITY PROOF: reopen a brand-new SQLite handle against the persisted file (simulating DO eviction/cold restart).
  harness = createHostedHarness(dbPath, bucket, authEnv);
  try {
    const nowMs = Date.UTC(2026, 11, 8, 12, 5, 0);
    const reopened = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1', {
        headers: { cookie: sessionCookie },
      }),
      harness.env,
      { nowMs },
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
        headers: { cookie: sessionCookie },
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(download.status, 200);
    assert.equal(await download.text(), 'Synthetic floor plan sheet A1\n');

    // Tampering with R2 bytes is caught by SHA-256 verification and refused (500 document_integrity_mismatch).
    const r2Key = 'synthetic-test/documents/SYN-CF-1/plan-a1';
    bucket.put(r2Key, 'CORRUPTED BYTES');
    const tamperedDownload = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1/documents/plan-a1', {
        headers: { cookie: sessionCookie },
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(tamperedDownload.status, 500);
    assert.equal((await tamperedDownload.json() as { code: string }).code, 'document_integrity_mismatch');

    // Sign out clears the cookie.
    const logout = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/auth/session', {
        method: 'DELETE',
        headers: { origin: 'https://projects.synthetic.test', cookie: sessionCookie },
      }),
      harness.env,
      { nowMs },
    );
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/);
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Cloudflare Access JWT auth: verifies RS256 JWKS signatures, key rotation, audience/issuer/expiry, and refuses non-owner emails with 403', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-projects-access-'));
  const { bucket } = createMemoryR2();
  const teamDomain = 'https://synthetic-team.cloudflareaccess.com';
  const aud = 'synthetic-aud-tag-12345';

  // Generate two real RSA-2048 keypairs to test verification and JWKS key rotation.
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
  const mockJwksFetch: typeof fetch = async (input) => {
    fetchCount += 1;
    assert.equal(String(input), `${teamDomain}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: activeKeys }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const jwksCache = new Map();
  const nowMs = Date.UTC(2026, 11, 8, 14, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);

  const harness = createHostedHarness(join(dir, 'workspace.sqlite'), bucket, {
    OWNER_EMAILS: 'owner@synthetic.example',
    CF_ACCESS_TEAM_DOMAIN: teamDomain,
    CF_ACCESS_AUD: aud,
  });

  try {
    // Valid owner JWT passes and reads job.list.
    const validJwt = await signRs256Jwt(key1.privateKey, 'kid-1', {
      iss: teamDomain,
      aud: [aud],
      email: 'owner@synthetic.example',
      sub: 'user-owner',
      iat: nowSec - 60,
      exp: nowSec + 600,
    });
    const okResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/operations/job.list', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://projects.synthetic.test',
          'cf-access-jwt-assertion': validJwt,
        },
        body: JSON.stringify({ input: {}, actor: { kind: 'person' } }),
      }),
      harness.env,
      { nowMs, fetcher: mockJwksFetch, jwksCache },
    );
    assert.equal(okResp.status, 200);
    assert.equal((await okResp.json() as { ok: boolean }).ok, true);
    assert.equal(fetchCount, 1);

    // Valid JWT for a non-owner email is refused with 403 forbidden.
    const nonOwnerJwt = await signRs256Jwt(key1.privateKey, 'kid-1', {
      iss: teamDomain,
      aud: [aud],
      email: 'intruder@synthetic.example',
      sub: 'user-intruder',
      iat: nowSec - 60,
      exp: nowSec + 600,
    });
    const forbiddenResp = await handleHostedFetch(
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
      { nowMs, fetcher: mockJwksFetch, jwksCache },
    );
    assert.equal(forbiddenResp.status, 403);
    assert.equal((await forbiddenResp.json() as { error: { code: string } }).error.code, 'forbidden');

    // Wrong audience is refused with 401.
    const wrongAudJwt = await signRs256Jwt(key1.privateKey, 'kid-1', {
      iss: teamDomain,
      aud: ['other-app-aud'],
      email: 'owner@synthetic.example',
      iat: nowSec - 60,
      exp: nowSec + 600,
    });
    const wrongAudResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1', {
        headers: { 'cf-access-jwt-assertion': wrongAudJwt },
      }),
      harness.env,
      { nowMs, fetcher: mockJwksFetch, jwksCache },
    );
    assert.equal(wrongAudResp.status, 401);

    // Expired JWT is refused with 401.
    const expiredJwt = await signRs256Jwt(key1.privateKey, 'kid-1', {
      iss: teamDomain,
      aud: [aud],
      email: 'owner@synthetic.example',
      iat: nowSec - 1200,
      exp: nowSec - 600,
    });
    const expiredResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/jobs/SYN-CF-1', {
        headers: { 'cf-access-jwt-assertion': expiredJwt },
      }),
      harness.env,
      { nowMs, fetcher: mockJwksFetch, jwksCache },
    );
    assert.equal(expiredResp.status, 401);

    // Key rotation: token signed with new kid-2 triggers one JWKS refresh and succeeds.
    activeKeys = [pub1, pub2];
    const rotatedJwt = await signRs256Jwt(key2.privateKey, 'kid-2', {
      iss: teamDomain,
      aud: [aud],
      email: 'owner@synthetic.example',
      iat: nowSec - 10,
      exp: nowSec + 600,
    });
    const rotatedResp = await handleHostedFetch(
      new Request('https://projects.synthetic.test/api/auth/session', {
        headers: { 'cf-access-jwt-assertion': rotatedJwt },
      }),
      harness.env,
      { nowMs, fetcher: mockJwksFetch, jwksCache },
    );
    assert.equal(rotatedResp.status, 200);
    assert.equal((await rotatedResp.json() as { authenticated: boolean; mode: string }).mode, 'cloudflare_access');
    assert.equal(fetchCount, 2);
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
