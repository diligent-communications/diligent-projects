import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { authorization, workedDrawPaper } from '../checks/draw-paper-fixture.ts';
import { billingStoreFor } from '../server/billing-store.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../server/operations.ts';
import { catchUpStandalonePapers } from '../server/paper-operations.ts';
import { makeGolden, sampleBusiness } from '../checks/paper-fixture.ts';
import { verifyFace } from '../src/billing/engine.ts';
import { invoiceTextMode } from '../src/documents/invoice-paper.ts';
import type { DrawPaperFile, PaperFile } from '../src/documents/paper.ts';
import { backupManifest } from '../server/backup.ts';
import { framePaper } from '../src/documents/paper-frame.ts';
import { verifyPacket } from '../src/draws/packet.ts';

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
  const ledgerTemp = join(directory, 'billing.json.tmp');
  await mkdir(ledgerTemp);
  assert.throws(() => call('billing.issue_invoice', issue), { code: 'EISDIR' });
  assert.equal(billing.read().invoices[input.invoiceId]?.status, 'draft');
  assert.equal(billing.read().settings.nextNumber, 1);
  assert.ok(inventory().leftOut.some((path) => /paper\/\.staging-invoice-[a-f0-9]{64}/.test(path)));
  assert.deepEqual(keptPaths(), []);
  assert.match(result<PaperFile>(call('paper.invoice', input)).fileName, /^draft-/);
  await rmdir(ledgerTemp);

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
