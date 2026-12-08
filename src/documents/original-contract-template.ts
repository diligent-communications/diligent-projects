/**
 * Pure-TypeScript original-template contract pin validator, accepted-revision financial reconciler,
 * explicit-input readiness evaluator, and lossless DOCX token/row filler.
 *
 * Zero Node-only imports: runs identically in Node 24, browsers, and Cloudflare Workers.
 * Contains NO personal contract wording, real company/customer data, or private paths.
 */

import type { Business } from '../billing/model.ts';
import { formatMoney, formatRate } from '../draws/model.ts';
import { sha256HexBytes } from '../draws/packet.ts';
import {
  groupedEstimateAmounts,
  projectLine,
  readEstimateDraft,
  type EstimateItem,
  type StructuredEstimate,
} from '../estimate/model.ts';
import { estimatePacketDigest } from '../jobs/packet.ts';
import type { JobSnapshot } from '../jobs/revision.ts';
import type { AcceptedContractSource } from './contract-packet.ts';
import { formatIsoDate } from './contract-paper.ts';
import {
  DocxZipError,
  extractZipPart,
  readDocxZip,
  replaceDocxZipEntry,
  type RawDeflateCodecs,
} from './docx-zip.ts';
import type { ProposalPaperDocument } from './proposal-paper.ts';

export const originalContractPinSchema = 'original-contract-pin/v1' as const;
export type TemplateFieldClass = 'app_value' | 'calculated' | 'explicit_input' | 'blank_until_signing';

export type TemplatePinField = {
  /** Address in document.xml: `P<n>#<k>` or `T<t>.r<row>.c<cell>#<k>`. */
  loc: string;
  /** 0-based paragraph index inside the target cell (0 for body paragraphs). */
  paragraphInCell: number;
  /** Exact whole token text inside a single `<w:t>` node. */
  token: string;
  /** When true, `$` stays printed before the token and only the bare number is substituted. */
  dollarPrefixed: boolean;
  /** Canonical semantic key for this place. */
  key: string;
  /** Field ownership class from the structural spec. */
  cls: TemplateFieldClass;
};

export type OriginalContractTemplatePin = {
  schema?: typeof originalContractPinSchema;
  templateId?: string;
  title?: string;
  note?: string;
  /** SHA-256 of the exact owner-supplied original DOCX bytes. */
  templateSha256: string;
  /** Exact byte length of the original DOCX (verified when present). */
  templateByteLength?: number;
  /** Expected direct `<w:p>` count under `<w:body>` (excluding table paragraphs). */
  bodyParagraphs: number;
  /** Expected direct `<w:tbl>` count under `<w:body>`. */
  tables: number;
  /** Expected total place count (`fields.length`). */
  places: number;
  /** Method labels supplied by the private pin rather than hardcoded in public code. */
  pricingMethodLabels?: {
    fixedPrice: string;
    cappedActualCost?: string;
  };
  fields: readonly TemplatePinField[];
};

/**
 * Configurable proof-stage presentation choices.
 * Exposed as explicit options rather than baked-in rules while owner wording/proof approval is open.
 */
export type OriginalTemplateProofOptions = {
  /** How unused sample rows in repeating tables (T6, T7) are handled when actual count < sample count. */
  unusedRowMode?: 'remove' | 'keep_blank';
  /** How T7 is handled when the accepted estimate has zero allowances. */
  zeroAllowanceMode?: 'none_row' | 'remove';
  /** How signature and initials `blank_until_signing` places render (Exhibit C T8/T9 is always left untouched). */
  signingBlankMode?: 'ruled_blank' | 'keep_token';
};

export type OriginalTemplateErrorCode =
  | 'template_pin_invalid'
  | 'template_digest_mismatch'
  | 'template_structure_mismatch'
  | 'template_token_not_found'
  | 'template_docx_invalid'
  | 'accepted_revision_unavailable'
  | 'cost_plus_cap_unsupported'
  | 'mixed_pricing_unsupported'
  | 'contingency_not_supported_in_template'
  | 'tax_rate_missing'
  | 'reconciliation_mismatch'
  | 'sov_reconciliation_mismatch'
  | 'allowance_reconciliation_mismatch'
  | 'registration_expired'
  | 'registered_name_mismatch'
  | 'cancellation_notice_form_missing';

export class OriginalTemplateError extends Error {
  readonly code: OriginalTemplateErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: OriginalTemplateErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'OriginalTemplateError';
    this.code = code;
    if (details) this.details = details;
  }
}

export type ScheduleOfValuesRow = {
  categoryId: string;
  code: string;
  name: string;
  label: string;
  pretaxCents: number;
  taxCents: number;
  totalCents: number;
};

/**
 * Structured allowance row model derived from the exact accepted revision so future owner-approved
 * allowance reconciliation wording can display components, direct cost, markup basis, and pretax amount
 * without stacking general change-order markup on top.
 */
export type AllowanceRowModel = {
  itemId: string;
  code: string;
  name: string;
  specification: string | null;
  directCostCents: number;
  markupRatesBps: readonly number[];
  mixedMarkup: boolean;
  pretaxCents: number;
  taxCents: number;
  /** Tax-inclusive included allowance budget (`pretaxCents + taxCents === packet.allowances[].budgetCents`). */
  budgetCents: number;
  budgetLine: {
    lineId: string;
    quantityThousandths: number | string | null;
    unit: string;
    unitCostCents: number | null;
  } | null;
};

export type OriginalTemplateReconciliation = {
  pricingKind: 'fixed_price';
  estimateRevision: number;
  packetDigest: string;
  taxRateBps: number;
  pretaxCents: number;
  taxCents: number;
  totalCents: number;
  fixedScopeTotalCents: number;
  allowancesTotalCents: number;
  scheduleOfValues: readonly ScheduleOfValuesRow[];
  allowances: readonly AllowanceRowModel[];
};

export type TemplateExplicitSuggestion = {
  key: string;
  locs: readonly string[];
  suggestion: string | null;
  note: string;
  confirmedValue: string | null;
};

export type TemplateReadinessReport = {
  customerReady: boolean;
  issues: string[];
  /** Explicit-input keys that still lack a recorded operator entry (suggestions alone never count). */
  missingExplicitInputs: string[];
  /** Explicit-input suggestions derived from the accepted snapshot/settings for operator confirmation. */
  prefills: readonly TemplateExplicitSuggestion[];
  /** Signing and Exhibit C places intentionally kept blank until execution (never readiness blockers). */
  signingBlanks: readonly { loc: string; key: string; scope: 'signature_or_initials' | 'exhibit_c' }[];
  /** Ambiguities or open owner decisions surfaced explicitly rather than silently assumed. */
  explicitAmbiguities: readonly string[];
  /** Verified money reconciliation across Exhibit B price block, T6 SOV, T7 allowances, and accepted proposal. */
  reconciliation: OriginalTemplateReconciliation;
  /** Resolved values keyed by pin key (for app_value, calculated, and confirmed explicit_input). */
  resolvedValues: Record<string, string>;
  /** Effective proof options applied when filling. */
  proofOptions: Required<OriginalTemplateProofOptions>;
};

export type ResolveOriginalTemplateInput = {
  pin: OriginalContractTemplatePin;
  accepted: AcceptedContractSource;
  acceptedSnapshot: JobSnapshot | null | undefined;
  proposal: ProposalPaperDocument;
  business: Business;
  acceptedDate: string;
  generationDate: string;
  projectName?: string;
  /** Operator-confirmed entries for `explicit_input` keys (never auto-filled from suggestions). */
  explicitInputs?: Record<string, string>;
  /** Operator confirmation on whether a statutory cancellation notice applies to this signing. */
  cancellationNoticeApplies?: boolean | null;
  proofOptions?: OriginalTemplateProofOptions;
};

export type FilledOriginalTemplateDocx = {
  docxBytes: Uint8Array;
  sha256: string;
  byteLength: number;
  templateSha256: string;
  replacedPlaces: number;
  clonedRows: { table: number; added: number }[];
  removedRows: { table: number; removed: number }[];
  signingBlanksPreserved: number;
  proofOptions: Required<OriginalTemplateProofOptions>;
};

const utf8Decode = new TextDecoder('utf-8', { fatal: true });
const utf8Encode = new TextEncoder();
const hex64 = /^[0-9a-f]{64}$/;
const bodyLocPattern = /^P(\d+)#(\d+)$/;
const tableLocPattern = /^T(\d+)\.r(\d+)\.c(\d+)#(\d+)$/;
const sovKeyPattern = /^sov\[(\d+)\]\.(label|pretax)$/;
const allowanceKeyPattern = /^allowance\[(\d+)\]\.(basis|pretax)$/;
const validClasses = new Set<TemplateFieldClass>(['app_value', 'calculated', 'explicit_input', 'blank_until_signing']);
const defaultRuledBlank = '________________________';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isWholeNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function bareMoney(cents: number): string {
  return formatMoney(cents).replace(/^\$/, '');
}

