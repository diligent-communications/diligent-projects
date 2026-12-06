import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { on, once } from 'node:events';
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { paperLayouts } from '../src/documents/paper-layouts.ts';
import { createDraft, setLineAmount } from '../src/draws/engine.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { issueDraw } from '../src/draws/packet.ts';
import { createDeviceBridgeClient, type DeviceAdapter } from '../src/offline/device-edits-bridge.ts';
import { pairTestProfile } from '../src/offline/device-pairing-fixture.ts';
import { billingStoreFor } from './billing-store.ts';
import { deviceMailboxFor, type DevicePageAuth } from './device-edits-mailbox.ts';
import { drawsStoreFor, type DrawsRecord } from './draws-store.ts';
import { createJobStore } from './job-store.ts';
import { runOperation, storeDocument, type OperationAnswer } from './operations.ts';
import { paperStore } from './paper-store.ts';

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
  // Attachment custody: shorten the idle retry, hold stages like a Windows handle would, or pause before a byte publish.
  const setIntervalOriginal = globalThis.setInterval;
  globalThis.setInterval = (callback, delay, ...args) =>
    setIntervalOriginal(callback, delay === 30000 && process.env.PROJECTS_TEST_IDLE_MS ? Number(process.env.PROJECTS_TEST_IDLE_MS) : delay, ...args);
  const stageName = /^\.staging-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (process.env.PROJECTS_TEST_HOLD) {
    const remove = fs.rmSync;
    fs.rmSync = (target, options) => {
      if (stageName.test(basename(String(target))) && fs.existsSync('held-test')) {
        throw Object.assign(new Error('synthetic stage still open'), { code: 'EBUSY' });
      }
      return remove(target, options);
    };
    syncBuiltinESMExports();
  }
  // Logo stage maintenance: hold logo stages like a Windows handle would while held-logo-test exists.
  if (process.env.PROJECTS_TEST_LOGO_HOLD) {
    const removeLogo = fs.rmSync;
    const logoStage = /^[0-9a-f]{64}([.][0-9a-f-]{36})?[.]tmp$/;
    fs.rmSync = (target, options) => {
      if (logoStage.test(basename(String(target))) && fs.existsSync('held-logo-test')) {
        throw Object.assign(new Error('synthetic logo stage still open'), { code: 'EBUSY' });
      }
      return removeLogo(target, options);
    };
    syncBuiltinESMExports();
  }
  // Bill-document stage maintenance: hold bill stages like a Windows handle would while held-bill-test exists.
  if (process.env.PROJECTS_TEST_BILL_HOLD) {
    const removeBill = fs.rmSync;
    const billStage = /^[0-9a-f]{64}([.][0-9a-f-]{36})?[.]tmp$/;
    fs.rmSync = (target, options) => {
      if (billStage.test(basename(String(target))) && String(target).includes('bill-documents') && fs.existsSync('held-bill-test')) {
        throw Object.assign(new Error('synthetic bill stage still open'), { code: 'EBUSY' });
      }
      return removeBill(target, options);
    };
    syncBuiltinESMExports();
  }
  // Native bill hold: at the first bill-document publish, tell the test which stage is about to be published and wait
  // until it has opened that stage with a real Windows handle (bill-hold-ready), so the publish meets a real reader.
  if (process.env.PROJECTS_TEST_BILL_NATIVE_HOLD) {
    const renameBill = fs.renameSync;
    let announced = false;
    fs.renameSync = (from, to) => {
      if (!announced && String(to).includes('bill-documents') && /^[0-9a-f]{64}$/.test(basename(String(to)))) {
        announced = true;
        process.send({ kind: 'billStaging', path: String(from) });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; !fs.existsSync('bill-hold-ready'); waited += 10) {
          if (waited > 20000) throw new Error('the test did not hold the bill stage');
          wait(sleeper, 0, 0, 10);
        }
      }
      return renameBill(from, to);
    };
    syncBuiltinESMExports();
  }
  // Paper keep scratch maintenance: hold files inside keep scratch folders like a Windows handle would while
  // held-paper-test exists.
  if (process.env.PROJECTS_TEST_PAPER_HOLD) {
    const unlinkPaper = fs.unlinkSync;
    const scratchFolder = /^\.staging-[0-9a-f]{64}-[0-9a-f-]{36}$/;
    fs.unlinkSync = (target) => {
      const path = String(target);
      const parent = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf(String.fromCharCode(92))));
      if (scratchFolder.test(basename(parent)) && fs.existsSync('held-paper-test')) {
        throw Object.assign(new Error('synthetic paper scratch file still open'), { code: 'EBUSY' });
      }
      return unlinkPaper(target);
    };
    syncBuiltinESMExports();
  }
  // Native paper hold: at the first keep publish, tell the test which scratch folder is about to be renamed and wait
  // until it has opened that folder's PDF with a real Windows handle (paper-hold-ready).
  if (process.env.PROJECTS_TEST_PAPER_NATIVE_HOLD) {
    const renamePaper = fs.renameSync;
    let announced = false;
    fs.renameSync = (from, to) => {
      if (!announced && /^\.staging-[0-9a-f]{64}-[0-9a-f-]{36}$/.test(basename(String(from)))) {
        announced = true;
        process.send({ kind: 'paperStaging', path: String(from) });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; !fs.existsSync('paper-hold-ready'); waited += 10) {
          if (waited > 20000) throw new Error('the test did not hold the paper scratch');
          wait(sleeper, 0, 0, 10);
        }
      }
      return renamePaper(from, to);
    };
    syncBuiltinESMExports();
  }
  // Jobs save stage maintenance: hold Jobs stages like a Windows handle would while held-jobs-test exists.
  if (process.env.PROJECTS_TEST_JOBS_HOLD) {
    const unlinkJobs = fs.unlinkSync;
    const jobsStage = /^jobs[.]json[.][0-9a-f-]{36}[.]tmp$/;
    fs.unlinkSync = (target) => {
      if (jobsStage.test(basename(String(target))) && fs.existsSync('held-jobs-test')) {
        throw Object.assign(new Error('synthetic jobs stage still open'), { code: 'EBUSY' });
      }
      return unlinkJobs(target);
    };
    syncBuiltinESMExports();
  }
  // Native Jobs hold: at the first jobs.json replacement, tell the test which stage is about to be renamed and wait
  // until it has opened that stage with a real Windows handle (jobs-hold-ready).
  if (process.env.PROJECTS_TEST_JOBS_NATIVE_HOLD) {
    const renameJobs = fs.renameSync;
    let announced = false;
    fs.renameSync = (from, to) => {
      if (!announced && basename(String(to)) === 'jobs.json' && /^jobs[.]json[.][0-9a-f-]{36}[.]tmp$/.test(basename(String(from)))) {
        announced = true;
        process.send({ kind: 'jobsStaging', path: String(from) });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; !fs.existsSync('jobs-hold-ready'); waited += 10) {
          if (waited > 20000) throw new Error('the test did not hold the jobs stage');
          wait(sleeper, 0, 0, 10);
        }
      }
      return renameJobs(from, to);
    };
    syncBuiltinESMExports();
  }
  // Draws save stage maintenance: hold Draws stages like a Windows handle would while held-draws-test exists.
  if (process.env.PROJECTS_TEST_DRAWS_STAGE_HOLD) {
    const unlinkDraws = fs.unlinkSync;
    const drawsStage = /^draws[.]json[.][0-9a-f-]{36}[.]tmp$/;
    fs.unlinkSync = (target) => {
      if (drawsStage.test(basename(String(target))) && fs.existsSync('held-draws-test')) {
        throw Object.assign(new Error('synthetic draws stage still open'), { code: 'EBUSY' });
      }
      return unlinkDraws(target);
    };
    syncBuiltinESMExports();
  }
  // Native Draws hold: at the first draws.json replacement, tell the test which stage is about to be renamed and wait
  // until it has opened that stage with a real Windows handle (draws-hold-ready).
  if (process.env.PROJECTS_TEST_DRAWS_NATIVE_HOLD) {
    const renameDraws = fs.renameSync;
    let announced = false;
    fs.renameSync = (from, to) => {
      if (!announced && basename(String(to)) === 'draws.json') {
        announced = true;
        process.send({ kind: 'drawsStaging', path: String(from) });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; !fs.existsSync('draws-hold-ready'); waited += 10) {
          if (waited > 20000) throw new Error('the test did not hold the draws stage');
          wait(sleeper, 0, 0, 10);
        }
      }
      return renameDraws(from, to);
    };
    syncBuiltinESMExports();
  }
  // Billing save failure: refuse creating a Billing stage the way a folder at that name would (EISDIR).
  if (process.env.PROJECTS_TEST_BILLING_STAGE_BLOCK) {
    const openBilling = fs.openSync;
    fs.openSync = (target, ...rest) => {
      if (/^billing[.]json[.][0-9a-f-]{36}[.]tmp$/.test(basename(String(target)))) {
        throw Object.assign(new Error('synthetic EISDIR creating the billing.json stage'), { code: 'EISDIR', syscall: 'open' });
      }
      return openBilling(target, ...rest);
    };
    syncBuiltinESMExports();
  }
  // Billing save stage maintenance: hold Billing stages like a Windows handle would while held-billing-test exists.
  if (process.env.PROJECTS_TEST_BILLING_STAGE_HOLD) {
    const unlinkBilling = fs.unlinkSync;
    const billingStage = /^billing[.]json[.][0-9a-f-]{36}[.]tmp$/;
    fs.unlinkSync = (target) => {
      if (billingStage.test(basename(String(target))) && fs.existsSync('held-billing-test')) {
        throw Object.assign(new Error('synthetic billing stage still open'), { code: 'EBUSY' });
      }
      return unlinkBilling(target);
    };
    syncBuiltinESMExports();
  }
  // Native Billing hold: at the first billing.json replacement, tell the test which stage is about to be renamed and wait
  // until it has opened that stage with a real Windows handle (billing-hold-ready).
  if (process.env.PROJECTS_TEST_BILLING_NATIVE_HOLD) {
    const renameBilling = fs.renameSync;
    let announced = false;
    fs.renameSync = (from, to) => {
      if (!announced && basename(String(to)) === 'billing.json') {
        announced = true;
        process.send({ kind: 'billingStaging', path: String(from) });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; !fs.existsSync('billing-hold-ready'); waited += 10) {
          if (waited > 20000) throw new Error('the test did not hold the billing stage');
          wait(sleeper, 0, 0, 10);
        }
      }
      return renameBilling(from, to);
    };
    syncBuiltinESMExports();
  }
  // Wording save stage maintenance: hold wording stages like a Windows handle would while held-wording-test exists.
  if (process.env.PROJECTS_TEST_WORDING_STAGE_HOLD) {
    const unlinkWording = fs.unlinkSync;
    const wordingStage = /^wording[.]json[.][0-9a-f-]{36}[.]tmp$/;
    fs.unlinkSync = (target) => {
      if (wordingStage.test(basename(String(target))) && fs.existsSync('held-wording-test')) {
        throw Object.assign(new Error('synthetic wording stage still open'), { code: 'EBUSY' });
      }
      return unlinkWording(target);
    };
    syncBuiltinESMExports();
  }
  // Native wording hold: at the first wording.json replacement, tell the test which stage is about to be renamed and wait
  // until it has opened that stage with a real Windows handle (wording-hold-ready).
  if (process.env.PROJECTS_TEST_WORDING_NATIVE_HOLD) {
    const renameWording = fs.renameSync;
    let announced = false;
    fs.renameSync = (from, to) => {
      if (!announced && basename(String(to)) === 'wording.json') {
        announced = true;
        process.send({ kind: 'wordingStaging', path: String(from) });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; !fs.existsSync('wording-hold-ready'); waited += 10) {
          if (waited > 20000) throw new Error('the test did not hold the wording stage');
          wait(sleeper, 0, 0, 10);
        }
      }
      return renameWording(from, to);
    };
    syncBuiltinESMExports();
  }
  // Native wording setup holds: pause the first N distinct renames onto wording.json (each stage's first attempt), tell
  // the test which stage is about to be renamed, and wait until it has opened it with a real Windows handle.
  if (process.env.PROJECTS_TEST_WORDING_SETUP_HOLDS) {
    const renameSetup = fs.renameSync;
    const holds = Number(process.env.PROJECTS_TEST_WORDING_SETUP_HOLDS);
    const seen = new Set();
    fs.renameSync = (from, to) => {
      if (seen.size < holds && basename(String(to)) === 'wording.json' && !seen.has(String(from))) {
        seen.add(String(from));
        process.send({ kind: 'wordingSetupStaging', path: String(from) });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; !fs.existsSync('wording-setup-ready-' + seen.size); waited += 10) {
          if (waited > 30000) throw new Error('the test did not hold the wording setup stage');
          wait(sleeper, 0, 0, 10);
        }
      }
      return renameSetup(from, to);
    };
    syncBuiltinESMExports();
  }
  // Schedule save stage maintenance: hold Schedule stages like a Windows handle would while held-schedule-test exists.
  if (process.env.PROJECTS_TEST_SCHEDULE_STAGE_HOLD) {
    const unlinkSchedule = fs.unlinkSync;
    const scheduleStage = /^schedules[.]json[.][0-9a-f-]{36}[.]tmp$/;
    fs.unlinkSync = (target) => {
      if (scheduleStage.test(basename(String(target))) && fs.existsSync('held-schedule-test')) {
        throw Object.assign(new Error('synthetic schedule stage still open'), { code: 'EBUSY' });
      }
      return unlinkSchedule(target);
    };
    syncBuiltinESMExports();
  }
  // Native Schedule hold: at the first schedules.json replacement, tell the test which stage is about to be renamed and
  // wait until it has opened that stage with a real Windows handle (schedule-hold-ready).
  if (process.env.PROJECTS_TEST_SCHEDULE_NATIVE_HOLD) {
    const renameSchedule = fs.renameSync;
    let announced = false;
    fs.renameSync = (from, to) => {
      if (!announced && basename(String(to)) === 'schedules.json') {
        announced = true;
        process.send({ kind: 'scheduleStaging', path: String(from) });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; !fs.existsSync('schedule-hold-ready'); waited += 10) {
          if (waited > 20000) throw new Error('the test did not hold the schedule stage');
          wait(sleeper, 0, 0, 10);
        }
      }
      return renameSchedule(from, to);
    };
    syncBuiltinESMExports();
  }
  // Device mailbox stage maintenance: hold mailbox stages like a Windows handle would while held-mailbox-test exists.
  if (process.env.PROJECTS_TEST_MAILBOX_STAGE_HOLD) {
    const unlinkMailbox = fs.unlinkSync;
    const mailboxStage = /^device-edits[.]json[.][0-9a-f-]{36}[.]tmp$/;
    fs.unlinkSync = (target) => {
      if (mailboxStage.test(basename(String(target))) && fs.existsSync('held-mailbox-test')) {
        throw Object.assign(new Error('synthetic mailbox stage still open'), { code: 'EBUSY' });
      }
      return unlinkMailbox(target);
    };
    syncBuiltinESMExports();
  }
  // Native mailbox hold: once mailbox-hold-armed exists, at the next device-edits.json replacement tell the test which
  // stage is about to be renamed and wait until it has opened that stage with a real Windows handle (mailbox-hold-ready).
  if (process.env.PROJECTS_TEST_MAILBOX_NATIVE_HOLD) {
    const renameMailbox = fs.renameSync;
    let announced = false;
    fs.renameSync = (from, to) => {
      if (!announced && basename(String(to)) === 'device-edits.json' && fs.existsSync('mailbox-hold-armed')) {
        announced = true;
        process.send({ kind: 'mailboxStaging', path: String(from) });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; !fs.existsSync('mailbox-hold-ready'); waited += 10) {
          if (waited > 20000) throw new Error('the test did not hold the mailbox stage');
          wait(sleeper, 0, 0, 10);
        }
      }
      return renameMailbox(from, to);
    };
    syncBuiltinESMExports();
  }
  // Theme save stage maintenance: hold theme stages like a Windows handle would while held-theme-test exists.
  if (process.env.PROJECTS_TEST_THEME_STAGE_HOLD) {
    const unlinkTheme = fs.unlinkSync;
    const themeStage = /^theme[.]json[.][0-9a-f-]{36}[.]tmp$/;
    fs.unlinkSync = (target) => {
      if (themeStage.test(basename(String(target))) && fs.existsSync('held-theme-test')) {
        throw Object.assign(new Error('synthetic theme stage still open'), { code: 'EBUSY' });
      }
      return unlinkTheme(target);
    };
    syncBuiltinESMExports();
  }
  // Native theme hold: at the first theme.json replacement, tell the test which stage is about to be renamed and wait
  // until it has opened that stage with a real Windows handle (theme-hold-ready).
  if (process.env.PROJECTS_TEST_THEME_NATIVE_HOLD) {
    const renameTheme = fs.renameSync;
    let announced = false;
    fs.renameSync = (from, to) => {
      if (!announced && basename(String(to)) === 'theme.json') {
        announced = true;
        process.send({ kind: 'themeStaging', path: String(from) });
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; !fs.existsSync('theme-hold-ready'); waited += 10) {
          if (waited > 20000) throw new Error('the test did not hold the theme stage');
          wait(sleeper, 0, 0, 10);
        }
      }
      return renameTheme(from, to);
    };
    syncBuiltinESMExports();
  }
  if (process.env.PROJECTS_TEST_PUBLISH_PAUSE) {
    const rename = fs.renameSync;
    let paused = false;
    fs.renameSync = (from, to) => {
      if (!paused && stageName.test(basename(String(from))) && !basename(String(to)).startsWith('.')) {
        paused = true;
        process.send({ kind: 'publishing', path: String(from) });
        const deadline = Date.now() + 15000;
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync('continue-test')) {
          if (Date.now() > deadline) throw new Error('test did not release publishing');
          wait(sleeper, 0, 0, 10);
        }
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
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

  function start(port = 0, pause = '', extra: Record<string, string> = {}) {
    const child = fork(entry, [], {
      cwd: directory, silent: true,
      execArgv: ['--experimental-strip-types', '--import', preload],
      env: { ...process.env, PROJECTS_TEST_PORT: String(port), PROJECTS_TEST_PAUSE: pause, ...extra },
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
    async function message(kind: string) {
      const event = await Promise.race([events.next(), exited]);
      assert.ok('value' in event, JSON.stringify(event));
      const [received] = event.value as [{ kind: string; port?: number; path?: string }];
      assert.equal(received.kind, kind);
      return received;
    }
    return {
      exited,
      stop,
      stderr: () => stderr,
      ready: Promise.race([ready, exited.then(() => '')]),
      async next(kind: string) {
        return (await message(kind)).port!;
      },
      message,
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
    start, seedDraw, billing, jobs, directory,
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
  // This save's own stage beside draws.json: `draws.json.<uuid>.tmp`.
  const stagePath = join(f.drawsPath, '..', readdirSync(join(f.drawsPath, '..')).find((name) => /^draws[.]json[.][0-9a-f-]{36}[.]tmp$/.test(name))!);
  const stagedBytes = readFileSync(stagePath);
  const staged = JSON.parse(stagedBytes.toString('utf8')) as { jobs: Record<string, DrawsRecord> };
  const number = staged.jobs[currentJob]?.book.draws[0]?.issue?.preparedInvoice?.face.number;
  assert.equal(number, 'INV-0001');

  const duplicate = await f.start(port).exited;
  const afterDuplicateBilling = readFileSync(f.billingPath);
  const afterDuplicateDraws = readFileSync(f.drawsPath);
  const afterDuplicateStage = readFileSync(stagePath);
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
  const oldBilling = readFileSync(f.billingPath);
  // Every Billing save in the listener fails creating its own stage, as a folder at that name would.
  const api = f.start(0, '', { PROJECTS_TEST_BILLING_STAGE_BLOCK: '1' });
  const port = await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  const answer = await call(t, port, 'billing.list_invoices', {}).answer;
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.deepEqual((answer.result as { invoices: unknown[] }).invoices, []);
  assert.deepEqual(readFileSync(f.billingPath), oldBilling);
  api.stop();
  assert.match((await api.exited).stderr, /could not issue the invoice for synthetic-legacy Draw draw-1:/);
});

// ---------------------------------------------------------------------------------------------------------------
// Attachment stages left under custody by an earlier process.

const custodyJob = 'synthetic-custody';
const planBytes = Buffer.from('synthetic custody plan\n');
const stageName = /^\.staging-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function custodyFiles(f: ReturnType<typeof fixture>) {
  const folder = join(f.jobs.directory, 'documents', custodyJob);
  return {
    folder,
    stages: () => (existsSync(folder) ? readdirSync(folder).filter((name) => stageName.test(name)) : []),
    intents: () => readdirSync(f.jobs.directory).filter((name) => name.startsWith('.staging-intent+')),
  };
}

/** In this process, fail one app upload's byte rename and the stage's removal, as a Windows handle would. */
function leaveHeldStage(t: TestContext, f: ReturnType<typeof fixture>) {
  const created = runOperation(f.jobs, 'job.create', { jobId: custodyJob, customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Road' }, actor);
  assert.ok(created.ok, JSON.stringify(created));
  const destination = join(f.jobs.directory, 'documents', custodyJob, 'plan');
  const rename = fs.renameSync;
  const remove = fs.rmSync;
  let stage = '';
  const renames = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === destination) {
      stage = String(from);
      throw Object.assign(new Error('synthetic sharing violation'), { code: 'EPERM' });
    }
    rename(from, to);
  });
  const removes = t.mock.method(fs, 'rmSync', (target: fs.PathLike, options?: fs.RmOptions) => {
    if (String(target) === stage) throw Object.assign(new Error('synthetic stage still open'), { code: 'EBUSY' });
    remove(target, options);
  });
  syncBuiltinESMExports();
  try {
    // Every bounded attempt is refused: the app upload's retryable busy refusal, with the rename error as its cause.
    assert.throws(() => storeDocument(f.jobs, custodyJob, { id: 'plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' }, planBytes),
      (error) => (error as { code?: string }).code === 'attachment_publication_busy' && /synthetic sharing violation/.test(String((error as Error).cause)));
  } finally {
    renames.mock.restore();
    removes.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readFileSync(stage), planBytes);
  return stage;
}

const attachPlan = { jobId: custodyJob, baseRevision: 1, requestId: 'attach-plan', documentId: 'plan', name: 'plan.txt', mediaType: 'text/plain', bytesBase64: planBytes.toString('base64') };

async function eventually(check: () => boolean, what: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function saveOnceAndReplay(t: TestContext, port: number) {
  const saved = await call(t, port, 'document.attach', attachPlan).answer;
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.equal((saved.result as { revision: number }).revision, 2);
  const replay = await call(t, port, 'document.attach', attachPlan).answer;
  assert.ok(replay.ok, JSON.stringify(replay));
  assert.deepEqual([(replay.result as { revision: number }).revision, (replay.result as { replayed: boolean }).replayed], [2, true]);
}

test('the winning startup removes an attachment stage left by an earlier process before announcing readiness', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const stage = leaveHeldStage(t, f);
  const files = custodyFiles(f);
  assert.equal(files.intents().length, 1);
  const api = f.start();
  const port = await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  // No request yet: startup alone verified and removed the stage and retired its intent.
  assert.equal(existsSync(stage), false);
  assert.deepEqual(files.intents(), []);
  assert.doesNotMatch(api.stderr(), /attachment stages kept/);
  await saveOnceAndReplay(t, port);
});

test('an idle listener removes a held stage once it is released, without another request', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const stage = leaveHeldStage(t, f);
  const files = custodyFiles(f);
  writeFileSync(join(f.directory, 'held-test'), '');
  const api = f.start(0, '', { PROJECTS_TEST_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.match(api.stderr(), /attachment stages kept for a later attempt: 1/);
  // Several idle turns while still held: the stage and its intent stay.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(readFileSync(stage), planBytes);
  assert.equal(files.intents().length, 1);
  rmSync(join(f.directory, 'held-test'));
  await eventually(() => !existsSync(stage) && files.intents().length === 0, 'idle recovery');
  await saveOnceAndReplay(t, port);
});

test('startup and idle recovery do not read or remove through a linked job folder', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const stage = leaveHeldStage(t, f);
  const files = custodyFiles(f);
  const outside = mkdtempSync(join(tmpdir(), 'projects-startup-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const moved = join(outside, 'moved');
  renameSync(files.folder, moved);
  symlinkSync(moved, files.folder, process.platform === 'win32' ? 'junction' : 'dir');
  const api = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '50' });
  await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.match(api.stderr(), /attachment stages kept for a later attempt: 1/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(readFileSync(join(moved, basename(stage))), planBytes);
  assert.equal(files.intents().length, 1);
  unlinkSync(files.folder);
  renameSync(moved, files.folder);
  await eventually(() => !existsSync(stage) && files.intents().length === 0, 'idle recovery after the folder is restored');
});

/**
 * Hold a real Windows handle with no sharing, as a scanner or indexer can. The listener's own idle reads can briefly
 * share the file, so the helper retries the open and reports `locked` only once it holds the handle.
 */
/** Hold `path` open in another process. The default shares nothing; `Read` lets readers in but still blocks a replace. */
async function holdNatively(t: TestContext, path: string, share: 'None' | 'Read' = 'None') {
  const access = share === 'None' ? 'ReadWrite' : 'Read';
  const script = [
    `$path = '${path.replaceAll("'", "''")}'`,
    '$h = $null',
    `for ($i = 0; $i -lt 200 -and $null -eq $h; $i++) { try { $h = [System.IO.File]::Open($path, 'Open', '${access}', '${share}') } catch { Start-Sleep -Milliseconds 10 } }`,
    'if ($null -eq $h) { [Console]::Error.WriteLine(\'could not take the handle\'); exit 3 }',
    "[Console]::Out.WriteLine('locked')",
    '[void][Console]::In.ReadLine()',
    '$h.Dispose()',
  ].join('; ');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = once(child, 'exit');
  // Never let a failed test leave the handle open or keep the runner alive.
  child.unref();
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = '';
  let errors = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      if (output.split(/\r?\n/).includes('locked')) resolve();
    });
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk; });
    void exited.then(() => reject(new Error(`lock helper exited: ${output}${errors}`)));
  });
  return async () => {
    child.stdin!.end('\n');
    await exited;
  };
}

