import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDrawFace } from '../billing/engine.ts';
import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { drawHelperRow } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { DrawsError, formatMoney, localBusinessDate, type DrawBook, type DrawPacketSnapshot } from './model.ts';
import {
  approvedContingencyText,
  buildDraftPacketPreview,
  checkedSum,
  groupLinesForPacket,
  packetDigest,
  packetIssueDateText,
  reprintPacket,
  sha256Hex,
  sha256HexBytes,
  verifyPacket,
  type DrawPacketView,
} from './packet.ts';

let sequence = 0;
function legacyPacketContent(packet: DrawPacketSnapshot) {
  assert.equal(packet.schema, 'draw-packet/v2');
  const { digest: _digest, changeOrders: _changeOrders, charges: _charges, schema: _schema,
    pricing: _pricing, costPlus: _costPlus, costs: _costs, invoiceCharges: _invoiceCharges, invoiceLines: _invoiceLines,
    amountsIncludeTax: _amountsIncludeTax, paper: _paper, contingency, totals, groups, ...content } = packet;
  const { priorRows: _priorRows, ...legacyContingency } = contingency;
  const { costPlus: _costPlusTotals, taxableCents: _taxableCents, priorBilledCents, billedToDateCents, balanceCents, ...beforeTaxFields } = totals;
  const legacyTotals = { ...beforeTaxFields, priorBilledBeforeTaxCents: priorBilledCents, billedToDateBeforeTaxCents: billedToDateCents, balanceBeforeTaxCents: balanceCents };
  const legacyGroups = groups.map((group) => ({ ...group, lines: group.lines.map(({ pricing: _pricing, taxable: _taxable, ...line }) => line) }));
  return { schema: 'draw-packet/v1' as const, ...content, contingency: legacyContingency, totals: legacyTotals, groups: legacyGroups };
}

function run(book: DrawBook, ...commands: (DrawCommand | { acceptedTaxRate: number })[]): DrawBook {
  return commands.reduce((current, command) => {
    if ('acceptedTaxRate' in command) return { ...current, taxRateBps: command.acceptedTaxRate };
    sequence += 1;
    return applyDrawCommand(current, command, {
      actor: { kind: 'agent', label: 'Synthetic agent' },
      requestId: `req-${sequence}`,
      now: '2026-11-30T12:00:00.000Z',
      chargeId: `chg-${sequence}`,
    });
  }, book);
}

test('the pure SHA-256 matches node:crypto for ASCII, Unicode and block-boundary inputs', () => {
  for (const text of ['', 'abc', 'Draw “Paint” — $1,200.00', 'x'.repeat(55), 'y'.repeat(56), 'z'.repeat(64), 'w'.repeat(1000)]) {
    assert.equal(sha256Hex(text), createHash('sha256').update(text, 'utf8').digest('hex'));
  }
});

test('split categories group under one heading in Draw-screen order; duplicate labels stay distinct', () => {
  const book = syntheticDrawBook();
  const groups = groupLinesForPacket(book, book.lines);
  assert.deepEqual(
    groups.map((group) => [group.heading, group.lines.map((line) => line.lineId)]),
    [
      ['Site work', ['ln-foundation', 'ln-grading']],
      ['Framing', ['ln-walls']],
      ['Finishes', ['ln-paint-a', 'ln-paint-b']],
    ],
  );
  const finishes = groups[2]?.lines ?? [];
  assert.equal(finishes[0]?.label, 'Paint');
  assert.equal(finishes[1]?.label, 'Paint');
  assert.notEqual(finishes[0]?.lineId, finishes[1]?.lineId);
});

