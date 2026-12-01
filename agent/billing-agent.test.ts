/**
 * End to end with synthetic data: an agent, through the real `projects` CLI and through the MCP server over stdio,
 * sets the invoice number series, adds a customer, drafts, issues, reprints, voids and reissues a standalone invoice
 * against one local API. Between them the steps call every Billing operation, and a person's plain read of the
 * operations route returns the same frozen face.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { billingOperations, type OperationAnswer } from '../server/operations.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

async function startApi() {
  const directory = mkdtempSync(join(tmpdir(), 'projects-billing-agent-'));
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
    /** A person's read on the same operations route the app will use. */
    async personRead(name: string, input: Record<string, unknown>): Promise<OperationAnswer> {
      const response = await fetch(`${api}/api/operations/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input, actor: { kind: 'person' } }) });
      return (await response.json()) as OperationAnswer;
    },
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

type Call = (operation: string, input: Record<string, unknown>) => Promise<OperationAnswer>;
type Result = Record<string, any>;

function ok(answer: OperationAnswer): Result {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Result;
}

function refusedWith(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `${answer.operation} should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code);
  return answer;
}

/** The Billing story both agent routes run. Returns the operations it called and the first invoice's face and digest. */
async function agentBillsAStandaloneInvoice(tracked: Call, label: string) {
  const used = new Set<string>();
  const call: Call = (operation, input) => {
    used.add(operation);
    return tracked(operation, input);
  };

  // 1. The series and the business printed on invoices.
  const settings = ok(await call('billing.get_settings', {}));
  assert.equal(settings.nextNumberText, 'INV-0001');
  const series = ok(await call('billing.update_settings', { baseRevision: settings.revision, requestId: 'series', prefix: 'SYN-', nextNumber: 101, business: { name: 'Sample Builder Co', address: '9 Sample Road' } }));
  assert.equal(series.data.nextNumberText, 'SYN-0101');
  assert.deepEqual(series.history.actor, { kind: 'agent', label });

  // 2. A customer.
  const customer = ok(await call('billing.create_customer', { requestId: 'customer-a', customerId: 'cus-syn-a', name: 'Synthetic Customer A', billingAddress: '2 Sample Avenue' })).data.customer;
  assert.equal((ok(await call('billing.list_customers', { query: 'synthetic' })).customers as Result[]).length, 1);

  // 3. A draft with two lines: tax and total are missing, not zero, and issue is refused.
  const draft = ok(await call('billing.create_invoice', { requestId: 'draft-1', invoiceId: 'inv-syn-1', customerId: customer.customerId }));
  let revision = draft.revision as number;
  revision = ok(await call('billing.put_invoice_line', { invoiceId: 'inv-syn-1', baseRevision: revision, requestId: 'line-1', line: { lineId: 'l1', description: 'Synthetic repair labor', amountCents: 40_000 } })).revision;
  revision = ok(await call('billing.put_invoice_line', { invoiceId: 'inv-syn-1', baseRevision: revision, requestId: 'line-2', line: { lineId: 'l2', description: 'Synthetic materials', amountCents: 10_000 } })).revision;
  revision = ok(await call('billing.put_invoice_line', { invoiceId: 'inv-syn-1', baseRevision: revision, requestId: 'line-3', line: { lineId: 'l3', description: 'Entered by mistake', amountCents: 1 } })).revision;
  revision = ok(await call('billing.remove_invoice_line', { invoiceId: 'inv-syn-1', baseRevision: revision, requestId: 'line-3-out', lineId: 'l3' })).revision;
  const read = ok(await call('billing.get_invoice', { invoiceId: 'inv-syn-1' }));
  assert.deepEqual(read.totals, { subtotalCents: 50_000, taxRateBps: null, taxCents: null, totalCents: null });
  assert.equal(read.numberText, 'Assigned when issued');
  refusedWith(await call('billing.issue_invoice', { invoiceId: 'inv-syn-1', baseRevision: revision, requestId: 'issue-early' }), 'tax_rate_missing');
  revision = ok(await call('billing.update_invoice', { invoiceId: 'inv-syn-1', baseRevision: revision, requestId: 'tax', changes: { taxRateBps: 825 } })).revision;

  // A deleted draft uses no number.
  const scrap = ok(await call('billing.create_invoice', { requestId: 'scrap' }));
  ok(await call('billing.remove_invoice', { invoiceId: scrap.data.invoice.invoiceId, baseRevision: scrap.revision, requestId: 'scrap-out' }));

  // 4. Issue: SYN-0101. The same request again returns the same number; a new request is refused.
  const issue = { invoiceId: 'inv-syn-1', baseRevision: revision, requestId: 'issue-1' };
  const issued = ok(await call('billing.issue_invoice', issue));
  assert.equal(issued.data.invoice.number, 'SYN-0101');
  assert.equal(issued.data.totals.totalCents, 50_000 + 4_125);
  const replay = ok(await call('billing.issue_invoice', issue));
  assert.equal(replay.replayed, true);
  assert.equal(replay.data.invoice.number, 'SYN-0101');
  refusedWith(await call('billing.issue_invoice', { ...issue, requestId: 'issue-1-again' }), 'invoice_already_issued');

  // 5. Edit the customer and the business name: the reprint is the same face and digest.
  const first = ok(await call('billing.reprint_invoice', { invoiceId: 'inv-syn-1' }));
  const current = ok(await call('billing.get_customer', { customerId: customer.customerId })).customer;
  ok(await call('billing.update_customer', { customerId: customer.customerId, baseRevision: current.revision, requestId: 'rename-customer', changes: { name: 'Renamed Synthetic Customer' } }));
  const nowSettings = ok(await call('billing.get_settings', {}));
  ok(await call('billing.update_settings', { baseRevision: nowSettings.revision, requestId: 'rename-business', business: { name: 'Renamed Builder Co' } }));
  const again = ok(await call('billing.reprint_invoice', { invoiceId: 'inv-syn-1' }));
  assert.deepEqual(again.face, first.face);
  assert.equal(again.digest, first.digest);
  assert.equal(again.face.billTo.name, 'Synthetic Customer A');
  assert.equal(again.face.seller.name, 'Sample Builder Co');

  // 6. Void it and reissue a corrected copy under a new number that points back.
  refusedWith(await call('billing.update_invoice', { invoiceId: 'inv-syn-1', baseRevision: issued.revision, requestId: 'late-edit', changes: { memo: 'late' } }), 'invoice_not_draft');
  ok(await call('billing.void_invoice', { invoiceId: 'inv-syn-1', baseRevision: issued.revision, requestId: 'void-1', reason: 'Materials amount was wrong' }));
  const corrected = ok(await call('billing.create_invoice', { requestId: 'fix-1', invoiceId: 'inv-syn-2', replacesInvoiceId: 'inv-syn-1' }));
  const fixed = ok(await call('billing.put_invoice_line', { invoiceId: 'inv-syn-2', baseRevision: corrected.revision, requestId: 'fix-line', line: { lineId: 'l2', description: 'Synthetic materials', amountCents: 12_000 } }));
  const reissued = ok(await call('billing.issue_invoice', { invoiceId: 'inv-syn-2', baseRevision: fixed.revision, requestId: 'issue-2' }));
  assert.equal(reissued.data.invoice.number, 'SYN-0102');
  assert.equal(reissued.data.invoice.issue.face.replacesNumber, 'SYN-0101');
  assert.equal(reissued.data.invoice.issue.face.billTo.name, 'Renamed Synthetic Customer', 'the new face takes the customer as it is now');
  const voided = ok(await call('billing.reprint_invoice', { invoiceId: 'inv-syn-1' }));
  assert.equal(voided.status, 'void');
  assert.equal(voided.replacedByNumber, 'SYN-0102');
  assert.deepEqual(voided.face, first.face);

  // 7. The register, the next number, and the history.
  const register = ok(await call('billing.list_invoices', {})).invoices as Result[];
  assert.deepEqual(register.map((row) => [row.number, row.status]), [['SYN-0101', 'void'], ['SYN-0102', 'issued']]);
  assert.equal(ok(await call('billing.get_settings', {})).nextNumberText, 'SYN-0103');
  const history = ok(await call('billing.history', {})).history as Result[];
  for (const entry of history) assert.deepEqual(entry.actor, { kind: 'agent', label });
  return { used, face: first.face, digest: first.digest };
}