test('native Windows: a sharing lock held through a listener restart is cleared once released, and the same request saves once', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  const created = runOperation(f.jobs, 'job.create', { jobId: custodyJob, customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Road' }, actor);
  assert.ok(created.ok, JSON.stringify(created));
  const files = custodyFiles(f);
  const destination = join(files.folder, 'plan');
  const jobsBefore = readFileSync(join(f.jobs.directory, 'jobs.json'));

  const first = f.start(0, '', { PROJECTS_TEST_PUBLISH_PAUSE: '1' });
  const firstPort = await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  const pending = call(t, firstPort, 'document.attach', attachPlan);
  const { path: stage } = await first.message('publishing');
  assert.ok(stage);
  const [intentName] = files.intents();
  assert.ok(intentName);
  const intent = JSON.parse(readFileSync(join(f.jobs.directory, intentName), 'utf8')) as { dev: string; ino: string };
  const stageInfo = lstatSync(stage, { bigint: true });
  assert.deepEqual([String(stageInfo.dev), String(stageInfo.ino)], [intent.dev, intent.ino]);
  const unlock = await holdNatively(t, stage);
  f.release();
  // Every real rename attempt and the stage's removal meet the held handle; the answer is the retryable busy refusal.
  const failed = await pending.answer;
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(!failed.ok && failed.error.code, 'attachment_publication_busy');
  assert.equal(existsSync(stage), true);
  assert.equal(existsSync(destination), false);
  assert.deepEqual(files.intents(), [intentName]);
  first.stop();
  await first.exited;
  rmSync(join(f.directory, 'continue-test'));

  // A new process starts while the handle is still held: the stage stays under its intent.
  const second = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
  const port = await second.next('bound');
  assert.match(await second.ready, /local api pid/);
  assert.match(second.stderr(), /attachment stages kept for a later attempt: 1/);
  // The handle denies reads too, so only the stage's metadata can be checked while it is held.
  assert.throws(() => readFileSync(stage), { code: 'EBUSY' });
  assert.equal(lstatSync(stage).size, planBytes.length);
  assert.deepEqual(readFileSync(join(f.jobs.directory, 'jobs.json')), jobsBefore);
  await unlock();
  await eventually(() => !existsSync(stage) && files.intents().length === 0, 'idle recovery after the handle closed', 15000);
  await saveOnceAndReplay(t, port);
  assert.deepEqual(readFileSync(destination), planBytes);
});

test('native Windows: an intersecting intent that cannot be read refuses the replay and keeps saved bytes and revision', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  const created = runOperation(f.jobs, 'job.create', { jobId: custodyJob, customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Road' }, actor);
  assert.ok(created.ok, JSON.stringify(created));
  const files = custodyFiles(f);
  const record = { id: 'plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: planBytes.length, sha256: createHash('sha256').update(planBytes).digest('hex') };
  const competing = Buffer.from(`${JSON.stringify(record)}\n`);
  // In this process: `plan` saves its bytes but not its record, then `plan.json` takes that record path for its own bytes.
  const rename = fs.renameSync;
  const renames = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const record = String(to) === join(files.folder, 'plan.json') || String(to) === join(files.folder, 'plan.json.json');
    if (record && basename(String(from)).startsWith('.meta-')) {
      throw Object.assign(new Error('synthetic record rename locked'), { code: 'EBUSY' });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const busy = (answer: OperationAnswer) => assert.equal(!answer.ok && answer.error.code, 'attachment_publication_busy', JSON.stringify(answer));
    busy(runOperation(f.jobs, 'document.attach', attachPlan, actor));
    busy(runOperation(f.jobs, 'document.attach', {
      ...attachPlan, requestId: 'attach-plan-json', documentId: 'plan.json', name: 'plan-record.txt', bytesBase64: competing.toString('base64'),
    }, actor));
  } finally {
    renames.mock.restore();
    syncBuiltinESMExports();
  }
  const holder = files.intents().map((name) => join(f.jobs.directory, name)).find((path) => readFileSync(path, 'utf8').includes('"documentId":"plan.json"'))!;
  assert.ok(holder);
  const jobsBefore = readFileSync(join(f.jobs.directory, 'jobs.json'));

  const api = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
  const port = await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  // Startup removed the leftover record temps; both documents' bytes and both intents stay.
  assert.deepEqual(readdirSync(files.folder).sort(), ['plan', 'plan.json']);
  assert.equal(files.intents().length, 2);
  const before = new Map(readdirSync(files.folder).map((name) => [name, readFileSync(join(files.folder, name))]));
  const unlock = await holdNatively(t, holder);
  const denied = await call(t, port, 'document.attach', attachPlan).answer as unknown as { error: string };
  assert.match(denied.error, /^(EBUSY|EPERM|EACCES)\b/);
  await unlock();
  const refused = await call(t, port, 'document.attach', attachPlan).answer;
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.error.code, 'document_id_exists');
  assert.deepEqual(new Map(readdirSync(files.folder).map((name) => [name, readFileSync(join(files.folder, name))])), before);
  assert.deepEqual(readFileSync(join(f.jobs.directory, 'jobs.json')), jobsBefore);
});

// ---------------------------------------------------------------------------------------------------------------
// Logo stages left by an earlier request or process

const logoPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/mQAAAAASUVORK5CYII=', 'base64');
const logoJpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAMBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AH//Z', 'base64');
const logoDigest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const logoUpload = (bytes: Buffer, mediaType: string, fileName: string) => ({ document: { fileName, mediaType }, documentBase64: bytes.toString('base64') });

/** The PNG logo saved as the current logo, an owned unpublished JPEG stage, and a stage whose bytes do not match. */
function logoLeftovers(f: ReturnType<typeof fixture>) {
  const saved = runOperation(f.jobs, 'billing.set_logo', { baseRevision: 1, requestId: 'seed-logo', ...logoUpload(logoPng, 'image/png', 'synthetic.png') }, actor);
  assert.ok(saved.ok, JSON.stringify(saved));
  const folder = join(f.jobs.directory, 'billing-logos');
  const owned = join(folder, `${logoDigest(logoJpeg)}.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp`);
  const wrong = join(folder, `${logoDigest(logoPng)}.1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d.tmp`);
  writeFileSync(owned, logoJpeg);
  writeFileSync(wrong, logoJpeg);
  return {
    owned, wrong,
    billing: () => readFileSync(f.billingPath),
    savedLogo: () => readFileSync(join(folder, logoDigest(logoPng))),
  };
}

async function logoSavedOnceAndReplays(t: TestContext, port: number) {
  const read = await call(t, port, 'billing.read_logo', {}).answer;
  assert.ok(read.ok, JSON.stringify(read));
  assert.equal((read.result as { bytesBase64: string }).bytesBase64, logoPng.toString('base64'));
  const replace = { baseRevision: 2, requestId: 'replace-logo', ...logoUpload(logoJpeg, 'image/jpeg', 'synthetic.jpg') };
  const saved = await call(t, port, 'billing.set_logo', replace).answer;
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [3, false]);
  const replay = await call(t, port, 'billing.set_logo', replace).answer;
  assert.ok(replay.ok, JSON.stringify(replay));
  assert.deepEqual([(replay.result as { revision: number }).revision, (replay.result as { replayed: boolean }).replayed], [3, true]);
}

test('the winning startup reclaims an owned logo stage left by an earlier process and keeps an unverified one', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const logo = logoLeftovers(f);
  const billing = logo.billing();
  const api = f.start();
  const port = await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  // No request yet: startup alone verified and removed the owned stage.
  assert.equal(existsSync(logo.owned), false);
  assert.deepEqual(readFileSync(logo.wrong), logoJpeg, 'bytes that do not match the name stay');
  assert.match(api.stderr(), /logo stages kept for a later attempt: 1/);
  assert.deepEqual(logo.billing(), billing);
  assert.deepEqual(logo.savedLogo(), logoPng);
  await logoSavedOnceAndReplays(t, port);
});

