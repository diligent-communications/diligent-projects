import type { EstimateProposal } from './proposal.ts';

export type LineLink = 'calculated' | 'overridden';

export type TemplateLine = {
  id: string;
  name: string;
  unit: string;
  quantity: number | null;
  unitCostCents: number;
  markupBps: number;
  note: string;
};

export type TemplateItem = {
  id: string;
  code: string;
  name: string;
  lines: TemplateLine[];
};

export type TemplateCategory = {
  id: string;
  code: string;
  name: string;
  items: TemplateItem[];
};

export type EstimateTemplate = {
  id: string;
  name: string;
  categories: TemplateCategory[];
};

export type DraftLine = {
  lineId: string;
  categoryId: string;
  itemId?: string;
  name: string;
  unit: string;
  note: string;
  quantity: number | null;
  unitCostCents: number;
  markupBps: number;
  manualCostCents: number | null;
  link: LineLink;
};

export type EstimateCategory = { categoryId: string; code: string; name: string };
export type EstimateItem = { itemId: string; categoryId: string; code: string; name: string };

export type EstimateDraft = {
  jobId: string;
  templateId: string;
  templateName: string;
  taxApplied: false;
  categories?: EstimateCategory[];
  items?: EstimateItem[];
  lines: DraftLine[];
  proposal?: EstimateProposal;
};

export type StructuredEstimate = EstimateDraft & {
  categories: EstimateCategory[];
  items: EstimateItem[];
  lines: (DraftLine & { itemId: string })[];
};

export type ChargeStatus = 'ready' | 'missing' | 'out_of_range';

export type ProjectedLine = {
  lineId: string;
  quantity: number | null;
  quantityStatus: 'missing' | 'present';
  link: LineLink;
  manualCostCents: number | null;
  proposedCostCents: number | null;
  usedCostCents: number | null;
  chargeBeforeTaxCents: number | null;
  chargeStatus: ChargeStatus;
  taxApplied: false;
};

export type CategoryTableRow = {
  kind: 'category';
  categoryId: string;
  name: string;
};

export type LineTableRow = {
  kind: 'line';
  lineId: string;
  categoryId: string;
  name: string;
  unit: string;
  note: string;
  unitCostCents: number;
  markupBps: number;
  projection: ProjectedLine;
};

export type EstimateTableRow = CategoryTableRow | LineTableRow;

export class EstimateInputError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'EstimateInputError';
    this.code = code;
  }
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function freezeTemplate(template: EstimateTemplate): EstimateTemplate {
  return freeze(structuredClone(template));
}

export function hasEstimateItems(draft: EstimateDraft): draft is StructuredEstimate {
  return draft.categories !== undefined && draft.items !== undefined;
}

/** Read a saved estimate. A flat line always becomes its own item, in saved order. */
export function readEstimateDraft(draft: EstimateDraft, template?: EstimateTemplate): StructuredEstimate {
  if (hasEstimateItems(draft)) return draft;
  const templateCategories = new Map(template?.categories.map((category) => [category.id, category]));
  const categories = new Map<string, EstimateCategory>();
  const items: EstimateItem[] = [];
  const lines = draft.lines.map((line) => {
    const { categoryId, lineId, name } = line;
    if (!categories.has(categoryId)) {
      const category = templateCategories.get(categoryId);
      categories.set(categoryId, { categoryId, code: category?.code ?? '', name: category?.name ?? categoryId });
    }
    items.push({ itemId: lineId, categoryId, code: '', name });
    return { ...line, itemId: lineId };
  });
  return { ...draft, categories: [...categories.values()], items, lines };
}

export function deriveDraft(template: EstimateTemplate, jobId: string): EstimateDraft {
  const categories: EstimateCategory[] = [];
  const items: EstimateItem[] = [];
  const lines: StructuredEstimate['lines'] = [];
  for (const category of template.categories) {
    categories.push({ categoryId: category.id, code: category.code, name: category.name });
    for (const item of category.items) {
      items.push({ itemId: item.id, categoryId: category.id, code: item.code, name: item.name });
      for (const line of item.lines) {
        lines.push({
          lineId: line.id,
          categoryId: category.id,
          itemId: item.id,
          name: line.name,
          unit: line.unit,
          note: line.note,
          quantity: line.quantity,
          unitCostCents: line.unitCostCents,
          markupBps: line.markupBps,
          manualCostCents: null,
          link: 'calculated',
        });
      }
    }
  }
  return {
    jobId,
    templateId: template.id,
    templateName: template.name,
    taxApplied: false,
    categories,
    items,
    lines,
  };
}

function replaceLine(draft: EstimateDraft, lineId: string, change: Partial<DraftLine>): EstimateDraft {
  const index = draft.lines.findIndex((line) => line.lineId === lineId);
  const current = draft.lines[index];
  if (!current) throw new EstimateInputError(`unknown_line:${lineId}`);
  const lines = draft.lines.slice();
  lines[index] = { ...current, ...change };
  return { ...draft, lines };
}

