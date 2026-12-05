import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../server/operations.ts';
import {
  contractPacketLayout,
  contractPacketTextMode,
  frameContractPacket,
  type ContractPacketDocument,
} from '../src/documents/contract-packet.ts';
import type { ContractPaperReadiness } from '../src/documents/contract-paper.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { estimatePacketDigest } from '../src/jobs/packet.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { after as noticeFormAfter, before as noticeFormBefore } from 'node:test';

useSyntheticNoticeForm({ before: noticeFormBefore, after: noticeFormAfter });

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const actor = { kind: 'agent', label: 'Synthetic contract custody agent' } as const;
const fixedNow = '2026-12-02T20:00:00.000Z';
const fixedToday = '2026-12-02';
const png1x1A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const png1x1B = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

type ContractPaperResponse = PaperFile & {
  preview?: ContractPacketDocument;
  kept?: boolean;
  revision?: number;
  packetDigest?: string;
  proposalSha256?: string;
  keptAt?: string | null;
  projectName?: string;
  accepted?: boolean;
  currentAcceptance?: boolean;
  readiness?: ContractPaperReadiness;
};

type KeepContractWriteResponse = {
  status: 'accepted';
  replayed: boolean;
  jobId: string;
  requestId: string;
  revision: number;
  data: {
    estimateRevision: number;
    packetDigest: string;
    proposalSha256: string;
    keptAt: string;
    projectName: string;
    paper: { sha256: string; previewSha256: string };
    fileName: string;
    byteLength: number;
    layout: typeof contractPacketLayout;
  };
};

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) {
    assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  }
  return answer.result as T;
}

function pdfPageCount(bytesBase64: string): number {
  const text = Buffer.from(bytesBase64, 'base64').toString('latin1');
  const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
}

function fullWordingPack(overrides?: {
  termsBody?: string;
  termsSample?: boolean;
  defectSample?: boolean;
  customerSample?: boolean;
}) {
  return {
    schema: 'wording-pack/v1',
    source: 'Synthetic legal pack',
    sample: false,
    papers: {
      'contract.terms': { body: overrides?.termsBody ?? syntheticContractWording.terms.body },
      'contract.defect_notice': {
        title: syntheticContractWording.defectNotice.title,
        citation: syntheticContractWording.defectNotice.citation,
        body: syntheticContractWording.defectNotice.body,
      },
      'contract.customer_notice': {
        title: syntheticContractWording.customerNotice.title,
        citation: syntheticContractWording.customerNotice.citation,
        body: syntheticContractWording.customerNotice.body,
        note: syntheticContractWording.customerNotice.note,
      },
    },
  };
}

function createReadyEstimate(
  call: (name: string, input?: Record<string, unknown>) => OperationAnswer,
  jobId: string,
  options: {
    customerName?: string;
    siteLabel?: string;
    includeAllowance?: boolean;
    uniformMarkupBps?: number;
    varyingSecondLineMarkupBps?: number;
  } = {},
) {
  const {
    customerName = 'Jordan Sample',
    siteLabel = '100 Cedar Sample Ln, WA',
    includeAllowance = false,
    uniformMarkupBps = 2000,
    varyingSecondLineMarkupBps,
  } = options;
  ok(call('job.create', { jobId, customerName, siteLabel }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: `${jobId}-start` })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_default_markup', { jobId, baseRevision: rev, requestId: `${jobId}-mu`, markupBps: uniformMarkupBps })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: `${jobId}-tax`, taxRateBps: 825 })).revision;
  const est = ok<{ categories: Array<{ categoryId: string }>; rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  const lineRows = est.rows.filter((r): r is { kind: 'line'; lineId: string } => r.kind === 'line' && typeof r.lineId === 'string');
  for (const [i, row] of lineRows.entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `${jobId}-q-${i}`, lineId: row.lineId, quantity: 1 })).revision;
    if (options.uniformMarkupBps !== undefined) {
      const lineMarkup = varyingSecondLineMarkupBps !== undefined && i === 1 ? varyingSecondLineMarkupBps : uniformMarkupBps;
      rev = ok<{ revision: number }>(call('estimate.put_line', { jobId, baseRevision: rev, requestId: `${jobId}-m-${i}`, lineId: row.lineId, markupBps: lineMarkup })).revision;
    }
  }
  if (includeAllowance) {
    rev = ok<{ revision: number }>(call('estimate.put_item', {
      jobId,
      baseRevision: rev,
      requestId: `${jobId}-allow-item`,
      itemId: 'allow-tile',
      categoryId: est.categories[0]!.categoryId,
      code: '0930',
      name: 'Tile allowance',
      allowance: true,
      specification: 'Tile material allowance.',
    })).revision;
    rev = ok<{ revision: number }>(call('estimate.put_line', {
      jobId,
      baseRevision: rev,
      requestId: `${jobId}-allow-line`,
      lineId: 'allow-tile-line',
      itemId: 'allow-tile',
      name: 'Tile package',
      unit: 'lot',
      quantityThousandths: 1000,
      unitCostCents: 150_000,
      markupBps: null,
      taxable: true,
    })).revision;
  }
  return { rev, firstLineId: lineRows[0]!.lineId };
}

