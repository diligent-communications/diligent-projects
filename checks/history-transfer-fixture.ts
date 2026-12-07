// Synthetic "Cedar" history for the Draw history transfer: an estimate, six filed originals and the plan's money matrix.
// Synthetic records only (records PLAN.md, section 9). Shared by the server and screen tests and the assembled checks.

import { createHash } from 'node:crypto';

type Row = Record<string, any>;

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export const cedarJobId = 'cedar-synthetic';

export const line = (lineId: string, unitCostCents: number, extra: Row = {}) => ({
  lineId, itemId: 'i1', name: `Synthetic ${lineId}`, unit: 'LS', quantityThousandths: 1000, unitCostCents, markupBps: null, taxable: true, ...extra,
});

/** Six synthetic filed originals: three current submissions and three earlier versions. */
export const files = Object.fromEntries(['d1', 'd2', 'd2-v1', 'd3', 'd3-v1', 'd3-v2'].map((name) => {
  const bytes = Buffer.from(`%PDF-1.4\n% Synthetic Cedar Draw original ${name}\n%%EOF\n`);
  return [name, { bytes, document: { fileName: `cedar-${name}.pdf`, mediaType: 'application/pdf', byteLength: bytes.length, sha256: sha(bytes) } }];
})) as Record<string, { bytes: Buffer; document: { fileName: string; mediaType: string; byteLength: number; sha256: string } }>;

const row = (rowId: string, amountCents: number, taxable: boolean) => ({ rowId, description: `Synthetic ${rowId}`, amountCents, taxable, attributedLineId: null, costCode: null });

/** The plan's money matrix. Rebuild would calculate roof at 649500; the source says 649499. */
export function cedarHistory(): Row {
  return {
    taxBasis: 'line_amounts_include_tax', taxRateBps: 825, sourceAcceptedOn: null, contingencyFundedCents: 200000,
    lines: [{ lineId: 'demo', approvedCents: 129900 }, { lineId: 'frame', approvedCents: 1299000 }, { lineId: 'roof', approvedCents: 649499 }, { lineId: 'permit', approvedCents: 50000 }],
    changeOrders: [{ changeOrderId: 'co1', number: 1, description: 'Synthetic added work', amountCents: 108250, taxable: true,
      approvedBy: 'Synthetic Cedar Customer', approvedOn: '2026-10-01', attributedLineId: null, costCode: null }],
    draws: [
      { drawId: 'draw-1', drawNumber: 1, submittedOn: '2026-09-15', original: files.d1!.document,
        entries: [{ lineId: 'demo', currentCents: 129900 }, { lineId: 'frame', currentCents: 400000, note: 'Synthetic framing to plate' }, { lineId: 'permit', currentCents: 50000 }],
        contingencyRows: [], customerChargeCents: 579900, subtotalCents: 539515, taxCents: 40385, taxRateBps: 825,
        changeOrderIdsThen: [], contingencyFundedThen: 200000, earlierVersions: [] },
      { drawId: 'draw-2', drawNumber: 2, submittedOn: '2026-10-15', original: files.d2!.document,
        entries: [{ lineId: 'frame', currentCents: 500000 }, { lineId: 'roof', currentCents: 200000 }, { lineId: 'co1', currentCents: 54125 }],
        contingencyRows: [row('r1', 40000, true)], customerChargeCents: 794125, subtotalCents: 733605, taxCents: 60520, taxRateBps: 825,
        changeOrderIdsThen: ['co1'], contingencyFundedThen: 200000,
        earlierVersions: [{ submittedOn: '2026-10-10', original: files['d2-v1']!.document, customerChargeCents: 780000 }] },
      { drawId: 'draw-3', drawNumber: 3, submittedOn: '2026-11-15', original: files.d3!.document,
        entries: [{ lineId: 'frame', currentCents: 399000 }, { lineId: 'roof', currentCents: 300000 }],
        contingencyRows: [row('r2', 25000, false)], customerChargeCents: 724000, subtotalCents: 670727, taxCents: 53273, taxRateBps: 825,
        changeOrderIdsThen: ['co1'], contingencyFundedThen: 200000,
        earlierVersions: [
          { submittedOn: '2026-11-05', original: files['d3-v1']!.document, customerChargeCents: null },
          { submittedOn: '2026-11-10', original: files['d3-v2']!.document, customerChargeCents: null },
        ] },
    ],
    draft: { drawId: 'draw-4', entries: [{ lineId: 'roof', currentCents: 149499 }, { lineId: 'co1', currentCents: 54125 }], contingencyRows: [row('r3', 10000, true)] },
  };
}

/** The estimate.import input for the synthetic Cedar job. */
export function cedarEstimateImport(): Row {
  return {
    jobId: cedarJobId, customerName: 'Synthetic Cedar Customer', siteLabel: '100 Synthetic Cedar Ln',
    estimate: {
      defaultMarkupBps: 2000, taxRateBps: 825,
      categories: [{ categoryId: 'c1', code: '01', name: 'Synthetic work' }],
      items: [{ itemId: 'i1', categoryId: 'c1', code: '01.1', name: 'Synthetic item' }],
      lines: [line('demo', 100000), line('frame', 1000000), line('roof', 500000), line('permit', 50000, { markupBps: 0, taxable: false })],
    },
  };
}
