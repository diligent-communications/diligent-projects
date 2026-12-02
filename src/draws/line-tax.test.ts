import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDrawFace, verifyFace } from '../billing/engine.ts';
import type { InvoiceFace } from '../billing/model.ts';
import { buildDrawWaiver, defaultWaivers } from '../billing/waiver.ts';
import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { costPlusEntries, drawHelperRow, drawTotals, findDraw, issueBlockers, priorBilledCents } from './engine.ts';
import { syntheticDrawBook, syntheticMixedTaxBook } from './fixtures.ts';
import issuedBeforeLineTax from './issued-before-tax.fixture.json' with { type: 'json' };
import { priceCostPlusGrossCents, splitGrossCents } from './line-tax.ts';
import { reprintPacket, verifyPacket } from './packet.ts';
import { drawColumnAmounts } from './sheet-figures.ts';
import { drawTaxLabel, type DrawBook } from './model.ts';

const context = {
  actor: { kind: 'person' as const }, now: '2026-12-02T19:00:00.000Z', requestId: 'line-tax', chargeId: 'charge-tax', invoiceId: 'invoice-tax',
};

function ledger(initial: DrawBook) {
  let book = initial;
  return { read: () => book, send: (command: DrawCommand) => { book = applyDrawCommand(book, command, context); } };
}

function faceFor(packet: NonNullable<InvoiceFace['packet']>) {
  return buildDrawFace({
    packet, number: 'INV-0001', seller: { name: '', address: '', phone: '', email: '' },
    billTo: { customerId: null, name: 'Sample Customer', billingAddress: '' }, replacesNumber: null,
  });
}

test('Cost-Plus prices the exact product once, with halves away from zero', () => {
  const costs = [1002, 1230, 1468];
  assert.deepEqual(costs.map((cost) => priceCostPlusGrossCents(cost, 2000, 825)), [1302, 1598, 1907]);
  assert.deepEqual(costs.map((cost) => priceCostPlusGrossCents(cost, 2000, 0)), [1202, 1476, 1762]);
  assert.equal(priceCostPlusGrossCents(5, 1000, 0), 6);
  assert.equal(priceCostPlusGrossCents(-5, 1000, 0), -6);
});

test('raising the hand total counts three Cost-Plus entries across two Draws', () => {
  const seed = syntheticDrawBook(825);
  seed.lines[0]!.pricing = 'cost_plus';
  const { lineId } = seed.lines[0]!;
  const { read, send } = ledger(seed);
  const setTotal = (manualCostCents: number) => send({ type: 'set_manual_cost', lineId, manualCostCents });
  setTotal(1002);
  send({ type: 'create_draft', drawId: 'first' });
  send({ type: 'bill_remainder', drawId: 'first', lineId });
  send({ type: 'issue_draw', drawId: 'first' });
  const first = reprintPacket(read(), 'first');
  assert.equal(first.totals.customerChargeCents, 1302);

  setTotal(2232);
  setTotal(3700);
  assert.deepEqual(costPlusEntries(read()).map(({ source, costCents, price }) => [source, costCents, price?.grossCents]), [
    ['manual', 1002, 1302], ['manual', 1230, 1598], ['manual', 1468, 1907],
  ]);
  send({ type: 'create_draft', drawId: 'second' });
  const second = drawHelperRow(read(), 'second', lineId);
  assert.deepEqual([second.manualCostCents, second.ceilingCents, second.suggestedBillCents], [3700, 4807, 3505]);
  send({ type: 'bill_remainder', drawId: 'second', lineId });
  send({ type: 'issue_draw', drawId: 'second' });
  const issuedSecond = reprintPacket(read(), 'second');
  assert.equal(issuedSecond.totals.customerChargeCents, 3505);

  setTotal(1500);
  send({ type: 'create_draft', drawId: 'third' });
  assert.equal(drawHelperRow(read(), 'third', lineId).suggestedBillCents, 0);
  assert.throws(() => send({ type: 'set_line_amount', drawId: 'third', lineId, currentCents: 1 }), { code: 'line_ceiling_exceeded' });
  assert.deepEqual(reprintPacket(read(), 'first'), first);
  assert.deepEqual(reprintPacket(read(), 'second'), issuedSecond);
});

