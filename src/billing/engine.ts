/**
 * Billing rules, pure: draft edits, totals, what blocks issue, the frozen face and its digest.
 * Nothing here reads a store or the clock; the server passes in what it needs.
 */
import { DrawsError, applyBps, checkIssueDate, checkedAdd, checkedSum, drawChargeLabels, type DrawCharge } from '../draws/model.ts';
import type { DrawPacketSnapshot } from '../draws/model.ts';
import { canonicalJson, sha256Hex, verifyPacket } from '../draws/packet.ts';
import {
  BillingError,
  limits,
  businessLetterhead,
  type BusinessLetterhead,
  type Customer,
  type Invoice,
  type InvoiceDraft,
  type InvoiceFace,
  type InvoiceLine,
  type InvoiceTotals,
} from './model.ts';

/** Run a shared Draws money helper, reporting its refusal as a Billing one. */
function money<T>(compute: () => T): T {
  try {
    return compute();
  } catch (error) {
    if (error instanceof DrawsError) throw new BillingError(error.code, error.details);
    throw error;
  }
}

export function emptyDraft(): InvoiceDraft {
  return { customerId: null, jobId: null, lines: [], taxRateBps: null, memo: '' };
}

/** Extend a priced line in exact cents, with one half-up rounding after multiplication. */
export function invoiceLineAmount(quantityThousandths: number, unitPriceCents: number): number {
  if (![quantityThousandths, unitPriceCents].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new BillingError('amount_out_of_range');
  }
  const cents = (BigInt(quantityThousandths) * BigInt(unitPriceCents) + 500n) / 1000n;
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new BillingError('amount_out_of_range');
  return Number(cents);
}

/** Subtotal, tax half-up on the subtotal, and total. With no tax rate chosen, tax and total are missing, not zero. */
export function invoiceTotals(draft: Pick<InvoiceDraft, 'lines' | 'taxRateBps'>): InvoiceTotals {
  return money(() => {
    const subtotalCents = checkedSum(draft.lines.map((line) => line.amountCents));
    if (draft.taxRateBps === null) return { subtotalCents, taxRateBps: null, taxCents: null, totalCents: null };
    const taxCents = applyBps(subtotalCents, draft.taxRateBps);
    return { subtotalCents, taxRateBps: draft.taxRateBps, taxCents, totalCents: checkedAdd(subtotalCents, taxCents) };
  });
}

/** What stops a draft from being issued, in the order a person fixes them. Empty when it can be issued. */
export function issueBlockers(draft: InvoiceDraft): string[] {
  const blockers: string[] = [];
  if (!draft.customerId) blockers.push('customer_required');
  if (draft.lines.length === 0) blockers.push('invoice_empty');
  if (draft.taxRateBps === null) blockers.push('tax_rate_missing');
  return blockers;
}

/** Add a line, or replace the one with the same ID in place. */
export function putLine(draft: InvoiceDraft, line: InvoiceLine): InvoiceDraft {
  const index = draft.lines.findIndex((item) => item.lineId === line.lineId);
  if (index === -1 && draft.lines.length >= limits.lines) throw new BillingError('too_many_lines', { max: limits.lines });
  const lines = index === -1 ? [...draft.lines, line] : draft.lines.map((item, at) => (at === index ? line : item));
  const next = { ...draft, lines };
  invoiceTotals(next); // refuses a subtotal outside the safe range
  return next;
}

export function removeLine(draft: InvoiceDraft, lineId: string): InvoiceDraft {
  if (!draft.lines.some((line) => line.lineId === lineId)) throw new BillingError('unknown_line', { lineId });
  return { ...draft, lines: draft.lines.filter((line) => line.lineId !== lineId) };
}

/** Refuse any edit of an invoice that is not a draft: it is frozen, and is corrected by void and reissue. */
export function requireDraft(invoice: Invoice) {
  if (invoice.status !== 'draft') throw new BillingError('invoice_not_draft', { invoiceId: invoice.invoiceId, status: invoice.status, number: invoice.number });
}

/** The business issue date: a real date within one day of the moment of issue (the Draws rule). */
export function checkInvoiceIssueDate(issueDate: string, issuedAt: string): string {
  return money(() => checkIssueDate(issueDate, issuedAt));
}

export type FaceInput = {
  number: string;
  issueDate: string;
  seller: BusinessLetterhead;
  customer: Customer;
  job: { jobId: string; siteLabel: string } | null;
  draft: InvoiceDraft;
  replacesNumber: string | null;
};

