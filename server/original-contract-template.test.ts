import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inflateSync } from 'node:zlib';
import { pinSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import {
  syntheticExplicitInputs,
  syntheticOriginalContractTemplate,
  syntheticRenderedAgreementPdf,
  syntheticUnrelatedPdf,
} from '../checks/contract-template-fixture.ts';
import type { ContractPacketDocument } from '../src/documents/contract-packet.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { PdfFile, type PdfValue } from '../src/documents/pdf-page-import.ts';
import { backupZip } from './backup.ts';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const actor = { kind: 'agent', label: 'Original template custody test' } as const;
const inflate = (bytes: Uint8Array, maxOutputLength = 16 * 1024 * 1024) =>
  new Uint8Array(inflateSync(bytes, { maxOutputLength }));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as T;
}

function refused(answer: OperationAnswer, code: string, status: number) {
  assert.equal(answer.ok, false, `${answer.operation} should refuse`);
  if (answer.ok) return assert.fail();
  assert.equal(answer.error.code, code, answer.error.message);
  assert.equal(httpStatus(answer), status);
  return answer.error;
}

function snapshotDataDir(directory: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(directory)) return out;
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      Object.assign(out, snapshotDataDir(full, rel));
    } else {
      out[rel] = sha(readFileSync(full));
    }
  }
  return out;
}

function readPdfPages(bytes: Uint8Array) {
  const file = new PdfFile(bytes, inflate);
  const root = file.dict(file.trailer.entries.get('Root'), 'Catalog');
  const pagesDict = file.dict(root.entries.get('Pages'), 'Pages');
  const kids = file.resolve(pagesDict.entries.get('Kids')) as { items: PdfValue[] };
  return kids.items.map((kid) => {
    const page = file.dict(kid, 'Page');
    const box = (file.resolve(page.entries.get('MediaBox')) as { items: { value: number }[] }).items.map((i) => i.value);
    const contents = page.entries.get('Contents') as { num: number };
    const stream = file.object(contents.num);
    return {
      box,
      content: latin1(file.decode(stream.value, stream.stream!)),
    };
  });
}

function setupJob(t: TestContext, options?: { loadTerms?: boolean; contingencyCents?: number | null }) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-orig-template-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => '2026-12-05T16:00:00.000Z', () => '2026-12-05');

  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'biz', business: syntheticContractBusiness }));
  const { terms, defectNotice } = syntheticContractWording;
  ok(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'wording',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic notices pack',
      sample: false,
      papers: {
        ...(options?.loadTerms ? { 'contract.terms': { body: terms.body } } : {}),
        'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
      },
    },
  }));

  const jobId = 'SAMPLE-ORIG-JOB';
  ok(call('job.create', { jobId, customerName: 'Alder Creek Sample Household', siteLabel: '118 Maple Court, Sampleburg, WA' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 850 })).revision;
  const estimate = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [idx, row] of estimate.rows.filter((r) => r.kind === 'line').entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q${idx}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  const accepted = ok<{ revision: number }>(call('estimate.accept', {
    jobId,
    estimateRevision: rev,
    requestId: 'accept',
    ...(options?.contingencyCents !== undefined ? { contingencyCents: options.contingencyCents } : {}),
  }));
  const lock = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId }));
  return {
    directory,
    jobId,
    call,
    drawRevision: accepted.revision,
    estimateRevision: rev,
    packetDigest: lock.packet.digest,
    restart: () => { store = createJobStore(directory); },
  };
}

test('private original contract template custody verifies against installed pin, never leaks raw DOCX, and refuses tampering without writing', (t) => {
  const { call, directory } = setupJob(t);
  const { docxBytes, docxBase64, pin } = syntheticOriginalContractTemplate();
  assert.deepEqual(ok<{ templates: unknown[] }>(call('documents.template_status')).templates, []);

  // Tampered bytes are refused before writing anything.
  const tampered = Buffer.from(docxBytes);
  tampered[tampered.length - 18] ^= 1;
  refused(
    call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64: tampered.toString('base64') }),
    'contract_template_unverified',
    422,
  );
  assert.equal(existsSync(join(directory, 'contract-templates')), false);

  const loaded = ok<{ loaded: boolean; template: { templateId: string; state: string; places: number; verificationScope: string; pinDigest: string } }>(
    call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }),
  );
  assert.equal(loaded.loaded, true);
  assert.equal(loaded.template.state, 'verified');
  assert.equal(loaded.template.verificationScope, 'installed_pin');
  assert.match(loaded.template.pinDigest, /^[0-9a-f]{64}$/);
  assert.equal(loaded.template.places, 30);

  const status = ok<{ templates: Array<{ templateId: string; state: string; templateSha256: string; verificationScope: string }> }>(call('documents.template_status'));
  assert.equal(status.templates.length, 1);
  assert.equal(status.templates[0]!.templateSha256, pin.templateSha256);
  assert.equal(status.templates[0]!.verificationScope, 'installed_pin');
  assert.equal(JSON.stringify(status).includes(docxBase64.slice(0, 40)), false, 'status never leaks raw template bytes');
});

