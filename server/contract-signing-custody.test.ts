import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { after as noticeFormAfter, before as noticeFormBefore } from 'node:test';

useSyntheticNoticeForm({ before: noticeFormBefore, after: noticeFormAfter });

const actor = { kind: 'agent', label: 'Synthetic signing custody test' } as const;
const fixedNow = '2026-12-03T16:00:00.000Z';
const fixedToday = '2026-12-03';
const png1x1A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const png1x1B = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) {
    assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  }
  return answer.result as T;
}

function wordingPack(termsBody = syntheticContractWording.terms.body) {
  return {
    schema: 'wording-pack/v1',
    source: 'Synthetic legal pack',
    sample: false,
    papers: {
      'contract.terms': { body: termsBody },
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

function setupContractReadyStore(directory: string, jobId: string) {
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => fixedNow, () => fixedToday);

  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  ok(call('billing.update_settings', {
    baseRevision: settings.revision,
    requestId: `biz-${jobId}`,
    business: {
      name: syntheticContractBusiness.name,
      address: syntheticContractBusiness.address,
      phone: syntheticContractBusiness.phone,
      email: syntheticContractBusiness.email,
      website: syntheticContractBusiness.website,
      signerName: syntheticContractBusiness.signerName,
      signerTitle: syntheticContractBusiness.signerTitle,
      contractorRegistrationNumber: syntheticContractBusiness.contractorRegistrationNumber,
      contractorRegistrationExpirationDate: syntheticContractBusiness.contractorRegistrationExpirationDate,
      contractorBondOrDepositCents: syntheticContractBusiness.contractorBondOrDepositCents,
    },
  }));
  const afterBiz = ok<{ revision: number }>(call('billing.get_settings'));
  ok(call('billing.set_logo', {
    baseRevision: afterBiz.revision,
    requestId: `logo-${jobId}`,
    document: { fileName: 'logo-a.png', mediaType: 'image/png' },
    documentBase64: png1x1A,
  }));
  const wording = ok<{ revision: number }>(call('documents.wording_status'));
  ok(call('documents.load_wording', {
    baseRevision: wording.revision,
    requestId: `wording-${jobId}`,
    pack: wordingPack(),
  }));
  loadSyntheticNoticeForm(call);

  ok(call('job.create', { jobId, customerName: 'Synthetic Family', siteLabel: '742 Cedar Lane' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: `start-${jobId}` })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_default_markup', { jobId, baseRevision: rev, requestId: `mu-${jobId}`, markupBps: 2000 })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: `tax-${jobId}`, taxRateBps: 850 })).revision;
  const est = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  const lineRows = est.rows.filter((r): r is { kind: 'line'; lineId: string } => r.kind === 'line' && typeof r.lineId === 'string');
  for (const [i, row] of lineRows.entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `qty-${jobId}-${i}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  return { store, call, estimateRevision: rev };
}

test('contract.record_signed binds verified kept contract paper, preserves it across attach/void, gates Draw issue, and survives later Settings/wording edits', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-contract-signing-custody-'));
  try {
    const jobId = 'synthetic-signing-custody';
    const { store, call, estimateRevision } = setupContractReadyStore(directory, jobId);

    const accepted = ok<{ revision: number }>(call('estimate.accept', {
      jobId,
      estimateRevision,
      requestId: 'accept-1',
    }));
    const lock1 = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId }));
    const packetDigest = lock1.packet.digest;
    const proposalBefore = ok<PaperFile>(call('paper.estimate', { jobId, revision: estimateRevision }));

    const kept = ok<{
      revision: number;
      data: {
        estimateRevision: number;
        packetDigest: string;
        projectName: string;
        paper: { sha256: string; previewSha256: string };
      };
    }>(call('contract.keep_paper', {
      jobId,
      baseRevision: accepted.revision,
      requestId: 'keep-1',
      estimateRevision,
      packetDigest,
      projectName: 'Synthetic Cedar Residence Remodel',
    }));

    // Draw draft exists and is blocked by contract_not_signed until signing is recorded.
    const drawId = 'draw-1';
    const draft = ok<{ revision: number }>(call('draws.create_draft', {
      jobId,
      baseRevision: kept.revision,
      requestId: 'draw-draft-1',
      drawId,
    }));
    const book = ok<{ book?: { lines: Array<{ lineId?: string; id?: string }> }; lines?: Array<{ lineId?: string; id?: string }>; data?: { book?: { lines: Array<{ lineId?: string; id?: string }> } } }>(
      call('draws.get_book', { jobId }),
    );
    const firstLine = (book.data?.book?.lines ?? book.book?.lines ?? book.lines ?? [])[0]!;
    const firstLineId = firstLine.lineId ?? firstLine.id!;
    const billed = ok<{ revision: number }>(call('draws.set_line_amount', {
      jobId,
      baseRevision: draft.revision,
      requestId: 'draw-bill-1',
      drawId,
      lineId: firstLineId,
      currentCents: 1000,
    }));
    const preSignIssue = call('draws.issue_draw', {
      jobId,
      baseRevision: billed.revision,
      requestId: 'draw-issue-pre',
      drawId,
    });
    assert.equal(preSignIssue.ok, false);
    if (!preSignIssue.ok) assert.equal(preSignIssue.error.code, 'contract_not_signed');

    // Mismatched contractPaperSha256 or packetDigest is refused before saving.
    const badPaper = call('contract.record_signed', {
      jobId,
      baseRevision: billed.revision,
      requestId: 'sign-bad-sha',
      estimateRevision,
      packetDigest,
      contractPaperSha256: '0'.repeat(64),
      signedBy: 'Synthetic Owner',
      signedOn: fixedToday,
    });
    assert.equal(badPaper.ok, false);
    if (!badPaper.ok) {
      assert.equal(badPaper.error.code, 'estimate_revision_changed');
      assert.equal(httpStatus(badPaper), 409);
    }
    const badDigest = call('contract.record_signed', {
      jobId,
      baseRevision: billed.revision,
      requestId: 'sign-bad-digest',
      estimateRevision,
      packetDigest: 'f'.repeat(64),
      contractPaperSha256: kept.data.paper.sha256,
      signedBy: 'Synthetic Owner',
      signedOn: fixedToday,
    });
    assert.equal(badDigest.ok, false);
    if (!badDigest.ok) {
      assert.equal(badDigest.error.code, 'estimate_revision_changed');
      assert.equal(httpStatus(badDigest), 409);
    }

    // Valid signing binds signing.contractPaper and replays cleanly by requestId.
    const signInput = {
      jobId,
      baseRevision: billed.revision,
      requestId: 'sign-1',
      estimateRevision,
      packetDigest,
      contractPaperSha256: kept.data.paper.sha256,
      signedBy: 'Synthetic Owner',
      signedOn: fixedToday,
    };
    const signed = ok<{
      revision: number;
      replayed: boolean;
      data: { signing: { signingId: string; contractPaper?: { sha256: string; previewSha256: string } } };
    }>(call('contract.record_signed', signInput));
    assert.equal(signed.replayed, false);
    assert.deepEqual(signed.data.signing.contractPaper, kept.data.paper);

    const replayed = ok<{
      revision: number;
      replayed: boolean;
      data: { signing: { signingId: string; contractPaper?: { sha256: string; previewSha256: string } } };
    }>(call('contract.record_signed', signInput));
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.data.signing.signingId, signed.data.signing.signingId);
    assert.deepEqual(replayed.data.signing.contractPaper, kept.data.paper);

    // Attaching a signed copy later preserves signing.contractPaper.
    const copyBytes = Buffer.from('%PDF-1.4\n% synthetic signed copy\n', 'utf8');
    const attached = ok<{
      revision: number;
      data: { signing: { signingId: string; contractPaper?: { sha256: string; previewSha256: string } } };
    }>(call('contract.attach_signed_copy', {
      jobId,
      baseRevision: signed.revision,
      requestId: 'attach-1',
      document: { fileName: 'signed-contract.pdf', mediaType: 'application/pdf' },
      documentBase64: copyBytes.toString('base64'),
    }));
    assert.deepEqual(attached.data.signing.contractPaper, kept.data.paper);

    // Draw issue now succeeds once signed.
    const issued = ok<{ revision: number }>(call('draws.issue_draw', {
      jobId,
      baseRevision: attached.revision,
      requestId: 'draw-issue-1',
      drawId,
    }));
    assert.ok(issued.revision > attached.revision);

    // Voiding preserves signing.contractPaper and allows reading the voided signed copy by signingId.
    const voided = ok<{
      revision: number;
      data: { signing: { signingId: string; void?: { reason: string }; contractPaper?: { sha256: string; previewSha256: string } } };
    }>(call('contract.void_signing', {
      jobId,
      baseRevision: issued.revision,
      requestId: 'void-1',
      reason: 'Synthetic superseded copy',
    }));
    assert.equal(voided.data.signing.void?.reason, 'Synthetic superseded copy');
    assert.deepEqual(voided.data.signing.contractPaper, kept.data.paper);

    const readVoidCopy = ok<{ data: { signingId: string; bytesBase64: string } }>(call('contract.read_signed_copy', {
      jobId,
      signingId: signed.data.signing.signingId,
    }));
    assert.equal(readVoidCopy.data.signingId, signed.data.signing.signingId);
    assert.equal(readVoidCopy.data.bytesBase64, copyBytes.toString('base64'));

    // Later Settings, logo, and wording changes never alter kept contract or standalone proposal PDF bytes.
    const curSettings = ok<{ revision: number }>(call('billing.get_settings'));
    ok(call('billing.update_settings', {
      baseRevision: curSettings.revision,
      requestId: 'biz-edit-after',
      business: { name: 'Changed Synthetic Builders LLC', signerName: 'Different Signer' },
    }));
    const curSettings2 = ok<{ revision: number }>(call('billing.get_settings'));
    ok(call('billing.set_logo', {
      baseRevision: curSettings2.revision,
      requestId: 'logo-edit-after',
      document: { fileName: 'logo-b.png', mediaType: 'image/png' },
      documentBase64: png1x1B,
    }));
    const curWording = ok<{ revision: number }>(call('documents.wording_status'));
    ok(call('documents.load_wording', {
      baseRevision: curWording.revision,
      requestId: 'wording-edit-after',
      pack: wordingPack('Completely changed synthetic legal terms.'),
    }));
    loadSyntheticNoticeForm(call);

    const keptAfter = ok<PaperFile>(call('paper.contract', { jobId, revision: estimateRevision }));
    assert.equal(keptAfter.sha256, kept.data.paper.sha256);
    const proposalAfter = ok<PaperFile>(call('paper.estimate', { jobId, revision: estimateRevision }));
    assert.equal(proposalAfter.sha256, proposalBefore.sha256);
    assert.equal(proposalAfter.bytesBase64, proposalBefore.bytesBase64);

    // Ensure Draws store never mutated prior packet digest.
    const lock = ok<{ packet: { digest: string }; contractPaper: { sha256: string } | null; contractProjectName: string | null }>(
      call('estimate.lock_status', { jobId }),
    );
    assert.equal(lock.packet.digest, packetDigest);
    assert.equal(lock.contractPaper?.sha256, kept.data.paper.sha256);
    assert.equal(lock.contractProjectName, 'Synthetic Cedar Residence Remodel');
    void store;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('stale same-revision reacceptance refuses signing and historical paper.contract reads earlier packet by packetDigest while default returns latest', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-contract-same-rev-'));
  try {
    const jobId = 'synthetic-same-rev';
    const { call, estimateRevision } = setupContractReadyStore(directory, jobId);

    // First acceptance + keep + sign with copy.
    const accept1 = ok<{ revision: number }>(call('estimate.accept', {
      jobId,
      estimateRevision,
      requestId: 'accept-1',
    }));
    const digest1 = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;
    const keep1 = ok<{ revision: number; data: { paper: { sha256: string } } }>(call('contract.keep_paper', {
      jobId,
      baseRevision: accept1.revision,
      requestId: 'keep-1',
      estimateRevision,
      packetDigest: digest1,
      projectName: 'Synthetic Phase One Contract',
    }));
    const copy1 = Buffer.from('%PDF-1.4\n% signed-copy-1\n', 'utf8');
    const sign1 = ok<{ revision: number; data: { signing: { signingId: string } } }>(call('contract.record_signed', {
      jobId,
      baseRevision: keep1.revision,
      requestId: 'sign-1',
      estimateRevision,
      packetDigest: digest1,
      contractPaperSha256: keep1.data.paper.sha256,
      signedBy: 'Synthetic Signer One',
      signedOn: fixedToday,
      document: { fileName: 'signed-1.pdf', mediaType: 'application/pdf' },
      documentBase64: copy1.toString('base64'),
    }));

    // Unlock, change wording (same estimateRevision!), reaccept, and keep a second contract.
    ok<{ revision: number }>(call('estimate.unlock', {
      jobId,
      baseRevision: sign1.revision,
      requestId: 'unlock-1',
      reason: 'Synthetic wording update',
    }));
    const wording = ok<{ revision: number }>(call('documents.wording_status'));
    ok(call('documents.load_wording', {
      baseRevision: wording.revision,
      requestId: 'wording-2',
      pack: wordingPack('Updated synthetic contract terms for same-revision reacceptance.'),
    }));
    loadSyntheticNoticeForm(call);
    const accept2 = ok<{ revision: number }>(call('estimate.accept', {
      jobId,
      estimateRevision,
      requestId: 'accept-2',
    }));
    const digest2 = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;
    assert.notEqual(digest2, digest1);

    const keep2 = ok<{ revision: number; data: { paper: { sha256: string } } }>(call('contract.keep_paper', {
      jobId,
      baseRevision: accept2.revision,
      requestId: 'keep-2',
      estimateRevision,
      packetDigest: digest2,
      projectName: 'Synthetic Phase Two Contract',
    }));
    assert.notEqual(keep2.data.paper.sha256, keep1.data.paper.sha256);

    // Stale signing attempt carrying rev + old packetDigest/contractPaperSha256 is refused and writes nothing.
    const staleSign = call('contract.record_signed', {
      jobId,
      baseRevision: keep2.revision,
      requestId: 'sign-stale',
      estimateRevision,
      packetDigest: digest1,
      contractPaperSha256: keep1.data.paper.sha256,
      signedBy: 'Synthetic Stale Signer',
      signedOn: fixedToday,
    });
    assert.equal(staleSign.ok, false);
    if (!staleSign.ok) {
      assert.equal(staleSign.error.code, 'estimate_revision_changed');
      assert.equal(httpStatus(staleSign), 409);
    }
    const standingAfterStale = ok<{ data: { status: string }; revision: number }>(call('contract.read', { jobId }));
    assert.equal(standingAfterStale.data.status, 'needs_signature');
    assert.equal(standingAfterStale.revision, keep2.revision);

    // Implicit reads return latest (accept2 / keep2).
    const latestDefault = ok<PaperFile & { packetDigest: string; projectName: string }>(
      call('paper.contract', { jobId, preview: true }),
    );
    assert.equal(latestDefault.sha256, keep2.data.paper.sha256);
    assert.equal(latestDefault.packetDigest, digest2);
    assert.equal(latestDefault.projectName, 'Synthetic Phase Two Contract');

    const latestByRev = ok<PaperFile & { packetDigest: string }>(
      call('paper.contract', { jobId, revision: estimateRevision, preview: true }),
    );
    assert.equal(latestByRev.sha256, keep2.data.paper.sha256);
    assert.equal(latestByRev.packetDigest, digest2);

    // Historical reads by packetDigest (with or without revision) return the exact superseded contract (accept1 / keep1).
    const priorByRevAndDigest = ok<PaperFile & { packetDigest: string; projectName: string; currentAcceptance: boolean }>(
      call('paper.contract', { jobId, revision: estimateRevision, packetDigest: digest1, preview: true }),
    );
    assert.equal(priorByRevAndDigest.sha256, keep1.data.paper.sha256);
    assert.equal(priorByRevAndDigest.packetDigest, digest1);
    assert.equal(priorByRevAndDigest.projectName, 'Synthetic Phase One Contract');
    assert.equal(priorByRevAndDigest.currentAcceptance, false);

    const priorByDigestOnly = ok<PaperFile & { packetDigest: string }>(
      call('paper.contract', { jobId, packetDigest: digest1, preview: true }),
    );
    assert.equal(priorByDigestOnly.sha256, keep1.data.paper.sha256);
    assert.equal(priorByDigestOnly.packetDigest, digest1);

    // Historical signed copy stays readable by signingId.
    const priorCopy = ok<{ data: { signingId: string; bytesBase64: string } }>(call('contract.read_signed_copy', {
      jobId,
      signingId: sign1.data.signing.signingId,
    }));
    assert.equal(priorCopy.data.signingId, sign1.data.signing.signingId);
    assert.equal(priorCopy.data.bytesBase64, copy1.toString('base64'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('corrupted kept contract bytes on disk refuse contract.record_signed with 500 paper_file_damaged and save nothing', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-contract-sign-damaged-'));
  try {
    const jobId = 'synthetic-sign-damaged';
    const { call, estimateRevision } = setupContractReadyStore(directory, jobId);

    const accepted = ok<{ revision: number }>(call('estimate.accept', {
      jobId,
      estimateRevision,
      requestId: 'accept-1',
    }));
    const packetDigest = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;
    const kept = ok<{ revision: number; data: { paper: { sha256: string } } }>(call('contract.keep_paper', {
      jobId,
      baseRevision: accepted.revision,
      requestId: 'keep-1',
      estimateRevision,
      packetDigest,
    }));

    // Corrupt kept contract PDF bytes on disk.
    const pdfPath = join(directory, 'paper', kept.data.paper.sha256, 'file.pdf');
    const bytes = readFileSync(pdfPath);
    bytes[bytes.length - 1] ^= 0xff;
    writeFileSync(pdfPath, bytes);

    const refused = call('contract.record_signed', {
      jobId,
      baseRevision: kept.revision,
      requestId: 'sign-damaged',
      estimateRevision,
      packetDigest,
      contractPaperSha256: kept.data.paper.sha256,
      signedBy: 'Synthetic Owner',
      signedOn: fixedToday,
    });
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.equal(refused.error.code, 'paper_file_damaged');
      assert.equal(httpStatus(refused), 500);
    }

    const standing = ok<{ data: { status: string; signings: unknown[] }; revision: number }>(call('contract.read', { jobId }));
    assert.equal(standing.data.status, 'not_signed');
    assert.equal(standing.revision, kept.revision);
    assert.equal(standing.data.signings.length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('legacy acceptance without kept proposal or kept contract continues to sign without contractPaper', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-contract-legacy-sign-'));
  try {
    const jobId = 'synthetic-legacy-sign';
    const { store, call, estimateRevision } = setupContractReadyStore(directory, jobId);
    const accepted = ok<{ revision: number }>(call('estimate.accept', {
      jobId,
      estimateRevision,
      requestId: 'accept-1',
    }));
    const packetDigest = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;

    // Simulate a legacy acceptance recorded before kept proposal/contract papers existed.
    const drawsPath = join(directory, 'draws.json');
    const raw = JSON.parse(readFileSync(drawsPath, 'utf8')) as {
      jobs: Record<string, { book: { acceptedPackets: Array<Record<string, unknown>> } }>;
    };
    delete raw.jobs[jobId]!.book.acceptedPackets[0]!.proposalPaper;
    delete raw.jobs[jobId]!.book.acceptedPackets[0]!.proposalLayout;
    delete raw.jobs[jobId]!.book.acceptedPackets[0]!.contractPaper;
    writeFileSync(drawsPath, JSON.stringify(raw, null, 2));
    const legacyStore = createJobStore(directory);
    void drawsStoreFor(legacyStore);
    const legacyCall = (name: string, input: Record<string, unknown> = {}) =>
      runOperation(legacyStore, name, input, actor, () => fixedNow, () => fixedToday);

    const signed = ok<{ revision: number; data: { signing: { signingId: string; contractPaper?: unknown } } }>(
      legacyCall('contract.record_signed', {
        jobId,
        baseRevision: accepted.revision,
        requestId: 'sign-legacy',
        estimateRevision,
        packetDigest,
        signedBy: 'Synthetic Legacy Customer',
        signedOn: fixedToday,
      }),
    );
    assert.equal(signed.data.signing.contractPaper, undefined);
    const standing = ok<{ data: { status: string } }>(legacyCall('contract.read', { jobId }));
    assert.equal(standing.data.status, 'signed_copy_pending');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('live unbound signing refuses contract.keep_paper with 409 contract_already_signed leaving storage untouched, while distinct same-revision acceptance and voided signing allow keep', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-contract-live-unbound-'));
  try {
    const jobId = 'synthetic-live-unbound';
    const { call, estimateRevision } = setupContractReadyStore(directory, jobId);

    const accept1 = ok<{ revision: number }>(call('estimate.accept', {
      jobId,
      estimateRevision,
      requestId: 'accept-unbound-1',
    }));
    const digest1 = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;

    // Record a live signing WITHOUT keeping a contract PDF first (CLI/MCP or legacy app signing).
    const copy1 = Buffer.from('%PDF-1.4\n% unbound signed copy\n', 'utf8');
    const signed1 = ok<{ revision: number; data: { signing: { signingId: string; contractPaper?: unknown } } }>(
      call('contract.record_signed', {
        jobId,
        baseRevision: accept1.revision,
        requestId: 'sign-unbound-1',
        estimateRevision,
        packetDigest: digest1,
        signedBy: 'Synthetic Unbound Signer',
        signedOn: fixedToday,
        document: { fileName: 'unbound-signed.pdf', mediaType: 'application/pdf' },
        documentBase64: copy1.toString('base64'),
      }),
    );
    assert.equal(signed1.data.signing.contractPaper, undefined);

    const drawsPath = join(directory, 'draws.json');
    const paperDir = join(directory, 'paper');
    const drawsBefore = readFileSync(drawsPath, 'utf8');
    const paperEntriesBefore = existsSync(paperDir) ? readdirSync(paperDir).sort() : [];

    // Attempting contract.keep_paper on that live-signed acceptance MUST refuse with 409 contract_already_signed
    // before creating any new paper artifact or draws.json journal entry.
    const refusedKeep = call('contract.keep_paper', {
      jobId,
      baseRevision: signed1.revision,
      requestId: 'keep-after-unbound-sign',
      estimateRevision,
      packetDigest: digest1,
      projectName: 'Should Never Keep',
    });
    assert.equal(refusedKeep.ok, false);
    if (!refusedKeep.ok) {
      assert.equal(refusedKeep.error.code, 'contract_already_signed');
      assert.equal(httpStatus(refusedKeep), 409);
    }
    assert.equal(readFileSync(drawsPath, 'utf8'), drawsBefore, 'draws.json must be byte-unchanged after refused keep');
    assert.deepEqual(
      existsSync(paperDir) ? readdirSync(paperDir).sort() : [],
      paperEntriesBefore,
      'paper/ must gain no artifact after refused keep',
    );

    // Same estimateRevision reaccepted under a DISTINCT packetDigest MUST NOT be caught by the unrelated signing on digest1.
    const unlocked = ok<{ revision: number }>(call('estimate.unlock', {
      jobId,
      baseRevision: signed1.revision,
      requestId: 'unlock-for-distinct-packet',
      reason: 'Synthetic wording change for distinct packet',
    }));
    const wording = ok<{ revision: number }>(call('documents.wording_status'));
    ok(call('documents.load_wording', {
      baseRevision: wording.revision,
      requestId: 'wording-distinct-packet',
      pack: wordingPack('Distinct synthetic contract terms for same-revision reacceptance.'),
    }));
    loadSyntheticNoticeForm(call);
    const accept2 = ok<{ revision: number }>(call('estimate.accept', {
      jobId,
      estimateRevision,
      requestId: 'accept-distinct-2',
    }));
    const digest2 = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;
    assert.notEqual(digest2, digest1);

    const kept2 = ok<{ revision: number; replayed: boolean; data: { paper: { sha256: string } } }>(
      call('contract.keep_paper', {
        jobId,
        baseRevision: accept2.revision,
        requestId: 'keep-distinct-2',
        estimateRevision,
        packetDigest: digest2,
        projectName: 'Synthetic Distinct Packet Contract',
      }),
    );
    assert.equal(kept2.replayed, false);
    assert.ok(kept2.data.paper.sha256);

    // Historical unbound signing and its signed copy stay intact and readable by signingId.
    const priorCopy = ok<{ data: { signingId: string; bytesBase64: string } }>(call('contract.read_signed_copy', {
      jobId,
      signingId: signed1.data.signing.signingId,
    }));
    assert.equal(priorCopy.data.signingId, signed1.data.signing.signingId);
    assert.equal(priorCopy.data.bytesBase64, copy1.toString('base64'));

    // Replaying the committed keep requestId AFTER signing digest2 still replays its exact receipt!
    const signed2 = ok<{ revision: number }>(call('contract.record_signed', {
      jobId,
      baseRevision: kept2.revision,
      requestId: 'sign-distinct-2',
      estimateRevision,
      packetDigest: digest2,
      contractPaperSha256: kept2.data.paper.sha256,
      signedBy: 'Synthetic Signer Two',
      signedOn: fixedToday,
    }));
    assert.ok(signed2.revision > kept2.revision);
    const replayedKeep2 = ok<{ revision: number; replayed: boolean; data: { paper: { sha256: string } } }>(
      call('contract.keep_paper', {
        jobId,
        baseRevision: accept2.revision,
        requestId: 'keep-distinct-2',
        estimateRevision,
        packetDigest: digest2,
        projectName: 'Synthetic Distinct Packet Contract',
      }),
    );
    assert.equal(replayedKeep2.replayed, true);
    assert.equal(replayedKeep2.data.paper.sha256, kept2.data.paper.sha256);

    // Voiding an unbound signing on a fresh job allows contract.keep_paper to proceed cleanly.
    const job2 = 'synthetic-void-then-keep';
    const { call: call2, estimateRevision: rev2 } = setupContractReadyStore(directory, job2);
    const a2 = ok<{ revision: number }>(call2('estimate.accept', { jobId: job2, estimateRevision: rev2, requestId: 'a2' }));
    const d2 = ok<{ packet: { digest: string } }>(call2('estimate.lock_status', { jobId: job2 })).packet.digest;
    const s2 = ok<{ revision: number }>(call2('contract.record_signed', {
      jobId: job2,
      baseRevision: a2.revision,
      requestId: 's2-unbound',
      estimateRevision: rev2,
      packetDigest: d2,
      signedBy: 'Synthetic Voided Signer',
      signedOn: fixedToday,
    }));
    const v2 = ok<{ revision: number }>(call2('contract.void_signing', {
      jobId: job2,
      baseRevision: s2.revision,
      requestId: 'v2-unbound',
      reason: 'Need kept contract PDF before re-signing',
    }));
    const k2 = ok<{ revision: number; data: { paper: { sha256: string } } }>(call2('contract.keep_paper', {
      jobId: job2,
      baseRevision: v2.revision,
      requestId: 'k2-after-void',
      estimateRevision: rev2,
      packetDigest: d2,
    }));
    assert.ok(k2.data.paper.sha256);
    void unlocked;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
