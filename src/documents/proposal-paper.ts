import { businessLetterhead, type Business, type BusinessLetterhead } from '../billing/model.ts';
import { sampleWordingNotice, wordingField } from '../billing/wording-fields.ts';
import { formatMoney } from '../draws/model.ts';
import { sha256Hex } from '../draws/packet.ts';
import type { jsPDF } from 'jspdf';
import type { Packet, PacketAllowance } from '../jobs/packet.ts';
import { canonicalJson } from '../jobs/revision.ts';
import { paperFallbackFaces, paperTextHelpers, type PaperCommand } from './paper-frame.ts';
import type { PaperIdentity, PaperLayout, PaperLogo } from './paper.ts';
import type { PaperFallbackFont, PaperTextMode } from './paper-text.ts';
import { renderPaperFrame } from './render-paper.ts';
import type { PaperEntry } from './wording.ts';

export const proposalPaperLayout = { name: 'proposal-condensed', version: 1 } as const satisfies PaperLayout;

/** Opt-in fallback text mode bound to the Condensed proposal layout version. */
export function proposalTextMode(paper: { layout: PaperLayout }): PaperTextMode | undefined {
  return paper.layout.name === proposalPaperLayout.name && paper.layout.version === proposalPaperLayout.version
    ? 'latin-han-core-v1'
    : undefined;
}

const mediumDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

// Trim only ASCII spaces, tabs, LF and CRLF so unsupported Unicode whitespace or bare CR reaches paper validation intact.
const trimAscii = (value: string) => value.replace(/^[ \t]+|[ \t]+$/g, '');
const trimAsciiBlock = (value: string) => value.replace(/^(?:\r\n|[ \t\n])+/, '').replace(/(?:\r\n|[ \t\n])+$/, '');

const pageWidth = 612;
const pageHeight = 792;
const margin = 28;
const span = pageWidth - margin * 2;
const leftX = margin + 5; // 33 pt
const rightEdge = pageWidth - margin; // 584 pt
const rightTextX = rightEdge - 5; // 579 pt
const itemNameX = 91.38;
const scheduleTaskX = 88;
const scheduleStartX = 377.72;
const scheduleFinishX = 483.36;
const templateDurationRightX = 395;
const templateAfterX = 410;
const bandHeight = 18;
const bodyLeading = 14;
const footerRuleY = pageHeight - 30; // 762 pt
const footerTextY = pageHeight - 17; // 775 pt
const contentEnd = footerRuleY - 14; // 748 pt

const ALLOWANCE_NOTE =
  'Allowance amounts shown repeat the budgets already included in Specifications. Actual cost differences are billed or credited at selection.';
export const legacyAllowanceNoteV1 = ALLOWANCE_NOTE;
export const proposalAllowanceDisclosurePaperId = 'proposal.allowance_disclosure' as const;
const allowanceDisclosureLimit = 2_000;
const hex64 = /^[0-9a-f]{64}$/;

export type ProposalAllowanceDisclosureInput = {
  /** Versioned disclosure slot (v2 = private approved wording loaded from wording-store/v1). */
  version: 2;
  paper: typeof proposalAllowanceDisclosurePaperId;
  /** Trimmed approved disclosure text. */
  body: string;
  /** Canonical SHA-256 of `{ body }` for immutable text integrity verification. */
  sha256: string;
  /** Wording-store `PaperEntry.sha256` tying back to loaded wording provenance. */
  wordingSha256: string;
  source: string;
  loadedAt: string;
  sample?: boolean;
};

export type ProposalAllowanceDisclosureProvenance = {
  version: 2;
  paper: typeof proposalAllowanceDisclosurePaperId;
  sha256: string;
  wordingSha256: string;
  source: string;
  loadedAt: string;
  sample?: true;
};

/** Compute the canonical digest of trimmed proposal allowance disclosure text. */
export function proposalAllowanceDisclosureDigest(body: string): string {
  return sha256Hex(canonicalJson({ body }));
}

/** Build a versioned v2 allowance disclosure input from a loaded `proposal.allowance_disclosure` wording entry. */
export function proposalAllowanceDisclosureFromWording(
  entry: Pick<PaperEntry, 'slots' | 'sha256' | 'source' | 'loadedAt' | 'sample'> | null | undefined,
): ProposalAllowanceDisclosureInput | null {
  if (!entry) return null;
  const body = trimAsciiBlock(entry.slots.body);
  if (!body) return null;
  return {
    version: 2,
    paper: proposalAllowanceDisclosurePaperId,
    body,
    sha256: proposalAllowanceDisclosureDigest(body),
    wordingSha256: entry.sha256,
    source: entry.source,
    loadedAt: entry.loadedAt,
    ...(entry.sample ? { sample: true } : {}),
  };
}

/**
 * Validate a versioned v2 allowance disclosure stored on a `ProposalPaperDocument` and reconstruct
 * its canonical `ProposalAllowanceDisclosureInput`. Throws on malformed provenance, digest mismatch,
 * or disallowed field marks.
 */
export function validateProposalAllowanceDisclosure(
  note: string,
  disclosure: unknown,
): ProposalAllowanceDisclosureInput {
  if (!disclosure || typeof disclosure !== 'object' || Array.isArray(disclosure)) {
    throw new Error('Proposal allowance disclosure metadata is invalid.');
  }
  const record = disclosure as Record<string, unknown>;
  if (record.version !== 2) {
    throw new Error(`Unsupported proposal allowance disclosure version (${String(record.version)}).`);
  }
  if (record.paper !== proposalAllowanceDisclosurePaperId) {
    throw new Error(`Unexpected proposal allowance disclosure paper ID (${String(record.paper)}).`);
  }
  if (typeof record.sha256 !== 'string' || !hex64.test(record.sha256)) {
    throw new Error('Proposal allowance disclosure sha256 is invalid.');
  }
  if (typeof record.wordingSha256 !== 'string' || !hex64.test(record.wordingSha256)) {
    throw new Error('Proposal allowance disclosure wordingSha256 is invalid.');
  }
  if (typeof record.source !== 'string' || !record.source.trim() || record.source.length > 200) {
    throw new Error('Proposal allowance disclosure provenance source is invalid.');
  }
  if (typeof record.loadedAt !== 'string' || !record.loadedAt.trim()) {
    throw new Error('Proposal allowance disclosure provenance loadedAt is invalid.');
  }
  if (record.sample !== undefined && record.sample !== true) {
    throw new Error('Proposal allowance disclosure sample flag is invalid.');
  }
  const sample = record.sample === true;
  let body = note;
  if (sample) {
    const prefix = `${sampleWordingNotice}\n\n`;
    if (!note.startsWith(prefix)) {
      throw new Error('Sample proposal allowance disclosure is missing its sample notice.');
    }
    body = note.slice(prefix.length);
  }
  const trimmed = trimAsciiBlock(body);
  if (!trimmed || trimmed !== body || trimmed.length > allowanceDisclosureLimit) {
    throw new Error('Proposal allowance disclosure text is empty or exceeds its length limit.');
  }
  if (trimmed.search(wordingField) !== -1) {
    throw new Error('Proposal allowance disclosure text cannot contain {field} marks.');
  }
  if (proposalAllowanceDisclosureDigest(trimmed) !== record.sha256) {
    throw new Error('Proposal allowance disclosure text does not match its immutable SHA-256 digest.');
  }
  return {
    version: 2,
    paper: proposalAllowanceDisclosurePaperId,
    body: trimmed,
    sha256: record.sha256,
    wordingSha256: record.wordingSha256,
    source: record.source,
    loadedAt: record.loadedAt,
    ...(sample ? { sample: true } : {}),
  };
}

