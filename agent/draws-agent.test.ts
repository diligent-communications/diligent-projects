/**
 * End to end on a synthetic job: an agent, through the `projects` CLI and through the MCP server, accepts the
 * estimate, opens the Draw book, enters costs, bills a partial fixed-price Draw, bills an overage against
 * Contingency, issues the Draw, and reads back the same frozen packet the app's own Draws transport reads.
 */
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
import { createDrawBook, drawsStoreFor } from '../server/draws-operations.ts';
import { syntheticMixedTaxBook } from '../src/draws/fixtures.ts';
import { handleApi } from '../server/local-api.ts';
import { drawsOperations, templates, type OperationAnswer } from '../server/operations.ts';
import { readDrawsStanding, drawsScreenHooks, callDrawsOperation } from '../src/draws/http-transport.ts';
import { runScreenCommand } from '../src/draws/client.ts';
import { deriveDraft } from '../src/estimate/model.ts';
import type { DrawBook, DrawPacketSnapshot } from '../src/draws/model.ts';
import type { InvoiceFace } from '../src/billing/model.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

async function startApi() {
  const directory = mkdtempSync(join(tmpdir(), 'projects-draws-agent-'));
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
    /** The browser's fetch behind the dev server's /api proxy. */
    appFetch: ((url: string | URL | Request, init?: RequestInit) => fetch(`${api}${String(url)}`, init)) as typeof fetch,
    async close() {
      server.close();
      await once(server, 'close');
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('CLI, MCP and the app share the gross Draw and the split of its taxable invoice rows', async () => {
  const api = await startApi();
  const client = new Client({ name: 'synthetic-line-tax', version: '1' });
  const jobId = 'SYN-DRAW-TAX';
  try {
    const book = { ...syntheticMixedTaxBook(), jobId };
    createDrawBook({
      store: drawsStoreFor(api.store), actor: { kind: 'person' }, now: () => '2026-12-02T19:00:00.000Z',
    }, 'fixture', { jobId, requestId: 'fixture' }, book);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api.api], cwd: root, stderr: 'pipe',
    }));
    const cli = async (operation: string, input: Record<string, unknown>) => {
      const answer = await runProjects([operation, '--input', JSON.stringify(operation.startsWith('draws.') ? { jobId, ...input } : input)], { PROJECTS_API: api.api });
      assert.equal(answer.code, 0, answer.stderr);
      return ok(JSON.parse(answer.stdout));
    };
    const mcp = async (operation: string, input: Record<string, unknown>) => {
      const answer = await client.callTool({ name: operation.replace('.', '_'), arguments: { jobId, ...input } });
      assert.equal(answer.isError === true, false, JSON.stringify(answer.content));
      return ok(answer.structuredContent as OperationAnswer);
    };
    const drawId = 'draft-1';
    await cli('draws.create_draft', { drawId, baseRevision: 1, requestId: 'draft' });
    await mcp('draws.apply_percent_complete', { drawId, baseRevision: 2, requestId: 'materials', lineId: 'ln-foundation', percentCompleteBps: 5000 });
    await cli('draws.apply_percent_complete', { drawId, baseRevision: 3, requestId: 'installation', lineId: 'ln-walls', percentCompleteBps: 5000 });
    const { totals } = (await cli('draws.get_draw', { drawId })).data as {
      totals: { grossCents: number; subtotalCents: number; taxableCents: number; taxCents: number; customerChargeCents: number };
    };
    assert.deepEqual((await mcp('draws.get_draw', { drawId })).data, (await cli('draws.get_draw', { drawId })).data);
    assert.deepEqual([totals.grossCents, totals.subtotalCents, totals.taxableCents, totals.taxCents, totals.customerChargeCents],
      [94_950, 90_000, 60_000, 4_950, 94_950]);
    const issued = await mcp('draws.issue_draw', { drawId, baseRevision: 4, requestId: 'issue' });
    const { invoiceId } = issued.invoice as { invoiceId: string };
    const invoice = await readFirstIssuedPacket(api.appFetch, invoiceId);
    assert.deepEqual(invoice, (await cli('draws.reprint_packet', { drawId })).data);
    const face = (await cli('billing.reprint_invoice', { invoiceId })).face as InvoiceFace;
    assert.deepEqual(face.lines.map((line) => [line.amountCents, line.taxable ?? false]), [[60_000, true], [30_000, false]]);
    assert.equal(face.totalCents, totals.grossCents);

    const next = 'draft-2';
    await cli('draws.create_draft', { drawId: next, baseRevision: 5, requestId: 'next' });
    await cli('draws.set_line_amount', {
      drawId: next, lineId: 'ln-walls', currentCents: 28_723, baseRevision: 6, requestId: 'next-installation',
    });
    const target = { drawId: next, lineId: 'ln-walls' };
    const quote = async (call: typeof cli) => {
      const { data } = await call('draws.line_finish_quote', target);
      return data as { action: string; confirmedCents: number; confirmedRevision: number };
    };
    const finish = await quote(cli);
    assert.deepEqual(await quote(mcp), finish);
    assert.deepEqual([finish.action, finish.confirmedCents], ['finish_line', 1_277]);
    const finishRequest = {
      ...target, confirmedCents: finish.confirmedCents, confirmedRevision: finish.confirmedRevision,
      baseRevision: finish.confirmedRevision, requestId: 'finish-installation',
    };
    const finished = await mcp('draws.finish_line', finishRequest);
    assert.equal((await mcp('draws.finish_line', finishRequest)).replayed, true);
    assert.equal((finished.book as DrawBook).contingency.fundedCents, 0);
    const reopen = await quote(cli);
    assert.deepEqual([reopen.action, reopen.confirmedCents], ['reopen_line', 1_277]);
    const hooks = drawsScreenHooks(jobId, api.appFetch);
    const screen = await hooks.onReload();
    assert.ok(screen);
    const reopened = await runScreenCommand(screen, {
      ...target, type: 'reopen_line', confirmedCents: reopen.confirmedCents, confirmedRevision: reopen.confirmedRevision,
    }, { actor: { kind: 'person' }, onCommand: hooks.onCommand, requestId: 'reopen-installation' });
    assert.ok(reopened.ok, reopened.error ?? '');
    const { data: live } = await mcp('draws.get_book', {});
    assert.deepEqual((live as { book: DrawBook }).book, reopened.state.book);
    assert.deepEqual(reopened.state.book.lineFinishMovements?.map(({ kind, cents, actor }) => [kind, cents, actor.kind]), [
      ['release', 1_277, 'agent'], ['return', 1_277, 'person'],
    ]);
    assert.deepEqual((await cli('draws.reprint_packet', { drawId })).data, invoice);
  } finally {
    await client.close();
    await api.close();
  }
});

