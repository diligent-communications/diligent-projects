import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fsSync, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, type PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { authorization, workedDrawPaper } from '../checks/draw-paper-fixture.ts';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import type { BackupManifest } from '../server/backup.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { runOperation } from '../server/operations.ts';
import { saveFileOutput } from './file-output.ts';
import { mcpStdioMessageLimit } from './mcp.ts';

const exec = promisify(execFile);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('the real CLI and MCP read the same backup through the local API', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'projects-backup-agent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createJobStore(join(root, 'data'));
  assert.equal(runOperation(store, 'job.create', {
    jobId: 'SYN-BACKUP-CLI', customerName: 'Synthetic Customer', siteLabel: 'Synthetic Sheet',
  }, { kind: 'person' }).ok, true);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch(() => { response.writeHead(500); response.end(); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = 'http://127.0.0.1:' + address.port;
  const cli = (...args: string[]) => exec(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', 'backup.export', '--api', api, ...args]);
  const dest = join(root, 'backup.zip');
  const output = await cli('--out', dest);
  const saved = JSON.parse(output.stdout);
  assert.equal(saved.ok, true);
  const archive = readFileSync(dest);
  assert.deepEqual(saved.result, {
    path: dest, byteLength: archive.length, sha256: digest(archive),
    counts: { jobs: 1, schedules: 0, drawBooks: 0, invoices: 0, customers: 0, files: 0 },
  });
  const paths = process.platform === 'win32' ? execFileSync('tar.exe', ['-tf', dest], { encoding: 'utf8' })
    : execFileSync('unzip', ['-Z1', dest], { encoding: 'utf8' });
  assert.deepEqual(paths.trim().split(/\r?\n/), ['backup.json', 'jobs.json']);
  await assert.rejects(cli('--out', dest), {
    code: 1, stderr: 'file_exists: The output file already exists: ' + dest + '. --out refuses to overwrite it.\n',
  });
  assert.deepEqual(readFileSync(dest), archive);
  assert.deepEqual(readdirSync(root).sort(), ['backup.zip', 'data']);
  const manifest = JSON.parse((await cli()).stdout).result as BackupManifest;
  assert.deepEqual(manifest.counts, saved.result.counts);
  assert.equal(Object.hasOwn(manifest, 'bytesBase64'), false);

  const tampered = Buffer.from(archive);
  const entryOffset = tampered.indexOf('{"jobs":');
  assert.ok(entryOffset > 0);
  tampered[entryOffset] = '['.charCodeAt(0);
  const corrupt = join(root, 'corrupt.zip');
  await assert.rejects(saveFileOutput(corrupt, false, async () => null, async () => new Response(tampered)), { code: 'file_unverified' });
  assert.deepEqual(readdirSync(root).sort(), ['backup.zip', 'data']);

  const client = new Client({ name: 'synthetic-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
    maxBufferSize: mcpStdioMessageLimit,
  });
  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools;
    for (const name of ['backup_export', 'backup_read_entry']) {
      assert.equal(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
    }
    const result = await client.callTool({ name: 'backup_export', arguments: {} });
    const remote = (result.structuredContent as { result: BackupManifest }).result;
    assert.deepEqual({ ...remote, madeAt: manifest.madeAt }, manifest);
    const { path, sha256, byteLength } = remote.entries[0]!;
    const read = await client.callTool({ name: 'backup_read_entry', arguments: { path, sha256 } });
    assert.equal(read.isError, false);
    const got = (read.structuredContent as { result: { bytesBase64: string } }).result;
    const bytes = Buffer.from(got.bytesBase64, 'base64');
    assert.equal(bytes.length, byteLength);
    assert.equal(digest(bytes), sha256);
    assert.deepEqual(bytes, readFileSync(join(store.directory, path)));
  } finally {
    await client.close();
  }
});

test('file output verifies the generic file contract and only replaces on an explicit overwrite', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'projects-file-output-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, 'document.pdf');
  const bytes = Buffer.from('Synthetic file bytes');
  const file = { bytesBase64: bytes.toString('base64'), byteLength: bytes.length, sha256: digest(bytes) };
  await assert.rejects(saveFileOutput(dest, false, async () => ({ ...file, byteLength: 1 })), { code: 'file_unverified' });
  assert.deepEqual(readdirSync(root), []);
  await saveFileOutput(dest, false, async () => file);
  await assert.rejects(saveFileOutput(dest, true, async () => ({ ...file, sha256: 'bad' })), { code: 'file_unverified' });
  assert.deepEqual(readFileSync(dest), bytes);
  const next = Buffer.from('replacement');
  await saveFileOutput(dest, true, async () => ({ bytesBase64: next.toString('base64'), byteLength: next.length, sha256: digest(next) }));
  assert.deepEqual(readFileSync(dest), next);
  assert.deepEqual(readdirSync(root), ['document.pdf']);
});

test('file output falls back to an exclusive copy when the filesystem refuses hard links', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'projects-file-copy-'));
  const dest = join(root, 'document.pdf');
  const raced = join(root, 'raced.pdf');
  const existing = Buffer.from('Synthetic file created by another writer');
  const attempts = t.mock.method(fs, 'link', async (_source: PathLike, target: PathLike) => {
    if (target === raced) writeFileSync(raced, existing, { flag: 'wx' });
    throw Object.assign(new Error('Hard links are unsupported'), { code: 'EPERM', syscall: 'link' });
  });
  const openRead = fsSync.createReadStream;
  let failCopy = false;
  const brokenCopy = t.mock.method(fsSync, 'createReadStream', (...args: Parameters<typeof openRead>) => {
    const stream = openRead(...args);
    if (failCopy) {
      stream.once('data', () => stream.destroy(Object.assign(new Error('Synthetic copy failure'), { code: 'ENOSPC', syscall: 'write' })));
    }
    return stream;
  });
  syncBuiltinESMExports();
  t.after(() => {
    attempts.mock.restore();
    brokenCopy.mock.restore();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });

  const bytes = Buffer.from('Synthetic file bytes');
  const getFile = async () => ({ bytesBase64: bytes.toString('base64'), byteLength: bytes.length, sha256: digest(bytes) });
  await saveFileOutput(dest, false, getFile);
  assert.deepEqual(readFileSync(dest), bytes);
  await assert.rejects(saveFileOutput(dest, false, getFile), { code: 'file_exists' });
  await assert.rejects(saveFileOutput(raced, false, getFile), { code: 'file_exists' });
  assert.equal(attempts.mock.callCount(), 2);
  assert.deepEqual(readFileSync(dest), bytes);
  assert.deepEqual(readFileSync(raced), existing);
  const unwritable = join(root, 'missing-directory', 'backup.zip');
  await assert.rejects(saveFileOutput(unwritable, false, getFile), {
    code: 'file_destination_unwritable', message: 'Could not write the output file to ' + unwritable + '.',
  });
  failCopy = true;
  const interrupted = join(root, 'interrupted.pdf');
  await assert.rejects(saveFileOutput(interrupted, false, getFile), {
    code: 'file_destination_unwritable', message: 'Could not write the output file to ' + interrupted + '.',
  });
  assert.equal(attempts.mock.callCount(), 3);
  assert.deepEqual(readdirSync(root).sort(), ['document.pdf', 'raced.pdf']);
});

