import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { blockBillingStage } from '../checks/billing-stage-fault.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { authorization, workedDrawPaper } from '../checks/draw-paper-fixture.ts';
import { billingStoreFor } from '../server/billing-store.ts';
import { catchUpDrawInvoices } from '../server/draw-invoices.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../server/operations.ts';
import { bindDrawInvoicePacket, catchUpInvoicePapers, catchUpStandalonePapers, stageDrawInvoicePaper } from '../server/paper-operations.ts';
import { paperStore } from '../server/paper-store.ts';
import { makeGolden, sampleBusiness } from '../checks/paper-fixture.ts';
import { verifyFace } from '../src/billing/engine.ts';
import type { InvoiceFace } from '../src/billing/model.ts';
import { createBillingWriter, readInvoicePaper, type InvoiceView } from '../src/billing/http-transport.ts';
import { drawInvoiceTextMode } from '../src/documents/draw-invoice-paper.ts';
import { drawPaper } from '../src/documents/draw-paper.ts';
import { invoiceTextMode } from '../src/documents/invoice-paper.ts';
import type { DrawPaperFile, PaperFile } from '../src/documents/paper.ts';
import { backupManifest } from '../server/backup.ts';
import { framePaper } from '../src/documents/paper-frame.ts';
import { createDraft, setLineAmount } from '../src/draws/engine.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import type { DrawBook } from '../src/draws/model.ts';
import { buildDraftPacketPreview, packetDigest, reprintPacket, verifyPacket } from '../src/draws/packet.ts';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function result<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as T;
}

test('paper.letterhead is an input-free read with byte-identical CLI and MCP downloads', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-paper-agent-'));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Synthetic paper agent' } as const;
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const args = ['--experimental-strip-types', 'agent/projects.ts', 'paper.letterhead', '--api', api];
  const client = new Client({ name: 'paper-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  const invalid = runOperation(store, 'paper.letterhead', { direction: 'wide' }, actor);
  assert.equal(httpStatus(invalid), 400);
  assert.equal(result<PaperFile>(runOperation(store, 'paper.letterhead', {}, actor)).layout.name, 'letterhead-check');
  assert.deepEqual(await readdir(directory), []);
  result(runOperation(store, 'billing.update_settings', { baseRevision: 1, requestId: 'sample-profile', business: sampleBusiness }, actor));

  const before = await readdir(directory);
  const catalog = result<PaperFile>(runOperation(store, 'paper.letterhead', {}, actor));
  assert.equal(catalog.sha256, hash(makeGolden()));
  const cli = await run(process.execPath, args, { cwd: root });
  assert.deepEqual(result<PaperFile>(JSON.parse(cli.stdout)), catalog);

  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));
  const mcp = await client.callTool({ name: 'paper_letterhead', arguments: {} });
  assert.equal(mcp.isError, false);
  assert.deepEqual(result<PaperFile>(mcp.structuredContent as OperationAnswer), catalog);

  const path = join(directory, 'sample.pdf');
  const output = await run(process.execPath, [...args, '--out', path], { cwd: root });
  const receipt = result<Omit<PaperFile, 'bytesBase64'> & { path: string }>(JSON.parse(output.stdout));
  assert.equal(receipt.path, path);
  assert.equal(receipt.sha256, catalog.sha256);
  assert.equal(receipt.byteLength, catalog.byteLength);
  assert.equal(receipt.fileName, catalog.fileName);
  assert.equal(receipt.mediaType, catalog.mediaType);
  assert.deepEqual(receipt.layout, catalog.layout);
  assert.equal(Object.hasOwn(receipt, 'bytesBase64'), false);
  const bytes = await readFile(path);
  assert.equal(hash(bytes), catalog.sha256);
  await assert.rejects(run(process.execPath, [...args, '--out', path], { cwd: root }), /refuses to overwrite/);
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual((await readdir(directory)).filter((item) => item !== 'sample.pdf'), before);
});

test('standalone invoice issue keeps a verified PDF with Latin Extended and Han text, CLI, MCP, VOID, registration isolation and legacy reads', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-invoice-paper-'));
  const store = createJobStore(directory);
  const actor = { kind: 'agent' } as const;
  const now = () => '2041-04-07T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, now);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  const client = new Client({ name: 'invoice-paper-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  result(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));
  const customerName = 'Łukasz Dvořák / 王小明';
  const description = 'Nguyễn Đặng · 張雅婷 panel — €50';
  result(call('billing.create_customer', { requestId: 'customer', customerId: 'buyer', name: customerName, billingAddress: '1 Initial Example Road\n陳美華 Suite 4' }));
  const input = { invoiceId: 'synthetic-sale' };
  result(call('billing.create_invoice', { ...input, requestId: 'draft', customerId: 'buyer' }));
  result(call('billing.put_invoice_line', { ...input, baseRevision: 1, requestId: 'line-a', line: { lineId: 'a', description, amountCents: 60_000 } }));
  result(call('billing.put_invoice_line', { ...input, baseRevision: 2, requestId: 'line-b', line: { lineId: 'b', description: 'Training layout', amountCents: 40_000 } }));
  result(call('billing.update_invoice', { ...input, baseRevision: 3, requestId: 'memo', changes: { memo: '備註：İpek Şahin 確認。' } }));
  const draftBeforeReg = result<DrawPaperFile>(call('paper.invoice', { ...input, preview: true }));
  assert.ok(draftBeforeReg.preview);
  assert.equal(draftBeforeReg.layout.name, 'invoice');
  assert.equal(draftBeforeReg.layout.version, 1);
  assert.ok(framePaper(draftBeforeReg.preview, invoiceTextMode(draftBeforeReg.preview)).pages.flat().some((command) =>
    command.kind === 'text' && command.value === 'Withheld until the tax rate is entered'));
  assert.ok(!(await readdir(directory)).includes('paper'));

  // Install-local contractor registration settings must never alter invoice preview or PDF bytes.
  result(call('billing.update_settings', {
    baseRevision: 2,
    requestId: 'add-registration',
    business: {
      ...sampleBusiness,
      contractorRegistrationNumber: 'SYNREG*404AA',
      contractorRegistrationExpirationDate: '2042-09-15',
      contractorBondOrDepositCents: 3_000_000,
    },
  }));
  const draftAfterReg = result<DrawPaperFile>(call('paper.invoice', { ...input, preview: true }));
  assert.equal(draftAfterReg.sha256, draftBeforeReg.sha256);
  assert.deepEqual(draftAfterReg.preview, draftBeforeReg.preview);
  assert.equal('contractorRegistrationNumber' in draftAfterReg.preview!.letterhead, false);

  result(call('billing.update_invoice', { ...input, baseRevision: 4, requestId: 'rate', changes: { taxRateBps: 825 } }));
  const issuance = { ...input, baseRevision: 5, requestId: 'issue', issueDate: '2041-04-07' };
  const obstruction = join(directory, 'paper');
  await writeFile(obstruction, 'Synthetic obstruction');
  const failed = call('billing.issue_invoice', issuance);
  assert.equal(httpStatus(failed), 503);
  assert.ok(!failed.ok && failed.error.code === 'paper_not_saved');
  const billing = billingStoreFor(store);
  assert.deepEqual([billing.read().invoices[input.invoiceId]?.status, billing.read().settings.nextNumber], ['draft', 1]);
  await rm(obstruction);

  const issuedAnswer = result<{ data: { paperView?: string } }>(call('billing.issue_invoice', issuance));
  assert.equal(issuedAnswer.data.paperView, 'kept');
  const kept = result<PaperFile>(call('paper.invoice', input));
  const issued = billing.read().invoices[input.invoiceId]!.issue!;
  assert.equal(kept.sha256, issued.paper?.sha256);
  assert.equal(issued.paperStaged, undefined);
  assert.ok(verifyFace(issued.face, issued.digest));
  assert.equal(issued.face.billTo.name, customerName);
  assert.equal(issued.face.lines[0]?.description, description);
  const bytes = Buffer.from(kept.bytesBase64, 'base64').toString('latin1');
  assert.match(bytes, /\/BaseFont \/Helvetica-Bold/);
  for (const name of ['ProjectsLatin-Regular', 'ProjectsLatin-Bold', 'ProjectsHanCore-Regular', 'ProjectsHanCore-Bold']) {
    assert.ok(bytes.includes(`/BaseFont /${name}`), name);
  }
  assert.doesNotMatch(bytes, /SYNREG\*404AA/);
  assert.equal(issued.face.totalCents, 108_250);
  assert.notEqual(kept.sha256, draftAfterReg.sha256);

  result(call('billing.update_settings', {
    baseRevision: 3,
    requestId: 'new-seller',
    business: { ...sampleBusiness, name: 'Later Training Shop', contractorRegistrationNumber: 'SYNREG*999ZZ' },
  }));
  result(call('billing.update_customer', { customerId: 'buyer', baseRevision: 1, requestId: 'new-address', changes: { billingAddress: '2 Later Example Road' } }));
  assert.deepEqual(result(call('paper.invoice', input)), kept);

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const path = join(directory, 'standalone.pdf');
  const cli = await run(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', 'paper.invoice', '--api', api,
    '--invoiceId', input.invoiceId, '--out', path], { cwd: root });
  assert.equal(result<PaperFile>(JSON.parse(cli.stdout)).sha256, kept.sha256);
  assert.equal(hash(await readFile(path)), kept.sha256);
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));
  const mcp = await client.callTool({ name: 'paper_invoice', arguments: input });
  assert.deepEqual(result(mcp.structuredContent as OperationAnswer), kept);

  result(call('billing.void_invoice', { ...input, baseRevision: 6, requestId: 'void', reason: 'Synthetic correction' }));
  const voided = result<DrawPaperFile>(call('paper.invoice', { ...input, preview: true }));
  assert.notEqual(voided.sha256, kept.sha256);
  assert.equal(voided.preview?.mark, 'VOID');
  assert.equal(result<PaperFile>(call('paper.invoice', input)).sha256, voided.sha256);
  for (const file of [kept, voided]) {
    assert.ok(backupManifest(directory, now()).entries.some(({ path: entryPath, sha256 }) =>
      entryPath === `paper/${file.sha256}/file.pdf` && sha256 === file.sha256));
  }

  // An invoice issued before kept PDFs retains its exact face digest and legacy read/print path, and paper.invoice refuses it.
  billing.write({ requestId: 'seed-legacy', contentHash: 'seed-legacy', meta: { actor, at: now(), operation: 'seed' } }, (database) => {
    const legacy = structuredClone(database.invoices[input.invoiceId]!);
    legacy.invoiceId = 'legacy';
    legacy.status = 'issued';
    legacy.void = null;
    delete legacy.issue!.paper;
    delete legacy.issue!.invoiceLayout;
    database.invoices.legacy = legacy;
    return { subject: 'invoice:legacy', revision: legacy.revision, data: null };
  });
  const legacyView = result<{ paperView?: string }>(call('billing.get_invoice', { invoiceId: 'legacy' }));
  assert.equal(legacyView.paperView, undefined);
  const legacy = call('paper.invoice', { invoiceId: 'legacy' });
  assert.equal(httpStatus(legacy), 404);
  assert.ok(!legacy.ok && legacy.error.code === 'paper_not_kept');
  const oldFace = result<{ face: typeof issued.face; digest: string }>(call('billing.reprint_invoice', { invoiceId: 'legacy' }));
  assert.deepEqual(oldFace.face, issued.face);
  assert.ok(verifyFace(oldFace.face, oldFace.digest));
});

