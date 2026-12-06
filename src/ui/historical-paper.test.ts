import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { syntheticContractBusiness, syntheticContractWording } from '../../checks/contract-paper-fixture.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../../checks/approved-form-fixture.ts';
import { drawsStoreFor } from '../../server/draws-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import { keptPaperPaths, stagedProposalPaperPaths } from '../../server/paper-store.ts';
import type { EstimateLockStatus } from '../draws/http-transport.ts';
import { acceptedPaperHref, routeFromHash } from '../shell/routes.ts';
import {
  acceptanceChoices, acceptanceLabel, earlierAcceptances, findAcceptance, historicalFileName, historicalMessage,
  isCurrentAcceptance, readHistoricalPaper,
} from './historical-paper.ts';

useSyntheticNoticeForm({ before, after });

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const unlockedNote = 'Synthetic wording change';

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message}`);
  return answer.result as T;
}

function storageSnapshot(directory: string) {
  const files: Record<string, string> = {};
  const walk = (folder: string) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else files[relative(directory, path).replaceAll('\\', '/')] = `${sha(readFileSync(path))}:${statSync(path).mtimeMs}`;
    }
  };
  walk(directory);
  return files;
}

function wordingPack(terms: string) {
  return {
    schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
    papers: {
      'contract.terms': { body: terms },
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
}

type Acceptance = { digest: string; revision: number; proposalSha: string; contractSha: string | null };

/** Disposable synthetic store: two acceptances of one revision (both kept), then a later revision accepted but not kept. */
function fixture(hooks: { beforeLastAccept?: () => void; afterLastAccept?: () => void } = {}) {
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const directory = mkdtempSync(join(tmpdir(), 'projects-historical-papers-'));
  const store = createJobStore(directory);
  const run = <T = unknown>(name: string, input: Record<string, unknown> = {}) =>
    ok<T>(runOperation(store, name, input, { kind: 'person' }, undefined, () => '2041-06-10'));
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const name = String(url).match(/\/api\/operations\/(.+)$/)![1]!;
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: Record<string, unknown> };
    calls.push({ name, input: body.input ?? {} });
    const answer = runOperation(store, name, body.input ?? {}, { kind: 'person' }, undefined, () => '2041-06-10');
    return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 409 });
  }) as typeof fetch;

  const settings = run<{ revision: number }>('billing.get_settings');
  const secondBusiness = {
    name: syntheticContractBusiness.name, address: syntheticContractBusiness.address, phone: syntheticContractBusiness.phone,
    email: syntheticContractBusiness.email, website: syntheticContractBusiness.website, signerName: syntheticContractBusiness.signerName,
    signerTitle: syntheticContractBusiness.signerTitle, contractorRegistrationNumber: syntheticContractBusiness.contractorRegistrationNumber,
    contractorRegistrationExpirationDate: syntheticContractBusiness.contractorRegistrationExpirationDate,
    contractorBondOrDepositCents: syntheticContractBusiness.contractorBondOrDepositCents,
  };
  run('billing.update_settings', { baseRevision: settings.revision, requestId: 'biz', business: secondBusiness });
  run('documents.load_wording', { baseRevision: run<{ revision: number }>('documents.wording_status').revision, requestId: 'w1', pack: wordingPack('Synthetic terms one.') });
  loadSyntheticNoticeForm(run);

  const jobId = 'SYN-HIST';
  run('job.create', { jobId, customerName: 'Synthetic Historical Customer', siteLabel: '9 Synthetic Row' });
  let rev = run<{ revision: number }>('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }).revision;
  rev = run<{ revision: number }>('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 850 }).revision;
  const rows = run<{ rows: Array<{ kind: string; lineId?: string }> }>('estimate.read', { jobId }).rows.filter((row) => row.kind === 'line' && row.lineId);
  for (const [index, row] of rows.entries()) {
    rev = run<{ revision: number }>('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q${index}`, lineId: row.lineId, quantity: 1 }).revision;
  }
  const accepted: Acceptance[] = [];
  const keep = (name: string, estimateRevision: number) => {
    const book = run<{ revision: number }>('estimate.accept', { jobId, estimateRevision, requestId: `accept-${name}` });
    const digest = run<{ packet: { digest: string } }>('estimate.lock_status', { jobId }).packet.digest;
    return { book, digest };
  };
  const first = keep('a', rev);
  const keptA = run<{ data: { paper: { sha256: string } } }>('contract.keep_paper', {
    jobId, baseRevision: first.book.revision, requestId: 'keep-a', estimateRevision: rev, packetDigest: first.digest, projectName: 'Synthetic Original',
  });
  run('estimate.unlock', { jobId, baseRevision: run<{ drawRevision: number }>('estimate.lock_status', { jobId }).drawRevision, requestId: 'unlock-a', reason: unlockedNote });
  run('billing.update_settings', { baseRevision: run<{ revision: number }>('billing.get_settings').revision, requestId: 'biz-2', business: {
    ...secondBusiness, name: 'Second Synthetic Builders LLC',
  } });
  run('documents.load_wording', { baseRevision: run<{ revision: number }>('documents.wording_status').revision, requestId: 'w2', pack: wordingPack('Synthetic terms two.') });
  loadSyntheticNoticeForm(run);
  const second = keep('b', rev);
  const keptB = run<{ data: { paper: { sha256: string } } }>('contract.keep_paper', {
    jobId, baseRevision: second.book.revision, requestId: 'keep-b', estimateRevision: rev, packetDigest: second.digest, projectName: 'Synthetic Second',
  });
  const proposals = drawsStoreFor(store).read(jobId)!.book.acceptedPackets!.map((entry) => entry.proposalPaper!.sha256);
  accepted.push({ digest: first.digest, revision: rev, proposalSha: proposals[0]!, contractSha: keptA.data.paper.sha256 });
  accepted.push({ digest: second.digest, revision: rev, proposalSha: proposals[1]!, contractSha: keptB.data.paper.sha256 });

  // A later revision, accepted and not kept: the current acceptance.
  run('estimate.unlock', { jobId, baseRevision: run<{ drawRevision: number }>('estimate.lock_status', { jobId }).drawRevision, requestId: 'unlock-b', reason: unlockedNote });
  const laterRev = run<{ revision: number }>('estimate.set_quantity', { jobId, baseRevision: rev, requestId: 'q-later', lineId: rows[0]!.lineId, quantity: 2 }).revision;
  hooks.beforeLastAccept?.();
  const third = keep('c', laterRev);
  hooks.afterLastAccept?.();
  accepted.push({ digest: third.digest, revision: laterRev, proposalSha: drawsStoreFor(store).read(jobId)!.book.acceptedPackets!.at(-1)!.proposalPaper!.sha256, contractSha: null });
  return { directory, store, run, fetcher, jobId, accepted, calls };
}

