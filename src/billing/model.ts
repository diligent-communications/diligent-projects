/**
 * Billing records: the invoice number series, customers and invoices. Pure types and small checks only; the rules
 * that change a draft, total it and freeze it live in `engine.ts`.
 *
 * Money is integer cents. A tax rate is basis points (825 = 8.25%); `null` means not chosen yet, which is not 0.
 * The money and digest helpers are the shared ones in `src/draws/` (moving them to a neutral module is later work).
 */
import type { Actor, DrawPacketSnapshot } from '../draws/model.ts';
import type { KeptDrawPaper } from '../documents/paper.ts';

import type { ContractWording } from './contract-wording.ts';
import type { InvoiceWaiver, WaiverSettings } from './waiver.ts';

export type { Actor };

/** Default invoice number series: INV-0001, INV-0002, ... Both are settings. */
export const defaultPrefix = 'INV-';
export const defaultNextNumber = 1;

/** Letters, digits and "-", 0 to 12 characters. */
export const prefixPattern = /^[A-Za-z0-9-]{0,12}$/;

/** The same ID rule as every other Projects record. */
export const billingIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export const limits = {
  customerName: 200,
  billingAddress: 500,
  phone: 50,
  email: 200,
  businessName: 200,
  businessAddress: 500,
  businessWebsite: 200,
  businessSigner: 200,
  contractorRegistrationNumber: 80,
  lineDescription: 300,
  lines: 200,
  memo: 1000,
  voidReason: 300,
} as const;

/** The printed fields. Older issued faces and accepted packets have no website field. */
export type BusinessLetterhead = { name: string; address: string; phone: string; email: string; website?: string };
export type BusinessSigner = { signerName: string; signerTitle: string };
export type Business = BusinessLetterhead & BusinessSigner & {
  website: string;
  // Install-local Notice to Customer details. Earlier Business profiles omit these fields.
  contractorRegistrationNumber?: string | null;
  contractorRegistrationExpirationDate?: string | null;
  contractorBondOrDepositCents?: number | null;
};

export const maxLogoBytes = 1024 * 1024;
export type LogoMediaType = 'image/png' | 'image/jpeg';
export type BusinessLogo = {
  sha256: string;
  fileName: string;
  mediaType: LogoMediaType;
  byteLength: number;
  width: number;
  height: number;
};

export function businessLetterhead({ name, address, phone, email, website }: BusinessLetterhead): BusinessLetterhead {
  return { name, address, phone, email, ...(website?.trim() ? { website } : {}) };
}

export type BillingSettings = {
  revision: number;
  prefix: string;
  /** The sequence the next issued invoice takes. It only goes up. */
  nextNumber: number;
  business: Business;
  logo: BusinessLogo | null;
  waivers: WaiverSettings;
  /** Projects-wide contract wording. Empty text means none has been entered. */
  contract: ContractWording;
};

export type Customer = {
  customerId: string;
  revision: number;
  name: string;
  billingAddress: string;
  phone: string;
  email: string;
};

export type InvoiceLine = { lineId: string; description: string; amountCents: number; taxable?: true } & (
  | { quantityThousandths?: never; unitPriceCents?: never }
  | { quantityThousandths: number; unitPriceCents: number }
);

/** What a standalone draft holds. Edited only while the invoice is a draft. */
export type InvoiceDraft = {
  customerId: string | null;
  /** Optional job reference, a label only: frozen on the face as job ID and site label. */
  jobId: string | null;
  lines: InvoiceLine[];
  /** Basis points; null means not chosen, which blocks issue. */
  taxRateBps: number | null;
  memo: string;
};

export type InvoiceTotals = {
  subtotalCents: number;
  taxRateBps: number | null;
  /** null while the tax rate is not chosen: missing, not zero. */
  taxCents: number | null;
  /** null while the tax rate is not chosen. */
  totalCents: number | null;
};

/** Everything an issued invoice prints, frozen at issue. Its digest is SHA-256 over its canonical JSON. */
export type InvoiceFace = {
  schema: 'invoice-face/v1';
  number: string;
  kind: InvoiceKind;
  issueDate: string;
  seller: BusinessLetterhead;
  /** A Draw invoice issued with no Billing customer bills the Draw book's customer label: customerId null, no address. */
  billTo: { customerId: string | null; name: string; billingAddress: string };
  job: { jobId: string; siteLabel: string } | null;
  lines: InvoiceLine[];
  memo: string;
  subtotalCents: number;
  taxRateBps: number | null;
  taxCents: number;
  totalCents: number;
  /** The number of the voided invoice this one replaces. */
  replacesNumber: string | null;
  /** Draw invoices only: the Draw number, and the whole frozen Draw packet as its supporting document. */
  drawNumber?: number;
  packet?: DrawPacketSnapshot;
  waiver?: InvoiceWaiver;
};

