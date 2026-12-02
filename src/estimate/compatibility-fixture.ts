import { readEstimateDraft, type EstimateDraft, type LegacyEstimate } from './model.ts';

export function wholeUnits(thousandths: number | null | undefined): number | null | undefined {
  return thousandths == null ? thousandths : thousandths / 1000;
}

/** Synthetic pre-items storage fixture built from a whole-unit starter draft. */
export function legacyEstimateForTest(draft: EstimateDraft): LegacyEstimate {
  const { categories, items, defaultMarkupBps, lines, ...rest } = readEstimateDraft(draft);
  return {
    ...rest,
    lines: lines.map(({ itemId, quantityThousandths, markupBps, unitCostCents, ...line }) => {
      const quantity = quantityThousandths === null ? null : quantityThousandths / 1000;
      if (markupBps === null || unitCostCents === null || (quantity !== null && !Number.isSafeInteger(quantity))) {
        throw new Error('Legacy fixtures require explicit markup, unit cost and whole units');
      }
      return { ...line, quantity, markupBps, unitCostCents };
    }),
  };
}
