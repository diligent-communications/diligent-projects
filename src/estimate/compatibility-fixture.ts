import { formatQuantity, readEstimateDraft, type EstimateDraft, type LegacyEstimate, type StoredQuantity } from './model.ts';

export function wholeUnits(thousandths: StoredQuantity | undefined): number | null | undefined {
  if (thousandths == null) return thousandths;
  return typeof thousandths === 'string' ? Number(formatQuantity(thousandths)) : thousandths / 1000;
}

/** Synthetic pre-items storage fixture built from a whole-unit starter draft. */
export function legacyEstimateForTest(draft: EstimateDraft): LegacyEstimate {
  const { categories, items, defaultMarkupBps, taxRateBps, lines, ...rest } = readEstimateDraft(draft);
  return {
    ...rest,
    lines: lines.map(({ itemId, quantityThousandths, markupBps, unitCostCents, taxable, ...line }) => {
      const quantity = quantityThousandths === null ? null : Number(formatQuantity(quantityThousandths));
      if (markupBps === null || unitCostCents === null || (quantity !== null && !Number.isSafeInteger(quantity))) {
        throw new Error('Legacy fixtures require explicit markup, unit cost and whole units');
      }
      return { ...line, quantity, markupBps, unitCostCents };
    }),
  };
}
