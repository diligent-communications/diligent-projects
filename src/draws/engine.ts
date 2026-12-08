import { chargeBeforeTaxCentsAtMicroPercent, checkMarkupMicroPercent, EstimateInputError } from '../estimate/model.ts';
import { contractOpensBilling, type ContractAcceptance } from './contract.ts';
import { grossFromNetCents, groupedTaxablePart, legacyTaxCredits, priceCostPlusGrossCents, splitDrawBilling, splitGrossCents, type BilledRow } from './line-tax.ts';
import {
  applyBps,
  checkedAdd,
  checkedSum,
  DrawsError,
  exactLineMarkup,
  isBillingHeld,
  isBps,
  isDrawsId,
  isWholeCents,
  maxCostCodeLength,
  maxLineNoteLength,
  type Actor,
  type ContingencyRow,
  type CostPlusPrice,
  type Draw,
  type DrawBook,
  type DrawCharge,
  type DrawLine,
  type DrawPacketSnapshot,
  type DrawPricing,
  type InvoiceCharge,
  type LineFinishMovement,
  type ManualCostEntry,
} from './model.ts';

/* ------------------------------------------------------------------ lookups */

export function findLine(book: DrawBook, lineId: string): DrawLine {
  const line = book.lines.find((item) => item.lineId === lineId);
  if (!line && isOwnerItemId(book, lineId)) throw new DrawsError('owner_item_not_billable', { lineId });
  if (!line) throw new DrawsError('unknown_line', { lineId });
  return line;
}

export function isOwnerItemId(book: DrawBook, lineId: string) {
  return book.ownerItems?.some((item) => item.lineId === lineId || item.children.some((child) => child.lineId === lineId)) ?? false;
}

/** Attribution may name an estimate child. Billing edits still use the actual Draw row ID. */
export function attributedDrawLine(book: DrawBook, lineId: string): DrawLine | undefined {
  return book.lines.find((line) => line.lineId === lineId)
    ?? book.lines.find((line) => line.group?.children.some((child) => child.lineId === lineId));
}

/** Older charges can stay attributed to an owner item after it leaves contractor billing. */
export function attributedDrawLabel(book: DrawBook, lineId: string): string | null {
  return attributedDrawLine(book, lineId)?.label ?? book.ownerItems?.find((item) =>
    item.lineId === lineId || item.children.some((child) => child.lineId === lineId))?.label ?? null;
}

/** The total that this row can bill across all Draws. */
export function lineCeilingCents(book: DrawBook, line: DrawLine): number | null {
  if (line.pricing !== 'cost_plus') return line.approvedCents - (activeLineRelease(book, line.lineId)?.cents ?? 0) + carriedOrderUseCents(book, line);
  const current = findLine(book, line.lineId);
  const entries = costPlusLineEntries(book, current);
  if (!entries.length) return current.manualCostCents === 0 ? costPlusPrice(book, current, 0)?.grossCents ?? null : null;
  if (entries.some(({ price }) => price === null)) return null;
  return checkedSum(entries.map(({ price }) => price!.grossCents));
}

/**
 * Billing limit moved by carried change-order uses: in on the estimate line whose submitted rows billed the order's
 * cents, out of the order. The total limit is unchanged, and each billed cent is counted once.
 */
export function carriedOrderUseCents(book: DrawBook, line: DrawLine): number {
  let cents = 0;
  for (const use of book.carriedOrderUses ?? []) {
    if (use.lineId === line.lineId) cents = checkedAdd(cents, use.cents);
    if (line.changeOrderId !== undefined && use.changeOrderId === line.changeOrderId) cents = checkedAdd(cents, -use.cents);
  }
  return cents;
}

/** The published contract basis is distinct from the ceiling that controls new billing. */
export function lineContractCents(line: DrawLine, recordedCost: number | null, ceiling: number | null) {
  return line.pricing === 'cost_plus' && recordedCost == null ? line.approvedCents : ceiling;
}

export function findDraw(book: DrawBook, drawId: string): Draw {
  const draw = book.draws.find((item) => item.drawId === drawId);
  if (!draw) throw new DrawsError('unknown_draw', { drawId });
  return draw;
}

function findDraft(book: DrawBook, drawId: string): Draw {
  const draw = findDraw(book, drawId);
  if (draw.status !== 'draft') throw new DrawsError('draw_issued_locked', { drawId });
  return draw;
}

export function issuedDraws(book: DrawBook): Draw[] {
  return book.draws
    .filter((draw) => draw.status === 'issued' && draw.issue)
    .sort((a, b) => (a.issue?.drawNumber ?? 0) - (b.issue?.drawNumber ?? 0));
}

export function entryCents(draw: Draw, lineId: string): number {
  return draw.entries.find((entry) => entry.lineId === lineId)?.currentCents ?? 0;
}

/** A pre-upgrade book can already have these facts on its frozen accepted estimate. */
export function acceptedDrawTaxRate(book: DrawBook): number | null {
  return book.taxRateBps === undefined ? book.acceptedPackets?.at(-1)?.packet.taxRateBps ?? null : book.taxRateBps;
}

export function bookLineTaxChoices(book: DrawBook): Map<string, boolean | null> {
  const estimate = new Map(book.acceptedPackets?.at(-1)?.packet.lines.map((line) => [line.id, line.taxable]));
  return new Map(book.lines.map((line) => [
    line.lineId, line.taxable ?? (line.changeOrderId ? null : estimate.get(line.lineId) ?? null),
  ]));
}

function costPlusPrice(book: DrawBook, line: DrawLine, costCents: number): CostPlusPrice | null {
  const { markupBps } = line;
  const taxable = line.taxable ?? book.acceptedPackets?.at(-1)?.packet.lines.find(({ id }) => id === line.lineId)?.taxable ?? null;
  const taxRateBps = acceptedDrawTaxRate(book);
  if (markupBps === null || taxable === null || (taxable && taxRateBps === null)) return null;
  const grossCents = priceCostPlusGrossCents(costCents, markupBps, taxable ? taxRateBps! : 0);
  return { grossCents, markupBps, taxable, taxRateBps };
}

type CostPlusEntry = { lineId: string; costCents: number; price: CostPlusPrice | null } & (
  { source: 'manual' } | { source: 'vendor_bill'; billId: string }
);

function pricedManualCosts(book: DrawBook, line: DrawLine): ManualCostEntry[] {
  const { manualCostCents, manualCostEntries, manualCostPrice } = line;
  const entries = manualCostEntries ?? (manualCostCents === null ? [] : [{ costCents: manualCostCents, price: manualCostPrice ?? null }]);
  return entries.map((entry) => entry.price ? entry : { ...entry, price: costPlusPrice(book, line, entry.costCents) });
}

function costPlusLineEntries(book: DrawBook, line: DrawLine): CostPlusEntry[] {
  const { lineId } = line;
  const entries: CostPlusEntry[] = pricedManualCosts(book, line).map((entry) => ({ ...entry, lineId, source: 'manual' }));
  for (const bill of book.bills) {
    if (bill.attachedLineId !== lineId) continue;
    const { billId, amountCents, costPlusPrice: saved } = bill;
    const price = saved?.lineId === lineId ? saved.price : costPlusPrice(book, line, amountCents);
    entries.push({ lineId, source: 'vendor_bill', billId, costCents: amountCents, price });
  }
  return entries;
}

/** Live cost inputs and their counted prices. Old entries project from the current book until saved. */
export function costPlusEntries(book: DrawBook): CostPlusEntry[] {
  return book.lines.flatMap((line) => line.pricing === 'cost_plus' ? costPlusLineEntries(book, line) : []);
}

/** Materialize prices on a working book before or after a write. This never visits issued records. */
export function freezeCostPlusPrices(book: DrawBook): void {
  const lines = new Map(book.lines.filter((line) => line.pricing === 'cost_plus').map((line) => [line.lineId, line]));
  for (const line of lines.values()) {
    if (line.manualCostCents === null) continue;
    line.manualCostEntries = pricedManualCosts(book, line);
    delete line.manualCostPrice;
  }
  for (const bill of book.bills) {
    if (bill.attachedLineId == null || bill.costPlusPrice?.lineId === bill.attachedLineId) continue;
    const line = lines.get(bill.attachedLineId);
    if (!line) continue;
    const price = costPlusPrice(book, line, bill.amountCents);
    if (price) bill.costPlusPrice = { lineId: line.lineId, price };
  }
}

