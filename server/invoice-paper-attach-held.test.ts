import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { committedPaperDigests } from './backup.ts';
import { billingStoreFor } from './billing-store.ts';
import { OperationFailure } from './catalog.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';
import { finishInvoicePaper } from './paper-operations.ts';
import { recoverPaperStages } from './paper-scratch.ts';
import { keptPaperPaths } from './paper-store.ts';

// An issued invoice that promises a kept PDF layout but has lost its paper reference (an older or repaired record).
// Finishing it restages the PDF and attaches the reference with a Billing ledger save (`attachInvoicePaper`). Here
// another program still holds billing.json after the shared bounded retry while that reference is attached.

const actor = { kind: 'agent', label: 'Synthetic held invoice paper attach' } as const;
type Code = 'EPERM' | 'EBUSY' | 'EACCES' | 'EIO';

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as T;
}

function refused(answer: OperationAnswer) {
  assert.equal(answer.ok, false);
  return answer.error;
}

/**
 * A synthetic standalone invoice issued at revision 3 and published, then its paper reference removed through an
 * ordinary ledger write, keeping `invoiceLayout: 1`. With `paperMissing` its kept PDF folder is removed as well.
 */
function issuedWithoutReference(t: TestContext, invoiceId: string, paperMissing = false) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-invoice-attach-held-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const billing = billingStoreFor(store);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, () => '2041-04-07T12:00:00.000Z');
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));
  ok(call('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Synthetic Buyer' }));
  ok(call('billing.create_invoice', { invoiceId, requestId: 'draft', customerId: 'buyer' }));
  ok(call('billing.put_invoice_line', { invoiceId, baseRevision: 1, requestId: 'line', line: { lineId: 'a', description: 'Synthetic panel', amountCents: 12_345 } }));
  ok(call('billing.update_invoice', { invoiceId, baseRevision: 2, requestId: 'rate', changes: { taxRateBps: 0 } }));
  ok(call('billing.issue_invoice', { invoiceId, baseRevision: 3, requestId: 'issue', issueDate: '2041-04-07' }));
  const issued = billing.read().invoices[invoiceId]!.issue!;
  assert.equal(issued.paperStaged, undefined, 'the issued PDF was published');
  const reference = issued.paper!;
  const canonical = keptPaperPaths(reference.sha256);
  const canonicalPdf = readFileSync(join(directory, canonical.pdf));
  billing.write({ requestId: 'seed-older', contentHash: 'seed-older', meta: { actor, at: '2041-04-07T12:00:00.000Z', operation: 'seed' } }, (database) => {
    const older = database.invoices[invoiceId]!;
    delete older.issue!.paper;
    delete older.issue!.paperStaged;
    return { subject: invoiceId, revision: older.revision, data: null };
  });
  if (paperMissing) rmSync(join(directory, 'paper', reference.sha256), { recursive: true });
  const ledger = join(directory, 'billing.json');
  const invoice = () => billing.read().invoices[invoiceId]!;
  assert.deepEqual([invoice().issue?.invoiceLayout, invoice().issue?.paper], [1, undefined]);
  return {
    directory, store, billing, call, invoiceId, ledger, reference, canonical, canonicalPdf, invoice,
    ledgerBytes: () => readFileSync(ledger),
    stages: () => readdirSync(join(directory, 'paper')).filter((name) => name.startsWith('.staging-')).sort(),
  };
}

/** Every final replacement of billing.json fails with `code`, the way the shared retry sees another program holding it. */
function holdLedger(t: TestContext, ledger: string, code: Code) {
  const error = Object.assign(new Error(`${code}: synthetic hold, rename '${ledger}.stage' -> '${ledger}'`), { code, syscall: 'rename' });
  const realRename = fs.renameSync;
  const held = { attempts: 0, error, release: () => {} };
  const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === ledger) {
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
  assert.equal(text.includes('billing.json'), false);
  assert.equal(text.includes('.staging-'), false);
  assert.equal(/rename|EPERM:|EBUSY:|EACCES:/.test(text), false);
}

