import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import type { ProposalPaperDocument } from '../src/documents/proposal-paper.ts';
import { backupManifest, readBackupEntry } from './backup.ts';
import { OperationFailure } from './catalog.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';
import { catchUpProposalPapers, finishProposalPaper } from './paper-operations.ts';
import { keptPaperPaths, previewDigest, stagedProposalPaperPaths } from './paper-store.ts';

type KeptEstimatePaper = PaperFile & {
  preview?: ProposalPaperDocument;
  revision?: number;
  accepted?: boolean;
  currentAcceptance?: boolean;
};

const actor = { kind: 'agent', label: 'Synthetic custody test' } as const;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as T;
}

function setupJob(t: TestContext, jobId = 'SYN-CUSTODY') {
  const directory = mkdtempSync(join(tmpdir(), 'projects-proposal-custody-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  let clock = '2041-06-10T15:00:00.000Z';
  let today = '2041-06-10';
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => clock, () => today);

  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'biz-init', business: sampleBusiness }));
  ok(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'terms-init',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic legal pack',
      sample: false,
      papers: { 'contract.terms': { body: 'Synthetic non-sample contract terms for {acceptedDate}.' } },
    },
  }));
  ok(call('job.create', { jobId, customerName: 'Synthetic Custody Customer', siteLabel: '100 Cedar Lane' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'est-start' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'est-tax', taxRateBps: 840 })).revision;
  const est = ok<{ categories: Array<{ categoryId: string }>; rows: Array<{ kind: string; lineId?: string }> }>(
    call('estimate.read', { jobId }),
  );
  const categoryId = est.categories[0]!.categoryId;
  for (const [i, row] of est.rows.filter((r): r is { kind: 'line'; lineId: string } => r.kind === 'line' && typeof r.lineId === 'string').entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', {
      jobId, baseRevision: rev, requestId: `qty-${i}`, lineId: row.lineId, quantity: 1,
    })).revision;
  }
  ok(call('schedule.start', { jobId, templateId: 'house-build-starter', anchorDate: '2041-07-01', requestId: 'sched-1' }));

  return {
    directory,
    store,
    jobId,
    categoryId,
    get rev() { return rev; },
    set rev(value: number) { rev = value; },
    setClock(iso: string, date: string) { clock = iso; today = date; },
    call,
  };
}

test('regular zero-line item refuses estimate.accept with 409 estimate_incomplete naming the item and leaves draws and paper untouched', (t) => {
  const env = setupJob(t, 'SYN-ZERO-LINE');
  env.rev = ok<{ revision: number }>(env.call('estimate.put_item', {
    jobId: env.jobId,
    baseRevision: env.rev,
    requestId: 'empty-regular-item',
    itemId: 'item-empty-trim',
    categoryId: env.categoryId,
    code: '06-99',
    name: 'Exterior trim package',
    allowance: false,
  })).revision;

  const refused = env.call('estimate.accept', { jobId: env.jobId, requestId: 'accept-empty', contingencyCents: 0 });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'estimate_incomplete');
  assert.equal(httpStatus(refused), 409);
  assert.match(refused.error.message, /Exterior trim package/);
  assert.deepEqual(refused.error.details?.itemIds, ['item-empty-trim']);

  // Nothing was written to draws.json or paper/.
  assert.equal(existsSync(join(env.directory, 'draws.json')), false);
  assert.equal(existsSync(join(env.directory, 'paper')), false);
  assert.equal(drawsStoreFor(env.store).read(env.jobId), null);

  // Pricing the item allows acceptance with a kept proposal PDF.
  env.rev = ok<{ revision: number }>(env.call('estimate.put_line', {
    jobId: env.jobId,
    baseRevision: env.rev,
    requestId: 'price-trim',
    lineId: 'line-empty-trim',
    itemId: 'item-empty-trim',
    name: 'Trim labor',
    quantityThousandths: 1000,
    unit: 'LS',
    unitCostCents: 120_000,
    taxable: true,
  })).revision;
  ok(env.call('estimate.accept', { jobId: env.jobId, requestId: 'accept-ready', contingencyCents: 0 }));
  const kept = ok<KeptEstimatePaper>(env.call('paper.estimate', { jobId: env.jobId, preview: true }));
  assert.equal(kept.accepted, true);
  assert.equal(kept.currentAcceptance, true);
  assert.equal(kept.revision, env.rev);
  assert.equal(kept.preview?.preliminary, false);
});

