import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeGolden } from '../checks/paper-fixture.ts';
import { contractPacketLayout, type ContractPacketDocument } from '../src/documents/contract-packet.ts';
import { contractPaperLayout } from '../src/documents/contract-paper.ts';
import { paperLayouts } from '../src/documents/paper-layouts.ts';
import { proposalPaperLayout } from '../src/documents/proposal-paper.ts';
import { OperationFailure } from './catalog.ts';
import { httpStatus } from './operations.ts';
import { paperStore, previewDigest } from './paper-store.ts';
import type { PaperDescription } from '../src/documents/paper.ts';

test('kept PDFs deduplicate, reprint byte for byte and refuse missing or damaged bytes', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'projects-paper-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = paperStore(folder);
  const bytes = makeGolden();
  const info = { fileName: 'sample.pdf', layout: paperLayouts.letterheadCheck, madeAt: '2026-01-02T03:04:05Z' };
  const kept = store.keep(bytes, info);
  assert.deepEqual(store.keep(bytes, { ...info, madeAt: '2026-02-02T00:00:00Z' }), kept);
  assert.deepEqual(readdirSync(join(folder, 'paper')), [kept.sha256]);
  const file = store.read(kept.sha256);
  assert.deepEqual(Buffer.from(file.bytesBase64, 'base64'), Buffer.from(bytes));
  assert.deepEqual(file.layout, info.layout);
  assert.equal(kept.madeAt, info.madeAt);

  function check(error: unknown) {
    assert.ok(error instanceof OperationFailure);
    assert.equal(error.code, 'paper_file_damaged');
    assert.equal(error.details?.sha256, kept.sha256);
    assert.ok(error.message.includes(kept.sha256));
    assert.equal(httpStatus({ ok: false, operation: 'paper.letterhead', error }), 500);
    return true;
  }

  const path = join(folder, 'paper', kept.sha256, 'file.pdf');
  writeFileSync(path, Uint8Array.from(bytes, (value) => value ^ 1));
  assert.throws(() => store.read(kept.sha256), check);
  assert.throws(() => store.keep(bytes, info), check);
  unlinkSync(path);
  assert.throws(() => store.read(kept.sha256), check);
  assert.deepEqual(readdirSync(join(folder, 'paper', kept.sha256)), ['file.json']);
});

// ---------------------------------------------------------------------------------------------------------------
// Directory publication while Windows still holds a file inside the staged directory

const info = { fileName: 'synthetic.pdf', layout: paperLayouts.letterheadCheck, madeAt: '2026-01-02T03:04:05Z' };
/** A synthetic preview; the store keeps it beside the PDF and checks it by digest only. */
const preview = { synthetic: 'standalone invoice preview' } as unknown as PaperDescription;

function paperFolder(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'projects-paper-held-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return { folder, paper: join(folder, 'paper'), store: paperStore(folder) };
}

/** Count directory renames onto `destination()` and fail them while `decide` names a code. Other renames pass. */
function heldPublish(t: TestContext, destination: () => string, decide: (attempt: number) => string | null) {
  const rename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === destination()) {
      attempts += 1;
      const code = decide(attempts);
      if (code) throw Object.assign(new Error(`synthetic ${code} renaming a paper directory`), { code, syscall: 'rename' });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return { attempts: () => attempts };
}

const sha256Of = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`keep() held by ${code} on every attempt keeps saved paper, removes only its own stage, then saves once after release`, (t) => {
    const { paper, store } = paperFolder(t);
    const other = store.keep(Buffer.from('%PDF-1.4 synthetic other paper\n'), { ...info, fileName: 'other.pdf' });
    const otherBytes = readFileSync(join(paper, other.sha256, 'file.pdf'));
    const bytes = makeGolden();
    const sha256 = sha256Of(bytes);
    let held = true;
    const publish = heldPublish(t, () => join(paper, sha256), () => (held ? code : null));

    let thrown: unknown;
    assert.throws(() => store.keep(bytes, info), (error) => {
      thrown = error;
      return (error as NodeJS.ErrnoException).code === code && !(error instanceof OperationFailure);
    });
    assert.equal(publish.attempts(), 5, 'the bounded schedule');
    assert.ok(thrown);
    // Nothing canonical was published, the other saved paper is untouched and this call's stage is gone.
    assert.deepEqual(readdirSync(paper), [other.sha256]);
    assert.deepEqual(readFileSync(join(paper, other.sha256, 'file.pdf')), otherBytes);

    held = false;
    const kept = store.keep(bytes, info);
    assert.equal(kept.sha256, sha256);
    assert.equal(publish.attempts(), 6);
    assert.deepEqual(Buffer.from(store.read(sha256).bytesBase64, 'base64'), Buffer.from(bytes));
    assert.deepEqual(store.keep(bytes, info), kept, 'a repeat reuses the saved directory');
    assert.equal(publish.attempts(), 6);
    assert.deepEqual(readdirSync(paper).sort(), [other.sha256, sha256].sort());
  });
}