test('an agent sets the series and issues, reprints, voids and reissues a standalone invoice through the CLI', async () => {
  const api = await startApi();
  try {
    const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
    const call: Call = async (operation, input) => {
      const result = await runProjects([operation, '--input', JSON.stringify(input)], env);
      const answer = JSON.parse(result.stdout) as OperationAnswer;
      assert.equal(result.code, answer.ok ? 0 : 1, result.stderr);
      return answer;
    };
    const run = await agentBillsAStandaloneInvoice(call, 'Synthetic CLI agent');
    assert.deepEqual([...run.used].sort(), billingOperations.map((operation) => operation.name).sort(), 'the CLI called every Billing operation');
    const person = ok(await api.personRead('billing.reprint_invoice', { invoiceId: 'inv-syn-1' }));
    assert.deepEqual([person.face, person.digest], [run.face, run.digest]);

    // Flags work too, and the help lists every Billing operation.
    const flags = await runProjects(['billing.get_invoice', '--invoiceId', 'inv-syn-2'], env);
    assert.equal(flags.code, 0, flags.stdout);
    const help = await runProjects(['help'], env);
    for (const operation of billingOperations) assert.ok(help.stdout.includes(operation.name), operation.name);
    assert.match((await runProjects(['help', 'billing.issue_invoice'], env)).stdout, /--baseRevision/);
  } finally {
    await api.close();
  }
});

test('an agent sets the series and issues, reprints, voids and reissues a standalone invoice through the MCP server', async () => {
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
    for (const operation of billingOperations) {
      const tool = tools.find((item) => item.name === operation.tool);
      assert.ok(tool, operation.tool);
      assert.equal(tool.annotations?.readOnlyHint, operation.access === 'read');
      assert.equal(tool.annotations?.destructiveHint, operation.destructive);
    }
    assert.equal(tools.find((item) => item.name === 'billing_void_invoice')?.annotations?.destructiveHint, true);
    const call: Call = async (operation, input) => {
      const tool = billingOperations.find((item) => item.name === operation)?.tool ?? operation.replaceAll('.', '_');
      const result = await client.callTool({ name: tool, arguments: input });
      const answer = result.structuredContent as OperationAnswer;
      assert.equal(result.isError === true, !answer.ok);
      return answer;
    };
    const run = await agentBillsAStandaloneInvoice(call, 'Synthetic MCP agent');
    assert.deepEqual([...run.used].sort(), billingOperations.map((operation) => operation.name).sort(), 'MCP called every Billing operation');
    const person = ok(await api.personRead('billing.reprint_invoice', { invoiceId: 'inv-syn-1' }));
    assert.deepEqual([person.face, person.digest], [run.face, run.digest]);
  } finally {
    await client.close();
    await api.close();
  }
});
