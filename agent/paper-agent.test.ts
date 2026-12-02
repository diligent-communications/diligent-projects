import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../server/operations.ts';
import { makeGolden, sampleBusiness } from '../checks/paper-fixture.ts';
import type { PaperFile } from '../src/documents/paper.ts';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function result<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(answer.error.message);
  return answer.result as T;
}

test('paper.letterhead is an input-free read with byte-identical CLI and MCP downloads', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-paper-agent-'));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Synthetic paper agent' } as const;
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const args = ['--experimental-strip-types', 'agent/projects.ts', 'paper.letterhead', '--api', api];
  const client = new Client({ name: 'paper-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  const invalid = runOperation(store, 'paper.letterhead', { direction: 'wide' }, actor);
  assert.equal(httpStatus(invalid), 400);
  assert.equal(result<PaperFile>(runOperation(store, 'paper.letterhead', {}, actor)).layout.name, 'letterhead-check');
  assert.deepEqual(await readdir(directory), []);
  result(runOperation(store, 'billing.update_settings', { baseRevision: 1, requestId: 'sample-profile', business: sampleBusiness }, actor));

  const before = await readdir(directory);
  const catalog = result<PaperFile>(runOperation(store, 'paper.letterhead', {}, actor));
  assert.equal(catalog.sha256, hash(makeGolden()));
  const cli = await run(process.execPath, args, { cwd: root });
  assert.deepEqual(result<PaperFile>(JSON.parse(cli.stdout)), catalog);

  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));
  const mcp = await client.callTool({ name: 'paper_letterhead', arguments: {} });
  assert.equal(mcp.isError, false);
  assert.deepEqual(result<PaperFile>(mcp.structuredContent as OperationAnswer), catalog);

  const path = join(directory, 'sample.pdf');
  const output = await run(process.execPath, [...args, '--out', path], { cwd: root });
  const receipt = result<Omit<PaperFile, 'bytesBase64'> & { path: string }>(JSON.parse(output.stdout));
  assert.equal(receipt.path, path);
  assert.equal(receipt.sha256, catalog.sha256);
  assert.equal(receipt.byteLength, catalog.byteLength);
  assert.equal(receipt.fileName, catalog.fileName);
  assert.equal(receipt.mediaType, catalog.mediaType);
  assert.deepEqual(receipt.layout, catalog.layout);
  assert.equal(Object.hasOwn(receipt, 'bytesBase64'), false);
  const bytes = await readFile(path);
  assert.equal(hash(bytes), catalog.sha256);
  await assert.rejects(run(process.execPath, [...args, '--out', path], { cwd: root }), /refuses to overwrite/);
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual((await readdir(directory)).filter((item) => item !== 'sample.pdf'), before);
});