test('a held Billing ledger while attaching a restaged invoice PDF answers paper.invoice with 503 paper_not_saved, keeps the stage and ledger, then one read restores the exact reference', (t) => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES'] as const) {
    for (const paperMissing of [false, true]) {
      const step = `${code}, ${paperMissing ? 'kept PDF missing' : 'kept PDF present'}`;
      const env = issuedWithoutReference(t, `attach-${code.toLowerCase()}-${paperMissing ? 'missing' : 'kept'}`, paperMissing);
      const ledgerBefore = env.ledgerBytes();
      const held = holdLedger(t, env.ledger, code);
      try {
        assert.throws(() => finishInvoicePaper(env.billing, env.invoice()), (error: unknown) => {
          assert.ok(error instanceof OperationFailure, step);
          assert.equal(error.code, 'paper_not_saved');
          assert.equal((error as Error & { cause?: unknown }).cause, held.error, 'the rename error stays as the cause');
          assert.deepEqual(error.details, { invoiceId: env.invoiceId, reason: code });
          assert.match(error.message, /^The invoice is recorded\./);
          assert.match(error.message, /Billing file/);
          assertPathFree(error.message, env.directory);
          return true;
        });
        assert.equal(held.attempts, 5, 'the shared bounded retry ran once');
        const answer = env.call('paper.invoice', { invoiceId: env.invoiceId });
        assert.equal(refused(answer).code, 'paper_not_saved');
        assert.equal(httpStatus(answer), 503);
        assertPathFree(JSON.stringify(answer), env.directory);
        assert.deepEqual(env.ledgerBytes(), ledgerBefore, 'no reference was recorded');
        // A still-kept PDF is reused as it is; a missing one is restaged and stays under the app's custody. The
        // listener's recovery pass keeps that stage while the record that promises it has no reference.
        const stages = env.stages();
        if (paperMissing) assert.ok(stages.includes(`.staging-invoice-${env.reference.sha256}`), step);
        else assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), env.canonicalPdf, step);
        recoverPaperStages(env.directory, () => committedPaperDigests(env.directory));
        assert.deepEqual(env.stages(), stages);
      } finally {
        held.release();
      }
      const read = ok<PaperFile>(env.call('paper.invoice', { invoiceId: env.invoiceId }));
      assert.deepEqual(Buffer.from(read.bytesBase64, 'base64'), env.canonicalPdf, 'the same PDF bytes are restored');
      assert.deepEqual(env.invoice().issue?.paper, env.reference, 'the exact reference is attached');
      assert.equal(env.invoice().issue?.paperStaged, undefined);
      assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), env.canonicalPdf);
      assert.deepEqual(env.stages().filter((name) => name.startsWith('.staging-invoice-')), []);
    }
  }
});

test('a held Billing ledger while attaching the issued PDF before a void answers not voided, and the same void then voids once and replays', (t) => {
  const env = issuedWithoutReference(t, 'attach-void', true);
  const request = { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void-held', reason: 'Synthetic correction' };
  const ledgerBefore = env.ledgerBytes();
  const held = holdLedger(t, env.ledger, 'EBUSY');
  try {
    const answer = env.call('billing.void_invoice', request);
    assert.equal(held.attempts, 5);
    const error = refused(answer);
    assert.equal(error.code, 'paper_not_saved');
    assert.equal(httpStatus(answer), 503);
    assert.match(error.message, /^The invoice was not voided\./);
    assert.match(error.message, /could not be attached because another program is still using the Billing file/);
    assert.deepEqual(error.details, { invoiceId: env.invoiceId, reason: 'EBUSY' });
    assertPathFree(JSON.stringify(answer), env.directory);
    assert.deepEqual(env.ledgerBytes(), ledgerBefore, 'nothing voided or recorded');
    assert.equal(env.billing.read().requests['void-held'], undefined);
    assert.ok(env.stages().includes(`.staging-invoice-${env.reference.sha256}`));
  } finally {
    held.release();
  }
  const voided = ok<{ replayed?: boolean; revision: number }>(env.call('billing.void_invoice', request));
  assert.notEqual(voided.replayed, true);
  const after = env.billing.read();
  const invoice = after.invoices[env.invoiceId]!;
  assert.equal(invoice.status, 'void');
  assert.deepEqual(invoice.issue?.paper, env.reference);
  assert.equal(invoice.issue?.paperStaged, undefined);
  assert.equal(invoice.void?.paperStaged, undefined);
  assert.equal(invoice.number, 'INV-0001');
  assert.equal(after.settings.nextNumber, 2);
  assert.equal(after.history.filter((entry) => entry.requestId === 'void-held').length, 1);
  assert.deepEqual(readFileSync(join(env.directory, env.canonical.pdf)), env.canonicalPdf);
  const replayed = ok<{ replayed?: boolean; revision: number }>(env.call('billing.void_invoice', request));
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.revision, voided.revision);
  assert.deepEqual(JSON.parse(JSON.stringify(env.billing.read().history)), JSON.parse(JSON.stringify(after.history)));
});