test('v2 fingerprints cover item facts and category codes; the stored pre-item v2 fixture still verifies', () => {
  const older: DrawPacketSnapshot = JSON.parse(readFileSync(new URL('../../checks/fixtures/draw-packet-before-items.json', import.meta.url), 'utf8'));
  assert.equal(older.schema, 'draw-packet/v2');
  assert.ok(verifyPacket(older));
  assert.deepEqual(older.groups.map(({ heading, lines }) => [heading, lines.map(({ label }) => label)]), [
    ['Rough carpentry', ['Materials']], ['Flooring', ['Carpet', 'Exterior doors']],
  ]);
  assert.ok(older.groups.every((group) => !('code' in group) && group.lines.every((line) => !('itemId' in line))));

  const book = syntheticDrawBook();
  book.categories[0]!.code = '0100';
  const fixedItem = { itemId: 'footing', itemCode: '0110', itemName: 'Footings' };
  const costPlusItem = { itemId: 'wall-work', itemCode: '', itemName: 'Wall work' };
  Object.assign(book.lines[0]!, fixedItem);
  Object.assign(book.lines[1]!, costPlusItem, { pricing: 'cost_plus' });
  const issued = run(book,
    { type: 'create_draft', drawId: 'd1' },
    { acceptedTaxRate: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 100 },
    { type: 'issue_draw', drawId: 'd1' },
  );
  const packet = reprintPacket(issued, 'd1');
  assert.equal(packet.schema, older.schema);
  assert.ok(verifyPacket(packet));
  const group = packet.groups[0]!;
  assert.equal(group.heading, 'Site work', 'printed category heading still has no code');
  assert.equal(group.code, '0100');
  const { itemId, itemCode, itemName } = group.lines[0]!;
  assert.deepEqual({ itemId, itemCode, itemName }, fixedItem);
  assert.equal(packet.schema, 'draw-packet/v2');
  assert.ok(packet.costPlus?.some((row) => row.itemId === costPlusItem.itemId && row.itemName === costPlusItem.itemName && row.itemCode === ''));
  const changedCode = structuredClone(packet);
  changedCode.groups[0]!.code = '0999';
  assert.equal(verifyPacket(changedCode), false);
  const changedItem = structuredClone(packet);
  changedItem.groups[0]!.lines[0]!.itemName = 'Edited later';
  assert.equal(verifyPacket(changedItem), false);
});

test('a line note follows its Draw and only charged notes are printed into the frozen v2 packet', () => {
  const book = syntheticDrawBook();
  Object.assign(book.lines[1]!, { pricing: 'cost_plus', manualCostCents: 100_000 });
  const note = (lineId: string, text: string): DrawCommand => ({ type: 'set_line_note', drawId: 'd1', lineId, note: text });
  const amount = (lineId: string, currentCents: number): DrawCommand => ({ type: 'set_line_amount', drawId: 'd1', lineId, currentCents });
  const draft = run(book,
    { type: 'create_draft', drawId: 'd1' }, { acceptedTaxRate: 0 },
    { type: 'add_change_order', changeOrder: { taxable: true, changeOrderId: 'co-note', description: 'Extra blocking', amountCents: 1000 } },
    note('co-note', 'Extra work completed'),
    { type: 'approve_change_order', changeOrderId: 'co-note', approvedBy: 'Sample Customer', approvedOn: '2026-11-29' },
    note('ln-foundation', 'Forms stripped'), note('ln-grading', 'Uncharged note'), note('ln-walls', 'Recorded cost'),
    amount('ln-foundation', 100), amount('ln-foundation', 0),
  );
  assert.equal(drawHelperRow(draft, 'd1', 'ln-foundation').note, 'Forms stripped');
  assert.equal(drawHelperRow(run(draft, note('ln-foundation', '')), 'd1', 'ln-foundation').note, null);
  assert.equal(drawHelperRow(run(draft, note('ln-foundation', 'x'.repeat(300))), 'd1', 'ln-foundation').note?.length, 300);
  assert.throws(() => run(draft, note('ln-foundation', 'x'.repeat(301))), { code: 'invalid_input' });
  assert.throws(() => run(draft, note('contingency', 'Cannot add a note')), { code: 'unknown_line' });
  const ready = run(draft,
    amount('ln-foundation', 100), amount('ln-walls', 100), amount('co-note', 100),
    { type: 'apply_percent_complete', drawId: 'd1', lineId: 'ln-foundation', percentCompleteBps: 7000 },
  );
  const issued = run(ready, { type: 'issue_draw', drawId: 'd1' });
  const packet = reprintPacket(issued, 'd1');
  assert.equal(packet.schema, 'draw-packet/v2');
  assert.deepEqual(packet.groups[0]!.lines.map((line) => line.note), ['Forms stripped', undefined]);
  assert.equal(packet.costPlus?.[0]?.note, 'Recorded cost');
  assert.equal(packet.changeOrders[0]?.note, 'Extra work completed');
  assert.ok(verifyPacket(packet));
  const tampered = structuredClone(packet);
  tampered.groups[0]!.lines[0]!.note = 'Changed text';
  assert.equal(verifyPacket(tampered), false);
  assert.throws(() => run(issued, note('ln-foundation', 'Edit')), { code: 'draw_issued_locked' });
  const newDraft = run(issued, { type: 'create_draft', drawId: 'd2' });
  assert.equal(drawHelperRow(newDraft, 'd2', 'ln-foundation').note, null);
  const reopened = run(newDraft, { type: 'reopen_draw', drawId: 'd1' });
  assert.equal(drawHelperRow(reopened, 'd1', 'ln-foundation').note, 'Forms stripped');
  assert.equal(drawHelperRow(reopened, 'd1', 'ln-grading').note, 'Uncharged note');
});

