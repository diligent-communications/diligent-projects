/**
 * Draws, Draw Helper and Contingency data model.
 *
 * Money is integer cents. Rates are integer basis points (1% = 100 bps).
 * `null` always means "not entered"; it is never treated as zero.
 */

import type { KeptDrawPaper } from '../documents/paper.ts';
import { formatMarkupMicroPercent } from '../estimate/model.ts';
import type { PreparedDrawInvoice } from '../billing/model.ts';

/** Who made a change. Same shape as the shared operation catalog: a kind and an optional display label. */
export type Actor = { kind: 'person' | 'agent'; label?: string };

export type DrawCategory = { categoryId: string; name: string; code?: string };

/** Facts copied from the accepted estimate. Older books and change orders omit them. */
export type DrawItemFields = { itemId?: string; itemCode?: string; itemName?: string };

export function drawItemFields({ itemId, itemCode, itemName }: DrawItemFields): DrawItemFields {
  return {
    ...(itemId !== undefined ? { itemId } : {}),
    ...(itemCode !== undefined ? { itemCode } : {}),
    ...(itemName !== undefined ? { itemName } : {}),
  };
}

export const changeOrdersCategoryId = 'change-orders';
export type DrawPricing = 'fixed_price' | 'cost_plus';

export type DrawGroup = {
  taxableGrossCents: number;
  children: { lineId: string; name: string; costCents: number }[];
};

/** A billable row from the accepted estimate or from an approved change order. */
export type DrawLine = DrawItemFields & {
  lineId: string;
  taxable?: boolean;
  group?: DrawGroup;
  changeOrderId?: string;
  /** Absent on older books, which use fixed-price terms. */
  pricing?: DrawPricing;
  categoryId: string;
  label: string;
  /** Accepted estimate on a Cost-Plus line, billing ceiling on a fixed-price line. */
  approvedCents: number;
  /** From the accepted estimate on Cost-Plus lines. Missing markup means new costs cannot be priced. */
  markupBps: number | null;
  /**
   * A fixed-price line's exact accepted rate in millionths of a percent, kept as the estimate held it when it is finer
   * than a basis point; `markupBps` is then null. Absent on every other line. Only Draw targets read it: the accepted
   * amount in `approvedCents` is the source of truth for billing and was already calculated at this rate.
   */
  markupMicroPercent?: number;
  /** Cost entered by hand (not from a vendor bill). Missing is not zero. */
  manualCostCents: number | null;
  /** Cost-Plus hand costs in the order counted. Their costs sum to manualCostCents. */
  manualCostEntries?: ManualCostEntry[];
  /** Older books saved a single price with the hand total. */
  manualCostPrice?: CostPlusPrice;
  /** Calculation basis typed over the recorded cost. Missing means "use recorded cost". */
  overrideCostCents: number | null;
  done: boolean;
  costCode: string | null;
};

export type CostPlusPrice = { grossCents: number; markupBps: number; taxable: boolean; taxRateBps: number | null };
export type ManualCostEntry = { costCents: number; price: CostPlusPrice | null };

export type ContingencyRow = {
  rowId: string;
  taxable?: boolean;
  description: string;
  amountCents: number;
  attributedLineId: string | null;
  costCode: string | null;
};

export type DrawLineEntry = {
  lineId: string;
  /** Historical field from earlier reopen behavior. Draft tax choices come from the book. */
  taxable?: boolean;
  currentCents: number;
  /** Percent complete used to suggest this amount, if the user chose one. */
  percentCompleteBps: number | null;
  note?: string;
};

export const maxLineNoteLength = 300;

export type IssueRecord = {
  chargeId: string;
  drawNumber: number;
  /**
   * The Billing invoice issued for this Draw (`inv-` + a digest of job, Draw and issue request). Billing owns the
   * invoice and its number; Draws keeps only the reference. A Draw issued before Draw invoices has none.
   */
  invoiceId?: string;
  /** The Billing customer the invoice is billed to; null or absent means the Draw book's customer label. */
  billToCustomerId?: string | null;
  /** Only on a Draw issued before Draw invoices: its synthetic preview number. Never set on a new issue. */
  invoiceNumber?: string;
  issuedAt: string;
  actor: Actor;
  requestId: string;
  snapshot: DrawPacketSnapshot;
  /** Published and verified before this issue is committed, outside the packet digest. */
  paper?: KeptDrawPaper;
  /** The invoice write can be completed after a process stop using its already reserved fields. */
  preparedInvoice?: PreparedDrawInvoice;
  /**
   * Only on a Draw carried from earlier records by `draws.import_history`: the submitted paper as it was filed, kept
   * byte for byte by SHA-256 in the bill document store. Such a Draw has no invoice and no paper Projects made, and
   * its snapshot holds the submitted cents for the ledger; the original is the record of what was sent.
   * When the source records hold no file for the submitted revision, this is an `UnavailableOriginal` instead: the
   * Draw is still carried, and no other file is kept, shown or made in its place.
   */
  original?: CarriedOriginal;
};

/** A filed original carried from earlier records: its file details and the SHA-256 its bytes are kept under. */
export type DrawOriginal = BillDocument & { sourceRevision?: string };

/**
 * A submitted revision whose original the source records do not hold. It names the revision and where the carried
 * figures were read from, and keeps no file: nothing is substituted or regenerated for it.
 */
export type UnavailableOriginal = { unavailable: true; sourceRevision: string; evidence: string };

export type CarriedOriginal = DrawOriginal | UnavailableOriginal;