test('original-template PDF binding is fail-closed across preview, stale revisions/inputs, unrelated files, Keep, and signing, with exact nonwriting behavior and ordinary standard control', (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const { directory, jobId, call, drawRevision, estimateRevision, packetDigest, restart } = setupJob(t, { loadTerms: true });
  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
  ok(call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }));

  const explicitInputs = syntheticExplicitInputs({ 'allowances.row1.details': 'None' });
  const diskBefore = snapshotDataDir(directory);

  // 1. Working preview returns server-owned bindingDigest, filled DOCX, and marks keepEligible=false / customerReady=false.
  const preview = ok<PaperFile & {
    preview: ContractPacketDocument;
    readiness: { customerReady: boolean; issues: string[] };
    originalTemplate: {
      bindingDigest: string;
      pinDigest: string;
      pdfVerification: string;
      keepEligible: boolean;
      filledDocx: { sha256: string; bytesBase64: string };
      report: { missingExplicitInputs: string[]; signingBlanks: unknown[] };
    };
  }>(call('paper.contract', {
    jobId, preview: true, templateId: 'sample-remodel-contract-v1',
    templateInputs: explicitInputs, cancellationNoticeApplies: false,
  }));
  assert.match(preview.originalTemplate.bindingDigest, /^[0-9a-f]{64}$/);
  assert.equal(preview.originalTemplate.pdfVerification, 'none');
  assert.equal(preview.originalTemplate.keepEligible, false);
  assert.equal(preview.readiness.customerReady, false);
  assert.equal(sha(Buffer.from(preview.originalTemplate.filledDocx.bytesBase64, 'base64')), preview.originalTemplate.filledDocx.sha256);

  // 2. Attaching a valid 4-page US Letter PDF with the current bindingDigest yields a clearly labeled UNVERIFIED WORKING PREVIEW only.
  const workingPdfBase64 = Buffer.from(syntheticRenderedAgreementPdf()).toString('base64');
  const attachedPreview = ok<PaperFile & {
    preview: ContractPacketDocument;
    readiness: { customerReady: boolean; issues: string[] };
    originalTemplate: { bindingDigest: string; pdfVerification: string; keepEligible: boolean; renderedPageCount: number };
  }>(call('paper.contract', {
    jobId, preview: true, templateId: 'sample-remodel-contract-v1',
    templateInputs: explicitInputs, cancellationNoticeApplies: false,
    renderedAgreementPdfBase64: workingPdfBase64,
    renderedAgreementBindingDigest: preview.originalTemplate.bindingDigest,
  }));
  assert.equal(attachedPreview.originalTemplate.pdfVerification, 'unverified_working_preview');
  assert.equal(attachedPreview.originalTemplate.keepEligible, false);
  assert.equal(attachedPreview.originalTemplate.renderedPageCount, 4);
  assert.equal(attachedPreview.readiness.customerReady, false);
  const previewPages = readPdfPages(Buffer.from(attachedPreview.bytesBase64, 'base64'));
  assert.match(previewPages[0]!.content, /WORKING PREVIEW - NOT FOR KEEP OR SIGNING/);
  assert.match(previewPages[0]!.content, /Unverified working preview PDF/);
  assert.doesNotMatch(previewPages[0]!.content, /Rendered PDF verified/);
  assert.doesNotMatch(previewPages[0]!.content, /preserved/);

  // 3. Changing any identity input (explicit input, projectName, cancellation choice, proofOptions) changes bindingDigest;
  //    reusing the old bindingDigest is refused fail-closed (409 rendered_agreement_pdf_stale) on BOTH preview and Keep!
  const editedInputs = { ...explicitInputs, 'client.name': 'Updated Sample Household' };
  refused(
    call('paper.contract', {
      jobId, preview: true, templateId: 'sample-remodel-contract-v1',
      templateInputs: editedInputs, cancellationNoticeApplies: false,
      renderedAgreementPdfBase64: workingPdfBase64,
      renderedAgreementBindingDigest: preview.originalTemplate.bindingDigest,
    }),
    'rendered_agreement_pdf_stale',
    409,
  );
  refused(
    call('contract.keep_paper', {
      jobId, baseRevision: drawRevision, requestId: 'keep-stale-binding', estimateRevision, packetDigest,
      templateId: 'sample-remodel-contract-v1', templateInputs: editedInputs, cancellationNoticeApplies: false,
      renderedAgreementPdfBase64: workingPdfBase64,
      renderedAgreementBindingDigest: preview.originalTemplate.bindingDigest,
    }),
    'rendered_agreement_pdf_stale',
    409,
  );

  // 4. Stale approval revision / packetDigest is refused (409 estimate_revision_changed) without writing.
  refused(
    call('contract.keep_paper', {
      jobId, baseRevision: drawRevision, requestId: 'keep-stale-rev', estimateRevision: estimateRevision + 1, packetDigest,
      templateId: 'sample-remodel-contract-v1', templateInputs: explicitInputs, cancellationNoticeApplies: false,
      renderedAgreementPdfBase64: workingPdfBase64,
      renderedAgreementBindingDigest: preview.originalTemplate.bindingDigest,
    }),
    'estimate_revision_changed',
    409,
  );

  // 5. Unrelated non-PDF file fails closed with rendered_agreement_pdf_invalid (422).
  const notAPdfBase64 = Buffer.from('plain text unrelated file, not a pdf', 'utf8').toString('base64');
  refused(
    call('contract.keep_paper', {
      jobId, baseRevision: drawRevision, requestId: 'keep-non-pdf', estimateRevision, packetDigest,
      templateId: 'sample-remodel-contract-v1', templateInputs: explicitInputs, cancellationNoticeApplies: false,
      renderedAgreementPdfBase64: notAPdfBase64,
      renderedAgreementBindingDigest: preview.originalTemplate.bindingDigest,
    }),
    'rendered_agreement_pdf_invalid',
    422,
  );

  // 6. Unrelated valid US Letter PDF AND caller-supplied agreement PDF BOTH fail closed on Keep (422 rendered_agreement_pdf_unverified).
  const unrelatedPdfBase64 = Buffer.from(syntheticUnrelatedPdf()).toString('base64');
  refused(
    call('contract.keep_paper', {
      jobId, baseRevision: drawRevision, requestId: 'keep-unrelated-pdf', estimateRevision, packetDigest,
      templateId: 'sample-remodel-contract-v1', templateInputs: explicitInputs, cancellationNoticeApplies: false,
      renderedAgreementPdfBase64: unrelatedPdfBase64,
      renderedAgreementBindingDigest: preview.originalTemplate.bindingDigest,
    }),
    'rendered_agreement_pdf_unverified',
    422,
  );
  refused(
    call('contract.keep_paper', {
      jobId, baseRevision: drawRevision, requestId: 'keep-manual-pdf', estimateRevision, packetDigest,
      templateId: 'sample-remodel-contract-v1', templateInputs: explicitInputs, cancellationNoticeApplies: false,
      renderedAgreementPdfBase64: workingPdfBase64,
      renderedAgreementBindingDigest: preview.originalTemplate.bindingDigest,
    }),
    'rendered_agreement_pdf_unverified',
    422,
  );

  // 7. Missing PDF on Keep refuses with rendered_agreement_pdf_required (422).
  refused(
    call('contract.keep_paper', {
      jobId, baseRevision: drawRevision, requestId: 'keep-no-pdf', estimateRevision, packetDigest,
      templateId: 'sample-remodel-contract-v1', templateInputs: explicitInputs, cancellationNoticeApplies: false,
    }),
    'rendered_agreement_pdf_required',
    422,
  );

  // 8. Attempting to override source-bound accepted revision or price via templateInputs fails closed without writing.
  refused(
    call('paper.contract', {
      jobId, preview: true, templateId: 'sample-remodel-contract-v1',
      templateInputs: { ...explicitInputs, 'cost.grandTotal': '1.00' }, cancellationNoticeApplies: false,
    }),
    'reconciliation_mismatch',
    422,
  );

  // 9. Exact nonwriting verification: ZERO files added, removed, or modified anywhere in the data directory!
  assert.deepEqual(snapshotDataDir(directory), diskBefore, 'Refused original-template previews and keeps wrote zero bytes anywhere on disk');

  // 10. Signing route refuses a caller-supplied unkept contractPaperSha256 without writing.
  refused(
    call('contract.record_signed', {
      jobId, baseRevision: drawRevision, requestId: 'sign-unkept',
      estimateRevision, packetDigest, contractPaperSha256: sha(syntheticUnrelatedPdf()),
      signedBy: 'Alder Creek Client', signedOn: '2026-12-05',
    }),
    'estimate_revision_changed',
    409,
  );
  assert.deepEqual(snapshotDataDir(directory), diskBefore, 'Refused signing wrote zero bytes anywhere on disk');

  // 11. Ordinary supported control: standard composed contract (no templateId) still keeps, backs up, survives restart, and signs cleanly!
  const standardKept = ok<{ revision: number; data: { paper: { sha256: string }; layout: { name: string; version: number } } }>(
    call('contract.keep_paper', {
      jobId, baseRevision: drawRevision, requestId: 'keep-standard', estimateRevision, packetDigest,
    }),
  );
  assert.deepEqual(standardKept.data.layout, { name: 'contract-composed', version: 1 });
  const backup = backupZip(directory, new Date('2026-12-05T16:05:00.000Z'));
  assert.ok(backup.manifest.entries.some((entry) => entry.path === 'contract-templates/sample-remodel-contract-v1/template.docx'));
  assert.ok(backup.manifest.entries.some((entry) => entry.path === `paper/${standardKept.data.paper.sha256}/file.pdf`));

  ok(call('documents.remove_contract_template', { templateId: 'sample-remodel-contract-v1' }));
  restart();
  const keptRead = ok<PaperFile>(call('paper.contract', { jobId }));
  assert.equal(keptRead.sha256, standardKept.data.paper.sha256);
  ok(call('contract.record_signed', {
    jobId, baseRevision: standardKept.revision, requestId: 'sign-standard',
    estimateRevision, packetDigest, contractPaperSha256: standardKept.data.paper.sha256,
    signedBy: 'Alder Creek Client', signedOn: '2026-12-05',
  }));
});