const CUSTOMER_FURNISHED_INTRO =
  'Supply not included. Customer provides these items; quantities and selections to agree. Installation only as listed in the priced scope.';
const SCHEDULE_DISCLAIMER =
  'Dates are our working plan and shift with weather, inspections and material lead times. Your project manager keeps this current.';

export type ProposalPaperInput = {
  /** Immutable canonical Packet projection (working or frozen accepted snapshot). */
  packet: Packet;
  /** Optional explicit letterhead; projected through businessLetterhead so install-local registration fields never leak. */
  business?: Business | BusinessLetterhead | null;
  logo?: PaperLogo;
  /** Human project name shown under PROJECT; defaults to siteLabel or customerName, never a raw job ID or revision label. */
  projectName?: string;
  /** Explicit ISO date (YYYY-MM-DD) or formatted date string; omitted when null/empty (never reads the live clock). */
  date?: string | null;
  /** Explicit rendering context; does not inspect live lock/revision state. */
  mode?: 'working' | 'accepted';
  /** When true, throws if the proposal is preliminary or incomplete and cannot be accepted. */
  requireAcceptedReady?: boolean;
  /**
   * Optional versioned v2 allowance disclosure loaded from private wording (`proposal.allowance_disclosure`).
   * Omit for legacy v1 proposals so prior accepted proposals regenerate byte-for-byte identically.
   */
  allowanceDisclosure?: ProposalAllowanceDisclosureInput | null;
};

export type ProposalPaperReadiness = {
  preliminary: boolean;
  acceptable: boolean;
  issues: string[];
};

export type ProposalSpecItem = {
  code: string;
  name: string;
  specification?: string;
  allowance: boolean;
  amount: string;
  pricedCents: number | null;
  pending: boolean;
};

export type ProposalSpecCategory = {
  code: string;
  name: string;
  heading: string;
  subtotal: string;
  pricedCents: number | null;
  incomplete: boolean;
  items: readonly ProposalSpecItem[];
};

export type ProposalDatedScheduleTask = {
  status: 'done' | 'confirmed' | 'tentative';
  statusLabel: string;
  name: string;
  start: string;
  finish: string;
};

export type ProposalDatedSchedulePhase = {
  name: string;
  dateRange: string;
  tasks: readonly ProposalDatedScheduleTask[];
};

export type ProposalTemplateScheduleTask = {
  name: string;
  duration: string;
  startsAfter: string;
};

export type ProposalTemplateSchedulePhase = {
  name: string;
  tasks: readonly ProposalTemplateScheduleTask[];
};

export type ProposalScheduleModel =
  | { kind: 'dated'; phases: readonly ProposalDatedSchedulePhase[]; disclaimer: string }
  | { kind: 'template'; templateName: string; phases: readonly ProposalTemplateSchedulePhase[] };

export type ProposalAllowanceRow = {
  code: string;
  name: string;
  amount: string;
  budgetCents: number | null;
  pending: boolean;
};

export type ProposalAmountTextRow = {
  text: string;
  amount: string | null;
  costCents: number | null;
};

export type ProposalPaperModel = {
  projectName: string;
  date: string;
  preliminary: boolean;
  footerLeft: 'Customer packet' | 'PRELIMINARY ESTIMATE';
  overview: string | null;
  specifications: {
    preliminaryBand: string | null;
    notes: readonly string[];
    categories: readonly ProposalSpecCategory[];
  } | null;
  total: {
    heading: string;
    label: string;
    amount: string;
    contractorChargeCents: number | null;
    taxNote: string;
  };
  schedule: ProposalScheduleModel | null;
  allowances: {
    rows: readonly ProposalAllowanceRow[];
    note: string;
    /** Present only on versioned v2 allowance disclosure proposals; omitted on legacy v1 proposals. */
    disclosure?: ProposalAllowanceDisclosureProvenance;
  } | null;
  exclusions: readonly ProposalAmountTextRow[];
  customerFurnished: {
    intro: string;
    rows: readonly string[];
  } | null;
  ownerSupplied: readonly ProposalAmountTextRow[];
  ownerObligations: readonly string[];
  plans: readonly string[];
};

export type ProposalPaperDocument = {
  layout: typeof proposalPaperLayout;
  page: { size: 'letter'; direction: 'upright' };
  letterhead: BusinessLetterhead & { logo?: PaperLogo };
  title: string;
  subject: string;
  shortName: string;
  preliminary: boolean;
  model: ProposalPaperModel;
};

function formatProposalDate(value: string | null | undefined): string {
  const trimmed = trimAscii(value ?? '');
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = new Date(`${trimmed}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === trimmed) {
      return mediumDate.format(parsed);
    }
  }
  return trimmed;
}

function formatIsoMediumDate(iso: string): string {
  const parsed = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? iso : mediumDate.format(parsed);
}

function assertWholeCents(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative whole number of cents.`);
  }
}

type AnalyzedProposalPricing = {
  preliminary: boolean;
  hasMissingTaxForTaxable: boolean;
  issues: string[];
  categories: ProposalSpecCategory[];
  shownPricedItemCount: number;
  displayedTotalCents: number | null;
  pendingItemIds: Set<string>;
  allPendingCategoryKeys: Set<string>;
  reconciliationError: string | null;
};

function formatBigIntMoney(value: bigint): string {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? formatMoney(Number(value)) : `${value.toString()} cents`;
}

