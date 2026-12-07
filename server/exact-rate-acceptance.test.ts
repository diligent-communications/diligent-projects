// An exact line markup (`markupMicroPercent`) is kept through acceptance: the accepted line amounts stay the exact
// estimate amounts they always were, the Draw book records the exact rate beside them instead of a rounded or default
// rate, and Draws, invoices and kept papers read back those amounts unchanged. Cost-Plus terms keep whole rates and
// refuse an exact-rate line by name. Synthetic data only, in disposable stores.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { framePaper, type PaperCommand } from '../src/documents/paper-frame.ts';
import type { PaperDescription } from '../src/documents/paper.ts';
import type { Packet } from '../src/jobs/packet.ts';
import type { Actor } from '../src/jobs/revision.ts';
import { billingStoreFor } from './billing-store.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { runOperation, type OperationAnswer } from './operations.ts';

useSyntheticNoticeForm({ before, after });

const agent: Actor = { kind: 'agent', label: 'Synthetic exact-rate agent' };
const jobId = 'SYN-EXACT-1';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
// 12.345678%, 0.000001% and 987.654321% as exact rates (percent × 1,000,000).
const fine = 12_345_678;
const tiny = 1;
const high = 987_654_321;

type Row = Record<string, unknown>;
type BookLine = { lineId: string; markupBps: number | null; markupMicroPercent?: number; approvedCents: number; pricing: string; taxable?: boolean };