test('an issued Draw reprints unchanged after later charges, row renames and edits', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { acceptedTaxRate: 825 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 800_000 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-paint-b', currentCents: 50_000 },
    { type: 'issue_draw', drawId: 'd1' },
  );
  const first = reprintPacket(book, 'd1');
  assert.equal(first.drawNumber, 1);
  assert.equal('invoiceNumber' in first, false, 'a new packet carries no invoice number: the Billing invoice owns it');
  assert.equal(first.taxRateBps, 825);
  assert.equal(first.totals.subtotalCents, 785_219);
  assert.equal(first.totals.taxCents, 64_781);
  assert.equal(first.totals.customerChargeCents, 850_000);
  assert.equal(first.digest, packetDigest(first));
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.groups));
  const frozenJson = JSON.stringify(first);

  book = run(
    book,
    { type: 'rename_line', lineId: 'ln-foundation', label: 'Foundation and footings' },
    { type: 'rename_line', lineId: 'ln-paint-b', label: 'Paint touch-up' },
    { type: 'set_manual_cost', lineId: 'ln-foundation', manualCostCents: 700_000 },
    { type: 'create_draft', drawId: 'd2' },
    { acceptedTaxRate: 0 },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 200_000 },
    { type: 'add_contingency_row', drawId: 'd2', row: { taxable: true, rowId: 'c1', description: 'Added drain line', amountCents: 120_000, attributedLineId: 'ln-foundation', costCode: null } },
  );
  book.lines.find((line) => line.lineId === 'ln-paint-b')!.done = true;
  book = run(book, { type: 'issue_draw', drawId: 'd2' });
  assert.equal(JSON.stringify(reprintPacket(book, 'd1')), frozenJson, 'the first Draw reprints byte-for-byte');

  const second = reprintPacket(book, 'd2');
  assert.equal(second.drawNumber, 2);
  const foundation = second.groups[0]?.lines[0];
  assert.equal(foundation?.label, 'Foundation and footings');
  assert.equal(foundation?.priorCents, 800_000);
  assert.equal(foundation?.currentCents, 200_000);
  assert.equal(foundation?.remainingCents, 0);
  assert.equal(second.contingency.rows[0]?.attributedLabel, 'Foundation and footings');
  assert.equal(second.contingency.remainingAfterCents, 380_000);

  // Tampering with a stored packet is detected instead of reprinted.
  const tampered = structuredClone(book);
  const stored = tampered.draws[0]?.issue?.snapshot;
  assert.ok(stored);
  stored.totals.customerChargeCents += 1;
  assert.equal(verifyPacket(stored), false);
  assert.throws(() => reprintPacket(tampered, 'd1'), (error: unknown) => error instanceof DrawsError && error.code === 'packet_digest_mismatch');
});

test('cover balance shows $0.00 when fully billed and $0.01 with one cent left; signed text keeps -$0.01', () => {
  const book = syntheticDrawBook();
  book.lines = book.lines.slice(0, 1);
  book.contingency.fundedCents = 0;
  const allBut = run(
    book,
    { type: 'create_draft', drawId: 'd1' },
    { acceptedTaxRate: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 999_999 },
    { type: 'issue_draw', drawId: 'd1' },
  );
  const penny = reprintPacket(allBut, 'd1');
  assert.equal(penny.totals.balanceCents, 1);
  assert.equal(formatMoney(penny.totals.balanceCents ?? null), '$0.01');

  const full = run(
    allBut,
    { type: 'create_draft', drawId: 'd2' },
    { acceptedTaxRate: 0 },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 1 },
    { type: 'issue_draw', drawId: 'd2' },
  );
  const cover = reprintPacket(full, 'd2');
  assert.equal(cover.totals.balanceCents, 0);
  assert.equal(formatMoney(cover.totals.balanceCents ?? null), '$0.00');
  assert.equal(cover.groups[0]?.lines[0]?.remainingCents, 0);

  // A negative balance cannot be issued: one more cent is refused, so -$0.01 never reaches a packet.
  assert.throws(
    () => run(full, { type: 'create_draft', drawId: 'd3' }, { type: 'set_line_amount', drawId: 'd3', lineId: 'ln-foundation', currentCents: 1 }),
    (error: unknown) => error instanceof DrawsError && error.code === 'line_ceiling_exceeded',
  );
  assert.equal(formatMoney(-1), '-$0.01');
});

