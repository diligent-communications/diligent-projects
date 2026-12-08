import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deflateRawSync, inflateRawSync, inflateSync } from 'node:zlib';
import { pinSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import {
  syntheticExplicitInputs,
  syntheticOriginalContractTemplate,
  syntheticRenderedAgreementPdf,
  syntheticUnrelatedPdf,
  syntheticZeroAllowanceInputs,
} from '../checks/contract-template-fixture.ts';
import type { ContractPacketDocument } from '../src/documents/contract-packet.ts';
import { createDocxZip, extractZipPart, readDocxZip } from '../src/documents/docx-zip.ts';
import { originalContractPinSchema } from '../src/documents/original-contract-template.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { PdfFile, type PdfValue } from '../src/documents/pdf-page-import.ts';
import {
  legacyAllowanceNoteV1,
  proposalAllowanceDisclosureDigest,
  proposalPaper,
  proposalPaperIdentity,
  proposalTextMode,
  renderProposalPaper,
  type ProposalPaperDocument,
} from '../src/documents/proposal-paper.ts';
import { proposalPaperMatchesPacket } from '../src/ui/preview-read.ts';
import { jsPDF } from 'jspdf';
import { backupZip } from './backup.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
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
  assert.equal(loaded.template.places, 36);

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

  const explicitInputs = syntheticZeroAllowanceInputs();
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

test('missing or mismatched allowance inputs fail closed in server paper.contract and contract.keep_paper entry points with zero disk writes', (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const directory = mkdtempSync(join(tmpdir(), 'projects-orig-alw-srv-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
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
      source: 'Synthetic notices',
      sample: false,
      papers: {
        'contract.terms': { body: terms.body },
        'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
      },
    },
  }));
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  ok(call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }));

  // Import a synthetic job with 2 allowances: one unambiguous 15% and one mixed-markup ($1,000 @ 10% + $1,000 @ 20% => direct $2,000, pretax $2,300).
  const jobId = 'SAMPLE-ALW-SRV';
  const imported = ok<{ revision: number }>(call('estimate.import', {
    jobId,
    customerName: 'Alder Creek Sample Household',
    siteLabel: '118 Maple Court, Sampleburg, WA',
    estimate: {
      defaultMarkupBps: 2000,
      taxRateBps: 850,
      categories: [
        { categoryId: 'cat-1', code: '100', name: 'General Scope' },
        { categoryId: 'cat-2', code: '200', name: 'Finish Allowances' },
      ],
      items: [
        { itemId: 'itm-base', categoryId: 'cat-1', code: '100.1', name: 'Framing & Prep' },
        { itemId: 'itm-alw-1', categoryId: 'cat-2', code: '200.1', name: 'Fixture Allowance', allowance: true, specification: 'Supply fixtures' },
        { itemId: 'itm-alw-2', categoryId: 'cat-2', code: '200.2', name: 'Tile & Setting Allowance', allowance: true, specification: 'Tile and setting' },
      ],
      lines: [
        { lineId: 'ln-base', itemId: 'itm-base', name: 'Base labor', unit: 'LS', quantityThousandths: 1000, unitCostCents: 300_000, markupBps: null, taxable: true },
        { lineId: 'ln-alw-1', itemId: 'itm-alw-1', name: 'Fixture budget', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 1500, taxable: true, allowance: true },
        { lineId: 'ln-alw-2a', itemId: 'itm-alw-2', name: 'Tile material', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 1000, taxable: true, allowance: true },
        { lineId: 'ln-alw-2b', itemId: 'itm-alw-2', name: 'Tile setting', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 2000, taxable: true, allowance: true },
      ],
    },
  }));
  const accepted = ok<{ revision: number }>(call('estimate.accept', {
    jobId,
    estimateRevision: imported.revision,
    requestId: 'accept-alw',
  }));
  const lock = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId }));
  const diskBefore = snapshotDataDir(directory);
  const workingPdfBase64 = Buffer.from(syntheticRenderedAgreementPdf()).toString('base64');

  // 1. Missing inputs: paper.contract returns report/prefills for UI editing, but filledDocx and bindingDigest are null!
  const missingPreview = ok<{
    readiness: { customerReady: boolean; issues: string[] };
    originalTemplate: {
      filledDocx: null;
      bindingDigest: null;
      report: { prefills: Array<{ key: string; suggestion: string | null }>; missingExplicitInputs: string[] };
    };
  }>(call('paper.contract', {
    jobId, preview: true, templateId: 'sample-remodel-contract-v1',
  }));
  assert.equal(missingPreview.originalTemplate.filledDocx, null);
  assert.equal(missingPreview.originalTemplate.bindingDigest, null);
  assert.equal(missingPreview.originalTemplate.report.prefills.find((p) => p.key === 'allowances.row1.markup')!.suggestion, '15%');
  assert.equal(missingPreview.originalTemplate.report.prefills.find((p) => p.key === 'allowances.row2.markup')!.suggestion, null, 'Mixed-markup row never suggests a blended rate');

  // Attaching a PDF while inputs are missing refuses fail-closed (422 template_fill_incomplete).
  refused(
    call('paper.contract', {
      jobId, preview: true, templateId: 'sample-remodel-contract-v1',
      renderedAgreementPdfBase64: workingPdfBase64,
      renderedAgreementBindingDigest: 'a'.repeat(64),
    }),
    'template_fill_incomplete',
    422,
  );
  refused(
    call('contract.keep_paper', {
      jobId, baseRevision: accepted.revision, requestId: 'keep-missing',
      estimateRevision: imported.revision, packetDigest: lock.packet.digest,
      templateId: 'sample-remodel-contract-v1',
      renderedAgreementPdfBase64: workingPdfBase64,
      renderedAgreementBindingDigest: 'a'.repeat(64),
    }),
    'template_fill_incomplete',
    422,
  );

  // 2. Mismatched allowance markup fails closed: filledDocx=null, bindingDigest=null, PDF attach refused.
  const mismatchedInputs = syntheticExplicitInputs({
    'allowances.row1.item': '200.1 Fixture Allowance',
    'allowances.row1.scope': 'Contractor supplies fixtures',
    'allowances.row1.markup': '15%',
    'allowances.row2.item': '200.2 Tile & Setting Allowance',
    'allowances.row2.scope': 'Tile and setting included',
    'allowances.row2.markup': '20%',
  });
  const badMarkupPreview = ok<{
    readiness: { customerReady: boolean; issues: string[] };
    originalTemplate: { filledDocx: null; bindingDigest: null };
  }>(call('paper.contract', {
    jobId, preview: true, templateId: 'sample-remodel-contract-v1',
    templateInputs: mismatchedInputs, cancellationNoticeApplies: false,
  }));
  assert.equal(badMarkupPreview.originalTemplate.filledDocx, null);
  assert.equal(badMarkupPreview.originalTemplate.bindingDigest, null);
  assert.ok(badMarkupPreview.readiness.issues.some((issue) => /reconciles to \$2,400\.00, not included pretax allowance \(\$2,300\.00\)/.test(issue)));

  // 3. Operator price/direct-cost override refuses immediately (422 reconciliation_mismatch).
  for (const overrideKey of ['allowances.row1.directCost', 'allowances.row1.amount', 'allowances.row2.directCost', 'allowances.row2.amount']) {
    refused(
      call('paper.contract', {
        jobId, preview: true, templateId: 'sample-remodel-contract-v1',
        templateInputs: { ...mismatchedInputs, 'allowances.row2.markup': '15%', [overrideKey]: '1.00' },
        cancellationNoticeApplies: false,
      }),
      'reconciliation_mismatch',
      422,
    );
  }

  // 4. Valid reconciled inputs produce filled DOCX with zero unresolved non-signing placeholders, while Keep stays refused.
  const validInputs = { ...mismatchedInputs, 'allowances.row2.markup': '15%' };
  const readyPreview = ok<{
    originalTemplate: {
      bindingDigest: string;
      keepEligible: false;
      filledDocx: { sha256: string; bytesBase64: string };
    };
  }>(call('paper.contract', {
    jobId, preview: true, templateId: 'sample-remodel-contract-v1',
    templateInputs: validInputs, cancellationNoticeApplies: false,
  }));
  assert.match(readyPreview.originalTemplate.bindingDigest, /^[0-9a-f]{64}$/);
  assert.equal(readyPreview.originalTemplate.keepEligible, false);
  const docxBytes = Buffer.from(readyPreview.originalTemplate.filledDocx.bytesBase64, 'base64');
  const docPart = readDocxZip(docxBytes).find((part) => part.name === 'word/document.xml')!;
  const outXml = new TextDecoder('utf-8').decode(
    extractZipPart(docPart, { inflateRaw: (bytes, max) => new Uint8Array(inflateRawSync(bytes, max !== undefined ? { maxOutputLength: max } : undefined)) }),
  );
  assert.deepEqual([...outXml.matchAll(/\[\[K\d+\]\]/g)].map((m) => m[0]), ['[[K35]]', '[[K36]]']);
  assert.match(outXml, /\$2,000\.00/);
  assert.match(outXml, /\$2,300\.00/);

  // Keep still fails closed (unverified manual PDF) and zero bytes were written anywhere on disk.
  refused(
    call('contract.keep_paper', {
      jobId, baseRevision: accepted.revision, requestId: 'keep-alw-unverified',
      estimateRevision: imported.revision, packetDigest: lock.packet.digest,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: validInputs, cancellationNoticeApplies: false,
      renderedAgreementPdfBase64: workingPdfBase64,
      renderedAgreementBindingDigest: readyPreview.originalTemplate.bindingDigest,
    }),
    'rendered_agreement_pdf_unverified',
    422,
  );
  assert.deepEqual(snapshotDataDir(directory), diskBefore);
});

