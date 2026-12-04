import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { billingStoreFor } from './billing-store.ts';
import { OperationFailure } from './catalog.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';
import { catchUpInvoicePapers, finishInvoicePaper } from './paper-operations.ts';
import { keptPaperPaths, stagedInvoicePaperPaths } from './paper-store.ts';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const actor = { kind: 'agent', label: 'Synthetic held invoice paper' } as const;

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as T;
}

/**
 * A synthetic standalone invoice that is issued (committed, numbered) while its kept PDF is still the verified stage
 * `paper/.staging-invoice-<sha>`: the first canonical publication after commit is interrupted by a plain error, which
 * the issue swallows by design.
 */
function issuedWithStagedPaper(t: TestContext, invoiceId = 'held-invoice') {
  const directory = mkdtempSync(join(tmpdir(), 'projects-invoice-held-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const billing = billingStoreFor(store);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, () => '2041-04-07T12:00:00.000Z');
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));
  ok(call('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Synthetic Buyer' }));
  ok(call('billing.create_invoice', { invoiceId, requestId: 'draft', customerId: 'buyer' }));
  ok(call('billing.put_invoice_line', { invoiceId, baseRevision: 1, requestId: 'line', line: { lineId: 'a', description: 'Synthetic panel', amountCents: 12_345 } }));
  ok(call('billing.update_invoice', { invoiceId, baseRevision: 2, requestId: 'rate', changes: { taxRateBps: 0 } }));
  const realRename = fs.renameSync;
  const interrupted = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.staging-invoice-')) throw new Error('Synthetic interruption after the issue committed');
    realRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    ok(call('billing.issue_invoice', { invoiceId, baseRevision: 3, requestId: 'issue', issueDate: '2041-04-07' }));
  } finally {
    interrupted.mock.restore();
    syncBuiltinESMExports();
  }
  const invoice = billing.read().invoices[invoiceId]!;
  assert.equal(invoice.status, 'issued');
  assert.equal(invoice.issue?.paperStaged, true);
  const sha256 = invoice.issue!.paper!.sha256;
  const staged = stagedInvoicePaperPaths(sha256);
  const canonical = keptPaperPaths(sha256);
  assert.equal(existsSync(join(directory, staged.pdf)), true);
  assert.equal(existsSync(join(directory, canonical.pdf)), false);
  return {
    directory, store, billing, call, invoiceId, sha256, staged, canonical,
    canonicalDir: join(directory, 'paper', sha256),
    billingBytes: () => readFileSync(join(directory, 'billing.json')),
    stagedBytes: () => ({ pdf: readFileSync(join(directory, staged.pdf)), metadata: readFileSync(join(directory, staged.metadata)) }),
  };
}

/** Holds every canonical publication of `canonicalDir` with a raw sharing-class rename error, counting the attempts. */
function holdPublication(t: TestContext, canonicalDir: string, code: 'EPERM' | 'EBUSY' | 'EACCES' | 'EIO') {
  const error = Object.assign(new Error(`${code}: synthetic hold, rename '${canonicalDir}.staged' -> '${canonicalDir}'`), { code, syscall: 'rename' });
  const realRename = fs.renameSync;
  const held = { attempts: 0, error, release: () => {} };
  const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === canonicalDir) {
      held.attempts += 1;
      throw error;
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  held.release = () => {
    mock.mock.restore();
    syncBuiltinESMExports();
  };
  return held;
}

function assertPathFree(text: string, directory: string) {
  assert.equal(text.includes(directory), false);
  assert.equal(text.includes('.staging-invoice-'), false);
  assert.equal(/rename|EPERM:|EBUSY:|EACCES:/.test(text), false);
}