test('CLI, MCP and Draws HTTP share customer draw identity, confirmed cents and reversal', async () => {
  const api = await startApi();
  const client = new Client({ name: 'synthetic-customer-draws', version: '1' });
  const jobId = 'SYN-CUSTOMER-DRAWS';
  try {
    const template = templates[0]!;
    const draft = deriveDraft(template, jobId);
    const line = draft.lines[0]!;
    api.store.createJob(jobId, { jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '1 Synthetic Way', templateId: template.id, documents: [],
      draft: { ...draft, taxRateBps: 0, items: draft.items.filter(({ itemId }) => itemId === line.itemId),
        lines: [{ ...line, name: 'Framing', quantityThousandths: 1000, unitCostCents: 1_250_000, markupBps: 0 }] } });
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api.api], cwd: root, stderr: 'pipe' }));
    const cli = async (operation: string, input: Record<string, unknown>) => {
      const answer = await runProjects([operation, '--input', JSON.stringify({ jobId, ...input })], { PROJECTS_API: api.api });
      assert.equal(answer.code, 0, answer.stderr);
      return ok(JSON.parse(answer.stdout));
    };
    const mcp = async (operation: string, input: Record<string, unknown>) => {
      const answer = await client.callTool({ name: operation.replace('.', '_'), arguments: { jobId, ...input } });
      assert.equal(answer.isError === true, false, JSON.stringify(answer.content));
      return ok(answer.structuredContent as OperationAnswer);
    };
    const accepted = await cli('estimate.accept', { requestId: 'accept', contingencyCents: 800_000 });
    const before = await cli('draws.get_book', {});
    assert.deepEqual(before.data, (await mcp('draws.get_book', {})).data);
    assert.deepEqual((before.data as { customerDrawSources: unknown[] }).customerDrawSources, [
      { sourceLineId: line.lineId, label: 'Framing', availableCents: 1_250_000 },
      { sourceLineId: null, label: 'Contingency', availableCents: 800_000 },
    ]);
    const exact = { requestId: 'record', baseRevision: accepted.revision, confirmedRevision: accepted.revision,
      confirmedAvailableCents: 800_000, amountCents: 237_550, customerDrawId: 'pool-use', sourceLineId: null,
      date: '2026-11-19', description: 'Owner purchased exterior fixtures' };
    const recorded = await mcp('draws.record_customer_draw', exact);
    const replay = await mcp('draws.record_customer_draw', exact);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.book, recorded.book);
    const hooks = drawsScreenHooks(jobId, api.appFetch);
    const screen = await hooks.onReload();
    assert.ok(screen);
    assert.deepEqual(screen.book, recorded.book);
    const reversed = await runScreenCommand(screen, { type: 'reverse_customer_draw', customerDrawId: 'pool-use',
      confirmedCents: 237_550, confirmedRevision: screen.revision! },
    { actor: { kind: 'person' }, onCommand: hooks.onCommand, requestId: 'reverse' });
    assert.ok(reversed.ok, reversed.error ?? '');
    assert.equal(reversed.state.revision, screen.revision! + 1);
    assert.deepEqual((await mcp('draws.get_book', {})).data, (await cli('draws.get_book', {})).data);
    const entry = reversed.state.book.customerDraws?.[0];
    assert.deepEqual([entry?.amountCents, entry?.actor.kind, entry?.reversal?.actor.kind], [237_550, 'agent', 'person']);
    const cliSaved = await cli('draws.record_customer_draw', { ...exact, requestId: 'cli-purchase', customerDrawId: 'line-use',
      sourceLineId: line.lineId, confirmedAvailableCents: 1_250_000, amountCents: 245_025,
      baseRevision: reversed.state.revision, confirmedRevision: reversed.state.revision });
    assert.deepEqual((await hooks.onReload())?.book, cliSaved.book);
  } finally {
    await client.close();
    await api.close();
  }
});