test('contract.keep_paper and paper.contract enforce setup readiness, wording provenance, immutability, replay, prior revisions, and byte-identical HTTP/CLI/MCP output', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-contract-custody-agent-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const client = new Client({ name: 'contract-paper-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    cwd: root,
    stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));

  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => fixedNow, () => fixedToday);

  // Refusals: unknown job, unaccepted prospect, extra invalid input.
  const unknownJob = call('paper.contract', { jobId: 'no-such-job' });
  assert.equal(unknownJob.ok, false);
  assert.equal(unknownJob.error.code, 'unknown_job');
  assert.equal(httpStatus(unknownJob), 404);

  const extraField = call('paper.contract', { jobId: 'SYN-1', bogus: true });
  assert.equal(extraField.ok, false);
  assert.equal(extraField.error.code, 'invalid_input');
  assert.equal(httpStatus(extraField), 400);

  // Set base business letterhead WITHOUT registration fields or contract wording -> estimate acceptance MUST stay available!
  let billingRev = ok<{ revision: number }>(call('billing.update_settings', {
    baseRevision: 1,
    requestId: 'biz-base',
    business: {
      ...syntheticContractBusiness,
      contractorRegistrationNumber: null,
      contractorRegistrationExpirationDate: null,
      contractorBondOrDepositCents: null,
    },
  })).revision;
  billingRev = ok<{ revision: number }>(call('billing.set_logo', {
    baseRevision: billingRev,
    requestId: 'logo-a',
    documentBase64: png1x1A,
    document: { fileName: 'logo-a.png', mediaType: 'image/png' },
  })).revision;

  const jobId = 'SYN-CUSTODY-1';
  const { rev: rev1 } = createReadyEstimate(call, jobId, {
    customerName: 'Łukasz Dvořák / 王小明',
    siteLabel: '204 Maple Terrace, Sampletown, WA',
    includeAllowance: true,
  });

  // Unaccepted prospect refuses both paper.contract and contract.keep_paper.
  const prospectRead = call('paper.contract', { jobId });
  assert.equal(prospectRead.ok, false);
  assert.equal(prospectRead.error.code, 'estimate_not_accepted');
  assert.equal(httpStatus(prospectRead), 409);

  // Accept estimate with missing contract setup (no terms, no notices, no registration).
  ok(call('estimate.accept', { jobId, requestId: 'accept-1', pricing: 'fixed_price', contingencyCents: 0 }));
  const lock1 = ok<{ acceptedRevision: number; packet: { digest: string; contract: { wording: string } } }>(call('estimate.lock_status', { jobId }));
  assert.equal(lock1.acceptedRevision, rev1);
  assert.equal(lock1.packet.contract.wording, '');
  const proposal1 = ok<PaperFile>(call('paper.estimate', { jobId }));

  // Unkept acceptance: plain paper.contract refuses 404 paper_not_kept; preview: true returns DRAFT preview without writing disk.
  const unkeptRead = call('paper.contract', { jobId });
  assert.equal(unkeptRead.ok, false);
  assert.equal(unkeptRead.error.code, 'paper_not_kept');
  assert.equal(httpStatus(unkeptRead), 404);

  const paperDirBeforePreview = readdirSync(join(directory, 'paper')).sort();
  const drawsBeforePreview = readFileSync(join(directory, 'draws.json'));
  const draftPreview = ok<ContractPaperResponse>(call('paper.contract', { jobId, preview: true }));
  assert.equal(draftPreview.kept, false);
  assert.equal(draftPreview.fileName, 'contract-SYN-CUSTODY-1-draft.pdf');
  assert.deepEqual(draftPreview.layout, contractPacketLayout);
  assert.equal(draftPreview.readiness?.customerReady, false);
  assert.equal(draftPreview.readiness?.sample, false);
  assert.equal(draftPreview.preview?.mark, 'DRAFT');
  assert.ok(draftPreview.readiness?.issues.some((i) => /Contract terms are not loaded/.test(i)));
  assert.ok(draftPreview.readiness?.issues.some((i) => /Construction defect notice/.test(i)));
  assert.ok(draftPreview.readiness?.issues.some((i) => /Notice to Customer/.test(i)));
  assert.ok(draftPreview.readiness?.issues.some((i) => /Contractor registration number/.test(i)));
  assert.deepEqual(readdirSync(join(directory, 'paper')).sort(), paperDirBeforePreview, 'draft preview must not write paper/');
  assert.deepEqual(readFileSync(join(directory, 'draws.json')), drawsBeforePreview, 'draft preview must not mutate draws.json');

  // contract.keep_paper refuses missing setup (422 contract_not_ready) and writes nothing.
  let bookRev = ok<{ revision: number }>(call('draws.get_book', { jobId })).revision;
  const keepMissing = call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-missing',
    estimateRevision: rev1,
    packetDigest: lock1.packet.digest,
  });
  // Without the approved L&I original in this install, keep refuses by the form's name first and writes nothing.
  assert.equal(keepMissing.ok, false);
  assert.equal(keepMissing.error.code, 'notice_form_unavailable');
  assert.equal(httpStatus(keepMissing), 409);
  assert.match(keepMissing.error.message, /F625-030-000 is not loaded in this install\. Nothing was kept\./);
  assert.deepEqual(keepMissing.error.details, { form: 'F625-030-000', reason: 'missing' });
  assert.deepEqual(readdirSync(join(directory, 'paper')).sort(), paperDirBeforePreview);
  assert.deepEqual(readFileSync(join(directory, 'draws.json')), drawsBeforePreview);
  loadSyntheticNoticeForm(call);
  const keepUnready = call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-unready',
    estimateRevision: rev1,
    packetDigest: lock1.packet.digest,
  });
  assert.equal(keepUnready.ok, false);
  assert.equal(keepUnready.error.code, 'contract_not_ready');
  assert.equal(httpStatus(keepUnready), 422);
  assert.deepEqual(readdirSync(join(directory, 'paper')).sort(), paperDirBeforePreview);
  assert.deepEqual(readFileSync(join(directory, 'draws.json')), drawsBeforePreview);

  // Load SAMPLE wording + complete registration -> preview shows SAMPLE, contract.keep_paper still refuses 422 contract_not_ready!
  billingRev = ok<{ revision: number }>(call('billing.update_settings', {
    baseRevision: billingRev,
    requestId: 'biz-reg',
    business: {
      contractorRegistrationNumber: syntheticContractBusiness.contractorRegistrationNumber,
      contractorRegistrationExpirationDate: syntheticContractBusiness.contractorRegistrationExpirationDate,
      contractorBondOrDepositCents: syntheticContractBusiness.contractorBondOrDepositCents,
    },
  })).revision;
  let wordingRev = ok<{ revision: number }>(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'sample-pack',
    pack: { ...fullWordingPack(), sample: true },
  })).revision;
  loadSyntheticNoticeForm(call);

  const samplePreview = ok<ContractPaperResponse>(call('paper.contract', { jobId, preview: true }));
  assert.equal(samplePreview.kept, false);
  assert.equal(samplePreview.readiness?.customerReady, false);
  assert.equal(samplePreview.readiness?.sample, true);
  assert.equal(samplePreview.preview?.mark, 'SAMPLE');

  const keepSample = call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-sample',
    estimateRevision: rev1,
    packetDigest: lock1.packet.digest,
  });
  assert.equal(keepSample.ok, false);
  assert.equal(keepSample.error.code, 'contract_not_ready');
  assert.equal(httpStatus(keepSample), 422);
  assert.equal(keepSample.error.details?.sample, true);
  assert.deepEqual(readFileSync(join(directory, 'draws.json')), drawsBeforePreview);

  // Complete setup on the SAME acceptance by loading non-sample wording pack.
  wordingRev = ok<{ revision: number }>(call('documents.load_wording', {
    baseRevision: wordingRev,
    requestId: 'real-pack',
    pack: fullWordingPack({
      termsBody: 'Late setup terms for {customer} at {jobSite} totaling {contractAmount} (rev {estimateRevision}).',
    }),
  })).revision;
  loadSyntheticNoticeForm(call);

  // Unsupported Unicode in projectName is refused (422 contract_text_unsupported) before writing anything.
  const badUnicodeKeep = call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-emoji',
    estimateRevision: rev1,
    packetDigest: lock1.packet.digest,
    projectName: 'Maple Addition 😀',
  });
  assert.equal(badUnicodeKeep.ok, false);
  assert.equal(badUnicodeKeep.error.code, 'contract_text_unsupported');
  assert.equal(httpStatus(badUnicodeKeep), 422);
  assert.equal(badUnicodeKeep.error.details?.unicode, 'U+1F600');
  assert.deepEqual(readFileSync(join(directory, 'draws.json')), drawsBeforePreview);

  // Stale baseRevision and mismatched packetDigest / estimateRevision are refused (409) without writing.
  const staleBase = call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev + 1,
    requestId: 'keep-stale-base',
    estimateRevision: rev1,
    packetDigest: lock1.packet.digest,
  });
  assert.equal(staleBase.ok, false);
  assert.equal(staleBase.error.code, 'stale_base_revision');
  assert.equal(httpStatus(staleBase), 409);

  const wrongDigest = call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-wrong-digest',
    estimateRevision: rev1,
    packetDigest: '0'.repeat(64),
  });
  assert.equal(wrongDigest.ok, false);
  assert.equal(wrongDigest.error.code, 'estimate_revision_changed');
  assert.equal(httpStatus(wrongDigest), 409);

  const wrongEstRev = call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-wrong-rev',
    estimateRevision: rev1 + 1,
    packetDigest: lock1.packet.digest,
  });
  assert.equal(wrongEstRev.ok, false);
  assert.equal(wrongEstRev.error.code, 'estimate_revision_changed');
  assert.equal(httpStatus(wrongEstRev), 409);

  // First keep via MCP stdio with custom projectName!
  const keepRequest = {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-rev1-mcp',
    estimateRevision: rev1,
    packetDigest: lock1.packet.digest,
    projectName: 'Maple Terrace Remodel',
  };
  const mcpKeep = await client.callTool({ name: 'contract_keep_paper', arguments: keepRequest });
  assert.equal(mcpKeep.isError, false);
  const kept1 = ok<KeepContractWriteResponse>(mcpKeep.structuredContent as OperationAnswer);
  assert.equal(kept1.replayed, false);
  assert.equal(kept1.data.projectName, 'Maple Terrace Remodel');
  assert.equal(kept1.data.estimateRevision, rev1);
  assert.equal(kept1.data.packetDigest, lock1.packet.digest);
  assert.equal(kept1.data.proposalSha256, proposal1.sha256);
  assert.deepEqual(kept1.data.layout, contractPacketLayout);
  bookRev = kept1.revision;

  // Verify packet.digest on the accepted packet did NOT change!
  const storedEntry1 = drawsStoreFor(store).read(jobId)!.book.acceptedPackets![0]!;
  assert.equal(storedEntry1.packet.digest, lock1.packet.digest);
  assert.equal(estimatePacketDigest(storedEntry1.packet), lock1.packet.digest);

  // Replay with same requestId returns exact original receipt (replayed: true).
  const mcpReplay = await client.callTool({ name: 'contract_keep_paper', arguments: keepRequest });
  assert.equal(mcpReplay.isError, false);
  const replayed1 = ok<KeepContractWriteResponse>(mcpReplay.structuredContent as OperationAnswer);
  assert.equal(replayed1.replayed, true);
  assert.deepEqual(replayed1.data, kept1.data);
  assert.equal(replayed1.revision, kept1.revision);

  // Reusing same requestId with different payload is refused with 409 request_id_reused.
  const reusedId = await client.callTool({
    name: 'contract_keep_paper',
    arguments: { ...keepRequest, projectName: 'Different Name' },
  });
  assert.equal(reusedId.isError, true);
  const reusedAnswer = reusedId.structuredContent as OperationAnswer;
  assert.equal(reusedAnswer.ok, false);
  assert.equal(reusedAnswer.error.code, 'request_id_reused');

  // New requestId on already-kept acceptance refuses 409 contract_paper_exists (no duplicate keep, no overwrite).
  const duplicateKeep = call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-rev1-second-try',
    estimateRevision: rev1,
    packetDigest: lock1.packet.digest,
    projectName: 'Attempted Overwrite Name',
  });
  assert.equal(duplicateKeep.ok, false);
  assert.equal(duplicateKeep.error.code, 'contract_paper_exists');
  assert.equal(httpStatus(duplicateKeep), 409);

  // Change Settings, wording, and logo AFTER keeping -> kept contract stays 100% byte-identical across HTTP, CLI --out, and MCP!
  billingRev = ok<{ revision: number }>(call('billing.update_settings', {
    baseRevision: billingRev,
    requestId: 'biz-changed-after-keep',
    business: {
      name: 'Renamed Post-Keep Builder',
      contractorRegistrationNumber: 'CHANGED*999ZZ',
      contractorBondOrDepositCents: 99_999_00,
    },
  })).revision;
  billingRev = ok<{ revision: number }>(call('billing.set_logo', {
    baseRevision: billingRev,
    requestId: 'logo-b',
    documentBase64: png1x1B,
    document: { fileName: 'logo-b.png', mediaType: 'image/png' },
  })).revision;
  wordingRev = ok<{ revision: number }>(call('documents.load_wording', {
    baseRevision: wordingRev,
    requestId: 'post-keep-wording',
    pack: fullWordingPack({ termsBody: 'Completely different post-keep wording.' }),
  })).revision;
  loadSyntheticNoticeForm(call);

  const keptPreview1 = ok<ContractPaperResponse>(call('paper.contract', { jobId, preview: true, projectName: 'Ignored Name' }));
  assert.equal(keptPreview1.kept, true);
  assert.equal(keptPreview1.sha256, kept1.data.paper.sha256);
  assert.equal(keptPreview1.projectName, 'Maple Terrace Remodel');
  assert.equal(keptPreview1.preview?.subject, 'Maple Terrace Remodel');
  assert.equal(keptPreview1.preview?.letterhead.name, syntheticContractBusiness.name);
  assert.equal(keptPreview1.proposalSha256, proposal1.sha256);
  assert.equal(
    pdfPageCount(keptPreview1.bytesBase64),
    frameContractPacket(keptPreview1.preview!, contractPacketTextMode(keptPreview1.preview!)).pages.length,
  );

  // HTTP POST /api/operations/paper.contract
  const httpRes = await fetch(`${api}/api/operations/paper.contract`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: { jobId }, actor }),
  });
  assert.equal(httpRes.status, 200);
  const httpFile = ok<PaperFile>(await httpRes.json() as OperationAnswer);
  assert.equal(Object.hasOwn(httpFile, 'preview'), false);
  assert.equal(httpFile.sha256, kept1.data.paper.sha256);
  assert.equal(httpFile.byteLength, Buffer.from(httpFile.bytesBase64, 'base64').length);
  assert.deepEqual(httpFile.layout, contractPacketLayout);

  // CLI projects paper.contract --out
  const cliArgs = ['--experimental-strip-types', 'agent/projects.ts', 'paper.contract', '--api', api, '--jobId', jobId];
  const cliJson = await run(process.execPath, cliArgs, { cwd: root });
  assert.deepEqual(ok<PaperFile>(JSON.parse(cliJson.stdout)), httpFile);
  const outPath = join(directory, 'contract-out.pdf');
  const cliOut = await run(process.execPath, [...cliArgs, '--out', outPath], { cwd: root });
  const cliReceipt = ok<Omit<PaperFile, 'bytesBase64'> & { path: string }>(JSON.parse(cliOut.stdout));
  assert.equal(cliReceipt.sha256, httpFile.sha256);
  assert.equal(cliReceipt.byteLength, httpFile.byteLength);
  assert.equal(hash(readFileSync(outPath)), httpFile.sha256);

  // MCP paper_contract
  const mcpRead = await client.callTool({ name: 'paper_contract', arguments: { jobId } });
  assert.equal(mcpRead.isError, false);
  assert.deepEqual(ok<PaperFile>(mcpRead.structuredContent as OperationAnswer), httpFile);

  // Existing signing path stays untouched and works normally.
  bookRev = ok<{ revision: number }>(call('contract.record_signed', {
    jobId,
    baseRevision: bookRev,
    requestId: 'sign-rev1',
    signedBy: 'Łukasz Dvořák',
    signedOn: '2026-12-02',
  })).revision;
  assert.equal(ok<{ data: { status: string } }>(call('contract.read', { jobId })).data.status, 'signed_copy_pending');

  // Unlock -> default paper.contract refuses 409 estimate_unlocked, contract.keep_paper refuses 409 estimate_unlocked,
  // while explicit revision read still serves rev1's kept contract!
  bookRev = ok<{ revision: number }>(call('estimate.unlock', {
    jobId,
    baseRevision: bookRev,
    requestId: 'unlock-1',
    reason: 'Update scope for second acceptance',
  })).revision;
  const unlockedRead = call('paper.contract', { jobId });
  assert.equal(unlockedRead.ok, false);
  assert.equal(unlockedRead.error.code, 'estimate_unlocked');
  assert.equal(httpStatus(unlockedRead), 409);

  const unlockedKeep = call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-while-unlocked',
    estimateRevision: rev1,
    packetDigest: lock1.packet.digest,
  });
  assert.equal(unlockedKeep.ok, false);
  assert.equal(unlockedKeep.error.code, 'estimate_unlocked');
  assert.equal(httpStatus(unlockedKeep), 409);

  const historicalRev1 = ok<ContractPaperResponse>(call('paper.contract', { jobId, revision: rev1, preview: true }));
  assert.equal(historicalRev1.sha256, httpFile.sha256);
  assert.equal(historicalRev1.currentAcceptance, false);
  assert.equal(historicalRev1.kept, true);

  // Edit overview -> accept rev2 WITH frozen nonblank contract.terms (which now contains customer literal text),
  // THEN replace contract.terms with SAMPLE wording in Settings -> keep rev2 with DEFAULT projectName (= siteLabel)!
  const rev2 = ok<{ revision: number }>(call('proposal.set_overview', {
    jobId,
    baseRevision: rev1,
    requestId: 'rev2-overview',
    overview: 'Updated second-acceptance scope.',
  })).revision;
  wordingRev = ok<{ revision: number }>(call('documents.load_wording', {
    baseRevision: wordingRev,
    requestId: 'rev2-frozen-terms',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic legal pack rev2',
      sample: false,
      papers: {
        'contract.terms': { body: 'Frozen rev2 terms for {customer} totaling {contractAmount}.' },
      },
    },
  })).revision;
  loadSyntheticNoticeForm(call);
  bookRev = ok<{ revision: number }>(call('estimate.accept', { jobId, requestId: 'accept-2', estimateRevision: rev2 })).revision;
  const lock2 = ok<{ acceptedRevision: number; packet: { digest: string; contract: { wording: string } } }>(call('estimate.lock_status', { jobId }));
  assert.equal(lock2.acceptedRevision, rev2);
  assert.match(lock2.packet.contract.wording, /^Frozen rev2 terms for Łukasz Dvořák \/ 王小明 totaling \$/);

  // Replace contract.terms in Settings with SAMPLE wording AFTER acceptance -> frozen nonblank packet.contract.wording MUST still win!
  wordingRev = ok<{ revision: number }>(call('documents.load_wording', {
    baseRevision: wordingRev,
    requestId: 'post-accept-sample-terms',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Sample override',
      sample: true,
      papers: { 'contract.terms': { body: 'SAMPLE REPLACEMENT TERMS MUST BE IGNORED.' } },
    },
  })).revision;
  loadSyntheticNoticeForm(call);

  // Stale UI passing rev1's estimateRevision/packetDigest is refused (409) without altering rev1 or rev2!
  const staleOldAcceptanceKeep = call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'stale-old-keep',
    estimateRevision: rev1,
    packetDigest: lock1.packet.digest,
  });
  assert.equal(staleOldAcceptanceKeep.ok, false);
  assert.equal(staleOldAcceptanceKeep.error.code, 'estimate_revision_changed');
  assert.equal(httpStatus(staleOldAcceptanceKeep), 409);

  // Keep rev2 omitting projectName -> defaults to siteLabel, preserves frozen rev2 terms, ignores sample contract.terms!
  const kept2 = ok<KeepContractWriteResponse>(call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-rev2-default-name',
    estimateRevision: rev2,
    packetDigest: lock2.packet.digest,
  }));
  assert.equal(kept2.data.projectName, '204 Maple Terrace, Sampletown, WA');
  assert.notEqual(kept2.data.paper.sha256, kept1.data.paper.sha256);

  const readRev2 = ok<ContractPaperResponse>(call('paper.contract', { jobId, preview: true }));
  assert.equal(readRev2.sha256, kept2.data.paper.sha256);
  assert.equal(readRev2.revision, rev2);
  assert.equal(readRev2.currentAcceptance, true);
  assert.equal(readRev2.readiness?.customerReady, true);
  assert.equal(readRev2.readiness?.sample, false);
  const rev2Text = JSON.stringify(readRev2.preview?.contract);
  assert.match(rev2Text, /Frozen rev2 terms for Łukasz Dvořák \/ 王小明/);
  assert.doesNotMatch(rev2Text, /SAMPLE REPLACEMENT TERMS/);

  // Prior rev1 kept contract and both kept proposals remain completely intact and readable!
  assert.equal(ok<PaperFile>(call('paper.contract', { jobId, revision: rev1 })).sha256, httpFile.sha256);
  assert.equal(ok<PaperFile>(call('paper.estimate', { jobId, revision: rev1 })).sha256, proposal1.sha256);
  // Original MCP requestId replay still returns rev1's exact original receipt even after rev2 was accepted and kept!
  const lateReplay = await client.callTool({ name: 'contract_keep_paper', arguments: keepRequest });
  assert.equal(lateReplay.isError, false);
  assert.deepEqual(ok<KeepContractWriteResponse>(lateReplay.structuredContent as OperationAnswer).data, kept1.data);
});