test('versioned allowance disclosure preserves legacy accepted v1 proposals while validating v2 provenance across reopen, compose, replacement, removal, and sample refusal', (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const directory = mkdtempSync(join(tmpdir(), 'projects-alw-disc-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let store = createJobStore(directory);
  let now = '2026-12-05T16:00:00.000Z';
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => now, () => now.slice(0, 10));

  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'biz', business: syntheticContractBusiness }));
  const { terms, defectNotice } = syntheticContractWording;
  let wordingRev = ok<{ revision: number }>(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'wording-base',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic notices',
      sample: false,
      papers: {
        'contract.terms': { body: terms.body },
        'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
      },
    },
  })).revision;
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  ok(call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }));

  function createAllowanceJob(jobId: string, withAllowance: boolean) {
    const res = ok<{ revision: number }>(call('estimate.import', {
      jobId,
      customerName: 'Alder Creek Sample Household',
      siteLabel: '118 Maple Court, Sampleburg, WA',
      estimate: {
        defaultMarkupBps: 2000,
        taxRateBps: 850,
        categories: [{ categoryId: 'cat-1', code: '100', name: 'General Scope' }],
        items: [
          { itemId: 'itm-base', categoryId: 'cat-1', code: '100.1', name: 'Base Scope' },
          ...(withAllowance ? [{ itemId: 'itm-alw', categoryId: 'cat-1', code: '100.2', name: 'Sample Finish Allowance', allowance: true }] : []),
        ],
        lines: [
          { lineId: 'ln-base', itemId: 'itm-base', name: 'Base work', unit: 'LS', quantityThousandths: 1000, unitCostCents: 200_000, markupBps: null, taxable: true },
          ...(withAllowance ? [{ lineId: 'ln-alw', itemId: 'itm-alw', name: 'Finish material', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 1500, taxable: true, allowance: true }] : []),
        ],
      },
    }));
    return res.revision;
  }

  // 1. Accept Job A (legacy v1) BEFORE any `proposal.allowance_disclosure` wording is loaded.
  const revA = createAllowanceJob('JOB-LEGACY-V1', true);
  const accA = ok<{ revision: number }>(call('estimate.accept', { jobId: 'JOB-LEGACY-V1', estimateRevision: revA, requestId: 'acc-a' }));
  const lockA = ok<{ packet: { digest: string; [key: string]: unknown } }>(call('estimate.lock_status', { jobId: 'JOB-LEGACY-V1' }));
  const keptPropA1 = ok<PaperFile & { preview: ProposalPaperDocument }>(call('paper.estimate', { jobId: 'JOB-LEGACY-V1', preview: true }));
  assert.equal(keptPropA1.preview.model.allowances?.note, legacyAllowanceNoteV1);
  assert.equal(keptPropA1.preview.model.allowances?.disclosure, undefined);

  // 2. Load invented private approved future disclosure text V2-A into `proposal.allowance_disclosure`.
  now = '2026-12-06T12:00:00.000Z';
  const inventedV2A = 'Synthetic v2 allowance disclosure A: selection overages or credits reconcile direct cost and agreed markup before tax.';
  wordingRev = ok<{ revision: number }>(call('documents.load_wording', {
    baseRevision: wordingRev,
    requestId: 'load-alw-v2a',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic Approved Pack V2-A',
      sample: false,
      papers: { 'proposal.allowance_disclosure': { body: inventedV2A } },
    },
  })).revision;

  // 3. Legacy v1 Job A still regenerates exact immutable bytes, reopens unchanged, and composes BOTH standard and original-template contracts!
  const regeneratedA = proposalPaper({
    packet: { ...(lockA.packet as Parameters<typeof proposalPaper>[0]['packet']), contract: null },
    business: keptPropA1.preview.letterhead,
    projectName: keptPropA1.preview.model.projectName,
    date: '2026-12-05',
    mode: 'accepted',
    requireAcceptedReady: true,
  });
  const scriptFont = readFileSync(new URL('../src/documents/fonts/AlexBrush-Regular.ttf', import.meta.url));
  const regeneratedPdfA = renderProposalPaper(jsPDF, regeneratedA, proposalPaperIdentity(regeneratedA), scriptFont, { textMode: proposalTextMode(regeneratedA) });
  assert.equal(sha(regeneratedPdfA), keptPropA1.sha256, 'Legacy v1 proposal regenerates exact identical immutable PDF bytes');

  const keptPropA2 = ok<PaperFile & { preview: ProposalPaperDocument }>(call('paper.estimate', { jobId: 'JOB-LEGACY-V1', preview: true }));
  assert.equal(keptPropA2.sha256, keptPropA1.sha256);
  assert.equal(keptPropA2.preview.model.allowances?.note, legacyAllowanceNoteV1);

  const origPreviewA = ok<{ originalTemplate: { bindingDigest: string } }>(call('paper.contract', {
    jobId: 'JOB-LEGACY-V1',
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: syntheticExplicitInputs({
      'allowances.row1.item': '100.2 Sample Finish Allowance',
      'allowances.row1.scope': 'Finish material only',
      'allowances.row1.markup': '15%',
    }),
    cancellationNoticeApplies: false,
  }));
  assert.match(origPreviewA.originalTemplate.bindingDigest, /^[0-9a-f]{64}$/);
  ok(call('contract.keep_paper', {
    jobId: 'JOB-LEGACY-V1',
    baseRevision: accA.revision,
    requestId: 'keep-a',
    estimateRevision: revA,
    packetDigest: lockA.packet.digest,
  }));

  // 4. New draft Job B uses invented V2-A in working preview, passes UI proposalPaperMatchesPacket, accepts, reopens, and composes!
  const revB = createAllowanceJob('JOB-NEW-V2', true);
  const workingPreviewB = ok<PaperFile & { preview: ProposalPaperDocument }>(call('paper.estimate', { jobId: 'JOB-NEW-V2', preview: true }));
  const workingPacketB = ok<{ packet: Parameters<typeof proposalPaperMatchesPacket>[1] }>(call('preview.read', { jobId: 'JOB-NEW-V2' })).packet;
  assert.equal(workingPreviewB.preview.model.allowances?.note, inventedV2A);
  assert.equal(workingPreviewB.preview.model.allowances?.disclosure?.version, 2);
  assert.equal(workingPreviewB.preview.model.allowances?.disclosure?.source, 'Synthetic Approved Pack V2-A');
  assert.equal(workingPreviewB.preview.model.allowances?.disclosure?.sha256, proposalAllowanceDisclosureDigest(inventedV2A));
  assert.equal(proposalPaperMatchesPacket(workingPreviewB.preview, workingPacketB), true);

  const accB = ok<{ revision: number }>(call('estimate.accept', { jobId: 'JOB-NEW-V2', estimateRevision: revB, requestId: 'acc-b' }));
  const lockB = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId: 'JOB-NEW-V2' }));
  const keptPropB = ok<PaperFile & { preview: ProposalPaperDocument }>(call('paper.estimate', { jobId: 'JOB-NEW-V2', preview: true }));
  assert.equal(keptPropB.preview.model.allowances?.note, inventedV2A);
  assert.equal(keptPropB.preview.model.allowances?.disclosure?.version, 2);

  // 5. Replace `proposal.allowance_disclosure` with V2-B, then remove it entirely -> Job B STILL reopens and composes cleanly using wording history provenance!
  now = '2026-12-07T10:00:00.000Z';
  const inventedV2B = 'Synthetic v2 allowance disclosure B: updated replacement wording for later drafts.';
  wordingRev = ok<{ revision: number }>(call('documents.load_wording', {
    baseRevision: wordingRev,
    requestId: 'load-alw-v2b',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic Approved Pack V2-B',
      sample: false,
      papers: { 'proposal.allowance_disclosure': { body: inventedV2B } },
    },
  })).revision;
  wordingRev = ok<{ revision: number }>(call('documents.remove_wording', {
    baseRevision: wordingRev,
    requestId: 'remove-alw-v2',
    paper: 'proposal.allowance_disclosure',
  })).revision;

  store = createJobStore(directory);
  const reopenedB = ok<PaperFile & { preview: ProposalPaperDocument }>(call('paper.estimate', { jobId: 'JOB-NEW-V2', preview: true }));
  assert.equal(reopenedB.sha256, keptPropB.sha256);
  assert.equal(reopenedB.preview.model.allowances?.note, inventedV2A);
  ok(call('contract.keep_paper', {
    jobId: 'JOB-NEW-V2',
    baseRevision: accB.revision,
    requestId: 'keep-b',
    estimateRevision: revB,
    packetDigest: lockB.packet.digest,
  }));

  // 6. Sample wording in `proposal.allowance_disclosure` blocks acceptance for drafts WITH allowances,
  //    while drafts WITHOUT allowances still accept cleanly!
  wordingRev = ok<{ revision: number }>(call('documents.load_wording', {
    baseRevision: wordingRev,
    requestId: 'load-alw-sample',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic Sample Pack',
      sample: true,
      papers: { 'proposal.allowance_disclosure': { body: 'Synthetic sample allowance wording.' } },
    },
  })).revision;
  const revC = createAllowanceJob('JOB-SAMPLE-BLOCK', true);
  const workingC = ok<PaperFile & { preview: ProposalPaperDocument }>(call('paper.estimate', { jobId: 'JOB-SAMPLE-BLOCK', preview: true }));
  const workingPacketC = ok<{ packet: Parameters<typeof proposalPaperMatchesPacket>[1] }>(call('preview.read', { jobId: 'JOB-SAMPLE-BLOCK' })).packet;
  assert.equal(workingC.preview.model.allowances?.disclosure?.sample, true);
  assert.match(workingC.preview.model.allowances?.note ?? '', /SAMPLE WORDING/);
  assert.equal(proposalPaperMatchesPacket(workingC.preview, workingPacketC), true);
  refused(
    call('estimate.accept', { jobId: 'JOB-SAMPLE-BLOCK', estimateRevision: revC, requestId: 'acc-c-sample' }),
    'wording_is_sample',
    422,
  );

  const revD = createAllowanceJob('JOB-NO-ALLOWANCES', false);
  ok(call('estimate.accept', { jobId: 'JOB-NO-ALLOWANCES', estimateRevision: revD, requestId: 'acc-d-no-alw' }));

  // 7. Tampering a kept v2 proposal's disclosure provenance to unapproved text fails closed on contract composition!
  wordingRev = ok<{ revision: number }>(call('documents.load_wording', {
    baseRevision: wordingRev,
    requestId: 'load-alw-v2c',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic Approved Pack V2-C',
      sample: false,
      papers: { 'proposal.allowance_disclosure': { body: 'Synthetic approved text V2-C.' } },
    },
  })).revision;
  const revE = createAllowanceJob('JOB-TAMPER-V2', true);
  ok(call('estimate.accept', { jobId: 'JOB-TAMPER-V2', estimateRevision: revE, requestId: 'acc-e' }));
  const keptPropE = ok<PaperFile & { preview: ProposalPaperDocument }>(call('paper.estimate', { jobId: 'JOB-TAMPER-V2', preview: true }));
  const metaPathE = join(directory, 'paper', keptPropE.sha256, 'file.json');
  const rawMetaE = JSON.parse(readFileSync(metaPathE, 'utf8')) as { preview: ProposalPaperDocument };
  const forgedBody = 'Forged unapproved allowance clause never loaded in wording store.';
  rawMetaE.preview.model.allowances!.note = forgedBody;
  rawMetaE.preview.model.allowances!.disclosure!.sha256 = proposalAllowanceDisclosureDigest(forgedBody);
  rawMetaE.preview.model.allowances!.disclosure!.wordingSha256 = 'f'.repeat(64);
  writeFileSync(metaPathE, `${JSON.stringify(rawMetaE)}\n`);
  // Even before provenance check, previewDigest mismatch catches tampering in paper-store; also verify direct composeContractPacket provenance check!
  refused(call('paper.contract', { jobId: 'JOB-TAMPER-V2', preview: true }), 'paper_file_damaged', 500);
});

