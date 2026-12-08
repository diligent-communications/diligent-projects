import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { backupZip } from './backup.ts';
import { appRequestLimit, documentRequestLimit, isDocumentName, isMediaType, refusedJsonNumber, refusedJsonNumberMessage } from '../src/jobs/limits.ts';
import { readEstimateSnapshot, sameJobSnapshot, type Actor, type JobDocument } from '../src/jobs/revision.ts';
import { isDocumentId, isStorageId, type JobStore } from './job-store.ts';
import { deviceMailboxFor, handleDevicePage } from './device-edits-mailbox.ts';
import { isDevicePageOrigin } from '../src/offline/device-edits.ts';
import type { ContractConverterService } from './contract-converter.ts';
import {
  OperationFailure,
  catalogView,
  checkAppCreate,
  decodeDocumentBase64,
  httpStatus,
  runOperationAsync,
  saveAppSnapshot,
  storeDocument,
  validActor,
  verifiedDocument,
} from './operations.ts';
import { jobSaveRefusal } from './estimate-operations.ts';

/** The app's own routes are a person using the app. */
const appActor: Actor = { kind: 'person' };

/** A body this many times over its route's limit is not read to the end; the connection is closed instead. */
const drainFactor = 4;

function header(headers: IncomingMessage['headers'], name: string) {
  const value = headers[name];
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export function loopbackRejection(method: string | undefined, headers: IncomingMessage['headers']) {
  const host = header(headers, 'host');
  if (host !== '127.0.0.1' && !/^127\.0\.0\.1:\d+$/.test(host)) return 'foreign_host';
  const origin = header(headers, 'origin');
  if (origin && !isDevicePageOrigin(origin)) return 'foreign_origin';
  if ((method ?? 'GET').toUpperCase() === 'POST' && !header(headers, 'content-type').toLowerCase().startsWith('application/json')) {
    return 'unsupported_content_type';
  }
  return null;
}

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

/**
 * Read a JSON body. A body over the limit is read to its end and dropped, so the caller still gets a 413 answer
 * rather than a closed connection; a body far over the limit is cut off.
 */
function readBody(request: IncomingMessage, limit: number) {
  return new Promise<Buffer>((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        if (size > limit * drainFactor) {
          reject(new BodyTooLarge());
          request.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => (tooLarge ? reject(new BodyTooLarge()) : resolveBody(Buffer.concat(chunks))));
    request.on('error', reject);
  });
}

/** A body holding a number that is not a plain whole number, refused before it is parsed. */
class BodyNumberRefused extends Error {
  constructor(literal: string) {
    super(refusedJsonNumberMessage(literal));
  }
}

async function readJson(request: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const raw = await readBody(request, limit);
  const text = raw.toString('utf8');
  // Checked as text before parsing: JSON.parse would read 1e-400 as 0 and 2.0000000000000001 as 2.
  const number = refusedJsonNumber(text);
  if (number !== null) throw new BodyNumberRefused(number);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BodyNotJson();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BodyNotJson();
  return parsed as Record<string, unknown>;
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(payload);
}

function rejectGuard(response: ServerResponse, reason: string) {
  const status = reason === 'unsupported_content_type' ? 415 : 403;
  return sendJson(response, status, { error: reason });
}

/** An operation refusal in the app routes' shape: `{ error, reason }` with the operation layer's status. */
function sendRefusal(response: ServerResponse, failure: OperationFailure) {
  const status = httpStatus({ ok: false, operation: '', error: { code: failure.code, message: failure.message } });
  const error = failure.code === 'invalid_input' && failure.details?.field === 'snapshot' ? 'invalid_snapshot' : failure.code;
  return sendJson(response, status, { error, code: failure.code, reason: failure.message });
}

function appDocument(value: unknown): JobDocument | null {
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

// Store work is synchronous once the request body has been read. Older
// installs can also migrate wording on a catalog read. Hold these requests
// at the body boundary while a ZIP streams, including on Windows where
// replacing a file held open for reading fails.
const activeBackups = new WeakMap<JobStore, { count: number; done: Promise<void>; release: () => void }>();

async function downloadBackup(store: JobStore, response: ServerResponse) {
  let active = activeBackups.get(store);
  if (!active) {
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    active = { count: 0, done, release };
    activeBackups.set(store, active);
  }
  active.count += 1;
  try {
    const zip = backupZip(store.directory, new Date());
    const { counts } = zip.manifest;
    response.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': String(zip.byteLength),
      'content-disposition': 'attachment; filename="' + zip.fileName + '"',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-projects-backup-jobs': String(counts.jobs),
      'x-projects-backup-files': String(counts.files),
    });
    await pipeline(Readable.from(zip.chunks(), { objectMode: false }), response);
  } catch (error) {
    if (!response.headersSent && !response.destroyed) throw error;
    // A disconnected client or a disk error after preflight gets no complete ZIP.
    response.destroy();
  } finally {
    active.count -= 1;
    if (active.count === 0) {
      activeBackups.delete(store);
      active.release();
    }
  }
}