test('a non-sharing error while attaching the reference is thrown as it is, after one attempt', (t) => {
  const env = issuedWithoutReference(t, 'attach-eio');
  const ledgerBefore = env.ledgerBytes();
  const held = holdLedger(t, env.ledger, 'EIO');
  try {
    assert.throws(() => env.call('paper.invoice', { invoiceId: env.invoiceId }), (error) => error === held.error);
    assert.throws(() => env.call('billing.void_invoice', { invoiceId: env.invoiceId, baseRevision: 4, requestId: 'void-eio', reason: 'x' }), (error) => error === held.error);
    assert.equal(held.attempts, 2);
    assert.equal((held.error as { billingSaveHeld?: unknown }).billingSaveHeld, undefined);
    assert.deepEqual(env.ledgerBytes(), ledgerBefore);
  } finally {
    held.release();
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

test('native Windows: a real FileShare.Read on billing.json refuses attaching a restaged invoice PDF by name over HTTP, and a void, then one read and one void finish', {
  skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const env = issuedWithoutReference(t, 'attach-native', true);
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
  const signals = mkdtempSync(join(tmpdir(), 'projects-billing-attach-win-lock-'));
  t.after(() => rmSync(signals, { recursive: true, force: true }));
  const reader = holdFileShareRead(env.ledger, signals);
  let released = false;
  try {
    const answer = await post('paper.invoice', { invoiceId: env.invoiceId });
    assert.equal(answer.status, 503, answer.text);
    const body = JSON.parse(answer.text) as Extract<OperationAnswer, { ok: false }>;
    assert.equal(body.error.code, 'paper_not_saved');
    assert.ok(['EPERM', 'EBUSY', 'EACCES'].includes(String(body.error.details?.reason)));
    assertPathFree(answer.text, env.directory);
    assert.deepEqual(env.ledgerBytes(), ledgerBefore);
    assert.ok(env.stages().includes(`.staging-invoice-${env.reference.sha256}`));
    const voidAnswer = await post('billing.void_invoice', voidRequest);
    assert.equal(voidAnswer.status, 503, voidAnswer.text);
    assert.match((JSON.parse(voidAnswer.text) as Extract<OperationAnswer, { ok: false }>).error.message, /^The invoice was not voided\./);
    assertPathFree(voidAnswer.text, env.directory);
    assert.deepEqual(env.ledgerBytes(), ledgerBefore);
    reader.release();
    released = true;
    const [exitCode] = await reader.exited;
    assert.equal(exitCode, 0);
    const read = ok<PaperFile>(JSON.parse((await post('paper.invoice', { invoiceId: env.invoiceId })).text) as OperationAnswer);
    assert.deepEqual(Buffer.from(read.bytesBase64, 'base64'), env.canonicalPdf);
    assert.deepEqual(env.invoice().issue?.paper, env.reference);
    const voided = ok<{ replayed?: boolean; revision: number }>(JSON.parse((await post('billing.void_invoice', voidRequest)).text) as OperationAnswer);
    assert.notEqual(voided.replayed, true);
    assert.equal(env.invoice().status, 'void');
    const replayed = ok<{ replayed?: boolean; revision: number }>(JSON.parse((await post('billing.void_invoice', voidRequest)).text) as OperationAnswer);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.revision, voided.revision);
    assert.equal(env.billing.read().history.filter((entry) => entry.requestId === 'void-native').length, 1);
  } finally {
    if (!released) {
      reader.release();
      await reader.exited;
    }
  }
});