test('runtime template load and paper.contract fail closed on repeating-row derived key collisions with zero disk writes', (t) => {
  const { call, directory } = setupJob(t, { loadTerms: true });
  const docxCodecs = {
    deflateRaw: (bytes: Uint8Array) => new Uint8Array(deflateRawSync(bytes)),
  };
  const docXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + '<w:p><w:r><w:t>Revision [[R1]]</w:t></w:r></w:p>'
    + '<w:tbl>'
    + '<w:tr><w:tc><w:p><w:r><w:t>Slot 1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Slot 2</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Direct</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Markup</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Pretax</w:t></w:r></w:p></w:tc></w:tr>'
    + '<w:tr><w:tc><w:p><w:r><w:t>[[T1]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>[[T2]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[T3]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>[[T4]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[T5]]</w:t></w:r></w:p></w:tc></w:tr>'
    + '</w:tbl></w:body></w:document>';
  const docxBytes = createDocxZip([
    { name: '[Content_Types].xml', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: 'word/document.xml', content: docXml },
  ], docxCodecs);
  const docxBase64 = Buffer.from(docxBytes).toString('base64');

  // 1. Colliding single-sample-row pin (a1.c1 / a1.c2 without repeatKeyTemplate) is refused at load time with zero disk writes.
  const collidingPin = {
    schema: originalContractPinSchema,
    templateId: 'colliding-runtime-pin',
    templateSha256: sha(docxBytes),
    templateByteLength: docxBytes.byteLength,
    bodyParagraphs: 1,
    tables: 1,
    places: 6,
    fields: [
      { loc: 'P0#0', paragraphInCell: 0, token: '[[R1]]', dollarPrefixed: false, key: 'meta.rev', cls: 'calculated', source: 'acceptance.revision' },
      { loc: 'T0.r1.c0#0', paragraphInCell: 0, token: '[[T1]]', dollarPrefixed: false, key: 'a1.c1', cls: 'explicit_input', source: 'allowance.row.label', repeatGroup: 'allowance', repeatIndex: 1 },
      { loc: 'T0.r1.c1#0', paragraphInCell: 0, token: '[[T2]]', dollarPrefixed: false, key: 'a1.c2', cls: 'explicit_input', source: 'allowance.row.basis', repeatGroup: 'allowance', repeatIndex: 1 },
      { loc: 'T0.r1.c2#0', paragraphInCell: 0, token: '[[T3]]', dollarPrefixed: true, key: 'a1.direct', cls: 'calculated', source: 'allowance.row.directCost', repeatGroup: 'allowance', repeatIndex: 1 },
      { loc: 'T0.r1.c3#0', paragraphInCell: 0, token: '[[T4]]', dollarPrefixed: false, key: 'a1.markup', cls: 'explicit_input', source: 'allowance.row.markup', repeatGroup: 'allowance', repeatIndex: 1 },
      { loc: 'T0.r1.c4#0', paragraphInCell: 0, token: '[[T5]]', dollarPrefixed: true, key: 'a1.pretax', cls: 'calculated', source: 'allowance.row.pretax', repeatGroup: 'allowance', repeatIndex: 1 },
    ],
  };
  const diskBefore = snapshotDataDir(directory);
  const loadErr = refused(
    call('documents.load_contract_template', { templateId: 'colliding-runtime-pin', pin: collidingPin, docxBase64 }),
    'contract_template_unverified',
    422,
  );
  assert.equal(loadErr.details?.reason, 'template_pin_invalid');
  assert.deepEqual(snapshotDataDir(directory), diskBefore, 'Refused colliding pin writes nothing to disk');

  // 2. Same sample keys with explicit repeatKeyTemplate load cleanly and fill overflow rows with distinct typed entries.
  const safePin = {
    ...collidingPin,
    templateId: 'explicit-template-runtime-pin',
    fields: collidingPin.fields.map((field) => {
      if (field.key === 'a1.c1') return { ...field, repeatKeyTemplate: 'a{n}.c1' };
      if (field.key === 'a1.c2') return { ...field, repeatKeyTemplate: 'a{n}.c2' };
      return field;
    }),
  };
  ok(call('documents.load_contract_template', { templateId: 'explicit-template-runtime-pin', pin: safePin, docxBase64 }));

  // Import and accept a 2-allowance job to exercise overflow row derivation through paper.contract.
  ok(call('estimate.import', {
    jobId: 'JOB-OVERFLOW-KEYS',
    customerName: 'Alder Creek Sample Household',
    siteLabel: '118 Maple Court, Sampleburg, WA',
    estimate: {
      defaultMarkupBps: 2000,
      taxRateBps: 850,
      categories: [{ categoryId: 'cat-1', code: '100', name: 'General' }],
      items: [
        { itemId: 'i-base', categoryId: 'cat-1', code: '100.1', name: 'Base Scope' },
        { itemId: 'i-alw-1', categoryId: 'cat-1', code: '900.1', name: 'Tile Allowance', allowance: true },
        { itemId: 'i-alw-2', categoryId: 'cat-1', code: '900.2', name: 'Lighting Allowance', allowance: true },
      ],
      lines: [
        { lineId: 'l-base', itemId: 'i-base', name: 'Labor', unit: 'ls', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: null, taxable: true },
        { lineId: 'l-alw-1', itemId: 'i-alw-1', name: 'Tile material', unit: 'ls', quantityThousandths: 1000, unitCostCents: 50_000, markupBps: 2000, taxable: true, allowance: true },
        { lineId: 'l-alw-2', itemId: 'i-alw-2', name: 'Light fixtures', unit: 'ls', quantityThousandths: 1000, unitCostCents: 70_000, markupBps: 1500, taxable: true, allowance: true },
      ],
    },
  }));
  ok(call('estimate.accept', { jobId: 'JOB-OVERFLOW-KEYS', estimateRevision: 1, requestId: 'acc-overflow' }));

  const preview = ok<{
    originalTemplate: {
      filledDocx: { bytesBase64: string } | null;
      report: { customerReady: boolean; prefills: { key: string }[] };
    };
  }>(call('paper.contract', {
    jobId: 'JOB-OVERFLOW-KEYS',
    preview: true,
    templateId: 'explicit-template-runtime-pin',
    templateInputs: {
      'a1.c1': 'Row 1 Item',
      'a1.c2': 'Row 1 Basis',
      'a1.markup': '20%',
      'a2.c1': 'Row 2 Item',
      'a2.c2': 'Row 2 Basis',
      'a2.markup': '15%',
    },
    cancellationNoticeApplies: false,
  }));
  assert.equal(preview.originalTemplate.report.customerReady, true);
  assert.deepEqual(
    preview.originalTemplate.report.prefills.map((p) => p.key),
    ['a1.c1', 'a1.c2', 'a1.markup', 'a2.c1', 'a2.c2', 'a2.markup'],
  );
  assert.ok(preview.originalTemplate.filledDocx);

  // 3. A pin whose distinct repeatKeyTemplate patterns only collide at a high overflow row (row 11: a{n}1 vs a1{n} => a111)
  //    still fails closed in paper.contract with template_pin_invalid (HTTP 422) before any values are used.
  const highCollisionPin = {
    ...collidingPin,
    templateId: 'high-row-collision-pin',
    fields: collidingPin.fields.map((field) => {
      if (field.key === 'a1.c1') return { ...field, key: 'k0', repeatKeyTemplate: 'a{n}1' };
      if (field.key === 'a1.c2') return { ...field, key: 'k1', repeatKeyTemplate: 'a1{n}' };
      return field;
    }),
  };
  ok(call('documents.load_contract_template', { templateId: 'high-row-collision-pin', pin: highCollisionPin, docxBase64 }));
  ok(call('estimate.import', {
    jobId: 'JOB-HIGH-OVERFLOW',
    customerName: 'Alder Creek Sample Household',
    siteLabel: '118 Maple Court, Sampleburg, WA',
    estimate: {
      defaultMarkupBps: 2000,
      taxRateBps: 850,
      categories: [{ categoryId: 'cat-1', code: '100', name: 'General' }],
      items: [
        { itemId: 'i-base', categoryId: 'cat-1', code: '100.1', name: 'Base Scope' },
        ...Array.from({ length: 11 }, (_, idx) => ({
          itemId: `i-alw-${idx + 1}`,
          categoryId: 'cat-1',
          code: `900.${idx + 1}`,
          name: `Allowance ${idx + 1}`,
          allowance: true,
        })),
      ],
      lines: [
        { lineId: 'l-base', itemId: 'i-base', name: 'Labor', unit: 'ls', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: null, taxable: true },
        ...Array.from({ length: 11 }, (_, idx) => ({
          lineId: `l-alw-${idx + 1}`,
          itemId: `i-alw-${idx + 1}`,
          name: `Material ${idx + 1}`,
          unit: 'ls',
          quantityThousandths: 1000,
          unitCostCents: 10_000 * (idx + 1),
          markupBps: 2000,
          taxable: true,
          allowance: true,
        })),
      ],
    },
  }));
  ok(call('estimate.accept', { jobId: 'JOB-HIGH-OVERFLOW', estimateRevision: 1, requestId: 'acc-high' }));
  refused(
    call('paper.contract', {
      jobId: 'JOB-HIGH-OVERFLOW',
      preview: true,
      templateId: 'high-row-collision-pin',
      cancellationNoticeApplies: false,
    }),
    'template_pin_invalid',
    422,
  );
});

