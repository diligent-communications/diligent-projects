import type { Business } from '../billing/model.ts';
import { formatMoney, formatRate } from '../draws/model.ts';
import { sha256Hex } from '../draws/packet.ts';
import { approvedFormIssue, approvedFormName, noticeToCustomerForm, type ApprovedFormState } from './notice-form.ts';
import type { PaperDescription, PaperFlowBlock, PaperIdentity, PaperLogo, PaperSection } from './paper.ts';

export const contractPaperLayout = { name: 'contract-packet', version: 1 } as const;

export type ContractAllowance = {
  id: string;
  name: string;
  description?: string;
  /** Tax-and-markup-inclusive allowance budget already included in startingContractPriceCents. */
  includedBudgetCents: number;
  /** Confirms the allowance budget uses the same cost + agreed markup + applicable tax basis as the starting price. */
  pricingBasis: 'cost_plus_markup_and_tax';
};

export type ContractPricing =
  | {
      kind: 'fixed_price';
      /** Tax-and-markup-inclusive fixed scope excluding included allowance budgets, or null while incomplete. */
      fixedScopeCents: number | null;
      /** Tax-and-markup-inclusive starting contract price (fixedScopeCents + sum of included allowances), or null while incomplete. */
      startingContractPriceCents: number | null;
      allowances: readonly ContractAllowance[];
    }
  | {
      kind: 'cost_plus';
      /** Non-binding planning estimate from contractorChargeCents, never portrayed as a fixed price. */
      planningEstimateCents: number | null;
      /** Uniform estimate markup in basis points, when applicable. */
      agreedFeeBps?: number | null;
      /** Explicit fee description (for example when estimate lines carry different markups). */
      agreedFeeLabel?: string;
      /** Optional covered-costs reference; defaults to referring to the attached accepted proposal and contract terms. */
      coveredCostsNote?: string;
    };

export type ContractLoadedPaper = {
  body: string;
  title?: string;
  citation?: string;
  note?: string;
  sample?: boolean;
};

export type ContractPaperWording = {
  terms?: Pick<ContractLoadedPaper, 'body' | 'sample'> | null;
  defectNotice?: Pick<ContractLoadedPaper, 'body' | 'title' | 'citation' | 'sample'> | null;
  customerNotice?: ContractLoadedPaper | null;
};

export type ContractAttachedProposal =
  | Pick<PaperDescription, 'sections' | 'title' | 'shortName'>
  | { readonly kind: 'external' };

export type ContractPaperInput = {
  business: Business;
  logo?: PaperLogo;
  project: {
    jobId: string;
    /** Defaults to siteLabel when omitted or blank; freeze the rendered name when keeping the contract. */
    projectName?: string;
    owners: string;
    additionalOwnerName?: string;
    /** Defaults to true to print the optional additional owner line shown on the approved agreement. */
    includeAdditionalOwner?: boolean;
    siteLabel: string;
    overview?: string;
    /** ISO date (YYYY-MM-DD) when accepted, or null/omitted for a working draft. */
    acceptedDate?: string | null;
  };
  pricing: ContractPricing;
  wording?: ContractPaperWording;
  /** Supplied immutable proposal PaperDescription (or sections slice), or `{ kind: 'external' }` when composed externally. */
  attachedProposal?: ContractAttachedProposal | null;
  /** Optional custom receipt line for the Notice to Customer. */
  customerNoticeReceiptStatement?: string;
  /**
   * The install's copy of the approved L&I Notice to Customer original. When given, the original page replaces the
   * typed Notice to Customer section (the caller places it after the construction defect notice) and the typed
   * customer notice wording is no longer read. Left out, the earlier typed section is laid out as before.
   */
  noticeForm?: ApprovedFormState;
  mode?: 'accepted' | 'draft';
  /** When true, throws if draft state, sample wording, or missing required setup prevents customer-ready output. */
  requireCustomerReady?: boolean;
};

export type ContractPaperReadiness = {
  customerReady: boolean;
  draft: boolean;
  sample: boolean;
  issues: string[];
};

const longDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' });