test('Cost-Plus contract keeps cleanly while mixed-pricing, Cost-Plus allowances, and ambiguous-fee acceptances stay explicitly refused', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-contract-pricing-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => fixedNow, () => fixedToday);

  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'biz', business: syntheticContractBusiness }));
  ok(call('documents.load_wording', { baseRevision: 1, requestId: 'words', pack: fullWordingPack() }));
  loadSyntheticNoticeForm(call);

  // 1. Uniform-fee Cost-Plus keeps and reads cleanly with distinct Cost-Plus cover.
  const cpJob = 'SYN-CP-OK';
  createReadyEstimate(call, cpJob, { includeAllowance: false, uniformMarkupBps: 1850 });
  ok(call('estimate.accept', { jobId: cpJob, requestId: 'acc-cp', pricing: 'cost_plus', contingencyCents: 0 }));
  const cpLock = ok<{ acceptedRevision: number; packet: { digest: string } }>(call('estimate.lock_status', { jobId: cpJob }));
  const cpBookRev = ok<{ revision: number }>(call('draws.get_book', { jobId: cpJob })).revision;
  const cpKept = ok<KeepContractWriteResponse>(call('contract.keep_paper', {
    jobId: cpJob,
    baseRevision: cpBookRev,
    requestId: 'keep-cp',
    estimateRevision: cpLock.acceptedRevision,
    packetDigest: cpLock.packet.digest,
  }));
  const cpRead = ok<ContractPaperResponse>(call('paper.contract', { jobId: cpJob, preview: true }));
  assert.equal(cpRead.sha256, cpKept.data.paper.sha256);
  assert.equal(cpRead.preview?.acceptance.pricingKind, 'cost_plus');
  assert.equal(cpRead.preview?.title, 'Cost-plus agreement');

  // 2. Mixed fixed-price + Cost-Plus refused cleanly on both preview and keep.
  const mixedJob = 'SYN-MIXED';
  const { firstLineId } = createReadyEstimate(call, mixedJob, { includeAllowance: false });
  ok(call('estimate.accept', { jobId: mixedJob, requestId: 'acc-mix', pricing: 'fixed_price', costPlus: { lineIds: [firstLineId] }, contingencyCents: 0 }));
  const mixLock = ok<{ acceptedRevision: number; packet: { digest: string } }>(call('estimate.lock_status', { jobId: mixedJob }));
  const mixRev = ok<{ revision: number }>(call('draws.get_book', { jobId: mixedJob })).revision;
  for (const ans of [
    call('paper.contract', { jobId: mixedJob, preview: true }),
    call('contract.keep_paper', { jobId: mixedJob, baseRevision: mixRev, requestId: 'k-mix', estimateRevision: mixLock.acceptedRevision, packetDigest: mixLock.packet.digest }),
  ]) {
    assert.equal(ans.ok, false);
    assert.equal(ans.error.code, 'mixed_pricing_unsupported');
    assert.equal(httpStatus(ans), 422);
  }

  // 3. Cost-Plus with allowances refused cleanly.
  const cpAllowJob = 'SYN-CP-ALLOW';
  createReadyEstimate(call, cpAllowJob, { includeAllowance: true, uniformMarkupBps: 1800 });
  ok(call('estimate.accept', { jobId: cpAllowJob, requestId: 'acc-cpa', pricing: 'cost_plus', contingencyCents: 0 }));
  const cpaLock = ok<{ acceptedRevision: number; packet: { digest: string } }>(call('estimate.lock_status', { jobId: cpAllowJob }));
  const cpaRev = ok<{ revision: number }>(call('draws.get_book', { jobId: cpAllowJob })).revision;
  const cpaKeep = call('contract.keep_paper', {
    jobId: cpAllowJob, baseRevision: cpaRev, requestId: 'k-cpa', estimateRevision: cpaLock.acceptedRevision, packetDigest: cpaLock.packet.digest,
  });
  assert.equal(cpaKeep.ok, false);
  assert.equal(cpaKeep.error.code, 'cost_plus_allowances_unsupported');
  assert.equal(httpStatus(cpaKeep), 422);

  // 4. Cost-Plus with ambiguous multi-rate fees refused cleanly.
  const cpVaryJob = 'SYN-CP-VARY';
  createReadyEstimate(call, cpVaryJob, { includeAllowance: false, uniformMarkupBps: 1500, varyingSecondLineMarkupBps: 2200 });
  ok(call('estimate.accept', { jobId: cpVaryJob, requestId: 'acc-cpv', pricing: 'cost_plus', contingencyCents: 0 }));
  const cpvLock = ok<{ acceptedRevision: number; packet: { digest: string } }>(call('estimate.lock_status', { jobId: cpVaryJob }));
  const cpvRev = ok<{ revision: number }>(call('draws.get_book', { jobId: cpVaryJob })).revision;
  const cpvKeep = call('contract.keep_paper', {
    jobId: cpVaryJob, baseRevision: cpvRev, requestId: 'k-cpv', estimateRevision: cpvLock.acceptedRevision, packetDigest: cpvLock.packet.digest,
  });
  assert.equal(cpvKeep.ok, false);
  assert.equal(cpvKeep.error.code, 'cost_plus_fee_ambiguous');
  assert.equal(httpStatus(cpvKeep), 422);
  assert.deepEqual(cpvKeep.error.details?.markupBpsRates, [1500, 2200]);
});

