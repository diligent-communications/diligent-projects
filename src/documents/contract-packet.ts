import type { jsPDF } from 'jspdf';
import { businessLetterhead, type Business, type BusinessLetterhead } from '../billing/model.ts';
import { sampleWordingNotice, unknownWordingField, wordingField } from '../billing/wording-fields.ts';
import { formatMoney, type DrawPricing } from '../draws/model.ts';
import { sha256Hex } from '../draws/packet.ts';
import { estimatePacketDigest, type Packet } from '../jobs/packet.ts';
import { canonicalJson } from '../jobs/revision.ts';
import {
  contractPaper,
  contractPaperFileName,
  contractPaperLayout,
  contractPaperReadiness,
  formatIsoDate,
  type ContractAllowance,
  type ContractLoadedPaper,
  type ContractPaperInput,
  type ContractPaperReadiness,
  type ContractPaperWording,
  type ContractPricing,
} from './contract-paper.ts';
import {
  NoticeFormValueTooLong,
  noticeFormFill,
  noticeToCustomerForm,
  placeNoticeFormText,
  type ApprovedFormState,
  type NoticeFormFill,
  type ApprovedForm,
} from './notice-form.ts';
import { framePaper, paperFallbackFaces, paperTextHelpers, type PaperCommand } from './paper-frame.ts';
import type { KeptDrawPaper, PaperDescription, PaperIdentity, PaperLayout, PaperLogo } from './paper.ts';
import {
  checkPaperWrapWhitespace,
  measureWinAnsiText,
  positionPaperText,
  type PaperFallbackFont,
  type PaperTextMode,
} from './paper-text.ts';
import {
  frameProposalPaper,
  proposalPaper,
  proposalPaperLayout,
  validateProposalAllowanceDisclosure,
  type ProposalAllowanceDisclosureInput,
  type ProposalPaperDocument,
} from './proposal-paper.ts';
import type {
  OriginalTemplateBindingIdentity,
  OriginalTemplateProofOptions,
  OriginalTemplateReconciliation,
  TemplateReadinessReport,
} from './original-contract-template.ts';
import {
  renderedContractCompletenessSchema,
  type RenderedContractCompletenessReceipt,
} from './rendered-contract-completeness.ts';
import { renderPaperFrame, type ReadApprovedForm, type ReadOriginalContractPdf } from './render-paper.ts';
import { papers as wordingPapers } from './wording.ts';

export const contractPacketLayout = { name: 'contract-composed', version: 1 } as const;

export type OriginalTemplatePdfVerification = 'none' | 'unverified_working_preview' | 'verified_working_preview';

export const verifiedWorkingPreviewKeepBlockedIssue =
  'Original-template Keep is unavailable in this build: verified working preview only until immutable contract custody is enabled.';

/** Opt-in fallback text mode bound to the composed contract packet layout version. */
export function contractPacketTextMode(paper: { layout: PaperLayout }): PaperTextMode | undefined {
  return paper.layout.name === contractPacketLayout.name && paper.layout.version === contractPacketLayout.version
    ? 'latin-han-core-v1'
    : undefined;
}

export type ContractCompositionErrorCode =
  | 'legacy_packet_unsupported'
  | 'packet_digest_mismatch'
  | 'acceptance_invalid'
  | 'proposal_missing'
  | 'proposal_damaged'
  | 'proposal_mismatch'
  | 'mixed_pricing_unsupported'
  | 'cost_plus_lines_mismatch'
  | 'cost_plus_allowances_unsupported'
  | 'cost_plus_fee_missing'
  | 'cost_plus_fee_ambiguous'
  | 'allowance_mismatch'
  | 'logo_conflict'
  | 'wording_invalid'
  | 'contract_not_ready'
  | 'notice_form_value_too_long'
  | 'composed_document_invalid';

export class ContractCompositionError extends Error {
  readonly code: ContractCompositionErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ContractCompositionErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ContractCompositionError';
    this.code = code;
    if (details) this.details = details;
  }
}

export type AcceptedContractPacket = Omit<Packet, 'contract'> & {
  digest: string;
  contract: Omit<NonNullable<Packet['contract']>, 'terms'> & {
    terms: {
      pricing: DrawPricing;
      costPlusLines: readonly { lineId: string; label: string; markupBps: number | null }[];
      contingencyCents: number | null;
    };
  };
};

export type AcceptedContractSource = {
  estimateRevision: number;
  acceptedAt: string;
  packet: AcceptedContractPacket;
};

export type ContractPacketInput = {
  /** Verified frozen estimate acceptance record from the Draw book. */
  accepted: AcceptedContractSource;
  /** Verified frozen Condensed proposal preview representation kept for the same acceptance. */
  proposal: ProposalPaperDocument | null | undefined;
  /** Verified kept proposal paper reference bound into the composed contract acceptance record when kept. */
  proposalPaper?: KeptDrawPaper;
  /** Install-local registration details (and fallback signer/letterhead if blank at acceptance). */
  business?: Partial<Business> | null;
  /** Optional logo when the frozen proposal had no logo; must match if the proposal already froze one. */
  logo?: PaperLogo;
  /** Contract project name; defaults to accepted.packet.siteLabel and freezes on the composed document. */
  projectName?: string;
  /** Optional explicit ISO acceptance date (YYYY-MM-DD); verified against acceptedAt (+/- 1 day) and proposal date. */
  acceptedDate?: string;
  additionalOwnerName?: string;
  includeAdditionalOwner?: boolean;
  /** Loaded contract terms and Washington notices (synthetic placeholders in repository tests). */
  wording?: ContractPaperWording | null;
  customerNoticeReceiptStatement?: string;
  /**
   * The install's copy of the approved L&I Notice to Customer original. When given, the original page is placed after
   * the construction defect notice with only its designated fields filled, in place of the typed notice section.
   */
  noticeForm?: ApprovedFormState;
  /** Server-selected registry for verified fixture or agency custody. */
  noticeRegistry?: ApprovedForm;
  /**
   * Optional original-template contract working preview metadata.
   * Both manually supplied PDFs (`unverified_working_preview`) and server-rendered verified PDFs
   * (`verified_working_preview`) remain working previews only in this slice and cannot be kept.
   * `filledDocxSha256` and `bindingDigest` are null until all required non-signing places and checks pass.
   */
  originalTemplate?: {
    templateId: string;
    title: string;
    templateSha256: string;
    pinDigest: string;
    filledDocxSha256: string | null;
    bindingDigest: string | null;
    binding: OriginalTemplateBindingIdentity | null;
    renderedPdfSha256: string | null;
    pdfVerification: OriginalTemplatePdfVerification;
    verificationReceipt?: RenderedContractCompletenessReceipt;
    pageCount: number;
    report: TemplateReadinessReport;
  };
  /**
   * Optional approved (non-sample) `proposal.allowance_disclosure` wording entries (current + historical from wording store).
   * When provided and the kept accepted proposal carries a versioned v2 allowance disclosure, composition verifies exact provenance.
   */
  approvedAllowanceDisclosures?: readonly ProposalAllowanceDisclosureInput[];
  /** When true, throws ContractCompositionError('contract_not_ready') if required wording or setup is missing or sample. */
  requireCustomerReady?: boolean;
};

/** Metadata for an original-template contract working preview alongside the composed packet. */
export type OriginalContractTemplateFill = {
  templateId: string;
  title: string;
  templateSha256: string;
  pinDigest: string;
  filledDocxSha256: string | null;
  bindingDigest: string | null;
  renderedPdfSha256: string | null;
  pdfVerification: OriginalTemplatePdfVerification;
  verificationReceipt?: RenderedContractCompletenessReceipt;
  pageCount: number;
  entries: Record<string, string>;
  signingBlanks: readonly { loc: string; key: string; scope: 'signature_or_initials' | 'untouched_section' }[];
  reconciliation: OriginalTemplateReconciliation;
  proofOptions: Required<OriginalTemplateProofOptions>;
};

export type ContractPacketDocument = {
  layout: typeof contractPacketLayout;
  page: { size: 'letter'; direction: 'upright' };
  letterhead: BusinessLetterhead & { logo?: PaperLogo };
  title: string;
  subject: string;
  shortName: string;
  mark?: 'DRAFT' | 'SAMPLE';
  readiness: ContractPaperReadiness;
  acceptance: {
    jobId: string;
    estimateRevision: number;
    acceptedAt: string;
    acceptedDate: string;
    packetDigest: string;
    pricingKind: 'fixed_price' | 'cost_plus';
    /** Verified kept proposal paper reference when composed from kept proposal custody. */
    proposalPaper?: KeptDrawPaper;
  };
  /** Approved contract sections (cover, terms and signatures, construction defect notice, Notice to Customer; or defect notice only when originalTemplate is used). */
  contract: PaperDescription;
  /** Immutable frozen Condensed proposal preview representation appended behind the notices. */
  proposal: ProposalPaperDocument;
  /**
   * The approved L&I Notice to Customer original placed after the construction defect notice, with the values frozen
   * into its designated fields. Absent on contracts kept before the original was supported.
   */
  noticeForm?: NoticeFormFill;
  /**
   * Frozen original-template contract metadata and reconciliation when assembled from an owner-supplied original
   * template. Absent on standard composed contracts.
   */
  originalTemplate?: OriginalContractTemplateFill;
};

const mediumDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const dayMs = 24 * 60 * 60 * 1000;
const trimAscii = (value: string) => value.replace(/^[ \t]+|[ \t]+$/g, '');

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isWholeNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function formatMediumDate(iso: string): string {
  return mediumDate.format(new Date(`${iso}T00:00:00.000Z`));
}

function candidateAcceptanceDates(acceptedAt: string): string[] {
  const parsed = Date.parse(acceptedAt);
  if (!Number.isFinite(parsed)) {
    throw new ContractCompositionError('acceptance_invalid', 'Accepted estimate timestamp is invalid.', { acceptedAt });
  }
  const utcDay = new Date(parsed).toISOString().slice(0, 10);
  const centerMs = Date.parse(`${utcDay}T00:00:00.000Z`);
  return [
    new Date(centerMs - dayMs).toISOString().slice(0, 10),
    utcDay,
    new Date(centerMs + dayMs).toISOString().slice(0, 10),
  ];
}

function normalizeLetterhead(value: BusinessLetterhead | null | undefined): Required<BusinessLetterhead> {
  if (!value) return { name: '', address: '', phone: '', email: '', website: '' };
  const projected = businessLetterhead(value);
  return {
    name: projected.name,
    address: projected.address,
    phone: projected.phone,
    email: projected.email,
    website: projected.website ?? '',
  };
}

function normalizeLogo(logo: PaperLogo): PaperLogo {
  return {
    mediaType: logo.mediaType,
    width: logo.width,
    height: logo.height,
    bytesBase64: logo.bytesBase64,
  };
}

function sameLogo(a: PaperLogo, b: PaperLogo): boolean {
  return canonicalJson(normalizeLogo(a)) === canonicalJson(normalizeLogo(b));
}

function validateLogoShape(logo: PaperLogo | undefined, code: ContractCompositionErrorCode, label: string) {
  if (logo === undefined) return;
  if (
    !isRecord(logo)
    || (logo.mediaType !== 'image/png' && logo.mediaType !== 'image/jpeg')
    || typeof logo.width !== 'number' || !Number.isFinite(logo.width) || logo.width <= 0
    || typeof logo.height !== 'number' || !Number.isFinite(logo.height) || logo.height <= 0
    || typeof logo.bytesBase64 !== 'string' || logo.bytesBase64.length === 0
  ) {
    throw new ContractCompositionError(code, `${label} logo metadata is invalid.`);
  }
}

function verifyAcceptedSource(accepted: AcceptedContractSource): AcceptedContractPacket {
  if (!isRecord(accepted) || !isRecord(accepted.packet)) {
    throw new ContractCompositionError('acceptance_invalid', 'Contract composition requires a frozen accepted estimate record.');
  }
  if (!isWholeNonNegative(accepted.estimateRevision) || accepted.estimateRevision < 1) {
    throw new ContractCompositionError('acceptance_invalid', 'Accepted estimate revision must be a positive whole number.');
  }
  if (typeof accepted.acceptedAt !== 'string' || !Number.isFinite(Date.parse(accepted.acceptedAt))) {
    throw new ContractCompositionError('acceptance_invalid', 'Accepted estimate timestamp is missing or invalid.');
  }

  const packet = accepted.packet;
  if (packet.schema !== 'estimate-packet/v2') {
    throw new ContractCompositionError(
      'legacy_packet_unsupported',
      `Legacy accepted packet schema (${String(packet.schema)}) cannot be composed into a kept contract.`,
      { schema: packet.schema },
    );
  }
  if (!Array.isArray(packet.categories) || !isRecord(packet.amounts)) {
    throw new ContractCompositionError(
      'legacy_packet_unsupported',
      'Pre-category or pre-tax-inclusive accepted packet cannot be composed into a kept contract.',
    );
  }
  if (typeof packet.digest !== 'string' || !/^[0-9a-f]{64}$/.test(packet.digest) || packet.digest !== estimatePacketDigest(packet)) {
    throw new ContractCompositionError(
      'packet_digest_mismatch',
      'Accepted estimate packet no longer matches its frozen SHA-256 digest.',
      { revision: accepted.estimateRevision },
    );
  }
  if (typeof packet.jobId !== 'string' || !packet.jobId.trim()) {
    throw new ContractCompositionError('acceptance_invalid', 'Accepted estimate packet is missing its job ID.');
  }
  if (packet.revision !== accepted.estimateRevision) {
    throw new ContractCompositionError(
      'acceptance_invalid',
      `Accepted packet revision (${packet.revision}) does not match acceptance record revision (${accepted.estimateRevision}).`,
      { packetRevision: packet.revision, estimateRevision: accepted.estimateRevision },
    );
  }
  if (!Array.isArray(packet.incomplete) || packet.incomplete.length > 0) {
    throw new ContractCompositionError('acceptance_invalid', 'Accepted estimate packet contains incomplete lines.');
  }
  if (packet.contractorChargeCents === null || !isWholeNonNegative(packet.contractorChargeCents)) {
    throw new ContractCompositionError('acceptance_invalid', 'Accepted estimate packet is missing a valid contractor total.');
  }
  if (packet.amounts.totalCents !== packet.contractorChargeCents) {
    throw new ContractCompositionError(
      'acceptance_invalid',
      'Accepted estimate packet total does not match its frozen tax-inclusive amounts.',
    );
  }
  if (!isRecord(packet.contract) || !isRecord(packet.contract.terms)) {
    throw new ContractCompositionError(
      'legacy_packet_unsupported',
      'Accepted estimate packet is missing frozen contract terms metadata.',
    );
  }
  const { terms } = packet.contract;
  if (terms.pricing !== 'fixed_price' && terms.pricing !== 'cost_plus') {
    throw new ContractCompositionError(
      'acceptance_invalid',
      `Unsupported accepted contract pricing mode (${String(terms.pricing)}).`,
      { pricing: terms.pricing },
    );
  }
  if (!Array.isArray(terms.costPlusLines)) {
    throw new ContractCompositionError('acceptance_invalid', 'Accepted contract terms are missing costPlusLines.');
  }
  if (terms.contingencyCents !== null && !isWholeNonNegative(terms.contingencyCents)) {
    throw new ContractCompositionError('acceptance_invalid', 'Accepted contingency amount must be whole non-negative cents or null.');
  }
  return packet;
}

