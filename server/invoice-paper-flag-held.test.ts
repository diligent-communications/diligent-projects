import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { billingStoreFor } from './billing-store.ts';
import { OperationFailure } from './catalog.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';
import { catchUpInvoicePapers, finishInvoicePaper } from './paper-operations.ts';
import { keptPaperPaths, stagedInvoicePaperPaths } from './paper-store.ts';

// The Billing ledger write that records a kept invoice PDF as finished (`markInvoicePaperPublished` clears
// `paperStaged`) is held by another program after the shared bounded retry. The PDF itself is already canonical.

const actor = { kind: 'agent', label: 'Synthetic held Billing flag' } as const;
type Code = 'EPERM' | 'EBUSY' | 'EACCES' | 'EIO';

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as T;
}

function refused(answer: OperationAnswer) {
  assert.equal(answer.ok, false);
  return answer.error;
}

/** A synthetic draft standalone invoice, ready to issue at revision 3. */
function draftInvoice(t: TestContext, invoiceId: string) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-invoice-flag-held-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const billing = billingStoreFor(store);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, () => '2041-04-07T12:00:00.000Z');
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));
  ok(call('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Synthetic Buyer' }));
  ok(call('billing.create_invoice', { invoiceId, requestId: 'draft', customerId: 'buyer' }));
  ok(call('billing.put_invoice_line', { invoiceId, baseRevision: 1, requestId: 'line', line: { lineId: 'a', description: 'Synthetic panel', amountCents: 12_345 } }));
  ok(call('billing.update_invoice', { invoiceId, baseRevision: 2, requestId: 'rate', changes: { taxRateBps: 0 } }));
  const ledger = join(directory, 'billing.json');
  return {
    directory, store, billing, call, invoiceId, ledger,
    issue: { invoiceId, baseRevision: 3, requestId: 'issue', issueDate: '2041-04-07' },
    ledgerBytes: () => readFileSync(ledger),
    invoice: () => billing.read().invoices[invoiceId]!,
  };
}

/** Issued (committed, numbered) with its kept PDF still the verified stage: the post-commit publication was interrupted. */
function issuedWithStagedPaper(t: TestContext, invoiceId: string) {
  const env = draftInvoice(t, invoiceId);
  const realRename = fs.renameSync;
  const interrupted = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.staging-invoice-')) throw new Error('Synthetic interruption after the issue committed');
    realRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    ok(env.call('billing.issue_invoice', env.issue));
  } finally {
    interrupted.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(env.invoice().issue?.paperStaged, true);
  const sha256 = env.invoice().issue!.paper!.sha256;
  const staged = stagedInvoicePaperPaths(sha256);
  const canonical = keptPaperPaths(sha256);
  return { ...env, sha256, staged, canonical, stagedPdf: readFileSync(join(env.directory, staged.pdf)) };
}

/**
 * Every final replacement of billing.json fails with `code` once `allow` replacements have passed, the way the shared
 * retry sees another program holding the ledger. Counts the attempts.
 */
function holdLedger(t: TestContext, ledger: string, code: Code, allow = 0) {
  const error = Object.assign(new Error(`${code}: synthetic hold, rename '${ledger}.stage' -> '${ledger}'`), { code, syscall: 'rename' });
  const realRename = fs.renameSync;
  const held = { attempts: 0, passed: 0, error, release: () => {} };
  const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === ledger) {
      if (held.passed < allow) {
        held.passed += 1;
      } else {
        held.attempts += 1;
        throw error;
      }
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
  assert.equal(text.includes('billing.json'), false);
  assert.equal(text.includes('.staging-'), false);
  assert.equal(/rename|EPERM:|EBUSY:|EACCES:/.test(text), false);
}

/** The ledger as it was, with only the named record's `paperStaged` cleared. */
function withFlagCleared(before: Buffer, invoiceId: string, record: 'issue' | 'void') {
  const database = JSON.parse(before.toString('utf8'));
  delete database.invoices[invoiceId][record].paperStaged;
  return database;
}

