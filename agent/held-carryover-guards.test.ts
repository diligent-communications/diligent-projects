// Held carryover guards across HTTP, CLI, and MCP:
// 1. A real held Draw history carried by `draws.import_history` (synthetic Pine job) refuses active contract signing
//    (including sign-and-attach), contract copy attach, contract PDF keeping, unkept contract PDF preview/export,
//    draft Draw packet PDF export, Draw issue, Draw invoice recovery, standalone job invoice issue, Contingency funding,
//    fixed-price finish/reopen & customer-draw balance movements, owner-item quote/adjust, and estimate re-acceptance
//    with `carried_billing_held` (HTTP 422, CLI exit 1, MCP isError) before writing any record, file, or bytes.
// 2. A real held history imported with `draft: null` persists `transfer.carriedDraftId: null` and supports creating,
//    editing, restarting, replaying receipts, and deleting new scratch drafts across HTTP, CLI, and MCP (catching the
//    no-ID regression), alongside an ordinary unheld control.
// 3. Historic Estimate reads, verified historic kept contracts, carried source originals, and ordinary unheld signing
//    and billing stay intact. Synthetic fixtures only.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { cedarEstimateImport, cedarHistory, cedarJobId, files, pineEstimateImport, pineHeldHistory, pineJobId } from '../checks/history-transfer-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import { catchUpDrawInvoices } from '../server/draw-invoices.ts';
import { billingStoreFor } from '../server/billing-store.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../server/operations.ts';
import { isBillingHeld, type Actor } from '../src/draws/model.ts';

useSyntheticNoticeForm({ before, after });

const root = fileURLToPath(new URL('..', import.meta.url));
const agent: Actor = { kind: 'agent', label: 'Synthetic held-carryover guard test' };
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

function seedPineAndCedar(directory: string) {
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, agent, now, today, true);
  ok(call('billing.update_settings', {
    baseRevision: 1,
    requestId: 'settings-1',
    business: sampleBusiness,
  }));

  // Seed Pine (held by carried basis) through the real draws.import_history path.
  const pineRev = ok<{ revision: number }>(call('estimate.import', pineEstimateImport())).revision;
  ok(call('draws.keep_history_original', {
    jobId: pineJobId,
    sha256: files.d2!.document.sha256,
    byteLength: files.d2!.document.byteLength,
    documentBase64: files.d2!.bytes.toString('base64'),
  }));
  const pineHistory = pineHeldHistory();
  // Positive unused closed-line variant: carried closed p6 has 17000 unused and open p8 has 15000 unused.
  pineHistory.draws[1].entries = pineHistory.draws[1].entries.map((entry: Record<string, any>) => entry.lineId === 'p6' ? { ...entry, currentCents: 80000 } : entry);
  pineHistory.draws[1].customerChargeCents -= 20000;
  pineHistory.draws[2].entries = pineHistory.draws[2].entries.map((entry: Record<string, any>) => entry.lineId === 'p8' ? { ...entry, currentCents: 80000 } : entry);
  pineHistory.draws[2].customerChargeCents -= 20000;
  const pineDigest = ok<{ historyDigest: string }>(
    call('draws.check_history', { jobId: pineJobId, expectedEstimateRevision: pineRev, history: pineHistory }),
  ).historyDigest;
  ok(call('draws.import_history', {
    jobId: pineJobId,
    requestId: 'import-pine-1',
    expectedEstimateRevision: pineRev,
    reviewedDigest: pineDigest,
    history: pineHistory,
  }));

  // Seed Cedar (complete, unheld) alongside Pine.
  const cedarRev = ok<{ revision: number }>(call('estimate.import', cedarEstimateImport())).revision;
  for (const file of Object.values(files)) {
    ok(call('draws.keep_history_original', {
      jobId: cedarJobId,
      sha256: file.document.sha256,
      byteLength: file.document.byteLength,
      documentBase64: file.bytes.toString('base64'),
    }));
  }
  const cedarHist = cedarHistory();
  const cedarDigest = ok<{ historyDigest: string }>(
    call('draws.check_history', { jobId: cedarJobId, expectedEstimateRevision: cedarRev, history: cedarHist }),
  ).historyDigest;
  ok(call('draws.import_history', {
    jobId: cedarJobId,
    requestId: 'import-cedar-1',
    expectedEstimateRevision: cedarRev,
    reviewedDigest: cedarDigest,
    history: cedarHist,
  }));

  // Draft standalone invoice for Pine to prove standalone billing refusal over HTTP/CLI/MCP too.
  ok(call('billing.create_customer', { requestId: 'cust-1', customerId: 'cust-1', name: 'Synthetic Customer', billingAddress: '100 Main St' }));
  ok(call('billing.create_invoice', { requestId: 'inv-draft-pine', invoiceId: 'inv-pine-1', customerId: 'cust-1', jobId: pineJobId }));
  ok(call('billing.put_invoice_line', { requestId: 'inv-line-pine', invoiceId: 'inv-pine-1', baseRevision: 1, line: { lineId: 'ln-1', description: 'Synthetic charge', amountCents: 10000 } }));
  ok(call('billing.update_invoice', { requestId: 'inv-rate-pine', invoiceId: 'inv-pine-1', baseRevision: 2, changes: { taxRateBps: 825 } }));

  return { store, call };
}

