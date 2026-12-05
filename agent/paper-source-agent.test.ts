import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { authorization, workedDrawPaper } from '../checks/draw-paper-fixture.ts';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import { billingStoreFor } from '../server/billing-store.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import { createJobStore, type JobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { runOperation, type OperationAnswer } from '../server/operations.ts';
import type { PaperSource } from '../server/paper-operations.ts';
import { keptPaperPaths } from '../server/paper-store.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { after as noticeFormAfter, before as noticeFormBefore } from 'node:test';

useSyntheticNoticeForm({ before: noticeFormBefore, after: noticeFormAfter });

const execute = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const actor = { kind: 'agent', label: 'Synthetic paper source test' } as const;
type SourcedFile = PaperFile & { source?: PaperSource };

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as T;
}

/** Serve one store over the local API and an MCP stdio client, and read a paper through every ordinary route. */
async function transports(t: TestContext, store: JobStore, directory: string) {
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const client = new Client({ name: 'paper-source-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe', args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));
  let outputs = 0;
  /** The same file and source from the catalog, CLI without --out, CLI --out receipt and MCP. */
  return async (operation: string, input: Record<string, unknown>, expected: PaperSource) => {
    const direct = ok<SourcedFile>(runOperation(store, operation, input, actor));
    assert.deepEqual(direct.source, expected, `${operation} ${JSON.stringify(input)}`);
    assert.equal(sha(Buffer.from(direct.bytesBase64, 'base64')), direct.sha256);
    const flags = Object.entries(input).flatMap(([key, value]) => [`--${key}`, String(value)]);
    const cliArgs = ['--experimental-strip-types', 'agent/projects.ts', operation, '--api', api, ...flags];
    const cli = ok<SourcedFile>(JSON.parse((await execute(process.execPath, cliArgs, { cwd: root })).stdout));
    assert.deepEqual(cli, direct);
    const path = join(directory, `out-${outputs += 1}.pdf`);
    const receipt = ok<Omit<SourcedFile, 'bytesBase64'> & { path: string }>(
      JSON.parse((await execute(process.execPath, [...cliArgs, '--out', path], { cwd: root })).stdout),
    );
    assert.deepEqual(receipt.source, expected);
    assert.equal(receipt.sha256, direct.sha256);
    assert.equal(sha(await readFile(path)), direct.sha256);
    const mcp = await client.callTool({ name: operation.replace('.', '_'), arguments: input });
    assert.equal(mcp.isError, false);
    assert.deepEqual(ok<SourcedFile>(mcp.structuredContent as OperationAnswer), direct);
    return direct;
  };
}

function wordingPack() {
  const { terms, defectNotice, customerNotice } = syntheticContractWording;
  return {
    schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
    papers: {
      'contract.terms': { body: terms.body },
      'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
      'contract.customer_notice': {
        title: customerNotice.title, citation: customerNotice.citation, body: customerNotice.body, note: customerNotice.note,
      },
    },
  };
}