test('Estimate owner items use the same revisioned write in the app, HTTP, CLI and MCP', async () => {
  const api = await startApi();
  const client = new Client({ name: 'synthetic-owner-items', version: '1' });
  const jobId = 'SYN-ESTIMATE-OWNER';
  try {
    const template = templates[0]!;
    const draft = deriveDraft(template, jobId);
    const line = draft.lines[0]!;
    api.store.createJob(jobId, { jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '1 Synthetic Way', templateId: template.id,
      documents: [], draft: { ...draft, taxRateBps: 0, items: draft.items.filter(({ itemId }) => itemId === line.itemId), lines: [
        { ...line, name: 'Fixture', quantityThousandths: 1000, unitCostCents: 20000, markupBps: 2500 },
      ] } });
    const operation = 'estimate.set_owner_item';
    const mark = { jobId, lineId: line.lineId, requestId: 'mark', baseRevision: 1, ownerSupplied: true };
    const app = ok(await callDrawsOperation(operation, mark, api.appFetch));
    assert.equal(app.revision, 2);
    assert.deepEqual((app.history as { actor: unknown }).actor, { kind: 'person' });
    const http = await api.appFetch(`/api/operations/${operation}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor: { kind: 'person' }, input: mark }) });
    assert.equal(ok(await http.json()).replayed, true);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api.api, '--actor-label', 'Synthetic Owner Agent'], cwd: root, stderr: 'pipe' }));
    const restore = { ...mark, baseRevision: 2, requestId: 'restore', ownerSupplied: false };
    const cli = await runProjects([operation, '--input', JSON.stringify(restore)], { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic Owner Agent' });
    assert.equal(cli.code, 0, cli.stderr);
    const returned = ok(JSON.parse(cli.stdout));
    assert.equal(returned.revision, 3);
    const mcp = await client.callTool({ name: 'estimate_set_owner_item', arguments: restore });
    assert.notEqual(mcp.isError, true);
    const replay = ok(mcp.structuredContent as OperationAnswer);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.snapshot, returned.snapshot);
    const summary = ok(await callDrawsOperation('estimate.read', { jobId }, api.appFetch));
    assert.equal((summary.amounts as { totalCents: number }).totalCents, 25000);
    assert.equal(api.store.readJob(jobId)?.revision, 3);

    ok(await callDrawsOperation('estimate.accept', { jobId, requestId: 'accept', estimateRevision: 3 }, api.appFetch));
    const target = { jobId, lineId: line.lineId, action: 'mark' };
    const { baseRevision, estimateRevision, packetDigest, signedCents, deltaCents } =
      ok(await callDrawsOperation('draws.owner_item_quote', target, api.appFetch));
    assert.equal(deltaCents, -25000);
    const adjustment = { ...target, baseRevision, estimateRevision, packetDigest, signedCents, deltaCents, requestId: 'accepted-mark' };
    const saved = ok(await callDrawsOperation('draws.adjust_owner_item', adjustment, api.appFetch));
    assert.equal(saved.revision, 2);
    const readback = await api.appFetch('/api/operations/draws.adjust_owner_item', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor: { kind: 'person' }, input: adjustment }) });
    assert.equal(ok(await readback.json()).replayed, true);
    const returnTarget = { ...target, action: 'return' };
    const returnQuote = await client.callTool({ name: 'draws_owner_item_quote', arguments: returnTarget });
    assert.notEqual(returnQuote.isError, true);
    const returnBasis = ok(returnQuote.structuredContent as OperationAnswer);
    const restoreAdjustment = { ...returnTarget, baseRevision: returnBasis.baseRevision, estimateRevision, packetDigest, signedCents,
      deltaCents: returnBasis.deltaCents, requestId: 'accepted-return' };
    assert.equal(restoreAdjustment.deltaCents, 25000);
    const restoredCli = await runProjects(['draws.adjust_owner_item', '--input', JSON.stringify(restoreAdjustment)],
      { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic Owner Agent' });
    assert.equal(restoredCli.code, 0, restoredCli.stderr);
    const restored = ok(JSON.parse(restoredCli.stdout));
    const restoredMcp = await client.callTool({ name: 'draws_adjust_owner_item', arguments: restoreAdjustment });
    const replayed = ok(restoredMcp.structuredContent as OperationAnswer);
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.data, restored.data);
    assert.deepEqual(replayed.book, restored.book);
  } finally {
    await client.close();
    await api.close();
  }
});

function runProjects(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], { cwd: root, env: { ...process.env, ...env }, timeout: 30_000 }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

type Call = (operation: string, input: Record<string, unknown>) => Promise<OperationAnswer>;
type Result = Record<string, unknown> & { revision: number };

function ok(answer: OperationAnswer): Result {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Result;
}

function refusedWith(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `${answer.operation} should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code);
}

type EstimateRow = { kind: string; lineId: string; projection: { quantityStatus: string; chargeBeforeTaxCents: number | null; totalCents: number | null } };

/** The scenario both agent routes run. Returns the issued packet as the agent reads it back. */
async function agentBillsADraw(call: Call, jobId: string, label: string) {
  // A synthetic job with a priced estimate.
  ok(await call('job.create', { jobId, customerName: 'Sample Customer', siteLabel: '100 Synthetic Street' }));
  const started = ok(await call('estimate.start', { jobId, baseRevision: 1, requestId: `${jobId}-estimate` }));
  let revision = started.revision;
  const estimate = ok(await call('estimate.read', { jobId }));
  for (const row of estimate.rows as EstimateRow[]) {
    if (row.kind !== 'line' || row.projection.quantityStatus !== 'missing') continue;
    revision = ok(await call('estimate.set_quantity', { jobId, baseRevision: revision, requestId: `${jobId}-q-${row.lineId}`, lineId: row.lineId, quantity: 10 })).revision;
  }
  revision = ok(await call('estimate.set_tax_rate', { jobId, baseRevision: revision, requestId: `${jobId}-tax-rate`, taxRateBps: 825 })).revision;
  const priced = (ok(await call('estimate.read', { jobId })).rows as EstimateRow[]).filter((row) => row.kind === 'line');
  const acceptedEstimateRevision = revision;
  assert.ok(priced.every((row) => row.projection.chargeBeforeTaxCents !== null), 'every line is priced');

  // Still a Prospect: no Draws until the estimate is accepted.
  refusedWith(await call('draws.get_book', { jobId }), 'estimate_not_accepted');
  refusedWith(await call('draws.create_draft', { jobId, baseRevision: 1, requestId: `${jobId}-early`, drawId: 'draw-1' }), 'estimate_not_accepted');

  // Accept: the Draw book is built from the estimate lines, with a hand-entered $5,000 Contingency pool.
  const accepted = ok(await call('estimate.accept', { jobId, requestId: `${jobId}-accept`, contingencyCents: 500_000 }));
  assert.equal(accepted.revision, 1);
  assert.deepEqual((accepted.history as { actor: unknown }).actor, { kind: 'agent', label });
  const book = accepted.book as DrawBook;
  assert.equal(book.amountsIncludeTax, true);
  assert.deepEqual(book.lines.map((line) => [line.lineId, line.approvedCents]), priced.map((row) => [row.lineId, row.projection.totalCents]));
  const readBook = (ok(await call('draws.get_book', { jobId })).data as { book: DrawBook }).book;
  assert.deepEqual(readBook.categories[0], { categoryId: 'rough-carpentry', name: 'Rough carpentry', code: '0600' });
  assert.deepEqual(readBook.lines.map(({ lineId, itemId, itemCode, itemName, costCode }) => [lineId, itemId, itemCode, itemName, costCode]), [
    ['materials', 'framing', '0610', 'Framing', '0610'],
    ['carpet', 'flooring-and-doors', '0910', 'Flooring and doors', '0910'],
    ['exterior-doors', 'flooring-and-doors', '0910', 'Flooring and doors', '0910'],
  ]);
  assert.equal(book.contingency.fundedCents, 500_000);
  assert.equal(ok(await call('estimate.accept', { jobId, requestId: `${jobId}-accept`, contingencyCents: 500_000 })).replayed, true);
  refusedWith(await call('estimate.accept', { jobId, requestId: `${jobId}-accept-2` }), 'book_exists');

  const line = book.lines.find((item) => item.approvedCents >= 1000);
  assert.ok(line, 'a line with an amount to bill');
  const other = book.lines.find((item) => item.lineId !== line.lineId);
  assert.ok(other);
  const lockedEdit = { jobId, baseRevision: acceptedEstimateRevision, requestId: `${jobId}-locked-quantity`, lineId: line.lineId, quantity: 11 };
  refusedWith(await call('estimate.set_quantity', lockedEdit), 'estimate_locked');
  refusedWith(await call('estimate.set_manual_cost', { ...lockedEdit, quantity: undefined, manualCostCents: 123 }), 'estimate_locked');
  const renamed = ok(await call('estimate.rename_line', {
    jobId, baseRevision: acceptedEstimateRevision, requestId: `${jobId}-estimate-rename`, lineId: other.lineId, name: 'Renamed estimate line',
  }));
  assert.deepEqual((renamed.history as { actor: unknown }).actor, { kind: 'agent', label });
  const acceptedPreview = ok(await call('preview.read', { jobId }));
  assert.equal(acceptedPreview.revision, acceptedEstimateRevision);
  assert.equal(acceptedPreview.accepted, true);

  // Enter costs: a vendor bill from the invoice lookup on one line, a hand-entered cost on another.
  revision = ok(await call('draws.register_bill', { jobId, baseRevision: 1, requestId: `${jobId}-bill`, source: 'synthetic_feed', bill: { billId: 'bill-1', vendorLabel: 'Sample Supply Co', billNumber: 'SS-100', description: 'Synthetic materials', amountCents: 40_000 } })).revision;
  const suggested = ok(await call('draws.suggest_bill_matches', { jobId, billId: 'bill-1' }));
  assert.ok(Array.isArray(suggested.data));
  assert.equal((ok(await call('draws.unresolved_costs', { jobId })).data as { bills: unknown[] }).bills.length, 1);
  revision = ok(await call('draws.attach_bill', { jobId, baseRevision: revision, requestId: `${jobId}-attach`, billId: 'bill-1', lineId: line.lineId })).revision;
  assert.equal((ok(await call('draws.unresolved_costs', { jobId })).data as { bills: unknown[] }).bills.length, 0);
  assert.equal((ok(await call('draws.lookup_bills', { jobId, query: 'SS-100' })).data as unknown[]).length, 1);
  revision = ok(await call('draws.set_manual_cost', { jobId, baseRevision: revision, requestId: `${jobId}-cost`, lineId: other.lineId, manualCostCents: 1_000 })).revision;

  // A partial fixed-price Draw: half the line by percent complete, never past its approved amount.
  revision = ok(await call('draws.create_draft', { jobId, baseRevision: revision, requestId: `${jobId}-draft`, drawId: 'draw-1' })).revision;
  const noteInput = { jobId, baseRevision: revision, requestId: `${jobId}-note`, drawId: 'draw-1', lineId: line.lineId, note: 'Materials delivered' };
  for (const [changes, code] of [
    [{ note: 'x'.repeat(301) }, 'invalid_input'], [{ lineId: 'unused-line' }, 'unknown_line'], [{ drawId: 'unused-draw' }, 'unknown_draw'],
  ] as const) refusedWith(await call('draws.set_line_note', { ...noteInput, ...changes }), code);
  const noted = ok(await call('draws.set_line_note', noteInput));
  assert.deepEqual((noted.history as { actor: unknown }).actor, { kind: 'agent', label });
  assert.equal(ok(await call('draws.set_line_note', noteInput)).replayed, true);
  revision = noted.revision;
  const remainderInput = { jobId, baseRevision: revision, requestId: `${jobId}-remainder`, drawId: 'draw-1', lineId: line.lineId };
  const remainder = ok(await call('draws.bill_remainder', remainderInput));
  assert.deepEqual((remainder.history as { actor: unknown }).actor, { kind: 'agent', label });
  assert.equal(ok(await call('draws.bill_remainder', remainderInput)).replayed, true);
  assert.equal((remainder.book as DrawBook).draws[0]?.entries.find((entry) => entry.lineId === line.lineId)?.currentCents, line.approvedCents);
  revision = remainder.revision;
  refusedWith(await call('draws.set_line_amount', { jobId, baseRevision: revision, requestId: `${jobId}-over`, drawId: 'draw-1', lineId: line.lineId, currentCents: line.approvedCents + 1 }), 'line_ceiling_exceeded');
  revision = ok(await call('draws.apply_percent_complete', { jobId, baseRevision: revision, requestId: `${jobId}-half`, drawId: 'draw-1', lineId: line.lineId, percentCompleteBps: 5000 })).revision;

  // An overage billed against Contingency: the pool pays, the line's approved amount stays as it was.
  const overage = { taxable: true, rowId: 'overage-1', description: 'Extra blocking beyond the bid', amountCents: 120_000, attributedLineId: line.lineId, costCode: null };
  revision = ok(await call('draws.add_contingency_row', { jobId, baseRevision: revision, requestId: `${jobId}-overage`, drawId: 'draw-1', row: overage })).revision;
  revision = ok(await call('contract.record_signed', { jobId, baseRevision: revision, requestId: `${jobId}-sign`, signedBy: 'Synthetic Customer', signedOn: '2020-01-01' })).revision;
  const contractCents = book.lines.reduce((sum, item) => sum + item.approvedCents, book.contingency.fundedCents!);
  const selectedAmount = Math.floor((line.approvedCents + 1) / 2);
  const header = (ok(await call('draws.get_book', { jobId })).data as { summary: unknown }).summary;
  assert.deepEqual(header, { contractCents, billedCents: 0, leftCents: contractCents });
  const draft = ok(await call('draws.get_draw', { jobId, drawId: 'draw-1' })).data as {
    blockers: string[]; contingency: { remainingCents: number }; wholeJob: unknown;
    helperRows: { lineId: string; finalCents: number; differenceCents: number; note: string | null; itemId?: string; itemCode?: string; itemName?: string }[];
  };
  assert.deepEqual(draft.blockers, []);
  assert.deepEqual(draft.wholeJob, {
    approvedCents: contractCents, leftCents: contractCents - selectedAmount - overage.amountCents,
    finalCents: contractCents, differenceCents: 0,
  });
  const focusRow = draft.helperRows.find((item) => item.lineId === line.lineId);
  assert.deepEqual(draft.helperRows.map(({ lineId, itemId, itemCode, itemName }) => [lineId, itemId, itemCode, itemName]),
    readBook.lines.map(({ lineId, itemId, itemCode, itemName }) => [lineId, itemId, itemCode, itemName]));
  assert.equal(focusRow?.finalCents, line.approvedCents);
  assert.equal(focusRow?.differenceCents, 0);
  assert.equal(focusRow?.note, noteInput.note);

  // Issue (submit) the Draw: one Draw number, one charge, a frozen packet, and one numbered invoice billed to a customer.
  const customerId = `cus-${jobId}`;
  ok(await call('billing.create_customer', { requestId: `${jobId}-customer`, customerId, name: 'Synthetic Customer A', billingAddress: '1 Sample Road' }));
  const issueInput = { jobId, baseRevision: revision, requestId: `${jobId}-issue`, drawId: 'draw-1', billToCustomerId: customerId };
  const issued = ok(await call('draws.issue_draw', issueInput));
  refusedWith(await call('draws.set_line_note', { ...noteInput, baseRevision: issued.revision, requestId: 'note-after-issue' }), 'draw_issued_locked');
  refusedWith(await call('draws.bill_remainder', { ...remainderInput, baseRevision: issued.revision, requestId: 'remainder-after-issue' }), 'draw_issued_locked');
  const issue = issued.data as { snapshot: DrawPacketSnapshot; chargeId: string; drawNumber: number; invoiceId: string };
  assert.equal(issue.drawNumber, 1);
  assert.equal(issue.snapshot.invoiceNumber, undefined, 'the packet carries no invoice number');
  const invoice = issued.invoice as { invoiceId: string; number: string; status: string };
  assert.deepEqual(invoice, { invoiceId: issue.invoiceId, number: 'INV-0001', status: 'issued' });
  const replayedIssue = ok(await call('draws.issue_draw', issueInput));
  assert.equal(replayedIssue.replayed, true);
  assert.deepEqual(replayedIssue.invoice, invoice, 'a replayed issue gives the same invoice and number');
  assert.equal((ok(await call('billing.list_invoices', { jobId })).invoices as unknown[]).length, 1, 'one invoice for the Draw');
  const face = ok(await call('billing.reprint_invoice', { invoiceId: invoice.invoiceId })) as unknown as { face: { packet: DrawPacketSnapshot; totalCents: number; billTo: { name: string }; kind: string }; digest: string };
  assert.deepEqual(face.face.packet, issue.snapshot, 'the invoice embeds the frozen packet');
  assert.equal(face.face.totalCents, issue.snapshot.totals.customerChargeCents);
  assert.equal(face.face.billTo.name, 'Synthetic Customer A');
  const issuedBook = issued.book as DrawBook;
  assert.equal(issuedBook.lines.find((item) => item.lineId === line.lineId)?.approvedCents, line.approvedCents, 'the overage never raises the line');
  const after = ok(await call('draws.get_book', { jobId })).data as { contingency: { remainingCents: number | null }; summary: unknown };
  assert.deepEqual(after.summary, { contractCents, billedCents: selectedAmount + overage.amountCents, leftCents: contractCents - selectedAmount - overage.amountCents });
  assert.equal(after.contingency.remainingCents, 380_000, '$5,000 pool less the $1,200 overage');

  // Unlock and edit both a billed line and an unbilled line. Only the unbilled amendment can be accepted.
  const unlockInput = { jobId, baseRevision: issued.revision, requestId: `${jobId}-unlock`, reason: 'Synthetic estimate amendment' };
  refusedWith(await call('estimate.unlock', { ...unlockInput, reason: '  ' }), 'invalid_input');
  const unlocked = ok(await call('estimate.unlock', unlockInput));
  assert.equal(ok(await call('estimate.unlock', unlockInput)).replayed, true);
  const lock = ok(await call('estimate.lock_status', { jobId }));
  assert.equal(lock.locked, false);
  assert.equal(lock.acceptedRevision, acceptedEstimateRevision);
  assert.deepEqual((lock.history as unknown[])[1], {
    kind: 'unlocked', at: (unlocked.history as { at: string }).at, actor: { kind: 'agent', label }, reason: unlockInput.reason,
  });
  const edited = ok(await call('estimate.set_manual_cost', { jobId, baseRevision: renamed.revision, requestId: `${jobId}-edit-billed`, lineId: line.lineId, manualCostCents: 1 }));
  const editedOther = ok(await call('estimate.set_manual_cost', { jobId, baseRevision: edited.revision, requestId: `${jobId}-edit-unbilled`, lineId: other.lineId, manualCostCents: other.approvedCents + 123 }));
  const workingPreview = ok(await call('preview.read', { jobId }));
  assert.equal(workingPreview.accepted, false);
  assert.equal(workingPreview.revision, editedOther.revision);
  assert.deepEqual((ok(await call('draws.get_book', { jobId })).data as { book: DrawBook }).book.lines, issuedBook.lines);
  const reacceptInput = { jobId, requestId: `${jobId}-reaccept`, contingencyCents: 0 };
  refusedWith(await call('estimate.accept', reacceptInput), 'estimate_line_billed');
  assert.equal(ok(await call('estimate.lock_status', { jobId })).locked, false);
  const restored = ok(await call('estimate.reconnect', { jobId, baseRevision: editedOther.revision, requestId: `${jobId}-restore`, lineId: line.lineId }));
  const reaccepted = ok(await call('estimate.accept', { ...reacceptInput, estimateRevision: restored.revision }));
  const reacceptedBook = reaccepted.book as DrawBook;
  assert.deepEqual(reacceptedBook.lines.find((item) => item.lineId === line.lineId), issuedBook.lines.find((item) => item.lineId === line.lineId));
  assert.notEqual(reacceptedBook.lines.find((item) => item.lineId === other.lineId)?.approvedCents, other.approvedCents);
  assert.equal(reacceptedBook.lines.find((item) => item.lineId === other.lineId)?.label, 'Renamed estimate line');
  assert.deepEqual(reacceptedBook.contingency, issuedBook.contingency);
  assert.deepEqual(reacceptedBook.bills, issuedBook.bills);
  assert.deepEqual(reacceptedBook.draws, issuedBook.draws);
  assert.deepEqual(reacceptedBook.estimateHistory?.map((event) => event.kind), ['accepted', 'unlocked', 'accepted']);
  assert.equal(ok(await call('estimate.lock_status', { jobId })).acceptedRevision, restored.revision);
  assert.deepEqual(ok(await call('preview.read', { jobId, revision: acceptedEstimateRevision })).packet, acceptedPreview.packet);
  assert.deepEqual(ok(await call('draws.reprint_packet', { jobId, drawId: 'draw-1' })).data, issue.snapshot);
  assert.deepEqual(ok(await call('billing.reprint_invoice', { invoiceId: invoice.invoiceId })).face, face.face);
  refusedWith(await call('estimate.set_quantity', { ...lockedEdit, baseRevision: restored.revision }), 'estimate_locked');

  // A later rename does not change the issued packet.
  ok(await call('draws.rename_line', { jobId, baseRevision: reaccepted.revision, requestId: `${jobId}-rename`, lineId: line.lineId, label: 'Renamed after issue' }));
  const reprint = ok(await call('draws.reprint_packet', { jobId, drawId: 'draw-1' })).data as DrawPacketSnapshot;
  assert.deepEqual(reprint, issue.snapshot);

  // A finished line is closed: no more billing on it until it is reopened. The issued packet never changes.
  revision = ok(await call('draws.get_book', { jobId })).revision;
  revision = ok(await call('draws.create_draft', { jobId, baseRevision: revision, requestId: `${jobId}-draft-2`, drawId: 'draw-2' })).revision;
  const target = { drawId: 'draw-2', lineId: line.lineId };
  const { data: quote } = ok(await call('draws.line_finish_quote', { jobId, ...target }));
  const { confirmedCents } = quote as { confirmedCents: number };
  revision = ok(await call('draws.finish_line', {
    jobId, baseRevision: revision, requestId: `${jobId}-finish`, ...target, confirmedCents, confirmedRevision: revision,
  })).revision;
  const closed = await call('draws.set_line_amount', { jobId, baseRevision: revision, requestId: `${jobId}-closed`, drawId: 'draw-2', lineId: line.lineId, currentCents: 100 });
  refusedWith(closed, 'line_billing_locked');
  refusedWith(await call('draws.bill_remainder', { ...remainderInput, baseRevision: revision, requestId: 'closed-remainder', drawId: 'draw-2' }), 'line_finished');
  if (!closed.ok) assert.match(closed.error.message, /reopen/i);
  assert.deepEqual(ok(await call('draws.reprint_packet', { jobId, drawId: 'draw-1' })).data, issue.snapshot);
  revision = ok(await call('draws.reopen_line', {
    jobId, baseRevision: revision, requestId: `${jobId}-reopen`, ...target, confirmedCents, confirmedRevision: revision,
  })).revision;
  revision = ok(await call('draws.set_line_amount', { jobId, baseRevision: revision, requestId: `${jobId}-reopened`, drawId: 'draw-2', lineId: line.lineId, currentCents: 100 })).revision;
  ok(await call('draws.remove_draft', { jobId, baseRevision: revision, requestId: `${jobId}-drop-2`, drawId: 'draw-2' }));
  assert.deepEqual(ok(await call('draws.reprint_packet', { jobId, drawId: 'draw-1' })).data, issue.snapshot);

  // The frozen invoice does not move when the customer, the business settings, the job or the Draw change.
  const customer = ok(await call('billing.get_customer', { customerId })) as unknown as { customer: { revision: number } };
  ok(await call('billing.update_customer', { customerId, baseRevision: customer.customer.revision, requestId: `${jobId}-rename-customer`, changes: { name: 'Synthetic Customer Renamed' } }));
  const settings = ok(await call('billing.get_settings', {}));
  ok(await call('billing.update_settings', { baseRevision: settings.revision, requestId: `${jobId}-business`, business: { name: 'Sample Builder Renamed' } }));
  const job = ok(await call('job.read', { jobId }));
  ok(await call('job.update_details', { jobId, baseRevision: job.revision, requestId: `${jobId}-job-edit`, customerName: 'Sample Customer Renamed' }));
  assert.deepEqual(ok(await call('billing.reprint_invoice', { invoiceId: invoice.invoiceId })).face, face.face);
  assert.equal(ok(await call('billing.reprint_invoice', { invoiceId: invoice.invoiceId })).digest, face.digest);

  // Void, reopen, fix and issue again: the same Draw number, a new invoice number, linked both ways.
  revision = ok(await call('draws.get_book', { jobId })).revision;
  revision = ok(await call('contract.record_signed', { jobId, baseRevision: revision, requestId: `${jobId}-sign-again`, signedBy: 'Synthetic Customer', signedOn: '2020-01-01' })).revision;
  refusedWith(await call('draws.reopen_draw', { jobId, baseRevision: revision, requestId: `${jobId}-reopen-early`, drawId: 'draw-1' }), 'invoice_not_void');
  const before = ok(await call('billing.get_invoice', { invoiceId: invoice.invoiceId })) as unknown as { invoice: { revision: number } };
  ok(await call('billing.void_invoice', { invoiceId: invoice.invoiceId, baseRevision: before.invoice.revision, requestId: `${jobId}-void`, reason: 'Wrong amount billed' }));
  const voidBook = ok(await call('draws.get_book', { jobId })).data as { invoices: Record<string, { status: string; number: string }> };
  assert.deepEqual([voidBook.invoices['draw-1']?.status, voidBook.invoices['draw-1']?.number], ['void', 'INV-0001'], 'the Draw stays issued with its invoice void');
  revision = ok(await call('draws.reopen_draw', { jobId, baseRevision: revision, requestId: `${jobId}-reopen-1`, drawId: 'draw-1' })).revision;
  const reopened = ok(await call('draws.get_draw', { jobId, drawId: 'draw-1' })).data as typeof draft;
  assert.equal(reopened.helperRows.find((row) => row.lineId === line.lineId)?.note, noteInput.note);
  revision = ok(await call('draws.set_line_amount', { jobId, baseRevision: revision, requestId: `${jobId}-fix`, drawId: 'draw-1', lineId: line.lineId, currentCents: 1_000 })).revision;
  const reissued = ok(await call('draws.issue_draw', { jobId, baseRevision: revision, requestId: `${jobId}-reissue`, drawId: 'draw-1', billToCustomerId: customerId }));
  assert.equal((reissued.data as { drawNumber: number }).drawNumber, 1, 'the reissued Draw keeps its number');
  const second = reissued.invoice as { invoiceId: string; number: string };
  assert.equal(second.number, 'INV-0002');
  const linked = ok(await call('billing.get_invoice', { invoiceId: second.invoiceId })) as unknown as { replacesNumber: string };
  assert.equal(linked.replacesNumber, 'INV-0001');
  const old = ok(await call('billing.reprint_invoice', { invoiceId: invoice.invoiceId }));
  assert.deepEqual([old.status, old.replacedByNumber], ['void', 'INV-0002']);
  assert.deepEqual(old.face, face.face, 'the void invoice keeps its face');
  assert.equal(((ok(await call('draws.get_draw', { jobId, drawId: 'draw-1' })).data as { priorInvoices: { number: string }[] }).priorInvoices)[0]?.number, 'INV-0001');

  const history = ok(await call('draws.history', { jobId })).data as Array<{ actor: unknown }>;
  for (const entry of history) assert.deepEqual(entry.actor, { kind: 'agent', label });
  return reprint;
}

/** What the app shows: its own Draws transport, as the job shell opens the Draws screen. */
async function appPacket(appFetch: typeof fetch, jobId: string): Promise<DrawPacketSnapshot> {
  const standing = await readDrawsStanding(jobId, appFetch);
  if (standing.kind !== 'accepted') assert.fail(`the app found no Draw book: ${standing.kind}`);
  const draw = standing.state.book.draws.find((item) => item.drawId === 'draw-1');
  if (!draw?.issue) assert.fail('the app found no issued Draw');
  return draw.priorIssues?.length ? (await readFirstIssuedPacket(appFetch, draw.priorIssues[0]!.invoiceId!)) : draw.issue.snapshot;
}

/** The first issue's packet, as the app reads it from its void invoice once the Draw was reopened and issued again. */
async function readFirstIssuedPacket(appFetch: typeof fetch, invoiceId: string): Promise<DrawPacketSnapshot> {
  const answer = (await callDrawsOperation('billing.reprint_invoice', { invoiceId }, appFetch)) as OperationAnswer;
  return (ok(answer) as unknown as { face: { packet: DrawPacketSnapshot } }).face.packet;
}

const signedCopy = Buffer.from('Synthetic signed change order');

async function agentBillsChangeOrders(call: Call, jobId: string, appFetch: typeof fetch) {
  let revision = ok(await call('draws.get_book', { jobId })).revision;
  const send = async (operation: string, requestId: string, fields: Record<string, unknown>) => {
    const result = ok(await call(operation, { jobId, requestId, baseRevision: revision, ...fields }));
    revision = result.revision;
    return result;
  };
  const add = (changeOrderId: string, amountCents: number) =>
    send('draws.add_change_order', `add-${changeOrderId}`, { changeOrder: { taxable: true, changeOrderId, amountCents, description: 'Add a side door' } });
  const approve = (changeOrderId: string) =>
    send('draws.approve_change_order', `approve-${changeOrderId}`, { changeOrderId, approvedBy: 'Synthetic Customer', approvedOn: '2020-01-01' });
  await add('co-draft', 2000);
  await send('draws.update_change_order', 'edit-co', { changeOrderId: 'co-draft', changes: { amountCents: 1800 } });
  await send('draws.remove_change_order', 'remove-co', { changeOrderId: 'co-draft' });
  await add('co-1', 10_000);
  await approve('co-1');
  await add('co-2', 2500);
  await approve('co-2');
  await send('draws.void_change_order', 'void-co', { changeOrderId: 'co-2', reason: 'Synthetic cancellation' });
  const attached = await send('draws.attach_change_order_document', 'attach-co-file', {
    changeOrderId: 'co-1', documentBase64: signedCopy.toString('base64'),
    document: { fileName: 'signed-synthetic.txt', mediaType: 'text/plain' },
  });
  const copy = ok(await call('draws.read_change_order_document', { jobId, changeOrderId: 'co-1' })).data as { bytesBase64: string; sha256: string };
  assert.equal(copy.bytesBase64, signedCopy.toString('base64'));
  assert.equal(copy.sha256, (attached.book as DrawBook).changeOrders?.[0]?.document?.sha256);

  await send('estimate.unlock', 'unlock-with-orders', { reason: 'Synthetic amendment' });
  const reaccepted = await send('estimate.accept', 'accept-with-orders', {});
  assert.deepEqual((reaccepted.book as DrawBook).changeOrders, (attached.book as DrawBook).changeOrders);
  assert.equal((reaccepted.book as DrawBook).lines.find((line) => line.lineId === 'co-1')?.approvedCents, 10_000);
  await send('contract.record_signed', 'sign-with-orders', { signedBy: 'Synthetic Customer', signedOn: '2020-01-01' });

  for (const [drawId, currentCents] of [['co-draw-1', 6000], ['co-draw-2', 4000]] as const) {
    await send('draws.create_draft', `draft-${drawId}`, { drawId });
    await send('draws.set_line_amount', `amount-${drawId}`, { drawId, lineId: 'co-1', currentCents });
    const issued = await send('draws.issue_draw', `issue-${drawId}`, { drawId });
    const packet = (issued.data as { snapshot: DrawPacketSnapshot }).snapshot;
    assert.equal(packet.schema, 'draw-packet/v2');
    assert.deepEqual(packet.charges, [{ kind: 'change-orders', amountCents: currentCents }]);
    const invoiceId = (issued.invoice as { invoiceId: string }).invoiceId;
    assert.deepEqual(await readFirstIssuedPacket(appFetch, invoiceId), packet);
  }
  const app = await readDrawsStanding(jobId, appFetch);
  assert.equal(app.kind, 'accepted');
  assert.deepEqual(app.state.book.changeOrders?.map((order) => [order.number, order.status]), [[1, 'approved'], [2, 'void']]);
  const totals = app.state.book.draws.find((draw) => draw.drawId === 'co-draw-2')?.issue?.snapshot.totals;
  assert.deepEqual([totals?.subtotalCents, totals?.taxCents, totals?.customerChargeCents], [3695, 305, 4000]);
}

async function agentBillsCostPlus(call: Call, jobId: string, appFetch: typeof fetch, wholeJob: boolean) {
  ok(await call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '10 Synthetic Way' }));
  const started = ok(await call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }));
  const priced = ok(await call('estimate.set_quantity', { jobId, baseRevision: started.revision, requestId: 'quantity', lineId: 'exterior-doors', quantity: 10 }));
  ok(await call('estimate.set_tax_rate', { jobId, baseRevision: priced.revision, requestId: 'estimate-tax', taxRateBps: 0 }));
  const terms = wholeJob ? { pricing: 'cost_plus' } : { costPlus: { lineIds: ['materials'] } };
  const accepted = ok(await call('estimate.accept', { jobId, requestId: 'accept', contingencyCents: 500, ...terms }));
  const book = accepted.book as DrawBook;
  assert.equal(book.pricing, wholeJob ? 'cost_plus' : 'fixed_price');
  for (const line of book.lines) assert.equal(line.pricing, wholeJob || line.lineId === 'materials' ? 'cost_plus' : 'fixed_price');
  assert.equal(book.lines.find((line) => line.lineId === 'materials')?.markupBps, 1000);

  let revision = accepted.revision;
  const command = (name: string, requestId: string, fields: Record<string, unknown>) => call(name, { jobId, requestId, baseRevision: revision, ...fields });
  const send = async (name: string, requestId: string, fields: Record<string, unknown>) => {
    const answer = ok(await command(name, requestId, fields));
    revision = answer.revision;
    return answer;
  };
  await send('contract.record_signed', 'sign', { signedBy: 'Synthetic Customer', signedOn: '2020-01-01' });
  const lineId = 'materials';
  await send('draws.register_bill', 'register', { source: 'synthetic_feed', bill: {
    billId: 'cost', vendorLabel: 'Synthetic Vendor', billNumber: 'S-1', description: 'Materials', amountCents: 5,
  } });
  await send('draws.attach_bill', 'attach', { billId: 'cost', lineId });
  for (const drawId of ['draw-1', 'draw-2']) {
    await send('draws.create_draft', `draft-${drawId}`, { drawId });
  }
  const drawId = 'draw-1';
  const breach = await command('draws.set_line_amount', 'over', { drawId, lineId, currentCents: 7 });
  refusedWith(breach, 'line_ceiling_exceeded');
  assert.ok(!breach.ok);
  assert.equal(breach.error.details?.recordedCostCents, 5);
  assert.equal(breach.error.details?.markupBps, 1000);
  assert.equal(breach.error.details?.maxCurrentCents, 6);
  refusedWith(await command('draws.apply_percent_complete', 'percent', { drawId, lineId, percentCompleteBps: 5000 }), 'percent_not_for_cost_plus');
  refusedWith(await command('draws.set_markup', 'markup', { lineId, markupBps: 0 }), 'cost_plus_markup_fixed');
  await send('draws.set_line_amount', 'amount-1', { drawId, lineId, currentCents: 6 });
  await send('draws.set_line_amount', 'amount-2', { drawId: 'draw-2', lineId, currentCents: 1 });
  const issued = await send('draws.issue_draw', 'issue-1', { drawId });
  const snapshot = (issued.data as { snapshot: DrawPacketSnapshot }).snapshot;
  const invoiceId = (issued.invoice as { invoiceId: string }).invoiceId;
  assert.equal(snapshot.schema, 'draw-packet/v2');
  assert.deepEqual(snapshot.charges, [{ kind: 'cost-plus', amountCents: 6 }]);
  assert.equal(snapshot.costPlus?.find((line) => line.lineId === lineId)?.billableToDateCents, 6);
  assert.deepEqual(snapshot.costs, [{
    lineId, source: 'vendor_bill', billId: 'cost', vendorLabel: 'Synthetic Vendor', billNumber: 'S-1',
    description: 'Materials', amountCents: 5, documentSha256: null,
  }]);
  const savedInvoice = ok(await call('billing.reprint_invoice', { invoiceId }));
  const face = savedInvoice.face as { lines: { lineId: string; amountCents: number }[] };
  assert.deepEqual(face.lines.map(({ lineId, amountCents }) => [lineId, amountCents]), [['materials', 6]]);
  refusedWith(await command('draws.issue_draw', 'issue-2-over', { drawId: 'draw-2' }), 'line_ceiling_exceeded');

  await send('draws.detach_bill', 'detach', { billId: 'cost' });
  refusedWith(await command('draws.bill_remainder', 'remainder-missing-cost', { drawId: 'draw-2', lineId }), 'cost_plus_cost_missing');
  refusedWith(await command('draws.issue_draw', 'issue-2-missing', { drawId: 'draw-2' }), 'cost_plus_cost_missing');
  await send('draws.set_line_amount', 'clear', { drawId: 'draw-2', lineId, currentCents: 0 });
  await send('draws.add_contingency_row', 'contingency', { drawId: 'draw-2', row: { taxable: true, rowId: 'extra', description: 'Synthetic work', amountCents: 10 } });
  await send('draws.issue_draw', 'issue-2', { drawId: 'draw-2' });

  assert.deepEqual(ok(await call('draws.reprint_packet', { jobId, drawId })).data, snapshot);
  assert.deepEqual(ok(await call('billing.reprint_invoice', { invoiceId })), savedInvoice);
  assert.deepEqual(await appPacket(appFetch, jobId), snapshot);
  assert.deepEqual(await readFirstIssuedPacket(appFetch, invoiceId), snapshot);
}

