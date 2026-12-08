import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
} from '../checks/contract-template-fixture.ts';
import type { ContractPacketDocument } from '../src/documents/contract-packet.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { PdfFile, type PdfValue } from '../src/documents/pdf-page-import.ts';
import { backupZip } from './backup.ts';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const actor = { kind: 'agent', label: 'Original template custody test' } as const;
const inflate = (bytes: Uint8Array) => new Uint8Array(inflateSync(bytes));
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
    const resources = file.dict(page.entries.get('Resources'), 'Resources');
    const xobjects = resources.entries.get('XObject');
    return {
      box,
      content: latin1(file.decode(stream.value, stream.stream!)),
      xobjectKeys: xobjects?.kind === 'dict' ? [...xobjects.entries.keys()] : [],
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

  const jobId = 'SYN-ORIG-JOB';
  ok(call('job.create', { jobId, customerName: 'Synthetic Family', siteLabel: '742 Cedar Lane' }));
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

test('private original contract template custody verifies pin digest, never returns raw DOCX in status, and refuses tampering', (t) => {
  const { call, directory } = setupJob(t);
  const { docxBytes, docxBase64, pin } = syntheticOriginalContractTemplate();
  assert.deepEqual(ok<{ templates: unknown[] }>(call('documents.template_status')).templates, []);

  // Tampered bytes are refused before writing anything.
  const tampered = Buffer.from(docxBytes);
  tampered[tampered.length - 18] ^= 1;
  refused(
    call('documents.load_contract_template', { templateId: 'synthetic-agreement-v1', pin, docxBase64: tampered.toString('base64') }),
    'contract_template_unverified',
    422,
  );
  assert.equal(existsSync(join(directory, 'contract-templates')), false);

  const loaded = ok<{ loaded: boolean; template: { templateId: string; state: string; places: number } }>(
    call('documents.load_contract_template', { templateId: 'synthetic-agreement-v1', pin, docxBase64 }),
  );
  assert.equal(loaded.loaded, true);
  assert.equal(loaded.template.state, 'verified');
  assert.equal(loaded.template.places, 95);

  const status = ok<{ templates: Array<{ templateId: string; state: string; templateSha256: string }> }>(call('documents.template_status'));
  assert.equal(status.templates.length, 1);
  assert.equal(status.templates[0]!.templateSha256, pin.templateSha256);
  assert.equal(JSON.stringify(status).includes(docxBase64.slice(0, 40)), false, 'status never leaks raw template bytes');
});

test('original-template contract assembles 9-page lossless agreement + defect notice + L&I form + accepted proposal into one immutable kept PDF', (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  // Deliberately do NOT load contract.terms: the original template supplies the agreement & terms!
  const { directory, jobId, call, drawRevision, estimateRevision, packetDigest, restart } = setupJob(t, { loadTerms: false });
  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
  ok(call('documents.load_contract_template', { templateId: 'synthetic-agreement-v1', pin, docxBase64 }));

  // 1. Draft preview without explicit inputs returns filled DOCX draft + readiness blockers separating explicit inputs from signing blanks.
  const draft = ok<PaperFile & { preview: ContractPacketDocument; readiness: { customerReady: boolean; issues: string[] }; originalTemplate: { filledDocx: { sha256: string; bytesBase64: string }; report: { missingExplicitInputs: string[]; signingBlanks: unknown[] } } }>(
    call('paper.contract', { jobId, preview: true, templateId: 'synthetic-agreement-v1' }),
  );
  assert.equal(draft.readiness.customerReady, false);
  assert.ok(draft.originalTemplate.report.missingExplicitInputs.length > 0);
  assert.equal(draft.originalTemplate.report.signingBlanks.length, 34);
  assert.equal(sha(Buffer.from(draft.originalTemplate.filledDocx.bytesBase64, 'base64')), draft.originalTemplate.filledDocx.sha256);
  // Contract terms wording is NOT reported as missing when original template is selected.
  assert.ok(!draft.readiness.issues.some((issue) => issue.startsWith('Contract terms ')));

  const explicitInputs = syntheticExplicitInputs({ 'allowance[1].basis': 'None' });

  // 2. Keep refuses if rendered multi-page agreement PDF is missing (never silently flattens!).
  refused(
    call('contract.keep_paper', {
      jobId, baseRevision: drawRevision, requestId: 'keep-no-pdf', estimateRevision, packetDigest,
      templateId: 'synthetic-agreement-v1', templateInputs: explicitInputs, cancellationNoticeApplies: false,
    }),
    'rendered_agreement_pdf_required',
    422,
  );

  // 3. Supply the 9-page Word-like rendered PDF of the filled agreement and keep the complete single packet!
  const renderedAgreement = syntheticRenderedAgreementPdf();
  const renderedAgreementBase64 = Buffer.from(renderedAgreement).toString('base64');

  const kept = ok<{ revision: number; data: { paper: { sha256: string }; layout: { name: string; version: number } } }>(
    call('contract.keep_paper', {
      jobId, baseRevision: drawRevision, requestId: 'keep-orig', estimateRevision, packetDigest,
      templateId: 'synthetic-agreement-v1',
      templateInputs: explicitInputs,
      cancellationNoticeApplies: false,
      renderedAgreementPdfBase64: renderedAgreementBase64,
    }),
  );
  assert.deepEqual(kept.data.layout, { name: 'contract-composed', version: 1 });

  const readKept = ok<PaperFile & { preview: ContractPacketDocument; kept: boolean }>(call('paper.contract', { jobId, preview: true }));
  assert.equal(readKept.kept, true);
  assert.equal(readKept.sha256, kept.data.paper.sha256);
  const pdfBytes = Buffer.from(readKept.bytesBase64, 'base64');
  assert.equal(sha(pdfBytes), readKept.sha256);

  // Verify exact page order in the single printable PDF:
  // Pages 1..9: original agreement Form XObjects (/OF0../OF8), ZERO generated cover or extra headers/footers!
  // Page 10: Statutory Construction Defect Notice (RCW 64.50.050)
  // Page 11: Original L&I Notice to Customer (F625-030-000, /OF9 Do, 5 filled fields, Day/Month/Year blank)
  // Pages 12..N: Accepted Proposal (continuous numbering)
  const pages = readPdfPages(pdfBytes);
  assert.ok(pages.every((page) => page.box.join(' ') === '0 0 612 792'), 'Every packet page is US Letter');
  for (let i = 0; i < 9; i += 1) {
    assert.ok(pages[i]!.content.includes(`/OF${i} Do`), `Page ${i + 1} places verbatim original agreement Form XObject /OF${i}`);
    assert.equal(pages[i]!.content.includes('Tj'), false, `Page ${i + 1} has zero extra Projects text stamped over the original`);
  }
  assert.match(pages[9]!.content, /Construction defect notice/, 'Page 10 is the approved statutory defect notice');
  assert.match(pages[9]!.content, new RegExp(`10 of ${pages.length}`), 'Defect notice is continuously numbered after original pages');
  assert.ok(pages[10]!.content.includes('/OF9 Do'), 'Page 11 is the verbatim L&I Notice to Customer form');
  assert.match(pages[11]!.content, new RegExp(`Accepted proposal / 12 of ${pages.length}`), 'Page 12 starts the accepted proposal');

  // 4. Backup verifies cleanly with both installed template and kept original-template contract!
  const backup = backupZip(directory, new Date('2026-12-05T16:05:00.000Z'));
  assert.ok(backup.manifest.entries.some((entry) => entry.path === 'contract-templates/synthetic-agreement-v1/template.docx'));
  assert.ok(backup.manifest.entries.some((entry) => entry.path === `paper/${kept.data.paper.sha256}/file.pdf`));

  // 5. Removing the installed template and restarting does NOT affect the immutable kept PDF or signing!
  ok(call('documents.remove_contract_template', { templateId: 'synthetic-agreement-v1' }));
  restart();
  const afterRestart = ok<PaperFile>(call('paper.contract', { jobId }));
  assert.equal(afterRestart.sha256, readKept.sha256);
  assert.equal(afterRestart.bytesBase64, readKept.bytesBase64);
  assert.deepEqual(readFileSync(join(directory, 'paper', readKept.sha256, 'file.pdf')), pdfBytes);

  // Signing binds to the kept original-template contract SHA-256 seamlessly.
  ok(call('contract.record_signed', {
    jobId, baseRevision: kept.revision, requestId: 'sign-orig',
    estimateRevision, packetDigest, contractPaperSha256: readKept.sha256,
    signedBy: 'Synthetic Owner', signedOn: '2026-12-05',
  }));
});

test('nonzero contingency fails closed for original-template contract while standard composed contract remains unaffected when no template is chosen', (t) => {
  const formPin = pinSyntheticNoticeForm(t);
  const { jobId, call, drawRevision, estimateRevision, packetDigest } = setupJob(t, { loadTerms: true, contingencyCents: 100_000 });
  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
  ok(call('documents.load_contract_template', { templateId: 'synthetic-agreement-v1', pin, docxBase64 }));

  // Selecting original template fails closed on nonzero contingency!
  refused(
    call('paper.contract', { jobId, preview: true, templateId: 'synthetic-agreement-v1' }),
    'contingency_not_supported_in_template',
    422,
  );

  // Without templateId, existing standard composed contract still works unchanged!
  const standardKeep = ok<{ data: { paper: { sha256: string } } }>(
    call('contract.keep_paper', { jobId, baseRevision: drawRevision, requestId: 'keep-standard', estimateRevision, packetDigest }),
  );
  assert.match(standardKeep.data.paper.sha256, /^[0-9a-f]{64}$/);
});