export const maxEstimateLineNameLength = 500;
export const maxUnlockReasonLength = 500;

export function renameEstimateLine(draft: EstimateDraft, lineId: string, name: string): EstimateDraft {
  return replaceLine(draft, lineId, { name: name.trim() });
}

function assertStoredLine(draft: EstimateDraft, lineId: string): EstimateDraft {
  const line = draft.lines.find((item) => item.lineId === lineId);
  if (!line) throw new EstimateInputError(`unknown_line:${lineId}`);
  if (projectLine(line).chargeStatus === 'out_of_range') throw new EstimateInputError('amount_out_of_range');
  return draft;
}

export function setQuantity(draft: EstimateDraft, lineId: string, quantity: number | null): EstimateDraft {
  if (quantity !== null && (!Number.isSafeInteger(quantity) || quantity < 0)) {
    throw new EstimateInputError('quantity_not_whole_number');
  }
  return assertStoredLine(replaceLine(draft, lineId, { quantity }), lineId);
}

export function setManualCost(draft: EstimateDraft, lineId: string, manualCostCents: number): EstimateDraft {
  if (!Number.isSafeInteger(manualCostCents) || manualCostCents < 0) {
    throw new EstimateInputError('manual_cost_not_whole_cents');
  }
  return assertStoredLine(replaceLine(draft, lineId, { manualCostCents, link: 'overridden' }), lineId);
}

export function reconnect(draft: EstimateDraft, lineId: string): EstimateDraft {
  // The calculated cost may be outside the stored range even when the manual cost was not, so check it like any edit.
  return assertStoredLine(replaceLine(draft, lineId, { link: 'calculated' }), lineId);
}

export function chargeBeforeTaxCents(costCents: number, markupBps: number): number {
  if (!Number.isSafeInteger(costCents) || costCents < 0) {
    throw new EstimateInputError('cost_not_whole_cents');
  }
  if (!Number.isSafeInteger(markupBps) || markupBps < 0) {
    throw new EstimateInputError('markup_not_whole_basis_points');
  }
  const product = costCents * (10000 + markupBps);
  if (!Number.isSafeInteger(product) || product > Number.MAX_SAFE_INTEGER - 5000) {
    throw new EstimateInputError('amount_out_of_range');
  }
  return Math.floor((product + 5000) / 10000);
}

function outOfRange(line: DraftLine, proposedCostCents: number | null): ProjectedLine {
  return {
    lineId: line.lineId,
    quantity: line.quantity,
    quantityStatus: line.quantity == null ? 'missing' : 'present',
    link: line.link,
    manualCostCents: line.manualCostCents,
    proposedCostCents: proposedCostCents != null && Number.isSafeInteger(proposedCostCents) ? proposedCostCents : null,
    usedCostCents: null,
    chargeBeforeTaxCents: null,
    chargeStatus: 'out_of_range',
    taxApplied: false,
  };
}

export function projectLine(line: DraftLine): ProjectedLine {
  const proposedCostCents = line.quantity == null ? null : line.quantity * line.unitCostCents;
  if (proposedCostCents != null && !Number.isSafeInteger(proposedCostCents)) return outOfRange(line, proposedCostCents);
  const usedCostCents = line.link === 'overridden' ? line.manualCostCents : proposedCostCents;
  if (line.link === 'overridden' && usedCostCents == null) {
    throw new EstimateInputError('overridden_without_manual_cost');
  }
  if (usedCostCents == null) {
    return {
      lineId: line.lineId,
      quantity: line.quantity,
      quantityStatus: 'missing',
      link: line.link,
      manualCostCents: line.manualCostCents,
      proposedCostCents,
      usedCostCents: null,
      chargeBeforeTaxCents: null,
      chargeStatus: 'missing',
      taxApplied: false,
    };
  }
  const product = usedCostCents * (10000 + line.markupBps);
  if (!Number.isSafeInteger(product)) return outOfRange(line, proposedCostCents);
  try {
    return {
      lineId: line.lineId,
      quantity: line.quantity,
      quantityStatus: line.quantity == null ? 'missing' : 'present',
      link: line.link,
      manualCostCents: line.manualCostCents,
      proposedCostCents,
      usedCostCents,
      chargeBeforeTaxCents: chargeBeforeTaxCents(usedCostCents, line.markupBps),
      chargeStatus: 'ready',
      taxApplied: false,
    };
  } catch (error) {
    if (error instanceof EstimateInputError && error.code === 'amount_out_of_range') return outOfRange(line, proposedCostCents);
    throw error;
  }
}