function packetLineTaxChoices(packet: DrawPacketSnapshot): Map<string, boolean | null> {
  const choices = new Map(packet.groups.flatMap((group) => group.lines.map((line) => [line.lineId, line.taxable ?? null] as const)));
  if (packet.schema === 'draw-packet/v2') {
    for (const line of packet.costPlus ?? []) choices.set(line.lineId, line.taxable ?? null);
    for (const order of packet.changeOrders) choices.set(order.changeOrderId, order.taxable ?? null);
  }
  return choices;
}

export function drawLineTaxChoices(book: DrawBook, draw: Draw): Map<string, boolean | null> {
  return draw.issue ? packetLineTaxChoices(draw.issue.snapshot) : bookLineTaxChoices(book);
}

function taxOnCharge(cents: number, rate: number): number {
  return grossFromNetCents(cents, true, rate)! - cents;
}

/** Read any extra tax previously charged from the frozen paper, using it only on a gross ledger. */
export function issuedTaxCredits(book: DrawBook, draw: Draw) {
  const snapshot = draw.issue?.snapshot;
  return book.amountsIncludeTax && snapshot && !snapshot.amountsIncludeTax ? legacyTaxCredits(snapshot) : undefined;
}

export function contingencyCents(book: DrawBook, draw: Draw): number {
  const credits = issuedTaxCredits(book, draw)?.contingency;
  return checkedSum(draw.contingencyRows.map((row) => checkedAdd(row.amountCents, credits?.get(row.rowId) ?? 0)));
}

/* ------------------------------------------------------------------ ledger */

/** Billing on a line from issued Draws only. Drafts never count as prior billing. */
export function priorBilledCents(book: DrawBook, lineId: string, beforeDrawNumber = Number.POSITIVE_INFINITY): number {
  let total = 0;
  for (const draw of issuedDraws(book)) {
    if ((draw.issue?.drawNumber ?? 0) >= beforeDrawNumber) continue;
    total = checkedAdd(total, entryCents(draw, lineId), issuedTaxCredits(book, draw)?.lines.get(lineId) ?? 0);
  }
  return total;
}

/**
 * Billing before tax on a line from issued Draws. Null when a Draw carried from earlier records billed the line gross
 * without a rate or tax choice to split it by: the tax inside that gross is unknown, so it is never counted as revenue.
 */
function priorNetCents(book: DrawBook, line: DrawLine, beforeDrawNumber = Infinity): number | null {
  const { lineId } = line;
  const nets = issuedDraws(book).filter((draw) => draw.issue!.drawNumber < beforeDrawNumber).map((draw) => {
    const { snapshot, original } = draw.issue!;
    const cents = entryCents(draw, lineId);
    const frozenNet = line.group ? snapshot.invoiceLines?.find((row) => row.lineId === lineId) : undefined;
    if (frozenNet) return frozenNet.amountCents;
    if (!cents || !snapshot.amountsIncludeTax) return cents;
    const taxable = packetLineTaxChoices(snapshot).get(lineId);
    if (taxable === true && snapshot.taxRateBps != null) return splitGrossCents(cents, snapshot.taxRateBps).netCents;
    return taxable === false || !original ? cents : null;
  });
  return nets.includes(null) ? null : checkedSum(nets as number[]);
}

export type ContingencyLedger = {
  label: string;
  fundedCents: number | null;
  releasedCents: number;
  allocatedCents: number | null;
  issuedCents: number;
  /** Contingency rows on every unissued draft, which hold pool money until issued or removed. */
  reservedDraftCents: number;
  customerUsedCents: number;
  /**
   * Live balance shown in Draws: allocated minus issued, draft reservations and customer use. This is what
   * any draft may still add, because its own rows are already counted as reserved.
   */
  remainingCents: number | null;
};

export function customerDrawUsage(book: DrawBook, sourceLineId?: string | null): number {
  return checkedSum((book.customerDraws ?? []).filter((entry) => !entry.reversal
    && (sourceLineId === undefined || entry.sourceLineId === sourceLineId)).map((entry) => entry.amountCents));
}

export function lineAvailability(book: DrawBook, line: DrawLine, replaceDraftId?: string) {
  const allocatedCents = lineCeilingCents(book, line);
  const issuedCents = priorBilledCents(book, line.lineId);
  const reservedDraftCents = checkedSum(book.draws
    .filter((draw) => draw.status === 'draft' && draw.drawId !== replaceDraftId)
    .map((draw) => entryCents(draw, line.lineId)));
  return { allocatedCents, issuedCents, reservedDraftCents,
    ...workingAvailability(allocatedCents, issuedCents, reservedDraftCents, customerDrawUsage(book, line.lineId)) };
}

function workingAvailability(allocatedCents: number | null, issuedCents: number, reservedDraftCents: number, customerUsedCents: number) {
  const workingCents = allocatedCents === null ? null : allocatedCents - customerUsedCents;
  const remainingCents = workingCents === null ? null : workingCents - checkedAdd(issuedCents, reservedDraftCents);
  return { customerUsedCents, workingCents, remainingCents };
}

export function contingencyLedger(book: DrawBook): ContingencyLedger {
  let issuedCents = 0;
  let reservedDraftCents = 0;
  for (const draw of book.draws) {
    const cents = contingencyCents(book, draw);
    if (draw.status === 'issued') issuedCents = checkedAdd(issuedCents, cents);
    else reservedDraftCents = checkedAdd(reservedDraftCents, cents);
  }
  const funded = book.contingency.fundedCents;
  const active = new Map<string, number>();
  for (const movement of book.lineFinishMovements ?? []) {
    if (movement.kind === 'release') active.set(movement.lineId, movement.cents);
    else active.delete(movement.lineId);
  }
  const releasedCents = checkedSum([...active.values()]);
  const allocatedCents = funded == null && releasedCents === 0 ? null : checkedAdd(funded ?? 0, releasedCents);
  return {
    label: book.contingency.label,
    fundedCents: funded,
    allocatedCents,
    releasedCents,
    issuedCents,
    reservedDraftCents,
    ...workingAvailability(allocatedCents, issuedCents, reservedDraftCents, customerDrawUsage(book, null)),
  };
}

/** Cost recorded on a line: hand-entered cost plus attached vendor bills. Nothing recorded is `null`, not zero. */
export function recordedCostCents(book: DrawBook, lineId: string): number | null {
  const line = findLine(book, lineId);
  const bills = book.bills.filter((bill) => bill.attachedLineId === lineId);
  if (line.manualCostCents == null && bills.length === 0) return null;
  return checkedSum([line.manualCostCents ?? 0, ...bills.map((bill) => bill.amountCents)]);
}

/* --------------------------------------------------------------- Draw Helper */

export type ProfitTone = 'green' | 'yellow' | 'red' | 'gray';
export type ProfitLabel = 'Above target' | 'Below target' | 'Loss' | 'At target' | 'Not calculated';
export type ProfitStatus = { tone: ProfitTone; label: ProfitLabel };

/**
 * Profit to date on a line: billing through the current Draw compared with cost to date
 * and the before-tax target (cost plus desired markup).
 *
 * A loss needs only cost and billing, so billing below recorded cost is Red "Loss" even with no
 * markup. The target comparisons (Green, Yellow, "At target") need the target; without it a line
 * that is not at a loss is Gray "Not calculated".
 */
export function profitStatus(toDateCents: number, costCents: number | null, targetBeforeTaxCents: number | null): ProfitStatus {
  if (costCents == null) return { tone: 'gray', label: 'Not calculated' };
  if (toDateCents < costCents) return { tone: 'red', label: 'Loss' };
  if (targetBeforeTaxCents == null) return { tone: 'gray', label: 'Not calculated' };
  if (toDateCents > targetBeforeTaxCents) return { tone: 'green', label: 'Above target' };
  if (toDateCents === targetBeforeTaxCents) return { tone: 'gray', label: 'At target' };
  return { tone: 'yellow', label: 'Below target' };
}

export function targetBeforeTaxCents(costCents: number | null, markupBps: number | null): number | null {
  if (costCents == null || markupBps == null) return null;
  return applyBps(costCents, 10000 + markupBps);
}

type LineRate = Pick<DrawLine, 'markupBps' | 'markupMicroPercent'>;

