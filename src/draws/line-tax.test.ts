import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDrawFace, verifyFace } from '../billing/engine.ts';
import { buildDrawWaiver, defaultWaivers } from '../billing/waiver.ts';
import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { drawHelperRow, drawTotals, findDraw, issueBlockers } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import issuedBeforeLineTax from './issued-before-tax.fixture.json' with { type: 'json' };
import { drawTaxLabel } from './model.ts';
import { reprintPacket, verifyPacket } from './packet.ts';
import type { InvoiceFace } from '../billing/model.ts';

const context = {
  actor: { kind: 'person' as const }, now: '2026-12-02T19:00:00.000Z', requestId: 'line-tax', chargeId: 'charge-tax', invoiceId: 'invoice-tax',
};

test('issue #147: only taxable billing is rounded once per Draw and passed to the invoice and waiver', () => {
  const before = syntheticDrawBook(825);
  const names = ['Stone', 'Lumber', 'Connectors', 'Flooring', 'Cost-Plus materials', 'Labor'];
  before.lines = names.map((label, i) => ({
    ...before.lines[0]!, lineId: `line-${i}`, label,
    approvedCents: 1_000_000, taxable: i < 5,
    pricing: i === 4 ? 'cost_plus' : 'fixed_price',
    manualCostCents: i === 4 ? 25_000 : null,
  }));
  let book = before;
  const write = (command: DrawCommand) => { book = applyDrawCommand(book, command, context); };
  write({ type: 'add_change_order', changeOrder: { changeOrderId: 'co', description: 'Extra labor', amountCents: 37_519, taxable: false } });
  write({ type: 'approve_change_order', changeOrderId: 'co', approvedBy: 'Sample Customer', approvedOn: '2026-12-01' });
  const example = [
    { lines: [30_007, 90_003], subtotal: 420_018, taxable: 120_010, tax: 9_901, change: 0, contingency: 0 },
    { lines: [25_006, 60_009, 10_101, 50_003, 26_254], subtotal: 484_035, taxable: 171_373, tax: 14_138, change: 17_511, contingency: 12_000 },
    { lines: [25_006, 60_009, 30_102, 100_604], subtotal: 416_537, taxable: 215_721, tax: 17_797, change: 20_008, contingency: 0 },
  ];
  for (const [i, draw] of example.entries()) {
    const drawId = `draw-${i + 1}`;
    write({ type: 'create_draft', drawId });
    draw.lines.forEach((currentCents, j) => write({ type: 'set_line_amount', drawId, lineId: `line-${j}`, currentCents }));
    write({ type: 'set_line_amount', drawId, lineId: 'line-5', currentCents: draw.subtotal - draw.taxable - draw.change - draw.contingency });
    if (draw.change) write({ type: 'set_line_amount', drawId, lineId: 'co', currentCents: draw.change });
    if (draw.contingency) write({ type: 'add_contingency_row', drawId, row: {
      rowId: 'extra', description: 'Extra labor', amountCents: draw.contingency, attributedLineId: 'line-5', costCode: null, taxable: false,
    } });
    if (i === 2) write({ type: 'mark_draw_final', drawId, final: true });
    assert.equal(drawHelperRow(book, drawId, 'line-5').actualTaxCents, 0);
    const draft = drawTotals(book, drawId);
    assert.deepEqual([draft.subtotalCents, draft.taxableCents, draft.taxCents], [draw.subtotal, draw.taxable, draw.tax]);
    write({ type: 'issue_draw', drawId });
    const packet = reprintPacket(book, drawId);
    assert.equal(packet.totals.taxableCents, draw.taxable);
    assert.equal(packet.totals.taxCents, draw.tax);
    assert.equal(packet.groups.flatMap((g) => g.lines).find((line) => line.lineId === 'line-5')?.taxable, false);
    assert.equal(packet.schema === 'draw-packet/v2' && packet.costPlus?.[0]?.taxable, true);
    assert.equal(packet.schema === 'draw-packet/v2' && packet.changeOrders[0]?.taxable, false);
    if (draw.contingency) assert.equal(packet.contingency.rows[0]?.taxable, false);
    const face = buildDrawFace({
      packet, number: `INV-000${i + 1}`, seller: { name: '', address: '', phone: '', email: '' },
      billTo: { customerId: null, name: 'Sample Customer', billingAddress: '' }, replacesNumber: null,
    });
    assert.equal(face.totalCents, draw.subtotal + draw.tax);
    const waiver = buildDrawWaiver(face, {
      ...defaultWaivers, progressText: 'Synthetic {amount}', finalText: 'Synthetic final {amount}',
    }, { signerName: '', signerTitle: '' });
    assert.equal(waiver?.amountCents, face.totalCents);
  }

  const acceptedAgain = { ...book, taxRateBps: 0, lines: book.lines.map((line) => ({ ...line, taxable: false })) };
  assert.equal(drawTotals(acceptedAgain, 'draw-3').taxCents, 17_797);
  book = applyDrawCommand(acceptedAgain, { type: 'reopen_draw', drawId: 'draw-3' }, context);
  assert.equal(drawTotals(book, 'draw-3').taxableCents, 215_721);
  assert.equal(drawTotals(book, 'draw-3').taxCents, 0);
  assert.equal(drawHelperRow(book, 'draw-3', 'line-0').taxable, true);
  write({ type: 'issue_draw', drawId: 'draw-3' });
  assert.equal(reprintPacket(book, 'draw-3').totals.taxableCents, 215_721);
});

