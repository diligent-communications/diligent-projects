// Issue #284: a Draw issued after an owner-item adjustment keeps its invoice-first composite, carrying the packet's
// Owner item adjustments flow section exactly as the standalone packet prints it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { drawInvoiceTextMode } from '../src/documents/draw-invoice-paper.ts';
import { framePaper, type PaperCommand } from '../src/documents/paper-frame.ts';
import type { PaperDescription } from '../src/documents/paper.ts';
import { deriveDraft, type EstimateTemplate } from '../src/estimate/model.ts';
import type { Packet } from '../src/jobs/packet.ts';
import type { Actor } from '../src/jobs/revision.ts';
import { billingStoreFor } from './billing-store.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { runOperation, type OperationAnswer } from './operations.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { after as noticeFormAfter, before as noticeFormBefore } from 'node:test';

useSyntheticNoticeForm({ before: noticeFormBefore, after: noticeFormAfter });

const template = JSON.parse(readFileSync(new URL('../src/estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate;
const agent: Actor = { kind: 'agent', label: 'Synthetic agent' };
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const texts = (page: readonly PaperCommand[]) =>
  page.filter((command): command is Extract<PaperCommand, { kind: 'text' }> => command.kind === 'text').map(({ value }) => value);

function withStore(run: (store: JobStore) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-284-'));
  try {
    run(createJobStore(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function ok(answer: OperationAnswer): Record<string, unknown> {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as Record<string, unknown>;
}

type Scenario = { adjust: 'none' | 'active' | 'net-zero'; final: boolean; cycles?: number };

/** A signed fixed-price job with Draw 1 issued before any adjustment, then Draw 2 prepared with the scenario's adjustments. */
function prepareJob(store: JobStore, jobId: string, { adjust, final, cycles = 1 }: Scenario) {
  const settings = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, agent, () => '2026-01-02T03:04:05.000Z');
  const call = (name: string, input: Record<string, unknown> = {}) => settings(name, { jobId, ...input });
  const record = () => drawsStoreFor(store).read(jobId)!;
  const write = (name: string, requestId: string, input: Record<string, unknown> = {}) =>
    call(name, { baseRevision: record().revision, requestId, ...input });
  const draft = deriveDraft(template, jobId);
  const base = draft.lines[0]!;
  store.createJob(jobId, {
    jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '1 Synthetic Way', templateId: draft.templateId, documents: [],
    draft: { ...draft, taxRateBps: 0, categories: draft.categories.filter(({ categoryId }) => categoryId === base.categoryId),
      items: [{ itemId: 'framing-item', categoryId: base.categoryId, name: 'Framing', code: '' },
        { itemId: 'fixture-item', categoryId: base.categoryId, name: 'Fixture', code: '' }],
      lines: [{ ...base, itemId: 'framing-item', lineId: 'framing', name: 'Framing', quantityThousandths: 1000, unitCostCents: 10000, markupBps: 0 },
        { ...base, itemId: 'fixture-item', lineId: 'fixture', name: 'Fixture', quantityThousandths: 1000, unitCostCents: 20000, markupBps: 2500 }],
    },
  });
  if (!billingStoreFor(store).read().settings.business.name) {
    ok(settings('billing.update_settings', { baseRevision: 1, requestId: 'business', business: syntheticContractBusiness }));
    const { terms, defectNotice, customerNotice } = syntheticContractWording;
    ok(settings('documents.load_wording', { baseRevision: 1, requestId: 'wording', pack: {
      schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
      papers: {
        'contract.terms': { body: terms.body },
        'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
        'contract.customer_notice': { title: customerNotice.title, citation: customerNotice.citation, body: customerNotice.body, note: customerNotice.note },
      },
    } }));
    loadSyntheticNoticeForm(settings);
  }
  const estimateRevision = 1;
  ok(call('estimate.accept', { estimateRevision, requestId: 'accept', contingencyCents: 5000 }));
  const { digest: packetDigest } = ok(call('estimate.lock_status')).packet as Packet;
  ok(write('contract.keep_paper', 'keep', { estimateRevision, packetDigest }));
  const contractPaperSha256 = ok(call('paper.contract')).sha256;
  ok(write('contract.record_signed', 'sign', { estimateRevision, packetDigest, contractPaperSha256, signedBy: 'Synthetic Customer', signedOn: '2020-01-01',
    document: { fileName: 'synthetic.txt', mediaType: 'text/plain' }, documentBase64: Buffer.from('Synthetic signed copy').toString('base64') }));
  ok(write('draws.create_draft', 'draw-1', { drawId: 'draw-1' }));
  ok(write('draws.set_line_amount', 'draw-1-framing', { drawId: 'draw-1', lineId: 'framing', currentCents: 1000 }));
  const firstInvoice = ok(write('draws.issue_draw', 'issue-1', { drawId: 'draw-1' })).invoice as { invoiceId: string };
  const history = () => [
    call('paper.contract', { revision: estimateRevision, packetDigest }), call('paper.draw', { drawId: 'draw-1' }), settings('paper.invoice', { invoiceId: firstInvoice.invoiceId }),
  ].map((answer) => {
    const { sha256: kept, bytesBase64 } = ok(answer) as { sha256: string; bytesBase64: string };
    assert.equal(sha256(Buffer.from(bytesBase64, 'base64')), kept);
    return kept;
  });
  const historical = history();

  ok(write('draws.create_draft', 'draw-2', { drawId: 'draw-2' }));
  ok(write('draws.set_line_amount', 'draw-2-framing', { drawId: 'draw-2', lineId: 'framing', currentCents: 500 }));
  if (adjust !== 'none') {
    ok(write('draws.set_line_amount', 'draw-2-fixture', { drawId: 'draw-2', lineId: 'fixture', currentCents: 2500 }));
    const actions: ('mark' | 'return')[] = adjust === 'active'
      ? [...Array.from({ length: cycles - 1 }, () => ['mark', 'return'] as const).flat(), 'mark']
      : Array.from({ length: cycles }, () => ['mark', 'return'] as const).flat();
    for (const [index, action] of actions.entries()) {
      const { baseRevision, estimateRevision: quoted, packetDigest: digest, signedCents, deltaCents } =
        ok(call('draws.owner_item_quote', { lineId: 'fixture', action }));
      ok(call('draws.adjust_owner_item', { baseRevision, requestId: `owner-${index}-${action}`, lineId: 'fixture', action,
        estimateRevision: quoted, packetDigest: digest, signedCents, deltaCents }));
    }
  }
  if (final) ok(write('draws.mark_draw_final', 'draw-2-final', { drawId: 'draw-2', final: true }));
  const issueInput = { baseRevision: record().revision, requestId: 'issue-2', drawId: 'draw-2' };
  return { call, settings, record, history, historical, issueInput };
}

function issueAndRead(store: JobStore, jobId: string, scenario: Scenario) {
  const job = prepareJob(store, jobId, scenario);
  const numbersBefore = Object.values(billingStoreFor(store).read().invoices).map(({ number }) => number);
  const answer = job.call('draws.issue_draw', job.issueInput);
  const invoice = ok(answer).invoice as { invoiceId: string; number: string; status: string };
  const invoices = Object.values(billingStoreFor(store).read().invoices);
  const packet = ok(job.call('paper.draw', { drawId: 'draw-2', preview: true })) as { sha256: string; bytesBase64: string; preview: PaperDescription };
  const composite = ok(job.settings('paper.invoice', { invoiceId: invoice.invoiceId, preview: true })) as
    { sha256: string; bytesBase64: string; preview: PaperDescription };
  return { ...job, invoice, invoices, numbersBefore, packet, composite };
}

/** The composite is the invoice section followed by the kept packet, section for section and page for page. */
function assertCompositeCarriesPacket(composite: PaperDescription, packet: PaperDescription, voided = false) {
  const tail = composite.sections!.slice(composite.sections!.length - packet.sections!.length);
  assert.deepEqual(tail, packet.sections);
  assert.ok(composite.sections!.slice(0, composite.sections!.length - packet.sections!.length).every(({ kind }) => kind === 'document'));
  const framed = framePaper(composite, drawInvoiceTextMode(composite));
  const packetFramed = framePaper(voided ? { ...packet, mark: 'VOID' } : packet);
  const invoicePages = framed.pages.length - packetFramed.pages.length;
  assert.ok(invoicePages >= 1);
  assert.deepEqual(framed.pages.slice(invoicePages), packetFramed.pages);
  return { framed, invoicePages };
}

function flowPages(framed: { pages: PaperCommand[][] }) {
  return framed.pages.filter((page) => texts(page).some((value) => value.startsWith('Owner item adjustments / ')));
}

function adjustmentCase(t: TestContext, store: JobStore, jobId: string, scenario: Scenario) {
  const issued = issueAndRead(store, jobId, scenario);
  const { invoice, invoices, numbersBefore, packet, composite, call, settings, record, history, historical, issueInput } = issued;

  // One invoice number, allocated once, on success.
  assert.equal(invoice.status, 'issued');
  assert.equal(invoices.length, numbersBefore.length + 1);
  assert.equal(numbersBefore.includes(invoice.number), false);
  assert.equal(new Set(invoices.map(({ number }) => number)).size, invoices.length);
  const draw = record().book.draws.find(({ drawId }) => drawId === 'draw-2')!;
  assert.equal(draw.status, 'issued');
  assert.equal(draw.issue!.invoiceId, invoice.invoiceId);
  assert.equal(draw.final ?? false, scenario.final);

  // Exact same-request replay keeps the original invoice identity and kept files, with no new invoice.
  const replay = ok(call('draws.issue_draw', issueInput));
  assert.deepEqual(replay.invoice, invoice);
  assert.equal(Object.keys(billingStoreFor(store).read().invoices).length, invoices.length);
  assert.equal((ok(call('paper.draw', { drawId: 'draw-2' })) as { sha256: string }).sha256, packet.sha256);
  assert.equal((ok(settings('paper.invoice', { invoiceId: invoice.invoiceId })) as { sha256: string }).sha256, composite.sha256);

  // One kept packet and one kept composite, each read back from its own bytes.
  for (const file of [packet, composite]) assert.equal(sha256(Buffer.from(file.bytesBase64, 'base64')), file.sha256);
  assert.notEqual(packet.sha256, composite.sha256);
  assert.equal(composite.preview.layout.name, 'draw-invoice');
  assert.equal(packet.preview.title, `${scenario.final ? 'Final ' : ''}Draw 2`);

  // The composite carries the packet's sections and pages unchanged, including the owner adjustments flow.
  const { framed, invoicePages } = assertCompositeCarriesPacket(composite.preview, packet.preview);
  const flowSections = packet.preview.sections!.filter(({ kind }) => kind === 'flow');
  const pagesOfFlow = flowPages(framed);
  // Earlier contract, Draw packet and invoice bytes are unchanged.
  assert.deepEqual(history(), historical);
  t.diagnostic(`${jobId} composite ${composite.sha256} packet ${packet.sha256} pages ${framed.pages.length} flowPages ${pagesOfFlow.length}`);
  if (scenario.adjust === 'none') {
    assert.equal(flowSections.length, 0);
    assert.equal(pagesOfFlow.length, 0);
    return { ...issued, framed, invoicePages };
  }
  assert.equal(flowSections.length, 1);
  assert.deepEqual(packet.preview.sections!.map(({ kind }) => kind).slice(0, 3), ['page', 'table-pages', 'flow']);
  assert.ok(pagesOfFlow.length >= 1);
  const flowTexts = pagesOfFlow.flatMap(texts);
  assert.ok(texts(pagesOfFlow[0]!).includes('Owner item adjustments'));
  const cycles = scenario.cycles ?? 1;
  const entries = scenario.adjust === 'active' ? cycles * 2 - 1 : cycles * 2;
  const operative = scenario.adjust === 'active' ? '$100.00' : '$350.00';
  assert.ok(flowTexts.includes(`Signed contract $350.00. Operative contract ${operative}.`), flowTexts.join(' | '));
  assert.equal(flowTexts.filter((value) => value === '2026-01-02 · Fixture · -$250.00').length, Math.ceil(entries / 2));
  assert.equal(flowTexts.filter((value) => value === '2026-01-02 · Fixture · $250.00').length, Math.floor(entries / 2));
  for (const [index, page] of pagesOfFlow.entries()) {
    assert.ok(texts(page).includes(`Owner item adjustments / ${index + 1} of ${pagesOfFlow.length}`));
    if (index > 0) assert.ok(texts(page).includes('Owner item adjustments (continued)'));
  }
  // Exact cents: the invoice face, the frozen packet and the printed cover agree.
  const snapshot = draw.issue!.snapshot;
  assert.equal(snapshot.ownerAdjustments?.signedCents, 35000);
  assert.equal(snapshot.ownerAdjustments?.operativeCents, scenario.adjust === 'active' ? 10000 : 35000);
  assert.equal(snapshot.ownerAdjustments?.entries.length, entries);
  const face = billingStoreFor(store).read().invoices[invoice.invoiceId]!.issue!.face;
  assert.equal(face.totalCents, snapshot.totals.customerChargeCents);
  assert.equal(face.totalCents, 500);
  assert.ok(texts(framed.pages[0]!).includes('$5.00'));
  assert.ok(texts(framed.pages[invoicePages]!).includes('$5.00'));
  return { ...issued, framed, invoicePages };
}

test('progress and Final Draws issue after an active owner adjustment with the adjustments page in the composite', (t) => withStore((store) => {
  for (const final of [false, true]) {
    adjustmentCase(t, store, `syn-284-active-${final ? 'final' : 'progress'}`, { adjust: 'active', final });
  }
}));

test('progress and Final Draws issue after a net-zero mark and return without dropping the adjustments page', (t) => withStore((store) => {
  for (const final of [false, true]) {
    adjustmentCase(t, store, `syn-284-net-zero-${final ? 'final' : 'progress'}`, { adjust: 'net-zero', final });
  }
}));

test('a multi-page adjustments flow keeps its own continuation title and page count inside the composite', (t) => withStore((store) => {
  const { framed } = adjustmentCase(t, store, 'syn-284-long-flow', { adjust: 'active', final: false, cycles: 20 });
  assert.ok(flowPages(framed).length >= 2);
}));

test('a voided adjusted Draw invoice prints VOID on every page, including the adjustments pages', (t) => withStore((store) => {
  const { invoice, settings, packet } = adjustmentCase(t, store, 'syn-284-void', { adjust: 'active', final: true });
  const { revision } = billingStoreFor(store).read().invoices[invoice.invoiceId]!;
  ok(settings('billing.void_invoice', { invoiceId: invoice.invoiceId, baseRevision: revision, requestId: 'void-2', reason: 'Synthetic void check' }));
  const voided = ok(settings('paper.invoice', { invoiceId: invoice.invoiceId, preview: true })) as { sha256: string; bytesBase64: string; preview: PaperDescription };
  assert.equal(sha256(Buffer.from(voided.bytesBase64, 'base64')), voided.sha256);
  assert.equal(voided.preview.mark, 'VOID');
  const { framed } = assertCompositeCarriesPacket(voided.preview, packet.preview, true);
  assert.ok(flowPages(framed).length >= 1);
  for (const [index, page] of framed.pages.entries()) assert.ok(texts(page).includes('VOID'), `page ${index + 1} lacks VOID`);
}));

test('a Draw without owner adjustments keeps the same composite shape (control)', (t) => withStore((store) => {
  for (const final of [false, true]) {
    adjustmentCase(t, store, `syn-284-control-${final ? 'final' : 'progress'}`, { adjust: 'none', final });
  }
}));