test('the Preview address names an earlier acceptance by revision and exact digest, and only the plain address is the normal Preview', () => {
  const digest = 'a'.repeat(64);
  const href = acceptedPaperHref('SYN HIST', { revision: 5, packetDigest: digest });
  assert.equal(href, `#/job/SYN%20HIST/preview/accepted/5/${digest}`);
  assert.deepEqual(routeFromHash(href), { name: 'preview', jobId: 'SYN HIST', accepted: { revision: 5, packetDigest: digest } });
  assert.deepEqual(routeFromHash('#/job/J/preview'), { name: 'preview', jobId: 'J' });
  // Only the plain Preview address is the ordinary Preview. A link with any further segment that is not an exact selector
  // (partial, malformed, a mistyped or percent-encoded marker, another word) is its own unavailable state, never the
  // ordinary Preview whose Download PDF would hand over the current paper as if it were the one asked for.
  for (const bad of [
    '#/job/J/preview/accepted', '#/job/J/preview/accepted/5', `#/job/J/preview/accepted/0/${digest}`, `#/job/J/preview/accepted/05/${digest}`,
    `#/job/J/preview/accepted/x/${digest}`, '#/job/J/preview/accepted/5/abc', `#/job/J/preview/accepted/5/${digest.toUpperCase()}`,
    `#/job/J/preview/accepted/5/${digest}/extra`, `#/job/J/preview/%61ccepted/5/${digest}`, `#/job/J/preview/Accepted/5/${digest}`,
    `#/job/J/preview/acepted/5/${digest}`, `#/job/J/preview/other/5/${digest}`, '#/job/J/preview/anything', `#/job/J/preview/accepted%2F5/${digest}`,
  ]) assert.deepEqual(routeFromHash(bad), { name: 'preview', jobId: 'J', unavailableAccepted: true }, bad);
  assert.deepEqual(routeFromHash('#/job/J/preview/'), { name: 'preview', jobId: 'J' }, 'a trailing slash is still the plain Preview');
});