/** The complete printed face of a standalone invoice, frozen at issue. The draft must have no blockers. */
export function buildStandaloneFace(input: FaceInput): InvoiceFace {
  const blockers = issueBlockers(input.draft);
  if (blockers.length > 0) throw new BillingError(blockers[0]!, { blockers });
  const totals = invoiceTotals(input.draft);
  return {
    schema: 'invoice-face/v1',
    number: input.number,
    kind: 'standalone',
    issueDate: input.issueDate,
    seller: businessLetterhead(input.seller),
    billTo: { customerId: input.customer.customerId, name: input.customer.name, billingAddress: input.customer.billingAddress },
    job: input.job ? { ...input.job } : null,
    lines: input.draft.lines.map((line) => ({ ...line })),
    memo: input.draft.memo,
    subtotalCents: totals.subtotalCents,
    taxRateBps: totals.taxRateBps as number,
    taxCents: totals.taxCents as number,
    totalCents: totals.totalCents as number,
    replacesNumber: input.replacesNumber,
  };
}

export type DrawFaceInput = {
  number: string;
  seller: BusinessLetterhead;
  billTo: { customerId: string | null; name: string; billingAddress: string };
  packet: DrawPacketSnapshot;
  replacesNumber: string | null;
};

/** Read the net lines frozen by this packet's version, including the older grouped invoice layout. */
export function drawInvoiceLines(packet: DrawPacketSnapshot): InvoiceLine[] {
  if (packet.invoiceLines) return packet.invoiceLines.map((line) => ({ ...line }));
  const legacyCharges: DrawCharge[] = [
    { kind: 'fixed-price', amountCents: packet.totals.fixedPriceCurrentCents },
    { kind: 'contingency', amountCents: packet.totals.contingencyCurrentCents },
  ];
  const charges = packet.schema === 'draw-packet/v2' ? packet.charges : legacyCharges.filter((charge) => charge.amountCents > 0);
  const invoiceCharges = packet.invoiceCharges;
  return (invoiceCharges ?? charges).map((charge) => {
    const taxable = 'taxable' in charge && charge.taxable === true;
    const mixed = invoiceCharges?.some((other) => other.kind === charge.kind && other.taxable !== taxable);
    return {
      lineId: mixed && taxable ? `${charge.kind}-taxable` : charge.kind,
      description: `${drawChargeLabels[charge.kind]}, Draw ${packet.drawNumber}`,
      amountCents: charge.amountCents,
      ...(taxable ? { taxable: true as const } : {}),
    };
  });
}

/** Freeze the printed invoice with the issued packet's lines, totals, job site and supporting packet. */
export function buildDrawFace(input: DrawFaceInput): InvoiceFace {
  const { packet } = input;
  if (!verifyPacket(packet)) throw new BillingError('packet_digest_mismatch', { drawId: packet.drawId });
  // Only a Draw carried from earlier records can lack its tax split, and it is never invoiced.
  const taxCents = packet.totals.taxCents;
  if (taxCents === null || packet.totals.subtotalCents === null) throw new BillingError('amount_out_of_range', { drawId: packet.drawId, reason: 'tax_split_unavailable' });
  const lines = drawInvoiceLines(packet);
  // The face prints the packet's own figures; the lines must add up to them exactly.
  const subtotalCents = money(() => checkedSum(lines.map((line) => line.amountCents)));
  if (subtotalCents !== packet.totals.subtotalCents) throw new BillingError('amount_out_of_range', { subtotalCents, packetSubtotalCents: packet.totals.subtotalCents });
  if (packet.amountsIncludeTax && (!(packet.invoiceLines ?? packet.invoiceCharges) ||
      money(() => checkedAdd(subtotalCents, taxCents)) !== packet.totals.customerChargeCents)) {
    throw new BillingError('amount_out_of_range', { drawId: packet.drawId });
  }
  return {
    schema: 'invoice-face/v1',
    number: input.number,
    kind: 'draw',
    issueDate: packet.issueDate,
    seller: businessLetterhead(input.seller),
    billTo: { ...input.billTo },
    job: { jobId: packet.jobId, siteLabel: packet.jobLabel },
    lines,
    memo: '',
    subtotalCents,
    taxRateBps: packet.taxRateBps,
    taxCents,
    totalCents: packet.totals.customerChargeCents,
    replacesNumber: input.replacesNumber,
    drawNumber: packet.drawNumber,
    packet: structuredClone(packet),
  };
}

export function faceDigest(face: InvoiceFace): string {
  return sha256Hex(canonicalJson(face));
}

export function verifyFace(face: InvoiceFace, digest: string): boolean {
  return faceDigest(face) === digest;
}
