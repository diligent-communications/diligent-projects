import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { setQuantity } from '../src/estimate/model.ts';
import type { Actor } from '../src/draws/model.ts';
import { billingStoreFor } from './billing-store.ts';
import { createDrawBook, drawsStoreFor } from './draws-operations.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { after as noticeFormAfter, before as noticeFormBefore } from 'node:test';

useSyntheticNoticeForm({ before: noticeFormBefore, after: noticeFormAfter });

// A draws.json replacement that Windows still holds after the Draws store's bounded retry is answered as
// draws_save_busy (HTTP 423) at the operation boundary: nothing was committed, the answer names no path, and the same
// request saves once after release.

const person: Actor = { kind: 'person', label: 'Synthetic Owner' };
const at = '2026-12-03T12:00:00.000Z';
const jobId = 'job-synthetic-1';
const root = fileURLToPath(new URL('..', import.meta.url));
const busyMessage = 'The Draw book change was not saved because another program is still using the Draws file. The Draw book is unchanged. Send the same change again shortly.';

type Accepted = { revision: number; replayed: boolean; book: { bills: Array<{ billId: string; documentSha256?: string | null }> }; invoice?: { invoiceId: string; number: string } | null };

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-draws-busy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const jobs = createJobStore(directory);
  const run = (name: string, input: Record<string, unknown>, actor: Actor = person) => runOperation(jobs, name, input, actor, () => at, () => '2026-12-03');
  return { directory, jobs, run, drawsPath: join(directory, 'draws.json'), billingPath: join(directory, 'billing.json') };
}

function withBook(t: TestContext) {
  const context = setup(t);
  createDrawBook({ store: drawsStoreFor(context.jobs), actor: person, now: () => at }, 'draws.create_book', { jobId, requestId: 'create-book' }, syntheticDrawBook());
  return context;
}

function ok(answer: OperationAnswer) {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return (answer as Extract<OperationAnswer, { ok: true }>).result as Accepted;
}

/** Fail every rename onto draws.json with the code `decide` names, or let it through; counts those renames only. */
function heldDrawsSave(t: TestContext, directory: string, decide: () => string | null) {
  const realRename = fs.renameSync;
  const target = join(directory, 'draws.json');
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === target) {
      assert.match(basename(String(from)), /^draws\.json\.[0-9a-f-]{36}\.tmp$/, 'this save\'s own stage');
      attempts += 1;
      const code = decide();
      if (code) throw Object.assign(new Error(`synthetic ${code} replacing ${String(to)}`), { code, syscall: 'rename', path: String(from), dest: String(to) });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return { attempts: () => attempts };
}

const bytesOf = (path: string) => (existsSync(path) ? readFileSync(path) : null);

