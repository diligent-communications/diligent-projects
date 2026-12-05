import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';
import { catchUpProposalPapers } from './paper-operations.ts';
import { keptPaperPaths, stagedProposalPaperPaths } from './paper-store.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { after as noticeFormAfter, before as noticeFormBefore } from 'node:test';

useSyntheticNoticeForm({ before: noticeFormBefore, after: noticeFormAfter });

// An accepted estimate's kept proposal PDF is promoted to its canonical folder, then the Draw book records that it is
// finished (the staged flag is cleared). When Windows still holds draws.json through that last save, the PDF is
// already published and the acceptance is committed: the answer is the path-free 503 paper_not_saved, the flag stays
// recorded, and the next read finishes it without rendering or publishing again.

const actor = { kind: 'agent', label: 'Synthetic flag test' } as const;
const heldMessage = 'The estimate is accepted and its kept proposal PDF is saved. Its finished status could not be recorded because another program is still using the Draws file. Try reading or downloading it again shortly.';

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message}`);
  return answer.result as T;
}

/** A committed acceptance whose proposal PDF is staged and not yet promoted (its flag still recorded). */
function acceptPendingStaged(t: TestContext, jobId: string) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-proposal-flag-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => '2041-06-10T15:00:00.000Z', () => '2041-06-10');
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'biz-init', business: sampleBusiness }));
  ok(call('documents.load_wording', {
    baseRevision: 1, requestId: 'terms-init',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false, papers: { 'contract.terms': { body: 'Synthetic terms for {acceptedDate}.' } } },
  }));
  loadSyntheticNoticeForm(call);
  ok(call('job.create', { jobId, customerName: 'Synthetic Flag Customer', siteLabel: '100 Cedar Lane' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'est-start' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'est-tax', taxRateBps: 840 })).revision;
  const est = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [i, row] of est.rows.filter((r) => r.kind === 'line' && r.lineId).entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `qty-${i}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  const paperRoot = join(directory, 'paper');
  const realRename = fs.renameSync;
  const pause = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const target = String(to);
    if (target.startsWith(paperRoot) && !target.includes('.staging-')) throw Object.assign(new Error('setup pause'), { code: 'EPERM' });
    realRename(from, to);
  });
  syncBuiltinESMExports();
  const accept = { jobId, requestId: 'accept-pending', contingencyCents: 0 };
  try {
    ok(call('estimate.accept', accept));
  } finally {
    pause.mock.restore();
    syncBuiltinESMExports();
  }
  const entry = (drawsStoreFor(store).read(jobId)!.book as { acceptedPackets?: Array<{ proposalPaper?: { sha256: string }; proposalPaperStaged?: true; estimateRevision: number }> })
    .acceptedPackets![0]!;
  assert.equal(entry.proposalPaperStaged, true);
  const sha256 = entry.proposalPaper!.sha256;
  return {
    directory, store, call, jobId, accept, sha256, revision: entry.estimateRevision,
    drawsPath: join(directory, 'draws.json'),
    canonical: join(directory, keptPaperPaths(sha256).pdf),
    canonicalDir: join(directory, 'paper', sha256),
    stagedDir: join(directory, stagedProposalPaperPaths(sha256).directory),
    stagedPdf: readFileSync(join(directory, stagedProposalPaperPaths(sha256).pdf)),
    flagged: () => (drawsStoreFor(store).read(jobId)!.book as { acceptedPackets?: Array<{ proposalPaperStaged?: true }> }).acceptedPackets![0]!.proposalPaperStaged === true,
    paperNames: () => readdirSync(paperRoot).sort(),
  };
}

