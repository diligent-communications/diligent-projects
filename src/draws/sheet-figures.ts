import { contingencyCents, contingencyLedger, customerDrawUsage, drawTotals, issuedDraws, issuedTaxCredits, lineCeilingCents, lineContractCents, priorBilledCents, recordedCostCents, type DrawHelperRow } from './engine.ts';
import { legacyTaxCredits } from './line-tax.ts';
import { checkedSum, type Draw, type DrawBook } from './model.ts';

/** The contract and billed amounts cover the same work as the Schedule of Values. */
export function drawJobSummary(book: DrawBook) {
  const lineAmounts = book.lines.map((line) => line.pricing === 'cost_plus'
    ? lineContractCents(line, recordedCostCents(book, line.lineId), lineCeilingCents(book, line)) : lineCeilingCents(book, line));
  const contractCents = sumKnown([contingencyLedger(book).allocatedCents ?? 0, ...lineAmounts]);
  const billedCents = checkedSum([
    ...book.lines.map((line) => priorBilledCents(book, line.lineId)),
    ...issuedDraws(book).map((draw) => contingencyCents(book, draw)),
  ]);
  return { contractCents, billedCents, leftCents: contractCents == null ? null : Math.max(0, contractCents - billedCents - customerDrawUsage(book)) };
}

export function lineFinish({ approvedCents, toDateCents }: DrawHelperRow) {
  if (approvedCents == null) return { finalCents: null, differenceCents: null };
  const finalCents = Math.max(approvedCents, toDateCents);
  return { finalCents, differenceCents: finalCents - approvedCents };
}

/** Cost-Plus rows show the signed balance on their current contract basis. */
export function lineLimitCell(line: DrawHelperRow, costPlusJob: boolean): number | null {
  if (line.pricing === 'cost_plus') return line.approvedCents == null ? null : line.approvedCents - line.toDateCents;
  if (line.ceilingCents === null) return null;
  return costPlusJob ? line.ceilingCents : line.unusedAllowanceCents;
}

/** A subtotal is unknown if one of its components is still unpriced. */
export function sumKnown(values: readonly (number | null)[]): number | null {
  return values.every((value): value is number => value !== null) ? checkedSum(values) : null;
}

/** A reopened draft retains its former number and position. Unnumbered drafts stay in book order. */
export function sheetDrawNumber(draw: Draw): number | undefined {
  return draw.issue?.drawNumber ?? draw.priorIssues?.at(-1)?.drawNumber;
}

export function sheetDraws(book: DrawBook): Draw[] {
  return [...book.draws].sort((a, b) =>
    (sheetDrawNumber(a) ?? Number.MAX_SAFE_INTEGER) - (sheetDrawNumber(b) ?? Number.MAX_SAFE_INTEGER));
}

export function sheetContingencyCharges(draws: readonly Draw[]) {
  return draws.flatMap((draw) => {
    const snapshot = draw.issue?.snapshot;
    const credits = snapshot ? legacyTaxCredits(snapshot).contingency : null;
    return (snapshot?.contingency.rows ?? draw.contingencyRows).map((row) => ({
      drawId: draw.drawId,
      row: credits ? { ...row, amountCents: row.amountCents + (credits.get(row.rowId) ?? 0) } : row,
    }));
  });
}

export function wholeJobFigures(book: DrawBook, lines: readonly DrawHelperRow[]) {
  const ledger = contingencyLedger(book);
  const funded = ledger.allocatedCents ?? 0;
  const approvedCents = sumKnown([funded, ...lines.map((line) => line.approvedCents)]);
  const limits = lines.map((line) => lineLimitCell(line, book.pricing === 'cost_plus'));
  const contingencyTotal = checkedSum(book.draws.map((draw) => contingencyCents(book, draw)));
  const finalCents = sumKnown([Math.max(funded, contingencyTotal), ...lines.map((line) => lineFinish(line).finalCents)]);
  const leftCents = sumKnown([funded - contingencyTotal - ledger.customerUsedCents, ...limits]);
  return { approvedCents, finalCents, differenceCents: finalCents == null || approvedCents == null ? null : finalCents - approvedCents, leftCents };
}

export type WholeJobFigures = ReturnType<typeof wholeJobFigures>;

/** Use the frozen copy for every issued amount and subtotal, including packets from before Draw invoices. */
export function drawColumnAmounts(book: DrawBook, draws: readonly Draw[]) {
  return new Map(draws.map((draw) => {
    const snapshot = draw.issue?.snapshot;
    const lines = new Map<string, number>();
    if (snapshot) {
      for (const group of snapshot.groups) for (const line of group.lines) lines.set(line.lineId, line.currentCents);
      if (snapshot.schema === 'draw-packet/v2') {
        for (const line of snapshot.costPlus ?? []) lines.set(line.lineId, line.currentCents);
        for (const order of snapshot.changeOrders) lines.set(order.changeOrderId, order.currentCents);
      }
      for (const [lineId, tax] of issuedTaxCredits(book, draw)?.lines ?? []) {
        lines.set(lineId, (lines.get(lineId) ?? 0) + tax);
      }
    } else {
      for (const entry of draw.entries) lines.set(entry.lineId, entry.currentCents);
    }
    return [draw.drawId, {
      lines,
      subtotalCents: snapshot ? book.amountsIncludeTax || snapshot.amountsIncludeTax || snapshot.totals.subtotalCents === null ? snapshot.totals.customerChargeCents : snapshot.totals.subtotalCents
        : drawTotals(book, draw.drawId).grossCents,
    }] as const;
  }));
}

export type DrawColumnAmounts = ReturnType<typeof drawColumnAmounts>;
