/**
 * Hosted HTTP router & Durable Object request handler for Diligent Projects on Cloudflare Workers.
 *
 * Kept free of `cloudflare:workers` runtime imports so the full auth + routing + Durable Object SQLite + R2
 * request pipeline can be exercised identically in Node 24 automated tests and in Cloudflare `workerd`.
 */
import { appRequestLimit, documentRequestLimit, isDocumentName, isMediaType, refusedJsonNumber, refusedJsonNumberMessage } from '../src/jobs/limits.ts';
import { readEstimateSnapshot, sameJobSnapshot, type Actor, type JobDocument } from '../src/jobs/revision.ts';
import { OperationFailure, validActor } from '../server/catalog.ts';
import { decodeDocumentBase64 } from '../server/estimate-core.ts';
import { hashBytes, isDocumentId, isStorageId } from '../server/job-store-types.ts';
import {
  authenticatePasswordLogin,
  authenticateRequest,
  buildClearSessionCookie,
  buildSessionCookie,
  hostedOriginRejection,
  parseAuthConfig,
  type AuthVerifyOptions,
} from './auth.ts';
import {
  checkHostedAppCreate,
  hostedCatalogView,
  hostedHttpStatus,
  runHostedOperation,
  saveHostedAppSnapshot,
} from './hosted-operations.ts';
import type { HostedEnv, R2BucketLike } from './types.ts';
import type { HostedWorkspaceStore } from './workspace-store.ts';

const appActor: Actor = { kind: 'person' };
const OWNER_HEADER = 'x-projects-owner-email';
const AUTH_MODE_HEADER = 'x-projects-auth-mode';

class BodyTooLarge extends Error {
  constructor() {
    super('body_too_large');
  }
}

class BodyNotJson extends Error {
  constructor() {
    super('body_not_json');
  }
}

class BodyNumberRefused extends Error {
  constructor(literal: string) {
    super(refusedJsonNumberMessage(literal));
  }
}

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'pragma': 'no-cache',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  });
}

async function readBoundedText(request: Request, limit: number): Promise<string> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const length = Number.parseInt(declared, 10);
    if (Number.isFinite(length) && length > limit) throw new BodyTooLarge();
  }
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

async function readJsonObject(request: Request, limit: number): Promise<Record<string, unknown>> {
  const text = await readBoundedText(request, limit);
  // Identical to server/local-api.ts: reject fractional/exponent/out-of-range JSON numbers before JSON.parse.
  const refused = refusedJsonNumber(text);
  if (refused !== null) throw new BodyNumberRefused(refused);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BodyNotJson();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BodyNotJson();
  return parsed as Record<string, unknown>;
}

function parseAppDocument(value: unknown): JobDocument | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const document = value as Record<string, unknown>;
  if (typeof document.id !== 'string' || !isDocumentId(document.id)) return null;
  if (!isDocumentName(document.name)) return null;
  if (!isMediaType(document.mediaType)) return null;
  return {
    id: document.id,
    name: document.name,
    mediaType: document.mediaType,
    byteLength: typeof document.byteLength === 'number' ? document.byteLength : 0,
    sha256: typeof document.sha256 === 'string' ? document.sha256 : '',
  };
}

function sendRefusal(failure: OperationFailure): Response {
  const status = hostedHttpStatus({ ok: false, operation: '', error: { code: failure.code, message: failure.message } });
  const error = failure.code === 'invalid_input' && failure.details?.field === 'snapshot' ? 'invalid_snapshot' : failure.code;
  return jsonResponse(status, { error, code: failure.code, reason: failure.message });
}

function listedDocument(store: HostedWorkspaceStore, jobId: string, documentId: string): JobDocument | null {
  for (const { snapshot } of store.readSnapshots(jobId)) {
    const found = snapshot.documents.find((doc) => doc.id === documentId);
    if (found) return found;
  }
  return null;
}

/**
 * Handles authenticated `/api/*` data requests inside the single-writer Workspace Durable Object.
 */
