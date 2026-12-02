import type { EstimateProposal } from './proposal.ts';
import { estimateTemplate } from './templates.ts';
export { freezeTemplate } from './templates.ts';

export type LineLink = 'calculated' | 'overridden';

export type TemplateLine = {
  id: string;
  name: string;
  unit: string;
  quantityThousandths: number | null;
  unitCostCents: number | null;
  markupBps: number | null;
  taxable: boolean;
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
  defaultMarkupBps: number;
  categories: TemplateCategory[];
};

type LineFields = {
  lineId: string;
  categoryId: string;
  itemId?: string;
  name: string;
  unit: string;
  note: string;
  manualCostCents: number | null;
  link: LineLink;
  taxable?: boolean;
};

export type LegacyDraftLine = LineFields & {
  quantity: number | null;
  quantityThousandths?: never;
  unitCostCents: number;
  markupBps: number;
};

/** A digit string carries an older whole quantity whose thousandths cannot fit in a safe integer. */
export type StoredQuantity = number | string | null;

export type DraftLine = LineFields & {
  itemId: string;
  quantity?: never;
  quantityThousandths: StoredQuantity;
  unitCostCents: number | null;
  markupBps: number | null;
};
type TaxableDraftLine = DraftLine & { taxable: boolean };

export type EstimateCategory = { categoryId: string; code: string; name: string };
export type EstimateItem = { itemId: string; categoryId: string; code: string; name: string };

type DraftFields = {
  jobId: string;
  templateId: string;
  templateName: string;
  taxApplied: false;
  taxRateBps?: number | null;
  proposal?: EstimateProposal;
};

export type LegacyEstimate = DraftFields & {
  defaultMarkupBps?: never;
  categories?: EstimateCategory[];
  items?: EstimateItem[];
  lines: LegacyDraftLine[];
};

export type StructuredEstimate = DraftFields & {
  defaultMarkupBps: number;
  taxRateBps: number | null;
  categories: EstimateCategory[];
  items: EstimateItem[];
  lines: TaxableDraftLine[];
};

export type EstimateDraft = DraftFields & {
  defaultMarkupBps?: number;
  categories?: EstimateCategory[];
  items?: EstimateItem[];
  lines: (DraftLine | LegacyDraftLine)[];
};

export type ChargeStatus = 'ready' | 'missing' | 'out_of_range';

export type ProjectedLine = {
  lineId: string;
  quantityThousandths: StoredQuantity;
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
  unitCostCents: number | null;
  markupBps: number;
  markupSource: 'default' | 'line';
  taxable: boolean;
  projection: ProjectedLine;
};

export type EstimateTableRow = CategoryTableRow | LineTableRow;

export class EstimateInputError extends Error {
  readonly code: string;

  constructor(code: string, message = code) {
    super(message);
    this.name = 'EstimateInputError';
    this.code = code;
  }
}

export function hasEstimateItems(draft: EstimateDraft): boolean {
  return draft.categories !== undefined && draft.items !== undefined;
}

function readWholeQuantity(quantity: number | null): StoredQuantity {
  if (quantity === null) return null;
  const thousandths = quantity * 1000;
  return Number.isSafeInteger(thousandths) ? thousandths : `${quantity}000`;
}

export function isOversizedLegacyQuantity(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9]\d{12,15}000$/.test(value)) return false;
  const units = Number(value.slice(0, -3));
  return Number.isSafeInteger(units) && !Number.isSafeInteger(units * 1000);
}