test('real CLI and MCP share exact standalone invoice backup bytes and refuse incomplete paper by name', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'projects-backup-standalone-agent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createJobStore(join(root, 'data'));
  const actor = { kind: 'person' } as const;
  const now = () => '2041-04-08T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => {
    const answer = runOperation(store, name, input, actor, now);
    assert.equal(answer.ok, true, answer.ok ? '' : answer.error.code + ': ' + answer.error.message);
    return answer.result;
  };
  call('billing.update_settings', {
    baseRevision: 1, requestId: 'seller',
    business: {
      name: 'Søren Builders 築', address: '100 Main St', phone: '555-0100', email: 'desk@example.invalid',
      website: 'https://example.invalid',
    },
  });
  call('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'José 田中' });
  call('billing.create_invoice', { requestId: 'draft', invoiceId: 'inv-backup', customerId: 'buyer' });
  call('billing.put_invoice_line', {
    requestId: 'line', invoiceId: 'inv-backup', baseRevision: 1,
    line: { lineId: 'line-1', description: 'Phase 1 façade work', amountCents: 150_00 },
  });
  call('billing.update_invoice', { requestId: 'rate', invoiceId: 'inv-backup', baseRevision: 2, changes: { taxRateBps: 850 } });
  call('billing.issue_invoice', { requestId: 'issue', invoiceId: 'inv-backup', baseRevision: 3, issueDate: '2041-04-08' });
  const issuedPaper = call('paper.invoice', { invoiceId: 'inv-backup' }) as { sha256: string; bytesBase64: string };
  call('billing.void_invoice', { requestId: 'void', invoiceId: 'inv-backup', baseRevision: 4, reason: 'Synthetic void' });
  const voidPaper = call('paper.invoice', { invoiceId: 'inv-backup' }) as { sha256: string; bytesBase64: string };
  assert.notEqual(issuedPaper.sha256, voidPaper.sha256);

  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch(() => { response.writeHead(500); response.end(); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = 'http://127.0.0.1:' + address.port;
  const runCli = (...args: string[]) => exec(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', ...args, '--api', api]);

  const cliPdfPath = join(root, 'void.pdf');
  await runCli('paper.invoice', '--input', JSON.stringify({ invoiceId: 'inv-backup' }), '--out', cliPdfPath);
  const cliPdfBytes = readFileSync(cliPdfPath);
  assert.equal(digest(cliPdfBytes), voidPaper.sha256);
  assert.deepEqual(cliPdfBytes, Buffer.from(voidPaper.bytesBase64, 'base64'));

  const zipPath = join(root, 'backup.zip');
  const zipSaved = JSON.parse((await runCli('backup.export', '--out', zipPath)).stdout);
  assert.equal(zipSaved.ok, true);
  assert.equal(zipSaved.result.counts.files, 4);
  const httpZipPath = join(root, 'http-backup.zip');
  writeFileSync(httpZipPath, Buffer.from(await (await fetch(api + '/api/backup')).arrayBuffer()));
  const extractZip = (archivePath: string, name: string) => {
    const dest = join(root, name);
    fsSync.mkdirSync(dest, { recursive: true });
    if (process.platform === 'win32') execFileSync('tar.exe', ['-xf', archivePath, '-C', dest]);
    else execFileSync('unzip', ['-q', archivePath, '-d', dest]);
    return dest;
  };
  const cliExtracted = extractZip(zipPath, 'extracted-cli');
  const httpExtracted = extractZip(httpZipPath, 'extracted-http');
  for (const expected of [issuedPaper, voidPaper]) {
    const expectedBytes = Buffer.from(expected.bytesBase64, 'base64');
    const entryPath = join('paper', expected.sha256, 'file.pdf');
    assert.deepEqual(readFileSync(join(cliExtracted, entryPath)), expectedBytes);
    assert.deepEqual(readFileSync(join(httpExtracted, entryPath)), expectedBytes);
  }

  const client = new Client({ name: 'synthetic-standalone-backup', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
    maxBufferSize: mcpStdioMessageLimit,
  });
  await client.connect(transport);
  try {
    const manifestCall = await client.callTool({ name: 'backup_export', arguments: {} });
    assert.equal(manifestCall.isError, false);
    const manifest = (manifestCall.structuredContent as { result: BackupManifest }).result;
    assert.equal(manifest.counts.files, 4);
    for (const expected of [issuedPaper, voidPaper]) {
      const path = 'paper/' + expected.sha256 + '/file.pdf';
      const entry = manifest.entries.find((item) => item.path === path);
      assert.ok(entry);
      const read = await client.callTool({ name: 'backup_read_entry', arguments: { path, sha256: entry.sha256 } });
      assert.equal(read.isError, false);
      const bytes = Buffer.from((read.structuredContent as { result: { bytesBase64: string } }).result.bytesBase64, 'base64');
      assert.equal(digest(bytes), expected.sha256);
      assert.deepEqual(bytes, Buffer.from(expected.bytesBase64, 'base64'));
    }

    // Removing a kept standalone invoice PDF triggers an actionable named incomplete response across HTTP, CLI and MCP.
    rmSync(join(store.directory, 'paper', issuedPaper.sha256, 'file.pdf'));
    const httpRefused = await fetch(api + '/api/backup');
    assert.equal(httpRefused.status, 503);
    const httpBody = await httpRefused.json() as { error: string; code: string; reason: string };
    assert.equal(httpBody.code, 'backup_incomplete_invoice_paper');
    assert.equal(httpBody.error, 'backup_incomplete_invoice_paper');
    assert.match(httpBody.reason, /INV-0001/);

    const refusedZip = join(root, 'refused.zip');
    await assert.rejects(runCli('backup.export', '--out', refusedZip), (error: { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr ?? '', /backup_incomplete_invoice_paper/);
      return true;
    });
    assert.equal(fsSync.existsSync(refusedZip), false);

    const mcpRefused = await client.callTool({ name: 'backup_export', arguments: {} });
    assert.equal(mcpRefused.isError, true);
    const mcpError = (mcpRefused.structuredContent as { error: { code: string } }).error;
    assert.equal(mcpError.code, 'backup_incomplete_invoice_paper');
  } finally {
    await client.close();
  }
});

test('real CLI and MCP share exact Draw composite backup bytes and refuse incomplete composite paper by name', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'projects-backup-draw-composite-agent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createJobStore(join(root, 'data'));
  const actor = { kind: 'person' } as const;
  const now = () => '2041-04-08T12:00:00.000Z';
  const call = (name: string, input: Record<string, unknown>) => {
    const answer = runOperation(store, name, input, actor, now);
    assert.equal(answer.ok, true, answer.ok ? '' : answer.error.code + ': ' + answer.error.message);
    return answer.result;
  };
  const { progress } = workedDrawPaper();
  const jobId = progress.jobId;
  call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Main St' });
  call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness });
  call('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'José 田中', billingAddress: '10 Oak St' });
  call('documents.load_wording', {
    baseRevision: 1, requestId: 'wording',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', sample: false, papers: { 'draw.authorization': { body: authorization.body } } },
  });
  drawsStoreFor(store).create(jobId, { requestId: 'seed', contentHash: 'seed', meta: { actor, operation: 'seed', at: now() } },
    () => ({ book: progress, data: null }));
  const { invoice } = call('draws.issue_draw', {
    jobId, drawId: 'second', baseRevision: 1, requestId: 'issue-draw', issueDate: '2041-04-08', billToCustomerId: 'buyer',
  }) as { invoice: { invoiceId: string } };
  const issuedComposite = call('paper.invoice', { invoiceId: invoice.invoiceId }) as { sha256: string; bytesBase64: string };
  const issuedPacket = call('paper.draw', { jobId, drawId: 'second' }) as { sha256: string; bytesBase64: string };
  call('billing.void_invoice', { invoiceId: invoice.invoiceId, baseRevision: 1, requestId: 'void-draw', reason: 'Synthetic void' });
  const voidComposite = call('paper.invoice', { invoiceId: invoice.invoiceId }) as { sha256: string; bytesBase64: string };
  const voidPacket = call('paper.draw', { jobId, drawId: 'second', invoiceId: invoice.invoiceId }) as { sha256: string; bytesBase64: string };
  assert.equal(new Set([issuedComposite.sha256, issuedPacket.sha256, voidComposite.sha256, voidPacket.sha256]).size, 4);

  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch(() => { response.writeHead(500); response.end(); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = 'http://127.0.0.1:' + address.port;
  const runCli = (...args: string[]) => exec(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', ...args, '--api', api]);

  const cliPdfPath = join(root, 'void-draw-composite.pdf');
  await runCli('paper.invoice', '--input', JSON.stringify({ invoiceId: invoice.invoiceId }), '--out', cliPdfPath);
  assert.deepEqual(readFileSync(cliPdfPath), Buffer.from(voidComposite.bytesBase64, 'base64'));

  const zipPath = join(root, 'draw-backup.zip');
  const zipSaved = JSON.parse((await runCli('backup.export', '--out', zipPath)).stdout);
  assert.equal(zipSaved.ok, true);
  assert.equal(zipSaved.result.counts.files, 8);
  const extracted = join(root, 'extracted-draw');
  fsSync.mkdirSync(extracted, { recursive: true });
  if (process.platform === 'win32') execFileSync('tar.exe', ['-xf', zipPath, '-C', extracted]);
  else execFileSync('unzip', ['-q', zipPath, '-d', extracted]);
  for (const expected of [issuedComposite, issuedPacket, voidComposite, voidPacket]) {
    assert.deepEqual(readFileSync(join(extracted, 'paper', expected.sha256, 'file.pdf')), Buffer.from(expected.bytesBase64, 'base64'));
  }

  const client = new Client({ name: 'synthetic-draw-composite-backup', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
    maxBufferSize: mcpStdioMessageLimit,
  });
  await client.connect(transport);
  try {
    const manifest = ((await client.callTool({ name: 'backup_export', arguments: {} })).structuredContent as { result: BackupManifest }).result;
    assert.equal(manifest.counts.files, 8);
    for (const expected of [issuedComposite, issuedPacket, voidComposite, voidPacket]) {
      const path = 'paper/' + expected.sha256 + '/file.pdf';
      const read = await client.callTool({ name: 'backup_read_entry', arguments: { path, sha256: expected.sha256 } });
      assert.equal(read.isError, false);
      const bytes = Buffer.from((read.structuredContent as { result: { bytesBase64: string } }).result.bytesBase64, 'base64');
      assert.deepEqual(bytes, Buffer.from(expected.bytesBase64, 'base64'));
    }

    // Removing the kept original Draw composite PDF refuses HTTP, CLI and MCP backups with 503 naming INV-0001.
    rmSync(join(store.directory, 'paper', issuedComposite.sha256, 'file.pdf'));
    const httpRefused = await fetch(api + '/api/backup');
    assert.equal(httpRefused.status, 503);
    const httpBody = await httpRefused.json() as { error: string; code: string; reason: string };
    assert.equal(httpBody.code, 'backup_incomplete_invoice_paper');
    assert.match(httpBody.reason, /INV-0001/);

    const refusedZip = join(root, 'refused-draw.zip');
    await assert.rejects(runCli('backup.export', '--out', refusedZip), (error: { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr ?? '', /backup_incomplete_invoice_paper/);
      return true;
    });
    assert.equal(fsSync.existsSync(refusedZip), false);

    const mcpRefused = await client.callTool({ name: 'backup_export', arguments: {} });
    assert.equal(mcpRefused.isError, true);
    assert.equal((mcpRefused.structuredContent as { error: { code: string } }).error.code, 'backup_incomplete_invoice_paper');
  } finally {
    await client.close();
  }
});