test('custody and signing routes fail closed if a stored contract metadata file carries an unverified originalTemplate payload', (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const { directory, jobId, call, drawRevision, estimateRevision, packetDigest } = setupJob(t, { loadTerms: true });
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));

  const kept = ok<{ revision: number; data: { paper: { sha256: string } } }>(
    call('contract.keep_paper', {
      jobId, baseRevision: drawRevision, requestId: 'keep-std', estimateRevision, packetDigest,
    }),
  );
  // Tamper stored file.json to inject an originalTemplate object (simulating a rogue/legacy unverified record).
  const metaPath = join(directory, 'paper', kept.data.paper.sha256, 'file.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { preview: Record<string, unknown> };
  meta.preview.originalTemplate = { templateId: 'tampered', pdfVerification: 'unverified_working_preview' };
  writeFileSync(metaPath, `${JSON.stringify(meta)}\n`);

  refused(call('paper.contract', { jobId }), 'paper_file_damaged', 500);
  refused(
    call('contract.record_signed', {
      jobId, baseRevision: kept.revision, requestId: 'sign-tampered',
      estimateRevision, packetDigest, contractPaperSha256: kept.data.paper.sha256,
      signedBy: 'Alder Creek Client', signedOn: '2026-12-05',
    }),
    'paper_file_damaged',
    500,
  );
});