export function formatIsoDate(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = new Date(`${trimmed}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === trimmed) {
      return longDate.format(parsed);
    }
  }
  return trimmed;
}

function assertWholeNonNegativeCents(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative whole number of cents.`);
  }
}

function resolveAgreedFee(pricing: Extract<ContractPricing, { kind: 'cost_plus' }>): string {
  const label = pricing.agreedFeeLabel?.trim();
  if (label) return label;
  if (pricing.agreedFeeBps != null) {
    if (!Number.isSafeInteger(pricing.agreedFeeBps) || pricing.agreedFeeBps < 0) {
      throw new Error('Cost-plus agreedFeeBps must be a non-negative whole number of basis points.');
    }
    return formatRate(pricing.agreedFeeBps);
  }
  return '';
}

function reconcilePricing(pricing: ContractPricing): { allowanceTotalCents: number } {
  if (pricing.kind === 'cost_plus') {
    if (pricing.planningEstimateCents !== null) {
      assertWholeNonNegativeCents(pricing.planningEstimateCents, 'Planning estimate');
    }
    resolveAgreedFee(pricing);
    return { allowanceTotalCents: 0 };
  }
  let allowanceTotal = 0n;
  for (const allowance of pricing.allowances) {
    if (!allowance.name.trim()) throw new Error('Each contract allowance must have a name.');
    if (allowance.pricingBasis !== 'cost_plus_markup_and_tax') {
      throw new Error(`Allowance "${allowance.name}" must use the cost_plus_markup_and_tax basis to reconcile with the starting price.`);
    }
    assertWholeNonNegativeCents(allowance.includedBudgetCents, `Allowance "${allowance.name}" budget`);
    allowanceTotal += BigInt(allowance.includedBudgetCents);
  }
  if (allowanceTotal > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Total included allowance budgets exceed supported range.');
  }
  const allowanceTotalCents = Number(allowanceTotal);
  const hasFixed = pricing.fixedScopeCents !== null;
  const hasStarting = pricing.startingContractPriceCents !== null;
  if (hasFixed !== hasStarting) {
    throw new Error('Fixed scope and starting contract price must either both be provided or both be null.');
  }
  if (hasFixed && hasStarting) {
    assertWholeNonNegativeCents(pricing.fixedScopeCents!, 'Fixed scope');
    assertWholeNonNegativeCents(pricing.startingContractPriceCents!, 'Starting contract price');
    if (BigInt(pricing.fixedScopeCents!) + allowanceTotal !== BigInt(pricing.startingContractPriceCents!)) {
      throw new Error(
        'Contract fixed scope and included allowance budgets must equal the starting contract price on the same pricing basis.',
      );
    }
  }
  return { allowanceTotalCents };
}

function attachedProposalSections(attached: ContractAttachedProposal | null | undefined): readonly PaperSection[] {
  if (!attached || 'kind' in attached) return [];
  return attached.sections ?? [];
}

function hasAttachedProposalInput(attached: ContractAttachedProposal | null | undefined): boolean {
  if (!attached) return false;
  if ('kind' in attached) return attached.kind === 'external';
  return Boolean(attached.sections?.length);
}