test('an agent accepts the estimate and bills a Draw through the CLI, and the app reads the same frozen packet', async () => {
  const api = await startApi();
  const documentDir = mkdtempSync(join(tmpdir(), 'projects-signed-copy-'));
  try {
    const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
    const call: Call = async (operation, input) => {
      const result = await runProjects([operation, '--input', JSON.stringify(input)], env);
      const answer = JSON.parse(result.stdout) as OperationAnswer;
      assert.equal(result.code, answer.ok ? 0 : 1, result.stderr);
      return answer;
    };
    const packet = await agentBillsADraw(call, 'SYN-JOB-DRAW-CLI', 'Synthetic CLI agent');
    assert.deepEqual(await appPacket(api.appFetch, 'SYN-JOB-DRAW-CLI'), packet);
    const file = join(documentDir, 'signed-synthetic.txt');
    writeFileSync(file, signedCopy);
    await agentBillsChangeOrders(async (operation, input) => {
      if (operation !== 'draws.attach_change_order_document') return call(operation, input);
      const { documentBase64: _bytes, document: _metadata, ...fields } = input;
      const result = await runProjects([operation, '--input', JSON.stringify(fields), '--file', file], env);
      assert.equal(result.code, 0, result.stderr);
      const answer = JSON.parse(result.stdout) as OperationAnswer;
      const book = ok(answer).book as DrawBook;
      assert.equal(book.changeOrders?.[0]?.document?.fileName, 'signed-synthetic.txt');
      return answer;
    }, 'SYN-JOB-DRAW-CLI', api.appFetch);
    await agentBillsCostPlus(call, 'SYN-COST-PLUS-CLI', api.appFetch, true);

    // Flags work too: a boolean flag, and a made-up requestId.
    const book = ok(await call('draws.get_book', { jobId: 'SYN-COST-PLUS-CLI' }));
    const lineId = ((book.data as { book: DrawBook }).book.lines[0]!).lineId;
    const done = await runProjects(['draws.mark_line_done', '--jobId', 'SYN-COST-PLUS-CLI', '--baseRevision', String(book.revision), '--lineId', lineId, '--done', 'true'], env);
    assert.equal(done.code, 0, done.stdout);
    const doneBook = ok(JSON.parse(done.stdout) as OperationAnswer).book as DrawBook;
    assert.equal(doneBook.lines[0]?.done, true);
    const badFlag = await runProjects(['draws.mark_line_done', '--jobId', 'SYN-JOB-DRAW-CLI', '--baseRevision', '1', '--lineId', lineId, '--done', 'yes'], env);
    assert.equal(badFlag.code, 2);
    const help = await runProjects(['help'], env);
    for (const operation of drawsOperations) assert.ok(help.stdout.includes(operation.name), operation.name);
  } finally {
    await api.close();
    rmSync(documentDir, { recursive: true, force: true });
  }
});