test('issue records the server-derived invoice ID and Bill To, never an invoice number; a packet issued before Draw invoices still verifies', () => {
  const book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { acceptedTaxRate: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 1 },
  );
  const issued = applyDrawCommand(book, { type: 'issue_draw', drawId: 'd1' }, {
    actor: { kind: 'person' },
    requestId: 'r',
    now: '2026-11-30T00:00:00.000Z',
    chargeId: 'chg-custom',
    invoiceId: 'inv-synthetic-1',
  });
  const issue = issued.draws[0]?.issue;
  assert.equal(issue?.invoiceId, 'inv-synthetic-1');
  assert.equal(issue?.billToCustomerId, null);
  assert.equal(issue?.invoiceNumber, undefined);
  assert.equal(reprintPacket(issued, 'd1').invoiceNumber, undefined);
  assert.equal(issued.draws[0]?.issue?.actor.kind, 'person');

  // The browser's local preview has no invoice ID: its issue record carries no invoice reference at all.
  const local = run(book, { type: 'issue_draw', drawId: 'd1', billToCustomerId: 'cus-a' });
  assert.equal(local.draws[0]?.issue?.invoiceId, undefined);

  // A Draw issued before this change: a PREVIEW- number inside the packet and its digest. Left alone, it still verifies.
  const legacy = structuredClone(issued);
  const target = legacy.draws[0]!;
  const oldContent = { ...legacyPacketContent(target.issue!.snapshot), invoiceNumber: 'PREVIEW-job-synthetic-1-D01' };
  target.issue = { chargeId: target.issue!.chargeId, drawNumber: 1, invoiceNumber: 'PREVIEW-job-synthetic-1-D01', issuedAt: target.issue!.issuedAt, actor: target.issue!.actor, requestId: 'r', snapshot: { ...oldContent, digest: packetDigest(oldContent) } };
  assert.equal(reprintPacket(legacy, 'd1').invoiceNumber, 'PREVIEW-job-synthetic-1-D01');
});

/* ---------------------------------------------------------------- review fixes */

function reconciles(packet: DrawPacketView) {
  const lines = packet.groups.flatMap((group) => group.lines);
  const sum = (pick: (line: (typeof lines)[number]) => number) => lines.reduce((total, line) => total + pick(line), 0);
  const { totals, contingency } = packet;
  const orders = packet.schema === 'draw-packet/v2' ? packet.changeOrders : [];
  const orderApproved = checkedSum(orders.map((order) => order.approvedCents));
  const orderPrior = checkedSum(orders.map((order) => order.priorCents));
  const orderCurrent = checkedSum(orders.map((order) => order.currentCents));
  const orderRemaining = checkedSum(orders.map((order) => order.remainingCents));
  const costPlus = packet.schema === 'draw-packet/v2' ? packet.costPlus ?? [] : [];
  const costPlusPrior = checkedSum(costPlus.map((line) => line.priorCents));
  const costPlusCurrent = checkedSum(costPlus.map((line) => line.currentCents));
  if (totals.costPlus) {
    assert.deepEqual(totals.costPlus, {
      estimateCents: checkedSum(costPlus.map((line) => line.estimateCents)), priorCents: costPlusPrior, currentCents: costPlusCurrent,
    });
  }
  assert.equal(totals.fixedPrice.approvedCents, sum((line) => line.approvedCents));
  assert.equal(totals.fixedPrice.priorCents, sum((line) => line.priorCents));
  assert.equal(totals.fixedPrice.currentCents, sum((line) => line.currentCents));
  assert.equal(totals.fixedPrice.remainingCents, sum((line) => line.remainingCents));
  assert.equal(totals.contractCents, totals.fixedPrice.approvedCents + orderApproved + contingency.fundedCents);
  assert.equal(contingency.currentCents, contingency.rows.reduce((total, row) => total + row.amountCents, 0));
  assert.equal(contingency.remainingAfterCents, contingency.fundedCents - contingency.priorIssuedCents - contingency.currentCents);
  assert.equal(totals.priorBilledCents, totals.fixedPrice.priorCents + orderPrior + costPlusPrior + contingency.priorIssuedCents);
  assert.equal(totals.customerChargeCents, totals.fixedPrice.currentCents + orderCurrent + costPlusCurrent + contingency.currentCents);
  if (packet.schema === 'draw-packet/v2') assert.equal(checkedSum(packet.charges.map((charge) => charge.amountCents)), totals.customerChargeCents);
  assert.equal(totals.billedToDateCents, totals.priorBilledCents! + totals.customerChargeCents!);
  assert.equal(totals.balanceCents, totals.fixedPrice.remainingCents + orderRemaining + contingency.remainingAfterCents);
  const contractBilled = totals.billedToDateCents! - costPlusPrior - costPlusCurrent;
  assert.equal(totals.balanceCents, totals.contractCents - contractBilled);
}

