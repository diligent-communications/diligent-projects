import { proposalContent, proposalDetailProblem, type EstimateProposal } from './proposal.ts';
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
  ownerSupplied?: true;
  /**
   * Allowance scope on this line, as the earlier app's line allowance flag marked it. It is separate from the item's
   * allowance flag and budget: a line may carry it on any item that is not customer-furnished, and an item may have
   * several. Set only by `estimate.import`; it does not change pricing.
   */
  allowance?: true;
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
  /**
   * A line markup finer than a whole basis point: the percent × 1,000,000, so up to six decimal places of a percent.
   * When present it is the line's one rate: `markupBps` is null beside it, and a rate that is a whole number of basis
   * points is kept in `markupBps` instead. It is supported on the working Estimate only; acceptance refuses it.
   */
  markupMicroPercent?: number;
};
type TaxableDraftLine = DraftLine & { taxable: boolean };

export type EstimateCategory = { categoryId: string; code: string; name: string };
/**
 * An allowance item's budget: one of the item's own lines, marked as allowance scope, whose quantity, unit and unit
 * cost are the budget basis. The numbers live only on that line, so editing the line edits the budget, and removing the
 * line removes the budget. The budget included in the proposal and contract stays the item's priced total.
 */
export type AllowanceBudget = { lineId: string };
/**
 * `allowanceBudget` and `customerFurnished` are set only by `estimate.import`, and edits keep them within the rules of
 * `importedScopeProblem`. A customer-furnished item is scope the customer supplies, outside the contractor charge and
 * not owner-paid: its lines keep an explicit zero amount, and the proposal lists it under Customer to furnish.
 */
export type EstimateItem = {
  itemId: string; categoryId: string; code: string; name: string; grouped?: boolean; allowance?: boolean; specification?: string | null;
  allowanceBudget?: AllowanceBudget; customerFurnished?: true;
};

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
  taxCents: number | null;
  totalCents: number | null;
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
  /** The rate in whole basis points, or null when the line's own rate is finer (see `markupMicroPercent`). */
  markupBps: number | null;
  /** Present only for a line rate finer than a whole basis point, in millionths of a percent. */
  markupMicroPercent?: number;
  markupSource: 'default' | 'line';
  taxable: boolean;
  projection: ProjectedLine;
  ownerSupplied?: true;
  groupedBilling?: EstimateAmounts | null;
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
/** One basis point in millionths of a percent, the unit of `markupMicroPercent`. */
export const microPercentPerBasisPoint = 10_000;
export const maxEstimateMarkupMicroPercent = maxEstimateMarkupBps * microPercentPerBasisPoint;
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

export function putItem(draft: StructuredEstimate, { itemId, categoryId, code, name, grouped, allowance, specification }: {
  itemId: string; categoryId?: string; code?: string; name?: string; grouped?: boolean; allowance?: boolean; specification?: string | null;
}): StructuredEstimate {
  const current = draft.items.find((item) => item.itemId === itemId);
  const parentId = categoryId ?? current?.categoryId;
  if (parentId === undefined) throw new EstimateInputError('invalid_input:categoryId is required for a new item');
  if (current && parentId !== current.categoryId) throw new EstimateInputError('invalid_input:use move_item to change an item’s category');
  entry(draft.categories, 'categoryId', parentId, 'category');
  checkText('code', code, 20);
  const next: EstimateItem = { itemId, categoryId: parentId, code: code ?? current?.code ?? '', name: nameFor(name, current?.name, 500) };
  const detail = specification === undefined ? current?.specification : specification?.trim() || null;
  if (detail) {
    const problem = proposalDetailProblem(detail);
    if (problem) throw new EstimateInputError(`invalid_input:${problem}`);
  }
  if (detail !== undefined) next.specification = detail;
  if (grouped !== undefined || current?.grouped !== undefined) next.grouped = grouped ?? current?.grouped;
  if (allowance !== undefined || current?.allowance !== undefined) next.allowance = allowance ?? current?.allowance;
  if (current?.allowanceBudget) next.allowanceBudget = current.allowanceBudget;
  if (current?.customerFurnished) next.customerFurnished = true;
  const updated = { ...draft, items: put(draft.items, current, next) };
  return grouped === undefined ? updated : assertEstimateAmounts(updated);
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

/**
 * A line markup finer than a whole basis point must be a whole number of millionths of a percent within the markup
 * range. A rate that is a whole number of basis points belongs in `markupBps`, so each rate has one stored form.
 */
export function checkMarkupMicroPercent(value: unknown, field = 'markupMicroPercent'): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > maxEstimateMarkupMicroPercent) {
    throw new EstimateInputError(`invalid_input:${field} must be a whole number of millionths of a percent from 1 to ${maxEstimateMarkupMicroPercent}`);
  }
  if (value % microPercentPerBasisPoint === 0) {
    throw new EstimateInputError(`invalid_input:${field} ${value} is a whole number of basis points; send it as markupBps ${value / microPercentPerBasisPoint}`);
  }
}