/**
 * A line's target before tax, `cost × (100% + markup)`. An exact accepted rate goes through the estimate's own exact
 * charge formula, the one that produced the accepted amount; it equals the basis-point rule for every whole rate.
 */
export function lineTargetBeforeTaxCents(costCents: number | null, line: LineRate): number | null {
  const exact = exactLineMarkup(line);
  if (exact === undefined) return targetBeforeTaxCents(costCents, line.markupBps);
  if (costCents == null) return null;
  try {
    return chargeBeforeTaxCentsAtMicroPercent(costCents, exact);
  } catch (error) {
    if (error instanceof EstimateInputError && error.code === 'amount_out_of_range') throw new DrawsError('amount_out_of_range');
    throw error;
  }
}

/** Fixed-price suggestion from percent complete: approved × percent − prior billing, never below $0. */
export function percentCompleteSuggestionCents(approvedCents: number, percentCompleteBps: number, priorCents: number): number {
  if (!isBps(percentCompleteBps, 10000)) throw new DrawsError('percent_out_of_range');
  return Math.max(0, applyBps(approvedCents, percentCompleteBps) - priorCents);
}

/**
 * True when a draft entry was figured from a percent complete but no longer equals
 * approved × percent − prior billing, because another Draw was issued after it was entered.
 */
export function percentCompleteIsStale(book: DrawBook, drawId: string, lineId: string): boolean {
  if (activeLineRelease(book, lineId)) return false;
  const draw = findDraw(book, drawId);
  if (draw.status !== 'draft') return false;
  const entry = draw.entries.find((item) => item.lineId === lineId);
  if (!entry || entry.percentCompleteBps == null) return false;
  const line = findLine(book, lineId);
  if (line.pricing === 'cost_plus') return false;
  return percentCompleteSuggestionCents(line.approvedCents, entry.percentCompleteBps, priorBilledCents(book, lineId)) !== entry.currentCents;
}

export type DrawHelperRow = {
  transfersOnFinish: boolean;
  releasedCents: number | null;
  customerUsedCents?: number;
  workingCents?: number;
  group?: DrawLine['group'];
  costCode?: string | null;
  taxable: boolean | null;
  lineId: string;
  changeOrderId: string | null;
  pricing: DrawPricing;
  categoryId: string;
  label: string;
  done: boolean;
  acceptedCents: number;
  approvedCents: number | null;
  ceilingCents: number | null;
  priorBilledCents: number;
  actualDrawCents: number;
  toDateCents: number;
  /** No amount is available to bill when a Cost-Plus ceiling is unknown. */
  unusedAllowanceCents: number;
  percentCompleteBps: number | null;
  note: string | null;
  /** The percent-complete amount was figured before a later Draw was issued; issue is blocked until it is entered again. */
  percentCompleteStale: boolean;
  /** Hand-entered part of the recorded cost; attached vendor bills make up the rest. */
  manualCostCents: number | null;
  recordedCostCents: number | null;
  overrideCostCents: number | null;
  /** Cost used for the target and suggestion: the override when there is one, otherwise recorded cost. */
  basisCostCents: number | null;
  markupBps: number | null;
  /** The line's exact accepted rate, when it is finer than a basis point (`markupBps` is then null). */
  markupMicroPercent?: number;
  /** Target from the calculation basis (override or recorded cost). Drives the suggestion. */
  targetBeforeTaxCents: number | null;
  /** Target from actual recorded cost. Drives the status, so an override never hides a loss. */
  recordedTargetBeforeTaxCents: number | null;
  suggestedBillCents: number | null;
  suggestedTaxCents: number | null;
  suggestedCustomerChargeCents: number | null;
  /** The tax allocated to this row when it is split for the invoice. */
  actualTaxCents: number | null;
  /** The customer-facing charge, already inclusive on new Draws. */
  actualCustomerChargeCents: number | null;
  /** Actual Draw amount minus suggested amount; null when no suggestion. */
  differenceFromSuggestedCents: number | null;
  /** Target with the override basis minus target with the recorded cost; null without both. */
  overrideEffectCents: number | null;
  /** Billing through this Draw minus actual recorded cost. An override never changes it. */
  profitToDateCents: number | null;
  /** Billing through this Draw minus the override basis; null without an override. Shown only as the override's effect. */
  basisProfitToDateCents: number | null;
  /** Green, Yellow, Red or Gray from billing against actual recorded cost and its target. */
  status: ProfitStatus;
};

export function drawHelperRow(book: DrawBook, drawId: string, lineId: string, choices?: ReadonlyMap<string, boolean | null>): DrawHelperRow {
  const draw = findDraw(book, drawId);
  const line = findLine(book, lineId);
  const prior = draw.status === 'issued' && draw.issue
    ? priorBilledCents(book, lineId, draw.issue.drawNumber)
    : priorBilledCents(book, lineId);
  const entry = draw.entries.find((item) => item.lineId === lineId);
  const actual = entry?.currentCents ?? 0;
  const toDate = checkedAdd(prior, actual);
  const recorded = recordedCostCents(book, lineId);
  const basis = line.overrideCostCents ?? recorded;
  const target = lineTargetBeforeTaxCents(basis, line);
  const taxable = (choices ?? drawLineTaxChoices(book, draw)).get(lineId) ?? null;
  const ceiling = lineCeilingCents(book, line);
  const approved = lineContractCents(line, recorded, ceiling);
  const release = activeLineRelease(book, lineId);
  const rate = draw.issue ? draw.issue.snapshot.taxRateBps : acceptedDrawTaxRate(book);
  const inclusive = draw.issue ? draw.issue.snapshot.amountsIncludeTax : book.amountsIncludeTax;
  const grossTarget = line.pricing === 'cost_plus' ? ceiling
    : target === null || !inclusive ? target : grossFromNetCents(target, taxable, rate);
  const availability = draw.status === 'draft' ? lineAvailability(book, line, drawId) : null;
  const customerUsedCents = availability?.customerUsedCents ?? 0;
  const availableForDraft = customerUsedCents > 0 ? availability?.remainingCents ?? 0 : (ceiling ?? 0) - prior;
  // With no draft open, the latest issued Draw is the current view, so its Left is the ledger's: owner purchases and
  // any tax credited on that Draw are used up too. Earlier Draws keep their own cutoff.
  const current = draw.status === 'issued' && latestIssuedDraw(book)?.drawId === drawId
    && !book.draws.some((other) => other.status === 'draft') ? lineAvailability(book, line) : null;
  const suggested = grossTarget == null || ceiling == null ? null : Math.max(0, Math.min(grossTarget - prior, availableForDraft));
  const lineTax = (cents: number) => {
    if (taxable === false) return 0;
    if (taxable !== true || rate === null) return null;
    const taxableGross = groupedTaxablePart(line, prior, cents) ?? cents;
    return inclusive ? splitGrossCents(taxableGross, rate).taxCents : taxOnCharge(cents, rate);
  };
  const suggestedTax = suggested === null ? null : lineTax(suggested);
  const recordedTarget = lineTargetBeforeTaxCents(recorded, line);
  const frozenGroupNet = line.group && draw.issue?.snapshot.invoiceLines?.find((entry) => entry.lineId === lineId);
  const actualTax = frozenGroupNet ? actual - frozenGroupNet.amountCents
    : draw.issue && !inclusive && draw.issue.snapshot.totals.taxableCents === undefined && rate !== null
    ? applyBps(actual, rate)
    : lineTax(actual);
  const priorNet = inclusive ? priorNetCents(book, line, draw.issue?.drawNumber) : null;
  const profitBasis = !inclusive ? toDate : (actualTax == null && actual > 0) || priorNet === null ? null
    : checkedAdd(priorNet, actual - (actualTax ?? 0));
  return {
    transfersOnFinish: usesLineFinishTransfer(book, line),
    releasedCents: release?.cents ?? null,
    ...(customerUsedCents > 0 ? { customerUsedCents, workingCents: availability?.workingCents ?? 0 } : {}),
    ...(line.group ? { group: line.group, costCode: line.costCode } : {}),
    taxable,
    lineId,
    changeOrderId: line.changeOrderId ?? null,
    pricing: line.pricing ?? 'fixed_price',
    categoryId: line.categoryId,
    label: line.label,
    done: line.done,
    acceptedCents: line.approvedCents,
    approvedCents: approved,
    ceilingCents: ceiling,
    priorBilledCents: prior,
    actualDrawCents: actual,
    toDateCents: toDate,
    unusedAllowanceCents: release || ceiling == null ? 0
      : current ? (current.workingCents ?? 0) - current.issuedCents : availableForDraft - actual,
    percentCompleteBps: entry?.percentCompleteBps ?? null,
    note: entry?.note ?? null,
    percentCompleteStale: percentCompleteIsStale(book, drawId, lineId),
    manualCostCents: line.manualCostCents,
    recordedCostCents: recorded,
    overrideCostCents: line.overrideCostCents,
    basisCostCents: basis,
    markupBps: line.markupBps,
    ...(exactLineMarkup(line) === undefined ? {} : { markupMicroPercent: exactLineMarkup(line) }),
    targetBeforeTaxCents: target,
    recordedTargetBeforeTaxCents: recordedTarget,
    suggestedBillCents: suggested,
    suggestedTaxCents: suggestedTax,
    suggestedCustomerChargeCents: inclusive ? suggested : suggested == null || suggestedTax == null ? null : checkedAdd(suggested, suggestedTax),
    actualTaxCents: actualTax,
    actualCustomerChargeCents: inclusive ? actual : actualTax == null ? null : checkedAdd(actual, actualTax),
    differenceFromSuggestedCents: suggested == null ? null : actual - suggested,
    overrideEffectCents: line.overrideCostCents != null && recordedTarget != null && target != null ? target - recordedTarget : null,
    profitToDateCents: recorded == null || profitBasis == null ? null : profitBasis - recorded,
    basisProfitToDateCents: line.overrideCostCents == null || profitBasis == null ? null : profitBasis - line.overrideCostCents,
    status: profitBasis == null ? { tone: 'gray', label: 'Not calculated' } : profitStatus(profitBasis, recorded, recordedTarget),
  };
}