test('unsupported proposal text (422) and pre-commit staging failure (503 paper_not_saved) refuse acceptance without committing draws.json', (t) => {
  const env = setupJob(t, 'SYN-FAIL-ACCEPT');
  env.rev = ok<{ revision: number }>(env.call('proposal.set_overview', {
    jobId: env.jobId,
    baseRevision: env.rev,
    requestId: 'bad-emoji',
    overview: 'Cannot print 😀',
  })).revision;

  const badText = env.call('estimate.accept', { jobId: env.jobId, requestId: 'acc-bad-text', contingencyCents: 0 });
  assert.equal(badText.ok, false);
  assert.equal(badText.error.code, 'proposal_text_unsupported');
  assert.equal(httpStatus(badText), 422);
  assert.equal(existsSync(join(env.directory, 'draws.json')), false);

  env.rev = ok<{ revision: number }>(env.call('proposal.set_overview', {
    jobId: env.jobId,
    baseRevision: env.rev,
    requestId: 'clean-ov',
    overview: 'Clean printable scope.',
  })).revision;

  // Fail staging rename into paper/.staging-proposal-* to prove 503 paper_not_saved commits nothing.
  const paperRoot = join(env.directory, 'paper');
  const realRename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).startsWith(paperRoot)) {
      throw Object.assign(new Error('synthetic EIO staging proposal'), { code: 'EIO', syscall: 'rename' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });

  const failStage = env.call('estimate.accept', { jobId: env.jobId, requestId: 'acc-stage-fail', contingencyCents: 0 });
  assert.equal(failStage.ok, false);
  assert.equal(failStage.error.code, 'paper_not_saved');
  assert.equal(httpStatus(failStage), 503);
  assert.equal(existsSync(join(env.directory, 'draws.json')), false);
});