function resolveAndVerifyProposal(
  accepted: AcceptedContractSource,
  packet: AcceptedContractPacket,
  proposal: ProposalPaperDocument | null | undefined,
  explicitAcceptedDate?: string,
  approvedAllowanceDisclosures?: readonly ProposalAllowanceDisclosureInput[],
): { acceptedDate: string; proposal: ProposalPaperDocument } {
  if (!proposal) {
    throw new ContractCompositionError('proposal_missing', 'A verified kept accepted proposal preview is required to compose the contract.');
  }
  if (!isRecord(proposal) || !isRecord(proposal.layout) || !isRecord(proposal.page) || !isRecord(proposal.letterhead) || !isRecord(proposal.model)) {
    throw new ContractCompositionError('proposal_damaged', 'Kept accepted proposal preview is malformed.');
  }
  if (proposal.layout.name !== proposalPaperLayout.name || proposal.layout.version !== proposalPaperLayout.version) {
    throw new ContractCompositionError(
      'proposal_damaged',
      `Unsupported proposal layout (${String(proposal.layout.name)} v${String(proposal.layout.version)}). Expected ${proposalPaperLayout.name} v${proposalPaperLayout.version}.`,
      { layout: proposal.layout },
    );
  }
  if (proposal.page.size !== 'letter' || proposal.page.direction !== 'upright') {
    throw new ContractCompositionError('proposal_damaged', 'Kept accepted proposal must be upright US Letter.');
  }
  if (proposal.preliminary || proposal.model.preliminary || proposal.model.footerLeft !== 'Customer packet') {
    throw new ContractCompositionError('proposal_damaged', 'A preliminary proposal cannot be composed into a contract.');
  }
  if (proposal.title !== 'Proposal' || proposal.shortName !== 'Customer packet' || proposal.subject !== proposal.model.projectName) {
    throw new ContractCompositionError('proposal_damaged', 'Kept accepted proposal document headers do not match an accepted proposal.');
  }
  validateLogoShape(proposal.letterhead.logo, 'proposal_damaged', 'Kept proposal');

  // Verify proposal letterhead matches the acceptance's frozen business snapshot.
  const proposalHead = normalizeLetterhead(proposal.letterhead);
  const packetHead = normalizeLetterhead(packet.business);
  if (canonicalJson(proposalHead) !== canonicalJson(packetHead)) {
    throw new ContractCompositionError(
      'proposal_mismatch',
      'Kept accepted proposal letterhead does not match the accepted estimate snapshot.',
    );
  }

  // Verify acceptedDate against both acceptedAt (+/- 1 day for localBusinessDate) and proposal.model.date.
  const candidates = candidateAcceptanceDates(accepted.acceptedAt);
  let resolvedAcceptedDate: string;
  if (explicitAcceptedDate !== undefined) {
    const trimmed = explicitAcceptedDate.trim();
    if (!isValidIsoDate(trimmed) || !candidates.includes(trimmed)) {
      throw new ContractCompositionError(
        'acceptance_invalid',
        `Accepted date (${explicitAcceptedDate}) must be a valid YYYY-MM-DD day matching acceptedAt (${accepted.acceptedAt}).`,
        { acceptedDate: explicitAcceptedDate, acceptedAt: accepted.acceptedAt },
      );
    }
    if (proposal.model.date !== formatMediumDate(trimmed)) {
      throw new ContractCompositionError(
        'proposal_mismatch',
        `Kept proposal date (${proposal.model.date || 'missing'}) does not match accepted date (${formatMediumDate(trimmed)}).`,
        { proposalDate: proposal.model.date, acceptedDate: trimmed },
      );
    }
    resolvedAcceptedDate = trimmed;
  } else {
    if (!proposal.model.date?.trim()) {
      throw new ContractCompositionError('proposal_damaged', 'Kept accepted proposal is missing its acceptance date.');
    }
    const matched = candidates.find((day) => formatMediumDate(day) === proposal.model.date);
    if (!matched) {
      throw new ContractCompositionError(
        'proposal_mismatch',
        `Kept proposal date (${proposal.model.date}) does not match acceptedAt (${accepted.acceptedAt}).`,
        { proposalDate: proposal.model.date, acceptedAt: accepted.acceptedAt },
      );
    }
    resolvedAcceptedDate = matched;
  }

  // Verify the proposal projectName matches the acceptance's canonical default.
  const expectedProposalProjectName = trimAscii(packet.siteLabel) || trimAscii(packet.customerName) || 'Proposal';
  if (proposal.model.projectName !== expectedProposalProjectName) {
    throw new ContractCompositionError(
      'proposal_mismatch',
      'Kept accepted proposal project name does not match the accepted estimate.',
      { proposalProjectName: proposal.model.projectName, expectedProjectName: expectedProposalProjectName },
    );
  }

  // Validate versioned allowance disclosure provenance separately from legacy v1 accepted proposals.
  // Legacy v1 proposals omit `model.allowances.disclosure` and continue validating against v1 bytes/text unchanged.
  let verifiedAllowanceDisclosure: ProposalAllowanceDisclosureInput | undefined;
  const keptAllowances = proposal.model.allowances;
  if (keptAllowances && keptAllowances.disclosure !== undefined) {
    let parsedDisclosure: ProposalAllowanceDisclosureInput;
    try {
      parsedDisclosure = validateProposalAllowanceDisclosure(keptAllowances.note, keptAllowances.disclosure);
    } catch (error) {
      throw new ContractCompositionError(
        'proposal_damaged',
        error instanceof Error ? error.message : 'Kept accepted proposal allowance disclosure is damaged.',
      );
    }
    if (parsedDisclosure.sample) {
      throw new ContractCompositionError(
        'wording_invalid',
        'Kept accepted proposal carries sample allowance disclosure wording and cannot be composed.',
      );
    }
    if (approvedAllowanceDisclosures !== undefined) {
      const matched = approvedAllowanceDisclosures.some((candidate) => (
        !candidate.sample
        && candidate.version === parsedDisclosure.version
        && candidate.paper === parsedDisclosure.paper
        && candidate.sha256 === parsedDisclosure.sha256
        && candidate.wordingSha256 === parsedDisclosure.wordingSha256
        && candidate.body === parsedDisclosure.body
        && candidate.source === parsedDisclosure.source
        && candidate.loadedAt === parsedDisclosure.loadedAt
      ));
      if (!matched) {
        throw new ContractCompositionError(
          'proposal_mismatch',
          'Kept accepted proposal allowance disclosure does not match any approved wording provenance.',
          { sha256: parsedDisclosure.sha256, wordingSha256: parsedDisclosure.wordingSha256 },
        );
      }
    }
    verifiedAllowanceDisclosure = parsedDisclosure;
  }

  // Rebuild the canonical Condensed proposal from the frozen packet and verify exact model equality.
  let expectedProposal: ProposalPaperDocument;
  try {
    expectedProposal = proposalPaper({
      packet: { ...packet, contract: null },
      business: proposal.letterhead,
      logo: proposal.letterhead.logo,
      projectName: proposal.model.projectName,
      date: resolvedAcceptedDate,
      mode: 'accepted',
      requireAcceptedReady: true,
      ...(verifiedAllowanceDisclosure ? { allowanceDisclosure: verifiedAllowanceDisclosure } : {}),
    });
  } catch (error) {
    throw new ContractCompositionError(
      'acceptance_invalid',
      error instanceof Error ? error.message : 'Accepted estimate packet failed proposal reconciliation.',
    );
  }

  if (canonicalJson(proposal.model) !== canonicalJson(expectedProposal.model)) {
    throw new ContractCompositionError(
      'proposal_mismatch',
      'Kept accepted proposal content or amounts do not match the verified accepted estimate packet.',
      {
        proposalTotalCents: proposal.model.total?.contractorChargeCents ?? null,
        packetTotalCents: packet.contractorChargeCents,
      },
    );
  }

  return { acceptedDate: resolvedAcceptedDate, proposal };
}

function buildVerifiedPricing(packet: AcceptedContractPacket): ContractPricing {
  const { terms } = packet.contract;
  const totalCents = packet.contractorChargeCents!;
  const categories = packet.categories!;
  const packetAllowances = packet.allowances ?? [];

  if (terms.pricing === 'fixed_price') {
    if (terms.costPlusLines.length > 0) {
      throw new ContractCompositionError(
        'mixed_pricing_unsupported',
        'Mixed fixed-price and Cost-Plus acceptances have no approved contract paper representation.',
        {
          pricing: terms.pricing,
          costPlusLineIds: terms.costPlusLines.map((line) => line.lineId),
        },
      );
    }

    const itemById = new Map(categories.flatMap((category) => category.items.map((item) => [item.itemId, item] as const)));
    const expectedAllowanceIds = new Set(
      categories.flatMap((category) => category.items.filter((item) => item.allowance === true).map((item) => item.itemId)),
    );
    const seenAllowanceIds = new Set<string>();
    let allowanceSum = 0n;
    const allowances: ContractAllowance[] = [];

    for (const allowance of packetAllowances) {
      if (seenAllowanceIds.has(allowance.itemId)) {
        throw new ContractCompositionError(
          'allowance_mismatch',
          `Duplicate frozen allowance item (${allowance.itemId}).`,
          { itemId: allowance.itemId },
        );
      }
      seenAllowanceIds.add(allowance.itemId);
      if (allowance.incomplete || allowance.budgetCents === null || !isWholeNonNegative(allowance.budgetCents)) {
        throw new ContractCompositionError(
          'allowance_mismatch',
          `Frozen allowance "${allowance.name}" is incomplete or has an invalid budget.`,
          { itemId: allowance.itemId },
        );
      }
      const item = itemById.get(allowance.itemId);
      if (!item || item.allowance !== true || item.incomplete || item.pricedTotalCents !== allowance.budgetCents) {
        throw new ContractCompositionError(
          'allowance_mismatch',
          `Frozen allowance "${allowance.name}" does not reconcile with its accepted specification item on the cost + markup + tax basis.`,
          { itemId: allowance.itemId, allowanceBudgetCents: allowance.budgetCents, itemPricedCents: item?.pricedTotalCents ?? null },
        );
      }
      allowanceSum += BigInt(allowance.budgetCents);
      allowances.push({
        id: allowance.itemId,
        name: allowance.name,
        ...(allowance.specification?.trim() ? { description: allowance.specification.trim() } : {}),
        includedBudgetCents: allowance.budgetCents,
        pricingBasis: 'cost_plus_markup_and_tax',
      });
    }

    if (seenAllowanceIds.size !== expectedAllowanceIds.size) {
      throw new ContractCompositionError(
        'allowance_mismatch',
        'Frozen allowance list does not match the allowance items in the accepted estimate categories.',
      );
    }
    if (allowanceSum > BigInt(totalCents)) {
      throw new ContractCompositionError(
        'allowance_mismatch',
        'Included allowance budgets exceed the accepted starting contract price.',
      );
    }

    return {
      kind: 'fixed_price',
      fixedScopeCents: Number(BigInt(totalCents) - allowanceSum),
      startingContractPriceCents: totalCents,
      allowances,
    };
  }

  // Cost-Plus pricing mode.
  const hasCategoryAllowances = categories.some((category) => category.items.some((item) => item.allowance === true));
  if (packetAllowances.length > 0 || hasCategoryAllowances) {
    throw new ContractCompositionError(
      'cost_plus_allowances_unsupported',
      'Cost-Plus acceptances with fixed-price allowances have no approved contract paper representation.',
    );
  }
  if (packet.lines.length === 0 || terms.costPlusLines.length !== packet.lines.length) {
    throw new ContractCompositionError(
      'cost_plus_lines_mismatch',
      'Cost-Plus acceptance terms must list every accepted estimate line.',
      { packetLineCount: packet.lines.length, costPlusLineCount: terms.costPlusLines.length },
    );
  }
  const packetLineIds = new Set(packet.lines.map((line) => line.id));
  const seenCostPlusIds = new Set<string>();
  const distinctMarkups = new Set<number>();

  for (const entry of terms.costPlusLines) {
    if (!packetLineIds.has(entry.lineId) || seenCostPlusIds.has(entry.lineId)) {
      throw new ContractCompositionError(
        'cost_plus_lines_mismatch',
        `Cost-Plus line "${entry.lineId}" does not match the accepted estimate lines.`,
        { lineId: entry.lineId },
      );
    }
    seenCostPlusIds.add(entry.lineId);
    if (entry.markupBps === null) {
      throw new ContractCompositionError(
        'cost_plus_fee_missing',
        `Cost-Plus line "${entry.label || entry.lineId}" is missing its recorded contractor fee.`,
        { lineId: entry.lineId },
      );
    }
    if (!isWholeNonNegative(entry.markupBps)) {
      throw new ContractCompositionError(
        'acceptance_invalid',
        `Cost-Plus line "${entry.label || entry.lineId}" has an invalid markup rate.`,
        { lineId: entry.lineId, markupBps: entry.markupBps },
      );
    }
    distinctMarkups.add(entry.markupBps);
  }

  if (distinctMarkups.size !== 1) {
    const rates = [...distinctMarkups].sort((a, b) => a - b);
    throw new ContractCompositionError(
      'cost_plus_fee_ambiguous',
      'Cost-Plus acceptances with multiple distinct line markup rates have no single agreed contractor fee for the approved Cost-Plus cover.',
      { markupBpsRates: rates },
    );
  }

  return {
    kind: 'cost_plus',
    planningEstimateCents: totalCents,
    agreedFeeBps: [...distinctMarkups][0]!,
  };
}

