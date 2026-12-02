import { contingencyCents, drawTotals, issuedTaxCredits, priorBilledCents, type DrawHelperRow } from './engine.ts';
import { legacyTaxCredits } from './line-tax.ts';
import { checkedSum, type Draw, type DrawBook } from './model.ts';

/** The header reports the contract and issued line billing outside the Contingency pool. */
export function drawJobSummary(book: DrawBook) {
  const contractCents = checkedSum(book.lines.map((line) => line.approvedCents));
  const billedCents = checkedSum(book.lines.map((line) => priorBilledCents(book, line.lineId)));
  return { contractCents, billedCents, leftCents: Math.max(0, contractCents - billedCents) };
}

export function lineFinish({ approvedCents, toDateCents }: DrawHelperRow) {
  const finalCents = Math.max(approvedCents, toDateCents);
  return { finalCents, differenceCents: finalCents - approvedCents };
}

/** A Cost-Plus job's limit column shows the billable ceiling; other jobs show capacity left. */
export function lineLimitCell(line: DrawHelperRow, costPlusJob: boolean): number | null {
  if (line.ceilingCents === null) return null;
  return costPlusJob ? line.ceilingCents : line.unusedAllowanceCents;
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
  const approvedCents = checkedSum(lines.map((line) => line.approvedCents));
  const limits = lines.map((line) => lineLimitCell(line, book.pricing === 'cost_plus'));
  const contingencyTotal = checkedSum(book.draws.map((draw) => contingencyCents(book, draw)));
  const finalCents = checkedSum([contingencyTotal, ...lines.map((line) => lineFinish(line).finalCents)]);
  const leftCents = limits.some((limit) => limit === null)
    ? null
    : checkedSum(limits.flatMap((limit) => limit === null ? [] : [limit]));
  return { approvedCents, finalCents, differenceCents: finalCents - approvedCents, leftCents };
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
      subtotalCents: snapshot ? book.amountsIncludeTax || snapshot.amountsIncludeTax ? snapshot.totals.customerChargeCents : snapshot.totals.subtotalCents
        : drawTotals(book, draw.drawId).grossCents,
    }] as const;
  }));
}

export type DrawColumnAmounts = ReturnType<typeof drawColumnAmounts>;