test('an idle listener reclaims a held logo stage once released, and a launch that lost the bind removes nothing', { timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const logo = logoLeftovers(f);
  writeFileSync(join(f.directory, 'held-logo-test'), '');
  const winner = f.start(0, '', { PROJECTS_TEST_LOGO_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await winner.next('bound');
  assert.match(await winner.ready, /local api pid/);
  assert.match(winner.stderr(), /logo stages kept for a later attempt: 2/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(readFileSync(logo.owned), logoJpeg);
  // A second launch on the same port has no hold, so it would remove the stage if it ran maintenance. It loses the bind.
  const duplicate = await f.start(port).exited;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /local api pid|logo stages kept/);
  assert.deepEqual(readFileSync(logo.owned), logoJpeg, 'the launch that lost the bind did no maintenance');
  rmSync(join(f.directory, 'held-logo-test'));
  await eventually(() => !existsSync(logo.owned), 'idle logo stage recovery');
  assert.deepEqual(readFileSync(logo.wrong), logoJpeg);
  assert.deepEqual(logo.savedLogo(), logoPng);
  await logoSavedOnceAndReplays(t, port);
});

test('native Windows: a logo stage held through a listener restart is reclaimed once released, with the saved logo and replay intact', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  const logo = logoLeftovers(f);
  const billing = logo.billing();
  const unlock = await holdNatively(t, logo.owned);
  const first = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
  await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  assert.match(first.stderr(), /logo stages kept for a later attempt: 2/);
  first.stop();
  await first.exited;
  // A new process starts while the handle is still held: the stage stays, and so does everything saved.
  const second = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
  const port = await second.next('bound');
  assert.match(await second.ready, /local api pid/);
  assert.match(second.stderr(), /logo stages kept for a later attempt: 2/);
  assert.throws(() => readFileSync(logo.owned), { code: 'EBUSY' });
  assert.equal(lstatSync(logo.owned).size, logoJpeg.length);
  assert.deepEqual(logo.billing(), billing);
  assert.deepEqual(logo.savedLogo(), logoPng);
  await unlock();
  await eventually(() => !existsSync(logo.owned), 'idle logo stage recovery after the handle closed', 15000);
  assert.deepEqual(readFileSync(logo.wrong), logoJpeg);
  await logoSavedOnceAndReplays(t, port);
});

/** One HTTP operation call with its status and raw body, so a test can check exactly what the answer says. */
function postRaw(t: TestContext, port: number, operation: string, input: Record<string, unknown>) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(`http://127.0.0.1:${port}/api/operations/${operation}`, {
      method: 'POST', agent: false, headers: { 'content-type': 'application/json' }, signal: t.signal,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ actor, input }));
  });
}

test('native Windows: a draws.json held with FileShare.Read answers 423 draws_save_busy without a path, keeps the book, and the same request saves once after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  f.seedDraw(currentJob);
  const child = f.start(0);
  const port = await child.next('bound');
  assert.match(await child.ready, /local api pid/);
  const before = readFileSync(f.drawsPath);
  const input = { jobId: currentJob, baseRevision: 1, requestId: 'native-held-draft', drawId: 'draw-native' };
  const unlock = await holdNatively(t, f.drawsPath, 'Read');
  // Release on every path: the fixture's cleanup removes the data folder, which Windows refuses while the handle is open.
  try {
    const held = await postRaw(t, port, 'draws.create_draft', input);
    assert.equal(held.status, 423);
    assert.deepEqual(JSON.parse(held.text), {
      ok: false, operation: 'draws.create_draft',
      error: {
        code: 'draws_save_busy', details: { jobId: currentJob },
        message: 'The Draw book change was not saved because another program is still using the Draws file. The Draw book is unchanged. Send the same change again shortly.',
      },
    });
    for (const leak of [f.directory, JSON.stringify(f.directory).slice(1, -1), 'draws.json', 'EPERM', 'EBUSY', 'rename']) assert.equal(held.text.includes(leak), false, leak);
    assert.deepEqual(readFileSync(f.drawsPath), before, 'readable while held, and unchanged');
    const read = await call(t, port, 'draws.get_book', { jobId: currentJob }).answer;
    assert.ok(read.ok && (read.result as { revision: number }).revision === 1);
    assert.equal((await postRaw(t, port, 'draws.create_draft', input)).status, 423, 'the same request while still held');
  } finally {
    await unlock();
  }

  const saved = await call(t, port, 'draws.create_draft', input).answer;
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [2, false]);
  const replay = await call(t, port, 'draws.create_draft', input).answer;
  assert.ok(replay.ok && (replay.result as { replayed: boolean }).replayed);
  const record = (JSON.parse(readFileSync(f.drawsPath, 'utf8')) as { jobs: Record<string, DrawsRecord> }).jobs[currentJob]!;
  assert.deepEqual([record.revision, record.history.map((item) => item.requestId)], [2, ['seed-draw', 'native-held-draft']]);
  assert.deepEqual(readdirSync(join(f.drawsPath, '..')).filter((name) => name.startsWith('draws.json.') || name.startsWith('.staging-draws+')), [], 'no Draws stage or record is left');
  assert.equal(child.stderr(), '');
});

// ---------------------------------------------------------------------------------------------------------------
// Bill-document stages: a vendor bill file or signed copy whose publish Windows refused stays under verified ownership
// and is reclaimed by the bind winner's startup or idle pass once released.

const billFile = Buffer.from('%PDF-1.4 synthetic listener bill\n');
const otherBill = Buffer.from('%PDF-1.4 another synthetic listener bill\n');
const billDigest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function billRequest(requestId: string, bytes = billFile) {
  return {
    jobId: currentJob, baseRevision: 1, requestId, source: 'manual_upload', documentBase64: bytes.toString('base64'),
    bill: { billId: `bill-${requestId}`, vendorLabel: 'Synthetic Vendor', billNumber: 'SV-1', description: 'Synthetic bill', amountCents: 1000,
      document: { fileName: 'bill.pdf', mediaType: 'application/pdf', byteLength: bytes.length, sha256: billDigest(bytes) } },
  };
}

const thirdBill = Buffer.from('%PDF-1.4 a third synthetic listener bill\n');

/**
 * An app-owned stage, written by this store and left the way Windows leaves it: the publish and the stage's removal
 * are refused (EBUSY) through every attempt, so the stage stays with its ownership record.
 */
function leaveOwnedBillStage(jobs: ReturnType<typeof fixture>['jobs'], bytes: Buffer) {
  const rename = fs.renameSync;
  const remove = fs.rmSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (/^[0-9a-f]{64}$/.test(basename(String(to)))) throw Object.assign(new Error('synthetic EBUSY publishing'), { code: 'EBUSY' });
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.rmSync = ((path: fs.PathLike, options?: fs.RmOptions) => {
    if (String(path).endsWith('.tmp')) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return remove(path, options);
  }) as typeof fs.rmSync;
  syncBuiltinESMExports();
  try {
    assert.throws(() => drawsStoreFor(jobs).writeBillDocument(currentJob, bytes), (error) => (error as Error).message === 'document_write_busy');
  } finally {
    fs.renameSync = rename;
    fs.rmSync = remove;
    syncBuiltinESMExports();
  }
  const folder = join(jobs.directory, 'bill-documents', currentJob);
  const stage = readdirSync(folder).find((name) => name.startsWith(`${billDigest(bytes)}.`) && name.endsWith('.tmp'));
  assert.ok(stage);
  return join(folder, stage);
}

const billRecords = (f: ReturnType<typeof fixture>) => readdirSync(join(f.jobs.directory, 'bill-documents')).filter((name) => name.startsWith('.staging-bill+'));

/**
 * A seeded Draw book, one published bill file, an app-owned stage left by an earlier process, an owned stage that
 * another file with the same bytes replaced, and an unowned stage whose bytes match its name (no record).
 */
function billLeftovers(f: ReturnType<typeof fixture>) {
  f.seedDraw(currentJob);
  const folder = join(f.jobs.directory, 'bill-documents', currentJob);
  mkdirSync(folder, { recursive: true });
  const published = join(folder, billDigest(otherBill));
  writeFileSync(published, otherBill);
  const owned = leaveOwnedBillStage(f.jobs, billFile);
  const replaced = leaveOwnedBillStage(f.jobs, thirdBill);
  writeFileSync(`${replaced}.replacement`, thirdBill);
  renameSync(`${replaced}.replacement`, replaced);
  const unowned = join(folder, `${billDigest(billFile)}.1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d.tmp`);
  writeFileSync(unowned, billFile);
  return { folder, published, owned, replaced, unowned, draws: () => readFileSync(f.drawsPath) };
}

/** The bill saves once with its file and the same request replays; the published bytes are the exact bytes sent. */
async function billSavedOnceAndReplays(t: TestContext, port: number, requestId: string, folder: string) {
  const request = billRequest(requestId);
  const saved = await call(t, port, 'draws.register_bill', request).answer;
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [2, false]);
  const replay = await call(t, port, 'draws.register_bill', request).answer;
  assert.ok(replay.ok, JSON.stringify(replay));
  assert.deepEqual([(replay.result as { revision: number }).revision, (replay.result as { replayed: boolean }).replayed], [2, true]);
  assert.deepEqual(readFileSync(join(folder, billDigest(billFile))), billFile);
}