test('a held Billing ledger while recording a published invoice PDF answers paper.invoice with 503 paper_not_saved, from a stage and when already canonical, then one read clears only the flag', (t) => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES'] as const) {
    const env = issuedWithStagedPaper(t, `flag-${code.toLowerCase()}`);
    const ledgerBefore = env.ledgerBytes();
    const held = holdLedger(t, env.ledger, code);
    try {
      // Stage to canonical: the PDF is published, then the flag write is held through the shared retry (5 attempts).
      assert.throws(() => finishInvoicePaper(env.billing, env.invoice()), (error: unknown) => {
        assert.ok(error instanceof OperationFailure);
        assert.equal(error.code, 'paper_not_saved');
        assert.equal((error as Error & { cause?: unknown }).cause, held.error);
        assert.deepEqual(error.details, { invoiceId: env.invoiceId, reason: code });
        assert.match(error.message, /^The invoice is recorded and its kept PDF is saved\./);
        assertPathFree(error.message, env.directory);
        return true;
      });
      assert.equal(held.attempts, 5);
      assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), env.stagedPdf);
      assert.equal(existsSync(join(env.directory, env.staged.directory)), false);
      assert.deepEqual(env.ledgerBytes(), ledgerBefore);

      // Already canonical, flag still set: the read verifies the kept bytes and is refused by name at the flag write.
      const answer = env.call('paper.invoice', { invoiceId: env.invoiceId });
      assert.equal(held.attempts, 10);
      const error = refused(answer);
      assert.equal(error.code, 'paper_not_saved');
      assert.equal(httpStatus(answer), 503);
      assertPathFree(JSON.stringify(answer), env.directory);

      // Startup catch-up reports the same refusal and goes on.
      const reported: unknown[] = [];
      catchUpInvoicePapers(env.billing, (_invoiceId, failure) => reported.push(failure));
      assert.equal(reported.length, 1);
      assert.equal((reported[0] as OperationFailure).code, 'paper_not_saved');
      assert.deepEqual(env.ledgerBytes(), ledgerBefore);
      assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), env.stagedPdf);
    } finally {
      held.release();
    }

    // One read after release clears only the flag and returns the exact kept bytes.
    const read = ok<PaperFile>(env.call('paper.invoice', { invoiceId: env.invoiceId }));
    assert.equal(read.sha256, env.sha256);
    assert.deepEqual(Buffer.from(read.bytesBase64, 'base64'), env.stagedPdf);
    assert.deepEqual(JSON.parse(env.ledgerBytes().toString('utf8')), withFlagCleared(ledgerBefore, env.invoiceId, 'issue'));
    const settled = env.ledgerBytes();
    assert.equal(ok<PaperFile>(env.call('paper.invoice', { invoiceId: env.invoiceId })).sha256, env.sha256);
    assert.deepEqual(env.ledgerBytes(), settled);
  }
});

test('a held Billing ledger while finishing the issued PDF before a void answers not voided, and the same void then voids once and replays', (t) => {
  const env = issuedWithStagedPaper(t, 'flag-void');
  const request = { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void-held', reason: 'Synthetic correction' };
  const ledgerBefore = env.ledgerBytes();
  const held = holdLedger(t, env.ledger, 'EPERM');
  try {
    const answer = env.call('billing.void_invoice', request);
    assert.equal(held.attempts, 5);
    const error = refused(answer);
    assert.equal(error.code, 'paper_not_saved');
    assert.equal(httpStatus(answer), 503);
    assert.match(error.message, /^The invoice was not voided\./);
    assert.match(error.message, /Billing file/);
    assert.deepEqual(error.details, { invoiceId: env.invoiceId, reason: 'EPERM' });
    assertPathFree(JSON.stringify(answer), env.directory);
    // Nothing voided or recorded; the issued PDF is already canonical.
    assert.deepEqual(env.ledgerBytes(), ledgerBefore);
    assert.equal(env.billing.read().requests['void-held'], undefined);
    assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), env.stagedPdf);
  } finally {
    held.release();
  }
  const voided = ok<{ replayed?: boolean; revision: number }>(env.call('billing.void_invoice', request));
  assert.notEqual(voided.replayed, true);
  const after = env.billing.read();
  assert.equal(after.invoices[env.invoiceId]!.status, 'void');
  assert.equal(after.invoices[env.invoiceId]!.issue?.paperStaged, undefined);
  assert.equal(after.invoices[env.invoiceId]!.void?.paperStaged, undefined);
  assert.equal(after.invoices[env.invoiceId]!.number, 'INV-0001');
  assert.equal(after.settings.nextNumber, 2);
  assert.equal(after.history.filter((entry) => entry.requestId === 'void-held').length, 1);
  const replayed = ok<{ replayed?: boolean; revision: number }>(env.call('billing.void_invoice', request));
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.revision, voided.revision);
  assert.deepEqual(JSON.parse(JSON.stringify(env.billing.read().history)), JSON.parse(JSON.stringify(after.history)));
  assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), env.stagedPdf);
});