test('two acceptances of one revision list, label and select distinctly; the newest stays the default', async (t) => {
  const { directory, run, jobId, accepted } = fixture();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const [first, second, third] = accepted as [Acceptance, Acceptance, Acceptance];
  assert.equal(first.revision, second.revision);
  assert.notEqual(first.digest, second.digest);
  assert.notEqual(first.proposalSha, second.proposalSha);
  assert.notEqual(first.contractSha, second.contractSha);

  const lock = run<EstimateLockStatus>('estimate.lock_status', { jobId });
  assert.deepEqual(lock.acceptances?.map((entry) => [entry.estimateRevision, entry.packetDigest]), accepted.map((entry) => [entry.revision, entry.digest]));
  assert.equal(isCurrentAcceptance(lock, { revision: third.revision, packetDigest: third.digest }), true);
  assert.equal(isCurrentAcceptance(lock, { revision: second.revision, packetDigest: second.digest }), false);
  assert.deepEqual(earlierAcceptances(lock).map((entry) => entry.packetDigest), [second.digest, first.digest], 'newest earlier first, current excluded');
  assert.equal(findAcceptance(lock, { revision: first.revision, packetDigest: 'f'.repeat(64) }), null);

  const choices = acceptanceChoices(lock, null);
  assert.deepEqual(choices.map((choice) => choice.value), ['', `${second.revision}:${second.digest}`, `${first.revision}:${first.digest}`]);
  assert.equal(choices[0]!.label, `Current · revision ${third.revision}`);
  assert.notEqual(choices[1]!.label, choices[2]!.label, 'same-revision acceptances read differently');
  assert.ok(choices[1]!.label.includes(`Revision ${second.revision}`) && choices[1]!.label.includes(second.digest.slice(0, 8)));
  assert.ok(acceptanceLabel(lock.acceptances![0]!).includes(first.digest.slice(0, 8)));
  assert.deepEqual(acceptanceChoices({ ...lock, acceptances: [lock.acceptances!.at(-1)!] }, null), [], 'nothing to choose with no earlier acceptance');
  assert.equal(acceptanceChoices(lock, { revision: third.revision, packetDigest: third.digest }).at(-1)!.label, `Current · revision ${third.revision} · packet ${third.digest.slice(0, 8)}`);
  const absent = acceptanceChoices(lock, { revision: 9, packetDigest: 'e'.repeat(64) }).at(-1)!;
  assert.equal(absent.label, `Revision 9 · ${'e'.repeat(8)}`);

});

test('each earlier acceptance returns its own kept proposal and contract bytes, unchanged by later acceptances and settings', async (t) => {
  const { directory, store, fetcher, jobId, accepted } = fixture();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const before = storageSnapshot(directory);
  const business = JSON.stringify(drawsStoreFor(store).read(jobId));

  for (const entry of accepted.slice(0, 2)) {
    const selection = { revision: entry.revision, packetDigest: entry.digest };
    const proposal = await readHistoricalPaper(jobId, 'proposal', selection, fetcher);
    assert.equal(proposal.kind, 'ready');
    if (proposal.kind !== 'ready') continue;
    assert.equal(proposal.file.sha256, entry.proposalSha);
    assert.deepEqual(Buffer.from(proposal.file.bytesBase64, 'base64'), readFileSync(join(directory, keptPaperPaths(entry.proposalSha).pdf)));
    const contract = await readHistoricalPaper(jobId, 'contract', selection, fetcher);
    assert.equal(contract.kind, 'ready');
    if (contract.kind !== 'ready') continue;
    assert.equal(contract.file.sha256, entry.contractSha);
    assert.deepEqual(Buffer.from(contract.file.bytesBase64, 'base64'), readFileSync(join(directory, keptPaperPaths(entry.contractSha!).pdf)));
  }
  assert.deepEqual(storageSnapshot(directory), before, 'reading kept papers writes nothing, not even a modified time');
  assert.equal(JSON.stringify(drawsStoreFor(store).read(jobId)), business);
});

