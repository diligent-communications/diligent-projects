import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';

test('the CLI and MCP list and choose on the same installed theme store', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-theme-agent-'));
  const store = createJobStore(directory);
  const server = createServer((req, res) => {
    void handleApi(store, req, res).catch(() => res.writeHead(500).end());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const client = new Client({ name: 'synthetic-theme-client', version: '0.0.0' });
  const cli = (...args: string[]) => new Promise<{ ok: boolean; result: { revision: number; choice: { mode: string; theme: string } } }>((resolve, reject) => {
    // The API runs in this process, so the child must be allowed to run while we answer.
    execFile(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', ...args, '--api', api], { cwd }, (error, stdout) => {
      if (error) { reject(error); return; }
      try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(parseError); }
    });
  });
  try {
    const before = await cli('theme.list');
    assert.equal(before.ok, true);
    assert.deepEqual(before.result.choice, { mode: 'system', theme: 'github' });
    const dark = await cli('theme.choose', '--baseRevision', String(before.result.revision), '--mode', 'dark');
    assert.equal(dark.ok, true);
    assert.deepEqual(dark.result.choice, { mode: 'dark', theme: 'github' });

    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
      cwd, stderr: 'pipe',
    }));
    const listed = await client.callTool({ name: 'theme_list', arguments: {} });
    assert.equal(listed.isError, false);
    assert.deepEqual((listed.structuredContent as { result: unknown }).result, {
      revision: dark.result.revision, choice: dark.result.choice, themes: [{ id: 'github', name: 'GitHub' }],
    });
    const system = await client.callTool({
      name: 'theme_choose', arguments: { baseRevision: dark.result.revision, requestId: 'synthetic-theme-mcp', mode: 'system' },
    });
    assert.equal(system.isError, false);
    const { result } = system.structuredContent as { result: { choice: unknown; revision: number } };
    assert.deepEqual(result.choice, { mode: 'system', theme: 'github' });
    assert.equal(result.revision, dark.result.revision + 1);
  } finally {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