function withStore(run: (store: JobStore) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-exact-accept-'));
  try {
    run(createJobStore(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function storeBytes(store: JobStore) {
  const files: Record<string, string> = {};
  for (const name of readdirSync(store.directory, { recursive: true }) as string[]) {
    const path = join(store.directory, name);
    if (statSync(path).isFile()) files[name] = readFileSync(path, 'base64');
  }
  return files;
}

function ok(answer: OperationAnswer): Row {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as Row;
}

/** The answer is refused with this code and the store is byte for byte unchanged. */
function refusedWithoutWrite(store: JobStore, attempt: () => OperationAnswer, code: string, pattern?: RegExp) {
  const beforeBytes = storeBytes(store);
  const answer = attempt();
  assert.equal(answer.ok, false, `should be refused with ${code}`);
  if (!answer.ok) {
    assert.equal(answer.error.code, code, answer.error.message);
    if (pattern) assert.match(answer.error.message, pattern);
  }
  assert.deepEqual(storeBytes(store), beforeBytes, 'a refusal writes nothing');
  return answer.ok ? null : answer.error;
}

const exactLines: Row[] = [
  { lineId: 'syn-fine', itemId: 'syn-item', name: 'Synthetic fine rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: null, markupMicroPercent: fine, taxable: true },
  { lineId: 'syn-tiny', itemId: 'syn-item', name: 'Synthetic tiny rate', unit: 'EA', quantityThousandths: 3000, unitCostCents: 3333, markupBps: null, markupMicroPercent: tiny, taxable: false },
  { lineId: 'syn-high', itemId: 'syn-item', name: 'Synthetic high rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 1_000_000, markupBps: null, markupMicroPercent: high, taxable: true },
  { lineId: 'syn-whole', itemId: 'syn-item', name: 'Synthetic whole rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 1235, taxable: true },
  { lineId: 'syn-zero', itemId: 'syn-item', name: 'Synthetic zero rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 5000, markupBps: 0, taxable: false },
  { lineId: 'syn-default', itemId: 'syn-item', name: 'Synthetic default rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 5000, markupBps: null, taxable: true },
];

function importPayload(lines: Row[] = exactLines): Row {
  return {
    jobId,
    customerName: 'Synthetic Customer',
    siteLabel: '3 Synthetic Court, Sampletown',
    estimate: {
      defaultMarkupBps: 1000,
      taxRateBps: 1025,
      categories: [{ categoryId: 'syn-cat', code: 'S01', name: 'Synthetic Category' }],
      items: [{ itemId: 'syn-item', categoryId: 'syn-cat', code: 'S01.1', name: 'Synthetic Item' }],
      lines,
    },
  };
}

function session(store: JobStore, lines?: Row[]) {
  const settings = (name: string, input: Row) => runOperation(store, name, input, agent, () => '2026-01-02T03:04:05.000Z');
  const call = (name: string, input: Row = {}) => settings(name, { jobId, ...input });
  ok(settings('estimate.import', importPayload(lines)));
  const record = () => drawsStoreFor(store).read(jobId)!;
  let n = 0;
  return {
    settings,
    call,
    record,
    write: (name: string, input: Row = {}) => call(name, { baseRevision: record().revision, requestId: `w-${n += 1}`, ...input }),
    book: () => ((ok(call('draws.get_book')).data as Row).book as { lines: BookLine[] }),
    rows: () => new Map(((ok(call('estimate.read')).rows as Row[]).filter((row) => row.kind === 'line')).map((row) => [row.lineId as string, row])),
    estimateTotal: () => (ok(call('estimate.read')).amounts as Row).totalCents as number,
  };
}

/** Business, wording and notice form, so a contract can be kept and signed. */
function paperSetup(s: ReturnType<typeof session>) {
  ok(s.settings('billing.update_settings', { baseRevision: 1, requestId: 'business', business: syntheticContractBusiness }));
  const { terms, defectNotice, customerNotice } = syntheticContractWording;
  ok(s.settings('documents.load_wording', { baseRevision: 1, requestId: 'wording', pack: {
    schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
    papers: {
      'contract.terms': { body: terms.body },
      'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
      'contract.customer_notice': { title: customerNotice.title, citation: customerNotice.citation, body: customerNotice.body, note: customerNotice.note },
    },
  } }));
  loadSyntheticNoticeForm(s.settings);
}

function signContract(s: ReturnType<typeof session>, estimateRevision: number) {
  const { digest: packetDigest } = ok(s.call('estimate.lock_status')).packet as Packet;
  ok(s.write('contract.keep_paper', { estimateRevision, packetDigest }));
  const contractPaperSha256 = ok(s.call('paper.contract')).sha256;
  ok(s.write('contract.record_signed', { estimateRevision, packetDigest, contractPaperSha256, signedBy: 'Synthetic Customer', signedOn: '2020-01-01',
    document: { fileName: 'synthetic.txt', mediaType: 'text/plain' }, documentBase64: Buffer.from('Synthetic signed copy').toString('base64') }));
  return packetDigest;
}

/** The read result of one Draw. */
function drawData(s: ReturnType<typeof session>, drawId: string) {
  return ok(s.call('draws.get_draw', { drawId })).data as Row;
}

/** Read a kept file twice and check its bytes against its own SHA-256 each time. */
function keptSha(answer: () => OperationAnswer) {
  const reads = [answer(), answer()].map((each) => {
    const { sha256: kept, bytesBase64 } = ok(each) as { sha256: string; bytesBase64: string };
    assert.equal(sha256(Buffer.from(bytesBase64, 'base64')), kept);
    return kept;
  });
  assert.equal(reads[0], reads[1], 'a repeated readback gives the same bytes');
  return reads[0]!;
}

test('acceptance keeps each exact rate beside the exact accepted amount it always produced', () => withStore((store) => {
  const s = session(store);
  const rows = s.rows();
  const estimateTotal = s.estimateTotal();

  const accepted = ok(s.call('estimate.accept', { requestId: 'accept', contingencyCents: 0 }));
  const book = accepted.book as { lines: BookLine[]; pricing: string };
  const line = (id: string) => book.lines.find((entry) => entry.lineId === id)!;

  // The rate fields: an exact rate is kept as it is, never rounded and never marked as the default.
  for (const [id, micro] of [['syn-fine', fine], ['syn-tiny', tiny], ['syn-high', high]] as const) {
    assert.equal(line(id).markupBps, null, `${id} keeps no rounded rate`);
    assert.equal(line(id).markupMicroPercent, micro, `${id} keeps its exact rate`);
  }
  assert.equal(line('syn-whole').markupBps, 1235);
  assert.equal(line('syn-zero').markupBps, 0);
  assert.equal(line('syn-default').markupBps, 1000);
  // Whole-rate lines gain no key, so their stored shape is the one older books already have.
  for (const id of ['syn-whole', 'syn-zero', 'syn-default']) {
    assert.deepEqual(Object.keys(line(id)), ['lineId', 'taxable', 'pricing', 'categoryId', 'label', 'approvedCents', 'markupBps', 'manualCostCents', 'overrideCostCents', 'done', 'costCode', 'itemId', 'itemCode', 'itemName']);
  }

  // The money: every accepted line amount is the estimate's own exact line total, so no second rounding exists.
  for (const entry of book.lines) {
    assert.equal(entry.approvedCents, (rows.get(entry.lineId)!.projection as Row).totalCents, `${entry.lineId} approved amount`);
  }
  // 1,000.00 × 1.12345678 = 1,123.45678 → 1,123.46, tax 10.25% → 115.15. A rate rounded to 12.35% would give 1,123.50.
  assert.equal(line('syn-fine').approvedCents, 112_346 + 11_515);
  // 99.99 × 1.00000001 → 99.99, not taxable.
  assert.equal(line('syn-tiny').approvedCents, 9999);
  // 10,000.00 × 10.87654321 = 108,765.4321 → 108,765.43, tax 11,148.46. A rate rounded to 987.65% would give 108,765.00.
  assert.equal(line('syn-high').approvedCents, 10_876_543 + 1_114_846);
  assert.equal(book.lines.reduce((sum, entry) => sum + entry.approvedCents, 0), estimateTotal);

  // The frozen accepted packet and the preview agree with the estimate to the cent.
  const packet = ok(s.call('estimate.lock_status')).packet as Packet;
  assert.equal(packet.contractorChargeCents, estimateTotal);
  assert.equal((ok(s.call('preview.read')).packet as Row).contractorChargeCents, estimateTotal);

  // Repeated readback and replay: the same book, and nothing written.
  const saved = storeBytes(store);
  assert.deepEqual(s.book(), s.book());
  assert.deepEqual(s.book().lines, book.lines);
  const replay = ok(s.call('estimate.accept', { requestId: 'accept', contingencyCents: 0 }));
  assert.deepEqual((replay.book as { lines: BookLine[] }).lines, book.lines);
  assert.deepEqual(storeBytes(store), saved, 'a replayed acceptance writes nothing');
  // A new acceptance of the same, locked revision is refused and writes nothing.
  const again = s.call('estimate.accept', { requestId: 'accept-again', contingencyCents: 0 });
  assert.equal(again.ok, false);
  assert.deepEqual(storeBytes(store), saved, 'a refused second acceptance writes nothing');
  // The exact rate on the locked working estimate is still the one that was accepted.
  assert.equal((s.rows().get('syn-fine')!).markupMicroPercent, fine);
}));

test('Cost-Plus terms keep whole rates: an exact-rate line is refused by name and nothing is written', () => withStore((store) => {
  const s = session(store);
  const named = refusedWithoutWrite(store, () => s.call('estimate.accept', { requestId: 'cp-all', pricing: 'cost_plus', contingencyCents: 0 }), 'cost_plus_markup_exact',
    /^Lines syn-fine, syn-tiny, syn-high have markups with more than two decimal places/);
  assert.deepEqual(named?.details?.lineIds, ['syn-fine', 'syn-tiny', 'syn-high']);
  const one = refusedWithoutWrite(store, () => s.call('estimate.accept', { requestId: 'cp-fine', costPlus: { lineIds: ['syn-whole', 'syn-fine'] }, contingencyCents: 0 }), 'cost_plus_markup_exact',
    /^Line syn-fine has a markup with more than two decimal places/);
  assert.deepEqual(one?.details?.lineIds, ['syn-fine']);
  refusedWithoutWrite(store, () => s.call('draws.get_book'), 'estimate_not_accepted');

  // A whole-rate line may still be Cost-Plus beside fixed-price exact-rate lines.
  const accepted = ok(s.call('estimate.accept', { requestId: 'cp-whole', costPlus: { lineIds: ['syn-whole'] }, contingencyCents: 0 }));
  const lines = (accepted.book as { lines: BookLine[] }).lines;
  assert.deepEqual(lines.map(({ lineId, pricing, markupBps, markupMicroPercent }) => [lineId, pricing, markupBps, markupMicroPercent ?? null]), [
    ['syn-fine', 'fixed_price', null, fine], ['syn-tiny', 'fixed_price', null, tiny], ['syn-high', 'fixed_price', null, high],
    ['syn-whole', 'cost_plus', 1235, null], ['syn-zero', 'fixed_price', 0, null], ['syn-default', 'fixed_price', 1000, null],
  ]);
}));

test('a synthetic Draw, its invoice and kept papers read back the exact accepted amounts, and replays change nothing', () => withStore((store) => {
  const s = session(store);
  paperSetup(s);
  const rows = s.rows();
  ok(s.call('estimate.accept', { requestId: 'accept', contingencyCents: 0 }));
  const packetDigest = signContract(s, 1);
  const approved = new Map(s.book().lines.map((line) => [line.lineId, line.approvedCents]));

  // Draw 1 bills the fine-rate line in full, half of the high-rate line and the nontaxable tiny line in full.
  ok(s.write('draws.create_draft', { drawId: 'draw-1' }));
  const half = Math.floor(approved.get('syn-high')! / 2);
  ok(s.write('draws.set_line_amount', { drawId: 'draw-1', lineId: 'syn-fine', currentCents: approved.get('syn-fine')! }));
  ok(s.write('draws.set_line_amount', { drawId: 'draw-1', lineId: 'syn-high', currentCents: half }));
  ok(s.write('draws.set_line_amount', { drawId: 'draw-1', lineId: 'syn-tiny', currentCents: approved.get('syn-tiny')! }));
  const issueInput = { baseRevision: s.record().revision, requestId: 'issue-1', drawId: 'draw-1' };
  const invoicesBefore = Object.keys(billingStoreFor(store).read().invoices).length;
  const issued = ok(s.call('draws.issue_draw', issueInput));
  const invoice = issued.invoice as { invoiceId: string; number: string };
  assert.equal(Object.keys(billingStoreFor(store).read().invoices).length, invoicesBefore + 1);

  // The invoice face: one net line per billed row, its tax the remainder of the billed gross.
  const draw = drawData(s, 'draw-1');
  const invoiceLines = draw.invoiceLines as Array<{ lineId: string; amountCents: number; taxable: boolean }>;
  const byLine = new Map(invoiceLines.map((entry) => [entry.lineId, entry]));
  // The fine-rate line billed in full reconciles with the estimate's own charge before tax.
  assert.equal(byLine.get('syn-fine')!.amountCents, (rows.get('syn-fine')!.projection as Row).chargeBeforeTaxCents);
  assert.equal(byLine.get('syn-tiny')!.amountCents, 9999);
  const billed = approved.get('syn-fine')! + half + approved.get('syn-tiny')!;
  const totals = draw.totals as { customerChargeCents: number; taxCents: number };
  assert.equal(totals.customerChargeCents, billed, 'the Draw charges exactly the billed accepted amounts');
  // The frozen invoice face: its total is the Draw's charge, and its net lines plus tax add up to it.
  const face = billingStoreFor(store).read().invoices[invoice.invoiceId]!.issue!.face;
  assert.equal(face.totalCents, billed);
  assert.equal(face.taxCents, totals.taxCents);
  assert.equal(face.subtotalCents + face.taxCents, face.totalCents);
  assert.equal(invoiceLines.reduce((sum, entry) => sum + entry.amountCents, 0), face.subtotalCents);

  // Kept papers: the Draw packet, the invoice composite and the contract, each read back twice from its own bytes.
  const kept = () => [
    keptSha(() => s.call('paper.draw', { drawId: 'draw-1' })),
    keptSha(() => s.settings('paper.invoice', { invoiceId: invoice.invoiceId })),
    keptSha(() => s.call('paper.contract', { revision: 1, packetDigest })),
  ];
  const first = kept();
  const preview = ok(s.call('paper.draw', { drawId: 'draw-1', preview: true })).preview as PaperDescription;
  const printed = framePaper(preview).pages.flat()
    .filter((command): command is Extract<PaperCommand, { kind: 'text' }> => command.kind === 'text').map(({ value }) => value);
  for (const cents of [approved.get('syn-fine')!, approved.get('syn-high')!, half, approved.get('syn-tiny')!]) {
    const money = `$${Math.trunc(cents / 100).toLocaleString('en-US')}.${String(cents % 100).padStart(2, '0')}`;
    assert.ok(printed.some((text) => text.includes(money)), `the kept packet prints ${money}`);
  }

  // An exact replay of the issue keeps the same invoice and kept bytes, with no new invoice.
  const saved = storeBytes(store);
  const replay = ok(s.call('draws.issue_draw', issueInput));
  assert.deepEqual(replay.invoice, issued.invoice);
  assert.deepEqual(storeBytes(store), saved, 'a replayed issue writes nothing');
  assert.deepEqual(kept(), first);

  // Draw 2 bills the rest of the high-rate line; Draw 1's kept bytes do not change.
  ok(s.write('draws.create_draft', { drawId: 'draw-2' }));
  const drawTwo = drawData(s, 'draw-2');
  const helper = (drawTwo.helperRows as Row[]).find((row) => row.lineId === 'syn-high')!;
  assert.equal(helper.priorBilledCents, half);
  ok(s.write('draws.set_line_amount', { drawId: 'draw-2', lineId: 'syn-high', currentCents: approved.get('syn-high')! - half }));
  ok(s.call('draws.issue_draw', { baseRevision: s.record().revision, requestId: 'issue-2', drawId: 'draw-2' }));
  assert.deepEqual(kept(), first, 'earlier kept papers keep their bytes');
  const after = drawData(s, 'draw-2');
  const high2 = (after.helperRows as Row[]).find((row) => row.lineId === 'syn-high')!;
  assert.equal(high2.toDateCents, approved.get('syn-high'));
  // The book still records the exact rates and the accepted amounts as their source of truth.
  const lines = new Map(s.book().lines.map((line) => [line.lineId, line]));
  assert.equal(lines.get('syn-high')!.markupMicroPercent, high);
  assert.equal(lines.get('syn-high')!.approvedCents, approved.get('syn-high'));
}));

test('Draw targets use the exact accepted rate, and only a deliberate Draws markup entry replaces it', () => withStore((store) => {
  const s = session(store);
  ok(s.call('estimate.accept', { requestId: 'accept', contingencyCents: 0 }));
  ok(s.write('draws.create_draft', { drawId: 'draw-1' }));
  ok(s.write('draws.set_manual_cost', { lineId: 'syn-fine', manualCostCents: 100_000 }));
  ok(s.write('draws.set_manual_cost', { lineId: 'syn-high', manualCostCents: 1_000_000 }));
  const row = (id: string) => ((drawData(s, 'draw-1').helperRows as Row[]).find((entry) => entry.lineId === id)!);
  // The target before tax at the recorded estimate cost equals the estimate's exact charge: 1,123.46 and 108,765.43.
  assert.equal(row('syn-fine').recordedTargetBeforeTaxCents, 112_346);
  assert.equal(row('syn-fine').markupBps, null);
  assert.equal(row('syn-fine').markupMicroPercent, fine);
  assert.equal(row('syn-high').recordedTargetBeforeTaxCents, 10_876_543);
  // A full Draw suggestion at that cost is the accepted gross amount.
  assert.equal(row('syn-fine').suggestedBillCents, 112_346 + 11_515);

  // A Draws markup entry replaces the exact rate, and clearing it leaves the target not calculated.
  ok(s.write('draws.set_markup', { lineId: 'syn-fine', markupBps: 1500 }));
  assert.equal(row('syn-fine').markupBps, 1500);
  assert.equal(Object.hasOwn(row('syn-fine'), 'markupMicroPercent'), false);
  assert.equal(Object.hasOwn(s.book().lines.find((line) => line.lineId === 'syn-fine')!, 'markupMicroPercent'), false);
  assert.equal(row('syn-fine').recordedTargetBeforeTaxCents, 115_000);
  ok(s.write('draws.set_markup', { lineId: 'syn-high', markupBps: null }));
  assert.equal(row('syn-high').recordedTargetBeforeTaxCents, null);
  // The accepted amounts never move with the target rate.
  assert.equal(s.book().lines.find((line) => line.lineId === 'syn-fine')!.approvedCents, 112_346 + 11_515);
}));

test('re-acceptance after an unlock carries a changed exact rate into an unbilled line amount', () => withStore((store) => {
  const s = session(store);
  const accepted = ok(s.call('estimate.accept', { requestId: 'accept', contingencyCents: 0 }));
  ok(s.call('estimate.unlock', { baseRevision: accepted.revision, requestId: 'unlock', reason: 'Synthetic rate correction' }));
  const revision = (ok(s.call('job.read')) as { revision: number }).revision;
  ok(s.call('estimate.put_line', { baseRevision: revision, requestId: 'rate', lineId: 'syn-fine', markupMicroPercent: fine + 1_000_001 }));
  ok(s.call('estimate.accept', { requestId: 'reaccept' }));
  const line = s.book().lines.find((entry) => entry.lineId === 'syn-fine')!;
  // 1,000.00 × 1.13345679 = 1,133.45679 → 1,133.46, tax 116.18.
  assert.equal(line.approvedCents, 113_346 + 11_618);
  assert.equal(line.approvedCents, (s.rows().get('syn-fine')!.projection as Row).totalCents);
  assert.equal(line.markupBps, null);
  assert.equal(typeof line.markupMicroPercent, 'number');
}));

test('an exact-rate owner item returns at its exact accepted amount', () => withStore((store) => {
  const s = session(store, exactLines.filter(({ lineId }) => lineId !== 'syn-high'));
  paperSetup(s);
  ok(s.call('estimate.accept', { requestId: 'accept', contingencyCents: 0 }));
  signContract(s, 1);
  const approved = s.book().lines.find((line) => line.lineId === 'syn-fine')!.approvedCents;
  for (const [index, action] of (['mark', 'return'] as const).entries()) {
    const quote = ok(s.call('draws.owner_item_quote', { lineId: 'syn-fine', action }));
    assert.equal(Math.abs(quote.deltaCents as number), approved, `${action} moves the exact accepted amount`);
    ok(s.call('draws.adjust_owner_item', { baseRevision: quote.baseRevision, requestId: `owner-${index}`, lineId: 'syn-fine', action,
      estimateRevision: quote.estimateRevision, packetDigest: quote.packetDigest, signedCents: quote.signedCents, deltaCents: quote.deltaCents }));
  }
  const line = s.book().lines.find((entry) => entry.lineId === 'syn-fine')!;
  assert.equal(line.approvedCents, approved);
  assert.equal(line.markupMicroPercent, fine);
  assert.equal(line.markupBps, null);
}));

test('an exact-rate line that was an owner item when accepted returns to billing at its exact amount', () => withStore((store) => {
  const s = session(store, exactLines.filter(({ lineId }) => lineId !== 'syn-high'));
  paperSetup(s);
  const revision = (ok(s.call('job.read')) as { revision: number }).revision;
  ok(s.call('estimate.set_owner_item', { baseRevision: revision, requestId: 'owner', lineId: 'syn-fine', ownerSupplied: true }));
  const accepted = ok(s.call('estimate.accept', { requestId: 'accept', contingencyCents: 0 }));
  assert.equal((accepted.book as { lines: BookLine[] }).lines.some((line) => line.lineId === 'syn-fine'), false);
  signContract(s, revision + 1);
  const quote = ok(s.call('draws.owner_item_quote', { lineId: 'syn-fine', action: 'return' }));
  // 1,000.00 at 12.345678% is 1,123.46 plus 115.15 tax. The 10% default would give 1,100.00 plus 112.75.
  assert.equal(quote.deltaCents, 112_346 + 11_515);
  ok(s.call('draws.adjust_owner_item', { baseRevision: quote.baseRevision, requestId: 'return', lineId: 'syn-fine', action: 'return',
    estimateRevision: quote.estimateRevision, packetDigest: quote.packetDigest, signedCents: quote.signedCents, deltaCents: quote.deltaCents }));
  const line = s.book().lines.find((entry) => entry.lineId === 'syn-fine')!;
  assert.equal(line.approvedCents, 112_346 + 11_515);
  assert.equal(line.markupMicroPercent, fine);
  assert.equal(line.markupBps, null);
  // The contract paper kept for the returned scope reads back from its own bytes.
  keptSha(() => s.call('paper.contract'));
}));

test('a grouped item with an exact-rate child is accepted at the group’s exact amount', () => withStore((store) => {
  const s = session(store);
  const revision = (ok(s.call('job.read')) as { revision: number }).revision;
  ok(s.call('estimate.put_item', { baseRevision: revision, requestId: 'group', itemId: 'syn-item', grouped: true }));
  const read = ok(s.call('estimate.read'));
  const accepted = ok(s.call('estimate.accept', { requestId: 'accept', contingencyCents: 0 }));
  const lines = (accepted.book as { lines: Array<BookLine & { group?: { children: Row[] } }> }).lines;
  assert.equal(lines.length, 1);
  const [row] = lines;
  // One row for the grouped item, priced once at the group from every child's own rate, exact rates included.
  assert.equal(row!.approvedCents, (read.amounts as Row).totalCents);
  assert.deepEqual(row!.group!.children.map((child) => child.lineId), exactLines.map(({ lineId }) => lineId));
  // A grouped row keeps its existing target rate, the estimate default; no child's rate is copied onto it.
  assert.equal(row!.markupBps, 1000);
  assert.equal(Object.hasOwn(row!, 'markupMicroPercent'), false);
}));