export function drawHelperRows(book: DrawBook, drawId: string): DrawHelperRow[] {
  const choices = drawLineTaxChoices(book, findDraw(book, drawId));
  return book.lines.map((line) => drawHelperRow(book, drawId, line.lineId, choices));
}

/* -------------------------------------------------------------------- totals */

export type DrawTotals = {
  fixedPriceCents: number;
  contingencyCents: number;
  charges: DrawCharge[];
  grossCents: number;
  subtotalCents: number | null;
  taxableCents: number | null;
  taxRateBps: number | null;
  taxCents: number | null;
  customerChargeCents: number | null;
  invoiceCharges?: InvoiceCharge[];
  missingTaxChoice?: boolean;
  missingTaxRate?: boolean;
};

export function drawTotals(book: DrawBook, drawId: string): DrawTotals {
  const draw = findDraw(book, drawId);
  if (draw.issue) {
    const { snapshot } = draw.issue;
    const { totals } = snapshot;
    const charges: DrawCharge[] = snapshot.schema === 'draw-packet/v2' ? snapshot.charges : [
      { kind: 'fixed-price', amountCents: totals.fixedPriceCurrentCents },
      { kind: 'contingency', amountCents: totals.contingencyCurrentCents },
    ];
    return {
      fixedPriceCents: totals.fixedPriceCurrentCents, contingencyCents: totals.contingencyCurrentCents,
      charges: charges.filter((charge) => charge.amountCents > 0), subtotalCents: totals.subtotalCents,
      grossCents: totals.customerChargeCents,
      ...(snapshot.invoiceCharges ? { invoiceCharges: snapshot.invoiceCharges } : {}),
      taxableCents: totals.taxableCents ?? null, taxRateBps: snapshot.taxRateBps,
      taxCents: totals.taxCents, customerChargeCents: totals.customerChargeCents,
    };
  }
  const choices = drawLineTaxChoices(book, draw);
  const lines = new Map(book.lines.map((line) => [line.lineId, line]));
  const billed: BilledRow[] = [
    ...draw.entries.filter((entry) => entry.currentCents > 0).map(({ lineId, currentCents }) => {
      const line = lines.get(lineId);
      return {
        kind: line?.changeOrderId ? 'change-orders' as const : line?.pricing === 'cost_plus' ? 'cost-plus' as const : 'fixed-price' as const,
        grossCents: currentCents, taxable: choices.get(lineId) ?? null,
        ...(line?.group ? { taxableGrossCents: groupedTaxablePart(line, priorBilledCents(book, lineId), currentCents) } : {}),
      };
    }),
    ...draw.contingencyRows.map((row) => ({ kind: 'contingency' as const, grossCents: row.amountCents, taxable: row.taxable ?? null })),
  ];
  const grossByKind: Record<DrawCharge['kind'], number> = { 'fixed-price': 0, 'cost-plus': 0, 'change-orders': 0, contingency: 0 };
  for (const row of billed) {
    grossByKind[row.kind] = checkedAdd(grossByKind[row.kind], row.grossCents);
  }
  const chargeKinds = Object.keys(grossByKind) as DrawCharge['kind'][];
  const charges = chargeKinds.filter((kind) => grossByKind[kind] > 0).map((kind) => ({ kind, amountCents: grossByKind[kind] }));
  const grossCents = checkedSum(charges.map((charge) => charge.amountCents));
  const rate = acceptedDrawTaxRate(book);
  const invoice = splitDrawBilling(billed, rate);
  return {
    fixedPriceCents: grossByKind['fixed-price'],
    contingencyCents: grossByKind.contingency,
    charges,
    grossCents,
    subtotalCents: invoice.totals?.subtotalCents ?? null,
    taxableCents: invoice.totals?.taxableCents ?? null,
    taxRateBps: rate,
    taxCents: invoice.totals?.taxCents ?? null,
    customerChargeCents: grossCents,
    ...(invoice.totals ? { invoiceCharges: chargeKinds.flatMap((kind) => invoice.totals!.lines.filter((line) => line.kind === kind)) } : {}),
    missingTaxChoice: invoice.missingChoice,
    missingTaxRate: invoice.missingRate,
  };
}

/** An unlock leaves the latest acceptance in force for billing. Older books may have no recorded revision. */
export function recordedContractAcceptance(book: DrawBook): ContractAcceptance {
  const accepted = book.estimateHistory?.slice().reverse().find((event) => event.kind === 'accepted');
  const acceptedRevision = accepted?.estimateRevision ?? null;
  return {
    acceptedRevision,
    packetDigest: book.acceptedPackets?.slice().reverse().find((entry) => entry.estimateRevision === acceptedRevision)?.packet.digest ?? null,
    locked: book.estimateHistory?.at(-1)?.kind === 'accepted',
  };
}

/** Everything that stops a draft from being issued right now. Empty means it can be issued. */
export function issueBlockers(book: DrawBook, drawId: string): string[] {
  const draw = findDraw(book, drawId);
  if (draw.status === 'issued') return ['draw_already_issued'];
  const blockers: string[] = [];
  if (isBillingHeld(book)) blockers.push('carried_billing_held');
  if (!book.amountsIncludeTax) blockers.push('estimate_tax_inclusive_required');
  if (!contractOpensBilling(book, recordedContractAcceptance(book))) blockers.push('contract_not_signed');
  const totals = drawTotals(book, drawId);
  if (totals.missingTaxRate) blockers.push('tax_rate_missing');
  if (totals.missingTaxChoice) blockers.push('billed_taxable_missing');
  if (totals.grossCents === 0) blockers.push('draw_empty');
  const billedEntries = draw.entries.filter((entry) => entry.currentCents > 0);
  if (billedEntries.some((entry) => percentCompleteIsStale(book, drawId, entry.lineId))) blockers.push('percent_complete_stale');
  for (const entry of billedEntries) {
    const refusal = lineAmountRefusal(book, draw, entry.lineId, entry.currentCents);
    if (refusal && !blockers.includes(refusal.code)) blockers.push(refusal.code);
  }
  if (draw.final && otherDraftIds(book, drawId).length > 0) blockers.push('final_other_drafts_open');
  if (reopenedDraftAhead(book, draw)) blockers.push('reopened_draw_open');
  const ledger = contingencyLedger(book);
  if (contingencyCents(book, draw) > 0) {
    if (ledger.allocatedCents == null) blockers.push('contingency_not_funded');
    else if (ledger.remainingCents != null && ledger.remainingCents < 0) blockers.push('contingency_overdraw');
  }
  return blockers;
}