/** Read a saved estimate without persisting it. A flat line becomes its own item, in saved order. */
export function readEstimateDraft(draft: EstimateDraft): StructuredEstimate {
  const taxRateBps = draft.taxRateBps ?? null;
  if (draft.defaultMarkupBps !== undefined) {
    if (draft.taxRateBps !== undefined && draft.lines.every((line) => line.taxable !== undefined)) return draft as StructuredEstimate;
    const structured = draft as StructuredEstimate;
    return { ...structured, taxRateBps, lines: structured.lines.map((line) => ({ ...line, taxable: line.taxable ?? true })) };
  }
  const legacy = draft as LegacyEstimate;
  const template = estimateTemplate(draft.templateId);
  const defaultMarkupBps = template?.defaultMarkupBps ?? 0;
  if (draft.categories && draft.items) {
    const lines = legacy.lines.map(({ quantity, ...line }) => ({
      ...line, itemId: line.itemId!, quantityThousandths: readWholeQuantity(quantity), taxable: line.taxable ?? true,
    }));
    return { ...draft, defaultMarkupBps, taxRateBps, categories: draft.categories, items: draft.items, lines };
  }
  const templateCategories = new Map(template?.categories.map((category) => [category.id, category]));
  const categories = new Map<string, EstimateCategory>();
  const items: EstimateItem[] = [];
  const lines = legacy.lines.map(({ quantity, ...line }) => {
    const { categoryId, lineId, name } = line;
    if (!categories.has(categoryId)) {
      const category = templateCategories.get(categoryId);
      categories.set(categoryId, { categoryId, code: category?.code ?? '', name: category?.name ?? categoryId });
    }
    items.push({ itemId: lineId, categoryId, code: '', name });
    return { ...line, itemId: lineId, quantityThousandths: readWholeQuantity(quantity), taxable: line.taxable ?? true };
  });
  return { ...draft, defaultMarkupBps, taxRateBps, categories: [...categories.values()], items, lines };
}

export function deriveDraft(template: EstimateTemplate, jobId: string): StructuredEstimate {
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
          quantityThousandths: line.quantityThousandths,
          unitCostCents: line.unitCostCents,
          markupBps: line.markupBps,
          taxable: line.taxable,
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
    defaultMarkupBps: template.defaultMarkupBps,
    taxApplied: false,
    taxRateBps: null,
    categories,
    items,
    lines,
  };
}

export const maxEstimateLineNameLength = 500;
export const maxUnlockReasonLength = 500;
export const maxEstimateMarkupBps = 1_000_000;
export const maxEstimateTaxRateBps = 10_000;
export const maxTaxableLineIds = 500;

export function isEstimateTaxRate(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maxEstimateTaxRateBps);
}

export function setEstimateTaxRate(draft: StructuredEstimate, taxRateBps: number | null): StructuredEstimate {
  if (!isEstimateTaxRate(taxRateBps)) {
    throw new EstimateInputError('tax_rate_out_of_range', 'Enter a tax rate from 0% to 100%.');
  }
  return assertEstimateAmounts({ ...draft, taxRateBps });
}

export function setEstimateTaxable(draft: StructuredEstimate, lineIds: readonly string[], taxable: boolean): StructuredEstimate {
  const existing = new Set(draft.lines.map((line) => line.lineId));
  const missing = lineIds.find((id) => !existing.has(id));
  if (missing !== undefined) throw new EstimateInputError(`unknown_line:${missing}`);
  const selected = new Set(lineIds);
  return assertEstimateAmounts({
    ...draft,
    lines: draft.lines.map((line) => selected.has(line.lineId) ? { ...line, taxable } : line),
  });
}

function entry<T>(entries: readonly T[], key: keyof T, id: string, kind: 'category' | 'item' | 'line'): T {
  const result = entries.find((candidate) => candidate[key] === id);
  if (!result) throw new EstimateInputError(`unknown_${kind}:${id}`);
  return result;
}

function put<T>(entries: readonly T[], current: T | undefined, next: T): T[] {
  return current ? entries.map((candidate) => candidate === current ? next : candidate) : [...entries, next];
}

function move<T>(entries: readonly T[], current: T, next: T, before: T | null): T[] {
  if (current === before) return [...entries];
  const result = entries.filter((candidate) => candidate !== current);
  result.splice(before === null ? result.length : result.indexOf(before), 0, next);
  return result;
}

function nameFor(name: string | undefined, current: string | undefined, max: number): string {
  if (name === undefined && current !== undefined) return current;
  if (name === undefined || name.trim() === '' || name.length > max) {
    throw new EstimateInputError(`invalid_input:name must be 1 to ${max} characters`);
  }
  return name.trim();
}

function checkText(field: string, value: string | undefined, max: number): void {
  if (value !== undefined && value.length > max) {
    throw new EstimateInputError(`invalid_input:${field} must be at most ${max} characters`);
  }
}