/** A carried original with a kept file (not one marked unavailable). */
export function isFiledOriginal(original: CarriedOriginal | undefined): original is DrawOriginal {
  return original !== undefined && !('unavailable' in original);
}

/** An earlier issue of a Draw that was voided and reopened. Kept so the voided invoice stays linked to its Draw. */
export type PriorIssue = {
  invoiceId: string | null; drawNumber: number; issueDate: string; requestId: string;
  /** Only on an earlier submitted version carried from earlier records: its filed original (or that it is unavailable) and its stated total, when the source states one. */
  original?: CarriedOriginal;
  customerChargeCents?: number | null;
};

export type Draw = {
  drawId: string;
  status: 'draft' | 'issued';
  /** Older Draws omit this mark and are progress Draws. */
  final?: boolean;
  /** Old drafts stored their own rate. The accepted estimate now supplies it. */
  taxRateBps?: number | null;
  entries: DrawLineEntry[];
  contingencyRows: ContingencyRow[];
  issue: IssueRecord | null;
  /** Earlier issues of this Draw, oldest first. Present only on a Draw that was reopened. */
  priorIssues?: PriorIssue[];
};

export type VendorBillSource = 'synthetic_feed' | 'manual_upload';

/** The uploaded file behind a manual bill. Its bytes are kept by SHA-256 in the bill document store. */
export type BillDocument = { fileName: string; mediaType: string; byteLength: number; sha256: string };

export type ChangeOrderApproval = {
  approvedBy: string;
  approvedOn: string;
  recordedAt: string;
  actor: Actor;
  requestId: string;
  /**
   * Only on an order carried from earlier records by `draws.import_history`: how the source says the approval was
   * given and who recorded it there. A carried order never claims a signed copy, so `signature` is always null.
   */
  carried?: CarriedApproval;
};

export type CarriedApproval = { method: 'verbal' | 'written'; recordedBy: string; signature: null; evidence: string };

export const maxChangeOrderScopeLength = 4000;

export type ChangeOrderDetails = {
  scheduleImpactDays?: number | null;
  scope?: string | null;
};

export type ChangeOrder = ChangeOrderDetails & {
  changeOrderId: string;
  taxable?: boolean;
  description: string;
  amountCents: number;
  pricing: 'fixed_price';
  attributedLineId: string | null;
  costCode: string | null;
  document: BillDocument | null;
} & (
  | { status: 'draft'; number: null; approval: null; void: null }
  | { status: 'approved'; number: number; approval: ChangeOrderApproval; void: null }
  | { status: 'void'; number: number; approval: ChangeOrderApproval; void: { voidedAt: string; actor: Actor; requestId: string; reason: string } }
);

/** Largest bill file Draws keeps (same limit as job documents). */
export const maxBillDocumentBytes = 8 * 1024 * 1024;

/** Longest cost code Draws stores, on a bill or a Contingency row. */
export const maxCostCodeLength = 80;

/** The local calendar day of a moment, as `YYYY-MM-DD` (not the UTC day of its ISO text). Optional IANA `timeZone` formats in that workspace timezone. */
export function localBusinessDate(at: Date | string, timeZone?: string): string {
  const date = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(date.getTime())) throw new DrawsError('issue_date_invalid');
  if (timeZone) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    const day = parts.find((part) => part.type === 'day')?.value;
    if (!year || !month || !day) throw new DrawsError('issue_date_invalid');
    return `${year.padStart(4, '0')}-${month}-${day}`;
  }
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const dayMs = 24 * 60 * 60 * 1000;

/**
 * Check a business issue date against the moment of issue: a real `YYYY-MM-DD` calendar day within one
 * day of the UTC day of `issuedAt`, so every time zone's local day is allowed and nothing is backdated.
 */
export function checkIssueDate(issueDate: unknown, issuedAt: string): string {
  if (typeof issueDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(issueDate)) throw new DrawsError('issue_date_invalid');
  const day = Date.parse(`${issueDate}T00:00:00.000Z`);
  if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== issueDate) throw new DrawsError('issue_date_invalid');
  const issued = Date.parse(issuedAt);
  if (Number.isNaN(issued)) throw new DrawsError('issue_date_invalid');
  const issuedDay = Date.parse(`${new Date(issued).toISOString().slice(0, 10)}T00:00:00.000Z`);
  if (Math.abs(day - issuedDay) > dayMs) throw new DrawsError('issue_date_invalid', { issueDate, issuedAt });
  return issueDate;
}

export type VendorBill = {
  billId: string;
  vendorLabel: string;
  billNumber: string;
  description: string;
  amountCents: number;
  costCode: string | null;
  source: VendorBillSource;
  documentSha256: string | null;
  /** File name, type and size of the uploaded copy, when there is one. */
  document: BillDocument | null;
  /** The Draw Helper line this cost is counted against, or null while unresolved. */
  attachedLineId: string | null;
  /** Price paid for this assignment. Detaching a bill does not erase the price for that line. */
  costPlusPrice?: { lineId: string; price: CostPlusPrice };
  /** Lines the user said this bill does not belong to; never suggested again. */
  rejectedLineIds: string[];
};

export type ContingencyPool = { label: string; fundedCents: number | null; hadFunding?: true };

export type CustomerDrawAudit = { actor: Actor; at: string; requestId: string };

export type CustomerDraw = CustomerDrawAudit & {
  customerDrawId: string;
  /** Null identifies the approved Contingency pool. */
  sourceLineId: string | null;
  sourceLabel: string;
  amountCents: number;
  description: string;
  date: string;
  reversal?: CustomerDrawAudit;
};