/** Fail every rename onto draws.json with `code` while `held()`; count them and every paper folder rename. */
function holdDrawsSave(t: TestContext, directory: string, code: string, held: () => boolean) {
  const realRename = fs.renameSync;
  const counts = { draws: 0, paper: 0 };
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (basename(String(to)) === 'draws.json') {
      counts.draws += 1;
      if (held()) throw Object.assign(new Error(`synthetic ${code} replacing ${String(to)}`), { code, syscall: 'rename' });
    } else if (String(to).startsWith(join(directory, 'paper'))) {
      counts.paper += 1;
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return counts;
}

function heldRefusal(answer: OperationAnswer, directory: string, jobId: string, revision: number) {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  const failed = answer as Extract<OperationAnswer, { ok: false }>;
  assert.equal(httpStatus(answer), 503);
  assert.deepEqual(failed.error, { code: 'paper_not_saved', message: heldMessage, details: { jobId, revision } });
  const text = JSON.stringify(answer);
  for (const leak of [directory, JSON.stringify(directory).slice(1, -1), 'draws.json', 'synthetic E', 'rename']) assert.equal(text.includes(leak), false, leak);
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a held draws.json after the proposal PDF is published (${code}) answers 503 paper_not_saved; the next read finishes it without publishing again`, (t) => {
    const s = acceptPendingStaged(t, `SYN-FLAG-${code}`);
    const before = readFileSync(s.drawsPath);
    let held = true;
    const counts = holdDrawsSave(t, s.directory, code, () => held);

    heldRefusal(s.call('paper.estimate', { jobId: s.jobId, preview: true }), s.directory, s.jobId, s.revision);
    assert.equal(counts.draws, 5, 'the shared bounded schedule');
    assert.equal(counts.paper, 1, 'the PDF was promoted once');
    assert.deepEqual(readFileSync(s.canonical), s.stagedPdf, 'the canonical PDF is the verified staged PDF');
    assert.equal(existsSync(s.stagedDir), false);
    assert.deepEqual(readFileSync(s.drawsPath), before, 'acceptance, flag, history and receipts unchanged');
    assert.equal(s.flagged(), true);
    const names = s.paperNames();

    held = false;
    const kept = ok<{ sha256: string; bytesBase64: string }>(s.call('paper.estimate', { jobId: s.jobId, preview: true }));
    assert.equal(kept.sha256, s.sha256);
    assert.deepEqual(Buffer.from(kept.bytesBase64, 'base64'), s.stagedPdf);
    assert.equal(counts.paper, 1, 'no second publication');
    assert.deepEqual(s.paperNames(), names, 'nothing rendered or kept again');
    assert.equal(s.flagged(), false, 'finished on the retry');
    const record = drawsStoreFor(s.store).read(s.jobId)!;
    assert.deepEqual([record.revision, Object.keys(record.journal)], [1, ['accept-pending']], 'the flag clear writes no receipt or revision');
  });
}

test('another draws.json error after publication is not answered as paper_not_saved and keeps its own error', (t) => {
  const s = acceptPendingStaged(t, 'SYN-FLAG-EIO');
  const before = readFileSync(s.drawsPath);
  holdDrawsSave(t, s.directory, 'EIO', () => true);
  assert.throws(() => s.call('paper.estimate', { jobId: s.jobId, preview: true }),
    (error) => (error as NodeJS.ErrnoException).code === 'EIO' && (error as { drawsSaveHeld?: unknown }).drawsSaveHeld === undefined);
  assert.deepEqual(readFileSync(s.drawsPath), before);
  assert.deepEqual(readFileSync(s.canonical), s.stagedPdf);
});

test('a held PDF stage keeps its own earlier paper_not_saved answer, distinct from a held Draws file', (t) => {
  const s = acceptPendingStaged(t, 'SYN-FLAG-STAGE');
  const realRename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === s.canonicalDir) throw Object.assign(new Error('synthetic EBUSY renaming a paper directory'), { code: 'EBUSY' });
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  const answer = s.call('paper.estimate', { jobId: s.jobId, preview: true });
  assert.ok(!answer.ok);
  assert.equal(answer.error.code, 'paper_not_saved');
  assert.match(answer.error.message, /^The estimate is accepted\. Its kept proposal PDF could not be finished because another program is still using the file\./);
  assert.deepEqual(answer.error.details, { jobId: s.jobId, revision: s.revision, reason: 'EBUSY' });
  assert.equal(existsSync(s.canonical), false);
});

test('the contract draft preview and the contract.keep_paper pre-step answer the same 503 while draws.json is held, and finish once released', (t) => {
  const s = acceptPendingStaged(t, 'SYN-FLAG-CONTRACT');
  const before = readFileSync(s.drawsPath);
  let held = true;
  const counts = holdDrawsSave(t, s.directory, 'EBUSY', () => held);
  heldRefusal(s.call('paper.contract', { jobId: s.jobId, preview: true }), s.directory, s.jobId, s.revision);
  const lock = ok<{ packet: { digest: string } }>(s.call('estimate.lock_status', { jobId: s.jobId }));
  const keep = { jobId: s.jobId, baseRevision: 1, requestId: 'keep-held', estimateRevision: s.revision, packetDigest: lock.packet.digest };
  heldRefusal(s.call('contract.keep_paper', keep), s.directory, s.jobId, s.revision);
  assert.deepEqual(readFileSync(s.drawsPath), before, 'no contract kept and no receipt');
  assert.equal(counts.paper, 1, 'published once across both routes');
  assert.equal(s.flagged(), true);

  held = false;
  const preview = s.call('paper.contract', { jobId: s.jobId, preview: true });
  assert.ok(preview.ok, JSON.stringify(preview));
  assert.equal(s.flagged(), false);
  assert.equal(counts.paper, 1);
  assert.deepEqual(readFileSync(s.canonical), s.stagedPdf);
});

test('an accept replay and the startup catch-up keep their answers; the flag stays for a later read and the PDF is intact', (t) => {
  const s = acceptPendingStaged(t, 'SYN-FLAG-REPLAY');
  let held = true;
  holdDrawsSave(t, s.directory, 'EPERM', () => held);
  // The replay answers its original receipt; finishing the PDF is best effort after a committed acceptance.
  const replay = ok<{ replayed: boolean; revision: number }>(s.call('estimate.accept', s.accept));
  assert.deepEqual([replay.replayed, replay.revision], [true, 1]);
  assert.equal(s.flagged(), true);
  assert.deepEqual(readFileSync(s.canonical), s.stagedPdf);

  const failures: Array<{ jobId: string; revision: number; code: unknown; message: unknown }> = [];
  catchUpProposalPapers(drawsStoreFor(s.store), (jobId, revision, error) => {
    failures.push({ jobId, revision, code: (error as { code?: unknown }).code, message: (error as Error).message });
  });
  assert.deepEqual(failures, [{ jobId: s.jobId, revision: s.revision, code: 'paper_not_saved', message: heldMessage }]);
  assert.equal(JSON.stringify(failures).includes(s.directory), false, 'the startup report names no path');

  held = false;
  catchUpProposalPapers(drawsStoreFor(s.store), () => assert.fail('nothing left to finish'));
  assert.equal(s.flagged(), false);
  assert.deepEqual(readFileSync(s.canonical), s.stagedPdf);
});

function holdFileShareRead(filePath: string, signalsDir: string) {
  mkdirSync(signalsDir, { recursive: true });
  const locked = join(signalsDir, 'locked');
  const release = join(signalsDir, 'release');
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = [
    `$h = [System.IO.File]::Open(${quote(filePath)}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)`,
    `New-Item -ItemType File -Path ${quote(locked)} | Out-Null`,
    `while (-not (Test-Path ${quote(release)})) { Start-Sleep -Milliseconds 10 }`,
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

test('native Windows: a real FileShare.Read on draws.json after the proposal PDF is published answers 503 over HTTP without paths, and the next read finishes it', {
  timeout: 60_000, skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const s = acceptPendingStaged(t, 'SYN-FLAG-NATIVE');
  const before = readFileSync(s.drawsPath);
  const server = createServer((request, response) => {
    handleApi(s.store, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = (input: Record<string, unknown>) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sent = httpRequest(`http://127.0.0.1:${address.port}/api/operations/paper.estimate`, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (answer) => {
      let text = '';
      answer.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => resolve({ status: answer.statusCode ?? 0, text }));
      answer.on('error', reject);
    });
    sent.on('error', reject);
    sent.end(JSON.stringify({ actor, input }));
  });
  const signals = mkdtempSync(join(tmpdir(), 'projects-proposal-flag-lock-'));
  let reader: ReturnType<typeof holdFileShareRead> | undefined;
  let released = false;
  try {
    reader = holdFileShareRead(s.drawsPath, signals);
    const held = await post({ jobId: s.jobId, preview: true });
    assert.equal(held.status, 503);
    assert.deepEqual(JSON.parse(held.text), {
      ok: false, operation: 'paper.estimate', error: { code: 'paper_not_saved', message: heldMessage, details: { jobId: s.jobId, revision: s.revision } },
    });
    for (const leak of [s.directory, JSON.stringify(s.directory).slice(1, -1), 'draws.json', 'EPERM', 'EBUSY', 'EACCES']) assert.equal(held.text.includes(leak), false, leak);
    // While held: the canonical PDF is published with the verified staged bytes, and the book still records the flag.
    assert.deepEqual(readFileSync(s.canonical), s.stagedPdf);
    assert.equal(existsSync(s.stagedDir), false);
    assert.deepEqual(readFileSync(s.drawsPath), before);
    const names = s.paperNames();

    reader.release();
    released = true;
    assert.equal((await reader.exited)[0], 0);
    const recovered = await post({ jobId: s.jobId, preview: true });
    assert.equal(recovered.status, 200, recovered.text);
    assert.equal(JSON.parse(recovered.text).result.sha256, s.sha256);
    assert.deepEqual(Buffer.from(JSON.parse(recovered.text).result.bytesBase64, 'base64'), s.stagedPdf);
    assert.deepEqual(s.paperNames(), names, 'nothing rendered or kept again');
    assert.equal(s.flagged(), false);
    const record = drawsStoreFor(s.store).read(s.jobId)!;
    assert.deepEqual([record.revision, Object.keys(record.journal), record.history.length], [1, ['accept-pending'], 1]);
  } finally {
    if (reader && !released) {
      reader.release();
      await reader.exited;
    }
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    rmSync(signals, { recursive: true, force: true });
  }
});