function analyzeProposalPricing(packet: Packet): AnalyzedProposalPricing {
  if (packet.contractorChargeCents !== null) {
    assertWholeCents(packet.contractorChargeCents, 'Contractor charge total');
  }

  let categories: ProposalSpecCategory[];
  let shownPricedItemCount = 0;
  let shownItemTotal = 0n;
  let pendingItemCount = 0;
  let incompleteCategoryCount = 0;
  let pendingAllowanceCount = 0;
  const pendingItemIds = new Set<string>();
  const shownCategoryKeys = new Set<string>();
  const allPendingCategoryCandidates = new Set<string>();
  let reconciliationError: string | null = null;

  if (packet.categories !== undefined) {
    categories = [];
    const itemPriceById = new Map<string, { pending: boolean; pricedCents: number | null }>();

    for (const category of packet.categories) {
      if (category.pricedTotalCents !== null) {
        assertWholeCents(category.pricedTotalCents, `Category "${category.name}" subtotal`);
      }
      if (category.items.length === 0) {
        if (category.incomplete) incompleteCategoryCount += 1;
        continue;
      }

      const catCode = trimAscii(category.code);
      const catName = trimAscii(category.name);
      const heading = [catCode, catName].filter(Boolean).join(' ');
      let catItemsTotal = 0n;
      let hasPendingItem = false;

      const items: ProposalSpecItem[] = category.items.map((item) => {
        if (item.pricedTotalCents !== null) {
          assertWholeCents(item.pricedTotalCents, `Item "${item.name}" total`);
        }
        const pending = item.incomplete || item.pricedTotalCents === null;
        const pricedCents = pending ? null : item.pricedTotalCents!;
        if (pending) {
          hasPendingItem = true;
          pendingItemCount += 1;
          pendingItemIds.add(item.itemId);
        } else {
          shownPricedItemCount += 1;
          const big = BigInt(pricedCents!);
          shownItemTotal += big;
          catItemsTotal += big;
        }
        itemPriceById.set(item.itemId, { pending, pricedCents });

        const baseName = trimAscii(item.name);
        const allowance = item.allowance === true;
        const displayName = allowance && !/\(Allowance\)$/i.test(baseName)
          ? `${baseName} (Allowance)`
          : baseName;
        const spec = item.specification !== undefined ? trimAsciiBlock(item.specification) : undefined;
        return {
          code: trimAscii(item.code),
          name: displayName,
          ...(spec ? { specification: spec } : {}),
          allowance,
          amount: pending ? 'Price pending' : formatMoney(pricedCents!),
          pricedCents,
          pending,
        };
      });

      const categoryIncomplete = category.incomplete || category.pricedTotalCents === null || hasPendingItem;
      if (items.some((item) => !item.pending)) {
        shownCategoryKeys.add(category.categoryId);
        shownCategoryKeys.add(catName);
      } else {
        allPendingCategoryCandidates.add(category.categoryId);
        allPendingCategoryCandidates.add(catName);
      }
      if (categoryIncomplete) {
        incompleteCategoryCount += 1;
      } else if (catItemsTotal !== BigInt(category.pricedTotalCents!)) {
        reconciliationError ??= `Category "${catName}" subtotal (${formatMoney(category.pricedTotalCents!)}) does not reconcile with its displayed items (${formatBigIntMoney(catItemsTotal)}).`;
      }

      categories.push({
        code: catCode,
        name: catName,
        heading,
        subtotal: categoryIncomplete ? '' : formatMoney(category.pricedTotalCents!),
        pricedCents: categoryIncomplete ? null : category.pricedTotalCents,
        incomplete: categoryIncomplete,
        items,
      });
    }

    for (const allowance of packet.allowances ?? []) {
      if (allowance.budgetCents !== null) {
        assertWholeCents(allowance.budgetCents, `Allowance "${allowance.name}" budget`);
      }
      const pending = allowance.incomplete || allowance.budgetCents === null;
      if (pending) {
        pendingAllowanceCount += 1;
      } else {
        const specItem = itemPriceById.get(allowance.itemId);
        if (specItem && (specItem.pending || specItem.pricedCents !== allowance.budgetCents)) {
          reconciliationError ??= `Allowance "${trimAscii(allowance.name)}" budget (${formatMoney(allowance.budgetCents!)}) does not reconcile with its Specifications item amount (${specItem.pricedCents === null ? 'Price pending' : formatMoney(specItem.pricedCents)}).`;
        }
      }
    }
  } else {
    // Legacy v1 packet fallback: preserve saved lines grouped by category without inferring missing codes or allowances.
    const byCategory = new Map<string, { name: string; totalCents: number; items: ProposalSpecItem[] }>();
    for (const line of packet.lines) {
      const cents = line.totalCents ?? line.chargeCents;
      assertWholeCents(cents, `Line "${line.name}" total`);
      const categoryName = trimAscii(line.category) || 'Scope';
      let bucket = byCategory.get(categoryName);
      if (!bucket) {
        bucket = { name: categoryName, totalCents: 0, items: [] };
        byCategory.set(categoryName, bucket);
      }
      bucket.totalCents += cents;
      shownPricedItemCount += 1;
      shownItemTotal += BigInt(cents);
      const spec = line.explanation ? trimAsciiBlock(line.explanation) : undefined;
      bucket.items.push({
        code: '',
        name: trimAscii(line.name),
        ...(spec ? { specification: spec } : {}),
        allowance: false,
        amount: formatMoney(cents),
        pricedCents: cents,
        pending: false,
      });
    }
    categories = [...byCategory.values()].map((bucket) => ({
      code: '',
      name: bucket.name,
      heading: bucket.name,
      subtotal: formatMoney(bucket.totalCents),
      pricedCents: bucket.totalCents,
      incomplete: false,
      items: bucket.items,
    }));
    for (const allowance of packet.allowances ?? []) {
      if (allowance.budgetCents !== null) {
        assertWholeCents(allowance.budgetCents, `Allowance "${allowance.name}" budget`);
      }
      if (allowance.incomplete || allowance.budgetCents === null) pendingAllowanceCount += 1;
    }
  }

  const hasMissingTaxForTaxable =
    packet.taxRateBps === null &&
    (pendingItemCount > 0 ||
      incompleteCategoryCount > 0 ||
      packet.lines.some((line) => line.taxable === true) ||
      packet.incomplete.some((entry) => entry.taxable === true));

  const preliminary =
    packet.incomplete.length > 0 ||
    packet.contractorChargeCents === null ||
    pendingItemCount > 0 ||
    incompleteCategoryCount > 0 ||
    pendingAllowanceCount > 0;

  let displayedTotalCents: number | null;
  if (packet.categories !== undefined) {
    if (shownItemTotal > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Proposal displayed scope total exceeds supported cent range.');
    }
    const shownTotalNumber = shownPricedItemCount > 0 ? Number(shownItemTotal) : null;
    if (preliminary) {
      displayedTotalCents = shownTotalNumber;
    } else {
      if (shownItemTotal !== BigInt(packet.contractorChargeCents!)) {
        reconciliationError ??= `Proposal displayed scope total (${formatBigIntMoney(shownItemTotal)}) does not reconcile with packet contractor total (${formatMoney(packet.contractorChargeCents!)}).`;
      }
      displayedTotalCents = packet.contractorChargeCents!;
    }
  } else {
    displayedTotalCents = packet.contractorChargeCents;
  }

  const issues: string[] = [];
  if (packet.incomplete.length > 0) {
    issues.push(`${packet.incomplete.length} item${packet.incomplete.length === 1 ? '' : 's'} remain price pending.`);
  }
  if (hasMissingTaxForTaxable) {
    issues.push('Sales tax rate is missing; choose a tax rate, including 0%, before accepting.');
  }
  if (pendingItemCount > 0 && packet.incomplete.length === 0 && !hasMissingTaxForTaxable) {
    issues.push(`${pendingItemCount} scope item${pendingItemCount === 1 ? ' remains' : 's remain'} price pending.`);
  } else if (incompleteCategoryCount > 0 && pendingItemCount === 0 && packet.incomplete.length === 0 && !hasMissingTaxForTaxable) {
    issues.push(`${incompleteCategoryCount} scope ${incompleteCategoryCount === 1 ? 'category remains' : 'categories remain'} incomplete.`);
  }
  if (packet.contractorChargeCents === null) {
    issues.push('Estimate total is pending.');
  }
  if (pendingAllowanceCount > 0) {
    issues.push('One or more included allowances remain pending.');
  }
  if (reconciliationError) {
    issues.push(reconciliationError);
  }
  if (preliminary && issues.length === 0) {
    issues.push('Estimate pricing is incomplete.');
  }
  if (!trimAscii(packet.customerName)) {
    issues.push('Customer name is missing.');
  }
  if (!trimAscii(packet.siteLabel)) {
    issues.push('Project site address is missing.');
  }

  const allPendingCategoryKeys = new Set(
    [...allPendingCategoryCandidates].filter((key) => !shownCategoryKeys.has(key)),
  );

  return {
    preliminary,
    hasMissingTaxForTaxable,
    issues,
    categories,
    shownPricedItemCount,
    displayedTotalCents,
    pendingItemIds,
    allPendingCategoryKeys,
    reconciliationError,
  };
}

