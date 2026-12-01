/**
 * A synthetic Draw invoice face, for building and testing the Draw kind of `InvoiceFace` before Draw invoices exist
 * (slice B freezes the real one; slice D shows it). Built with the real Draws rules, so its figures add up.
 * Every name here is invented.
 */
import { addContingencyRow, createDraft, setLineAmount, setTaxRate } from '../draws/engine.ts';
import { syntheticDrawBook } from '../draws/fixtures.ts';
import { buildPacketSnapshot } from '../draws/packet.ts';
import type { PrintableFace } from './InvoiceFace.tsx';

export function fixtureDrawFace(): PrintableFace & { number: string } {
  let book = syntheticDrawBook();
  book = createDraft(book, 'draw-fixture-1');
  book = setLineAmount(book, 'draw-fixture-1', 'ln-foundation', 600_000);
  book = setLineAmount(book, 'draw-fixture-1', 'ln-walls', 480_000);
  book = addContingencyRow(book, 'draw-fixture-1', { rowId: 'row-fixture-1', description: 'Extra footing depth', amountCents: 125_000, attributedLineId: 'ln-foundation', costCode: null });
  book = setTaxRate(book, 'draw-fixture-1', 825);
  const packet = buildPacketSnapshot(book, 'draw-fixture-1', { drawNumber: 1, invoiceNumber: 'SYN-0102', chargeId: 'charge-fixture-1', issuedAt: '2026-11-30T17:00:00.000Z', issueDate: '2026-11-30' });
  const { totals } = packet;
  const lines = [
    { lineId: 'fixed', description: `Fixed-price work, Draw ${packet.drawNumber}`, amountCents: totals.fixedPriceCurrentCents },
    { lineId: 'contingency', description: `Contingency, Draw ${packet.drawNumber}`, amountCents: totals.contingencyCurrentCents },
  ].filter((line) => line.amountCents !== 0);
  return {
    number: 'SYN-0102',
    kind: 'draw',
    issueDate: '2026-11-30',
    seller: { name: 'Synthetic Builders LLC', address: '1 Example Way\nSampletown, ST 00000', phone: '555-0100', email: 'office@example.test' },
    billTo: { name: 'Synthetic Customer A', billingAddress: '200 Placeholder Road\nSampletown, ST 00000' },
    job: { jobId: 'SYN-JOB-1', siteLabel: book.jobLabel },
    lines,
    memo: '',
    subtotalCents: totals.subtotalCents,
    taxRateBps: packet.taxRateBps,
    taxCents: totals.taxCents,
    totalCents: totals.customerChargeCents,
    replacesNumber: null,
    draw: { drawNumber: packet.drawNumber, packet },
  };
}