test('app, HTTP, CLI and MCP put the same standalone line facts and read the same kept PDF', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-invoice-line-agent-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  const client = new Client({ name: 'invoice-line-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api, '--actor-label', 'Synthetic line agent'],
  }));
  const cli = async (operation: string, input: Record<string, unknown>) => {
    const receipt = await run(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', operation,
      '--api', api, '--actor-label', 'Synthetic line agent', '--input', JSON.stringify(input)], { cwd: root });
    return JSON.parse(receipt.stdout) as OperationAnswer;
  };
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool({ name, arguments: args });
    return reply.structuredContent as OperationAnswer;
  };
  const appFetch: typeof fetch = (url, options) => fetch(`${api}${String(url)}`, options);
  const writeApp = createBillingWriter(appFetch);
  const sendHttp = (input: Record<string, unknown>) => appFetch('/api/operations/billing.put_invoice_line', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input, actor: { kind: 'person' } }),
  });
  const invoiceId = 'synthetic-mixed';
  const actor = { kind: 'person' } as const;
  result(runOperation(store, 'billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }, actor));
  result(runOperation(store, 'billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Synthetic Buyer' }, actor));
  result(runOperation(store, 'billing.create_invoice', { requestId: 'invoice', invoiceId, customerId: 'buyer' }, actor));

  const flat = { lineId: 'flat', description: 'Synthetic flat fee', amountCents: 100 };
  const app = await writeApp<InvoiceView>('put_invoice_line', { invoiceId, baseRevision: 1, line: flat });
  assert.ok(app.ok);
  assert.deepEqual(app.data.invoice.draft.lines[0], flat);
  const pair = { lineId: 'pair', description: 'Synthetic fractional work', quantityThousandths: 500, unitPriceCents: 1 };
  const http = await sendHttp({ invoiceId, baseRevision: 2, requestId: 'half', line: pair });
  assert.equal(http.status, 200);
  const half = result<{ data: InvoiceView }>(await http.json() as OperationAnswer);
  assert.deepEqual(half.data.invoice.draft.lines[1], { ...pair, amountCents: 1 });
  const cliInput = { invoiceId, baseRevision: 3, requestId: 'below',
    line: { ...pair, lineId: 'cli', quantityThousandths: 499 } };
  const cliSaved = result<{ data: InvoiceView }>(await cli('billing.put_invoice_line', cliInput));
  const replay = result<{ data: InvoiceView; replayed: boolean }>(await mcp('billing_put_invoice_line', cliInput));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data, cliSaved.data);
  assert.equal(replay.data.invoice.draft.lines[2]?.amountCents, 0);
  const mcpInput = { invoiceId, baseRevision: 4, requestId: 'fraction',
    line: { ...pair, lineId: 'mcp', quantityThousandths: 1250, unitPriceCents: 101 } };
  const conflictInput = { ...mcpInput, line: { ...mcpInput.line, amountCents: 125 } };
  const refusedApp = await writeApp<InvoiceView>('put_invoice_line', conflictInput);
  assert.ok(!refusedApp.ok && refusedApp.code === 'invalid_input');
  const httpRefused = await sendHttp(conflictInput);
  assert.equal(httpRefused.status, 400);
  const refusedMcp = await mcp('billing_put_invoice_line', conflictInput);
  assert.ok(!refusedMcp.ok && refusedMcp.error.code === 'invalid_input');
  await assert.rejects(cli('billing.put_invoice_line', conflictInput), /invalid_input/);
  const mcpSaved = result<{ data: InvoiceView }>(await mcp('billing_put_invoice_line', mcpInput));
  assert.deepEqual(mcpSaved.data.invoice.draft.lines[3], { ...mcpInput.line, amountCents: 126 });
  const rate = await writeApp<InvoiceView>('update_invoice', { invoiceId, baseRevision: 5, changes: { taxRateBps: 825 } });
  assert.ok(rate.ok);
  assert.deepEqual(rate.data.totals, { subtotalCents: 227, taxRateBps: 825, taxCents: 19, totalCents: 246 });
  const draft = await readInvoicePaper(invoiceId, appFetch);
  assert.ok(draft.ok && draft.value.preview);
  const issue = await writeApp<InvoiceView>('issue_invoice', { invoiceId, baseRevision: 6 });
  assert.ok(issue.ok && issue.data.invoice.issue);
  assert.ok(verifyFace(issue.data.invoice.issue.face, issue.data.invoice.issue.digest));
  assert.deepEqual(issue.data.invoice.issue.face.lines, rate.data.invoice.draft.lines);
  const kept = result<PaperFile>(await cli('paper.invoice', { invoiceId }));
  const reloaded = result<PaperFile>(runOperation(createJobStore(directory), 'paper.invoice', { invoiceId }, actor));
  assert.deepEqual(reloaded, kept);
  assert.deepEqual(result<PaperFile>(await mcp('paper_invoice', { invoiceId })), kept);
  const preview = await readInvoicePaper(invoiceId, appFetch);
  assert.ok(preview.ok && preview.value.preview);
  assert.equal(preview.value.bytesBase64, kept.bytesBase64);
});