function checkWhole(field: string, value: number | null | undefined, max = Number.MAX_SAFE_INTEGER): void {
  if (value != null && (!Number.isSafeInteger(value) || value < 0 || value > max)) {
    throw new EstimateInputError(`invalid_input:${field} must be a whole number from 0 to ${max}`);
  }
}

export function setDefaultMarkup(draft: StructuredEstimate, markupBps: number): StructuredEstimate {
  checkWhole('markupBps', markupBps, maxEstimateMarkupBps);
  return assertEstimateAmounts({ ...draft, defaultMarkupBps: markupBps });
}

export function putCategory(draft: StructuredEstimate, { categoryId, code, name }: {
  categoryId: string; code?: string; name?: string;
}): StructuredEstimate {
  const current = draft.categories.find((category) => category.categoryId === categoryId);
  checkText('code', code, 20);
  const next = { categoryId, code: code ?? current?.code ?? '', name: nameFor(name, current?.name, 200) };
  return { ...draft, categories: put(draft.categories, current, next) };
}

export function moveCategory(draft: StructuredEstimate, categoryId: string, beforeCategoryId: string | null): StructuredEstimate {
  const current = entry(draft.categories, 'categoryId', categoryId, 'category');
  const before = beforeCategoryId === null ? null : entry(draft.categories, 'categoryId', beforeCategoryId, 'category');
  return { ...draft, categories: move(draft.categories, current, current, before) };
}

export function removeCategory(draft: StructuredEstimate, categoryId: string): StructuredEstimate {
  const current = entry(draft.categories, 'categoryId', categoryId, 'category');
  if (draft.items.some((item) => item.categoryId === categoryId)) {
    throw new EstimateInputError(`category_not_empty:${categoryId}`);
  }
  return { ...draft, categories: draft.categories.filter((category) => category !== current) };
}

export function putItem(draft: StructuredEstimate, { itemId, categoryId, code, name }: {
  itemId: string; categoryId?: string; code?: string; name?: string;
}): StructuredEstimate {
  const current = draft.items.find((item) => item.itemId === itemId);
  const parentId = categoryId ?? current?.categoryId;
  if (parentId === undefined) throw new EstimateInputError('invalid_input:categoryId is required for a new item');
  if (current && parentId !== current.categoryId) throw new EstimateInputError('invalid_input:use move_item to change an item’s category');
  entry(draft.categories, 'categoryId', parentId, 'category');
  checkText('code', code, 20);
  const next = { itemId, categoryId: parentId, code: code ?? current?.code ?? '', name: nameFor(name, current?.name, 500) };
  return { ...draft, items: put(draft.items, current, next) };
}

export function moveItem(draft: StructuredEstimate, itemId: string, categoryId: string | undefined, beforeItemId: string | null): StructuredEstimate {
  const current = entry(draft.items, 'itemId', itemId, 'item');
  const parentId = categoryId ?? current.categoryId;
  entry(draft.categories, 'categoryId', parentId, 'category');
  const before = beforeItemId === null ? null : entry(draft.items, 'itemId', beforeItemId, 'item');
  if (before && before.categoryId !== parentId) throw new EstimateInputError('invalid_input:beforeItemId must be in the destination category');
  const lines = parentId === current.categoryId ? draft.lines
    : draft.lines.map((line) => line.itemId === itemId ? { ...line, categoryId: parentId } : line);
  return { ...draft, items: move(draft.items, current, { ...current, categoryId: parentId }, before), lines };
}

export function removeItem(draft: StructuredEstimate, itemId: string): StructuredEstimate {
  const current = entry(draft.items, 'itemId', itemId, 'item');
  return { ...draft, items: draft.items.filter((item) => item !== current), lines: draft.lines.filter((line) => line.itemId !== itemId) };
}