test('a ledger held only after an issue or void commits keeps the committed result, the flag and the published PDF, and the next read finishes it', (t) => {
  // Issue: the commit passes, the post-commit flag write is held and swallowed as before.
  {
    const env = draftInvoice(t, 'flag-post-issue');
    const held = holdLedger(t, env.ledger, 'EBUSY', 1);
    let ledgerAfterCommit: Buffer;
    try {
      const issued = ok<{ data: { invoice: { number: string } } }>(env.call('billing.issue_invoice', env.issue));
      assert.equal(issued.data.invoice.number, 'INV-0001');
      assert.equal(held.attempts, 5);
      assert.equal(env.invoice().status, 'issued');
      assert.equal(env.invoice().issue?.paperStaged, true);
      ledgerAfterCommit = env.ledgerBytes();
      const sha256 = env.invoice().issue!.paper!.sha256;
      assert.equal(existsSync(join(env.directory, keptPaperPaths(sha256).pdf)), true);
      const answer = env.call('paper.invoice', { invoiceId: env.invoiceId });
      assert.equal(refused(answer).code, 'paper_not_saved');
      assert.deepEqual(env.ledgerBytes(), ledgerAfterCommit);
    } finally {
      held.release();
    }
    const replay = ok<{ replayed: boolean }>(env.call('billing.issue_invoice', env.issue));
    assert.equal(replay.replayed, true);
    assert.equal(env.invoice().issue?.paperStaged, undefined);
    assert.deepEqual(JSON.parse(env.ledgerBytes().toString('utf8')), withFlagCleared(ledgerAfterCommit, env.invoiceId, 'issue'));
    assert.equal(env.billing.read().settings.nextNumber, 2);
  }
  // Void: the commit passes, the post-commit VOID flag write is held and swallowed as before; the read then says so.
  {
    const env = draftInvoice(t, 'flag-post-void');
    ok(env.call('billing.issue_invoice', env.issue));
    assert.equal(env.invoice().issue?.paperStaged, undefined);
    const held = holdLedger(t, env.ledger, 'EACCES', 1);
    let ledgerAfterCommit: Buffer;
    try {
      ok(env.call('billing.void_invoice', { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void', reason: 'Synthetic correction' }));
      assert.equal(env.invoice().status, 'void');
      assert.equal(env.invoice().void?.paperStaged, true);
      ledgerAfterCommit = env.ledgerBytes();
      const answer = env.call('paper.invoice', { invoiceId: env.invoiceId });
      const error = refused(answer);
      assert.equal(error.code, 'paper_not_saved');
      assert.match(error.message, /^The void is recorded and its kept VOID PDF is saved\./);
      assertPathFree(JSON.stringify(answer), env.directory);
      assert.deepEqual(env.ledgerBytes(), ledgerAfterCommit);
    } finally {
      held.release();
    }
    const voidSha = env.invoice().void!.paper!.sha256;
    const voidPdf = readFileSync(join(env.directory, keptPaperPaths(voidSha).pdf));
    catchUpInvoicePapers(env.billing, (_invoiceId, error) => { throw error; });
    assert.deepEqual(JSON.parse(env.ledgerBytes().toString('utf8')), withFlagCleared(ledgerAfterCommit, env.invoiceId, 'void'));
    const read = ok<PaperFile>(env.call('paper.invoice', { invoiceId: env.invoiceId }));
    assert.equal(read.sha256, voidSha);
    assert.deepEqual(Buffer.from(read.bytesBase64, 'base64'), voidPdf);
  }
});

test('non-sharing ledger errors, stage-creation saves, damaged papers and other Billing writes keep their own outcomes', (t) => {
  // EIO at the flag write: one attempt, thrown as it is.
  {
    const env = issuedWithStagedPaper(t, 'flag-eio');
    const ledgerBefore = env.ledgerBytes();
    const held = holdLedger(t, env.ledger, 'EIO');
    try {
      assert.throws(() => env.call('paper.invoice', { invoiceId: env.invoiceId }), (error) => error === held.error);
      assert.throws(() => env.call('billing.void_invoice', { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void-eio', reason: 'x' }), (error) => error === held.error);
      assert.equal(held.attempts, 2);
      assert.deepEqual(env.ledgerBytes(), ledgerBefore);
    } finally {
      held.release();
    }
  }
  // A held stage-creation save (attaching a newly kept reference to an older issued invoice) is its own refusal, with
  // the "could not be attached" wording rather than this one (see invoice-paper-attach-held.test.ts).
  {
    const env = issuedWithStagedPaper(t, 'flag-attach');
    env.billing.write({ requestId: 'seed-older', contentHash: 'seed-older', meta: { actor, at: '2041-04-07T12:00:00.000Z', operation: 'seed' } }, (database) => {
      const older = database.invoices[env.invoiceId]!;
      delete older.issue!.paper;
      delete older.issue!.paperStaged;
      return { subject: env.invoiceId, revision: older.revision, data: null };
    });
    const held = holdLedger(t, env.ledger, 'EPERM');
    try {
      assert.throws(() => finishInvoicePaper(env.billing, env.invoice()), (error: unknown) => {
        assert.ok(error instanceof OperationFailure);
        assert.equal(error.code, 'paper_not_saved');
        assert.equal((error as Error & { cause?: unknown }).cause, held.error);
        assert.match(error.message, /could not be attached/);
        assert.doesNotMatch(error.message, /kept PDF is saved/);
        return true;
      });
      assert.equal(held.attempts, 5);
    } finally {
      held.release();
    }
  }
  // A damaged canonical PDF with the flag still set is paper_file_damaged (500) before any ledger write.
  {
    const env = issuedWithStagedPaper(t, 'flag-damaged');
    fs.renameSync(join(env.directory, env.staged.directory), join(env.directory, 'paper', env.sha256));
    writeFileSync(join(env.directory, env.canonical.pdf), 'damaged canonical pdf');
    const held = holdLedger(t, env.ledger, 'EPERM');
    try {
      const answer = env.call('paper.invoice', { invoiceId: env.invoiceId });
      assert.equal(refused(answer).code, 'paper_file_damaged');
      assert.equal(httpStatus(answer), 500);
      assert.equal(held.attempts, 0);
    } finally {
      held.release();
    }
  }
  // An ordinary Billing write on a held ledger is still 423 billing_save_busy, not a paper refusal.
  {
    const env = draftInvoice(t, 'flag-generic');
    const held = holdLedger(t, env.ledger, 'EPERM');
    try {
      const answer = env.call('billing.create_customer', { requestId: 'another', customerId: 'another', name: 'Another Synthetic Buyer' });
      assert.equal(refused(answer).code, 'billing_save_busy');
      assert.equal(httpStatus(answer), 423);
    } finally {
      held.release();
    }
  }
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

test('native Windows: a real FileShare.Read on billing.json refuses the flag write by name over HTTP, from a stage and when canonical, and a void, then one read and one void finish', {
  skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const env = issuedWithStagedPaper(t, 'flag-native');
  const ledgerBefore = env.ledgerBytes();
  // The same 500 fallback as the real listener, so a raw error would show here as it does in the app.
  const server = createServer((request, response) => {
    handleApi(env.store, request, response).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'local_api_failed';
      response.writeHead(message === 'body_too_large' ? 413 : 500, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: message }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { if (server.listening) { server.close(); server.closeAllConnections(); } });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = (operation: string, input: Record<string, unknown>) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sent = httpRequest(`http://127.0.0.1:${address.port}/api/operations/${operation}`, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (answer) => {
      let text = '';
      answer.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => resolve({ status: answer.statusCode ?? 0, text }));
      answer.on('error', reject);
    });
    sent.on('error', reject);
    sent.end(JSON.stringify({ actor, input }));
  });
  const voidRequest = { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void-native', reason: 'Synthetic correction' };
  const signals = mkdtempSync(join(tmpdir(), 'projects-billing-flag-win-lock-'));
  t.after(() => rmSync(signals, { recursive: true, force: true }));
  const reader = holdFileShareRead(env.ledger, signals);
  let released = false;
  try {
    for (const step of ['stage to canonical', 'already canonical']) {
      const answer = await post('paper.invoice', { invoiceId: env.invoiceId });
      assert.equal(answer.status, 503, step);
      const body = JSON.parse(answer.text) as Extract<OperationAnswer, { ok: false }>;
      assert.equal(body.error.code, 'paper_not_saved');
      assert.ok(['EPERM', 'EBUSY', 'EACCES'].includes(String(body.error.details?.reason)));
      assertPathFree(answer.text, env.directory);
      assert.deepEqual(env.ledgerBytes(), ledgerBefore);
      assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), env.stagedPdf);
    }
    const voidAnswer = await post('billing.void_invoice', voidRequest);
    assert.equal(voidAnswer.status, 503);
    assert.match((JSON.parse(voidAnswer.text) as Extract<OperationAnswer, { ok: false }>).error.message, /^The invoice was not voided\./);
    assertPathFree(voidAnswer.text, env.directory);
    assert.deepEqual(env.ledgerBytes(), ledgerBefore);
    reader.release();
    released = true;
    const [exitCode] = await reader.exited;
    assert.equal(exitCode, 0);
    const read = ok<PaperFile>(JSON.parse((await post('paper.invoice', { invoiceId: env.invoiceId })).text) as OperationAnswer);
    assert.deepEqual(Buffer.from(read.bytesBase64, 'base64'), env.stagedPdf);
    assert.deepEqual(JSON.parse(env.ledgerBytes().toString('utf8')), withFlagCleared(ledgerBefore, env.invoiceId, 'issue'));
    const voided = ok<{ replayed?: boolean }>(JSON.parse((await post('billing.void_invoice', voidRequest)).text) as OperationAnswer);
    assert.notEqual(voided.replayed, true);
    assert.equal(env.invoice().status, 'void');
    assert.equal(env.billing.read().history.filter((entry) => entry.requestId === 'void-native').length, 1);
  } finally {
    if (!released) {
      reader.release();
      await reader.exited;
    }
  }
});
