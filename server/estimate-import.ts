// The estimate import: one new job and its complete working Estimate, built from a normalized payload and checked as a
// whole before anything is saved. The payload uses the Estimate's own stored units (whole cents, basis points and
// thousandths), so a value that cannot be stored exactly is refused rather than rounded. Rows are built with the same
// model functions as the single edits, then compared with what was sent, so no text is trimmed or cleared on the way.
// No template rows are seeded. The job, its customer details and the Estimate are saved together by the caller as
// revision 1.
//
// An item's allowance budget names the line that holds it, and the budget sent must equal that line exactly: the
// budget is kept as that line, never as a second copy of its numbers. A line's own allowance flag is separate and may
// appear on any line that is not customer-furnished. A customer-furnished item stays outside the contractor charge:
// every line on it is an explicit zero.

import { invalid } from './catalog.ts';
import {
  EstimateInputError,
  putCategory,
  putItem,
  importedScopeProblem,
  putLine,
  setDefaultMarkup,
  setEstimateTaxRate,
  type EstimateItem,
  type EstimateTemplate,
  type StructuredEstimate,
} from '../src/estimate/model.ts';
import { ProposalInputError, putProposalRow } from '../src/estimate/proposal.ts';
import { canonicalJson, type JobSnapshot } from '../src/jobs/revision.ts';

type Value = Record<string, unknown>;

const payloadKeys = { required: ['defaultMarkupBps', 'taxRateBps', 'categories', 'items', 'lines'], optional: ['exclusions'] };
const categoryKeys = { required: ['categoryId', 'code', 'name'], optional: [] };
const itemKeys = { required: ['itemId', 'categoryId', 'code', 'name'], optional: ['grouped', 'allowance', 'specification', 'allowanceBudget', 'customerFurnished'] };
const lineKeys = { required: ['lineId', 'itemId', 'name', 'unit', 'quantityThousandths', 'unitCostCents', 'markupBps', 'taxable'], optional: ['note', 'allowance', 'markupMicroPercent'] };
const budgetKeys = { required: ['lineId', 'quantityThousandths', 'unit', 'unitCostCents'], optional: [] };
const exclusionKeys = { required: ['rowId', 'text'], optional: ['costCents'] };

function isRecord(value: unknown): value is Value {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** An object with exactly these keys present. A missing key is never read as zero or empty. */
function record(value: unknown, where: string, keys: { required: string[]; optional: string[] }): Value {
  if (!isRecord(value)) invalid(where, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!keys.required.includes(key) && !keys.optional.includes(key)) invalid(`${where}.${key}`, 'is not a field the estimate import accepts');
  }
  for (const key of keys.required) if (!Object.hasOwn(value, key)) invalid(`${where}.${key}`, 'is required; send null for a value that is not known');
  return value;
}

function list(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) invalid(where, 'must be a list');
  return value;
}

function whole(value: unknown, where: string, nullable: boolean): number | null {
  if (value === null && nullable) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(where, `must be a whole number of at least 0${nullable ? ', or null' : ''}; it cannot be rounded`);
  }
  return value;
}

function exactMarkup(line: Value, where: string): number {
  if (line.markupBps !== null) invalid(`${where} markupMicroPercent`, 'is the line’s only markup: send markupBps null beside it');
  const value = line.markupMicroPercent;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(`${where} markupMicroPercent`, 'must be a whole number of millionths of a percent; it cannot be rounded');
  }
  return value;
}

function text(value: unknown, where: string): string {
  if (typeof value !== 'string') invalid(where, 'must be text');
  return value;
}

function bool(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') invalid(where, 'must be true or false');
  return value;
}

function only(value: unknown, where: string): true {
  if (value !== true) invalid(where, 'must be true when present');
  return true;
}

function unique(entries: Value[], key: string, where: string) {
  const seen = new Set<unknown>();
  for (const entry of entries) {
    if (seen.has(entry[key])) invalid(where, `${String(entry[key])} is listed twice`);
    seen.add(entry[key]);
  }
}

