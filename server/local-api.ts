import type { IncomingMessage, ServerResponse } from 'node:http';
import { documentRequestLimit, maxDocumentBytes } from '../src/jobs/limits.ts';
import type { Actor, JobDocument, JobSnapshot } from '../src/jobs/revision.ts';
import { isStorageId, type JobStore } from './job-store.ts';
import { catalogView, httpStatus, runOperation, snapshotProblem, validActor } from './operations.ts';

/** The app's own routes are a person using the app. */
const appActor: Actor = { kind: 'person' };

function header(headers: IncomingMessage['headers'], name: string) {
  const value = headers[name];
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export function loopbackRejection(method: string | undefined, headers: IncomingMessage['headers']) {
  const host = header(headers, 'host');
  if (host !== '127.0.0.1' && !/^127\.0\.0\.1:\d+$/.test(host)) return 'foreign_host';
  const origin = header(headers, 'origin');
  if (origin && !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) return 'foreign_origin';
  if ((method ?? 'GET').toUpperCase() === 'POST' && !header(headers, 'content-type').toLowerCase().startsWith('application/json')) {
    return 'unsupported_content_type';
  }
  return null;
}

function readBody(request: IncomingMessage, limit: number) {
  return new Promise<Buffer>((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body_too_large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolveBody(Buffer.concat(chunks)));
    request.on('error', reject);
  });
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

export async function handleApi(store: JobStore, request: IncomingMessage, response: ServerResponse) {
  const guard = loopbackRejection(request.method, request.headers);
  if (guard) return rejectGuard(response, guard);
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    if (request.method === 'GET' && url.pathname === '/api/operations') {
      return sendJson(response, 200, { operations: catalogView() });
    }
    if (request.method === 'POST' && parts[0] === 'api' && parts[1] === 'operations' && parts[2] && parts.length === 3) {
      const name = decodeURIComponent(parts[2]);
      let body: { input?: unknown; actor?: unknown };
      try {
        body = JSON.parse((await readBody(request, documentRequestLimit)).toString('utf8')) as { input?: unknown; actor?: unknown };
      } catch (error) {
        if (error instanceof Error && error.message === 'body_too_large') throw error;
        return sendJson(response, 400, { ok: false, operation: name, error: { code: 'invalid_input', message: 'The request body must be JSON.' } });
      }
      const actor = validActor(body?.actor);
      if (!actor) {
        return sendJson(response, 400, {
          ok: false,
          operation: name,
          error: { code: 'invalid_input', message: 'actor must be { "kind": "person" | "agent", "label"?: string }.', details: { field: 'actor' } },
        });
      }
      const answer = runOperation(store, name, body.input ?? {}, actor);
      return sendJson(response, httpStatus(answer), answer);
    }
    if (request.method === 'POST' && url.pathname === '/api/jobs') {
      const body = JSON.parse((await readBody(request, 1_000_000)).toString('utf8')) as { jobId?: string; snapshot?: JobSnapshot };
      if (!body.jobId || !body.snapshot || !isStorageId(body.jobId)) return sendJson(response, 400, { error: 'invalid_id' });
      const problem = snapshotProblem(body.jobId, { ...body.snapshot, jobId: body.jobId });
      if (problem) return sendJson(response, 400, { error: 'invalid_snapshot', reason: problem });
      return sendJson(response, 200, store.createJob(body.jobId, body.snapshot, { actor: appActor, at: new Date().toISOString() }));
    }
    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts.length === 3 && request.method === 'GET') {
      const jobId = decodeURIComponent(parts[2]);
      if (!isStorageId(jobId)) return sendJson(response, 400, { error: 'invalid_id' });
      const job = store.readJob(jobId);
      if (!job) return sendJson(response, 404, { error: 'unknown_job' });
      return sendJson(response, 200, job);
    }
    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'draft' && request.method === 'POST') {
      const jobId = decodeURIComponent(parts[2]);
      const body = JSON.parse((await readBody(request, 1_000_000)).toString('utf8')) as {
        opId?: string;
        baseRevision?: number;
        snapshot?: JobSnapshot;
      };
      if (!isStorageId(jobId) || !body.opId || !isStorageId(body.opId) || body.baseRevision == null || !body.snapshot) {
        return sendJson(response, 400, { error: 'invalid_id' });
      }
      const problem = snapshotProblem(jobId, body.snapshot);
      if (problem) return sendJson(response, 400, { error: 'invalid_snapshot', reason: problem });
      // The same checked, revisioned save as the job.save_snapshot operation, answered in the shape the app's sync reads.
      const result = store.submit(
        jobId,
        { opId: body.opId, baseRevision: body.baseRevision, snapshot: body.snapshot },
        { actor: appActor, operation: 'job.save_snapshot', at: new Date().toISOString() },
      );
      return sendJson(response, result.status === 'conflict' ? 409 : 200, result);
    }
    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'documents' && parts.length === 4 && request.method === 'POST') {
      const jobId = decodeURIComponent(parts[2]);
      const body = JSON.parse((await readBody(request, documentRequestLimit)).toString('utf8')) as {
        document?: JobDocument;
        bytesBase64?: string;
      };
      if (!isStorageId(jobId) || !body.document || !isStorageId(body.document.id) || !body.bytesBase64) {
        return sendJson(response, 400, { error: 'invalid_id' });
      }
      const bytes = Buffer.from(body.bytesBase64, 'base64');
      if (bytes.length > maxDocumentBytes) return sendJson(response, 413, { error: 'document_too_large' });
      const stored = store.putDocument(jobId, body.document, bytes);
      return sendJson(response, 200, { document: stored, copy: 'server' });
    }
    if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'documents' && parts[4] && request.method === 'GET') {
      const jobId = decodeURIComponent(parts[2]);
      const documentId = decodeURIComponent(parts[4]);
      if (!isStorageId(jobId) || !isStorageId(documentId)) return sendJson(response, 400, { error: 'invalid_id' });
      const found = store.readDocument(jobId, documentId);
      if (!found) return sendJson(response, 404, { error: 'unknown_document' });
      const safeName = (found.document.name || 'document').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'document';
      response.writeHead(200, {
        'content-type': found.document.mediaType || 'application/octet-stream',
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
    const message = error instanceof Error ? error.message : 'local_api_failed';
    if (message === 'store_damaged') return sendJson(response, 503, { error: message });
    if (message === 'invalid_id' || message === 'document_too_large') {
      return sendJson(response, message === 'document_too_large' ? 413 : 400, { error: message });
    }
    throw error;
  }
}
