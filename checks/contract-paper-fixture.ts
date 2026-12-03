import { readFileSync } from 'node:fs';
import { jsPDF } from 'jspdf';
import type { Business } from '../src/billing/model.ts';
import { formatMoney } from '../src/draws/model.ts';
import { projectLine, type DraftLine } from '../src/estimate/model.ts';
import {
  contractPaper,
  contractPaperIdentity,
  type ContractAllowance,
  type ContractPaperInput,
  type ContractPaperWording,
} from '../src/documents/contract-paper.ts';
import type { PaperDescription, PaperSection } from '../src/documents/paper.ts';
import { renderPaper } from '../src/documents/render-paper.ts';

const scriptFont = readFileSync(new URL('../src/documents/fonts/AlexBrush-Regular.ttf', import.meta.url));

export const syntheticContractBusiness: Business = {
  name: 'Sample Builder Co.',
  address: '9 Sample Road, Sampletown, WA',
  phone: '',
  email: '',
  website: '',
  signerName: 'Avery Sample',
  signerTitle: 'Owner',
  contractorRegistrationNumber: 'SYNBLDR*001AB',
  contractorRegistrationExpirationDate: '2027-12-31',
  contractorBondOrDepositCents: 30_000_00,
};

type LoadedContractWording = {
  terms: NonNullable<ContractPaperWording['terms']>;
  defectNotice: NonNullable<ContractPaperWording['defectNotice']>;
  customerNotice: NonNullable<ContractPaperWording['customerNotice']>;
};

export const syntheticContractWording: LoadedContractWording = {
  terms: {
    sample: false,
    body: [
      '1. Synthetic Fixture Terms (Not Real Legal Wording). This synthetic paragraph exercises single-page agreement terms layout between Sample Builder Co. and the sample owners for the Cedar Lane addition.',
      '2. Synthetic Scope and Changes. Work follows the attached accepted proposal. Any agreed changes are documented in writing before work proceeds.',
      '3. Synthetic Progress Billing. Progress applications reflect completed work and approved allowances as described on page 1 and in the attached proposal.',
      '4. Synthetic Site Access and Coordination. Owners provide reasonable site access and timely fixture selections so scheduled trades can proceed without delay.',
    ].join('\n\n'),
  },
  defectNotice: {
    sample: false,
    title: 'Construction defect notice',
    citation: 'RCW 64.50.050',
    body: [
      'SYNTHETIC PLACEHOLDER TEXT ONLY — NOT REAL STATUTORY WORDING.',
      'THIS CONSPICUOUS NOTICE BLOCK EXERCISES THE WASHINGTON CONSTRUCTION DEFECT NOTICE LAYOUT (RCW 64.50.050). REAL INSTALLATIONS LOAD APPROVED PRIVATE STATUTORY WORDING IN SETTINGS BEFORE PREPARING A CUSTOMER-READY AGREEMENT.',
    ].join('\n\n'),
  },
  customerNotice: {
    sample: false,
    title: 'Notice to Customer',
    citation: 'Contractor registration disclosure / RCW 18.27.114',
    body: [
      'Synthetic placeholder disclosure text only — not real Washington L&I wording. This block exercises the Notice to Customer layout, registration fields above, and receipt signature below.',
      'Real installations load approved disclosure wording in Settings > Documents and fill registration details in Settings > Business before preparing a customer-ready contract packet.',
    ].join('\n\n'),
    note: 'Synthetic fixture note: keep a signed copy with the project records.',
  },
};