function expandContractSlot(
  paperId: 'contract.terms' | 'contract.defect_notice' | 'contract.customer_notice',
  slot: string,
  text: string,
  fields: Record<string, string | undefined>,
): string {
  const allowed = wordingPapers[paperId].fields;
  const problem = unknownWordingField(text, allowed, 'contract_text_invalid');
  if (problem) {
    throw new ContractCompositionError(
      'wording_invalid',
      `${paperId}.${slot} does not allow {${problem.field}}.`,
      { paper: paperId, slot, field: problem.field },
    );
  }
  if (allowed.length === 0) return text;
  return text.replace(wordingField, (token, field: string) =>
    Object.hasOwn(fields, field) ? fields[field] ?? token : token,
  );
}

function expandWording(
  wording: ContractPaperWording | null | undefined,
  fields: Record<string, string | undefined>,
  frozenTermsBody: string,
): ContractPaperWording | undefined {
  const result: ContractPaperWording = {};
  let hasAny = false;
  if (frozenTermsBody.trim().length > 0) {
    // Already-frozen nonblank acceptance wording was expanded at acceptance time; preserve verbatim without a second expansion.
    const isSampleStamped = frozenTermsBody.trimStart().startsWith(sampleWordingNotice);
    result.terms = { body: frozenTermsBody, sample: isSampleStamped };
    hasAny = true;
  } else if (wording?.terms) {
    result.terms = {
      ...wording.terms,
      body: expandContractSlot('contract.terms', 'body', wording.terms.body, fields),
    };
    hasAny = true;
  } else if (wording?.terms === null) {
    result.terms = null;
    hasAny = true;
  }
  if (wording?.defectNotice) {
    result.defectNotice = {
      ...wording.defectNotice,
      body: expandContractSlot('contract.defect_notice', 'body', wording.defectNotice.body, fields),
      ...(wording.defectNotice.title !== undefined
        ? { title: expandContractSlot('contract.defect_notice', 'title', wording.defectNotice.title, fields) }
        : {}),
      ...(wording.defectNotice.citation !== undefined
        ? { citation: expandContractSlot('contract.defect_notice', 'citation', wording.defectNotice.citation, fields) }
        : {}),
    };
    hasAny = true;
  } else if (wording?.defectNotice === null) {
    result.defectNotice = null;
    hasAny = true;
  }
  if (wording?.customerNotice) {
    const notice: ContractLoadedPaper = {
      ...wording.customerNotice,
      body: expandContractSlot('contract.customer_notice', 'body', wording.customerNotice.body, fields),
      ...(wording.customerNotice.title !== undefined
        ? { title: expandContractSlot('contract.customer_notice', 'title', wording.customerNotice.title, fields) }
        : {}),
      ...(wording.customerNotice.citation !== undefined
        ? { citation: expandContractSlot('contract.customer_notice', 'citation', wording.customerNotice.citation, fields) }
        : {}),
      ...(wording.customerNotice.note !== undefined
        ? { note: expandContractSlot('contract.customer_notice', 'note', wording.customerNotice.note, fields) }
        : {}),
    };
    result.customerNotice = notice;
    hasAny = true;
  } else if (wording?.customerNotice === null) {
    result.customerNotice = null;
    hasAny = true;
  }
  return hasAny ? result : undefined;
}

function validateProposalPaperReference(reference: KeptDrawPaper | undefined): KeptDrawPaper | undefined {
  if (reference === undefined) return undefined;
  const hex64 = /^[0-9a-f]{64}$/;
  if (!isRecord(reference) || typeof reference.sha256 !== 'string' || !hex64.test(reference.sha256)
    || typeof reference.previewSha256 !== 'string' || !hex64.test(reference.previewSha256)) {
    throw new ContractCompositionError('proposal_damaged', 'Kept accepted proposal reference is invalid.');
  }
  return { sha256: reference.sha256, previewSha256: reference.previewSha256 };
}

function prepareContractInput(input: ContractPacketInput): {
  packet: AcceptedContractPacket;
  proposal: ProposalPaperDocument;
  proposalPaper?: KeptDrawPaper;
  acceptedDate: string;
  pricing: ContractPricing;
  contractInput: ContractPaperInput;
} {
  const packet = verifyAcceptedSource(input.accepted);
  const { acceptedDate, proposal } = resolveAndVerifyProposal(
    input.accepted,
    packet,
    input.proposal,
    input.acceptedDate,
    input.approvedAllowanceDisclosures,
  );
  const proposalPaperRef = validateProposalPaperReference(input.proposalPaper);
  const pricing = buildVerifiedPricing(packet);

  validateLogoShape(input.logo, 'acceptance_invalid', 'Contract');
  const frozenLogo = proposal.letterhead.logo;
  if (frozenLogo && input.logo && !sameLogo(frozenLogo, input.logo)) {
    throw new ContractCompositionError(
      'logo_conflict',
      'Contract logo cannot differ from the frozen accepted proposal logo.',
    );
  }
  const resolvedLogo = frozenLogo ? normalizeLogo(frozenLogo) : input.logo ? normalizeLogo(input.logo) : undefined;

  const proposalHead = normalizeLetterhead(proposal.letterhead);
  const hasFrozenHead = Object.values(proposalHead).some((value) => value.trim().length > 0);
  const setupHead = normalizeLetterhead(input.business ? {
    name: input.business.name ?? '',
    address: input.business.address ?? '',
    phone: input.business.phone ?? '',
    email: input.business.email ?? '',
    website: input.business.website ?? '',
  } : null);
  const letterhead = hasFrozenHead ? proposalHead : setupHead;

  const bondCents = input.business?.contractorBondOrDepositCents ?? null;
  if (bondCents !== null && !isWholeNonNegative(bondCents)) {
    throw new ContractCompositionError('acceptance_invalid', 'Contractor bond or deposit amount must be whole non-negative cents.');
  }

  const business: Business = {
    name: letterhead.name,
    address: letterhead.address,
    phone: letterhead.phone,
    email: letterhead.email,
    website: letterhead.website,
    signerName: packet.contract.signerName.trim() || input.business?.signerName?.trim() || '',
    signerTitle: packet.contract.signerTitle.trim() || input.business?.signerTitle?.trim() || '',
    contractorRegistrationNumber: input.business?.contractorRegistrationNumber ?? null,
    contractorRegistrationExpirationDate: input.business?.contractorRegistrationExpirationDate ?? null,
    contractorBondOrDepositCents: bondCents,
  };

  const contingencyCents = packet.contract.terms.contingencyCents;
  const wordingFields: Record<string, string | undefined> = {
    business: business.name.trim() || undefined,
    customer: packet.customerName.trim() || undefined,
    jobSite: packet.siteLabel.trim() || undefined,
    contractAmount: formatMoney(packet.contractorChargeCents!),
    contingency: contingencyCents === null ? 'Not funded' : formatMoney(contingencyCents),
    estimateRevision: String(packet.revision),
    acceptedDate,
  };
  const wording = expandWording(input.wording, wordingFields, packet.contract.wording);

  const projectName = input.projectName?.trim() || packet.siteLabel.trim();

  const contractInput: ContractPaperInput = {
    business,
    ...(resolvedLogo ? { logo: resolvedLogo } : {}),
    project: {
      jobId: packet.jobId,
      projectName,
      owners: packet.customerName,
      ...(input.additionalOwnerName !== undefined ? { additionalOwnerName: input.additionalOwnerName } : {}),
      ...(input.includeAdditionalOwner !== undefined ? { includeAdditionalOwner: input.includeAdditionalOwner } : {}),
      siteLabel: packet.siteLabel,
      ...(packet.overview !== undefined ? { overview: packet.overview } : {}),
      acceptedDate,
    },
    pricing,
    ...(wording ? { wording } : {}),
    attachedProposal: { kind: 'external' },
    ...(input.customerNoticeReceiptStatement !== undefined
      ? { customerNoticeReceiptStatement: input.customerNoticeReceiptStatement }
      : {}),
    ...(input.noticeForm !== undefined ? { noticeForm: input.noticeForm } : {}),
    mode: 'accepted',
    requireCustomerReady: false,
  };

  return { packet, proposal, ...(proposalPaperRef ? { proposalPaper: proposalPaperRef } : {}), acceptedDate, pricing, contractInput };
}