test('every issued packet reconciles, including Contingency when this Draw has none', () => {
  const first = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { acceptedTaxRate: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 800_000 },
    { type: 'issue_draw', drawId: 'd1' },
  );
  const one = reprintPacket(first, 'd1');
  reconciles(one);
  // First Draw of $8,000 with no Contingency rows: the $5,000 pool is still on the page.
  assert.equal(one.totals.fixedPrice.remainingCents, 3_500_000);
  assert.equal(one.contingency.fundedCents, 500_000);
  assert.equal(one.contingency.remainingAfterCents, 500_000);
  assert.equal(one.totals.contractCents, 4_300_000 + 500_000);
  assert.equal(one.totals.balanceCents, 4_000_000);

  const later = run(
    first,
    { type: 'create_draft', drawId: 'd2' },
    { acceptedTaxRate: 825 },
    { type: 'add_contingency_row', drawId: 'd2', row: { taxable: true, rowId: 'c1', description: 'Rock removal', amountCents: 120_000, attributedLineId: 'ln-foundation', costCode: null } },
    { type: 'issue_draw', drawId: 'd2' },
    // A different draft holds Contingency; it never appears on an issued packet.
    { type: 'create_draft', drawId: 'd3' },
    { type: 'add_contingency_row', drawId: 'd3', row: { taxable: true, rowId: 'c2', description: 'Held', amountCents: 50_000, attributedLineId: null, costCode: null } },
    { acceptedTaxRate: 0 },
    { type: 'set_line_amount', drawId: 'd3', lineId: 'ln-walls', currentCents: 10_000 },
    { type: 'issue_draw', drawId: 'd3' },
  );
  const two = reprintPacket(later, 'd2');
  reconciles(two);
  assert.equal(two.contingency.priorIssuedCents, 0);
  assert.equal(two.contingency.remainingAfterCents, 380_000);
  const three = reprintPacket(later, 'd3');
  reconciles(three);
  assert.equal(three.contingency.priorIssuedCents, 120_000);
  assert.equal(three.contingency.currentCents, 50_000);
  assert.equal(three.totals.priorBilledCents, 800_000 + 120_000);
  // The screen packet always renders the Contingency section and the contract figures.
  const packetSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'DrawPacket.tsx'), 'utf8');
  const component = packetSource.slice(packetSource.indexOf('export function DrawPacket'));
  assert.ok(!component.includes('contingency.rows.length > 0 ?'), 'Contingency is never hidden');
  for (const field of ['totals.contractCents', 'totals.priorBilledCents', 'contingency.priorIssuedCents', 'remainingContingencyText(packet)', 'totals.fixedPrice.remainingCents']) {
    assert.ok(component.includes(field), field);
  }
});

