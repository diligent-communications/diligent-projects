import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { operations, type OperationAnswer } from '../server/operations.ts';
import type { EstimateTemplate } from '../src/estimate/model.ts';
import { pinSavedRevision } from '../src/jobs/packet.ts';
import type { Actor, JobSnapshot, LocalRecord } from '../src/jobs/revision.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const planPath = join(root, 'checks', 'fixtures', 'synthetic-plan.txt');
const planBytes = readFileSync(planPath);
const templateText = readFileSync(join(root, 'src', 'estimate', 'template.json'), 'utf8');
const template = JSON.parse(templateText) as EstimateTemplate;

type Call = (operation: string, input: Record<string, unknown>) => Promise<OperationAnswer>;

async function startApi() {
  const directory = mkdtempSync(join(tmpdir(), 'projects-agent-'));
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
    store,
    async close() {
      server.close();
      await once(server, 'close');
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function runProjects(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], {
      cwd: root,
      env: { ...process.env, ...env },
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

function ok(answer: OperationAnswer): Record<string, unknown> {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Record<string, unknown>;
}

function refusedWith(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `${answer.operation} should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code);
}

function lineRow(estimate: Record<string, unknown>, lineId: string) {
  const row = (estimate.rows as Array<Record<string, unknown>>).find((item) => item.kind === 'line' && item.lineId === lineId);
  if (!row) assert.fail(`missing line ${lineId}`);
  return row as { helper: string; calculation: string; projection: Record<string, number | string | null> };
}

/** What the app shows on Preview for a saved revision: its own GET of the job, a synced record, and its own pin. */
async function appPreview(api: string, jobId: string) {
  const response = await fetch(`${api}/api/jobs/${jobId}`);
  const job = await response.json() as { revision: number; snapshot: JobSnapshot };
  const record: LocalRecord = {
    snapshot: job.snapshot,
    baseRevision: job.revision,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: true,
    browserSaveError: false,
  };
  return { job, packet: pinSavedRevision(record, template).pinnedPreview?.packet };
}

/**
 * The synthetic Estimate job, run the same way through any agent route. `attach` sends the plan the way that route
 * sends files. Returns the operations it used, for the coverage check.
 */
async function syntheticJob(call: Call, jobId: string, label: string, attach: (input: Record<string, unknown>) => Promise<OperationAnswer>) {
  const used = new Set<string>();
  const run: Call = async (operation, input) => {
    used.add(operation);
    return call(operation, input);
  };
  const expectedActor: Actor = { kind: 'agent', label };

  // 1. Create the job and update customer details.
  assert.equal(ok(await run('job.create', { jobId, customerName: 'Synthetic Customer', customerPhone: '555-0100', siteLabel: '100 Synthetic Street' })).revision, 1);
  const details = ok(await run('job.update_details', { jobId, baseRevision: 1, requestId: `${jobId}-details`, customerPhone: '555-0199' }));
  assert.equal(details.revision, 2);

  // 2. Attach the synthetic plan and read it back byte for byte.
  used.add('document.attach');
  const attachInput = { jobId, baseRevision: 2, requestId: `${jobId}-plan`, mediaType: 'text/plain' };
  const attached = ok(await attach(attachInput));
  assert.equal(attached.revision, 3);
  const documentId = (attached.snapshot as JobSnapshot).documents[0]?.id ?? '';
  assert.equal((attached.snapshot as JobSnapshot).documents[0]?.name, 'synthetic-plan.txt');
  const document = ok(await run('document.read', { jobId, documentId }));
  assert.equal(Buffer.from(document.bytesBase64 as string, 'base64').equals(planBytes), true);
  assert.equal(document.sha256Verified, true);

  // 3. Start from the reusable template without changing it.
  const templateBefore = ok(await run('template.read', {}));
  assert.deepEqual(templateBefore, template);
  assert.equal(ok(await run('estimate.start', { jobId, baseRevision: 3, requestId: `${jobId}-start` })).revision, 4);
  assert.deepEqual(ok(await run('template.read', { templateId: 'rough-bid-starter' })), templateBefore);
  assert.equal(readFileSync(join(root, 'src', 'estimate', 'template.json'), 'utf8'), templateText);

  // 4. Edit quantities, inspect the helper, override, recalculate and reconnect.
  ok(await run('estimate.set_quantity', { jobId, baseRevision: 4, requestId: `${jobId}-doors`, lineId: 'exterior-doors', quantity: 2 }));
  let estimate = ok(await run('estimate.read', { jobId }));
  assert.equal(lineRow(estimate, 'exterior-doors').calculation, '2 × $450.00 = $900.00. Cost used $900.00, plus 10% markup = $990.00 charge.');
  assert.equal((estimate.total as { formatted: string }).formatted, '$1,210.00');
  ok(await run('estimate.set_manual_cost', { jobId, baseRevision: 5, requestId: `${jobId}-manual`, lineId: 'materials', manualCostCents: 25000 }));
  ok(await run('estimate.set_quantity', { jobId, baseRevision: 6, requestId: `${jobId}-materials`, lineId: 'materials', quantity: 15 }));
  estimate = ok(await run('estimate.read', { jobId }));
  assert.equal(lineRow(estimate, 'materials').helper, 'disconnected');
  assert.equal(lineRow(estimate, 'materials').projection.usedCostCents, 25000);
  assert.equal(lineRow(estimate, 'materials').projection.proposedCostCents, 30000);
  const reconnectInput = { jobId, baseRevision: 7, requestId: `${jobId}-reconnect`, lineId: 'materials' };
  const reconnected = ok(await run('estimate.reconnect', reconnectInput));
  assert.equal(reconnected.revision, 8);
  estimate = ok(await run('estimate.read', { jobId }));
  assert.equal(lineRow(estimate, 'materials').helper, 'connected');
  assert.equal(lineRow(estimate, 'materials').projection.usedCostCents, 30000);

  // 6. A stale write is refused without touching the saved job; a retry replays; a reused request ID is refused.
  const saved = ok(await run('job.read', { jobId }));
  refusedWith(await run('estimate.set_quantity', { jobId, baseRevision: 7, requestId: `${jobId}-stale`, lineId: 'carpet', quantity: 3 }), 'stale_base_revision');
  const replay = ok(await run('estimate.reconnect', reconnectInput));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 8);
  assert.deepEqual(replay.snapshot, reconnected.snapshot);
  const attachReplay = ok(await attach(attachInput));
  assert.equal(attachReplay.replayed, true);
  refusedWith(await run('estimate.reconnect', { ...reconnectInput, lineId: 'carpet' }), 'request_id_reused');
  assert.deepEqual(ok(await run('job.read', { jobId })), saved);
  assert.equal((saved.snapshot as JobSnapshot).documents.length, 1);

  // Remove a second document and save a whole snapshot, as the app's sync does.
  ok(await run('document.attach', { jobId, baseRevision: 8, requestId: `${jobId}-extra`, name: 'extra.txt', bytesBase64: Buffer.from('extra').toString('base64') }));
  ok(await run('document.remove', { jobId, baseRevision: 9, requestId: `${jobId}-remove`, documentId: `doc-${jobId}-extra` }));
  const current = ok(await run('job.read', { jobId })).snapshot as JobSnapshot;
  const snapshotSave = ok(await run('job.save_snapshot', { jobId, baseRevision: 10, requestId: `${jobId}-snapshot`, snapshot: { ...current, siteLabel: '101 Synthetic Street' } }));
  assert.equal(snapshotSave.revision, 11);

  // 5. Every revision names this agent.
  const job = ok(await run('job.read', { jobId }));
  assert.deepEqual(job.createdBy, expectedActor);
  const history = job.history as Array<{ revision: number; actor: Actor }>;
  assert.deepEqual(history.map((entry) => entry.revision), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  for (const entry of history) assert.deepEqual(entry.actor, expectedActor);
  const revision4 = ok(await run('revision.read', { jobId, revision: 4 }));
  assert.deepEqual(revision4.savedBy, expectedActor);
  assert.equal((revision4.snapshot as JobSnapshot).draft?.lines.length, 3);

  // 7. The preview of the saved revision.
  const preview = ok(await run('preview.read', { jobId }));
  assert.equal(preview.revision, 11);
  const earlier = ok(await run('preview.read', { jobId, revision: 8 }));
  assert.equal(earlier.revision, 8);
  return { used, preview, earlier };
}

test('an agent runs the synthetic Estimate job through the CLI, and its preview is the app\'s', async () => {
  const api = await startApi();
  try {
    const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
    const call: Call = async (operation, input) => {
      const result = await runProjects([operation, '--input', JSON.stringify(input)], env);
      const answer = JSON.parse(result.stdout) as OperationAnswer;
      assert.equal(result.code, answer.ok ? 0 : 1);
      return answer;
    };
    const attach = async (input: Record<string, unknown>) => {
      // Flags rather than --input, and the plan read from disk with --file.
      const result = await runProjects([
        'document.attach', '--jobId', String(input.jobId), '--baseRevision', String(input.baseRevision),
        '--requestId', String(input.requestId), '--mediaType', String(input.mediaType), '--file', planPath,
      ], env);
      return JSON.parse(result.stdout) as OperationAnswer;
    };
    const { used, preview, earlier } = await syntheticJob(call, 'SYN-JOB-CLI', 'Synthetic CLI agent', attach);
    assert.deepEqual([...used].sort(), operations.map((operation) => operation.name).sort());

    const app = await appPreview(api.api, 'SYN-JOB-CLI');
    assert.equal(app.job.revision, 11);
    assert.deepEqual(preview.packet, app.packet);
    assert.deepEqual(ok(await call('revision.read', { jobId: 'SYN-JOB-CLI', revision: 11 })).snapshot, app.job.snapshot);
    assert.equal((earlier.packet as { revision: number }).revision, 8);

    // A person's edit in the app moves the job; the agent's write on the older revision is refused and the person's edit stays.
    const edited = { ...app.job.snapshot, customerName: 'Synthetic Customer Two' };
    const personSave = await fetch(`${api.api}/api/jobs/SYN-JOB-CLI/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ opId: 'op-app-edit', baseRevision: 11, snapshot: edited }),
    });
    assert.equal(personSave.status, 200);
    refusedWith(await call('job.update_details', { jobId: 'SYN-JOB-CLI', baseRevision: 11, requestId: 'late-agent-edit', customerName: 'Agent Name' }), 'stale_base_revision');
    const after = ok(await call('job.read', { jobId: 'SYN-JOB-CLI' }));
    assert.equal(after.revision, 12);
    assert.equal((after.snapshot as JobSnapshot).customerName, 'Synthetic Customer Two');
    const last = (after.history as Array<{ revision: number; requestId: string; actor: Actor; operation: string }>).at(-1);
    assert.equal(last?.revision, 12);
    assert.equal(last?.requestId, 'op-app-edit');
    assert.deepEqual(last?.actor, { kind: 'person' });
    assert.equal(last?.operation, 'job.save_snapshot');

    // Usage errors never reach the API: unknown inputs, a fractional quantity, and a non-loopback address.
    const unknownFlag = await runProjects(['job.read', '--jobId', 'SYN-JOB-CLI', '--nope', '1'], env);
    assert.equal(unknownFlag.code, 2);
    const fraction = await runProjects(['estimate.set_quantity', '--jobId', 'SYN-JOB-CLI', '--baseRevision', '12', '--lineId', 'carpet', '--quantity', '1.5'], env);
    assert.equal(fraction.code, 2);
    const foreign = await runProjects(['job.read', '--jobId', 'SYN-JOB-CLI', '--api', 'http://example.invalid:5199'], env);
    assert.equal(foreign.code, 2);
    assert.equal(ok(await call('job.read', { jobId: 'SYN-JOB-CLI' })).revision, 12);
    const missingBase = await runProjects(['estimate.set_quantity', '--jobId', 'SYN-JOB-CLI', '--lineId', 'carpet', '--quantity', '0'], env);
    assert.equal(missingBase.code, 1);
    assert.equal((JSON.parse(missingBase.stdout) as { error: { code: string } }).error.code, 'base_revision_required');

    const help = await runProjects(['help'], env);
    assert.equal(help.code, 0);
    for (const operation of operations) assert.match(help.stdout, new RegExp(operation.name.replace('.', '\\.')));
    const catalog = JSON.parse((await runProjects(['catalog'], env)).stdout) as { operations: Array<{ name: string }> };
    assert.equal(catalog.operations.length, operations.length);
  } finally {
    await api.close();
  }
});