export const syntheticLongWording: LoadedContractWording = {
  terms: {
    sample: false,
    body: Array.from({ length: 44 }, (_, index) =>
      `${index + 1}. Synthetic Agreement Clause ${index + 1} (Fixture Only). `
      + 'This synthetic clause tests multi-page prose wrapping, paragraph breaks, continuation headers, '
      + 'and unbroken signature placement across US Letter pages without shrinking body text or colliding with page footers. '
      + 'It contains no real legal terms and exists solely to verify long-document pagination for Cedar Lane addition.',
    ).join('\n\n'),
  },
  defectNotice: {
    sample: false,
    title: 'Construction defect notice',
    citation: 'RCW 64.50.050',
    body: Array.from({ length: 6 }, (_, index) =>
      `SYNTHETIC CONSPICUOUS PARAGRAPH ${index + 1} (NOT REAL STATUTORY TEXT): `
      + 'THIS PLACEHOLDER EXERCISES CONSPICUOUS BOLD BOXED FORMATTING FOR THE WASHINGTON CONSTRUCTION DEFECT NOTICE SO LONG STATUTORY LANGUAGE REMAINS CLEARLY LEGIBLE.',
    ).join('\n\n'),
  },
  customerNotice: {
    sample: false,
    title: 'Notice to Customer',
    citation: 'Contractor registration disclosure / RCW 18.27.114',
    body: Array.from({ length: 18 }, (_, index) =>
      `Synthetic disclosure paragraph ${index + 1} (fixture only — not real L&I text). `
      + 'This extended placeholder verifies that a full-length Notice to Customer wraps cleanly across continuation pages '
      + 'while keeping the receipt acknowledgement statement and customer signature block together on the final notice page.',
    ).join('\n\n'),
    note: 'Synthetic fixture note: statutory disclosure wording is loaded locally per install.',
  },
};

export const syntheticAllowances: readonly ContractAllowance[] = [
  {
    id: 'allow-tile',
    name: 'Tile',
    description: 'Tile material for the bath floor and shower walls',
    includedBudgetCents: 320_000,
    pricingBasis: 'cost_plus_markup_and_tax',
  },
  {
    id: 'allow-plumbing',
    name: 'Plumbing fixtures',
    description: 'Faucets, shower trim and bath fixtures',
    includedBudgetCents: 240_000,
    pricingBasis: 'cost_plus_markup_and_tax',
  },
  {
    id: 'allow-lighting',
    name: 'Lighting fixtures',
    description: 'Decorative fixtures for the rooms in scope',
    includedBudgetCents: 150_000,
    pricingBasis: 'cost_plus_markup_and_tax',
  },
];

/** Builds a standalone immutable synthetic Accepted Proposal PaperDescription matching the approved drawing. */
export function syntheticAcceptedProposal(options: {
  projectName?: string;
  acceptedDateLabel?: string;
  fixedScopeCents?: number;
  allowances?: readonly ContractAllowance[];
  multiPage?: boolean;
  includeTableSection?: boolean;
} = {}): PaperDescription {
  const projectName = options.projectName ?? 'Cedar Lane addition';
  const acceptedDateLabel = options.acceptedDateLabel ?? 'December 2, 2026';
  const allowances = options.allowances ?? syntheticAllowances;
  const fixedScopeCents = options.fixedScopeCents ?? 6_166_000;
  const startingPriceCents = fixedScopeCents + allowances.reduce((sum, item) => sum + item.includedBudgetCents, 0);

  const proposalBlocks = [
    { kind: 'subheading' as const, text: 'Scope and specifications' },
    {
      kind: 'copy' as const,
      text: 'Frame the addition, complete the mechanical rough-in and finish the new bath. Install the tile and fixtures listed in the selection schedule.',
    },
    { kind: 'subheading' as const, text: 'Pricing' },
    {
      kind: 'amount-rows' as const,
      rows: [
        { label: 'Fixed scope', amount: formatMoney(fixedScopeCents) },
        ...allowances.map((allowance) => ({
          label: `${allowance.name} allowance`,
          amount: formatMoney(allowance.includedBudgetCents),
        })),
        { label: 'Starting contract price', amount: formatMoney(startingPriceCents), emphasis: 'total' as const, ruleAbove: true },
      ],
    },
    { kind: 'subheading' as const, text: 'Work sequence' },
    { kind: 'copy' as const, text: 'Framing and rough-in first, then bath finishes and final walkthrough.' },
    { kind: 'subheading' as const, text: 'Exclusions and owner responsibilities' },
    {
      kind: 'copy' as const,
      text: 'Landscaping is outside this scope. Owners provide the freestanding bath mirror, and installation is included where listed.',
    },
    ...(options.multiPage
      ? [
          { kind: 'subheading' as const, text: 'Detailed synthetic specification notes' },
          {
            kind: 'copy' as const,
            text: Array.from({ length: 18 }, (_, i) =>
              `Synthetic specification note ${i + 1}: This fixture entry confirms that a multi-page attached accepted proposal flows cleanly behind the Washington notices with continuous packet page numbering.`,
            ).join('\n\n'),
          },
        ]
      : []),
  ];

  const sections: PaperSection[] = [
    {
      kind: 'flow',
      sectionLabel: 'Accepted proposal',
      continuationTitle: 'Accepted proposal (continued)',
      header: {
        title: 'Accepted proposal',
        detail: { text: `${projectName} / ${acceptedDateLabel}`, face: 'plain' },
      },
      footer: { left: `${syntheticContractBusiness.name} / ${projectName}`, center: '' },
      blocks: proposalBlocks,
    },
  ];

  if (options.includeTableSection) {
    sections.push({
      kind: 'table-pages',
      header: {
        title: 'Accepted proposal schedule',
        detail: { text: `${projectName} / ${acceptedDateLabel}`, face: 'plain' },
      },
      footer: { left: syntheticContractBusiness.name, center: projectName, right: 'Accepted proposal' },
      columns: [
        { heading: 'ITEM', width: 416, kind: 'text' },
        { heading: 'AMOUNT', width: 140, kind: 'money', bold: true },
      ],
      groups: [
        {
          band: 'Synthetic breakdown',
          rows: [
            { cells: ['Fixed scope', fixedScopeCents] },
            ...allowances.map((a) => ({ cells: [`${a.name} allowance`, a.includedBudgetCents] })),
          ],
        },
      ],
      totals: { cells: ['Starting contract price', startingPriceCents], size: 8 },
    });
  }

  return {
    layout: { name: 'synthetic-proposal-fixture', version: 1 },
    page: { size: 'letter', direction: 'upright' },
    letterhead: {
      name: syntheticContractBusiness.name,
      address: syntheticContractBusiness.address,
      phone: syntheticContractBusiness.phone,
      email: syntheticContractBusiness.email,
    },
    title: 'Accepted proposal',
    shortName: 'Accepted proposal',
    subject: projectName,
    blocks: [],
    sections,
  };
}