test('a packet issued by the previous build still verifies and yields the original two invoice lines', () => {
  const packet: DrawPacketSnapshot = {
    schema: 'draw-packet/v1',
    jobId: 'syn-slice1-baseline', customerLabel: 'Synthetic Customer', jobLabel: 'Synthetic Site',
    drawId: 'baseline', drawNumber: 1, chargeId: 'chg-61bc9f1aa55399555b209385',
    issuedAt: '2026-12-01T12:49:35.932Z', issueDate: '2026-12-01', taxRateBps: 825, poolFunded: true,
    groups: [
      { categoryId: 'rough-carpentry', heading: 'Rough carpentry', lines: [
        { lineId: 'materials', label: 'Materials', approvedCents: 22_000, priorCents: 0, currentCents: 12_000, remainingCents: 10_000, done: false },
      ] },
      { categoryId: 'flooring', heading: 'Flooring', lines: [
        { lineId: 'carpet', label: 'Carpet', approvedCents: 0, priorCents: 0, currentCents: 0, remainingCents: 0, done: false },
        { lineId: 'exterior-doors', label: 'Exterior doors', approvedCents: 495_000, priorCents: 0, currentCents: 0, remainingCents: 495_000, done: false },
      ] },
    ],
    contingency: {
      label: 'Contingency', fundedCents: 50_000, priorIssuedCents: 0, currentCents: 2_500, remainingAfterCents: 47_500,
      rows: [{ rowId: 'baseline-contingency', description: 'Synthetic contingency', amountCents: 2_500, attributedLineId: 'materials', attributedLabel: 'Materials', costCode: null }],
    },
    totals: {
      fixedPrice: { approvedCents: 517_000, priorCents: 0, currentCents: 12_000, remainingCents: 505_000 },
      contractCents: 567_000, priorBilledBeforeTaxCents: 0, fixedPriceCurrentCents: 12_000, contingencyCurrentCents: 2_500,
      subtotalCents: 14_500, taxCents: 1_196, customerChargeCents: 15_696, billedToDateBeforeTaxCents: 14_500, balanceBeforeTaxCents: 552_500,
    },
    digest: '6721f2b97001d2995e5f681901ec360f10d93070b19cd87a847543a7985dc0b6',
  };
  assert.equal(verifyPacket(packet), true);
  const face = buildDrawFace({
    packet, number: 'INV-0001', replacesNumber: null,
    seller: { name: 'Synthetic Builder', address: '', phone: '', email: '' },
    billTo: { name: 'Synthetic Customer', billingAddress: '', customerId: null },
  });
  assert.deepEqual(face.packet, packet);
  assert.deepEqual(face.lines, [
    { lineId: 'fixed-price', description: 'Fixed-price work, Draw 1', amountCents: 12_000 },
    { lineId: 'contingency', description: 'Contingency, Draw 1', amountCents: 2_500 },
  ]);
  assert.equal(face.totalCents, 15_696);
});

test('a v2 packet issued before Cost-Plus keeps its original digest and fields', () => {
  const book = run(syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { acceptedTaxRate: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 500 },
    { type: 'issue_draw', drawId: 'd1' },
  );
  const issue = book.draws[0]!.issue!;
  const packet = issue.snapshot;
  assert.equal(packet.schema, 'draw-packet/v2');
  // Digest from this synthetic issue on the build before Cost-Plus.
  issue.snapshot = {
    ...legacyPacketContent(packet), schema: 'draw-packet/v2', chargeId: 'charge-1', changeOrders: [], charges: packet.charges,
    digest: '9c94922278a9927b851ee65bb27f42e666469558e7b172b5d1ceae583f251d9c',
  };
  assert.deepEqual(reprintPacket(book, 'd1'), issue.snapshot);
});

test('packets reconcile fixed-price, Cost-Plus, change orders and Contingency across two Draws', () => {
  const fixture = syntheticDrawBook();
  const line = fixture.lines.find((item) => item.lineId === 'ln-walls')!;
  line.pricing = 'cost_plus';
  line.markupBps = 1000;
  const first = run(fixture,
    { type: 'add_change_order', changeOrder: { taxable: true, changeOrderId: 'co-1', description: 'Add a side door', amountCents: 100_000 } },
    { type: 'approve_change_order', changeOrderId: 'co-1', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-29' },
    { type: 'register_bill', source: 'synthetic_feed', bill: { billId: 'materials-1', vendorLabel: 'Synthetic Vendor', billNumber: '01', description: 'Materials', amountCents: 14_000 } },
    { type: 'attach_bill', billId: 'materials-1', lineId: line.lineId },
    { type: 'set_manual_cost', lineId: line.lineId, manualCostCents: 1000 },
    { type: 'create_draft', drawId: 'd1' },
    { acceptedTaxRate: 825 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 247_500 },
    { type: 'set_line_amount', drawId: 'd1', lineId: line.lineId, currentCents: 16_500 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'co-1', currentCents: 60_000 },
    { type: 'add_contingency_row', drawId: 'd1', row: { taxable: true, rowId: 'c1', description: 'Extra work', amountCents: 12_000, attributedLineId: null, costCode: null } },
    { type: 'issue_draw', drawId: 'd1' },
  );
  const one = reprintPacket(first, 'd1');
  reconciles(one);
  assert.equal(one.schema, 'draw-packet/v2');
  assert.equal(one.totals.contractCents, 4_300_000 - line.approvedCents + 100_000 + 500_000);
  assert.deepEqual([one.totals.subtotalCents, one.totals.taxCents, one.totals.customerChargeCents], [310_391, 25_609, 336_000]);
  assert.deepEqual(one.charges.map(({ kind, amountCents }) => [kind, amountCents]), [
    ['fixed-price', 247_500], ['cost-plus', 16_500], ['change-orders', 60_000], ['contingency', 12_000],
  ]);

  const later = run(first,
    { type: 'set_manual_cost', lineId: line.lineId, manualCostCents: 1100 },
    { type: 'create_draft', drawId: 'd2' },
    { acceptedTaxRate: 0 },
    { type: 'set_line_amount', drawId: 'd2', lineId: line.lineId, currentCents: 110 },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'co-1', currentCents: 40_000 },
    { type: 'issue_draw', drawId: 'd2' },
  );
  const two = reprintPacket(later, 'd2');
  reconciles(two);
  assert.equal(two.totals.priorBilledCents, 336_000);
  assert.equal(two.totals.subtotalCents, 40_110);
  assert.deepEqual(reprintPacket(later, 'd1'), one);
});