test('an agent accepts the estimate and bills a Draw through the MCP server, and the app reads the same frozen packet', async () => {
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
    for (const operation of drawsOperations) {
      const tool = tools.find((item) => item.name === operation.tool);
      assert.ok(tool, operation.tool);
      assert.equal(tool.annotations?.readOnlyHint, operation.access === 'read');
      assert.equal(tool.annotations?.destructiveHint, operation.destructive);
    }
    assert.equal(tools.find((item) => item.name === 'draws_remove_draft')?.annotations?.destructiveHint, true);
    const call: Call = async (operation, input) => {
      const tool = drawsOperations.find((item) => item.name === operation)?.tool ?? operation.replaceAll('.', '_');
      const result = await client.callTool({ name: tool, arguments: input });
      const answer = result.structuredContent as OperationAnswer;
      assert.equal(result.isError === true, !answer.ok);
      return answer;
    };
    const packet = await agentBillsADraw(call, 'SYN-JOB-DRAW-MCP', 'Synthetic MCP agent');
    assert.deepEqual(await appPacket(api.appFetch, 'SYN-JOB-DRAW-MCP'), packet);
    await agentBillsChangeOrders(call, 'SYN-JOB-DRAW-MCP', api.appFetch);
    await agentBillsCostPlus(call, 'SYN-COST-PLUS-MCP', api.appFetch, false);

    // A person's change through the app's Draws screen hooks lands in the same book, recorded as a person.
    const hooks = drawsScreenHooks('SYN-JOB-DRAW-MCP', api.appFetch);
    const state = await hooks.onReload();
    assert.ok(state);
    const result = await hooks.onCommand({ command: { type: 'create_draft', drawId: 'draw-2' }, requestId: 'app-draft-2', baseRevision: state.revision }, state.book);
    assert.equal(result.ok, true);
    const history = ok(await call('draws.history', { jobId: 'SYN-JOB-DRAW-MCP' })).data as Array<{ actor: unknown; operation: string }>;
    assert.deepEqual([history.at(-1)?.actor, history.at(-1)?.operation], [{ kind: 'person' }, 'draws.create_draft']);
  } finally {
    await client.close();
    await api.close();
  }
});