test('the winning startup reclaims an app-owned bill-document stage and keeps unowned and replaced ones', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const bill = billLeftovers(f);
  const draws = bill.draws();
  assert.equal(billRecords(f).length, 2);
  const api = f.start();
  const port = await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.equal(existsSync(bill.owned), false, 'startup alone verified the record and removed its stage');
  assert.deepEqual(readFileSync(bill.unowned), billFile, 'a stage with no ownership record stays, whatever its bytes');
  assert.deepEqual(readFileSync(bill.replaced), thirdBill, 'a same-content replacement of an owned stage stays');
  assert.equal(billRecords(f).length, 1, 'the replaced stage keeps its record');
  assert.deepEqual(readFileSync(bill.published), otherBill, 'the published document is untouched');
  assert.match(api.stderr(), /bill document stages kept for a later attempt: 1/);
  assert.deepEqual(bill.draws(), draws, 'the Draw book is unchanged');
  await billSavedOnceAndReplays(t, port, 'bill-after-startup', bill.folder);
});

test('an idle listener reclaims a held app-owned bill-document stage once released, and a launch that lost the bind removes nothing', { timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const bill = billLeftovers(f);
  writeFileSync(join(f.directory, 'held-bill-test'), '');
  const winner = f.start(0, '', { PROJECTS_TEST_BILL_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await winner.next('bound');
  assert.match(await winner.ready, /local api pid/);
  assert.match(winner.stderr(), /bill document stages kept for a later attempt: 2/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(readFileSync(bill.owned), billFile);
  // A second launch on the same port has no hold, so it would remove the stage if it ran maintenance. It loses the bind.
  const duplicate = await f.start(port).exited;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /local api pid|stages kept/);
  assert.deepEqual(readFileSync(bill.owned), billFile, 'the launch that lost the bind did no maintenance');
  rmSync(join(f.directory, 'held-bill-test'));
  await eventually(() => !existsSync(bill.owned), 'idle bill stage recovery');
  assert.deepEqual(readFileSync(bill.unowned), billFile);
  assert.deepEqual(readFileSync(bill.replaced), thirdBill);
  assert.deepEqual(readFileSync(bill.published), otherBill);
  await billSavedOnceAndReplays(t, port, 'bill-after-idle', bill.folder);
});

test('native Windows: a bill stage held through every publish attempt answers 423, survives a restart, a retry saves once, and it is reclaimed after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  f.seedDraw(currentJob);
  const folder = join(f.jobs.directory, 'bill-documents', currentJob);
  const final = join(folder, billDigest(billFile));
  const draws = readFileSync(f.drawsPath);
  const request = billRequest('native-held-bill');

  const first = f.start(0, '', { PROJECTS_TEST_BILL_NATIVE_HOLD: '1' });
  const firstPort = await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  const pending = call(t, firstPort, 'draws.register_bill', request).answer;
  const stage = (await first.message('billStaging')).path!;
  // A real reader opens this attempt's stage, sharing Read only, before the publish and keeps it through a restart.
  const hold = await holdNatively(t, stage, 'Read');
  let released = false;
  const unlock = async () => {
    if (!released) {
      released = true;
      await hold();
    }
  };
  try {
    writeFileSync(join(f.directory, 'bill-hold-ready'), '');
    const held = await pending;
    assert.ok(!held.ok, JSON.stringify(held));
    assert.equal(held.error.code, 'document_write_busy');
    assert.equal(JSON.stringify(held).includes(f.directory), false);
    assert.deepEqual(readFileSync(f.drawsPath), draws, 'no bill on the Draw book');
    assert.equal(existsSync(final), false, 'nothing was published');
    assert.deepEqual(readdirSync(folder), [basename(stage)], 'the held stage could not be removed and is kept');
    assert.deepEqual(readFileSync(stage), billFile);
    first.stop();
    await first.exited;

    // A new process starts while the reader still holds the stage: it is verified and kept.
    const second = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
    const port = await second.next('bound');
    assert.match(await second.ready, /local api pid/);
    assert.match(second.stderr(), /bill document stages kept for a later attempt: 1/);
    assert.deepEqual(readFileSync(stage), billFile);
    // The exact retry before reclamation stages under its own name and saves once.
    const saved = await call(t, port, 'draws.register_bill', request).answer;
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [2, false]);
    assert.deepEqual(readFileSync(final), billFile);
    assert.ok(existsSync(stage), 'still held, still kept');

    await unlock();
    await eventually(() => !existsSync(stage), 'idle bill stage recovery after the handle closed', 15000);
    // After reclamation the same request replays the original receipt, and the published bytes are unchanged.
    const replay = await call(t, port, 'draws.register_bill', request).answer;
    assert.ok(replay.ok, JSON.stringify(replay));
    assert.deepEqual([(replay.result as { revision: number }).revision, (replay.result as { replayed: boolean }).replayed], [2, true]);
    assert.deepEqual(readFileSync(final), billFile);
    assert.deepEqual(readdirSync(folder), [billDigest(billFile)]);
    const record = (JSON.parse(readFileSync(f.drawsPath, 'utf8')) as { jobs: Record<string, DrawsRecord> }).jobs[currentJob]!;
    assert.deepEqual([record.revision, record.history.map((item) => item.requestId)], [2, ['seed-draw', 'native-held-bill']]);
  } finally {
    // The fixture removes the folder afterwards, which Windows refuses while the handle is open.
    await unlock();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Paper keep scratch: a keep whose scratch folder Windows still held stays under its owner record and is reclaimed
// by the bind winner's startup or idle pass once released. Published and deterministic papers are never touched.

const scratchName = /^\.staging-[0-9a-f]{64}-[0-9a-f-]{36}$/;
const paperInfo = { fileName: 'synthetic.pdf', layout: paperLayouts.letterheadCheck, madeAt: '2026-12-02T12:00:00Z' };

/** A keep whose publish and scratch removal Windows refused (EBUSY), leaving the scratch folder with its record. */
function leaveOwnedPaperScratch(directory: string, bytes: Buffer) {
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (scratchName.test(basename(String(from)))) throw Object.assign(new Error('synthetic EPERM renaming a paper directory'), { code: 'EPERM' });
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.unlinkSync = ((path: fs.PathLike) => {
    if (scratchName.test(basename(join(String(path), '..')))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return unlink(path);
  }) as typeof fs.unlinkSync;
  syncBuiltinESMExports();
  try {
    assert.throws(() => paperStore(directory).keep(bytes, paperInfo), (error) => (error as NodeJS.ErrnoException).code === 'EPERM');
  } finally {
    fs.renameSync = rename;
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
}

/** Published and deterministic papers, one owned scratch left by an earlier process, and an unowned lookalike. */
function paperLeftovers(f: ReturnType<typeof fixture>) {
  f.seedDraw(currentJob);
  const store = paperStore(f.jobs.directory);
  const paper = join(f.jobs.directory, 'paper');
  store.keep(Buffer.from('%PDF-1.4 canonical synthetic\n'), paperInfo);
  store.keep(Buffer.from('%PDF-1.4 staged invoice synthetic\n'), paperInfo, 'invoice');
  store.keep(Buffer.from('%PDF-1.4 staged proposal synthetic\n'), paperInfo, 'proposal');
  // Deterministic stages as earlier versions left them, with no stage record: no pass ever reclaims them.
  for (const name of readdirSync(paper)) if (name.startsWith('.staging-stage+')) rmSync(join(paper, name));
  const published = new Map(readdirSync(paper).map((name) => [name, readdirSync(join(paper, name)).map((file) => readFileSync(join(paper, name, file)).toString('base64')).join()]));
  leaveOwnedPaperScratch(f.jobs.directory, Buffer.from('%PDF-1.4 held keep synthetic\n'));
  const owned = readdirSync(paper).find((name) => scratchName.test(name))!;
  const unowned = join(paper, `.staging-${'a'.repeat(64)}-0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f`);
  mkdirSync(unowned);
  writeFileSync(join(unowned, 'file.pdf'), '%PDF-1.4 unowned synthetic\n');
  return {
    paper, owned: join(paper, owned), unowned,
    publishedIntact: () => {
      for (const [name, bytes] of published) {
        assert.equal(readdirSync(join(paper, name)).map((file) => readFileSync(join(paper, name, file)).toString('base64')).join(), bytes, name);
      }
    },
    records: () => readdirSync(paper).filter((name) => name.startsWith('.staging-scratch+')),
  };
}

test('the winning startup reclaims an owned paper keep scratch and keeps published, deterministic and unowned folders', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const left = paperLeftovers(f);
  assert.equal(left.records().length, 1);
  const api = f.start();
  await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.equal(existsSync(left.owned), false, 'startup alone verified the record and removed the scratch');
  assert.deepEqual(left.records(), []);
  assert.deepEqual(readdirSync(left.unowned), ['file.pdf'], 'a scratch folder with no record stays');
  left.publishedIntact();
  assert.doesNotMatch(api.stderr(), /paper keep scratch kept/);
});

test('an idle listener reclaims a held paper keep scratch once released, and a launch that lost the bind removes nothing', { timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const left = paperLeftovers(f);
  writeFileSync(join(f.directory, 'held-paper-test'), '');
  const winner = f.start(0, '', { PROJECTS_TEST_PAPER_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await winner.next('bound');
  assert.match(await winner.ready, /local api pid/);
  assert.match(winner.stderr(), /paper keep scratch kept for a later attempt: 1/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(existsSync(left.owned));
  const duplicate = await f.start(port).exited;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /local api pid|scratch kept/);
  assert.ok(existsSync(left.owned), 'the launch that lost the bind did no maintenance');
  rmSync(join(f.directory, 'held-paper-test'));
  // The listener removes the folder, then its record: wait for both, since this test reads from another process.
  await eventually(() => !existsSync(left.owned) && left.records().length === 0, 'idle paper scratch recovery');
  assert.deepEqual(readdirSync(left.unowned), ['file.pdf']);
  left.publishedIntact();
});

test('native Windows: a keep scratch held through every publish attempt refuses the issue, survives a restart, a retry issues once, and it is reclaimed after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  f.seedDraw(currentJob);
  const paper = join(f.jobs.directory, 'paper');
  const draws = readFileSync(f.drawsPath);
  const issue = { jobId: currentJob, drawId, baseRevision: 1, requestId: 'native-held-paper' };

  const first = f.start(0, '', { PROJECTS_TEST_PAPER_NATIVE_HOLD: '1' });
  const firstPort = await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  const pending = call(t, firstPort, 'draws.issue_draw', issue).answer;
  const scratch = (await first.message('paperStaging')).path!;
  // A real reader opens the scratch PDF, sharing Read only, before the folder is published.
  const hold = await holdNatively(t, join(scratch, 'file.pdf'), 'Read');
  let released = false;
  const unlock = async () => {
    if (!released) {
      released = true;
      await hold();
    }
  };
  try {
    writeFileSync(join(f.directory, 'paper-hold-ready'), '');
    const held = await pending;
    assert.ok(!held.ok, JSON.stringify(held));
    assert.equal(held.error.code, 'paper_not_saved');
    assert.equal(JSON.stringify(held).includes(f.directory), false);
    assert.deepEqual(readFileSync(f.drawsPath), draws, 'nothing was issued');
    assert.ok(existsSync(join(scratch, 'file.pdf')), 'the held scratch stays');
    const record = readdirSync(paper).filter((name) => name.startsWith('.staging-scratch+'));
    assert.equal(record.length, 1, 'with its owner record');
    first.stop();
    await first.exited;

    const second = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
    const port = await second.next('bound');
    assert.match(await second.ready, /local api pid/);
    assert.match(second.stderr(), /paper keep scratch kept for a later attempt: 1/);
    // The exact retry while the old scratch is still held issues once through its own scratch.
    const issued = await call(t, port, 'draws.issue_draw', issue).answer;
    assert.ok(issued.ok, JSON.stringify(issued));
    assert.deepEqual([(issued.result as { revision: number }).revision, (issued.result as { replayed: boolean }).replayed], [2, false]);
    const kept = readdirSync(paper).filter((name) => /^[0-9a-f]{64}$/.test(name) || /^\.staging-(invoice|proposal)-/.test(name));
    const keptBytes = kept.map((name) => readdirSync(join(paper, name)).map((file) => readFileSync(join(paper, name, file)).toString('base64')).join());
    assert.ok(kept.length > 0, 'the issue kept its paper');
    assert.ok(existsSync(scratch), 'still held, still kept');

    await unlock();
    await eventually(() => !existsSync(scratch) && readdirSync(paper).every((name) => !name.startsWith('.staging-scratch+')),
      'idle paper scratch recovery after the handle closed', 15000);
    const replay = await call(t, port, 'draws.issue_draw', issue).answer;
    assert.ok(replay.ok, JSON.stringify(replay));
    assert.equal((replay.result as { replayed: boolean }).replayed, true);
    assert.deepEqual(kept.map((name) => readdirSync(join(paper, name)).map((file) => readFileSync(join(paper, name, file)).toString('base64')).join()), keptBytes, 'kept paper unchanged');
  } finally {
    await unlock();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Jobs save stages: a jobs.json stage Windows still held after a refused save stays under its ownership record and is
// reclaimed by the bind winner's startup or idle pass once released. Earlier and unowned temp files stay.

const jobsJob = 'SYN-JOBS-STAGE';
const jobsStageName = /^jobs\.json\.[0-9a-f-]{36}\.tmp$/;

/** A job, a saved revision, and an app-owned stage left by a refused save whose stage Windows would not release. */
function jobsLeftovers(f: ReturnType<typeof fixture>) {
  const created = runOperation(f.jobs, 'job.create', { jobId: jobsJob, customerName: 'Synthetic Jobs Customer', siteLabel: '1 Stage Street' }, actor);
  assert.ok(created.ok, JSON.stringify(created));
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'jobs.json') throw Object.assign(new Error('synthetic EBUSY replacing jobs.json'), { code: 'EBUSY' });
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.unlinkSync = ((path: fs.PathLike) => {
    if (jobsStageName.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return unlink(path);
  }) as typeof fs.unlinkSync;
  syncBuiltinESMExports();
  try {
    const refused = runOperation(f.jobs, 'job.update_details', { jobId: jobsJob, baseRevision: 1, requestId: 'held-rename', siteLabel: '2 Stage Street' }, actor);
    assert.ok(!refused.ok && refused.error.code === 'job_save_busy', JSON.stringify(refused));
  } finally {
    fs.renameSync = rename;
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  const owned = join(f.jobs.directory, readdirSync(f.jobs.directory).find((name) => jobsStageName.test(name))!);
  const legacy = join(f.jobs.directory, 'jobs.json.tmp');
  writeFileSync(legacy, readFileSync(join(f.jobs.directory, 'jobs.json')));
  const unowned = join(f.jobs.directory, 'jobs.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(unowned, readFileSync(join(f.jobs.directory, 'jobs.json')));
  return {
    owned, legacy, unowned,
    jobs: () => readFileSync(join(f.jobs.directory, 'jobs.json')),
    records: () => readdirSync(f.jobs.directory).filter((name) => name.startsWith('.staging-jobs+')),
  };
}

test('the winning startup reclaims an app-owned Jobs stage and keeps earlier and unowned temp files', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const left = jobsLeftovers(f);
  const jobs = left.jobs();
  const legacy = readFileSync(left.legacy);
  const api = f.start();
  await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.equal(existsSync(left.owned), false, 'startup verified the record and removed the stage');
  assert.deepEqual(left.records(), []);
  assert.deepEqual(readFileSync(left.legacy), legacy, 'the earlier fixed temp file stays');
  assert.deepEqual(readFileSync(left.unowned), legacy, 'an unowned lookalike stays');
  assert.deepEqual(left.jobs(), jobs, 'jobs.json is untouched');
  assert.doesNotMatch(api.stderr(), /jobs save stages kept/);
});

test('an idle listener reclaims a held Jobs stage once released, and a launch that lost the bind removes nothing', { timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const left = jobsLeftovers(f);
  writeFileSync(join(f.directory, 'held-jobs-test'), '');
  const winner = f.start(0, '', { PROJECTS_TEST_JOBS_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await winner.next('bound');
  assert.match(await winner.ready, /local api pid/);
  assert.match(winner.stderr(), /jobs save stages kept for a later attempt: 1/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(existsSync(left.owned));
  const duplicate = await f.start(port).exited;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /local api pid|stages kept/);
  assert.ok(existsSync(left.owned), 'the launch that lost the bind did no maintenance');
  rmSync(join(f.directory, 'held-jobs-test'));
  await eventually(() => !existsSync(left.owned) && left.records().length === 0, 'idle Jobs stage recovery');
  assert.ok(existsSync(left.legacy));
  assert.ok(existsSync(left.unowned));
});

test('native Windows: a Jobs stage held through every rename answers 423, survives a restart, a retry saves once, and it is reclaimed after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  const created = runOperation(f.jobs, 'job.create', { jobId: jobsJob, customerName: 'Synthetic Jobs Customer', siteLabel: '1 Stage Street' }, actor);
  assert.ok(created.ok, JSON.stringify(created));
  const jobsPath = join(f.jobs.directory, 'jobs.json');
  const previous = readFileSync(jobsPath);
  const edit = { jobId: jobsJob, baseRevision: 1, requestId: 'native-held-rename', siteLabel: '2 Stage Street' };

  const first = f.start(0, '', { PROJECTS_TEST_JOBS_NATIVE_HOLD: '1' });
  const firstPort = await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  const pending = call(t, firstPort, 'job.update_details', edit).answer;
  const stage = (await first.message('jobsStaging')).path!;
  const hold = await holdNatively(t, stage, 'Read');
  let released = false;
  const unlock = async () => {
    if (!released) {
      released = true;
      await hold();
    }
  };
  try {
    writeFileSync(join(f.directory, 'jobs-hold-ready'), '');
    const held = await pending;
    assert.ok(!held.ok, JSON.stringify(held));
    assert.equal(held.error.code, 'job_save_busy');
    assert.equal(JSON.stringify(held).includes(f.directory), false);
    assert.deepEqual(readFileSync(jobsPath), previous, 'the previous jobs.json is unchanged');
    assert.ok(existsSync(stage), 'the held stage stays');
    assert.equal(readdirSync(f.jobs.directory).filter((name) => name.startsWith('.staging-jobs+')).length, 1, 'with its record');
    first.stop();
    await first.exited;

    const second = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
    const port = await second.next('bound');
    assert.match(await second.ready, /local api pid/);
    assert.match(second.stderr(), /jobs save stages kept for a later attempt: 1/);
    const saved = await call(t, port, 'job.update_details', edit).answer;
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [2, false]);
    const committed = readFileSync(jobsPath);
    assert.ok(existsSync(stage), 'still held, still kept');

    await unlock();
    await eventually(() => !existsSync(stage) && readdirSync(f.jobs.directory).every((name) => !name.startsWith('.staging-jobs+')),
      'idle Jobs stage recovery after the handle closed', 15000);
    assert.deepEqual(readFileSync(jobsPath), committed, 'the new revision is preserved');
    const replay = await call(t, port, 'job.update_details', edit).answer;
    assert.ok(replay.ok && (replay.result as { replayed: boolean }).replayed, JSON.stringify(replay));
    assert.deepEqual(readFileSync(jobsPath), committed);
  } finally {
    await unlock();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Draws save stages: the same custody as Jobs saves, for draws.json.

const drawsStageName = /^draws\.json\.[0-9a-f-]{36}\.tmp$/;

/** A seeded Draw book and an app-owned Draws stage left by a refused save whose stage Windows would not release. */
function drawsLeftovers(f: ReturnType<typeof fixture>) {
  f.seedDraw(currentJob);
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'draws.json') throw Object.assign(new Error('synthetic EBUSY replacing draws.json'), { code: 'EBUSY' });
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.unlinkSync = ((path: fs.PathLike) => {
    if (drawsStageName.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return unlink(path);
  }) as typeof fs.unlinkSync;
  syncBuiltinESMExports();
  try {
    const refused = runOperation(f.jobs, 'draws.create_draft', { jobId: currentJob, baseRevision: 1, requestId: 'held-draft', drawId: 'draw-held' }, actor);
    assert.ok(!refused.ok && refused.error.code === 'draws_save_busy', JSON.stringify(refused));
  } finally {
    fs.renameSync = rename;
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  const owned = join(f.jobs.directory, readdirSync(f.jobs.directory).find((name) => drawsStageName.test(name))!);
  const legacy = join(f.jobs.directory, 'draws.json.tmp');
  writeFileSync(legacy, readFileSync(f.drawsPath));
  const unowned = join(f.jobs.directory, 'draws.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(unowned, readFileSync(f.drawsPath));
  return { owned, legacy, unowned, records: () => readdirSync(f.jobs.directory).filter((name) => name.startsWith('.staging-draws+')) };
}

test('the winning startup reclaims an app-owned Draws stage and keeps earlier and unowned temp files', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const left = drawsLeftovers(f);
  const draws = readFileSync(f.drawsPath);
  const legacy = readFileSync(left.legacy);
  const api = f.start();
  await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.equal(existsSync(left.owned), false, 'startup verified the record and removed the stage');
  assert.deepEqual(left.records(), []);
  assert.deepEqual(readFileSync(left.legacy), legacy);
  assert.deepEqual(readFileSync(left.unowned), legacy);
  assert.deepEqual(readFileSync(f.drawsPath), draws, 'draws.json is untouched');
  assert.doesNotMatch(api.stderr(), /draws save stages kept/);
});

test('an idle listener reclaims a held Draws stage once released, and a launch that lost the bind removes nothing', { timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const left = drawsLeftovers(f);
  writeFileSync(join(f.directory, 'held-draws-test'), '');
  const winner = f.start(0, '', { PROJECTS_TEST_DRAWS_STAGE_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await winner.next('bound');
  assert.match(await winner.ready, /local api pid/);
  assert.match(winner.stderr(), /draws save stages kept for a later attempt: 1/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(existsSync(left.owned));
  const duplicate = await f.start(port).exited;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /local api pid|stages kept/);
  assert.ok(existsSync(left.owned), 'the launch that lost the bind did no maintenance');
  rmSync(join(f.directory, 'held-draws-test'));
  await eventually(() => !existsSync(left.owned) && left.records().length === 0, 'idle Draws stage recovery');
  assert.ok(existsSync(left.legacy));
  assert.ok(existsSync(left.unowned));
});

test('native Windows: a Draws stage held through every rename answers 423, survives a restart, a retry saves once, and it is reclaimed after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  f.seedDraw(currentJob);
  const previous = readFileSync(f.drawsPath);
  const edit = { jobId: currentJob, baseRevision: 1, requestId: 'native-held-draft', drawId: 'draw-native' };

  const first = f.start(0, '', { PROJECTS_TEST_DRAWS_NATIVE_HOLD: '1' });
  const firstPort = await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  const pending = call(t, firstPort, 'draws.create_draft', edit).answer;
  const stage = (await first.message('drawsStaging')).path!;
  assert.match(basename(stage), drawsStageName, 'the actual source of the first rename onto draws.json');
  const hold = await holdNatively(t, stage, 'Read');
  let released = false;
  const unlock = async () => {
    if (!released) {
      released = true;
      await hold();
    }
  };
  try {
    writeFileSync(join(f.directory, 'draws-hold-ready'), '');
    const held = await pending;
    assert.ok(!held.ok, JSON.stringify(held));
    assert.equal(held.error.code, 'draws_save_busy');
    assert.equal(JSON.stringify(held).includes(f.directory), false);
    assert.deepEqual(readFileSync(f.drawsPath), previous, 'the previous draws.json is unchanged');
    assert.ok(existsSync(stage), 'the held stage stays');
    assert.equal(readdirSync(f.jobs.directory).filter((name) => name.startsWith('.staging-draws+')).length, 1, 'with its record');
    first.stop();
    await first.exited;

    const second = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
    const port = await second.next('bound');
    assert.match(await second.ready, /local api pid/);
    assert.match(second.stderr(), /draws save stages kept for a later attempt: 1/);
    const saved = await call(t, port, 'draws.create_draft', edit).answer;
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [2, false]);
    const committed = readFileSync(f.drawsPath);
    assert.ok(existsSync(stage), 'still held, still kept');

    await unlock();
    await eventually(() => !existsSync(stage) && readdirSync(f.jobs.directory).every((name) => !name.startsWith('.staging-draws+')),
      'idle Draws stage recovery after the handle closed', 15000);
    assert.deepEqual(readFileSync(f.drawsPath), committed, 'the committed revision is preserved');
    const replay = await call(t, port, 'draws.create_draft', edit).answer;
    assert.ok(replay.ok && (replay.result as { replayed: boolean }).replayed, JSON.stringify(replay));
    const record = (JSON.parse(readFileSync(f.drawsPath, 'utf8')) as { jobs: Record<string, DrawsRecord> }).jobs[currentJob]!;
    assert.deepEqual([record.revision, record.history.map((item) => item.requestId)], [2, ['seed-draw', 'native-held-draft']]);
  } finally {
    await unlock();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Billing save stages: the same custody as Jobs and Draws saves, for billing.json.

const billingStageName = /^billing\.json\.[0-9a-f-]{36}\.tmp$/;
const billingCustomer = (requestId: string, customerId: string) => ({ requestId, customerId, name: 'Synthetic Held Customer', billingAddress: '2 Synthetic Road' });

/** An app-owned Billing stage left by a refused save whose stage Windows would not release, plus earlier temps. */
function billingLeftovers(f: ReturnType<typeof fixture>) {
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'billing.json') throw Object.assign(new Error('synthetic EBUSY replacing billing.json'), { code: 'EBUSY' });
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.unlinkSync = ((path: fs.PathLike) => {
    if (billingStageName.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return unlink(path);
  }) as typeof fs.unlinkSync;
  syncBuiltinESMExports();
  try {
    const refused = runOperation(f.jobs, 'billing.create_customer', billingCustomer('held-customer', 'cus-held'), actor);
    assert.ok(!refused.ok && refused.error.code === 'billing_save_busy', JSON.stringify(refused));
  } finally {
    fs.renameSync = rename;
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  const owned = join(f.jobs.directory, readdirSync(f.jobs.directory).find((name) => billingStageName.test(name))!);
  const legacy = join(f.jobs.directory, 'billing.json.tmp');
  writeFileSync(legacy, readFileSync(f.billingPath));
  const unowned = join(f.jobs.directory, 'billing.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(unowned, readFileSync(f.billingPath));
  return { owned, legacy, unowned, records: () => readdirSync(f.jobs.directory).filter((name) => name.startsWith('.staging-billing+')) };
}

test('the winning startup reclaims an app-owned Billing stage and keeps earlier and unowned temp files', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const left = billingLeftovers(f);
  const billing = readFileSync(f.billingPath);
  const legacy = readFileSync(left.legacy);
  const api = f.start();
  await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.equal(existsSync(left.owned), false, 'startup verified the record and removed the stage');
  assert.deepEqual(left.records(), []);
  assert.deepEqual(readFileSync(left.legacy), legacy);
  assert.deepEqual(readFileSync(left.unowned), legacy);
  assert.deepEqual(readFileSync(f.billingPath), billing, 'billing.json is untouched');
  assert.doesNotMatch(api.stderr(), /billing save stages kept/);
});

test('an idle listener reclaims a held Billing stage once released, and a launch that lost the bind removes nothing', { timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const left = billingLeftovers(f);
  writeFileSync(join(f.directory, 'held-billing-test'), '');
  const winner = f.start(0, '', { PROJECTS_TEST_BILLING_STAGE_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await winner.next('bound');
  assert.match(await winner.ready, /local api pid/);
  assert.match(winner.stderr(), /billing save stages kept for a later attempt: 1/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(existsSync(left.owned));
  const duplicate = await f.start(port).exited;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /local api pid|stages kept/);
  assert.ok(existsSync(left.owned), 'the launch that lost the bind did no maintenance');
  rmSync(join(f.directory, 'held-billing-test'));
  await eventually(() => !existsSync(left.owned) && left.records().length === 0, 'idle Billing stage recovery');
  assert.ok(existsSync(left.legacy));
  assert.ok(existsSync(left.unowned));
});

test('native Windows: a Billing stage held through every rename answers 423, survives a restart, a retry saves once, and it is reclaimed after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  const previous = readFileSync(f.billingPath);
  const request = billingCustomer('native-held-customer', 'cus-native');

  const first = f.start(0, '', { PROJECTS_TEST_BILLING_NATIVE_HOLD: '1' });
  const firstPort = await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  const pending = call(t, firstPort, 'billing.create_customer', request).answer;
  const stage = (await first.message('billingStaging')).path!;
  assert.match(basename(stage), billingStageName, 'the actual source of the first rename onto billing.json');
  const hold = await holdNatively(t, stage, 'Read');
  let released = false;
  const unlock = async () => {
    if (!released) {
      released = true;
      await hold();
    }
  };
  try {
    writeFileSync(join(f.directory, 'billing-hold-ready'), '');
    const held = await pending;
    assert.ok(!held.ok, JSON.stringify(held));
    assert.equal(held.error.code, 'billing_save_busy');
    assert.equal(JSON.stringify(held).includes(f.directory), false);
    assert.deepEqual(readFileSync(f.billingPath), previous, 'the previous billing.json is unchanged');
    assert.ok(existsSync(stage), 'the held stage stays');
    assert.equal(readdirSync(f.jobs.directory).filter((name) => name.startsWith('.staging-billing+')).length, 1, 'with its record');
    first.stop();
    await first.exited;

    const second = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
    const port = await second.next('bound');
    assert.match(await second.ready, /local api pid/);
    assert.match(second.stderr(), /billing save stages kept for a later attempt: 1/);
    const saved = await call(t, port, 'billing.create_customer', request).answer;
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.equal((saved.result as { replayed: boolean }).replayed, false);
    const committed = readFileSync(f.billingPath);
    assert.ok(existsSync(stage), 'still held, still kept');

    await unlock();
    await eventually(() => !existsSync(stage) && readdirSync(f.jobs.directory).every((name) => !name.startsWith('.staging-billing+')),
      'idle Billing stage recovery after the handle closed', 15000);
    assert.deepEqual(readFileSync(f.billingPath), committed, 'the committed ledger is preserved');
    const replay = await call(t, port, 'billing.create_customer', request).answer;
    assert.ok(replay.ok && (replay.result as { replayed: boolean }).replayed, JSON.stringify(replay));
    const receipts = Object.keys((JSON.parse(readFileSync(f.billingPath, 'utf8')) as { requests: Record<string, unknown> }).requests);
    assert.equal(receipts.filter((id) => id === 'native-held-customer').length, 1, 'one receipt');
  } finally {
    await unlock();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Document wording save stages: the same custody as Jobs, Draws and Billing saves, for wording.json.

const wordingStageName = /^wording\.json\.[0-9a-f-]{36}\.tmp$/;
const wordingSwitch = (requestId: string, baseRevision: number) => ({ requestId, baseRevision, waiverOnEveryDraw: true });
const wordingRecords = (directory: string) => readdirSync(directory).filter((name) => name.startsWith('.staging-wording+'));

/** An app-owned wording stage left by a refused save whose stage Windows would not release, plus earlier temps. */
function wordingLeftovers(f: ReturnType<typeof fixture>) {
  const wordingPath = join(f.jobs.directory, 'wording.json');
  assert.ok(runOperation(f.jobs, 'documents.wording_status', {}, actor).ok, 'the first read writes wording.json');
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'wording.json') throw Object.assign(new Error('synthetic EBUSY replacing wording.json'), { code: 'EBUSY' });
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.unlinkSync = ((path: fs.PathLike) => {
    if (wordingStageName.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return unlink(path);
  }) as typeof fs.unlinkSync;
  syncBuiltinESMExports();
  try {
    const refused = runOperation(f.jobs, 'documents.update_settings', wordingSwitch('held-switch', 1), actor);
    assert.ok(!refused.ok && refused.error.code === 'wording_save_busy', JSON.stringify(refused));
  } finally {
    fs.renameSync = rename;
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  const owned = join(f.jobs.directory, readdirSync(f.jobs.directory).find((name) => wordingStageName.test(name))!);
  const legacy = join(f.jobs.directory, 'wording.json.tmp');
  writeFileSync(legacy, readFileSync(wordingPath));
  const unowned = join(f.jobs.directory, 'wording.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(unowned, readFileSync(wordingPath));
  return { owned, legacy, unowned, wordingPath, records: () => wordingRecords(f.jobs.directory) };
}

test('the winning startup reclaims an app-owned wording stage and keeps earlier and unowned temp files', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const left = wordingLeftovers(f);
  const wording = readFileSync(left.wordingPath);
  const legacy = readFileSync(left.legacy);
  const api = f.start();
  await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.equal(existsSync(left.owned), false, 'startup verified the record and removed the stage');
  assert.deepEqual(left.records(), []);
  assert.deepEqual(readFileSync(left.legacy), legacy);
  assert.deepEqual(readFileSync(left.unowned), legacy);
  assert.deepEqual(readFileSync(left.wordingPath), wording, 'wording.json is untouched');
  assert.doesNotMatch(api.stderr(), /wording save stages kept/);
});

test('an idle listener reclaims a held wording stage once released, and a launch that lost the bind removes nothing', { timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const left = wordingLeftovers(f);
  writeFileSync(join(f.directory, 'held-wording-test'), '');
  const winner = f.start(0, '', { PROJECTS_TEST_WORDING_STAGE_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await winner.next('bound');
  assert.match(await winner.ready, /local api pid/);
  assert.match(winner.stderr(), /wording save stages kept for a later attempt: 1/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(existsSync(left.owned));
  const duplicate = await f.start(port).exited;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /local api pid|stages kept/);
  assert.ok(existsSync(left.owned), 'the launch that lost the bind did no maintenance');
  rmSync(join(f.directory, 'held-wording-test'));
  await eventually(() => !existsSync(left.owned) && left.records().length === 0, 'idle wording stage recovery');
  assert.ok(existsSync(left.legacy));
  assert.ok(existsSync(left.unowned));
});

test('native Windows: a wording stage held through every rename answers 423, survives a restart, a retry saves once, and it is reclaimed after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  const wordingPath = join(f.jobs.directory, 'wording.json');
  assert.ok(runOperation(f.jobs, 'documents.wording_status', {}, actor).ok, 'the first read writes wording.json');
  const previous = readFileSync(wordingPath);
  const request = wordingSwitch('native-held-switch', 1);

  const first = f.start(0, '', { PROJECTS_TEST_WORDING_NATIVE_HOLD: '1' });
  const firstPort = await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  const pending = call(t, firstPort, 'documents.update_settings', request).answer;
  const stage = (await first.message('wordingStaging')).path!;
  assert.match(basename(stage), wordingStageName, 'the actual source of the first rename onto wording.json');
  const hold = await holdNatively(t, stage, 'Read');
  let released = false;
  const unlock = async () => {
    if (!released) {
      released = true;
      await hold();
    }
  };
  try {
    writeFileSync(join(f.directory, 'wording-hold-ready'), '');
    const held = await pending;
    assert.ok(!held.ok, JSON.stringify(held));
    assert.equal(held.error.code, 'wording_save_busy');
    assert.equal(JSON.stringify(held).includes(f.directory), false);
    assert.deepEqual(readFileSync(wordingPath), previous, 'the previous wording.json is unchanged');
    assert.ok(existsSync(stage), 'the held stage stays');
    assert.equal(wordingRecords(f.jobs.directory).length, 1, 'with its record');
    first.stop();
    await first.exited;

    const second = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
    const port = await second.next('bound');
    assert.match(await second.ready, /local api pid/);
    assert.match(second.stderr(), /wording save stages kept for a later attempt: 1/);
    const saved = await call(t, port, 'documents.update_settings', request).answer;
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [2, false]);
    const committed = readFileSync(wordingPath);
    assert.ok(existsSync(stage), 'still held, still kept');

    await unlock();
    await eventually(() => !existsSync(stage) && wordingRecords(f.jobs.directory).length === 0,
      'idle wording stage recovery after the handle closed', 15000);
    assert.deepEqual(readFileSync(wordingPath), committed, 'the committed wording is preserved');
    const replay = await call(t, port, 'documents.update_settings', request).answer;
    assert.ok(replay.ok && (replay.result as { replayed: boolean }).replayed, JSON.stringify(replay));
    const receipts = Object.keys((JSON.parse(readFileSync(wordingPath, 'utf8')) as { requests: Record<string, unknown> }).requests);
    assert.deepEqual(receipts, ['native-held-switch'], 'one receipt');
  } finally {
    await unlock();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Appearance (theme) save stages: the same custody as Jobs, Draws, Billing and wording saves, for theme.json.

const themeStageName = /^theme\.json\.[0-9a-f-]{36}\.tmp$/;
const themeChoice = (requestId: string, baseRevision: number) => ({ requestId, baseRevision, mode: 'light', theme: 'gruvbox' });
const themeRecords = (directory: string) => readdirSync(directory).filter((name) => name.startsWith('.staging-theme+'));

/** Write theme.json once (revision 2) before the listener starts. */
function seedTheme(f: ReturnType<typeof fixture>) {
  const seeded = runOperation(f.jobs, 'theme.choose', { requestId: 'seed-theme-choice', baseRevision: 1, mode: 'dark' }, actor);
  assert.ok(seeded.ok, JSON.stringify(seeded));
  return join(f.jobs.directory, 'theme.json');
}

/** An app-owned theme stage left by a refused save whose stage Windows would not release, plus earlier temps. */
function themeLeftovers(f: ReturnType<typeof fixture>) {
  const themePath = seedTheme(f);
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'theme.json') throw Object.assign(new Error('synthetic EBUSY replacing theme.json'), { code: 'EBUSY' });
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.unlinkSync = ((path: fs.PathLike) => {
    if (themeStageName.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return unlink(path);
  }) as typeof fs.unlinkSync;
  syncBuiltinESMExports();
  try {
    const refused = runOperation(f.jobs, 'theme.choose', themeChoice('held-choice', 2), actor);
    assert.ok(!refused.ok && refused.error.code === 'theme_save_busy', JSON.stringify(refused));
  } finally {
    fs.renameSync = rename;
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  const owned = join(f.jobs.directory, readdirSync(f.jobs.directory).find((name) => themeStageName.test(name))!);
  const legacy = join(f.jobs.directory, 'theme.json.tmp');
  writeFileSync(legacy, readFileSync(themePath));
  const unowned = join(f.jobs.directory, 'theme.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(unowned, readFileSync(themePath));
  return { owned, legacy, unowned, themePath, records: () => themeRecords(f.jobs.directory) };
}

test('the winning startup reclaims an app-owned theme stage and keeps earlier and unowned temp files', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const left = themeLeftovers(f);
  const theme = readFileSync(left.themePath);
  const legacy = readFileSync(left.legacy);
  const api = f.start();
  await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.equal(existsSync(left.owned), false, 'startup verified the record and removed the stage');
  assert.deepEqual(left.records(), []);
  assert.deepEqual(readFileSync(left.legacy), legacy);
  assert.deepEqual(readFileSync(left.unowned), legacy);
  assert.deepEqual(readFileSync(left.themePath), theme, 'theme.json is untouched');
  assert.doesNotMatch(api.stderr(), /theme save stages kept/);
});

test('an idle listener reclaims a held theme stage once released, and a launch that lost the bind removes nothing', { timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const left = themeLeftovers(f);
  writeFileSync(join(f.directory, 'held-theme-test'), '');
  const winner = f.start(0, '', { PROJECTS_TEST_THEME_STAGE_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await winner.next('bound');
  assert.match(await winner.ready, /local api pid/);
  assert.match(winner.stderr(), /theme save stages kept for a later attempt: 1/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(existsSync(left.owned));
  const duplicate = await f.start(port).exited;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /local api pid|stages kept/);
  assert.ok(existsSync(left.owned), 'the launch that lost the bind did no maintenance');
  rmSync(join(f.directory, 'held-theme-test'));
  await eventually(() => !existsSync(left.owned) && left.records().length === 0, 'idle theme stage recovery');
  assert.ok(existsSync(left.legacy));
  assert.ok(existsSync(left.unowned));
});

test('native Windows: a theme stage held through every rename answers 423, survives a restart, a retry saves once, and it is reclaimed after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  const themePath = seedTheme(f);
  const previous = readFileSync(themePath);
  const request = themeChoice('native-held-choice', 2);

  const first = f.start(0, '', { PROJECTS_TEST_THEME_NATIVE_HOLD: '1' });
  const firstPort = await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  const pending = call(t, firstPort, 'theme.choose', request).answer;
  const stage = (await first.message('themeStaging')).path!;
  assert.match(basename(stage), themeStageName, 'the actual source of the first rename onto theme.json');
  const hold = await holdNatively(t, stage, 'Read');
  let released = false;
  const unlock = async () => {
    if (!released) {
      released = true;
      await hold();
    }
  };
  try {
    writeFileSync(join(f.directory, 'theme-hold-ready'), '');
    const held = await pending;
    assert.ok(!held.ok, JSON.stringify(held));
    assert.equal(held.error.code, 'theme_save_busy');
    assert.equal(JSON.stringify(held).includes(f.directory), false);
    assert.deepEqual(readFileSync(themePath), previous, 'the previous theme.json is unchanged');
    assert.ok(existsSync(stage), 'the held stage stays');
    assert.equal(themeRecords(f.jobs.directory).length, 1, 'with its record');
    first.stop();
    await first.exited;

    const second = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
    const port = await second.next('bound');
    assert.match(await second.ready, /local api pid/);
    assert.match(second.stderr(), /theme save stages kept for a later attempt: 1/);
    const saved = await call(t, port, 'theme.choose', request).answer;
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [3, false]);
    const committed = readFileSync(themePath);
    assert.ok(existsSync(stage), 'still held, still kept');

    await unlock();
    await eventually(() => !existsSync(stage) && themeRecords(f.jobs.directory).length === 0,
      'idle theme stage recovery after the handle closed', 15000);
    assert.deepEqual(readFileSync(themePath), committed, 'the committed choice is preserved');
    const replay = await call(t, port, 'theme.choose', request).answer;
    assert.ok(replay.ok && (replay.result as { replayed: boolean }).replayed, JSON.stringify(replay));
    const receipts = Object.keys((JSON.parse(readFileSync(themePath, 'utf8')) as { requests: Record<string, unknown> }).requests);
    assert.deepEqual(receipts, ['seed-theme-choice', 'native-held-choice'], 'one receipt each');
  } finally {
    await unlock();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Setting up a missing wording.json while Windows holds it: the named, path-free refusal before anything is committed.

/** One operation over HTTP, with the response status. */
function postWithStatus(port: number, operation: string, input: Record<string, unknown>) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(`http://127.0.0.1:${port}/api/operations/${operation}`, {
      method: 'POST', agent: false, headers: { 'content-type': 'application/json' },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ actor, input }));
  });
}

test('native Windows: with both startup setups held, held wording setups answer 423 with nothing committed; the exact retry commits once; a restart reclaims the stages', {
  timeout: 90000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  const wordingPath = join(f.jobs.directory, 'wording.json');
  assert.equal(existsSync(wordingPath), false, 'the fixture has no wording.json');
  const billingBefore = readFileSync(f.billingPath);
  const releases: Array<() => Promise<void>> = [];
  const api = f.start(0, '', { PROJECTS_TEST_WORDING_SETUP_HOLDS: '4' });
  const port = await api.next('bound');
  const holdNext = async (n: number) => {
    const stage = (await api.message('wordingSetupStaging')).path!;
    assert.match(basename(stage), wordingStageName, 'the actual source of a rename onto wording.json');
    releases.push(await holdNatively(t, stage, 'Read'));
    writeFileSync(join(f.directory, `wording-setup-ready-${n}`), '');
  };
  try {
    await holdNext(1);
    await holdNext(2);
    assert.match(await api.ready, /local api pid/);
    assert.match(api.stderr(), /invoice catch-up skipped: The document wording file could not be set up because Windows is still using it\. Try again shortly\./);
    assert.equal(api.stderr().includes(f.directory), false, 'the startup log names no path');
    assert.equal(existsSync(wordingPath), false);

    const settings = { requestId: 'native-setup-settings', baseRevision: 1, business: { name: 'Synthetic Builder Co' } };
    const pendingSettings = postWithStatus(port, 'billing.update_settings', settings);
    await holdNext(3);
    const refusedSettings = await pendingSettings;
    const pendingStatus = postWithStatus(port, 'documents.wording_status', {});
    await holdNext(4);
    const refusedStatus = await pendingStatus;
    for (const [operation, answer] of [['billing.update_settings', refusedSettings], ['documents.wording_status', refusedStatus]] as const) {
      assert.equal(answer.status, 423, `${operation}: ${answer.text}`);
      const parsed = JSON.parse(answer.text) as OperationAnswer;
      assert.ok(!parsed.ok && parsed.error.code === 'wording_save_busy', answer.text);
      assert.equal(answer.text.includes(f.directory.replaceAll('\\', '\\\\')), false, `${operation}: no path`);
    }
    assert.deepEqual(readFileSync(f.billingPath), billingBefore, 'billing.json unchanged: no settings change and no receipt');
    assert.equal(existsSync(wordingPath), false);
    assert.equal(wordingRecords(f.jobs.directory).length, 4, 'each held stage is kept with its record');

    const saved = await postWithStatus(port, 'billing.update_settings', settings);
    assert.equal(saved.status, 200, saved.text);
    const savedAnswer = JSON.parse(saved.text) as { ok: true; result: { revision: number; replayed: boolean } };
    assert.deepEqual([savedAnswer.result.revision, savedAnswer.result.replayed], [2, false]);
    const replay = await postWithStatus(port, 'billing.update_settings', settings);
    assert.deepEqual(JSON.parse(replay.text), { ...savedAnswer, result: { ...savedAnswer.result, replayed: true } });
    const status = await postWithStatus(port, 'documents.wording_status', {});
    assert.equal(status.status, 200, status.text);
    const receipts = Object.keys((JSON.parse(readFileSync(f.billingPath, 'utf8')) as { requests: Record<string, unknown> }).requests);
    assert.equal(receipts.filter((id) => id === 'native-setup-settings').length, 1, 'one receipt');
    assert.equal(wordingRecords(f.jobs.directory).length, 4, 'the held stages stay until released');
  } finally {
    for (const release of releases) await release();
  }
  api.stop();
  await api.exited;
  const restarted = f.start();
  await restarted.next('bound');
  assert.match(await restarted.ready, /local api pid/);
  assert.doesNotMatch(restarted.stderr(), /wording save stages kept/);
  assert.deepEqual(wordingRecords(f.jobs.directory), [], 'the bind winner reclaimed every released stage');
  assert.deepEqual(readdirSync(f.jobs.directory).filter((name) => wordingStageName.test(name)), []);
});

// ---------------------------------------------------------------------------------------------------------------
// Schedule save stages: the same custody as the Jobs, Draws, Billing, wording and theme saves, for schedules.json.

const scheduleStageName = /^schedules\.json\.[0-9a-f-]{36}\.tmp$/;
const scheduleJob = 'job-schedule-1';
const scheduleAnchor = (requestId: string, baseRevision: number) => ({ jobId: scheduleJob, requestId, baseRevision, anchorDate: '2026-12-08' });
const scheduleRecords = (directory: string) => readdirSync(directory).filter((name) => name.startsWith('.staging-schedules+'));

/** Write schedules.json once (revision 1) before the listener starts. */
function seedSchedule(f: ReturnType<typeof fixture>) {
  for (const [name, input] of [
    ['job.create', { jobId: scheduleJob, customerName: 'Synthetic Schedule Job', siteLabel: 'Synthetic site' }],
    ['schedule.start', { jobId: scheduleJob, requestId: 'seed-schedule', anchorDate: '2026-12-01' }],
  ] as const) {
    const answer = runOperation(f.jobs, name, input, actor);
    assert.ok(answer.ok, JSON.stringify(answer));
  }
  return join(f.jobs.directory, 'schedules.json');
}

/** An app-owned Schedule stage left by a refused save whose stage Windows would not release, plus earlier temps. */
function scheduleLeftovers(f: ReturnType<typeof fixture>) {
  const schedulesPath = seedSchedule(f);
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'schedules.json') throw Object.assign(new Error('synthetic EBUSY replacing schedules.json'), { code: 'EBUSY' });
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.unlinkSync = ((path: fs.PathLike) => {
    if (scheduleStageName.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return unlink(path);
  }) as typeof fs.unlinkSync;
  syncBuiltinESMExports();
  try {
    const refused = runOperation(f.jobs, 'schedule.anchor.set', scheduleAnchor('held-anchor', 1), actor);
    assert.ok(!refused.ok && refused.error.code === 'schedule_save_busy', JSON.stringify(refused));
  } finally {
    fs.renameSync = rename;
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  const owned = join(f.jobs.directory, readdirSync(f.jobs.directory).find((name) => scheduleStageName.test(name))!);
  const legacy = join(f.jobs.directory, 'schedules.json.tmp');
  writeFileSync(legacy, readFileSync(schedulesPath));
  const unowned = join(f.jobs.directory, 'schedules.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(unowned, readFileSync(schedulesPath));
  return { owned, legacy, unowned, schedulesPath, records: () => scheduleRecords(f.jobs.directory) };
}

test('the winning startup reclaims an app-owned Schedule stage and keeps earlier and unowned temp files', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const left = scheduleLeftovers(f);
  const schedules = readFileSync(left.schedulesPath);
  const legacy = readFileSync(left.legacy);
  const api = f.start();
  await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.equal(existsSync(left.owned), false, 'startup verified the record and removed the stage');
  assert.deepEqual(left.records(), []);
  assert.deepEqual(readFileSync(left.legacy), legacy);
  assert.deepEqual(readFileSync(left.unowned), legacy);
  assert.deepEqual(readFileSync(left.schedulesPath), schedules, 'schedules.json is untouched: cleanup never publishes');
  assert.doesNotMatch(api.stderr(), /schedule save stages kept/);
});

test('an idle listener reclaims a held Schedule stage once released, and a launch that lost the bind removes nothing', { timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const left = scheduleLeftovers(f);
  writeFileSync(join(f.directory, 'held-schedule-test'), '');
  const winner = f.start(0, '', { PROJECTS_TEST_SCHEDULE_STAGE_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await winner.next('bound');
  assert.match(await winner.ready, /local api pid/);
  assert.match(winner.stderr(), /schedule save stages kept for a later attempt: 1/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(existsSync(left.owned));
  const duplicate = await f.start(port).exited;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /local api pid|stages kept/);
  assert.ok(existsSync(left.owned), 'the launch that lost the bind did no maintenance');
  rmSync(join(f.directory, 'held-schedule-test'));
  await eventually(() => !existsSync(left.owned) && left.records().length === 0, 'idle Schedule stage recovery');
  assert.ok(existsSync(left.legacy));
  assert.ok(existsSync(left.unowned));
});

test('native Windows: a Schedule stage held through every rename answers 423, survives a restart, a retry saves once, and it is reclaimed after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  const schedulesPath = seedSchedule(f);
  const previous = readFileSync(schedulesPath);
  const request = scheduleAnchor('native-held-anchor', 1);

  const first = f.start(0, '', { PROJECTS_TEST_SCHEDULE_NATIVE_HOLD: '1' });
  const firstPort = await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  const pending = call(t, firstPort, 'schedule.anchor.set', request).answer;
  const stage = (await first.message('scheduleStaging')).path!;
  assert.match(basename(stage), scheduleStageName, 'the actual source of the first rename onto schedules.json');
  const hold = await holdNatively(t, stage, 'Read');
  let released = false;
  const unlock = async () => {
    if (!released) {
      released = true;
      await hold();
    }
  };
  try {
    writeFileSync(join(f.directory, 'schedule-hold-ready'), '');
    const held = await pending;
    assert.ok(!held.ok, JSON.stringify(held));
    assert.equal(held.error.code, 'schedule_save_busy');
    assert.equal(JSON.stringify(held).includes(f.directory), false);
    assert.deepEqual(readFileSync(schedulesPath), previous, 'the previous schedules.json is unchanged');
    assert.ok(existsSync(stage), 'the held stage stays');
    assert.equal(scheduleRecords(f.jobs.directory).length, 1, 'with its record');
    first.stop();
    await first.exited;

    const second = f.start(0, '', { PROJECTS_TEST_IDLE_MS: '100' });
    const port = await second.next('bound');
    assert.match(await second.ready, /local api pid/);
    assert.match(second.stderr(), /schedule save stages kept for a later attempt: 1/);
    const saved = await call(t, port, 'schedule.anchor.set', request).answer;
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.deepEqual([(saved.result as { revision: number }).revision, (saved.result as { replayed: boolean }).replayed], [2, false]);
    const committed = readFileSync(schedulesPath);
    assert.ok(existsSync(stage), 'still held, still kept');

    await unlock();
    await eventually(() => !existsSync(stage) && scheduleRecords(f.jobs.directory).length === 0,
      'idle Schedule stage recovery after the handle closed', 15000);
    assert.deepEqual(readFileSync(schedulesPath), committed, 'the committed Schedule is preserved');
    const replay = await call(t, port, 'schedule.anchor.set', request).answer;
    assert.ok(replay.ok && (replay.result as { replayed: boolean }).replayed, JSON.stringify(replay));
    const stored = (JSON.parse(readFileSync(schedulesPath, 'utf8')) as { schedules: Record<string, { requests: Record<string, unknown> }> }).schedules[scheduleJob]!;
    assert.deepEqual(Object.keys(stored.requests), ['seed-schedule', 'native-held-anchor'], 'one receipt each');
  } finally {
    await unlock();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Device-edits mailbox stages: the same custody as the store saves, for device-edits.json. Synthetic mailbox only.

const mailboxStageName = /^device-edits\.json\.[0-9a-f-]{36}\.tmp$/;
/** The paired synthetic page: enrolled through the mailbox, or through a listener's own handoff and enroll routes. */
let mailboxOwner: Record<string, string> = {};
const mailboxScan = { status: 'ready' as const, subjects: [{ subject: 'schedule/synthetic-job', version: 'v1', value: {}, actions: [{ action: 'check_now', label: 'Check now' }] }] };
let mailboxSubject = '';
function pairedMailbox(paired: { profileId: string; grant: string; installationId: string }, origin: string) {
  mailboxOwner = { profileId: paired.profileId, sessionId: 'synthetic-page', grant: paired.grant, installationId: paired.installationId, origin };
  mailboxSubject = `${paired.profileId}/schedule/synthetic-job`;
}
const mailboxRecords = (directory: string) => readdirSync(directory).filter((name) => name.startsWith('.staging-device-edits+'));

/** An app-owned mailbox stage left by a refused choice whose stage Windows would not release, plus earlier stages. */
function mailboxLeftovers(f: ReturnType<typeof fixture>) {
  const mailbox = deviceMailboxFor(f.jobs);
  const origin = 'http://127.0.0.1:5199';
  pairedMailbox(mailbox.enroll(origin, mailbox.handoff().handoff), origin);
  mailbox.exchange(mailboxOwner as unknown as DevicePageAuth, mailboxScan);
  const mailboxPath = join(f.jobs.directory, 'device-edits.json');
  const offer = (mailbox.read(mailboxSubject) as { actions: { action: string; token: string }[] }).actions[0]!;
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'device-edits.json') throw Object.assign(new Error('synthetic EBUSY replacing the mailbox'), { code: 'EBUSY' });
    return rename(from, to);
  }) as typeof fs.renameSync;
  fs.unlinkSync = ((path: fs.PathLike) => {
    if (mailboxStageName.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return unlink(path);
  }) as typeof fs.unlinkSync;
  syncBuiltinESMExports();
  try {
    const refused = runOperation(f.jobs, 'device_edits.act', { subject: mailboxSubject, requestId: 'held-choice', version: 'v1', action: offer.action, token: offer.token }, actor);
    assert.ok(!refused.ok && refused.error.code === 'device_choice_busy', JSON.stringify(refused));
  } finally {
    fs.renameSync = rename;
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  const owned = join(f.jobs.directory, readdirSync(f.jobs.directory).find((name) => mailboxStageName.test(name))!);
  const legacy = join(f.jobs.directory, 'device-edits.json.new');
  writeFileSync(legacy, readFileSync(mailboxPath));
  const unowned = join(f.jobs.directory, 'device-edits.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(unowned, readFileSync(mailboxPath));
  return { owned, legacy, unowned, mailboxPath, records: () => mailboxRecords(f.jobs.directory) };
}

test('the winning startup reclaims an app-owned mailbox stage and keeps the earlier fixed and unowned stages', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const left = mailboxLeftovers(f);
  const mailbox = readFileSync(left.mailboxPath);
  const legacy = readFileSync(left.legacy);
  const api = f.start();
  await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  assert.equal(existsSync(left.owned), false, 'startup verified the record and removed the stage');
  assert.deepEqual(left.records(), []);
  assert.deepEqual(readFileSync(left.legacy), legacy);
  assert.deepEqual(readFileSync(left.unowned), legacy);
  assert.deepEqual(readFileSync(left.mailboxPath), mailbox, 'device-edits.json is untouched: cleanup never publishes');
  assert.doesNotMatch(api.stderr(), /device mailbox stages kept/);
});

test('an idle listener reclaims a held mailbox stage once released, and a launch that lost the bind removes nothing', { timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const left = mailboxLeftovers(f);
  writeFileSync(join(f.directory, 'held-mailbox-test'), '');
  const winner = f.start(0, '', { PROJECTS_TEST_MAILBOX_STAGE_HOLD: '1', PROJECTS_TEST_IDLE_MS: '50' });
  const port = await winner.next('bound');
  assert.match(await winner.ready, /local api pid/);
  assert.match(winner.stderr(), /device mailbox stages kept for a later attempt: 1/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(existsSync(left.owned));
  const duplicate = await f.start(port).exited;
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /EADDRINUSE/);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /local api pid|stages kept/);
  assert.ok(existsSync(left.owned), 'the launch that lost the bind did no maintenance');
  rmSync(join(f.directory, 'held-mailbox-test'));
  await eventually(() => !existsSync(left.owned) && left.records().length === 0, 'idle mailbox stage recovery');
  assert.ok(existsSync(left.legacy));
  assert.ok(existsSync(left.unowned));
});

/** The synthetic device page's own route, with the same-origin headers the page sends. */
function devicePage(port: number, route: string, body: Record<string, unknown>) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(`http://127.0.0.1:${port}/api/device-page/${route}`, {
      method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ ...mailboxOwner, ...body }));
  });
}

/** Pair the synthetic page with a running listener the way the projects CLI and a pairing link do. */
async function pairListener(port: number) {
  const origin = `http://127.0.0.1:${port}`;
  const minted = await fetch(`${origin}/api/device-pairing/handoff`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const { handoff } = await minted.json() as { handoff: string };
  const enrolled = await devicePage(port, 'enroll', { handoff });
  assert.equal(enrolled.status, 200);
  pairedMailbox(JSON.parse(enrolled.text) as { profileId: string; grant: string; installationId: string }, origin);
}

test('native Windows: a held mailbox stage answers 423 for a choice, survives a restart, the exact retry is accepted once, and it is reclaimed after release', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  const mailboxPath = join(f.jobs.directory, 'device-edits.json');
  const first = f.start(0, '', { PROJECTS_TEST_MAILBOX_NATIVE_HOLD: '1' });
  const firstPort = await first.next('bound');
  assert.match(await first.ready, /local api pid/);
  await pairListener(firstPort);
  assert.equal((await devicePage(firstPort, 'exchange', { scan: mailboxScan })).status, 200);
  const read = await call(t, firstPort, 'device_edits.read', { subject: mailboxSubject }).answer;
  assert.ok(read.ok, JSON.stringify(read));
  const offer = (read.result as { actions: { action: string; token: string }[] }).actions[0]!;
  const choice = { subject: mailboxSubject, requestId: 'native-held-choice', version: 'v1', action: offer.action, token: offer.token };
  const previous = readFileSync(mailboxPath);

  writeFileSync(join(f.directory, 'mailbox-hold-armed'), '');
  const pending = call(t, firstPort, 'device_edits.act', choice).answer;
  const stage = (await first.message('mailboxStaging')).path!;
  assert.match(basename(stage), mailboxStageName, 'the actual source of the first rename onto device-edits.json');
  const hold = await holdNatively(t, stage, 'Read');
  let released = false;
  const unlock = async () => {
    if (!released) {
      released = true;
      await hold();
    }
  };
  try {
    writeFileSync(join(f.directory, 'mailbox-hold-ready'), '');
    const held = await pending;
    assert.ok(!held.ok, JSON.stringify(held));
    assert.equal(held.error.code, 'device_choice_busy');
    assert.equal(JSON.stringify(held).includes(f.directory), false);
    assert.deepEqual(readFileSync(mailboxPath), previous, 'the previous mailbox is unchanged: no receipt');
    assert.ok(existsSync(stage), 'the held stage stays');
    assert.equal(mailboxRecords(f.jobs.directory).length, 1, 'with its record');
    first.stop();
    await first.exited;

    // The same origin again: the profile's pairing is kept with the mailbox, so the page needs no new pairing.
    const second = f.start(firstPort, '', { PROJECTS_TEST_IDLE_MS: '100' });
    const port = await second.next('bound');
    assert.equal(port, firstPort);
    assert.match(await second.ready, /local api pid/);
    assert.match(second.stderr(), /device mailbox stages kept for a later attempt: 1/);
    // The page's lease lives in the listener; the same page exchanges again with the same draft.
    assert.equal((await devicePage(port, 'exchange', { scan: mailboxScan })).status, 200);
    const accepted = await call(t, port, 'device_edits.act', choice).answer;
    assert.ok(accepted.ok, JSON.stringify(accepted));
    const result = accepted.result as { status: string; expiresAt: number };
    assert.equal(result.status, 'accepted');
    assert.ok(existsSync(stage), 'still held, still kept');

    await unlock();
    await eventually(() => !existsSync(stage) && mailboxRecords(f.jobs.directory).length === 0,
      'idle mailbox stage recovery after the handle closed', 15000);
    const replay = await call(t, port, 'device_edits.act', choice).answer;
    assert.ok(replay.ok, JSON.stringify(replay));
    assert.deepEqual(replay.result, accepted.result, 'the replay keeps the original expiresAt');
    const receipts = (JSON.parse(readFileSync(mailboxPath, 'utf8')) as { receipts: { command: { requestId: string } }[] }).receipts;
    assert.deepEqual(receipts.map((receipt) => receipt.command.requestId), ['native-held-choice'], 'accepted once');
  } finally {
    await unlock();
  }
});

test('native Windows: a held finish after a committed device-applied save answers 423 device_mailbox_busy; the same finish then records once and the stage is reclaimed', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  for (const [name, input] of [
    ['job.create', { jobId: 'synthetic-job', customerName: 'Synthetic Job', siteLabel: 'Synthetic site' }],
    ['schedule.start', { jobId: 'synthetic-job', requestId: 'seed-schedule', anchorDate: '2026-12-01' }],
  ] as const) {
    const answer = runOperation(f.jobs, name, input, actor);
    assert.ok(answer.ok, JSON.stringify(answer));
  }
  const mailboxPath = join(f.jobs.directory, 'device-edits.json');
  const schedulesPath = join(f.jobs.directory, 'schedules.json');
  const api = f.start(0, '', { PROJECTS_TEST_MAILBOX_NATIVE_HOLD: '1', PROJECTS_TEST_IDLE_MS: '100' });
  const port = await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  await pairListener(port);
  assert.equal((await devicePage(port, 'exchange', { scan: mailboxScan })).status, 200);
  const read = await call(t, port, 'device_edits.read', { subject: mailboxSubject }).answer;
  assert.ok(read.ok, JSON.stringify(read));
  const offer = (read.result as { actions: { action: string; token: string }[] }).actions[0]!;
  const accepted = await call(t, port, 'device_edits.act', { subject: mailboxSubject, requestId: 'native-finish-choice', version: 'v1', action: offer.action, token: offer.token }).answer;
  assert.ok(accepted.ok, JSON.stringify(accepted));
  assert.deepEqual(JSON.parse((await devicePage(port, 'claim', { requestId: 'native-finish-choice' })).text), { claimed: true });
  // The device's own synced request commits the Schedule change before the page reports its outcome.
  const saved = await call(t, port, 'schedule.anchor.set', { jobId: 'synthetic-job', baseRevision: 1, requestId: 'device-sync-1', anchorDate: '2026-12-08' }).answer;
  assert.ok(saved.ok, JSON.stringify(saved));
  const outcome = { status: 'saved', revision: (saved.result as { revision: number }).revision };
  const committed = readFileSync(schedulesPath);
  const previous = readFileSync(mailboxPath);

  writeFileSync(join(f.directory, 'mailbox-hold-armed'), '');
  const pending = devicePage(port, 'finish', { requestId: 'native-finish-choice', outcome });
  const stage = (await api.message('mailboxStaging')).path!;
  assert.match(basename(stage), mailboxStageName, 'the actual source of the finish rename onto device-edits.json');
  const hold = await holdNatively(t, stage, 'Read');
  let released = false;
  const unlock = async () => {
    if (!released) {
      released = true;
      await hold();
    }
  };
  try {
    writeFileSync(join(f.directory, 'mailbox-hold-ready'), '');
    const held = await pending;
    assert.equal(held.status, 423, held.text);
    assert.equal(JSON.parse(held.text).error, 'device_mailbox_busy');
    assert.equal(held.text.includes(f.directory.replaceAll('\\', '\\\\')), false, 'no local path');
    assert.deepEqual(readFileSync(mailboxPath), previous, 'no outcome was recorded');
    assert.ok(existsSync(stage), 'the held stage stays');
    assert.equal(mailboxRecords(f.jobs.directory).length, 1, 'with its record');
    const fresh = await call(t, port, 'device_edits.read', { subject: mailboxSubject }).answer;
    assert.ok(fresh.ok, JSON.stringify(fresh));
    assert.equal((fresh.result as { availability: string }).availability, 'fresh', 'the session subject is as it was');

    await unlock();
    const again = await devicePage(port, 'finish', { requestId: 'native-finish-choice', outcome });
    assert.deepEqual([again.status, JSON.parse(again.text)], [200, {}], 'the same finish, sent again, is recorded');
    const result = await call(t, port, 'device_edits.result', { receiptId: 'native-finish-choice' }).answer;
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual([(result.result as { status: string }).status, (result.result as { revision: number }).revision], ['saved', outcome.revision]);
    const recorded = readFileSync(mailboxPath);
    assert.deepEqual(JSON.parse((await devicePage(port, 'finish', { requestId: 'native-finish-choice', outcome })).text), {}, 'a repeat is a no-op');
    assert.deepEqual(readFileSync(mailboxPath), recorded, 'one recorded result');
    assert.deepEqual(readFileSync(schedulesPath), committed, 'the committed Schedule bytes are identical');
    await eventually(() => !existsSync(stage) && mailboxRecords(f.jobs.directory).length === 0, 'idle mailbox stage recovery after the handle closed', 15000);
  } finally {
    await unlock();
  }
});

test('native Windows: the page delivers its computed finish again after a real held mailbox stage, with the same body, one claim and one adapter run', {
  timeout: 60000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const f = fixture(t);
  for (const [name, input] of [
    ['job.create', { jobId: 'synthetic-job', customerName: 'Synthetic Job', siteLabel: 'Synthetic site' }],
    ['schedule.start', { jobId: 'synthetic-job', requestId: 'seed-schedule', anchorDate: '2026-12-01' }],
  ] as const) {
    const answer = runOperation(f.jobs, name, input, actor);
    assert.ok(answer.ok, JSON.stringify(answer));
  }
  const schedulesPath = join(f.jobs.directory, 'schedules.json');
  const api = f.start(0, '', { PROJECTS_TEST_MAILBOX_NATIVE_HOLD: '1', PROJECTS_TEST_IDLE_MS: '100' });
  const port = await api.next('bound');
  assert.match(await api.ready, /local api pid/);
  const origin = `http://127.0.0.1:${port}`;

  let runs = 0;
  const adapter: DeviceAdapter = {
    subject: 'schedule/synthetic-job',
    scan: async () => ({ subject: 'schedule/synthetic-job', version: 'v1', value: {}, actions: [{ action: 'keep_device_copy', label: 'Keep my copy' }] }),
    run: async (_command, applied) => {
      runs += 1;
      applied();
      // The device's own synced request commits the Schedule change.
      const saved = await call(t, port, 'schedule.anchor.set', { jobId: 'synthetic-job', baseRevision: 1, requestId: 'device-sync-1', anchorDate: '2026-12-08' }).answer;
      assert.ok(saved.ok, JSON.stringify(saved));
      return { status: 'saved', revision: (saved.result as { revision: number }).revision };
    },
  };
  const values = new Map<string, string>();
  const claims: number[] = [];
  const finishes: { body: string; status: number }[] = [];
  let release: (() => Promise<void>) | undefined;
  let stage = '';
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  await pairTestProfile(origin, storage);
  const client = createDeviceBridgeClient({
    origin, adapters: new Map([[adapter.subject, adapter]]), lock: async (_subject, run) => run(),
    storage,
    fetcher: async (url, init) => {
      const send = () => fetch(`${origin}${url}`, { ...init, headers: { ...init?.headers as Record<string, string>, origin, 'sec-fetch-site': 'same-origin' } });
      if (String(url).endsWith('/claim')) claims.push(1);
      if (!String(url).endsWith('/finish')) return send();
      if (finishes.length === 0) {
        // Hold the actual source of this first finish's rename onto device-edits.json with a real Windows handle.
        writeFileSync(join(f.directory, 'mailbox-hold-armed'), '');
        const pending = send();
        stage = (await api.message('mailboxStaging')).path!;
        release = await holdNatively(t, stage, 'Read');
        writeFileSync(join(f.directory, 'mailbox-hold-ready'), '');
        const response = await pending;
        finishes.push({ body: String(init?.body), status: response.status });
        return response;
      }
      const response = await send();
      finishes.push({ body: String(init?.body), status: response.status });
      return response;
    },
    // Release the held stage before the page's next delivery.
    wait: async () => { if (release) { const close = release; release = undefined; await close(); } },
  });
  assert.ok(client);
  t.after(async () => { if (release) await release(); });

  await client.tick();
  const list = await call(t, port, 'device_edits.list', {}).answer;
  assert.ok(list.ok, JSON.stringify(list));
  const subject = (list.result as { subjects: { subject: string }[] }).subjects[0]!.subject;
  const read = await call(t, port, 'device_edits.read', { subject }).answer;
  assert.ok(read.ok, JSON.stringify(read));
  const offer = (read.result as { actions: { action: string; token: string }[] }).actions[0]!;
  const accepted = await call(t, port, 'device_edits.act', { subject, requestId: 'native-retry-choice', version: 'v1', action: offer.action, token: offer.token }).answer;
  assert.ok(accepted.ok, JSON.stringify(accepted));

  await client.tick();
  await client.settled();
  assert.match(basename(stage), mailboxStageName, 'the actual source of the finish rename onto device-edits.json');
  assert.deepEqual(finishes.map(({ status }) => status), [423, 200], 'held, then delivered once released');
  assert.equal(finishes[0]!.body, finishes[1]!.body, 'the identical serialized finish');
  assert.deepEqual([claims.length, runs], [1, 1], 'one claim and one adapter run');
  const committed = readFileSync(schedulesPath);
  const result = await call(t, port, 'device_edits.result', { receiptId: 'native-retry-choice' }).answer;
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual([(result.result as { status: string }).status, (result.result as { revision: number }).revision], ['saved', 2]);
  assert.deepEqual(readFileSync(schedulesPath), committed, 'the saved Schedule bytes are unchanged');
  await eventually(() => !existsSync(stage) && mailboxRecords(f.jobs.directory).length === 0, 'idle mailbox stage recovery after the handle closed', 15000);
});