export function otherDraftIds(book: DrawBook, drawId: string): string[] {
  return book.draws.filter((draw) => draw.status === 'draft' && draw.drawId !== drawId).map((draw) => draw.drawId);
}

/** The Draw number a reopened draft held before it was reopened, or null for a draft never issued. */
function reopenedNumber(draw: Draw): number | null {
  const prior = draw.priorIssues ?? [];
  return draw.status === 'draft' && prior.length > 0 ? (prior[prior.length - 1]?.drawNumber ?? null) : null;
}

/**
 * True when another reopened draft must be issued (or deleted) before this draft. While a reopened Draw is a draft,
 * no other Draw can be issued, so the count-based Draw number gives the reopened Draw its old number back. When two
 * Draws were reopened in turn, the one with the lower old number goes first.
 */
function reopenedDraftAhead(book: DrawBook, draw: Draw): boolean {
  const own = reopenedNumber(draw) ?? Number.POSITIVE_INFINITY;
  return book.draws.some((other) => other.drawId !== draw.drawId && (reopenedNumber(other) ?? Number.POSITIVE_INFINITY) < own);
}

/** The issued Draw with the highest Draw number, or null when nothing is issued. */
export function latestIssuedDraw(book: DrawBook): Draw | null {
  const issued = issuedDraws(book);
  return issued[issued.length - 1] ?? null;
}

/**
 * Return an issued Draw to draft so it can be fixed and issued again. Its amounts and known tax choices
 * return to the draft; its issue reference moves to `priorIssues`; its Contingency rows go back to being held by
 * drafts because the ledger reads status. Only the latest issued Draw can be reopened. That its invoice is void is
 * checked by the server, which reads Billing.
 */
export function reopenDraw(book: DrawBook, drawId: string): DrawBook {
  const draw = findDraw(book, drawId);
  if (draw.status !== 'issued' || !draw.issue) throw new DrawsError('draw_not_issued', { drawId });
  const latest = latestIssuedDraw(book);
  if (latest && latest.drawId !== drawId) {
    throw new DrawsError('later_draw_issued', { drawId, laterDrawId: latest.drawId, laterDrawNumber: latest.issue?.drawNumber });
  }
  const next = cloneBook(book);
  const target = findDraw(next, drawId);
  const issue = draw.issue;
  const credits = issuedTaxCredits(book, draw);
  target.priorIssues = [
    ...(draw.priorIssues ?? []),
    { invoiceId: issue.invoiceId ?? null, drawNumber: issue.drawNumber, issueDate: issue.snapshot.issueDate, requestId: issue.requestId },
  ];
  target.status = 'draft';
  target.issue = null;
  const lineIds = new Set([
    ...book.lines.map((line) => line.lineId),
    ...(book.changeOrders ?? []).filter((order) => order.status === 'draft').map((order) => order.changeOrderId),
  ]);
  target.entries = target.entries.filter((entry) => entry.currentCents > 0 || lineIds.has(entry.lineId))
    .map(({ taxable: _oldTaxable, ...entry }) => ({
      ...entry, currentCents: checkedAdd(entry.currentCents, credits?.lines.get(entry.lineId) ?? 0),
    }));
  if (credits) target.contingencyRows = target.contingencyRows.map((row) => ({
    ...row, amountCents: checkedAdd(row.amountCents, credits.contingency.get(row.rowId) ?? 0),
  }));
  return next;
}

/* ----------------------------------------------------------------- mutations */
/* Every mutation returns a new book and never edits its input. */

function cloneBook(book: DrawBook): DrawBook {
  return structuredClone(book);
}

function requireText(value: unknown, code: string, max = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) throw new DrawsError(code);
  return value.trim();
}

/** Check an ID against the one Draws ID rule (after trimming) and return the trimmed ID. */
export function requireId(value: unknown, code = 'invalid_id'): string {
  const text = typeof value === 'string' ? value.trim() : value;
  if (!isDrawsId(text)) throw new DrawsError(code, typeof value === 'string' ? { id: value } : {});
  return text;
}

function requireCents(value: unknown): number {
  if (!isWholeCents(value)) throw new DrawsError('money_not_whole_cents');
  return value;
}

export function createDraft(book: DrawBook, rawDrawId: string): DrawBook {
  const drawId = requireId(rawDrawId);
  const issuedFinal = book.draws.find((draw) => draw.status === 'issued' && draw.issue?.snapshot.final);
  if (issuedFinal) throw new DrawsError('final_draw_issued', { drawId: issuedFinal.drawId, drawNumber: issuedFinal.issue?.drawNumber });
  if (book.draws.some((draw) => draw.drawId === drawId)) throw new DrawsError('draw_exists', { drawId });
  const next = cloneBook(book);
  next.draws.push({
    drawId,
    status: 'draft',
    entries: book.lines.map((line) => ({ lineId: line.lineId, currentCents: 0, percentCompleteBps: null })),
    contingencyRows: [],
    issue: null,
  });
  return next;
}

export function markDrawFinal(book: DrawBook, drawId: string, final: boolean): DrawBook {
  findDraft(book, drawId);
  if (final) {
    const other = book.draws.find((draw) => draw.status === 'draft' && draw.drawId !== drawId && draw.final);
    if (other) throw new DrawsError('final_draw_exists', { drawId: other.drawId });
  }
  const next = cloneBook(book);
  findDraw(next, drawId).final = final;
  return next;
}

function lineAmountRefusal(book: DrawBook, draw: Draw, lineId: string, currentCents: number): DrawsError | null {
  if (currentCents === 0) return null;
  const line = findLine(book, lineId);
  const availability = lineAvailability(book, line, draw.drawId);
  const prior = availability.issuedCents;
  const taxable = line.pricing === 'cost_plus' ? drawLineTaxChoices(book, draw).get(lineId) ?? null : null;
  const ceiling = availability.allocatedCents;
  const terms = line.pricing === 'cost_plus' ? {
    recordedCostCents: recordedCostCents(book, lineId),
    markupBps: line.markupBps,
    ceilingCents: ceiling,
  } : {};
  if (ceiling === null) return missingCostPlusTerms(book, line, taxable);
  if (availability.customerUsedCents > 0 && currentCents > (availability.remainingCents ?? 0)) {
    return new DrawsError('line_customer_draw_limit', {
      lineId, attemptedCents: currentCents, maxCurrentCents: Math.max(0, availability.remainingCents ?? 0),
      customerUsedCents: availability.customerUsedCents, reservedDraftCents: availability.reservedDraftCents,
    });
  }
  if (currentCents > ceiling - prior) {
    return new DrawsError('line_ceiling_exceeded', {
      lineId,
      approvedCents: line.approvedCents,
      priorBilledCents: prior,
      attemptedCents: currentCents,
      maxCurrentCents: Math.max(0, ceiling - prior),
      ...terms,
    });
  }
  return null;
}

function missingCostPlusTerms(book: DrawBook, line: DrawLine, taxable: boolean | null): DrawsError {
  const recorded = recordedCostCents(book, line.lineId);
  const code = recorded == null ? 'cost_plus_cost_missing' : line.markupBps == null ? 'cost_plus_markup_missing'
    : acceptedDrawTaxRate(book) == null && taxable === true ? 'tax_rate_missing' : 'billed_taxable_missing';
  return new DrawsError(code, { lineId: line.lineId, recordedCostCents: recorded, markupBps: line.markupBps, ceilingCents: null });
}

/**
 * A finished line is closed to billing until it is reopened. A draft amount already on the line when it was
 * finished stands. Legacy finished lines still allow lowering or clearing an amount.
 */
function assertLineOpenFor(book: DrawBook, draw: Draw, lineId: string, currentCents: number) {
  const line = findLine(book, lineId);
  if (!line.done) return;
  const standing = entryCents(draw, lineId);
  if (activeLineRelease(book, lineId) && currentCents !== standing) {
    throw new DrawsError('line_billing_locked', { lineId, standingCents: standing, attemptedCents: currentCents });
  }
  if (currentCents > standing) throw new DrawsError('line_finished', { lineId, standingCents: standing, attemptedCents: currentCents });
}