test('lowering hand costs consumes the newest entries at their original terms', () => {
  const seed = syntheticDrawBook(825);
  seed.lines[0]!.pricing = 'cost_plus';
  const { lineId } = seed.lines[0]!;
  const { read, send } = ledger(seed);
  const setTotal = (manualCostCents: number | null) => send({ type: 'set_manual_cost', lineId, manualCostCents });
  for (const total of [1002, 2232, 3700]) setTotal(total);
  const original = costPlusEntries(read());
  read().lines[0]!.markupBps = 2500;
  read().taxRateBps = 1000;
  setTotal(3700);
  assert.deepEqual(costPlusEntries(read()), original);
  setTotal(3000);
  assert.deepEqual(costPlusEntries(read()), [original[0], original[1], {
    ...original[2], costCents: 768, price: { grossCents: 998, markupBps: 2000, taxable: true, taxRateBps: 825 },
  }]);
  setTotal(1500);
  assert.deepEqual(costPlusEntries(read()), [original[0], {
    ...original[1], costCents: 498, price: { grossCents: 647, markupBps: 2000, taxable: true, taxRateBps: 825 },
  }]);
  send({ type: 'create_draft', drawId: 'next' });
  assert.equal(drawHelperRow(read(), 'next', lineId).manualCostCents, 1500);
  setTotal(0);
  assert.deepEqual(costPlusEntries(read()), []);
  assert.equal(drawHelperRow(read(), 'next', lineId).ceilingCents, 0);
  setTotal(null);
  assert.equal(drawHelperRow(read(), 'next', lineId).recordedCostCents, null);
});

test('a saved single hand price stays in force when a new entry is counted', () => {
  const seed = syntheticDrawBook(1000);
  const line = seed.lines[0]!;
  Object.assign(line, { pricing: 'cost_plus', markupBps: 2500, manualCostCents: 1002,
    manualCostPrice: { grossCents: 1302, markupBps: 2000, taxable: true, taxRateBps: 825 } });
  const { read, send } = ledger(seed);
  const original = costPlusEntries(read());
  assert.deepEqual(original, [{ lineId: line.lineId, source: 'manual', costCents: 1002, price: line.manualCostPrice }]);
  send({ type: 'set_manual_cost', lineId: line.lineId, manualCostCents: 2232 });
  assert.deepEqual(costPlusEntries(read()), [...original, {
    lineId: line.lineId, source: 'manual', costCents: 1230,
    price: { grossCents: 1691, markupBps: 2500, taxable: true, taxRateBps: 1000 },
  }]);
  assert.equal(read().lines[0]?.manualCostPrice, undefined);
});

test('three Cost-Plus costs set the limit and suggestion across two issued Draws', () => {
  const seed = syntheticDrawBook(825);
  const line = seed.lines[0]!;
  line.pricing = 'cost_plus';
  const { lineId } = line;
  const { read, send } = ledger(seed);
  const attach = (billId: string, amountCents: number) => {
    send({ type: 'register_bill', source: 'manual_upload', bill: { billId, billNumber: billId, amountCents, vendorLabel: 'Synthetic Vendor', description: '' } });
    send({ type: 'attach_bill', billId, lineId });
  };
  send({ type: 'set_manual_cost', lineId, manualCostCents: 1002 });
  send({ type: 'create_draft', drawId: 'first' });
  send({ type: 'bill_remainder', drawId: 'first', lineId });
  send({ type: 'issue_draw', drawId: 'first' });
  const first = reprintPacket(read(), 'first');
  assert.deepEqual([first.totals.subtotalCents, first.totals.taxCents, first.totals.customerChargeCents], [1203, 99, 1302]);
  assert.deepEqual(faceFor(first).lines, [{ lineId, description: 'Foundation', amountCents: 1203, taxable: true }]);

  attach('bill-1', 1230);
  attach('bill-2', 1468);
  assert.deepEqual(costPlusEntries(read()).map(({ price }) => price?.grossCents), [1302, 1598, 1907]);
  send({ type: 'create_draft', drawId: 'second' });
  const helper = drawHelperRow(read(), 'second', lineId);
  assert.deepEqual([helper.ceilingCents, helper.priorBilledCents, helper.suggestedBillCents], [4807, 1302, 3505]);
  assert.throws(() => send({ type: 'set_line_amount', drawId: 'second', lineId, currentCents: 3506 }), { code: 'line_ceiling_exceeded' });
  send({ type: 'apply_suggestion', drawId: 'second', lineId });
  send({ type: 'issue_draw', drawId: 'second' });
  assert.equal(reprintPacket(read(), 'second').totals.customerChargeCents, 3505);
  assert.equal(priorBilledCents(read(), lineId), 4807);
  assert.deepEqual(reprintPacket(read(), 'first'), first);
});