function combineOriginalTemplateReadiness(
  base: ContractPaperReadiness,
  original: NonNullable<ContractPacketInput['originalTemplate']>,
): ContractPaperReadiness {
  // Original-template packets supply their own agreement & terms; only notice/registration/template checks apply.
  const filteredBase = base.issues.filter((issue) => !issue.startsWith('Contract terms '));
  const merged = [...original.report.issues];
  for (const issue of filteredBase) {
    if (!merged.includes(issue)) merged.push(issue);
  }
  // Fail closed: original-template Keep remains blocked in this working-preview-only slice.
  merged.push(
    original.pdfVerification === 'verified_working_preview'
      ? verifiedWorkingPreviewKeepBlockedIssue
      : original.renderedPdfSha256
        ? 'Original-template Keep is unavailable in this build: the attached PDF is an unverified working preview only and cannot prove correspondence to the filled DOCX.'
        : 'Original-template Keep is unavailable in this build: filled DOCX downloads are for working review only until a trusted PDF renderer proves correspondence.',
  );
  return {
    customerReady: false,
    draft: base.draft,
    sample: base.sample && filteredBase.some((issue) => issue.includes('sample wording')),
    issues: merged,
  };
}

/** Validate acceptance, proposal association, and pricing facts, then return contract readiness without throwing on missing setup. */
export function contractPacketReadiness(input: ContractPacketInput): ContractPaperReadiness {
  const { contractInput } = prepareContractInput(input);
  const base = contractPaperReadiness(contractInput);
  return input.originalTemplate ? combineOriginalTemplateReadiness(base, input.originalTemplate) : base;
}

/**
 * Compose a kept-contract document from a verified frozen estimate acceptance and its verified kept Condensed
 * proposal preview. Preserves the proposal untouched while binding fixed-price or Cost-Plus agreement pages
 * (or verified original-template pages) ahead of the statutory notices and proposal.
 */
export function composeContractPacket(input: ContractPacketInput): ContractPacketDocument {
  const { packet, proposal, proposalPaper: proposalPaperRef, acceptedDate, pricing, contractInput } = prepareContractInput(input);
  const baseReadiness = contractPaperReadiness(contractInput);
  const readiness = input.originalTemplate
    ? combineOriginalTemplateReadiness(baseReadiness, input.originalTemplate)
    : baseReadiness;
  if (input.requireCustomerReady && !readiness.customerReady) {
    throw new ContractCompositionError(
      'contract_not_ready',
      `Contract paper is not customer-ready: ${readiness.issues.join(' ')}`,
      { issues: readiness.issues, sample: readiness.sample },
    );
  }

  let contract = contractPaper(contractInput);
  let originalTemplate: OriginalContractTemplateFill | undefined;
  if (input.originalTemplate) {
    const orig = input.originalTemplate;
    // Strip generated cover and terms/signatures sections: the original template carries its own cover, terms, signatures, and exhibits.
    const postTemplateSections = (contract.sections ?? []).slice(2);
    const mark = readiness.customerReady ? undefined : readiness.sample ? ('SAMPLE' as const) : ('DRAFT' as const);
    const cleanedSections = postTemplateSections.map((section) => {
      if (section.kind !== 'flow') return section;
      const { label: _oldLabel, ...headerRest } = section.header;
      const footerLeft = readiness.customerReady
        ? [contractInput.business.name.trim(), contract.subject].filter(Boolean).join(' / ')
        : [readiness.sample ? 'Sample preview \u2014 not for signature' : 'Draft preview \u2014 not for signature', contract.subject]
            .filter(Boolean).join(' / ');
      return {
        ...section,
        header: {
          ...headerRest,
          ...(readiness.customerReady
            ? {}
            : { label: readiness.sample ? 'SAMPLE \u2014 NOT FOR SIGNATURE' : 'DRAFT \u2014 NOT FOR SIGNATURE' }),
        },
        footer: { ...section.footer, left: footerLeft },
      };
    });
    const { mark: _oldMark, ...contractRest } = contract;
    contract = {
      ...contractRest,
      title: orig.title,
      shortName: orig.title,
      ...(mark ? { mark } : {}),
      sections: cleanedSections,
    };
    originalTemplate = {
      templateId: orig.templateId,
      title: orig.title,
      templateSha256: orig.templateSha256,
      pinDigest: orig.pinDigest,
      filledDocxSha256: orig.filledDocxSha256,
      bindingDigest: orig.bindingDigest,
      renderedPdfSha256: orig.renderedPdfSha256,
      pdfVerification: orig.pdfVerification,
      ...(orig.verificationReceipt ? { verificationReceipt: structuredClone(orig.verificationReceipt) } : {}),
      pageCount: orig.pageCount,
      entries: { ...orig.report.resolvedValues },
      signingBlanks: orig.report.signingBlanks.map((entry) => ({ ...entry })),
      reconciliation: structuredClone(orig.report.reconciliation),
      proofOptions: { ...orig.report.proofOptions },
    };
    checkOriginalTemplateFill(originalTemplate);
  }
  const verifiedWorkingNoticeReady = Boolean(
    originalTemplate
    && originalTemplate.pdfVerification === 'verified_working_preview'
    && originalTemplate.renderedPdfSha256 !== null
    && !readiness.sample
    && readiness.issues.length === 1
    && readiness.issues[0] === verifiedWorkingPreviewKeepBlockedIssue,
  );
  const frozenProposal = structuredClone(proposal);
  let noticeForm: NoticeFormFill | undefined;
  const noticeRegistry = input.noticeRegistry ?? noticeToCustomerForm;
  if (input.noticeForm?.state === 'verified') {
    const { business } = contractInput;
    noticeForm = noticeFormFill(noticeRegistry, {
      businessName: business.name,
      registrationNumber: business.contractorRegistrationNumber ?? '',
      registrationExpiration: formatIsoDate(business.contractorRegistrationExpirationDate),
      // The original prints its own dollar sign before both bond or deposit blanks, so the amount is filled without one.
      bondOrDeposit: business.contractorBondOrDepositCents == null ? '' : formatMoney(business.contractorBondOrDepositCents).replace('$', ''),
    });
    // The agency widget is measured whenever the original page will be printed (customer-ready contracts or a
    // verified working preview whose non-Keep setup is complete). Draft/sample packets with missing setup print a
    // labelled placeholder and never draw the original.
    if (readiness.customerReady || verifiedWorkingNoticeReady) {
      try {
        placeNoticeFormText(noticeRegistry, noticeForm);
      } catch (error) {
        if (!(error instanceof NoticeFormValueTooLong)) throw error;
        throw new ContractCompositionError('notice_form_value_too_long', error.message, { form: noticeToCustomerForm.formNumber, field: error.field });
      }
    }
  }
  const mark = contract.mark === 'DRAFT' || contract.mark === 'SAMPLE' ? contract.mark : undefined;

  return {
    layout: contractPacketLayout,
    page: { size: 'letter', direction: 'upright' },
    letterhead: structuredClone(contract.letterhead),
    title: contract.title,
    subject: contract.subject,
    shortName: contract.shortName,
    ...(mark ? { mark } : {}),
    readiness,
    acceptance: {
      jobId: packet.jobId,
      estimateRevision: input.accepted.estimateRevision,
      acceptedAt: input.accepted.acceptedAt,
      acceptedDate,
      packetDigest: packet.digest,
      pricingKind: pricing.kind,
      ...(proposalPaperRef ? { proposalPaper: proposalPaperRef } : {}),
    },
    contract,
    proposal: frozenProposal,
    ...(noticeForm ? { noticeForm } : {}),
    ...(originalTemplate ? { originalTemplate } : {}),
  };
}