test('keep() held briefly is waited out and publishes the exact bytes once', (t) => {
  const { paper, store } = paperFolder(t);
  const bytes = makeGolden();
  const sha256 = sha256Of(bytes);
  const publish = heldPublish(t, () => join(paper, sha256), (attempt) => (attempt <= 2 ? 'EPERM' : null));
  const kept = store.keep(bytes, info);
  assert.equal(publish.attempts(), 3);
  assert.deepEqual(readdirSync(paper), [sha256]);
  const file = store.read(kept.sha256);
  assert.deepEqual(Buffer.from(file.bytesBase64, 'base64'), Buffer.from(bytes));
  assert.deepEqual([file.fileName, file.byteLength, file.layout], [info.fileName, bytes.length, info.layout]);
});

test('keep() gives another rename error one attempt and keeps its exact error', (t) => {
  const { paper, store } = paperFolder(t);
  const bytes = makeGolden();
  const failure = Object.assign(new Error('synthetic EIO renaming a paper directory'), { code: 'EIO' });
  const rename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === join(paper, sha256Of(bytes))) {
      attempts += 1;
      throw failure;
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(() => store.keep(bytes, info), (error) => error === failure);
  assert.equal(attempts, 1);
  assert.deepEqual(readdirSync(paper), []);
});

