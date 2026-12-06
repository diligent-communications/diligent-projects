import { estimatePendingTotal, estimateProjectCost, estimateTotalLabel, parseManualCostCents, type EstimateAmounts, type EstimateDraft, type EstimateTableRow, type LineTableRow, type StructuredEstimate } from '../estimate/model.ts';
import { ownerEstimateItems } from '../jobs/packet.ts';
import { proposalContent, proposalRows, putProposalRow, removeProposalRow, type ProposalList, type ProposalRow, type ProposalCostRow } from '../estimate/proposal.ts';
import { quantityEditUnresolved, type QuantityField } from '../estimate/quantity-input.ts';
import type { SheetColumn } from '../grid/layout.ts';

/** Item takes spare room. Unit, Lines and Helper give way first, in that order. */
export const estimateColumns: SheetColumn[] = [
  { key: 'code', title: 'Code', type: 'text', width: 48, sortable: false, pin: 'left' },
  { key: 'item', title: 'Item', type: 'text', width: 280, minWidth: 280, sortable: false, pin: 'left', grow: true },
  { key: 'lines', title: 'Lines', type: 'number', width: 48, minWidth: 44, shrink: 2, sortable: false },
  { key: 'quantity', title: 'Qty', type: 'number', width: 72, sortable: false },
  { key: 'unit', title: 'Unit', type: 'text', width: 80, minWidth: 78, shrink: 1, sortable: false },
  { key: 'unitCost', title: 'Unit cost', type: 'cents', width: 108, minWidth: 108, sortable: false },
  { key: 'cost', title: 'My cost', type: 'cents', width: 108, minWidth: 108, sortable: false },
  { key: 'markup', title: 'Markup', type: 'text', width: 108, minWidth: 106, shrink: 4, sortable: false },
  { key: 'tax', title: 'Tax', type: 'text', width: 52, minWidth: 50, shrink: 5, sortable: false },
  { key: 'charge', title: 'Total', type: 'cents', width: 108, minWidth: 108, sortable: false },
  { key: 'helper', title: 'Helper', type: 'text', width: 96, minWidth: 80, shrink: 3, sortable: false },
];

/** New desktop columns are part of the existing main cell on a phone, even in a kept layout. */
export const estimatePhoneColumns = estimateColumns.map((column) => column.key === 'code' || column.key === 'lines'
  ? { ...column, hidden: true, pin: undefined } : column);
export const estimateNarrow = { main: 'item', side: 'quantity', sideWidth: 112 };

export const estimateSortOptions = ['Contract order', 'Code', 'Item', 'Lines', 'My cost', 'Total'] as const;
export const estimateShowOptions = ['All', 'Needs a price', 'Manual'] as const;
type EstimateSortField = typeof estimateSortOptions[number];
export type EstimateSort = { by: 'Contract order' } | {
  by: Exclude<EstimateSortField, 'Contract order'>; direction: 'ascending' | 'descending';
};
export type EstimateShow = typeof estimateShowOptions[number];

export const contractOrder: EstimateSort = { by: 'Contract order' };

export function chooseEstimateSort(current: EstimateSort, by: EstimateSortField): EstimateSort {
  if (by === 'Contract order') return contractOrder;
  return { by, direction: current.by === by && current.direction === 'ascending' ? 'descending' : 'ascending' };
}

type SheetAmounts = EstimateAmounts & { markupCents: number | null };
export type EstimateSheetRow =
  | { kind: 'band'; key: string; className: 'row-band-category' | 'row-band-sub'; name: string; chargeCents?: number | null }
  | { kind: 'category'; key: string; className: 'row-band-category'; categoryId: string; code: string; name: string;
    totalCents: number | null; partial: boolean; empty: boolean }
  | { kind: 'add'; key: string; className: 'estimate-add'; entry: 'category' | 'item' | 'line'; parentId?: string }
  | ({ kind: 'item'; key: string; className: string; itemId: string; categoryId: string; code: string; name: string; lineCount: number;
    grouped?: boolean; allowance?: boolean; specification?: string | null; expanded: boolean; forcedOpen?: boolean; pricePending: boolean; helperLabel: string; manualCount: number; taxableLineCount: number; lineIds: string[]; contractorLineIds: string[]; ownerSupplied: boolean } & SheetAmounts)
  | { kind: 'line'; key: string; className: string; line: LineTableRow; itemId: string; overridden: boolean;
    lineMarkupBps: number | null; lineMarkupMicroPercent?: number; defaultMarkupBps: number }
  | ({ kind: 'total'; key: 'total'; className: 'row-total'; label: string; complete: boolean } & SheetAmounts)
  | { kind: 'project-cost'; key: string; label: string; costCents: number | null; className: 'row-total' }
  | { kind: 'proposal-estimate-owner'; key: string; label: string; costCents: number | null; className: 'proposal-row' }
  | ProposalSheetRow;

type ProposalEntry = { list: ProposalList; label: string; hasCost: boolean };
export type ProposalSheetRow =
  | ({ kind: 'proposal-add'; key: string; className: 'proposal-add' } & ProposalEntry)
  | ({ kind: 'proposal-row'; key: string; className: 'proposal-row'; row: ProposalRow | ProposalCostRow } & ProposalEntry)
  | { kind: 'proposal-overview' | 'proposal-schedule' | 'proposal-plans'; key: string; className: 'proposal-row'; label: string };

