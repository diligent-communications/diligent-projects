/**
 * The Estimate sheet's rows on the grid, from the model's table rows: a dark band for each category, its lines, and
 * a totals row at the foot (cost and charge). Pure, so it is tested without a browser. The charge total is the
 * model's own `estimateTotalLabel`, the same figure `estimate.read` gives agents.
 */
import { estimateTotalLabel, parseManualCostCents, type EstimateDraft, type EstimateTableRow, type LineTableRow } from '../estimate/model.ts';
import { proposalContent, proposalListFields, putProposalRow, removeProposalRow, type ProposalList, type ProposalRow, type ProposalCostRow } from '../estimate/proposal.ts';
import type { SheetColumn } from '../grid/layout.ts';

/**
 * Item, Quantity, Unit, Unit cost, Cost, Markup, Charge, Helper. A banded sheet keeps the document's order: nothing
 * sorts. The widths add up to 748 px, so all eight fit beside the helper pane at a 1280 px window (766 px of room,
 * with room left for a page scroll bar). Measured at 14 px with 8 px cell padding: Cost and Charge hold
 * $9,999,999.99 (in the totals row's semibold too), Unit cost $99,999.99, Quantity a five-digit number in its box,
 * Unit "allowance", Markup its heading, Helper the Manual cost word. Item gives the most; a long name ends in an
 * ellipsis and its row's other cells stay whole.
 */
export const estimateColumns: SheetColumn[] = [
  { key: 'item', title: 'Item', type: 'text', width: 132, sortable: false, pin: 'left', grow: true },
  { key: 'quantity', title: 'Quantity', type: 'number', width: 72, sortable: false },
  { key: 'unit', title: 'Unit', type: 'text', width: 80, sortable: false },
  { key: 'unitCost', title: 'Unit cost', type: 'cents', width: 88, sortable: false },
  { key: 'cost', title: 'Cost', type: 'cents', width: 108, sortable: false },
  { key: 'markup', title: 'Markup', type: 'text', width: 64, sortable: false },
  { key: 'charge', title: 'Charge', type: 'cents', width: 108, sortable: false },
  { key: 'helper', title: 'Helper', type: 'text', width: 96, sortable: false },
];

/** On a phone: the line on two lines, and Quantity on the right. */
export const estimateNarrow = { main: 'item', side: 'quantity', sideWidth: 112 };

export type EstimateSheetRow =
  | { kind: 'band'; key: string; className: 'row-band-category' | 'row-band-sub'; name: string }
  | { kind: 'line'; key: string; className: string; line: LineTableRow; overridden: boolean }
  | { kind: 'total'; key: 'total'; className: 'row-total'; label: string; costCents: number | null; chargeCents: number | null; complete: boolean }
  | ProposalSheetRow;

type ProposalEntry = { list: ProposalList; label: string; hasCost: boolean };
export type ProposalSheetRow =
  | ({ kind: 'proposal-add'; key: string; className: 'proposal-add' } & ProposalEntry)
  | ({ kind: 'proposal-row'; key: string; className: 'proposal-row'; row: ProposalRow | ProposalCostRow } & ProposalEntry)
  | { kind: 'proposal-schedule' | 'proposal-plans'; key: string; className: 'proposal-row'; label: string };

const proposalSections = [
  { list: 'specifications', name: 'Specifications', label: 'Specification', hasCost: false },
  { list: 'owner_paid', name: 'Owner-paid costs', label: 'Owner-paid cost', hasCost: true },
  { list: 'exclusions', name: 'Exclusions', label: 'Exclusion', hasCost: true },
  { list: 'owner_obligations', name: 'Owner obligations', label: 'Obligation', hasCost: false },
] as const;

export type ProposalField = { text: string; amount: string; error?: string };
export type ProposalRowEdit =
  | { kind: 'put'; list: ProposalList; id: string; field: ProposalField }
  | { kind: 'remove'; list: ProposalList; id: string };

export function editProposalRow(draft: EstimateDraft, locked: boolean, edit: ProposalRowEdit): EstimateDraft {
  if (locked) return draft;
  if (edit.kind === 'remove') return removeProposalRow(draft, edit.list, edit.id);
  const { list, id, field } = edit;
  const section = proposalSections.find((section) => section.list === list);
  const cents = section?.hasCost ? parseManualCostCents(field.amount) : undefined;
  return putProposalRow(draft, list, id, field.text.trim(), cents);
}

export const lineKey = (lineId: string) => `line:${lineId}`;

export function lineIdOfKey(key: string): string | null {
  return key.startsWith('line:') ? key.slice('line:'.length) : null;
}

/**
 * The cost total: the sum of each line's cost used, over the lines that have a charge (as the charge total counts
 * them). Null when no line has one. Missing is never zero.
 */
export function estimateCostTotal(rows: readonly EstimateTableRow[]): number | null {
  let total = 0;
  let any = false;
  for (const row of rows) {
    if (row.kind !== 'line' || row.projection.chargeStatus !== 'ready' || row.projection.usedCostCents == null) continue;
    total += row.projection.usedCostCents;
    any = true;
  }
  return any ? total : null;
}

export function estimateSheetRows(rows: readonly EstimateTableRow[], draft: EstimateDraft, locked = false): EstimateSheetRow[] {
  const sheet: EstimateSheetRow[] = [];
  for (const row of rows) {
    if (row.kind === 'category') {
      sheet.push({ kind: 'band', key: `band:${row.categoryId}`, className: 'row-band-category', name: row.name });
      continue;
    }
    const overridden = row.projection.link === 'overridden';
    // The only tinted row on Estimate: a line cut off from its calculation.
    sheet.push({ kind: 'line', key: lineKey(row.lineId), className: overridden ? 'estimate-line tone-red' : 'estimate-line', line: row, overridden });
  }
  const total = estimateTotalLabel([...rows]);
  sheet.push({ kind: 'total', key: 'total', className: 'row-total', label: total.label, costCents: estimateCostTotal(rows), chargeCents: total.cents, complete: total.incompleteCount === 0 });
  const proposal = proposalContent(draft);
  sheet.push({ kind: 'band', key: 'proposal', className: 'row-band-category', name: 'Proposal' });
  for (const { name, ...entry } of proposalSections) {
    sheet.push({ kind: 'band', key: `proposal:band:${entry.list}`, className: 'row-band-sub', name });
    for (const row of proposal[proposalListFields[entry.list]]) {
      sheet.push({ ...entry, kind: 'proposal-row', key: `proposal:row:${entry.list}:${row.id}`, className: 'proposal-row', row });
    }
    if (!locked) sheet.push({ ...entry, kind: 'proposal-add', key: `proposal:add:${entry.list}`, className: 'proposal-add' });
  }
  sheet.push(
    { kind: 'band', key: 'proposal:attachments', className: 'row-band-sub', name: 'Proposal attachments' },
    { kind: 'proposal-schedule', key: 'proposal:schedule', className: 'proposal-row', label: 'Schedule template' },
    { kind: 'proposal-plans', key: 'proposal:plans', className: 'proposal-row', label: 'Plans' },
  );
  return sheet;
}