/** The refusal is draws_save_busy, HTTP 423, with words, the job only, and no local path, file name or rename text. */
function busy(answer: OperationAnswer, directory: string, operation: string) {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  const failed = answer as Extract<OperationAnswer, { ok: false }>;
  assert.equal(failed.operation, operation);
  assert.equal(httpStatus(answer), 423);
  assert.deepEqual(failed.error, { code: 'draws_save_busy', message: busyMessage, details: { jobId } });
  const text = JSON.stringify(answer);
  for (const leak of [directory, directory.replaceAll('\\', '\\\\'), 'draws.json', '.tmp', 'synthetic E', 'rename']) assert.equal(text.includes(leak), false, leak);
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a draws.json replacement held by ${code} through every attempt answers 423 draws_save_busy, then the same request saves once`, (t) => {
    const { directory, run, drawsPath, jobs } = withBook(t);
    const previous = bytesOf(drawsPath);
    let held = true;
    const save = heldDrawsSave(t, directory, () => (held ? code : null));
    const draft = { jobId, baseRevision: 1, requestId: `draft-${code}`, drawId: 'd1' };

    busy(run('draws.create_draft', draft), directory, 'draws.create_draft');
    assert.equal(save.attempts(), 5, 'the shared bounded schedule');
    assert.deepEqual(bytesOf(drawsPath), previous, 'the previous Draw book bytes are kept');
    const kept = drawsStoreFor(jobs).read(jobId)!;
    assert.deepEqual([kept.revision, Object.keys(kept.journal), kept.history.length], [1, ['create-book'], 1], 'no revision or receipt');
    // Retried while still held: the same refusal, still nothing committed.
    busy(run('draws.create_draft', draft), directory, 'draws.create_draft');
    assert.deepEqual(bytesOf(drawsPath), previous);

    held = false;
    const saved = ok(run('draws.create_draft', draft));
    assert.deepEqual([saved.revision, saved.replayed], [2, false]);
    const replay = ok(run('draws.create_draft', draft));
    assert.deepEqual([replay.revision, replay.replayed], [2, true]);
    assert.equal(save.attempts(), 11, 'the replay writes nothing');
    assert.deepEqual(drawsStoreFor(jobs).read(jobId)!.history.map((entry) => entry.requestId), ['create-book', `draft-${code}`]);
    assert.deepEqual(fs.readdirSync(join(drawsPath, '..')).filter((name) => name.startsWith('draws.json.') || name.startsWith('.staging-draws+')), []);
  });
}

test('another draws.json replacement error gets one attempt, is not answered as draws_save_busy and keeps the book', (t) => {
  const { directory, run, drawsPath } = withBook(t);
  const previous = bytesOf(drawsPath);
  const save = heldDrawsSave(t, directory, () => 'EIO');
  assert.throws(() => run('draws.create_draft', { jobId, baseRevision: 1, requestId: 'eio', drawId: 'd1' }),
    (error) => (error as NodeJS.ErrnoException).code === 'EIO' && (error as { drawsSaveHeld?: unknown }).drawsSaveHeld === undefined);
  assert.equal(save.attempts(), 1);
  assert.deepEqual(bytesOf(drawsPath), previous);
});

test('a held draws.json does not change replay, stale, reused-ID, validation or Draws rule answers, which write nothing', (t) => {
  const { directory, run, drawsPath } = withBook(t);
  ok(run('draws.create_draft', { jobId, baseRevision: 1, requestId: 'committed', drawId: 'd1' }));
  const previous = bytesOf(drawsPath);
  const save = heldDrawsSave(t, directory, () => 'EBUSY');
  const answers = [
    run('draws.create_draft', { jobId, baseRevision: 1, requestId: 'committed', drawId: 'd1' }),
    run('draws.create_draft', { jobId, baseRevision: 1, requestId: 'stale', drawId: 'd2' }),
    run('draws.create_draft', { jobId, baseRevision: 2, requestId: 'committed', drawId: 'd2' }),
    run('draws.create_draft', { jobId, baseRevision: 2, requestId: 'committed', drawId: 7 }),
    run('draws.set_line_amount', { jobId, baseRevision: 2, requestId: 'ceiling', drawId: 'd1', lineId: 'ln-foundation', currentCents: 999_999_999 }),
  ];
  assert.equal(answers[0]!.ok && (answers[0] as { result: Accepted }).result.replayed, true);
  assert.deepEqual(answers.slice(1).map((answer) => [answer.ok ? 'ok' : answer.error.code, httpStatus(answer)]), [
    ['stale_base_revision', 409], ['request_id_reused', 409], ['invalid_input', 400], ['line_ceiling_exceeded', 422],
  ]);
  assert.equal(save.attempts(), 0, 'every answer came before the save');
  assert.deepEqual(bytesOf(drawsPath), previous);
});

test('a bill whose file was already kept answers 423 for the Draw book change, and the same request saves the bill once', (t) => {
  const { directory, run, drawsPath, jobs } = withBook(t);
  const previous = bytesOf(drawsPath);
  const bytes = Buffer.from('%PDF-1.4 synthetic held bill\n');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const kept = join(directory, 'bill-documents', jobId, sha256);
  const bill = {
    jobId, baseRevision: 1, requestId: 'bill-with-file', source: 'manual_upload', documentBase64: bytes.toString('base64'),
    bill: { billId: 'bill-1', vendorLabel: 'Synthetic Vendor', billNumber: 'SV-1', description: 'Synthetic bill', amountCents: 1000,
      document: { fileName: 'bill.pdf', mediaType: 'application/pdf', byteLength: bytes.length, sha256 } },
  };
  let held = true;
  heldDrawsSave(t, directory, () => (held ? 'EPERM' : null));

  busy(run('draws.register_bill', bill), directory, 'draws.register_bill');
  assert.deepEqual(bytesOf(drawsPath), previous, 'the bill is not on the book');
  assert.deepEqual(drawsStoreFor(jobs).read(jobId)!.book.bills, []);
  // A separate fact: the content-addressed file was kept before the book save, and it is the exact bytes.
  assert.deepEqual(readFileSync(kept), bytes);
  assert.equal(existsSync(`${kept}.tmp`), false);

  held = false;
  const saved = ok(run('draws.register_bill', bill));
  assert.deepEqual([saved.revision, saved.replayed], [2, false]);
  assert.deepEqual(saved.book.bills.map((item) => [item.billId, item.documentSha256]), [['bill-1', sha256]]);
  assert.equal(ok(run('draws.register_bill', bill)).replayed, true);
  assert.deepEqual(readFileSync(kept), bytes);
});

test('issue_draw on a held draws.json takes no invoice number; an earlier unfinished invoice it finishes first stays finished', (t) => {
  const { directory, run, drawsPath, billingPath, jobs } = withBook(t);
  const write = (name: string, input: Record<string, unknown>) => ok(run(name, { jobId, baseRevision: drawsStoreFor(jobs).read(jobId)!.revision, ...input }));
  write('draws.create_draft', { requestId: 'd1', drawId: 'd1' });
  write('draws.set_line_amount', { requestId: 'd1-amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 100_000 });
  // Draw 1 is issued but its invoice write fails once (another error), leaving it prepared and unfinished.
  const realRename = fs.renameSync;
  let failBilling = true;
  const billingStub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (failBilling && basename(String(to)) === 'billing.json') {
      failBilling = false;
      throw Object.assign(new Error('synthetic EIO writing the invoice'), { code: 'EIO' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  const first = run('draws.issue_draw', { jobId, baseRevision: 3, requestId: 'issue-1', drawId: 'd1' });
  billingStub.mock.restore();
  syncBuiltinESMExports();
  assert.equal(first.ok ? 'ok' : first.error.code, 'draw_invoice_not_saved');
  const invoiceOne = drawsStoreFor(jobs).read(jobId)!.book.draws.find((draw) => draw.drawId === 'd1')!.issue!.invoiceId!;
  assert.equal(billingStoreFor(jobs).read().invoices[invoiceOne], undefined);
  write('draws.create_draft', { requestId: 'd2', drawId: 'd2' });
  write('draws.set_line_amount', { requestId: 'd2-amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 50_000 });

  const previous = bytesOf(drawsPath);
  let held = true;
  heldDrawsSave(t, directory, () => (held ? 'EBUSY' : null));
  const issue = { jobId, baseRevision: 6, requestId: 'issue-2', drawId: 'd2' };
  busy(run('draws.issue_draw', issue), directory, 'draws.issue_draw');
  assert.deepEqual(bytesOf(drawsPath), previous, 'Draw 2 is still a draft');
  // The catch-up for Draw 1 committed on its own and is not rolled back or hidden; Draw 2 took no number.
  const invoices = billingStoreFor(jobs).read().invoices;
  assert.deepEqual(Object.values(invoices).map((invoice) => [invoice.invoiceId, invoice.number]), [[invoiceOne, invoices[invoiceOne]!.number]]);
  const billingAfterRefusal = bytesOf(billingPath);
  busy(run('draws.issue_draw', issue), directory, 'draws.issue_draw');
  assert.deepEqual(bytesOf(billingPath), billingAfterRefusal, 'a refused retry takes no number either');

  held = false;
  const issued = ok(run('draws.issue_draw', issue));
  assert.deepEqual([issued.revision, issued.replayed], [7, false]);
  const numbers = Object.values(billingStoreFor(jobs).read().invoices).map((invoice) => invoice.number).sort();
  assert.equal(numbers.length, 2);
  assert.equal(issued.invoice!.number, numbers[1], 'Draw 2 takes the next number once');
  const replay = ok(run('draws.issue_draw', issue));
  assert.deepEqual([replay.replayed, replay.invoice!.invoiceId, replay.invoice!.number], [true, issued.invoice!.invoiceId, issued.invoice!.number]);
  assert.equal(Object.keys(billingStoreFor(jobs).read().invoices).length, 2);
});

function withEstimate(t: TestContext) {
  const context = setup(t);
  const call = (name: string, input: Record<string, unknown>) => ok(context.run(name, { jobId, ...input }));
  call('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' });
  call('estimate.start', { baseRevision: 1, requestId: 'start' });
  const { snapshot } = context.jobs.readJob(jobId)!;
  const draft = { ...setQuantity(snapshot.draft!, 'exterior-doors', 3), taxRateBps: 0 };
  assert.equal(context.jobs.submit(jobId, { baseRevision: 2, opId: 'price', snapshot: { ...snapshot, draft } }).status, 'accepted');
  return context;
}

test('estimate.accept and estimate.unlock on a held draws.json answer 423, keep the job and book, and the same requests save once', (t) => {
  const { directory, run, drawsPath, jobs } = withEstimate(t);
  const job = bytesOf(join(directory, 'jobs.json'));
  let held = true;
  heldDrawsSave(t, directory, () => (held ? 'EACCES' : null));
  const accept = { jobId, requestId: 'accept-held', contingencyCents: null, estimateRevision: 3, pricing: 'fixed_price' };

  busy(run('estimate.accept', accept), directory, 'estimate.accept');
  assert.equal(drawsStoreFor(jobs).read(jobId), null, 'no Draw book and no lock');
  assert.equal(existsSync(drawsPath), false);
  assert.deepEqual(bytesOf(join(directory, 'jobs.json')), job, 'the estimate is unchanged');
  held = false;
  const accepted = ok(run('estimate.accept', accept));
  assert.deepEqual([accepted.revision, accepted.replayed], [1, false]);
  assert.equal(ok(run('estimate.accept', accept)).replayed, true);

  const book = bytesOf(drawsPath);
  held = true;
  const unlock = { jobId, baseRevision: 1, requestId: 'unlock-held', reason: 'Synthetic change' };
  busy(run('estimate.unlock', unlock), directory, 'estimate.unlock');
  assert.deepEqual(bytesOf(drawsPath), book, 'still locked');
  held = false;
  const unlocked = ok(run('estimate.unlock', unlock));
  assert.deepEqual([unlocked.revision, unlocked.replayed], [2, false]);
  assert.equal(ok(run('estimate.unlock', unlock)).replayed, true);
});

// Contract writes share revisionedWrite, so the same held save answers the Contract workflow's own 423 entry.
test('contract.record_signed on a held draws.json answers 423 draws_save_busy, then the same request saves once', (t) => {
  const { directory, run, drawsPath } = withEstimate(t);
  ok(run('estimate.accept', { jobId, requestId: 'accept', contingencyCents: null, estimateRevision: 3, pricing: 'fixed_price' }));
  const book = bytesOf(drawsPath);
  let held = true;
  heldDrawsSave(t, directory, () => (held ? 'EBUSY' : null));
  const sign = { jobId, baseRevision: 1, requestId: 'sign-held', signedBy: 'Synthetic Customer', signedOn: '2026-12-03' };
  busy(run('contract.record_signed', sign), directory, 'contract.record_signed');
  assert.deepEqual(bytesOf(drawsPath), book, 'no signing recorded');
  held = false;
  const signed = ok(run('contract.record_signed', sign));
  assert.deepEqual([signed.revision, signed.replayed], [2, false]);
  assert.equal(ok(run('contract.record_signed', sign)).replayed, true);
});

const contractWordingPack = {
  schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
  papers: {
    'contract.terms': { body: syntheticContractWording.terms.body },
    'contract.defect_notice': {
      title: syntheticContractWording.defectNotice.title, citation: syntheticContractWording.defectNotice.citation,
      body: syntheticContractWording.defectNotice.body,
    },
    'contract.customer_notice': {
      title: syntheticContractWording.customerNotice.title, citation: syntheticContractWording.customerNotice.citation,
      body: syntheticContractWording.customerNotice.body, note: syntheticContractWording.customerNotice.note,
    },
  },
};

test('contract.keep_paper on a held draws.json answers 423 for the book change; the composed PDF kept first is a separate fact', (t) => {
  const { directory, run, drawsPath, jobs } = withEstimate(t);
  ok(run('billing.update_settings', { baseRevision: 1, requestId: 'business', business: syntheticContractBusiness }));
  ok(run('documents.load_wording', { baseRevision: 1, requestId: 'wording', pack: contractWordingPack }));
  loadSyntheticNoticeForm(run);
  ok(run('estimate.accept', { jobId, requestId: 'accept', contingencyCents: null, estimateRevision: 3, pricing: 'fixed_price' }));
  const lock = ok(run('estimate.lock_status', { jobId })) as unknown as { acceptedRevision: number; packet: { digest: string } };
  const book = bytesOf(drawsPath);
  const paperBefore = readdirSync(join(directory, 'paper')).sort();
  let held = true;
  heldDrawsSave(t, directory, () => (held ? 'EACCES' : null));
  const keep = { jobId, baseRevision: 1, requestId: 'keep-held', estimateRevision: lock.acceptedRevision, packetDigest: lock.packet.digest };

  busy(run('contract.keep_paper', keep), directory, 'contract.keep_paper');
  assert.deepEqual(bytesOf(drawsPath), book, 'no contract PDF is referenced by the book');
  assert.equal(drawsStoreFor(jobs).read(jobId)!.book.acceptedPackets!.at(-1)!.contractPaper, undefined);
  const keptFirst = readdirSync(join(directory, 'paper')).sort().filter((name) => !paperBefore.includes(name));
  assert.deepEqual(keptFirst.map((name) => /^[0-9a-f]{64}$/.test(name)), [true], 'the content-addressed PDF was kept before the book save');

  held = false;
  const kept = ok(run('contract.keep_paper', keep)) as Accepted & { data: { paper: { sha256: string } } };
  assert.deepEqual([kept.revision, kept.replayed, kept.data.paper.sha256], [2, false, keptFirst[0]]);
  assert.equal(ok(run('contract.keep_paper', keep)).replayed, true);
  assert.equal(drawsStoreFor(jobs).read(jobId)!.book.acceptedPackets!.at(-1)!.contractPaper?.sha256, keptFirst[0]);
});

function runProjects(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], {
      cwd: root, env: { ...process.env, ...env }, timeout: 30_000,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

test('over the local API, the projects CLI and MCP, a held draws.json answers 423 draws_save_busy without a path, then each request saves once', async (t) => {
  const { directory, jobs, drawsPath } = withBook(t);
  const server = createServer((request, response) => {
    handleApi(jobs, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const api = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  const mcp = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api, '--actor-label', 'Synthetic MCP agent'],
    { cwd: root, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(async () => {
    mcp.kill();
    server.close();
    await once(server, 'close');
  });
  const post = async (name: string, input: Record<string, unknown>) => {
    const response = await fetch(`${api}/api/operations/${name}`, {
      method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ input, actor: person }),
    });
    return { status: response.status, text: await response.text() };
  };
  const lines: string[] = [];
  let buffered = '';
  mcp.stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    for (let newline = buffered.indexOf('\n'); newline !== -1; newline = buffered.indexOf('\n')) {
      lines.push(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
    }
  });
  const reply = async (id: number) => {
    for (let waited = 0; waited < 400; waited += 1) {
      const found = lines.map((line) => JSON.parse(line) as { id?: number; result?: { isError?: boolean; content: Array<{ text: string }> } }).find((message) => message.id === id);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return assert.fail(`no MCP reply to request ${id}`);
  };
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'synthetic-client', version: '0.0.0' } } })}\n`);
  await reply(1);
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const previous = bytesOf(drawsPath);
  let held = true;
  const save = heldDrawsSave(t, directory, () => (held ? 'EPERM' : null));
  const app = { jobId, baseRevision: 1, requestId: 'http-draft', drawId: 'd1' };
  const cli = ['draws.create_draft', '--input', JSON.stringify({ jobId, baseRevision: 1, requestId: 'cli-draft', drawId: 'd2' })];
  const mcpCall = (id: number) => `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'draws_create_draft', arguments: { jobId, baseRevision: 1, requestId: 'mcp-draft', drawId: 'd3' } } })}\n`;

  const http = await post('draws.create_draft', app);
  assert.equal(http.status, 423);
  busy(JSON.parse(http.text) as OperationAnswer, directory, 'draws.create_draft');
  const env = { PROJECTS_API: api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
  const cliBusy = await runProjects(cli, env);
  assert.equal(cliBusy.code, 1);
  busy(JSON.parse(cliBusy.stdout) as OperationAnswer, directory, 'draws.create_draft');
  assert.match(cliBusy.stderr, /^draws_save_busy: /);
  assert.equal(cliBusy.stderr.includes(directory), false);
  mcp.stdin.write(mcpCall(2));
  const mcpBusy = await reply(2);
  assert.equal(mcpBusy.result?.isError, true);
  busy(JSON.parse(mcpBusy.result!.content[0]!.text) as OperationAnswer, directory, 'draws.create_draft');
  assert.equal(save.attempts(), 15);
  assert.deepEqual(bytesOf(drawsPath), previous);

  held = false;
  const saved = await post('draws.create_draft', app);
  assert.equal(saved.status, 200);
  assert.deepEqual([JSON.parse(saved.text).result.revision, JSON.parse(saved.text).result.replayed], [2, false]);
  assert.equal(JSON.parse((await post('draws.create_draft', app)).text).result.replayed, true);
  // Each of the others is stale against revision 2 now; its own refusal came first and committed nothing.
  const cliStale = await runProjects(cli, env);
  assert.match(cliStale.stderr, /^stale_base_revision: /);
  mcp.stdin.write(mcpCall(3));
  assert.equal(JSON.parse((await reply(3)).result!.content[0]!.text).error.code, 'stale_base_revision');
  assert.deepEqual(drawsStoreFor(jobs).read(jobId)!.history.map((entry) => entry.requestId), ['create-book', 'http-draft']);
});