test('a held publication of a committed invoice PDF answers paper.invoice with 503 paper_not_saved, keeps the cause, the stage and the record, then reads the exact kept bytes', (t) => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES'] as const) {
    const env = issuedWithStagedPaper(t, `held-${code.toLowerCase()}`);
    const billingBefore = env.billingBytes();
    const stagedBefore = env.stagedBytes();
    const held = holdPublication(t, env.canonicalDir, code);
    try {
      // Direct finish: the bounded schedule is unchanged (5 attempts) and the raw rename error stays as the cause.
      assert.throws(() => finishInvoicePaper(env.billing, env.billing.read().invoices[env.invoiceId]!), (error: unknown) => {
        assert.ok(error instanceof OperationFailure);
        assert.equal(error.code, 'paper_not_saved');
        assert.equal((error as Error & { cause?: unknown }).cause, held.error);
        assert.deepEqual(error.details, { invoiceId: env.invoiceId, reason: code });
        assertPathFree(error.message, env.directory);
        return true;
      });
      assert.equal(held.attempts, 5);

      const refused = env.call('paper.invoice', { invoiceId: env.invoiceId });
      assert.equal(held.attempts, 10);
      assert.equal(refused.ok, false);
      assert.equal(refused.error.code, 'paper_not_saved');
      assert.match(refused.error.message, /^The invoice is recorded\./);
      assert.equal(httpStatus(refused), 503);
      assertPathFree(JSON.stringify(refused), env.directory);

      // Startup catch-up reports the same refusal and keeps going.
      const reported: unknown[] = [];
      catchUpInvoicePapers(env.billing, (_invoiceId, error) => reported.push(error));
      assert.equal(reported.length, 1);
      assert.equal((reported[0] as OperationFailure).code, 'paper_not_saved');

      // Nothing about the committed invoice or its kept stage changed.
      assert.deepEqual(env.billingBytes(), billingBefore);
      assert.deepEqual(env.stagedBytes(), stagedBefore);
      assert.equal(existsSync(join(env.directory, env.canonical.pdf)), false);
    } finally {
      held.release();
    }

    const read = ok<PaperFile>(env.call('paper.invoice', { invoiceId: env.invoiceId }));
    assert.equal(read.sha256, env.sha256);
    assert.deepEqual(Buffer.from(read.bytesBase64, 'base64'), stagedBefore.pdf);
    assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), stagedBefore.pdf);
    assert.equal(existsSync(join(env.directory, env.staged.directory)), false);
    const after = env.billing.read();
    const before = JSON.parse(billingBefore.toString('utf8')) as typeof after;
    assert.equal(after.invoices[env.invoiceId]!.issue?.paperStaged, undefined);
    assert.equal(after.invoices[env.invoiceId]!.revision, before.invoices[env.invoiceId]!.revision);
    assert.deepEqual(JSON.parse(JSON.stringify(after.history)), before.history);
    assert.deepEqual(JSON.parse(JSON.stringify(after.requests)), before.requests);
    assert.equal(after.settings.nextNumber, before.settings.nextNumber);
  }
});

test('a held pre-void publication commits no void, and the same void request then voids once and replays', (t) => {
  const env = issuedWithStagedPaper(t, 'held-void');
  const voidRequest = { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void-held', reason: 'Synthetic correction' };
  const billingBefore = env.billingBytes();
  const stagedBefore = env.stagedBytes();
  const held = holdPublication(t, env.canonicalDir, 'EPERM');
  try {
    const refused = env.call('billing.void_invoice', voidRequest);
    assert.equal(held.attempts, 5);
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'paper_not_saved');
    assert.match(refused.error.message, /not voided/);
    assert.deepEqual(refused.error.details, { invoiceId: env.invoiceId, reason: 'EPERM' });
    assert.equal(httpStatus(refused), 503);
    assertPathFree(JSON.stringify(refused), env.directory);
    // Status, revision, history, receipts and the request ID are untouched; the stage is kept.
    assert.deepEqual(env.billingBytes(), billingBefore);
    assert.deepEqual(env.stagedBytes(), stagedBefore);
    assert.equal(env.billing.read().requests['void-held'], undefined);
  } finally {
    held.release();
  }

  const voided = ok<{ replayed?: boolean; revision: number }>(env.call('billing.void_invoice', voidRequest));
  assert.notEqual(voided.replayed, true);
  const after = env.billing.read();
  assert.equal(after.invoices[env.invoiceId]!.status, 'void');
  assert.equal(after.invoices[env.invoiceId]!.issue?.paperStaged, undefined);
  assert.equal(after.history.filter((entry) => entry.requestId === 'void-held').length, 1);
  const replayed = ok<{ replayed?: boolean; revision: number }>(env.call('billing.void_invoice', voidRequest));
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.revision, voided.revision);
  assert.deepEqual(env.billing.read().history, after.history);
  assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), stagedBefore.pdf);
  const voidSha = after.invoices[env.invoiceId]!.void!.paper!.sha256;
  assert.equal(ok<PaperFile>(env.call('paper.invoice', { invoiceId: env.invoiceId })).sha256, voidSha);
});