function formatMoneyValue(cents: number, dollarPrefixed: boolean): string {
  return dollarPrefixed ? bareMoney(cents) : formatMoney(cents);
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

/** Validate a pin's structure and field addresses before touching any DOCX bytes. */
export function validateOriginalTemplatePin(value: unknown): OriginalContractTemplatePin {
  if (!isRecord(value)) {
    throw new OriginalTemplateError('template_pin_invalid', 'Contract template pin must be a JSON object.');
  }
  if (value.schema !== undefined && value.schema !== originalContractPinSchema) {
    throw new OriginalTemplateError('template_pin_invalid', `Unsupported contract template pin schema (${String(value.schema)}).`);
  }
  if (typeof value.templateSha256 !== 'string' || !hex64.test(value.templateSha256)) {
    throw new OriginalTemplateError('template_pin_invalid', 'templateSha256 must be a 64-character lowercase SHA-256 hex digest.');
  }
  if (value.templateByteLength !== undefined && (!isWholeNonNegative(value.templateByteLength) || value.templateByteLength < 1)) {
    throw new OriginalTemplateError('template_pin_invalid', 'templateByteLength must be a positive whole number.');
  }
  if (!isWholeNonNegative(value.bodyParagraphs) || value.bodyParagraphs < 1) {
    throw new OriginalTemplateError('template_pin_invalid', 'bodyParagraphs must be a positive whole number.');
  }
  if (!isWholeNonNegative(value.tables)) {
    throw new OriginalTemplateError('template_pin_invalid', 'tables must be a non-negative whole number.');
  }
  if (!Array.isArray(value.fields) || value.fields.length === 0) {
    throw new OriginalTemplateError('template_pin_invalid', 'fields must be a non-empty array.');
  }
  if (value.places !== value.fields.length) {
    throw new OriginalTemplateError('template_pin_invalid', `Pin places (${String(value.places)}) must equal fields.length (${value.fields.length}).`);
  }
  const seenLocs = new Set<string>();
  const fields: TemplatePinField[] = value.fields.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new OriginalTemplateError('template_pin_invalid', `Field entry ${index} must be an object.`);
    }
    const { loc, paragraphInCell, token, dollarPrefixed, key, cls } = entry;
    if (typeof loc !== 'string' || (!bodyLocPattern.test(loc) && !tableLocPattern.test(loc))) {
      throw new OriginalTemplateError('template_pin_invalid', `Field entry ${index} has invalid address "${String(loc)}".`);
    }
    if (seenLocs.has(loc)) {
      throw new OriginalTemplateError('template_pin_invalid', `Duplicate pin address "${loc}".`);
    }
    seenLocs.add(loc);
    if (!isWholeNonNegative(paragraphInCell)) {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" paragraphInCell must be a non-negative integer.`);
    }
    if (typeof token !== 'string' || token.length === 0 || token.length > 200) {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" token must be 1 to 200 characters.`);
    }
    if (typeof dollarPrefixed !== 'boolean') {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" dollarPrefixed must be boolean.`);
    }
    if (typeof key !== 'string' || !key.trim() || key.length > 120) {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" key must be non-empty text.`);
    }
    if (typeof cls !== 'string' || !validClasses.has(cls as TemplateFieldClass)) {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" has unsupported class "${String(cls)}".`);
    }
    return {
      loc,
      paragraphInCell,
      token,
      dollarPrefixed,
      key,
      cls: cls as TemplateFieldClass,
    };
  });

  let pricingMethodLabels: OriginalContractTemplatePin['pricingMethodLabels'];
  if (value.pricingMethodLabels !== undefined) {
    if (!isRecord(value.pricingMethodLabels) || typeof value.pricingMethodLabels.fixedPrice !== 'string' || !value.pricingMethodLabels.fixedPrice.trim()) {
      throw new OriginalTemplateError('template_pin_invalid', 'pricingMethodLabels.fixedPrice must be non-empty text.');
    }
    pricingMethodLabels = {
      fixedPrice: value.pricingMethodLabels.fixedPrice.trim(),
      ...(typeof value.pricingMethodLabels.cappedActualCost === 'string' && value.pricingMethodLabels.cappedActualCost.trim()
        ? { cappedActualCost: value.pricingMethodLabels.cappedActualCost.trim() }
        : {}),
    };
  }

  return {
    ...(value.schema !== undefined ? { schema: originalContractPinSchema } : {}),
    ...(typeof value.templateId === 'string' && value.templateId.trim() ? { templateId: value.templateId.trim() } : {}),
    ...(typeof value.title === 'string' && value.title.trim() ? { title: value.title.trim() } : {}),
    ...(typeof value.note === 'string' ? { note: value.note } : {}),
    templateSha256: value.templateSha256,
    ...(typeof value.templateByteLength === 'number' ? { templateByteLength: value.templateByteLength } : {}),
    bodyParagraphs: value.bodyParagraphs,
    tables: value.tables,
    places: value.places,
    ...(pricingMethodLabels ? { pricingMethodLabels } : {}),
    fields,
  };
}

export function templatePinClassCounts(pin: OriginalContractTemplatePin): Record<TemplateFieldClass, number> {
  const counts: Record<TemplateFieldClass, number> = {
    app_value: 0,
    calculated: 0,
    explicit_input: 0,
    blank_until_signing: 0,
  };
  for (const field of pin.fields) counts[field.cls] += 1;
  return counts;
}

/**
 * Reconcile money from ONE accepted estimate snapshot and its exact accepted revision.
 * Fails closed on Cost-Plus/cap, mixed pricing, non-zero Contingency, missing tax rate,
 * incomplete items, or any 1-cent mismatch between Exhibit B price block, T6 SOV, T7 allowances, and the proposal.
 */
