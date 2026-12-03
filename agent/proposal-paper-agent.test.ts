import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../server/operations.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { frameProposalPaper, proposalTextMode, type ProposalPaperDocument } from '../src/documents/proposal-paper.ts';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

type EstimatePaperResponse = PaperFile & {
  preview?: ProposalPaperDocument;
  revision?: number;
  accepted?: boolean;
  currentAcceptance?: boolean;
};

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.error.code}: ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as T;
}

function pdfPageCount(bytesBase64: string): number {
  const text = Buffer.from(bytesBase64, 'base64').toString('latin1');
  const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
}

test('paper.estimate delivers byte-identical PDF across HTTP, CLI --out and MCP stdio, covers working/preliminary/schedule/unicode/refusals', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-proposal-paper-agent-'));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Synthetic proposal agent' } as const;
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const client = new Client({ name: 'proposal-paper-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  await client.connect(new StdioClientTransport({
    command: process.execPath,
    cwd: root,
    stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));

  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor);

  // Refusals: unknown job, invalid input, missing estimate.
  const unknownJob = call('paper.estimate', { jobId: 'no-such-job' });
  assert.equal(unknownJob.ok, false);
  assert.equal(unknownJob.error.code, 'unknown_job');
  assert.equal(httpStatus(unknownJob), 404);

  const extraField = call('paper.estimate', { jobId: 'syn-1', bogus: true });
  assert.equal(extraField.ok, false);
  assert.equal(extraField.error.code, 'invalid_input');
  assert.equal(httpStatus(extraField), 400);

  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'biz', business: sampleBusiness }));

  const jobId = 'SYN-PROP-1';
  ok(call('job.create', { jobId, customerName: 'Łukasz Dvořák / 王小明', siteLabel: '204 Maple Terrace' }));
  const noEstimate = call('paper.estimate', { jobId });
  assert.equal(noEstimate.ok, false);
  assert.equal(noEstimate.error.code, 'estimate_not_started');
  assert.equal(httpStatus(noEstimate), 409);

  // Start estimate (preliminary initially: missing quantities + missing tax rate).
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' })).revision;
  const preliminaryFile = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, preview: true }));
  assert.equal(preliminaryFile.fileName, 'proposal-SYN-PROP-1-preliminary.pdf');
  assert.equal(preliminaryFile.layout.name, 'proposal-condensed');
  assert.equal(preliminaryFile.layout.version, 1);
  assert.equal(preliminaryFile.preview?.preliminary, true);
  assert.equal(preliminaryFile.revision, rev);
  assert.equal(preliminaryFile.accepted, false);
  assert.equal(preliminaryFile.currentAcceptance, false);

  // Complete pricing with entered $0.00 item, grouped item, included allowance, customer-furnished, exclusions, Latin + Han text, and dated Schedule.
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 840 })).revision;
  const estimate = ok<{ categories: Array<{ categoryId: string }>; rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  const lineRows = estimate.rows.filter((row): row is { kind: 'line'; lineId: string } => row.kind === 'line' && typeof row.lineId === 'string');
  for (const [index, line] of lineRows.entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', {
      jobId,
      baseRevision: rev,
      requestId: `qty-${index}`,
      lineId: line.lineId,
      quantity: index === 0 ? 0 : 1,
    })).revision;
  }
  const catId = estimate.categories[0]!.categoryId;
  rev = ok<{ revision: number }>(call('estimate.put_item', {
    jobId,
    baseRevision: rev,
    requestId: 'allow-item',
    itemId: 'allow-1',
    categoryId: catId,
    code: '09-10',
    name: 'Tile allowance — €50 sample',
    grouped: true,
    allowance: true,
    specification: 'Allowance for floor and shower tile (備註：陳美華確認).',
  })).revision;
  rev = ok<{ revision: number }>(call('estimate.put_line', {
    jobId,
    baseRevision: rev,
    requestId: 'allow-line',
    lineId: 'allow-line-1',
    itemId: 'allow-1',
    name: 'Tile package',
    quantityThousandths: 1000,
    unit: 'LS',
    unitCostCents: 250_000,
    taxable: true,
  })).revision;
  rev = ok<{ revision: number }>(call('proposal.put_row', {
    jobId,
    baseRevision: rev,
    requestId: 'cf-row',
    list: 'customer_furnished',
    rowId: 'cf-1',
    text: 'Customer supplies vanity mirror and sconces.',
  })).revision;
  rev = ok<{ revision: number }>(call('proposal.set_schedule_template', {
    jobId,
    baseRevision: rev,
    requestId: 'sched-tpl',
    scheduleTemplateId: 'house-build-starter',
  })).revision;

  // Template-only Schedule fallback before dated Schedule exists.
  const templateOnly = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, preview: true }));
  assert.equal(templateOnly.preview?.model.schedule?.kind, 'template');
  assert.equal(templateOnly.fileName, 'proposal-SYN-PROP-1.pdf');
  assert.equal(templateOnly.preview?.preliminary, false);

  // Start dated Schedule -> default unlocked read and explicit current working revision read both use dated Schedule
  // and produce byte-identical PDFs, while preview.read preserves its explicit-revision contract without live dates.
  ok(call('schedule.start', { jobId, templateId: 'house-build-starter', anchorDate: '2041-07-01', requestId: 'sched-start' }));
  const datedPreview = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, preview: true }));
  assert.equal(datedPreview.preview?.model.schedule?.kind, 'dated');
  const explicitCurrent = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, revision: rev, preview: true }));
  assert.equal(explicitCurrent.preview?.model.schedule?.kind, 'dated');
  assert.equal(explicitCurrent.sha256, datedPreview.sha256);
  assert.equal(explicitCurrent.bytesBase64, datedPreview.bytesBase64);
  assert.deepEqual(explicitCurrent.preview, datedPreview.preview);
  assert.equal(explicitCurrent.revision, rev);
  assert.equal(explicitCurrent.accepted, false);
  assert.equal(explicitCurrent.currentAcceptance, false);

  const previewDefault = ok<{ packet: { datedSchedule?: unknown; schedule: unknown } }>(call('preview.read', { jobId }));
  assert.ok(previewDefault.packet.datedSchedule, 'preview.read default unlocked read keeps datedSchedule');
  const previewExplicit = ok<{ packet: { datedSchedule?: unknown; schedule: unknown } }>(call('preview.read', { jobId, revision: rev }));
  assert.equal(previewExplicit.packet.datedSchedule, undefined, 'preview.read explicit read preserves no live datedSchedule');
  assert.ok(previewExplicit.packet.schedule);

  // Verify HTTP, CLI (--out + stdout), and MCP stdio return byte-identical PDF bytes & SHA-256 for both default and explicit current revision.
  const httpRes = await fetch(`${api}/api/operations/paper.estimate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: { jobId }, actor }),
  });
  assert.equal(httpRes.status, 200);
  const httpFile = ok<PaperFile>(await httpRes.json() as OperationAnswer);
  assert.equal(Object.hasOwn(httpFile, 'preview'), false);
  assert.equal(httpFile.sha256, datedPreview.sha256);
  assert.equal(httpFile.byteLength, Buffer.from(httpFile.bytesBase64, 'base64').length);
  assert.equal(pdfPageCount(httpFile.bytesBase64), frameProposalPaper(datedPreview.preview!, proposalTextMode(datedPreview.preview!)).pages.length);

  const httpExplicitRes = await fetch(`${api}/api/operations/paper.estimate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: { jobId, revision: rev }, actor }),
  });
  assert.equal(httpExplicitRes.status, 200);
  const httpExplicitFile = ok<PaperFile>(await httpExplicitRes.json() as OperationAnswer);
  assert.deepEqual(httpExplicitFile, httpFile);

  const cliArgs = ['--experimental-strip-types', 'agent/projects.ts', 'paper.estimate', '--api', api, '--jobId', jobId];
  const cliJson = await run(process.execPath, cliArgs, { cwd: root });
  assert.deepEqual(ok<PaperFile>(JSON.parse(cliJson.stdout)), httpFile);

  const cliExplicitOutPath = join(directory, 'proposal-explicit-out.pdf');
  const cliExplicitOut = await run(process.execPath, [...cliArgs, '--revision', String(rev), '--out', cliExplicitOutPath], { cwd: root });
  const explicitReceipt = ok<Omit<PaperFile, 'bytesBase64'> & { path: string }>(JSON.parse(cliExplicitOut.stdout));
  assert.equal(explicitReceipt.sha256, httpFile.sha256);
  assert.equal(hash(await readFile(cliExplicitOutPath)), httpFile.sha256);

  const outPath = join(directory, 'proposal-out.pdf');
  const cliOut = await run(process.execPath, [...cliArgs, '--out', outPath], { cwd: root });
  const receipt = ok<Omit<PaperFile, 'bytesBase64'> & { path: string }>(JSON.parse(cliOut.stdout));
  assert.equal(receipt.path, outPath);
  assert.equal(receipt.sha256, httpFile.sha256);
  assert.equal(receipt.byteLength, httpFile.byteLength);
  assert.equal(receipt.fileName, httpFile.fileName);
  assert.equal(Object.hasOwn(receipt, 'bytesBase64'), false);
  const diskBytes = await readFile(outPath);
  assert.equal(hash(diskBytes), httpFile.sha256);
  await assert.rejects(run(process.execPath, [...cliArgs, '--out', outPath], { cwd: root }), /refuses to overwrite/);

  const mcpRes = await client.callTool({ name: 'paper_estimate', arguments: { jobId } });
  assert.equal(mcpRes.isError, false);
  assert.deepEqual(ok<PaperFile>(mcpRes.structuredContent as OperationAnswer), httpFile);

  const mcpExplicitRes = await client.callTool({ name: 'paper_estimate', arguments: { jobId, revision: rev } });
  assert.equal(mcpExplicitRes.isError, false);
  assert.deepEqual(ok<PaperFile>(mcpExplicitRes.structuredContent as OperationAnswer), httpFile);

  // Older historical working revision does NOT receive live dated Schedule (keeps its saved template).
  const newerWorkingRev = ok<{ revision: number }>(call('proposal.set_overview', {
    jobId,
    baseRevision: rev,
    requestId: 'newer-working',
    overview: 'Updated working overview with live dated schedule.',
  })).revision;
  const historicalWorking = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, revision: rev, preview: true }));
  assert.equal(historicalWorking.preview?.model.schedule?.kind, 'template');
  assert.equal(historicalWorking.revision, rev);
  const newerDefault = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, preview: true }));
  const newerExplicit = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, revision: newerWorkingRev, preview: true }));
  assert.equal(newerDefault.preview?.model.schedule?.kind, 'dated');
  assert.equal(newerExplicit.preview?.model.schedule?.kind, 'dated');
  assert.equal(newerExplicit.sha256, newerDefault.sha256);

  // Unsupported Unicode (emoji & lone CR) returns 422 proposal_text_unsupported without mutating saved data.
  const badEmojiRev = ok<{ revision: number }>(call('proposal.set_overview', {
    jobId,
    baseRevision: newerWorkingRev,
    requestId: 'bad-emoji',
    overview: 'Great kitchen 😀',
  })).revision;
  const emojiAnswer = call('paper.estimate', { jobId });
  assert.equal(emojiAnswer.ok, false);
  assert.equal(emojiAnswer.error.code, 'proposal_text_unsupported');
  assert.equal(httpStatus(emojiAnswer), 422);
  assert.equal(emojiAnswer.error.details?.unicode, 'U+1F600');

  const badCrRev = ok<{ revision: number }>(call('proposal.set_overview', {
    jobId,
    baseRevision: badEmojiRev,
    requestId: 'bad-cr',
    overview: 'Line one\rLine two',
  })).revision;
  const crAnswer = call('paper.estimate', { jobId });
  assert.equal(crAnswer.ok, false);
  assert.equal(crAnswer.error.code, 'proposal_text_unsupported');
  assert.equal(httpStatus(crAnswer), 422);
  assert.equal(crAnswer.error.details?.unicode, 'U+000D');

  // Restore clean overview, load non-sample contract terms, accept estimate -> paper.estimate returns 404 paper_not_kept.
  const cleanRev = ok<{ revision: number }>(call('proposal.set_overview', {
    jobId,
    baseRevision: badCrRev,
    requestId: 'clean-overview',
    overview: 'Kitchen and living remodel scope.',
  })).revision;
  ok(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'contract-terms',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic legal pack',
      sample: false,
      papers: {
        'contract.terms': { body: 'Synthetic non-sample contract terms.' },
      },
    },
  }));
  ok(call('estimate.accept', { jobId, requestId: 'accept-1', pricingMode: 'fixed', contingencyCents: 0 }));

  // New Part-3 acceptance keeps its exact Condensed proposal PDF and returns identical bytes across HTTP, CLI --out, and MCP.
  const lockedDefault = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, preview: true }));
  assert.equal(lockedDefault.accepted, true);
  assert.equal(lockedDefault.currentAcceptance, true);
  assert.equal(lockedDefault.revision, cleanRev);

  const acceptedExplicit = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, revision: cleanRev, preview: true }));
  assert.equal(acceptedExplicit.sha256, lockedDefault.sha256);
  assert.equal(acceptedExplicit.bytesBase64, lockedDefault.bytesBase64);

  const acceptedHttp = await fetch(`${api}/api/operations/paper.estimate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: { jobId }, actor }),
  });
  assert.equal(acceptedHttp.status, 200);
  const acceptedHttpFile = ok<PaperFile>(await acceptedHttp.json() as OperationAnswer);
  assert.equal(acceptedHttpFile.sha256, lockedDefault.sha256);

  const acceptedCliOutPath = join(directory, 'proposal-accepted-out.pdf');
  const acceptedCliOut = await run(process.execPath, [...cliArgs, '--out', acceptedCliOutPath], { cwd: root });
  const acceptedCliReceipt = ok<Omit<PaperFile, 'bytesBase64'> & { path: string }>(JSON.parse(acceptedCliOut.stdout));
  assert.equal(acceptedCliReceipt.sha256, lockedDefault.sha256);
  assert.equal(hash(await readFile(acceptedCliOutPath)), lockedDefault.sha256);

  const acceptedMcp = await client.callTool({ name: 'paper_estimate', arguments: { jobId } });
  assert.equal(acceptedMcp.isError, false);
  assert.deepEqual(ok<PaperFile>(acceptedMcp.structuredContent as OperationAnswer), acceptedHttpFile);

  // While locked, an explicit read of an older unaccepted revision never uses live dated Schedule.
  const lockedOlderUnaccepted = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, revision: rev, preview: true }));
  assert.equal(lockedOlderUnaccepted.preview?.model.schedule?.kind, 'template');

  // Unlocking on the SAME accepted revision and shifting the live Schedule:
  // - default read is working (uses live shifted 2042-01-06 dates)
  // - explicit read of cleanRev returns the kept accepted PDF bytes (unaffected by shifted Schedule) and preview.read keeps frozen 2041-07-01 dates.
  const book = ok<{ revision: number }>(call('draws.get_book', { jobId }));
  ok(call('estimate.unlock', { jobId, baseRevision: book.revision, requestId: 'unlock-1', reason: 'Revise allowance' }));
  ok(call('schedule.anchor.set', { jobId, baseRevision: 1, requestId: 'shift-anchor', anchorDate: '2042-01-06' }));
  const unlockedWorking = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, preview: true }));
  assert.equal(unlockedWorking.accepted, false);
  assert.equal(unlockedWorking.currentAcceptance, false);
  assert.equal(unlockedWorking.preview?.model.schedule?.kind, 'dated');
  assert.match(JSON.stringify(unlockedWorking.preview?.model.schedule), /Jan 6, 2042/);
  const keptHistoricalRead = ok<EstimatePaperResponse>(call('paper.estimate', { jobId, revision: cleanRev, preview: true }));
  assert.equal(keptHistoricalRead.sha256, lockedDefault.sha256);
  assert.equal(keptHistoricalRead.accepted, true);
  assert.equal(keptHistoricalRead.currentAcceptance, false);
  assert.match(JSON.stringify(keptHistoricalRead.preview?.model.schedule), /Jul 1, 2041/);
  const historicalPreview = ok<{ accepted: boolean; currentAcceptance: boolean; packet: { datedSchedule?: unknown; digest?: string } }>(
    call('preview.read', { jobId, revision: cleanRev }),
  );
  assert.equal(historicalPreview.accepted, true);
  assert.equal(historicalPreview.currentAcceptance, false);
  assert.match(JSON.stringify(historicalPreview.packet.datedSchedule), /2041-07-01/);
  assert.doesNotMatch(JSON.stringify(historicalPreview.packet.datedSchedule), /2042-01-06/);
  assert.ok(historicalPreview.packet.digest);

  // Saving a new working revision after unlock restores explicit-current-revision parity with default working selection,
  // while the previously accepted revision remains readable by revision with its original kept bytes and older unaccepted revisions keep template-only.
  const postUnlockRev = ok<{ revision: number }>(call('proposal.set_overview', {
    jobId,
    baseRevision: cleanRev,
    requestId: 'post-unlock-overview',
    overview: 'Revised post-unlock scope.',
  })).revision;
  const fixedToday = () => '2041-07-15';
  const postUnlockDefault = ok<EstimatePaperResponse>(
    runOperation(store, 'paper.estimate', { jobId, preview: true }, actor, undefined, fixedToday),
  );
  const postUnlockExplicit = ok<EstimatePaperResponse>(
    runOperation(store, 'paper.estimate', { jobId, revision: postUnlockRev, preview: true }, actor, undefined, fixedToday),
  );
  assert.equal(postUnlockDefault.preview?.model.schedule?.kind, 'dated');
  assert.equal(postUnlockExplicit.preview?.model.schedule?.kind, 'dated');
  assert.equal(postUnlockExplicit.sha256, postUnlockDefault.sha256);
  assert.equal(postUnlockExplicit.bytesBase64, postUnlockDefault.bytesBase64);
  assert.equal(ok<EstimatePaperResponse>(call('paper.estimate', { jobId, revision: cleanRev })).sha256, lockedDefault.sha256);
  const postUnlockOlder = ok<EstimatePaperResponse>(
    runOperation(store, 'paper.estimate', { jobId, revision: rev, preview: true }, actor, undefined, fixedToday),
  );
  assert.equal(postUnlockOlder.preview?.model.schedule?.kind, 'template');
});

test('reopening a pre-freeze acceptance on the same revision preserves historical accepted treatment on explicit reads', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-proposal-prefreeze-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Synthetic pre-freeze agent' } as const;
  const fixedToday = () => '2041-08-01';
  const call = (name: string, input: Record<string, unknown>) =>
    runOperation(store, name, input, actor, undefined, fixedToday);

  const jobId = 'SYN-PREFREEZE';
  ok(call('job.create', { jobId, customerName: 'Synthetic PreFreeze', siteLabel: '12 Pine Rd' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 's1' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 0 })).revision;
  const est = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [i, row] of est.rows.filter((r): r is { kind: 'line'; lineId: string } => r.kind === 'line' && typeof r.lineId === 'string').entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q-${i}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  rev = ok<{ revision: number }>(call('proposal.set_schedule_template', {
    jobId, baseRevision: rev, requestId: 'tpl', scheduleTemplateId: 'house-build-starter',
  })).revision;
  ok(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'terms',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false, papers: { 'contract.terms': { body: 'Synthetic non-sample terms.' } } },
  }));
  ok(call('estimate.accept', { jobId, requestId: 'acc', pricingMode: 'fixed', contingencyCents: 0 }));
  const book = ok<{ revision: number }>(call('draws.get_book', { jobId }));
  ok(call('estimate.unlock', { jobId, baseRevision: book.revision, requestId: 'unlock', reason: 'Reopen on same revision' }));
  ok(call('schedule.start', { jobId, templateId: 'house-build-starter', anchorDate: '2041-08-10', requestId: 'sched' }));

  // Strip frozen acceptedPackets to simulate a legacy pre-freeze acceptance reopened on the same revision.
  const drawsPath = join(directory, 'draws.json');
  const rawDraws = JSON.parse(await readFile(drawsPath, 'utf8')) as {
    jobs: Record<string, { book: { acceptedPackets?: unknown } }>;
  };
  delete rawDraws.jobs[jobId]!.book.acceptedPackets;
  await writeFile(drawsPath, JSON.stringify(rawDraws));

  const freshStore = createJobStore(directory);
  const runFresh = (name: string, input: Record<string, unknown>) =>
    runOperation(freshStore, name, input, actor, undefined, fixedToday);

  // Default unlocked read still produces the working dated proposal.
  const defaultUnlocked = ok<EstimatePaperResponse>(runFresh('paper.estimate', { jobId, preview: true }));
  assert.equal(defaultUnlocked.preview?.model.schedule?.kind, 'dated');
  assert.equal(defaultUnlocked.accepted, false);
  assert.equal(defaultUnlocked.currentAcceptance, false);

  // Explicit read of the same historically accepted revision keeps historical accepted treatment (404 paper_not_kept, never live dates).
  const explicitSameAccepted = runFresh('paper.estimate', { jobId, revision: rev });
  assert.equal(explicitSameAccepted.ok, false);
  assert.equal(explicitSameAccepted.error.code, 'paper_not_kept');
  assert.equal(httpStatus(explicitSameAccepted), 404);

  // preview.read explicit read of that same revision keeps accepted=true, currentAcceptance=false, and omits live datedSchedule.
  const previewHistorical = ok<{ accepted: boolean; currentAcceptance: boolean; packet: { datedSchedule?: unknown; schedule: unknown } }>(
    runFresh('preview.read', { jobId, revision: rev }),
  );
  assert.equal(previewHistorical.accepted, true);
  assert.equal(previewHistorical.currentAcceptance, false);
  assert.equal(previewHistorical.packet.datedSchedule, undefined);
  assert.ok(previewHistorical.packet.schedule);
});