test('a failed stage cleanup after exhaustion keeps the primary error and leaves only its own stage', (t) => {
  const { paper, store } = paperFolder(t);
  const bytes = makeGolden();
  const sha256 = sha256Of(bytes);
  let held = true;
  heldPublish(t, () => join(paper, sha256), () => (held ? 'EBUSY' : null));
  const unlink = fs.unlinkSync;
  const cleanupError = Object.assign(new Error('synthetic EBUSY removing the stage'), { code: 'EBUSY' });
  const stub = t.mock.method(fs, 'unlinkSync', (path: fs.PathLike) => {
    if (held && String(path).includes(`.staging-${sha256}-`)) throw cleanupError;
    unlink(path);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(() => store.keep(bytes, info), (error) => error !== cleanupError && (error as NodeJS.ErrnoException).code === 'EBUSY'
    && (error as Error).message.includes('renaming a paper directory'));
  // Only its own scratch folder stays, with the owner record of the same attempt beside it (see paper-scratch).
  const left = readdirSync(paper).sort();
  assert.equal(left.length, 2);
  const uuid = new RegExp(`^\\.staging-${sha256}-([0-9a-f-]{36})$`).exec(left.find((name) => !name.startsWith('.staging-scratch+'))!)?.[1];
  assert.ok(uuid);
  assert.deepEqual(left, [`.staging-${sha256}-${uuid}`, `.staging-scratch+${uuid}`].sort());
  assert.equal(existsSync(join(paper, sha256)), false);

  held = false;
  assert.equal(store.keep(bytes, info).sha256, sha256);
  assert.deepEqual(Buffer.from(store.read(sha256).bytesBase64, 'base64'), Buffer.from(bytes));
});

test('a same-digest winner that appears during the hold is verified, and a damaged one is refused, never replaced', (t) => {
  const { folder, paper, store } = paperFolder(t);
  const bytes = makeGolden();
  const sha256 = sha256Of(bytes);
  const destination = join(paper, sha256);
  let mode: 'winner' | 'damaged' = 'winner';
  let plantAt = 2;
  const publish = heldPublish(t, () => destination, (attempt) => {
    if (attempt !== plantAt) return 'EPERM';
    // Another writer publishes first while this call waits.
    fs.mkdirSync(destination);
    writeFileSync(join(destination, 'file.pdf'), mode === 'winner' ? bytes : Buffer.from('damaged'));
    writeFileSync(join(destination, 'file.json'), JSON.stringify({ sha256, fileName: 'winner.pdf', layout: info.layout, madeAt: info.madeAt, mediaType: 'application/pdf', byteLength: bytes.length }));
    return 'EPERM';
  });
  const kept = store.keep(bytes, info);
  assert.equal(kept.fileName, 'winner.pdf', 'the verified winner is returned');
  assert.equal(publish.attempts(), 2, 'no attempt is made onto an existing destination');
  assert.deepEqual(readdirSync(paper), [sha256]);

  rmSync(destination, { recursive: true });
  mode = 'damaged';
  plantAt = publish.attempts() + 2;
  assert.throws(() => paperStore(folder).keep(bytes, info), (error) => error instanceof OperationFailure && error.code === 'paper_file_damaged');
  assert.equal(publish.attempts(), 4, 'no attempt is made onto the damaged destination');
  assert.deepEqual(readFileSync(join(destination, 'file.pdf')), Buffer.from('damaged'), 'the damaged winner is not overwritten');
  assert.deepEqual(readdirSync(paper), [sha256]);
});

function stagedInvoice(t: TestContext) {
  const { folder, paper, store } = paperFolder(t);
  const bytes = makeGolden();
  const kept = store.keep(bytes, { ...info, preview }, true);
  const reference = { sha256: kept.sha256, previewSha256: previewDigest(preview) };
  const staged = join(paper, `.staging-invoice-${kept.sha256}`);
  return { folder, paper, store, bytes, reference, staged, stagedBytes: readFileSync(join(staged, 'file.pdf')) };
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`publishInvoice() held by ${code} on every attempt keeps the committed stage recoverable, then publishes once after release`, (t) => {
    const { paper, store, bytes, reference, staged, stagedBytes } = stagedInvoice(t);
    let held = true;
    const publish = heldPublish(t, () => join(paper, reference.sha256), () => (held ? code : null));
    assert.throws(() => store.publishInvoice(reference), (error) => (error as NodeJS.ErrnoException).code === code && !(error instanceof OperationFailure));
    assert.equal(publish.attempts(), 5);
    // The committed stage is intact and still verifies; nothing canonical exists yet.
    assert.equal(existsSync(join(paper, reference.sha256)), false);
    assert.deepEqual(readFileSync(join(staged, 'file.pdf')), stagedBytes);
    assert.equal(store.hasInvoicePaper(reference), true);
    store.verifyStagedInvoice(reference);

    held = false;
    store.publishInvoice(reference);
    assert.equal(publish.attempts(), 6);
    assert.equal(existsSync(staged), false);
    store.publishInvoice(reference);
    assert.equal(publish.attempts(), 6, 'a repeat verifies the canonical copy and moves nothing');
    assert.deepEqual(Buffer.from(store.read(reference.sha256).bytesBase64, 'base64'), Buffer.from(bytes));
    assert.deepEqual(store.readPreview(reference), preview);
  });
}

test('publishInvoice() held briefly is waited out, and another error gets one attempt with the stage kept', (t) => {
  const { paper, store, reference, staged } = stagedInvoice(t);
  let mode: 'brief' | 'eio' = 'eio';
  const publish = heldPublish(t, () => join(paper, reference.sha256), (attempt) => (mode === 'eio' ? 'EIO' : attempt <= 3 ? 'EACCES' : null));
  assert.throws(() => store.publishInvoice(reference), (error) => (error as NodeJS.ErrnoException).code === 'EIO');
  assert.equal(publish.attempts(), 1);
  assert.ok(existsSync(staged));
  mode = 'brief';
  store.publishInvoice(reference);
  assert.equal(publish.attempts(), 4);
  assert.equal(existsSync(staged), false);
  assert.deepEqual(store.readPreview(reference), preview);
});

test('readContractPreview verifies distinct contract-composed layout, proposal reference binding, and blocks layout confusion', (t) => {
  const { store } = paperFolder(t);
  const bytes = makeGolden();
  const proposalDoc = {
    layout: proposalPaperLayout,
    page: { size: 'letter', direction: 'upright' },
    title: 'Proposal',
    subject: '100 Sample Lane',
    shortName: 'Customer packet',
    preliminary: false,
    letterhead: { name: 'Sample Builder', address: '', phone: '', email: '' },
    model: { projectName: '100 Sample Lane' },
  };
  const proposalPreviewSha = previewDigest(proposalDoc as unknown as Parameters<typeof previewDigest>[0]);
  const proposalRef = { sha256: 'a'.repeat(64), previewSha256: proposalPreviewSha };
  const contractDoc = {
    layout: contractPacketLayout,
    page: { size: 'letter', direction: 'upright' },
    letterhead: { name: 'Sample Builder', address: '', phone: '', email: '' },
    title: 'Construction agreement',
    subject: '100 Sample Lane',
    shortName: 'Construction agreement',
    readiness: { customerReady: true, draft: false, sample: false, issues: [] },
    acceptance: {
      jobId: 'SYN-STORE-1',
      estimateRevision: 3,
      acceptedAt: '2026-12-01T20:00:00.000Z',
      acceptedDate: '2026-12-01',
      packetDigest: 'b'.repeat(64),
      pricingKind: 'fixed_price',
      proposalPaper: proposalRef,
    },
    contract: { layout: contractPaperLayout, sections: [] },
    proposal: proposalDoc,
  } as unknown as ContractPacketDocument;

  const kept = store.keep(bytes, {
    fileName: 'contract-SYN-STORE-1.pdf',
    layout: contractPacketLayout,
    madeAt: '2026-12-01T20:00:00.000Z',
    preview: contractDoc,
  }, false);
  const ref = { sha256: kept.sha256, previewSha256: previewDigest(contractDoc) };
  const binding = {
    jobId: 'SYN-STORE-1',
    estimateRevision: 3,
    packetDigest: 'b'.repeat(64),
    proposalPaper: proposalRef,
  };

  assert.deepEqual(store.readContractPreview(ref, binding), contractDoc);
  // Layout confusion guards: readPreview and readProposalPreview refuse contract-composed documents.
  assert.throws(() => store.readPreview(ref), (error) => error instanceof OperationFailure && error.code === 'paper_file_damaged');
  assert.throws(() => store.readProposalPreview(ref), (error) => error instanceof OperationFailure && error.code === 'paper_file_damaged');
  // Binding mismatches (wrong jobId, revision, packetDigest, or proposal reference) are refused.
  assert.throws(() => store.readContractPreview(ref, { ...binding, jobId: 'OTHER' }), (error) => error instanceof OperationFailure && error.code === 'paper_file_damaged');
  assert.throws(() => store.readContractPreview(ref, { ...binding, estimateRevision: 4 }), (error) => error instanceof OperationFailure && error.code === 'paper_file_damaged');
  assert.throws(() => store.readContractPreview(ref, { ...binding, packetDigest: 'c'.repeat(64) }), (error) => error instanceof OperationFailure && error.code === 'paper_file_damaged');
  assert.throws(() => store.readContractPreview(ref, { ...binding, proposalPaper: { ...proposalRef, sha256: 'd'.repeat(64) } }), (error) => error instanceof OperationFailure && error.code === 'paper_file_damaged');

  // Plain contract-packet layout is refused by readContractPreview.
  const plainBytes = Buffer.from('%PDF-1.4 synthetic plain contract\n');
  const plainPreview = { ...contractDoc, layout: contractPaperLayout } as unknown as PaperDescription;
  const plainKept = store.keep(plainBytes, {
    fileName: 'plain-contract.pdf',
    layout: contractPaperLayout,
    madeAt: '2026-12-01T20:00:00.000Z',
    preview: plainPreview,
  }, false);
  const plainRef = { sha256: plainKept.sha256, previewSha256: previewDigest(plainPreview) };
  assert.throws(() => store.readContractPreview(plainRef, binding), (error) => error instanceof OperationFailure && error.code === 'paper_file_damaged');
});
