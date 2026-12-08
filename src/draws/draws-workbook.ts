/**
 * What a customer may see in the Draws workbook, and nothing else. This reads the same projection the Draws sheet
 * shows (`drawSheetRows`, `drawColumnAmounts`, the frozen issue snapshots and the ledger) and copies only billing
 * labels, business codes and customer amounts into `CustomerDrawSheet`. The XLSX writer takes that type alone, so
 * costs, markup, notes, bills, invoice numbers, record IDs and unapproved change orders have no way into a file.
 *
 * A workbook that would mislead is refused with a reason instead of being made.
 */
import { ownValue, type DrawInvoiceFact } from './client.ts';
import { drawKindLabel, drawNumbers, drawSheetRows, pendingDrawNumber, type DrawSheetRow } from './draws-sheet.ts';
import { acceptedDrawTaxRate, contingencyLedger, customerDrawUsage, drawHelperRows, entryCents, lineAvailability, priorBilledCents, type DrawHelperRow } from './engine.ts';
import { customerDrawsActive } from './customer-draws.ts';
import { checkedSum, errorMessage, isBillingHeld, type Draw, type DrawBook, type DrawLine } from './model.ts';
import { groupLinesForPacket } from './packet.ts';
import { drawColumnAmounts, lineFinish, lineLimitCell, sheetDraws, sumKnown, wholeJobFigures } from './sheet-figures.ts';

export type CustomerDrawColumn = {
  title: string;
  state: string;
  /** Issued, submitted or void on the sheet: counted in Billed to date. A draft is not. */
  billed: boolean;
};

export type CustomerDrawRow =
  | { kind: 'band'; level: 'category' | 'item'; label: string }
  | {
      kind: 'line';
      code: string;
      label: string;
      indented: boolean;
      /** Null is not known yet and stays blank. */
      approvedCents: number | null;
      /** One entry for each Draw column. Null is a blank cell, as on the sheet. */
      draws: (number | null)[];
      ownerPaidCents: number | null;
      /**
       * `balance` is approved less every Draw and owner purchase. `limit` is the sheet's Cost-Plus job billing limit,
       * stated only while nothing is billed or paid against the line: after that it is not what is left.
       */
      left: 'balance' | 'limit';
    }
  | { kind: 'charge'; code: string; label: string; indented: boolean; draws: (number | null)[] }
  | { kind: 'pool'; label: string; approvedCents: number | null; ownerPaidCents: number | null }
  /** `members` are indexes into `rows`. The writer sums those rows, so a total never counts another total. */
  | { kind: 'total'; label: string; members: number[]; wholeJob: boolean };

export type CustomerDrawSheet = {
  jobLabel: string;
  customerLabel: string;
  costPlusJob: boolean;
  /** Billing held: approved, left, final and difference are unknown and stay blank. */
  held: boolean;
  ownerPaidColumn: boolean;
  columns: CustomerDrawColumn[];
  rows: CustomerDrawRow[];
};

export type CustomerDrawSheetResult = { ok: true; sheet: CustomerDrawSheet } | { ok: false; reason: string };

/**
 * The Left, Projected final and Over (under) a line or the Contingency amount starts at, in cents. The writer's cached
 * values and the check against the ledger both use this. `chargeCents` is every Contingency charge row, which is what
 * spends the pool. Null is a blank cell. `jobLeft` is what the row adds to the whole job's Left.
 */
export function rowFigures(row: Extract<CustomerDrawRow, { kind: 'line' | 'pool' }>, chargeCents: number) {
  // An unfunded pool counts as nothing; an unknown line amount stays unknown.
  const approved = row.kind === 'pool' ? row.approvedCents ?? 0 : row.approvedCents;
  if (approved === null) return { left: null, jobLeft: null, final: null, change: null };
  const spent = row.kind === 'pool' ? chargeCents : checkedSum(row.draws.map((cents) => cents ?? 0));
  const used = spent + (row.ownerPaidCents ?? 0);
  const final = Math.max(approved, spent);
  const jobLeft = row.kind === 'line' && row.left === 'limit' ? (used === 0 ? approved : null) : approved - used;
  // An unfunded pool has no balance of its own to show, but what it has spent still comes off the whole job.
  const left = row.kind === 'pool' && row.approvedCents === null ? null : jobLeft;
  return { left, jobLeft, final, change: final - approved };
}