function validateContractText(paper: PaperDescription, textMode?: PaperTextMode) {
  const tools = paperTextHelpers(textMode);
  const checkSerif = (value: string, field: string) => {
    checkPaperWrapWhitespace(value, field);
    for (const segment of value.split(/\r?\n|[ \t]+/)) {
      if (segment) measureWinAnsiText(segment, 10, 'plain', field);
    }
  };

  tools.checkRaw(paper.letterhead.name, 'letterhead name');
  tools.checkRaw(paper.letterhead.address, 'letterhead address');
  tools.checkRaw(paper.letterhead.phone, 'letterhead phone');
  tools.checkRaw(paper.letterhead.email, 'letterhead email');
  tools.checkRaw(paper.letterhead.website ?? '', 'letterhead website');

  for (const section of paper.sections ?? []) {
    if (section.kind !== 'flow') continue;
    checkSerif(section.header.title, 'section title');
    if (section.continuationTitle) checkSerif(section.continuationTitle, 'section continuation title');
    if (section.header.label) tools.checkRaw(section.header.label, 'section header label');
    if (section.header.detail?.text) tools.checkRaw(section.header.detail.text, 'section subtitle');
    tools.checkRaw(section.sectionLabel, 'section label');
    tools.checkRaw(section.footer.left, 'footer');
    for (const block of section.blocks) {
      switch (block.kind) {
        case 'banner':
          tools.checkRaw(block.heading, 'readiness banner heading');
          for (const item of block.items) tools.checkRaw(item, 'readiness banner item');
          break;
        case 'facts':
          for (const row of block.rows) {
            tools.checkRaw(row.label, 'fact label');
            if (row.value) tools.checkRaw(row.value, 'fact value');
          }
          break;
        case 'divider':
          break;
        case 'subheading':
          checkSerif(block.text, 'section subheading');
          break;
        case 'copy':
          tools.checkRaw(block.text, 'contract copy');
          break;
        case 'amount-rows':
          for (const row of block.rows) {
            tools.checkRaw(row.label, 'amount row label');
            tools.checkRaw(row.amount, 'amount row value');
            if (row.description) tools.checkRaw(row.description, 'amount row description');
          }
          break;
        case 'signatures':
          if (block.heading) checkSerif(block.heading, 'signatures heading');
          if (block.notice) tools.checkRaw(block.notice, 'signatures notice');
          if (block.leadIn) tools.checkRaw(block.leadIn, 'signatures lead-in');
          for (const line of block.lines) {
            tools.checkRaw(line.label, 'signature label');
            if (line.caption) tools.checkRaw(line.caption, 'signature caption');
            if (line.dateLabel) tools.checkRaw(line.dateLabel, 'signature date label');
          }
          break;
      }
    }
  }
}

const flowSpan = 612 - 54 * 2;
const footerTagMaxWidth = flowSpan * 0.44;
const proposalFooterPattern = /^Page (\d+) of (\d+)$/;
const contractFooterPattern = /^(.+) \/ (\d+) of (\d+)$/;

/**
 * Lay out a composed contract packet into fixed US Letter vector pages (`PaperCommand[][]`) suitable for both
 * `renderPaperFrame` and `FramedPaperPreview`. Appended proposal pages preserve every line, wrap, amount, and page
 * break of the standalone Condensed proposal with only continuous renumbering (and non-ready watermark when applicable).
 */
export function frameContractPacket(
  paper: ContractPacketDocument,
  textMode?: PaperTextMode,
  noticeRegistry = noticeToCustomerForm,
  labelWorkingProposal = false,
): {
  width: number;
  height: number;
  pages: PaperCommand[][];
} {
  if (
    !isRecord(paper)
    || paper.layout?.name !== contractPacketLayout.name
    || paper.layout?.version !== contractPacketLayout.version
    || paper.page?.size !== 'letter'
    || paper.page?.direction !== 'upright'
  ) {
    throw new ContractCompositionError('composed_document_invalid', 'Composed contract packet header is invalid.');
  }
  const hasOriginalTemplate = paper.originalTemplate !== undefined;
  const expectedSections = hasOriginalTemplate
    ? (paper.noticeForm === undefined ? 2 : 1)
    : (paper.noticeForm === undefined ? 4 : 3);
  if (
    !isRecord(paper.contract)
    || paper.contract.layout?.name !== contractPaperLayout.name
    || paper.contract.layout?.version !== contractPaperLayout.version
    || paper.contract.pageNumbers !== 'continuous'
    || !Array.isArray(paper.contract.sections)
    || paper.contract.sections.length !== expectedSections
    || !paper.contract.sections.every((section) => section.kind === 'flow')
  ) {
    throw new ContractCompositionError('composed_document_invalid', 'Composed contract sections are invalid or incomplete.');
  }
  if (hasOriginalTemplate) checkOriginalTemplateFill(paper.originalTemplate!);
  const showVerifiedOriginalPages = Boolean(
    hasOriginalTemplate
    && paper.originalTemplate!.pdfVerification === 'verified_working_preview'
    && paper.originalTemplate!.renderedPdfSha256 !== null,
  );
  const showVerifiedNoticeForm = Boolean(
    showVerifiedOriginalPages
    && paper.noticeForm !== undefined
    && !paper.readiness.sample
    && paper.readiness.issues.length === 1
    && paper.readiness.issues[0] === verifiedWorkingPreviewKeepBlockedIssue,
  );
  // A marked packet holds a placeholder for the agency page unless it is a verified working preview with all non-Keep
  // setup complete, in which case the original L&I page prints verbatim inside application-owned working preview framing.
  const hasFormPage = paper.noticeForm !== undefined;
  if (paper.noticeForm !== undefined) checkNoticeFormFill(paper.noticeForm, noticeRegistry);
  if (
    !isRecord(paper.proposal)
    || paper.proposal.layout?.name !== proposalPaperLayout.name
    || paper.proposal.layout?.version !== proposalPaperLayout.version
    || paper.proposal.page?.size !== 'letter'
    || paper.proposal.page?.direction !== 'upright'
    || paper.proposal.preliminary
    || paper.proposal.model?.preliminary
  ) {
    throw new ContractCompositionError('composed_document_invalid', 'Composed contract attached proposal is invalid.');
  }
  if (
    paper.proposal.letterhead.logo
    && (!paper.letterhead.logo || !sameLogo(paper.proposal.letterhead.logo, paper.letterhead.logo))
  ) {
    throw new ContractCompositionError('logo_conflict', 'Composed contract letterhead logo does not match the attached proposal logo.');
  }

  // Validate contract raw text before flow wrapping so unsupported whitespace or scalars fail loudly before font loads.
  validateContractText(paper.contract, textMode);

  const contractFramed = framePaper(paper.contract);
  const proposalFramed = frameProposalPaper(paper.proposal, textMode);
  if (contractFramed.width !== 612 || contractFramed.height !== 792 || proposalFramed.width !== 612 || proposalFramed.height !== 792) {
    throw new ContractCompositionError('composed_document_invalid', 'Composed contract and proposal pages must both be US Letter.');
  }

  const tools = paperTextHelpers(textMode);
  const originalCount = hasOriginalTemplate
    ? (showVerifiedOriginalPages || (!paper.mark && paper.originalTemplate!.renderedPdfSha256)
        ? paper.originalTemplate!.pageCount
        : 1)
    : 0;
  const contractCount = contractFramed.pages.length;
  const formCount = hasFormPage ? 1 : 0;
  const proposalCount = proposalFramed.pages.length;
  const totalPages = originalCount + contractCount + formCount + proposalCount;

  // Renumber contract flow pages continuously across the combined packet (starting after any original template pages).
  const contractPages: PaperCommand[][] = contractFramed.pages.map((page, index) => {
    const commands = page.map((command) => ({ ...command }));
    const last = commands.at(-1);
    if (!last || last.kind !== 'text' || !last.right || last.ink !== 'muted') {
      throw new ContractCompositionError('composed_document_invalid', `Contract page ${index + 1} is missing its continuous page footer.`);
    }
    const match = contractFooterPattern.exec(last.value);
    if (!match || Number(match[2]) !== index + 1 || Number(match[3]) !== contractCount) {
      throw new ContractCompositionError('composed_document_invalid', `Contract page ${index + 1} footer (${last.value}) could not be renumbered.`);
    }
    const nextTag = `${match[1]!} / ${originalCount + index + 1} of ${totalPages}`;
    const nextSize = tools.fit(nextTag, footerTagMaxWidth, 8.5, 'plain', 'footer page number');
    const { runs: _runs, ...rest } = last;
    commands[commands.length - 1] = { ...rest, value: nextTag, size: nextSize };
    return commands;
  });

  // Validate and attach exact Latin/Han fallback runs on contract pages when textMode is enabled.
  tools.position(contractPages);

  // Append proposal pages with exact original content, wrapping, and breaks; update only continuous page numbering
  // (and prepend DRAFT/SAMPLE watermark when the contract packet itself is not customer-ready).
  const mark = paper.mark;
  const markCommand: PaperCommand | null = mark
    ? (() => {
        const markWidth = measureWinAnsiText(mark, 110, 'bold');
        return {
          kind: 'text',
          value: mark,
          x: (612 - markWidth * 0.866) / 2,
          y: (792 + markWidth * 0.5) / 2,
          size: 110,
          face: 'bold',
          ink: 'mark',
          right: false,
          angle: 30,
        };
      })()
    : null;

  const originalPages: PaperCommand[][] = !hasOriginalTemplate
    ? []
    : showVerifiedOriginalPages || (!mark && paper.originalTemplate!.renderedPdfSha256)
      ? frameOriginalTemplatePages(paper.originalTemplate!, mark ? { mark, totalPages } : undefined)
      : [frameOriginalTemplatePlaceholder(paper.originalTemplate!, mark ?? 'DRAFT', markCommand, totalPages)];

  const proposalPages: PaperCommand[][] = proposalFramed.pages.map((page, index) => {
    const commands = page.map((command) => ({ ...command }));
    const last = commands.at(-1);
    if (!last || last.kind !== 'text' || !last.right || last.ink !== 'muted') {
      throw new ContractCompositionError('composed_document_invalid', `Appended proposal page ${index + 1} is missing its page footer.`);
    }
    const match = proposalFooterPattern.exec(last.value);
    if (!match || Number(match[1]) !== index + 1 || Number(match[2]) !== proposalCount) {
      throw new ContractCompositionError('composed_document_invalid', `Appended proposal page ${index + 1} footer (${last.value}) could not be renumbered.`);
    }
    const pageTag = labelWorkingProposal && mark ? 'Accepted proposal - draft, not for signing' : 'Accepted proposal';
    const nextTag = `${pageTag} / ${originalCount + contractCount + formCount + index + 1} of ${totalPages}`;
    const { runs: _runs, ...rest } = last;
    const updatedFooter: Extract<PaperCommand, { kind: 'text' }> = {
      ...rest,
      value: nextTag,
    };
    if (textMode) {
      const runs = positionPaperText({ ...updatedFooter, face: 'plain' });
      if (runs) updatedFooter.runs = runs;
    }
    commands[commands.length - 1] = updatedFooter;
    if (markCommand) commands.unshift({ ...markCommand });
    return commands;
  });

  // The kept contract carries the approved original full-size with nothing added to it, not even a mark. A marked
  // (DRAFT or SAMPLE) packet holds a labelled placeholder in its place unless it is a verified working preview with
  // complete non-Keep setup, which renders the original L&I page verbatim with its authorized fields inside the narrow
  // application-owned working preview frame.
  const formPageNumber = originalCount + contractCount + 1;
  const formPage = !hasFormPage ? undefined
    : mark && markCommand && !showVerifiedNoticeForm
      ? frameNoticeFormPlaceholder(mark, markCommand, formPageNumber, totalPages)
      : frameNoticeForm(
          paper.noticeForm!, noticeRegistry,
          mark ? { mark, pageNumber: formPageNumber, totalPages } : undefined,
        );

  return {
    width: 612,
    height: 792,
    pages: [...originalPages, ...contractPages, ...(formPage ? [formPage] : []), ...proposalPages],
  };
}

