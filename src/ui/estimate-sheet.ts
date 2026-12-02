import { estimateTaxFromRows, estimateTaxRows, estimateTotalLabel, parseManualCostCents, type EstimateDraft, type EstimateTableRow, type LineTableRow, type StructuredEstimate } from '../estimate/model.ts';
import { proposalContent, proposalListFields, putProposalRow, removeProposalRow, type ProposalList, type ProposalRow, type ProposalCostRow } from '../estimate/proposal.ts';
import { quantityEditUnresolved, type QuantityField } from '../estimate/quantity-input.ts';
import type { SheetColumn } from '../grid/layout.ts';

/** The 900 px wide layout follows estimate order. Item takes any spare room. */
export const estimateColumns: SheetColumn[] = [
  { key: 'code', title: 'Code', type: 'text', width: 48, sortable: false, pin: 'left' },
  { key: 'item', title: 'Item', type: 'text', width: 120, sortable: false, pin: 'left', grow: true },
  { key: 'lines', title: 'Lines', type: 'number', width: 48, sortable: false },
  { key: 'quantity', title: 'Qty', type: 'number', width: 72, sortable: false },
  { key: 'unit', title: 'Unit', type: 'text', width: 80, sortable: false },
  { key: 'unitCost', title: 'Unit cost', type: 'cents', width: 88, sortable: false },
  { key: 'cost', title: 'My cost', type: 'cents', width: 108, sortable: false },
  { key: 'markup', title: 'Markup', type: 'text', width: 88, sortable: false },
  { key: 'tax', title: 'Tax', type: 'text', width: 44, sortable: false },
  { key: 'charge', title: 'Total', type: 'cents', width: 108, sortable: false },
  { key: 'helper', title: 'Helper', type: 'text', width: 96, sortable: false },
];

/** New desktop columns are part of the existing main cell on a phone, even in a kept layout. */
export const estimatePhoneColumns = estimateColumns.map((column) => column.key === 'code' || column.key === 'lines'
  ? { ...column, hidden: true, pin: undefined } : column);
export const estimateNarrow = { main: 'item', side: 'quantity', sideWidth: 112 };

type SheetAmounts = { costCents: number | null; markupCents: number | null; chargeCents: number | null };
export type EstimateSheetRow =
  | { kind: 'band'; key: string; className: 'row-band-category' | 'row-band-sub'; name: string; chargeCents?: number | null }
  | { kind: 'category'; key: string; className: 'row-band-category'; categoryId: string; code: string; name: string;
    chargeCents: number | null; empty: boolean }
  | { kind: 'add'; key: string; className: 'estimate-add'; entry: 'category' | 'item' | 'line'; parentId?: string }
  | ({ kind: 'item'; key: string; className: string; itemId: string; categoryId: string; code: string; name: string; lineCount: number;
    expanded: boolean; pricePending: boolean; helperLabel: string; manualCount: number; taxableLineCount: number; lineIds: string[] } & SheetAmounts)
  | { kind: 'line'; key: string; className: string; line: LineTableRow; itemId: string; overridden: boolean;
    lineMarkupBps: number | null; defaultMarkupBps: number }
  | ({ kind: 'total'; key: 'total'; className: 'row-total'; label: string; complete: boolean } & SheetAmounts)
  | { kind: 'tax'; key: string; className: 'row-total'; label: string; chargeCents: number | null }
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
  let total = 0;
  let any = false;
  for (const row of rows) {
    if (row.kind !== 'line' || row.projection.chargeStatus !== 'ready' || row.projection.usedCostCents == null) continue;
    total += row.projection.usedCostCents;
    any = true;
  }
  return any ? total : null;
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
  if (row.kind === 'item' || row.kind === 'total' || row.kind === 'tax' || row.kind === 'category' || (row.kind === 'band' && row.chargeCents !== undefined)) return 'charge';
  if (row.kind === 'line') return 'quantity';
}

function sheetAmounts(rows: readonly EstimateTableRow[], chargeCents: number | null): SheetAmounts {
  const costCents = chargeCents === null ? null : estimateCostTotal(rows);
  const markupCents = costCents === null || chargeCents === null ? null : chargeCents - costCents;
  return { costCents, markupCents, chargeCents };
}

export function estimateSheetRows(rows: readonly EstimateTableRow[], draft: StructuredEstimate,
  { open, locked = false }: { open?: ReadonlySet<string>; locked?: boolean } = {},
): EstimateSheetRow[] {
  const sheet: EstimateSheetRow[] = [];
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
    sheet.push({ kind: 'category', key: `band:${categoryId}`, className: 'row-band-category', categoryId, code, name, empty: items.length === 0,
      chargeCents: estimateTotalLabel(categoryLines.get(categoryId) ?? []).cents });
    for (const item of items) {
      const details = itemLines.get(item.itemId) ?? [];
      const total = estimateTotalLabel(details);
      const pricePending = details.length === 0 || total.incompleteCount > 0;
      const manualCount = details.filter((line) => line.projection.link === 'overridden').length;
      const needsQuantity = details.some((line) => line.projection.chargeStatus === 'missing' && line.projection.quantityStatus === 'missing');
      const needsUnitCost = details.some((line) => line.projection.chargeStatus === 'missing' && line.unitCostCents === null);
      const expanded = open?.has(item.itemId) ?? false;
      sheet.push({ ...item, kind: 'item', key: `item:${item.itemId}`,
        className: manualCount ? 'row-item tone-red' : 'row-item', expanded, pricePending, manualCount,
        helperLabel: manualCount ? `${manualCount} manual` : needsQuantity ? 'Needs a quantity' : needsUnitCost ? 'Needs a unit cost' : 'Calculated',
        lineCount: details.length, taxableLineCount: details.filter((line) => line.taxable).length, lineIds: details.map((line) => line.lineId),
        ...sheetAmounts(details, pricePending ? null : total.cents) });
      if (!expanded) continue;
      for (const line of details) {
        const overridden = line.projection.link === 'overridden';
        sheet.push({ kind: 'line', key: lineKey(line.lineId), className: overridden ? 'estimate-line tone-red' : 'estimate-line', line,
          itemId: item.itemId, overridden, lineMarkupBps: draftLine.get(line.lineId)!.markupBps, defaultMarkupBps: draft.defaultMarkupBps });
      }
      if (!locked) sheet.push({ kind: 'add', key: estimateAddKey('line', item.itemId), className: 'estimate-add', entry: 'line', parentId: item.itemId });
    }
    if (!locked) sheet.push({ kind: 'add', key: estimateAddKey('item', categoryId), className: 'estimate-add', entry: 'item', parentId: categoryId });
  }
  if (!locked) sheet.push({ kind: 'add', key: estimateAddKey('category'), className: 'estimate-add', entry: 'category' });
  const total = estimateTotalLabel([...rows]);
  sheet.push({ kind: 'total', key: 'total', className: 'row-total', label: total.label, ...sheetAmounts(rows, total.cents), complete: total.incompleteCount === 0 });
  for (const { key, label, cents } of estimateTaxRows(draft.taxRateBps, estimateTaxFromRows(draft.taxRateBps, rows))) {
    sheet.push({ kind: 'tax', key, className: 'row-total', label, chargeCents: cents });
  }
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