async function startLoopback(t: TestContext, directory: string) {
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  const client = new Client({ name: 'held-carryover-guards-test', version: '0.0.0' });
  server.listen(0, '127.0.0.1');
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(close);
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const api = `http://127.0.0.1:${port}`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api, '--actor-label', 'Synthetic MCP guard'],
    cwd: root,
    stderr: 'pipe',
  });
  await client.connect(transport);
  return { api, client, store, close };
}

async function postOp(api: string, name: string, input: Record<string, unknown>) {
  const response = await fetch(`${api}/api/operations/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input, actor: { kind: 'agent', label: 'Synthetic HTTP guard' } }),
  });
  return { status: response.status, body: (await response.json()) as OperationAnswer };
}

test('HTTP, CLI, and MCP refuse held signing, keep_paper, paper, issue, recovery, funding, balance movements, owner-item adjustment and re-accept with zero side effects', async (t) => {
  // The loopback server issues at the next UTC midnight after the fixture's fixed issue date.
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T00:00:00.000Z') });
  const directory = mkdtempSync(join(tmpdir(), 'projects-held-guards-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  seedPineAndCedar(directory);
  const { api, client, store } = await startLoopback(t, directory);

  const pineBook = drawsStoreFor(store).read(pineJobId)!;
  assert.equal(isBillingHeld(pineBook.book), true);
  assert.equal(pineBook.book.transfer?.carriedDraftId, 'pine-draw-4');
  const rev = pineBook.revision;
  const fakeCopyBytes = Buffer.from('%PDF-1.4\n% Synthetic attempted signed contract\n%%EOF\n');
  const fakeCopyBase64 = fakeCopyBytes.toString('base64');
  const before = storeBytes(directory);

  // 1. HTTP checks: every guarded operation returns HTTP 422 carried_billing_held.
  const httpCases: [string, Record<string, unknown>][] = [
    ['contract.record_signed', { jobId: pineJobId, baseRevision: rev, requestId: 'http-sign-1', signedBy: 'Synthetic Signer', signedOn: '2026-12-01' }],
    ['contract.record_signed', {
      jobId: pineJobId, baseRevision: rev, requestId: 'http-sign-attach-1', signedBy: 'Synthetic Signer', signedOn: '2026-12-01',
      document: { fileName: 'signed.pdf', mediaType: 'application/pdf' }, documentBase64: fakeCopyBase64,
    }],
    ['contract.attach_signed_copy', {
      jobId: pineJobId, baseRevision: rev, requestId: 'http-attach-1',
      document: { fileName: 'signed.pdf', mediaType: 'application/pdf' }, documentBase64: fakeCopyBase64,
    }],
    ['contract.keep_paper', { jobId: pineJobId, baseRevision: rev, requestId: 'http-keep-1', estimateRevision: 1, packetDigest: 'a'.repeat(64) }],
    ['paper.contract', { jobId: pineJobId }],
    ['paper.contract', { jobId: pineJobId, preview: true }],
    ['paper.draw', { jobId: pineJobId, drawId: 'pine-draw-4' }],
    ['draws.issue_draw', { jobId: pineJobId, baseRevision: rev, requestId: 'http-issue-1', drawId: 'pine-draw-4', issueDate: today() }],
    ['draws.finish_invoice', { jobId: pineJobId, drawId: 'pine-draw-3', invoiceId: 'inv-synthetic-missing' }],
    ['billing.issue_invoice', { invoiceId: 'inv-pine-1', baseRevision: 3, requestId: 'http-inv-1', issueDate: today() }],
    ['draws.fund_contingency', { jobId: pineJobId, baseRevision: rev, requestId: 'http-fund-1', fundedCents: 40000 }],
    ['draws.line_finish_quote', { jobId: pineJobId, drawId: 'pine-draw-4', lineId: 'p6' }],
    ['draws.reopen_line', { jobId: pineJobId, baseRevision: rev, requestId: 'http-reopen-p6', drawId: 'pine-draw-4', lineId: 'p6', confirmedRevision: rev, confirmedCents: 0 }],
    ['draws.finish_line', { jobId: pineJobId, baseRevision: rev, requestId: 'http-finish-p6', drawId: 'pine-draw-4', lineId: 'p6', confirmedRevision: rev, confirmedCents: 17000 }],
    ['draws.finish_line', { jobId: pineJobId, baseRevision: rev, requestId: 'http-finish-p8', drawId: 'pine-draw-4', lineId: 'p8', confirmedRevision: rev, confirmedCents: 15000 }],
    ['draws.mark_line_done', { jobId: pineJobId, baseRevision: rev, requestId: 'http-mark-p6-false', lineId: 'p6', done: false }],
    ['draws.set_line_amount', { jobId: pineJobId, baseRevision: rev, requestId: 'http-amt-p6-after-mark', drawId: 'pine-draw-4', lineId: 'p6', currentCents: 0 }],
    ['draws.mark_line_done', { jobId: pineJobId, baseRevision: rev, requestId: 'http-mark-p6-true', lineId: 'p6', done: true }],
    ['draws.record_customer_draw', { jobId: pineJobId, baseRevision: rev, requestId: 'http-cd-p8', customerDrawId: 'cd-http-1', sourceLineId: 'p8', amountCents: 5000, description: 'Synthetic held HTTP draw', date: today(), confirmedRevision: rev, confirmedAvailableCents: 15000 }],
    ['draws.reverse_customer_draw', { jobId: pineJobId, baseRevision: rev, requestId: 'http-cd-rev', customerDrawId: 'cd-http-1', confirmedRevision: rev, confirmedCents: 5000 }],
    ['draws.owner_item_quote', { jobId: pineJobId, lineId: 'p8', action: 'mark' }],
    ['draws.adjust_owner_item', { jobId: pineJobId, baseRevision: rev, requestId: 'http-owner-1', lineId: 'p8', action: 'mark', estimateRevision: 1, packetDigest: 'a'.repeat(64), signedCents: 839000, deltaCents: -100000 }],
    ['draws.remove_draft', { jobId: pineJobId, baseRevision: rev, requestId: 'http-rm-draft', drawId: 'pine-draw-4' }],
    ['estimate.accept', { jobId: pineJobId, requestId: 'http-accept-1', contingencyCents: 40000 }],
  ];
  for (const [op, input] of httpCases) {
    const res = await postOp(api, op, input);
    assert.equal(res.status, 422, `${op} HTTP status must be 422`);
    assert.equal(res.body.ok, false, `${op} must be refused`);
    if (!res.body.ok) assert.equal(res.body.error.code, 'carried_billing_held', `${op} refusal code`);
  }

  // 2. CLI checks across residual held boundaries (including owner-item quote/adjust).
  const outDir = mkdtempSync(join(tmpdir(), 'projects-held-cli-out-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const contractOut = join(outDir, 'held-contract.pdf');
  const drawOut = join(outDir, 'held-draw.pdf');
  const cliSignInput = JSON.stringify({
    jobId: pineJobId, baseRevision: rev, requestId: 'cli-sign-attach-1', signedBy: 'Synthetic Signer', signedOn: '2026-12-01',
    document: { fileName: 'signed.pdf', mediaType: 'application/pdf' }, documentBase64: fakeCopyBase64,
  });
  const cliCases: [string, string[]][] = [
    ['contract.record_signed', ['contract.record_signed', '--api', api, '--input', cliSignInput]],
    ['contract.keep_paper', ['contract.keep_paper', '--api', api, '--jobId', pineJobId, '--baseRevision', String(rev), '--requestId', 'cli-keep-1', '--estimateRevision', '1', '--packetDigest', 'a'.repeat(64)]],
    ['paper.contract', ['paper.contract', '--api', api, '--jobId', pineJobId, '--out', contractOut]],
    ['paper.draw', ['paper.draw', '--api', api, '--jobId', pineJobId, '--drawId', 'pine-draw-4', '--out', drawOut]],
    ['draws.issue_draw', ['draws.issue_draw', '--api', api, '--jobId', pineJobId, '--baseRevision', String(rev), '--requestId', 'cli-issue-1', '--drawId', 'pine-draw-4', '--issueDate', today()]],
    ['draws.line_finish_quote', ['draws.line_finish_quote', '--api', api, '--jobId', pineJobId, '--drawId', 'pine-draw-4', '--lineId', 'p6']],
    ['draws.reopen_line', ['draws.reopen_line', '--api', api, '--jobId', pineJobId, '--baseRevision', String(rev), '--requestId', 'cli-reopen-p6', '--drawId', 'pine-draw-4', '--lineId', 'p6', '--confirmedRevision', String(rev), '--confirmedCents', '0']],
    ['draws.finish_line', ['draws.finish_line', '--api', api, '--jobId', pineJobId, '--baseRevision', String(rev), '--requestId', 'cli-finish-p6', '--drawId', 'pine-draw-4', '--lineId', 'p6', '--confirmedRevision', String(rev), '--confirmedCents', '17000']],
    ['draws.mark_line_done', ['draws.mark_line_done', '--api', api, '--jobId', pineJobId, '--baseRevision', String(rev), '--requestId', 'cli-mark-p6', '--lineId', 'p6', '--done', 'false']],
    ['draws.set_line_amount', ['draws.set_line_amount', '--api', api, '--jobId', pineJobId, '--baseRevision', String(rev), '--requestId', 'cli-amt-p6-after-mark', '--drawId', 'pine-draw-4', '--lineId', 'p6', '--currentCents', '0']],
    ['draws.record_customer_draw', ['draws.record_customer_draw', '--api', api, '--jobId', pineJobId, '--baseRevision', String(rev), '--requestId', 'cli-cd-p8', '--customerDrawId', 'cd-cli-1', '--sourceLineId', 'p8', '--amountCents', '5000', '--description', 'Synthetic held CLI draw', '--date', today(), '--confirmedRevision', String(rev), '--confirmedAvailableCents', '15000']],
    ['draws.reverse_customer_draw', ['draws.reverse_customer_draw', '--api', api, '--jobId', pineJobId, '--baseRevision', String(rev), '--requestId', 'cli-cd-rev', '--customerDrawId', 'cd-cli-1', '--confirmedRevision', String(rev), '--confirmedCents', '5000']],
    ['draws.owner_item_quote', ['draws.owner_item_quote', '--api', api, '--jobId', pineJobId, '--lineId', 'p8', '--action', 'mark']],
    ['draws.adjust_owner_item', ['draws.adjust_owner_item', '--api', api, '--jobId', pineJobId, '--baseRevision', String(rev), '--requestId', 'cli-owner-1', '--lineId', 'p8', '--action', 'mark', '--estimateRevision', '1', '--packetDigest', 'a'.repeat(64), '--signedCents', '839000', '--deltaCents', '-100000']],
    ['billing.issue_invoice', ['billing.issue_invoice', '--api', api, '--invoiceId', 'inv-pine-1', '--baseRevision', '3', '--requestId', 'cli-inv-1', '--issueDate', today()]],
  ];
  for (const [label, args] of cliCases) {
    const cli = await runCliSubprocess(args);
    assert.equal(cli.code, 1, `CLI ${label} must exit 1`);
    const parsed = JSON.parse(cli.stdout) as OperationAnswer;
    assert.equal(parsed.ok, false, `CLI ${label} must fail`);
    if (!parsed.ok) assert.equal(parsed.error.code, 'carried_billing_held', `CLI ${label} code`);
  }
  assert.equal(existsSync(contractOut), false, 'CLI paper.contract --out must write no file');
  assert.equal(existsSync(drawOut), false, 'CLI paper.draw --out must write no file');

  // 3. MCP checks across residual held boundaries (including owner-item quote/adjust).
  const mcpCases: [string, Record<string, unknown>][] = [
    ['contract_record_signed', {
      jobId: pineJobId, baseRevision: rev, requestId: 'mcp-sign-attach-1', signedBy: 'Synthetic Signer', signedOn: '2026-12-01',
      document: { fileName: 'signed.pdf', mediaType: 'application/pdf' }, documentBase64: fakeCopyBase64,
    }],
    ['contract_keep_paper', { jobId: pineJobId, baseRevision: rev, requestId: 'mcp-keep-1', estimateRevision: 1, packetDigest: 'a'.repeat(64) }],
    ['paper_contract', { jobId: pineJobId, preview: true }],
    ['paper_draw', { jobId: pineJobId, drawId: 'pine-draw-4' }],
    ['draws_issue_draw', { jobId: pineJobId, baseRevision: rev, requestId: 'mcp-issue-1', drawId: 'pine-draw-4', issueDate: today() }],
    ['draws_line_finish_quote', { jobId: pineJobId, drawId: 'pine-draw-4', lineId: 'p6' }],
    ['draws_reopen_line', { jobId: pineJobId, baseRevision: rev, requestId: 'mcp-reopen-p6', drawId: 'pine-draw-4', lineId: 'p6', confirmedRevision: rev, confirmedCents: 0 }],
    ['draws_finish_line', { jobId: pineJobId, baseRevision: rev, requestId: 'mcp-finish-p6', drawId: 'pine-draw-4', lineId: 'p6', confirmedRevision: rev, confirmedCents: 17000 }],
    ['draws_mark_line_done', { jobId: pineJobId, baseRevision: rev, requestId: 'mcp-mark-p6', lineId: 'p6', done: false }],
    ['draws_set_line_amount', { jobId: pineJobId, baseRevision: rev, requestId: 'mcp-amt-p6-after-mark', drawId: 'pine-draw-4', lineId: 'p6', currentCents: 0 }],
    ['draws_record_customer_draw', { jobId: pineJobId, baseRevision: rev, requestId: 'mcp-cd-p8', customerDrawId: 'cd-mcp-1', sourceLineId: 'p8', amountCents: 5000, description: 'Synthetic held MCP draw', date: today(), confirmedRevision: rev, confirmedAvailableCents: 15000 }],
    ['draws_reverse_customer_draw', { jobId: pineJobId, baseRevision: rev, requestId: 'mcp-cd-rev', customerDrawId: 'cd-mcp-1', confirmedRevision: rev, confirmedCents: 5000 }],
    ['draws_owner_item_quote', { jobId: pineJobId, lineId: 'p8', action: 'mark' }],
    ['draws_adjust_owner_item', { jobId: pineJobId, baseRevision: rev, requestId: 'mcp-owner-1', lineId: 'p8', action: 'mark', estimateRevision: 1, packetDigest: 'a'.repeat(64), signedCents: 839000, deltaCents: -100000 }],
    ['billing_issue_invoice', { invoiceId: 'inv-pine-1', baseRevision: 3, requestId: 'mcp-inv-1', issueDate: today() }],
  ];
  for (const [tool, args] of mcpCases) {
    const mcp = await client.callTool({ name: tool, arguments: args });
    assert.equal(mcp.isError, true, `MCP ${tool} must set isError`);
    const text = (mcp.content as { type: string; text: string }[])[0]!.text;
    const parsed = JSON.parse(text) as OperationAnswer;
    assert.equal(parsed.ok, false, `MCP ${tool} must fail`);
    if (!parsed.ok) assert.equal(parsed.error.code, 'carried_billing_held', `MCP ${tool} code`);
  }

  // Zero store mutations, zero stray files, zero bill-documents bytes written across ALL HTTP + CLI + MCP refusals.
  assert.deepEqual(storeBytes(directory), before, 'every held refusal across HTTP, CLI and MCP writes zero files or bytes');

  // 4. Historic Estimate reads, contract/lock/preview readbacks, and carried source originals stay intact.
  const contractRead = await postOp(api, 'contract.read', { jobId: pineJobId });
  assert.equal(contractRead.status, 200);
  assert.equal(contractRead.body.ok, true);
  if (contractRead.body.ok) {
    const data = (contractRead.body.result as { data: Record<string, unknown> }).data;
    assert.equal(data.status, 'not_signed');
    assert.equal(data.billingHeld, true);
    assert.deepEqual(data.signings, []);
  }
  const origRead = await postOp(api, 'draws.read_history_original', { jobId: pineJobId, drawId: 'pine-draw-2' });
  assert.equal(origRead.status, 200);
  assert.equal(origRead.body.ok, true);
  if (origRead.body.ok) {
    const b64 = (origRead.body.result as { data: { bytesBase64: string } }).data.bytesBase64;
    assert.equal(sha256(Buffer.from(b64, 'base64')), files.d2!.document.sha256);
  }

  // 5. Ordinary unheld Cedar job still signs with copy, performs line finish/reopen and customer-draw post/reverse, exports draft packet PDF, and issues Draw 4.
  let cedarRev = drawsStoreFor(store).read(cedarJobId)!.revision;
  const cedarSign = await postOp(api, 'contract.record_signed', {
    jobId: cedarJobId, baseRevision: cedarRev, requestId: 'cedar-sign-1',
    signedBy: 'Synthetic Cedar Customer', signedOn: '2026-12-01',
    document: { fileName: 'cedar-signed.pdf', mediaType: 'application/pdf' }, documentBase64: fakeCopyBase64,
  });
  assert.equal(cedarSign.status, 200);
  assert.equal(cedarSign.body.ok, true);
  cedarRev = drawsStoreFor(store).read(cedarJobId)!.revision;
  assert.equal((await postOp(api, 'draws.set_line_amount', { jobId: cedarJobId, baseRevision: cedarRev, requestId: 'cedar-lower-roof', drawId: 'draw-4', lineId: 'roof', currentCents: 100000 })).status, 200);
  cedarRev = drawsStoreFor(store).read(cedarJobId)!.revision;
  assert.equal((await postOp(api, 'draws.finish_line', { jobId: cedarJobId, baseRevision: cedarRev, requestId: 'cedar-finish-roof', drawId: 'draw-4', lineId: 'roof', confirmedRevision: cedarRev, confirmedCents: 49499 })).status, 200);
  cedarRev = drawsStoreFor(store).read(cedarJobId)!.revision;
  assert.equal((await postOp(api, 'draws.reopen_line', { jobId: cedarJobId, baseRevision: cedarRev, requestId: 'cedar-reopen-roof', drawId: 'draw-4', lineId: 'roof', confirmedRevision: cedarRev, confirmedCents: 49499 })).status, 200);
  cedarRev = drawsStoreFor(store).read(cedarJobId)!.revision;
  assert.equal((await postOp(api, 'draws.record_customer_draw', { jobId: cedarJobId, baseRevision: cedarRev, requestId: 'cedar-cd-1', customerDrawId: 'cd-cedar-http', sourceLineId: 'roof', amountCents: 5000, description: 'Synthetic Cedar draw', date: today(), confirmedRevision: cedarRev, confirmedAvailableCents: 49499 })).status, 200);
  cedarRev = drawsStoreFor(store).read(cedarJobId)!.revision;
  assert.equal((await postOp(api, 'draws.reverse_customer_draw', { jobId: cedarJobId, baseRevision: cedarRev, requestId: 'cedar-cd-rev', customerDrawId: 'cd-cedar-http', confirmedRevision: cedarRev, confirmedCents: 5000 })).status, 200);
  cedarRev = drawsStoreFor(store).read(cedarJobId)!.revision;
  const cedarDraftPdf = await postOp(api, 'paper.draw', { jobId: cedarJobId, drawId: 'draw-4' });
  assert.equal(cedarDraftPdf.status, 200);
  assert.equal(cedarDraftPdf.body.ok, true);
  const cedarIssue = await postOp(api, 'draws.issue_draw', {
    jobId: cedarJobId, baseRevision: cedarRev, requestId: 'cedar-issue-1', drawId: 'draw-4', issueDate: today(),
  });
  assert.equal(cedarIssue.status, 200);
  assert.equal(cedarIssue.body.ok, true);
});

test('held history with no carried draft supports end-to-end scratch create/edit/restart/receipt/delete across HTTP, CLI, and MCP with ordinary unheld control', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-held-nodraft-e2e-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  // Seed Pine held history with `draft: null` and 20000 open room on `p8`, plus ordinary Cedar with `draft: null`.
  const seedStore = createJobStore(directory);
  const seedCall = (name: string, input: Record<string, unknown>) => runOperation(seedStore, name, input, agent, now, today, true);
  const pineRev = ok<{ revision: number }>(seedCall('estimate.import', pineEstimateImport())).revision;
  ok(seedCall('draws.keep_history_original', {
    jobId: pineJobId,
    sha256: files.d2!.document.sha256,
    byteLength: files.d2!.document.byteLength,
    documentBase64: files.d2!.bytes.toString('base64'),
  }));
  const pineNoDraft = pineHeldHistory();
  pineNoDraft.draft = null;
  pineNoDraft.draws[2].entries = pineNoDraft.draws[2].entries.map((entry: Record<string, any>) => entry.lineId === 'p8' ? { ...entry, currentCents: 80000 } : entry);
  pineNoDraft.draws[2].customerChargeCents -= 20000;
  const pineDigest = ok<{ historyDigest: string }>(
    seedCall('draws.check_history', { jobId: pineJobId, expectedEstimateRevision: pineRev, history: pineNoDraft }),
  ).historyDigest;
  ok(seedCall('draws.import_history', {
    jobId: pineJobId, requestId: 'import-pine-nodraft', expectedEstimateRevision: pineRev, reviewedDigest: pineDigest, history: pineNoDraft,
  }));

  const cedarRev = ok<{ revision: number }>(seedCall('estimate.import', cedarEstimateImport())).revision;
  for (const file of Object.values(files)) {
    ok(seedCall('draws.keep_history_original', {
      jobId: cedarJobId, sha256: file.document.sha256, byteLength: file.document.byteLength, documentBase64: file.bytes.toString('base64'),
    }));
  }
  const cedarNoDraft = cedarHistory();
  cedarNoDraft.draft = null;
  const cedarDigest = ok<{ historyDigest: string }>(
    seedCall('draws.check_history', { jobId: cedarJobId, expectedEstimateRevision: cedarRev, history: cedarNoDraft }),
  ).historyDigest;
  ok(seedCall('draws.import_history', {
    jobId: cedarJobId, requestId: 'import-cedar-nodraft', expectedEstimateRevision: cedarRev, reviewedDigest: cedarDigest, history: cedarNoDraft,
  }));

  // Phase 1: HTTP + CLI + MCP create & edit scratch drafts on the held no-draft book.
  const firstRun = await startLoopback(t, directory);
  const initialRead = await postOp(firstRun.api, 'draws.get_book', { jobId: pineJobId });
  assert.equal(initialRead.status, 200);
  assert.equal((ok(initialRead.body).data.book.transfer as { carriedDraftId: string | null }).carriedDraftId, null);

  // HTTP create + edit + receipt replay
  const httpCreate = await postOp(firstRun.api, 'draws.create_draft', { jobId: pineJobId, baseRevision: 1, requestId: 'http-scr-create', drawId: 'scratch-http' });
  assert.equal(httpCreate.status, 200);
  assert.equal(ok(httpCreate.body).revision, 2);
  const httpReplay = await postOp(firstRun.api, 'draws.create_draft', { jobId: pineJobId, baseRevision: 1, requestId: 'http-scr-create', drawId: 'scratch-http' });
  assert.equal(httpReplay.status, 200);
  assert.equal(ok(httpReplay.body).replayed, true);
  const httpEdit = await postOp(firstRun.api, 'draws.set_line_amount', { jobId: pineJobId, baseRevision: 2, requestId: 'http-scr-amt', drawId: 'scratch-http', lineId: 'p8', currentCents: 4000 });
  assert.equal(httpEdit.status, 200);

  // CLI create + edit
  const cliCreate = await runCliSubprocess(['draws.create_draft', '--api', firstRun.api, '--jobId', pineJobId, '--baseRevision', '3', '--requestId', 'cli-scr-create', '--drawId', 'scratch-cli']);
  assert.equal(cliCreate.code, 0, cliCreate.stderr);
  assert.equal(ok(JSON.parse(cliCreate.stdout) as OperationAnswer).revision, 4);
  const cliEdit = await runCliSubprocess(['draws.set_line_amount', '--api', firstRun.api, '--jobId', pineJobId, '--baseRevision', '4', '--requestId', 'cli-scr-amt', '--drawId', 'scratch-cli', '--lineId', 'p8', '--currentCents', '3000']);
  assert.equal(cliEdit.code, 0, cliEdit.stderr);

  // MCP create + edit
  const mcpCreate = await firstRun.client.callTool({ name: 'draws_create_draft', arguments: { jobId: pineJobId, baseRevision: 5, requestId: 'mcp-scr-create', drawId: 'scratch-mcp' } });
  assert.notEqual(mcpCreate.isError, true);
  const mcpEdit = await firstRun.client.callTool({ name: 'draws_set_line_amount', arguments: { jobId: pineJobId, baseRevision: 6, requestId: 'mcp-scr-amt', drawId: 'scratch-mcp', lineId: 'p8', currentCents: 2000 } });
  assert.notEqual(mcpEdit.isError, true);

  // Real server + MCP restart against the same persisted data directory.
  await firstRun.close();
  const restarted = await startLoopback(t, directory);

  // Verify persisted carriedDraftId: null and all three scratch drafts survived restart.
  const afterRestart = await postOp(restarted.api, 'draws.get_book', { jobId: pineJobId });
  assert.equal(afterRestart.status, 200);
  const restartedBook = ok(afterRestart.body).data.book as { transfer: { carriedDraftId: string | null }; draws: Array<{ drawId: string; status: string }> };
  assert.equal(restartedBook.transfer.carriedDraftId, null);
  assert.deepEqual(restartedBook.draws.filter((d) => d.status === 'draft').map((d) => d.drawId), ['scratch-http', 'scratch-cli', 'scratch-mcp']);

  // Phase 2 (post-restart): delete across HTTP, CLI, and MCP (each would fail on the no-ID regression!) and verify receipts.
  const httpDel = await postOp(restarted.api, 'draws.remove_draft', { jobId: pineJobId, baseRevision: 7, requestId: 'http-scr-del', drawId: 'scratch-http' });
  assert.equal(httpDel.status, 200);
  assert.equal(ok(httpDel.body).revision, 8);
  const httpDelReplay = await postOp(restarted.api, 'draws.remove_draft', { jobId: pineJobId, baseRevision: 7, requestId: 'http-scr-del', drawId: 'scratch-http' });
  assert.equal(ok(httpDelReplay.body).replayed, true);

  const cliDel = await runCliSubprocess(['draws.remove_draft', '--api', restarted.api, '--jobId', pineJobId, '--baseRevision', '8', '--requestId', 'cli-scr-del', '--drawId', 'scratch-cli']);
  assert.equal(cliDel.code, 0, cliDel.stderr);
  assert.equal(ok(JSON.parse(cliDel.stdout) as OperationAnswer).revision, 9);

  const mcpDel = await restarted.client.callTool({ name: 'draws_remove_draft', arguments: { jobId: pineJobId, baseRevision: 9, requestId: 'mcp-scr-del', drawId: 'scratch-mcp' } });
  assert.notEqual(mcpDel.isError, true);
  assert.equal(ok(JSON.parse((mcpDel.content as Array<{ text: string }>)[0]!.text) as OperationAnswer).revision, 10);

  // Billing hold stays active after all scratch work is cleaned up.
  const finalRead = await postOp(restarted.api, 'draws.get_book', { jobId: pineJobId });
  const finalBook = ok(finalRead.body).data.book as { transfer: { billingHold?: unknown; carriedDraftId: string | null }; draws: Array<{ status: string }> };
  assert.ok(finalBook.transfer.billingHold);
  assert.equal(finalBook.transfer.carriedDraftId, null);
  assert.equal(finalBook.draws.filter((d) => d.status === 'draft').length, 0);

  // Ordinary unheld control (Cedar no-draft) creates, edits, and deletes cleanly on the restarted server too.
  assert.equal((await postOp(restarted.api, 'draws.create_draft', { jobId: cedarJobId, baseRevision: 1, requestId: 'cedar-scr-create', drawId: 'cedar-scratch' })).status, 200);
  assert.equal((await postOp(restarted.api, 'draws.set_line_amount', { jobId: cedarJobId, baseRevision: 2, requestId: 'cedar-scr-amt', drawId: 'cedar-scratch', lineId: 'roof', currentCents: 5000 })).status, 200);
  assert.equal((await postOp(restarted.api, 'draws.remove_draft', { jobId: cedarJobId, baseRevision: 3, requestId: 'cedar-scr-del', drawId: 'cedar-scratch' })).status, 200);
});

test('a persisted held book preserves reading a verified historic kept contract PDF and blocks catch-up invoice recovery', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-held-historic-contract-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, agent, now, today, true);

  // Set up complete wording and keep a verified contract PDF on an ordinary job before marking a billingHold.
  ok(call('billing.update_settings', {
    baseRevision: 1,
    requestId: 'settings-1',
    business: syntheticContractBusiness,
  }));
  ok(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'wording-1',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic',
      sample: false,
      papers: {
        'contract.terms': { body: syntheticContractWording.terms.body },
        'contract.defect_notice': {
          title: syntheticContractWording.defectNotice.title,
          citation: syntheticContractWording.defectNotice.citation,
          body: syntheticContractWording.defectNotice.body,
        },
        'contract.customer_notice': {
          title: syntheticContractWording.customerNotice.title,
          citation: syntheticContractWording.customerNotice.citation,
          body: syntheticContractWording.customerNotice.body,
          note: syntheticContractWording.customerNotice.note,
        },
      },
    },
  }));
  loadSyntheticNoticeForm(call);
  const jobId = 'historic-kept-held';
  ok(call('estimate.import', { ...cedarEstimateImport(), jobId }));
  ok(call('estimate.accept', { jobId, requestId: 'accept-1', pricing: 'fixed_price', contingencyCents: 0 }));
  const lock = ok<{ acceptedRevision: number; packet: { digest: string } }>(call('estimate.lock_status', { jobId }));
  const bookRev = ok<{ revision: number }>(call('draws.get_book', { jobId })).revision;
  const kept = ok<{ data: { paper: { sha256: string } } }>(call('contract.keep_paper', {
    jobId, baseRevision: bookRev, requestId: 'keep-1',
    estimateRevision: lock.acceptedRevision, packetDigest: lock.packet.digest,
  }));

  // Persist a billingHold and also a synthetic orphan issued-draw invoiceId to test recovery refusal.
  const drawsPath = join(directory, 'draws.json');
  const db = JSON.parse(readFileSync(drawsPath, 'utf8')) as { jobs: Record<string, { book: Record<string, any> }> };
  db.jobs[jobId]!.book.transfer = {
    requestId: 'synthetic-hold', at: now(), actor: agent, estimateRevision: lock.acceptedRevision,
    historyDigest: '0'.repeat(64), sourceAcceptedOn: null,
    billingHold: { reason: 'contract_and_funding_basis_pending', at: now() },
    carriedDraftId: null,
  };
  db.jobs[jobId]!.book.draws.push({
    drawId: 'orphan-draw-1', status: 'issued', entries: [], contingencyRows: [],
    issue: { chargeId: 'chg-1', drawNumber: 1, invoiceId: 'inv-orphan-held', issuedAt: now(), actor: agent, requestId: 'req-orphan', snapshot: {} },
  });
  writeFileSync(drawsPath, `${JSON.stringify(db)}\n`, 'utf8');

  const before = storeBytes(directory);
  // Verified historic kept contract PDF remains readable with exact SHA-256.
  const historicRead = ok<{ sha256: string; kept?: boolean }>(call('paper.contract', {
    jobId, revision: lock.acceptedRevision, packetDigest: lock.packet.digest, preview: true,
  }));
  assert.equal(historicRead.sha256, kept.data.paper.sha256);
  assert.equal(historicRead.kept, true);

  // Active signing on that held book is refused with carried_billing_held (HTTP 422).
  const signAttempt = call('contract.record_signed', {
    jobId, baseRevision: drawsStoreFor(store).read(jobId)!.revision, requestId: 'sign-held',
    signedBy: 'Synthetic Signer', signedOn: '2026-12-01',
  });
  assert.equal(signAttempt.ok, false);
  if (!signAttempt.ok) {
    assert.equal(signAttempt.error.code, 'carried_billing_held');
    assert.equal(httpStatus(signAttempt), 422);
  }

  // Recovery paths refuse to emit an invoice for the held book.
  const finishAttempt = call('draws.finish_invoice', { jobId, drawId: 'orphan-draw-1', invoiceId: 'inv-orphan-held' });
  assert.equal(finishAttempt.ok, false);
  if (!finishAttempt.ok) assert.equal(finishAttempt.error.code, 'carried_billing_held');
  const caughtUp = catchUpDrawInvoices(billingStoreFor(store), drawsStoreFor(store), now());
  assert.deepEqual(caughtUp.issued, []);
  assert.deepEqual(caughtUp.failed, [{ jobId, drawId: 'orphan-draw-1', invoiceId: 'inv-orphan-held', code: 'carried_billing_held' }]);
  assert.deepEqual(storeBytes(directory), before, 'historic read and recovery refusals write nothing');
});
