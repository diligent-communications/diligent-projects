import type { DrawBook } from './model.ts';

/**
 * Synthetic Draws job for tests and the module preview. Every name here is invented;
 * nothing comes from a real customer, vendor or job.
 */
export function syntheticDrawBook(taxRateBps: number | null = 0): DrawBook {
  return {
    jobId: 'job-synthetic-1',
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