test('corrupted or missing kept contract files refuse without rebuilding, and failed writes leave saved work untouched and unreturned', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-contract-failure-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => fixedNow, () => fixedToday);

  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'biz', business: syntheticContractBusiness }));
  ok(call('documents.load_wording', { baseRevision: 1, requestId: 'words', pack: fullWordingPack() }));
  loadSyntheticNoticeForm(call);

  const jobId = 'SYN-FAIL-1';
  createReadyEstimate(call, jobId, { includeAllowance: false });
  ok(call('estimate.accept', { jobId, requestId: 'acc', pricing: 'fixed_price', contingencyCents: 0 }));
  const lock = ok<{ acceptedRevision: number; packet: { digest: string } }>(call('estimate.lock_status', { jobId }));
  const proposal = ok<PaperFile>(call('paper.estimate', { jobId }));
  const bookRev = ok<{ revision: number }>(call('draws.get_book', { jobId })).revision;

  // 1. Simulated Windows EBUSY while publishing paper/<sha>/ -> 503 paper_not_saved, draws.json untouched, staging dir cleaned up.
  const drawsBefore = readFileSync(join(directory, 'draws.json'));
  const realRename = fs.renameSync;
  let held = true;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (held && String(from).includes('.staging-') && String(to).startsWith(join(directory, 'paper'))) {
      throw Object.assign(new Error('synthetic EBUSY publishing contract'), { code: 'EBUSY', syscall: 'rename' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const busyKeep = call('contract.keep_paper', {
      jobId,
      baseRevision: bookRev,
      requestId: 'keep-retryable',
      estimateRevision: lock.acceptedRevision,
      packetDigest: lock.packet.digest,
    });
    assert.equal(busyKeep.ok, false);
    assert.equal(busyKeep.error.code, 'paper_not_saved');
    assert.equal(httpStatus(busyKeep), 503);
    assert.deepEqual(readFileSync(join(directory, 'draws.json')), drawsBefore);
    assert.deepEqual(readdirSync(join(directory, 'paper')), [proposal.sha256], 'only the accepted proposal remains; staging dir was cleaned');
  } finally {
    held = false;
    stub.mock.restore();
    syncBuiltinESMExports();
  }

  // 2. Simulated failure saving draws.json AFTER paper/<contractSha>/ was canonically published:
  //    - Unreferenced paper/<contractSha>/ remains on disk (cannot overwrite proposal or any saved work)
  //    - paper.contract STILL returns 404 paper_not_kept (uncommitted artifact is never returned!)
  //    - Retrying the EXACT same requestId reuses the verified canonical pair and commits cleanly!
  // Each Draws save creates its own stage `draws.json.<uuid>.tmp`; fail creating it the way a folder at that name would.
  const realOpen = fs.openSync;
  const stageBlocked = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (/^draws\.json\.[0-9a-f-]{36}\.tmp$/.test(String(args[0]).split(/[\\/]/).pop()!)) {
      throw Object.assign(new Error('synthetic EISDIR creating the draws.json stage'), { code: 'EISDIR' });
    }
    return realOpen(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => call('contract.keep_paper', {
        jobId,
        baseRevision: bookRev,
        requestId: 'keep-retryable',
        estimateRevision: lock.acceptedRevision,
        packetDigest: lock.packet.digest,
      }),
      { code: 'EISDIR' },
    );
  } finally {
    stageBlocked.mock.restore();
    syncBuiltinESMExports();
  }
  const paperDirsAfterCrash = readdirSync(join(directory, 'paper')).sort();
  assert.equal(paperDirsAfterCrash.length, 2, 'unreferenced canonical contract dir remains beside proposal');
  assert.deepEqual(readFileSync(join(directory, 'draws.json')), drawsBefore, 'draws.json was not overwritten');
  const readAfterCrash = call('paper.contract', { jobId });
  assert.equal(readAfterCrash.ok, false);
  assert.equal(readAfterCrash.error.code, 'paper_not_kept', 'uncommitted contract bytes are never returned');
  assert.equal(httpStatus(readAfterCrash), 404);
  assert.equal(ok<PaperFile>(call('paper.estimate', { jobId })).sha256, proposal.sha256, 'proposal bytes untouched');

  // Retry exact same requestId -> commits cleanly and returns exact kept contract!
  const kept = ok<KeepContractWriteResponse>(call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-retryable',
    estimateRevision: lock.acceptedRevision,
    packetDigest: lock.packet.digest,
  }));
  const contractSha = kept.data.paper.sha256;
  assert.ok(paperDirsAfterCrash.includes(contractSha), 'reused the exact verified canonical pair');
  assert.equal(ok<PaperFile>(call('paper.contract', { jobId })).sha256, contractSha);

  // 3. Corrupted PDF, corrupted metadata, wrong layout, missing PDF, and proposal-reference mismatch all refuse 500 paper_file_damaged WITHOUT rebuilding!
  const pdfPath = join(directory, 'paper', contractSha, 'file.pdf');
  const metaPath = join(directory, 'paper', contractSha, 'file.json');
  const origPdf = readFileSync(pdfPath);
  const origMeta = readFileSync(metaPath);

  const mutatedPdf = Buffer.from(origPdf);
  mutatedPdf[mutatedPdf.length - 2] ^= 1;
  writeFileSync(pdfPath, mutatedPdf);
  for (const withPreview of [false, true]) {
    const damaged = call('paper.contract', { jobId, ...(withPreview ? { preview: true } : {}) });
    assert.equal(damaged.ok, false);
    assert.equal(damaged.error.code, 'paper_file_damaged');
    assert.equal(httpStatus(damaged), 500);
  }
  assert.deepEqual(readFileSync(pdfPath), mutatedPdf, 'corrupted PDF must not be rebuilt');
  writeFileSync(pdfPath, origPdf);

  // Missing PDF refuses without rebuilding.
  rmSync(pdfPath);
  const missingPdf = call('paper.contract', { jobId });
  assert.equal(missingPdf.ok, false);
  assert.equal(missingPdf.error.code, 'paper_file_damaged');
  assert.equal(httpStatus(missingPdf), 500);
  assert.equal(existsSync(pdfPath), false, 'missing PDF must not be rebuilt');
  writeFileSync(pdfPath, origPdf);

  // Wrong layout in file.json refuses 500 paper_file_damaged.
  const wrongLayout = JSON.parse(origMeta.toString('utf8'));
  wrongLayout.layout = { name: 'contract-packet', version: 1 };
  writeFileSync(metaPath, JSON.stringify(wrongLayout) + '\n');
  const badLayoutRead = call('paper.contract', { jobId });
  assert.equal(badLayoutRead.ok, false);
  assert.equal(badLayoutRead.error.code, 'paper_file_damaged');
  assert.equal(httpStatus(badLayoutRead), 500);
  writeFileSync(metaPath, origMeta);

  // Restored original files read cleanly again.
  assert.equal(ok<PaperFile>(call('paper.contract', { jobId })).sha256, contractSha);
});