test('accepted single-rate allowance with per-line rounding difference preserves true frozen rate, rejects substitute rates and dollar fees, and writes nothing on refusals', (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const directory = mkdtempSync(join(tmpdir(), 'projects-alw-round-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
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
        'contract.terms': { body: terms.body },
        'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
      },
    },
  }));
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  ok(call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }));

  // Invented single-rate allowance: two $100.10 lines at 15%.
  // Estimate rounds each line ($100.10 * 1.15 = $115.115 -> $115.12) and totals $230.24 pretax;
  // applying 15% to the aggregate base ($200.20 * 1.15) yields $230.23.
  const jobId = 'JOB-SINGLE-RATE-ROUND';
  const imported = ok<{ revision: number }>(call('estimate.import', {
    jobId,
    customerName: 'Alder Creek Sample Household',
    siteLabel: '118 Maple Court, Sampleburg, WA',
    estimate: {
      defaultMarkupBps: 2000,
      taxRateBps: 850,
      categories: [{ categoryId: 'cat-1', code: '100', name: 'General Scope' }],
      items: [
        { itemId: 'itm-base', categoryId: 'cat-1', code: '100.1', name: 'Base Scope' },
        { itemId: 'itm-alw', categoryId: 'cat-1', code: '100.2', name: 'Sample Tile Package', allowance: true },
      ],
      lines: [
        { lineId: 'ln-base', itemId: 'itm-base', name: 'Base work', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: null, taxable: true },
        { lineId: 'ln-alw-1', itemId: 'itm-alw', name: 'Tile field lot A', unit: 'lot', quantityThousandths: 1000, unitCostCents: 10_010, markupBps: 1500, taxable: true, allowance: true },
        { lineId: 'ln-alw-2', itemId: 'itm-alw', name: 'Tile field lot B', unit: 'lot', quantityThousandths: 1000, unitCostCents: 10_010, markupBps: 1500, taxable: true, allowance: true },
      ],
    },
  }));
  const accepted = ok<{ revision: number }>(call('estimate.accept', { jobId, estimateRevision: imported.revision, requestId: 'acc-round' }));
  const lock = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId }));
  const workingPdfBase64 = Buffer.from(syntheticRenderedAgreementPdf()).toString('base64');

  // Probe working preview first so staged proposal finishes, then snapshot disk to prove zero writes on all preview/refusal calls.
  const probe = ok<{
    originalTemplate: {
      filledDocx: null;
      bindingDigest: null;
      report: {
        customerReady: boolean;
        prefills: { key: string; suggestion: string | null }[];
        reconciliation: {
          allowances: {
            directCostCents: number;
            pretaxCents: number;
            inferredMarkupMicroPercent: number | null;
            markupReconciliationStatus: string;
          }[];
        };
      };
    };
  }>(call('paper.contract', {
    jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
  }));
  const diskBefore = snapshotDataDir(directory);

  // Accepted Estimate totals are preserved unaltered ($200.20 direct cost, $230.24 pretax) and true frozen 15% rate is preserved.
  assert.equal(probe.originalTemplate.report.reconciliation.allowances.length, 1);
  const alw = probe.originalTemplate.report.reconciliation.allowances[0]!;
  assert.equal(alw.directCostCents, 20_020);
  assert.equal(alw.pretaxCents, 23_024);
  assert.equal(alw.inferredMarkupMicroPercent, 15_000_000);
  assert.equal(alw.markupReconciliationStatus, 'unambiguous');
  assert.equal(probe.originalTemplate.report.prefills.find((p) => p.key === 'allowances.row1.markup')?.suggestion, '15%');

  const baseInputs = syntheticExplicitInputs({
    'allowances.row1.item': '100.2 Sample Tile Package',
    'allowances.row1.scope': 'Tile lots A and B supplied by contractor',
  });

  // 1. True frozen 15% rate succeeds along paper.contract working-preview path and preserves exact $200.20 / 15% / $230.24 in filled DOCX.
  const validPreview = ok<{
    originalTemplate: {
      bindingDigest: string;
      keepEligible: false;
      filledDocx: { sha256: string; bytesBase64: string };
      report: { customerReady: boolean; issues: string[] };
    };
  }>(call('paper.contract', {
    jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: { ...baseInputs, 'allowances.row1.markup': '15%' },
    cancellationNoticeApplies: false,
  }));
  assert.equal(validPreview.originalTemplate.report.customerReady, true, validPreview.originalTemplate.report.issues.join('; '));
  assert.match(validPreview.originalTemplate.bindingDigest, /^[0-9a-f]{64}$/);
  assert.equal(validPreview.originalTemplate.keepEligible, false);
  const docxBytes = Buffer.from(validPreview.originalTemplate.filledDocx.bytesBase64, 'base64');
  const docPart = readDocxZip(docxBytes).find((part) => part.name === 'word/document.xml')!;
  const outXml = new TextDecoder('utf-8').decode(
    extractZipPart(docPart, { inflateRaw: (bytes, max) => new Uint8Array(inflateRawSync(bytes, max !== undefined ? { maxOutputLength: max } : undefined)) }),
  );
  assert.deepEqual([...outXml.matchAll(/\[\[K\d+\]\]/g)].map((m) => m[0]), ['[[K35]]', '[[K36]]']);
  assert.match(outXml, /\$200\.20/);
  assert.match(outXml, />15%</);
  assert.match(outXml, /\$230\.24/);

  // 2. Substitute typed rates that happen to yield $230.24 (aggregate 15.005% or per-line 15.004%) and dollar fee ($30.04) MUST be refused.
  for (const badMarkup of ['15.005%', '15.004%', '$30.04', '$30.04 fixed markup', '0%']) {
    const rejected = ok<{
      readiness: { customerReady: boolean; issues: string[] };
      originalTemplate: { filledDocx: null; bindingDigest: null };
    }>(call('paper.contract', {
      jobId,
      preview: true,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: { ...baseInputs, 'allowances.row1.markup': badMarkup },
      cancellationNoticeApplies: false,
    }));
    assert.equal(rejected.readiness.customerReady, false, `Substitute markup "${badMarkup}" must not be customerReady`);
    assert.equal(rejected.originalTemplate.filledDocx, null, `Substitute markup "${badMarkup}" must block filledDocx`);
    assert.equal(rejected.originalTemplate.bindingDigest, null, `Substitute markup "${badMarkup}" must block bindingDigest`);
    assert.ok(
      rejected.readiness.issues.some((issue) => /does not match|confirm that percentage rather than substituting/i.test(issue)),
      `Expected unapproved markup refusal for "${badMarkup}", got: ${rejected.readiness.issues.join('; ')}`,
    );
    // Attempting to attach a working preview PDF with a substitute rate or fee fails closed with template_fill_incomplete (422).
    refused(
      call('paper.contract', {
        jobId,
        preview: true,
        templateId: 'sample-remodel-contract-v1',
        templateInputs: { ...baseInputs, 'allowances.row1.markup': badMarkup },
        cancellationNoticeApplies: false,
        renderedAgreementPdfBase64: workingPdfBase64,
        renderedAgreementBindingDigest: validPreview.originalTemplate.bindingDigest,
      }),
      'template_fill_incomplete',
      422,
    );
  }

  // Keep remains refused (unverified manual PDF) and zero bytes were written anywhere on disk.
  refused(
    call('contract.keep_paper', {
      jobId,
      baseRevision: accepted.revision,
      requestId: 'keep-round-unverified',
      estimateRevision: imported.revision,
      packetDigest: lock.packet.digest,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: { ...baseInputs, 'allowances.row1.markup': '15%' },
      cancellationNoticeApplies: false,
      renderedAgreementPdfBase64: workingPdfBase64,
      renderedAgreementBindingDigest: validPreview.originalTemplate.bindingDigest,
    }),
    'rendered_agreement_pdf_unverified',
    422,
  );
  assert.deepEqual(snapshotDataDir(directory), diskBefore, 'Working previews and refusals must write zero files');

  // 3. Missing saved revision provenance fails closed with typed accepted_revision_unavailable (409), clear recovery guidance, and zero disk writes.
  // While locked, an allowed rename advances the job to revision 2; removing revision 1's snapshot simulates missing revision provenance.
  ok(call('estimate.rename_item', { jobId, baseRevision: imported.revision, requestId: 'rename-locked', itemId: 'itm-base', name: 'Base Scope Updated' }));
  const jobsPath = join(directory, 'jobs.json');
  const jobsDb = JSON.parse(readFileSync(jobsPath, 'utf8')) as { jobs: Record<string, { snapshots?: Record<string, unknown> }> };
  delete jobsDb.jobs[jobId]!.snapshots?.[String(imported.revision)];
  writeFileSync(jobsPath, `${JSON.stringify(jobsDb)}\n`);
  const reloadedStore = createJobStore(directory);
  const diskAfterMissingRev = snapshotDataDir(directory);
  const missingRevErr = refused(
    runOperation(reloadedStore, 'paper.contract', {
      jobId,
      preview: true,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: { ...baseInputs, 'allowances.row1.markup': '15%' },
      cancellationNoticeApplies: false,
    }, actor, () => '2026-12-05T16:00:00.000Z', () => '2026-12-05'),
    'accepted_revision_unavailable',
    409,
  );
  assert.match(missingRevErr.message, /Restore|re-accept/i);
  assert.deepEqual(snapshotDataDir(directory), diskAfterMissingRev, 'Missing provenance refusal must write zero files');
});