test('the local API takes an 8 MB vendor bill file on the operations route', async () => {
  const api = await startApi();
  try {
    const jobId = 'SYN-JOB-DRAW-BIG';
    const call = (name: string, input: Record<string, unknown>) => callDrawsOperation(name, input, api.appFetch) as Promise<OperationAnswer>;
    ok(await call('job.create', { jobId, customerName: 'Sample Customer', siteLabel: '1 Synthetic Way' }));
    ok(await call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }));
    let revision = 2;
    for (const row of ok(await call('estimate.read', { jobId })).rows as EstimateRow[]) {
      if (row.kind === 'line' && row.projection.quantityStatus === 'missing') revision = ok(await call('estimate.set_quantity', { jobId, baseRevision: revision, requestId: `q-${row.lineId}`, lineId: row.lineId, quantity: 1 })).revision;
    }
    ok(await call('estimate.set_tax_rate', { jobId, baseRevision: revision, requestId: 'estimate-tax', taxRateBps: 0 }));
    ok(await call('estimate.accept', { jobId, requestId: 'accept' }));
    const bytes = Buffer.alloc(8 * 1024 * 1024, 7);
    const stored = ok(await call('draws.register_bill', {
      jobId,
      baseRevision: 1,
      requestId: 'big-bill',
      source: 'manual_upload',
      bill: { billId: 'big', vendorLabel: 'Sample Vendor', billNumber: 'BIG-1', description: 'Scanned bill', amountCents: 100 },
      documentBase64: bytes.toString('base64'),
    }));
    assert.equal((stored.book as DrawBook).bills[0]?.document?.byteLength, bytes.length);
  } finally {
    await api.close();
  }
});

