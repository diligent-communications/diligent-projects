import {
  EstimateInputError, maxEstimateMarkupBps, maxEstimateMarkupMicroPercent, microPercentPerBasisPoint, moveCategory, moveItem, moveLine, parseManualCostCents, putCategory, putItem,
  putLine, readEstimateDraft, reconnect, removeCategory, removeItem, removeLine, renameEstimateCategory, renameEstimateItem,
  renameEstimateLine, setDefaultMarkup, setEstimateTaxRate, setEstimateTaxable, setManualCost, setQuantityThousandths, type EstimateDraft,
} from './model.ts';

export function parseEstimatePercent(raw: string): number | null {
  const text = raw.trim();
  if (text === '') return null;
  if (!/^\d+(?:\.\d{1,2})?%?$/.test(text)) throw new EstimateInputError('Enter a percent with up to two decimal places.');
  const [whole, fraction = ''] = text.replace(/%$/, '').split('.');
  const basisPoints = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(basisPoints) || basisPoints > maxEstimateMarkupBps) {
    throw new EstimateInputError('That markup is outside the range this estimate can store.');
  }
  return basisPoints;
}

/**
 * A line's own markup as typed: blank follows the default, up to two decimal places is whole basis points, and up to
 * six decimal places is an exact line rate in millionths of a percent.
 */
export function parseEstimateLineMarkup(raw: string): { markupBps: number | null } | { markupMicroPercent: number } {
  const text = raw.trim();
  if (text === '') return { markupBps: null };
  if (!/^\d+(?:\.\d{1,6})?%?$/.test(text)) throw new EstimateInputError('Enter a percent with up to six decimal places.');
  const [whole, fraction = ''] = text.replace(/%$/, '').split('.');
  const micro = Number(whole) * 1_000_000 + Number(fraction.padEnd(6, '0'));
  if (!Number.isSafeInteger(micro) || micro > maxEstimateMarkupMicroPercent) {
    throw new EstimateInputError('That markup is outside the range this estimate can store.');
  }
  return micro % microPercentPerBasisPoint === 0 ? { markupBps: micro / microPercentPerBasisPoint } : { markupMicroPercent: micro };
}

export function parseEstimateUnitCost(text: string): number | null {
  try {
    const value = text.trim().replace(/^\$/, '');
    const plain = /^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(value) ? value.replaceAll(',', '') : value;
    return parseManualCostCents(plain);
  } catch (error) {
    if (!(error instanceof EstimateInputError) || error.code === 'amount_out_of_range') throw error;
    throw new EstimateInputError('Enter a dollar amount with up to two decimal places.');
  }
}

export type EstimateEdit =
  | { kind: 'putCategory'; entry: Parameters<typeof putCategory>[1] }
  | { kind: 'putItem'; entry: Parameters<typeof putItem>[1] }
  | { kind: 'putLine'; entry: Parameters<typeof putLine>[1] }
  | { kind: 'renameCategory' | 'renameItem' | 'renameLine'; id: string; name: string }
  | { kind: 'moveCategory' | 'moveItem' | 'moveLine'; id: string; parent?: string; before: string | null }
  | { kind: 'removeCategory' | 'removeItem' | 'removeLine' | 'reconnect'; id: string }
  | { kind: 'quantity'; id: string; value: number | null }
  | { kind: 'manual'; id: string; value: number }
  | { kind: 'defaultMarkup'; value: number }
  | { kind: 'taxRate'; value: number | null }
  | { kind: 'taxable'; ids: readonly string[]; value: boolean };

/** The sheet uses the same model functions as the catalog, then sends its whole draft through sync. */
export function applyEstimateEdit(draft: EstimateDraft, edit: EstimateEdit): EstimateDraft {
  const estimate = readEstimateDraft(draft);
  switch (edit.kind) {
    case 'putCategory': return putCategory(estimate, edit.entry);
    case 'putItem': return putItem(estimate, edit.entry);
    case 'putLine': return putLine(estimate, edit.entry);
    case 'renameCategory': return renameEstimateCategory(estimate, edit.id, edit.name);
    case 'renameItem': return renameEstimateItem(estimate, edit.id, edit.name);
    case 'renameLine': return renameEstimateLine(draft, edit.id, edit.name);
    case 'moveCategory': return moveCategory(estimate, edit.id, edit.before);
    case 'moveItem': return moveItem(estimate, edit.id, edit.parent, edit.before);
    case 'moveLine': return moveLine(estimate, edit.id, edit.parent, edit.before);
    case 'removeCategory': return removeCategory(estimate, edit.id);
    case 'removeItem': return removeItem(estimate, edit.id);
    case 'removeLine': return removeLine(estimate, edit.id);
    case 'reconnect': return reconnect(draft, edit.id);
    case 'quantity': return setQuantityThousandths(draft, edit.id, edit.value);
    case 'manual': return setManualCost(draft, edit.id, edit.value);
    case 'defaultMarkup': return setDefaultMarkup(estimate, edit.value);
    case 'taxRate': return setEstimateTaxRate(estimate, edit.value);
    case 'taxable': return setEstimateTaxable(estimate, edit.ids, edit.value);
  }
}

export function estimateEditMessage(error: unknown) {
  if (!(error instanceof EstimateInputError)) return 'The edit could not be saved.';
  if (error.code === 'amount_out_of_range') return 'That amount is outside the range this estimate can store.';
  return error.message.replace(/^invalid_input:/, '');
}

/** A move operation takes the ID to place before. Undefined means the row is already at that edge. */
export function siblingPosition(ids: readonly string[], id: string, direction: -1 | 1): string | null | undefined {
  const index = ids.indexOf(id);
  if (index < 0 || !ids[index + direction]) return undefined;
  return direction === -1 ? ids[index - 1]! : ids[index + 2] ?? null;
}
