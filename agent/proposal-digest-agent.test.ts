import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../server/operations.ts';
import { keptPaperPaths } from '../server/paper-store.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import type { ProposalPaperDocument } from '../src/documents/proposal-paper.ts';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const actor = { kind: 'agent', label: 'Synthetic proposal digest test' } as const;

type KeptProposal = PaperFile & {
  preview?: ProposalPaperDocument;
  revision?: number;
  packetDigest?: string;
  accepted?: boolean;
  currentAcceptance?: boolean;
};

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as T;
}

/** Every stored file's SHA-256, so a read can be shown to leave PDFs, draws.json and revision histories untouched. */
function storageSnapshot(directory: string) {
  const files: Record<string, string> = {};
  const walk = (folder: string) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else files[relative(directory, path).replaceAll('\\', '/')] = sha(readFileSync(path));
    }
  };
  walk(directory);
  return files;
}

test('paper.estimate packetDigest returns each same-revision acceptance\'s exact kept proposal over HTTP, CLI and MCP without writing or rendering', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-proposal-digest-'));
  const store = createJobStore(directory);
  let clock = '2041-06-10T15:00:00.000Z';
  let today = '2041-06-10';
  const call = (name: string, input: Record<string, unknown> = {}) => runOperation(store, name, input, actor, () => clock, () => today);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const client = new Client({ name: 'proposal-digest-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));

  // Synthetic job with one Estimate revision accepted twice with distinct packets (a Settings change between them).
  const jobId = 'SYN-DIGEST';
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'biz-1', business: sampleBusiness }));
  ok(call('documents.load_wording', {
    baseRevision: 1, requestId: 'terms-1',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic pack', sample: false, papers: { 'contract.terms': { body: 'Synthetic terms.' } } },
  }));
  ok(call('job.create', { jobId, customerName: 'Synthetic Digest Customer', siteLabel: '7 Synthetic Way' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 840 })).revision;
  const est = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [i, row] of est.rows.filter((r) => r.kind === 'line' && r.lineId).entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `qty-${i}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  const estimateRevision = rev;
  const acceptedA = ok<{ revision: number }>(call('estimate.accept', { jobId, requestId: 'accept-a', contingencyCents: 0 }));
  const digestA = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;
  ok(call('estimate.unlock', { jobId, baseRevision: acceptedA.revision, requestId: 'unlock', reason: 'Synthetic letterhead change' }));
  ok(call('billing.update_settings', { baseRevision: 2, requestId: 'biz-2', business: { ...sampleBusiness, name: 'Second Synthetic Builders LLC' } }));
  clock = '2041-06-20T15:00:00.000Z';
  today = '2041-06-20';
  ok(call('estimate.accept', { jobId, requestId: 'accept-b', contingencyCents: 0 }));
  const lockB = ok<{ acceptedRevision: number; packet: { digest: string } }>(call('estimate.lock_status', { jobId }));
  const digestB = lockB.packet.digest;
  assert.equal(lockB.acceptedRevision, estimateRevision, 'both acceptances are of one Estimate revision');
  assert.notEqual(digestA, digestB);

  // The original kept files on disk, read straight from storage.
  const entries = drawsStoreFor(store).read(jobId)!.book.acceptedPackets!;
  assert.deepEqual(entries.map((entry) => [entry.estimateRevision, entry.packet.digest]), [[estimateRevision, digestA], [estimateRevision, digestB]]);
  const original = new Map(entries.map((entry) => {
    const bytes = readFileSync(join(directory, keptPaperPaths(entry.proposalPaper!.sha256).pdf));
    assert.equal(sha(bytes), entry.proposalPaper!.sha256);
    return [entry.packet.digest, { bytes, sha256: entry.proposalPaper!.sha256 }] as const;
  }));
  const shaA = original.get(digestA)!.sha256;
  const shaB = original.get(digestB)!.sha256;
  assert.notEqual(shaA, shaB, 'each acceptance kept its own PDF');

  // Old clients: the request shapes in use before packetDigest keep returning the latest acceptance.
  const defaultRead = ok<KeptProposal>(call('paper.estimate', { jobId }));
  const revisionRead = ok<KeptProposal>(call('paper.estimate', { jobId, revision: estimateRevision, preview: true }));
  assert.equal(defaultRead.sha256, shaB);
  assert.equal(revisionRead.sha256, shaB);
  assert.equal(Object.hasOwn(revisionRead, 'packetDigest'), false, 'old response shape is unchanged');

  const before = storageSnapshot(directory);
  const engine = createRequire(import.meta.url)('jspdf') as { jsPDF: unknown };
  const realJsPdf = engine.jsPDF as new (...args: unknown[]) => unknown;
  let renders = 0;
  engine.jsPDF = function countingJsPdf(...args: unknown[]) { renders += 1; return new realJsPdf(...args); };
  const writes: string[] = [];
  const mocks = (['writeFileSync', 'renameSync', 'rmSync', 'mkdirSync', 'copyFileSync', 'unlinkSync'] as const).map((name) => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    return t.mock.method(fs, name, (...args: unknown[]) => {
      if (String(args[0]).startsWith(directory)) writes.push(`${name} ${String(args[0])}`);
      return real(...args);
    });
  });
  syncBuiltinESMExports();
  t.after(() => { engine.jsPDF = realJsPdf; for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); });

  const cliArgs = ['--experimental-strip-types', 'agent/projects.ts', 'paper.estimate', '--api', api, '--jobId', jobId];
  for (const [digest, expected] of original) {
    // In-process catalog with preview metadata.
    const direct = ok<KeptProposal>(call('paper.estimate', { jobId, packetDigest: digest, preview: true }));
    assert.equal(direct.sha256, expected.sha256);
    assert.equal(Buffer.compare(Buffer.from(direct.bytesBase64, 'base64'), expected.bytes), 0);
    assert.equal(direct.packetDigest, digest);
    assert.equal(direct.revision, estimateRevision);
    assert.equal(direct.accepted, true);
    assert.equal(direct.currentAcceptance, digest === digestB);
    assert.equal(direct.preview?.letterhead.name, digest === digestA ? sampleBusiness.name : 'Second Synthetic Builders LLC');

    // HTTP, with and without the matching revision.
    for (const input of [{ jobId, packetDigest: digest }, { jobId, revision: estimateRevision, packetDigest: digest }]) {
      const response = await fetch(`${api}/api/operations/paper.estimate`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input, actor }),
      });
      assert.equal(response.status, 200);
      const file = ok<PaperFile>(await response.json() as OperationAnswer);
      assert.equal(Object.hasOwn(file, 'preview'), false);
      assert.equal(file.sha256, expected.sha256);
      assert.equal(Buffer.compare(Buffer.from(file.bytesBase64, 'base64'), expected.bytes), 0);
    }

    // CLI --out writes the exact bytes outside the data directory.
    const outPath = join(tmpdir(), `proposal-digest-${process.pid}-${digest.slice(0, 8)}.pdf`);
    t.after(() => rm(outPath, { force: true }));
    const cli = await execute(process.execPath, [...cliArgs, '--packetDigest', digest, '--out', outPath], { cwd: root });
    assert.equal(ok<{ sha256: string }>(JSON.parse(cli.stdout)).sha256, expected.sha256);
    assert.equal(Buffer.compare(await readFile(outPath), expected.bytes), 0);

    // MCP stdio.
    const mcp = await client.callTool({ name: 'paper_estimate', arguments: { jobId, packetDigest: digest } });
    assert.equal(mcp.isError, false);
    const mcpFile = ok<PaperFile>(mcp.structuredContent as OperationAnswer);
    assert.equal(mcpFile.sha256, expected.sha256);
    assert.equal(Buffer.compare(Buffer.from(mcpFile.bytesBase64, 'base64'), expected.bytes), 0);
  }

  // Refusals by the established named boundaries, with no fallback to another acceptance or a working render.
  const refusals: Array<[Record<string, unknown>, string, number]> = [
    [{ jobId, packetDigest: '0'.repeat(64) }, 'paper_not_kept', 404],
    [{ jobId, revision: estimateRevision + 1, packetDigest: digestA }, 'paper_not_kept', 404],
    [{ jobId, revision: 1, packetDigest: digestB }, 'paper_not_kept', 404],
    [{ jobId, packetDigest: digestA.toUpperCase() }, 'invalid_input', 400],
    [{ jobId, packetDigest: digestA.slice(1) }, 'invalid_input', 400],
    [{ jobId, packetDigest: '' }, 'invalid_input', 400],
    [{ jobId, packetDigest: 42 }, 'invalid_input', 400],
    [{ jobId: 'SYN-NO-SUCH-JOB', packetDigest: digestA }, 'unknown_job', 404],
  ];
  for (const [input, code, status] of refusals) {
    const answer = call('paper.estimate', input);
    assert.equal(answer.ok, false, JSON.stringify(input));
    assert.equal(answer.error.code, code, JSON.stringify(input));
    assert.equal(httpStatus(answer), status);
  }
  const mcpUnknown = await client.callTool({ name: 'paper_estimate', arguments: { jobId, packetDigest: 'f'.repeat(64) } });
  assert.equal(mcpUnknown.isError, true);
  await assert.rejects(execute(process.execPath, [...cliArgs, '--packetDigest', 'f'.repeat(64)], { cwd: root }), /paper_not_kept/);

  // Retried exact reads, the refusals above, and every transport left storage, PDFs, draws.json and revision histories
  // byte-for-byte unchanged, and no PDF generator or storage writer ran.
  ok(call('paper.estimate', { jobId, packetDigest: digestA }));
  assert.deepEqual(writes, []);
  assert.equal(renders, 0);
  assert.deepEqual(storageSnapshot(directory), before);
  // Positive control: the counters do see a real render.
  ok(call('paper.letterhead'));
  assert.equal(renders, 1);

  // Wrong job: a second synthetic job's own acceptance does not answer for the first job's digest.
  engine.jsPDF = realJsPdf;
  const otherJob = 'SYN-DIGEST-OTHER';
  ok(call('job.create', { jobId: otherJob, customerName: 'Other Synthetic Customer', siteLabel: '9 Synthetic Way' }));
  const notAccepted = call('paper.estimate', { jobId: otherJob, packetDigest: digestA });
  assert.equal(notAccepted.ok, false);
  assert.equal(notAccepted.error.code, 'estimate_not_accepted');
  let otherRev = ok<{ revision: number }>(call('estimate.start', { jobId: otherJob, baseRevision: 1, requestId: 'o-start' })).revision;
  otherRev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId: otherJob, baseRevision: otherRev, requestId: 'o-tax', taxRateBps: 840 })).revision;
  const otherEst = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId: otherJob }));
  for (const [i, row] of otherEst.rows.filter((r) => r.kind === 'line' && r.lineId).entries()) {
    otherRev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId: otherJob, baseRevision: otherRev, requestId: `o-${i}`, lineId: row.lineId, quantity: 2 })).revision;
  }
  ok(call('estimate.accept', { jobId: otherJob, requestId: 'o-accept', contingencyCents: 0 }));
  assert.ok(writes.length > 0, 'positive control: the writer counter sees a real acceptance');
  const wrongJob = call('paper.estimate', { jobId: otherJob, packetDigest: digestA });
  assert.equal(wrongJob.ok, false);
  assert.equal(wrongJob.error.code, 'paper_not_kept');
  assert.equal(httpStatus(wrongJob), 404);
});

test('paper.estimate packetDigest refuses an acceptance without a kept proposal and finishes a staged one from its kept bytes only', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-proposal-digest-staged-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => '2041-07-01T15:00:00.000Z', () => '2041-07-01');
  const jobId = 'SYN-DIGEST-STAGED';
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'biz-1', business: sampleBusiness }));
  ok(call('job.create', { jobId, customerName: 'Synthetic Staged Customer', siteLabel: '11 Synthetic Way' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 840 })).revision;
  const est = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [i, row] of est.rows.filter((r) => r.kind === 'line' && r.lineId).entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `qty-${i}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  ok(call('estimate.accept', { jobId, requestId: 'accept', contingencyCents: 0 }));
  const digest = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;
  const draws = drawsStoreFor(store);
  const kept = draws.read(jobId)!.book.acceptedPackets![0]!.proposalPaper!;
  const keptBytes = readFileSync(join(directory, keptPaperPaths(kept.sha256).pdf));

  // Simulate the existing interrupted-publication state: the committed reference is still flagged staged.
  const raw = JSON.parse(readFileSync(join(directory, 'draws.json'), 'utf8'));
  raw.jobs[jobId].book.acceptedPackets[0].proposalPaperStaged = true;
  fs.writeFileSync(join(directory, 'draws.json'), JSON.stringify(raw));
  const reopened = createJobStore(directory);
  const engine = createRequire(import.meta.url)('jspdf') as { jsPDF: unknown };
  const realJsPdf = engine.jsPDF as new (...args: unknown[]) => unknown;
  let renders = 0;
  engine.jsPDF = function countingJsPdf(...args: unknown[]) { renders += 1; return new realJsPdf(...args); };
  t.after(() => { engine.jsPDF = realJsPdf; });
  const finished = ok<PaperFile>(runOperation(reopened, 'paper.estimate', { jobId, packetDigest: digest }, actor));
  assert.equal(finished.sha256, kept.sha256);
  assert.equal(Buffer.compare(Buffer.from(finished.bytesBase64, 'base64'), keptBytes), 0);
  assert.equal(renders, 0, 'existing recovery only promotes kept bytes and never renders');
  assert.equal(drawsStoreFor(reopened).read(jobId)!.book.acceptedPackets![0]!.proposalPaperStaged, undefined);
  engine.jsPDF = realJsPdf;

  // An acceptance recorded without a kept proposal PDF (an earlier acceptance) is refused, never rendered.
  const legacy = JSON.parse(readFileSync(join(directory, 'draws.json'), 'utf8'));
  const entry = legacy.jobs[jobId].book.acceptedPackets[0];
  delete entry.proposalPaper;
  delete entry.proposalLayout;
  fs.writeFileSync(join(directory, 'draws.json'), JSON.stringify(legacy));
  const legacyStore = createJobStore(directory);
  const refused = runOperation(legacyStore, 'paper.estimate', { jobId, packetDigest: digest, preview: true }, actor);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'paper_not_kept');
  assert.equal(httpStatus(refused), 404);
  assert.equal(refused.error.details?.packetDigest, digest);
});