export type LineFinishMovement = {
  lineId: string;
  drawId: string;
  cents: number;
  actor: Actor;
  at: string;
  requestId: string;
} & ({ kind: 'release' } | { kind: 'return'; releaseRequestId: string });

export type EstimateLockEvent =
  | {
      kind: 'accepted'; estimateRevision: number | null; actor: Actor; at: string;
      /**
       * Set when the lock came from `draws.import_history`: the saved revision became the billing basis when the Draw
       * history was carried in at `at`. It is not a customer acceptance and carries no acceptance date.
       */
      transferred?: true;
    }
  | { kind: 'unlocked'; reason: string; actor: Actor; at: string };

export type ContractSigning = {
  signingId: string;
  estimateRevision: number;
  packetDigest: string | null;
  /** Kept composed contract PDF reference when recorded against a kept contract paper. Absent on legacy signings. */
  contractPaper?: KeptDrawPaper;
  signedBy: string;
  signedOn: string;
  recordedAt: string;
  actor: Actor;
  requestId: string;
  document: BillDocument | null;
  void: { voidedAt: string; actor: Actor; requestId: string; reason: string } | null;
};

export type AcceptedEstimatePacket = {
  estimateRevision: number;
  acceptedAt: string;
  /** Receipt prefix already represented by this accepted packet's scope. */
  ownerAdjustmentCount?: number;
  packet: Omit<import('../jobs/packet.ts').Packet, 'contract'> & {
    digest: string;
    contract: Omit<NonNullable<import('../jobs/packet.ts').Packet['contract']>, 'terms'> & {
      terms: { pricing: DrawPricing; costPlusLines: { lineId: string; label: string; markupBps: number | null }[]; contingencyCents: number | null };
    };
  };
  /** Kept Condensed proposal PDF reference saved outside packet.digest. */
  proposalPaper?: KeptDrawPaper;
  proposalPaperStaged?: true;
  proposalLayout?: 1;
  /** Kept composed contract PDF reference saved outside packet.digest on first keep. */
  contractPaper?: KeptDrawPaper;
  contractLayout?: 1;
  contractProposalPaper?: KeptDrawPaper;
  contractProjectName?: string;
  contractKeptAt?: string;
};

export type OwnerItem = {
  lineId: string;
  label: string;
  costCents: number | null;
  dormant: { contractorCents: number; taxCents: number; taxableGrossCents: number } | null;
  children: { lineId: string; costCents: number | null }[];
};

export type OwnerItemAdjustment = {
  requestId: string;
  actor: Actor;
  at: string;
  action: 'mark' | 'return';
  estimateRevision: number;
  packetDigest: string;
  signedCents: number;
  deltaCents: number;
  /** Contractor allocation and raw owner budget as they stood at the confirmed change. */
  line: DrawLine;
  owner: OwnerItem;
  index: number;
  cleared: { drawId: string; currentCents: number; percentCompleteBps: number | null }[];
};

export type OwnerContractAmounts = { signedCents: number; operativeCents: number; adjustmentCents: number; basis: 'accepted' | 'signed' };

export type DrawBook = {
  /** Current owner-supplied scope, outside working contractor billing. */
  ownerItems?: OwnerItem[];
  ownerItemAdjustments?: OwnerItemAdjustment[];
  ownerItemAgreements?: { adjustmentId: string; document: BillDocument; actor: Actor; at: string; requestId: string }[];
  /** Owner purchases reserve working availability without becoming contractor billing. */
  customerDraws?: CustomerDraw[];
  /** Append-only transfers between the original bid allocations and Contingency. */
  lineFinishMovements?: LineFinishMovement[];
  jobId: string;
  /** The accepted estimate supplied its tax-inclusive line totals. Absent on earlier books. */
  amountsIncludeTax?: true;
  /** Accepted estimate rate. Zero is a deliberate no-tax choice. */
  taxRateBps?: number | null;
  /** Absent on older books, which use fixed-price terms. */
  pricing?: DrawPricing;
  customerLabel: string;
  jobLabel: string;
  categories: DrawCategory[];
  /** Lines in Draw-screen order. Parts of one category may be split apart. */
  lines: DrawLine[];
  contingency: ContingencyPool;
  draws: Draw[];
  bills: VendorBill[];
  /** Books written before the change-order register can omit it. */
  changeOrders?: ChangeOrder[];
  estimateHistory?: EstimateLockEvent[];
  acceptedPackets?: AcceptedEstimatePacket[];
  contract?: { signings: ContractSigning[] };
  /** Present on a book created by `draws.import_history`. Its approved cents came from the carried records. */
  transfer?: HistoryTransfer;
  /**
   * Only on a book created by `draws.import_history`: change-order cents the source billed inside estimate line rows.
   * Each moves that much billing limit from the order to the line, so the cents are counted once: the submitted rows
   * stay as submitted and the order cannot bill them again. Never written after the transfer.
   */
  carriedOrderUses?: CarriedOrderUse[];
};

/**
 * Change-order cents billed within one submitted estimate line row. `row_link` is a link the source packet holds for
 * that row; `ledger_coverage` is a frozen ledger debit of the order tied to the row by replaying the source's frozen caps.
 * Attribution is always declared from the source, never inferred from matching totals.
 */
export type CarriedOrderUse = {
  changeOrderId: string; drawId: string; lineId: string; cents: number;
  basis: 'row_link' | 'ledger_coverage'; sourceRef: string; evidence: string;
};