test('proposal and contract exports name their estimate source, revision, status and packet digest', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-paper-source-estimate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => '2041-06-10T15:00:00.000Z', () => '2041-06-10');
  const read = await transports(t, store, directory);
  const { name, address, phone, email, website, signerName, signerTitle, contractorRegistrationNumber,
    contractorRegistrationExpirationDate, contractorBondOrDepositCents } = syntheticContractBusiness;
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'biz', business: {
    name, address, phone, email, website, signerName, signerTitle, contractorRegistrationNumber,
    contractorRegistrationExpirationDate, contractorBondOrDepositCents,
  } }));
  ok(call('documents.load_wording', { baseRevision: 1, requestId: 'wording', pack: wordingPack() }));
  loadSyntheticNoticeForm(call);
  const jobId = 'SYN-SOURCE-EST';
  ok(call('job.create', { jobId, customerName: 'Synthetic Source Customer', siteLabel: '5 Synthetic Way' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 850 })).revision;
  const est = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [i, row] of est.rows.filter((r) => r.kind === 'line' && r.lineId).entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q-${i}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  const acceptedRevision = rev;

  // Working proposal: the saved estimate revision it was rendered from.
  await read('paper.estimate', { jobId }, { kind: 'estimate', status: 'working', jobId, revision: acceptedRevision });

  const accepted = ok<{ revision: number }>(call('estimate.accept', { jobId, requestId: 'accept', contingencyCents: 0 }));
  const digest = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;
  const frozen: PaperSource = { kind: 'estimate', status: 'frozen', jobId, revision: acceptedRevision, digest };
  const proposal = await read('paper.estimate', { jobId }, frozen);
  const keptProposal = drawsStoreFor(store).read(jobId)!.book.acceptedPackets![0]!.proposalPaper!.sha256;
  assert.equal(proposal.sha256, keptProposal);
  assert.equal(sha(await readFile(join(directory, keptPaperPaths(keptProposal).pdf))), keptProposal);
  await read('paper.estimate', { jobId, packetDigest: digest }, frozen);

  // Working contract preview of the current acceptance, then the kept contract.
  const draft = ok<SourcedFile>(call('paper.contract', { jobId, preview: true }));
  assert.deepEqual(draft.source, { ...frozen, status: 'working' });
  ok(call('contract.keep_paper', { jobId, baseRevision: accepted.revision, requestId: 'keep', estimateRevision: acceptedRevision, packetDigest: digest }));
  const contract = await read('paper.contract', { jobId }, frozen);
  const keptContract = drawsStoreFor(store).read(jobId)!.book.acceptedPackets![0]!.contractPaper!.sha256;
  assert.equal(contract.sha256, keptContract);

  // After unlock and a new saved revision, the default read is working at the new revision while the kept papers
  // still name the accepted revision, never the current one.
  const book = ok<{ revision: number }>(call('draws.get_book', { jobId }));
  ok(call('estimate.unlock', { jobId, baseRevision: book.revision, requestId: 'unlock', reason: 'Synthetic change' }));
  const changed = ok<{ revision: number }>(call('proposal.set_overview', { jobId, baseRevision: acceptedRevision, requestId: 'ov', overview: 'Changed scope.' })).revision;
  assert.notEqual(changed, acceptedRevision);
  await read('paper.estimate', { jobId }, { kind: 'estimate', status: 'working', jobId, revision: changed });
  assert.equal((await read('paper.estimate', { jobId, revision: acceptedRevision }, frozen)).sha256, keptProposal);
  assert.equal((await read('paper.contract', { jobId, revision: acceptedRevision }, frozen)).sha256, keptContract);
});

test('standalone invoice exports name the invoice, the revision that issued it and draft, issued or void status', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-paper-source-invoice-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, () => '2041-04-07T12:00:00.000Z');
  const read = await transports(t, store, directory);
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));
  ok(call('billing.create_customer', { requestId: 'customer', customerId: 'buyer', name: 'Synthetic Buyer', billingAddress: '1 Synthetic Road' }));
  const invoiceId = 'synthetic-sale';
  ok(call('billing.create_invoice', { invoiceId, requestId: 'draft', customerId: 'buyer' }));
  ok(call('billing.put_invoice_line', { invoiceId, baseRevision: 1, requestId: 'line', line: { lineId: 'a', description: 'Synthetic work', amountCents: 60_000 } }));
  ok(call('billing.update_invoice', { invoiceId, baseRevision: 2, requestId: 'rate', changes: { taxRateBps: 825 } }));
  await read('paper.invoice', { invoiceId }, { kind: 'invoice', status: 'working', invoiceId, revision: 3 });

  const issued = ok<{ revision: number }>(call('billing.issue_invoice', { invoiceId, baseRevision: 3, requestId: 'issue', issueDate: '2041-04-07' }));
  const stored = billingStoreFor(store).read().invoices[invoiceId]!;
  const faceDigest = stored.issue!.digest;
  const frozen: PaperSource = { kind: 'invoice', status: 'frozen', invoiceId, revision: issued.revision, digest: faceDigest };
  const issuedFile = await read('paper.invoice', { invoiceId }, frozen);
  assert.equal(issuedFile.sha256, stored.issue!.paper!.sha256);

  ok(call('billing.void_invoice', { invoiceId, baseRevision: issued.revision, requestId: 'void', reason: 'Synthetic correction' }));
  const voidedRecord = billingStoreFor(store).read().invoices[invoiceId]!;
  assert.ok(voidedRecord.revision > issued.revision, 'the void advanced the invoice record');
  const voided = await read('paper.invoice', { invoiceId }, { ...frozen, status: 'void' });
  assert.equal(voided.sha256, voidedRecord.void!.paper!.sha256);
  assert.notEqual(voided.sha256, issuedFile.sha256);
});