test('the draft preview is the same line-by-line packet, clearly not issued', () => {
  const book = run(
    syntheticDrawBook(null),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 300_000 },
    { type: 'add_contingency_row', drawId: 'd1', row: { taxable: true, rowId: 'c1', description: 'Extra blocking', amountCents: 20_000, attributedLineId: 'ln-walls', costCode: '06-100' } },
  );
  const preview = buildDraftPacketPreview(book, 'd1');
  reconciles(preview);
  assert.equal(preview.digest, null);
  assert.equal(preview.invoiceNumber, undefined, 'a draft preview has no invoice number either');
  assert.equal(preview.drawNumber, 1);
  assert.equal(preview.taxRateBps, null);
  assert.equal(preview.totals.taxCents, null, 'missing tax is shown as missing, not $0');
  assert.equal(preview.totals.customerChargeCents, 320_000);
  assert.deepEqual(preview.groups.map((group) => group.heading), ['Site work', 'Framing', 'Finishes']);
  assert.equal(preview.contingency.rows[0]?.attributedLabel, 'Wall framing');

  // Once a tax rate is chosen, the preview shows exactly what issue freezes.
  const taxed = run(book, { acceptedTaxRate: 825 });
  const before = buildDraftPacketPreview(taxed, 'd1');
  const issued = run(taxed, { type: 'issue_draw', drawId: 'd1' });
  const frozen = reprintPacket(issued, 'd1');
  const { digest: _d, invoiceNumber: _i, chargeId: _c, issuedAt: _a, issueDate: _id, ...previewFacts } = before;
  assert.equal(previewFacts.poolFunded, true);
  const { digest: _fd, invoiceNumber: _fi, chargeId: _fc, issuedAt: _fa, issueDate: _fid, ...frozenFacts } = frozen;
  assert.equal(before.issueDate, '', 'a draft preview has no issue date');
  assert.deepEqual(previewFacts, frozenFacts);
  assert.throws(() => buildDraftPacketPreview(issued, 'd1'), (error: unknown) => error instanceof DrawsError && error.code === 'draw_already_issued');
});

test('the byte SHA-256 used for uploaded bills matches node:crypto', () => {
  for (const size of [0, 1, 55, 56, 64, 1000, 70_000]) {
    const bytes = new Uint8Array(size).map((_value, index) => (index * 31 + 7) & 255);
    assert.equal(sha256HexBytes(bytes), createHash('sha256').update(bytes).digest('hex'));
  }
});

test('packet totals use checked sums', () => {
  assert.equal(checkedSum([1, 2]), 3);
  assert.throws(() => checkedSum([Number.MAX_SAFE_INTEGER, 1]), (error: unknown) => error instanceof DrawsError && error.code === 'amount_out_of_range');
});