test('saved charges with no choice block issue and each can be filled once without changing the amount', () => {
  let book = syntheticDrawBook(825);
  const write = (command: DrawCommand) => { book = applyDrawCommand(book, command, context); };
  write({ type: 'create_draft', drawId: 'first' });
  write({ type: 'add_change_order', changeOrder: { changeOrderId: 'co', description: 'Extra labor', amountCents: 100, taxable: false } });
  write({ type: 'approve_change_order', changeOrderId: 'co', approvedBy: 'Sample Customer', approvedOn: '2026-12-01' });
  write({ type: 'set_line_amount', drawId: 'first', lineId: 'co', currentCents: 100 });
  write({ type: 'add_contingency_row', drawId: 'first', row: {
    rowId: 'extra', description: 'Extra parts', amountCents: 200, attributedLineId: null, costCode: null, taxable: true,
  } });
  delete book.lines.find((line) => line.lineId === 'co')!.taxable;
  delete book.changeOrders![0]!.taxable;
  delete findDraw(book, 'first').contingencyRows[0]!.taxable;
  assert.deepEqual(issueBlockers(book, 'first'), ['billed_taxable_missing']);
  assert.equal(drawTotals(book, 'first').taxableCents, null);
  assert.throws(() => write({ type: 'issue_draw', drawId: 'first' }), { code: 'billed_taxable_missing' });
  write({ type: 'choose_change_order_tax', changeOrderId: 'co', taxable: false });
  assert.deepEqual(issueBlockers(book, 'first'), ['billed_taxable_missing']);
  write({ type: 'choose_contingency_tax', drawId: 'first', rowId: 'extra', taxable: true });
  assert.throws(() => write({ type: 'choose_contingency_tax', drawId: 'first', rowId: 'extra', taxable: false }), { code: 'taxable_already_chosen' });
  assert.throws(() => write({ type: 'update_change_order', changeOrderId: 'co', changes: { taxable: true } }), { code: 'change_order_not_draft' });
  write({ type: 'issue_draw', drawId: 'first' });
  assert.deepEqual([drawTotals(book, 'first').subtotalCents, drawTotals(book, 'first').taxCents], [300, 17]);
});

test('packets and invoice faces issued before line tax verify against their original digests', () => {
  const face = issuedBeforeLineTax.face as InvoiceFace;
  assert.ok(face.packet);
  assert.equal(verifyFace(face, issuedBeforeLineTax.digest), true);
  assert.equal(verifyPacket(face.packet), true);
  assert.equal(face.packet.totals.taxableCents, undefined);
  assert.equal(drawTaxLabel(face.packet.taxRateBps, face.packet.totals.taxableCents), 'Tax 8.25%');
  assert.equal(face.taxCents, 99_413);
});