export function reconcileOriginalTemplateMoney(
  accepted: AcceptedContractSource,
  acceptedSnapshot: JobSnapshot | null | undefined,
  proposal: ProposalPaperDocument,
): OriginalTemplateReconciliation {
  const { packet } = accepted;
  if (packet.schema !== 'estimate-packet/v2' || !packet.amounts || !packet.categories) {
    throw new OriginalTemplateError('reconciliation_mismatch', 'Original-template contracts require a tax-inclusive estimate-packet/v2 acceptance.');
  }
  if (packet.digest !== estimatePacketDigest(packet)) {
    throw new OriginalTemplateError('reconciliation_mismatch', 'Accepted estimate packet no longer matches its frozen SHA-256 digest.');
  }
  if (!acceptedSnapshot || acceptedSnapshot.jobId !== packet.jobId || !acceptedSnapshot.draft) {
    throw new OriginalTemplateError(
      'accepted_revision_unavailable',
      `Saved estimate revision ${accepted.estimateRevision} is required to derive pretax Schedule of Values and allowance amounts.`,
      { jobId: packet.jobId, estimateRevision: accepted.estimateRevision },
    );
  }

  const { terms } = packet.contract;
  if (terms.pricing === 'cost_plus') {
    throw new OriginalTemplateError(
      'cost_plus_cap_unsupported',
      'Actual-cost-with-cap is blocked for the original contract template: the Draws engine does not enforce a pricing cap and the attached accepted proposal displays a planning total rather than a cap.',
      { pricing: terms.pricing },
    );
  }
  if (terms.pricing !== 'fixed_price' || terms.costPlusLines.length > 0) {
    throw new OriginalTemplateError(
      'mixed_pricing_unsupported',
      'Mixed pricing acceptances are not supported in the original contract template.',
      { pricing: terms.pricing, costPlusLineCount: terms.costPlusLines.length },
    );
  }
  if (terms.contingencyCents !== null && terms.contingencyCents !== 0) {
    throw new OriginalTemplateError(
      'contingency_not_supported_in_template',
      `Accepted contingency pool (${formatMoney(terms.contingencyCents)}) has no place in the original contract template. No line was added.`,
      { contingencyCents: terms.contingencyCents },
    );
  }
  if (packet.taxRateBps === null || !isWholeNonNegative(packet.taxRateBps)) {
    throw new OriginalTemplateError('tax_rate_missing', 'Accepted estimate must have a chosen tax rate (0% is an explicit choice).');
  }
  if (packet.incomplete.length > 0) {
    throw new OriginalTemplateError('reconciliation_mismatch', 'Accepted estimate contains incomplete lines.');
  }

  const { afterMarkupCents, taxCents, totalCents } = packet.amounts;
  if (
    afterMarkupCents === null
    || taxCents === null
    || totalCents === null
    || !isWholeNonNegative(afterMarkupCents)
    || !isWholeNonNegative(taxCents)
    || !isWholeNonNegative(totalCents)
  ) {
    throw new OriginalTemplateError('reconciliation_mismatch', 'Accepted estimate amounts (pretax, tax, total) are incomplete.');
  }
  if (BigInt(afterMarkupCents) + BigInt(taxCents) !== BigInt(totalCents)) {
    throw new OriginalTemplateError('reconciliation_mismatch', 'Accepted pretax plus tax does not equal the accepted total.');
  }
  if (packet.contractorChargeCents !== totalCents) {
    throw new OriginalTemplateError('reconciliation_mismatch', 'Accepted contractorChargeCents does not equal amounts.totalCents.');
  }
  if (proposal.model.total?.contractorChargeCents !== totalCents) {
    throw new OriginalTemplateError(
      'reconciliation_mismatch',
      'Attached accepted proposal total does not match the accepted contract total.',
      { proposalTotalCents: proposal.model.total?.contractorChargeCents ?? null, contractTotalCents: totalCents },
    );
  }

  const draft: StructuredEstimate = readEstimateDraft(acceptedSnapshot.draft);
  if (draft.taxRateBps !== packet.taxRateBps) {
    throw new OriginalTemplateError(
      'reconciliation_mismatch',
      'Saved accepted estimate revision tax rate does not match the frozen acceptance packet.',
      { revisionTaxRateBps: draft.taxRateBps, packetTaxRateBps: packet.taxRateBps },
    );
  }

  const furnishedIds = new Set(draft.items.filter((item) => item.customerFurnished).map(({ itemId }) => itemId));
  const linesByItem = new Map<string, StructuredEstimate['lines']>();
  for (const line of draft.lines) {
    if (line.ownerSupplied || furnishedIds.has(line.itemId)) continue;
    const list = linesByItem.get(line.itemId);
    if (list) list.push(line);
    else linesByItem.set(line.itemId, [line]);
  }
  const itemsByCategory = new Map<string, EstimateItem[]>();
  for (const item of draft.items) {
    if (furnishedIds.has(item.itemId)) continue;
    const list = itemsByCategory.get(item.categoryId);
    if (list) list.push(item);
    else itemsByCategory.set(item.categoryId, [item]);
  }

  function itemPricing(item: EstimateItem) {
    const children = linesByItem.get(item.itemId) ?? [];
    if (children.length === 0) {
      return {
        hasLines: false,
        incomplete: Boolean(item.allowance),
        directCostCents: 0,
        pretaxCents: 0,
        taxCents: 0,
        totalCents: 0,
        markupRatesBps: [] as number[],
        mixedMarkup: false,
      };
    }
    const rates = new Set<number>();
    let hasMicroMarkup = false;
    for (const child of children) {
      if (child.markupMicroPercent !== undefined) hasMicroMarkup = true;
      else rates.add(child.markupBps ?? draft.defaultMarkupBps);
    }
    const markupRatesBps = [...rates].sort((a, b) => a - b);
    const mixedMarkup = hasMicroMarkup || markupRatesBps.length > 1;
    if (item.grouped) {
      const grouped = groupedEstimateAmounts(draft, children);
      if (
        grouped.costCents === null
        || grouped.afterMarkupCents === null
        || grouped.taxCents === null
        || grouped.totalCents === null
      ) {
        return {
          hasLines: true,
          incomplete: true,
          directCostCents: 0,
          pretaxCents: 0,
          taxCents: 0,
          totalCents: 0,
          markupRatesBps,
          mixedMarkup,
        };
      }
      return {
        hasLines: true,
        incomplete: false,
        directCostCents: grouped.costCents,
        pretaxCents: grouped.afterMarkupCents,
        taxCents: grouped.taxCents,
        totalCents: grouped.totalCents,
        markupRatesBps,
        mixedMarkup,
      };
    }
    let directCost = 0n;
    let pretax = 0n;
    let tax = 0n;
    let total = 0n;
    for (const child of children) {
      const projected = projectLine(child, draft.defaultMarkupBps, draft.taxRateBps);
      if (
        projected.chargeStatus !== 'ready'
        || projected.usedCostCents === null
        || projected.chargeBeforeTaxCents === null
        || projected.taxCents === null
        || projected.totalCents === null
      ) {
        return {
          hasLines: true,
          incomplete: true,
          directCostCents: 0,
          pretaxCents: 0,
          taxCents: 0,
          totalCents: 0,
          markupRatesBps,
          mixedMarkup,
        };
      }
      directCost += BigInt(projected.usedCostCents);
      pretax += BigInt(projected.chargeBeforeTaxCents);
      tax += BigInt(projected.taxCents);
      total += BigInt(projected.totalCents);
    }
    return {
      hasLines: true,
      incomplete: false,
      directCostCents: Number(directCost),
      pretaxCents: Number(pretax),
      taxCents: Number(tax),
      totalCents: Number(total),
      markupRatesBps,
      mixedMarkup,
    };
  }

  // Schedule of values grouped by categoryId from the accepted revision (pretax only in T6).
  const scheduleOfValues: ScheduleOfValuesRow[] = [];
  let sovPretaxSum = 0n;
  let sovTaxSum = 0n;
  let sovTotalSum = 0n;

  for (const category of draft.categories) {
    const items = itemsByCategory.get(category.categoryId) ?? [];
    let catHasBillable = false;
    let catPretax = 0n;
    let catTax = 0n;
    let catTotal = 0n;
    for (const item of items) {
      const priced = itemPricing(item);
      if (priced.incomplete) {
        throw new OriginalTemplateError('reconciliation_mismatch', `Accepted revision item "${item.name}" is incomplete.`);
      }
      if (!priced.hasLines) continue;
      catHasBillable = true;
      catPretax += BigInt(priced.pretaxCents);
      catTax += BigInt(priced.taxCents);
      catTotal += BigInt(priced.totalCents);
    }
    if (!catHasBillable) continue;
    const label = [category.code.trim(), category.name.trim()].filter(Boolean).join(' ');
    scheduleOfValues.push({
      categoryId: category.categoryId,
      code: category.code,
      name: category.name,
      label,
      pretaxCents: Number(catPretax),
      taxCents: Number(catTax),
      totalCents: Number(catTotal),
    });
    sovPretaxSum += catPretax;
    sovTaxSum += catTax;
    sovTotalSum += catTotal;
  }

  if (sovPretaxSum !== BigInt(afterMarkupCents)) {
    throw new OriginalTemplateError(
      'sov_reconciliation_mismatch',
      `Schedule of Values pretax sum (${formatMoney(Number(sovPretaxSum))}) does not match Exhibit B pretax (${formatMoney(afterMarkupCents)}).`,
      { sovPretaxCents: Number(sovPretaxSum), packetPretaxCents: afterMarkupCents },
    );
  }
  if (sovTaxSum !== BigInt(taxCents) || sovTotalSum !== BigInt(totalCents)) {
    throw new OriginalTemplateError(
      'reconciliation_mismatch',
      'Accepted revision category totals do not match the frozen acceptance packet totals.',
      { sovTaxCents: Number(sovTaxSum), packetTaxCents: taxCents, sovTotalCents: Number(sovTotalSum), packetTotalCents: totalCents },
    );
  }

  // Allowances derived from the exact accepted revision: pretax + tax === packet.allowances[].budgetCents.
  const packetAllowances = packet.allowances ?? [];
  const packetAllowanceById = new Map(packetAllowances.map((entry) => [entry.itemId, entry] as const));
  const allowances: AllowanceRowModel[] = [];
  let allowancesTotal = 0n;

  for (const item of draft.items) {
    if (!item.allowance || furnishedIds.has(item.itemId)) continue;
    const packetEntry = packetAllowanceById.get(item.itemId);
    if (!packetEntry || packetEntry.incomplete || packetEntry.budgetCents === null) {
      throw new OriginalTemplateError(
        'allowance_reconciliation_mismatch',
        `Allowance "${item.name}" is missing or incomplete in the frozen acceptance packet.`,
        { itemId: item.itemId },
      );
    }
    const priced = itemPricing(item);
    if (priced.incomplete || !priced.hasLines) {
      throw new OriginalTemplateError(
        'allowance_reconciliation_mismatch',
        `Allowance "${item.name}" is incomplete in the accepted estimate revision.`,
        { itemId: item.itemId },
      );
    }
    if (BigInt(priced.pretaxCents) + BigInt(priced.taxCents) !== BigInt(packetEntry.budgetCents)) {
      throw new OriginalTemplateError(
        'allowance_reconciliation_mismatch',
        `Allowance "${item.name}" pretax (${formatMoney(priced.pretaxCents)}) plus tax (${formatMoney(priced.taxCents)}) does not equal frozen budget (${formatMoney(packetEntry.budgetCents)}).`,
        {
          itemId: item.itemId,
          pretaxCents: priced.pretaxCents,
          taxCents: priced.taxCents,
          budgetCents: packetEntry.budgetCents,
        },
      );
    }
    const budgetLineRecord = item.allowanceBudget
      ? draft.lines.find((line) => line.lineId === item.allowanceBudget!.lineId)
      : undefined;
    allowances.push({
      itemId: item.itemId,
      code: item.code,
      name: item.name,
      specification: item.specification ?? null,
      directCostCents: priced.directCostCents,
      markupRatesBps: priced.markupRatesBps,
      mixedMarkup: priced.mixedMarkup,
      pretaxCents: priced.pretaxCents,
      taxCents: priced.taxCents,
      budgetCents: packetEntry.budgetCents,
      budgetLine: budgetLineRecord
        ? {
            lineId: budgetLineRecord.lineId,
            quantityThousandths: budgetLineRecord.quantityThousandths,
            unit: budgetLineRecord.unit,
            unitCostCents: budgetLineRecord.unitCostCents,
          }
        : null,
    });
    allowancesTotal += BigInt(packetEntry.budgetCents);
  }

  if (allowances.length !== packetAllowances.length) {
    throw new OriginalTemplateError(
      'allowance_reconciliation_mismatch',
      'Accepted revision allowance count does not match the frozen acceptance packet.',
      { revisionAllowances: allowances.length, packetAllowances: packetAllowances.length },
    );
  }
  if (allowancesTotal > BigInt(totalCents)) {
    throw new OriginalTemplateError('allowance_reconciliation_mismatch', 'Included allowance budgets exceed the accepted contract total.');
  }

  return {
    pricingKind: 'fixed_price',
    estimateRevision: accepted.estimateRevision,
    packetDigest: packet.digest,
    taxRateBps: packet.taxRateBps,
    pretaxCents: afterMarkupCents,
    taxCents,
    totalCents,
    fixedScopeTotalCents: Number(BigInt(totalCents) - allowancesTotal),
    allowancesTotalCents: Number(allowancesTotal),
    scheduleOfValues,
    allowances,
  };
}

function scheduleDateBounds(packet: AcceptedContractSource['packet']): {
  earliestStart: string | null;
  latestFinish: string | null;
  hasTentative: boolean;
  confirmedNames: string[];
} {
  const tasks = (packet.datedSchedule ?? []).flatMap((phase) => phase.tasks);
  if (tasks.length === 0) return { earliestStart: null, latestFinish: null, hasTentative: false, confirmedNames: [] };
  const starts = tasks.map((task) => task.start).sort();
  const finishes = tasks.map((task) => task.finish).sort();
  return {
    earliestStart: starts[0] ?? null,
    latestFinish: finishes.at(-1) ?? null,
    hasTentative: tasks.some((task) => task.status === 'tentative'),
    confirmedNames: tasks.filter((task) => task.status === 'confirmed' || task.status === 'done').map((task) => `${task.name} (${task.start} to ${task.finish})`),
  };
}

function allowanceBasisSuggestion(row: AllowanceRowModel): string {
  const head = [row.code.trim(), row.name.trim()].filter(Boolean).join(' ');
  const parts = [head];
  if (row.specification?.trim()) parts.push(row.specification.trim());
  parts.push(`Direct cost: ${formatMoney(row.directCostCents)}`);
  if (row.mixedMarkup) {
    parts.push('Markup: mixed line rates (confirm basis)');
  } else if (row.markupRatesBps.length === 1) {
    parts.push(`Markup: ${formatRate(row.markupRatesBps[0]!)}`);
  }
  parts.push(`Included pretax: ${formatMoney(row.pretaxCents)}`);
  return parts.join(' | ');
}

function effectiveProofOptions(options?: OriginalTemplateProofOptions): Required<OriginalTemplateProofOptions> {
  return {
    unusedRowMode: options?.unusedRowMode ?? 'remove',
    zeroAllowanceMode: options?.zeroAllowanceMode ?? 'none_row',
    signingBlankMode: options?.signingBlankMode ?? 'ruled_blank',
  };
}

/**
 * Resolve every pinned place into app values, calculated values, operator-confirmed explicit inputs,
 * prefill suggestions, signing blanks, and explicit readiness blockers.
 */