export function putLine(draft: StructuredEstimate, { lineId, itemId, name, unit, unitCostCents, markupBps, markupMicroPercent, quantityThousandths, note, taxable }: {
  lineId: string; itemId?: string; name?: string; unit?: string; unitCostCents?: number | null;
  markupBps?: number | null; markupMicroPercent?: number; quantityThousandths?: number | null; note?: string; taxable?: boolean;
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
  if (markupMicroPercent !== undefined) {
    if (markupBps != null) throw new EstimateInputError('invalid_input:send one line markup: markupBps or markupMicroPercent, not both');
    checkMarkupMicroPercent(markupMicroPercent);
  }
  checkWhole('quantityThousandths', quantityThousandths);
  // An edit that names neither rate keeps the line's rate, exact or not; naming either one replaces it.
  const exactRate = markupMicroPercent ?? (markupBps === undefined ? current?.markupMicroPercent : undefined);
  const next: TaxableDraftLine = {
    lineId, itemId: parentId, categoryId, name: nameFor(name, current?.name, maxEstimateLineNameLength),
    unit: unit ?? current?.unit ?? '', note: note ?? current?.note ?? '',
    unitCostCents: unitCostCents === undefined ? current?.unitCostCents ?? null : unitCostCents,
    markupBps: exactRate !== undefined ? null : markupBps === undefined ? current?.markupBps ?? null : markupBps,
    quantityThousandths: quantityThousandths === undefined ? current?.quantityThousandths ?? null : quantityThousandths,
    manualCostCents: current?.manualCostCents ?? null, link: current?.link ?? 'calculated',
    taxable: taxable ?? current?.taxable ?? true,
  };
  if (current?.ownerSupplied) next.ownerSupplied = true;
  if (current?.allowance) next.allowance = true;
  if (exactRate !== undefined) next.markupMicroPercent = exactRate;
  return assertEstimateAmounts({ ...draft, lines: put(draft.lines, current, next) });
}

export function setEstimateOwnerItem(draft: StructuredEstimate, target: { lineId?: string; itemId?: string; ownerSupplied: boolean }): StructuredEstimate {
  if ((target.lineId === undefined) === (target.itemId === undefined)) {
    throw new EstimateInputError('invalid_input:Choose one line or grouped item.');
  }
  const line = target.lineId === undefined ? undefined : entry(draft.lines, 'lineId', target.lineId, 'line');
  const item = entry(draft.items, 'itemId', target.itemId ?? line!.itemId, 'item');
  if (Boolean(item.grouped) !== (line === undefined)) {
    throw new EstimateInputError('invalid_input:Change an entire grouped item, or choose an individual ungrouped line.');
  }
  const members = line ? [line] : draft.lines.filter(({ itemId }) => itemId === item.itemId);
  if (!members.length) throw new EstimateInputError('invalid_input:Add a line before marking this grouped item.');
  const ids = new Set(members.map(({ lineId }) => lineId));
  return assertEstimateAmounts({ ...draft, lines: draft.lines.map((current) => {
    if (!ids.has(current.lineId)) return current;
    const { ownerSupplied: _, ...rest } = current;
    return target.ownerSupplied ? { ...rest, ownerSupplied: true } : rest;
  }) });
}

export function moveLine(draft: StructuredEstimate, lineId: string, itemId: string | undefined, beforeLineId: string | null): StructuredEstimate {
  const current = entry(draft.lines, 'lineId', lineId, 'line');
  const parent = entry(draft.items, 'itemId', itemId ?? current.itemId, 'item');
  const before = beforeLineId === null ? null : entry(draft.lines, 'lineId', beforeLineId, 'line');
  if (before && before.itemId !== parent.itemId) throw new EstimateInputError('invalid_input:beforeLineId must be in the destination item');
  const next = { ...current, itemId: parent.itemId, categoryId: parent.categoryId };
  return assertEstimateAmounts({ ...draft, lines: move(draft.lines, current, next, before) });
}

/** Removing an allowance budget's line removes that budget with it: the line holds the budget's numbers. */
export function removeLine(draft: StructuredEstimate, lineId: string): StructuredEstimate {
  const current = entry(draft.lines, 'lineId', lineId, 'line');
  const items = draft.items.some((item) => item.allowanceBudget?.lineId === lineId)
    ? draft.items.map((item) => {
        if (item.allowanceBudget?.lineId !== lineId) return item;
        const { allowanceBudget: _budget, ...rest } = item;
        return rest;
      })
    : draft.items;
  return { ...draft, items, lines: draft.lines.filter((line) => line !== current) };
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
  if (!Number.isSafeInteger(markupBps) || markupBps < 0) {
    throw new EstimateInputError('markup_not_whole_basis_points');
  }
  return chargeBeforeTaxCentsAtMicroPercent(costCents, markupBps * microPercentPerBasisPoint);
}

const microPercentBasis = 100_000_000n;
// The earlier whole-basis-point limit, cost × (10000 + markup) ≤ MAX_SAFE_INTEGER − 5000, in millionths of a percent.
const chargeProductLimit = (BigInt(Number.MAX_SAFE_INTEGER) - 5000n) * BigInt(microPercentPerBasisPoint);

/**
 * The charge before tax at an exact markup in millionths of a percent: cost × (1 + markup), rounded half up to the
 * cent once. For a whole number of basis points this is the same figure, and the same range limit, as before.
 */
export function chargeBeforeTaxCentsAtMicroPercent(costCents: number, markupMicroPercent: number): number {
  if (!Number.isSafeInteger(costCents) || costCents < 0) {
    throw new EstimateInputError('cost_not_whole_cents');
  }
  if (!Number.isSafeInteger(markupMicroPercent) || markupMicroPercent < 0) {
    throw new EstimateInputError('markup_not_whole_basis_points');
  }
  const product = BigInt(costCents) * (microPercentBasis + BigInt(markupMicroPercent));
  if (product > chargeProductLimit) {
    throw new EstimateInputError('amount_out_of_range');
  }
  return Number((product + microPercentBasis / 2n) / microPercentBasis);
}

/** The rate a line is priced at, in millionths of a percent: its exact rate, its own whole rate, or the default. */
export function lineMarkupMicroPercent(line: DraftLine, defaultMarkupBps: number): number {
  return line.markupMicroPercent ?? (line.markupBps ?? defaultMarkupBps) * microPercentPerBasisPoint;
}

/**
 * The rate an accepted line keeps on the Draw book: an exact rate exactly as the estimate holds it, with no whole
 * basis-point copy, or a whole rate (the line's own or the default) in basis points. It is never rounded. The accepted
 * amount itself is the estimate's line total, which already used this same rate.
 */
export function acceptedLineMarkup(line: DraftLine, defaultMarkupBps: number): { markupBps: number } | { markupBps: null; markupMicroPercent: number } {
  return line.markupMicroPercent === undefined
    ? { markupBps: line.markupBps ?? defaultMarkupBps }
    : { markupBps: null, markupMicroPercent: line.markupMicroPercent };
}

export function formatQuantity(thousandths: StoredQuantity): string {
  if (thousandths === null) return '';
  const digits = String(thousandths).padStart(4, '0');
  const fraction = digits.slice(-3).replace(/0+$/, '');
  return fraction ? digits.slice(0, -3) + '.' + fraction : digits.slice(0, -3);
}

export function roundEstimateTaxCents(priceCents: number, taxRateBps: number): number {
  const product = BigInt(priceCents) * BigInt(taxRateBps);
  return Number((product + (product < 0n ? -5000n : 5000n)) / 10000n);
}

export function projectLine(line: DraftLine, defaultMarkupBps: number, taxRateBps: number | null = null): ProjectedLine {
  const { quantityThousandths, unitCostCents, manualCostCents, lineId, link } = line;
  const cost = quantityThousandths === null || unitCostCents === null
    ? null : (BigInt(quantityThousandths) * BigInt(unitCostCents) + 500n) / 1000n;
  const outOfRange = cost !== null && cost > BigInt(Number.MAX_SAFE_INTEGER);
  const proposedCostCents = cost === null || outOfRange ? null : Number(cost);
  const projection: ProjectedLine = {
    lineId, quantityThousandths, link, manualCostCents, proposedCostCents,
    quantityStatus: quantityThousandths === null ? 'missing' : 'present',
    usedCostCents: null, chargeBeforeTaxCents: null, taxCents: line.taxable === false ? 0 : null, totalCents: null,
    chargeStatus: outOfRange ? 'out_of_range' : 'missing', taxApplied: false,
  };
  if (outOfRange) return projection;
  const usedCostCents = link === 'overridden' ? manualCostCents : proposedCostCents;
  if (link === 'overridden' && usedCostCents === null) throw new EstimateInputError('overridden_without_manual_cost');
  if (usedCostCents === null) return projection;
  try {
    const price = chargeBeforeTaxCentsAtMicroPercent(usedCostCents, lineMarkupMicroPercent(line, defaultMarkupBps));
    const tax = line.taxable === false || taxRateBps === null ? 0 : roundEstimateTaxCents(price, taxRateBps);
    return { ...projection, usedCostCents, chargeBeforeTaxCents: price, taxCents: tax, totalCents: price + tax, chargeStatus: 'ready' };
  } catch (error) {
    if (error instanceof EstimateInputError && error.code === 'amount_out_of_range') {
      return { ...projection, chargeStatus: 'out_of_range' };
    }
    throw error;
  }
}

/** A line whose amount is an explicit zero: a known zero quantity or unit cost, or a manual cost of $0. */
function explicitZeroLine(line: DraftLine): boolean {
  if (line.link === 'overridden') return line.manualCostCents === 0;
  return line.quantityThousandths !== null && line.unitCostCents !== null && (line.quantityThousandths === 0 || line.unitCostCents === 0);
}

/**
 * The rules that keep imported allowance budgets and customer-furnished items consistent through every edit, or null
 * when the estimate keeps them. Every supported write checks this before saving, so a change that would price a
 * customer-furnished item, make it owner-paid or an allowance, or detach or override an allowance budget's line is
 * refused, not saved. An estimate without these fields always passes.
 */
export function importedScopeProblem(draft: StructuredEstimate): string | null {
  const marked = draft.items.filter((item) => item.allowanceBudget !== undefined || item.customerFurnished);
  if (marked.length === 0) return null;
  const lines = new Map(draft.lines.map((line) => [line.lineId, line]));
  for (const item of marked) {
    const name = `Item ${item.itemId}`;
    if (item.customerFurnished) {
      if (item.allowance || item.allowanceBudget) return `${name} is customer-furnished, so it cannot be an allowance.`;
      if (item.grouped) return `${name} is customer-furnished, so it cannot be grouped.`;
      for (const line of draft.lines) {
        if (line.itemId !== item.itemId) continue;
        if (line.ownerSupplied) return `${name} is customer-furnished, so line ${line.lineId} cannot be an owner item.`;
        if (line.allowance) return `${name} is customer-furnished, so line ${line.lineId} cannot be allowance scope.`;
        if (!explicitZeroLine(line)) {
          return `${name} is customer-furnished, so line ${line.lineId} must keep an explicit zero quantity or unit cost (or a $0 manual cost); it cannot be priced or left pending.`;
        }
      }
      continue;
    }
    const { lineId } = item.allowanceBudget!;
    const line = lines.get(lineId);
    if (item.allowance !== true) return `${name} has an allowance budget, so it must stay an allowance.`;
    if (!line || line.itemId !== item.itemId) return `Line ${lineId} holds the allowance budget of ${name.toLowerCase()}, so it must stay on that item.`;
    if (line.allowance !== true) return `Line ${lineId} holds the allowance budget of ${name.toLowerCase()}, so it must stay allowance scope.`;
    if (line.link !== 'calculated') return `Line ${lineId} holds the allowance budget of ${name.toLowerCase()}, so its cost stays quantity times unit cost; a manual cost cannot replace it.`;
    if (line.ownerSupplied) return `Line ${lineId} holds the allowance budget of ${name.toLowerCase()}, so it cannot be an owner item.`;
  }
  return null;
}

export function assertEstimateAmounts(draft: StructuredEstimate): StructuredEstimate {
  const groupIds = new Set(draft.items.filter((item) => item.grouped).map((item) => item.itemId));
  const responsibilities = new Map<string, boolean>();
  for (const { itemId, ownerSupplied } of draft.lines) {
    if (!groupIds.has(itemId)) continue;
    const owner = ownerSupplied === true;
    const prior = responsibilities.get(itemId);
    if (prior !== undefined && prior !== owner) {
      throw new EstimateInputError('invalid_input:A grouped item must be entirely contractor-billed or owner-supplied.');
    }
    responsibilities.set(itemId, owner);
  }
  const hasGroups = draft.items.some((item) => item.grouped);
  let total = 0;
  let hasPrice = false;
  for (const line of draft.lines) {
    const projection = projectLine(line, draft.defaultMarkupBps, draft.taxRateBps);
    if (projection.chargeStatus === 'out_of_range') {
      throw new EstimateInputError('amount_out_of_range', `line ${line.lineId} amount is outside the range this estimate can store`);
    }
    if (line.ownerSupplied) continue;
    if (projection.chargeStatus === 'ready') hasPrice = true;
    total += projection.totalCents ?? 0;
    if (!hasGroups && !Number.isSafeInteger(total)) {
      throw new EstimateInputError('amount_out_of_range', 'estimate total with tax is outside the range this estimate can store');
    }
  }
  if (hasGroups && hasPrice && estimateTotalLabel(estimateRows(null, draft)).amounts.totalCents === null) {
    throw new EstimateInputError('amount_out_of_range', 'estimate total with tax is outside the range this estimate can store');
  }
  return draft;
}

function lineRow(line: TaxableDraftLine, defaultMarkupBps: number, taxRateBps: number | null): LineTableRow {
  const projection = projectLine(line, defaultMarkupBps, taxRateBps);
  return {
    kind: 'line',
    lineId: line.lineId,
    categoryId: line.categoryId,
    name: line.name,
    unit: line.unit,
    note: line.note,
    unitCostCents: line.unitCostCents,
    markupBps: line.markupMicroPercent === undefined ? line.markupBps ?? defaultMarkupBps : null,
    ...(line.markupMicroPercent === undefined ? {} : { markupMicroPercent: line.markupMicroPercent }),
    markupSource: line.markupBps === null && line.markupMicroPercent === undefined ? 'default' : 'line',
    taxable: line.taxable,
    ...(line.ownerSupplied ? { ownerSupplied: true as const } : {}),
    projection: line.ownerSupplied ? { ...projection, chargeBeforeTaxCents: 0, taxCents: 0, totalCents: 0 } : projection,
  };
}

/** Read the draft's own rows in category, item and line order. */
export function estimateRows(_template: EstimateTemplate | null, draft: EstimateDraft): EstimateTableRow[] {
  const estimate = readEstimateDraft(draft);
  const linesByItem = new Map<string, TaxableDraftLine[]>();
  for (const line of estimate.lines) {
    const lines = linesByItem.get(line.itemId);
    if (lines) lines.push(line);
    else linesByItem.set(line.itemId, [line]);
  }
  const linesByCategory = new Map<string, LineTableRow[]>();
  for (const item of estimate.items) {
    const lines = linesByItem.get(item.itemId);
    if (!lines) continue;
    const categoryLines = linesByCategory.get(item.categoryId) ?? [];
    const billing = item.grouped && !lines[0]!.ownerSupplied ? groupedEstimateAmounts(estimate, lines) : undefined;
    lines.forEach((line, index) => {
      const row = lineRow(line, estimate.defaultMarkupBps, estimate.taxRateBps);
      if (billing !== undefined) row.groupedBilling = index === 0 ? billing : null;
      categoryLines.push(row);
    });
    linesByCategory.set(item.categoryId, categoryLines);
  }
  const rows: EstimateTableRow[] = [];
  for (const { categoryId, name } of estimate.categories) {
    const lines = linesByCategory.get(categoryId);
    if (!lines) continue;
    rows.push({ kind: 'category', categoryId, name });
    for (const line of lines) rows.push(line);
  }
  return rows;
}

export type EstimateAmounts = {
  costCents: number | null;
  afterMarkupCents: number | null;
  taxCents: number | null;
  totalCents: number | null;
};

/** Exact grouped prices use thousandths of a unit, a markup factor in millionths of a percent and a basis-point tax factor.
 * Round P, G and T only at the group boundary. Its internal cost uses the existing My cost figures.
 */
export function groupedEstimateAmounts(draft: StructuredEstimate, lines: readonly DraftLine[]) {
  const basis = 10000n;
  const priceScale = 1000n * microPercentBasis;
  const grossScale = priceScale * basis;
  const taxableFactor = basis + BigInt(draft.taxRateBps ?? 0);
  let exactPrice = 0n;
  let exactTaxablePrice = 0n;
  let costCents: number | null = null;
  for (const line of lines) {
    const projection = projectLine(line, draft.defaultMarkupBps, draft.taxRateBps);
    if (projection.usedCostCents === null) continue;
    const exactCostThousandths = line.link === 'overridden'
      ? BigInt(projection.usedCostCents) * 1000n
      : BigInt(line.quantityThousandths!) * BigInt(line.unitCostCents!);
    const price = exactCostThousandths * (microPercentBasis + BigInt(lineMarkupMicroPercent(line, draft.defaultMarkupBps)));
    exactPrice += price;
    if (line.taxable !== false) exactTaxablePrice += price;
    costCents = (costCents ?? 0) + projection.usedCostCents;
  }
  if (costCents === null) return { costCents, afterMarkupCents: null, taxCents: null, totalCents: null, taxableGrossCents: null };
  const round = (numerator: bigint, denominator: bigint) => Number(
    (numerator + (numerator < 0n ? -denominator : denominator) / 2n) / denominator,
  );
  const afterMarkupCents = round(exactPrice, priceScale);
  const totalCents = round((exactPrice - exactTaxablePrice) * basis + exactTaxablePrice * taxableFactor, grossScale);
  const taxableGrossCents = round(exactTaxablePrice * taxableFactor, grossScale);
  return { costCents, afterMarkupCents, taxCents: totalCents - afterMarkupCents, totalCents, taxableGrossCents };
}

function sumEstimateAmounts(entries: Iterable<EstimateAmounts>) {
  let amounts: EstimateAmounts = { costCents: null, afterMarkupCents: null, taxCents: null, totalCents: null };
  for (const { costCents, afterMarkupCents, taxCents, totalCents } of entries) {
    if (costCents === null || afterMarkupCents === null || taxCents === null || totalCents === null) continue;
    amounts = {
      costCents: (amounts.costCents ?? 0) + costCents,
      afterMarkupCents: (amounts.afterMarkupCents ?? 0) + afterMarkupCents,
      taxCents: (amounts.taxCents ?? 0) + taxCents,
      totalCents: (amounts.totalCents ?? 0) + totalCents,
    };
  }
  if (amounts.totalCents !== null && !Number.isSafeInteger(amounts.totalCents)) amounts.totalCents = null;
  return amounts;
}

export function estimateTotalLabel(rows: readonly EstimateTableRow[]) {
  let incompleteCount = 0;
  const amounts = sumEstimateAmounts(rows.flatMap((row) => {
    if (row.kind !== 'line' || row.ownerSupplied) return [];
    const { usedCostCents: costCents, chargeBeforeTaxCents: afterMarkupCents, taxCents, totalCents } = row.projection;
    if (totalCents === null) incompleteCount += 1;
    if (row.groupedBilling === null) return [];
    return [row.groupedBilling ?? { costCents, afterMarkupCents, taxCents, totalCents }];
  }));
  const noun = incompleteCount === 1 ? 'line' : 'lines';
  return {
    cents: amounts.totalCents,
    amounts,
    incompleteCount,
    label: incompleteCount === 0 ? 'Estimate total' : `Partial estimate total (${incompleteCount} incomplete ${noun})`,
  };
}

/** Each raw line counts once, including owner lines. Typed owner-paid costs are separate project costs. */
export function estimateProjectCost(rows: readonly EstimateTableRow[], draft: EstimateDraft) {
  const costs = [
    ...rows.flatMap((row) => row.kind === 'line' ? [row.projection.usedCostCents] : []),
    ...proposalContent(draft).ownerPaid.map(({ costCents }) => costCents),
  ];
  const known = costs.filter((cost): cost is number => cost !== null);
  const cents = known.reduce((sum, cost) => sum + cost, 0);
  return { cents: known.length && Number.isSafeInteger(cents) ? cents : null, incompleteCount: costs.length - known.length };
}

/** Allowance items with no lines have no priced budget yet and keep the estimate pending. */
export function emptyAllowanceItems(draft: StructuredEstimate): EstimateItem[] {
  const itemsWithLines = new Set(draft.lines.map((line) => line.itemId));
  return draft.items.filter((item) => item.allowance === true && !itemsWithLines.has(item.itemId));
}

export function estimatePendingTotal(rows: readonly EstimateTableRow[], draft: StructuredEstimate) {
  const base = estimateTotalLabel(rows);
  const pendingAllowances = emptyAllowanceItems(draft).length;
  const incompleteCount = base.incompleteCount + pendingAllowances;
  const noun = incompleteCount === 1 ? 'line' : 'lines';
  const label = incompleteCount === 0
    ? 'Estimate total'
    : base.incompleteCount === 0
      ? `Partial estimate total (${pendingAllowances} pending ${pendingAllowances === 1 ? 'allowance' : 'allowances'})`
      : `Partial estimate total (${incompleteCount} incomplete ${noun})`;
  return { ...base, incompleteCount, label };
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
  return `${markupBps / 100}%`;
}

/** A rate in millionths of a percent as percent text with every decimal place it has, such as 12.345678%. */
export function formatMarkupMicroPercent(markupMicroPercent: number): string {
  const whole = Math.trunc(markupMicroPercent / 1_000_000);
  const fraction = String(markupMicroPercent % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}%` : `${whole}%`;
}

/** The rate a row shows: its exact line rate when it has one, otherwise its whole basis points. */
export function formatRowMarkup(row: Pick<LineTableRow, 'markupBps' | 'markupMicroPercent'>): string {
  return row.markupMicroPercent === undefined ? formatMarkup(row.markupBps!) : formatMarkupMicroPercent(row.markupMicroPercent);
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
  if (row.ownerSupplied) return projection.usedCostCents === null
    ? 'Owner item. Project cost is unknown.' : `Owner item. ${formatCents(projection.usedCostCents)} in project cost.`;
  if (projection.quantityStatus === 'missing' || projection.proposedCostCents == null) {
    if (projection.link === 'overridden' && projection.usedCostCents != null && projection.chargeBeforeTaxCents != null) {
      return `Manual cost ${formatCents(projection.usedCostCents)} plus ${formatRowMarkup(row)} markup = ${formatCents(projection.chargeBeforeTaxCents)} charge.`;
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
  return `${quantityStep}. ${used}, plus ${formatRowMarkup(row)} markup = ${formatCents(projection.chargeBeforeTaxCents)} charge.`;
}