test('an acceptance without a kept paper, a damaged paper and an unknown digest are shown as unavailable, never as another paper', async (t) => {
  const { directory, store, fetcher, jobId, accepted, calls } = fixture();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const [first, , third] = accepted as [Acceptance, Acceptance, Acceptance];

  // The current acceptance was never kept as a contract. Here that is "not kept", not the draft preview the host can render for it.
  const before = calls.length;
  const unkept = await readHistoricalPaper(jobId, 'contract', { revision: third.revision, packetDigest: third.digest }, fetcher);
  assert.deepEqual(unkept, { kind: 'not_kept', message: historicalMessage.not_kept('contract') });
  // Kept-only: the one request for an unkept contract names no preview, which the host refuses before it composes or renders
  // a draft, so a history selection never reaches the live draft renderer.
  assert.deepEqual(calls.slice(before).map((call) => [call.name, call.input.preview]), [['paper.contract', undefined]]);
  assert.equal(calls.slice(before)[0]!.input.packetDigest, third.digest);
  const refused = runOperation(store, 'paper.contract', { jobId, revision: third.revision, packetDigest: third.digest }, { kind: 'person' }, undefined, () => '2041-06-10');
  assert.equal(refused.ok, false);
  assert.equal(refused.ok ? '' : refused.error.code, 'paper_not_kept');
  // A kept contract is asked for twice, the file first and then its kept layout, and both are the kept paper.
  const keptBefore = calls.length;
  assert.equal((await readHistoricalPaper(jobId, 'contract', { revision: first.revision, packetDigest: first.digest }, fetcher)).kind, 'ready');
  assert.deepEqual(calls.slice(keptBefore).map((call) => call.input.preview), [undefined, true]);

  const unknown = await readHistoricalPaper(jobId, 'proposal', { revision: first.revision, packetDigest: 'd'.repeat(64) }, fetcher);
  assert.deepEqual(unknown, { kind: 'not_kept', message: historicalMessage.not_kept('proposal') });
  const wrongRevision = await readHistoricalPaper(jobId, 'contract', { revision: third.revision, packetDigest: first.digest }, fetcher);
  assert.equal(wrongRevision.kind, 'not_kept', 'a digest of another revision never falls back to the named revision');

  // Damage the kept original contract on disk.
  const path = join(directory, keptPaperPaths(first.contractSha!).pdf);
  const bytes = readFileSync(path);
  writeFileSync(path, Buffer.concat([bytes, Buffer.from('x')]));
  const damaged = await readHistoricalPaper(jobId, 'contract', { revision: first.revision, packetDigest: first.digest }, fetcher);
  assert.deepEqual(damaged, { kind: 'unverified', message: historicalMessage.unverified('contract') });
  // The other acceptance and the proposal of the damaged one are still their own papers.
  assert.equal((await readHistoricalPaper(jobId, 'proposal', { revision: first.revision, packetDigest: first.digest }, fetcher)).kind, 'ready');

  const unreachable = await readHistoricalPaper(jobId, 'proposal', { revision: first.revision, packetDigest: first.digest },
    (async () => { throw new Error('down'); }) as typeof fetch);
  assert.deepEqual(unreachable, { kind: 'unavailable', message: historicalMessage.unavailable() });
});

