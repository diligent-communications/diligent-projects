import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import type { OperationAnswer } from '../server/operations.ts';
import type { WordingStatus } from '../src/documents/wording.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

async function startApi() {
  const directory = mkdtempSync(join(tmpdir(), 'projects-notices-agent-'));
  const store = createJobStore(directory);
  const server: Server = createServer((request, response) => {
    handleApi(store, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const api = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  return {
    api,
    directory,
    async close() {
      server.close();
      await once(server, 'close');
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function runProjects(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], { cwd: root, env: { ...process.env, ...env }, timeout: 30_000 }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
}

test('CLI and MCP discover, import, read back, and remove both Washington contract notice entries', async () => {
  const api = await startApi();
  const client = new Client({ name: 'synthetic-notices-test', version: '0.0.0' });
  const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI' };
  const cli = async (...args: string[]) => {
    const command = await runProjects(args, env);
    assert.ok(command.code === 0 || command.code === 1, command.stderr);
    return JSON.parse(command.stdout) as OperationAnswer;
  };
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const tool = name.replace(/\./g, '_');
    const response = await client.callTool({ name: tool, arguments: args });
    const content = response.content as Array<{ type: string; text: string }>;
    return JSON.parse(content[0]!.text) as OperationAnswer;
  };

  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--actor-label', 'Synthetic MCP'],
      cwd: root,
      env: { ...process.env, PROJECTS_API: api.api },
    }));

    const initial = ok<WordingStatus>(await mcp('documents.wording_status', {}));
    assert.equal(initial.papers['contract.defect_notice'].loaded, false);
    assert.equal(initial.papers['contract.customer_notice'].loaded, false);

    const defectSlots = { title: 'Synthetic Defect Notice', citation: 'Synthetic Citation 1', body: 'Synthetic defect notice body.' };
    const customerSlots = { title: 'Synthetic Notice to Customer', citation: 'Synthetic Citation 2', body: 'Synthetic customer notice body.', note: 'Synthetic receipt line.' };
    const packPath = join(api.directory, 'notices-pack.json');
    writeFileSync(packPath, JSON.stringify({
      schema: 'wording-pack/v1',
      source: 'Synthetic CLI pack',
      papers: {
        'contract.defect_notice': defectSlots,
        'contract.customer_notice': customerSlots,
      },
    }));

    const loaded = ok<{ data: WordingStatus }>(await cli('documents.load_wording', '--baseRevision', '1', '--requestId', 'cli-load-notices', '--file', packPath));
    assert.equal(loaded.data.papers['contract.defect_notice'].loaded, true);
    assert.equal(loaded.data.papers['contract.customer_notice'].loaded, true);

    const mcpStatus = ok<WordingStatus>(await mcp('documents.wording_status', {}));
    assert.deepEqual(mcpStatus.papers, loaded.data.papers);

    const mcpDefect = ok<{ slots: typeof defectSlots; sample: boolean }>(await mcp('documents.read_wording', { paper: 'contract.defect_notice' }));
    assert.deepEqual(mcpDefect.slots, defectSlots);
    assert.equal(mcpDefect.sample, false);

    const cliCustomer = ok<{ slots: typeof customerSlots; sample: boolean }>(await cli('documents.read_wording', '--paper', 'contract.customer_notice'));
    assert.deepEqual(cliCustomer.slots, customerSlots);
    assert.equal(cliCustomer.sample, false);

    // Replace customer notice as sample via MCP and read back via CLI
    const sampleCustomer = { title: 'Synthetic Sample Customer Notice', body: 'Synthetic sample body.' };
    const replaced = ok<{ data: WordingStatus }>(await mcp('documents.load_wording', {
      baseRevision: loaded.data.revision,
      requestId: 'mcp-sample-customer',
      pack: { schema: 'wording-pack/v1', source: 'Synthetic MCP', sample: true, papers: { 'contract.customer_notice': sampleCustomer } },
    }));
    assert.equal(replaced.data.papers['contract.customer_notice'].sample, true);
    assert.equal(ok<{ sample: boolean }>(await cli('documents.read_wording', '--paper', 'contract.customer_notice')).sample, true);

    // Remove defect notice via CLI and confirm MCP sees unloaded state
    const removed = ok<{ data: WordingStatus }>(await cli('documents.remove_wording', '--baseRevision', String(replaced.data.revision), '--requestId', 'cli-remove-defect', '--paper', 'contract.defect_notice'));
    assert.equal(removed.data.papers['contract.defect_notice'].loaded, false);
    const missing = await mcp('documents.read_wording', { paper: 'contract.defect_notice' });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.error.code, 'wording_not_loaded');
  } finally {
    await client.close().catch(() => undefined);
    await api.close();
  }
});
