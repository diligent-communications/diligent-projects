import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import { createJobStore } from './job-store.ts';
import { handleApi, loopbackRejection } from './local-api.ts';

function snapshot(customerName: string): JobSnapshot {
  return {
    jobId: 'SYN-JOB-1',
    customerName,
    customerPhone: '',
    siteLabel: '100 Synthetic Street',
    templateId: 'rough-bid-starter',
    draft: null,
    documents: [],
  };
}

test('request guards stay on loopback and reject the wrong metadata', () => {
  assert.equal(loopbackRejection('GET', { host: '127.0.0.1:5199' }), null);
  assert.equal(loopbackRejection('POST', { host: '127.0.0.1:5199', 'content-type': 'application/json' }), null);
  assert.equal(loopbackRejection('POST', { host: 'example.invalid', 'content-type': 'application/json' }), 'foreign_host');
  assert.equal(loopbackRejection('POST', { host: '127.0.0.1:5199', origin: 'http://example.invalid', 'content-type': 'application/json' }), 'foreign_origin');
  assert.equal(loopbackRejection('POST', { host: '127.0.0.1:5199', 'content-type': 'text/plain' }), 'unsupported_content_type');
});

test('a foreign origin is refused before the temp store changes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-local-api-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'local_api_failed';
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: message }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  try {
    const refused = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://example.invalid' },
      body: JSON.stringify({ jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') }),
    });
    assert.equal(refused.status, 403);
    assert.equal(store.readJob('SYN-JOB-1'), null);
    const invalid = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: 'bad id', snapshot: snapshot('Synthetic Customer') }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(store.readJob('SYN-JOB-1'), null);
    const created = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') }),
    });
    assert.equal(created.status, 200);
    assert.equal(store.readJob('SYN-JOB-1')?.snapshot.customerName, 'Synthetic Customer');
    const uploaded = await fetch(`http://127.0.0.1:${port}/api/jobs/SYN-JOB-1/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        document: {
          id: 'doc-plan',
          name: 'synthetic.html',
          mediaType: 'text/html',
          byteLength: 5,
          sha256: 'abc',
        },
        bytesBase64: Buffer.from('<b>x</b>').toString('base64'),
      }),
    });
    assert.equal(uploaded.status, 200);
    const downloaded = await fetch(`http://127.0.0.1:${port}/api/jobs/SYN-JOB-1/documents/doc-plan`);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff');
    assert.match(downloaded.headers.get('content-disposition') ?? '', /^attachment/);
    assert.equal(await downloaded.text(), '<b>x</b>');
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
