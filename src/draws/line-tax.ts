import { DrawsError, checkedAdd, checkedSum, type DrawCharge, type DrawLine, type DrawPacketSnapshot, type InvoiceCharge } from './model.ts';

/** Round an exact ratio to a whole cent, with halves away from zero. */
function roundRatio(numerator: bigint, denominator: bigint): number {
  const sign = numerator < 0n ? -1n : 1n;
  const rounded = Number(sign * ((sign * numerator * 2n + denominator) / (denominator * 2n)));
  if (!Number.isSafeInteger(rounded)) throw new DrawsError('amount_out_of_range');
  return rounded;
}

/** Round the exact product of cost, markup and applicable tax once, when a cost is counted. */
export function priceCostPlusGrossCents(costCents: number, markupBps: number, appliedRateBps: number): number {
  return roundRatio(BigInt(costCents) * (10000n + BigInt(markupBps)) * (10000n + BigInt(appliedRateBps)), 100000000n);
}

/** Strip tax per billed row. The rounded net leaves the tax as the remainder of the original gross. */
export function splitGrossCents(grossCents: number, rateBps: number) {
  const netCents = roundRatio(BigInt(grossCents) * 10000n, 10000n + BigInt(rateBps));
  return { netCents, taxCents: grossCents - netCents };
}

/** The taxable portion of this charge is the change in the cumulative allocation. */
export function groupedTaxablePart(line: Pick<DrawLine, 'approvedCents' | 'group'>, priorCents: number, currentCents: number): number | undefined {
  if (!line.group) return undefined;
  const { taxableGrossCents } = line.group;
  if (taxableGrossCents === 0) return 0;
  if (taxableGrossCents === line.approvedCents) return currentCents;
  const taxableAt = (gross: number) => roundRatio(BigInt(gross) * BigInt(taxableGrossCents), BigInt(line.approvedCents));
  return taxableAt(checkedAdd(priorCents, currentCents)) - taxableAt(priorCents);
}

export function splitBilledGrossCents(grossCents: number, rateBps: number, taxableGrossCents: number) {
  const { netCents: taxableNetCents, taxCents } = splitGrossCents(taxableGrossCents, rateBps);
  return { netCents: grossCents - taxCents, taxableNetCents, taxCents };
}

/** Calculate a gross target from cost plus markup. A taxable target requires a chosen rate. */
export function grossFromNetCents(netCents: number, taxable: boolean | null, rateBps: number | null): number | null {
  if (taxable === false || netCents === 0) return netCents;
  if (taxable !== true || rateBps === null) return null;
  return checkedAdd(netCents, roundRatio(BigInt(netCents) * BigInt(rateBps), 10000n));
}

export type BilledRow = { kind: DrawCharge['kind']; grossCents: number; taxable: boolean | null; taxableGrossCents?: number };

/** Split each billed row before grouping it into its existing invoice charge label. */
export function splitDrawBilling(rows: readonly BilledRow[], rateBps: number | null) {
  const missingChoice = rows.some((row) => row.taxable === null);
  const missingRate = rateBps === null && rows.some((row) => row.taxable === true);
  if (missingChoice || missingRate) return { missingChoice, missingRate, totals: null };
  const charges = new Map<string, InvoiceCharge>();
  let taxCents = 0;
  let taxableCents = 0;
  for (const row of rows) {
    const taxable = row.taxable === true;
    const split = taxable ? splitBilledGrossCents(row.grossCents, rateBps!, row.taxableGrossCents ?? row.grossCents)
      : { netCents: row.grossCents, taxableNetCents: 0, taxCents: 0 };
    const key = `${row.kind}/${taxable}`;
    const saved = charges.get(key);
    charges.set(key, { kind: row.kind, taxable, amountCents: checkedAdd(saved?.amountCents ?? 0, split.netCents) });
    taxCents = checkedAdd(taxCents, split.taxCents);
    taxableCents = checkedAdd(taxableCents, split.taxableNetCents);
  }
  const lines = [...charges.values()];
  return { missingChoice, missingRate, totals: {
    lines,
    subtotalCents: checkedSum(lines.map((line) => line.amountCents)),
    taxableCents,
    taxCents,
  } };
}

/** Allocate the tax already charged on a legacy issue when crediting it against new gross limits. */
export function legacyTaxCredits(packet: DrawPacketSnapshot) {
  const lines = new Map<string, number>();
  const contingency = new Map<string, number>();
  const taxCents = packet.totals.taxCents;
  if (packet.amountsIncludeTax || taxCents === 0) return { lines, contingency };
  // A tax split is missing only on a carried Draw, which is always tax-inclusive; never credit a guessed tax.
  if (taxCents === null) throw new DrawsError('history_unsupported', { drawId: packet.drawId, reason: 'tax_split_unavailable' });
  const rows = [
    ...packet.groups.flatMap((group) => group.lines.map((line) => ({ id: line.lineId, cents: line.currentCents, taxable: line.taxable, credits: lines }))),
    ...(packet.schema === 'draw-packet/v2' ? [
      ...(packet.costPlus ?? []).map((line) => ({ id: line.lineId, cents: line.currentCents, taxable: line.taxable, credits: lines })),
      ...packet.changeOrders.map((order) => ({ id: order.changeOrderId, cents: order.currentCents, taxable: order.taxable, credits: lines })),
    ] : []),
    ...packet.contingency.rows.map((row) => ({ id: row.rowId, cents: row.amountCents, taxable: row.taxable, credits: contingency })),
  ].filter((row) => row.cents > 0 && (packet.totals.taxableCents === undefined || row.taxable === true));
  const basis = checkedSum(rows.map((row) => row.cents));
  let cumulative = 0n;
  let credited = 0;
  for (const row of rows) {
    cumulative += BigInt(row.cents);
    const next = roundRatio(cumulative * BigInt(taxCents), BigInt(basis));
    row.credits.set(row.id, next - credited);
    credited = next;
  }
  return { lines, contingency };
}