test('nonzero contingency fails closed for original-template preview while standard composed contract remains unaffected', (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const { jobId, call, drawRevision, estimateRevision, packetDigest } = setupJob(t, { loadTerms: true, contingencyCents: 100_000 });
  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
  ok(call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }));

  refused(
    call('paper.contract', { jobId, preview: true, templateId: 'sample-remodel-contract-v1' }),
    'contingency_not_supported_in_template',
    422,
  );

  const standardKeep = ok<{ data: { paper: { sha256: string } } }>(
    call('contract.keep_paper', { jobId, baseRevision: drawRevision, requestId: 'keep-standard', estimateRevision, packetDigest }),
  );
  assert.match(standardKeep.data.paper.sha256, /^[0-9a-f]{64}$/);
});

test('template status distinguishes unreadable installed template from missing template', (t) => {
  const { directory, call } = setupJob(t);
  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  ok(call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }));

  // Corrupt the stored pin file on disk -> state becomes unreadable rather than missing.
  const badDir = join(directory, 'contract-templates', 'sample-remodel-contract-v1');
  mkdirSync(badDir, { recursive: true });
  writeFileSync(join(badDir, 'pin.json'), '{not-valid-json');

  const status = ok<{ templates: Array<{ templateId: string; state: string; reason?: string }> }>(call('documents.template_status'));
  assert.equal(status.templates.length, 1);
  assert.equal(status.templates[0]!.templateId, 'sample-remodel-contract-v1');
  assert.equal(status.templates[0]!.state, 'unreadable');
  assert.equal(status.templates[0]!.reason, 'pin_unreadable');
});