/**
 * The agency page's place in a DRAFT or SAMPLE packet: plain labelled text and the packet's own mark, with no values
 * from the original and nothing that could be taken for it. The screen and the PDF both draw these same commands.
 */
function frameNoticeFormPlaceholder(
  mark: 'DRAFT' | 'SAMPLE',
  markCommand: PaperCommand,
  pageNumber: number,
  totalPages: number,
): PaperCommand[] {
  const form = noticeToCustomerForm;
  const middle = 612 / 2;
  const line = (value: string, y: number, size: number, face: 'plain' | 'bold' | 'serif', ink: 'dark' | 'muted'): PaperCommand =>
    ({ kind: 'text', value, x: middle, y, size, face, ink, center: true });
  return [
    { ...markCommand },
    { kind: 'box', x: 54, y: 54, width: 612 - 108, height: 792 - 108, ink: 'rule' },
    line('Notice to Customer', 250, 20, 'serif', 'dark'),
    line(`Washington L&I form ${form.formNumber} (${form.revision})`, 272, 10, 'plain', 'muted'),
    line(`${mark} PLACEHOLDER - NOT THE AGENCY FORM`, 306, 12, 'bold', 'dark'),
    line("The agency's original page is not shown in a draft.", 326, 10, 'plain', 'dark'),
    line('It prints here, unchanged, in the kept contract, once setup is complete.', 342, 10, 'plain', 'dark'),
    line(`${mark} preview - not for signature`, 372, 10, 'plain', 'muted'),
    { kind: 'text', value: `Notice to Customer / ${pageNumber} of ${totalPages}`, x: 612 - 54, y: 792 - 40, size: 8.5, face: 'plain', ink: 'muted', right: true },
  ];
}

/** Refuse filled values that are not the original's designated fields in order. Fitting them to the widgets is separate. */
function checkNoticeFormFill(fill: NoticeFormFill, form: ApprovedForm) {
  const expected = form.fields.filter((field) => Object.values(form.fill).some((names) => names.includes(field.name)));
  if (
    !isRecord(fill)
    || fill.form !== form.formNumber
    || fill.revision !== form.revision
    || typeof fill.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(fill.sha256)
    || !Array.isArray(fill.fields)
    || fill.fields.length !== expected.length
    || !fill.fields.every((field, index) => isRecord(field) && field.name === expected[index]!.name && typeof field.value === 'string')
  ) {
    throw new ContractCompositionError('composed_document_invalid', `Composed ${form.formNumber} field values are invalid.`);
  }
}

// Application-owned narrow working-preview frame for imported pages on US Letter (612 x 792 pt):
// 24 pt top & bottom warning strips with a 7.68 pt white gap leave a 92% proportionately contained original (563.04 x 728.64 pt).
const workingPreviewFrameBox = { x: 24.48, y: 31.68, width: 563.04, height: 728.64 } as const;

function workingPreviewPageFrame(
  mark: 'DRAFT' | 'SAMPLE',
  pageTag: string,
  pageNumber: number,
  totalPages: number,
): PaperCommand[] {
  const statusLabel = mark === 'SAMPLE' ? 'Sample' : 'Draft';
  const { x, y, width, height } = workingPreviewFrameBox;
  return [
    // Half a point outside the contained original, so the 0.5 pt border stroke never paints over its edge.
    { kind: 'box', x: x - 0.5, y: y - 0.5, width: width + 1, height: height + 1, ink: 'rule' },
    { kind: 'fill', x: 0, y: 0, width: 612, height: 24, ink: 'light' },
    { kind: 'rule', x: 0, y: 24, width: 612, ink: 'rule', weight: 0.5 },
    {
      kind: 'text',
      value: `${mark} WORKING PREVIEW - NOT FOR KEEP OR SIGNING`,
      x: 306,
      y: 15.5,
      size: 8.5,
      face: 'bold',
      ink: 'dark',
      center: true,
    },
    { kind: 'fill', x: 0, y: 768, width: 612, height: 24, ink: 'light' },
    { kind: 'rule', x: 0, y: 768, width: 612, ink: 'rule', weight: 0.5 },
    {
      kind: 'text',
      value: `${statusLabel} working preview - not for signature`,
      x: workingPreviewFrameBox.x,
      y: 783,
      size: 8,
      face: 'plain',
      ink: 'dark',
    },
    {
      kind: 'text',
      value: `${pageTag} / ${pageNumber} of ${totalPages}`,
      x: workingPreviewFrameBox.x + workingPreviewFrameBox.width,
      y: 783,
      size: 8,
      face: 'plain',
      ink: 'muted',
      right: true,
    },
  ];
}

function frameNoticeForm(
  fill: NoticeFormFill,
  form: ApprovedForm,
  workingFrame?: { mark: 'DRAFT' | 'SAMPLE'; pageNumber: number; totalPages: number },
): PaperCommand[] {
  checkNoticeFormFill(fill, form);
  let fields;
  try {
    fields = placeNoticeFormText(form, fill);
  } catch (error) {
    if (error instanceof NoticeFormValueTooLong) {
      throw new ContractCompositionError('notice_form_value_too_long', error.message, { form: form.formNumber, field: error.field });
    }
    throw error;
  }
  const [, , width, height] = form.box;
  if (!workingFrame) {
    return [{ kind: 'form', x: 0, y: 0, width, height, form: form.formNumber, revision: form.revision, sha256: fill.sha256, fields }];
  }
  return [
    { kind: 'form', ...workingPreviewFrameBox, form: form.formNumber, revision: form.revision, sha256: fill.sha256, fields },
    ...workingPreviewPageFrame(workingFrame.mark, 'Notice to Customer', workingFrame.pageNumber, workingFrame.totalPages),
  ];
}

