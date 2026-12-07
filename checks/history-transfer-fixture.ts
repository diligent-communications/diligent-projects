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

/** The four filed originals the gross-only Cedar history refers to; Draw 1 and Draw 2's earlier version have none. */
export const grossOnlyFiles = ['d2', 'd3', 'd3-v1', 'd3-v2'] as const;

/**
 * The same Cedar Draws carried from a gross archive: Draw 1 has no original in the source records and no tax split,
 * Draw 2 has its original but no tax split and an earlier version with no file, and Draw 3 is complete. Every gross
 * figure, approval and the draft are as in `cedarHistory`, so the ledger must come out the same to the cent.
 */
export function cedarGrossHistory(): Row {
  const history = cedarHistory();
  const [d1, d2] = history.draws;
  Object.assign(d1, {
    original: { unavailable: true, sourceRevision: 'synthetic-rev-d1', evidence: 'Synthetic gross archive, Draw 1 row' },
    subtotalCents: null, taxCents: null,
  });
  Object.assign(d2, { subtotalCents: null, taxCents: null });
  d2.earlierVersions[0].original = { unavailable: true, sourceRevision: 'synthetic-rev-d2-v1', evidence: 'Synthetic revision log, Draw 2 first version' };
  return history;
}

export const pineJobId = 'pine-synthetic';
const pineLines = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'] as const;

/** The estimate.import input for the synthetic Pine job: eight fixed-price lines. */
export function pineEstimateImport(): Row {
  return {
    jobId: pineJobId, customerName: 'Synthetic Pine Customer', siteLabel: '200 Synthetic Pine Ln',
    estimate: {
      defaultMarkupBps: 2000, taxRateBps: 825,
      categories: [{ categoryId: 'c1', code: '01', name: 'Synthetic work' }],
      items: [{ itemId: 'i1', categoryId: 'c1', code: '01.1', name: 'Synthetic item' }],
      lines: pineLines.map((lineId) => line(lineId, 70000)),
    },
  };
}

const pineDraw = (n: number, submittedOn: string, entries: [string, number][], changeOrderIdsThen: string[], original: Row) => ({
  drawId: `pine-draw-${n}`, drawNumber: n, submittedOn, original,
  entries: entries.map(([lineId, currentCents]) => ({ lineId, currentCents })), contingencyRows: [],
  customerChargeCents: entries.reduce((total, [, cents]) => total + cents, 0), subtotalCents: null, taxCents: null, taxRateBps: null,
  changeOrderIdsThen, contingencyFundedThen: null, earlierVersions: [],
});

/**
 * A synthetic job carried with its basis unsettled, shaped like the item 540 source (invented figures): eight lines at
 * 100000 each; two change orders already billed inside line rows (the earlier with a source row link, the later shown
 * only by a frozen ledger debit and a coverage replay); every Draw gross-only with no tax facts; Draw 2's original kept,
 * the others missing (two older renders verify only as unsent captures, so they are not originals); six lines closed;
 * archived contract and Contingency figures including a negative roll-up and pending movements; and a saved draft with
 * five amounts past their lines' limits and no approval linked to them. Every billed cent is covered exactly once.
 */
export function pineHeldHistory(): Row {
  const missing = (n: number) => ({ unavailable: true, sourceRevision: `synthetic-pine-rev-${n}`,
    evidence: `Synthetic gross ledger, Pine Draw ${n}; two older renders verify only as unsent captures of an earlier revision` });
  const verbal = (who: string) => ({ method: 'verbal', recordedBy: `Synthetic office recorder ${who}`, signature: null, evidence: `Synthetic order register ${who}` });
  const closed = (lineId: string) => ({ sourceRef: `synthetic-closure-${lineId}`, evidence: `Synthetic line closure for ${lineId}` });
  return {
    taxBasis: 'line_amounts_include_tax', taxRateBps: null, sourceAcceptedOn: null, contingencyFundedCents: null,
    lines: pineLines.map((lineId) => ({ lineId, approvedCents: 100000, ...(['p1', 'p2', 'p4', 'p5', 'p6', 'p7'].includes(lineId) ? { closed: closed(lineId) } : {}) })),
    changeOrders: [
      { changeOrderId: 'co-early', number: 1, description: 'Synthetic earlier order', amountCents: 15000, taxable: null,
        approvedBy: 'Synthetic verbal approver A', approvedOn: '2026-04-20', attributedLineId: 'p1', costCode: null, approval: verbal('A'),
        billedOnLines: { basis: 'row_link', sourceRef: 'synthetic packet row link and billed-order list', evidence: 'Synthetic: Draw 2 row p1 links to the earlier order',
          rows: [{ drawId: 'pine-draw-2', lineId: 'p1', cents: 15000 }] } },
      { changeOrderId: 'co-gen-7f3a', number: 2, description: 'Synthetic later order', amountCents: 24000, taxable: null,
        approvedBy: 'Synthetic verbal approver B', approvedOn: '2026-06-20', attributedLineId: null, costCode: null, approval: verbal('B'),
        billedOnLines: { basis: 'ledger_coverage', sourceRef: 'synthetic frozen ledger debit and coverage replay',
          evidence: 'Synthetic: no row-link array; the frozen ledger debits the order and a replay from the frozen caps ties all of it to the Draw 3 overages',
          rows: [{ drawId: 'pine-draw-3', lineId: 'p2', cents: 9000 }, { drawId: 'pine-draw-3', lineId: 'p3', cents: 15000 }] } },
    ],
    draws: [
      pineDraw(1, '2026-03-15', [['p1', 60000], ['p2', 50000], ['p3', 40000], ['p4', 100000], ['p5', 100000]], [], missing(1)),
      pineDraw(2, '2026-05-15', [['p1', 55000], ['p6', 100000], ['p7', 100000]], ['co-early'], files.d2!.document),
      pineDraw(3, '2026-07-15', [['p2', 59000], ['p3', 75000], ['p8', 100000]], ['co-early', 'co-gen-7f3a'], missing(3)),
    ],
    draft: { drawId: 'pine-draw-4', entries: [['p4', 1000], ['p5', 2000], ['p6', 3000], ['p7', 4000], ['p8', 5000]].map(([lineId, currentCents]) => ({ lineId, currentCents })), contingencyRows: [] },
    archivedFigures: [
      { label: 'Archived contract total, never signed', cents: 839000, status: 'recorded', sourceRef: 'synthetic contract cover', evidence: 'Synthetic unsigned cover sheet' },
      { label: 'Opening Contingency cover, additive calculation', cents: 40000, status: 'recorded', sourceRef: 'synthetic opening cover', evidence: 'Synthetic older cover sheet' },
      { label: 'Change orders debited against opening Contingency', cents: -39000, status: 'approved', sourceRef: 'synthetic order debits', evidence: 'Synthetic approved order debits' },
      { label: 'Latest frozen Contingency roll-up', cents: -6000, status: 'recorded', sourceRef: 'synthetic frozen roll-up', evidence: 'Synthetic latest roll-up' },
      { label: 'Finished-line releases not yet authorized', cents: 12000, status: 'pending', sourceRef: 'synthetic release log', evidence: 'Synthetic pending releases' },
      { label: 'Owner movement not yet authorized', cents: -3000, status: 'pending', sourceRef: 'synthetic owner movement', evidence: 'Synthetic pending owner movement' },
    ],
  };
}
