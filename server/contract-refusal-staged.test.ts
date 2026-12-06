import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after as noticeFormAfter, before as noticeFormBefore, type TestContext } from 'node:test';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore } from './job-store.ts';
import { runOperation, type OperationAnswer } from './operations.ts';
import { keptPaperPaths, stagedProposalPaperPaths } from './paper-store.ts';

useSyntheticNoticeForm({ before: noticeFormBefore, after: noticeFormAfter });

// The plain contract export refusal names known missing setup even while an accepted proposal's PDF is still staged
// (a committed acceptance whose publication was interrupted): it reads the staged PDF as it is and never publishes the
// stage, clears its flag or touches the Draws record.

const actor = { kind: 'agent', label: 'Synthetic staged refusal test' } as const;
const defectIssue = 'Construction defect notice (RCW 64.50.050) is not loaded in Settings > Documents.';

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message}`);
  return answer.result as T;
}

/** The busy-publication fixture of server/proposal-flag-busy.test.ts: accepted, verified form, no defect notice, stage unpublished. */
function acceptPendingStaged(t: TestContext, jobId: string) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-contract-staged-'));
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
  ok(call('job.create', { jobId, customerName: 'Synthetic Staged Customer', siteLabel: '100 Cedar Lane' }));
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
  try {
    ok(call('estimate.accept', { jobId, requestId: 'accept-pending', contingencyCents: 0 }));
  } finally {
    pause.mock.restore();
    syncBuiltinESMExports();
  }
  const flagged = () => (drawsStoreFor(store).read(jobId)!.book as { acceptedPackets?: Array<{ proposalPaper?: { sha256: string }; proposalPaperStaged?: true }> }).acceptedPackets![0]!;
  assert.equal(flagged().proposalPaperStaged, true);
  const sha256 = flagged().proposalPaper!.sha256;
  return {
    directory, call, jobId, sha256,
    drawsPath: join(directory, 'draws.json'),
    canonicalDir: join(directory, 'paper', sha256),
    canonicalPdf: join(directory, keptPaperPaths(sha256).pdf),
    stagedDir: join(directory, stagedProposalPaperPaths(sha256).directory),
    stagedPdf: join(directory, stagedProposalPaperPaths(sha256).pdf),
    flagged: () => flagged().proposalPaperStaged === true,
    paperNames: () => readdirSync(paperRoot).sort(),
  };
}

test('the plain contract refusal names the missing defect notice while the accepted proposal is still staged, and publishes nothing', (t) => {
  const s = acceptPendingStaged(t, 'SYN-STAGED-REFUSAL');
  const draws = readFileSync(s.drawsPath);
  const staged = readFileSync(s.stagedPdf);
  const names = s.paperNames();

  const answer = s.call('paper.contract', { jobId: s.jobId });
  assert.equal(answer.ok, false, JSON.stringify(answer));
  if (answer.ok) return;
  assert.equal(answer.error.code, 'paper_not_kept');
  assert.deepEqual((answer.error.details as { missing: string[] }).missing, [
    defectIssue,
    'Contractor registration number is missing in Settings.',
    'Registration expiration date is missing in Settings.',
    'Bond or deposit amount is missing in Settings.',
  ], 'the form is loaded; the wording and the Settings fields the sample business lacks are named');
  assert.match(answer.error.message, /Setup is missing: Construction defect notice/);

  assert.equal(existsSync(s.canonicalDir), false, 'the stage was not published');
  assert.equal(existsSync(s.stagedDir), true, 'the stage is still there');
  assert.deepEqual(readFileSync(s.stagedPdf), staged);
  assert.deepEqual(s.paperNames(), names, 'no paper folder appeared or moved');
  assert.deepEqual(readFileSync(s.drawsPath), draws, 'the Draws record is byte-identical');
  assert.equal(s.flagged(), true, 'the stage flag is untouched');
});