export function resolveOriginalTemplatePlaces(input: ResolveOriginalTemplateInput): TemplateReadinessReport {
  const { pin, accepted, acceptedSnapshot, proposal, business, acceptedDate, generationDate } = input;
  const { packet } = accepted;
  const proofOptions = effectiveProofOptions(input.proofOptions);
  const reconciliation = reconcileOriginalTemplateMoney(accepted, acceptedSnapshot, proposal);
  const explicitInputs = input.explicitInputs ?? {};
  const issues: string[] = [];
  const explicitAmbiguities: string[] = [
    'Exhibit date rule (acceptance date vs signing date) is a proposed proof default, awaiting owner confirmation.',
    'Unused repeating rows (T6/T7) and zero-allowance row handling are proof-configurable options, awaiting owner confirmation.',
    'Signature/initials blank treatment (ruled blank vs printed token) is a proof-configurable option; Exhibit C stays blank.',
    'Allowance reconciliation wording update is pending owner approval; general change-order markup is not stacked on allowances.',
  ];

  // 1. App values (3 places in SPEC.md).
  const regNumber = business.contractorRegistrationNumber?.trim() ?? '';
  const regExpIso = business.contractorRegistrationExpirationDate?.trim() ?? '';
  const regExpFormatted = formatIsoDate(regExpIso);
  const builderSigner = [business.signerName.trim(), business.signerTitle.trim()].filter(Boolean).join(', ');

  if (!regNumber) issues.push('Contractor registration number is missing in Settings.');
  if (!regExpIso) {
    issues.push('Contractor registration expiration date is missing in Settings.');
  } else if (isIsoDate(regExpIso) && isIsoDate(generationDate) && regExpIso <= generationDate) {
    issues.push(`Contractor registration expiration date (${regExpIso}) is on or before ${generationDate}.`);
  }
  if (!builderSigner) issues.push('Business signer name and title are missing in Settings.');

  // 2. Resolved values map (for app_value & calculated places).
  const resolvedValues: Record<string, string> = {};
  const setValue = (key: string, value: string) => {
    resolvedValues[key] = value;
  };

  setValue('builder.registrationNumber', regNumber);
  setValue('builder.registrationExpiration', regExpFormatted);
  setValue('sign.builder.nameTitle', builderSigner);

  // Calculated places.
  const fieldByKey = new Map<string, TemplatePinField[]>();
  for (const field of pin.fields) {
    const list = fieldByKey.get(field.key);
    if (list) list.push(field);
    else fieldByKey.set(field.key, [field]);
  }
  const dollarPrefixedFor = (key: string, fallback = false) => fieldByKey.get(key)?.[0]?.dollarPrefixed ?? fallback;

  setValue('exhibit.revision', String(packet.revision));
  setValue('price.method', pin.pricingMethodLabels?.fixedPrice ?? 'Fixed Price');
  setValue('price.pretaxOrCap', formatMoneyValue(reconciliation.pretaxCents, dollarPrefixedFor('price.pretaxOrCap', true)));
  setValue('tax.estimated', formatMoneyValue(reconciliation.taxCents, dollarPrefixedFor('tax.estimated', true)));
  setValue('price.estimatedTotal', formatMoneyValue(reconciliation.totalCents, dollarPrefixedFor('price.estimatedTotal', true)));
  setValue('sov.total', formatMoneyValue(reconciliation.pretaxCents, dollarPrefixedFor('sov.total', true)));

  reconciliation.scheduleOfValues.forEach((row, index) => {
    const n = index + 1;
    setValue(`sov[${n}].label`, row.label);
    setValue(`sov[${n}].pretax`, formatMoneyValue(row.pretaxCents, dollarPrefixedFor(`sov[${n}].pretax`, true)));
  });

  reconciliation.allowances.forEach((row, index) => {
    const n = index + 1;
    setValue(`allowance[${n}].pretax`, formatMoneyValue(row.pretaxCents, dollarPrefixedFor(`allowance[${n}].pretax`, true)));
  });

  // 3. Explicit inputs: suggestions (NEVER auto-confirmed) + recorded operator entries.
  const projectLabel = input.projectName?.trim() || packet.siteLabel.trim();
  const acceptedDateLong = formatIsoDate(acceptedDate);
  const sched = scheduleDateBounds(packet);
  const ownerContactParts = [
    acceptedSnapshot?.customerEmail?.trim() ? `Email: ${acceptedSnapshot.customerEmail.trim()}` : null,
    acceptedSnapshot?.customerPhone?.trim() ? `Phone: ${acceptedSnapshot.customerPhone.trim()}` : null,
  ].filter(Boolean);
  const builderContactParts = [
    business.email.trim() ? `Email: ${business.email.trim()}` : null,
    business.phone.trim() ? `Phone: ${business.phone.trim()}` : null,
  ].filter(Boolean);
  const ownerFurnishedParts = [
    ...(packet.customerFurnished ?? []).map((row) => row.text),
    ...packet.ownerPaid.map((row) => (row.costCents === null ? row.text : `${row.text} (${formatMoney(row.costCents)})`)),
    ...packet.ownerObligations.map((row) => row.text),
  ];

  const suggestionMeta: Record<string, { suggestion: string | null; note: string }> = {
    'owner.legalNames': {
      suggestion: packet.customerName.trim() || null,
      note: 'Operator confirms every titled owner or authorized signer; a job name is not proof of title.',
    },
    'owner.notice': {
      suggestion: ownerContactParts.length ? `Mailing address required; ${ownerContactParts.join('; ')}` : null,
      note: 'Enter owner mailing address; never reuse the site address by default.',
    },
    'builder.registeredName': {
      suggestion: business.name.trim() || null,
      note: 'Must match Settings business name case-insensitively (pinned L&I registry business name).',
    },
    'builder.notice': {
      suggestion: builderContactParts.length ? `Registered mailing address required; ${builderContactParts.join('; ')}` : null,
      note: 'Use the registered mailing address; do not substitute the letterhead address.',
    },
    'project.addressAndParcel': {
      suggestion: packet.siteLabel.trim() || null,
      note: 'Add county and parcel number to the street/city site address.',
    },
    'project.description': {
      suggestion: packet.overview?.trim() || null,
      note: 'Confirm project description from the accepted overview.',
    },
    'owner.representative': {
      suggestion: null,
      note: 'Enter representative or explicitly enter "None".',
    },
    'builder.warrantyEmergency': {
      suggestion: builderContactParts.length ? builderContactParts.join('; ') : null,
      note: 'Emergency number is not established by any source; confirm warranty and emergency contact.',
    },
    'sign.owner1.name': {
      suggestion: explicitInputs['owner.legalNames']?.trim() || packet.customerName.trim() || null,
      note: 'Confirm primary owner printed name.',
    },
    'sign.owner2.signature': {
      suggestion: null,
      note: 'Enter "N/A" if there is no second owner, or confirm blank for second signer (enter "BLANK").',
    },
    'sign.owner2.name': {
      suggestion: null,
      note: 'Confirm second owner printed name or enter "N/A".',
    },
    'exhibit.project': {
      suggestion: projectLabel || null,
      note: 'Same value prints on Exhibit A and Exhibit B.',
    },
    'exhibit.date': {
      suggestion: acceptedDateLong || null,
      note: 'Proposed default is the acceptance date (rule not yet approved). Same value prints on Exhibit A and Exhibit B.',
    },
    'docs.planSet': {
      suggestion: packet.plans.length ? packet.plans.map((plan) => plan.name).join('; ') : null,
      note: 'Designer, sheet list, and plan date have no app source; confirm complete plan set reference.',
    },
    'docs.specifications': {
      suggestion: `Attached accepted proposal (Revision ${packet.revision}, dated ${acceptedDateLong})`,
      note: 'Sourced from the actual accepted proposal record.',
    },
    'docs.engineering': {
      suggestion: null,
      note: 'No app source; identify engineering/site reports or enter "None".',
    },
    'docs.scopeAndExclusions': {
      suggestion: `Attached accepted proposal (Revision ${packet.revision}, dated ${acceptedDateLong}; ${packet.exclusions.length} listed exclusions)`,
      note: 'Confirm scope by cost code, exclusions, and any accessory structures.',
    },
    'docs.selectionDeadlines': {
      suggestion: null,
      note: 'No app source; enter selection deadlines or "None".',
    },
    'responsibility.permits': { suggestion: null, note: 'No app source; enter permit responsibility.' },
    'responsibility.engineeringAccess': { suggestion: null, note: 'No app source; enter engineering/access responsibility.' },
    'responsibility.utilities': { suggestion: null, note: 'No app source; enter utilities responsibility.' },
    'responsibility.siteConditions': { suggestion: null, note: 'No app source; enter site conditions responsibility.' },
    'responsibility.wellSepticDrainage': { suggestion: null, note: 'No app source; enter well/septic/drainage responsibility.' },
    'responsibility.ownerFurnished': {
      suggestion: ownerFurnishedParts.length ? ownerFurnishedParts.join('; ') : null,
      note: 'Confirm owner-furnished items and owner-paid direct costs (or "None").',
    },
    'responsibility.constructionCoverage': { suggestion: null, note: 'No app source; enter construction coverage responsibility.' },
    'responsibility.closeout': { suggestion: null, note: 'No app source; enter closeout responsibility.' },
    'schedule.funding': { suggestion: null, note: 'No app source; enter funding terms ("None" for contingency must be chosen).' },
    'schedule.targetStart': {
      suggestion: sched.earliestStart ? `${formatIsoDate(sched.earliestStart)}${sched.hasTentative ? ' (tentative)' : ''}` : null,
      note: 'Confirm target start date (tentative schedule dates require confirmation).',
    },
    'schedule.targetCompletion': {
      suggestion: sched.latestFinish ? `${formatIsoDate(sched.latestFinish)}${sched.hasTentative ? ' (tentative)' : ''}` : null,
      note: 'Confirm target completion date and dependencies.',
    },
    'schedule.milestones': {
      suggestion: sched.confirmedNames.length ? sched.confirmedNames.join('; ') : null,
      note: 'Confirm schedule milestones or reference to attached schedule.',
    },
    'price.actualCostTerms': {
      suggestion: 'N/A',
      note: 'Fixed-price contract; confirm "N/A".',
    },
    'tax.locationAndRate': {
      suggestion: `${formatRate(reconciliation.taxRateBps)} (add WA tax location code)`,
      note: 'Accepted tax rate plus operator-entered WA tax location code.',
    },
    'billing.initialPayment': { suggestion: null, note: 'Zero must be explicitly entered ("0.00"), never assumed.' },
    'billing.initialPaymentTerms': { suggestion: null, note: 'No app source; enter initial payment terms.' },
    'billing.interval': { suggestion: null, note: 'No app source; enter billing interval (or explicitly confirm contract defaults).' },
    'billing.retainage': { suggestion: null, note: 'Zero must be explicitly entered, never assumed.' },
    'billing.specialOrders': { suggestion: null, note: 'No app source; enter special-order terms.' },
  };

  // Determine active explicit_input keys (handling dynamic T7 allowance basis keys!).
  const activeExplicitKeys: { key: string; locs: string[]; suggestion: string | null; note: string }[] = [];
  const seenExplicit = new Set<string>();
  const allowancePinRows = new Set<number>();

  for (const field of pin.fields) {
    if (field.cls !== 'explicit_input') continue;
    const allowanceMatch = allowanceKeyPattern.exec(field.key);
    if (allowanceMatch) {
      allowancePinRows.add(Number(allowanceMatch[1]));
      continue;
    }
    if (seenExplicit.has(field.key)) continue;
    seenExplicit.add(field.key);
    const meta = suggestionMeta[field.key] ?? { suggestion: null, note: 'Operator confirmation required.' };
    activeExplicitKeys.push({
      key: field.key,
      locs: (fieldByKey.get(field.key) ?? [field]).map((item) => item.loc),
      suggestion: meta.suggestion,
      note: meta.note,
    });
  }

  // Dynamic allowance basis explicit inputs: one per actual allowance (or one "None" confirmation when 0 allowances & none_row).
  if (reconciliation.allowances.length > 0) {
    reconciliation.allowances.forEach((row, index) => {
      const n = index + 1;
      const key = `allowance[${n}].basis`;
      const existingLocs = (fieldByKey.get(key) ?? []).map((item) => item.loc);
      activeExplicitKeys.push({
        key,
        locs: existingLocs.length ? existingLocs : [`T7.r${n}.c0#0`],
        suggestion: allowanceBasisSuggestion(row),
        note: row.mixedMarkup
          ? 'Mixed line markups on this allowance: enter explicit basis, included components, labor/material basis, and buyer/installer.'
          : 'Confirm included components, labor/material basis, and who buys and installs.',
      });
    });
  } else if (allowancePinRows.size > 0 && proofOptions.zeroAllowanceMode === 'none_row') {
    activeExplicitKeys.push({
      key: 'allowance[1].basis',
      locs: (fieldByKey.get('allowance[1].basis') ?? []).map((item) => item.loc),
      suggestion: 'None',
      note: 'No allowances in accepted estimate; operator explicitly confirms "None".',
    });
  }

  const prefills: TemplateExplicitSuggestion[] = [];
  const missingExplicitInputs: string[] = [];

  for (const item of activeExplicitKeys) {
    const raw = Object.hasOwn(explicitInputs, item.key) ? explicitInputs[item.key] : undefined;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    const confirmed = trimmed.length > 0 ? trimmed : null;
    prefills.push({
      key: item.key,
      locs: item.locs,
      suggestion: item.suggestion,
      note: item.note,
      confirmedValue: confirmed,
    });
    if (confirmed === null) {
      missingExplicitInputs.push(item.key);
    } else if (item.key === 'sign.owner2.signature' && confirmed.toUpperCase() === 'BLANK') {
      // Operator explicitly chose a second owner signing blank.
      setValue(item.key, proofOptions.signingBlankMode === 'ruled_blank' ? defaultRuledBlank : (fieldByKey.get(item.key)?.[0]?.token ?? ''));
    } else {
      const value = dollarPrefixedFor(item.key, false) ? confirmed.replace(/^\$/, '') : confirmed;
      setValue(item.key, value);
    }
  }

  if (missingExplicitInputs.length > 0) {
    issues.push(
      `Missing ${missingExplicitInputs.length} required explicit template ${missingExplicitInputs.length === 1 ? 'entry' : 'entries'}: ${missingExplicitInputs.slice(0, 6).join(', ')}${missingExplicitInputs.length > 6 ? `, and ${missingExplicitInputs.length - 6} more` : ''}.`,
    );
  }

  // Registered business name must match Settings business.name case-insensitively (SPEC.md line 120).
  const registeredName = resolvedValues['builder.registeredName']?.trim();
  const settingsName = business.name.trim();
  if (registeredName && settingsName && registeredName.toLowerCase() !== settingsName.toLowerCase()) {
    issues.push(`Registered builder name ("${registeredName}") does not match Settings business name ("${settingsName}").`);
  }

  // Cancellation notice guard (SPEC.md line 99-100).
  if (input.cancellationNoticeApplies === undefined || input.cancellationNoticeApplies === null) {
    issues.push('Confirm whether a statutory cancellation notice applies to this signing.');
  } else if (input.cancellationNoticeApplies === true) {
    issues.push('A statutory cancellation notice applies to this signing, and no approved cancellation notice form is held. Do not generate one.');
  }

  // 4. Signing blanks (explicitly separated from missing explicit inputs).
  const signingBlanks = pin.fields
    .filter((field) => field.cls === 'blank_until_signing')
    .map((field) => ({
      loc: field.loc,
      key: field.key,
      scope: (field.key.startsWith('changeForm.') ? 'exhibit_c' : 'signature_or_initials') as 'signature_or_initials' | 'exhibit_c',
    }));

  return {
    customerReady: issues.length === 0,
    issues,
    missingExplicitInputs,
    prefills,
    signingBlanks,
    explicitAmbiguities,
    reconciliation,
    resolvedValues,
    proofOptions,
  };
}

