/**
 * A synthetic Draw invoice face, built with the real Draws rules and the Billing Draw face builder, for testing the
 * Draw kind of `InvoiceFace` before the Draws screen shows one (slice D). Every name here is invented.
 */
import { addContingencyRow, createDraft, setLineAmount, setTaxRate } from '../draws/engine.ts';
import { syntheticDrawBook } from '../draws/fixtures.ts';
import { buildPacketSnapshot } from '../draws/packet.ts';
import { buildDrawFace } from './engine.ts';
import type { InvoiceFace } from './model.ts';

export function fixtureDrawFace(): InvoiceFace {
  let book = syntheticDrawBook();
  book = createDraft(book, 'draw-fixture-1');
  book = setLineAmount(book, 'draw-fixture-1', 'ln-foundation', 600_000);
  book = setLineAmount(book, 'draw-fixture-1', 'ln-walls', 480_000);
  book = addContingencyRow(book, 'draw-fixture-1', { rowId: 'row-fixture-1', description: 'Extra footing depth', amountCents: 125_000, attributedLineId: 'ln-foundation', costCode: null });
  book = setTaxRate(book, 'draw-fixture-1', 825);
  const packet = buildPacketSnapshot(book, 'draw-fixture-1', { drawNumber: 1, chargeId: 'charge-fixture-1', issuedAt: '2026-11-30T17:00:00.000Z', issueDate: '2026-11-30' });
  return buildDrawFace({
    number: 'SYN-0102',
    seller: { name: 'Synthetic Builders LLC', address: '1 Example Way\nSampletown, ST 00000', phone: '555-0100', email: 'office@example.test' },
    billTo: { customerId: 'cus-synthetic-a', name: 'Synthetic Customer A', billingAddress: '200 Placeholder Road\nSampletown, ST 00000' },
    packet,
    replacesNumber: null,
  });
}