export const mismatchReason = 'The Draw figures could not be matched line for line, so no workbook was made.';
export const separateTaxReason = 'These Draws add tax apart from the line amounts, so a workbook of line amounts would not show what the customer is charged. Accept the estimate again with tax-inclusive line totals first.';

class Refused extends Error {}

/** Amounts accepted before tax-inclusive totals are not what the customer pays when a tax rate applies. */
function addsTaxSeparately(book: DrawBook): boolean {
  if (book.amountsIncludeTax) return false;
  return (acceptedDrawTaxRate(book) ?? 0) > 0
    || book.draws.some((draw) => !draw.issue?.snapshot.amountsIncludeTax && (draw.issue?.snapshot.totals.taxCents ?? 0) > 0);
}

function column(draw: Draw, number: number | undefined, next: number, invoice: DrawInvoiceFact | undefined): CustomerDrawColumn {
  const billed = draw.status === 'issued';
  const state = !billed ? (number === undefined ? `Draft after Draw ${next}` : 'Draft')
    : invoice?.status === 'void' ? 'Void' : draw.issue?.original ? 'Submitted' : 'Issued';
  const final = drawKindLabel(draw) === 'Final Draw' ? 'Final · ' : '';
  return { title: number === undefined ? 'Draft' : `Draw ${number}`, state: final + state, billed };
}

export function customerDrawSheet(book: DrawBook, invoices?: Record<string, DrawInvoiceFact>): CustomerDrawSheetResult {
  try {
    return { ok: true, sheet: project(book, invoices) };
  } catch (error) {
    return { ok: false, reason: error instanceof Refused ? error.message : errorMessage(error) };
  }
}

