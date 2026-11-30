import { findLine } from './engine.ts';
import { DrawsError, isWholeCents, type DrawBook, type VendorBill, type VendorBillSource } from './model.ts';

/**
 * Vendor bills are job costs. Each bill lives once in the book's invoice lookup and is counted
 * against at most one Draw Helper line, so the same cost can never be counted twice.
 */

export type BillInput = {
  billId: string;
  vendorLabel: string;
  billNumber: string;
  description: string;
  amountCents: number;
  costCode?: string | null;
  documentSha256?: string | null;
};

export type MatchSuggestion = { lineId: string; label: string; score: number; reasons: string[] };

function findBill(book: DrawBook, billId: string): VendorBill {
  const bill = book.bills.find((item) => item.billId === billId);
  if (!bill) throw new DrawsError('unknown_bill', { billId });
  return bill;
}

function normalized(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function words(text: string): Set<string> {
  return new Set(
    normalized(text)
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 2),
  );
}

/** The existing indexed bill that is the same document or the same vendor bill number, if any. */
export function duplicateOf(book: DrawBook, input: BillInput): VendorBill | null {
  const sha = input.documentSha256 ?? null;
  return (
    book.bills.find(
      (bill) =>
        bill.billId === input.billId ||
        (sha != null && bill.documentSha256 === sha) ||
        (normalized(bill.vendorLabel) === normalized(input.vendorLabel) && normalized(bill.billNumber) === normalized(input.billNumber)),
    ) ?? null
  );
}

/**
 * Index a bill from the synthetic feed or a manual upload so later lookups find it.
 * A bill already in the lookup is refused with its existing id; attach that copy instead.
 */
export function registerBill(book: DrawBook, input: BillInput, source: VendorBillSource): DrawBook {
  for (const [key, value] of [
    ['billId', input.billId],
    ['vendorLabel', input.vendorLabel],
    ['billNumber', input.billNumber],
  ] as const) {
    if (typeof value !== 'string' || value.trim() === '' || value.length > 200) throw new DrawsError('bill_field_required', { field: key });
  }
  if (!isWholeCents(input.amountCents)) throw new DrawsError('money_not_whole_cents');
  if (input.documentSha256 != null && !/^[0-9a-f]{64}$/.test(input.documentSha256)) throw new DrawsError('document_digest_invalid');
  const existing = duplicateOf(book, input);
  if (existing) throw new DrawsError('duplicate_bill', { existingBillId: existing.billId });
  const next = structuredClone(book);
  next.bills.push({
    billId: input.billId.trim(),
    vendorLabel: input.vendorLabel.trim(),
    billNumber: input.billNumber.trim(),
    description: (input.description ?? '').trim(),
    amountCents: input.amountCents,
    costCode: input.costCode?.trim() ? input.costCode.trim() : null,
    source,
    documentSha256: input.documentSha256 ?? null,
    attachedLineId: null,
    rejectedLineIds: [],
  });
  return next;
}

/** Ranked Draw Helper lines that look like this bill's cost. Rejected lines are never suggested again. */
export function suggestMatches(book: DrawBook, billId: string, limit = 3): MatchSuggestion[] {
  const bill = findBill(book, billId);
  const billWords = words(`${bill.description} ${bill.vendorLabel}`);
  const suggestions: MatchSuggestion[] = [];
  for (const line of book.lines) {
    if (bill.rejectedLineIds.includes(line.lineId)) continue;
    const reasons: string[] = [];
    let score = 0;
    if (bill.costCode && line.costCode && normalized(bill.costCode) === normalized(line.costCode)) {
      score += 10;
      reasons.push(`Cost code ${line.costCode}`);
    }
    const shared = [...words(line.label)].filter((word) => billWords.has(word));
    if (shared.length > 0) {
      score += shared.length * 3;
      reasons.push(`Shares “${shared.join('”, “')}”`);
    }
    const category = book.categories.find((item) => item.categoryId === line.categoryId);
    const categoryShared = category ? [...words(category.name)].filter((word) => billWords.has(word)) : [];
    if (categoryShared.length > 0) {
      score += categoryShared.length;
      reasons.push(`Category ${category?.name}`);
    }
    if (score > 0) suggestions.push({ lineId: line.lineId, label: line.label, score, reasons });
  }
  return suggestions.sort((a, b) => b.score - a.score || book.lines.findIndex((l) => l.lineId === a.lineId) - book.lines.findIndex((l) => l.lineId === b.lineId)).slice(0, limit);
}

/** Search the invoice lookup by vendor, bill number, description or cost code. */
export function lookupBills(book: DrawBook, query: string): VendorBill[] {
  const needle = normalized(query);
  if (needle === '') return book.bills.slice();
  return book.bills.filter((bill) =>
    [bill.vendorLabel, bill.billNumber, bill.description, bill.costCode ?? ''].some((field) => normalized(field).includes(needle)),
  );
}

/** Accept a suggestion or attach a looked-up bill: count its cost on exactly one line. */
export function attachBill(book: DrawBook, billId: string, lineId: string): DrawBook {
  const bill = findBill(book, billId);
  findLine(book, lineId);
  if (bill.attachedLineId != null) {
    throw new DrawsError('bill_already_attached', { billId, attachedLineId: bill.attachedLineId });
  }
  const next = structuredClone(book);
  const target = findBill(next, billId);
  target.attachedLineId = lineId;
  target.rejectedLineIds = target.rejectedLineIds.filter((id) => id !== lineId);
  return next;
}

/** Move an attached bill to a different line. Its cost leaves the first line as it reaches the second. */
export function reassignBill(book: DrawBook, billId: string, lineId: string): DrawBook {
  const bill = findBill(book, billId);
  findLine(book, lineId);
  if (bill.attachedLineId == null) throw new DrawsError('bill_not_attached', { billId });
  const next = structuredClone(book);
  findBill(next, billId).attachedLineId = lineId;
  return next;
}

/** Say a suggested line is wrong. An attached bill on that line becomes unresolved again. */
export function rejectMatch(book: DrawBook, billId: string, lineId: string): DrawBook {
  findBill(book, billId);
  findLine(book, lineId);
  const next = structuredClone(book);
  const target = findBill(next, billId);
  if (!target.rejectedLineIds.includes(lineId)) target.rejectedLineIds.push(lineId);
  if (target.attachedLineId === lineId) target.attachedLineId = null;
  return next;
}

export function detachBill(book: DrawBook, billId: string): DrawBook {
  findBill(book, billId);
  const next = structuredClone(book);
  findBill(next, billId).attachedLineId = null;
  return next;
}

/** Costs not yet counted on any line. They stay visible until resolved. */
export function unresolvedBills(book: DrawBook): { bills: VendorBill[]; totalCents: number } {
  const bills = book.bills.filter((bill) => bill.attachedLineId == null);
  return { bills, totalCents: bills.reduce((sum, bill) => sum + bill.amountCents, 0) };
}