/** Apply one model edit, naming the row if it is refused. Range refusals keep their own code. */
function apply<T>(where: string, change: () => T): T {
  try {
    return change();
  } catch (error) {
    if (error instanceof EstimateInputError && error.code.startsWith('invalid_input:')) invalid(where, error.code.slice('invalid_input:'.length));
    if (error instanceof EstimateInputError && error.code.startsWith('unknown_')) invalid(where, `refers to ${error.code.replace(':', ' ')}, which is not in this import`);
    if (error instanceof ProposalInputError && error.code === 'invalid_input') invalid(where, error.message);
    throw error;
  }
}

function same(saved: unknown, sent: unknown, where: string) {
  if (canonicalJson(saved) !== canonicalJson(sent)) invalid(where, 'would not be saved exactly as sent (for example, text with spaces at either end or an empty specification); send it as it should be saved');
}

type SentBudget = { lineId: string; quantityThousandths: number; unit: string; unitCostCents: number };

function budget(value: unknown, where: string): SentBudget {
  const entry = record(value, where, budgetKeys);
  return {
    lineId: text(entry.lineId, `${where}.lineId`),
    quantityThousandths: whole(entry.quantityThousandths, `${where}.quantityThousandths`, false)!,
    unit: text(entry.unit, `${where}.unit`),
    unitCostCents: whole(entry.unitCostCents, `${where}.unitCostCents`, false)!,
  };
}

/**
 * Build the snapshot for a new job from the import input, or throw. `details` are the customer fields of the job.
 * Allowance budgets, their lines and customer-furnished items are checked here with the same rules every later edit
 * keeps; the caller still runs the whole-snapshot checks every saved job passes.
 */
