import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inflateSync } from 'node:zlib';
import { pinSyntheticNoticeForm, syntheticNoticeFormPdf } from '../checks/approved-form-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import type { ContractPacketDocument } from '../src/documents/contract-packet.ts';
import { noticeToCustomerForm, placeNoticeFormText } from '../src/documents/notice-form.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { importPdfPage, PdfFile, type PdfValue } from '../src/documents/pdf-page-import.ts';
import { approvedFormPath } from './approved-form-store.ts';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const actor = { kind: 'agent', label: 'Synthetic notice form test' } as const;
const inflate = (bytes: Uint8Array) => new Uint8Array(inflateSync(bytes));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const acknowledgment = 'I have received a copy of this disclosure statement.';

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

type ContractRead = PaperFile & { preview?: ContractPacketDocument; readiness?: { customerReady: boolean; issues: string[] } };

/** An accepted synthetic job with complete contract setup, including typed customer notice wording from earlier installs. */
function setup(t: TestContext, business: Partial<typeof syntheticContractBusiness> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-notice-form-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => '2026-12-05T16:00:00.000Z', () => '2026-12-05');
  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'business', business: { ...syntheticContractBusiness, ...business } }));
  const { terms, defectNotice, customerNotice } = syntheticContractWording;
  ok(call('documents.load_wording', { baseRevision: 1, requestId: 'wording', pack: {
    schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
    papers: {
      'contract.terms': { body: terms.body },
      'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
      'contract.customer_notice': { title: customerNotice.title, citation: customerNotice.citation, body: customerNotice.body, note: customerNotice.note },
    },
  } }));
  const jobId = 'SYN-NOTICE-FORM';
  ok(call('job.create', { jobId, customerName: 'Synthetic Family', siteLabel: '742 Cedar Lane' }));
  let revision = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' })).revision;
  revision = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: revision, requestId: 'tax', taxRateBps: 850 })).revision;
  const estimate = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [index, row] of estimate.rows.filter((candidate) => candidate.kind === 'line').entries()) {
    revision = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: revision, requestId: `q${index}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  const accepted = ok<{ revision: number }>(call('estimate.accept', { jobId, estimateRevision: revision, requestId: 'accept' }));
  const packetDigest = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;
  const keep = (requestId: string) => call('contract.keep_paper', {
    jobId, baseRevision: accepted.revision, requestId, estimateRevision: revision, packetDigest,
  });
  return {
    directory, jobId, call, keep, estimateRevision: revision,
    restart: () => {
      store = createJobStore(directory);
    },
  };
}

type PageInfo = { box: number[]; content: string; xobjects: Map<string, PdfValue> };

/** Every page of a made PDF with its box and decoded page content. */
function readPages(bytes: Uint8Array): { file: PdfFile; pages: PageInfo[] } {
  const file = new PdfFile(bytes, inflate);
  const root = file.dict(file.trailer.entries.get('Root'), 'Catalog');
  const pagesDict = file.dict(root.entries.get('Pages'), 'Pages');
  const kids = file.resolve(pagesDict.entries.get('Kids'));
  assert.equal(kids?.kind, 'array');
  const pages = (kids as { items: PdfValue[] }).items.map((kid) => {
    const page = file.dict(kid, 'Page');
    const box = file.resolve(page.entries.get('MediaBox')) as { items: { value: number }[] };
    const contents = page.entries.get('Contents') as { num: number };
    const content = file.object(contents.num);
    const resources = file.dict(page.entries.get('Resources'), 'Resources');
    const xobjects = resources.entries.get('XObject');
    return {
      box: box.items.map((item) => item.value),
      content: latin1(file.decode(content.value, content.stream!)),
      xobjects: xobjects?.kind === 'dict' ? xobjects.entries : new Map(),
    };
  });
  return { file, pages };
}

test('the approved original is loaded only from its exact bytes, once, and never returned', (t) => {
  const pin = pinSyntheticNoticeForm(t);
  const { directory, call } = setup(t);
  const status = () => ok<{ forms: Array<{ form: string; state: string; expectedSha256: string }> }>(call('documents.form_status')).forms;
  assert.deepEqual(status().map(({ form, state, expectedSha256 }) => ({ form, state, expectedSha256 })), [
    { form: 'F625-030-000', state: 'missing', expectedSha256: pin.sha256 },
  ]);

  // A different PDF, or a changed byte, is refused by name and nothing is written.
  const changed = Buffer.from(pin.bytes);
  changed[changed.length - 10] ^= 1;
  const wrong = refused(call('documents.load_form', { form: 'F625-030-000', bytesBase64: changed.toString('base64') }), 'approved_form_unverified', 422);
  assert.match(wrong.message, /not the approved original of Washington L&I Notice to Customer form F625-030-000 \(revision 12-2015\)\. Nothing was loaded\./);
  assert.equal(existsSync(join(directory, 'approved-forms')), false);
  refused(call('documents.load_form', { form: 'F999-000-000', bytesBase64: pin.base64 }), 'invalid_input', 400);

  const loaded = ok<{ loaded: boolean; state: { state: string; sha256: string } }>(call('documents.load_form', { form: 'F625-030-000', bytesBase64: pin.base64 }));
  assert.deepEqual([loaded.loaded, loaded.state], [true, { state: 'verified', sha256: pin.sha256 }]);
  const path = approvedFormPath(directory, noticeToCustomerForm);
  assert.deepEqual(readFileSync(path), Buffer.from(pin.bytes));
  assert.deepEqual(readdirSync(join(directory, 'approved-forms')), [`${pin.sha256}.pdf`]);
  const again = ok<{ loaded: boolean }>(call('documents.load_form', { form: 'F625-030-000', bytesBase64: pin.base64 }));
  assert.equal(again.loaded, false);
  const verified = status()[0]!;
  assert.equal(verified.state, 'verified');
  assert.equal(JSON.stringify(verified).includes(pin.base64.slice(0, 40)), false, 'the status never carries the original');
});

test('without a verified original, keep refuses by the form name and keeps nothing; the draft names the same issue', (t) => {
  const pin = pinSyntheticNoticeForm(t);
  const { directory, call, keep, jobId } = setup(t);
  const paperBefore = existsSync(join(directory, 'paper')) ? readdirSync(join(directory, 'paper')).sort() : [];
  const draws = readFileSync(join(directory, 'draws.json'));

  const missing = refused(keep('keep-missing'), 'notice_form_unavailable', 409);
  assert.equal(missing.message, 'Washington L&I Notice to Customer form F625-030-000 is not loaded in this install. Nothing was kept.');
  assert.deepEqual(missing.details, { form: 'F625-030-000', reason: 'missing' });
  const draft = ok<ContractRead>(call('paper.contract', { jobId, preview: true }));
  assert.equal(draft.readiness?.customerReady, false);
  assert.deepEqual(draft.readiness?.issues, ['Washington L&I Notice to Customer form F625-030-000 is not loaded in this install.']);
  assert.equal(draft.preview?.noticeForm, undefined);
  // The draft holds a readiness page in the form's place: never a retyped notice or a generated acknowledgment.
  const sections = draft.preview!.contract.sections!;
  assert.equal(sections.length, 4);
  assert.deepEqual(sections[3]!.kind === 'flow' && sections[3]!.blocks.map((block) => block.kind), ['banner']);
  assert.equal(JSON.stringify(draft.preview).includes(syntheticContractWording.customerNotice.body.slice(0, 40)), false);
  assert.equal(JSON.stringify(draft.preview).includes(acknowledgment), false);

  // An install copy that is no longer the original (changed on disk) is refused the same way.
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: pin.base64 }));
  const path = approvedFormPath(directory, noticeToCustomerForm);
  const tampered = Buffer.from(pin.bytes);
  tampered[20] ^= 1;
  writeFileSync(path, tampered);
  assert.equal(ok<{ forms: Array<{ state: string }> }>(call('documents.form_status')).forms[0]!.state, 'unverified');
  const unverified = refused(keep('keep-unverified'), 'notice_form_unavailable', 409);
  assert.deepEqual(unverified.details, { form: 'F625-030-000', reason: 'unverified' });
  assert.match(ok<ContractRead>(call('paper.contract', { jobId, preview: true })).readiness!.issues[0]!, /does not match the approved original/);
  // Loading the original again restores the copy.
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: pin.base64 }));
  assert.deepEqual(readFileSync(path), Buffer.from(pin.bytes));

  assert.deepEqual(existsSync(join(directory, 'paper')) ? readdirSync(join(directory, 'paper')).sort() : [], paperBefore);
  assert.deepEqual(readFileSync(join(directory, 'draws.json')), draws);
});

test('the kept contract carries the original page unchanged after the defect notice, with only its designated fields filled', (t) => {
  const pin = pinSyntheticNoticeForm(t);
  const { call, keep, jobId } = setup(t);
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: pin.base64 }));

  const draft = ok<ContractRead>(call('paper.contract', { jobId, preview: true }));
  assert.equal(draft.readiness?.customerReady, true);
  ok(keep('keep'));
  const kept = ok<ContractRead>(call('paper.contract', { jobId, preview: true }));
  const bytes = Buffer.from(kept.bytesBase64, 'base64');
  assert.equal(sha(bytes), kept.sha256);
  assert.deepEqual(kept.layout, { name: 'contract-composed', version: 1 });

  // One acknowledgment: the typed Notice to Customer section and its generated receipt line are gone.
  const preview = kept.preview!;
  const labels = preview.contract.sections!.map((section) => (section.kind === 'flow' ? section.sectionLabel : section.kind));
  assert.equal(labels.length, 3);
  assert.deepEqual(labels.slice(1), ['Terms and signatures', 'Construction defect notice']);
  assert.equal(JSON.stringify(preview).includes(acknowledgment), false);
  assert.equal(latin1(bytes).includes(acknowledgment), false);
  assert.equal(JSON.stringify(preview).includes(syntheticContractWording.customerNotice.body.slice(0, 40)), false);
  const expiration = 'December 31, 2027';
  // The original prints its own dollar sign before each bond or deposit blank, so the amount is filled bare.
  const bond = '30,000.00';
  assert.deepEqual(preview.noticeForm, {
    form: 'F625-030-000', revision: '12-2015', sha256: pin.sha256,
    fields: [
      { name: 'Business Name', value: syntheticContractBusiness.name },
      { name: 'Registration Number', value: syntheticContractBusiness.contractorRegistrationNumber },
      { name: 'State Bond or Deposit Amount', value: bond },
      { name: "Expiration of Contractor's Registration", value: expiration },
      { name: 'State Bond or Deposit to Pay Valid Claims Up To', value: bond },
    ],
  });

  const { file, pages } = readPages(bytes);
  // Every page is digital US Letter; the original sits after the three agreement pages and before the proposal.
  assert.ok(pages.every((page) => page.box.join(' ') === '0 0 612 792'));
  const formIndex = pages.findIndex((page) => page.content.includes('/OF0 Do'));
  assert.equal(formIndex, 3);
  assert.match(pages[formIndex - 1]!.content, /Construction defect notice/);
  assert.match(pages[formIndex + 1]!.content, /Accepted proposal \/ 5 of /);
  assert.match(pages[0]!.content, new RegExp(`/ 1 of ${pages.length}\\)`));
  // Nothing of ours is printed on the original page except the filled values: no footer, page number or draft mark.
  const formContent = pages[formIndex]!.content;
  const shown = [...formContent.matchAll(/\(((?:[^()\\]|\\.)*)\) Tj/g)].map((match) => match[1]);
  assert.deepEqual(shown, [syntheticContractBusiness.name, syntheticContractBusiness.contractorRegistrationNumber, bond, expiration, bond]);
  assert.ok(formContent.startsWith('q 1 0 0 1 0 0 cm\n/OF0 Do\nQ') || formContent.includes('q 1 0 0 1 0 0 cm /OF0 Do Q'));

  // Each value is drawn at its widget in the form's 12 pt Times-Roman; the customer's day, month, year stay empty.
  const placed = placeNoticeFormText(noticeToCustomerForm, preview.noticeForm!);
  const draws = [...formContent.matchAll(/BT\n\/(F\d+) ([\d.]+) Tf\n[\d.]+ TL\n[^\n]*\n([\d.]+) ([\d.]+) Td\n\((.*)\) Tj\nET/g)];
  assert.equal(draws.length, 5);
  draws.forEach((match, index) => {
    const at = placed[index]!;
    assert.equal(Number(match[2]), 12);
    assert.ok(Math.abs(Number(match[3]) - at.x) < 0.01 && Math.abs(Number(match[4]) - (792 - at.y)) < 0.01, `${at.name} position`);
    const [x1, y1, x2, y2] = noticeToCustomerForm.fields.find((field) => field.name === at.name)!.rect;
    assert.ok(Number(match[3]) > x1 && Number(match[3]) < x2 && Number(match[4]) > y1 && Number(match[4]) < y2);
  });
  for (const name of noticeToCustomerForm.customer) {
    const [x1, y1, x2, y2] = noticeToCustomerForm.fields.find((field) => field.name === name)!.rect;
    assert.ok(draws.every((match) => !(Number(match[3]) >= x1 && Number(match[3]) <= x2 && Number(match[4]) >= y1 && Number(match[4]) <= y2)), `${name} stays blank`);
  }

  // The original's page content and resources are carried byte for byte inside the Form XObject.
  const original = importPdfPage(syntheticNoticeFormPdf(), inflate);
  const xobject = pages[formIndex]!.xobjects.get('OF0');
  assert.equal(xobject?.kind, 'ref');
  const form = file.object((xobject as { num: number }).num);
  assert.deepEqual(Buffer.from(form.stream!), Buffer.from(original.content.bytes));
  const formDict = form.value as { entries: Map<string, PdfValue> };
  assert.deepEqual(file.resolve(formDict.entries.get('BBox')), { kind: 'array', items: [0, 0, 612, 792].map((value) => ({ kind: 'number', text: String(value), value })) });
  assert.equal(latin1(bytes).includes('/Annots'), false, 'no interactive widgets or Reset button are copied');

  // One dollar sign per bond or deposit blank: the original's own, printed just left of the widget. Nothing filled adds one.
  const printedMarks = [...new TextDecoder('latin1').decode(inflate(original.content.bytes)).matchAll(/([\d.]+) ([\d.]+) Td \(\$\) Tj/g)];
  assert.equal(printedMarks.length, 2);
  for (const [index, name] of noticeToCustomerForm.fill.bondOrDeposit.entries()) {
    const [x1, y1, , y2] = noticeToCustomerForm.fields.find((field) => field.name === name)!.rect;
    const markX = Number(printedMarks[index]![1]);
    assert.ok(markX < x1 && x1 - markX < 8 && Number(printedMarks[index]![2]) > y1 && Number(printedMarks[index]![2]) < y2, `${name} has the printed mark`);
    const filled = draws.find((match) => Math.abs(Number(match[3]) - (x1 + 2)) < 0.01)!;
    assert.equal(filled[5], bond, `${name} is filled bare`);
  }
  assert.ok(draws.every((match) => !match[5]!.includes('$')), 'no filled value carries a currency symbol');
});

test('kept contract bytes and the installed original stay byte for byte across Settings, wording, form changes and restart', (t) => {
  const pin = pinSyntheticNoticeForm(t);
  const { directory, call, keep, jobId, restart, estimateRevision } = setup(t);
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: pin.base64 }));
  const kept = ok<{ data: { paper: { sha256: string } } }>(keep('keep'));
  const first = ok<ContractRead>(call('paper.contract', { jobId }));
  const keptPath = join(directory, 'paper', kept.data.paper.sha256, 'file.pdf');
  const keptBytes = readFileSync(keptPath);
  assert.equal(sha(keptBytes), first.sha256);
  const proposal = ok<PaperFile>(call('paper.estimate', { jobId, revision: estimateRevision }));

  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'business-2', business: {
    name: 'Renamed Sample Builder', contractorRegistrationNumber: 'SYNBLDR*999ZZ', contractorRegistrationExpirationDate: '2029-01-31', contractorBondOrDepositCents: 15_000_00,
  } }));
  const wording = ok<{ revision: number }>(call('documents.wording_status'));
  ok(call('documents.remove_wording', { baseRevision: wording.revision, requestId: 'remove-terms', paper: 'contract.terms' }));
  rmSync(approvedFormPath(directory, noticeToCustomerForm));
  restart();

  const after = ok<ContractRead>(call('paper.contract', { jobId }));
  assert.equal(after.sha256, first.sha256);
  assert.equal(after.bytesBase64, first.bytesBase64);
  assert.deepEqual(readFileSync(keptPath), keptBytes);
  assert.equal(ok<PaperFile>(call('paper.estimate', { jobId, revision: estimateRevision })).sha256, proposal.sha256);
  // Replaying the keep returns the same kept paper without needing the original again.
  assert.equal(ok<{ data: { paper: { sha256: string } }; replayed: boolean }>(keep('keep')).data.paper.sha256, kept.data.paper.sha256);
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: pin.base64 }));
  assert.deepEqual(readFileSync(approvedFormPath(directory, noticeToCustomerForm)), Buffer.from(pin.bytes));
});

test('a business name with a WinAnsi character prints in the form field; a character the field cannot print is refused by name and nothing is kept', (t) => {
  const pin = pinSyntheticNoticeForm(t);
  const paperFiles = (directory: string) => (existsSync(join(directory, 'paper')) ? readdirSync(join(directory, 'paper')).sort() : []);

  // U+0141 is outside the form's Times-Roman WinAnsi set: the draft and keep refuse by code and field, and nothing is kept.
  const unsupported = setup(t, { name: 'Sample Łuk Builders' });
  ok(unsupported.call('documents.load_form', { form: 'F625-030-000', bytesBase64: pin.base64 }));
  const before = paperFiles(unsupported.directory);
  const draws = readFileSync(join(unsupported.directory, 'draws.json'));
  for (const answer of [unsupported.call('paper.contract', { jobId: unsupported.jobId, preview: true }), unsupported.keep('keep-unsupported')]) {
    const error = refused(answer, 'contract_text_unsupported', 422);
    assert.equal(error.message, 'The contract PDF cannot print Unicode U+0141. The source text is still saved.');
    assert.deepEqual(error.details, { field: 'Business Name', codePoint: 0x141, unicode: 'U+0141' });
  }
  assert.deepEqual(paperFiles(unsupported.directory), before);
  assert.deepEqual(readFileSync(join(unsupported.directory, 'draws.json')), draws);

  // U+2019 is a WinAnsi character of the field's standard Times-Roman: it prints, and the contract is kept.
  const name = 'Sample O’Neil Builders';
  const curly = setup(t, { name });
  ok(curly.call('documents.load_form', { form: 'F625-030-000', bytesBase64: pin.base64 }));
  const draft = ok<ContractRead>(curly.call('paper.contract', { jobId: curly.jobId, preview: true }));
  assert.equal(draft.readiness?.customerReady, true);
  assert.equal(draft.preview!.noticeForm!.fields[0]!.value, name);
  ok(curly.keep('keep-curly'));
  const kept = ok<ContractRead>(curly.call('paper.contract', { jobId: curly.jobId, preview: true }));
  const { pages } = readPages(Buffer.from(kept.bytesBase64, 'base64'));
  const formContent = pages.find((page) => page.content.includes('/OF0 Do'))!.content;
  // The standard font's WinAnsi encoding prints U+2019 as byte 0x92, inside the widget at full size.
  const drawn = [...formContent.matchAll(/BT\n\/F\d+ ([\d.]+) Tf\n[\d.]+ TL\n[^\n]*\n([\d.]+) ([\d.]+) Td\n\((.*)\) Tj\nET/g)][0]!;
  assert.equal(drawn[4], 'Sample O\x92Neil Builders');
  assert.equal(Number(drawn[1]), 12);
});