export function contractPaperReadiness(input: ContractPaperInput): ContractPaperReadiness {
  const issues: string[] = [];
  const acceptedDate = input.project.acceptedDate?.trim() ?? '';
  const draft = input.mode === 'draft' || !acceptedDate;
  if (draft) issues.push('Estimate is still a working draft and has not been accepted.');

  if (!input.business.name.trim()) issues.push('Business name is missing in Settings.');
  if (!input.project.owners.trim()) issues.push('Owner name is missing.');
  if (!input.project.siteLabel.trim()) issues.push('Project site address is missing.');

  if (input.pricing.kind === 'fixed_price') {
    if (input.pricing.fixedScopeCents === null || input.pricing.startingContractPriceCents === null) {
      issues.push('Contract pricing is incomplete.');
    }
  } else {
    if (!resolveAgreedFee(input.pricing)) {
      issues.push('Agreed contractor fee is missing.');
    }
  }

  const terms = input.wording?.terms;
  const defectNotice = input.wording?.defectNotice;
  const customerNotice = input.noticeForm === undefined ? input.wording?.customerNotice : undefined;
  const sample = Boolean(terms?.sample || defectNotice?.sample || customerNotice?.sample);

  if (!terms?.body.trim()) issues.push('Contract terms are not loaded in Settings > Documents.');
  else if (terms.sample) issues.push('Contract terms use sample wording and are not customer-ready.');

  if (!defectNotice?.body.trim()) issues.push('Construction defect notice (RCW 64.50.050) is not loaded in Settings > Documents.');
  else if (defectNotice.sample) issues.push('Construction defect notice uses sample wording and is not customer-ready.');

  if (input.noticeForm !== undefined) {
    const formIssue = approvedFormIssue(noticeToCustomerForm, input.noticeForm);
    if (formIssue) issues.push(formIssue);
  } else if (!customerNotice?.body.trim()) issues.push('Notice to Customer (RCW 18.27.114) is not loaded in Settings > Documents.');
  else if (customerNotice.sample) issues.push('Notice to Customer uses sample wording and is not customer-ready.');

  if (!input.business.contractorRegistrationNumber?.trim()) {
    issues.push('Contractor registration number is missing in Settings.');
  }
  if (!input.business.contractorRegistrationExpirationDate?.trim()) {
    issues.push('Registration expiration date is missing in Settings.');
  }
  if (input.business.contractorBondOrDepositCents == null) {
    issues.push('Bond or deposit amount is missing in Settings.');
  }

  if (!hasAttachedProposalInput(input.attachedProposal)) {
    issues.push('Accepted proposal is not attached.');
  }

  return {
    customerReady: issues.length === 0,
    draft,
    sample,
    issues,
  };
}

