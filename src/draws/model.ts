/**
 * Draws, Draw Helper and Contingency data model.
 *
 * Money is integer cents. Rates are integer basis points (1% = 100 bps).
 * `null` always means "not entered"; it is never treated as zero.
 */

export type Actor = { kind: 'person' | 'agent'; id: string };

export type DrawCategory = { categoryId: string; name: string };

/** A fixed-price line from the accepted estimate. `approvedCents` is its billing ceiling across every Draw. */
export type DrawLine = {
  lineId: string;
  categoryId: string;
  label: string;
  approvedCents: number;
  /** Desired markup used by the Draw Helper target. Missing markup means the target is not calculated. */
  markupBps: number | null;
  /** Cost entered by hand (not from a vendor bill). Missing is not zero. */
  manualCostCents: number | null;
  /** Calculation basis typed over the recorded cost. Missing means "use recorded cost". */
  overrideCostCents: number | null;
  done: boolean;
  costCode: string | null;
};

export type ContingencyRow = {
  rowId: string;
  description: string;
  amountCents: number;
  attributedLineId: string | null;
  costCode: string | null;
};

export type DrawLineEntry = {
  lineId: string;
  currentCents: number;
  /** Percent complete used to suggest this amount, if the user chose one. */
  percentCompleteBps: number | null;
};

export type IssueRecord = {
  chargeId: string;
  drawNumber: number;
  invoiceNumber: string;
  issuedAt: string;
  actor: Actor;
  requestId: string;
  snapshot: DrawPacketSnapshot;
};

export type Draw = {
  drawId: string;
  status: 'draft' | 'issued';
  /** Tax rate for the customer charge. `null` blocks issue; `0` is a deliberate no-tax choice. */
  taxRateBps: number | null;
  entries: DrawLineEntry[];
  contingencyRows: ContingencyRow[];
  issue: IssueRecord | null;
};

export type VendorBillSource = 'synthetic_feed' | 'manual_upload';

export type VendorBill = {
  billId: string;
  vendorLabel: string;
  billNumber: string;
  description: string;
  amountCents: number;
  costCode: string | null;
  source: VendorBillSource;
  documentSha256: string | null;
  /** The Draw Helper line this cost is counted against, or null while unresolved. */
  attachedLineId: string | null;
  /** Lines the user said this bill does not belong to; never suggested again. */
  rejectedLineIds: string[];
};

export type ContingencyPool = { label: string; fundedCents: number | null };

export type DrawBook = {
  jobId: string;
  customerLabel: string;
  jobLabel: string;
  categories: DrawCategory[];
  /** Lines in Draw-screen order. Parts of one category may be split apart. */
  lines: DrawLine[];
  contingency: ContingencyPool;
  draws: Draw[];
  bills: VendorBill[];
};

export type PacketLine = {
  lineId: string;
  label: string;
  approvedCents: number;
  priorCents: number;
  currentCents: number;
  remainingCents: number;
  done: boolean;
};

export type PacketGroup = { categoryId: string; heading: string; lines: PacketLine[] };

export type PacketContingencyRow = {
  rowId: string;
  description: string;
  amountCents: number;
  attributedLineId: string | null;
  attributedLabel: string | null;
  costCode: string | null;
};

export type DrawPacketSnapshot = {
  schema: 'draw-packet/v1';
  jobId: string;
  customerLabel: string;
  jobLabel: string;
  drawId: string;
  drawNumber: number;
  invoiceNumber: string;
  chargeId: string;
  issuedAt: string;
  taxRateBps: number;
  groups: PacketGroup[];
  contingency: {
    label: string;
    fundedCents: number;
    priorIssuedCents: number;
    currentCents: number;
    remainingAfterCents: number;
    rows: PacketContingencyRow[];
  };
  totals: {
    contractCents: number;
    fixedPriceCurrentCents: number;
    contingencyCurrentCents: number;
    subtotalCents: number;
    taxCents: number;
    customerChargeCents: number;
    billedToDateBeforeTaxCents: number;
    balanceBeforeTaxCents: number;
  };
  digest: string;
};

