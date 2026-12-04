import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildWaiverFixture, fixtureActor, fixtureClock, fixtureFacts, setWaiverFixtureWording, waiverResult } from '../checks/progress-waiver-fixture.ts';
import { backupManifest } from '../server/backup.ts';
import { billingStoreFor } from '../server/billing-store.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { httpStatus, type OperationAnswer } from '../server/operations.ts';
import { catchUpInvoicePapers } from '../server/paper-operations.ts';
import { keptPaperPaths, paperStore, stagedInvoicePaperPaths } from '../server/paper-store.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { frameProgressWaiver } from '../src/documents/progress-waiver-paper.ts';

const keep = 'paper.keep_progress_waiver';
const read = 'paper.progress_waiver';
const root = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function refusal(answer: OperationAnswer, code: string, status?: number) {
  assert.equal(answer.ok, false, code);
  if (!answer.ok) assert.equal(answer.error.code, code, answer.error.message);
  if (status) assert.equal(httpStatus(answer), status);
}

test('approved standalone field geometry, owner write, replay, exact kept HTTP/CLI/MCP and historical custody', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-waiver-agent-'));
  let store = createJobStore(directory);
  const fixture = buildWaiverFixture(store);
  const { invoiceId, jobId, drawId } = fixture;
  const invoiceInput = { invoiceId };
  const packetInput = { jobId, invoiceId, drawId };
  const invoiceBefore = fixture.call<PaperFile>('paper.invoice', invoiceInput);
  const packetBefore = fixture.call<PaperFile>('paper.draw', packetInput);
  const frame = frameProgressWaiver(fixtureFacts, { body: '[BODY SLOT]' }, {
    name: fixtureFacts.claimant, address: '', email: '', phone: '',
  }, 'INV-SAMPLE', 1);
  assert.deepEqual([frame.width, frame.height, frame.pages.length], [612, 792, 1]);
  assert.deepEqual(frame.pages[0]!.filter((command) => command.kind === 'rule').map(({ y }) => y), [71, 423.4, 536.4, 570.4, 768]);
  assert.ok(frame.pages[0]!.some((command) => command.kind === 'text' && command.value === '$125.00' && command.x === 146 && command.y === 439.4));

  setWaiverFixtureWording(store, 'ready');
  const offer = fixture.offer();
  assert.equal(offer.amountCents, 12500);
  assert.equal('payer' in offer.defaults, false);
  assert.equal('propertyOwner' in offer.defaults, false);
  assert.equal('throughDate' in offer.defaults, false);
  assert.equal(JSON.stringify(offer).includes('[BODY SLOT'), false);
  const request = fixture.confirm(offer);

  const server = createServer((req, res) => { void handleApi(store, req, res).catch((error: Error) => res.writeHead(500).end(error.message)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const mcp = new Client({ name: 'progress-waiver-test', version: '0.0.0' });
  t.after(async () => {
    await mcp.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { force: true, recursive: true });
  });
  const post = async (method: string, input: object, origin?: string) => {
    const response = await fetch(base + '/api/operations/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
      body: JSON.stringify({ actor: fixtureActor, input }),
    });
    return { status: response.status, answer: await response.json() as OperationAnswer };
  };
  await mcp.connect(new StdioClientTransport({ command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', base, '--actor-label', fixtureActor.label] }));
  const cli = async (method: string, input: object, extra: string[] = []) => {
    const result = await exec(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', method,
      '--api', base, '--actor-label', fixtureActor.label, '--input', JSON.stringify(input), ...extra], { cwd: root });
    return JSON.parse(result.stdout) as OperationAnswer;
  };

  refusal(fixture.raw(keep, request, false), 'forbidden', 403);
  assert.equal((await post(keep, request, 'https://foreign.example.invalid')).status, 403);
  const writes = await Promise.all([post(keep, request), post(keep, { ...request, payer: 'Different Example', requestId: 'competing-change' })]);
  assert.equal(writes.filter((item) => item.answer.ok).length, 1);
  const committed = billingStoreFor(store).read().invoices[invoiceId]!.progressWaiver!;
  assert.ok(committed);
  const winningRequest = committed.facts.payer === request.payer ? request : { ...request, payer: 'Different Example', requestId: 'competing-change' };
  assert.equal(committed.receipt, undefined);
  assert.equal(committed.selection.invoiceSha256, invoiceBefore.sha256);
  assert.equal(committed.selection.packetSha256, packetBefore.sha256);
  for (const failed of writes.filter(({ answer }) => !answer.ok)) refusal(failed.answer, 'waiver_already_kept', 409);
  const cliReplay = waiverResult<{ replayed: boolean; data: { paper: { sha256: string } } }>(await cli(keep, winningRequest));
  assert.equal(cliReplay.replayed, true);
  assert.equal(cliReplay.data.paper.sha256, committed.paper.sha256);
  const mcpReplay = await mcp.callTool({ name: 'paper_keep_progress_waiver', arguments: winningRequest });
  assert.deepEqual(waiverResult(mcpReplay.structuredContent as OperationAnswer), cliReplay);
  refusal(fixture.raw(keep, { ...winningRequest, payer: 'Changed after keep' }), 'request_id_reused');
  const untouchedStage = await readFile(join(directory, stagedInvoicePaperPaths(committed.paper.sha256).pdf));
  assert.equal(hash(untouchedStage), committed.paper.sha256);
  assert.ok(backupManifest(directory, fixtureClock()).entries.some((entry) => entry.path === keptPaperPaths(committed.paper.sha256).pdf));

  const file = waiverResult<PaperFile>((await post(read, invoiceInput)).answer);
  const actual = Buffer.from(file.bytesBase64, 'base64');
  assert.equal(hash(actual), file.sha256);
  assert.match(actual.toString('latin1'), /SYNTHETIC LAYOUT SAMPLE/);
  assert.match(actual.toString('latin1'), /OWNER/);
  assert.doesNotMatch(actual.toString('latin1'), /CONDITIONAL PROGRESS FIXTURE/);
  assert.equal((actual.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length, 1);
  const out = join(directory, 'synthetic-waiver.pdf');
  const cliRead = waiverResult<PaperFile>(await cli(read, invoiceInput, ['--out', out]));
  assert.equal(cliRead.sha256, file.sha256);
  assert.deepEqual(await readFile(out), actual);
  assert.deepEqual(waiverResult((await mcp.callTool({ name: 'paper_progress_waiver', arguments: invoiceInput })).structuredContent as OperationAnswer), file);
  assert.deepEqual(await readFile(join(directory, keptPaperPaths(file.sha256).pdf)), actual);
  assert.ok(backupManifest(directory, fixtureClock()).entries.some((entry) => entry.path === keptPaperPaths(file.sha256).pdf));
  setWaiverFixtureWording(store, 'ready', 'B');
  store = createJobStore(directory);
  assert.deepEqual(waiverResult((await post(read, invoiceInput)).answer), file);
  assert.deepEqual(fixture.call('paper.invoice', invoiceInput), invoiceBefore);
  assert.deepEqual(fixture.call('paper.draw', packetInput), packetBefore);
  const next = fixture.issue('next-progress');
  const nextPaper = fixture.call<PaperFile>('paper.invoice', { invoiceId: next });
  assert.doesNotMatch(Buffer.from(nextPaper.bytesBase64, 'base64').toString('latin1'), /SYNTHETIC LAYOUT SAMPLE|BODY SLOT/);
  const keptPath = join(directory, keptPaperPaths(file.sha256).pdf);
  await writeFile(keptPath, 'synthetic damage');
  refusal((await post(read, invoiceInput)).answer, 'paper_file_damaged', 500);
  assert.throws(() => backupManifest(directory, fixtureClock()), /missing or damaged/);
  await writeFile(keptPath, actual);
  const nextRevision = billingStoreFor(store).read().invoices[next]!.revision;
  fixture.call('billing.void_invoice', { invoiceId: next, baseRevision: nextRevision, requestId: 'void-next', reason: 'Synthetic correction' });
  fixture.call('draws.reopen_draw', { jobId, drawId: 'next-progress', baseRevision: (fixture.call('draws.get_book', { jobId })).revision,
    requestId: 'reopen-next' });
  const revision = billingStoreFor(store).read().invoices[invoiceId]!.revision;
  fixture.call('billing.void_invoice', { invoiceId, baseRevision: revision, requestId: 'void-first', reason: 'Synthetic correction' });
  assert.deepEqual(waiverResult((await post(read, invoiceInput)).answer), file);
});

test('progress waiver refuses missing, sample, unconfirmed, stale, invalid, damaged and ineligible inputs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-waiver-refusals-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const store = createJobStore(directory);
  const fixture = buildWaiverFixture(store);
  const { invoiceId, jobId } = fixture;
  refusal(fixture.raw(keep, fixture.confirm(fixture.offer())), 'wording_not_loaded');
  setWaiverFixtureWording(store, 'sample');
  refusal(fixture.raw(keep, fixture.confirm(fixture.offer())), 'wording_is_sample');
  setWaiverFixtureWording(store, 'ready');
  const request = fixture.confirm(fixture.offer());
  refusal(fixture.raw(keep, { ...request, confirmedPaid: undefined }), 'invalid_input');
  refusal(fixture.raw(keep, { ...request, confirmedPaid: false }), 'waiver_payment_unconfirmed');
  refusal(fixture.raw(keep, { ...request, amountCents: 12499 }), 'waiver_full_payment_required');
  refusal(fixture.raw(keep, { ...request, amountCents: 25000 }), 'waiver_full_payment_required');
  refusal(fixture.raw(keep, { ...request, invoiceIds: [invoiceId, 'another-invoice'] }), 'invalid_input');
  refusal(fixture.raw(keep, { ...request, amountCents: 12500.5 }), 'invalid_input');
  refusal(fixture.raw(keep, { ...request, throughDate: '2026-11-31' }), 'invalid_input');
  refusal(fixture.raw(keep, { ...request, throughDate: '2026-12-05' }), 'invalid_input');
  refusal(fixture.raw(keep, { ...request, executionDate: '2026-12-05' }), 'invalid_input');
  refusal(fixture.raw(keep, { ...request, payer: '   ' }), 'invalid_input');
  refusal(fixture.raw(keep, { ...request, propertyOwner: 'First\nSecond' }), 'invalid_input');
  refusal(fixture.raw(keep, { ...request, payer: 'Example 🌲' }), 'waiver_layout_invalid');
  refusal(fixture.raw(keep, { ...request, invoiceId: 'wrong' }), 'unknown_invoice');
  for (const delta of [{ baseRevision: 99 }, { packetDigest: '1'.repeat(64) }, { invoiceSha256: '2'.repeat(64) }, { drawId: 'other' }]) {
    refusal(fixture.raw(keep, { ...request, ...delta }), 'waiver_confirmation_changed');
  }
  setWaiverFixtureWording(store, 'ready', 'new');
  refusal(fixture.raw(keep, request), 'waiver_confirmation_changed');
  const current = fixture.confirm(fixture.offer());
  const path = join(directory, keptPaperPaths(current.packetSha256).pdf);
  const bytes = await readFile(path);
  await writeFile(path, 'damaged source PDF');
  refusal(fixture.raw(keep, current), 'paper_file_damaged');
  await writeFile(path, bytes);
  const invoice = billingStoreFor(store).read().invoices[invoiceId]!;
  assert.equal(invoice.progressWaiver, undefined);
  const foreignJob = 'SYN-FOREIGN-RECEIPT';
  fixture.call('job.create', { jobId: foreignJob, customerName: 'Different Example', siteLabel: '1 Sample Road' });
  const file = Buffer.from('Neutral synthetic receipt token');
  const document = { documentId: 'synthetic-receipt', name: 'synthetic-receipt.txt', mediaType: 'text/plain', bytesBase64: file.toString('base64') };
  fixture.call('document.attach', { ...document, jobId: foreignJob, baseRevision: 1, requestId: 'foreign-receipt' });
  refusal(fixture.raw(keep, { ...current, receiptDocumentId: document.documentId, receiptSha256: hash(file) }), 'unknown_document');
  fixture.call('document.attach', { ...document, jobId, baseRevision: store.readJob(jobId)!.revision, requestId: 'local-receipt' });
  refusal(fixture.raw(keep, { ...current, receiptDocumentId: document.documentId, receiptSha256: '1'.repeat(64) }), 'waiver_receipt_changed');
  fixture.call(keep, { ...current, receiptDocumentId: document.documentId, receiptSha256: hash(file) });
  assert.deepEqual(billingStoreFor(store).read().invoices[invoiceId]!.progressWaiver!.receipt, { documentId: document.documentId, sha256: hash(file) });
  assert.deepEqual(store.readDocument(jobId, document.documentId)?.bytes, file);

  const billing = billingStoreFor(store);
  const finalId = fixture.issue('synthetic-final', 12500, true);
  refusal(fixture.raw(read, { invoiceId: finalId, offer: true }), 'waiver_source_ineligible');
  refusal(fixture.raw(keep, { ...current, requestId: 'never-keep-final', invoiceId: finalId }), 'waiver_source_ineligible');
  for (const [suffix, update] of [
    ['draft', (candidate: typeof invoice) => { candidate.status = 'draft'; }],
    ['void', (candidate: typeof invoice) => { candidate.status = 'void'; }],
    ['zero', (candidate: typeof invoice) => { candidate.issue!.face.totalCents = 0; }],
  ] as const) {
    billing.write({ requestId: 'seed-' + suffix, contentHash: suffix, meta: { actor: fixtureActor, at: fixtureClock(), operation: 'fixture' } }, (db) => {
      update(db.invoices[invoiceId]!);
      delete db.invoices[invoiceId]!.progressWaiver;
      return { subject: invoiceId, revision: invoice.revision, data: null };
    });
    if (suffix === 'zero') {
      billing.write({ requestId: 'restore-issued-flag', contentHash: 'restore', meta: { actor: fixtureActor, at: fixtureClock(), operation: 'fixture' } }, (db) => {
        db.invoices[invoiceId]!.status = 'issued';
        return { subject: invoiceId, revision: invoice.revision, data: null };
      });
    }
    refusal(fixture.raw(read, { invoiceId, offer: true }), 'waiver_source_ineligible');
    refusal(fixture.raw(keep, { ...current, requestId: 'never-keep-' + suffix }), 'waiver_source_ineligible');
  }
});

test('a verified held Draw invoice stage refuses waiver confirmation as retryable without writing and replays exactly after recovery', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-waiver-held-composite-'));
  let store = createJobStore(directory);
  const rename = fs.renameSync;
  let attempts = 0;
  fs.renameSync = (from, to) => {
    if (typeof from === 'string' && typeof to === 'string' && dirname(from) === join(directory, 'paper')
        && basename(from).startsWith('.staging-invoice-') && /^[a-f0-9]{64}$/.test(basename(to))) {
      attempts += 1;
      throw Object.assign(new Error('Synthetic held invoice publication'), { code: 'EBUSY' });
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  const release = () => { fs.renameSync = rename; syncBuiltinESMExports(); };
  t.after(release);
  const fixture = buildWaiverFixture(store, { readComposite: false });
  setWaiverFixtureWording(store, 'ready');
  assert.ok(attempts > 0, 'ordinary issue tried to publish the committed invoice stage');
  const { invoiceId, drawId, jobId } = fixture;
  const invoice = billingStoreFor(store).read().invoices[invoiceId]!;
  const source = invoice.issue!;
  assert.equal(source.paperStaged, true);
  const composite = source.paper!;
  const book = drawsStoreFor(store).read(jobId)!;
  const draw = book.book.draws.find((entry) => entry.drawId === drawId)!;
  const packet = draw.issue!.paper!;
  const seededWording = billingStoreFor(store).wording.read(fixtureClock()).papers['waiver.unconditional_progress']!;
  const request = {
    invoiceId, drawId, jobId, baseRevision: invoice.revision, drawRevision: book.revision,
    faceDigest: source.digest, packetDigest: draw.issue!.snapshot.digest, invoiceSha256: composite.sha256, packetSha256: packet.sha256,
    ...fixtureFacts, confirmedPaid: true, wordingSha256: seededWording.sha256, requestId: 'held-then-retry',
  };
  const staged = stagedInvoicePaperPaths(composite.sha256);
  const stagePdf = join(directory, staged.pdf);
  const stageMeta = join(directory, staged.metadata);
  const stageBytes = await readFile(stagePdf);
  const metadata = await readFile(stageMeta);
  const ledger = await readFile(join(directory, 'billing.json'));
  const drawLedger = await readFile(join(directory, 'draws.json'));
  const packetPath = join(directory, keptPaperPaths(packet.sha256).pdf);
  const packetBytes = await readFile(packetPath);
  assert.equal(hash(stageBytes), composite.sha256);
  paperStore(directory).verifyStagedInvoice(composite);

  const server = createServer((req, res) => { void handleApi(store, req, res).catch(() => res.writeHead(500).end()); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const mcp = new Client({ name: 'held-waiver-test', version: '0.0.0' });
  t.after(async () => {
    await mcp.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { force: true, recursive: true });
  });

  const post = async (method: string, input: object) => {
    const response = await fetch(base + '/api/operations/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor: fixtureActor, input }),
    });
    const answer = await response.json() as OperationAnswer;
    assert.equal(response.status, httpStatus(answer));
    return answer;
  };
  for (const [name, input] of [[read, { invoiceId, offer: true }], [keep, request], ['paper.invoice', { invoiceId }]] as const) {
    const refused = await post(name, input);
    refusal(refused, 'paper_not_saved', 503);
    assert.ok(!refused.ok && !refused.error.message.includes(directory));
  }
  assert.deepEqual(await readFile(stagePdf), stageBytes);
  assert.deepEqual(await readFile(stageMeta), metadata);
  assert.deepEqual(await readFile(join(directory, 'billing.json')), ledger);
  assert.deepEqual(await readFile(join(directory, 'draws.json')), drawLedger);
  assert.deepEqual(await readFile(packetPath), packetBytes);
  assert.equal(billingStoreFor(store).read().requests[request.requestId], undefined);
  assert.equal(billingStoreFor(store).read().invoices[invoiceId]!.progressWaiver, undefined);

  await writeFile(stagePdf, 'Damaged synthetic stage');
  refusal(await post(read, { invoiceId, offer: true }), 'paper_file_damaged', 500);
  refusal(await post(keep, request), 'paper_file_damaged', 500);
  await rm(stagePdf);
  refusal(await post(read, { invoiceId, offer: true }), 'paper_file_damaged', 500);
  refusal(await post(keep, request), 'paper_file_damaged', 500);
  await writeFile(stagePdf, stageBytes);
  assert.deepEqual(await readFile(join(directory, 'billing.json')), ledger);

  release();
  store = createJobStore(directory);
  const failures: unknown[] = [];
  catchUpInvoicePapers(billingStoreFor(store), (_invoiceId, error) => failures.push(error));
  assert.deepEqual(failures, []);
  const published = await readFile(join(directory, keptPaperPaths(composite.sha256).pdf));
  assert.deepEqual(published, stageBytes);
  assert.deepEqual(await readFile(packetPath), packetBytes);
  const ready = waiverResult<{ selection: { invoiceSha256: string; baseRevision: number } }>(await post(read, { invoiceId, offer: true }));
  assert.equal(ready.selection.invoiceSha256, composite.sha256);
  assert.equal(ready.selection.baseRevision, invoice.revision);
  type KeptAnswer = { replayed: boolean; data: { paper: { sha256: string } } };
  const kept = waiverResult<KeptAnswer>(await post(keep, request));
  assert.equal(kept.replayed, false);
  const replay = waiverResult<KeptAnswer>(await post(keep, request));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data, kept.data);

  const out = join(directory, 'held-waiver.pdf');
  const cli = await exec(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', read, '--api', base,
    '--invoiceId', invoiceId, '--out', out], { cwd: root });
  assert.equal(waiverResult<PaperFile>(JSON.parse(cli.stdout)).sha256, kept.data.paper.sha256);
  await mcp.connect(new StdioClientTransport({ command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', base, '--actor-label', fixtureActor.label] }));
  const mcpReplay = await mcp.callTool({ name: 'paper_keep_progress_waiver', arguments: request });
  assert.deepEqual(waiverResult(mcpReplay.structuredContent as OperationAnswer), replay);
  const mcpRead = await mcp.callTool({ name: 'paper_progress_waiver', arguments: { invoiceId } });
  const bytes = Buffer.from(waiverResult<PaperFile>(mcpRead.structuredContent as OperationAnswer).bytesBase64, 'base64');
  assert.equal(hash(bytes), kept.data.paper.sha256);
  assert.deepEqual(bytes, await readFile(out));
  assert.deepEqual(await readFile(join(directory, keptPaperPaths(composite.sha256).pdf)), stageBytes);
  assert.deepEqual(await readFile(packetPath), packetBytes);
});