test('two different accepted revisions keep distinct immutable PDFs across Settings/Schedule edits, replay, and unchanged same-revision reacceptance', (t) => {
  const env = setupJob(t, 'SYN-TWO-ACC');
  const revA = env.rev;
  const firstAccept = ok<{ revision: number; replayed: boolean }>(
    env.call('estimate.accept', { jobId: env.jobId, requestId: 'accept-a', contingencyCents: 0 }),
  );
  assert.equal(firstAccept.replayed, false);
  const paperA = ok<KeptEstimatePaper>(env.call('paper.estimate', { jobId: env.jobId, preview: true }));
  assert.equal(paperA.revision, revA);
  assert.equal(paperA.accepted, true);
  assert.equal(paperA.currentAcceptance, true);
  assert.equal(paperA.preview?.model.date, 'Jun 10, 2041');

  // Replay of exact same accept requestId returns replayed=true and identical kept bytes.
  const replayedAccept = ok<{ revision: number; replayed: boolean }>(
    env.call('estimate.accept', { jobId: env.jobId, requestId: 'accept-a', contingencyCents: 0 }),
  );
  assert.equal(replayedAccept.replayed, true);
  assert.equal(replayedAccept.revision, firstAccept.revision);
  assert.equal(ok<KeptEstimatePaper>(env.call('paper.estimate', { jobId: env.jobId })).sha256, paperA.sha256);

  // Record a contract signing on acceptance A, then unlock & reaccept unchanged on revA: signing and kept PDF A stay intact.
  const signed = ok<{ revision: number }>(env.call('contract.record_signed', {
    jobId: env.jobId, baseRevision: firstAccept.revision, requestId: 'sign-a', signedBy: 'Synthetic Signer', signedOn: '2041-06-10',
  }));
  const unlocked1 = ok<{ revision: number }>(env.call('estimate.unlock', {
    jobId: env.jobId, baseRevision: signed.revision, requestId: 'unlock-1', reason: 'Inspect without changes',
  }));
  env.setClock('2041-06-12T15:00:00.000Z', '2041-06-12');
  const reacceptedUnchanged = ok<{ revision: number }>(env.call('estimate.accept', {
    jobId: env.jobId, requestId: 'reaccept-unchanged', contingencyCents: 0,
  }));
  const paperAfterUnchanged = ok<KeptEstimatePaper>(env.call('paper.estimate', { jobId: env.jobId, preview: true }));
  assert.equal(paperAfterUnchanged.sha256, paperA.sha256);
  assert.equal(paperAfterUnchanged.preview?.model.date, 'Jun 10, 2041');
  const contractStanding = ok<{ data: { status: string } }>(env.call('contract.read', { jobId: env.jobId }));
  assert.equal(contractStanding.data.status, 'signed_copy_pending');

  // Unlock, edit Settings + Schedule + estimate (revB), and accept revB on a later date.
  ok(env.call('estimate.unlock', {
    jobId: env.jobId, baseRevision: reacceptedUnchanged.revision, requestId: 'unlock-2', reason: 'Add overview and shift dates',
  }));
  ok(env.call('billing.update_settings', {
    baseRevision: 2, requestId: 'biz-2', business: { ...sampleBusiness, name: 'Updated Paper Works LLC' },
  }));
  ok(env.call('schedule.anchor.set', {
    jobId: env.jobId, baseRevision: 1, requestId: 'sched-shift', anchorDate: '2041-09-02',
  }));
  env.rev = ok<{ revision: number }>(env.call('proposal.set_overview', {
    jobId: env.jobId, baseRevision: revA, requestId: 'ov-b', overview: 'Revised scope for acceptance B.',
  })).revision;
  const revB = env.rev;
  env.setClock('2041-06-20T15:00:00.000Z', '2041-06-20');
  ok(env.call('estimate.accept', { jobId: env.jobId, requestId: 'accept-b', contingencyCents: 0 }));

  const paperB = ok<KeptEstimatePaper>(env.call('paper.estimate', { jobId: env.jobId, preview: true }));
  assert.equal(paperB.revision, revB);
  assert.equal(paperB.accepted, true);
  assert.equal(paperB.currentAcceptance, true);
  assert.notEqual(paperB.sha256, paperA.sha256);
  assert.equal(paperB.preview?.model.date, 'Jun 20, 2041');
  assert.equal(paperB.preview?.letterhead.name, 'Updated Paper Works LLC');
  assert.match(JSON.stringify(paperB.preview?.model.schedule), /Sep 2, 2041/);

  // Prior accepted revision A remains readable with its exact original bytes and facts.
  const rereadA = ok<KeptEstimatePaper>(env.call('paper.estimate', { jobId: env.jobId, revision: revA, preview: true }));
  assert.equal(rereadA.sha256, paperA.sha256);
  assert.equal(rereadA.bytesBase64, paperA.bytesBase64);
  assert.equal(rereadA.accepted, true);
  assert.equal(rereadA.currentAcceptance, false);
  assert.equal(rereadA.preview?.letterhead.name, sampleBusiness.name);
  assert.match(JSON.stringify(rereadA.preview?.model.schedule), /Jul 1, 2041/);

  // Further Settings and Schedule mutations leave BOTH kept accepted PDFs byte-for-byte unchanged.
  ok(env.call('billing.update_settings', {
    baseRevision: 3, requestId: 'biz-3', business: { ...sampleBusiness, name: 'Post-Acceptance Name' },
  }));
  ok(env.call('schedule.anchor.set', {
    jobId: env.jobId, baseRevision: 2, requestId: 'sched-shift-2', anchorDate: '2042-02-03',
  }));
  assert.equal(ok<KeptEstimatePaper>(env.call('paper.estimate', { jobId: env.jobId })).sha256, paperB.sha256);
  assert.equal(ok<KeptEstimatePaper>(env.call('paper.estimate', { jobId: env.jobId, revision: revA })).sha256, paperA.sha256);

  // Suppress unused variable warning for unlocked1.
  assert.ok(unlocked1.revision > 0);
});