export class DrawsError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, details: Record<string, unknown> = {}) {
    super(code);
    this.name = 'DrawsError';
    this.code = code;
    this.details = details;
  }
}

export function isWholeCents(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isBps(value: unknown, max = 1_000_000): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

/** `cents * bps / 10000`, rounded half up to the nearest cent. Same rule as the Estimate markup. */
export function applyBps(cents: number, bps: number): number {
  const product = cents * bps;
  if (!Number.isSafeInteger(product) || product > Number.MAX_SAFE_INTEGER - 5000) {
    throw new DrawsError('amount_out_of_range');
  }
  return Math.floor((product + 5000) / 10000);
}

/** Signed money text: `$0.00`, `$0.01`, `-$0.01`. Missing stays visibly missing. */
export function formatMoney(cents: number | null): string {
  if (cents == null) return 'Not entered';
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.trunc(abs / 100);
  return `${sign}$${dollars.toLocaleString('en-US')}.${String(abs % 100).padStart(2, '0')}`;
}

export function formatRate(bps: number | null): string {
  if (bps == null) return 'Not chosen';
  const whole = Math.trunc(bps / 100);
  const fraction = bps % 100;
  return fraction === 0 ? `${whole}%` : `${whole}.${String(fraction).padStart(2, '0').replace(/0$/, '')}%`;
}

/** Parse typed dollars (`1,234.5`) into whole cents. Empty text is `null`, never zero. */
export function parseMoney(text: string): number | null {
  const trimmed = text.trim().replace(/^\$/, '').replace(/,/g, '');
  if (trimmed === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) throw new DrawsError('money_not_whole_cents');
  const [dollars = '0', fraction = ''] = trimmed.split('.');
  const cents = Number(dollars) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) throw new DrawsError('amount_out_of_range');
  return cents;
}

/** Parse a typed percentage (`62.5`) into basis points. Empty text is `null`. */
export function parsePercent(text: string, max = 10000): number | null {
  const trimmed = text.trim().replace(/%$/, '');
  if (trimmed === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) throw new DrawsError('percent_not_whole_bps');
  const [whole = '0', fraction = ''] = trimmed.split('.');
  const bps = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (bps > max) throw new DrawsError('percent_out_of_range');
  return bps;
}

const messages: Record<string, string> = {
  line_ceiling_exceeded: 'This amount would bill past the line’s approved amount.',
  contingency_overdraw: 'This would spend more Contingency than is left in the pool.',
  contingency_not_funded: 'Fund the Contingency category before adding Contingency rows.',
  contingency_funding_below_use: 'Contingency cannot be funded below what is already issued or reserved.',
  tax_rate_missing: 'Choose a tax rate (0% is allowed) before issuing this Draw.',
  draw_issued_locked: 'This Draw is issued and cannot be changed.',
  draw_already_issued: 'This Draw was already issued.',
  draw_empty: 'This Draw has nothing to bill.',
  unknown_draw: 'That Draw does not exist.',
  unknown_line: 'That line does not exist.',
  unknown_bill: 'That vendor bill does not exist.',
  bill_already_attached: 'That bill is already counted on a line.',
  duplicate_bill: 'That bill is already in the invoice lookup. Attach the existing copy instead.',
  money_not_whole_cents: 'Enter dollars and cents, like 1250.00.',
  percent_not_whole_bps: 'Enter a percent with up to two decimals.',
  percent_out_of_range: 'Percent complete must be between 0 and 100.',
  description_required: 'Describe the Contingency charge.',
  amount_out_of_range: 'This amount is outside the range Draws can store.',
};

export function errorMessage(error: unknown): string {
  if (error instanceof DrawsError) return messages[error.code] ?? error.code;
  return error instanceof Error ? error.message : String(error);
}
