import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDraft, setLineAmount } from '../src/draws/engine.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { issueDraw } from '../src/draws/packet.ts';
import { billingStoreFor } from './billing-store.ts';
import { drawsStoreFor, type DrawsRecord } from './draws-store.ts';
import { createJobStore } from './job-store.ts';
import { runOperation, type OperationAnswer } from './operations.ts';

const actor = { kind: 'person' } as const;
const at = '2026-12-02T12:00:00.000Z';
const legacyJob = 'synthetic-legacy';
const currentJob = 'synthetic-current';
const drawId = 'draw-1';
const legacyInvoice = 'inv-synthetic-legacy';
const entry = fileURLToPath(new URL('./listen.ts', import.meta.url));

// Keep the real entry point and socket bind. Change only the port for isolation and, in the
// selected child, pause a disk boundary until the parent has exercised the competing process or request.
const preload = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs';
  import { Server } from 'node:http';
  import { syncBuiltinESMExports } from 'node:module';
  import { basename } from 'node:path';
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (port, host, ready) {
    if (port !== 5199 || host !== '127.0.0.1') throw new Error('unexpected listener');
    this.prependOnceListener('listening', () => process.send({ kind: 'bound', port: this.address().port }));
    return listen.call(this, Number(process.env.PROJECTS_TEST_PORT), host, ready);
  };

  const mode = process.env.PROJECTS_TEST_PAUSE;
  const wait = Atomics.wait;
  function pause(kind) {
    process.send({ kind });
    const deadline = Date.now() + 10000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync('continue-test')) {
      if (Date.now() > deadline) throw new Error('test did not release ' + kind);
      wait(sleeper, 0, 0, 10);
    }
  }
  if (mode) {
    const rename = fs.renameSync;
    let intercepted = false;
    fs.renameSync = (from, to) => {
      if (!intercepted && basename(to) === (mode === 'retry' ? 'draws.json' : 'billing.json')) {
        intercepted = true;
        if (mode === 'retry') throw Object.assign(new Error('synthetic rename lock'), { code: 'EPERM' });
        pause('recovering');
      }
      rename(from, to);
    };
    syncBuiltinESMExports();
    if (mode === 'retry') {
      Atomics.wait = (...args) => {
        pause('retrying');
        return wait(...args);
      };
    }
  }
`)}`;

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-startup-'));
  const jobs = createJobStore(join(directory, 'data'));
  const draws = drawsStoreFor(jobs);
  const billing = billingStoreFor(jobs);
  const customer = runOperation(jobs, 'billing.create_customer', {
    customerId: 'synthetic-customer', requestId: 'seed-customer', name: 'Synthetic Customer', billingAddress: '1 Synthetic Road',
  }, actor);
  assert.ok(customer.ok, JSON.stringify(customer));
  const children: { stop: () => void; exited: Promise<unknown> }[] = [];
  t.after(async () => {
    for (const child of children) child.stop();
    await Promise.all(children.map((child) => child.exited));
    rmSync(directory, { recursive: true, force: true });
  });

  function start(port = 0, pause = '') {
    const child = fork(entry, [], {
      cwd: directory, silent: true,
      execArgv: ['--experimental-strip-types', '--import', preload],
      env: { ...process.env, PROJECTS_TEST_PORT: String(port), PROJECTS_TEST_PAUSE: pause },
    });
    let stdout = '';
    let stderr = '';
    let announceReady!: (output: string) => void;
    const ready = new Promise<string>((resolve) => { announceReady = resolve; });
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.includes('local api pid')) announceReady(stdout);
    });
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const exited = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
    const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill(); };
    children.push({ stop, exited });
    const events = on(child, 'message', { signal: t.signal });
    return {
      exited,
      stop,
      ready: Promise.race([ready, exited.then(() => '')]),
      async next(kind: string) {
        const event = await Promise.race([events.next(), exited]);
        assert.ok('value' in event, JSON.stringify(event));
        const [message] = event.value as [{ kind: string; port?: number }];
        assert.equal(message.kind, kind);
        return message.port!;
      },
    };
  }

  function seedDraw(jobId: string, legacy = false) {
    const draft = createDraft({ ...syntheticDrawBook(), jobId }, drawId);
    const book = setLineAmount(draft, drawId, 'ln-foundation', 100);
    // An earlier version persisted the issued Draw with an invoice ID but without prepared Billing details.
    const saved = legacy ? issueDraw(book, { drawId, requestId: 'legacy-issue', chargeId: 'legacy-charge', actor, issuedAt: at, invoiceId: legacyInvoice }) : book;
    const result = draws.create(jobId, {
      requestId: 'seed-draw', contentHash: jobId, meta: { actor, operation: 'seed', at },
    }, () => ({ book: saved, data: null }));
    assert.equal(result.status, 'accepted');
  }

  return {
    start, seedDraw, billing,
    release: () => writeFileSync(join(directory, 'continue-test'), ''),
    billingPath: join(jobs.directory, 'billing.json'),
    drawsPath: join(jobs.directory, 'draws.json'),
  };
}