test('an issued Draw on an unfunded pool keeps "Not funded" in its frozen, digested packet', () => {
  const unfunded: DrawBook = { ...syntheticDrawBook(), contingency: { label: 'Contingency', fundedCents: null } };
  const book = run(
    unfunded,
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 300_000 },
    { acceptedTaxRate: 825 },
  );
  const preview = buildDraftPacketPreview(book, 'd1');
  assert.equal(preview.poolFunded, false);
  assert.equal(approvedContingencyText(preview), 'Not funded');

  const issued = run(book, { type: 'issue_draw', drawId: 'd1' });
  const frozen = reprintPacket(issued, 'd1');
  assert.equal(frozen.poolFunded, false, 'the funded fact is frozen with the packet');
  assert.equal(approvedContingencyText(frozen), 'Not funded', 'never "$0.00 approved"');
  assert.ok(verifyPacket(frozen));
  // The fact is part of the digest: changing it breaks the stored packet.
  assert.equal(verifyPacket({ ...structuredClone(frozen), poolFunded: true }), false);

  // Funding the pool later never rewrites the issued packet.
  const fundedLater = run(issued, { type: 'fund_contingency', fundedCents: 500_000 });
  assert.equal(approvedContingencyText(reprintPacket(fundedLater, 'd1')), 'Not funded');

  // A deliberate $0 pool is funded: it reads $0.00 on the frozen packet too.
  const zero = run(book, { type: 'fund_contingency', fundedCents: 0 }, { type: 'issue_draw', drawId: 'd1' });
  const zeroPacket = reprintPacket(zero, 'd1');
  assert.equal(zeroPacket.poolFunded, true);
  assert.equal(approvedContingencyText(zeroPacket), formatMoney(0));

  // A packet issued before the field existed still verifies and keeps showing its stored amount.
  const { poolFunded: _dropped, ...legacyContent } = legacyPacketContent(frozen);
  const legacy = { ...legacyContent, digest: packetDigest(legacyContent) };
  assert.ok(verifyPacket(legacy));
  assert.equal(approvedContingencyText(legacy), formatMoney(0));
});

test('an issued packet freezes the local business issue date, so a US-evening Draw never prints the next UTC day', () => {
  const ready = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 300_000 },
    { acceptedTaxRate: 825 },
  );
  // 9:30 pm on November 30 in Chicago is already December 1 in UTC.
  const lateEvening = '2026-12-01T03:30:00.000Z';
  const issueAt = (command: DrawCommand) =>
    applyDrawCommand(ready, command, { actor: { kind: 'person' }, requestId: 'issue-evening', now: lateEvening, chargeId: 'chg-evening' });
  const issued = issueAt({ type: 'issue_draw', drawId: 'd1', issueDate: '2026-11-30' });
  const packet = reprintPacket(issued, 'd1');
  assert.equal(packet.issuedAt, lateEvening);
  assert.equal(packet.issueDate, '2026-11-30', 'the business day, not the UTC day 2026-12-01');
  assert.equal(packetIssueDateText(packet), 'Issued 2026-11-30');
  assert.ok(verifyPacket(packet), 'the issue date is digested with the packet');
  assert.equal(verifyPacket({ ...packet, issueDate: '2026-12-01' }), false, 'changing the printed date breaks the fingerprint');
  assert.equal(packetIssueDateText(buildDraftPacketPreview(ready, 'd1')), 'Not issued');

  // The local calendar day of a moment, whatever the machine's time zone.
  assert.equal(localBusinessDate(new Date(2026, 10, 30, 23, 30)), '2026-11-30');
  assert.equal(localBusinessDate(new Date(2026, 0, 1, 0, 5)), '2026-01-01');
  // Left out, the date is the local day where issue runs (never `issuedAt.slice(0, 10)` by construction).
  assert.equal(reprintPacket(issueAt({ type: 'issue_draw', drawId: 'd1' }), 'd1').issueDate, localBusinessDate(lateEvening));
  // Any time zone's day is allowed; a date more than a day from the moment of issue, or not a real day, is refused.
  assert.equal(reprintPacket(issueAt({ type: 'issue_draw', drawId: 'd1', issueDate: '2026-12-02' }), 'd1').issueDate, '2026-12-02');
  for (const bad of ['2026-12-05', '2026-11-29', '2026-02-30', '11/30/2026', '']) {
    assert.throws(() => issueAt({ type: 'issue_draw', drawId: 'd1', issueDate: bad }), (error: unknown) => error instanceof DrawsError && error.code === 'issue_date_invalid', bad);
  }
  // The screen sends the issuer's local day and prints only the frozen date.
  const here = dirname(fileURLToPath(import.meta.url));
  const screen = readFileSync(join(here, 'DrawsScreen.tsx'), 'utf8') + readFileSync(join(here, 'DrawPacket.tsx'), 'utf8') + readFileSync(join(here, 'DrawSummary.tsx'), 'utf8') + readFileSync(join(here, 'PacketView.tsx'), 'utf8');
  assert.match(screen, /\{ type: 'issue_draw', drawId: draw\.drawId, issueDate: localBusinessDate\(new Date\(\)\) \}/);
  assert.match(screen, /Issued \{displayDate\(draw\.issue\?\.snapshot\.issueDate\)\}/);
  assert.match(screen, /\{packetIssueDateText\(packet\)\}/);
  assert.doesNotMatch(screen, /issuedAt\.slice\(0, 10\)/);
});