test('interrupted post-commit publication recovers identically on startup, next read, and backup without live rebuild, and refuses damaged files', (t) => {
  const env = setupJob(t, 'SYN-RECOVER');
  const paperRoot = join(env.directory, 'paper');
  const realRename = fs.renameSync;
  let blockCanonicalPublish = true;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const target = String(to);
    if (blockCanonicalPublish && target.startsWith(paperRoot) && !target.includes('.staging-')) {
      throw Object.assign(new Error('synthetic EPERM on canonical promotion'), { code: 'EPERM', syscall: 'rename' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });

  // Accept succeeds (draws.json committed with proposalPaperStaged=true), canonical path absent, staged path present.
  ok(env.call('estimate.accept', { jobId: env.jobId, requestId: 'accept-staged', contingencyCents: 0 }));
  const record = drawsStoreFor(env.store).read(env.jobId)!;
  const entry = (record.book as { acceptedPackets?: Array<{ proposalPaper?: { sha256: string; previewSha256: string }; proposalPaperStaged?: true }> }).acceptedPackets![0]!;
  assert.ok(entry.proposalPaper);
  assert.equal(entry.proposalPaperStaged, true);
  const { sha256 } = entry.proposalPaper;
  const canonical = keptPaperPaths(sha256);
  const staged = stagedProposalPaperPaths(sha256);
  assert.equal(existsSync(join(env.directory, canonical.pdf)), false);
  assert.equal(existsSync(join(env.directory, staged.pdf)), true);
  const stagedPdfBytes = readFileSync(join(env.directory, staged.pdf));
  assert.equal(sha(stagedPdfBytes), sha256);

  // Mutate Settings, Schedule, and clock BEFORE recovery to prove recovery uses only the verified staged bytes.
  ok(env.call('billing.update_settings', {
    baseRevision: 2, requestId: 'biz-mut', business: { ...sampleBusiness, name: 'Drifted Live Settings' },
  }));
  ok(env.call('schedule.anchor.set', {
    jobId: env.jobId, baseRevision: 1, requestId: 'sched-mut', anchorDate: '2042-05-05',
  }));
  env.setClock('2042-05-05T12:00:00.000Z', '2042-05-05');

  // Backup while still staged archives the verified staged pair under canonical paths and readBackupEntry serves it.
  const manifest = backupManifest(env.directory, '2042-05-05T12:00:00.000Z');
  const backedPdf = manifest.entries.find((item) => item.path === canonical.pdf);
  const backedMeta = manifest.entries.find((item) => item.path === canonical.metadata);
  assert.ok(backedPdf && backedMeta, 'backup includes pending staged proposal under canonical paths');
  assert.equal(backedPdf.sha256, sha256);
  const range = readBackupEntry(env.directory, canonical.pdf, sha256, 0, stagedPdfBytes.length);
  assert.deepEqual(Buffer.from(range.bytesBase64, 'base64'), stagedPdfBytes);

  // Clone directory to test BOTH startup recovery AND next-read recovery independently!
  const startupDir = mkdtempSync(join(tmpdir(), 'projects-proposal-startup-'));
  t.after(() => rmSync(startupDir, { recursive: true, force: true }));
  const copyTree = (src: string, dst: string) => {
    mkdirSync(dst, { recursive: true });
    for (const item of readdirSync(src, { withFileTypes: true })) {
      const from = join(src, item.name);
      const to = join(dst, item.name);
      if (item.isDirectory()) copyTree(from, to);
      else writeFileSync(to, readFileSync(from));
    }
  };
  copyTree(env.directory, startupDir);

  // Unblock canonical promotion.
  blockCanonicalPublish = false;

  // Path A: Startup catchUpProposalPapers promotes staged bytes cleanly.
  const startupStore = createJobStore(startupDir);
  const failures: unknown[] = [];
  catchUpProposalPapers(drawsStoreFor(startupStore), (_jobId, _rev, err) => failures.push(err));
  assert.deepEqual(failures, []);
  assert.equal(existsSync(join(startupDir, canonical.pdf)), true);
  const afterStartup = drawsStoreFor(startupStore).read(env.jobId)!;
  assert.equal((afterStartup.book as { acceptedPackets?: Array<{ proposalPaperStaged?: true }> }).acceptedPackets![0]!.proposalPaperStaged, undefined);
  const startupPaper = ok<KeptEstimatePaper>(runOperation(startupStore, 'paper.estimate', { jobId: env.jobId, preview: true }, actor));
  assert.equal(startupPaper.sha256, sha256);
  assert.equal(startupPaper.preview?.letterhead.name, sampleBusiness.name);
  assert.equal(startupPaper.preview?.model.date, 'Jun 10, 2041');

  // Path B: Next read (`paper.estimate`) promotes staged bytes cleanly on the original store.
  const readPaper = ok<KeptEstimatePaper>(env.call('paper.estimate', { jobId: env.jobId, preview: true }));
  assert.equal(readPaper.sha256, sha256);
  assert.equal(readPaper.preview?.letterhead.name, sampleBusiness.name);
  assert.equal(existsSync(join(env.directory, canonical.pdf)), true);
  assert.equal((drawsStoreFor(env.store).read(env.jobId)!.book as { acceptedPackets?: Array<{ proposalPaperStaged?: true }> }).acceptedPackets![0]!.proposalPaperStaged, undefined);

  // Damaged canonical PDF -> 500 paper_file_damaged and backup refusal, never rebuilt or overwritten.
  writeFileSync(join(env.directory, canonical.pdf), 'corrupted pdf bytes');
  const damagedPdf = env.call('paper.estimate', { jobId: env.jobId });
  assert.equal(damagedPdf.ok, false);
  assert.equal(damagedPdf.error.code, 'paper_file_damaged');
  assert.equal(httpStatus(damagedPdf), 500);
  assert.equal(readFileSync(join(env.directory, canonical.pdf), 'utf8'), 'corrupted pdf bytes');
  assert.throws(() => backupManifest(env.directory, '2042-05-05T12:00:00.000Z'), (err: unknown) =>
    err instanceof Error && 'code' in err && (err as { code: string }).code === 'backup_incomplete_invoice_paper');

  // Restore PDF, corrupt preview metadata -> 500 paper_file_damaged even without preview=true, and backup refusal.
  writeFileSync(join(env.directory, canonical.pdf), stagedPdfBytes);
  const metaPath = join(env.directory, canonical.metadata);
  const parsedMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as { preview: ProposalPaperDocument };
  parsedMeta.preview.model.projectName = 'Tampered Name';
  writeFileSync(metaPath, JSON.stringify(parsedMeta));
  const damagedMeta = env.call('paper.estimate', { jobId: env.jobId });
  assert.equal(damagedMeta.ok, false);
  assert.equal(damagedMeta.error.code, 'paper_file_damaged');
  assert.equal(httpStatus(damagedMeta), 500);
  assert.throws(() => backupManifest(env.directory, '2042-05-05T12:00:00.000Z'), (err: unknown) =>
    err instanceof Error && 'code' in err && (err as { code: string }).code === 'backup_incomplete_invoice_paper');
});

function acceptPendingStaged(t: TestContext, jobId: string) {
  const env = setupJob(t, jobId);
  const paperRoot = join(env.directory, 'paper');
  const realRename = fs.renameSync;
  const pause = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const target = String(to);
    if (target.startsWith(paperRoot) && !target.includes('.staging-')) {
      throw Object.assign(new Error('setup pause canonical promotion'), { code: 'EPERM', syscall: 'rename' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    ok(env.call('estimate.accept', { jobId: env.jobId, requestId: 'accept-pending', contingencyCents: 0 }));
  } finally {
    pause.mock.restore();
    syncBuiltinESMExports();
  }
  const record = drawsStoreFor(env.store).read(env.jobId)!;
  const entry = (record.book as {
    acceptedPackets?: Array<{
      estimateRevision: number;
      acceptedAt: string;
      packet: { digest: string };
      proposalPaper?: { sha256: string; previewSha256: string };
      proposalPaperStaged?: true;
      proposalLayout?: 1;
    }>;
  }).acceptedPackets![0]!;
  assert.ok(entry.proposalPaper);
  assert.equal(entry.proposalPaperStaged, true);
  return {
    env,
    entry,
    paperRoot,
    canonical: keptPaperPaths(entry.proposalPaper.sha256),
    staged: stagedProposalPaperPaths(entry.proposalPaper.sha256),
  };
}

test('held proposal stage promotion answers 503 paper_not_saved without paths, preserves cause and non-sharing/damage errors, and recovers after release', (t) => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES'] as const) {
    const { env, entry, canonical, staged } = acceptPendingStaged(t, `SYN-HELD-${code}`);
    const { sha256, previewSha256 } = entry.proposalPaper!;
    const canonicalDir = join(env.directory, 'paper', sha256);
    const stagedPdfBytes = readFileSync(join(env.directory, staged.pdf));
    const stagedMetaBytes = readFileSync(join(env.directory, staged.metadata));
    const drawsBefore = readFileSync(join(env.directory, 'draws.json'));
    const jobsBefore = readFileSync(join(env.directory, 'jobs.json'));

    let attempts = 0;
    const rawRenameError = Object.assign(
      new Error(`${code}: operation not permitted, rename '${join(env.directory, staged.directory)}' -> '${canonicalDir}'`),
      { code, syscall: 'rename' },
    );
    const realRename = fs.renameSync;
    const hold = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === canonicalDir) {
        attempts += 1;
        throw rawRenameError;
      }
      realRename(from, to);
    });
    syncBuiltinESMExports();

    // Direct promotion call preserves server-side cause on OperationFailure after all 5 bounded attempts.
    assert.throws(
      () => finishProposalPaper(drawsStoreFor(env.store), env.jobId, entry),
      (error: unknown) => {
        assert.ok(error instanceof OperationFailure);
        assert.equal(error.code, 'paper_not_saved');
        assert.equal((error as Error & { cause?: unknown }).cause, rawRenameError);
        assert.equal(error.details?.reason, code);
        assert.equal(error.details?.jobId, env.jobId);
        assert.equal(error.details?.revision, entry.estimateRevision);
        assert.equal(error.message.includes(env.directory), false);
        assert.equal(error.message.includes('.staging-proposal-'), false);
        return true;
      },
    );
    assert.equal(attempts, 5);

    // Normal paper.estimate read answers 503 paper_not_saved with a path-free retry message.
    const refused = env.call('paper.estimate', { jobId: env.jobId, preview: true });
    assert.equal(attempts, 10);
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'paper_not_saved');
    assert.equal(httpStatus(refused), 503);
    const serialized = JSON.stringify(refused);
    assert.equal(serialized.includes(env.directory), false);
    assert.equal(serialized.includes('.staging-proposal-'), false);

    // Acceptance, pending reference, staged files, and job journal are untouched while held.
    assert.deepEqual(readFileSync(join(env.directory, 'draws.json')), drawsBefore);
    assert.deepEqual(readFileSync(join(env.directory, 'jobs.json')), jobsBefore);
    assert.deepEqual(readFileSync(join(env.directory, staged.pdf)), stagedPdfBytes);
    assert.deepEqual(readFileSync(join(env.directory, staged.metadata)), stagedMetaBytes);
    assert.equal(existsSync(join(env.directory, canonical.pdf)), false);

    // Release hold and verify exact recovery on next read with no extra acceptance.
    hold.mock.restore();
    syncBuiltinESMExports();
    const recovered = ok<KeptEstimatePaper>(env.call('paper.estimate', { jobId: env.jobId, preview: true }));
    assert.equal(recovered.sha256, sha256);
    assert.deepEqual(Buffer.from(recovered.bytesBase64, 'base64'), stagedPdfBytes);
    assert.equal(previewDigest(recovered.preview!), previewSha256);
    assert.equal(existsSync(join(env.directory, canonical.pdf)), true);
    assert.equal(existsSync(join(env.directory, staged.directory)), false);
    const entriesAfter = (drawsStoreFor(env.store).read(env.jobId)!.book as {
      acceptedPackets?: Array<{ packet: { digest: string }; proposalPaperStaged?: true }>;
    }).acceptedPackets!;
    assert.equal(entriesAfter.length, 1);
    assert.equal(entriesAfter[0]!.packet.digest, entry.packet.digest);
    assert.equal(entriesAfter[0]!.proposalPaperStaged, undefined);
  }

  // Non-sharing rename error (EIO) gets 1 attempt and is NOT misclassified as paper_not_saved.
  {
    const { env, entry, canonical, staged } = acceptPendingStaged(t, 'SYN-HELD-EIO');
    const canonicalDir = join(env.directory, 'paper', entry.proposalPaper!.sha256);
    const drawsBefore = readFileSync(join(env.directory, 'draws.json'));
    const eio = Object.assign(new Error('synthetic EIO renaming proposal stage'), { code: 'EIO', syscall: 'rename' });
    let attempts = 0;
    const realRename = fs.renameSync;
    const fail = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === canonicalDir) {
        attempts += 1;
        throw eio;
      }
      realRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => env.call('paper.estimate', { jobId: env.jobId }), (error) => error === eio);
      assert.equal(attempts, 1);
      assert.deepEqual(readFileSync(join(env.directory, 'draws.json')), drawsBefore);
      assert.equal(existsSync(join(env.directory, canonical.pdf)), false);
      assert.equal(existsSync(join(env.directory, staged.pdf)), true);
    } finally {
      fail.mock.restore();
      syncBuiltinESMExports();
    }
  }

  // Damaged staged bytes still return 500 paper_file_damaged rather than 503 paper_not_saved.
  {
    const { env, staged } = acceptPendingStaged(t, 'SYN-STAGED-DAMAGED');
    writeFileSync(join(env.directory, staged.pdf), 'corrupted staged pdf');
    const damaged = env.call('paper.estimate', { jobId: env.jobId });
    assert.equal(damaged.ok, false);
    assert.equal(damaged.error.code, 'paper_file_damaged');
    assert.equal(httpStatus(damaged), 500);
  }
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
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const exited = once(child, 'exit');
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 15_000;
  while (!existsSync(locked)) {
    if (Date.now() > deadline || child.exitCode !== null) {
      throw new Error('the native FileShare.Read helper did not acquire the handle');
    }
    Atomics.wait(sleeper, 0, 0, 10);
  }
  return {
    release: () => writeFileSync(release, ''),
    exited,
  };
}