test('standalone invoice publication follows the committed ledger, recovers on replay and startup, and refuses hash drift', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-invoice-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const billing = billingStoreFor(store);
  const actor = { kind: 'agent' } as const;
  const now = () => '2041-04-07T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, now);
  const input = { invoiceId: 'recovery-invoice' };
  result(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));
  result(call('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Training Buyer' }));
  result(call('billing.create_invoice', { ...input, requestId: 'draft', customerId: 'buyer' }));
  result(call('billing.put_invoice_line', { ...input, baseRevision: 1, requestId: 'line', line: {
    lineId: 'training', description: 'Before failed commit', amountCents: 100,
  } }));
  result(call('billing.update_invoice', { ...input, baseRevision: 2, requestId: 'rate', changes: { taxRateBps: 0 } }));

  // Pre-commit ledger failure: number stays unused and uncommitted staging stays outside backups.
  const issue = { ...input, baseRevision: 3, requestId: 'uncommitted', issueDate: '2041-04-07' };
  const inventory = () => backupManifest(directory, now());
  const keptPaths = () => inventory().entries.filter(({ path }) => path.startsWith('paper/')).map(({ path }) => path);
  const unblockLedger = blockBillingStage();
  assert.throws(() => call('billing.issue_invoice', issue), { code: 'EISDIR' });
  assert.equal(billing.read().invoices[input.invoiceId]?.status, 'draft');
  assert.equal(billing.read().settings.nextNumber, 1);
  assert.ok(inventory().leftOut.some((path) => /paper\/\.staging-invoice-[a-f0-9]{64}/.test(path)));
  assert.deepEqual(keptPaths(), []);
  assert.match(result<PaperFile>(call('paper.invoice', input)).fileName, /^draft-/);
  unblockLedger();

  // Edit draft, then simulate interruption right after ledger commit (before .staging-invoice -> canonical rename).
  result(call('billing.put_invoice_line', { ...input, baseRevision: 3, requestId: 'edited', line: {
    lineId: 'training', description: 'After draft edit 王小明 Łukasz', amountCents: 200,
  } }));
  const retry = { ...issue, baseRevision: 4, requestId: 'committed' };
  const renameSync = fs.renameSync;
  const interrupted = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.staging-invoice-')) throw new Error('Synthetic interruption after ledger commit');
    renameSync(from, to);
  });
  syncBuiltinESMExports();
  try {
    result(call('billing.issue_invoice', retry));
    assert.equal(billing.read().invoices[input.invoiceId]?.number, 'INV-0001');
    assert.equal(billing.read().invoices[input.invoiceId]?.issue?.paperStaged, true);
    const stagedRef = billing.read().invoices[input.invoiceId]!.issue!.paper!;
    // Even while staged, the authoritative backup manifest includes the verified bytes under canonical paths.
    assert.deepEqual(keptPaths(), [`paper/${stagedRef.sha256}/file.json`, `paper/${stagedRef.sha256}/file.pdf`]);
  } finally {
    interrupted.mock.restore();
    syncBuiltinESMExports();
  }

  // Same-request replay preserves the number and completes canonical publication without advancing nextNumber.
  const staged = billing.read().invoices[input.invoiceId]!.issue!.paper!;
  const replayed = result<{ replayed: boolean; data: { invoice: { number: string } } }>(call('billing.issue_invoice', retry));
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.data.invoice.number, 'INV-0001');
  assert.equal(billing.read().settings.nextNumber, 2);
  assert.equal(billing.read().invoices[input.invoiceId]?.issue?.paperStaged, undefined);
  assert.deepEqual(keptPaths(), [`paper/${staged.sha256}/file.json`, `paper/${staged.sha256}/file.pdf`]);
  const recovered = result<DrawPaperFile>(call('paper.invoice', { ...input, preview: true }));
  assert.equal(recovered.sha256, staged.sha256);
  const rendered = framePaper(recovered.preview!, invoiceTextMode(recovered.preview!)).pages.flat()
    .flatMap((command) => command.kind === 'text' ? [command.value] : []);
  assert.ok(rendered.includes('After draft edit 王小明 Łukasz'));
  assert.ok(!rendered.includes('Before failed commit'));

  // Interrupt void publication after ledger commit, then finish via startup catch-up.
  const voidInterrupted = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.staging-invoice-')) throw new Error('Synthetic interruption after void commit');
    renameSync(from, to);
  });
  syncBuiltinESMExports();
  try {
    result(call('billing.void_invoice', { ...input, baseRevision: 5, requestId: 'void-committed', reason: 'Synthetic void' }));
    assert.equal(billing.read().invoices[input.invoiceId]?.void?.paperStaged, true);
  } finally {
    voidInterrupted.mock.restore();
    syncBuiltinESMExports();
  }
  const voidSha = billing.read().invoices[input.invoiceId]!.void!.paper!.sha256;
  assert.notEqual(voidSha, staged.sha256);
  catchUpStandalonePapers(billing, (_id, error) => { throw error; });
  assert.equal(billing.read().invoices[input.invoiceId]?.void?.paperStaged, undefined);
  assert.equal(result<PaperFile>(call('paper.invoice', input)).sha256, voidSha);

  // Recovery must never rerender to a different hash than the committed reference.
  billing.write({ requestId: 'seed-drift', contentHash: 'seed-drift', meta: { actor, at: now(), operation: 'seed' } }, (db) => {
    const drifted = structuredClone(db.invoices[input.invoiceId]!);
    drifted.invoiceId = 'drifted-invoice';
    drifted.status = 'issued';
    drifted.void = null;
    drifted.issue!.paper = { sha256: '0'.repeat(64), previewSha256: '0'.repeat(64) };
    drifted.issue!.paperStaged = true;
    db.invoices[drifted.invoiceId] = drifted;
    return { subject: 'invoice:drifted-invoice', revision: drifted.revision, data: null };
  });
  const driftRefused = call('paper.invoice', { invoiceId: 'drifted-invoice' });
  assert.equal(httpStatus(driftRefused), 500);
  assert.ok(!driftRefused.ok && driftRefused.error.code === 'paper_file_damaged');

  // If a versioned standalone invoice lost its paper before attachment, startup catch-up rebuilds the exact bytes once.
  await rename(join(directory, 'paper', staged.sha256), join(directory, '.staging-simulated-missing-file'));
  billing.write({ requestId: 'seed-pending', contentHash: 'seed-pending', meta: { actor, at: now(), operation: 'seed' } }, (db) => {
    const rec = db.invoices[input.invoiceId]!;
    rec.status = 'issued';
    rec.void = null;
    delete rec.issue!.paper;
    return { subject: 'invoice:recovery-invoice', revision: rec.revision, data: null };
  });
  const catchUpErrors: Array<{ invoiceId: string; code: unknown }> = [];
  catchUpStandalonePapers(billing, (invoiceId, error) => {
    catchUpErrors.push({ invoiceId, code: error && typeof error === 'object' && 'code' in error ? error.code : undefined });
  });
  assert.deepEqual(catchUpErrors, [{ invoiceId: 'drifted-invoice', code: 'paper_file_damaged' }]);
  assert.equal(billing.read().invoices[input.invoiceId]?.issue?.paper?.sha256, staged.sha256);
  assert.deepEqual(result(call('paper.invoice', { ...input, preview: true })), recovered);
});