test('Draw packet exports name the Draw, the book revision that issued it and draft, frozen or void status', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-paper-source-draw-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const now = () => '2041-04-07T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, now);
  const read = await transports(t, store, directory);
  const { progress } = workedDrawPaper();
  const jobId = progress.jobId;
  const drawId = 'second';
  ok(call('job.create', { jobId, customerName: 'Synthetic Book Customer', siteLabel: '1 Training Lane' }));
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'profile', business: sampleBusiness }));
  ok(call('billing.create_customer', { requestId: 'bill-to', customerId: 'bill-to-sample', name: 'Synthetic Bill To' }));
  ok(call('documents.load_wording', { baseRevision: 1, requestId: 'wording', pack: {
    schema: 'wording-pack/v1', source: 'Synthetic selection', sample: false,
    papers: {
      'draw.authorization': { body: authorization.body },
      'waiver.conditional_progress': { title: 'Training progress release', citation: 'Training citation', body: 'A practice entry for {customer}.' },
    },
  } }));
  const draws = drawsStoreFor(store);
  draws.create(jobId, { requestId: 'seed', contentHash: 'seed', meta: { actor, operation: 'seed', at: now() } }, () => ({ book: progress, data: null }));

  await read('paper.draw', { jobId, drawId }, { kind: 'draw', status: 'working', jobId, drawId, revision: 1 });

  const { invoice } = ok<{ invoice: { invoiceId: string } }>(call('draws.issue_draw', {
    jobId, drawId, baseRevision: 1, requestId: 'issue', issueDate: '2041-04-07', billToCustomerId: 'bill-to-sample',
  }));
  const record = draws.read(jobId)!;
  const issue = record.book.draws.find((draw) => draw.drawId === drawId)!.issue!;
  const issuedRevision = record.journal.issue!.revision;
  const frozen: PaperSource = {
    kind: 'draw', status: 'frozen', jobId, drawId, invoiceId: invoice.invoiceId, revision: issuedRevision, digest: issue.snapshot.digest,
  };
  const packet = await read('paper.draw', { jobId, drawId }, frozen);
  assert.equal(packet.sha256, issue.paper!.sha256);

  // The Draw's invoice composite names its own invoice revision and face digest.
  const billing = billingStoreFor(store).read();
  const drawInvoice = billing.invoices[invoice.invoiceId]!;
  await read('paper.invoice', { invoiceId: invoice.invoiceId },
    { kind: 'invoice', status: 'frozen', invoiceId: invoice.invoiceId, revision: 1, digest: drawInvoice.issue!.digest });

  ok(call('billing.void_invoice', { invoiceId: invoice.invoiceId, baseRevision: 1, requestId: 'void', reason: 'Synthetic correction' }));
  const voided = await read('paper.draw', { jobId, drawId, invoiceId: invoice.invoiceId }, { ...frozen, status: 'void' });
  assert.notEqual(voided.sha256, packet.sha256);

  // Reopened: the draft is working at the current book revision, and the voided packet still names its issue.
  ok(call('draws.reopen_draw', { jobId, drawId, baseRevision: draws.read(jobId)!.revision, requestId: 'reopen' }));
  const reopened = draws.read(jobId)!.revision;
  assert.ok(reopened > issuedRevision);
  await read('paper.draw', { jobId, drawId }, { kind: 'draw', status: 'working', jobId, drawId, revision: reopened });
  assert.equal((await read('paper.draw', { jobId, drawId, invoiceId: invoice.invoiceId }, { ...frozen, status: 'void' })).sha256, voided.sha256);
});