export function proposalPaperReadiness(input: ProposalPaperInput): ProposalPaperReadiness {
  const analysis = analyzeProposalPricing(input.packet);
  const issues = [...analysis.issues];
  if (input.packet.allowances?.length && input.allowanceDisclosure?.sample) {
    issues.push('Proposal allowance disclosure uses sample wording and cannot be accepted.');
  }
  return {
    preliminary: analysis.preliminary,
    acceptable: !analysis.preliminary && issues.length === 0,
    issues,
  };
}

function buildSpecifications(packet: Packet, pricing: AnalyzedProposalPricing): ProposalPaperModel['specifications'] {
  const notes = packet.specifications.map((row) => trimAsciiBlock(row.text)).filter(Boolean);
  const { categories, preliminary } = pricing;
  if (!notes.length && !categories.length) return null;
  return {
    preliminaryBand: preliminary ? 'Preliminary estimate \u00b7 prices pending' : null,
    notes,
    categories,
  };
}

function buildSchedule(packet: Packet): ProposalScheduleModel | null {
  const datedPhases = packet.datedSchedule?.filter((phase) => phase.tasks.length > 0) ?? [];
  if (datedPhases.length > 0) {
    const statusLabels = { done: 'Done', confirmed: 'Confirmed', tentative: 'Tentative' } as const;
    return {
      kind: 'dated',
      disclaimer: SCHEDULE_DISCLAIMER,
      phases: datedPhases.map((phase) => {
        const first = phase.tasks[0]!;
        let minStart = first.start;
        let maxFinish = first.finish;
        for (const task of phase.tasks) {
          if (task.start < minStart) minStart = task.start;
          if (task.finish > maxFinish) maxFinish = task.finish;
        }
        return {
          name: trimAscii(phase.name),
          dateRange: `${formatIsoMediumDate(minStart)} \u2013 ${formatIsoMediumDate(maxFinish)}`,
          tasks: phase.tasks.map((task) => ({
            status: task.status,
            statusLabel: statusLabels[task.status],
            name: trimAscii(task.name),
            start: formatIsoMediumDate(task.start),
            finish: formatIsoMediumDate(task.finish),
          })),
        };
      }),
    };
  }

  const template = packet.schedule;
  const templatePhases = template?.phases.filter((phase) => phase.tasks.length > 0) ?? [];
  if (template && templatePhases.length > 0) {
    const taskNames = new Map(
      template.phases.flatMap((phase) => phase.tasks.map((task) => [task.taskId, trimAscii(task.name)] as const)),
    );
    return {
      kind: 'template',
      templateName: trimAscii(template.name),
      phases: templatePhases.map((phase) => ({
        name: trimAscii(phase.name),
        tasks: phase.tasks.map((task) => {
          const predecessor = task.predecessorId ? (taskNames.get(task.predecessorId) ?? task.predecessorId) : '\u2014';
          return {
            name: trimAscii(task.name),
            duration: `${task.durationDays} ${task.durationDays === 1 ? 'day' : 'days'}`,
            startsAfter: predecessor,
          };
        }),
      })),
    };
  }
  return null;
}

function buildAllowances(
  allowances: readonly PacketAllowance[] | undefined,
  allowanceDisclosure?: ProposalAllowanceDisclosureInput | null,
): ProposalPaperModel['allowances'] {
  if (!allowances?.length) return null;
  const rows = allowances.map((allowance) => {
    const pending = allowance.incomplete || allowance.budgetCents === null;
    if (allowance.budgetCents !== null) {
      assertWholeCents(allowance.budgetCents, `Allowance "${allowance.name}" budget`);
    }
    return {
      code: trimAscii(allowance.code),
      name: trimAscii(allowance.name),
      amount: pending ? 'Price pending' : formatMoney(allowance.budgetCents!),
      budgetCents: pending ? null : allowance.budgetCents,
      pending,
    };
  });
  if (!allowanceDisclosure) {
    return { rows, note: ALLOWANCE_NOTE };
  }
  const trimmedBody = trimAsciiBlock(allowanceDisclosure.body);
  if (
    allowanceDisclosure.version !== 2
    || allowanceDisclosure.paper !== proposalAllowanceDisclosurePaperId
    || !trimmedBody
    || trimmedBody.length > allowanceDisclosureLimit
    || trimmedBody.search(wordingField) !== -1
    || !hex64.test(allowanceDisclosure.sha256)
    || !hex64.test(allowanceDisclosure.wordingSha256)
    || !allowanceDisclosure.source.trim()
    || !allowanceDisclosure.loadedAt.trim()
  ) {
    throw new Error('Proposal allowance disclosure metadata or text is invalid.');
  }
  if (proposalAllowanceDisclosureDigest(trimmedBody) !== allowanceDisclosure.sha256) {
    throw new Error('Proposal allowance disclosure text does not match its SHA-256 digest.');
  }
  const sample = allowanceDisclosure.sample === true;
  const note = sample ? `${sampleWordingNotice}\n\n${trimmedBody}` : trimmedBody;
  const disclosure: ProposalAllowanceDisclosureProvenance = {
    version: 2,
    paper: proposalAllowanceDisclosurePaperId,
    sha256: allowanceDisclosure.sha256,
    wordingSha256: allowanceDisclosure.wordingSha256,
    source: allowanceDisclosure.source,
    loadedAt: allowanceDisclosure.loadedAt,
    ...(sample ? { sample: true } : {}),
  };
  return { rows, note, disclosure };
}

function buildAmountRows(rows: readonly { text: string; costCents: number | null }[], label: string): ProposalAmountTextRow[] {
  return rows
    .map((row) => {
      const text = trimAsciiBlock(row.text);
      if (!text) return null;
      if (row.costCents !== null) assertWholeCents(row.costCents, `${label} "${text}"`);
      return {
        text,
        amount: row.costCents === null ? null : formatMoney(row.costCents),
        costCents: row.costCents,
      };
    })
    .filter((row): row is ProposalAmountTextRow => row !== null);
}

function taxNoteFor(packet: Packet, pricing: AnalyzedProposalPricing): string {
  if (packet.taxRateBps === null) {
    return 'Sales tax rate is not set yet; no sales tax was applied.';
  }
  if (packet.taxRateBps === 0 || packet.taxApplied === false) {
    return 'No sales tax was applied.';
  }
  if (packet.categories !== undefined) {
    if (pricing.shownPricedItemCount === 0 || (pricing.displayedTotalCents ?? 0) === 0) {
      return 'No sales tax was applied.';
    }
    if (packet.amounts !== undefined && (packet.amounts.taxCents === null || packet.amounts.taxCents === 0)) {
      return 'No sales tax was applied.';
    }
    if (pricing.preliminary && packet.lines.length > 0) {
      const hasTaxOnShownScope = packet.lines.some((line) => {
        if ((line.taxCents ?? 0) <= 0) return false;
        if (line.group && pricing.pendingItemIds.has(line.group.itemId)) return false;
        if (pricing.allPendingCategoryKeys.has(trimAscii(line.category))) return false;
        return true;
      });
      if (!hasTaxOnShownScope) return 'No sales tax was applied.';
    }
    return 'Sales tax is included where it applies.';
  }
  if (packet.tax && (packet.tax.taxCents === null || packet.tax.taxCents === 0)) {
    return 'No sales tax was applied.';
  }
  return 'Sales tax is included where it applies.';
}