export function buildImportedSnapshot(
  jobId: string,
  details: { customerName: string; customerPhone: string; siteLabel: string },
  payload: unknown,
  template: EstimateTemplate,
): JobSnapshot {
  const estimate = record(payload, 'estimate', payloadKeys);
  const categories = list(estimate.categories, 'estimate.categories').map((entry, index) => record(entry, `estimate.categories[${index}]`, categoryKeys));
  const items = list(estimate.items, 'estimate.items').map((entry, index) => record(entry, `estimate.items[${index}]`, itemKeys));
  const lines = list(estimate.lines, 'estimate.lines').map((entry, index) => record(entry, `estimate.lines[${index}]`, lineKeys));
  const exclusions = list(estimate.exclusions ?? [], 'estimate.exclusions').map((entry, index) => record(entry, `estimate.exclusions[${index}]`, exclusionKeys));
  if (lines.length === 0) invalid('estimate.lines', 'an imported estimate needs at least one line');
  unique(categories, 'categoryId', 'estimate.categories');
  unique(items, 'itemId', 'estimate.items');
  unique(lines, 'lineId', 'estimate.lines');
  unique(exclusions, 'rowId', 'estimate.exclusions');

  let draft: StructuredEstimate = {
    jobId,
    templateId: template.id,
    templateName: template.name,
    taxApplied: false,
    taxRateBps: null,
    defaultMarkupBps: 0,
    categories: [],
    items: [],
    lines: [],
  };
  const markup = whole(estimate.defaultMarkupBps, 'estimate.defaultMarkupBps', false)!;
  draft = apply('estimate.defaultMarkupBps', () => setDefaultMarkup(draft, markup));
  const taxRate = whole(estimate.taxRateBps, 'estimate.taxRateBps', true);
  if (taxRate !== null && taxRate > 10_000) invalid('estimate.taxRateBps', 'must be from 0 to 10000 whole basis points, or null');
  draft = apply('estimate.taxRateBps', () => setEstimateTaxRate(draft, taxRate));

  for (const [index, category] of categories.entries()) {
    const where = `estimate.categories[${index}] ${String(category.categoryId)}`;
    const sent = { categoryId: text(category.categoryId, where), code: text(category.code, `${where} code`), name: text(category.name, `${where} name`) };
    draft = apply(where, () => putCategory(draft, sent));
    same(draft.categories.at(-1), sent, where);
  }

  const budgets = new Map<string, SentBudget>();
  const furnished = new Set<string>();
  for (const [index, item] of items.entries()) {
    const where = `estimate.items[${index}] ${String(item.itemId)}`;
    const sent: EstimateItem = {
      itemId: text(item.itemId, where), categoryId: text(item.categoryId, `${where} categoryId`), code: text(item.code, `${where} code`), name: text(item.name, `${where} name`),
    };
    if (Object.hasOwn(item, 'grouped')) sent.grouped = bool(item.grouped, `${where} grouped`);
    if (Object.hasOwn(item, 'allowance')) sent.allowance = bool(item.allowance, `${where} allowance`);
    if (Object.hasOwn(item, 'specification')) sent.specification = item.specification === null ? null : text(item.specification, `${where} specification`);
    draft = apply(where, () => putItem(draft, sent));
    if (Object.hasOwn(item, 'allowanceBudget')) {
      if (sent.allowance !== true) invalid(`${where} allowanceBudget`, 'needs the item to be an allowance (allowance: true)');
      budgets.set(sent.itemId, budget(item.allowanceBudget, `${where} allowanceBudget`));
    }
    if (Object.hasOwn(item, 'customerFurnished')) {
      only(item.customerFurnished, `${where} customerFurnished`);
      furnished.add(sent.itemId);
    }
    same(draft.items.at(-1), sent, where);
  }

  const flagged = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const where = `estimate.lines[${index}] ${String(line.lineId)}`;
    const sent = {
      lineId: text(line.lineId, where),
      itemId: text(line.itemId, `${where} itemId`),
      name: text(line.name, `${where} name`),
      unit: text(line.unit, `${where} unit`),
      note: Object.hasOwn(line, 'note') ? text(line.note, `${where} note`) : '',
      quantityThousandths: whole(line.quantityThousandths, `${where} quantityThousandths`, true),
      unitCostCents: whole(line.unitCostCents, `${where} unitCostCents`, true),
      markupBps: whole(line.markupBps, `${where} markupBps`, true),
      taxable: bool(line.taxable, `${where} taxable`),
      // An exact line rate finer than a basis point is the line's one rate; markupBps is null beside it.
      ...(Object.hasOwn(line, 'markupMicroPercent') ? { markupMicroPercent: exactMarkup(line, where) } : {}),
    };
    draft = apply(where, () => putLine(draft, sent));
    const saved = draft.lines.at(-1)!;
    same(saved, { ...sent, categoryId: saved.categoryId, manualCostCents: null, link: 'calculated' }, where);
    if (Object.hasOwn(line, 'allowance')) {
      only(line.allowance, `${where} allowance`);
      flagged.add(sent.lineId);
    }
  }
  for (const [itemId, sent] of budgets) {
    const where = `estimate.items ${itemId} allowanceBudget`;
    const line = draft.lines.find(({ lineId }) => lineId === sent.lineId);
    if (!line || line.itemId !== itemId) invalid(`${where}.lineId`, `must name a line on item ${itemId}`);
    if (!flagged.has(sent.lineId)) invalid(`${where}.lineId`, `names line ${sent.lineId}, which must be marked allowance: true`);
    if (line.quantityThousandths !== sent.quantityThousandths || line.unit !== sent.unit || line.unitCostCents !== sent.unitCostCents) {
      invalid(where, `must equal line ${sent.lineId}'s quantity, unit and unit cost; the budget is kept as that line, so a budget that differs from it cannot be saved`);
    }
  }
  draft = {
    ...draft,
    items: draft.items.map((item) => {
      const allowanceBudget = budgets.get(item.itemId);
      if (allowanceBudget) return { ...item, allowanceBudget: { lineId: allowanceBudget.lineId } };
      return furnished.has(item.itemId) ? { ...item, customerFurnished: true } : item;
    }),
    lines: draft.lines.map((line) => flagged.has(line.lineId) ? { ...line, allowance: true } : line),
  };
  const conflict = importedScopeProblem(draft);
  if (conflict) invalid('estimate', conflict);

  for (const [index, row] of exclusions.entries()) {
    const where = `estimate.exclusions[${index}] ${String(row.rowId)}`;
    const rowId = text(row.rowId, where);
    const rowText = text(row.text, `${where} text`);
    const costCents = Object.hasOwn(row, 'costCents') ? whole(row.costCents, `${where} costCents`, true) : undefined;
    draft = apply(where, () => putProposalRow(draft, 'exclusions', rowId, rowText, costCents) as StructuredEstimate);
  }

  return {
    jobId,
    customerName: details.customerName,
    customerPhone: details.customerPhone,
    siteLabel: details.siteLabel,
    templateId: template.id,
    draft,
    documents: [],
  };
}