test('unsupported invoice characters stay in the saved draft and cannot be issued with corrupt text', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-invoice-unsupported-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'person' } as const;
  const now = () => '2041-04-07T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, now);
  const input = { invoiceId: 'unsupported-draft' };
  const description = 'Synthetic timing \u{1F552}';
  result(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));
  result(call('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Training Buyer' }));
  result(call('billing.create_invoice', { ...input, requestId: 'draft', customerId: 'buyer' }));
  result(call('billing.put_invoice_line', { ...input, baseRevision: 1, requestId: 'line', line: { lineId: 'line', description, amountCents: 100 } }));
  result(call('billing.update_invoice', { ...input, baseRevision: 2, requestId: 'rate', changes: { taxRateBps: 0 } }));
  const billing = billingStoreFor(store);
  const before = billing.read();
  for (const refusal of [
    call('paper.invoice', { ...input, preview: true }),
    call('billing.issue_invoice', { ...input, baseRevision: 3, requestId: 'issue', issueDate: '2041-04-07' }),
  ]) {
    assert.equal(httpStatus(refusal), 422);
    assert.ok(!refusal.ok && refusal.error.code === 'invoice_text_unsupported');
    assert.match(refusal.error.message, /U\+1F552/);
  }
  assert.deepEqual(billing.read(), before);
  assert.equal(before.invoices[input.invoiceId]?.draft.lines[0]?.description, description);
  assert.ok(!(await readdir(directory)).includes('paper'));
});

test('paper.draw exports previews and kept Draw PDFs through HTTP, CLI and MCP, and refuses a legacy issue', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-draw-paper-agent-'));
  const store = createJobStore(directory);
  const actor = { kind: 'agent' } as const;
  const now = () => '2041-04-07T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, now);
  const { progress } = workedDrawPaper();
  const jobId = progress.jobId;
  result(call('job.create', { jobId, customerName: 'Synthetic Book Customer', siteLabel: '1 Training Lane' }));
  result(call('billing.update_settings', { baseRevision: 1, requestId: 'synthetic-profile', business: sampleBusiness }));
  result(call('billing.create_customer', { requestId: 'synthetic-bill-to', customerId: 'bill-to-sample', name: 'Synthetic Bill To' }));
  const draws = drawsStoreFor(store);
  draws.create(jobId, { requestId: 'seed', contentHash: 'seed', meta: { actor, operation: 'seed', at: now() } },
    () => ({ book: progress, data: null }));
  const inputs = { jobId, drawId: 'second' };
  assert.equal(httpStatus(call('paper.draw', { ...inputs, drawId: 'missing' })), 404);
  const refused = call('paper.draw', { ...inputs, drawId: 'first' });
  assert.equal(httpStatus(refused), 404);
  assert.ok(!refused.ok && refused.error.code === 'paper_not_kept');
  const oldJob = 'synthetic-old-draft';
  draws.create(oldJob, { requestId: 'seed-old', contentHash: 'seed-old', meta: { actor, operation: 'seed', at: now() } },
    () => ({ book: { ...progress, jobId: oldJob, amountsIncludeTax: undefined }, data: null }));
  const legacyDraft = call('paper.draw', { ...inputs, jobId: oldJob });
  assert.equal(httpStatus(legacyDraft), 422);
  assert.ok(!legacyDraft.ok && legacyDraft.error.code === 'estimate_tax_inclusive_required');
  const pack = (sample: boolean) => ({
    schema: 'wording-pack/v1', source: 'Synthetic selection', sample,
    papers: { 'draw.authorization': { body: authorization.body } },
  });
  result(call('documents.load_wording', { baseRevision: 1, requestId: 'sample-authorization', pack: pack(true) }));
  const issue = { ...inputs, baseRevision: 1, requestId: 'issue-second', issueDate: '2041-04-07', billToCustomerId: 'bill-to-sample' };
  const sampleIssue = call('draws.issue_draw', issue);
  assert.ok(!sampleIssue.ok && sampleIssue.error.code === 'wording_is_sample');
  assert.equal(draws.read(jobId)?.revision, 1);

  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  const client = new Client({ name: 'draw-paper-test', version: '0.0.0' });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const http = await fetch(`${api}/api/operations/paper.draw`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: inputs, actor }),
  });
  assert.equal(http.status, 200);
  const file = result<PaperFile>(await http.json() as OperationAnswer);
  assert.deepEqual(file.layout, { name: 'draw-packet', version: 1 });
  assert.match(Buffer.from(file.bytesBase64, 'base64').toString('latin1'), /\(SAMPLE\) Tj/);
  const path = join(directory, 'draw.pdf');
  const cli = await run(process.execPath,
    ['--experimental-strip-types', 'agent/projects.ts', 'paper.draw', '--api', api, '--jobId', jobId, '--drawId', 'second', '--out', path],
    { cwd: root });
  assert.equal(result<PaperFile>(JSON.parse(cli.stdout)).sha256, file.sha256);
  assert.equal(hash(await readFile(path)), file.sha256);
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe', args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));
  const mcp = await client.callTool({ name: 'paper_draw', arguments: inputs });
  assert.equal(mcp.isError, false);
  assert.deepEqual(result<PaperFile>(mcp.structuredContent as OperationAnswer), file);

  const loaded = { ...pack(false), papers: { ...pack(false).papers,
    'waiver.conditional_progress': { title: 'Training progress release', citation: 'Training citation',
      body: 'A practice entry for {customer} at {jobSite}.\nThe practice amount is {amount} through {throughDate}.', note: 'Training reference note.' } } };
  result(call('documents.load_wording', { baseRevision: 2, requestId: 'approved-authorization', pack: loaded }));
  const blocker = join(directory, 'paper');
  await writeFile(blocker, 'Synthetic obstruction');
  const failed = call('draws.issue_draw', issue);
  assert.equal(httpStatus(failed), 503);
  assert.ok(!failed.ok && failed.error.code === 'paper_not_saved');
  assert.equal(draws.read(jobId)?.revision, 1);
  assert.deepEqual(result<{ invoices: unknown[] }>(call('billing.list_invoices', { jobId })).invoices, []);
  await rm(blocker);
  const { invoice } = result<{ invoice: { invoiceId: string; number: string } }>(call('draws.issue_draw', issue));
  assert.equal(invoice.number, 'INV-0001');
  const saved = draws.read(jobId)?.book.draws.find((draw) => draw.drawId === 'second')?.issue;
  const snapshot = saved?.snapshot;
  assert.ok(snapshot?.schema === 'draw-packet/v2');
  assert.ok(verifyPacket(snapshot));
  assert.deepEqual(snapshot.paper?.authorization, authorization);
  const kept = result<DrawPaperFile>(call('paper.draw', { ...inputs, preview: true }));
  assert.equal(kept.sha256, saved?.paper?.sha256);
  assert.ok(kept.preview);
  const waiverPage = framePaper(kept.preview).pages.at(-1)!;
  const text = waiverPage.flatMap((command) => command.kind === 'text' ? [command.value] : []).join('\n');
  assert.match(text, /TRAINING PROGRESS RELEASE\nTraining citation/);
  assert.match(text, /MAKER OF CHECK\nSynthetic Bill To\nPAYEE OF CHECK\nExample Paper Works\nTHROUGH\nApril 7, 2041/);
  assert.match(text, /JOB \/ LOCATED AT\n1 Training Lane\nJOB DESCRIPTION\njob-synthetic-1\nAMOUNT\n\$87\.82\nOWNER\nSynthetic Bill To/);
  assert.match(text, /Dated:\nApril 7, 2041\nAvery Example\nSignature of claimant \/ authorized agent\nCompany name\nExample Paper Works\nTitle\nTraining reference note\./);
  assert.ok(waiverPage.some((command) => command.kind === 'text' && command.face === 'bold' && command.value === 'Synthetic Bill To'));

  result(call('job.update_details', { jobId, baseRevision: 1, requestId: 'move-site', siteLabel: '2 Training Lane' }));
  result(call('documents.load_wording', { baseRevision: 3, requestId: 'updated-release', pack: { ...loaded,
    papers: { 'waiver.conditional_progress': { body: 'A revised training release.' } } } }));
  result(call('draws.create_draft', { jobId, baseRevision: 2, requestId: 'later-draft', drawId: 'next' }));
  result(call('draws.add_contingency_row', { jobId, baseRevision: 3, requestId: 'later-charge', drawId: 'next', row: {
    rowId: 'later-charge', amountCents: 100, taxable: true, description: 'Training supplies', attributedLineId: null, costCode: null,
  } }));
  assert.deepEqual(result(call('paper.draw', { ...inputs, preview: true })), kept);
  const keptPath = join(directory, 'kept.pdf');
  const keptCli = await run(process.execPath,
    ['--experimental-strip-types', 'agent/projects.ts', 'paper.draw', '--api', api, '--jobId', jobId, '--drawId', 'second', '--out', keptPath],
    { cwd: root });
  assert.equal(result<PaperFile>(JSON.parse(keptCli.stdout)).sha256, kept.sha256);
  assert.equal(hash(await readFile(keptPath)), kept.sha256);
  const keptMcp = await client.callTool({ name: 'paper_draw', arguments: inputs });
  assert.equal(result<PaperFile>(keptMcp.structuredContent as OperationAnswer).bytesBase64, kept.bytesBase64);

  result(call('billing.void_invoice', { invoiceId: invoice.invoiceId, baseRevision: 1, requestId: 'void-packet', reason: 'Synthetic correction' }));
  const voided = result<DrawPaperFile>(call('paper.draw', { ...inputs, invoiceId: invoice.invoiceId, preview: true }));
  assert.notEqual(voided.sha256, kept.sha256);
  assert.ok(voided.preview);
  assert.ok(framePaper(voided.preview).pages.every((page) => page[0]?.kind === 'text' && page[0].value === 'VOID'));
  assert.equal(result<PaperFile>(call('paper.draw', inputs)).sha256, voided.sha256);
  result(call('draws.reopen_draw', { ...inputs, baseRevision: 4, requestId: 'reopen-packet' }));
  result(call('draws.issue_draw', { ...issue, baseRevision: 5, requestId: 'reissue-packet' }));
  const corrected = result<PaperFile>(call('paper.draw', inputs));
  assert.notEqual(corrected.sha256, kept.sha256);
  assert.equal(result<PaperFile>(call('paper.draw', { ...inputs, invoiceId: invoice.invoiceId })).sha256, voided.sha256);
  const backup = backupManifest(directory, now());
  for (const file of [kept, voided, corrected]) {
    assert.ok(backup.entries.some(({ path, sha256 }) => path === `paper/${file.sha256}/file.pdf` && sha256 === file.sha256));
    assert.ok(backup.entries.some(({ path }) => path === `paper/${file.sha256}/file.json`));
  }
});