test('an agent runs the synthetic Estimate job through the MCP server, and its preview is the app\'s', async () => {
  const api = await startApi();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api.api, '--actor-label', 'Synthetic MCP agent'],
    cwd: root,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'synthetic-test-client', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), operations.map((operation) => operation.tool).sort());
    for (const tool of tools) {
      const operation = operations.find((item) => item.tool === tool.name);
      assert.equal(tool.annotations?.readOnlyHint, operation?.access === 'read');
      assert.equal((tool.inputSchema as { additionalProperties?: boolean }).additionalProperties, false);
    }
    const call: Call = async (operation, input) => {
      const tool = operations.find((item) => item.name === operation)?.tool ?? operation;
      const result = await client.callTool({ name: tool, arguments: input });
      const answer = result.structuredContent as OperationAnswer;
      assert.equal(result.isError === true, !answer.ok);
      assert.deepEqual(JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '{}'), answer);
      return answer;
    };
    const attach = (input: Record<string, unknown>) => call('document.attach', { ...input, name: 'synthetic-plan.txt', bytesBase64: planBytes.toString('base64') });
    const { used, preview } = await syntheticJob(call, 'SYN-JOB-MCP', 'Synthetic MCP agent', attach);
    assert.deepEqual([...used].sort(), operations.map((operation) => operation.name).sort());

    const app = await appPreview(api.api, 'SYN-JOB-MCP');
    assert.deepEqual(preview.packet, app.packet);

    refusedWith(await call('estimate.set_quantity', { jobId: 'SYN-JOB-MCP', baseRevision: 11, requestId: 'mcp-text-qty', lineId: 'carpet', quantity: '2' }), 'invalid_input');
    const unknown = await client.callTool({ name: 'no_such_tool', arguments: {} });
    assert.equal(unknown.isError, true);
  } finally {
    await client.close();
    await api.close();
  }
});
