// Held Draw packet export guard: a persisted Draw book marked `transfer.billingHold` must never generate a working
// Draw packet PDF through `paper.draw` (direct catalog, HTTP, CLI, or MCP), must leave all store files untouched, and
// must preserve ordinary draft reads, carried source-original reads, unheld draft PDF generation, and frozen/void PDF
// retrieval. Synthetic persisted fixtures only.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { authorization, workedDrawPaper } from '../checks/draw-paper-fixture.ts';
import { cedarEstimateImport, cedarHistory, cedarJobId, files } from '../checks/history-transfer-fixture.ts';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../server/operations.ts';
import type { DrawPaperFile, PaperFile } from '../src/documents/paper.ts';
import { isBillingHeld, type Actor } from '../src/draws/model.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const agent: Actor = { kind: 'agent', label: 'Synthetic held-packet guard test' };
const now = () => '2026-12-07T12:00:00.000Z';
const today = () => '2026-12-07';

const sha256 = (bytes: Buffer | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function storeBytes(directory: string) {
  const kept: Record<string, string> = {};
  for (const name of readdirSync(directory, { recursive: true }) as string[]) {
    const path = join(directory, name);
    if (statSync(path).isFile()) kept[name] = readFileSync(path, 'base64');
  }
  return kept;
}

function ok<T = Record<string, any>>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
}

function runCliSubprocess(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', ...args], { cwd: root }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? Number((error as { code: number }).code) : error ? 1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

function persistBillingHold(directory: string, jobId: string) {
  const path = join(directory, 'draws.json');
  const database = JSON.parse(readFileSync(path, 'utf8')) as {
    jobs: Record<string, { book: Record<string, any>; snapshots?: Record<string, Record<string, any>> }>;
  };
  const record = database.jobs[jobId];
  assert.ok(record, `expected persisted Draw book for ${jobId}`);
  const billingHold = { reason: 'contract_and_funding_basis_pending' as const, at: now() };
  const holdTransfer = (book: Record<string, any>) => {
    book.transfer = {
      ...(book.transfer ?? {
        requestId: 'synthetic-hold-transfer',
        at: now(),
        actor: agent,
        estimateRevision: 1,
        historyDigest: '0'.repeat(64),
        sourceAcceptedOn: null,
      }),
      billingHold,
    };
  };
  holdTransfer(record.book);
  for (const snapshot of Object.values(record.snapshots ?? {})) holdTransfer(snapshot);
  writeFileSync(path, `${JSON.stringify(database)}\n`, 'utf8');
}

function seedCarriedHeldJob(directory: string) {
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, agent, now, today, true);
  const revision = ok<{ revision: number }>(call('estimate.import', cedarEstimateImport())).revision;
  for (const file of Object.values(files)) {
    ok(call('draws.keep_history_original', {
      jobId: cedarJobId,
      sha256: file.document.sha256,
      byteLength: file.document.byteLength,
      documentBase64: file.bytes.toString('base64'),
    }));
  }
  const history = cedarHistory();
  const reviewedDigest = ok<{ historyDigest: string }>(
    call('draws.check_history', { jobId: cedarJobId, expectedEstimateRevision: revision, history }),
  ).historyDigest;
  ok(call('draws.import_history', {
    jobId: cedarJobId,
    requestId: 'import-cedar-1',
    expectedEstimateRevision: revision,
    reviewedDigest,
    history,
  }));
  persistBillingHold(directory, cedarJobId);
  return { store, call };
}

async function startLoopback(t: TestContext, directory: string) {
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  const client = new Client({ name: 'held-draw-packet-guard-test', version: '0.0.0' });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    cwd: root,
    stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));
  return { store, api, client };
}