export function fixedPriceContractInput(overrides: Partial<ContractPaperInput> = {}): ContractPaperInput {
  return {
    business: syntheticContractBusiness,
    project: {
      jobId: 'SYN-CEDAR-203',
      projectName: 'Cedar Lane addition',
      owners: 'Jordan and Alex Sample',
      siteLabel: '100 Sample Lane, Sampletown, WA',
      overview: 'We\u2019ll build the addition and finish the new bath as described in the attached proposal. The fixed scope includes framing, mechanical rough-in, installation and finish work.',
      acceptedDate: '2026-12-02',
    },
    pricing: {
      kind: 'fixed_price',
      fixedScopeCents: 6_166_000,
      startingContractPriceCents: 6_876_000,
      allowances: syntheticAllowances,
    },
    wording: syntheticContractWording,
    attachedProposal: syntheticAcceptedProposal(),
    ...overrides,
  };
}

export function costPlusContractInput(overrides: Partial<ContractPaperInput> = {}): ContractPaperInput {
  return {
    business: syntheticContractBusiness,
    project: {
      jobId: 'SYN-CEDAR-CP-203',
      projectName: 'Cedar Lane addition',
      owners: 'Jordan and Alex Sample',
      siteLabel: '100 Sample Lane, Sampletown, WA',
      overview: 'The attached proposal describes the addition and new bath, including framing, mechanical rough-in, installation and finish work.',
      acceptedDate: '2026-12-02',
    },
    pricing: {
      kind: 'cost_plus',
      planningEstimateCents: 6_876_000,
      agreedFeeBps: 1800,
    },
    wording: syntheticContractWording,
    attachedProposal: syntheticAcceptedProposal(),
    ...overrides,
  };
}