/** A figure from the archived records, kept as sourced history only: never a contract acceptance, a pool or a balance. */
export type ArchivedFigure = {
  label: string;
  /** Signed: an archived deficit is negative. */
  cents: number;
  status: 'recorded' | 'approved' | 'pending';
  sourceRef: string;
  evidence: string;
};

/** The one write that carried a job's submitted Draw history in. `sourceAcceptedOn` stays null: no acceptance date is invented. */
export type HistoryTransfer = {
  requestId: string;
  at: string;
  actor: Actor;
  estimateRevision: number;
  historyDigest: string;
  sourceAcceptedOn: null;
  /**
   * Set when the carried history leaves the contract or funding basis unsettled (missing originals or tax facts, change
   * orders billed inside line rows, archived figures, closed lines or held draft amounts). While it is set no Draw on
   * the job issues, no invoice is issued for the job, no working Draw packet PDF is prepared or exported, and no active
   * contract signing or new operative contract is accepted. There is no release from it yet.
   */
  billingHold?: { reason: 'contract_and_funding_basis_pending'; at: string };
  /**
   * Working draft ID carried in with a held transfer, or `null` when no working draft was carried.
   * Both `null` and omission mean no draft is named as carried; only an exact nonempty ID matching a working draft
   * qualifies for carried-draft preservation while billing is held.
   */
  carriedDraftId?: string | null;
  /** Archived contract and Contingency figures, kept as sourced history only. */
  archivedFigures?: ArchivedFigure[];
  /** Lines the source records closed. Each is carried finished, with no release to Contingency. */
  closedLines?: { lineId: string; sourceRef: string; evidence: string }[];
};

/** True when the book's carried history holds billing while its contract and funding basis remain pending. */
export function isBillingHeld(book: Pick<DrawBook, 'transfer'>): boolean {
  return Boolean(book.transfer?.billingHold);
}

export type PacketLine = DrawItemFields & {
  lineId: string;
  taxable?: boolean | null;
  pricing?: 'fixed_price';
  label: string;
  approvedCents: number;
  priorCents: number;
  currentCents: number;
  remainingCents: number;
  done: boolean;
  note?: string;
};

export type PacketGroup = { categoryId: string; heading: string; code?: string; lines: PacketLine[] };

export type PacketContingencyRow = {
  rowId: string;
  taxable?: boolean;
  description: string;
  amountCents: number;
  attributedLineId: string | null;
  attributedLabel: string | null;
  costCode: string | null;
};

export type DrawAuthorization = { body: string; sample: boolean };

export type ScheduleValues = [
  contract: number | null, previous: number, current: number,
  remaining: number | null, projected: number | null, variance: number | null,
];

export type ScheduleValueRow = {
  name: string;
  scope: string;
  values: ScheduleValues;
  coverDetail?: { text: string; face: 'plain' | 'italic' | 'bold' };
  note?: string;
  orderLabel?: string;
};

export type DrawPaperFacts = {
  cover: {
    approvedCents: number | null;
    previousCents: number;
    currentCents: number;
    balanceCents: number | null;
    billedCents: number;
    billedTenths: number | null;
    rowCount: number;
  };
  sections: { band: string; rows: ScheduleValueRow[] }[];
  totals: ScheduleValues;
  authorization?: DrawAuthorization;
  changeOrderAuthorization?: DrawAuthorization;
  overview?: string;
  /**
   * Set when the job had ever had a Contingency pool as this packet was frozen (the builder's own `hadPool`), so the
   * Schedule of Values closes with the pool's band. Left out for a job that never had a pool, and absent from packets
   * frozen before the field existed, which stay as they were issued.
   */
  pool?: true;
};

export type DrawCharge = {
  kind: 'fixed-price' | 'cost-plus' | 'change-orders' | 'contingency';
  amountCents: number;
};

export type InvoiceCharge = DrawCharge & { taxable: boolean };

export type DrawInvoiceLine = { lineId: string; description: string; amountCents: number; taxable?: true };

export const drawChargeLabels: Record<DrawCharge['kind'], string> = {
  'fixed-price': 'Fixed-price work',
  'cost-plus': 'Cost-Plus work',
  'change-orders': 'Change orders',
  contingency: 'Contingency',
};

export type PacketChangeOrder = ChangeOrderDetails & {
  changeOrderId: string;
  taxable?: boolean | null;
  number: number;
  description: string;
  pricing: ChangeOrder['pricing'];
  approvedBy: string;
  approvedOn: string;
  document: Pick<BillDocument, 'fileName' | 'sha256'> | null;
  attributedLineId: string | null;
  costCode: string | null;
  approvedCents: number;
  priorCents: number;
  currentCents: number;
  remainingCents: number;
  note?: string;
};

export type PacketCostPlusLine = DrawItemFields & {
  lineId: string;
  taxable?: boolean | null;
  pricing: 'cost_plus';
  label: string;
  estimateCents: number;
  costToDateCents: number | null;
  markupBps: number | null;
  billableToDateCents: number | null;
  priorCents: number;
  currentCents: number;
  note?: string;
};

export type PacketCost = {
  lineId: string;
  description: string;
  amountCents: number;
} & (
  | { source: 'manual' }
  | { source: 'vendor_bill'; billId: string; vendorLabel: string; billNumber: string; documentSha256: string | null }
);

export type FinalBilling = { approvedCents: number; billedCents: number; varianceCents: number };