test('native Windows: real FileShare.Read on staged proposal PDF answers 503 paper_not_saved over HTTP without paths and recovers after release', {
  timeout: 60_000,
  skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const { env, entry, canonical, staged } = acceptPendingStaged(t, 'SYN-WIN-HELD');
  const { sha256, previewSha256 } = entry.proposalPaper!;
  const stagedPdfPath = join(env.directory, staged.pdf);
  const stagedPdfBytes = readFileSync(stagedPdfPath);
  const stagedMetaBytes = readFileSync(join(env.directory, staged.metadata));
  const drawsBefore = readFileSync(join(env.directory, 'draws.json'));
  const jobsBefore = readFileSync(join(env.directory, 'jobs.json'));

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
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = `http://127.0.0.1:${addr.port}/api/operations/paper.estimate`;
  // Plain node:http with no pooled agent: fetch's pooled socket can trip a libuv assertion under --test-force-exit on Windows.
  const post = (body: Record<string, unknown>) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sent = httpRequest(url, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (answer) => {
      let text = '';
      answer.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => resolve({ status: answer.statusCode ?? 0, text }));
      answer.on('error', reject);
    });
    sent.on('error', reject);
    sent.end(JSON.stringify(body));
  });

  const signals = mkdtempSync(join(tmpdir(), 'projects-proposal-win-lock-'));
  let reader: ReturnType<typeof holdFileShareRead> | undefined;
  let released = false;
  try {
    reader = holdFileShareRead(stagedPdfPath, signals);

    // Real HTTP read while FileShare.Read holds file.pdf in paper/.staging-proposal-<sha>.
    const heldResp = await post({ actor, input: { jobId: env.jobId, preview: true } });
    const heldText = heldResp.text;
    const heldBody = JSON.parse(heldText) as OperationAnswer;
    assert.equal(heldResp.status, 503);
    assert.equal(heldBody.ok, false);
    assert.equal(heldBody.error.code, 'paper_not_saved');
    assert.equal(heldText.includes(env.directory), false);
    assert.equal(heldText.includes('.staging-proposal-'), false);

    // Acceptance, pending reference, staged bytes/preview, and journal are preserved while held.
    assert.deepEqual(readFileSync(join(env.directory, 'draws.json')), drawsBefore);
    assert.deepEqual(readFileSync(join(env.directory, 'jobs.json')), jobsBefore);
    assert.deepEqual(readFileSync(stagedPdfPath), stagedPdfBytes);
    assert.deepEqual(readFileSync(join(env.directory, staged.metadata)), stagedMetaBytes);
    assert.equal(existsSync(join(env.directory, canonical.pdf)), false);

    // Release reader and verify exact recovery over HTTP with no extra acceptance.
    reader.release();
    released = true;
    const [exitCode] = await reader.exited;
    assert.equal(exitCode, 0);

    const okResp = await post({ actor, input: { jobId: env.jobId, preview: true } });
    assert.equal(okResp.status, 200);
    const okBody = JSON.parse(okResp.text) as OperationAnswer;
    const recovered = ok<KeptEstimatePaper>(okBody);
    assert.equal(recovered.sha256, sha256);
    assert.deepEqual(Buffer.from(recovered.bytesBase64, 'base64'), stagedPdfBytes);
    assert.equal(previewDigest(recovered.preview!), previewSha256);
    assert.equal(existsSync(join(env.directory, canonical.pdf)), true);
    assert.equal(existsSync(join(env.directory, staged.directory)), false);
    const entriesAfter = (drawsStoreFor(env.store).read(env.jobId)!.book as {
      acceptedPackets?: Array<{ packet: { digest: string }; proposalPaperStaged?: true }>;
    }).acceptedPackets!;
    assert.equal(entriesAfter.length, 1);
    assert.equal(entriesAfter[0]!.packet.digest, entry.packet.digest);
    assert.equal(entriesAfter[0]!.proposalPaperStaged, undefined);
    assert.deepEqual(readFileSync(join(env.directory, 'jobs.json')), jobsBefore);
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