/** Derives reconciled fixed scope + allowance budgets directly from synthetic estimate lines via projectLine. */
export function estimateDerivedContractInput(): ContractPaperInput {
  const defaultMarkupBps = 2000;
  const taxRateBps = 825;
  const makeLine = (lineId: string, name: string, unitCostCents: number): DraftLine => ({
    lineId,
    itemId: `item-${lineId}`,
    categoryId: 'cat-1',
    name,
    unit: 'ls',
    quantityThousandths: 1000,
    unitCostCents,
    manualCostCents: null,
    markupBps: null,
    taxable: true,
    link: 'calculated',
    note: '',
  });
  const fixedLine = projectLine(makeLine('fixed-framing', 'Framing & finish scope', 4_746_728), defaultMarkupBps, taxRateBps);
  const tileLine = projectLine(makeLine('allow-tile', 'Tile', 200_000), defaultMarkupBps, taxRateBps);
  const plumbingLine = projectLine(makeLine('allow-plumbing', 'Plumbing fixtures', 150_000), defaultMarkupBps, taxRateBps);
  const allowances: ContractAllowance[] = [
    {
      id: tileLine.lineId,
      name: 'Tile',
      description: 'Tile material priced from synthetic estimate ($2,000 raw + 20% MU + 8.25% tax)',
      includedBudgetCents: tileLine.totalCents!,
      pricingBasis: 'cost_plus_markup_and_tax',
    },
    {
      id: plumbingLine.lineId,
      name: 'Plumbing fixtures',
      description: 'Plumbing fixtures priced from synthetic estimate ($1,500 raw + 20% MU + 8.25% tax)',
      includedBudgetCents: plumbingLine.totalCents!,
      pricingBasis: 'cost_plus_markup_and_tax',
    },
  ];
  const fixedScopeCents = fixedLine.totalCents!;
  const startingContractPriceCents = fixedScopeCents + allowances.reduce((sum, a) => sum + a.includedBudgetCents, 0);
  return fixedPriceContractInput({
    pricing: {
      kind: 'fixed_price',
      fixedScopeCents,
      startingContractPriceCents,
      allowances,
    },
    attachedProposal: syntheticAcceptedProposal({ fixedScopeCents, allowances }),
  });
}

export function longContractInput(): ContractPaperInput {
  const manyAllowances: ContractAllowance[] = Array.from({ length: 10 }, (_, index) => ({
    id: `allow-${index + 1}`,
    name: `Synthetic allowance category ${index + 1}`,
    description: `Fixture material allowance ${index + 1} included on the starting contract pricing basis`,
    includedBudgetCents: 100_000 + index * 25_000,
    pricingBasis: 'cost_plus_markup_and_tax',
  }));
  const fixedScopeCents = 5_000_000;
  const startingContractPriceCents = fixedScopeCents + manyAllowances.reduce((sum, item) => sum + item.includedBudgetCents, 0);
  return fixedPriceContractInput({
    pricing: {
      kind: 'fixed_price',
      fixedScopeCents,
      startingContractPriceCents,
      allowances: manyAllowances,
    },
    wording: syntheticLongWording,
    attachedProposal: syntheticAcceptedProposal({ fixedScopeCents, allowances: manyAllowances, multiPage: true }),
  });
}

export function draftMissingSetupContractInput(): ContractPaperInput {
  return {
    business: {
      ...syntheticContractBusiness,
      contractorRegistrationNumber: null,
      contractorRegistrationExpirationDate: null,
      contractorBondOrDepositCents: null,
    },
    project: {
      jobId: 'SYN-DRAFT-203',
      owners: 'Jordan and Alex Sample',
      siteLabel: '100 Sample Lane, Sampletown, WA',
      overview: 'Synthetic draft project overview before acceptance and wording setup.',
      acceptedDate: null,
    },
    pricing: {
      kind: 'fixed_price',
      fixedScopeCents: 6_166_000,
      startingContractPriceCents: 6_876_000,
      allowances: syntheticAllowances,
    },
    wording: {
      terms: null,
      defectNotice: null,
      customerNotice: null,
    },
    attachedProposal: null,
    mode: 'draft',
  };
}

export function renderContractFixturePdf(paper: PaperDescription): Uint8Array {
  return renderPaper(jsPDF, paper, contractPaperIdentity(paper), scriptFont);
}

export function makeFixedPriceContractPaper() {
  return contractPaper(fixedPriceContractInput());
}

export function makeCostPlusContractPaper() {
  return contractPaper(costPlusContractInput());
}