export type LocalApiOptions = {
  /** Optional injected server-owned internal contract converter service (never taken from requests). */
  contractConverter?: ContractConverterService;
};

export async function handleApi(
  store: JobStore,
  request: IncomingMessage,
  response: ServerResponse,
  options: LocalApiOptions = {},
) {
  const guard = loopbackRejection(request.method, request.headers);
  if (guard) return rejectGuard(response, guard);
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  const parts = url.pathname.split('/').filter(Boolean);
  const operationRoute = request.method === 'POST' && parts[0] === 'api' && parts[1] === 'operations' && parts[2] && parts.length === 3;
  const readRequest = async (limit: number) => {
    const body = await readJson(request, limit);
    let active;
    while ((active = activeBackups.get(store))) await active.done;
    return body;
  };
  let operationName = '';
  try {
    operationName = operationRoute ? decodeURIComponent(parts[2]!) : '';
    if (request.method === 'GET' && url.pathname === '/api/backup') {
      return await downloadBackup(store, response);
    }
    if (request.method === 'GET' && url.pathname === '/api/operations') {
      return sendJson(response, 200, { operations: catalogView() });
    }
    if (request.method === 'POST' && parts[0] === 'api' && parts[1] === 'device-page' && parts.length === 3) {
      const origin = header(request.headers, 'origin');
      // Vite rewrites the upstream Host. Fetch Metadata still describes the page's same-origin request.
      if (!isDevicePageOrigin(origin) || header(request.headers, 'sec-fetch-site') !== 'same-origin') {
        return rejectGuard(response, 'foreign_origin');
      }
      const route = parts[2]!;
      if (!['enroll', 'unpair', 'exchange', 'close', 'claim', 'applied', 'finish'].includes(route)) {
        return sendJson(response, 404, { error: 'unknown_route' });
      }
      return sendJson(response, 200, handleDevicePage(store, route, await readRequest(appRequestLimit), origin));
    }
    if (request.method === 'POST' && url.pathname === '/api/device-pairing/handoff') {
      // Only a local program such as the projects CLI asks for a pairing link. A browser always names the page that
      // sent a POST, so a page on any origin, including this one, cannot mint a link to pair itself.
      // (Node's own fetch adds Sec-Fetch-Mode, but never Origin or Sec-Fetch-Site.)
      if (header(request.headers, 'origin') || header(request.headers, 'sec-fetch-site')) {
        return rejectGuard(response, 'foreign_origin');
      }
      await readRequest(appRequestLimit);
      return sendJson(response, 200, deviceMailboxFor(store).handoff());
    }
    if (operationRoute) {
      const body = await readRequest(documentRequestLimit);
      const actor = validActor(body.actor);
      if (!actor) {
        return sendJson(response, 400, {
          ok: false,
          operation: operationName,
          error: { code: 'invalid_input', message: 'actor must be { "kind": "person" | "agent", "label"?: string }.', details: { field: 'actor' } },
        });
      }
      const answer = await runOperationAsync(store, operationName, body.input ?? {}, actor, {
        ...(options.contractConverter ? { contractConverter: options.contractConverter } : {}),
      });
      return sendJson(response, httpStatus(answer), answer);
    }
    if (request.method === 'POST' && url.pathname === '/api/jobs') {
      const body = await readRequest(appRequestLimit);
      const jobId = body.jobId;
      if (typeof jobId !== 'string' || !isStorageId(jobId) || !body.snapshot || typeof body.snapshot !== 'object') {
        return sendJson(response, 400, { error: 'invalid_id' });
      }
      // The same structure and rules as a sync write, against no saved job.
      const snapshot = checkAppCreate(store, jobId, { ...body.snapshot as object, jobId });
      let created: ReturnType<JobStore['createJob']>;
      try {
        created = store.createJob(jobId, snapshot, { actor: appActor, at: new Date().toISOString() });
      } catch (error) {
        // A held jobs.json after the store's bounded retry: the same refusal as the catalog, answered in the app's shape.
        throw jobSaveRefusal(error, jobId);
      }
      if (!created.created) {
        // As job.create: the same create again returns the job; a different create for an existing job is job_exists.
        // Both answers carry the saved job, which the app compares with its own copy.
        const first = store.readRevision(jobId, 1);
        const replay = first != null && sameJobSnapshot(first.snapshot, snapshot);
        return sendJson(response, replay ? 200 : 409, replay ? created : { ...created, error: 'job_exists' });
      }
      return sendJson(response, 200, created);
    }
    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts.length === 3 && request.method === 'GET') {
      const jobId = decodeURIComponent(parts[2]);
      if (!isStorageId(jobId)) return sendJson(response, 400, { error: 'invalid_id' });
      const job = store.readJob(jobId);
      if (!job) return sendJson(response, 404, { error: 'unknown_job' });
      return sendJson(response, 200, { ...job, snapshot: readEstimateSnapshot(job.snapshot) });
    }
    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'draft' && parts.length === 4 && request.method === 'POST') {
      const jobId = decodeURIComponent(parts[2]);
      const body = await readRequest(appRequestLimit);
      if (!isStorageId(jobId) || typeof body.opId !== 'string' || !isStorageId(body.opId) || body.snapshot == null) {
        return sendJson(response, 400, { error: 'invalid_id' });
      }
      if (body.baseRevision == null) {
        return sendJson(response, 428, { error: 'base_revision_required', reason: 'baseRevision is required. Read the job first and send the revision your change is based on.' });
      }
      if (typeof body.baseRevision !== 'number' || !Number.isSafeInteger(body.baseRevision) || body.baseRevision < 1) {
        return sendJson(response, 400, { error: 'invalid_input', reason: 'baseRevision must be a whole number of 1 or more.' });
      }
      // The revisioned store write, with the snapshot checked against the saved job after the revision check.
      let result: ReturnType<typeof saveAppSnapshot>;
      try {
        result = saveAppSnapshot(store, jobId, { opId: body.opId, baseRevision: body.baseRevision, snapshot: body.snapshot }, appActor);
      } catch (error) {
        throw jobSaveRefusal(error, jobId);
      }
      // As the catalog: a stale base or a reused op ID with any difference is 409, an unknown job 404.
      const status = result.status === 'conflict' ? 409 : result.status === 'rejected' ? (result.reason === 'unknown_job' ? 404 : 409) : 200;
      return sendJson(response, status, result);
    }
    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'documents' && parts.length === 4 && request.method === 'POST') {
      const jobId = decodeURIComponent(parts[2]);
      const body = await readRequest(documentRequestLimit);
      const document = appDocument(body.document);
      if (!isStorageId(jobId) || !document || typeof body.bytesBase64 !== 'string') {
        return sendJson(response, 400, { error: 'invalid_id' });
      }
      if (!store.readJob(jobId)) return sendJson(response, 404, { error: 'unknown_job' });
      const bytes = decodeDocumentBase64(body.bytesBase64);
      const stored = storeDocument(store, jobId, document, bytes);
      return sendJson(response, 200, { document: stored, copy: 'server' });
    }
    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'documents' && parts[4] && parts.length === 5 && request.method === 'GET') {
      const jobId = decodeURIComponent(parts[2]);
      const documentId = decodeURIComponent(parts[4]);
      if (!isStorageId(jobId) || !isDocumentId(documentId)) return sendJson(response, 400, { error: 'invalid_id' });
      // The same integrity check as document.read: bytes that do not match their records are not served.
      const found = verifiedDocument(store, jobId, documentId);
      const safeName = (found.document.name || 'document').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'document';
      response.writeHead(200, {
        // A stored record from before media types were checked may hold text that is not a legal header value.
        'content-type': isMediaType(found.document.mediaType) ? found.document.mediaType : 'application/octet-stream',
        'content-length': String(found.bytes.length),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-disposition': `attachment; filename="${safeName}"`,
      });
      response.end(found.bytes);
      return;
    }
    sendJson(response, 404, { error: 'unknown_route' });
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      const message = 'The request body is over the local API\'s limit. Nothing was saved.';
      if (operationRoute) return sendJson(response, 413, { ok: false, operation: operationName, error: { code: 'payload_too_large', message } });
      return sendJson(response, 413, { error: 'payload_too_large', reason: message });
    }
    if (error instanceof BodyNotJson) {
      const message = 'The request body must be a JSON object.';
      if (operationRoute) return sendJson(response, 400, { ok: false, operation: operationName, error: { code: 'invalid_input', message } });
      return sendJson(response, 400, { error: 'invalid_input', reason: message });
    }
    if (error instanceof BodyNumberRefused) {
      if (operationRoute) return sendJson(response, 400, { ok: false, operation: operationName, error: { code: 'invalid_input', message: error.message } });
      return sendJson(response, 400, { error: 'invalid_input', reason: error.message });
    }
    if (error instanceof OperationFailure) return sendRefusal(response, error);
    // A malformed percent escape in the path, such as /api/operations/%E0%A4%A.
    if (error instanceof URIError) return sendJson(response, 400, { error: 'invalid_id', reason: 'The request path has a malformed percent escape.' });
    const message = error instanceof Error ? error.message : 'local_api_failed';
    if (message === 'store_damaged') return sendJson(response, 503, { error: message });
    if (message === 'invalid_id') return sendJson(response, 400, { error: message });
    throw error;
  }
}