function project(book: DrawBook, invoices: Record<string, DrawInvoiceFact> | undefined): CustomerDrawSheet {
  const draws = sheetDraws(book);
  const last = draws.at(-1);
  if (!last) throw new Refused('There are no Draws to put in a workbook yet.');
  if (addsTaxSeparately(book)) throw new Refused(separateTaxReason);

  const held = isBillingHeld(book);
  const costPlusJob = book.pricing === 'cost_plus';
  const numbers = drawNumbers(draws);
  const next = pendingDrawNumber(draws);
  const amounts = drawColumnAmounts(book, draws);
  const lines = groupLinesForPacket(book, drawHelperRows(book, last.drawId)).flatMap((group) => group.lines);
  // Only approved change orders reach the customer. A charge saved against any other order falls to Contingency.
  const customerBook = { ...book, changeOrders: (book.changeOrders ?? []).filter((order) => order.status === 'approved') };
  const source = drawSheetRows(customerBook, lines, draws, amounts, false);
  const bookLines = new Map(book.lines.map((line) => [line.lineId, line]));
  const orderNumbers = new Map(customerBook.changeOrders.map((order) => [order.changeOrderId, order.number]));
  const ownerPaidColumn = customerDrawsActive(book) || (book.customerDraws ?? []).some((entry) => !entry.reversal);
  const paid = (lineId: string | null) => (ownerPaidColumn ? customerDrawUsage(book, lineId) || null : null);

  const ledger = contingencyLedger(book);
  const poolPaid = paid(null);
  const hasPool = ledger.allocatedCents != null || poolPaid != null || source.some((row) => row.kind === 'contingency');

  const rows: CustomerDrawRow[] = [];
  /** Row indexes by the group a subtotal on the sheet covers. */
  const fixedMembers: number[] = [];
  const costPlusMembers: number[] = [];
  const orderMembers: number[] = [];
  const allMembers: number[] = [];
  /** The sheet's own row behind each line row, for the check below. */
  const sources = new Map<number, DrawHelperRow>();

  const lineRow = (row: Extract<DrawSheetRow, { kind: 'line' }>) => {
    const line: DrawHelperRow = row.line;
    const saved: DrawLine | undefined = bookLines.get(line.lineId);
    const cells = draws.map((draw) => {
      const cents = amounts.get(draw.drawId)?.lines.get(line.lineId) ?? 0;
      return cents === 0 && draw.issue ? null : cents;
    });
    const billed = checkedSum(cells.map((cents) => cents ?? 0));
    const drafts = draws.filter((draw) => draw.status === 'draft');
    const ledgerCents = checkedSum([priorBilledCents(book, line.lineId), ...drafts.map((draw) => entryCents(draw, line.lineId))]);
    if (billed !== ledgerCents) throw new Refused(mismatchReason);
    const used = customerDrawUsage(book, line.lineId);
    if (!held && line.approvedCents != null && billed + used > line.approvedCents
      && drafts.filter((draw) => entryCents(draw, line.lineId) > 0).length > 1) {
      throw new Refused(`Draft Draws together bill more than ${line.label} allows. Change or delete a draft, then download again.`);
    }
    const order = line.changeOrderId ? orderNumbers.get(line.changeOrderId) : undefined;
    // The code column carries the order number, so its description does not repeat it.
    const orderPrefix = order === undefined ? '' : `CO ${order} · `;
    const costPlusLine = line.pricing === 'cost_plus';
    const index = rows.push({
      kind: 'line',
      code: order !== undefined ? `CO ${order}` : saved?.itemCode ?? (saved?.group ? saved.costCode ?? '' : ''),
      label: `${orderPrefix && line.label.startsWith(orderPrefix) ? line.label.slice(orderPrefix.length) : line.label}${costPlusLine && !costPlusJob ? ' · Cost-Plus' : ''}`,
      indented: row.indented === true,
      approvedCents: held ? null : line.approvedCents,
      draws: cells,
      ownerPaidCents: paid(line.lineId),
      left: costPlusJob && !costPlusLine ? 'limit' : 'balance',
    }) - 1;
    sources.set(index, line);
    allMembers.push(index);
    if (line.changeOrderId) orderMembers.push(index);
    else (costPlusLine ? costPlusMembers : fixedMembers).push(index);
  };

  for (const row of source) {
    switch (row.kind) {
      case 'band': {
        if (row.key === 'band:contingency') {
          if (!hasPool) break;
          rows.push({ kind: 'band', level: 'category', label: row.name });
          allMembers.push(rows.push({
            kind: 'pool', label: `${book.contingency.label} amount`,
            approvedCents: held ? null : ledger.allocatedCents, ownerPaidCents: poolPaid,
          }) - 1);
          break;
        }
        rows.push({ kind: 'band', level: row.className === 'row-band-sub' ? 'item' : 'category', label: row.name });
        break;
      }
      case 'line':
        lineRow(row);
        break;
      case 'contingency': {
        const charge = row.row;
        allMembers.push(rows.push({
          kind: 'charge',
          code: charge.costCode ?? '',
          label: `${book.contingency.label} · ${charge.description}`,
          indented: row.indented === true,
          draws: draws.map((draw) => (draw.drawId === row.drawId ? charge.amountCents : null)),
        }) - 1);
        break;
      }
      case 'total': {
        const members = row.key === 'total' ? (costPlusJob ? costPlusMembers : fixedMembers)
          : row.key === 'change-orders-total' ? orderMembers : allMembers;
        rows.push({ kind: 'total', label: row.label, members: [...members], wholeJob: row.key === 'whole-job' });
        break;
      }
      // Draft change orders and the two add rows are never part of a customer sheet.
    }
  }

  const sheet: CustomerDrawSheet = {
    jobLabel: book.jobLabel,
    customerLabel: book.customerLabel,
    costPlusJob,
    held,
    ownerPaidColumn,
    columns: draws.map((draw) => column(draw, numbers.get(draw.drawId), next, ownValue(invoices, draw.drawId))),
    rows,
  };
  reconcile(book, sheet, draws, amounts, lines, allMembers);
  if (!held) reconcileBalances(book, sheet, draws, lines, allMembers, sources);
  return sheet;
}

