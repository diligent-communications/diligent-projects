import type { IncomingMessage, ServerResponse } from 'node:http';
import type { JobStore } from './job-store.ts';
import type { JobDocument, JobSnapshot } from '../src/jobs/revision.ts';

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

export async function handleApi(store: JobStore, request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  const parts = url.pathname.split('/').filter(Boolean);
  if (request.method === 'POST' && url.pathname === '/api/jobs') {
    const body = JSON.parse((await readBody(request, 1_000_000)).toString('utf8')) as { jobId?: string; snapshot?: JobSnapshot };
    if (!body.jobId || !body.snapshot) return sendJson(response, 400, { error: 'missing_job' });
    return sendJson(response, 200, store.createJob(body.jobId, body.snapshot));
  }
  if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts.length === 3 && request.method === 'GET') {
    const job = store.readJob(decodeURIComponent(parts[2]));
    if (!job) return sendJson(response, 404, { error: 'unknown_job' });
    return sendJson(response, 200, job);
  }
  if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'draft' && request.method === 'POST') {
    const body = JSON.parse((await readBody(request, 1_000_000)).toString('utf8')) as {
      opId?: string;
      baseRevision?: number;
      snapshot?: JobSnapshot;
    };
    if (!body.opId || body.baseRevision == null || !body.snapshot) return sendJson(response, 400, { error: 'missing_write' });
    const result = store.submit(decodeURIComponent(parts[2]), {
      opId: body.opId,
      baseRevision: body.baseRevision,
      snapshot: body.snapshot,
    });
    return sendJson(response, result.status === 'conflict' ? 409 : 200, result);
  }
  if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'documents' && parts.length === 4 && request.method === 'POST') {
    const body = JSON.parse((await readBody(request, 2_000_000)).toString('utf8')) as {
      document?: JobDocument;
      bytesBase64?: string;
    };
    if (!body.document || !body.bytesBase64) return sendJson(response, 400, { error: 'missing_document' });
    const bytes = Buffer.from(body.bytesBase64, 'base64');
    const stored = store.putDocument(decodeURIComponent(parts[2]), body.document, bytes);
    return sendJson(response, 200, { document: stored, copy: 'server' });
  }
  if (parts[0] === 'api' && parts[1] === 'jobs' && parts[2] && parts[3] === 'documents' && parts[4] && request.method === 'GET') {
    const found = store.readDocument(decodeURIComponent(parts[2]), decodeURIComponent(parts[4]));
    if (!found) return sendJson(response, 404, { error: 'unknown_document' });
    response.writeHead(200, {
      'content-type': found.document.mediaType || 'application/octet-stream',
      'content-length': String(found.bytes.length),
      'cache-control': 'no-store',
    });
    response.end(found.bytes);
    return;
  }
  sendJson(response, 404, { error: 'unknown_route' });
}