// ---------------------------------------------------------------------------
// Exact WordprocessingML scanner & lossless token / repeating-row replacer
// ---------------------------------------------------------------------------

type Span = { start: number; end: number };

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Find matching closing tag for an element starting at `openStart` (handling nested tags of the same name). */
function findElementSpan(xml: string, tagName: string, openStart: number, limit = xml.length): Span {
  const openTagEnd = xml.indexOf('>', openStart);
  if (openTagEnd < 0 || openTagEnd >= limit) {
    throw new OriginalTemplateError('template_docx_invalid', `Malformed <${tagName}> start tag in word/document.xml.`);
  }
  if (xml[openTagEnd - 1] === '/') return { start: openStart, end: openTagEnd + 1 };

  const openPrefix = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let depth = 1;
  let pos = openTagEnd + 1;
  while (pos < limit) {
    const nextOpen = xml.indexOf(openPrefix, pos);
    const nextClose = xml.indexOf(closeToken, pos);
    if (nextClose < 0 || nextClose >= limit) {
      throw new OriginalTemplateError('template_docx_invalid', `Unclosed <${tagName}> element in word/document.xml.`);
    }
    if (nextOpen >= 0 && nextOpen < nextClose) {
      const charAfter = xml[nextOpen + openPrefix.length];
      if (charAfter === '>' || charAfter === ' ' || charAfter === '\t' || charAfter === '\n' || charAfter === '\r' || charAfter === '/') {
        const tagEnd = xml.indexOf('>', nextOpen);
        if (tagEnd < 0 || tagEnd >= limit) throw new OriginalTemplateError('template_docx_invalid', `Malformed nested <${tagName}> tag.`);
        if (xml[tagEnd - 1] !== '/') depth += 1;
        pos = tagEnd + 1;
        continue;
      }
      pos = nextOpen + openPrefix.length;
      continue;
    }
    depth -= 1;
    pos = nextClose + closeToken.length;
    if (depth === 0) return { start: openStart, end: pos };
  }
  throw new OriginalTemplateError('template_docx_invalid', `Unclosed <${tagName}> element in word/document.xml.`);
}

/** Enumerate direct child elements of a container matching any of `targetTags`. */
function directChildElements(xml: string, container: Span, targetTags: readonly string[]): { tag: string; span: Span }[] {
  const openEnd = xml.indexOf('>', container.start);
  if (openEnd < 0 || xml[openEnd - 1] === '/') return [];
  const closeStart = xml.lastIndexOf('</', container.end);
  const results: { tag: string; span: Span }[] = [];
  const targets = new Set(targetTags);
  let pos = openEnd + 1;
  while (pos < closeStart) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0 || lt >= closeStart) break;
    if (xml.startsWith('<!--', lt)) {
      const endComment = xml.indexOf('-->', lt + 4);
      if (endComment < 0) throw new OriginalTemplateError('template_docx_invalid', 'Unterminated XML comment in word/document.xml.');
      pos = endComment + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const endPi = xml.indexOf('?>', lt + 2);
      if (endPi < 0) throw new OriginalTemplateError('template_docx_invalid', 'Unterminated XML processing instruction.');
      pos = endPi + 2;
      continue;
    }
    if (xml[lt + 1] === '/') {
      const gt = xml.indexOf('>', lt + 2);
      if (gt < 0) break;
      pos = gt + 1;
      continue;
    }
    const nameMatch = /^<([A-Za-z0-9_:-]+)/.exec(xml.slice(lt, Math.min(lt + 80, closeStart)));
    if (!nameMatch) {
      pos = lt + 1;
      continue;
    }
    const tag = nameMatch[1]!;
    const span = findElementSpan(xml, tag, lt, closeStart);
    if (targets.has(tag)) results.push({ tag, span });
    pos = span.end;
  }
  return results;
}

type TextNode = {
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
  openTag: string;
  rawText: string;
  text: string;
};