/** Where a Draw invoice came from. */
export type InvoiceSource = { jobId: string; drawId: string; drawNumber: number };

export type InvoiceKind = 'standalone' | 'draw';
export type InvoiceStatus = 'draft' | 'issued' | 'void';

export type IssueRecord = { issuedAt: string; issueDate: string; actor: Actor; requestId: string; face: InvoiceFace; digest: string };
export type VoidRecord = { voidedAt: string; actor: Actor; requestId: string; reason: string; packetPaper?: KeptDrawPaper };
export type InvoiceLayoutVersion = 1;

export type PreparedDrawInvoice = {
  sequence: number;
  face: Omit<InvoiceFace, 'packet'>;
  replacesInvoiceId: string | null;
  invoicePaper?: KeptDrawPaper;
  invoiceLayout?: InvoiceLayoutVersion;
};

export type Invoice = {
  invoiceId: string;
  kind: InvoiceKind;
  revision: number;
  status: InvoiceStatus;
  draft: InvoiceDraft;
  number: string | null;
  sequence: number | null;
  issue: IssueRecord | null;
  void: VoidRecord | null;
  replacesInvoiceId: string | null;
  replacedByInvoiceId: string | null;
  /** Draw invoices only. */
  source?: InvoiceSource | null;
  packetPaper?: KeptDrawPaper;
};

/** A Billing rule refusal. The server turns it into an operation refusal with the message below. */
export class BillingError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, details: Record<string, unknown> = {}) {
    super(code);
    this.name = 'BillingError';
    this.code = code;
    this.details = details;
  }
}

const messages: Record<string, string> = {
  customer_required: 'Choose a customer before issuing the invoice.',
  invoice_empty: 'Add at least one line before issuing the invoice.',
  tax_rate_missing: 'Choose a tax rate before issuing (0% is a deliberate no-tax choice).',
  issue_date_invalid: 'The issue date must be a real date written YYYY-MM-DD, within one day of today.',
  invoice_not_draft: 'This invoice is issued or void and cannot be edited. Void it and issue a corrected one instead.',
  invoice_already_issued: 'This invoice is already issued.',
  carried_billing_held: 'Billing on this job is held: its Draw history was carried from earlier records and its contract and funding basis are not yet approved. No invoice can be issued for it.',
  invoice_not_issued: 'This invoice is not issued.',
  invoice_already_void: 'This invoice is already void.',
  invoice_not_void: 'Only a void invoice can be replaced.',
  draw_invoice_not_replaceable: 'This is a Draw invoice. Correct it by reopening its Draw (draws.reopen_draw), fixing it and issuing the Draw again; that issues the replacement invoice.',
  later_draw_issued: 'A later Draw is issued on this job. Only the invoice of the latest issued Draw can be voided; void and reopen the later Draw first.',
  invoice_number_taken: 'The next invoice number is already printed on another invoice. Change the prefix or raise the next number in Billing settings.',
  packet_digest_mismatch: 'The issued Draw packet no longer matches its fingerprint, so no invoice was made from it.',
  draw_invoice_exists: 'This Draw already has an invoice that is not void. Void it before issuing the Draw again.',
  invoice_already_replaced: 'This void invoice already has a replacement.',
  unknown_line: 'This invoice has no line with that ID.',
  too_many_lines: `An invoice holds at most ${limits.lines} lines.`,
  amount_out_of_range: 'That amount is outside the range an invoice can hold.',
  prefix_invalid: 'The prefix is 0 to 12 letters, digits or "-".',
  next_number_too_low: 'The next number can only be raised; numbers are never reused.',
  signer_must_be_person: 'Enter the name of the person who signs for the business.',
};

export function billingMessage(code: string): string {
  return messages[code] ?? code;
}

/** prefix + sequence padded to 4 digits, such as INV-0007. */
export function invoiceNumberText(prefix: string, sequence: number): string {
  return `${prefix}${String(sequence).padStart(4, '0')}`;
}

export function isBillingId(value: unknown): value is string {
  return typeof value === 'string' && billingIdPattern.test(value);
}