export type FinalDrawTotals = Record<DrawCharge['kind'] | 'contract' | 'overall', FinalBilling>;

export type DrawPacketVersion =
  | { schema: 'draw-packet/v1' }
  | {
      schema: 'draw-packet/v2'; changeOrders: PacketChangeOrder[]; charges: DrawCharge[];
      /** Older v2 packets predate Cost-Plus and omit these fields. */
      pricing?: DrawPricing;
      costPlus?: PacketCostPlusLine[];
      costs?: PacketCost[];
      /** Absent from packets frozen before the PDF layout was introduced. */
      paper?: DrawPaperFacts;
    };

export type DrawPacketSnapshot = DrawPacketVersion & {
  jobId: string;
  customerLabel: string;
  jobLabel: string;
  drawId: string;
  drawNumber: number;
  /** Older packets omit the mark. Their stored data and digest stay as issued. */
  final?: boolean;
  /**
   * Only on packets issued before Draw invoices (a synthetic `PREVIEW-` number). New packets carry no invoice
   * number: the Billing invoice owns it and embeds this packet. The digest covers whatever fields were stored.
   */
  invoiceNumber?: string;
  chargeId: string;
  issuedAt: string;
  /**
   * The business date the Draw was issued (`YYYY-MM-DD`, the issuer's local calendar day), frozen and
   * digested with the packet. It is what the packet prints, never the UTC day of `issuedAt`.
   */
  issueDate: string;
  taxRateBps: number | null;
  /** Present when the Draw and Schedule of Values used tax-inclusive amounts. */
  amountsIncludeTax?: true;
  /** Group totals, used as invoice lines by earlier tax-inclusive issues. */
  invoiceCharges?: InvoiceCharge[];
  /** New issues freeze one net invoice line for each billed Schedule of Values row. */
  invoiceLines?: DrawInvoiceLine[];
  ownerAdjustments?: Omit<OwnerContractAmounts, 'basis'> & {
    basis?: OwnerContractAmounts['basis'];
    entries: { label: string; at: string; deltaCents: number; includedInAcceptance?: true }[];
  };
  groups: PacketGroup[];
  /**
   * Whether the Contingency pool was funded when the packet was built. Frozen and digested with the
   * rest, so an issued packet for an unfunded pool always reads "Not funded", never "$0.00 approved".
   * Packets issued before this field existed leave it out.
   */
  poolFunded?: boolean;
  contingency: {
    label: string;
    fundedCents: number;
    priorIssuedCents: number;
    currentCents: number;
    remainingAfterCents: number;
    rows: PacketContingencyRow[];
    priorRows?: { description: string; amountCents: number; costCode: string | null; drawNumber: number }[];
  };
  totals: {
    final?: FinalDrawTotals;
    /** Estimate line columns summed: approved, prior, this Draw and remaining. */
    fixedPrice: { approvedCents: number; priorCents: number; currentCents: number; remainingCents: number };
    /** Older packets omit Cost-Plus totals. */
    costPlus?: { estimateCents: number; priorCents: number; currentCents: number };
    /** Fixed-price estimate lines and change orders plus the funded Contingency pool. */
    contractCents: number;
    /** Historical totals kept under the names and amounts they were issued with. */
    priorBilledBeforeTaxCents?: number;
    billedToDateBeforeTaxCents?: number;
    balanceBeforeTaxCents?: number;
    /** Tax-inclusive Draw ledger totals. */
    priorBilledCents?: number;
    billedToDateCents?: number;
    balanceCents?: number;
    fixedPriceCurrentCents: number;
    contingencyCurrentCents: number;
    /**
     * Null only on a Draw carried from earlier records whose source states the gross but not its subtotal and tax.
     * Missing is not zero: nothing is calculated in its place.
     */
    subtotalCents: number | null;
    /** Absent on issued packets predating line tax. */
    taxableCents?: number;
    /** Null exactly when `subtotalCents` is null. */
    taxCents: number | null;
    customerChargeCents: number;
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

/**
 * The one ID rule for every Draws ID (job, Draw, category, line, Contingency row, vendor bill, request).
 * Writes check it, so nothing is ever stored that a later operation would refuse to address.
 */
export const drawsIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export function isDrawsId(value: unknown): value is string {
  return typeof value === 'string' && drawsIdPattern.test(value);
}

/** Add whole-cent amounts, refusing any total Draws cannot hold exactly. */
export function checkedSum(values: Iterable<number>): number {
  let total = 0;
  for (const value of values) {
    total += value;
    if (!Number.isSafeInteger(total)) throw new DrawsError('amount_out_of_range');
  }
  return total;
}

export function checkedAdd(...values: number[]): number {
  return checkedSum(values);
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

/**
 * A line's exact accepted rate, or undefined when its rate is a whole `markupBps` or not chosen. A whole rate saved
 * beside it (only an earlier build could do that) is the later entry and wins.
 */
export function exactLineMarkup(line: { markupBps: number | null; markupMicroPercent?: number }): number | undefined {
  return line.markupBps === null ? line.markupMicroPercent : undefined;
}

/** A line's markup as people read it: an exact rate with every decimal place it has, otherwise the whole rate. */
export function formatLineMarkup(line: { markupBps: number | null; markupMicroPercent?: number }): string {
  const exact = exactLineMarkup(line);
  return exact === undefined ? formatRate(line.markupBps) : formatMarkupMicroPercent(exact);
}

export function formatRate(bps: number | null): string {
  if (bps == null) return 'Not chosen';
  const whole = Math.trunc(bps / 100);
  const fraction = bps % 100;
  return fraction === 0 ? `${whole}%` : `${whole}.${String(fraction).padStart(2, '0').replace(/0$/, '')}%`;
}

export function drawTaxLabel(rateBps: number | null, taxableCents?: number | null, label = 'Tax'): string {
  if (rateBps === null) return label;
  const rate = `${label} ${formatRate(rateBps)}`;
  return taxableCents == null ? rate : `${rate} on ${formatMoney(taxableCents)}`;
}

export function taxChoiceText(taxable: boolean | null | undefined): string {
  return taxable == null ? 'Not chosen' : taxable ? 'Taxable' : 'Not taxable';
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

export type DrawAmountInput = { kind: 'amount'; cents: number } | { kind: 'percent'; bps: number };

/** The amount box accepts dollars or an explicit percent with no space before its suffix. */
export function parseDrawAmount(text: string): DrawAmountInput {
  const trimmed = text.trim();
  if (!trimmed.endsWith('%')) return { kind: 'amount', cents: parseMoney(text) ?? 0 };
  const bps = parsePercent(trimmed);
  if (bps === null) throw new DrawsError('percent_not_whole_bps');
  return { kind: 'percent', bps };
}

const messages: Record<string, string> = {
  line_ceiling_exceeded: 'This amount would bill past the line’s billing limit.',
  line_customer_draw_limit: 'Available amount exceeded. A customer draw uses part of this line’s allowance. The amount exceeds the balance available after saved Draws and customer draws.',
  line_finish_customer_draw_active: 'Reverse the active customer draws on this line before finishing it.',
  forbidden: 'Only the account owner can record or reverse a customer draw.',
  customer_draw_invalid: 'Check Draw budget. Enter a positive amount, a description up to 160 characters, and a valid date.',
  customer_draw_source_ineligible: 'Customer draws require an active fixed-price Draw schedule with a verified balance.',
  customer_draw_limit: 'Check Draw budget. The amount exceeds the balance available after saved Draws and customer draws.',
  customer_draw_confirmation_stale: 'Draws changed since this customer draw was reviewed. Review the saved balance and confirm again.',
  customer_draw_not_active: 'This customer draw is already reversed or could not be found.',
  customer_draw_exists: 'A customer draw with this ID is already saved.',
  cost_plus_cost_missing: 'Record a cost on this Cost-Plus line before billing it.',
  cost_plus_markup_missing: 'This Cost-Plus line has no accepted markup and cannot be billed.',
  cost_plus_markup_fixed: 'The markup on this Cost-Plus line was fixed at acceptance.',
  percent_not_for_cost_plus: 'Enter an amount to bill on this Cost-Plus line.',
  suggestion_missing: 'No amount is suggested for this line yet.',
  line_finished: 'This line is marked finished, so no more can be billed on it. Reopen the line to bill it again.',
  line_billing_locked: 'This line is finished. Reopen it to change its saved billing.',
  line_finish_quote_required: 'Use Line item finished to review and confirm the amount. Agent callers use draws.line_finish_quote, then draws.finish_line.',
  line_finish_confirmation_required: 'Confirm the amount to return from Contingency before reopening this line.',
  line_finish_confirmation_stale: 'Draws changed since this amount was shown. Review the saved Draw and confirm again.',
  line_finish_amount_changed: 'The unused line balance could not be verified. Review the saved Draw and confirm again.',
  line_finish_ineligible: 'Finishing requires a fixed-price bid line with a verified unused balance.',
  line_finish_estimate_required: 'Accept the estimate with its current tax terms before moving a line’s balance.',
  line_finish_state_changed: 'The line’s finished status changed. Review the saved Draw and try again.',
  line_finish_owner_required: 'Only the account owner can transfer a finished line’s balance.',
  line_finish_draft_in_use: 'This draft has saved billing on a finished line. Reopen that line before deleting the draft.',
  contingency_return_shortfall: 'Contingency has too little available to reopen this line.',
  contingency_overdraw: 'This would spend more Contingency than is left in the pool.',
  contingency_not_funded: 'Fund the Contingency category before adding Contingency rows.',
  contingency_funding_below_use: 'Contingency cannot be funded below what is already issued or reserved.',
  contingency_amount_zero: 'A Contingency charge must be more than $0.00.',
  contingency_row_exists: 'That Contingency row already exists.',
  unknown_contingency_row: 'That Contingency row does not exist.',
  unknown_change_order: 'That change order does not exist.',
  change_order_exists: 'That change order ID is already in use.',
  change_order_amount_zero: 'A change order amount must be more than $0.00.',
  change_order_schedule_impact_invalid: 'Enter zero or more whole days, or leave Schedule impact blank.',
  change_order_scope_invalid: 'Scope of the change must be at most 4,000 characters.',
  change_order_not_draft: 'Only a draft change order can be changed, approved or removed.',
  change_order_not_approved: 'Only an approved change order can be voided.',
  change_order_billed: 'This change order has billing and cannot be voided.',
  change_order_has_costs: 'Clear the hand-entered cost and detach its vendor bills before voiding this change order.',
  change_order_document_exists: 'This change order already has a signed copy.',
  change_order_void: 'A void change order cannot take a new signed copy.',
  change_order_row_fixed: 'The change order description is fixed at approval.',
  change_order_void_reason_required: 'Enter a reason for voiding this change order.',
  approval_name_required: 'Enter the name of the customer who approved the change order.',
  approval_date_invalid: 'Enter a real approval date that is today or earlier.',
  contract_already_signed: 'This accepted contract is already recorded as signed.',
  contract_not_signed: 'Record the contract as signed before issuing this Draw.',
  carried_billing_held: 'Billing on this job is held: its history was carried from earlier records and its contract and funding basis are not yet approved. Nothing can be issued or invoiced for it.',
  contract_document_exists: 'This signing already has a copy attached.',
  estimate_unlocked: 'Accept and lock the estimate before recording the signing.',
  signer_name_required: 'Enter the name of the customer who signed, up to 200 characters.',
  signed_date_invalid: 'Enter a real signing date that is today or earlier.',
  void_reason_required: 'Enter a reason for voiding the signing, up to 300 characters.',
  tax_rate_missing: 'Choose a tax rate on the estimate and accept it before issuing this Draw.',
  tax_rate_from_estimate: 'Draws use the accepted estimate’s tax rate. Change the rate on the estimate and accept it again.',
  estimate_tax_inclusive_required: 'Unlock and accept the estimate again with tax-inclusive line totals before issuing this Draw.',
  taxable_required: 'Choose Taxable or Not taxable.',
  billed_taxable_missing: 'Choose Taxable or Not taxable for each billed line or Contingency charge marked Not chosen.',
  taxable_already_chosen: 'The tax choice is already saved.',
  tax_rate_out_of_range: 'Enter a tax rate from 0 to 100 percent, with up to two decimals.',
  draw_issued_locked: 'This Draw is issued and cannot be changed.',
  draw_already_issued: 'This Draw was already issued.',
  final_draw_exists: 'Another draft is already marked Final. Unmark it first.',
  final_other_drafts_open: 'Issue or delete the other drafts before issuing the Final Draw.',
  final_draw_issued: 'Void the Final Draw’s invoice and reopen the Draw before starting another draft.',
  waiver_text_missing: 'Final waiver wording is not loaded.',
  wording_not_loaded: 'Load the required wording in Settings before issuing this document.',
  wording_is_sample: 'Sample wording cannot be issued or accepted.',
  draw_invoice_changed: 'This invoice ID does not belong to the current Draw issue. Reload the Draw and check its invoice.',
  draw_not_issued: 'This Draw has not been issued yet, so there is no issued packet or invoice.',
  later_draw_issued: 'A later Draw is issued on this job. Only the latest issued Draw can be voided and reopened.',
  invoice_not_void: 'Void this Draw’s invoice (with a reason) before reopening the Draw.',
  reopened_draw_open: 'A reopened Draw on this job is still a draft. Issue or delete it before issuing another Draw.',
  reopened_draw_later_open: 'A later reopened Draw on this job is still a draft. Issue or delete that Draw first, so every Draw keeps its number.',
  draw_empty: 'This Draw has nothing to bill.',
  draw_exists: 'A Draw with that ID already exists.',
  percent_complete_stale: 'A percent-complete amount was figured before a later Draw was issued. Enter the percent again to recalculate it.',
  pending_edits: 'Finish or fix the highlighted edits before issuing.',
  unknown_draw: 'That Draw does not exist.',
  unknown_line: 'That line does not exist.',
  owner_item_not_billable: 'Owner items cannot be billed on Draws.',
  customer_furnished_not_billable: 'Customer-furnished items cannot be billed on Draws.',
  owner_item_unverified: 'The accepted owner-item pricing or issued history cannot be verified.',
  owner_item_issued: 'This item has billing on an issued Draw.',
  owner_item_customer_use: 'Reverse the customer draw on this item before marking it.',
  owner_item_finished: 'Reopen this item and return its Contingency release before marking it.',
  owner_item_target: 'Choose an accepted fixed-price line or its whole grouped item.',
  owner_item_agreement_exists: 'An agreement has already been kept for this adjustment.',
  owner_item_basis_changed: 'Keep the accepted pricing and grouping on items with owner adjustments.',
  unknown_bill: 'That vendor bill does not exist.',
  unknown_job: 'That job has no Draw book.',
  bill_already_attached: 'That bill is already counted on a line.',
  bill_attached_locked: 'Return this bill to unresolved before changing or removing it.',
  bill_document_exists: 'This bill already has a file. Its file cannot be replaced.',
  bill_not_attached: 'That bill is not attached to a line yet.',
  bill_field_required: 'Enter the vendor, bill number and amount.',
  bill_field_invalid: 'A bill field has the wrong kind of value.',
  duplicate_bill: 'That bill is already in the invoice lookup. Attach the existing copy instead.',
  document_digest_invalid: 'The file fingerprint must be a 64-character SHA-256.',
  document_digest_mismatch: 'The file did not match its fingerprint. It was not added.',
  document_empty: 'File is empty (0 bytes). Choose a non-empty file.',
  document_too_large: 'This file is over 8 MB. It was not added.',
  document_invalid: 'The file details are missing or not valid.',
  document_write_unverified: 'The file could not be saved and read back. It was not added.',
  document_write_busy: 'The file could not be saved. It may be in use by another program. Try again.',
  draws_save_busy: 'The Draw book change was not saved because another program is still using the Draws file. The Draw book is unchanged. Send the same change again shortly.',
  unknown_document: 'That bill file is not stored.',
  money_not_whole_cents: 'Enter dollars and cents, like 1250.00.',
  money_required: 'Enter an amount.',
  percent_not_whole_bps: 'Enter a percent with up to two decimals.',
  percent_out_of_range: 'Percent complete must be between 0 and 100.',
  markup_not_whole_bps: 'Enter a markup percent with up to two decimals.',
  description_required: 'Describe the Contingency charge.',
  cost_code_invalid: 'The cost code must be text of up to 80 characters.',
  issue_date_invalid: 'The issue date must be the day the Draw is issued, as YYYY-MM-DD.',
  label_required: 'Enter a name for the line.',
  amount_out_of_range: 'This amount is outside the range Draws can store. Nothing was saved.',
  packet_digest_mismatch: 'This issued packet no longer matches its fingerprint, so it is not shown. Contact support before reprinting.',
  invalid_id: 'An ID has characters IDs do not allow.',
  book_exists: 'This job already has a Draw book.',
  history_job_changed: 'The job’s saved estimate is not at the revision this history was mapped to. Nothing was saved. Check the history against the current revision.',
  history_draw_numbers: 'Carried Draws must be numbered 1, 2, 3 and so on, each once. Nothing was saved.',
  history_lines: 'Every billable estimate line needs exactly one approved amount, and every billed row must name one of those lines or an approved change order. Nothing was saved.',
  history_totals: 'A carried Draw does not add up: its rows must equal its stated total, and its subtotal plus tax must equal that total (or both be null when the source does not state them). Nothing was saved.',
  history_over_approved: 'The carried billing and draft would bill past an approved amount or the Contingency pool. Nothing was saved.',
  history_change_order: 'Each carried change order needs a unique number, a description, an amount, its tax choice (or null when the source does not state it), the approver and the approval date, and must be approved before any Draw bills it. Cents it billed inside line rows must be declared row by row from a source link or ledger replay and must cover each line’s overage exactly. Nothing was saved.',
  history_original: 'Every carried Draw and earlier version needs its own filed original stored first with the same SHA-256 and size (draws.keep_history_original), or marked unavailable in the source records. One file cannot stand for two submissions. Nothing was saved.',
  history_unsupported: 'This history has something the transfer does not carry yet, such as tax added on the Draw total, grouped rows, credits or a Final Draw. Nothing was saved.',
  history_date: 'Each carried date must be a real day, no later than today, in Draw order. Nothing was saved.',
  history_review_changed: 'The history differs from the one that was checked. Nothing was saved. Run draws.check_history again and review its result.',
  history_original_unavailable: 'The filed original for this Draw is not available: its file is missing or does not match its SHA-256. Nothing was changed.',
  draw_transferred_original: 'This Draw was carried from earlier records. Projects did not make its paper, so open its filed original instead.',
  estimate_not_accepted: 'This job is still a Prospect. Accept its estimate before creating Draws.',
  cost_plus_markup_exact: 'Cost-Plus terms keep markups with at most two decimal places. Keep a line with a finer markup on Fixed-Price terms, or set its markup to at most two decimal places. Nothing was saved.',
  estimate_incomplete: 'The estimate is not ready to accept. Every line needs an amount, and the job needs a customer and site.',
  estimate_reserved_id: 'Change orders has a reserved ID. Change the estimate line or category ID before accepting.',
  estimate_revision_changed: 'The saved estimate changed. Reload it before accepting.',
  estimate_already_unlocked: 'This estimate is already unlocked.',
  estimate_line_billed: 'Keep the approved amount on lines that already have billing.',
  grouped_item_cost_plus: 'Grouped items require Fixed-Price terms.',
  estimate_line_in_use: 'This estimate line has an ID or reference in use on the Draw book.',
  estimate_pricing_fixed: 'Pricing is fixed at acceptance.',
  book_invalid: 'The Draw book is not valid.',
  book_field_invalid: 'The Draw book has a missing or invalid field.',
  book_duplicate_id: 'The Draw book lists the same ID twice.',
  book_unknown_category: 'A line refers to a category the book does not have.',
  book_not_new: 'A new Draw book cannot carry Draws or bills.',
  book_job_mismatch: 'The Draw book is for a different job.',
  command_invalid: 'That change is not valid.',
  command_unknown: 'That change is not one Draws supports.',
  command_field_invalid: 'That change is missing a value or has the wrong kind of value.',
  invalid_input: 'The request has a missing, unknown or invalid field.',
  invalid_actor: 'The request must say whether a person or an agent made it.',
  unknown_operation: 'There is no Draws operation with that name.',
  base_revision_required: 'Read the Draw book first and send the revision your change is based on.',
  stale_base_revision: 'Someone saved a newer version of these Draws. Nothing was saved. Reload and make the change again.',
  request_id_reused: 'This request ID was already used for a different change. Nothing was saved.',
  store_damaged: 'The Draws store could not be read. It was not replaced.',
  server_unreachable: 'The server did not answer. Nothing was confirmed as saved.',
};

/** Plain-language text for an error code. Unknown codes get a general message, never the raw code. */
export function messageForCode(code: string): string {
  return messages[code] ?? 'That change could not be made. Nothing was saved.';
}

/** True when a code has its own message (used to check every code the engine can raise). */
export function hasMessage(code: string): boolean {
  return Object.hasOwn(messages, code);
}


export function errorMessage(error: unknown): string {
  if (error instanceof DrawsError && error.code === 'contingency_return_shortfall'
      && typeof error.details.shortfallCents === 'number') {
    return `Contingency is short by ${formatMoney(error.details.shortfallCents)}. Free that amount in Contingency before reopening this line.`;
  }
  if (error instanceof DrawsError) return messageForCode(error.code);
  return error instanceof Error ? error.message : String(error);
}
