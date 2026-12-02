import type { DrawBook } from './model.ts';

/**
 * Synthetic Draws job for tests and the module preview. Every name here is invented;
 * nothing comes from a real customer, vendor or job.
 */
export function syntheticDrawBook(taxRateBps: number | null = 0): DrawBook {
  return {
    jobId: 'job-synthetic-1',
    amountsIncludeTax: true,
    taxRateBps,
    customerLabel: 'Sample Customer',
    jobLabel: '100 Synthetic Street',
    categories: [
      { categoryId: 'cat-site', name: 'Site work' },
      { categoryId: 'cat-frame', name: 'Framing' },
      { categoryId: 'cat-finish', name: 'Finishes' },
    ],
    lines: [
      {
        lineId: 'ln-foundation',
        taxable: true,
        categoryId: 'cat-site',
        label: 'Foundation',
        approvedCents: 1_000_000,
        markupBps: 2000,
        manualCostCents: null,
        overrideCostCents: null,
        done: false,
        costCode: '03-100',
      },
      {
        lineId: 'ln-walls',
        taxable: true,
        categoryId: 'cat-frame',
        label: 'Wall framing',
        approvedCents: 2_400_000,
        markupBps: 2000,
        manualCostCents: null,
        overrideCostCents: null,
        done: false,
        costCode: '06-100',
      },
      {
        lineId: 'ln-grading',
        taxable: true,
        categoryId: 'cat-site',
        label: 'Grading',
        approvedCents: 300_000,
        markupBps: 2000,
        manualCostCents: null,
        overrideCostCents: null,
        done: false,
        costCode: '31-200',
      },
      {
        lineId: 'ln-paint-a',
        taxable: true,
        categoryId: 'cat-finish',
        label: 'Paint',
        approvedCents: 450_000,
        markupBps: 2500,
        manualCostCents: null,
        overrideCostCents: null,
        done: false,
        costCode: '09-900',
      },
      {
        lineId: 'ln-paint-b',
        taxable: true,
        categoryId: 'cat-finish',
        label: 'Paint',
        approvedCents: 150_000,
        markupBps: 2500,
        manualCostCents: null,
        overrideCostCents: null,
        done: false,
        costCode: '09-910',
      },
    ],
    contingency: { label: 'Contingency', fundedCents: 500_000 },
    draws: [],
    bills: [],
  };
}

/** The mixed, tax-inclusive contract from the revised Draws example. */
export function syntheticMixedTaxBook(): DrawBook {
  const book = syntheticDrawBook(825);
  book.lines = [
    { ...book.lines[0]!, label: 'Materials', approvedCents: 129_900, taxable: true },
    { ...book.lines[1]!, label: 'Installation', approvedCents: 60_000, taxable: false },
  ];
  book.contingency.fundedCents = null;
  return book;
}