test('a held VOID PDF publication after the void committed is refused on read as a recorded void and published by the next read', (t) => {
  const env = issuedWithStagedPaper(t, 'held-void-paper');
  ok(env.call('paper.invoice', { invoiceId: env.invoiceId }));
  const realRename = fs.renameSync;
  const interrupted = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.staging-invoice-')) throw new Error('Synthetic interruption after the void committed');
    realRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    ok(env.call('billing.void_invoice', { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void', reason: 'Synthetic correction' }));
  } finally {
    interrupted.mock.restore();
    syncBuiltinESMExports();
  }
  const voidPaper = env.billing.read().invoices[env.invoiceId]!.void!;
  assert.equal(voidPaper.paperStaged, true);
  const voidDir = join(env.directory, 'paper', voidPaper.paper!.sha256);
  const billingBefore = env.billingBytes();
  const held = holdPublication(t, voidDir, 'EBUSY');
  try {
    const refused = env.call('paper.invoice', { invoiceId: env.invoiceId });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'paper_not_saved');
    assert.match(refused.error.message, /^The void is recorded\./);
    assert.deepEqual(refused.error.details, { invoiceId: env.invoiceId, reason: 'EBUSY' });
    assertPathFree(JSON.stringify(refused), env.directory);
    assert.deepEqual(env.billingBytes(), billingBefore);
  } finally {
    held.release();
  }
  assert.equal(ok<PaperFile>(env.call('paper.invoice', { invoiceId: env.invoiceId })).sha256, voidPaper.paper!.sha256);
  assert.equal(env.billing.read().invoices[env.invoiceId]!.void!.paperStaged, undefined);
});

test('a non-sharing publication error and a damaged stage keep their own outcomes, and startup still publishes a committed stage', (t) => {
  // EIO: one attempt, thrown as it is, nothing recorded or lost.
  {
    const env = issuedWithStagedPaper(t, 'held-eio');
    const billingBefore = env.billingBytes();
    const held = holdPublication(t, env.canonicalDir, 'EIO');
    try {
      assert.throws(() => env.call('paper.invoice', { invoiceId: env.invoiceId }), (error) => error === held.error);
      assert.throws(() => env.call('billing.void_invoice', { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void-eio', reason: 'x' }), (error) => error === held.error);
      assert.equal(held.attempts, 2);
      assert.deepEqual(env.billingBytes(), billingBefore);
      assert.equal(existsSync(join(env.directory, env.staged.pdf)), true);
    } finally {
      held.release();
    }
    // Startup catch-up publishes the committed, verified stage byte for byte.
    const stagedPdf = env.stagedBytes().pdf;
    catchUpInvoicePapers(env.billing, (_invoiceId, error) => { throw error; });
    assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), stagedPdf);
    assert.equal(env.billing.read().invoices[env.invoiceId]!.issue?.paperStaged, undefined);
  }
  // Damaged staged bytes are paper_file_damaged (500), not a retryable paper_not_saved.
  {
    const env = issuedWithStagedPaper(t, 'held-damaged');
    writeFileSync(join(env.directory, env.staged.pdf), 'damaged staged pdf');
    const damaged = env.call('paper.invoice', { invoiceId: env.invoiceId });
    assert.equal(damaged.ok, false);
    assert.equal(damaged.error.code, 'paper_file_damaged');
    assert.equal(httpStatus(damaged), 500);
  }
});

function listen(t: TestContext, env: ReturnType<typeof issuedWithStagedPaper>) {
  // The same 500 fallback as the real listener, so a raw error would show here as it does in the app.
  const server = createServer((request, response) => {
    handleApi(env.store, request, response).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'local_api_failed';
      response.writeHead(message === 'body_too_large' ? 413 : 500, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: message }));
    });
  });
  t.after(() => { if (server.listening) { server.close(); server.closeAllConnections(); } });
  return {
    server,
    async start() {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      return `http://127.0.0.1:${address.port}`;
    },
    // Plain node:http with no pooled agent, as in the other native listener tests.
    post: (api: string, operation: string, input: Record<string, unknown>) => new Promise<{ status: number; text: string }>((resolve, reject) => {
      const sent = httpRequest(`${api}/api/operations/${operation}`, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (answer) => {
        let text = '';
        answer.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => resolve({ status: answer.statusCode ?? 0, text }));
        answer.on('error', reject);
      });
      sent.on('error', reject);
      sent.end(JSON.stringify({ actor, input }));
    }),
  };
}

