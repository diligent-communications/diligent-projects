import { readFileSync } from 'node:fs';
import { jsPDF } from 'jspdf';
import type { Business } from '../src/billing/model.ts';
import { applyEstimateEdit } from '../src/estimate/estimate-input.ts';
import {
  deriveDraft,
  freezeTemplate,
  setQuantity,
  type EstimateDraft,
  type EstimateTemplate,
} from '../src/estimate/model.ts';
import {
  putProposalRow,
  setProposalOverview,
  setProposalPlans,
  setProposalScheduleTemplate,
} from '../src/estimate/proposal.ts';
import {
  proposalPaper,
  proposalPaperIdentity,
  renderProposalPaper,
  type ProposalPaperDocument,
  type ProposalPaperInput,
} from '../src/documents/proposal-paper.ts';
import { buildPacket, type Packet } from '../src/jobs/packet.ts';
import type { JobSnapshot } from '../src/jobs/revision.ts';

const template = freezeTemplate(
  JSON.parse(readFileSync(new URL('../src/estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate,
);
const scriptFont = readFileSync(new URL('../src/documents/fonts/AlexBrush-Regular.ttf', import.meta.url));

export const syntheticProposalBusiness: Business = {
  name: 'Synthetic Builder Co.',
  address: '100 Mock Yard Lane, Sampletown, WA 98000',
  phone: '555-0100',
  email: 'papers@example-builder.invalid',
  website: 'www.example-builder.invalid',
  signerName: 'Avery Sample',
  signerTitle: 'Owner',
  // Install-local registration details must stay off the proposal letterhead.
  contractorRegistrationNumber: 'SYNBLDR*999XY',
  contractorRegistrationExpirationDate: '2028-12-31',
  contractorBondOrDepositCents: 30_000_00,
};

function buildBaseEstimateSnapshot(jobId: string, options: {
  taxRateBps?: number | null;
  includePreliminaryPending?: boolean;
  extraItemsPerCategory?: number;
} = {}): JobSnapshot {
  const { taxRateBps = 825, includePreliminaryPending = false, extraItemsPerCategory = 0 } = options;
  let draft: EstimateDraft = deriveDraft(template, jobId);
  draft = applyEstimateEdit(draft, { kind: 'taxRate', value: taxRateBps });
  draft = setQuantity(draft, 'exterior-doors', 2);

  // Category 1 (rough-carpentry): ungrouped priced item with specification
  draft = applyEstimateEdit(draft, {
    kind: 'putItem',
    entry: {
      itemId: 'framing',
      name: 'Structural framing',
      specification: 'Frame interior partition walls and headers per marked-up framing details.',
    },
  });

  // Category 2 (flooring): grouped item (internal breakdown stays off customer paper)
  draft = applyEstimateEdit(draft, {
    kind: 'putItem',
    entry: {
      itemId: 'flooring-and-doors',
      name: 'Demonstration panel package',
      grouped: true,
      specification: 'Furnish and fit the interior flooring and exterior door package with sample edge profile.',
    },
  });

  // Category 2: included allowance item (tax-inclusive budget already included in contract total)
  draft = applyEstimateEdit(draft, {
    kind: 'putItem',
    entry: {
      itemId: 'fixture-allowance',
      categoryId: 'flooring',
      code: '0930',
      name: 'Plumbing fixtures',
      allowance: true,
      specification: 'Faucets, shower trim, and bath hardware selected by owner from showroom schedule.',
    },
  });
  draft = applyEstimateEdit(draft, {
    kind: 'putLine',
    entry: {
      lineId: 'fixture-allowance-mat',
      itemId: 'fixture-allowance',
      name: 'Fixture material budget',
      unit: 'lot',
      quantityThousandths: 1000,
      unitCostCents: 200_000,
      markupBps: 2000,
      taxable: true,
    },
  });

  // Category 2: known entered $0.00 item (distinct from pending)
  draft = applyEstimateEdit(draft, {
    kind: 'putItem',
    entry: {
      itemId: 'zero-transition',
      categoryId: 'flooring',
      code: '0940',
      name: 'Floor transition strip',
      specification: 'Matched threshold strip included at no additional charge.',
    },
  });
  draft = applyEstimateEdit(draft, {
    kind: 'putLine',
    entry: {
      lineId: 'zero-transition-line',
      itemId: 'zero-transition',
      name: 'Threshold strip',
      unit: 'lot',
      quantityThousandths: 1000,
      unitCostCents: 0,
      markupBps: 0,
      taxable: true,
    },
  });

  // Category 2: priced installation line for customer-furnished tile (installation separate from supply)
  draft = applyEstimateEdit(draft, {
    kind: 'putItem',
    entry: {
      itemId: 'tile-install',
      categoryId: 'flooring',
      code: '0950',
      name: 'Install customer-furnished tile',
      specification: 'Set, grout, and seal owner-furnished bath floor tile over prepared substrate.',
    },
  });
  draft = applyEstimateEdit(draft, {
    kind: 'putLine',
    entry: {
      lineId: 'tile-install-labor',
      itemId: 'tile-install',
      name: 'Tile setting labor',
      unit: 'sqft',
      quantityThousandths: 120_000,
      unitCostCents: 1_200,
      markupBps: 1500,
      taxable: true,
    },
  });

  if (includePreliminaryPending) {
    // Unpriced item (missing unit cost)
    draft = applyEstimateEdit(draft, {
      kind: 'putItem',
      entry: {
        itemId: 'pending-millwork',
        categoryId: 'flooring',
        code: '0960',
        name: 'Custom cabinetry finish',
        specification: 'Confirm stain and door profile pricing before acceptance.',
      },
    });
    draft = applyEstimateEdit(draft, {
      kind: 'putLine',
      entry: {
        lineId: 'pending-millwork-line',
        itemId: 'pending-millwork',
        name: 'Cabinet package',
        unit: 'lot',
        quantityThousandths: 1000,
        unitCostCents: null,
        markupBps: null,
        taxable: true,
      },
    });
    // Explicitly marked 0-line allowance (remains pending)
    draft = applyEstimateEdit(draft, {
      kind: 'putItem',
      entry: {
        itemId: 'pending-light-allowance',
        categoryId: 'flooring',
        code: '0970',
        name: 'Decorative lighting',
        allowance: true,
        specification: 'Allowance budget pending fixture schedule.',
      },
    });
  }

  // Category 3 (synthetic finish category)
  draft = applyEstimateEdit(draft, {
    kind: 'putCategory',
    entry: { categoryId: 'finish-hardware', code: '1000', name: 'Finish hardware' },
  });
  draft = applyEstimateEdit(draft, {
    kind: 'putItem',
    entry: {
      itemId: 'door-hardware',
      categoryId: 'finish-hardware',
      code: '1010',
      name: 'Interior hardware set',
      specification: 'Supply and fit lever handles, hinges, and door stops throughout scope.',
    },
  });
  draft = applyEstimateEdit(draft, {
    kind: 'putLine',
    entry: {
      lineId: 'door-hardware-line',
      itemId: 'door-hardware',
      name: 'Hardware package',
      unit: 'lot',
      quantityThousandths: 1000,
      unitCostCents: 45_000,
      markupBps: 1500,
      taxable: true,
    },
  });

  if (extraItemsPerCategory > 0) {
    const categories = [
      { categoryId: 'rough-carpentry', prefix: '06' },
      { categoryId: 'flooring', prefix: '09' },
      { categoryId: 'finish-hardware', prefix: '10' },
    ];
    for (const { categoryId, prefix } of categories) {
      for (let i = 1; i <= extraItemsPerCategory; i += 1) {
        const code = `${prefix}${String(20 + i).padStart(2, '0')}`;
        const itemId = `extra-${categoryId}-${i}`;
        const longSpec = i === 6
          ? [
              'Confirm synthetic alignment layout across all interior partition lines before fastening plates.',
              'Verify subfloor level tolerances, blocking locations for grab bars and shelving, and continuous backing behind finish trims.',
              'Coordinate rough openings with shop drawings prior to framing inspection so door jamb clearances hold uniform reveals.',
            ].join(' ')
          : `Confirm synthetic scope item ${code} placement and finish tolerances prior to installation.`;
        draft = applyEstimateEdit(draft, {
          kind: 'putItem',
          entry: {
            itemId,
            categoryId,
            code,
            name: `Additional synthetic scope ${code}`,
            specification: longSpec,
          },
        });
        draft = applyEstimateEdit(draft, {
          kind: 'putLine',
          entry: {
            lineId: `${itemId}-line`,
            itemId,
            name: `Scope line ${code}`,
            unit: 'lot',
            quantityThousandths: 1000,
            unitCostCents: 15_000 + i * 500,
            markupBps: 1000,
            taxable: true,
          },
        });
      }
    }
  }

  // Proposal sections: overview, exclusions (with typed amount, $0.00, and untyped), customer-furnished,
  // owner-supplied (with typed amount, $0.00, and untyped), owner obligations, schedule template, and plans.
  draft = setProposalOverview(
    draft,
    'Synthetic scope for a workshop remodel. Frame interior partitions, install flooring and door package, and complete finish hardware.',
  );
  draft = putProposalRow(draft, 'exclusions', 'excl-permit', 'Municipal engineering review fees', 125_000);
  draft = putProposalRow(draft, 'exclusions', 'excl-zero', 'Owner-retained salvage haul-off', 0);
  draft = putProposalRow(draft, 'exclusions', 'excl-untyped', 'Landscaping and exterior irrigation work.', null);
  draft = putProposalRow(
    draft,
    'customer_furnished',
    'cf-tile',
    'Bath floor tile and accent border \u2014 delivered to site prior to tile setting.',
  );
  draft = putProposalRow(draft, 'owner_paid', 'op-appliances', 'Appliance package purchased directly from vendor', 450_000);
  draft = putProposalRow(draft, 'owner_paid', 'op-zero', 'Owner-supplied garage shelving unit', 0);
  draft = putProposalRow(draft, 'owner_paid', 'op-untyped', 'Utility service transfer fees.', null);
  draft = putProposalRow(
    draft,
    'owner_obligations',
    'oo-access',
    'Provide weekday site access and clear driveway parking during work hours.',
  );
  draft = putProposalRow(
    draft,
    'owner_obligations',
    'oo-selections',
    'Approve allowance fixture selections at least two weeks before rough-in.',
  );
  draft = setProposalScheduleTemplate(draft, 'house-build-starter');
  draft = setProposalPlans(draft, ['doc-plan-a1', 'doc-plan-s2'], new Set(['doc-plan-a1', 'doc-plan-s2']));

  return {
    jobId,
    customerName: 'Jordan and Alex Sample',
    customerPhone: '555-0199',
    siteLabel: '240 Cedar Lane, Sampletown, WA',
    templateId: template.id,
    draft,
    documents: [
      { id: 'doc-plan-a1', name: 'A1.0-Floor-Plan.pdf', mediaType: 'application/pdf', byteLength: 4096, sha256: 'a'.repeat(64) },
      { id: 'doc-plan-s2', name: 'S2.1-Framing-Details.pdf', mediaType: 'application/pdf', byteLength: 8192, sha256: 'b'.repeat(64) },
    ],
  };
}

const sampleDatedSchedule: NonNullable<Packet['datedSchedule']> = [
  {
    phaseId: 'phase-prep',
    name: 'Site preparation',
    tasks: [
      { taskId: 't-layout', name: 'Set out work zones and floor protection', status: 'done', start: '2027-04-01', finish: '2027-04-02' },
    ],
  },
  {
    phaseId: 'phase-rough',
    name: 'Framing and rough-in',
    tasks: [
      { taskId: 't-frame', name: 'Frame interior partitions and door headers', status: 'confirmed', start: '2027-04-05', finish: '2027-04-08' },
    ],
  },
  {
    phaseId: 'phase-finish',
    name: 'Flooring and finish',
    tasks: [
      { taskId: 't-floor', name: 'Install flooring, doors, tile, and hardware', status: 'tentative', start: '2027-04-12', finish: '2027-04-16' },
    ],
  },
];

function buildLongDatedSchedule(): NonNullable<Packet['datedSchedule']> {
  const phases: NonNullable<Packet['datedSchedule']> = [];
  for (let p = 1; p <= 6; p += 1) {
    const tasks: NonNullable<Packet['datedSchedule']>[number]['tasks'] = [];
    const month = String(3 + p).padStart(2, '0');
    for (let t = 1; t <= 6; t += 1) {
      const dayStart = String(1 + (t - 1) * 3).padStart(2, '0');
      const dayEnd = String(2 + (t - 1) * 3).padStart(2, '0');
      tasks.push({
        taskId: `long-p${p}-t${t}`,
        name: `Phase ${p} scheduled milestone task ${t} \u2014 inspect and confirm completion`,
        status: p === 1 && t === 1 ? 'done' : t % 2 === 0 ? 'confirmed' : 'tentative',
        start: `2027-${month}-${dayStart}`,
        finish: `2027-${month}-${dayEnd}`,
      });
    }
    phases.push({ phaseId: `long-phase-${p}`, name: `Construction Phase ${p}`, tasks });
  }
  return phases;
}

export function ordinaryProposalInput(): ProposalPaperInput {
  const snapshot = buildBaseEstimateSnapshot('SYN-PROP-202');
  const packet = buildPacket(snapshot, 7, template);
  return {
    packet: { ...packet, datedSchedule: sampleDatedSchedule },
    business: syntheticProposalBusiness,
    projectName: 'Cedar Lane Workshop Remodel',
    date: '2026-12-02',
    mode: 'accepted',
  };
}

export function preliminaryProposalInput(): ProposalPaperInput {
  const snapshot = buildBaseEstimateSnapshot('SYN-PROP-PRELIM', { includePreliminaryPending: true });
  const packet = buildPacket(snapshot, 3, template);
  return {
    packet: { ...packet, datedSchedule: sampleDatedSchedule },
    business: syntheticProposalBusiness,
    projectName: 'Cedar Lane Workshop Remodel',
    date: '2026-12-02',
    mode: 'working',
  };
}

export function longProposalInput(): ProposalPaperInput {
  const snapshot = buildBaseEstimateSnapshot('SYN-PROP-LONG', { extraItemsPerCategory: 12 });
  const packet = buildPacket(snapshot, 11, template);
  return {
    packet: { ...packet, datedSchedule: buildLongDatedSchedule() },
    business: syntheticProposalBusiness,
    projectName: 'Cedar Lane Full Remodel Proposal',
    date: '2026-12-02',
    mode: 'accepted',
  };
}

export function templateOnlyMinimalProposalInput(): ProposalPaperInput {
  let draft: EstimateDraft = deriveDraft(template, 'SYN-PROP-MIN');
  draft = applyEstimateEdit(draft, { kind: 'taxRate', value: 0 });
  draft = setQuantity(draft, 'exterior-doors', 1);
  draft = setProposalScheduleTemplate(draft, 'house-build-starter');
  const snapshot: JobSnapshot = {
    jobId: 'SYN-PROP-MIN',
    customerName: 'Minimal Synthetic Owner',
    customerPhone: '',
    siteLabel: '50 Oak Lane, Sampletown, WA',
    templateId: template.id,
    draft,
    documents: [],
  };
  const packet = buildPacket(snapshot, 2, template);
  return {
    packet,
    business: syntheticProposalBusiness,
    date: '2026-12-02',
    mode: 'working',
  };
}

export function renderProposalFixturePdf(paper: ProposalPaperDocument): Uint8Array {
  return renderProposalPaper(jsPDF, paper, proposalPaperIdentity(paper), scriptFont);
}

export function makeOrdinaryProposalPaper(): ProposalPaperDocument {
  return proposalPaper(ordinaryProposalInput());
}

export function makePreliminaryProposalPaper(): ProposalPaperDocument {
  return proposalPaper(preliminaryProposalInput());
}

export function makeLongProposalPaper(): ProposalPaperDocument {
  return proposalPaper(longProposalInput());
}
