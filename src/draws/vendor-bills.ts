import { findLine, requireId } from './engine.ts';
import { applyBps, checkedSum, DrawsError, isWholeCents, maxBillDocumentBytes, maxCostCodeLength, type BillDocument, type DrawBook, type VendorBill, type VendorBillSource } from './model.ts';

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
  /** File name, type and size of the uploaded copy. Its `sha256` must equal `documentSha256`. */
  document?: BillDocument | null;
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

/**
 * Comparison key for a vendor name or bill number: case, spaces and punctuation are ignored, so
 * `SL-1001`, `sl 1001` and `SL1001` from the same vendor are the same bill.
 */
export function billKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** The existing indexed bill that is the same document or the same vendor bill number, if any. */
export function duplicateOf(book: DrawBook, input: Pick<BillInput, 'billId' | 'vendorLabel' | 'billNumber' | 'documentSha256'>): VendorBill | null {
  const sha = input.documentSha256 ?? null;
  const vendor = billKey(input.vendorLabel);
  const number = billKey(input.billNumber);
  return (
    book.bills.find(
      (bill) =>
        bill.billId === input.billId ||
        (sha != null && bill.documentSha256 === sha) ||
        (billKey(bill.vendorLabel) === vendor && billKey(bill.billNumber) === number),
    ) ?? null
  );
}

/** Preview the warning on a bill being added, before there is a bill ID. */
export function preflightBill(book: DrawBook, vendorLabel: string, billNumber: string, sha256: string | null) {
  const duplicate = vendorLabel.trim() && billNumber.trim()
    ? duplicateOf(book, { billId: '', vendorLabel, billNumber, documentSha256: sha256 })
    : null;
  return { sha256, duplicate };
}

const sha256Pattern = /^[0-9a-f]{64}$/;

function requiredText(input: Record<string, unknown>, field: string, max = 200): string {
  const value = input[field];
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) throw new DrawsError('bill_field_required', { field });
  if (typeof value !== 'string' || value.length > max) throw new DrawsError('bill_field_invalid', { field });
  return value.trim();
}

function optionalText(input: Record<string, unknown>, field: string, max: number): string | null {
  const value = input[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max) throw new DrawsError('bill_field_invalid', { field });
  return value.trim() === '' ? null : value.trim();
}

function parseDocument(value: unknown, sha: string | null): BillDocument | null {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DrawsError('document_invalid');
  const record = value as Record<string, unknown>;
  const fileName = record.fileName;
  const mediaType = record.mediaType;
  const byteLength = record.byteLength;
  const digest = record.sha256;
  if (typeof fileName !== 'string' || fileName.trim() === '' || fileName.length > 255) throw new DrawsError('document_invalid', { field: 'fileName' });
  if (typeof mediaType !== 'string' || mediaType.length > 120) throw new DrawsError('document_invalid', { field: 'mediaType' });
  if (typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength)) throw new DrawsError('document_invalid', { field: 'byteLength' });
  if (byteLength <= 0) throw new DrawsError('document_empty');
  if (byteLength > maxBillDocumentBytes) throw new DrawsError('document_too_large');
  if (typeof digest !== 'string' || !sha256Pattern.test(digest)) throw new DrawsError('document_digest_invalid');
  if (sha !== digest) throw new DrawsError('document_digest_mismatch');
  return { fileName: fileName.trim(), mediaType, byteLength, sha256: digest };
}

/**
 * Index a bill from the synthetic feed or a manual upload so later lookups find it.
 * Every field is type-checked before it is used, so a wrong value is refused with a code, never a crash.
 * A bill already in the lookup is refused with its existing id; attach that copy instead.
 */
export function registerBill(book: DrawBook, raw: BillInput, source: VendorBillSource): DrawBook {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DrawsError('bill_field_invalid', { field: 'bill' });
  if (source !== 'synthetic_feed' && source !== 'manual_upload') throw new DrawsError('bill_field_invalid', { field: 'source' });
  const input = raw as unknown as Record<string, unknown>;
  if (input.billId === undefined || input.billId === null || input.billId === '') throw new DrawsError('bill_field_required', { field: 'billId' });
  const billId = requireId(input.billId);
  const vendorLabel = requiredText(input, 'vendorLabel');
  const billNumber = requiredText(input, 'billNumber');
  if (input.amountCents === undefined || input.amountCents === null) throw new DrawsError('bill_field_required', { field: 'amountCents' });
  if (!isWholeCents(input.amountCents)) throw new DrawsError('money_not_whole_cents');
  const amountCents = input.amountCents;
  // A bill is a cost: refuse one too large to ever turn into a target, before it is saved.
  applyBps(amountCents, 10000);
  const description = optionalText(input, 'description', 500) ?? '';
  const costCode = optionalText(input, 'costCode', maxCostCodeLength);
  const shaValue = input.documentSha256;
  if (shaValue !== undefined && shaValue !== null && (typeof shaValue !== 'string' || !sha256Pattern.test(shaValue))) throw new DrawsError('document_digest_invalid');
  const documentSha256 = typeof shaValue === 'string' ? shaValue : null;
  const document = parseDocument(input.document, documentSha256);
  const existing = duplicateOf(book, { billId, vendorLabel, billNumber, documentSha256 });
  if (existing) throw new DrawsError('duplicate_bill', { existingBillId: existing.billId });
  const next = structuredClone(book);
  next.bills.push({
    billId,
    vendorLabel,
    billNumber,
    description,
    amountCents,
    costCode,
    source,
    documentSha256,
    document,
    attachedLineId: null,
    rejectedLineIds: [],
  });
  return next;
}