test('over HTTP a held publication answers 503 without paths, and after release HTTP, CLI and MCP read the same kept bytes', async (t) => {
  const env = issuedWithStagedPaper(t, 'held-http');
  const stagedPdf = env.stagedBytes().pdf;
  const local = listen(t, env);
  const api = await local.start();
  const held = holdPublication(t, env.canonicalDir, 'EPERM');
  try {
    const refused = await local.post(api, 'paper.invoice', { invoiceId: env.invoiceId });
    assert.equal(refused.status, 503);
    assert.equal((JSON.parse(refused.text) as OperationAnswer).ok, false);
    assert.equal((JSON.parse(refused.text) as Extract<OperationAnswer, { ok: false }>).error.code, 'paper_not_saved');
    assertPathFree(refused.text, env.directory);
    const voidRefused = await local.post(api, 'billing.void_invoice', { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void-http', reason: 'Synthetic correction' });
    assert.equal(voidRefused.status, 503);
    assertPathFree(voidRefused.text, env.directory);
  } finally {
    held.release();
  }
  const read = ok<PaperFile>(JSON.parse((await local.post(api, 'paper.invoice', { invoiceId: env.invoiceId })).text) as OperationAnswer);
  assert.deepEqual(Buffer.from(read.bytesBase64, 'base64'), stagedPdf);
  const cli = await run(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', 'paper.invoice', '--api', api, '--invoiceId', env.invoiceId], { cwd: root });
  assert.deepEqual(ok<PaperFile>(JSON.parse(cli.stdout) as OperationAnswer), read);
  const client = new Client({ name: 'invoice-paper-held-test', version: '0.0.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));
  const mcp = await client.callTool({ name: 'paper_invoice', arguments: { invoiceId: env.invoiceId } });
  assert.deepEqual(ok<PaperFile>(mcp.structuredContent as OperationAnswer), read);
  // The same void request that was refused while held now voids once.
  const voided = ok<{ replayed?: boolean }>(JSON.parse((await local.post(api, 'billing.void_invoice', { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void-http', reason: 'Synthetic correction' })).text) as OperationAnswer);
  assert.notEqual(voided.replayed, true);
  assert.equal(env.billing.read().invoices[env.invoiceId]!.status, 'void');
});

/** A real Windows reader holding one file with FileShare.Read, released by a signal file or after `maxHoldMs`. */
function holdFileShareRead(filePath: string, signalsDir: string, maxHoldMs = 60_000) {
  mkdirSync(signalsDir, { recursive: true });
  const locked = join(signalsDir, 'locked');
  const release = join(signalsDir, 'release');
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = [
    `$h = [System.IO.File]::Open(${quote(filePath)}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)`,
    `New-Item -ItemType File -Path ${quote(locked)} | Out-Null`,
    `$deadline = (Get-Date).AddMilliseconds(${maxHoldMs})`,
    `while (-not (Test-Path ${quote(release)}) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 10 }`,
    '$h.Dispose()',
  ].join('; ');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true });
  const exited = once(child, 'exit');
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 15_000;
  while (!existsSync(locked)) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error('the native FileShare.Read helper did not acquire the handle');
    Atomics.wait(sleeper, 0, 0, 10);
  }
  return { release: () => writeFileSync(release, ''), exited };
}

test('native Windows: a real FileShare.Read on the staged invoice PDF answers paper.invoice 503 over HTTP without paths, then the exact bytes after release', {
  skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const env = issuedWithStagedPaper(t, 'held-native');
  const stagedBefore = env.stagedBytes();
  const billingBefore = env.billingBytes();
  const local = listen(t, env);
  const api = await local.start();
  const signals = mkdtempSync(join(tmpdir(), 'projects-invoice-win-lock-'));
  t.after(() => rmSync(signals, { recursive: true, force: true }));
  const reader = holdFileShareRead(join(env.directory, env.staged.pdf), signals);
  let released = false;
  try {
    const refused = await local.post(api, 'paper.invoice', { invoiceId: env.invoiceId });
    assert.equal(refused.status, 503);
    const body = JSON.parse(refused.text) as Extract<OperationAnswer, { ok: false }>;
    assert.equal(body.error.code, 'paper_not_saved');
    assert.ok(['EPERM', 'EBUSY', 'EACCES'].includes(String(body.error.details?.reason)));
    assertPathFree(refused.text, env.directory);
    assert.deepEqual(env.billingBytes(), billingBefore);
    assert.deepEqual(env.stagedBytes(), stagedBefore);
    assert.equal(existsSync(join(env.directory, env.canonical.pdf)), false);
    reader.release();
    released = true;
    const [exitCode] = await reader.exited;
    assert.equal(exitCode, 0);
    const read = ok<PaperFile>(JSON.parse((await local.post(api, 'paper.invoice', { invoiceId: env.invoiceId })).text) as OperationAnswer);
    assert.equal(read.sha256, env.sha256);
    assert.deepEqual(Buffer.from(read.bytesBase64, 'base64'), stagedBefore.pdf);
    assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), stagedBefore.pdf);
    assert.equal(existsSync(join(env.directory, env.staged.directory)), false);
    assert.equal(env.billing.read().invoices[env.invoiceId]!.issue?.paperStaged, undefined);
  } finally {
    if (!released) {
      reader.release();
      await reader.exited;
    }
  }
});