test('issued Draw invoices preserve the exact mixed and exempt tax figures while freezing approved descriptions', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-draw-invoice-descriptions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent' } as const;
  const now = () => '2041-04-07T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, now);
  result(call('billing.update_settings', { baseRevision: 1, requestId: 'profile', business: sampleBusiness }));
  result(call('documents.load_wording', { baseRevision: 1, requestId: 'wording', pack: {
    schema: 'wording-pack/v1', source: 'Synthetic issue 200 test', sample: false,
    papers: { 'draw.authorization': { body: authorization.body } },
  } }));
  const draws = drawsStoreFor(store);
  const printed = (page: ReturnType<typeof framePaper>['pages'][number]) => page.filter((command) => command.kind === 'text');
  function issue(book: DrawBook, drawId: string) {
    const { jobId } = book;
    result(call('job.create', { jobId, customerName: 'Synthetic buyer', siteLabel: 'Training Lane' }));
    draws.create(jobId, { requestId: `seed-${drawId}`, contentHash: 'seed', meta: { actor, operation: 'seed', at: now() } },
      () => ({ book, data: null }));
    const { invoice } = result<{ invoice: { invoiceId: string } }>(call('draws.issue_draw',
      { jobId, drawId, baseRevision: 1, requestId: `issue-${drawId}`, issueDate: '2041-04-07' }));
    const packet = reprintPacket(draws.read(jobId)!.book, drawId);
    const { face, digest } = result<{ face: InvoiceFace; digest: string }>(call('billing.reprint_invoice', { invoiceId: invoice.invoiceId }));
    assert.ok(verifyFace(face, digest));
    const file = result<DrawPaperFile>(call('paper.invoice', { invoiceId: invoice.invoiceId, preview: true }));
    assert.equal(hash(Buffer.from(file.bytesBase64, 'base64')), file.sha256);
    const paper = file.preview!;
    const [invoicePage, cover, ...supporting] = framePaper(paper, drawInvoiceTextMode(paper)).pages;
    assert.equal(packet.schema, 'draw-packet/v2');
    assert.deepEqual(face.lines, packet.invoiceLines);
    return { packet, face, invoicePage: printed(invoicePage!), cover: printed(cover!), supporting };
  }
  const { progress } = workedDrawPaper();
  Object.assign(progress.lines[0]!, { label: 'Framing labor', itemCode: '0310', itemName: 'Framing' });
  progress.lines[2]!.taxable = false;
  progress.lines[4]!.group!.taxableGrossCents = 2596;
  const draft = buildDraftPacketPreview(progress, 'second', authorization);
  assert.equal(draft.invoiceLines?.[0]?.description, 'Framing labor');
  const mixed = issue(progress, 'second');
  const expectedRows = [
    ['0310 - Framing — Framing labor', 50, '$0.50', true],
    ['1112 - Joinery 2 — Entry frame', 1851, '$18.51', true],
    ['1113 - Joinery 3 — Door fitting', 666, '$6.66', false],
    ['1115 - Joinery 5 — Joinery 5', 1117, '$11.17', true],
    ['2101 - Finishing — Finish supplies', 1203, '$12.03', true],
    ['Add window stops', 1834, '$18.34', true],
    ['Extra threshold', 1468, '$14.68', true],
  ] as const;
  assert.deepEqual(mixed.face.lines.map(({ description, amountCents, taxable }) => [description, amountCents, taxable === true]),
    expectedRows.map(([description, cents, , taxable]) => [description, cents, taxable]));
  const { subtotalCents, taxableCents, taxCents, customerChargeCents } = mixed.packet.totals;
  assert.deepEqual([subtotalCents, taxableCents, taxCents, customerChargeCents, mixed.packet.paper?.cover.currentCents],
    [8189, 7198, 593, 8782, 8782]);
  for (const [description, , amount, taxable] of expectedRows) {
    const line = mixed.invoicePage.find(({ value }) => value === description);
    const figure = mixed.invoicePage.find(({ value, y }) => value === amount && y === line?.y);
    assert.ok(figure, description);
    const marker = mixed.invoicePage.find(({ value, y }) => value === 'T' && y === figure.y);
    assert.equal(Boolean(marker), taxable, description);
    if (marker) assert.ok(marker.x > figure.x, description);
  }
  const pageText = (page: typeof mixed.invoicePage) => page.map(({ value }) => value).join('\n');
  assert.match(pageText(mixed.invoicePage), /Subtotal\n\$81\.89\nSales tax 8\.25% on \$71\.98\n\$5\.93\nThis invoice\n\$87\.82\nT = taxable line\. Line amounts are before tax\./);
  assert.match(pageText(mixed.cover), /This Draw\n\$87\.82[\s\S]*\nFraming labor\n/);
  const supporting = pageText(mixed.supporting.flatMap(printed));
  assert.match(supporting, /Schedule of Values[\s\S]*0310 - Framing  Framing labor[\s\S]*Add window stops\nChange Order 1/);
  assert.match(supporting, /CHANGE ORDER\nChange Order 1[\s\S]*What changed\nAdd window stops/);

  const base = syntheticDrawBook(825);
  base.jobId = 'job-exempt-200';
  Object.assign(base.lines[0]!, { taxable: false, itemId: 'uncoded-item', itemName: 'Uncoded item' });
  const exemptBook = setLineAmount(createDraft(base, 'exempt'), 'exempt', base.lines[0]!.lineId, 30_000);
  const exempt = issue(exemptBook, 'exempt');
  assert.deepEqual(exempt.face.lines, [{ lineId: base.lines[0]!.lineId, description: 'Foundation', amountCents: 30_000 }]);
  assert.deepEqual([exempt.face.subtotalCents, exempt.face.taxCents, exempt.face.totalCents, exempt.packet.paper?.cover.currentCents],
    [30_000, 0, 30_000, 30_000]);
  assert.match(pageText(exempt.invoicePage), /Description\nAmount\nFoundation\n\$300\.00\nSubtotal\n\$300\.00\nSales tax\n\$0\.00\nThis invoice\n\$300\.00/);
  assert.doesNotMatch(pageText(exempt.invoicePage), /\nT\n|T = taxable line/);
  assert.match(pageText(exempt.cover), /This Draw\n\$300\.00/);
});