function lineRow(line: DraftLine): LineTableRow {
  return {
    kind: 'line',
    lineId: line.lineId,
    categoryId: line.categoryId,
    name: line.name,
    unit: line.unit,
    note: line.note,
    unitCostCents: line.unitCostCents,
    markupBps: line.markupBps,
    projection: projectLine(line),
  };
}

/**
 * The table rows of a saved estimate. A started estimate is an independent copy of its template, so the rows are the
 * draft's own lines, grouped by saved category. The template supplies category labels for flat estimates.
 */
export function estimateRows(template: EstimateTemplate, draft: EstimateDraft): EstimateTableRow[] {
  const estimate = readEstimateDraft(draft, template);
  const groups = new Map<string, DraftLine[]>();
  for (const line of estimate.lines) {
    const group = groups.get(line.categoryId);
    if (group) group.push(line);
    else groups.set(line.categoryId, [line]);
  }
  const rows: EstimateTableRow[] = [];
  for (const { categoryId, name } of estimate.categories) {
    const lines = groups.get(categoryId);
    if (!lines) continue;
    rows.push({ kind: 'category', categoryId, name });
    for (const line of lines) rows.push(lineRow(line));
  }
  return rows;
}

export function estimateTotalLabel(rows: EstimateTableRow[]): { cents: number | null; incompleteCount: number; label: string } {
  let total = 0;
  let ready = false;
  let incompleteCount = 0;
  for (const row of rows) {
    if (row.kind !== 'line') continue;
    if (row.projection.chargeStatus === 'ready' && row.projection.chargeBeforeTaxCents != null) {
      total += row.projection.chargeBeforeTaxCents;
      ready = true;
    } else {
      incompleteCount += 1;
    }
  }
  const noun = incompleteCount === 1 ? 'line' : 'lines';
  return {
    cents: ready ? total : null,
    incompleteCount,
    label: incompleteCount === 0 ? 'Estimate total' : `Partial estimate total (${incompleteCount} incomplete ${noun})`,
  };
}

export function estimateTotalCents(rows: EstimateTableRow[]): number | null {
  return estimateTotalLabel(rows).cents;
}

export function lineById(rows: EstimateTableRow[], lineId: string): LineTableRow | null {
  for (const row of rows) {
    if (row.kind === 'line' && row.lineId === lineId) return row;
  }
  return null;
}

export function formatCents(cents: number | null): string {
  if (cents == null) return 'Unknown';
  const dollars = Math.trunc(Math.abs(cents) / 100);
  const remainder = Math.abs(cents) % 100;
  return `$${dollars.toLocaleString('en-US')}.${String(remainder).padStart(2, '0')}`;
}

export function formatMarkup(markupBps: number): string {
  if (markupBps % 100 === 0) return `${markupBps / 100}%`;
  return `${markupBps} bps`;
}

export function parseManualCostCents(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) {
    throw new EstimateInputError('manual_cost_not_whole_cents');
  }
  const [dollars, fraction = ''] = trimmed.split('.');
  const cents = Number(dollars) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) throw new EstimateInputError('manual_cost_not_whole_cents');
  return cents;
}

/** Text in the Manual cost box that the draft does not use yet: a different amount, an invalid amount, or a cleared override. */
export function manualCostTextUnapplied(text: string, appliedCents: number | null): boolean {
  try {
    return parseManualCostCents(text) !== appliedCents;
  } catch {
    return true;
  }
}

/** The manual cost the Manual cost box is compared against: none while the line is connected, so Reconnect empties the box. */
export function manualCostBaseline(projection: { link: string; manualCostCents: number | null }): number | null {
  return projection.link === 'overridden' ? projection.manualCostCents : null;
}

export function calculationText(row: LineTableRow): string {
  const projection = row.projection;
  if (projection.chargeStatus === 'out_of_range') return 'This amount is outside the range this estimate can store.';
  if (projection.quantityStatus === 'missing' || projection.proposedCostCents == null) {
    if (projection.link === 'overridden' && projection.usedCostCents != null && projection.chargeBeforeTaxCents != null) {
      return `Manual cost ${formatCents(projection.usedCostCents)} plus ${formatMarkup(row.markupBps)} markup = ${formatCents(projection.chargeBeforeTaxCents)} charge.`;
    }
    return 'Quantity is unknown, so the calculated cost is unknown.';
  }
  const quantityStep = `${projection.quantity} × ${formatCents(row.unitCostCents)} = ${formatCents(projection.proposedCostCents)}`;
  if (projection.usedCostCents == null || projection.chargeBeforeTaxCents == null) return quantityStep;
  const used = projection.link === 'overridden'
    ? `Manual cost ${formatCents(projection.usedCostCents)} replaces that calculated cost`
    : `Cost used ${formatCents(projection.usedCostCents)}`;
  return `${quantityStep}. ${used}, plus ${formatMarkup(row.markupBps)} markup = ${formatCents(projection.chargeBeforeTaxCents)} charge.`;
}