export function putLine(draft: StructuredEstimate, { lineId, itemId, name, unit, unitCostCents, markupBps, quantityThousandths, note, taxable }: {
  lineId: string; itemId?: string; name?: string; unit?: string; unitCostCents?: number | null;
  markupBps?: number | null; quantityThousandths?: number | null; note?: string; taxable?: boolean;
}): StructuredEstimate {
  const current = draft.lines.find((line) => line.lineId === lineId);
  const parentId = itemId ?? current?.itemId;
  if (parentId === undefined) throw new EstimateInputError('invalid_input:itemId is required for a new line');
  if (current && parentId !== current.itemId) throw new EstimateInputError('invalid_input:use move_line to change a line’s item');
  const { categoryId } = entry(draft.items, 'itemId', parentId, 'item');
  checkText('unit', unit, 40);
  checkText('note', note, 1000);
  checkWhole('unitCostCents', unitCostCents);
  checkWhole('markupBps', markupBps);
  checkWhole('quantityThousandths', quantityThousandths);
  const next: TaxableDraftLine = {
    lineId, itemId: parentId, categoryId, name: nameFor(name, current?.name, maxEstimateLineNameLength),
    unit: unit ?? current?.unit ?? '', note: note ?? current?.note ?? '',
    unitCostCents: unitCostCents === undefined ? current?.unitCostCents ?? null : unitCostCents,
    markupBps: markupBps === undefined ? current?.markupBps ?? null : markupBps,
    quantityThousandths: quantityThousandths === undefined ? current?.quantityThousandths ?? null : quantityThousandths,
    manualCostCents: current?.manualCostCents ?? null, link: current?.link ?? 'calculated',
    taxable: taxable ?? current?.taxable ?? true,
  };
  return assertEstimateAmounts({ ...draft, lines: put(draft.lines, current, next) });
}

export function moveLine(draft: StructuredEstimate, lineId: string, itemId: string | undefined, beforeLineId: string | null): StructuredEstimate {
  const current = entry(draft.lines, 'lineId', lineId, 'line');
  const parent = entry(draft.items, 'itemId', itemId ?? current.itemId, 'item');
  const before = beforeLineId === null ? null : entry(draft.lines, 'lineId', beforeLineId, 'line');
  if (before && before.itemId !== parent.itemId) throw new EstimateInputError('invalid_input:beforeLineId must be in the destination item');
  const next = { ...current, itemId: parent.itemId, categoryId: parent.categoryId };
  return { ...draft, lines: move(draft.lines, current, next, before) };
}

export function removeLine(draft: StructuredEstimate, lineId: string): StructuredEstimate {
  const current = entry(draft.lines, 'lineId', lineId, 'line');
  return { ...draft, lines: draft.lines.filter((line) => line !== current) };
}

export function renameEstimateCategory(draft: StructuredEstimate, categoryId: string, name: string): StructuredEstimate {
  const current = entry(draft.categories, 'categoryId', categoryId, 'category');
  return putCategory(draft, { categoryId: current.categoryId, name });
}

export function renameEstimateItem(draft: StructuredEstimate, itemId: string, name: string): StructuredEstimate {
  const current = entry(draft.items, 'itemId', itemId, 'item');
  return putItem(draft, { itemId: current.itemId, name });
}

function replaceLine(draft: EstimateDraft, lineId: string, change: Partial<TaxableDraftLine>): StructuredEstimate {
  const estimate = readEstimateDraft(draft);
  const current = entry(estimate.lines, 'lineId', lineId, 'line');
  return { ...estimate, lines: put(estimate.lines, current, { ...current, ...change }) };
}

export function renameEstimateLine(draft: EstimateDraft, lineId: string, name: string): StructuredEstimate {
  return replaceLine(draft, lineId, { name: nameFor(name, undefined, maxEstimateLineNameLength) });
}

export function setQuantityThousandths(draft: EstimateDraft, lineId: string, quantityThousandths: number | null): StructuredEstimate {
  checkWhole('quantityThousandths', quantityThousandths);
  return assertEstimateAmounts(replaceLine(draft, lineId, { quantityThousandths }));
}

export function setQuantity(draft: EstimateDraft, lineId: string, quantity: number | null): StructuredEstimate {
  checkWhole('quantity', quantity);
  const thousandths = quantity === null ? null : quantity * 1000;
  if (thousandths !== null && !Number.isSafeInteger(thousandths)) throw new EstimateInputError('amount_out_of_range');
  return setQuantityThousandths(draft, lineId, thousandths);
}