test('new and corrected costs use new terms while untouched entries keep their own price', () => {
  const seed = syntheticDrawBook(825);
  seed.lines[0]!.pricing = 'cost_plus';
  const lineId = seed.lines[0]!.lineId;
  const first = ledger(seed);
  first.send({ type: 'set_manual_cost', lineId, manualCostCents: 1002 });
  const amended = first.read();
  Object.assign(amended.lines[0]!, { markupBps: 2500, taxable: false });
  amended.taxRateBps = 1000;
  const { read, send } = ledger(amended);
  const billId = 'synthetic-terms';
  send({ type: 'register_bill', source: 'manual_upload', bill: { billId, billNumber: billId, amountCents: 1230, vendorLabel: 'Synthetic Vendor', description: '' } });
  send({ type: 'attach_bill', billId, lineId });
  assert.deepEqual(costPlusEntries(read()).map(({ price }) => price), [
    { grossCents: 1302, markupBps: 2000, taxable: true, taxRateBps: 825 },
    { grossCents: 1538, markupBps: 2500, taxable: false, taxRateBps: 1000 },
  ]);
  send({ type: 'set_manual_cost', lineId, manualCostCents: 1002 });
  assert.equal(costPlusEntries(read())[0]?.price?.grossCents, 1302, 'resaving the same cost preserves its price');
  send({ type: 'set_manual_cost', lineId, manualCostCents: 2232 });
  assert.deepEqual(costPlusEntries(read()).slice(0, 2).map(({ price }) => price), [
    { grossCents: 1302, markupBps: 2000, taxable: true, taxRateBps: 825 },
    { grossCents: 1538, markupBps: 2500, taxable: false, taxRateBps: 1000 },
  ]);
  send({ type: 'set_manual_cost', lineId, manualCostCents: 1000 });
  assert.deepEqual(costPlusEntries(read())[0]?.price, { grossCents: 1299, markupBps: 2000, taxable: true, taxRateBps: 825 });
  assert.throws(() => send({ type: 'update_bill', billId, changes: { amountCents: 100 } }), { code: 'bill_attached_locked' });
  send({ type: 'detach_bill', billId });
  send({ type: 'update_bill', billId, changes: { amountCents: 100 } });
  send({ type: 'attach_bill', billId, lineId });
  assert.equal(costPlusEntries(read())[1]?.price?.grossCents, 125);
});