function checkOriginalTemplateFill(fill: OriginalContractTemplateFill) {
  const hex64 = /^[0-9a-f]{64}$/;
  const hasFilledDocx = fill.filledDocxSha256 !== null;
  const hasBindingDigest = fill.bindingDigest !== null;
  const validVerification = fill.pdfVerification === 'none'
    || fill.pdfVerification === 'unverified_working_preview'
    || fill.pdfVerification === 'verified_working_preview';
  if (
    !isRecord(fill)
    || typeof fill.templateId !== 'string' || !fill.templateId.trim()
    || typeof fill.title !== 'string' || !fill.title.trim()
    || typeof fill.templateSha256 !== 'string' || !hex64.test(fill.templateSha256)
    || typeof fill.pinDigest !== 'string' || !hex64.test(fill.pinDigest)
    || hasFilledDocx !== hasBindingDigest
    || (fill.filledDocxSha256 !== null && (typeof fill.filledDocxSha256 !== 'string' || !hex64.test(fill.filledDocxSha256)))
    || (fill.bindingDigest !== null && (typeof fill.bindingDigest !== 'string' || !hex64.test(fill.bindingDigest)))
    || (!hasBindingDigest && (fill.renderedPdfSha256 !== null || fill.pdfVerification !== 'none'))
    || (fill.renderedPdfSha256 !== null && (typeof fill.renderedPdfSha256 !== 'string' || !hex64.test(fill.renderedPdfSha256)))
    || !validVerification
    || (fill.pdfVerification === 'none' && fill.renderedPdfSha256 !== null)
    || (fill.pdfVerification !== 'none' && fill.renderedPdfSha256 === null)
    || (fill.pdfVerification !== 'verified_working_preview' && fill.verificationReceipt !== undefined)
    || !isWholeNonNegative(fill.pageCount) || fill.pageCount < 1
    || !isRecord(fill.entries)
    || !Array.isArray(fill.signingBlanks)
    || !isRecord(fill.reconciliation)
  ) {
    throw new ContractCompositionError('composed_document_invalid', 'Composed original contract template metadata is invalid.');
  }
  if (fill.pdfVerification === 'verified_working_preview') {
    const receipt = fill.verificationReceipt;
    if (
      !isRecord(receipt)
      || receipt.schema !== renderedContractCompletenessSchema
      || receipt.templateSha256 !== fill.templateSha256
      || receipt.filledDocxSha256 !== fill.filledDocxSha256
      || receipt.renderedPdfSha256 !== fill.renderedPdfSha256
      || receipt.bindingDigest !== fill.bindingDigest
      || typeof receipt.planSha256 !== 'string' || !hex64.test(receipt.planSha256)
      || typeof receipt.evidenceSha256 !== 'string' || !hex64.test(receipt.evidenceSha256)
      || typeof receipt.receiptDigest !== 'string' || !hex64.test(receipt.receiptDigest)
      || !isRecord(receipt.extractor)
      || typeof receipt.extractor.name !== 'string' || !receipt.extractor.name.trim()
      || typeof receipt.extractor.version !== 'string' || !receipt.extractor.version.trim()
      || receipt.extractor.clipAware !== true
      || receipt.extractor.visibilityAware !== true
      || typeof receipt.extractor.rasterVisibilityVerified !== 'boolean'
      || typeof receipt.extractor.clipGeometryVerified !== 'boolean'
      || receipt.pageCount !== fill.pageCount
      || !isWholeNonNegative(receipt.paragraphsVerified)
      || !isWholeNonNegative(receipt.tablesVerified)
      || !isWholeNonNegative(receipt.rowsVerified)
      || !isWholeNonNegative(receipt.linesVerified)
      || !isWholeNonNegative(receipt.headerFooterLinesIsolated)
      || !Array.isArray(receipt.splitCantSplitRows)
    ) {
      throw new ContractCompositionError('composed_document_invalid', 'Verified original contract template preview is missing a valid completeness receipt.');
    }
  }
}

function frameOriginalTemplatePlaceholder(
  fill: OriginalContractTemplateFill,
  mark: 'DRAFT' | 'SAMPLE',
  markCommand: PaperCommand | null,
  totalPages: number,
): PaperCommand[] {
  const middle = 612 / 2;
  const line = (value: string, y: number, size: number, face: 'plain' | 'bold' | 'serif', ink: 'dark' | 'muted'): PaperCommand =>
    ({ kind: 'text', value, x: middle, y, size, face, ink, center: true });
  const rec = fill.reconciliation;
  const bindingSummary = fill.bindingDigest ? `binding ${fill.bindingDigest.slice(0, 12)}` : 'binding pending';
  return [
    ...(markCommand ? [{ ...markCommand }] : []),
    { kind: 'box', x: 54, y: 54, width: 612 - 108, height: 792 - 108, ink: 'rule' },
    line(fill.title, 212, 20, 'serif', 'dark'),
    line(`Template ${fill.templateId} · template ${fill.templateSha256.slice(0, 12)} · ${bindingSummary}`, 234, 9.5, 'plain', 'muted'),
    line(`${mark} WORKING PREVIEW - NOT FOR KEEP OR SIGNING`, 270, 12, 'bold', 'dark'),
    line('Filled DOCX output is for working review only; Keep is blocked without trusted PDF correspondence.', 292, 9.5, 'plain', 'dark'),
    line(`Accepted revision ${rec.estimateRevision} · Pretax ${formatMoney(rec.pretaxCents)} · Tax ${formatMoney(rec.taxCents)} · Total ${formatMoney(rec.totalCents)}`, 316, 10, 'plain', 'dark'),
    line(`Schedule of Values: ${rec.scheduleOfValues.length} categories · Allowances: ${rec.allowances.length} · Signing blanks: ${fill.signingBlanks.length}`, 334, 10, 'plain', 'muted'),
    line(
      fill.renderedPdfSha256
        ? `Unverified working preview PDF (${fill.pageCount} pages, ${fill.renderedPdfSha256.slice(0, 12)}) — correspondence to filled DOCX is not verified.`
        : fill.filledDocxSha256
          ? 'No working preview PDF attached. Download the filled DOCX for local review.'
          : 'Complete all required template entries before generating the filled DOCX.',
      362,
      9.5,
      'plain',
      'muted',
    ),
    { kind: 'text', value: `Working preview / 1 of ${totalPages}`, x: 612 - 54, y: 792 - 40, size: 8.5, face: 'plain', ink: 'muted', right: true },
  ];
}

function frameOriginalTemplatePages(
  fill: OriginalContractTemplateFill,
  workingFrame?: { mark: 'DRAFT' | 'SAMPLE'; totalPages: number },
): PaperCommand[][] {
  const rec = fill.reconciliation;
  const summary = [
    { label: 'Template', value: `${fill.templateId} (${fill.templateSha256.slice(0, 12)})` },
    { label: 'Binding', value: fill.bindingDigest ? fill.bindingDigest.slice(0, 12) : 'pending' },
    { label: 'Accepted revision', value: `Revision ${rec.estimateRevision}` },
    { label: 'Pretax subtotal', value: formatMoney(rec.pretaxCents) },
    { label: 'Estimated tax', value: formatMoney(rec.taxCents) },
    { label: 'Contract total', value: formatMoney(rec.totalCents) },
    { label: 'Schedule of Values', value: `${rec.scheduleOfValues.length} categories (pretax)` },
    { label: 'Allowances', value: `${rec.allowances.length} included` },
  ];
  const signingBlanks = fill.signingBlanks
    .filter((entry) => entry.scope === 'signature_or_initials')
    .map((entry) => entry.key);
  const verification = fill.pdfVerification === 'verified_working_preview'
    ? ('verified_working_preview' as const)
    : ('unverified_working_preview' as const);
  const receiptDigest = fill.verificationReceipt?.receiptDigest;
  const placement = workingFrame ? workingPreviewFrameBox : { x: 0, y: 0, width: 612, height: 792 };
  return Array.from({ length: fill.pageCount }, (_, pageIndex): PaperCommand[] => [
    {
      kind: 'original-page',
      ...placement,
      title: fill.title,
      templateSha256: fill.templateSha256,
      bindingDigest: fill.bindingDigest!,
      renderedPdfSha256: fill.renderedPdfSha256!,
      workingPreviewOnly: fill.pdfVerification !== 'none',
      pdfVerification: verification,
      ...(receiptDigest ? { receiptDigest } : {}),
      pageIndex,
      pageNumber: pageIndex + 1,
      pageCount: fill.pageCount,
      ...(pageIndex === 0 ? { summary, signingBlanks } : {}),
    },
    ...(workingFrame
      ? workingPreviewPageFrame(workingFrame.mark, 'Working preview', pageIndex + 1, workingFrame.totalPages)
      : []),
  ]);
}

/** Render the composed contract packet PDF through the shared renderPaperFrame / pdfWriter kit. */
export function renderContractPacket(
  Engine: typeof jsPDF,
  paper: ContractPacketDocument,
  identity: PaperIdentity,
  font: Uint8Array,
  options?: {
    textMode?: PaperTextMode;
    readFallbackFont?: (font: PaperFallbackFont) => Uint8Array;
    readApprovedForm?: ReadApprovedForm;
    noticeRegistry?: ApprovedForm;
    readOriginalContractPdf?: ReadOriginalContractPdf;
  },
): Uint8Array {
  const framed = frameContractPacket(paper, options?.textMode, options?.noticeRegistry);
  const neededFaces = paperFallbackFaces(framed.pages);
  if (neededFaces.length > 0 && !options?.readFallbackFont) {
    throw new Error(
      `The contract packet requires fallback font(s) (${neededFaces.join(', ')}) for non-WinAnsi text; pass readFallbackFont.`,
    );
  }
  return renderPaperFrame(
    Engine,
    framed,
    identity,
    font,
    paper.letterhead.logo,
    options?.readFallbackFont,
    options?.readApprovedForm,
    options?.readOriginalContractPdf,
  );
}

/** Deterministic PDF identity derived from the immutable composed contract packet content. */
export function contractPacketIdentity(paper: ContractPacketDocument): PaperIdentity {
  return {
    creationDate: '2000-01-01T00:00:00Z',
    id: sha256Hex(JSON.stringify(paper)).slice(0, 32).toUpperCase(),
  };
}

export function contractPacketFileName(jobId: string, draft = false): string {
  const base = contractPaperFileName(jobId);
  return draft ? base.replace(/\.pdf$/i, '-draft.pdf') : base;
}