export function setManualCost(draft: EstimateDraft, lineId: string, manualCostCents: number): StructuredEstimate {
  if (!Number.isSafeInteger(manualCostCents) || manualCostCents < 0) {
    throw new EstimateInputError('manual_cost_not_whole_cents');
  }
  return assertEstimateAmounts(replaceLine(draft, lineId, { manualCostCents, link: 'overridden' }));
}

export function reconnect(draft: EstimateDraft, lineId: string): StructuredEstimate {
  return assertEstimateAmounts(replaceLine(draft, lineId, { link: 'calculated' }));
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

export function effectiveMarkup(line: DraftLine, defaultMarkupBps: number): number {
  return line.markupBps ?? defaultMarkupBps;
}

export function formatQuantity(thousandths: StoredQuantity): string {
  if (thousandths === null) return '';
  const digits = String(thousandths).padStart(4, '0');
  const fraction = digits.slice(-3).replace(/0+$/, '');
  return fraction ? digits.slice(0, -3) + '.' + fraction : digits.slice(0, -3);
}

export function projectLine(line: DraftLine, defaultMarkupBps: number): ProjectedLine {
  const { quantityThousandths, unitCostCents, manualCostCents, lineId, link } = line;
  const cost = quantityThousandths === null || unitCostCents === null
    ? null : (BigInt(quantityThousandths) * BigInt(unitCostCents) + 500n) / 1000n;
  const outOfRange = cost !== null && cost > BigInt(Number.MAX_SAFE_INTEGER);
  const proposedCostCents = cost === null || outOfRange ? null : Number(cost);
  const projection: ProjectedLine = {
    lineId, quantityThousandths, link, manualCostCents, proposedCostCents,
    quantityStatus: quantityThousandths === null ? 'missing' : 'present',
    usedCostCents: null, chargeBeforeTaxCents: null,
    chargeStatus: outOfRange ? 'out_of_range' : 'missing', taxApplied: false,
  };
  if (outOfRange) return projection;
  const usedCostCents = link === 'overridden' ? manualCostCents : proposedCostCents;
  if (link === 'overridden' && usedCostCents === null) throw new EstimateInputError('overridden_without_manual_cost');
  if (usedCostCents === null) return projection;
  try {
    const charge = chargeBeforeTaxCents(usedCostCents, effectiveMarkup(line, defaultMarkupBps));
    return { ...projection, usedCostCents, chargeBeforeTaxCents: charge, chargeStatus: 'ready' };
  } catch (error) {
    if (error instanceof EstimateInputError && error.code === 'amount_out_of_range') {
      return { ...projection, chargeStatus: 'out_of_range' };
    }
    throw error;
  }
}

export function assertEstimateAmounts(draft: StructuredEstimate): StructuredEstimate {
  let total = 0;
  let taxableCents = 0;
  for (const line of draft.lines) {
    const projection = projectLine(line, draft.defaultMarkupBps);
    if (projection.chargeStatus === 'out_of_range') {
      throw new EstimateInputError('amount_out_of_range', `line ${line.lineId} amount is outside the range this estimate can store`);
    }
    total += projection.chargeBeforeTaxCents ?? 0;
    if (line.taxable) taxableCents += projection.chargeBeforeTaxCents ?? 0;
    if (!Number.isSafeInteger(total)) {
      throw new EstimateInputError('amount_out_of_range', 'estimate total is outside the range this estimate can store');
    }
  }
  if (draft.taxRateBps !== null && !Number.isSafeInteger(total + roundEstimateTaxCents(taxableCents, draft.taxRateBps))) {
    throw new EstimateInputError('amount_out_of_range', 'estimate total with tax is outside the range this estimate can store');
  }
  return draft;
}

function lineRow(line: TaxableDraftLine, defaultMarkupBps: number): LineTableRow {
  return {
    kind: 'line',
    lineId: line.lineId,
    categoryId: line.categoryId,
    name: line.name,
    unit: line.unit,
    note: line.note,
    unitCostCents: line.unitCostCents,
    markupBps: effectiveMarkup(line, defaultMarkupBps),
    markupSource: line.markupBps === null ? 'default' : 'line',
    taxable: line.taxable,
    projection: projectLine(line, defaultMarkupBps),
  };
}

/** Read the draft's own rows in category, item and line order. */
export function estimateRows(_template: EstimateTemplate, draft: EstimateDraft): EstimateTableRow[] {
  const estimate = readEstimateDraft(draft);
  const linesByItem = new Map<string, TaxableDraftLine[]>();
  for (const line of estimate.lines) {
    const lines = linesByItem.get(line.itemId);
    if (lines) lines.push(line);
    else linesByItem.set(line.itemId, [line]);
  }
  const linesByCategory = new Map<string, TaxableDraftLine[]>();
  for (const item of estimate.items) {
    const lines = linesByItem.get(item.itemId);
    if (!lines) continue;
    const categoryLines = linesByCategory.get(item.categoryId);
    if (categoryLines) {
      for (const line of lines) categoryLines.push(line);
    } else {
      linesByCategory.set(item.categoryId, lines);
    }
  }
  const rows: EstimateTableRow[] = [];
  for (const { categoryId, name } of estimate.categories) {
    const lines = linesByCategory.get(categoryId);
    if (!lines) continue;
    rows.push({ kind: 'category', categoryId, name });
    for (const line of lines) rows.push(lineRow(line, estimate.defaultMarkupBps));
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

export type EstimateTax = { taxableCents: number; taxCents: number | null; totalWithTaxCents: number | null; partial: boolean };
type TaxableCharge = { taxable: boolean; chargeCents: number | null };

function roundEstimateTaxCents(taxableCents: number, taxRateBps: number): number {
  return Number((BigInt(taxableCents) * BigInt(taxRateBps) + 5000n) / 10000n);
}

export function estimateTax(taxRateBps: number | null, lines: Iterable<TaxableCharge>): EstimateTax {
  let taxableCents = 0;
  let total: number | null = null;
  let partial = false;
  for (const { taxable, chargeCents } of lines) {
    if (chargeCents === null) {
      partial = true;
      continue;
    }
    total = (total ?? 0) + chargeCents;
    if (taxable) taxableCents += chargeCents;
  }
  const taxCents = taxRateBps === null ? null : roundEstimateTaxCents(taxableCents, taxRateBps);
  return { taxableCents, taxCents, totalWithTaxCents: taxCents === null || total === null ? null : total + taxCents, partial };
}

export function estimateTaxFromRows(taxRateBps: number | null, rows: readonly EstimateTableRow[]): EstimateTax {
  return estimateTax(taxRateBps, rows.flatMap((row) => row.kind === 'line'
    ? [{ taxable: row.taxable, chargeCents: row.projection.chargeBeforeTaxCents }] : []));
}

export function estimateTaxRows(taxRateBps: number | null, tax: EstimateTax) {
  if (taxRateBps === null) return [];
  const partial = tax.partial ? ' (partial)' : '';
  return [
    { key: 'tax', label: `Tax ${formatMarkup(taxRateBps)} on ${formatCents(tax.taxableCents)}${partial}`, cents: tax.taxCents },
    { key: 'total-with-tax', label: `Total with tax${partial}`, cents: tax.totalWithTaxCents },
  ];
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
  return `${markupBps / 100}%`;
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
    return projection.quantityStatus === 'missing'
      ? 'Quantity is unknown, so the calculated cost is unknown.'
      : 'Unit cost is unknown, so the calculated cost is unknown.';
  }
  const quantityStep = `${formatQuantity(projection.quantityThousandths)} × ${formatCents(row.unitCostCents)} = ${formatCents(projection.proposedCostCents)}`;
  if (projection.usedCostCents == null || projection.chargeBeforeTaxCents == null) return quantityStep;
  const used = projection.link === 'overridden'
    ? `Manual cost ${formatCents(projection.usedCostCents)} replaces that calculated cost`
    : `Cost used ${formatCents(projection.usedCostCents)}`;
  return `${quantityStep}. ${used}, plus ${formatMarkup(row.markupBps)} markup = ${formatCents(projection.chargeBeforeTaxCents)} charge.`;
}