/**
 * True when `drawId` is the exact carried working draft named on a held Draw book.
 * Missing, null, or blank `carriedDraftId` means no draft is named as carried.
 */
export function isHeldCarriedDraft(book: DrawBook, drawId: string): boolean {
  if (!isBillingHeld(book)) return false;
  const carriedDraftId = book.transfer?.carriedDraftId;
  if (typeof carriedDraftId !== 'string' || carriedDraftId.trim() === '' || carriedDraftId !== drawId) return false;
  const draw = book.draws.find((item) => item.drawId === drawId);
  return draw?.status === 'draft';
}

/**
 * True when a line's saved amount on a held carried draft cannot be restored by ordinary editing:
 * the line has a positive saved amount and either is closed or exceeds its current billing limit.
 */
export function isHeldCarriedLineAmountLocked(book: DrawBook, drawId: string, lineId: string): boolean {
  if (!isHeldCarriedDraft(book, drawId)) return false;
  const draw = book.draws.find((item) => item.drawId === drawId);
  const line = book.lines.find((item) => item.lineId === lineId);
  if (!draw || !line) return false;
  const standing = entryCents(draw, lineId);
  if (standing <= 0) return false;
  return line.done || lineAmountRefusal(book, draw, lineId, standing) !== null;
}

/**
 * True when a Contingency row on a held carried draft cannot be restored by ordinary editing:
 * Contingency is unfunded or overdrawn, or the row's tax choice is unstated.
 */
export function isHeldCarriedContingencyRowLocked(book: DrawBook, drawId: string, rowId: string): boolean {
  if (!isHeldCarriedDraft(book, drawId)) return false;
  const draw = book.draws.find((item) => item.drawId === drawId);
  const row = draw?.contingencyRows.find((item) => item.rowId === rowId);
  if (!row) return false;
  if (row.taxable === undefined) return true;
  const ledger = contingencyLedger(book);
  return ledger.allocatedCents == null || ledger.remainingCents == null || ledger.remainingCents < 0;
}

function putEntry(book: DrawBook, drawId: string, lineId: string, currentCents: number, percentCompleteBps: number | null): DrawBook {
  const draft = findDraft(book, drawId);
  findLine(book, lineId);
  if (isHeldCarriedLineAmountLocked(book, drawId, lineId)) throw new DrawsError('carried_billing_held', { drawId, lineId });
  assertLineOpenFor(book, draft, lineId, currentCents);
  if (activeLineRelease(book, lineId)) return cloneBook(book);
  const refusal = lineAmountRefusal(book, draft, lineId, currentCents);
  if (refusal) throw refusal;
  const next = cloneBook(book);
  const draw = findDraw(next, drawId);
  const entry = draw.entries.find((item) => item.lineId === lineId);
  if (entry) {
    entry.currentCents = currentCents;
    entry.percentCompleteBps = percentCompleteBps;
  } else {
    draw.entries.push({ lineId, currentCents, percentCompleteBps });
  }
  return next;
}

/** Set the amount billed on a line in this draft. `0` leaves the line unbilled on this Draw. */
export function setLineAmount(book: DrawBook, drawId: string, lineId: string, currentCents: number): DrawBook {
  return putEntry(book, drawId, lineId, requireCents(currentCents), null);
}

/** Apply what the helper suggests on this draft, using the book being saved. */
export function applySuggestion(book: DrawBook, drawId: string, lineId: string): DrawBook {
  findDraft(book, drawId);
  findLine(book, lineId);
  if (isHeldCarriedLineAmountLocked(book, drawId, lineId)) throw new DrawsError('carried_billing_held', { drawId, lineId });
  const row = drawHelperRow(book, drawId, lineId);
  if (row.done) throw new DrawsError('line_finished', { lineId });
  if (row.suggestedBillCents === null) throw new DrawsError('suggestion_missing', { lineId });
  return setLineAmount(book, drawId, lineId, row.suggestedBillCents);
}

/** Bill a fixed-price line by percent complete: approved × percent − prior billing. */
export function applyPercentComplete(book: DrawBook, drawId: string, lineId: string, percentCompleteBps: number): DrawBook {
  const line = findLine(book, lineId);
  if (line.pricing === 'cost_plus') throw new DrawsError('percent_not_for_cost_plus', { lineId });
  const cents = percentCompleteSuggestionCents(line.approvedCents, percentCompleteBps, priorBilledCents(book, lineId));
  return putEntry(book, drawId, lineId, cents, percentCompleteBps);
}

/** Replace this draft's amount with the ceiling less earlier billing. Fixed-price uses the percent path. */
export function billRemainder(book: DrawBook, drawId: string, lineId: string): DrawBook {
  const draft = findDraft(book, drawId);
  const line = findLine(book, lineId);
  if (isHeldCarriedLineAmountLocked(book, drawId, lineId)) throw new DrawsError('carried_billing_held', { drawId, lineId });
  if (line.done) throw new DrawsError('line_finished', { lineId });
  const availability = lineAvailability(book, line, drawId);
  if (availability.customerUsedCents > 0) return setLineAmount(book, drawId, lineId, Math.max(0, availability.remainingCents ?? 0));
  if (line.pricing !== 'cost_plus') return applyPercentComplete(book, drawId, lineId, 10000);
  const taxable = drawLineTaxChoices(book, draft).get(lineId) ?? null;
  const ceiling = lineCeilingCents(book, line);
  if (ceiling === null) throw missingCostPlusTerms(book, line, taxable);
  return setLineAmount(book, drawId, lineId, Math.max(0, ceiling - priorBilledCents(book, lineId)));
}

/** A pending change order may carry a note before approval gives it a billable line with the same ID. */
export function setLineNote(book: DrawBook, drawId: string, lineId: string, note: string): DrawBook {
  findDraft(book, drawId);
  const pendingOrder = book.changeOrders?.some((order) => order.status === 'draft' && order.changeOrderId === lineId);
  if (!pendingOrder) findLine(book, lineId);
  if (typeof note !== 'string' || note.length > maxLineNoteLength) {
    throw new DrawsError('invalid_input', { field: 'note' });
  }
  const next = cloneBook(book);
  const entries = findDraw(next, drawId).entries;
  const entry = entries.find((item) => item.lineId === lineId);
  if (note && entry) entry.note = note;
  else if (note) entries.push({ lineId, currentCents: 0, percentCompleteBps: null, note });
  else if (entry) delete entry.note;
  return next;
}

/**
 * Set Done on a line outside the transfer rule, or reopen a legacy finished line with no recorded release.
 */
export function isCarriedClosedLine(book: DrawBook, lineId: string): boolean {
  return Boolean(book.transfer?.closedLines?.some((entry) => entry.lineId === lineId));
}

export function markLineDone(book: DrawBook, lineId: string, done: boolean): DrawBook {
  const line = findLine(book, lineId);
  if (isBillingHeld(book) && (usesLineFinishTransfer(book, line) || isCarriedClosedLine(book, lineId))) {
    throw new DrawsError('carried_billing_held');
  }
  if (done && usesLineFinishTransfer(book, line)) {
    throw new DrawsError('line_finish_quote_required', { lineId });
  }
  if (!done && activeLineRelease(book, lineId)) {
    throw new DrawsError('line_finish_confirmation_required', { lineId });
  }
  const next = cloneBook(book);
  findLine(next, lineId).done = done;
  return next;
}

export function usesLineFinishTransfer(book: DrawBook, line: DrawLine): boolean {
  return book.pricing !== 'cost_plus' && line.pricing !== 'cost_plus' && !line.changeOrderId;
}

export function activeLineRelease(book: DrawBook, lineId: string) {
  const movements = book.lineFinishMovements ?? [];
  for (let i = movements.length - 1; i >= 0; i--) {
    const movement = movements[i]!;
    if (movement.lineId === lineId) return movement.kind === 'release' ? movement : undefined;
  }
  return undefined;
}