/** The rows must add to the Draws sheet's own column totals, approved total and owner purchases. */
function reconcile(
  book: DrawBook, sheet: CustomerDrawSheet, draws: readonly Draw[],
  amounts: ReturnType<typeof drawColumnAmounts>, lines: readonly DrawHelperRow[], members: readonly number[],
) {
  const counted = members.map((index) => sheet.rows[index]!);
  draws.forEach((draw, column) => {
    const total = checkedSum(counted.map((row) => (row.kind === 'line' || row.kind === 'charge' ? row.draws[column] ?? 0 : 0)));
    if (total !== amounts.get(draw.drawId)?.subtotalCents) throw new Refused(mismatchReason);
  });
  if (sheet.ownerPaidColumn) {
    const total = checkedSum(counted.map((row) => (row.kind === 'line' || row.kind === 'pool' ? row.ownerPaidCents ?? 0 : 0)));
    if (total !== customerDrawUsage(book)) throw new Refused(mismatchReason);
  }
  const { approvedCents } = wholeJobFigures(book, lines);
  if (approvedCents != null) {
    const total = checkedSum(counted.map((row) => (row.kind === 'line' || row.kind === 'pool' ? row.approvedCents ?? 0 : 0)));
    if (total !== approvedCents) throw new Refused(mismatchReason);
  }
}

/**
 * Left, Final and Over must be the ledger's, which counts every Draw as the workbook does. The Draws sheet shows one
 * draft at a time, so it is compared only when no draft is open besides the newest Draw, the one it opens on.
 */
function reconcileBalances(
  book: DrawBook, sheet: CustomerDrawSheet, draws: readonly Draw[], lines: readonly DrawHelperRow[],
  members: readonly number[], sources: ReadonlyMap<number, DrawHelperRow>,
) {
  const sameScope = draws.every((draw) => draw.status !== 'draft' || draw === draws.at(-1));
  const counted = members.map((index) => ({ row: sheet.rows[index]!, source: sources.get(index) }));
  const chargeCents = checkedSum(counted.flatMap(({ row }) => (row.kind === 'charge' ? row.draws.map((cents) => cents ?? 0) : [])));
  const worked = counted.flatMap(({ row, source }) => (row.kind === 'line' || row.kind === 'pool' ? [{ source, ...rowFigures(row, chargeCents) }] : []));
  const match = (figure: number | null, expected: number | null) => {
    if (figure !== expected) throw new Refused(mismatchReason);
  };
  for (const { source, left, final, change } of worked) {
    const ledgerLeft = source ? lineAvailability(book, book.lines.find((line) => line.lineId === source.lineId)!).remainingCents
      : contingencyLedger(book).remainingCents;
    // A blank Left claims nothing. The ledger has no balance for an unfunded pool or a Cost-Plus line with no cost yet.
    if (left !== null && ledgerLeft !== null) match(left, ledgerLeft);
    if (!source || !sameScope) continue;
    const finish = lineFinish(source);
    match(final, finish.finalCents);
    match(change, finish.differenceCents);
    if (left !== null) match(left, lineLimitCell(source, sheet.costPlusJob));
  }
  if (!sameScope) return;
  const whole = wholeJobFigures(book, lines);
  match(sumKnown(worked.map(({ final }) => final)), whole.finalCents);
  const left = sumKnown(worked.map((figures) => figures.jobLeft));
  if (left !== null) match(left, whole.leftCents);
}