/** Enumerate all `<w:t ...>...</w:t>` nodes inside a paragraph XML slice. */
function findTextNodes(paragraphXml: string): TextNode[] {
  const nodes: TextNode[] = [];
  let pos = 0;
  while (pos < paragraphXml.length) {
    const start = paragraphXml.indexOf('<w:t', pos);
    if (start < 0) break;
    const after = paragraphXml[start + 4];
    if (after !== '>' && after !== ' ' && after !== '\t' && after !== '\n' && after !== '\r' && after !== '/') {
      pos = start + 4;
      continue;
    }
    const openEnd = paragraphXml.indexOf('>', start);
    if (openEnd < 0) throw new OriginalTemplateError('template_docx_invalid', 'Malformed <w:t> node in word/document.xml.');
    if (paragraphXml[openEnd - 1] === '/') {
      nodes.push({
        openStart: start,
        openEnd: openEnd + 1,
        closeStart: openEnd + 1,
        closeEnd: openEnd + 1,
        openTag: paragraphXml.slice(start, openEnd + 1),
        rawText: '',
        text: '',
      });
      pos = openEnd + 1;
      continue;
    }
    const closeStart = paragraphXml.indexOf('</w:t>', openEnd + 1);
    if (closeStart < 0) throw new OriginalTemplateError('template_docx_invalid', 'Unclosed <w:t> node in word/document.xml.');
    const rawText = paragraphXml.slice(openEnd + 1, closeStart);
    nodes.push({
      openStart: start,
      openEnd: openEnd + 1,
      closeStart,
      closeEnd: closeStart + 6,
      openTag: paragraphXml.slice(start, openEnd + 1),
      rawText,
      text: unescapeXml(rawText),
    });
    pos = closeStart + 6;
  }
  return nodes;
}

function encodeRunText(openTag: string, value: string): string {
  const needsPreserve = /^\s|\s$| {2}/.test(value);
  const tagWithSpace = needsPreserve && !openTag.includes('xml:space=')
    ? openTag.replace(/>$/, ' xml:space="preserve">')
    : openTag;
  const lines = value.split(/\r?\n/);
  if (lines.length === 1) return `${tagWithSpace}${escapeXml(lines[0]!)}</w:t>`;
  return lines
    .map((line) => `${tagWithSpace}${escapeXml(line)}</w:t>`)
    .join('<w:br/>');
}

/** Replace ordered whole-node tokens inside a single `<w:p>` XML slice; refuses if any token is split or missing. */
function replaceTokensInParagraph(
  paragraphXml: string,
  replacements: readonly { loc: string; token: string; value: string; dollarPrefixed: boolean; preserveToken?: boolean }[],
): string {
  const nodes = findTextNodes(paragraphXml);
  const nodeTexts = nodes.map((node) => node.text);
  let nodeCursor = 0;
  let offsetInNode = 0;

  // Locate each pinned token sequentially in left-to-right order without ever guessing across split nodes.
  const editsByNode = new Map<number, { start: number; end: number; value: string }[]>();

  for (const item of replacements) {
    let foundNode = -1;
    let foundOffset = -1;
    for (let i = nodeCursor; i < nodeTexts.length; i += 1) {
      const searchFrom = i === nodeCursor ? offsetInNode : 0;
      const at = nodeTexts[i]!.indexOf(item.token, searchFrom);
      if (at >= 0) {
        foundNode = i;
        foundOffset = at;
        break;
      }
    }
    if (foundNode < 0) {
      throw new OriginalTemplateError(
        'template_token_not_found',
        `Pinned token ${JSON.stringify(item.token)} was not found whole in a single text node at ${item.loc}.`,
        { loc: item.loc, token: item.token },
      );
    }
    if (item.dollarPrefixed) {
      const beforeInNode = nodeTexts[foundNode]!.slice(0, foundOffset);
      const prevChar = beforeInNode.length > 0
        ? beforeInNode[beforeInNode.length - 1]
        : foundNode > 0
          ? nodeTexts[foundNode - 1]!.slice(-1)
          : '';
      if (prevChar !== '$') {
        throw new OriginalTemplateError(
          'template_token_not_found',
          `Pinned token ${JSON.stringify(item.token)} at ${item.loc} is marked dollarPrefixed but is not preceded by "$".`,
          { loc: item.loc, token: item.token },
        );
      }
    }
    nodeCursor = foundNode;
    offsetInNode = foundOffset + item.token.length;
    if (item.preserveToken) continue;
    const list = editsByNode.get(foundNode);
    const edit = { start: foundOffset, end: foundOffset + item.token.length, value: item.value };
    if (list) list.push(edit);
    else editsByNode.set(foundNode, [edit]);
  }

  if (editsByNode.size === 0) return paragraphXml;

  // Apply edits from right to left so string offsets stay exact.
  let output = paragraphXml;
  const editedIndices = [...editsByNode.keys()].sort((a, b) => b - a);
  for (const nodeIndex of editedIndices) {
    const node = nodes[nodeIndex]!;
    const edits = editsByNode.get(nodeIndex)!.slice().sort((a, b) => b.start - a.start);
    let nextText = node.text;
    for (const edit of edits) {
      nextText = nextText.slice(0, edit.start) + edit.value + nextText.slice(edit.end);
    }
    const replacementXml = encodeRunText(node.openTag, nextText);
    output = output.slice(0, node.openStart) + replacementXml + output.slice(node.closeEnd);
  }
  return output;
}

type ParsedDocumentXml = {
  xml: string;
  bodySpan: Span;
  bodyParagraphSpans: Span[];
  tableSpans: Span[];
};

function parseDocumentXml(xml: string): ParsedDocumentXml {
  const bodyStart = xml.indexOf('<w:body');
  if (bodyStart < 0) throw new OriginalTemplateError('template_docx_invalid', 'word/document.xml has no <w:body> element.');
  const bodySpan = findElementSpan(xml, 'w:body', bodyStart);
  const children = directChildElements(xml, bodySpan, ['w:p', 'w:tbl']);
  const bodyParagraphSpans: Span[] = [];
  const tableSpans: Span[] = [];
  for (const child of children) {
    if (child.tag === 'w:p') bodyParagraphSpans.push(child.span);
    else if (child.tag === 'w:tbl') tableSpans.push(child.span);
  }
  return { xml, bodySpan, bodyParagraphSpans, tableSpans };
}

function tableRowsAndCells(xml: string, tableSpan: Span) {
  return directChildElements(xml, tableSpan, ['w:tr']).map(({ span: rowSpan }) => {
    const cells = directChildElements(xml, rowSpan, ['w:tc']).map(({ span: cellSpan }) => {
      const paragraphs = directChildElements(xml, cellSpan, ['w:p']).map(({ span }) => span);
      return { span: cellSpan, paragraphs };
    });
    return { span: rowSpan, cells };
  });
}

function readDocumentXmlFromDocx(bytes: Uint8Array, codecs: Pick<RawDeflateCodecs, 'inflateRaw'>): string {
  let parts;
  try {
    parts = readDocxZip(bytes);
  } catch (error) {
    throw new OriginalTemplateError(
      'template_docx_invalid',
      error instanceof DocxZipError ? error.message : 'Could not read DOCX archive.',
    );
  }
  const docPart = parts.find((part) => part.name === 'word/document.xml');
  if (!docPart) throw new OriginalTemplateError('template_docx_invalid', 'DOCX archive is missing word/document.xml.');
  try {
    return utf8Decode.decode(extractZipPart(docPart, codecs));
  } catch (error) {
    throw new OriginalTemplateError(
      'template_docx_invalid',
      error instanceof Error ? error.message : 'Could not decode word/document.xml.',
    );
  }
}

/**
 * Verify a DOCX template against its pin: exact SHA-256, optional byte length, body paragraph count,
 * table count, and that every single pinned token sits whole inside one `<w:t>` node at its exact address.
 */
