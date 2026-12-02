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
import type { BackupManifest } from '../server/backup.ts';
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