export function contractPaper(input: ContractPaperInput): PaperDescription {
  const { allowanceTotalCents } = reconcilePricing(input.pricing);
  if (input.business.contractorBondOrDepositCents != null) {
    assertWholeNonNegativeCents(input.business.contractorBondOrDepositCents, 'Contractor bond or deposit amount');
  }
  const readiness = contractPaperReadiness(input);
  if (input.requireCustomerReady && !readiness.customerReady) {
    throw new Error(`Contract paper is not customer-ready: ${readiness.issues.join(' ')}`);
  }

  const { business, logo, project, pricing, wording } = input;
  const projectName = project.projectName?.trim() || project.siteLabel.trim() || project.jobId;
  const owners = project.owners.trim();
  const siteLabel = project.siteLabel.trim();
  const overview = project.overview?.trim();
  const acceptedDate = formatIsoDate(project.acceptedDate);
  const attachedSections = attachedProposalSections(input.attachedProposal);
  const hasAttachedProposal = hasAttachedProposalInput(input.attachedProposal);
  const includeAdditionalOwner = project.includeAdditionalOwner ?? true;
  const additionalOwnerName = project.additionalOwnerName?.trim() ?? '';

  const headerLabel = readiness.customerReady
    ? undefined
    : readiness.sample
      ? 'SAMPLE \u2014 NOT FOR SIGNATURE'
      : 'DRAFT \u2014 NOT FOR SIGNATURE';
  const footerLeft = readiness.customerReady
    ? [business.name.trim(), projectName].filter(Boolean).join(' / ')
    : [readiness.sample ? 'Sample preview \u2014 not for signature' : 'Draft preview \u2014 not for signature', projectName]
      .filter(Boolean).join(' / ');
  const footer = { left: footerLeft, center: '' };

  const acceptedProposalLine = readiness.draft
    ? 'Working draft \u2014 not yet accepted'
    : `${acceptedDate} / ${hasAttachedProposal ? 'attached at the end' : 'not attached yet'}`;

  const coverBlocks: PaperFlowBlock[] = [
    {
      kind: 'facts',
      labelWidth: 122,
      rowGap: 8,
      rows: [
        { label: 'Owners', value: owners || 'Not entered' },
        { label: 'Project site', value: siteLabel || 'Not entered' },
        { label: 'Accepted proposal', value: acceptedProposalLine },
      ],
    },
  ];

  if (!readiness.customerReady) {
    coverBlocks.push({
      kind: 'banner',
      heading: readiness.sample
        ? 'Sample wording preview \u2014 not customer-ready'
        : 'Draft preview \u2014 complete setup before customer use',
      items: readiness.issues,
    });
  }

  coverBlocks.push(
    { kind: 'divider' },
    { kind: 'subheading', text: 'What we\u2019re building' },
    { kind: 'copy', text: overview || 'Work described in the attached accepted proposal.' },
  );

  if (pricing.kind === 'fixed_price') {
    const hasAllowances = pricing.allowances.length > 0;
    const summaryRows: Extract<PaperFlowBlock, { kind: 'amount-rows' }>['rows'] = hasAllowances
      ? [
          { label: 'Fixed scope', amount: formatMoney(pricing.fixedScopeCents) },
          { label: 'Allowance budgets included below', amount: formatMoney(allowanceTotalCents) },
          { label: 'Starting contract price', amount: formatMoney(pricing.startingContractPriceCents), emphasis: 'total', ruleAbove: true },
        ]
      : [
          { label: 'Fixed scope', amount: formatMoney(pricing.fixedScopeCents) },
          { label: 'Starting contract price', amount: formatMoney(pricing.startingContractPriceCents), emphasis: 'total', ruleAbove: true },
        ];
    coverBlocks.push({ kind: 'amount-rows', rows: summaryRows });
    coverBlocks.push({ kind: 'subheading', text: 'Allowances in your price' });
    if (hasAllowances) {
      coverBlocks.push(
        {
          kind: 'copy',
          text: 'These budgets are included in the starting price. When you make a selection, we\u2019ll show the cost and any charge or credit for that allowance.',
        },
        {
          kind: 'amount-rows',
          rows: pricing.allowances.map((allowance, index) => ({
            label: allowance.name.trim(),
            amount: formatMoney(allowance.includedBudgetCents),
            ...(allowance.description?.trim() ? { description: allowance.description.trim() } : {}),
            emphasis: 'strong' as const,
            ruleAbove: index === 0,
            ruleBelow: index < pricing.allowances.length - 1,
          })),
        },
        {
          kind: 'copy',
          text: 'Included budgets reflect cost plus agreed markup and applicable tax. Actual allowance cost is priced on the same basis; a lower cost is credited in full and a higher cost is charged in full.',
        },
      );
    } else {
      coverBlocks.push({
        kind: 'copy',
        text: 'No allowances are included in this agreement.',
        tone: 'muted',
      });
    }
  } else {
    const feeText = resolveAgreedFee(pricing);
    const planningValue = pricing.planningEstimateCents === null
      ? 'Not stated (not a fixed price)'
      : `${formatMoney(pricing.planningEstimateCents)} (planning estimate only, not a fixed price)`;
    const coveredCosts = pricing.coveredCostsNote?.trim()
      || 'See the attached accepted proposal and contract terms for covered costs.';
    coverBlocks.push(
      { kind: 'subheading', text: 'How this job is priced' },
      {
        kind: 'copy',
        text: 'The job is priced from the actual costs covered by the agreement plus the contractor fee agreed for this job.',
      },
      {
        kind: 'facts',
        labelWidth: 180,
        rowGap: 20,
        rows: [
          { label: 'Planning estimate', value: planningValue, ruled: true },
          { label: 'Agreed contractor fee', value: feeText, ruled: true },
          { label: 'Costs covered by this agreement', value: coveredCosts, ruled: true },
        ],
      },
      { kind: 'subheading', text: 'What goes with this agreement' },
      {
        kind: 'copy',
        text: hasAttachedProposal
          ? 'Terms and signatures, Washington notices and the accepted proposal follow this cover in this packet.'
          : 'Terms and signatures and Washington notices follow this cover in this packet.',
      },
    );
  }

  const coverTitle = pricing.kind === 'cost_plus' ? 'Cost-plus agreement' : 'Construction agreement';
  const coverSubtitle = pricing.kind === 'cost_plus'
    ? projectName
    : `${projectName} / ${pricing.allowances.length > 0 ? 'Fixed price with allowances' : 'Fixed price'}`;

  const coverSection: PaperSection = {
    kind: 'flow',
    sectionLabel: 'Agreement',
    continuationTitle: `${coverTitle} (continued)`,
    header: {
      title: coverTitle,
      ...(headerLabel ? { label: headerLabel } : {}),
      detail: { text: coverSubtitle, face: 'plain' },
    },
    footer,
    blocks: coverBlocks,
  };

  const signerCaption = [business.signerName.trim(), business.signerTitle.trim()].filter(Boolean).join(', ');
  const contractorCaption = [business.name.trim(), signerCaption].filter(Boolean).join(' \u00b7 ');
  const termsBody = wording?.terms?.body.trim() ?? '';
  const signatureNotice = readiness.customerReady
    ? undefined
    : 'NOT FOR SIGNATURE \u2014 Complete the missing setup listed on page 1 before preparing a customer-ready agreement.';

  const termsBlocks: PaperFlowBlock[] = [
    termsBody
      ? { kind: 'copy', text: termsBody, tone: 'body' }
      : {
          kind: 'banner',
          heading: 'Contract terms not loaded',
          items: ['Load approved contract terms in Settings > Documents before preparing a customer-ready agreement.'],
        },
    {
      kind: 'signatures',
      heading: 'Signatures',
      ...(signatureNotice ? { notice: signatureNotice } : {}),
      lines: [
        { label: 'Owner', ...(owners ? { caption: owners } : {}) },
        ...(includeAdditionalOwner
          ? [{ label: 'Additional owner, if applicable', ...(additionalOwnerName ? { caption: additionalOwnerName } : {}) }]
          : []),
        { label: 'Contractor', ...(contractorCaption ? { caption: contractorCaption } : {}) },
      ],
    },
  ];

  const termsSection: PaperSection = {
    kind: 'flow',
    sectionLabel: 'Terms and signatures',
    continuationTitle: 'Terms and signatures (continued)',
    header: {
      title: 'Terms and signatures',
      ...(headerLabel ? { label: headerLabel } : {}),
      detail: { text: projectName, face: 'plain' },
    },
    footer,
    blocks: termsBlocks,
  };

  const defectTitle = wording?.defectNotice?.title?.trim() || 'Construction defect notice';
  const defectCitation = wording?.defectNotice?.citation?.trim() || 'RCW 64.50.050';
  const defectBody = wording?.defectNotice?.body.trim() ?? '';
  const defectSection: PaperSection = {
    kind: 'flow',
    sectionLabel: 'Construction defect notice',
    continuationTitle: `${defectTitle} (continued)`,
    header: {
      title: defectTitle,
      ...(headerLabel ? { label: headerLabel } : {}),
      detail: { text: defectCitation, face: 'plain' },
    },
    footer,
    blocks: [
      defectBody
        ? { kind: 'copy', text: defectBody, tone: 'conspicuous', boxed: true }
        : {
            kind: 'banner',
            heading: 'Construction defect notice not loaded',
            items: ['Load the Washington construction defect notice (RCW 64.50.050) in Settings > Documents before preparing a customer-ready agreement.'],
          },
    ],
  };

  const customerNoticeTitle = wording?.customerNotice?.title?.trim() || 'Notice to Customer';
  const customerNoticeCitation = wording?.customerNotice?.citation?.trim()
    || 'Contractor registration disclosure / RCW 18.27.114';
  const customerNoticeBody = wording?.customerNotice?.body.trim() ?? '';
  const customerNoticeNote = wording?.customerNotice?.note?.trim() ?? '';
  const registrationNumber = business.contractorRegistrationNumber?.trim() ?? '';
  const registrationExpiration = formatIsoDate(business.contractorRegistrationExpirationDate);
  const bondAmount = business.contractorBondOrDepositCents == null
    ? ''
    : formatMoney(business.contractorBondOrDepositCents);

  const customerNoticeBlocks: PaperFlowBlock[] = [
    {
      kind: 'facts',
      labelWidth: 186,
      rowGap: 18,
      rows: [
        { label: 'Contractor registration number', value: registrationNumber, ruled: true },
        { label: 'Registration expiration date', value: registrationExpiration, ruled: true },
        { label: 'Bond or deposit amount', value: bondAmount, ruled: true },
      ],
    },
    customerNoticeBody
      ? { kind: 'copy', text: customerNoticeBody, tone: 'body' }
      : {
          kind: 'banner',
          heading: 'Notice to Customer wording not loaded',
          items: ['Load the Washington Notice to Customer (RCW 18.27.114) in Settings > Documents before preparing a customer-ready agreement.'],
        },
    ...(customerNoticeNote ? [{ kind: 'copy' as const, text: customerNoticeNote, tone: 'muted' as const }] : []),
    {
      kind: 'signatures',
      ...(signatureNotice ? { notice: signatureNotice } : {}),
      leadIn: input.customerNoticeReceiptStatement?.trim() || 'I have received a copy of this disclosure statement.',
      lines: [
        { label: 'Customer signature', ...(owners ? { caption: owners } : {}) },
      ],
    },
  ];

  const customerNoticeSection: PaperSection = {
    kind: 'flow',
    sectionLabel: 'Notice to Customer',
    continuationTitle: `${customerNoticeTitle} (continued)`,
    header: {
      title: customerNoticeTitle,
      ...(headerLabel ? { label: headerLabel } : {}),
      detail: { text: customerNoticeCitation, face: 'plain' },
    },
    footer,
    blocks: customerNoticeBlocks,
  };

  // With the approved original in use, a verified copy is placed by the composed packet as its own page. A missing or
  // unusable copy keeps a readiness page in its place on the draft, never a retyped notice.
  const noticeFormIssue = input.noticeForm === undefined ? undefined : approvedFormIssue(noticeToCustomerForm, input.noticeForm);
  const noticeFormSection: PaperSection | undefined = noticeFormIssue === undefined ? undefined : {
    kind: 'flow',
    sectionLabel: 'Notice to Customer',
    continuationTitle: 'Notice to Customer (continued)',
    header: {
      title: 'Notice to Customer',
      ...(headerLabel ? { label: headerLabel } : {}),
      detail: { text: `${noticeToCustomerForm.publisher} form ${noticeToCustomerForm.formNumber}`, face: 'plain' },
    },
    footer,
    blocks: [{
      kind: 'banner',
      heading: 'Notice to Customer form not ready',
      items: [noticeFormIssue, `Load the original ${approvedFormName(noticeToCustomerForm)} PDF into this install before preparing a customer-ready agreement.`],
    }],
  };
  const noticeSections = input.noticeForm === undefined ? [customerNoticeSection] : noticeFormSection ? [noticeFormSection] : [];

  // Preserve the supplied immutable proposal sections without mutating them.
  const proposalSections = attachedSections.map((section): PaperSection => ({
    ...section,
    header: headerLabel && !section.header.label ? { ...section.header, label: headerLabel } : section.header,
    footer: !readiness.customerReady || !section.footer.left ? { ...section.footer, left: footerLeft } : section.footer,
  }));

  return {
    layout: contractPaperLayout,
    page: { size: 'letter', direction: 'upright' },
    letterhead: {
      name: business.name,
      address: business.address,
      phone: business.phone,
      email: business.email,
      ...(business.website.trim() ? { website: business.website } : {}),
      ...(logo ? { logo: { mediaType: logo.mediaType, width: logo.width, height: logo.height, bytesBase64: logo.bytesBase64 } } : {}),
    },
    title: coverTitle,
    shortName: coverTitle,
    subject: projectName,
    ...(readiness.customerReady ? {} : { mark: readiness.sample ? 'SAMPLE' : 'DRAFT' }),
    pageNumbers: 'continuous',
    blocks: [],
    sections: [
      coverSection,
      termsSection,
      defectSection,
      ...noticeSections,
      ...proposalSections,
    ],
  };
}

export function contractPaperIdentity(paper: PaperDescription): PaperIdentity {
  return {
    creationDate: '2000-01-01T00:00:00Z',
    id: sha256Hex(JSON.stringify(paper)).slice(0, 32).toUpperCase(),
  };
}

export function contractPaperFileName(jobId: string): string {
  const safe = jobId.trim().replace(/[^A-Za-z0-9._-]+/g, '-') || 'job';
  return `contract-${safe}.pdf`;
}