export async function handleWorkspaceApiRequest(
  store: HostedWorkspaceStore,
  bucket: R2BucketLike,
  workspaceId: string,
  request: Request,
  now: () => string = () => new Date().toISOString(),
): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  const operationRoute = request.method === 'POST' && parts[0] === 'api' && parts[1] === 'operations' && Boolean(parts[2]) && parts.length === 3;
  let operationName = '';

  try {
    operationName = operationRoute ? decodeURIComponent(parts[2]!) : '';

    if (request.method === 'GET' && url.pathname === '/api/operations') {
      return jsonResponse(200, { operations: hostedCatalogView() });
    }

    if (operationRoute) {
      const body = await readJsonObject(request, documentRequestLimit);
      const actor = validActor(body.actor);
      if (!actor) {
        return jsonResponse(400, {
          ok: false,
          operation: operationName,
          error: { code: 'invalid_input', message: 'actor must be { "kind": "person" | "agent", "label"?: string }.', details: { field: 'actor' } },
        });
      }
      const answer = runHostedOperation(store, operationName, body.input ?? {}, actor, now);
      return jsonResponse(hostedHttpStatus(answer), answer);
    }

    if (request.method === 'POST' && url.pathname === '/api/jobs') {
      const body = await readJsonObject(request, appRequestLimit);
      const jobId = body.jobId;
      if (typeof jobId !== 'string' || !isStorageId(jobId) || !body.snapshot || typeof body.snapshot !== 'object') {
        return jsonResponse(400, { error: 'invalid_id' });
      }
      const snapshot = checkHostedAppCreate(store, jobId, { ...(body.snapshot as object), jobId });
      const created = store.createJob(jobId, snapshot, { actor: appActor, at: now() });
      if (!created.created) {
        const first = store.readRevision(jobId, 1);
        const replay = first != null && sameJobSnapshot(first.snapshot, snapshot);
        return jsonResponse(replay ? 200 : 409, replay ? created : { ...created, error: 'job_exists' });
      }
      return jsonResponse(200, created);
    }

    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts.length === 3 && request.method === 'GET') {
      const jobId = decodeURIComponent(parts[2]);
      if (!isStorageId(jobId)) return jsonResponse(400, { error: 'invalid_id' });
      const job = store.readJob(jobId);
      if (!job) return jsonResponse(404, { error: 'unknown_job' });
      return jsonResponse(200, { ...job, snapshot: readEstimateSnapshot(job.snapshot) });
    }

    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'draft' && parts.length === 4 && request.method === 'POST') {
      const jobId = decodeURIComponent(parts[2]);
      const body = await readJsonObject(request, appRequestLimit);
      if (!isStorageId(jobId) || typeof body.opId !== 'string' || !isStorageId(body.opId) || body.snapshot == null) {
        return jsonResponse(400, { error: 'invalid_id' });
      }
      if (body.baseRevision == null) {
        return jsonResponse(428, {
          error: 'base_revision_required',
          reason: 'baseRevision is required. Read the job first and send the revision your change is based on.',
        });
      }
      if (typeof body.baseRevision !== 'number' || !Number.isSafeInteger(body.baseRevision) || body.baseRevision < 1) {
        return jsonResponse(400, { error: 'invalid_input', reason: 'baseRevision must be a whole number of 1 or more.' });
      }
      const result = saveHostedAppSnapshot(store, jobId, { opId: body.opId, baseRevision: body.baseRevision, snapshot: body.snapshot }, appActor, now);
      const status = result.status === 'conflict' ? 409 : result.status === 'rejected' ? (result.reason === 'unknown_job' ? 404 : 409) : 200;
      return jsonResponse(status, result);
    }

    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'documents' && parts.length === 4 && request.method === 'POST') {
      const jobId = decodeURIComponent(parts[2]);
      const body = await readJsonObject(request, documentRequestLimit);
      const document = parseAppDocument(body.document);
      if (!isStorageId(jobId) || !document || typeof body.bytesBase64 !== 'string') {
        return jsonResponse(400, { error: 'invalid_id' });
      }
      if (!store.readJob(jobId)) return jsonResponse(404, { error: 'unknown_job' });
      const bytes = decodeDocumentBase64(body.bytesBase64);
      const sha256 = hashBytes(bytes);
      const storedDoc: JobDocument = { ...document, byteLength: bytes.byteLength, sha256 };
      const r2Key = `${workspaceId}/documents/${jobId}/${document.id}`;

      const existingRecord = store.readDocumentRecord(jobId, document.id);
      if (existingRecord) {
        const same = existingRecord.document.name === storedDoc.name
          && existingRecord.document.mediaType === storedDoc.mediaType
          && existingRecord.document.byteLength === storedDoc.byteLength
          && existingRecord.document.sha256 === storedDoc.sha256;
        if (!same) {
          throw new OperationFailure(
            'document_id_exists',
            `Document ${document.id} is already stored for this job with different bytes, name or media type. Its file was not replaced. Use a new documentId.`,
            { documentId: document.id },
          );
        }
        return jsonResponse(200, { document: existingRecord.document, copy: 'server' });
      }

      // Write-once conditional R2 object custody: never overwrites an existing object at the same key.
      const putResult = await bucket.put(r2Key, bytes, {
        onlyIf: { etagDoesNotMatch: '*' },
        httpMetadata: { contentType: storedDoc.mediaType },
        customMetadata: { jobId, documentId: document.id, sha256 },
        sha256,
      });
      if (!putResult) {
        // Object already existed in R2 (e.g., interrupted earlier commit): verify exact byte match before committing record.
        const existingObj = await bucket.get(r2Key);
        if (!existingObj) throw new OperationFailure('document_write_unverified', 'The stored file could not be verified. It was not attached.');
        const existingBytes = new Uint8Array(await existingObj.arrayBuffer());
        if (existingBytes.byteLength !== bytes.byteLength || hashBytes(existingBytes) !== sha256) {
          throw new OperationFailure(
            'document_id_exists',
            `Document ${document.id} is already stored for this job with different bytes, name or media type. Its file was not replaced. Use a new documentId.`,
            { documentId: document.id },
          );
        }
      }

      try {
        const committed = store.commitDocumentRecord(jobId, storedDoc, r2Key, now());
        return jsonResponse(200, { document: committed, copy: 'server' });
      } catch (error) {
        if (error instanceof Error && error.message === 'document_id_exists') {
          throw new OperationFailure(
            'document_id_exists',
            `Document ${document.id} is already stored for this job with different bytes, name or media type. Its file was not replaced. Use a new documentId.`,
            { documentId: document.id },
          );
        }
        throw error;
      }
    }

    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'documents' && parts[4] && parts.length === 5 && request.method === 'GET') {
      const jobId = decodeURIComponent(parts[2]);
      const documentId = decodeURIComponent(parts[4]);
      if (!isStorageId(jobId) || !isDocumentId(documentId)) return jsonResponse(400, { error: 'invalid_id' });
      if (!store.readJob(jobId)) return jsonResponse(404, { error: 'unknown_job' });
      const record = store.readDocumentRecord(jobId, documentId);
      if (!record) return jsonResponse(404, { error: 'unknown_document', reason: `Job ${jobId} has no stored document ${documentId}.` });
      const obj = await bucket.get(record.r2Key);
      if (!obj) {
        throw new OperationFailure('document_integrity_mismatch', `The stored bytes of document ${documentId} are missing from object storage. They were not returned.`, { documentId });
      }
      const bytes = new Uint8Array(await obj.arrayBuffer());
      const actualSha = hashBytes(bytes);
      const listed = listedDocument(store, jobId, documentId);
      const checks: Array<[string, JobDocument | null]> = [['stored record', record.document], ['job revision', listed]];
      for (const [source, expected] of checks) {
        if (!expected) continue;
        if (expected.byteLength !== bytes.byteLength || expected.sha256 !== actualSha) {
          throw new OperationFailure(
            'document_integrity_mismatch',
            `The stored bytes of document ${documentId} do not match its ${source}. They were not returned.`,
            { documentId, source },
          );
        }
      }
      const safeName = (record.document.name || 'document').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'document';
      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': isMediaType(record.document.mediaType) ? record.document.mediaType : 'application/octet-stream',
          'content-length': String(bytes.byteLength),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-disposition': `attachment; filename="${safeName}"`,
        },
      });
    }

    return jsonResponse(404, { error: 'unknown_route' });
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      const message = 'The request body is over the hosted API limit. Nothing was saved.';
      if (operationRoute) return jsonResponse(413, { ok: false, operation: operationName, error: { code: 'payload_too_large', message } });
      return jsonResponse(413, { error: 'payload_too_large', reason: message });
    }
    if (error instanceof BodyNotJson) {
      const message = 'The request body must be a JSON object.';
      if (operationRoute) return jsonResponse(400, { ok: false, operation: operationName, error: { code: 'invalid_input', message } });
      return jsonResponse(400, { error: 'invalid_input', reason: message });
    }
    if (error instanceof BodyNumberRefused) {
      if (operationRoute) return jsonResponse(400, { ok: false, operation: operationName, error: { code: 'invalid_input', message: error.message } });
      return jsonResponse(400, { error: 'invalid_input', reason: error.message });
    }
    if (error instanceof OperationFailure) return sendRefusal(error);
    if (error instanceof URIError) return jsonResponse(400, { error: 'invalid_id', reason: 'The request path has a malformed percent escape.' });
    const message = error instanceof Error ? error.message : 'hosted_api_failed';
    if (message === 'store_damaged') return jsonResponse(503, { error: message });
    if (message === 'invalid_id') return jsonResponse(400, { error: message });
    return jsonResponse(500, { error: 'hosted_api_failed', reason: 'An unexpected error occurred.' });
  }
}