test('issue #147: Draws and the packet use gross even when the invoice splits a mixed charge', () => {
  const { read, send } = ledger(syntheticMixedTaxBook());
  const drawId = 'draw-1';
  send({ type: 'create_draft', drawId });
  for (const lineId of ['ln-foundation', 'ln-walls']) {
    send({ type: 'apply_percent_complete', drawId, lineId, percentCompleteBps: 5000 });
  }
  const draft = drawTotals(read(), drawId);
  assert.deepEqual([draft.grossCents, draft.subtotalCents, draft.taxableCents, draft.taxCents, draft.customerChargeCents],
    [94_950, 90_000, 60_000, 4_950, 94_950]);
  assert.equal(drawHelperRow(read(), drawId, 'ln-foundation').unusedAllowanceCents, 64_950);
  assert.equal(drawHelperRow(read(), drawId, 'ln-walls').unusedAllowanceCents, 30_000);
  assert.equal(drawHelperRow(read(), drawId, 'ln-walls').actualTaxCents, 0);
  assert.equal(drawColumnAmounts(read(), read().draws).get(drawId)?.subtotalCents, 94_950);
  send({ type: 'issue_draw', drawId });
  const packet = reprintPacket(read(), drawId);
  assert.deepEqual(packet.groups.flatMap((g) => g.lines).map((l) => [l.approvedCents, l.priorCents, l.currentCents, l.remainingCents, l.taxable]),
    [[129_900, 0, 64_950, 64_950, true], [60_000, 0, 30_000, 30_000, false]]);
  assert.deepEqual([packet.totals.contractCents, packet.totals.priorBilledCents, packet.totals.balanceCents], [189_900, 0, 94_950]);
  assert.deepEqual([packet.totals.taxableCents, packet.totals.taxCents], [60_000, 4_950]);
  assert.equal(verifyPacket(packet), true);
  const face = faceFor(packet);
  assert.deepEqual(face.lines.map((line) => [line.description, line.amountCents, line.taxable ?? false]),
    [['Materials', 60_000, true], ['Installation', 30_000, false]]);
  assert.deepEqual([face.subtotalCents, face.taxCents, face.totalCents], [90_000, 4_950, 94_950]);
  const waiver = buildDrawWaiver(face, { ...defaultWaivers, progressText: 'Synthetic {amount}' }, { signerName: '', signerTitle: '' });
  assert.equal(waiver?.amountCents, face.totalCents);

  const reaccepted = { ...read(), taxRateBps: 1000, lines: read().lines.map((line) => ({ ...line, taxable: false })) };
  assert.equal(drawTotals(reaccepted, drawId).taxCents, 4_950);
  assert.deepEqual(reprintPacket(reaccepted, drawId), packet);
  const reopened = ledger(applyDrawCommand(reaccepted, { type: 'reopen_draw', drawId }, context));
  const draftEntry = findDraw(reopened.read(), drawId).entries.find((entry) => entry.lineId === 'ln-foundation')!;
  assert.equal(draftEntry.taxable, undefined);
  draftEntry.taxable = true; // An already-persisted reopened draft can still carry this field.
  assert.equal(drawHelperRow(reopened.read(), drawId, 'ln-foundation').taxable, false);
  assert.equal(drawTotals(reopened.read(), drawId).grossCents, 94_950);
  reopened.send({ type: 'issue_draw', drawId });
  assert.equal(reprintPacket(reopened.read(), drawId).totals.taxCents, 0);
});

test('inverse rounding assigns the remainder to tax and happens per billed row before adding lines', () => {
  assert.deepEqual(splitGrossCents(10_000, 825), { netCents: 9_238, taxCents: 762 });
  assert.deepEqual(splitGrossCents(1, 10_000), { netCents: 1, taxCents: 0 });
  assert.deepEqual(splitGrossCents(-1, 10_000), { netCents: -1, taxCents: 0 });
  const book = syntheticDrawBook(10_000);
  const { read, send } = ledger(book);
  const drawId = 'round';
  send({ type: 'create_draft', drawId });
  for (const lineId of ['ln-foundation', 'ln-walls']) send({ type: 'set_line_amount', drawId, lineId, currentCents: 1 });
  const totals = drawTotals(read(), drawId);
  assert.deepEqual([totals.subtotalCents, totals.taxCents, totals.grossCents], [2, 0, 2]);
  assert.deepEqual(totals.invoiceCharges, [{ kind: 'fixed-price', amountCents: 2, taxable: true }]);
});