function resolveLetterhead(input: ProposalPaperInput): BusinessLetterhead & { logo?: PaperLogo } {
  const source = input.business ?? input.packet.business;
  const projected: BusinessLetterhead = source
    ? {
        ...businessLetterhead(source),
        ...(source.website && trimAscii(source.website) ? { website: source.website } : {}),
      }
    : { name: '', address: '', phone: '', email: '', website: '' };
  return input.logo ? { ...projected, logo: input.logo } : projected;
}

/** Build the immutable Condensed customer proposal document model from a canonical Packet snapshot. */
export function proposalPaper(input: ProposalPaperInput): ProposalPaperDocument {
  const { packet } = input;
  const pricing = analyzeProposalPricing(packet);
  if (pricing.reconciliationError) {
    throw new Error(pricing.reconciliationError);
  }
  const acceptable = !pricing.preliminary && pricing.issues.length === 0;
  if ((input.requireAcceptedReady || input.mode === 'accepted') && pricing.preliminary) {
    throw new Error(`A preliminary proposal cannot be accepted: ${pricing.issues.join(' ')}`);
  }
  if ((input.requireAcceptedReady || input.mode === 'accepted') && pricing.hasMissingTaxForTaxable) {
    throw new Error(`Proposal is not ready for acceptance: ${pricing.issues.join(' ')}`);
  }
  if ((input.requireAcceptedReady || input.mode === 'accepted') && packet.allowances?.length && input.allowanceDisclosure?.sample) {
    throw new Error('Proposal allowance disclosure uses sample wording and cannot be accepted.');
  }
  if (input.requireAcceptedReady && !acceptable) {
    throw new Error(`Proposal is not ready for acceptance: ${pricing.issues.join(' ')}`);
  }

  const letterhead = resolveLetterhead(input);
  const projectName = trimAscii(input.projectName ?? '') || trimAscii(packet.siteLabel) || trimAscii(packet.customerName) || 'Proposal';
  const date = formatProposalDate(input.date);
  const preliminary = pricing.preliminary;
  const footerLeft = preliminary ? 'PRELIMINARY ESTIMATE' : 'Customer packet';

  const overview = packet.overview ? trimAsciiBlock(packet.overview) || null : null;
  const specifications = buildSpecifications(packet, pricing);
  const schedule = buildSchedule(packet);
  const allowances = buildAllowances(packet.allowances, input.allowanceDisclosure);
  const exclusions = buildAmountRows(packet.exclusions, 'Exclusion');
  const customerFurnishedRows = (packet.customerFurnished ?? []).map((row) => trimAsciiBlock(row.text)).filter(Boolean);
  const customerFurnished = customerFurnishedRows.length
    ? { intro: CUSTOMER_FURNISHED_INTRO, rows: customerFurnishedRows }
    : null;
  const ownerSupplied = buildAmountRows(packet.ownerPaid, 'Owner-supplied item');
  const ownerObligations = packet.ownerObligations.map((row) => trimAsciiBlock(row.text)).filter(Boolean);
  const plans = packet.plans.map((plan) => trimAscii(plan.name)).filter(Boolean);

  const model: ProposalPaperModel = {
    projectName,
    date,
    preliminary,
    footerLeft,
    overview,
    specifications,
    total: {
      heading: preliminary ? 'PRELIMINARY TOTAL \u2014 NOT A FINAL CONTRACT PRICE' : 'CONTRACT TOTAL',
      label: preliminary ? 'Priced items only' : 'Base estimate',
      amount: pricing.displayedTotalCents === null ? 'Price pending' : formatMoney(pricing.displayedTotalCents),
      contractorChargeCents: pricing.displayedTotalCents,
      taxNote: taxNoteFor(packet, pricing),
    },
    schedule,
    allowances,
    exclusions,
    customerFurnished,
    ownerSupplied,
    ownerObligations,
    plans,
  };

  const title = preliminary ? 'Preliminary proposal' : 'Proposal';
  return {
    layout: proposalPaperLayout,
    page: { size: 'letter', direction: 'upright' },
    letterhead,
    title,
    subject: projectName,
    shortName: footerLeft,
    preliminary,
    model,
  };
}

type ProposalTextTools = ReturnType<typeof paperTextHelpers>;

function buildHeader(
  paper: ProposalPaperDocument,
  tools: ProposalTextTools,
): { commands: PaperCommand[]; startY: number } {
  const { name, address, phone, email, website, logo } = paper.letterhead;
  const { projectName, date } = paper.model;
  const { checkRaw, fit, text, wrap } = tools;
  const leftMaxWidth = span * 0.56;
  const rightMaxWidth = span * 0.42;
  const commands: PaperCommand[] = [];

  checkRaw(name, 'letterhead name');
  checkRaw(address, 'letterhead address');
  checkRaw(phone, 'letterhead phone');
  checkRaw(website ?? '', 'letterhead website');
  checkRaw(email, 'letterhead email');
  checkRaw(projectName, 'project name');
  checkRaw(date, 'proposal date');

  let leftY = 24;
  if (logo) {
    const scale = Math.min(150 / logo.width, 34 / logo.height);
    const w = logo.width * scale;
    const h = logo.height * scale;
    commands.push({ kind: 'logo', logo, x: margin, y: leftY, width: w, height: h });
    leftY += h + 10;
  } else if (trimAscii(name)) {
    const nameLines = wrap(trimAscii(name), leftMaxWidth, 14, 'bold', 'letterhead name');
    for (const [index, line] of nameLines.entries()) {
      commands.push(text(line, margin, 38 + index * 16, 14, 'bold', 'dark'));
    }
    leftY = 38 + (nameLines.length - 1) * 16 + 14;
  } else {
    leftY = 58;
  }

  const addressText = trimAsciiBlock(address).replace(/\r?\n[ \t]*/g, ', ');
  if (addressText) {
    const addrLines = wrap(addressText, leftMaxWidth, 9, 'plain', 'letterhead address');
    for (const line of addrLines) {
      commands.push(text(line, margin, leftY, 9, 'plain', 'muted'));
      leftY += 12;
    }
  }
  const contact = [trimAscii(phone), trimAscii(website ?? ''), trimAscii(email)].filter(Boolean).join(' \u00b7 ');
  if (contact) {
    commands.push(text(contact, margin, leftY, fit(contact, leftMaxWidth, 9, 'plain', 'letterhead contact'), 'plain', 'muted'));
    leftY += 12;
  }

  // Right header: PROJECT eyebrow, bold project name, medium date (matching approved proposal.pdf).
  commands.push(text('PROJECT', rightEdge, 33, 8, 'bold', 'muted', true));
  const projectLines = wrap(projectName, rightMaxWidth, 12, 'bold', 'project name');
  let rightY = 49;
  for (const [index, line] of projectLines.entries()) {
    commands.push(text(line, rightEdge, rightY + index * 14, fit(line, rightMaxWidth, 12, 'bold', 'project name'), 'bold', 'dark', true));
  }
  rightY += (projectLines.length - 1) * 14;
  if (date) {
    rightY += 14;
    commands.push(text(date, rightEdge, rightY, fit(date, rightMaxWidth, 9, 'plain', 'proposal date'), 'plain', 'muted', true));
  }

  const ruleY = Math.max(95, leftY + 3, rightY + 12);
  commands.push({ kind: 'rule', x: margin, y: ruleY, width: span, ink: 'rule', weight: 0.6 });
  return { commands, startY: ruleY + 12 };
}