export function verifyOriginalTemplateDocx(
  docxBytes: Uint8Array,
  pin: OriginalContractTemplatePin,
  codecs: Pick<RawDeflateCodecs, 'inflateRaw'>,
): { sha256: string; byteLength: number; xml: string } {
  const actualSha = sha256HexBytes(docxBytes);
  if (actualSha !== pin.templateSha256) {
    throw new OriginalTemplateError(
      'template_digest_mismatch',
      `Template DOCX SHA-256 (${actualSha}) does not match the pinned digest (${pin.templateSha256}).`,
      { actualSha256: actualSha, expectedSha256: pin.templateSha256 },
    );
  }
  if (pin.templateByteLength !== undefined && docxBytes.byteLength !== pin.templateByteLength) {
    throw new OriginalTemplateError(
      'template_digest_mismatch',
      `Template DOCX byte length (${docxBytes.byteLength}) does not match the pin (${pin.templateByteLength}).`,
      { actualByteLength: docxBytes.byteLength, expectedByteLength: pin.templateByteLength },
    );
  }

  const xml = readDocumentXmlFromDocx(docxBytes, codecs);
  const parsed = parseDocumentXml(xml);
  if (parsed.bodyParagraphSpans.length !== pin.bodyParagraphs) {
    throw new OriginalTemplateError(
      'template_structure_mismatch',
      `Template has ${parsed.bodyParagraphSpans.length} body paragraphs, expected ${pin.bodyParagraphs}.`,
      { actualBodyParagraphs: parsed.bodyParagraphSpans.length, expectedBodyParagraphs: pin.bodyParagraphs },
    );
  }
  if (parsed.tableSpans.length !== pin.tables) {
    throw new OriginalTemplateError(
      'template_structure_mismatch',
      `Template has ${parsed.tableSpans.length} tables, expected ${pin.tables}.`,
      { actualTables: parsed.tableSpans.length, expectedTables: pin.tables },
    );
  }

  // Group fields by target paragraph to verify every single token whole in left-to-right order.
  const bodyGroups = new Map<number, { order: number; field: TemplatePinField }[]>();
  const cellGroups = new Map<string, { table: number; row: number; cell: number; para: number; items: { order: number; field: TemplatePinField }[] }>();

  for (const field of pin.fields) {
    const bMatch = bodyLocPattern.exec(field.loc);
    if (bMatch) {
      const pIdx = Number(bMatch[1]);
      const order = Number(bMatch[2]);
      const list = bodyGroups.get(pIdx);
      if (list) list.push({ order, field });
      else bodyGroups.set(pIdx, [{ order, field }]);
      continue;
    }
    const tMatch = tableLocPattern.exec(field.loc)!;
    const table = Number(tMatch[1]);
    const row = Number(tMatch[2]);
    const cell = Number(tMatch[3]);
    const order = Number(tMatch[4]);
    const key = `${table}:${row}:${cell}:${field.paragraphInCell}`;
    const existing = cellGroups.get(key);
    if (existing) existing.items.push({ order, field });
    else cellGroups.set(key, { table, row, cell, para: field.paragraphInCell, items: [{ order, field }] });
  }

  for (const [pIdx, items] of bodyGroups) {
    const span = parsed.bodyParagraphSpans[pIdx];
    if (!span) {
      throw new OriginalTemplateError('template_structure_mismatch', `Body paragraph P${pIdx} does not exist in the template.`);
    }
    items.sort((a, b) => a.order - b.order);
    replaceTokensInParagraph(
      xml.slice(span.start, span.end),
      items.map(({ field }) => ({
        loc: field.loc,
        token: field.token,
        value: field.token,
        dollarPrefixed: field.dollarPrefixed,
        preserveToken: true,
      })),
    );
  }

  const tablesCache = new Map<number, ReturnType<typeof tableRowsAndCells>>();
  for (const group of cellGroups.values()) {
    let rows = tablesCache.get(group.table);
    if (!rows) {
      const tSpan = parsed.tableSpans[group.table];
      if (!tSpan) throw new OriginalTemplateError('template_structure_mismatch', `Table T${group.table} does not exist in the template.`);
      rows = tableRowsAndCells(xml, tSpan);
      tablesCache.set(group.table, rows);
    }
    const row = rows[group.row];
    const cell = row?.cells[group.cell];
    const paraSpan = cell?.paragraphs[group.para];
    if (!paraSpan) {
      throw new OriginalTemplateError(
        'template_structure_mismatch',
        `Address T${group.table}.r${group.row}.c${group.cell} paragraph ${group.para} does not exist in the template.`,
      );
    }
    group.items.sort((a, b) => a.order - b.order);
    replaceTokensInParagraph(
      xml.slice(paraSpan.start, paraSpan.end),
      group.items.map(({ field }) => ({
        loc: field.loc,
        token: field.token,
        value: field.token,
        dollarPrefixed: field.dollarPrefixed,
        preserveToken: true,
      })),
    );
  }

  return { sha256: actualSha, byteLength: docxBytes.byteLength, xml };
}

function replaceInRowXml(
  rowXml: string,
  cellReplacements: readonly { cellIndex: number; paraIndex: number; items: readonly { loc: string; token: string; value: string; dollarPrefixed: boolean; preserveToken?: boolean }[] }[],
): string {
  const cells = directChildElements(rowXml, { start: 0, end: rowXml.length }, ['w:tc']);
  const edits: { start: number; end: number; replacement: string }[] = [];
  for (const entry of cellReplacements) {
    const cell = cells[entry.cellIndex];
    if (!cell) throw new OriginalTemplateError('template_structure_mismatch', `Missing table cell index ${entry.cellIndex}.`);
    const paragraphs = directChildElements(rowXml, cell.span, ['w:p']);
    const para = paragraphs[entry.paraIndex];
    if (!para) throw new OriginalTemplateError('template_structure_mismatch', `Missing cell paragraph index ${entry.paraIndex}.`);
    const originalPara = rowXml.slice(para.span.start, para.span.end);
    const updatedPara = replaceTokensInParagraph(originalPara, entry.items);
    if (updatedPara !== originalPara) {
      edits.push({ start: para.span.start, end: para.span.end, replacement: updatedPara });
    }
  }
  edits.sort((a, b) => b.start - a.start);
  let out = rowXml;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return out;
}

/**
 * Losslessly fill an original DOCX template from a verified `TemplateReadinessReport`.
 * Replaces only pinned tokens at their exact addresses, clones/prunes repeating T6/T7 rows preserving row XML
 * formatting, preserves Exhibit C untouched, and keeps every other DOCX entry byte-for-byte intact.
 */
