/**
 * End to end with synthetic data: an agent, through the real `projects` CLI and through the MCP server over stdio,
 * sets the invoice number series, adds a customer, drafts, issues, reprints, voids and reissues a standalone invoice
 * against one local API. Between them the steps call every Billing operation, and a person's plain read of the
 * operations route returns the same frozen face. The last test is the full run of plan section 7: standalone and
 * Draw invoices together, alternating the CLI, the MCP server and the app's own transports.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { blockBillingStage } from '../checks/billing-stage-fault.ts';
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
import { forText } from '../src/billing/display.ts';
import { createBillingWriter, createDocumentsWriter, readBilling, sendStoredBillingWrite, type InvoiceRow, type InvoiceView, type SettingsView } from '../src/billing/http-transport.ts';
import { exclusionsId, wordingFileLimit, type WordingStatus } from '../src/documents/wording.ts';
import { drawsBillingReads, drawsScreenHooks, readDrawsStanding } from '../src/draws/http-transport.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const logoBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/mQAAAAASUVORK5CYII=', 'base64');
const logoDocument = { fileName: 'synthetic.png', mediaType: 'image/png' };
const logoUpload = { document: logoDocument, documentBase64: logoBytes.toString('base64') };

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
    directory,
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

test('app transport, CLI and MCP create equivalent blank, existing-customer, staged-customer and corrected drafts', async () => {
  const api = await startApi();
  const client = new Client({ name: 'synthetic-invoice-create-test', version: '0.0.0' });
  const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic create' };
  const appFetch: typeof fetch = (url, options) => fetch(`${api.api}${url}`, options);
  const create = {
    app: async (input: Record<string, unknown>) => {
      const response = await sendStoredBillingWrite<InvoiceView>('create_invoice', JSON.stringify({ input, actor: { kind: 'person' } }), appFetch);
      assert.ok(response.ok);
      assert.equal(response.revision, 1);
      return response.data;
    },
    cli: async (input: Record<string, unknown>) => {
      const args = ['billing.create_invoice', '--input', JSON.stringify(input)];
      const command = await runProjects(args, env);
      assert.equal(command.code, 0, command.stderr || command.stdout);
      const result = ok(JSON.parse(command.stdout));
      assert.equal(result.revision, 1);
      return result.data as InvoiceView;
    },
    mcp: async (input: Record<string, unknown>) => {
      const reply = await client.callTool({ name: 'billing_create_invoice', arguments: input });
      assert.equal(Boolean(reply.isError), false);
      const result = ok(reply.structuredContent as OperationAnswer);
      assert.equal(result.revision, 1);
      return result.data as InvoiceView;
    },
  };
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--experimental-strip-types', 'agent/mcp-server.ts'], cwd: root, env,
    }));
    const tools = (await client.listTools()).tools;
    const initial = tools.find(({ name }) => name === 'billing_create_invoice')?.inputSchema.properties?.initial;
    assert.ok(initial && 'type' in initial && initial.type === 'object');
    const existing = { customerId: 'buyer-syn', name: 'Synthetic Existing' };
    ok(await api.personRead('billing.create_customer', { requestId: 'parity-existing', ...existing }));
    const mixed = {
      taxRateBps: 0, memo: 'Synthetic memo', lines: [
        { lineId: 'manual', description: 'Manual work', amountCents: 10000 },
        { lineId: 'priced', description: 'Priced work', quantityThousandths: 1500, unitPriceCents: 1 },
        { lineId: 'free', description: 'Prerequisite', quantityThousandths: 1000, unitPriceCents: 0 },
      ],
    };
    const staged = { name: 'Synthetic Staged', phone: '555-0102', email: 'billing@example.test', billingAddress: '2 Synthetic Ave' };
    const record = async (view: InvoiceView) => {
      const { draft, ...invoice } = view.invoice;
      assert.equal(invoice.status, 'draft');
      assert.equal(invoice.number, null);
      assert.equal(invoice.revision, 1);
      const readBack = await readBilling<InvoiceView>('get_invoice', { invoiceId: invoice.invoiceId }, appFetch);
      assert.ok(readBack.ok);
      assert.deepEqual(readBack.value.invoice, view.invoice);
      const customer = draft.customerId ? ok(await api.personRead('billing.get_customer', { customerId: draft.customerId })).customer : null;
      const { customerId: _id, ...fields } = customer ?? {};
      return { ...draft, customerId: draft.customerId ? fields : null, totals: view.totals };
    };
    const records = [];
    for (const [route, invoke] of Object.entries(create)) {
      const blank = await invoke({ requestId: `${route}-blank` });
      const selected = await invoke({ requestId: `${route}-existing`, customerId: existing.customerId, initial: { ...mixed, taxRateBps: null } });
      const compounded = await invoke({ requestId: `${route}-staged`, initial: { ...mixed, newCustomer: staged } });
      const source = await invoke({ requestId: `${route}-source`, customerId: existing.customerId, initial: mixed });
      const invoiceId = source.invoice.invoiceId;
      const issued = ok(await api.personRead('billing.issue_invoice', { requestId: `${route}-issue`, invoiceId, baseRevision: 1 }));
      ok(await api.personRead('billing.void_invoice', { requestId: `${route}-void`, invoiceId, baseRevision: issued.revision, reason: 'Synthetic correction' }));
      const corrected = await invoke({ requestId: `${route}-corrected`, replacesInvoiceId: invoiceId });
      assert.equal(corrected.invoice.replacesInvoiceId, invoiceId);
      assert.deepEqual(corrected.invoice.draft, source.invoice.draft);
      records.push(await Promise.all([blank, selected, compounded, corrected].map(record)));
    }
    assert.deepEqual(records[1], records[0]);
    assert.deepEqual(records[2], records[0]);
    assert.equal(records[0]?.[0]?.taxRateBps, null);
    assert.equal(records[0]?.[1]?.totals.totalCents, null);
    assert.equal(records[0]?.[2]?.totals.totalCents, 10002);
    assert.deepEqual(records[0]?.[2]?.lines.map(({ amountCents }) => amountCents), [10000, 2, 0]);
  } finally {
    await client.close();
    await api.close();
  }
});

test('app, Projects CLI and MCP edit the same guarded Washington notice settings', async () => {
  const api = await startApi();
  const client = new Client({ name: 'synthetic-registration-test', version: '0.0.0' });
  const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI' };
  const cli = async (name: string, input: Record<string, unknown> = {}) => {
    const command = await runProjects([name, '--input', JSON.stringify(input)], env);
    const answer = JSON.parse(command.stdout) as OperationAnswer;
    assert.equal(command.code, answer.ok ? 0 : 1, command.stderr);
    return answer;
  };
  const mcp = async (name: string, input: Record<string, unknown> = {}) => {
    const reply = await client.callTool({ name, arguments: input });
    const answer = reply.structuredContent as OperationAnswer;
    assert.equal(Boolean(reply.isError), !answer.ok);
    return answer;
  };
  const appFetch: typeof fetch = (url, options) => fetch(`${api.api}${url}`, options);
  const readApp = () => readBilling<SettingsView>('get_settings', {}, appFetch);
  const writeApp = createBillingWriter(appFetch);
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--experimental-strip-types', 'agent/mcp-server.ts'], cwd: root, env,
    }));
    const initial = await readApp();
    assert.ok(initial.ok);
    const appSaved = await writeApp<SettingsView>('update_settings', {
      baseRevision: initial.value.revision, business: { contractorRegistrationNumber: 'SYN-WA-0042' },
    });
    assert.ok(appSaved.ok);
    const cliSaved = ok(await cli('billing.update_settings', {
      baseRevision: appSaved.revision, requestId: 'synthetic-expiration',
      business: { contractorRegistrationExpirationDate: '2028-02-29' },
    }));
    refusedWith(await mcp('billing_update_settings', {
      baseRevision: appSaved.revision, requestId: 'synthetic-stale', business: { contractorBondOrDepositCents: 10 },
    }), 'stale_base_revision');
    refusedWith(await cli('billing.update_settings', {
      baseRevision: cliSaved.revision, requestId: 'synthetic-bad-date', business: { contractorRegistrationExpirationDate: '2027-02-29' },
    }), 'invalid_input');
    const raw = await fetch(`${api.api}/api/operations/billing.update_settings`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: `{"input":{"baseRevision":${cliSaved.revision},"requestId":"synthetic-decimal","business":{"contractorBondOrDepositCents":1.0}},"actor":{"kind":"person"}}`,
    });
    assert.equal(raw.status, 400);
    refusedWith(await raw.json() as OperationAnswer, 'invalid_input');
    const saved = ok(await mcp('billing_update_settings', {
      baseRevision: cliSaved.revision, requestId: 'synthetic-bond', business: { contractorBondOrDepositCents: 1234567 },
    }));
    const expected = {
      ...initial.value.business, contractorRegistrationNumber: 'SYN-WA-0042',
      contractorRegistrationExpirationDate: '2028-02-29', contractorBondOrDepositCents: 1234567,
    };
    assert.deepEqual(saved.data.business, expected);
    const appReadback = await readApp();
    assert.ok(appReadback.ok);
    assert.deepEqual(appReadback.value.business, expected);
    assert.deepEqual(ok(await cli('billing.get_settings')).business, expected);
    assert.deepEqual(ok(await mcp('billing_get_settings')).business, expected);
    const clear = await writeApp<SettingsView>('update_settings', {
      baseRevision: saved.revision, business: { contractorRegistrationNumber: null },
    });
    assert.ok(clear.ok);
    assert.deepEqual(ok(await mcp('billing_get_settings')).business, { ...expected, contractorRegistrationNumber: null });
  } finally {
    await client.close();
    await api.close();
  }
});

test('Projects CLI file import and MCP share the Documents store and the Settings switch writes alone', async () => {
  const api = await startApi();
  const client = new Client({ name: 'synthetic-wording-test', version: '0.0.0' });
  const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI' };
  const cli = async (...args: string[]) => {
    const command = await runProjects(args, env);
    const answer = JSON.parse(command.stdout) as OperationAnswer;
    assert.equal(command.code, answer.ok ? 0 : 1, command.stderr);
    return answer;
  };
  const mcp: Call = async (name, input) => {
    const reply = await client.callTool({ name: name.replace('.', '_'), arguments: input });
    const answer = reply.structuredContent as OperationAnswer;
    assert.ok(answer, JSON.stringify(reply.content));
    assert.equal(reply.isError === true, !answer.ok);
    return answer;
  };
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--experimental-strip-types', 'agent/mcp-server.ts'], cwd: root,
      env: { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic MCP' }, stderr: 'pipe',
    }));
    const tools = (await client.listTools()).tools;
    assert.equal(tools.filter((tool) => tool.name.startsWith('documents_')).length, 10);
    assert.equal(tools.find((tool) => tool.name === 'documents_remove_wording')?.annotations?.destructiveHint, true);
    assert.equal(tools.find((tool) => tool.name === 'documents_remove_contract_template')?.annotations?.destructiveHint, true);
    const file = join(api.directory, 'synthetic-wording.json');
    const flags = ['--baseRevision', '1', '--requestId', 'load-file', '--file', file];
    for (const fileText of ['not JSON', ' '.repeat(wordingFileLimit + 1)]) {
      writeFileSync(file, fileText);
      assert.equal((await runProjects(['documents.load_wording', ...flags], env)).code, 2);
    }
    const paper = 'waiver.conditional_progress';
    const initialSlots = { body: 'Synthetic waiver for {amount}.', title: 'Synthetic title' };
    const list = ['Synthetic exclusion.', 'Another synthetic exclusion.'];
    writeFileSync(file, JSON.stringify({ schema: 'wording-pack/v1', source: 'Synthetic file', papers: { [paper]: initialSlots }, lists: { [exclusionsId]: list } }));
    const loaded = ok(await cli('documents.load_wording', ...flags));
    assert.equal(loaded.data.waiverOnEveryDraw, true);
    assert.deepEqual(loaded.history.actor, { kind: 'agent', label: 'Synthetic CLI' });
    assert.deepEqual(ok(await mcp('documents.wording_status', {})).papers, loaded.data.papers);
    assert.deepEqual(ok(await mcp('documents.read_wording', { paper })).slots, initialSlots);
    assert.deepEqual(ok(await cli('documents.read_wording', '--paper', exclusionsId)).rows, list);
    const replacement = { body: 'Replacement synthetic waiver.' };
    const replaced = ok(await mcp('documents.load_wording', { requestId: 'replace-paper', baseRevision: loaded.revision,
      pack: { schema: 'wording-pack/v1', source: 'Synthetic MCP', papers: { [paper]: replacement } },
    }));
    assert.deepEqual(ok(await cli('documents.read_wording', '--paper', paper)).slots, replacement);
    assert.deepEqual(replaced.history.actor, { kind: 'agent', label: 'Synthetic MCP' });
    assert.deepEqual(ok(await cli('documents.wording_status')).lists, loaded.data.lists);
    const removed = ok(await cli('documents.remove_wording', '--baseRevision', String(replaced.revision), '--paper', paper));
    refusedWith(await mcp('documents.read_wording', { paper }), 'wording_not_loaded');
    const off = ok(await mcp('documents.update_settings', { requestId: 'switch-off', baseRevision: removed.revision, waiverOnEveryDraw: false }));
    assert.equal(off.data.waiverOnEveryDraw, false);
    const clientRequests: Record<string, unknown>[] = [];
    const send = createDocumentsWriter((url, init) => {
      clientRequests.push(JSON.parse(String(init?.body)));
      return fetch(`${api.api}${String(url)}`, init);
    });
    const on = await send<WordingStatus>('update_settings', { baseRevision: off.revision, waiverOnEveryDraw: true });
    assert.ok(on.ok);
    assert.equal(on.data.waiverOnEveryDraw, true);
    assert.deepEqual(on.data.papers, off.data.papers);
    assert.deepEqual(on.data.lists, off.data.lists);
    assert.equal(clientRequests.length, 1);
    assert.deepEqual(Object.keys(clientRequests[0]!.input as object).sort(), ['baseRevision', 'requestId', 'waiverOnEveryDraw']);
    assert.deepEqual(clientRequests[0]!.actor, { kind: 'person' });
  } finally {
    await client.close();
    await api.close();
  }
});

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
  const series = ok(await call('billing.update_settings', { baseRevision: settings.revision, requestId: 'series', prefix: 'SYN-', nextNumber: 101, business: {
    name: 'Sample Builder Co', address: '9 Sample Road', signerName: 'Synthetic Signer', signerTitle: 'Synthetic Manager',
  } }));
  assert.equal(series.data.nextNumberText, 'SYN-0101');
  assert.deepEqual(series.history.actor, { kind: 'agent', label });
  const profile = ok(await call('billing.get_settings', {}));
  assert.equal(profile.business.signerName, 'Synthetic Signer');
  assert.equal(profile.business.signerTitle, 'Synthetic Manager');
  const logo = ok(await call('billing.set_logo', { baseRevision: series.revision, requestId: 'add-logo', ...logoUpload }));
  const logoRead = ok(await call('billing.read_logo', {}));
  assert.deepEqual(Buffer.from(logoRead.bytesBase64, 'base64'), logoBytes);
  assert.deepEqual(logoRead.document, logo.data.logo);
  const cleared = ok(await call('billing.remove_logo', { baseRevision: logo.revision, requestId: 'clear-logo' }));
  assert.equal(cleared.data.logo, null);
  refusedWith(await call('billing.read_logo', {}), 'logo_not_set');

  // 2. A customer.
  const customer = ok(await call('billing.create_customer', { requestId: 'customer-a', customerId: 'cus-syn-a', name: 'Synthetic Customer A', billingAddress: '2 Sample Avenue' })).data.customer;
  assert.equal((ok(await call('billing.list_customers', { query: 'synthetic' })).customers as Result[]).length, 1);
  const compoundDraft = ok(await call('billing.create_invoice', { requestId: 'compound-draft', invoiceId: 'inv-compound' }));
  const compound = ok(await call('billing.create_invoice_customer', {
    invoiceId: 'inv-compound', baseRevision: compoundDraft.revision, requestId: 'compound-customer', name: 'Sample Compound',
  }));
  assert.equal(compound.data.invoice.draft.customerId, compound.data.customer.customerId);
  assert.equal(compound.revision, compoundDraft.revision + 1);
  ok(await call('billing.remove_invoice', { invoiceId: 'inv-compound', baseRevision: compound.revision, requestId: 'remove-compound' }));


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
    const file = join(api.directory, logoDocument.fileName);
    writeFileSync(file, logoBytes);
    const call: Call = async (operation, input) => {
      const args = operation === 'billing.set_logo'
        ? ['--baseRevision', String(input.baseRevision), '--requestId', String(input.requestId), '--file', file]
        : ['--input', JSON.stringify(input)];
      const result = await runProjects([operation, ...args], env);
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

// ---------------------------------------------------------------------------------------------------------------
// The full run (plan section 7): Billing settings and a customer, a standalone invoice, and a Draw invoiced, voided,
// reopened, fixed and invoiced again, alternating the real CLI, the MCP server over stdio and the app's own
// transports against one local API.

type EstimateRow = { kind: string; lineId: string; projection: { quantityStatus: string; chargeBeforeTaxCents: number | null } };

test('the full run: standalone and Draw invoices across the app transport, the real CLI and the MCP server', async (t) => {
  // Match the API clock to the synthetic Draw issue date asserted by this run.
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T12:00:00Z') });
  const api = await startApi();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api.api, '--actor-label', 'Synthetic MCP agent'],
    cwd: root,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'synthetic-full-run', version: '0.0.0' });
  const used = new Set<string>();
  try {
    await client.connect(transport);
    const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
    const cli: Call = async (operation, input) => {
      used.add(operation);
      const result = await runProjects([operation, '--input', JSON.stringify(input)], env);
      const answer = JSON.parse(result.stdout) as OperationAnswer;
      assert.equal(result.code, answer.ok ? 0 : 1, result.stderr);
      return answer;
    };
    const mcp: Call = async (operation, input) => {
      used.add(operation);
      const result = await client.callTool({ name: operation.replaceAll('.', '_'), arguments: input });
      const answer = result.structuredContent as OperationAnswer;
      assert.equal(result.isError === true, !answer.ok);
      return answer;
    };
    // The app's own transports, as the screens call them (relative URLs behind the dev server's /api proxy).
    const appFetch = ((url: string | URL | Request, init?: RequestInit) => fetch(`${api.api}${String(url)}`, init)) as typeof fetch;
    const appBilling = createBillingWriter(appFetch);
    const appRead = <T>(name: string, input: Record<string, unknown>) => readBilling<T>(name, input, appFetch);

    // 1. Settings and a customer.
    const settings = ok(await cli('billing.get_settings', {}));
    ok(await cli('documents.load_wording', { baseRevision: 1, requestId: 'run-wording', pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: {
      'waiver.conditional_progress': { body: 'Synthetic example: {business}; {customer}; {jobSite}; {invoiceNumber}; Draw {drawNumber}; {amount}; {throughDate}.' },
      'waiver.conditional_final': { body: 'Synthetic final {amount}.' },
    } } }));
    ok(await cli('billing.update_settings', { baseRevision: settings.revision, requestId: 'run-series', prefix: 'SYN-', nextNumber: 101, business: {
      name: 'Sample Builder Co', address: '9 Sample Road', signerName: 'Sample Signer', signerTitle: 'Sample Role',
    } }));
    const customer = ok(await mcp('billing.create_customer', { requestId: 'run-customer', customerId: 'cus-run-a', name: 'Synthetic Customer A', billingAddress: '2 Sample Avenue' })).data.customer;
    assert.equal((ok(await mcp('billing.list_customers', {})).customers as Result[]).length, 1);



    // 2. A standalone draft with two lines: tax and total missing, not zero; issue refused until a rate is set.
    let revision = ok(await cli('billing.create_invoice', { requestId: 'run-draft', invoiceId: 'inv-run-1', customerId: customer.customerId })).revision as number;
    revision = ok(await mcp('billing.put_invoice_line', { invoiceId: 'inv-run-1', baseRevision: revision, requestId: 'run-l1', line: { lineId: 'l1', description: 'Synthetic repair labor', amountCents: 40_000 } })).revision;
    revision = ok(await cli('billing.put_invoice_line', { invoiceId: 'inv-run-1', baseRevision: revision, requestId: 'run-l2', line: { lineId: 'l2', description: 'Synthetic materials', amountCents: 10_000 } })).revision;
    revision = ok(await mcp('billing.put_invoice_line', { invoiceId: 'inv-run-1', baseRevision: revision, requestId: 'run-l3', line: { lineId: 'l3', description: 'Entered by mistake', amountCents: 1 } })).revision;
    revision = ok(await cli('billing.remove_invoice_line', { invoiceId: 'inv-run-1', baseRevision: revision, requestId: 'run-l3-out', lineId: 'l3' })).revision;
    const draftView = ok(await mcp('billing.get_invoice', { invoiceId: 'inv-run-1' }));
    assert.deepEqual(draftView.totals, { subtotalCents: 50_000, taxRateBps: null, taxCents: null, totalCents: null });
    refusedWith(await cli('billing.issue_invoice', { invoiceId: 'inv-run-1', baseRevision: revision, requestId: 'run-early' }), 'tax_rate_missing');
    revision = ok(await mcp('billing.update_invoice', { invoiceId: 'inv-run-1', baseRevision: revision, requestId: 'run-tax', changes: { taxRateBps: 825 } })).revision;
    // A deleted draft takes no number.
    const scrap = ok(await cli('billing.create_invoice', { requestId: 'run-scrap' }));
    ok(await mcp('billing.remove_invoice', { invoiceId: scrap.data.invoice.invoiceId, baseRevision: scrap.revision, requestId: 'run-scrap-out' }));
    const issueStandalone = { invoiceId: 'inv-run-1', baseRevision: revision, requestId: 'run-issue-1' };
    const standalone = ok(await cli('billing.issue_invoice', issueStandalone));
    assert.equal(standalone.data.invoice.number, 'SYN-0101');
    assert.equal(standalone.data.totals.totalCents, 54_125);
    assert.equal(standalone.data.invoice.issue.face.waiver, undefined);

    // 3. Replayed by the same sender: the same number. A new request is refused.
    const replay = ok(await cli('billing.issue_invoice', issueStandalone));
    assert.deepEqual([replay.replayed, replay.data.invoice.number], [true, 'SYN-0101']);
    refusedWith(await mcp('billing.issue_invoice', { ...issueStandalone, requestId: 'run-issue-1b' }), 'invoice_already_issued');

    // 4. Edit the customer and the business: the reprint is unchanged, and the app reads the same face.
    const firstFace = ok(await cli('billing.reprint_invoice', { invoiceId: 'inv-run-1' }));
    const current = ok(await mcp('billing.get_customer', { customerId: customer.customerId })).customer;
    ok(await cli('billing.update_customer', { customerId: customer.customerId, baseRevision: current.revision, requestId: 'run-rename', changes: { name: 'Renamed Synthetic Customer' } }));
    ok(await mcp('billing.update_settings', { baseRevision: ok(await mcp('billing.get_settings', {})).revision, requestId: 'run-business', business: { name: 'Renamed Builder Co' } }));
    const appStandalone = await appRead<Result>('reprint_invoice', { invoiceId: 'inv-run-1' });
    assert.ok(appStandalone.ok);
    assert.deepEqual([appStandalone.value.face, appStandalone.value.digest], [firstFace.face, firstFace.digest]);

    // 5. Accept an estimate and issue a Draw, from the app, billed to the customer.
    const jobId = 'SYN-JOB-RUN';
    ok(await cli('job.create', { jobId, customerName: 'Sample Customer', siteLabel: '100 Synthetic Street' }));
    let jobRevision = ok(await mcp('estimate.start', { jobId, baseRevision: 1, requestId: 'run-estimate' })).revision as number;
    for (const row of ok(await cli('estimate.read', { jobId })).rows as EstimateRow[]) {
      if (row.kind !== 'line' || row.projection.quantityStatus !== 'missing') continue;
      jobRevision = ok(await mcp('estimate.set_quantity', { jobId, baseRevision: jobRevision, requestId: `run-q-${row.lineId}`, lineId: row.lineId, quantity: 10 })).revision;
    }
    jobRevision = ok(await mcp('estimate.set_tax_rate', { jobId, baseRevision: jobRevision, requestId: 'run-estimate-tax', taxRateBps: 825 })).revision;
    ok(await cli('estimate.accept', { jobId, requestId: 'run-accept', contingencyCents: 500_000 }));
    const hooks = drawsScreenHooks(jobId, appFetch);
    const billingReads = drawsBillingReads(jobId, appFetch);
    const standing = await readDrawsStanding(jobId, appFetch);
    if (standing.kind !== 'accepted') assert.fail('the app found no Draw book');
    const line = standing.state.book.lines.find((item) => item.approvedCents >= 200_000);
    assert.ok(line, 'a line with an amount to bill');
    let drawsRevision = ok(await cli('contract.record_signed', { jobId, baseRevision: standing.state.revision, requestId: 'run-sign', signedBy: 'Synthetic Customer', signedOn: '2020-01-01' })).revision;
    drawsRevision = ok(await mcp('draws.create_draft', { jobId, baseRevision: drawsRevision, requestId: 'run-draft-1', drawId: 'draw-1' })).revision;
    drawsRevision = ok(await cli('draws.set_line_amount', { jobId, baseRevision: drawsRevision, requestId: 'run-amount', drawId: 'draw-1', lineId: line.lineId, currentCents: 100_000 })).revision;
    drawsRevision = ok(await mcp('draws.add_contingency_row', { jobId, baseRevision: drawsRevision, requestId: 'run-overage', drawId: 'draw-1', row: { taxable: true, rowId: 'c1', description: 'Synthetic overage', amountCents: 20_000, attributedLineId: line.lineId, costCode: null } })).revision;
    const before = await billingReads.readBillTo();
    assert.ok(before.ok);
    assert.equal(before.value.defaultCustomerId, null, 'no previous Draw invoice: no default Bill to');
    assert.deepEqual(before.value.customers.map((item) => item.customerId), [customer.customerId]);
    const drawIssue = { command: { type: 'issue_draw' as const, drawId: 'draw-1', issueDate: '2026-11-30', billToCustomerId: customer.customerId }, requestId: 'run-issue-draw', baseRevision: drawsRevision };
    const issued = await hooks.onCommand(drawIssue, standing.state.book);
    assert.ok(issued.ok, JSON.stringify(issued));
    const afterIssue = await readDrawsStanding(jobId, appFetch);
    if (afterIssue.kind !== 'accepted') assert.fail('no book');
    const fact = afterIssue.state.invoices?.['draw-1'];
    assert.deepEqual([fact?.number, fact?.status], ['SYN-0102', 'issued']);
    const drawInvoiceId = fact!.invoiceId;
    const drawFace = ok(await mcp('billing.reprint_invoice', { invoiceId: drawInvoiceId }));
    const packet = afterIssue.state.book.draws.find((item) => item.drawId === 'draw-1')!.issue!.snapshot;
    assert.deepEqual(drawFace.face.packet, packet, 'the frozen packet is embedded');
    assert.deepEqual([drawFace.face.subtotalCents, drawFace.face.taxCents, drawFace.face.totalCents], [packet.totals.subtotalCents, packet.totals.taxCents, packet.totals.customerChargeCents]);
    assert.deepEqual([drawFace.face.subtotalCents, drawFace.face.taxCents, drawFace.face.totalCents], [110_855, 9_145, 120_000]);
    assert.equal(drawFace.face.billTo.name, 'Renamed Synthetic Customer');
    assert.equal(drawFace.face.drawNumber, 1);
    assert.deepEqual(drawFace.face.waiver, {
      kind: 'conditional_progress', title: 'Conditional Progress Waiver',
      body: 'Synthetic example: Renamed Builder Co; Renamed Synthetic Customer; 100 Synthetic Street; SYN-0102; Draw 1; $1,200.00; 2026-11-30.',
      amountCents: drawFace.face.totalCents, throughDate: '2026-11-30', claimant: 'Renamed Builder Co',
      customer: 'Renamed Synthetic Customer', jobSite: '100 Synthetic Street', signerName: 'Sample Signer', signerTitle: 'Sample Role',
      paper: { copy: [
        { text: 'Synthetic example: ', face: 'plain' },
        { text: 'Renamed Builder Co', face: 'bold' }, { text: '; ', face: 'plain' },
        { text: 'Renamed Synthetic Customer', face: 'bold' }, { text: '; ', face: 'plain' },
        { text: '100 Synthetic Street', face: 'bold' }, { text: '; ', face: 'plain' },
        { text: 'SYN-0102', face: 'bold' }, { text: '; Draw ', face: 'plain' },
        { text: '1', face: 'bold' }, { text: '; ', face: 'plain' },
        { text: '$1,200.00', face: 'bold' }, { text: '; ', face: 'plain' },
        { text: 'November 30, 2026', face: 'bold' }, { text: '.', face: 'plain' },
      ] },
    });
    const afterDefault = await billingReads.readBillTo();
    assert.ok(afterDefault.ok);
    assert.equal(afterDefault.value.defaultCustomerId, customer.customerId, 'the next Draw defaults to this Bill to');

    // 6. The same issue again from the app (a lost answer retried): replayed, the same number, one invoice for the Draw.
    const replayDraw = await hooks.onCommand(drawIssue, standing.state.book);
    assert.ok(replayDraw.ok && replayDraw.replayed, JSON.stringify(replayDraw));
    const afterReplay = await readDrawsStanding(jobId, appFetch);
    assert.equal(afterReplay.kind === 'accepted' ? afterReplay.state.invoices?.['draw-1']?.number : null, 'SYN-0102');
    assert.equal((ok(await cli('billing.list_invoices', { jobId })).invoices as Result[]).length, 1);

    // 7. Rename a Draw line and edit the job's customer: the Draw invoice reprints unchanged, in the app too.
    ok(await mcp('draws.rename_line', { jobId, baseRevision: (await readDrawsStanding(jobId, appFetch) as { state: { revision: number } }).state.revision, requestId: 'run-rename-line', lineId: line.lineId, label: 'Renamed synthetic line' }));
    const job = ok(await cli('job.read', { jobId }));
    ok(await cli('job.update_details', { jobId, baseRevision: job.revision, requestId: 'run-job-customer', customerName: 'Renamed Sample Customer' }));
    const waiverSettings = ok(await mcp('documents.wording_status', {}));
    const revised = 'Revised synthetic {invoiceNumber}: {amount}.';
    ok(await mcp('documents.load_wording', {
      baseRevision: waiverSettings.revision, requestId: 'run-new-waiver', pack: { schema: 'wording-pack/v1', source: 'Synthetic',
        papers: { 'waiver.conditional_progress': { body: revised } } },
    }));
    const appSettings = await appRead<Result>('get_settings', {});
    assert.ok(appSettings.ok);
    assert.equal(appSettings.value.waivers.progressText, revised);
    assert.deepEqual(appSettings.value.waivers, ok(await mcp('billing.get_settings', {})).waivers);
    assert.equal(appSettings.value.waivers.signerName, 'Sample Signer');
    const editProfile = ok(await mcp('billing.update_settings', { baseRevision: appSettings.value.revision, requestId: 'run-new-profile', business: {
      website: 'builder.example.test', signerName: 'Another Synthetic Signer', signerTitle: 'Another Synthetic Role',
    } }));
    const uploaded = ok(await mcp('billing.set_logo', { baseRevision: editProfile.revision, requestId: 'run-logo', ...logoUpload }));
    assert.equal(ok(await cli('billing.read_logo', {})).bytesBase64, logoUpload.documentBase64);
    ok(await cli('billing.remove_logo', { baseRevision: uploaded.revision, requestId: 'run-clear-logo' }));
    const appDrawFace = await billingReads.readInvoice(drawInvoiceId);
    assert.ok(appDrawFace.ok);
    assert.deepEqual([appDrawFace.value.face, appDrawFace.value.digest], [drawFace.face, drawFace.digest]);

    // 8. Reopen is refused until the invoice is void. Void it; the reprint shows it void with its number.
    const book8 = await readDrawsStanding(jobId, appFetch);
    if (book8.kind !== 'accepted') assert.fail('no book');
    refusedWith(await cli('draws.reopen_draw', { jobId, baseRevision: book8.state.revision, requestId: 'run-reopen-early', drawId: 'draw-1' }), 'invoice_not_void');
    const invoiceRevision = ok(await mcp('billing.get_invoice', { invoiceId: drawInvoiceId })).invoice.revision;
    ok(await mcp('billing.void_invoice', { invoiceId: drawInvoiceId, baseRevision: invoiceRevision, requestId: 'run-void', reason: 'Wrong amount on the line' }));
    const voidFace = ok(await cli('billing.reprint_invoice', { invoiceId: drawInvoiceId }));
    assert.deepEqual([voidFace.status, voidFace.number], ['void', 'SYN-0102']);
    const voidRead = await readDrawsStanding(jobId, appFetch);
    if (voidRead.kind !== 'accepted') assert.fail('no book');
    assert.equal(voidRead.state.invoices?.['draw-1']?.status, 'void', 'the Draws screen sees the void invoice');

    // 9. Reopen from the app, fix the amount, issue again: the same Draw number, a new invoice number, linked both ways.
    const reopened = await hooks.onCommand({ command: { type: 'reopen_draw', drawId: 'draw-1' }, requestId: 'run-reopen', baseRevision: voidRead.state.revision }, voidRead.state.book);
    assert.ok(reopened.ok, JSON.stringify(reopened));
    const draft = reopened.book.draws.find((item) => item.drawId === 'draw-1')!;
    assert.deepEqual([draft.status, draft.priorIssues?.at(-1)?.drawNumber], ['draft', 1]);
    drawsRevision = ok(await cli('draws.set_line_amount', { jobId, baseRevision: reopened.revision, requestId: 'run-fix', drawId: 'draw-1', lineId: line.lineId, currentCents: 90_000 })).revision;
    const reissued = ok(await mcp('draws.issue_draw', { jobId, baseRevision: drawsRevision, requestId: 'run-reissue', drawId: 'draw-1', billToCustomerId: customer.customerId }));
    assert.equal(reissued.data.drawNumber, 1, 'the Draw keeps its number');
    assert.equal(reissued.invoice.number, 'SYN-0103');
    const newFace = ok(await cli('billing.reprint_invoice', { invoiceId: reissued.invoice.invoiceId }));
    assert.equal(newFace.face.replacesNumber, 'SYN-0102');
    assert.equal(newFace.face.waiver.body, 'Revised synthetic SYN-0103: $1,100.00.');
    assert.equal(newFace.face.waiver.amountCents, newFace.face.totalCents);
    assert.equal(newFace.face.waiver.signerName, 'Another Synthetic Signer');
    assert.equal(newFace.face.waiver.signerTitle, 'Another Synthetic Role');
    assert.equal(newFace.face.seller.website, 'builder.example.test');
    assert.notEqual(newFace.face.waiver.amountCents, drawFace.face.waiver.amountCents);
    const oldFace = ok(await mcp('billing.reprint_invoice', { invoiceId: drawInvoiceId }));
    assert.deepEqual([oldFace.status, oldFace.replacedByNumber], ['void', 'SYN-0103']);
    assert.deepEqual(oldFace.face, drawFace.face, 'the void invoice reprints unchanged apart from its status');
    const replacement = ok(await cli('billing.get_invoice', { invoiceId: reissued.invoice.invoiceId }));
    assert.deepEqual([replacement.invoice.replacesInvoiceId, replacement.invoice.source.drawId, replacement.invoice.source.jobId], [drawInvoiceId, 'draw-1', jobId]);
    const finalBook = await readDrawsStanding(jobId, appFetch);
    if (finalBook.kind !== 'accepted') assert.fail('no book');
    assert.deepEqual(finalBook.state.invoices?.['draw-1'], { invoiceId: reissued.invoice.invoiceId, number: 'SYN-0103', status: 'issued', replacedByNumber: null });
    const priorInvoices = (ok(await mcp('draws.get_draw', { jobId, drawId: 'draw-1' })).data as { priorInvoices: unknown[] }).priorInvoices;
    assert.deepEqual(priorInvoices, [{ invoiceId: drawInvoiceId, number: 'SYN-0102', status: 'void', replacedByNumber: 'SYN-0103' }]);

    // 10. The register: issued, void, issued; the Draw rows name their Draw; the next number is one past the last.
    const register = await appRead<{ invoices: Result[] }>('list_invoices', {});
    assert.ok(register.ok);
    assert.deepEqual(register.value.invoices.map((row) => [row.number, row.status, row.kind, row.drawNumber]), [
      ['SYN-0101', 'issued', 'standalone', null],
      ['SYN-0102', 'void', 'draw', 1],
      ['SYN-0103', 'issued', 'draw', 1],
    ]);
    assert.deepEqual(register.value.invoices.map((row) => forText(row as unknown as InvoiceRow)), ['', `Draw 1 · ${jobId}`, `Draw 1 · ${jobId}`]);
    assert.equal(ok(await cli('billing.get_settings', {})).nextNumberText, 'SYN-0104');
    assert.ok((ok(await mcp('billing.history', {})).history as Result[]).length > 0);

    // An app write goes through the same rules: the frozen standalone invoice refuses an edit.
    const frozenEdit = await appBilling('update_invoice', { invoiceId: 'inv-run-1', baseRevision: standalone.revision, changes: { memo: 'late' } });
    assert.equal(frozenEdit.ok, false);
    if (!frozenEdit.ok) assert.equal(frozenEdit.code, 'invoice_not_draft');

    const noWording = ok(await cli('documents.wording_status', {}));
    const removed = ok(await cli('documents.remove_wording', { baseRevision: noWording.revision, requestId: 'run-waiver-empty', paper: 'waiver.conditional_progress' }));
    ok(await cli('documents.update_settings', { baseRevision: removed.revision, requestId: 'run-waiver-off', waiverOnEveryDraw: false }));
    assert.deepEqual(ok(await cli('billing.reprint_invoice', { invoiceId: drawInvoiceId })).face, drawFace.face);
    drawsRevision = ok(await mcp('draws.create_draft', { jobId, baseRevision: finalBook.state.revision, requestId: 'run-draft-2', drawId: 'draw-2' })).revision;
    drawsRevision = ok(await cli('draws.set_line_amount', { jobId, baseRevision: drawsRevision, requestId: 'run-amount-2', drawId: 'draw-2', lineId: line.lineId, currentCents: 100 })).revision;
    const second = ok(await mcp('draws.issue_draw', { jobId, baseRevision: drawsRevision, requestId: 'run-issue-draw-2', drawId: 'draw-2' }));
    assert.equal(ok(await cli('billing.reprint_invoice', { invoiceId: second.invoice.invoiceId })).face.waiver, undefined);

    const billingPath = join(api.directory, 'billing.json');
    const database = JSON.parse(readFileSync(billingPath, 'utf8'));
    database.invoices[drawInvoiceId].issue.face.waiver.body = 'Tampered synthetic wording.';
    writeFileSync(billingPath, JSON.stringify(database));
    refusedWith(await mcp('billing.reprint_invoice', { invoiceId: drawInvoiceId }), 'invoice_face_mismatch');

    const compoundDraft = ok(await cli('billing.create_invoice', { requestId: 'run-compound-draft', invoiceId: 'inv-run-compound' }));
    const compound = ok(await mcp('billing.create_invoice_customer', {
      invoiceId: 'inv-run-compound', baseRevision: compoundDraft.revision, requestId: 'run-compound-customer', name: 'Sample Compound',
    }));
    assert.equal(compound.data.invoice.draft.customerId, compound.data.customer.customerId);
    ok(await cli('billing.remove_invoice', { invoiceId: 'inv-run-compound', baseRevision: compound.revision, requestId: 'run-remove-compound' }));

    // 11. Between them the CLI and MCP called every Billing operation.
    const billingNames = billingOperations.map((operation) => operation.name).sort();
    assert.deepEqual([...used].filter((name) => name.startsWith('billing.')).sort(), billingNames, 'every Billing operation was called');
  } finally {
    await client.close();
    await api.close();
  }
});

test('contract wording saves and reads back through the CLI, the MCP server and the app', async () => {
  const api = await startApi();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api.api, '--actor-label', 'Synthetic MCP agent'],
    cwd: root,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'synthetic-contract-wording', version: '0.0.0' });
  try {
    await client.connect(transport);
    const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
    const cli: Call = async (operation, input) => {
      const result = await runProjects([operation, '--input', JSON.stringify(input)], env);
      const answer = JSON.parse(result.stdout) as OperationAnswer;
      assert.equal(result.code, answer.ok ? 0 : 1, result.stderr);
      return answer;
    };
    const mcp: Call = async (operation, input) => {
      const result = await client.callTool({ name: operation.replaceAll('.', '_'), arguments: input });
      const answer = result.structuredContent as OperationAnswer;
      assert.equal(result.isError === true, !answer.ok);
      return answer;
    };
    const appFetch = ((url: string | URL | Request, init?: RequestInit) => fetch(`${api.api}${String(url)}`, init)) as typeof fetch;
    const appWrite = createBillingWriter(appFetch);
    const appRead = <T>(name: string, input: Record<string, unknown> = {}) => readBilling<T>(name, input, appFetch);

    const before = ok(await cli('billing.get_settings', {}));
    assert.deepEqual(before.contract, { text: '', signerName: '', signerTitle: '' });
    const contractPack = (body: string) => ({ schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': { body } } });
    const typo = await mcp('documents.load_wording', {
      baseRevision: 1, requestId: 'contract-typo', pack: contractPack('Synthetic {amout}.'),
    });
    refusedWith(typo, 'contract_text_invalid');
    if (!typo.ok) assert.match(typo.error.message, /\{amout\}/);
    assert.deepEqual(ok(await cli('billing.get_settings', {})).contract, before.contract);

    const text = 'Synthetic terms for {business}, {customer}, {jobSite}, {contractAmount}, {contingency}, {estimateRevision} and {acceptedDate}.';
    ok(await cli('documents.load_wording', { baseRevision: 1, requestId: 'contract-wording', pack: contractPack(text) }));
    const saved = ok(await cli('billing.update_settings', {
      baseRevision: before.revision, requestId: 'contract-cli', business: { signerName: 'Sample Signer', signerTitle: 'Sample Role' },
    }));
    assert.deepEqual(saved.data.contract, { text, signerName: 'Sample Signer', signerTitle: 'Sample Role' });
    assert.deepEqual(ok(await mcp('billing.get_settings', {})).contract, saved.data.contract);
    const appSettings = await appRead<Result>('get_settings');
    assert.ok(appSettings.ok);
    assert.deepEqual(appSettings.value.contract, saved.data.contract);

    const appSaved = await appWrite<Result>('update_settings', {
      baseRevision: saved.revision, business: { signerTitle: 'Sample Officer' },
    });
    assert.equal(appSaved.ok, true);
    if (appSaved.ok) assert.deepEqual(appSaved.data.contract, { text, signerName: 'Sample Signer', signerTitle: 'Sample Officer' });
    assert.equal(ok(await mcp('billing.get_settings', {})).contract.signerTitle, 'Sample Officer');
    assert.equal(ok(await cli('billing.get_settings', {})).contract.text, text);
  } finally {
    await client.close();
    await api.close();
  }
});

test('CLI and MCP share the app’s Draw suggestion, bill preflight, invoice search and interrupted issue recovery', async (t) => {
  const { api, directory, personRead, close } = await startApi();
  const mcpClient = new Client({ name: 'small-agent-gaps-test', version: '0.0.0' });
  t.after(async () => {
    await mcpClient.close();
    await close();
  });
  await mcpClient.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api, '--actor-label', 'Synthetic MCP'],
  }));
  const file = join(directory, 'synthetic-bill.txt');
  const bytes = Buffer.from('Synthetic bill for preflight');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(file, bytes);
  const cli: Call = async (name, input) => {
    const args = [name, '--input', JSON.stringify(input)];
    if (name === 'draws.preflight_bill') args.push('--file', file);
    const reply = await runProjects(args, { PROJECTS_API: api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI' });
    const answer = JSON.parse(reply.stdout) as OperationAnswer;
    assert.equal(reply.code, answer.ok ? 0 : 1);
    return answer;
  };
  const mcp: Call = async (name, input) => {
    const args = name === 'draws.preflight_bill' ? { ...input, documentBase64: bytes.toString('base64') } : input;
    const reply = await mcpClient.callTool({ name: name.replace('.', '_'), arguments: args });
    const answer = reply.structuredContent as OperationAnswer;
    assert.equal(reply.isError === true, !answer.ok);
    return answer;
  };

  ok(await personRead('documents.load_wording', { baseRevision: 1, requestId: 'parity-settings',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': { body: 'Synthetic contract {contractAmount}.' } } },
  }));
  for (const [route, call, other] of [['cli', cli, mcp], ['mcp', mcp, cli]] as const) {
    const jobId = 'synthetic-parity-' + route;
    const drawId = 'draw-1';
    const lineId = 'materials';
    let revision = ok(await personRead('job.create', { jobId, customerName: 'Synthetic ' + route, siteLabel: 'Synthetic Site' })).revision;
    const input = (requestId: string, fields: Record<string, unknown>) => ({ jobId, baseRevision: revision, requestId, ...fields });
    const write = async (name: string, requestId: string, fields: Record<string, unknown>, send = personRead) => {
      const result = ok(await send(name, input(requestId, fields)));
      revision = result.revision;
      return result;
    };
    await write('estimate.start', 'start', {});
    await write('estimate.set_quantity', 'doors', { lineId: 'exterior-doors', quantity: 1 });
    await write('estimate.set_tax_rate', 'estimate-tax', { taxRateBps: 0 });
    revision = ok(await personRead('estimate.accept', {
      jobId, requestId: 'accept', estimateRevision: revision, contingencyCents: 0, pricing: route === 'mcp' ? 'cost_plus' : 'fixed_price',
    })).revision;
    await write('contract.record_signed', 'sign', { signedBy: 'Synthetic Signer', signedOn: '2020-01-01' });
    await write('draws.create_draft', 'draft', { drawId });
    refusedWith(await call('draws.apply_suggestion', input('missing-cost', { drawId, lineId })), 'suggestion_missing');
    const stale = input('stale', { drawId, lineId });
    await write('draws.set_manual_cost', 'cost', { lineId, manualCostCents: 30_000 });
    refusedWith(await call('draws.apply_suggestion', stale), 'stale_base_revision');
    await write('draws.set_cost_override', 'override', { lineId, overrideCostCents: 500_000 });
    const applied = await write('draws.apply_suggestion', 'apply', { drawId, lineId }, call);
    const expected = route === 'cli' ? 22_000 : 33_000;
    assert.equal(applied.book.draws[0].entries[0].currentCents, expected);
    if (route === 'cli') {
      const quote = ok(await personRead('draws.line_finish_quote', { jobId, drawId, lineId }));
      const { confirmedCents, confirmedRevision } = quote.data;
      await write('draws.finish_line', 'done', { drawId, lineId, confirmedCents, confirmedRevision });
    } else {
      await write('draws.mark_line_done', 'done', { lineId, done: true });
    }
    refusedWith(await call('draws.apply_suggestion', input('closed', { drawId, lineId })), 'line_finished');

    await write('draws.register_bill', 'register', {
      source: 'manual_upload',
      bill: {
        billId: 'vendor-bill', vendorLabel: 'Synthetic Supply', billNumber: 'SS-17', description: 'Synthetic supplies', amountCents: 1000,
        document: { fileName: 'synthetic-bill.txt', mediaType: 'text/plain', byteLength: bytes.length, sha256 },
      },
      documentBase64: bytes.toString('base64'),
    });
    const checked = ok(await call('draws.preflight_bill', { jobId, vendorLabel: 'Another Synthetic Vendor', billNumber: '99' }));
    assert.equal(checked.data.sha256, sha256);
    assert.equal(checked.data.duplicate.billId, 'vendor-bill');
    assert.equal(checked.revision, revision);
    const byNumber = ok(await personRead('draws.preflight_bill', { jobId, vendorLabel: 'synthetic supply!', billNumber: 'ss 17' }));
    assert.equal(byNumber.data.duplicate.billId, 'vendor-bill');
    assert.equal(byNumber.data.sha256, null);

    const invoiceTarget = { jobId, drawId };
    const issue = input('issue', { drawId });
    const unblock = blockBillingStage();
    try {
      refusedWith(await personRead('draws.issue_draw', issue), 'draw_invoice_not_saved');
    } finally {
      unblock();
    }
    const pending = ok(await call('draws.get_draw', invoiceTarget)).data;
    assert.equal(pending.invoice.status, 'missing');
    assert.equal(pending.invoice.number, null);
    refusedWith(await call('draws.finish_invoice', { ...invoiceTarget, invoiceId: 'another-issue' }), 'draw_invoice_changed');
    const target = { ...invoiceTarget, invoiceId: pending.invoice.invoiceId };
    const finished = ok(await call('draws.finish_invoice', target));
    assert.equal(finished.invoice.number, route === 'cli' ? 'INV-0001' : 'INV-0002');
    assert.deepEqual(ok(await other('draws.finish_invoice', target)), finished);
    const originalIssueReplay = ok(await personRead('draws.issue_draw', issue));
    assert.equal(originalIssueReplay.replayed, true);
    assert.equal(originalIssueReplay.invoice.number, finished.invoice.number);
    const printed = ok(await personRead('billing.reprint_invoice', { invoiceId: target.invoiceId }));
    assert.deepEqual(printed.face.packet, pending.draw.issue.snapshot);
    for (const query of ['  synthetic ' + route.toUpperCase() + ' ', finished.invoice.number.toLowerCase()]) {
      const found = ok(await call('billing.list_invoices', { query, status: 'issued', kind: 'draw' })).invoices;
      assert.deepEqual(found.map((row: InvoiceRow) => row.invoiceId), [target.invoiceId]);
    }
    assert.deepEqual(ok(await call('billing.list_invoices', { query: 'not present' })).invoices, []);
  }
  assert.equal(ok(await personRead('billing.list_invoices', {})).invoices.length, 2);
  assert.equal(ok(await personRead('billing.get_settings', {})).nextNumberText, 'INV-0003');
});