test('draw invoice composite keeps verified PDF across HTTP, CLI, MCP, VOID, $0.00 and mixed-tax groups, and preserves legacy Draw behavior', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-draw-composite-agent-'));
  const store = createJobStore(directory);
  const actor = { kind: 'agent' } as const;
  const now = () => '2041-04-07T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, now);
  const { progress } = workedDrawPaper();
  // Make scope-5 a mixed-tax grouped line (part taxable, part non-taxable) so Review Note 4 is exercised end to end.
  progress.lines[4]!.group = {
    taxableGrossCents: 1800,
    children: [
      { lineId: 'cabinet-taxable', costCents: 1500, name: 'Cabinet hardware' },
      { lineId: 'cabinet-exempt', costCents: 1500, name: 'Cabinet permit allowance' },
    ],
  };
  const jobId = progress.jobId;
  result(call('job.create', { jobId, customerName: 'Synthetic Book Customer', siteLabel: '1 Training Lane' }));
  result(call('billing.update_settings', {
    baseRevision: 1,
    requestId: 'synthetic-profile',
    business: {
      ...sampleBusiness,
      contractorRegistrationNumber: 'SYNREG*808DD',
      contractorRegistrationExpirationDate: '2042-09-15',
      contractorBondOrDepositCents: 3_000_000,
    },
  }));
  const billToName = 'Łukasz Dvořák / 王小明';
  result(call('billing.create_customer', {
    requestId: 'synthetic-bill-to', customerId: 'bill-to-sample', name: billToName, billingAddress: '10 Łódź Rd\n陳美華 Suite 4',
  }));
  result(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'approved-wording',
    pack: {
      schema: 'wording-pack/v1', source: 'Synthetic selection', sample: false,
      papers: {
        'draw.authorization': { body: authorization.body },
        'waiver.conditional_progress': {
          title: 'Training progress release', citation: 'Training citation',
          body: 'A practice entry for {customer} at {jobSite}.\nThe practice amount is {amount} through {throughDate}.',
          note: 'Training reference note.',
        },
      },
    },
  }));
  const draws = drawsStoreFor(store);
  draws.create(jobId, { requestId: 'seed', contentHash: 'seed', meta: { actor, operation: 'seed', at: now() } },
    () => ({ book: progress, data: null }));

  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  const client = new Client({ name: 'draw-composite-test', version: '0.0.0' });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;

  // Issue the mixed-tax grouped Draw and verify both kept PDFs (composite via paper.invoice, packet via paper.draw).
  const { invoice } = result<{ invoice: { invoiceId: string; number: string } }>(call('draws.issue_draw', {
    jobId, drawId: 'second', baseRevision: 1, requestId: 'issue-mixed-tax', issueDate: '2041-04-07', billToCustomerId: 'bill-to-sample',
  }));
  assert.equal(invoice.number, 'INV-0001');
  const billing = billingStoreFor(store);
  const stored = billing.read().invoices[invoice.invoiceId]!;
  assert.equal(stored.kind, 'draw');
  assert.equal(stored.issue?.invoiceLayout, 1);
  assert.equal(stored.issue?.paperStaged, undefined);
  assert.ok(stored.issue?.paper);
  assert.ok(stored.packetPaper);
  assert.notEqual(stored.issue.paper.sha256, stored.packetPaper.sha256);
  // Kept Draw invoices expose paperView: 'kept' so Billing shows the verified kept composite PDF.
  assert.equal(result<{ paperView?: string }>(call('billing.get_invoice', { invoiceId: invoice.invoiceId })).paperView, 'kept');

  const composite = result<DrawPaperFile>(call('paper.invoice', { invoiceId: invoice.invoiceId, preview: true }));
  const packet = result<DrawPaperFile>(call('paper.draw', { jobId, drawId: 'second', preview: true }));
  assert.deepEqual(composite.layout, { name: 'draw-invoice', version: 1 });
  assert.deepEqual(packet.layout, { name: 'draw-packet', version: 1 });
  assert.equal(composite.sha256, stored.issue.paper.sha256);
  assert.equal(packet.sha256, stored.packetPaper.sha256);
  assert.notEqual(composite.sha256, packet.sha256);
  assert.ok(composite.preview && packet.preview);
  assert.deepEqual(composite.preview.sections!.slice(1), packet.preview.sections);
  const compositeLatin = Buffer.from(composite.bytesBase64, 'base64').toString('latin1');
  assert.doesNotMatch(compositeLatin, /SYNREG\*808DD/);
  for (const name of ['ProjectsLatin-Regular', 'ProjectsLatin-Bold', 'ProjectsHanCore-Regular', 'ProjectsHanCore-Bold']) {
    assert.ok(compositeLatin.includes(`/BaseFont /${name}`), name);
  }

  // Later edits never alter the kept composite or Draw packet PDF.
  result(call('billing.update_settings', {
    baseRevision: 2, requestId: 'later-seller', business: { ...sampleBusiness, name: 'Later Changed Co' },
  }));
  result(call('billing.update_customer', {
    customerId: 'bill-to-sample', baseRevision: 1, requestId: 'later-buyer', changes: { billingAddress: '99 Changed Rd' },
  }));
  assert.deepEqual(result(call('paper.invoice', { invoiceId: invoice.invoiceId, preview: true })), composite);
  assert.deepEqual(result(call('paper.draw', { jobId, drawId: 'second', preview: true })), packet);

  // HTTP, CLI --out, and MCP paper_invoice return byte-identical Draw composite PDFs.
  const httpResp = await fetch(`${api}/api/operations/paper.invoice`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: { invoiceId: invoice.invoiceId }, actor }),
  });
  assert.equal(httpResp.status, 200);
  const httpFile = result<PaperFile>(await httpResp.json() as OperationAnswer);
  assert.equal(httpFile.sha256, composite.sha256);
  assert.equal(httpFile.bytesBase64, composite.bytesBase64);

  const cliOutPath = join(directory, 'draw-composite.pdf');
  const cli = await run(process.execPath, [
    '--experimental-strip-types', 'agent/projects.ts', 'paper.invoice', '--api', api,
    '--invoiceId', invoice.invoiceId, '--out', cliOutPath,
  ], { cwd: root });
  assert.equal(result<PaperFile>(JSON.parse(cli.stdout)).sha256, composite.sha256);
  assert.equal(hash(await readFile(cliOutPath)), composite.sha256);

  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));
  const mcp = await client.callTool({ name: 'paper_invoice', arguments: { invoiceId: invoice.invoiceId } });
  assert.equal(mcp.isError, false);
  assert.equal(result<PaperFile>(mcp.structuredContent as OperationAnswer).bytesBase64, composite.bytesBase64);

  // Void preserves both original kept files and creates distinct VOID packet (paper.draw) and VOID composite (paper.invoice).
  result(call('billing.void_invoice', {
    invoiceId: invoice.invoiceId, baseRevision: 1, requestId: 'void-composite', reason: 'Synthetic composite void',
  }));
  const voidComposite = result<DrawPaperFile>(call('paper.invoice', { invoiceId: invoice.invoiceId, preview: true }));
  const voidPacket = result<DrawPaperFile>(call('paper.draw', { jobId, drawId: 'second', invoiceId: invoice.invoiceId, preview: true }));
  assert.equal(new Set([composite.sha256, packet.sha256, voidComposite.sha256, voidPacket.sha256]).size, 4);
  assert.equal(voidComposite.preview?.mark, 'VOID');
  const voidPages = framePaper(voidComposite.preview!, drawInvoiceTextMode(voidComposite.preview!)).pages;
  assert.ok(voidPages.length >= 4);
  assert.ok(voidPages.every((page) => page[0]?.kind === 'text' && page[0].value === 'VOID'));
  const backup = backupManifest(directory, now());
  for (const keptFile of [composite, packet, voidComposite, voidPacket]) {
    assert.ok(backup.entries.some(({ path, sha256 }) => path === `paper/${keptFile.sha256}/file.pdf` && sha256 === keptFile.sha256));
  }

  // Reissue without waivers (progress Draw with no waiver page) and verify a $0.00 verified composite (no waiver page).
  result(call('draws.reopen_draw', { jobId, drawId: 'second', baseRevision: 2, requestId: 'reopen-no-waiver' }));
  result(call('documents.update_settings', { baseRevision: 2, requestId: 'disable-waivers', waiverOnEveryDraw: false }));
  const noWaiverIssued = result<{ invoice: { invoiceId: string; number: string } }>(call('draws.issue_draw', {
    jobId, drawId: 'second', baseRevision: 3, requestId: 'issue-no-waiver', issueDate: '2041-04-07', billToCustomerId: 'bill-to-sample',
  }));
  const noWaiverComposite = result<DrawPaperFile>(call('paper.invoice', { invoiceId: noWaiverIssued.invoice.invoiceId, preview: true }));
  const noWaiverPacket = result<DrawPaperFile>(call('paper.draw', { jobId, drawId: 'second', preview: true }));
  assert.deepEqual(noWaiverComposite.layout, { name: 'draw-invoice', version: 1 });
  assert.notEqual(noWaiverComposite.sha256, noWaiverPacket.sha256);
  const noWaiverTexts = framePaper(noWaiverComposite.preview!, drawInvoiceTextMode(noWaiverComposite.preview!)).pages
    .map((page) => page.flatMap((cmd) => cmd.kind === 'text' ? [cmd.value] : []).join('\n'));
  assert.equal(noWaiverTexts.some((text) => text.includes('LIEN WAIVER & RELEASE')), false);

  // $0.00 verified Draw composite (Review Note 4): even with a waiver object whose amountCents is 0, no waiver page prints.
  const baseFace = billing.read().invoices[invoice.invoiceId]!.issue!.face;
  const zeroPacket = structuredClone(baseFace.packet!);
  assert.equal(zeroPacket.schema, 'draw-packet/v2');
  zeroPacket.totals = { ...zeroPacket.totals, subtotalCents: 0, taxCents: 0, customerChargeCents: 0, taxableCents: 0 };
  zeroPacket.paper!.cover = { ...zeroPacket.paper!.cover, currentCents: 0, rowCount: 0 };
  zeroPacket.digest = packetDigest(zeroPacket);
  assert.ok(verifyPacket(zeroPacket));
  const zeroFace = {
    ...baseFace,
    lines: [],
    subtotalCents: 0,
    taxCents: 0,
    totalCents: 0,
    packet: zeroPacket,
    waiver: { ...baseFace.waiver!, amountCents: 0 },
  };
  const zeroPacketPaper = drawPaper(zeroPacket, sampleBusiness, undefined, zeroFace.waiver);
  const zeroCompositeRef = stageDrawInvoicePaper(directory, zeroFace, zeroPacketPaper, 'inv-zero-composite', now());
  const zeroFiles = paperStore(directory);
  zeroFiles.publishInvoice(zeroCompositeRef);
  const zeroPreview = zeroFiles.readPreview(zeroCompositeRef);
  const zeroTexts = framePaper(zeroPreview, drawInvoiceTextMode(zeroPreview)).pages
    .map((page) => page.flatMap((cmd) => cmd.kind === 'text' ? [cmd.value] : []).join('\n'));
  assert.equal(zeroTexts.some((text) => text.includes('LIEN WAIVER & RELEASE')), false);
  assert.ok(zeroTexts[0]!.includes('$0.00'));
  assert.ok(zeroTexts[1]!.includes('$0.00'));

  // Legacy Draw invoice (has packetPaper only, no issue.paper/invoiceLayout): paper.invoice returns 404 paper_not_kept,
  // paper.draw and billing.reprint_invoice keep working, and void writes only void.packetPaper without fabricating void.paper.
  billing.write({ requestId: 'seed-legacy-draw', contentHash: 'seed-legacy-draw', meta: { actor, at: now(), operation: 'seed' } }, (db) => {
    const legacy = structuredClone(db.invoices[noWaiverIssued.invoice.invoiceId]!);
    legacy.invoiceId = 'legacy-draw-invoice';
    legacy.number = 'INV-0090';
    legacy.sequence = 90;
    legacy.status = 'issued';
    legacy.void = null;
    delete legacy.issue!.paper;
    delete legacy.issue!.paperStaged;
    delete legacy.issue!.invoiceLayout;
    db.invoices[legacy.invoiceId] = legacy;
    return { subject: 'invoice:legacy-draw-invoice', revision: legacy.revision, data: null };
  });
  const legacyView = result<{ paperView?: string }>(call('billing.get_invoice', { invoiceId: 'legacy-draw-invoice' }));
  assert.equal(legacyView.paperView, undefined);
  const legacyRead = call('paper.invoice', { invoiceId: 'legacy-draw-invoice' });
  assert.equal(httpStatus(legacyRead), 404);
  assert.ok(!legacyRead.ok && legacyRead.error.code === 'paper_not_kept');
  assert.equal(result<PaperFile>(call('paper.draw', { jobId, drawId: 'second', invoiceId: 'legacy-draw-invoice' })).sha256, noWaiverPacket.sha256);
  assert.ok(result(call('billing.reprint_invoice', { invoiceId: 'legacy-draw-invoice' })));
  result(call('billing.void_invoice', { invoiceId: 'legacy-draw-invoice', baseRevision: 1, requestId: 'void-legacy-draw', reason: 'Legacy void' }));
  const voidedLegacy = billing.read().invoices['legacy-draw-invoice']!;
  assert.ok(voidedLegacy.void?.packetPaper);
  assert.equal(voidedLegacy.void?.paper, undefined);
  assert.equal(httpStatus(call('paper.invoice', { invoiceId: 'legacy-draw-invoice' })), 404);
});