test('local HTTP API JSON body loads representative synthetic DOCX above Windows argv size limit cleanly', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-tpl-http-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => void handleApi(store, request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  // Build an invented synthetic DOCX with a ~60 KB opaque non-compressible asset (>80,000 base64 chars, well past Windows 32 KB argv limit).
  const base = syntheticOriginalContractTemplate();
  const existingParts = readDocxZip(base.docxBytes).map((part) => ({
    name: part.name,
    content: extractZipPart(part, {
      inflateRaw: (bytes, max) => new Uint8Array(inflateRawSync(bytes, max !== undefined ? { maxOutputLength: max } : undefined)),
    }),
  }));
  const opaqueMedia = new Uint8Array(64_000);
  for (let offset = 0; offset < opaqueMedia.length; offset += 32) {
    const block = createHash('sha256').update(`synthetic-pad-${offset}`).digest();
    opaqueMedia.set(block.subarray(0, Math.min(32, opaqueMedia.length - offset)), offset);
  }
  const largeDocx = createDocxZip(
    [...existingParts, { name: 'word/media/synthetic-pad.bin', content: opaqueMedia }],
    { deflateRaw: (bytes) => new Uint8Array(deflateRawSync(bytes)) },
  );
  const largeBase64 = Buffer.from(largeDocx).toString('base64');
  assert.ok(largeBase64.length > 60_000, `Expected >60,000 base64 chars, got ${largeBase64.length}`);
  const largePin = {
    ...base.pin,
    templateId: 'sample-large-http-v1',
    templateSha256: sha(largeDocx),
    templateByteLength: largeDocx.byteLength,
  };

  const response = await fetch(`http://127.0.0.1:${address.port}/api/operations/documents.load_contract_template`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      actor: { kind: 'agent', label: 'HTTP body size proof' },
      input: { templateId: 'sample-large-http-v1', pin: largePin, docxBase64: largeBase64 },
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    ok: boolean;
    result?: { loaded: boolean; template: { templateId: string; templateSha256: string; state: string } };
  };
  assert.equal(body.ok, true);
  assert.equal(body.result?.loaded, true);
  assert.equal(body.result?.template.templateId, 'sample-large-http-v1');
  assert.equal(body.result?.template.templateSha256, sha(largeDocx));
  assert.equal(body.result?.template.state, 'verified');
});