/** Preview and save use the same saved Draw and ledger. */
export function lineFinishTransferCents(book: DrawBook, drawId: string, lineId: string, finish: boolean): number {
  if (isBillingHeld(book)) throw new DrawsError('carried_billing_held');
  findDraft(book, drawId);
  const line = findLine(book, lineId);
  if (!usesLineFinishTransfer(book, line)) throw new DrawsError('line_finish_ineligible', { lineId });
  if (line.done === finish) throw new DrawsError('line_finish_state_changed', { lineId });
  if (!finish) return activeLineRelease(book, lineId)?.cents ?? 0;
  if (!book.amountsIncludeTax) throw new DrawsError('line_finish_estimate_required', { lineId });
  const { customerUsedCents, remainingCents: cents, issuedCents, reservedDraftCents } = lineAvailability(book, line);
  if (customerUsedCents > 0) throw new DrawsError('line_finish_customer_draw_active', { lineId, customerUsedCents });
  if (cents === null || !isWholeCents(cents)) throw new DrawsError('line_finish_ineligible', { lineId, billedCents: issuedCents, reservedCents: reservedDraftCents });
  return cents;
}

export function transferLineFinish(
  book: DrawBook,
  confirmation: { drawId: string; lineId: string; confirmedCents: number; confirmedRevision: number },
  finish: boolean,
  context: { actor: Actor; now: string; requestId: string; baseRevision?: number; lineTransferOwner?: boolean },
): DrawBook {
  const { drawId, lineId, confirmedCents, confirmedRevision } = confirmation;
  if (context.lineTransferOwner !== true) throw new DrawsError('line_finish_owner_required');
  if (isBillingHeld(book)) throw new DrawsError('carried_billing_held');
  if (confirmedRevision !== context.baseRevision) throw new DrawsError('line_finish_confirmation_stale', { confirmedRevision });
  const cents = lineFinishTransferCents(book, drawId, lineId, finish);
  if (cents !== confirmedCents) throw new DrawsError('line_finish_amount_changed', { lineId, confirmedCents, savedCents: cents });
  const release = activeLineRelease(book, lineId);
  if (release && release.cents > 0) {
    const available = contingencyLedger(book).remainingCents ?? 0;
    if (available < cents) throw new DrawsError('contingency_return_shortfall', { lineId, shortfallCents: cents - available });
  }
  const next = cloneBook(book);
  findLine(next, lineId).done = finish;
  if (finish || release) {
    const facts = { lineId, drawId, cents, actor: context.actor, at: context.now, requestId: context.requestId };
    const movement: LineFinishMovement = release
      ? { ...facts, kind: 'return', releaseRequestId: release.requestId }
      : { ...facts, kind: 'release' };
    (next.lineFinishMovements ??= []).push(movement);
  }
  if (finish && cents > 0) next.contingency.fundedCents ??= 0;
  return next;
}

/**
 * Refuse a cost Draws could not turn into a target: `cost × (100% + markup)` must stay a safe integer.
 * Checked when the value is written, so a typo can never be saved and then break every read.
 */
export function assertCostInRange(costCents: number | null, rate: LineRate) {
  if (costCents == null) return;
  lineTargetBeforeTaxCents(costCents, exactLineMarkup(rate) === undefined ? { markupBps: rate.markupBps ?? 0 } : rate);
}

export function setManualCost(book: DrawBook, lineId: string, manualCostCents: number | null): DrawBook {
  if (manualCostCents !== null) requireCents(manualCostCents);
  const line = findLine(book, lineId);
  assertCostInRange(manualCostCents, line);
  const next = cloneBook(book);
  const target = findLine(next, lineId);
  if (target.manualCostCents === manualCostCents) return next;
  if (target.pricing !== 'cost_plus' || manualCostCents === null) {
    target.manualCostCents = manualCostCents;
    delete target.manualCostEntries;
    delete target.manualCostPrice;
    return next;
  }

  const entries = pricedManualCosts(next, target);
  const change = manualCostCents - (target.manualCostCents ?? 0);
  if (change > 0) entries.push({ costCents: change, price: costPlusPrice(next, target, change) });
  let reduction = -change;
  while (reduction > 0 && entries.length) {
    const { costCents, price } = entries.pop()!;
    if (reduction < costCents) {
      const corrected = costCents - reduction;
      entries.push({ costCents: corrected, price: price && {
        ...price,
        grossCents: priceCostPlusGrossCents(corrected, price.markupBps, price.taxable ? price.taxRateBps! : 0),
      } });
      break;
    }
    reduction -= costCents;
  }
  // A typed zero remains a known total after every positive hand entry has been removed.
  target.manualCostCents = checkedSum(entries.map(({ costCents }) => costCents));
  target.manualCostEntries = entries;
  delete target.manualCostPrice;
  return next;
}

export function setCostOverride(book: DrawBook, lineId: string, overrideCostCents: number | null): DrawBook {
  if (overrideCostCents !== null) requireCents(overrideCostCents);
  const line = findLine(book, lineId);
  assertCostInRange(overrideCostCents, line);
  const next = cloneBook(book);
  findLine(next, lineId).overrideCostCents = overrideCostCents;
  return next;
}

export function setMarkup(book: DrawBook, lineId: string, markupBps: number | null): DrawBook {
  if (markupBps !== null && !isBps(markupBps)) throw new DrawsError('markup_not_whole_bps');
  const line = findLine(book, lineId);
  if (line.pricing === 'cost_plus') throw new DrawsError('cost_plus_markup_fixed', { lineId });
  assertCostInRange(line.overrideCostCents, { markupBps });
  assertCostInRange(line.manualCostCents, { markupBps });
  const next = cloneBook(book);
  const target = findLine(next, lineId);
  target.markupBps = markupBps;
  // A markup entered on Draws replaces an exact accepted rate; it is the line's only rate from then on.
  delete target.markupMicroPercent;
  return next;
}

/** Rename a line for future Draws. Issued packets keep the label they were issued with. */
export function renameLine(book: DrawBook, lineId: string, label: string): DrawBook {
  const text = requireText(label, 'label_required');
  if (findLine(book, lineId).changeOrderId) throw new DrawsError('change_order_row_fixed', { lineId });
  const next = cloneBook(book);
  findLine(next, lineId).label = text;
  return next;
}

export function fundContingency(book: DrawBook, fundedCents: number | null): DrawBook {
  if (isBillingHeld(book)) throw new DrawsError('carried_billing_held');
  if (fundedCents !== null) requireCents(fundedCents);
  const ledger = contingencyLedger(book);
  const used = checkedAdd(ledger.issuedCents, ledger.reservedDraftCents, ledger.customerUsedCents);
  if (used > checkedAdd(fundedCents ?? 0, ledger.releasedCents)) {
    throw new DrawsError('contingency_funding_below_use', { usedCents: used });
  }
  const next = cloneBook(book);
  next.contingency.fundedCents = fundedCents;
  return next;
}

/** Record an overage or new cost as a described Contingency row. The attributed line is never changed. */
export function addContingencyRow(book: DrawBook, drawId: string, row: ContingencyRow): DrawBook {
  findDraft(book, drawId);
  if (!row || typeof row !== 'object') throw new DrawsError('command_field_invalid', { field: 'row' });
  if (typeof row.taxable !== 'boolean') throw new DrawsError('taxable_required', { field: 'row.taxable' });
  const rowId = requireId(row.rowId);
  const description = requireText(row.description, 'description_required', 300);
  const amount = requireCents(row.amountCents);
  if (amount === 0) throw new DrawsError('contingency_amount_zero');
  if (row.attributedLineId != null && !attributedDrawLine(book, row.attributedLineId)) {
    throw new DrawsError('unknown_line', { lineId: row.attributedLineId });
  }
  if (row.costCode != null && (typeof row.costCode !== 'string' || row.costCode.length > maxCostCodeLength)) throw new DrawsError('cost_code_invalid');
  if (book.draws.some((draw) => draw.contingencyRows.some((item) => item.rowId === rowId))) {
    throw new DrawsError('contingency_row_exists', { rowId });
  }
  const ledger = contingencyLedger(book);
  if (ledger.allocatedCents == null) throw new DrawsError('contingency_not_funded');
  const remaining = ledger.remainingCents ?? 0;
  if (amount > remaining) {
    throw new DrawsError('contingency_overdraw', {
      fundedCents: ledger.allocatedCents,
      issuedCents: ledger.issuedCents,
      reservedDraftCents: ledger.reservedDraftCents,
      customerUsedCents: ledger.customerUsedCents,
      remainingCents: remaining,
      attemptedCents: amount,
    });
  }
  const next = cloneBook(book);
  findDraw(next, drawId).contingencyRows.push({
    rowId,
    taxable: row.taxable,
    description,
    amountCents: amount,
    attributedLineId: row.attributedLineId ?? null,
    costCode: row.costCode?.trim() ? row.costCode.trim() : null,
  });
  return next;
}