/** Bill fields a person may correct on an unattached bill. Omitted fields keep their value. */
export type BillChanges = {
  vendorLabel?: string;
  billNumber?: string;
  description?: string;
  amountCents?: number;
  costCode?: string | null;
};

function requireUnattached(book: DrawBook, billId: string): VendorBill {
  const bill = findBill(book, billId);
  if (bill.attachedLineId != null) throw new DrawsError('bill_attached_locked', { billId, attachedLineId: bill.attachedLineId });
  return bill;
}

/**
 * Correct a mistyped bill (vendor, number, description, amount or cost code). Only an unattached
 * bill can change, so a cost already counted on a line never moves under it. The corrected bill
 * is checked against every other bill for duplicates, as when it was added.
 */
export function updateBill(book: DrawBook, billId: string, raw: BillChanges): DrawBook {
  requireUnattached(book, billId);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DrawsError('bill_field_invalid', { field: 'changes' });
  const input = raw as unknown as Record<string, unknown>;
  const next = structuredClone(book);
  const target = findBill(next, billId);
  if (input.vendorLabel !== undefined) target.vendorLabel = requiredText(input, 'vendorLabel');
  if (input.billNumber !== undefined) target.billNumber = requiredText(input, 'billNumber');
  if (input.description !== undefined) target.description = optionalText(input, 'description', 500) ?? '';
  if (input.costCode !== undefined) target.costCode = optionalText(input, 'costCode', maxCostCodeLength);
  if (input.amountCents !== undefined) {
    if (!isWholeCents(input.amountCents)) throw new DrawsError('money_not_whole_cents');
    applyBps(input.amountCents, 10000);
    if (input.amountCents !== target.amountCents) delete target.costPlusPrice;
    target.amountCents = input.amountCents;
  }
  const others = { ...next, bills: next.bills.filter((bill) => bill.billId !== billId) };
  const existing = duplicateOf(others, { billId, vendorLabel: target.vendorLabel, billNumber: target.billNumber, documentSha256: target.documentSha256 });
  if (existing) throw new DrawsError('duplicate_bill', { existingBillId: existing.billId });
  return next;
}

/** Remove an unattached bill from the invoice lookup, for example one entered by mistake. */
export function removeBill(book: DrawBook, billId: string): DrawBook {
  requireUnattached(book, billId);
  const next = structuredClone(book);
  next.bills = next.bills.filter((bill) => bill.billId !== billId);
  return next;
}

/**
 * Add the file behind a bill that has none yet (a feed bill or a bill typed in without its file).
 * The file record's `sha256` is its fingerprint; a file already on another bill is refused as a duplicate.
 */
export function attachBillDocument(book: DrawBook, billId: string, rawDocument: BillDocument): DrawBook {
  const bill = findBill(book, billId);
  if (bill.documentSha256 != null) throw new DrawsError('bill_document_exists', { billId });
  const digest = rawDocument && typeof rawDocument === 'object' ? (rawDocument as { sha256?: unknown }).sha256 : undefined;
  if (typeof digest !== 'string' || !sha256Pattern.test(digest)) throw new DrawsError('document_digest_invalid');
  const document = parseDocument(rawDocument, digest);
  const other = book.bills.find((item) => item.billId !== billId && item.documentSha256 === digest);
  if (other) throw new DrawsError('duplicate_bill', { existingBillId: other.billId });
  const next = structuredClone(book);
  const target = findBill(next, billId);
  target.documentSha256 = digest;
  target.document = document;
  return next;
}

/* ------------------------------------------------------------------ opening a bill file */

const activeMediaTypes = new Set(['image/svg+xml', 'text/html', 'application/xhtml+xml', 'application/xml', 'text/xml']);
const activeExtensions = /\.(svg|svgz|html?|xhtml|xht|xml|xsl|xslt|mht|mhtml)$/i;
const viewableMediaTypes = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** The file types the upload form offers. Anything else can still arrive, and is only ever downloaded. */
export const billFileAccept = '.pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp';

/**
 * How a stored bill file may be shown. Same rule as Job documents: SVG, HTML and XML can carry script,
 * so they are never opened in the app's origin, whatever their name or type claims. Only a PDF or a
 * plain raster image opens in a tab; everything else downloads as `application/octet-stream`.
 */
export function billDocumentOpenMode(document: Pick<BillDocument, 'fileName' | 'mediaType'>): 'open' | 'download' {
  const mediaType = document.mediaType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (activeMediaTypes.has(mediaType) || activeExtensions.test(document.fileName.trim())) return 'download';
  return viewableMediaTypes.has(mediaType) ? 'open' : 'download';
}

/** The media type to give the browser for a stored file: its own type only when it is safe to open. */
export function billDocumentBlobType(document: Pick<BillDocument, 'fileName' | 'mediaType'>): string {
  return billDocumentOpenMode(document) === 'open' ? document.mediaType.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream' : 'application/octet-stream';
}

/**
 * How to show a file read back from the server: it opens only when the stored record and the file
 * that came back both say it is safe to open, so a changed name or type can never make it active.
 */
export function readBillDocumentView(
  stored: Pick<BillDocument, 'fileName' | 'mediaType'> | null,
  read: { name: string; mediaType: string },
): { fileName: string; mode: 'open' | 'download'; blobType: string } {
  const readDocument = { fileName: read.name, mediaType: read.mediaType };
  const mode = stored && billDocumentOpenMode(stored) === 'open' && billDocumentOpenMode(readDocument) === 'open' ? 'open' : 'download';
  return { fileName: read.name || stored?.fileName || 'bill', mode, blobType: mode === 'open' ? billDocumentBlobType(readDocument) : 'application/octet-stream' };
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
  return { bills, totalCents: checkedSum(bills.map((bill) => bill.amountCents)) };
}