test('F5 & F4 server boundary: paper.contract and contract.keep_paper refuse XML 1.0 illegal characters and >4,000-char values with zero writes, while preserving legal Unicode and 4,000-char inputs', (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const { directory, jobId, call, drawRevision, estimateRevision, packetDigest } = setupJob(t, { loadTerms: true });
  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
  ok(call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }));

  const baseInputs = syntheticZeroAllowanceInputs();
  const diskBefore = snapshotDataDir(directory);

  // Regular Office paste characters & noncharacters invalid in XML 1.0 are refused on both paper.contract and contract.keep_paper.
  for (const [label, badValue, expectedHex] of [
    ['vertical tab', 'Scope\u000bLine 2', 'U+000B'],
    ['form feed', 'Scope\u000cPage 2', 'U+000C'],
    ['U+0001 control', 'Scope\u0001Ref', 'U+0001'],
    ['U+FFFE noncharacter', 'Scope\ufffeRef', 'U+FFFE'],
    ['lone surrogate', 'Scope\ud800Ref', 'U+D800'],
  ] as const) {
    const previewErr = refused(
      call('paper.contract', {
        jobId,
        preview: true,
        templateId: 'sample-remodel-contract-v1',
        templateInputs: { ...baseInputs, 'scope.summary': badValue },
        cancellationNoticeApplies: false,
      }),
      'template_text_unsupported',
      422,
    );
    assert.ok(previewErr.message.includes(expectedHex), `${label}: expected ${expectedHex} in ${previewErr.message}`);
    assert.match(previewErr.message, /scope\.summary|Scope reference/i);

    const keepErr = refused(
      call('contract.keep_paper', {
        jobId,
        baseRevision: drawRevision,
        requestId: `keep-bad-xml-${expectedHex.replace('+', '-')}`,
        estimateRevision,
        packetDigest,
        templateId: 'sample-remodel-contract-v1',
        templateInputs: { ...baseInputs, 'scope.summary': badValue },
        cancellationNoticeApplies: false,
      }),
      'template_text_unsupported',
      422,
    );
    assert.ok(keepErr.message.includes(expectedHex), `${label} keep: expected ${expectedHex}`);
  }

  // 4,001 characters is refused (400 invalid_input), while 4,000 characters succeeds.
  const tooLongErr = refused(
    call('paper.contract', {
      jobId,
      preview: true,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: { ...baseInputs, 'scope.summary': 'x'.repeat(4001) },
      cancellationNoticeApplies: false,
    }),
    'invalid_input',
    400,
  );
  assert.match(tooLongErr.message, /4,000/);

  assert.deepEqual(snapshotDataDir(directory), diskBefore, 'Refusals must write zero files to disk');

  // Supported synthetic input at exact 4,000 characters and with legal Unicode/whitespace/supplementary code points succeeds.
  const unicodeValue = 'Café “North” — Tab\tLine\nTools 🔨 & Tile 𠮷 <ok>';
  const unicodePreview = ok<{
    originalTemplate: {
      filledDocx: { bytesBase64: string; sha256: string } | null;
      bindingDigest: string | null;
      report: { resolvedValues: Record<string, string> };
    };
  }>(call('paper.contract', {
    jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: { ...baseInputs, 'scope.summary': unicodeValue, 'client.contact': 'c'.repeat(4000) },
    cancellationNoticeApplies: false,
  }));
  assert.ok(unicodePreview.originalTemplate.filledDocx, 'Legal Unicode + 4,000-char field must produce filled DOCX');
  assert.match(unicodePreview.originalTemplate.bindingDigest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(unicodePreview.originalTemplate.report.resolvedValues['scope.summary'], unicodeValue);
  assert.equal(unicodePreview.originalTemplate.report.resolvedValues['client.contact']?.length, 4000);

  // Verify the produced DOCX contains the exact UTF-8 XML content cleanly.
  const docxBytes = new Uint8Array(Buffer.from(unicodePreview.originalTemplate.filledDocx.bytesBase64, 'base64'));
  const docPart = readDocxZip(docxBytes).find((part) => part.name === 'word/document.xml')!;
  const docXml = new TextDecoder('utf-8', { fatal: true }).decode(extractZipPart(docPart, {
    inflateRaw: (bytes, max) => new Uint8Array(inflateRawSync(bytes, max !== undefined ? { maxOutputLength: max } : undefined)),
  }));
  assert.ok(docXml.includes('Tools 🔨 &amp; Tile 𠮷 &lt;ok&gt;'));
  assert.ok(docXml.includes('c'.repeat(4000)));
});