/**
 * Lay out the Condensed proposal into fixed US Letter pages (`PaperCommand[][]`), matching the
 * approved Condensed page order, typography, keep-with-heading rules, and continuation headers.
 */
export function frameProposalPaper(
  paper: ProposalPaperDocument,
  textMode?: PaperTextMode,
): {
  width: number;
  height: number;
  pages: PaperCommand[][];
} {
  const tools = paperTextHelpers(textMode);
  const { check, checkRaw, fit, measure, position, text, wrap } = tools;
  const header = buildHeader(paper, tools);
  const pages: PaperCommand[][] = [];
  let commands: PaperCommand[] = [];
  let y = header.startY;
  let activeSectionHeading: string | null = null;
  let activeContinuationDrawer: (() => void) | null = null;

  function startPage(continuation: boolean) {
    commands = header.commands.map((command) => ({ ...command }));
    pages.push(commands);
    y = header.startY;
    if (continuation && activeSectionHeading) {
      drawSectionHeading(activeSectionHeading, false);
      if (activeContinuationDrawer) activeContinuationDrawer();
    }
  }

  function ensureSpace(needed: number): boolean {
    if (y > header.startY && y + needed > contentEnd) {
      startPage(true);
      return true;
    }
    return false;
  }

  function drawSectionHeading(title: string, addTopGap: boolean) {
    if (addTopGap && y > header.startY) y += 12;
    commands.push(text(title, leftX, y + 12, fit(title, span - 10, 12, 'bold', 'section heading'), 'bold', 'dark'));
    y += 22;
  }

  function beginSection(title: string, minFirstUnitHeight: number) {
    activeSectionHeading = null;
    activeContinuationDrawer = null;
    const topGap = y > header.startY ? 12 : 0;
    ensureSpace(topGap + 22 + minFirstUnitHeight);
    drawSectionHeading(title, true);
    activeSectionHeading = title;
  }

  function drawBand(leftText: string, rightText = '', field = 'section band') {
    commands.push({ kind: 'fill', x: margin, y, width: span, height: bandHeight, ink: 'band' });
    const rightWidth = rightText ? Math.min(180, measure(rightText, 10, 'bold', field) + 8) : 0;
    const leftWidth = span - 10 - rightWidth;
    commands.push(text(leftText, leftX, y + 12.5, fit(leftText, leftWidth, 10, 'bold', field), 'bold', 'dark'));
    if (rightText) {
      commands.push(text(rightText, rightTextX, y + 12.5, fit(rightText, 180, 10, 'bold', field), 'bold', 'dark', true));
    }
    y += bandHeight + 4;
  }

  function drawWrappedParagraph(
    value: string,
    x: number,
    maxWidth: number,
    size = 10,
    face: 'plain' | 'bold' = 'plain',
    field = 'paragraph',
  ) {
    check(value, field);
    const paragraphs = value.split(/\r?\n[ \t]*\r?\n/).filter((part) => trimAsciiBlock(part).length > 0);
    for (const [pIndex, paragraph] of paragraphs.entries()) {
      if (pIndex > 0 && y > header.startY) y += 6;
      const lines = wrap(trimAsciiBlock(paragraph), maxWidth, size, face, field);
      for (const line of lines) {
        ensureSpace(bodyLeading);
        commands.push(text(line, x, y + 10, size, face, 'dark'));
        y += bodyLeading;
      }
    }
    y += 6;
  }

  startPage(false);
  const { model } = paper;

  // 1. OVERVIEW
  if (model.overview) {
    const firstLines = wrap(model.overview, span - 10, 10, 'plain', 'overview');
    beginSection('OVERVIEW', Math.min(2, firstLines.length) * bodyLeading);
    drawWrappedParagraph(model.overview, leftX, span - 10, 10, 'plain', 'overview');
  }

  // 2. SPECIFICATIONS
  if (model.specifications) {
    const { preliminaryBand, notes, categories } = model.specifications;
    const minSpecStart =
      (preliminaryBand ? bandHeight + 4 : 0) +
      (notes.length ? bodyLeading + 4 : categories.length ? bandHeight + 4 + 20 : bodyLeading);
    beginSection('SPECIFICATIONS', minSpecStart);
    if (preliminaryBand) {
      drawBand(preliminaryBand, '', 'preliminary banner');
    }
    for (const note of notes) {
      const lines = wrap(`\u2022 ${note}`, span - 10, 10, 'plain', 'specification note');
      ensureSpace(Math.min(2, lines.length) * bodyLeading + 4);
      for (const line of lines) {
        ensureSpace(bodyLeading);
        commands.push(text(line, leftX, y + 10, 10, 'plain', 'dark'));
        y += bodyLeading;
      }
      y += 4;
    }

    const amountReserved = 96;
    const itemNameWidth = rightTextX - itemNameX - amountReserved;
    const specBodyWidth = rightTextX - itemNameX;

    for (const category of categories) {
      const firstItem = category.items[0];
      const firstItemHeadingLines = firstItem
        ? wrap(firstItem.name, itemNameWidth, 10, 'bold', 'specification item name')
        : [];
      const firstItemSpecLines = firstItem?.specification
        ? wrap(firstItem.specification, specBodyWidth, 10, 'plain', 'specification item description')
        : [];
      const firstItemMinHeight = firstItem
        ? firstItemHeadingLines.length * bodyLeading + 4 + Math.min(2, firstItemSpecLines.length) * bodyLeading
        : 0;
      ensureSpace(bandHeight + 4 + firstItemMinHeight);
      drawBand(category.heading, category.subtotal, 'specification category heading');

      for (const item of category.items) {
        const headingLines = wrap(item.name, itemNameWidth, 10, 'bold', 'specification item name');
        const specLines = item.specification
          ? wrap(item.specification, specBodyWidth, 10, 'plain', 'specification item description')
          : [];
        // Keep the item heading together with its first specification lines (never orphan heading).
        const keepSpecLines = Math.min(specLines.length, 2);
        const minItemHeight =
          headingLines.length * bodyLeading +
          (specLines.length ? 4 + keepSpecLines * bodyLeading : 0) +
          6;
        ensureSpace(minItemHeight);

        if (item.code) {
          commands.push(text(item.code, leftX, y + 10, fit(item.code, itemNameX - leftX - 6, 10, 'bold', 'specification item code'), 'bold', 'dark'));
        }
        for (const [lineIndex, line] of headingLines.entries()) {
          commands.push(text(line, itemNameX, y + 10 + lineIndex * bodyLeading, 10, 'bold', 'dark'));
        }
        commands.push(text(item.amount, rightTextX, y + 10, fit(item.amount, amountReserved - 4, 10, 'plain', 'specification item amount'), 'plain', 'dark', true));
        y += headingLines.length * bodyLeading + 4;

        if (specLines.length) {
          for (const line of specLines) {
            ensureSpace(bodyLeading);
            commands.push(text(line, itemNameX, y + 10, 10, 'plain', 'dark'));
            y += bodyLeading;
          }
          y += 4;
        } else {
          y += 2;
        }
      }
    }
  }

  // 3. CONTRACT TOTAL / PRELIMINARY TOTAL
  {
    const taxLines = wrap(model.total.taxNote, span - 10, 10, 'plain', 'tax note');
    const totalBlockHeight = bandHeight + 4 + taxLines.length * bodyLeading + 6;
    beginSection(model.total.heading, totalBlockHeight);
    drawBand(model.total.label, model.total.amount, 'contract total');
    for (const line of taxLines) {
      commands.push(text(line, leftX, y + 10, 10, 'plain', 'dark'));
      y += bodyLeading;
    }
    y += 6;
  }

  // 4. SCHEDULE (dated takes precedence over template; repeats column headers on continuation pages)
  if (model.schedule) {
    if (model.schedule.kind === 'dated') {
      const drawDatedColumns = () => {
        commands.push(
          { kind: 'fill', x: margin, y, width: span, height: bandHeight, ink: 'band' },
          text('Status', leftX, y + 12.5, 10, 'bold', 'dark'),
          text('Task', scheduleTaskX, y + 12.5, 10, 'bold', 'dark'),
          text('Start', scheduleStartX, y + 12.5, 10, 'bold', 'dark'),
          text('Finish', scheduleFinishX, y + 12.5, 10, 'bold', 'dark'),
        );
        y += bandHeight + 3;
      };
      // Keep SCHEDULE heading + column header + first phase band + first task together
      beginSection('SCHEDULE', bandHeight + 3 + bandHeight + 4 + bodyLeading + 6);
      drawDatedColumns();
      activeContinuationDrawer = drawDatedColumns;

      const taskMaxWidth = scheduleStartX - scheduleTaskX - 8;
      const disclaimerLines = wrap(model.schedule.disclaimer, span - 10, 10, 'plain', 'schedule disclaimer');
      const disclaimerHeight = disclaimerLines.length * bodyLeading + 6;
      for (const [phaseIndex, phase] of model.schedule.phases.entries()) {
        const isLastPhase = phaseIndex === model.schedule.phases.length - 1;
        const firstTask = phase.tasks[0];
        const firstTaskLines = firstTask ? wrap(firstTask.name, taskMaxWidth, 10, 'plain', 'schedule task name') : [];
        const firstNeedsDisclaimer = isLastPhase && phase.tasks.length === 1 ? disclaimerHeight : 0;
        ensureSpace(bandHeight + 4 + Math.max(1, firstTaskLines.length) * bodyLeading + 6 + firstNeedsDisclaimer);
        drawBand(phase.name, phase.dateRange, 'schedule phase heading');

        for (const [taskIndex, task] of phase.tasks.entries()) {
          const isFinalTask = isLastPhase && taskIndex === phase.tasks.length - 1;
          const taskLines = wrap(task.name, taskMaxWidth, 10, 'plain', 'schedule task name');
          const rowHeight = Math.max(1, taskLines.length) * bodyLeading + 6;
          ensureSpace(rowHeight + (isFinalTask ? disclaimerHeight : 0));
          const statusFace = task.status === 'done' ? 'bold' : 'plain';
          const statusInk = task.status === 'done' ? 'dark' : 'muted';
          commands.push(
            text(task.statusLabel, leftX, y + 10, fit(task.statusLabel, scheduleTaskX - leftX - 4, 10, statusFace, 'schedule task status'), statusFace, statusInk),
            text(task.start, scheduleStartX, y + 10, fit(task.start, scheduleFinishX - scheduleStartX - 6, 10, 'plain', 'schedule task start'), 'plain', 'dark'),
            text(task.finish, scheduleFinishX, y + 10, fit(task.finish, rightTextX - scheduleFinishX, 10, 'plain', 'schedule task finish'), 'plain', 'dark'),
          );
          for (const [lineIndex, line] of taskLines.entries()) {
            commands.push(text(line, scheduleTaskX, y + 10 + lineIndex * bodyLeading, 10, 'plain', 'dark'));
          }
          y += rowHeight;
        }
      }
      activeContinuationDrawer = null;
      ensureSpace(disclaimerHeight);
      for (const line of disclaimerLines) {
        commands.push(text(line, leftX, y + 10, 10, 'plain', 'dark'));
        y += bodyLeading;
      }
      y += 6;
    } else {
      checkRaw(model.schedule.templateName, 'schedule template name');
      const drawTemplateColumns = () => {
        commands.push(
          { kind: 'fill', x: margin, y, width: span, height: bandHeight, ink: 'band' },
          text('Task', leftX, y + 12.5, 10, 'bold', 'dark'),
          text('Duration', templateDurationRightX, y + 12.5, 10, 'bold', 'dark', true),
          text('Starts after', templateAfterX, y + 12.5, 10, 'bold', 'dark'),
        );
        y += bandHeight + 3;
      };
      beginSection('SCHEDULE', bandHeight + 3 + bandHeight + 4 + bodyLeading + 6);
      drawTemplateColumns();
      activeContinuationDrawer = drawTemplateColumns;

      const taskMaxWidth = templateDurationRightX - leftX - 68;
      const afterMaxWidth = rightTextX - templateAfterX;
      for (const phase of model.schedule.phases) {
        const firstTask = phase.tasks[0];
        const firstLines = firstTask
          ? Math.max(
              wrap(firstTask.name, taskMaxWidth, 10, 'plain', 'schedule task name').length,
              wrap(firstTask.startsAfter, afterMaxWidth, 10, 'plain', 'schedule task predecessor').length,
            )
          : 1;
        ensureSpace(bandHeight + 4 + firstLines * bodyLeading + 6);
        drawBand(phase.name, '', 'schedule phase heading');

        for (const task of phase.tasks) {
          const taskLines = wrap(task.name, taskMaxWidth, 10, 'plain', 'schedule task name');
          const afterLines = wrap(task.startsAfter, afterMaxWidth, 10, 'plain', 'schedule task predecessor');
          const rowHeight = Math.max(taskLines.length, afterLines.length) * bodyLeading + 6;
          ensureSpace(rowHeight);
          for (const [lineIndex, line] of taskLines.entries()) {
            commands.push(text(line, leftX, y + 10 + lineIndex * bodyLeading, 10, 'plain', 'dark'));
          }
          commands.push(text(task.duration, templateDurationRightX, y + 10, 10, 'plain', 'dark', true));
          for (const [lineIndex, line] of afterLines.entries()) {
            commands.push(text(line, templateAfterX, y + 10 + lineIndex * bodyLeading, 10, 'plain', 'dark'));
          }
          y += rowHeight;
        }
      }
      activeContinuationDrawer = null;
      y += 4;
    }
  }

  // 5. ALLOWANCES
  if (model.allowances) {
    const amountReserved = 96;
    const nameWidth = rightTextX - itemNameX - amountReserved;
    const firstAllowanceLines = wrap(model.allowances.rows[0]!.name, nameWidth, 10, 'plain', 'allowance name');
    beginSection('ALLOWANCES', firstAllowanceLines.length * bodyLeading + 6);
    for (const row of model.allowances.rows) {
      const nameLines = wrap(row.name, nameWidth, 10, 'plain', 'allowance name');
      const rowHeight = nameLines.length * bodyLeading + 6;
      ensureSpace(rowHeight);
      if (row.code) {
        commands.push(text(row.code, leftX, y + 10, fit(row.code, itemNameX - leftX - 6, 10, 'bold', 'allowance code'), 'bold', 'dark'));
      }
      for (const [lineIndex, line] of nameLines.entries()) {
        commands.push(text(line, itemNameX, y + 10 + lineIndex * bodyLeading, 10, 'plain', 'dark'));
      }
      commands.push(text(row.amount, rightTextX, y + 10, fit(row.amount, amountReserved - 4, 10, 'plain', 'allowance amount'), 'plain', 'dark', true));
      y += rowHeight;
    }
    const noteParagraphs = model.allowances.note.split(/\r?\n[ \t]*\r?\n/).filter((part) => trimAsciiBlock(part).length > 0);
    for (const [pIndex, paragraph] of noteParagraphs.entries()) {
      if (pIndex > 0 && y > header.startY) y += 4;
      const noteLines = wrap(trimAsciiBlock(paragraph), span - 10, 10, 'plain', 'allowance note');
      ensureSpace(noteLines.length * bodyLeading + 6);
      for (const line of noteLines) {
        commands.push(text(line, leftX, y + 10, 10, 'plain', 'dark'));
        y += bodyLeading;
      }
    }
    y += 6;
  }

  // 6. EXCLUSIONS
  if (model.exclusions.length > 0) {
    beginSection('EXCLUSIONS', bodyLeading + 6);
    for (const row of model.exclusions) {
      const amountReserved = row.amount !== null ? Math.max(82, measure(row.amount, 10, 'plain', 'exclusion amount') + 12) : 0;
      const lines = wrap(`\u2022 ${row.text}`, span - 10 - amountReserved, 10, 'plain', 'exclusion');
      const rowHeight = lines.length * bodyLeading + 6;
      ensureSpace(rowHeight);
      for (const [lineIndex, line] of lines.entries()) {
        commands.push(text(line, leftX, y + 10 + lineIndex * bodyLeading, 10, 'plain', 'dark'));
      }
      if (row.amount !== null) {
        commands.push(text(row.amount, rightTextX, y + 10, fit(row.amount, amountReserved - 4, 10, 'plain', 'exclusion amount'), 'plain', 'dark', true));
      }
      y += rowHeight;
    }
  }

  // 7. Customer to furnish
  if (model.customerFurnished) {
    const introLines = wrap(model.customerFurnished.intro, span - 10, 10, 'plain', 'customer-furnished intro');
    const firstRowLines = wrap(model.customerFurnished.rows[0]!, span - 10, 10, 'plain', 'customer-furnished item');
    beginSection('Customer to furnish', introLines.length * bodyLeading + 6 + firstRowLines.length * bodyLeading + 6);
    for (const line of introLines) {
      ensureSpace(bodyLeading);
      commands.push(text(line, leftX, y + 10, 10, 'plain', 'dark'));
      y += bodyLeading;
    }
    y += 6;
    for (const itemText of model.customerFurnished.rows) {
      const lines = wrap(itemText, span - 10, 10, 'plain', 'customer-furnished item');
      const rowHeight = lines.length * bodyLeading + 6;
      ensureSpace(rowHeight);
      for (const [lineIndex, line] of lines.entries()) {
        commands.push(text(line, leftX, y + 10 + lineIndex * bodyLeading, 10, 'plain', 'dark'));
      }
      y += rowHeight;
    }
  }

  // 8. Owner-supplied (not in contract)
  if (model.ownerSupplied.length > 0) {
    beginSection('Owner-supplied (not in contract)', bodyLeading + 6);
    for (const row of model.ownerSupplied) {
      const amountReserved = row.amount !== null ? Math.max(82, measure(row.amount, 10, 'plain', 'owner-supplied amount') + 12) : 0;
      const lines = wrap(row.text, span - 10 - amountReserved, 10, 'plain', 'owner-supplied item');
      const rowHeight = lines.length * bodyLeading + 6;
      ensureSpace(rowHeight);
      for (const [lineIndex, line] of lines.entries()) {
        commands.push(text(line, leftX, y + 10 + lineIndex * bodyLeading, 10, 'plain', 'dark'));
      }
      if (row.amount !== null) {
        commands.push(text(row.amount, rightTextX, y + 10, fit(row.amount, amountReserved - 4, 10, 'plain', 'owner-supplied amount'), 'plain', 'dark', true));
      }
      y += rowHeight;
    }
  }

  // 9. Owner obligations
  if (model.ownerObligations.length > 0) {
    beginSection('Owner obligations', bodyLeading + 6);
    for (const obligation of model.ownerObligations) {
      const lines = wrap(`\u2022 ${obligation}`, span - 10, 10, 'plain', 'owner obligation');
      const rowHeight = lines.length * bodyLeading + 6;
      ensureSpace(rowHeight);
      for (const [lineIndex, line] of lines.entries()) {
        commands.push(text(line, leftX, y + 10 + lineIndex * bodyLeading, 10, 'plain', 'dark'));
      }
      y += rowHeight;
    }
  }

  // 10. Plans
  if (model.plans.length > 0) {
    beginSection('Plans', bodyLeading + 6);
    for (const name of model.plans) {
      const lines = wrap(`\u2022 ${name}`, span - 10, 10, 'plain', 'plan name');
      const rowHeight = lines.length * bodyLeading + 6;
      ensureSpace(rowHeight);
      for (const [lineIndex, line] of lines.entries()) {
        commands.push(text(line, leftX, y + 10 + lineIndex * bodyLeading, 10, 'plain', 'dark'));
      }
      y += rowHeight;
    }
  }

  // Footers on every page
  for (const [index, pageCommands] of pages.entries()) {
    pageCommands.push(
      { kind: 'rule', x: margin, y: footerRuleY, width: span, ink: 'rule', weight: 0.6 },
      text(model.footerLeft, margin, footerTextY, 9, 'plain', 'muted'),
      text(`Page ${index + 1} of ${pages.length}`, rightEdge, footerTextY, 9, 'plain', 'muted', true),
    );
  }

  position(pages);
  return { width: pageWidth, height: pageHeight, pages };
}