test('paper.draw refuses a held working draft across catalog, HTTP, CLI and MCP with no bytes or persisted mutation, while keeping draft reads and originals intact', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-held-draw-guard-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { store, call } = seedCarriedHeldJob(directory);

  const persisted = drawsStoreFor(store).read(cedarJobId);
  assert.ok(persisted);
  assert.equal(isBillingHeld(persisted.book), true);

  const { api, client } = await startLoopback(t, directory);
  const before = storeBytes(directory);
  const input = { jobId: cedarJobId, drawId: 'draw-4' };

  // 1. Direct shared operation refusal
  const direct = call('paper.draw', input);
  assert.equal(direct.ok, false);
  assert.equal(httpStatus(direct), 422);
  if (!direct.ok) {
    assert.equal(direct.error.code, 'carried_billing_held');
    assert.deepEqual(direct.error.details, input);
  }
  assert.equal('result' in direct, false);

  // 2. Real HTTP POST /api/operations/paper.draw refusal
  const httpRes = await fetch(`${api}/api/operations/paper.draw`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input, actor: agent }),
  });
  assert.equal(httpRes.status, 422);
  const httpBody = await httpRes.json() as OperationAnswer;
  assert.equal(httpBody.ok, false);
  if (!httpBody.ok) {
    assert.equal(httpBody.error.code, 'carried_billing_held');
    assert.deepEqual(httpBody.error.details, input);
  }
  assert.equal('result' in httpBody, false);

  // 3. Real CLI with --out: exit 1, refusal JSON, and NO output file written
  const outPath = join(directory, 'held-draft-should-not-exist.pdf');
  const cli = await runCliSubprocess(['paper.draw', '--api', api, '--jobId', cedarJobId, '--drawId', 'draw-4', '--out', outPath]);
  assert.equal(cli.code, 1);
  const cliBody = JSON.parse(cli.stdout) as OperationAnswer;
  assert.equal(cliBody.ok, false);
  if (!cliBody.ok) {
    assert.equal(cliBody.error.code, 'carried_billing_held');
    assert.deepEqual(cliBody.error.details, input);
  }
  assert.equal(existsSync(outPath), false, 'CLI --out must not create a file on refusal');

  // 4. Real MCP stdio tool call refusal
  const mcp = await client.callTool({ name: 'paper_draw', arguments: input });
  assert.equal(mcp.isError, true);
  const mcpBody = JSON.parse((mcp.content as Array<{ text: string }>)[0]!.text) as OperationAnswer;
  assert.equal(mcpBody.ok, false);
  if (!mcpBody.ok) {
    assert.equal(mcpBody.error.code, 'carried_billing_held');
    assert.deepEqual(mcpBody.error.details, input);
  }
  assert.equal('result' in mcpBody, false);

  // 5. No persisted mutation anywhere in the disposable store (no wording.json, no paper/, no draws.json change)
  assert.deepEqual(storeBytes(directory), before);

  // 6. Ordinary reads of the held book and held working draft stay intact (buildDraftPacketPreview does not throw)
  const bookRead = ok<{ data: { book: { transfer?: { billingHold?: unknown } } } }>(call('draws.get_book', { jobId: cedarJobId }));
  assert.deepEqual(bookRead.data.book.transfer?.billingHold, { reason: 'contract_and_funding_basis_pending', at: now() });
  const draftRead = ok<{ data: { draw: { drawId: string; status: string }; invoiceLines: unknown[] | null; totals: { grossCents: number } } }>(
    call('draws.get_draw', { jobId: cedarJobId, drawId: 'draw-4' }),
  );
  assert.equal(draftRead.data.draw.drawId, 'draw-4');
  assert.equal(draftRead.data.draw.status, 'draft');
  assert.ok(Array.isArray(draftRead.data.invoiceLines));
  assert.ok(draftRead.data.totals.grossCents > 0);

  // 7. Source-original retrieval and carried issued draw behavior stay intact
  const original = ok<{ data: { fileName: string; sha256: string; bytesBase64: string } }>(
    call('draws.read_history_original', { jobId: cedarJobId, drawId: 'draw-1' }),
  );
  assert.equal(original.data.fileName, files.d1!.document.fileName);
  assert.equal(original.data.sha256, files.d1!.document.sha256);
  assert.deepEqual(Buffer.from(original.data.bytesBase64, 'base64'), files.d1!.bytes);

  const earlierOriginal = ok<{ data: { sha256: string; bytesBase64: string } }>(
    call('draws.read_history_original', { jobId: cedarJobId, drawId: 'draw-3', sha256: files['d3-v2']!.document.sha256 }),
  );
  assert.equal(earlierOriginal.data.sha256, files['d3-v2']!.document.sha256);
  assert.deepEqual(Buffer.from(earlierOriginal.data.bytesBase64, 'base64'), files['d3-v2']!.bytes);

  const carriedIssuedPaper = call('paper.draw', { jobId: cedarJobId, drawId: 'draw-1' });
  assert.equal(carriedIssuedPaper.ok, false);
  assert.equal(httpStatus(carriedIssuedPaper), 404);
  if (!carriedIssuedPaper.ok) assert.equal(carriedIssuedPaper.error.code, 'paper_not_kept');
});