const proposalSections = [
  { list: 'specifications', name: 'Specifications', label: 'Specification', hasCost: false },
  { list: 'owner_paid', name: 'Owner-paid costs', label: 'Owner-paid cost', hasCost: true },
  { list: 'exclusions', name: 'Exclusions', label: 'Exclusion', hasCost: true },
  { list: 'customer_furnished', name: 'Customer to furnish', label: 'Customer-furnished item', hasCost: false },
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
export const estimateAddKey = (entry: 'category' | 'item' | 'line', parentId?: string) =>
  parentId ? `add:${entry}:${parentId}` : `add:${entry}`;

export function lineIdOfKey(key: string): string | null {
  return key.startsWith('line:') ? key.slice('line:'.length) : null;
}

/**
 * The cost total: the sum of each line's cost used, over the lines that have a charge (as the charge total counts
 * them). Null when no line has one. Missing is never zero.
 */
export function estimateCostTotal(rows: readonly EstimateTableRow[]): number | null {
  return estimateTotalLabel(rows).amounts.costCents;
}

/** Closing a row cannot hide an unresolved quantity, even when closing the whole sheet. */
export function keepPendingItems(draft: StructuredEstimate, open: ReadonlySet<string>, quantities: Record<string, QuantityField>): Set<string> {
  const next = new Set(open);
  for (const { itemId, lineId } of draft.lines) {
    const field = quantities[lineId];
    if (field && quantityEditUnresolved(field)) next.add(itemId);
  }
  return next;
}

/** The phone uses the same right-hand column for the per-row value or control. */
export function estimatePhoneValue(row: EstimateSheetRow): 'charge' | 'quantity' | undefined {
  if (row.kind === 'item' || row.kind === 'total' || row.kind === 'category' || (row.kind === 'band' && row.chargeCents !== undefined)) return 'charge';
  if (row.kind === 'line') return 'quantity';
}

function sheetAmounts(amounts: EstimateAmounts): SheetAmounts {
  const { costCents, afterMarkupCents } = amounts;
  const markupCents = costCents === null || afterMarkupCents === null ? null : afterMarkupCents - costCents;
  return { ...amounts, markupCents };
}

type ItemSheetRow = Extract<EstimateSheetRow, { kind: 'item' }>;

function compareItems({ by, direction }: Exclude<EstimateSort, { by: 'Contract order' }>, a: ItemSheetRow, b: ItemSheetRow): number {
  const sign = direction === 'ascending' ? 1 : -1;
  if (by === 'Code' || by === 'Item') {
    const key = by === 'Code' ? 'code' : 'name';
    return sign * a[key].localeCompare(b[key], undefined, { sensitivity: 'base' });
  }
  const key = by === 'Lines' ? 'lineCount' : by === 'My cost' ? 'costCents' : 'totalCents';
  const first = a[key];
  const second = b[key];
  if (first === null) return second === null ? 0 : 1;
  if (second === null) return -1;
  return sign * (first - second);
}

export function estimateSheetRows(rows: readonly EstimateTableRow[], draft: StructuredEstimate,
  { open, locked = false, filter = '', sort = contractOrder, show = 'All', activeAdd }: {
    open?: ReadonlySet<string>; locked?: boolean; filter?: string; sort?: EstimateSort; show?: EstimateShow; activeAdd?: string | null;
  } = {},
): EstimateSheetRow[] {
  const sheet: EstimateSheetRow[] = [];
  const query = filter.trim().toLowerCase();
  const narrowed = Boolean(query) || show !== 'All';
  function appendAdd(entry: 'category' | 'item' | 'line', parentId?: string) {
    const key = estimateAddKey(entry, parentId);
    if (!locked && (!narrowed || key === activeAdd)) sheet.push({ kind: 'add', key, className: 'estimate-add', entry, ...(parentId ? { parentId } : {}) });
  }
  const draftLine = new Map(draft.lines.map((line) => [line.lineId, line]));
  const itemLines = new Map<string, LineTableRow[]>();
  const categoryLines = new Map<string, LineTableRow[]>();
  const categoryItems = new Map<string, StructuredEstimate['items']>();
  for (const item of draft.items) {
    const items = categoryItems.get(item.categoryId) ?? [];
    items.push(item);
    categoryItems.set(item.categoryId, items);
  }
  for (const line of rows) {
    if (line.kind !== 'line') continue;
    const { itemId } = draftLine.get(line.lineId)!;
    const details = itemLines.get(itemId) ?? [];
    const category = categoryLines.get(line.categoryId) ?? [];
    details.push(line);
    category.push(line);
    itemLines.set(itemId, details);
    categoryLines.set(line.categoryId, category);
  }
  for (const { categoryId, name, code } of draft.categories) {
    const items = categoryItems.get(categoryId) ?? [];
    const visibleItems: { row: ItemSheetRow; lines: readonly LineTableRow[] }[] = [];
    for (const item of items) {
      const details = itemLines.get(item.itemId) ?? [];
      const total = estimateTotalLabel(details);
      const ownerSupplied = details.length > 0 && details.every((line) => line.ownerSupplied);
      const contractor = details.filter((line) => !line.ownerSupplied);
      const pricePending = details.length === 0 || total.incompleteCount > 0;
      const manual = details.filter((line) => line.projection.link === 'overridden');
      const manualCount = manual.length;
      if (show === 'Needs a price' && !(pricePending && total.amounts.totalCents === null)) continue;
      if (show === 'Manual' && !manualCount) continue;
      const eligible = show === 'Manual' ? manual : details;
      const matches = query ? eligible.filter((line) => line.name.toLowerCase().includes(query)) : [];
      if (query && !matches.length && ![item.code, item.name].some((text) => text.toLowerCase().includes(query))) continue;
      const needsQuantity = details.some((line) => line.projection.chargeStatus === 'missing' && line.projection.quantityStatus === 'missing');
      const needsUnitCost = details.some((line) => line.projection.chargeStatus === 'missing' && line.unitCostCents === null);
      const forcedOpen = matches.length > 0 || show === 'Manual';
      const expanded = forcedOpen || Boolean(open?.has(item.itemId));
      const row: ItemSheetRow = { ...item, kind: 'item', key: `item:${item.itemId}`,
        className: manualCount ? 'row-item tone-red' : 'row-item', expanded, pricePending, manualCount, ownerSupplied,
        ...(forcedOpen ? { forcedOpen } : {}),
        helperLabel: manualCount ? `${manualCount} manual` : needsQuantity ? 'Needs a quantity' : needsUnitCost ? 'Needs a unit cost' : 'Calculated',
        lineCount: details.length, taxableLineCount: contractor.filter((line) => line.taxable).length,
        lineIds: details.map((line) => line.lineId), contractorLineIds: contractor.map((line) => line.lineId),
        ...sheetAmounts(total.amounts),
        // Keep the two pre-tax columns blank until all of the item's prices are known.
        ...(pricePending ? { costCents: null, markupCents: null } : {}) };
      visibleItems.push({ row, lines: matches.length ? matches : eligible });
    }
    if (!narrowed || visibleItems.length) {
      const category = estimateTotalLabel(categoryLines.get(categoryId) ?? []);
      const emptyAllowancesInCategory = items.filter((item) => item.allowance && !(itemLines.get(item.itemId)?.length)).length;
      sheet.push({ kind: 'category', key: `band:${categoryId}`, className: 'row-band-category', categoryId, code, name, empty: items.length === 0,
        totalCents: category.amounts.totalCents, partial: category.incompleteCount + emptyAllowancesInCategory > 0 });
    }
    if (sort.by !== 'Contract order') visibleItems.sort((a, b) => compareItems(sort, a.row, b.row));
    for (const { row, lines } of visibleItems) {
      sheet.push(row);
      if (!row.expanded) continue;
      for (const line of lines) {
        const overridden = line.projection.link === 'overridden';
        const { markupBps, markupMicroPercent } = draftLine.get(line.lineId)!;
        sheet.push({ kind: 'line', key: lineKey(line.lineId), className: overridden ? 'estimate-line tone-red' : 'estimate-line', line,
          itemId: row.itemId, overridden, lineMarkupBps: markupBps, ...(markupMicroPercent === undefined ? {} : { lineMarkupMicroPercent: markupMicroPercent }),
          defaultMarkupBps: draft.defaultMarkupBps });
      }
      appendAdd('line', row.itemId);
    }
    appendAdd('item', categoryId);
  }
  appendAdd('category');
  const total = estimatePendingTotal(rows, draft);
  sheet.push({ kind: 'total', key: 'total', className: 'row-total', label: total.label, ...sheetAmounts(total.amounts), complete: total.incompleteCount === 0 });
  const proposal = proposalContent(draft);
  const ownerRows = ownerEstimateItems(draft);
  if (ownerRows.length) {
    const project = estimateProjectCost(rows, draft);
    sheet.push({ kind: 'project-cost', key: 'project-cost', className: 'row-total', label: project.incompleteCount ? 'Partial project cost' : 'Project cost', costCents: project.cents });
  }
  sheet.push({ kind: 'band', key: 'proposal', className: 'row-band-category', name: 'Proposal' });
  sheet.push({ kind: 'proposal-overview', key: 'proposal:overview', className: 'proposal-row', label: 'Project overview' });
  for (const { name, ...entry } of proposalSections) {
    sheet.push({ kind: 'band', key: `proposal:band:${entry.list}`, className: 'row-band-sub', name });
    for (const row of proposalRows(proposal, entry.list)) {
      sheet.push({ ...entry, kind: 'proposal-row', key: `proposal:row:${entry.list}:${row.id}`, className: 'proposal-row', row });
    }
    if (entry.list === 'owner_paid') for (const { lineId, label, costCents } of ownerRows) {
      sheet.push({ kind: 'proposal-estimate-owner', key: `proposal:estimate-owner:${lineId}`, className: 'proposal-row', label, costCents });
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