/**
 * Outer Worker fetch handler: authenticates owner sessions, enforces CSRF/origin guards,
 * forwards authenticated `/api/*` requests to the workspace Durable Object, and serves static SPA assets.
 */
export async function handleHostedFetch(
  request: Request,
  env: HostedEnv,
  authOptions?: AuthVerifyOptions,
): Promise<Response> {
  const url = new URL(request.url);

  if (!url.pathname.startsWith('/api/')) {
    return env.ASSETS.fetch(request);
  }

  // Non-sensitive health endpoint: returns runtime metadata only, zero business/job data.
  if (request.method === 'GET' && url.pathname === '/api/health') {
    const config = parseAuthConfig(env);
    return jsonResponse(200, {
      ok: true,
      runtime: 'cloudflare-worker',
      storage: 'durable-object-sqlite+r2',
      slice: 'jobs-estimate-v1',
      authConfigured: config.configured,
    });
  }

  const originError = hostedOriginRejection(request);
  if (originError) {
    return jsonResponse(originError === 'unsupported_content_type' ? 415 : 403, { error: originError });
  }

  const config = parseAuthConfig(env);
  const secureCookie = url.protocol === 'https:';

  // Session discovery & owner login/logout endpoints.
  if (url.pathname === '/api/auth/session') {
    if (request.method === 'GET') {
      const outcome = await authenticateRequest(request, config, authOptions);
      if (outcome.status === 'misconfigured') {
        return jsonResponse(503, { authenticated: false, error: 'auth_not_configured', reason: outcome.reason });
      }
      if (outcome.status === 'authenticated') {
        return jsonResponse(200, {
          authenticated: true,
          mode: outcome.mode,
          owner: { email: outcome.email },
          loginEnabled: config.session !== null,
          canSignOut: outcome.mode === 'owner_session',
        });
      }
      if (outcome.status === 'forbidden') {
        return jsonResponse(403, {
          authenticated: false,
          error: 'forbidden',
          reason: outcome.reason,
          mode: config.access ? 'cloudflare_access' : 'owner_session',
          loginEnabled: config.session !== null,
        });
      }
      return jsonResponse(200, {
        authenticated: false,
        mode: config.access && !config.session ? 'cloudflare_access' : 'owner_session',
        loginEnabled: config.session !== null,
        accessEnabled: config.access !== null,
      });
    }

    if (request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = await readJsonObject(request, 8_192);
      } catch (error) {
        if (error instanceof BodyTooLarge) return jsonResponse(413, { error: 'payload_too_large', reason: 'Sign-in payload is too large.' });
        return jsonResponse(400, { error: 'invalid_input', reason: 'Provide email and password as JSON.' });
      }
      const email = typeof body.email === 'string' ? body.email : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!email.trim() || !password) {
        return jsonResponse(400, { error: 'invalid_input', reason: 'Enter both your owner email and passphrase.' });
      }
      const login = await authenticatePasswordLogin(email, password, config, authOptions?.nowMs);
      if (!login.ok) {
        return jsonResponse(login.status, { authenticated: false, error: login.code, reason: login.message });
      }
      return jsonResponse(
        200,
        {
          authenticated: true,
          mode: 'owner_session',
          owner: { email: login.email },
          loginEnabled: true,
          canSignOut: true,
        },
        { 'set-cookie': buildSessionCookie(login.token, login.ttlSeconds, secureCookie) },
      );
    }

    if (request.method === 'DELETE') {
      return jsonResponse(
        200,
        { authenticated: false },
        { 'set-cookie': buildClearSessionCookie(secureCookie) },
      );
    }

    return jsonResponse(405, { error: 'method_not_allowed' });
  }

  // Every other /api/* route requires a verified owner session or Cloudflare Access identity.
  const outcome = await authenticateRequest(request, config, authOptions);
  const parts = url.pathname.split('/').filter(Boolean);
  const operationName = request.method === 'POST' && parts[0] === 'api' && parts[1] === 'operations' && parts[2] ? decodeURIComponent(parts[2]) : null;

  if (outcome.status !== 'authenticated') {
    const status = outcome.status === 'misconfigured' ? 503 : outcome.status === 'forbidden' ? 403 : 401;
    const code = outcome.status === 'misconfigured' ? 'auth_not_configured' : outcome.status === 'forbidden' ? 'forbidden' : 'unauthorized';
    if (operationName) {
      return jsonResponse(status, { ok: false, operation: operationName, error: { code, message: outcome.reason } });
    }
    return jsonResponse(status, { error: code, reason: outcome.reason });
  }

  const workspaceId = (env.WORKSPACE_ID ?? 'default').trim() || 'default';
  const stub = env.PROJECTS_WORKSPACE.getByName
    ? env.PROJECTS_WORKSPACE.getByName(workspaceId)
    : env.PROJECTS_WORKSPACE.get(env.PROJECTS_WORKSPACE.idFromName(workspaceId));

  // Forward verified owner context cleanly into the workspace Durable Object.
  const forwardHeaders = new Headers(request.headers);
  forwardHeaders.set(OWNER_HEADER, outcome.email);
  forwardHeaders.set(AUTH_MODE_HEADER, outcome.mode);
  const forwarded = new Request(request, { headers: forwardHeaders });
  return stub.fetch(forwarded);
}