test('draw invoice composite stages before Draws commit, recovers across two-store and publish interruptions, enforces bindings, and refuses unsupported text', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-draw-composite-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const billing = billingStoreFor(store);
  const draws = drawsStoreFor(store);
  const actor = { kind: 'agent' } as const;
  const now = () => '2041-04-07T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, now);
  const { progress } = workedDrawPaper();
  const jobId = progress.jobId;
  result(call('job.create', { jobId, customerName: 'Synthetic Book Customer', siteLabel: '1 Training Lane' }));
  result(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));
  result(call('billing.create_customer', {
    requestId: 'bad-buyer', customerId: 'bad-buyer', name: 'Synthetic Buyer', billingAddress: '10 Oak St \u{1F552}',
  }));
  result(call('billing.create_customer', {
    requestId: 'good-buyer', customerId: 'good-buyer', name: 'Synthetic Buyer', billingAddress: '10 Oak St',
  }));
  result(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'wording',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', sample: false, papers: { 'draw.authorization': { body: authorization.body } } },
  }));
  draws.create(jobId, { requestId: 'seed', contentHash: 'seed', meta: { actor, operation: 'seed', at: now() } },
    () => ({ book: progress, data: null }));

  // 1. Unsupported Unicode in billTo billingAddress refuses BEFORE keeping any Draw packet or writing either store.
  const unsupported = call('draws.issue_draw', {
    jobId, drawId: 'second', baseRevision: 1, requestId: 'issue-bad-unicode', issueDate: '2041-04-07', billToCustomerId: 'bad-buyer',
  });
  assert.equal(httpStatus(unsupported), 422);
  assert.ok(!unsupported.ok && unsupported.error.code === 'invoice_text_unsupported');
  assert.match(unsupported.error.message, /U\+1F552/);
  assert.equal(draws.read(jobId)?.revision, 1);
  assert.equal(billing.read().settings.nextNumber, 1);
  assert.deepEqual(Object.keys(billing.read().invoices), []);
  assert.equal((await readdir(directory)).includes('paper'), false);

  // 2. Two-store crash after draws.json commits (billing.json write fails): replay finishes exact composite and number.
  const issueInput = {
    jobId, drawId: 'second', baseRevision: 1, requestId: 'issue-two-store', issueDate: '2041-04-07', billToCustomerId: 'good-buyer',
  };
  const unblockLedger = blockBillingStage();
  const partial = call('draws.issue_draw', issueInput);
  unblockLedger();
  assert.equal(httpStatus(partial), 503);
  assert.ok(!partial.ok && partial.error.code === 'draw_invoice_not_saved');
  const savedIssue = draws.read(jobId)!.book.draws.find((d) => d.drawId === 'second')!.issue!;
  const expectedComposite = savedIssue.preparedInvoice!.invoicePaper!;
  assert.equal(savedIssue.preparedInvoice!.invoiceLayout, 1);
  assert.equal(billing.read().invoices[savedIssue.invoiceId!], undefined);

  const replayed = result<{ replayed: boolean; invoice: { invoiceId: string; number: string } }>(call('draws.issue_draw', issueInput));
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.invoice.number, 'INV-0001');
  assert.equal(billing.read().settings.nextNumber, 2);
  assert.equal(billing.read().invoices[savedIssue.invoiceId!]?.issue?.paper?.sha256, expectedComposite.sha256);
  assert.equal(billing.read().invoices[savedIssue.invoiceId!]?.issue?.paperStaged, undefined);
  const composite = result<DrawPaperFile>(call('paper.invoice', { invoiceId: savedIssue.invoiceId!, preview: true }));
  const packet = result<DrawPaperFile>(call('paper.draw', { jobId, drawId: 'second', preview: true }));
  assert.equal(composite.sha256, expectedComposite.sha256);

  // 3. Server read-only binding validation refuses date, tax-rate, and job-label mismatches.
  const storedFace = billing.read().invoices[savedIssue.invoiceId!]!.issue!.face;
  assert.throws(() => bindDrawInvoicePacket({ ...storedFace, issueDate: '2041-04-08' }, packet.preview!), /issueDate/);
  assert.throws(() => bindDrawInvoicePacket({ ...storedFace, taxRateBps: 900 }, packet.preview!), /taxRateBps/);
  assert.throws(() => bindDrawInvoicePacket(storedFace, { ...packet.preview!, subject: 'Wrong Job Label' }), /subject/);

  // 4. Interrupted post-commit void publication recovers on catchUpInvoicePapers, and hash drift refuses with 500.
  const realRename = fs.renameSync;
  const blockVoid = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.staging-invoice-')) throw new Error('Simulated void publish interruption');
    realRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    result(call('billing.void_invoice', {
      invoiceId: savedIssue.invoiceId!, baseRevision: 1, requestId: 'void-staged', reason: 'Synthetic void',
    }));
    assert.equal(billing.read().invoices[savedIssue.invoiceId!]?.void?.paperStaged, true);
  } finally {
    blockVoid.mock.restore();
    syncBuiltinESMExports();
  }
  const voidRef = billing.read().invoices[savedIssue.invoiceId!]!.void!.paper!;
  catchUpInvoicePapers(billing, (_id, error) => { throw error; });
  assert.equal(billing.read().invoices[savedIssue.invoiceId!]?.void?.paperStaged, undefined);
  assert.equal(result<PaperFile>(call('paper.invoice', { invoiceId: savedIssue.invoiceId! })).sha256, voidRef.sha256);

  // Hash drift on a Draw invoice never rerenders to a different hash.
  billing.write({ requestId: 'seed-draw-drift', contentHash: 'seed-draw-drift', meta: { actor, at: now(), operation: 'seed' } }, (db) => {
    const drifted = structuredClone(db.invoices[savedIssue.invoiceId!]!);
    drifted.invoiceId = 'drifted-draw-invoice';
    drifted.status = 'issued';
    drifted.void = null;
    drifted.issue!.paper = { sha256: '0'.repeat(64), previewSha256: '0'.repeat(64) };
    drifted.issue!.paperStaged = true;
    db.invoices[drifted.invoiceId] = drifted;
    return { subject: 'invoice:drifted-draw-invoice', revision: drifted.revision, data: null };
  });
  const driftRefused = call('paper.invoice', { invoiceId: 'drifted-draw-invoice' });
  assert.equal(httpStatus(driftRefused), 500);
  assert.ok(!driftRefused.ok && driftRefused.error.code === 'paper_file_damaged');

  // 5. Old pending preparedInvoice (without invoicePaper/invoiceLayout) finishes without creating a composite.
  const drawsPath = join(directory, 'draws.json');
  const drawsDb = JSON.parse(await readFile(drawsPath, 'utf8'));
  const oldPending = structuredClone(drawsDb.jobs[jobId].book.draws.find((d: { drawId: string }) => d.drawId === 'second'));
  oldPending.drawId = 'old-pending-draw';
  oldPending.issue.invoiceId = 'inv-old-pending-draw';
  oldPending.issue.preparedInvoice.sequence = 50;
  oldPending.issue.preparedInvoice.face.number = 'INV-0050';
  delete oldPending.issue.preparedInvoice.invoicePaper;
  delete oldPending.issue.preparedInvoice.invoiceLayout;
  drawsDb.jobs[jobId].book.draws.push(oldPending);
  await writeFile(drawsPath, JSON.stringify(drawsDb) + '\n');
  const caught = catchUpDrawInvoices(billing, draws, now());
  assert.deepEqual(caught.failed, []);
  assert.equal(caught.issued.some((item) => item.invoiceId === 'inv-old-pending-draw'), true);
  const oldInvoice = billing.read().invoices['inv-old-pending-draw']!;
  assert.equal(oldInvoice.issue?.paper, undefined);
  assert.equal(oldInvoice.issue?.invoiceLayout, undefined);
  assert.equal(httpStatus(call('paper.invoice', { invoiceId: 'inv-old-pending-draw' })), 404);
});
