import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import type { OperationAnswer } from '../server/operations.ts';
import { readJobs } from '../src/jobs/list.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const actor = 'Synthetic warranty agent';

type Input = Record<string, unknown>;
type Call = (name: string, input: Input) => Promise<OperationAnswer>;

function ok(answer: OperationAnswer): Record<string, unknown> {
  if (!answer.ok) assert.fail(answer.error.code + ': ' + answer.error.message);
  return answer.result as Record<string, unknown>;
}

function refuses(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false);
  assert.equal(answer.error.code, code, answer.error.message);
}

const estimate = {
  defaultMarkupBps: 1000,
  taxRateBps: 0,
  categories: [{ categoryId: 'syn-site', code: 'S01', name: 'Synthetic Site' }],
  items: [{ itemId: 'syn-prep', categoryId: 'syn-site', code: 'S01.1', name: 'Synthetic Prep' }],
  lines: [{ lineId: 'syn-prep-ls', itemId: 'syn-prep', name: 'Synthetic lump sum', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100000, markupBps: null, taxable: false }],
};
const record = (jobId: string) => ({ jobId, customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Way', estimate });

test('the Warranty stage is set and read the same through HTTP, the CLI, MCP and the app', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-warranty-agent-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => {
      response.writeHead(500).end(error.message);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = 'http://127.0.0.1:' + address.port;
  const appFetch = ((path, init) => fetch(api + String(path), init)) as typeof fetch;
  const client = new Client({ name: 'projects-warranty-test', version: '0.0.0' });
  t.after(async () => {
    try {
      await client.close();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  const http: Call = async (name, input) => {
    const response = await appFetch('/api/operations/' + name, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input, actor: { kind: 'agent', label: actor } }),
    });
    return await response.json() as OperationAnswer;
  };
  const cli: Call = async (name, input) => {
    const stdout = await new Promise<string>((resolve) => {
      execFile(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', name, '--input', JSON.stringify(input)], {
        cwd: root, timeout: 30_000, env: { ...process.env, PROJECTS_API: api, PROJECTS_ACTOR_LABEL: actor },
      }, (_error, output) => resolve(output));
    });
    assert.ok(stdout, name + ' CLI gave no answer');
    return JSON.parse(stdout) as OperationAnswer;
  };
  const mcp: Call = async (name, input) => {
    const response = await client.callTool({ name: name.replace('.', '_'), arguments: input });
    const answer = response.structuredContent as OperationAnswer;
    assert.ok(answer, JSON.stringify(response.content));
    return answer;
  };
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api, '--actor-label', actor],
  }));

  ok(await cli('estimate.import', { ...record('SYN-W-CLI'), warranty: { startDate: '2025-05-01' } }));
  ok(await mcp('estimate.import', { ...record('SYN-W-MCP'), warranty: {} }));
  ok(await http('estimate.import', record('SYN-W-PLAIN')));
  // The same import by another route is the same request.
  assert.equal(ok(await http('estimate.import', { ...record('SYN-W-CLI'), warranty: { startDate: '2025-05-01' } })).replayed, true);
  refuses(await mcp('estimate.import', record('SYN-W-CLI')), 'job_exists');

  const listedEverywhere = async () => {
    const jobs = ok(await http('job.list', {})).jobs;
    assert.deepEqual(ok(await cli('job.list', {})).jobs, jobs);
    assert.deepEqual(ok(await mcp('job.list', {})).jobs, jobs);
    assert.deepEqual(await readJobs(appFetch), jobs, 'the Jobs screen reads the same list');
    return Object.fromEntries((jobs as Array<Record<string, unknown>>).map((job) => [job.jobId, [job.stage, job.contractStage, job.warranty]]));
  };
  assert.deepEqual(await listedEverywhere(), {
    'SYN-W-CLI': ['warranty', 'prospect', { startDate: '2025-05-01' }],
    'SYN-W-MCP': ['warranty', 'prospect', { startDate: null }],
    'SYN-W-PLAIN': ['prospect', undefined, undefined],
  });

  const set = { jobId: 'SYN-W-PLAIN', baseRevision: 1, requestId: 'designate', warranty: true, startDate: null };
  assert.deepEqual(ok(await mcp('job.set_warranty', set)).warranty, { startDate: null });
  assert.equal(ok(await cli('job.set_warranty', set)).replayed, true);
  assert.equal(ok(await http('job.set_warranty', set)).replayed, true);
  refuses(await cli('job.set_warranty', { jobId: 'SYN-W-PLAIN', baseRevision: 1, requestId: 'late', warranty: false }), 'stale_base_revision');
  refuses(await http('job.set_warranty', { jobId: 'SYN-W-PLAIN', baseRevision: 2, requestId: 'same', warranty: true }), 'warranty_unchanged');
  ok(await cli('job.set_warranty', { jobId: 'SYN-W-CLI', baseRevision: 1, requestId: 'remove', warranty: false }));
  assert.deepEqual(await listedEverywhere(), {
    'SYN-W-CLI': ['prospect', undefined, undefined],
    'SYN-W-MCP': ['warranty', 'prospect', { startDate: null }],
    'SYN-W-PLAIN': ['warranty', 'prospect', { startDate: null }],
  });

  for (const [jobId, warranty] of [['SYN-W-MCP', { startDate: null }], ['SYN-W-CLI', undefined]] as const) {
    const read = ok(await http('job.read', { jobId }));
    assert.deepEqual(read.warranty, warranty);
    assert.deepEqual(ok(await cli('job.read', { jobId })), read);
    assert.deepEqual(ok(await mcp('job.read', { jobId })), read);
    const route = await (await appFetch('/api/jobs/' + jobId)).json() as { warranty?: unknown };
    assert.deepEqual(route.warranty, warranty, 'the app job route reads the same designation');
  }
});