test('paper.draw preserves unheld working draft generation and issued/frozen/void PDF retrieval', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-unheld-draw-paper-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, agent, now, today, true);
  const { progress } = workedDrawPaper();
  const jobId = progress.jobId;
  ok(call('job.create', { jobId, customerName: 'Synthetic Unheld Customer', siteLabel: '1 Training Lane' }));
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'settings-1', business: sampleBusiness }));
  ok(call('billing.create_customer', { requestId: 'customer-1', customerId: 'bill-to-sample', name: 'Synthetic Bill To' }));
  ok(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'wording-1',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic',
      sample: false,
      papers: {
        'draw.authorization': { body: authorization.body },
        'waiver.conditional_progress': {
          title: 'Training progress release',
          citation: 'Training citation',
          body: 'A practice entry for {customer} at {jobSite}.\nThe practice amount is {amount} through {throughDate}.',
          note: 'Training reference note.',
        },
      },
    },
  }));
  drawsStoreFor(store).create(
    jobId,
    { requestId: 'seed-unheld', contentHash: 'seed-unheld', meta: { actor: agent, operation: 'seed', at: now() } },
    () => ({ book: progress, data: null }),
  );
  assert.equal(isBillingHeld(drawsStoreFor(store).read(jobId)!.book), false);

  const { api, client } = await startLoopback(t, directory);
  const draftInput = { jobId, drawId: 'second' };

  // Unheld working draft succeeds over HTTP, CLI --out, and MCP
  const httpRes = await fetch(`${api}/api/operations/paper.draw`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: draftInput, actor: agent }),
  });
  assert.equal(httpRes.status, 200);
  const workingFile = ok<PaperFile>(await httpRes.json() as OperationAnswer);
  assert.equal(workingFile.mediaType, 'application/pdf');
  assert.equal(Buffer.from(workingFile.bytesBase64, 'base64').subarray(0, 5).toString('ascii'), '%PDF-');

  const outPath = join(directory, 'unheld-draft.pdf');
  const cli = await runCliSubprocess(['paper.draw', '--api', api, '--jobId', jobId, '--drawId', 'second', '--out', outPath]);
  assert.equal(cli.code, 0);
  assert.equal(ok<PaperFile>(JSON.parse(cli.stdout)).sha256, workingFile.sha256);
  assert.equal(sha256(readFileSync(outPath)), workingFile.sha256);

  const mcp = await client.callTool({ name: 'paper_draw', arguments: draftInput });
  assert.equal(mcp.isError, false);
  assert.equal(ok<PaperFile>(mcp.structuredContent as OperationAnswer).sha256, workingFile.sha256);

  // Issue Draw 2 so a kept frozen Draw packet PDF exists, plus create a later draft 'third'
  const { invoice } = ok<{ invoice: { invoiceId: string } }>(call('draws.issue_draw', {
    jobId,
    drawId: 'second',
    baseRevision: 1,
    requestId: 'issue-second',
    issueDate: today(),
    billToCustomerId: 'bill-to-sample',
  }));
  const keptFrozen = ok<DrawPaperFile>(call('paper.draw', { jobId, drawId: 'second', preview: true }));
  assert.ok(keptFrozen.preview);
  ok(call('draws.create_draft', { jobId, baseRevision: 2, requestId: 'create-third', drawId: 'third' }));

  // Even on a persisted book marked billingHold, the frozen issued PDF remains retrievable while the working draft is refused
  persistBillingHold(directory, jobId);
  const frozenUnderHold = ok<DrawPaperFile>(call('paper.draw', { jobId, drawId: 'second', preview: true }));
  assert.equal(frozenUnderHold.sha256, keptFrozen.sha256);
  const frozenByInvoice = ok<PaperFile>(call('paper.draw', { jobId, drawId: 'second', invoiceId: invoice.invoiceId }));
  assert.equal(frozenByInvoice.sha256, keptFrozen.sha256);

  const heldDraft = call('paper.draw', { jobId, drawId: 'third' });
  assert.equal(heldDraft.ok, false);
  assert.equal(httpStatus(heldDraft), 422);
  if (!heldDraft.ok) assert.equal(heldDraft.error.code, 'carried_billing_held');
});