test('CLI and MCP close out a mixed job, freeze both waivers, and reopen the Final Draw', async () => {
  const api = await startApi();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api.api, '--actor-label', 'Synthetic Final MCP'],
    cwd: root,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'synthetic-final-client', version: '0.0.0' });
  try {
    await client.connect(transport);
    const app: Call = (operation, input) => callDrawsOperation(operation, input, api.appFetch) as Promise<OperationAnswer>;
    const cli: Call = async (operation, input) => {
      const result = await runProjects([operation, '--input', JSON.stringify(input)], { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic Final CLI' });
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
    const jobId = 'SYN-JOB-FINAL';
    ok(await app('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '10 Synthetic Way' }));
    ok(await app('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }));
    ok(await app('estimate.set_quantity', { jobId, baseRevision: 2, requestId: 'quantity', lineId: 'exterior-doors', quantity: 10 }));
    ok(await app('estimate.set_tax_rate', { jobId, baseRevision: 3, requestId: 'estimate-tax', taxRateBps: 0 }));
    let revision = ok(await cli('estimate.accept', { jobId, requestId: 'accept', contingencyCents: 50_000, costPlus: { lineIds: ['materials'] } })).revision;
    revision = ok(await mcp('contract.record_signed', { jobId, baseRevision: revision, requestId: 'sign', signedBy: 'Synthetic Customer', signedOn: '2020-01-01' })).revision;
    const settings = await app('billing.get_settings', {});
    const waiverPack = (progress: string, final: string) => ({ schema: 'wording-pack/v1', source: 'Synthetic', papers: {
      'waiver.conditional_progress': { body: progress }, 'waiver.conditional_final': { body: final },
    } });
    refusedWith(await mcp('documents.load_wording', { baseRevision: 1, requestId: 'waiver-typo', pack: waiverPack('Synthetic.', '{amout}') }), 'waiver_text_invalid');
    ok(await mcp('documents.load_wording', { baseRevision: 1, requestId: 'waiver-wording',
      pack: waiverPack('Synthetic progress wording for {invoiceNumber}, {amount}.', 'Synthetic final wording for {invoiceNumber}, {amount}.'),
    }));
    ok(await mcp('billing.update_settings', {
      baseRevision: ok(settings).revision, requestId: 'waivers',
      business: { signerName: 'Synthetic Signer' },
    }));
    const send = async (call: Call, name: string, requestId: string, fields: Record<string, unknown>) => {
      const answer = ok(await call(`draws.${name}`, { jobId, baseRevision: revision, requestId, ...fields }));
      revision = answer.revision;
      return answer;
    };
    const addOrder = async (changeOrderId: string, amountCents: number) => {
      await send(mcp, 'add_change_order', `add-${changeOrderId}`, { changeOrder: { taxable: true, changeOrderId, description: 'Add a side door', amountCents } });
      await send(mcp, 'approve_change_order', `approve-${changeOrderId}`, { changeOrderId, approvedBy: 'Synthetic Customer', approvedOn: '2020-01-01' });
    };
    const attachCost = async (billId: string, amountCents: number) => {
      await send(app, 'register_bill', `register-${billId}`, { source: 'synthetic_feed', bill: { billId, vendorLabel: 'Synthetic Vendor', billNumber: billId, description: 'Materials', amountCents } });
      await send(app, 'attach_bill', `attach-${billId}`, { billId, lineId: 'materials' });
    };
    const startDraw = async (drawId: string) => {
      await send(app, 'create_draft', `draft-${drawId}`, { drawId });
    };
    const bill = (drawId: string, lineId: string, currentCents: number) =>
      send(app, 'set_line_amount', `bill-${drawId}-${lineId}`, { drawId, lineId, currentCents });
    const readInvoice = async (issued: Result) => {
      const invoiceId = (issued.invoice as { invoiceId: string }).invoiceId;
      const reprint = ok(await app('billing.reprint_invoice', { invoiceId }));
      return { invoiceId, reprint, face: reprint.face as InvoiceFace };
    };

    await addOrder('co-1', 100_000);
    await attachCost('materials-1', 15_000);
    await startDraw('progress');
    await send(app, 'apply_percent_complete', 'doors-half', { drawId: 'progress', lineId: 'exterior-doors', percentCompleteBps: 5000 });
    await bill('progress', 'materials', 16_500);
    await bill('progress', 'co-1', 60_000);
    await send(app, 'add_contingency_row', 'extra', { drawId: 'progress', row: { taxable: true, rowId: 'c1', description: 'Extra work', amountCents: 12_000, attributedLineId: 'exterior-doors', costCode: null } });
    const progress = await readInvoice(await send(cli, 'issue_draw', 'progress-issue', { drawId: 'progress' }));
    assert.equal(progress.face.waiver?.kind, 'conditional_progress');
    assert.equal(progress.face.waiver.amountCents, 336_000);
    assert.equal(progress.face.waiver.amountCents, progress.face.totalCents);

    await addOrder('co-2', 50_000);
    await attachCost('materials-2', 6000);
    const drawId = 'closeout';
    await startDraw(drawId);
    await bill(drawId, 'exterior-doors', 247_500);
    await bill(drawId, 'materials', 6600);
    await bill(drawId, 'co-1', 40_000);
    await bill(drawId, 'co-2', 45_000);
    const mark = { jobId, baseRevision: revision, requestId: 'mark-final', drawId, final: true };
    const marked = ok(await cli('draws.mark_draw_final', mark));
    revision = marked.revision;
    assert.equal((marked.book as DrawBook).draws.find((draw) => draw.drawId === drawId)?.final, true);
    const replayed = ok(await cli('draws.mark_draw_final', mark));
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.revision, marked.revision);
    assert.deepEqual(replayed.book, marked.book);
    const unmarked = await send(mcp, 'mark_draw_final', 'unmark', { drawId, final: false });
    assert.equal((unmarked.book as DrawBook).draws.find((draw) => draw.drawId === drawId)?.final, false);
    await send(mcp, 'mark_draw_final', 'mark-again', { drawId, final: true });
    await send(app, 'create_draft', 'other-draft', { drawId: 'other' });
    refusedWith(await mcp('draws.mark_draw_final', { jobId, baseRevision: revision, requestId: 'other-final', drawId: 'other', final: true }), 'final_draw_exists');
    const blocked = await mcp('draws.issue_draw', { jobId, baseRevision: revision, requestId: 'blocked-issue', drawId });
    refusedWith(blocked, 'final_other_drafts_open');
    if (!blocked.ok) {
      assert.deepEqual(blocked.error.details?.drawIds, ['other']);
      assert.match(blocked.error.message, /other\./);
    }
    await send(app, 'remove_draft', 'remove-other', { drawId: 'other' });
    const issue = { jobId, baseRevision: revision, requestId: 'final-issue', drawId };
    const issued = ok(await mcp('draws.issue_draw', issue));
    revision = issued.revision;
    const final = await readInvoice(issued);
    const savedPacket = final.face.packet;
    assert.ok(savedPacket?.final);
    assert.deepEqual([savedPacket.totals.subtotalCents, savedPacket.totals.taxCents, final.face.totalCents], [339_100, 0, 339_100]);
    assert.deepEqual(savedPacket.totals.final, {
      'fixed-price': { approvedCents: 495_000, billedCents: 495_000, varianceCents: 0 },
      'cost-plus': { approvedCents: 22_000, billedCents: 23_100, varianceCents: 1100 },
      'change-orders': { approvedCents: 150_000, billedCents: 145_000, varianceCents: -5000 },
      contingency: { approvedCents: 50_000, billedCents: 12_000, varianceCents: -38_000 },
      contract: { approvedCents: 695_000, billedCents: 652_000, varianceCents: -43_000 },
      overall: { approvedCents: 717_000, billedCents: 675_100, varianceCents: -41_900 },
    });
    assert.equal(final.face.waiver?.kind, 'conditional_final');
    assert.equal(final.face.waiver.amountCents, final.face.totalCents);
    assert.match(final.face.waiver.body, /Synthetic final wording for INV-0002, \$3,391\.00/);
    const retry = ok(await mcp('draws.issue_draw', issue));
    assert.equal(retry.replayed, true);
    assert.deepEqual(retry.invoice, issued.invoice);
    assert.deepEqual(retry.data, issued.data);
    refusedWith(await cli('draws.mark_draw_final', { jobId, baseRevision: revision, requestId: 'issued-unmark', drawId, final: false }), 'draw_issued_locked');
    refusedWith(await cli('draws.create_draft', { jobId, baseRevision: revision, requestId: 'too-late', drawId: 'later' }), 'final_draw_issued');
    const standing = await readDrawsStanding(jobId, api.appFetch);
    assert.equal(standing.kind, 'accepted');
    assert.deepEqual(standing.state.book.draws.find((draw) => draw.drawId === drawId)?.issue?.snapshot, savedPacket);

    const updated = ok(await app('documents.wording_status', {}));
    ok(await app('documents.load_wording', { baseRevision: updated.revision, requestId: 'new-wording',
      pack: waiverPack('Synthetic revised progress.', 'Synthetic replacement {amount}.'),
    }));
    await send(app, 'rename_line', 'rename-doors', { lineId: 'exterior-doors', label: 'Synthetic doors renamed' });
    assert.deepEqual(ok(await app('draws.reprint_packet', { jobId, drawId })).data, savedPacket);
    assert.deepEqual(ok(await app('billing.reprint_invoice', { invoiceId: final.invoiceId })), final.reprint);
    assert.deepEqual(ok(await app('billing.reprint_invoice', { invoiceId: progress.invoiceId })), progress.reprint);
    const invoice = ok(await app('billing.get_invoice', { invoiceId: final.invoiceId })).invoice as { revision: number };
    ok(await mcp('billing.void_invoice', { invoiceId: final.invoiceId, baseRevision: invoice.revision, requestId: 'void', reason: 'Synthetic correction' }));
    refusedWith(await cli('draws.create_draft', { jobId, baseRevision: revision, requestId: 'void-not-reopened', drawId: 'later' }), 'final_draw_issued');
    const reopened = await send(cli, 'reopen_draw', 'reopen', { drawId });
    assert.equal((reopened.book as DrawBook).draws.find((draw) => draw.drawId === drawId)?.final, true);
    await send(mcp, 'mark_draw_final', 'unmark-reopened', { drawId, final: false });
    await send(app, 'create_draft', 'later-draft', { drawId: 'later' });
    await send(app, 'set_line_amount', 'correct-co', { drawId, lineId: 'co-2', currentCents: 40_000 });
    const replacement = await readInvoice(await send(cli, 'issue_draw', 'replacement', { drawId }));
    assert.equal(replacement.face.drawNumber, 2);
    assert.equal(replacement.face.number, 'INV-0003');
    assert.equal(replacement.face.replacesNumber, 'INV-0002');
    assert.equal(replacement.face.waiver?.kind, 'conditional_progress');
    assert.equal(replacement.face.packet?.final, undefined);
    const voidReprint = ok(await app('billing.reprint_invoice', { invoiceId: final.invoiceId }));
    assert.equal(voidReprint.status, 'void');
    assert.equal(voidReprint.replacedByNumber, 'INV-0003');
    assert.deepEqual(voidReprint.face, final.face);
    assert.equal(voidReprint.digest, final.reprint.digest);
    const register = ok(await app('billing.list_invoices', { jobId })).invoices as { number: string; final?: boolean }[];
    assert.deepEqual(register.map((row) => [row.number, row.final]), [['INV-0001', undefined], ['INV-0002', true], ['INV-0003', undefined]]);
  } finally {
    await client.close();
    await api.close();
  }
});

test('every Draws action a person can take in the app has a catalog operation', () => {
  const names = new Set(drawsOperations.map((operation) => operation.name));
  // The screen sends each of its commands as draws.<type> (operationRequestFor in src/draws/client.ts).
  const screenCommands = ['create_draft', 'remove_draft', 'set_tax_rate', 'set_line_amount', 'bill_remainder', 'set_line_note', 'apply_percent_complete', 'mark_line_done', 'set_manual_cost', 'set_cost_override', 'set_markup', 'fund_contingency', 'add_contingency_row', 'remove_contingency_row', 'register_bill', 'attach_bill', 'reject_bill_match', 'detach_bill', 'update_bill', 'remove_bill', 'attach_bill_document', 'issue_draw'];
  for (const command of screenCommands) assert.ok(names.has(`draws.${command}`), command);
  for (const read of ['estimate.accept', 'draws.get_book', 'draws.read_bill_document']) assert.ok(names.has(read), read);
});