test('invoice uses four billed packet rows in Schedule of Values order with unique identities', () => {
  const { read, send } = ledger(syntheticDrawBook(825));
  const drawId = 'four';
  send({ type: 'create_draft', drawId });
  send({ type: 'add_change_order', changeOrder: { changeOrderId: 'test-co', description: 'Extra work', amountCents: 10_825, taxable: false } });
  send({ type: 'approve_change_order', changeOrderId: 'test-co', approvedBy: 'Sample Customer', approvedOn: '2026-12-01' });
  send({ type: 'bill_remainder', drawId, lineId: 'test-co' });
  send({ type: 'set_line_amount', drawId, lineId: 'ln-walls', currentCents: 10_825 });
  send({ type: 'set_line_amount', drawId, lineId: 'ln-grading', currentCents: 21_650 });
  send({ type: 'add_contingency_row', drawId, row: {
    rowId: 'ln-grading', description: 'Extra parts', amountCents: 5_413, attributedLineId: null, costCode: null, taxable: true,
  } });
  send({ type: 'issue_draw', drawId });
  const packet = reprintPacket(read(), drawId);
  const face = faceFor(packet);
  assert.deepEqual(face.lines, [
    { lineId: 'ln-grading', description: 'Grading', amountCents: 20_000, taxable: true },
    { lineId: 'ln-walls', description: 'Wall framing', amountCents: 10_000, taxable: true },
    { lineId: 'test-co', description: 'CO 1 · Extra work', amountCents: 10_825 },
    { lineId: 'contingency:ln-grading', description: 'Extra parts', amountCents: 5_000, taxable: true },
  ]);
  assert.equal(face.subtotalCents, packet.invoiceCharges?.reduce((sum, row) => sum + row.amountCents, 0));
  assert.deepEqual([face.taxCents, face.totalCents], [2888, 48_713]);
});

test('taxable changes and Contingency keep their typed gross, and Cost-Plus can bill its gross markup target', () => {
  const seed = syntheticDrawBook(825);
  seed.lines[0] = { ...seed.lines[0]!, pricing: 'cost_plus', manualCostCents: 10_000 };
  const { read, send } = ledger(seed);
  const drawId = 'additions';
  send({ type: 'add_change_order', changeOrder: { changeOrderId: 'co', description: 'Extra work', amountCents: 10_825, taxable: true } });
  send({ type: 'approve_change_order', changeOrderId: 'co', approvedBy: 'Sample Customer', approvedOn: '2026-12-01' });
  send({ type: 'create_draft', drawId });
  send({ type: 'bill_remainder', drawId, lineId: 'co' });
  send({ type: 'add_contingency_row', drawId, row: {
    rowId: 'extra', description: 'Extra parts', amountCents: 5_413, attributedLineId: null, costCode: null, taxable: true,
  } });
  assert.equal(drawHelperRow(read(), drawId, 'ln-foundation').ceilingCents, 12_990);
  assert.equal(drawHelperRow(read(), drawId, 'ln-foundation').suggestedBillCents, 12_990);
  send({ type: 'apply_suggestion', drawId, lineId: 'ln-foundation' });
  send({ type: 'issue_draw', drawId });
  const packet = reprintPacket(read(), drawId);
  assert.equal(packet.schema === 'draw-packet/v2' && packet.changeOrders[0]?.currentCents, 10_825);
  assert.equal(packet.schema === 'draw-packet/v2' && packet.changeOrders[0]?.taxable, true);
  assert.equal(packet.schema === 'draw-packet/v2' && packet.costPlus?.[0]?.taxable, true);
  assert.equal(packet.contingency.rows[0]?.amountCents, 5_413);
  assert.equal(packet.contingency.rows[0]?.taxable, true);
  assert.deepEqual(packet.invoiceCharges, [
    { kind: 'cost-plus', amountCents: 12_000, taxable: true },
    { kind: 'change-orders', amountCents: 10_000, taxable: true },
    { kind: 'contingency', amountCents: 5_000, taxable: true },
  ]);
  assert.equal(packet.totals.taxCents, 990 + 825 + 413);
  assert.equal(packet.totals.customerChargeCents, 29_228);
});