export function fillOriginalContractDocx(
  docxBytes: Uint8Array,
  pin: OriginalContractTemplatePin,
  report: TemplateReadinessReport,
  codecs: RawDeflateCodecs,
  options?: { allowIncompleteDraft?: boolean },
): FilledOriginalTemplateDocx {
  if (!options?.allowIncompleteDraft && !report.customerReady) {
    throw new OriginalTemplateError(
      'reconciliation_mismatch',
      `Cannot fill a customer-ready contract template while readiness issues remain: ${report.issues.join(' ')}`,
      { issues: report.issues },
    );
  }

  const verified = verifyOriginalTemplateDocx(docxBytes, pin, codecs);
  const { xml } = verified;
  const parsed = parseDocumentXml(xml);
  const { proofOptions, resolvedValues, reconciliation } = report;

  // Identify repeating table rows in T6 (SOV) and T7 (Allowances) from pin keys.
  type SampleRowSpec = {
    table: number;
    rowIndex: number;
    seq: number;
    fields: TemplatePinField[];
  };
  const sovSampleRows = new Map<number, SampleRowSpec>();
  const allowanceSampleRows = new Map<number, SampleRowSpec>();
  const repeatingLocs = new Set<string>();

  for (const field of pin.fields) {
    const tMatch = tableLocPattern.exec(field.loc);
    if (!tMatch) continue;
    const table = Number(tMatch[1]);
    const rowIndex = Number(tMatch[2]);
    const sovMatch = sovKeyPattern.exec(field.key);
    if (sovMatch) {
      const seq = Number(sovMatch[1]);
      repeatingLocs.add(field.loc);
      const spec = sovSampleRows.get(seq) ?? { table, rowIndex, seq, fields: [] };
      spec.fields.push(field);
      sovSampleRows.set(seq, spec);
      continue;
    }
    const allowMatch = allowanceKeyPattern.exec(field.key);
    if (allowMatch) {
      const seq = Number(allowMatch[1]);
      repeatingLocs.add(field.loc);
      const spec = allowanceSampleRows.get(seq) ?? { table, rowIndex, seq, fields: [] };
      spec.fields.push(field);
      allowanceSampleRows.set(seq, spec);
    }
  }

  let replacedPlaces = 0;
  let signingBlanksPreserved = 0;
  const clonedRows: { table: number; added: number }[] = [];
  const removedRows: { table: number; removed: number }[] = [];

  function resolveFieldSubstitution(field: TemplatePinField): { value: string; preserveToken: boolean } {
    if (field.cls === 'blank_until_signing') {
      signingBlanksPreserved += 1;
      if (field.key.startsWith('changeForm.')) {
        // Exhibit C blank change-order form stays untouched.
        return { value: field.token, preserveToken: true };
      }
      if (proofOptions.signingBlankMode === 'keep_token') {
        return { value: field.token, preserveToken: true };
      }
      return { value: defaultRuledBlank, preserveToken: false };
    }
    const found = Object.hasOwn(resolvedValues, field.key) ? resolvedValues[field.key] : undefined;
    if (found === undefined) {
      return { value: field.token, preserveToken: true };
    }
    replacedPlaces += 1;
    return { value: found, preserveToken: false };
  }

  // Collect edits across document.xml (each edit targets a disjoint body paragraph or table span).
  const xmlEdits: { start: number; end: number; replacement: string }[] = [];

  // 1. Body paragraph replacements.
  const bodyByParagraph = new Map<number, { order: number; field: TemplatePinField }[]>();
  for (const field of pin.fields) {
    const match = bodyLocPattern.exec(field.loc);
    if (!match) continue;
    const pIdx = Number(match[1]);
    const order = Number(match[2]);
    const list = bodyByParagraph.get(pIdx);
    if (list) list.push({ order, field });
    else bodyByParagraph.set(pIdx, [{ order, field }]);
  }
  for (const [pIdx, items] of bodyByParagraph) {
    const span = parsed.bodyParagraphSpans[pIdx]!;
    items.sort((a, b) => a.order - b.order);
    const originalPara = xml.slice(span.start, span.end);
    const updatedPara = replaceTokensInParagraph(
      originalPara,
      items.map(({ field }) => {
        const sub = resolveFieldSubstitution(field);
        return { loc: field.loc, token: field.token, dollarPrefixed: field.dollarPrefixed, ...sub };
      }),
    );
    if (updatedPara !== originalPara) {
      xmlEdits.push({ start: span.start, end: span.end, replacement: updatedPara });
    }
  }

  // 2. Table replacements (including repeating row cloning/pruning in T6 and T7).
  const nonRepeatingByTable = new Map<number, Map<number, Map<string, { cellIndex: number; paraIndex: number; items: { order: number; field: TemplatePinField }[] }>>>();
  for (const field of pin.fields) {
    if (repeatingLocs.has(field.loc)) continue;
    const match = tableLocPattern.exec(field.loc);
    if (!match) continue;
    const table = Number(match[1]);
    const row = Number(match[2]);
    const cell = Number(match[3]);
    const order = Number(match[4]);
    let byRow = nonRepeatingByTable.get(table);
    if (!byRow) {
      byRow = new Map();
      nonRepeatingByTable.set(table, byRow);
    }
    let byCell = byRow.get(row);
    if (!byCell) {
      byCell = new Map();
      byRow.set(row, byCell);
    }
    const cellKey = `${cell}:${field.paragraphInCell}`;
    const entry = byCell.get(cellKey) ?? { cellIndex: cell, paraIndex: field.paragraphInCell, items: [] };
    entry.items.push({ order, field });
    byCell.set(cellKey, entry);
  }

  const sovList = [...sovSampleRows.values()].sort((a, b) => a.seq - b.seq);
  const sovTableIndex = sovList[0]?.table;
  const allowanceList = [...allowanceSampleRows.values()].sort((a, b) => a.seq - b.seq);
  const allowanceTableIndex = allowanceList[0]?.table;

  const affectedTables = new Set<number>([
    ...nonRepeatingByTable.keys(),
    ...(sovTableIndex !== undefined ? [sovTableIndex] : []),
    ...(allowanceTableIndex !== undefined ? [allowanceTableIndex] : []),
  ]);

  function fillSampleRowXml(
    templateRowXml: string,
    templateSpec: SampleRowSpec,
    valuesByFieldSuffix: Record<string, string>,
  ): string {
    const byCell = new Map<string, { cellIndex: number; paraIndex: number; items: { order: number; loc: string; token: string; value: string; dollarPrefixed: boolean; preserveToken: boolean }[] }>();
    for (const field of templateSpec.fields) {
      const tMatch = tableLocPattern.exec(field.loc)!;
      const cellIndex = Number(tMatch[3]);
      const order = Number(tMatch[4]);
      const suffix = field.key.slice(field.key.lastIndexOf('.') + 1);
      const val = valuesByFieldSuffix[suffix];
      const preserveToken = val === undefined;
      if (!preserveToken) replacedPlaces += 1;
      const cellKey = `${cellIndex}:${field.paragraphInCell}`;
      const bucket = byCell.get(cellKey) ?? { cellIndex, paraIndex: field.paragraphInCell, items: [] };
      bucket.items.push({
        order,
        loc: field.loc,
        token: field.token,
        value: val ?? field.token,
        dollarPrefixed: field.dollarPrefixed,
        preserveToken,
      });
      byCell.set(cellKey, bucket);
    }
    const cellEdits = [...byCell.values()].map((bucket) => ({
      cellIndex: bucket.cellIndex,
      paraIndex: bucket.paraIndex,
      items: bucket.items.sort((a, b) => a.order - b.order),
    }));
    return replaceInRowXml(templateRowXml, cellEdits);
  }

  for (const tableIndex of affectedTables) {
    const tableSpan = parsed.tableSpans[tableIndex]!;
    const tableXml = xml.slice(tableSpan.start, tableSpan.end);
    const rowElements = directChildElements(tableXml, { start: 0, end: tableXml.length }, ['w:tr']);
    const rowEdits: { start: number; end: number; replacement: string }[] = [];

    // Non-repeating row edits inside this table.
    const rowMap = nonRepeatingByTable.get(tableIndex);
    if (rowMap) {
      for (const [rowIndex, byCell] of rowMap) {
        const rowEl = rowElements[rowIndex];
        if (!rowEl) throw new OriginalTemplateError('template_structure_mismatch', `Table T${tableIndex} has no row ${rowIndex}.`);
        const originalRow = tableXml.slice(rowEl.span.start, rowEl.span.end);
        const updatedRow = replaceInRowXml(
          originalRow,
          [...byCell.values()].map((entry) => ({
            cellIndex: entry.cellIndex,
            paraIndex: entry.paraIndex,
            items: entry.items.sort((a, b) => a.order - b.order).map(({ field }) => {
              const sub = resolveFieldSubstitution(field);
              return { loc: field.loc, token: field.token, dollarPrefixed: field.dollarPrefixed, ...sub };
            }),
          })),
        );
        if (updatedRow !== originalRow) {
          rowEdits.push({ start: rowEl.span.start, end: rowEl.span.end, replacement: updatedRow });
        }
      }
    }

    // Repeating SOV rows (T6).
    if (tableIndex === sovTableIndex && sovList.length > 0) {
      const sampleCount = sovList.length;
      const actualCount = reconciliation.scheduleOfValues.length;
      const lastSpec = sovList[sampleCount - 1]!;
      const lastRowSpan = rowElements[lastSpec.rowIndex]!.span;
      const lastRowTemplateXml = tableXml.slice(lastRowSpan.start, lastRowSpan.end);
      let removed = 0;

      for (let i = 0; i < sampleCount; i += 1) {
        const spec = sovList[i]!;
        const span = rowElements[spec.rowIndex]!.span;
        const origRow = tableXml.slice(span.start, span.end);
        if (i < actualCount) {
          const row = reconciliation.scheduleOfValues[i]!;
          const pretaxField = spec.fields.find((field) => field.key.endsWith('.pretax'));
          const filled = fillSampleRowXml(origRow, spec, {
            label: row.label,
            pretax: formatMoneyValue(row.pretaxCents, pretaxField?.dollarPrefixed ?? true),
          });
          if (i === sampleCount - 1 && actualCount > sampleCount) {
            const extras: string[] = [filled];
            for (let extraIdx = sampleCount; extraIdx < actualCount; extraIdx += 1) {
              const extraRow = reconciliation.scheduleOfValues[extraIdx]!;
              extras.push(fillSampleRowXml(lastRowTemplateXml, lastSpec, {
                label: extraRow.label,
                pretax: formatMoneyValue(extraRow.pretaxCents, pretaxField?.dollarPrefixed ?? true),
              }));
            }
            clonedRows.push({ table: tableIndex, added: actualCount - sampleCount });
            rowEdits.push({ start: span.start, end: span.end, replacement: extras.join('') });
          } else {
            rowEdits.push({ start: span.start, end: span.end, replacement: filled });
          }
        } else if (proofOptions.unusedRowMode === 'remove') {
          removed += 1;
          rowEdits.push({ start: span.start, end: span.end, replacement: '' });
        } else {
          const blanked = fillSampleRowXml(origRow, spec, { label: '', pretax: '' });
          rowEdits.push({ start: span.start, end: span.end, replacement: blanked });
        }
      }
      if (removed > 0) removedRows.push({ table: tableIndex, removed });
    }

    // Repeating Allowance rows (T7).
    if (tableIndex === allowanceTableIndex && allowanceList.length > 0) {
      const sampleCount = allowanceList.length;
      const actualCount = reconciliation.allowances.length;
      const lastSpec = allowanceList[sampleCount - 1]!;
      const lastRowSpan = rowElements[lastSpec.rowIndex]!.span;
      const lastRowTemplateXml = tableXml.slice(lastRowSpan.start, lastRowSpan.end);
      let removed = 0;

      if (actualCount === 0) {
        for (let i = 0; i < sampleCount; i += 1) {
          const spec = allowanceList[i]!;
          const span = rowElements[spec.rowIndex]!.span;
          const origRow = tableXml.slice(span.start, span.end);
          if (i === 0 && proofOptions.zeroAllowanceMode === 'none_row') {
            const noneLabel = resolvedValues['allowance[1].basis'];
            const filled = fillSampleRowXml(origRow, spec, {
              ...(noneLabel !== undefined ? { basis: noneLabel } : {}),
              pretax: '0.00',
            });
            rowEdits.push({ start: span.start, end: span.end, replacement: filled });
          } else if (proofOptions.unusedRowMode === 'remove' || proofOptions.zeroAllowanceMode === 'remove') {
            removed += 1;
            rowEdits.push({ start: span.start, end: span.end, replacement: '' });
          } else {
            const blanked = fillSampleRowXml(origRow, spec, { basis: '', pretax: '' });
            rowEdits.push({ start: span.start, end: span.end, replacement: blanked });
          }
        }
      } else {
        for (let i = 0; i < sampleCount; i += 1) {
          const spec = allowanceList[i]!;
          const span = rowElements[spec.rowIndex]!.span;
          const origRow = tableXml.slice(span.start, span.end);
          if (i < actualCount) {
            const row = reconciliation.allowances[i]!;
            const basisValue = resolvedValues[`allowance[${i + 1}].basis`];
            const pretaxField = spec.fields.find((field) => field.key.endsWith('.pretax'));
            const filled = fillSampleRowXml(origRow, spec, {
              ...(basisValue !== undefined ? { basis: basisValue } : {}),
              pretax: formatMoneyValue(row.pretaxCents, pretaxField?.dollarPrefixed ?? true),
            });
            if (i === sampleCount - 1 && actualCount > sampleCount) {
              const extras: string[] = [filled];
              for (let extraIdx = sampleCount; extraIdx < actualCount; extraIdx += 1) {
                const extraRow = reconciliation.allowances[extraIdx]!;
                const extraBasis = resolvedValues[`allowance[${extraIdx + 1}].basis`];
                extras.push(fillSampleRowXml(lastRowTemplateXml, lastSpec, {
                  ...(extraBasis !== undefined ? { basis: extraBasis } : {}),
                  pretax: formatMoneyValue(extraRow.pretaxCents, pretaxField?.dollarPrefixed ?? true),
                }));
              }
              clonedRows.push({ table: tableIndex, added: actualCount - sampleCount });
              rowEdits.push({ start: span.start, end: span.end, replacement: extras.join('') });
            } else {
              rowEdits.push({ start: span.start, end: span.end, replacement: filled });
            }
          } else if (proofOptions.unusedRowMode === 'remove') {
            removed += 1;
            rowEdits.push({ start: span.start, end: span.end, replacement: '' });
          } else {
            const blanked = fillSampleRowXml(origRow, spec, { basis: '', pretax: '' });
            rowEdits.push({ start: span.start, end: span.end, replacement: blanked });
          }
        }
      }
      if (removed > 0) removedRows.push({ table: tableIndex, removed });
    }

    if (rowEdits.length > 0) {
      rowEdits.sort((a, b) => b.start - a.start);
      let nextTableXml = tableXml;
      for (const edit of rowEdits) {
        nextTableXml = nextTableXml.slice(0, edit.start) + edit.replacement + nextTableXml.slice(edit.end);
      }
      if (nextTableXml !== tableXml) {
        xmlEdits.push({ start: tableSpan.start, end: tableSpan.end, replacement: nextTableXml });
      }
    }
  }

  xmlEdits.sort((a, b) => b.start - a.start);
  let finalXml = xml;
  for (const edit of xmlEdits) {
    finalXml = finalXml.slice(0, edit.start) + edit.replacement + finalXml.slice(edit.end);
  }

  const filledDocx = replaceDocxZipEntry(docxBytes, 'word/document.xml', utf8Encode.encode(finalXml), codecs);
  return {
    docxBytes: filledDocx,
    sha256: sha256HexBytes(filledDocx),
    byteLength: filledDocx.byteLength,
    templateSha256: pin.templateSha256,
    replacedPlaces,
    clonedRows,
    removedRows,
    signingBlanksPreserved,
    proofOptions,
  };
}