function call(t: TestContext, port: number, operation: string, input: Record<string, unknown>) {
  let didSend!: () => void;
  const sent = new Promise<void>((resolve) => { didSend = resolve; });
  const answer = new Promise<OperationAnswer>((resolve, reject) => {
    const req = request(`http://127.0.0.1:${port}/api/operations/${operation}`, {
      method: 'POST', agent: false, headers: { 'content-type': 'application/json' }, signal: t.signal,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body) as OperationAnswer); } catch (error) { reject(error); }
      });
      res.on('error', reject);
    });
    req.on('finish', didSend);
    req.on('error', reject);
    req.end(JSON.stringify({ actor, input }));
  });
  return { sent, answer };
}

test('a duplicate startup cannot use the invoice number frozen by a Draws write retry', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  f.seedDraw(currentJob);
  const incumbent = f.start(0, 'retry');
  const port = await incumbent.next('bound');
  assert.match(await incumbent.ready, /local api pid/);
  // Model a legacy outstanding issue already on disk while the incumbent is idle.
  f.seedDraw(legacyJob, true);
  const oldBilling = readFileSync(f.billingPath);
  const oldDraws = readFileSync(f.drawsPath);
  const issue = { jobId: currentJob, drawId, baseRevision: 1, requestId: 'issue-current' };
  const pending = call(t, port, 'draws.issue_draw', issue);
  await incumbent.next('retrying');
  const stagedBytes = readFileSync(`${f.drawsPath}.tmp`);
  const staged = JSON.parse(stagedBytes.toString('utf8')) as { jobs: Record<string, DrawsRecord> };
  const number = staged.jobs[currentJob]?.book.draws[0]?.issue?.preparedInvoice?.face.number;
  assert.equal(number, 'INV-0001');

  const duplicate = await f.start(port).exited;
  const afterDuplicateBilling = readFileSync(f.billingPath);
  const afterDuplicateDraws = readFileSync(f.drawsPath);
  const afterDuplicateStage = readFileSync(`${f.drawsPath}.tmp`);
  f.release();
  const answer = await pending.answer;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.doesNotMatch(duplicate.stdout, /issued missing invoice|local api pid/);
  assert.deepEqual(afterDuplicateBilling, oldBilling);
  assert.deepEqual(afterDuplicateDraws, oldDraws);
  assert.deepEqual(afterDuplicateStage, stagedBytes);
  const result = answer.result as { invoice: { invoiceId: string; number: string }; revision: number };
  assert.equal(result.revision, 2);
  assert.equal(result.invoice.number, number);
  const saved = f.billing.read();
  assert.deepEqual(Object.keys(saved.invoices), [result.invoice.invoiceId]);
  assert.equal(saved.settings.nextNumber, 2);
  const replay = await call(t, port, 'draws.issue_draw', issue).answer;
  assert.ok(replay.ok, JSON.stringify(replay));
  assert.equal((replay.result as typeof result & { replayed: boolean }).replayed, true);
  assert.equal((replay.result as typeof result).invoice.number, number);
});

test('the winning startup finishes legacy recovery before announcing readiness or handling a queued request', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  f.seedDraw(legacyJob, true);
  const api = f.start(0, 'recovery');
  const port = await api.next('bound');
  await api.next('recovering');
  const first = call(t, port, 'billing.list_invoices', {});
  await first.sent;
  assert.equal(f.billing.read().invoices[legacyInvoice], undefined);
  f.release();
  const answer = await first.answer;
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.deepEqual((answer.result as { invoices: { invoiceId: string; number: string }[] }).invoices.map(({ invoiceId, number }) => [invoiceId, number]), [[legacyInvoice, 'INV-0001']]);
  assert.match(await api.ready, /issued missing invoice INV-0001[^\n]*\r?\nlocal api pid/);
});

test('the winning startup reports a failed recovery and still serves the API', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  f.seedDraw(legacyJob, true);
  mkdirSync(`${f.billingPath}.tmp`);
  const oldBilling = readFileSync(f.billingPath);
  const api = f.start();
  const port = await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  const answer = await call(t, port, 'billing.list_invoices', {}).answer;
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.deepEqual((answer.result as { invoices: unknown[] }).invoices, []);
  assert.deepEqual(readFileSync(f.billingPath), oldBilling);
  api.stop();
  assert.match((await api.exited).stderr, /could not issue the invoice for synthetic-legacy Draw draw-1:/);
});