test('unknown choices and an affected missing rate block issue, while an untaxed Draw uses its gross with no rate', () => {
  const seed = syntheticDrawBook(null);
  const { read, send } = ledger(seed);
  const drawId = 'first';
  send({ type: 'create_draft', drawId });
  send({ type: 'add_change_order', changeOrder: { changeOrderId: 'co', description: 'Extra labor', amountCents: 100, taxable: false } });
  send({ type: 'approve_change_order', changeOrderId: 'co', approvedBy: 'Sample Customer', approvedOn: '2026-12-01' });
  send({ type: 'set_line_amount', drawId, lineId: 'co', currentCents: 100 });
  send({ type: 'add_contingency_row', drawId, row: {
    rowId: 'extra', description: 'Extra parts', amountCents: 200, attributedLineId: null, costCode: null, taxable: true,
  } });
  delete read().lines.find((line) => line.lineId === 'co')!.taxable;
  delete read().changeOrders![0]!.taxable;
  delete findDraw(read(), drawId).contingencyRows[0]!.taxable;
  assert.deepEqual(issueBlockers(read(), drawId), ['billed_taxable_missing']);
  assert.equal(drawTotals(read(), drawId).taxableCents, null);
  assert.throws(() => send({ type: 'issue_draw', drawId }), { code: 'billed_taxable_missing' });
  send({ type: 'choose_change_order_tax', changeOrderId: 'co', taxable: false });
  assert.deepEqual(issueBlockers(read(), drawId), ['billed_taxable_missing']);
  send({ type: 'choose_contingency_tax', drawId, rowId: 'extra', taxable: false });
  assert.throws(() => send({ type: 'choose_contingency_tax', drawId, rowId: 'extra', taxable: true }), { code: 'taxable_already_chosen' });
  assert.throws(() => send({ type: 'update_change_order', changeOrderId: 'co', changes: { taxable: true } }), { code: 'change_order_not_draft' });
  send({ type: 'set_line_amount', drawId, lineId: 'ln-foundation', currentCents: 100 });
  assert.deepEqual(issueBlockers(read(), drawId), ['tax_rate_missing']);
  send({ type: 'set_line_amount', drawId, lineId: 'ln-foundation', currentCents: 0 });
  send({ type: 'issue_draw', drawId });
  const packet = reprintPacket(read(), drawId);
  assert.equal(packet.schema === 'draw-packet/v2' && packet.changeOrders[0]?.taxable, false);
  assert.equal(packet.contingency.rows[0]?.taxable, false);
  const face = faceFor(packet);
  assert.deepEqual([face.taxRateBps, face.subtotalCents, face.taxCents, face.totalCents], [null, 300, 0, 300]);
  assert.equal(face.lines.some((line) => line.taxable), false);
});

test('a book without the inclusive acceptance marker cannot issue, but earlier records retain the original digests', () => {
  const face = issuedBeforeLineTax.face as InvoiceFace;
  assert.ok(face.packet);
  assert.equal(verifyFace(face, issuedBeforeLineTax.digest), true);
  assert.equal(verifyPacket(face.packet), true);
  assert.equal(face.packet.totals.taxableCents, undefined);
  assert.equal(drawTaxLabel(face.packet.taxRateBps, face.packet.totals.taxableCents), 'Tax 8.25%');
  assert.equal(face.taxCents, 99_413);
  const book = syntheticDrawBook(825);
  delete book.amountsIncludeTax;
  const { read, send } = ledger(book);
  send({ type: 'create_draft', drawId: 'next' });
  send({ type: 'set_line_amount', drawId: 'next', lineId: 'ln-foundation', currentCents: 100 });
  assert.deepEqual(issueBlockers(read(), 'next'), ['estimate_tax_inclusive_required']);
  assert.throws(() => send({ type: 'issue_draw', drawId: 'next' }), { code: 'estimate_tax_inclusive_required' });

  const archived = { ...read(), amountsIncludeTax: true as const };
  archived.draws.push({
    drawId: face.packet.drawId, status: 'issued', entries: face.packet.groups.flatMap((g) => g.lines.map((line) => ({
      lineId: line.lineId, currentCents: line.currentCents, percentCompleteBps: null,
    }))), contingencyRows: face.packet.contingency.rows,
    issue: { snapshot: face.packet, ...context, drawNumber: 1, issuedAt: context.now },
  });
  assert.equal(priorBilledCents(archived, 'ln-foundation'), 649_500);
  assert.deepEqual(reprintPacket(archived, face.packet.drawId), face.packet);
});