/** Render the Condensed proposal PDF through the shared renderPaperFrame / pdfWriter kit. */
export function renderProposalPaper(
  Engine: typeof jsPDF,
  paper: ProposalPaperDocument,
  identity: PaperIdentity,
  font: Uint8Array,
  options?: {
    textMode?: PaperTextMode;
    readFallbackFont?: (font: PaperFallbackFont) => Uint8Array;
  },
): Uint8Array {
  const framed = frameProposalPaper(paper, options?.textMode);
  const neededFaces = paperFallbackFaces(framed.pages);
  if (neededFaces.length > 0 && !options?.readFallbackFont) {
    throw new Error(
      `The proposal requires fallback font(s) (${neededFaces.join(', ')}) for non-WinAnsi text; pass readFallbackFont.`,
    );
  }
  return renderPaperFrame(Engine, framed, identity, font, paper.letterhead.logo, options?.readFallbackFont);
}

/** Deterministic PDF identity derived from the immutable proposal document content. */
export function proposalPaperIdentity(paper: ProposalPaperDocument): PaperIdentity {
  return {
    creationDate: '2000-01-01T00:00:00Z',
    id: sha256Hex(JSON.stringify(paper)).slice(0, 32).toUpperCase(),
  };
}

export function proposalPaperFileName(jobId: string, preliminary = false): string {
  const safe = jobId.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'job';
  return preliminary ? `proposal-${safe}-preliminary.pdf` : `proposal-${safe}.pdf`;
}