export function chooseContingencyTax(book: DrawBook, drawId: string, rowId: string, taxable: boolean): DrawBook {
  const next = cloneBook(book);
  const row = findDraft(next, drawId).contingencyRows.find((item) => item.rowId === rowId);
  if (!row) throw new DrawsError('unknown_contingency_row', { rowId });
  if (row.taxable !== undefined) throw new DrawsError('taxable_already_chosen', { rowId });
  if (typeof taxable !== 'boolean') throw new DrawsError('taxable_required', { field: 'taxable' });
  row.taxable = taxable;
  return next;
}

export function removeContingencyRow(book: DrawBook, drawId: string, rowId: string): DrawBook {
  const draw = findDraft(book, drawId);
  if (!draw.contingencyRows.some((row) => row.rowId === rowId)) throw new DrawsError('unknown_contingency_row', { rowId });
  if (isHeldCarriedContingencyRowLocked(book, drawId, rowId)) throw new DrawsError('carried_billing_held', { drawId, rowId });
  const next = cloneBook(book);
  const target = findDraw(next, drawId);
  target.contingencyRows = target.contingencyRows.filter((row) => row.rowId !== rowId);
  return next;
}

export function removeDraft(book: DrawBook, drawId: string): DrawBook {
  const draft = findDraft(book, drawId);
  if (isHeldCarriedDraft(book, drawId)) throw new DrawsError('carried_billing_held', { drawId });
  const locked = draft.entries.find(({ lineId, currentCents }) => currentCents > 0 && activeLineRelease(book, lineId));
  if (locked) throw new DrawsError('line_finish_draft_in_use', { drawId, lineId: locked.lineId });
  // A reopened Draw keeps its number only while every lower-numbered Draw stays counted. Deleting a reopened draft
  // while a reopened draft with a higher old number is still open would hand that one this lower number on reissue.
  const own = reopenedNumber(draft);
  if (own != null) {
    const later = book.draws.find((other) => other.drawId !== drawId && (reopenedNumber(other) ?? 0) > own);
    if (later) throw new DrawsError('reopened_draw_later_open', { drawId, drawNumber: own, laterDrawId: later.drawId, laterDrawNumber: reopenedNumber(later) });
  }
  const next = cloneBook(book);
  next.draws = next.draws.filter((draw) => draw.drawId !== drawId);
  return next;
}

/* ------------------------------------------------------------ range check */

/**
 * Compute every figure Draws shows for this book: each line's recorded cost and targets, every
 * Draw's Helper rows and totals, the Contingency ledger and the contract total. Throws
 * `amount_out_of_range` when any of them could not be held exactly, so a write that would make the
 * book unreadable is refused before it is saved.
 */
export function assertBookComputable(book: DrawBook): void {
  for (const line of book.lines) {
    const recorded = recordedCostCents(book, line.lineId);
    assertCostInRange(recorded, line);
    assertCostInRange(line.overrideCostCents, line);
    if (line.pricing === 'cost_plus') lineCeilingCents(book, line);
  }
  contingencyLedger(book);
  checkedAdd(checkedSum(book.lines.map((line) => line.approvedCents)), book.contingency.fundedCents ?? 0);
  checkedSum(book.bills.map((bill) => bill.amountCents));
  for (const draw of book.draws) {
    drawTotals(book, draw.drawId);
    drawHelperRows(book, draw.drawId);
  }
}

/* ------------------------------------------------------------------ new book */

/**
 * Check a new Draw book from an accepted estimate before it is stored: whole-cent approved amounts,
 * known categories, unique stable ids, and no Draws or bills carried in from elsewhere.
 */
export function parseNewBook(value: unknown): DrawBook {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DrawsError('book_invalid');
  const input = value as Partial<DrawBook>;
  if (input.amountsIncludeTax !== undefined && input.amountsIncludeTax !== true) throw new DrawsError('book_field_invalid', { field: 'amountsIncludeTax' });
  if (input.taxRateBps != null && !isBps(input.taxRateBps, 10000)) throw new DrawsError('book_field_invalid', { field: 'taxRateBps' });
  const pricing = readPricing(input.pricing);
  const jobId = requireId(input.jobId, 'book_field_invalid');
  const customerLabel = requireText(input.customerLabel, 'book_field_invalid');
  const jobLabel = requireText(input.jobLabel, 'book_field_invalid');
  if (!Array.isArray(input.categories) || !Array.isArray(input.lines) || input.lines.length === 0) throw new DrawsError('book_field_invalid', { field: 'lines' });
  const categoryIds = new Set<string>();
  const categories = input.categories.map((category) => {
    const categoryId = requireId(category?.categoryId, 'book_field_invalid');
    if (categoryIds.has(categoryId)) throw new DrawsError('book_duplicate_id', { id: categoryId });
    categoryIds.add(categoryId);
    return { categoryId, name: requireText(category?.name, 'book_field_invalid') };
  });
  const lineIds = new Set<string>();
  const lines: DrawLine[] = input.lines.map((line) => {
    const lineId = requireId(line?.lineId, 'book_field_invalid');
    if (lineIds.has(lineId)) throw new DrawsError('book_duplicate_id', { id: lineId });
    lineIds.add(lineId);
    const categoryId = typeof line.categoryId === 'string' ? line.categoryId.trim() : line.categoryId;
    if (typeof categoryId !== 'string' || !categoryIds.has(categoryId)) throw new DrawsError('book_unknown_category', { lineId });
    if (line.markupBps != null && !isBps(line.markupBps)) throw new DrawsError('markup_not_whole_bps', { lineId });
    const exact = line.markupMicroPercent;
    if (exact !== undefined) {
      // The estimate's own rule: a whole number of millionths of a percent that is not a whole number of basis points,
      // as the line's only rate, on Fixed-Price terms.
      try {
        checkMarkupMicroPercent(exact);
      } catch {
        throw new DrawsError('book_field_invalid', { field: 'markupMicroPercent', lineId });
      }
      if (line.markupBps != null || readPricing(line.pricing ?? pricing) !== 'fixed_price') {
        throw new DrawsError('book_field_invalid', { field: 'markupMicroPercent', lineId });
      }
    }
    if (line.taxable !== undefined && typeof line.taxable !== 'boolean') throw new DrawsError('book_field_invalid', { field: 'taxable', lineId });
    for (const cents of [line.manualCostCents, line.overrideCostCents]) {
      if (cents != null && !isWholeCents(cents)) throw new DrawsError('money_not_whole_cents', { lineId });
    }
    return {
      lineId,
      ...(line.taxable === undefined ? {} : { taxable: line.taxable }),
      pricing: readPricing(line.pricing ?? pricing),
      categoryId,
      label: requireText(line.label, 'book_field_invalid'),
      approvedCents: requireCents(line.approvedCents),
      markupBps: line.markupBps ?? null,
      ...(exact === undefined ? {} : { markupMicroPercent: exact }),
      manualCostCents: line.manualCostCents ?? null,
      overrideCostCents: line.overrideCostCents ?? null,
      done: line.done === true,
      costCode: typeof line.costCode === 'string' && line.costCode.trim() ? line.costCode.trim() : null,
    };
  });
  const funded = input.contingency?.fundedCents ?? null;
  if (funded !== null) requireCents(funded);
  if ((input.draws?.length ?? 0) > 0 || (input.bills?.length ?? 0) > 0) throw new DrawsError('book_not_new');
  const book: DrawBook = {
    jobId,
    ...(input.amountsIncludeTax ? { amountsIncludeTax: true } : {}),
    ...(input.taxRateBps === undefined ? {} : { taxRateBps: input.taxRateBps }),
    pricing,
    customerLabel,
    jobLabel,
    categories,
    lines,
    contingency: { label: typeof input.contingency?.label === 'string' && input.contingency.label.trim() ? input.contingency.label.trim() : 'Contingency', fundedCents: funded },
    draws: [],
    bills: [],
  };
  assertBookComputable(book);
  return book;
}

function readPricing(value: unknown): DrawPricing {
  if (value === undefined) return 'fixed_price';
  if (value === 'fixed_price' || value === 'cost_plus') return value;
  throw new DrawsError('book_field_invalid', { field: 'pricing' });
}