test('a response that is not the selected acceptance, or whose bytes do not match their hash, is not shown', async (t) => {
  const { directory, fetcher, jobId, accepted } = fixture();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const [first, second] = accepted as [Acceptance, Acceptance];
  const tamper = (change: (result: Record<string, unknown>) => void) => (async (url: string | URL | Request, init?: RequestInit) => {
    const response = await fetcher(url, init);
    const answer = await response.json() as { ok: boolean; result: Record<string, unknown> };
    if (answer.ok) change(answer.result);
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as typeof fetch;
  const selection = { revision: first.revision, packetDigest: first.digest };
  const expectUnverified = async (kind: 'proposal' | 'contract', change: (result: Record<string, unknown>) => void) =>
    assert.equal((await readHistoricalPaper(jobId, kind, selection, tamper(change))).kind, 'unverified');
  await expectUnverified('proposal', (result) => { result.packetDigest = second.digest; });
  await expectUnverified('proposal', (result) => { result.revision = 99; });
  await expectUnverified('proposal', (result) => { result.bytesBase64 = Buffer.from('not the paper').toString('base64'); });
  await expectUnverified('contract', (result) => { result.packetDigest = second.digest; });
  await expectUnverified('contract', (result) => { result.sha256 = second.contractSha; });
  assert.equal((await readHistoricalPaper(jobId, 'contract', selection, tamper((result) => { result.kept = false; }))).kind, 'not_kept');
});

test('a historical download is named for its acceptance and its bytes are unchanged', () => {
  const selection = { revision: 5, packetDigest: 'a8c97aa9'.padEnd(64, '0') };
  assert.equal(historicalFileName('proposal-SYN-HIST.pdf', selection), 'proposal-SYN-HIST-revision-5-a8c97aa9.pdf');
  assert.equal(historicalFileName('contract', selection), 'contract-revision-5-a8c97aa9');
});

test('reading an exact acceptance never promotes a staged proposal or rewrites its Draws flag, and the ordinary read still recovers it', async (t) => {
  // Keep the canonical promotion of the last acceptance's proposal from landing, as an interrupted publication would.
  let block = false;
  const realRename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const target = String(to);
    if (block && target.includes('projects-historical-papers-') && /[\\/]paper[\\/]/.test(target) && !target.includes('.staging-')) {
      throw Object.assign(new Error('synthetic EPERM on canonical promotion'), { code: 'EPERM', syscall: 'rename' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  const { directory, store, run, fetcher, jobId, accepted } = fixture({
    beforeLastAccept: () => { block = true; },
    afterLastAccept: () => { block = false; },
  });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const third = accepted[2]!;
  const stagedFlag = () => (drawsStoreFor(store).read(jobId)!.book as { acceptedPackets?: Array<{ proposalPaperStaged?: true }> })
    .acceptedPackets!.at(-1)!.proposalPaperStaged;
  const canonical = join(directory, keptPaperPaths(third.proposalSha).pdf);
  const staged = join(directory, stagedProposalPaperPaths(third.proposalSha).pdf);
  assert.equal(stagedFlag(), true, 'the last acceptance is waiting for its publication');
  assert.equal(existsSync(canonical), false);
  assert.equal(existsSync(staged), true);

  const before = storageSnapshot(directory);
  const draws = readFileSync(join(directory, 'draws.json'));
  const read = await readHistoricalPaper(jobId, 'proposal', { revision: third.revision, packetDigest: third.digest }, fetcher);
  assert.equal(read.kind, 'ready', 'the verified stage is shown');
  if (read.kind === 'ready') assert.deepEqual(Buffer.from(read.file.bytesBase64, 'base64'), readFileSync(staged));
  assert.equal(stagedFlag(), true, 'the flag is left as it was');
  assert.equal(existsSync(canonical), false, 'nothing was promoted');
  assert.deepEqual(readFileSync(join(directory, 'draws.json')), draws);
  assert.deepEqual(storageSnapshot(directory), before, 'a history read of a staged proposal writes nothing');

  // The flag belongs to an exact read and means nothing without a digest.
  const loose = runOperation(store, 'paper.estimate', { jobId, readOnly: true }, { kind: 'person' }, undefined, () => '2041-06-10');
  assert.equal(loose.ok, false);
  assert.equal(stagedFlag(), true);
  // The ordinary read keeps its recovery: it publishes the stage and clears the flag.
  run('paper.estimate', { jobId, preview: true });
  assert.equal(stagedFlag(), undefined);
  assert.equal(existsSync(canonical), true);
});
