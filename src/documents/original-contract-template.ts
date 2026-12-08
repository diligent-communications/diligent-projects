/**
 * Pure-TypeScript original-template contract pin validator, accepted-revision financial reconciler,
 * explicit-input readiness evaluator, server-owned binding identity builder, and DOCX token/row filler.
 *
 * Zero Node-only imports: runs identically in Node 24, browsers, and Cloudflare Workers.
 * Template dimensions, field roster, guidance notes, and bindings are supplied at runtime via the pin JSON.
 */

import type { Business } from '../billing/model.ts';
import { formatMoney, formatRate } from '../draws/model.ts';
import { sha256Hex, sha256HexBytes } from '../draws/packet.ts';
import {
  chargeBeforeTaxCentsAtMicroPercent,
  formatMarkupMicroPercent,
  groupedEstimateAmounts,
  lineMarkupMicroPercent,
  projectLine,
  readEstimateDraft,
  type EstimateItem,
  type StoredQuantity,
  type StructuredEstimate,
} from '../estimate/model.ts';
import { estimatePacketDigest, groupedEstimateRowId, type PacketLine } from '../jobs/packet.ts';
import { canonicalJson, type JobSnapshot } from '../jobs/revision.ts';
import type { AcceptedContractSource } from './contract-packet.ts';
import { formatIsoDate } from './contract-paper.ts';
import {
  DocxZipError,
  extractZipPart,
  readDocxZip,
  replaceDocxZipEntry,
  type DocxZipLimits,
  type RawDeflateCodecs,
} from './docx-zip.ts';
import type { ProposalPaperDocument } from './proposal-paper.ts';

export const originalContractPinSchema = 'original-contract-pin/v1' as const;
export const originalContractBindingSchema = 'original-contract-binding/v1' as const;
/** Maximum character length supported for each operator-entered explicit template input field. */
export const maxTemplateInputLength = 4000;
/** Maximum character length supported for an unkept contract project name. */
export const maxContractProjectNameLength = 200;

export type InvalidXml10Char = {
  codePoint: number;
  unicode: string;
  index: number;
  label: string;
};

function describeInvalidXml10CodePoint(codePoint: number): string {
  switch (codePoint) {
    case 0x00: return 'null character';
    case 0x0b: return 'vertical tab';
    case 0x0c: return 'form feed';
    default:
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 'unpaired surrogate';
      if (codePoint === 0xfffe || codePoint === 0xffff) return 'noncharacter';
      if (codePoint < 0x20) return 'control character';
      return 'character';
  }
}

/**
 * Find the first character outside the XML 1.0 (Fifth Edition) Char production:
 * `#x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF]`.
 * Legal Unicode (including valid UTF-16 surrogate pairs for supplementary code points) and
 * permitted whitespace (TAB, LF, CR) are preserved untouched.
 */
export function findInvalidXml10Char(value: string): InvalidXml10Char | null {
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 < value.length) {
        const low = value.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          i += 1;
          continue;
        }
      }
      return {
        codePoint: unit,
        unicode: `U+${unit.toString(16).toUpperCase().padStart(4, '0')}`,
        index: i,
        label: describeInvalidXml10CodePoint(unit),
      };
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      return {
        codePoint: unit,
        unicode: `U+${unit.toString(16).toUpperCase().padStart(4, '0')}`,
        index: i,
        label: describeInvalidXml10CodePoint(unit),
      };
    }
    const legal =
      unit === 0x09
      || unit === 0x0a
      || unit === 0x0d
      || (unit >= 0x20 && unit <= 0xd7ff)
      || (unit >= 0xe000 && unit <= 0xfffd);
    if (!legal) {
      return {
        codePoint: unit,
        unicode: `U+${unit.toString(16).toUpperCase().padStart(4, '0')}`,
        index: i,
        label: describeInvalidXml10CodePoint(unit),
      };
    }
  }
  return null;
}

export type TemplateInputValidationIssue =
  | {
      kind: 'too_long';
      field: string;
      length: number;
      maxLength: number;
      message: string;
    }
  | {
      kind: 'invalid_xml_char';
      field: string;
      codePoint: number;
      unicode: string;
      index: number;
      label: string;
      message: string;
    };

/** Shared validation for editable original-template text fields (4,000-character limit and XML 1.0 validity). */
export function validateTemplateInputValue(
  key: string,
  value: string,
  options?: { fieldLabel?: string; maxLength?: number },
): TemplateInputValidationIssue | null {
  const maxLength = options?.maxLength ?? maxTemplateInputLength;
  const display = options?.fieldLabel ?? `templateInputs.${key}`;
  if (value.length > maxLength) {
    return {
      kind: 'too_long',
      field: key,
      length: value.length,
      maxLength,
      message: `${display} exceeds the ${maxLength.toLocaleString('en-US')}-character limit (${value.length.toLocaleString('en-US')} / ${maxLength.toLocaleString('en-US')}). Shorten this entry to update the preview.`,
    };
  }
  const invalid = findInvalidXml10Char(value);
  if (invalid) {
    return {
      kind: 'invalid_xml_char',
      field: key,
      codePoint: invalid.codePoint,
      unicode: invalid.unicode,
      index: invalid.index,
      label: invalid.label,
      message: `${display} contains an XML 1.0-incompatible ${invalid.label} (${invalid.unicode}). Remove or replace it to update the preview.`,
    };
  }
  return null;
}

export type TemplateFieldClass = 'app_value' | 'calculated' | 'explicit_input' | 'blank_until_signing';
export type TemplateRepeatGroup = 'sov' | 'allowance';
export type TemplateBlankBehavior = 'signing_blank' | 'leave_untouched';

/** Generic runtime-selectable value or suggestion bindings (no template-specific field roster baked in). */
export type TemplateValueBinding =
  | 'business.registrationNumber'
  | 'business.registrationExpiration'
  | 'business.signerNameTitle'
  | 'business.name'
  | 'business.contact'
  | 'customer.name'
  | 'customer.contact'
  | 'project.label'
  | 'project.siteLabel'
  | 'project.overview'
  | 'acceptance.revision'
  | 'acceptance.date'
  | 'acceptance.proposalReference'
  | 'acceptance.scopeReference'
  | 'acceptance.plans'
  | 'acceptance.ownerFurnished'
  | 'schedule.earliestStart'
  | 'schedule.latestFinish'
  | 'schedule.confirmedMilestones'
  | 'pricing.method'
  | 'pricing.pretax'
  | 'pricing.tax'
  | 'pricing.total'
  | 'pricing.taxRate'
  | 'sov.total'
  | 'sov.row.label'
  | 'sov.row.pretax'
  | 'allowance.row.label'
  | 'allowance.row.name'
  | 'allowance.row.code'
  | 'allowance.row.specification'
  | 'allowance.row.basis'
  | 'allowance.row.directCost'
  | 'allowance.row.markup'
  | 'allowance.row.pretax'
  | 'allowance.row.tax'
  | 'allowance.row.budget';

export type TemplatePinField = {
  /** Address in word/document.xml: `P<n>#<k>` or `T<t>.r<row>.c<cell>#<k>`. */
  loc: string;
  /** 0-based paragraph index inside the target cell (0 for body paragraphs). */
  paragraphInCell: number;
  /** Exact whole token text inside a single `<w:t>` node. */
  token: string;
  /** When true, `$` stays printed before the token and only the bare number is substituted. */
  dollarPrefixed: boolean;
  /** Pin-defined semantic key (supplied by the runtime pin, never hardcoded by the engine). */
  key: string;
  /** Field ownership class. */
  cls: TemplateFieldClass;
  /** Optional generic source binding for app values, calculated figures, or explicit-input suggestions. */
  source?: TemplateValueBinding;
  /** Optional operator guidance note supplied by the runtime pin. */
  note?: string;
  /** Optional human-readable label supplied by the runtime pin. */
  label?: string;
  /** Optional static suggestion literal supplied by the runtime pin (never auto-confirmed). */
  suggestedLiteral?: string;
  /** When true on an explicit_input field, entry must match Settings business name case-insensitively. */
  mustMatchBusinessName?: boolean;
  /** When true on an explicit_input field, entering "BLANK" renders a signing blank. */
  allowBlankKeyword?: boolean;
  /** For blank_until_signing fields: render a signing blank or preserve the original token untouched. */
  blankBehavior?: TemplateBlankBehavior;
  /** Optional repeating-table group and 1-based sample row index for Schedule of Values or Allowances. */
  repeatGroup?: TemplateRepeatGroup;
  repeatIndex?: number;
  /** Optional per-field key template for dynamically cloned repeating rows (must contain "{n}"). */
  repeatKeyTemplate?: string;
};

export type OriginalContractTemplatePin = {
  schema?: typeof originalContractPinSchema;
  templateId?: string;
  title?: string;
  note?: string;
  /** SHA-256 of the exact supplied original DOCX bytes. */
  templateSha256: string;
  /** Exact byte length of the original DOCX (verified when present). */
  templateByteLength?: number;
  /** Expected direct `<w:p>` count under `<w:body>` (excluding table paragraphs). */
  bodyParagraphs: number;
  /** Expected direct `<w:tbl>` count under `<w:body>`. */
  tables: number;
  /** Expected total place count (`fields.length`). */
  places: number;
  /** Method labels supplied by the pin rather than hardcoded in public code. */
  pricingMethodLabels?: {
    fixedPrice: string;
    cappedActualCost?: string;
  };
  /** Optional key template for dynamically added allowance basis rows (e.g., "allowances.{n}.description"). */
  allowanceBasisKeyTemplate?: string;
  /** Optional pin-supplied notes about open owner presentation decisions. */
  explicitAmbiguities?: readonly string[];
  fields: readonly TemplatePinField[];
};

/** Configurable proof-stage presentation choices. */
export type OriginalTemplateProofOptions = {
  /** How unused sample rows in repeating tables are handled when actual count < sample count. */
  unusedRowMode?: 'remove' | 'keep_blank';
  /** How the allowances table is handled when the accepted estimate has zero allowances. */
  zeroAllowanceMode?: 'none_row' | 'remove';
  /** How signing-blank places render (places marked leave_untouched are always preserved verbatim). */
  signingBlankMode?: 'ruled_blank' | 'keep_token';
};

export type OriginalTemplateBindingIdentity = {
  schema: typeof originalContractBindingSchema;
  jobId: string;
  estimateRevision: number;
  packetDigest: string;
  proposalPaper: { sha256: string; previewSha256: string };
  templateId: string;
  templateSha256: string;
  pinDigest: string;
  filledDocxSha256: string;
  projectName: string;
  resolvedValues: Record<string, string>;
  cancellationNoticeApplies: boolean | null;
  proofOptions: Required<OriginalTemplateProofOptions>;
  noticeForm: {
    formNumber: string;
    revision: string;
    state: 'missing' | 'verified' | 'unverified' | 'unreadable';
    sha256: string | null;
  };
};

export type OriginalTemplateErrorCode =
  | 'template_pin_invalid'
  | 'template_digest_mismatch'
  | 'template_structure_mismatch'
  | 'template_token_not_found'
  | 'template_docx_invalid'
  | 'template_fill_incomplete'
  | 'template_text_unsupported'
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

export type AllowanceMarkupStatus =
  | 'unambiguous'
  | 'mixed_line_markups'
  | 'rounding_mismatch'
  | 'missing_markup';

export type AllowancePricingBasis = 'per_line' | 'grouped';

/** Exact saved line pricing/rounding provenance from the accepted Estimate revision and frozen packet row. */
export type AllowanceLineModel = {
  lineId: string;
  directCostCents: number;
  /** Exact frozen line markup rate in millionths of a percent from the accepted Estimate revision. */
  markupMicroPercent: number;
  /** Exact saved row pretax charge before tax (ungrouped); null when rounded only at the group boundary. */
  pretaxCents: number | null;
  /** Exact saved row tax (ungrouped); null when rounded only at the group boundary. */
  taxCents: number | null;
  /** Exact saved row total (ungrouped); null when rounded only at the group boundary. */
  totalCents: number | null;
  link: 'calculated' | 'overridden';
  quantityThousandths: StoredQuantity;
  unitCostCents: number | null;
  taxable: boolean;
};

/**
 * Structured allowance row model derived from the exact accepted revision so allowance entries can
 * reference components, direct cost, markup basis, and pretax amount without stacking general markup.
 */
export type AllowanceRowModel = {
  itemId: string;
  code: string;
  name: string;
  specification: string | null;
  grouped: boolean;
  /** How the accepted Estimate priced and rounded this allowance item ('per_line' vs 'grouped'). */
  pricingBasis: AllowancePricingBasis;
  directCostCents: number;
  /** Distinct whole-basis-point markup rates on this allowance's lines (when expressible in whole bps). */
  markupRatesBps: readonly number[];
  /** All distinct exact markup rates in millionths of a percent across this allowance's non-owner lines. */
  markupMicroPercents: readonly number[];
  mixedMarkup: boolean;
  /**
   * Unambiguous single markup rate in millionths of a percent ONLY when all lines share one exact rate
   * AND existing Estimate line pricing/rounding (`projectLine` per line summed, or `groupedEstimateAmounts`)
   * reconciles to the exact saved row totals and `pretaxCents`. Never blended, altered, or tax-inclusive.
   */
  inferredMarkupMicroPercent: number | null;
  markupReconciliationStatus: AllowanceMarkupStatus;
  /** Exact saved line pricing/rounding provenance from the accepted Estimate revision and frozen packet rows. */
  lines: readonly AllowanceLineModel[];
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
  label?: string;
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
  /** Explicit-input suggestions derived from pin bindings and the accepted snapshot/settings for operator confirmation. */
  prefills: readonly TemplateExplicitSuggestion[];
  /** Places intentionally kept blank until execution (never readiness blockers). */
  signingBlanks: readonly { loc: string; key: string; scope: 'signature_or_initials' | 'untouched_section' }[];
  /** Pin-supplied open presentation notes surfaced explicitly rather than silently assumed. */
  explicitAmbiguities: readonly string[];
  /** Reconciled money totals across pricing block, Schedule of Values, allowances, and accepted proposal. */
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
  /** Current business date when a stable document generation date is pinned separately. */
  registrationCheckDate?: string;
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
const validClasses = new Set<TemplateFieldClass>(['app_value', 'calculated', 'explicit_input', 'blank_until_signing']);
const validRepeatGroups = new Set<TemplateRepeatGroup>(['sov', 'allowance']);
const validBlankBehaviors = new Set<TemplateBlankBehavior>(['signing_blank', 'leave_untouched']);
const validBindings = new Set<TemplateValueBinding>([
  'business.registrationNumber',
  'business.registrationExpiration',
  'business.signerNameTitle',
  'business.name',
  'business.contact',
  'customer.name',
  'customer.contact',
  'project.label',
  'project.siteLabel',
  'project.overview',
  'acceptance.revision',
  'acceptance.date',
  'acceptance.proposalReference',
  'acceptance.scopeReference',
  'acceptance.plans',
  'acceptance.ownerFurnished',
  'schedule.earliestStart',
  'schedule.latestFinish',
  'schedule.confirmedMilestones',
  'pricing.method',
  'pricing.pretax',
  'pricing.tax',
  'pricing.total',
  'pricing.taxRate',
  'sov.total',
  'sov.row.label',
  'sov.row.pretax',
  'allowance.row.label',
  'allowance.row.name',
  'allowance.row.code',
  'allowance.row.specification',
  'allowance.row.basis',
  'allowance.row.directCost',
  'allowance.row.markup',
  'allowance.row.pretax',
  'allowance.row.tax',
  'allowance.row.budget',
]);
const sourceBoundBindings = new Set<TemplateValueBinding>([
  'business.registrationNumber',
  'business.registrationExpiration',
  'business.signerNameTitle',
  'acceptance.revision',
  'pricing.method',
  'pricing.pretax',
  'pricing.tax',
  'pricing.total',
  'sov.total',
  'sov.row.label',
  'sov.row.pretax',
  'allowance.row.directCost',
  'allowance.row.pretax',
  'allowance.row.tax',
  'allowance.row.budget',
]);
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

function sortRepeatingFields(fields: readonly TemplatePinField[]): TemplatePinField[] {
  return [...fields].sort((a, b) => {
    const am = tableLocPattern.exec(a.loc);
    const bm = tableLocPattern.exec(b.loc);
    const aCell = am ? Number(am[3]) : 0;
    const bCell = bm ? Number(bm[3]) : 0;
    if (aCell !== bCell) return aCell - bCell;
    if (a.paragraphInCell !== b.paragraphInCell) return a.paragraphInCell - b.paragraphInCell;
    const aOrder = am ? Number(am[4]) : 0;
    const bOrder = bm ? Number(bm[4]) : 0;
    return aOrder - bOrder;
  });
}

type RepeatingKeyPattern =
  | { kind: 'template'; template: string }
  | { kind: 'splice'; prefix: string; suffix: string };

function repeatingFieldKeyPattern(
  pin: Pick<OriginalContractTemplatePin, 'allowanceBasisKeyTemplate'>,
  sampleRowsByIndex: ReadonlyMap<number, readonly TemplatePinField[]>,
  group: TemplateRepeatGroup,
  slotIndex: number,
): RepeatingKeyPattern {
  const sampleCount = sampleRowsByIndex.size;
  const firstRow = sampleRowsByIndex.get(1);
  const lastRow = sampleRowsByIndex.get(sampleCount);
  const firstField = firstRow?.[slotIndex];
  const lastField = lastRow?.[slotIndex] ?? firstField;
  if (!lastField) return { kind: 'splice', prefix: `${group}[`, suffix: `].slot${slotIndex + 1}` };

  if (lastField.repeatKeyTemplate) {
    return { kind: 'template', template: lastField.repeatKeyTemplate };
  }
  if (firstField?.repeatKeyTemplate) {
    return { kind: 'template', template: firstField.repeatKeyTemplate };
  }
  if (
    group === 'allowance'
    && pin.allowanceBasisKeyTemplate
    && lastField.cls === 'explicit_input'
    && (lastRow?.filter((f) => f.cls === 'explicit_input').length ?? 0) === 1
  ) {
    return { kind: 'template', template: pin.allowanceBasisKeyTemplate };
  }
  if (firstField && sampleCount >= 2) {
    const a = firstField.key;
    const b = lastField.key;
    let prefixLen = 0;
    while (prefixLen < a.length && prefixLen < b.length && a[prefixLen] === b[prefixLen]) {
      prefixLen += 1;
    }
    let suffixLen = 0;
    while (
      suffixLen < a.length - prefixLen
      && suffixLen < b.length - prefixLen
      && a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
    ) {
      suffixLen += 1;
    }
    const aMid = a.slice(prefixLen, a.length - suffixLen);
    const bMid = b.slice(prefixLen, b.length - suffixLen);
    if (aMid === '1' && bMid === String(sampleCount)) {
      return { kind: 'splice', prefix: a.slice(0, prefixLen), suffix: a.slice(a.length - suffixLen) };
    }
  }
  if (firstField && firstField.key.includes('1')) {
    const idx = firstField.key.lastIndexOf('1');
    return { kind: 'splice', prefix: firstField.key.slice(0, idx), suffix: firstField.key.slice(idx + 1) };
  }
  return { kind: 'splice', prefix: `${lastField.key}[`, suffix: ']' };
}

function applyRepeatingKeyPattern(pattern: RepeatingKeyPattern, rowNumber: number): string {
  const n = String(rowNumber);
  return pattern.kind === 'template'
    ? pattern.template.replace(/\{n\}/g, n)
    : `${pattern.prefix}${n}${pattern.suffix}`;
}

function findPatternMatchAbove(
  pattern: RepeatingKeyPattern,
  minExclusive: number,
  targetKey: string,
): number | null {
  if (pattern.kind === 'splice') {
    const { prefix, suffix } = pattern;
    if (
      targetKey.length <= prefix.length + suffix.length
      || !targetKey.startsWith(prefix)
      || !targetKey.endsWith(suffix)
    ) {
      return null;
    }
    const mid = targetKey.slice(prefix.length, targetKey.length - suffix.length);
    if (!/^[1-9]\d*$/.test(mid)) return null;
    const n = Number(mid);
    return Number.isSafeInteger(n) && n > minExclusive ? n : null;
  }

  const parts = pattern.template.split('{n}');
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  if (
    targetKey.length <= first.length + last.length
    || !targetKey.startsWith(first)
    || !targetKey.endsWith(last)
  ) {
    return null;
  }
  if (parts.length === 2) {
    const mid = targetKey.slice(first.length, targetKey.length - last.length);
    if (!/^[1-9]\d*$/.test(mid)) return null;
    const n = Number(mid);
    return Number.isSafeInteger(n) && n > minExclusive ? n : null;
  }
  const rest = targetKey.slice(first.length);
  const digitsMatch = /^[1-9]\d*/.exec(rest);
  if (!digitsMatch) return null;
  const maxDigits = digitsMatch[0]!;
  for (let len = 1; len <= maxDigits.length; len += 1) {
    const candidate = maxDigits.slice(0, len);
    const n = Number(candidate);
    if (!Number.isSafeInteger(n) || n <= minExclusive) continue;
    if (pattern.template.replace(/\{n\}/g, candidate) === targetKey) return n;
  }
  return null;
}

function deriveRepeatingFieldKey(
  pin: Pick<OriginalContractTemplatePin, 'allowanceBasisKeyTemplate'>,
  sampleRowsByIndex: ReadonlyMap<number, readonly TemplatePinField[]>,
  group: TemplateRepeatGroup,
  rowNumber: number,
  slotIndex: number,
): string {
  const exactRow = sampleRowsByIndex.get(rowNumber);
  if (exactRow?.[slotIndex]) return exactRow[slotIndex]!.key;
  return applyRepeatingKeyPattern(
    repeatingFieldKeyPattern(pin, sampleRowsByIndex, group, slotIndex),
    rowNumber,
  );
}

export type OriginalTemplateSigningBlankRender = {
  preserveToken: boolean;
  value: string;
};

/**
 * Authoritative signing-blank rendering decision for a pinned field.
 * Returns `null` for non-signing fields; otherwise decides whether the original token stays
 * untouched (`leave_untouched` or `signingBlankMode: 'keep_token'`) or is replaced with the ruled blank.
 */
export function resolveOriginalTemplateSigningBlank(
  field: Pick<TemplatePinField, 'cls' | 'token' | 'blankBehavior'>,
  proofOptions: Pick<Required<OriginalTemplateProofOptions>, 'signingBlankMode'>,
): OriginalTemplateSigningBlankRender | null {
  if (field.cls !== 'blank_until_signing') return null;
  if (field.blankBehavior === 'leave_untouched' || proofOptions.signingBlankMode === 'keep_token') {
    return { preserveToken: true, value: field.token };
  }
  return { preserveToken: false, value: defaultRuledBlank };
}

export type OriginalTemplatePlannedRepeatSlot = {
  slotIndex: number;
  field: TemplatePinField;
  cellIndex: number;
  paragraphInCell: number;
  order: number;
  key: string;
  signingBlank: OriginalTemplateSigningBlankRender | null;
  blanked: boolean;
};

export type OriginalTemplatePlannedRepeatRow =
  | {
      kind: 'remove';
      group: TemplateRepeatGroup;
      tableIndex: number;
      templateRowIndex: number;
      sampleSeq: number;
      rowNumber: number;
      outputRowIndex: null;
      slots: readonly OriginalTemplatePlannedRepeatSlot[];
    }
  | {
      kind: 'fill' | 'clone' | 'blank';
      group: TemplateRepeatGroup;
      tableIndex: number;
      templateRowIndex: number;
      sampleSeq: number;
      rowNumber: number;
      outputRowIndex: number;
      slots: readonly OriginalTemplatePlannedRepeatSlot[];
    };

export type OriginalTemplatePlannedRepeatGroup = {
  group: TemplateRepeatGroup;
  tableIndex: number;
  sampleRowCount: number;
  actualRowCount: number;
  activeRowCount: number;
  clonedRowCount: number;
  removedRowCount: number;
  sampleRowsByIndex: ReadonlyMap<number, readonly TemplatePinField[]>;
  rows: readonly OriginalTemplatePlannedRepeatRow[];
};

export type OriginalTemplateRepeatLayoutPlan = {
  groups: readonly OriginalTemplatePlannedRepeatGroup[];
  byGroup: Readonly<Partial<Record<TemplateRepeatGroup, OriginalTemplatePlannedRepeatGroup>>>;
  repeatingLocs: ReadonlySet<string>;
  mapTableRowIndex: (tableIndex: number, originalRowIndex: number) => number;
};

/**
 * Authoritative repeating-row layout plan shared by the DOCX filler and the rendered-PDF verifier:
 * computes slot ordering, effective sample/overflow keys, signing-blank rendering, active/cloned/blanked/removed
 * row dispositions, and exact post-fill table row indices (including shifted non-repeating rows).
 */
export function planOriginalTemplateRepeatLayout(
  pin: Pick<OriginalContractTemplatePin, 'fields' | 'allowanceBasisKeyTemplate'>,
  report: {
    reconciliation: Pick<OriginalTemplateReconciliation, 'scheduleOfValues' | 'allowances'>;
    proofOptions: Required<OriginalTemplateProofOptions>;
  },
): OriginalTemplateRepeatLayoutPlan {
  type SampleRowSpec = {
    table: number;
    rowIndex: number;
    seq: number;
    fields: TemplatePinField[];
  };
  const groupedSamples: Record<TemplateRepeatGroup, Map<number, SampleRowSpec>> = {
    sov: new Map(),
    allowance: new Map(),
  };
  const repeatingLocs = new Set<string>();

  for (const field of pin.fields) {
    if (!field.repeatGroup || field.repeatIndex === undefined) continue;
    const tMatch = tableLocPattern.exec(field.loc);
    if (!tMatch) continue;
    repeatingLocs.add(field.loc);
    const table = Number(tMatch[1]);
    const rowIndex = Number(tMatch[2]);
    const map = groupedSamples[field.repeatGroup];
    const spec = map.get(field.repeatIndex) ?? { table, rowIndex, seq: field.repeatIndex, fields: [] };
    spec.fields.push(field);
    map.set(field.repeatIndex, spec);
  }

  const { reconciliation, proofOptions } = report;
  const groupOrder: { group: TemplateRepeatGroup; actualRowCount: number; specs: SampleRowSpec[] }[] = [
    {
      group: 'sov' as const,
      actualRowCount: reconciliation.scheduleOfValues.length,
      specs: [...groupedSamples.sov.values()].sort((a, b) => a.seq - b.seq),
    },
    {
      group: 'allowance' as const,
      actualRowCount: reconciliation.allowances.length,
      specs: [...groupedSamples.allowance.values()].sort((a, b) => a.seq - b.seq),
    },
  ]
    .filter((entry) => entry.specs.length > 0)
    .sort((a, b) => a.specs[0]!.table - b.specs[0]!.table || a.specs[0]!.rowIndex - b.specs[0]!.rowIndex);

  const tableRowDeltas = new Map<number, { templateRowIndex: number; delta: number }[]>();
  const preparedGroups = groupOrder.map(({ group, actualRowCount, specs }) => {
    const tableIndex = specs[0]!.table;
    const sampleRowCount = specs.length;
    const sampleRowsByIndex = new Map<number, readonly TemplatePinField[]>(
      specs.map((spec) => {
        spec.fields = sortRepeatingFields(spec.fields);
        return [spec.seq, spec.fields] as const;
      }),
    );

    const activeRowCount = group === 'allowance' && actualRowCount === 0
      ? (proofOptions.zeroAllowanceMode === 'none_row' ? 1 : 0)
      : actualRowCount;
    const removeUnused = proofOptions.unusedRowMode === 'remove'
      || (group === 'allowance' && actualRowCount === 0 && proofOptions.zeroAllowanceMode === 'remove');
    const clonedRowCount = Math.max(0, activeRowCount - sampleRowCount);
    let removedRowCount = 0;

    const deltas = tableRowDeltas.get(tableIndex) ?? [];
    for (let i = 0; i < sampleRowCount; i += 1) {
      const spec = specs[i]!;
      if (i < activeRowCount) {
        if (i === sampleRowCount - 1 && clonedRowCount > 0) {
          deltas.push({ templateRowIndex: spec.rowIndex, delta: clonedRowCount });
        }
      } else if (removeUnused) {
        removedRowCount += 1;
        deltas.push({ templateRowIndex: spec.rowIndex, delta: -1 });
      }
    }
    if (deltas.length > 0) tableRowDeltas.set(tableIndex, deltas);

    return {
      group,
      tableIndex,
      specs,
      sampleRowCount,
      actualRowCount,
      activeRowCount,
      clonedRowCount,
      removedRowCount,
      removeUnused,
      sampleRowsByIndex,
    };
  });

  const mapTableRowIndex = (tableIndex: number, originalRowIndex: number): number => {
    const deltas = tableRowDeltas.get(tableIndex);
    if (!deltas) return originalRowIndex;
    let shifted = originalRowIndex;
    for (const entry of deltas) {
      if (entry.templateRowIndex < originalRowIndex) shifted += entry.delta;
    }
    return shifted;
  };

  const groups: OriginalTemplatePlannedRepeatGroup[] = [];
  const byGroup: Partial<Record<TemplateRepeatGroup, OriginalTemplatePlannedRepeatGroup>> = {};

  for (const prepared of preparedGroups) {
    const {
      group,
      tableIndex,
      specs,
      sampleRowCount,
      actualRowCount,
      activeRowCount,
      clonedRowCount,
      removedRowCount,
      removeUnused,
      sampleRowsByIndex,
    } = prepared;

    const buildSlots = (
      spec: SampleRowSpec,
      rowNumber: number,
      isBlankedRow: boolean,
    ): OriginalTemplatePlannedRepeatSlot[] =>
      spec.fields.map((field, slotIndex) => {
        const tMatch = tableLocPattern.exec(field.loc)!;
        const signingBlank = resolveOriginalTemplateSigningBlank(field, proofOptions);
        return {
          slotIndex,
          field,
          cellIndex: Number(tMatch[3]),
          paragraphInCell: field.paragraphInCell,
          order: Number(tMatch[4]),
          key: deriveRepeatingFieldKey(pin, sampleRowsByIndex, group, rowNumber, slotIndex),
          signingBlank,
          blanked: isBlankedRow && signingBlank === null,
        };
      });

    const rows: OriginalTemplatePlannedRepeatRow[] = [];
    for (let i = 0; i < sampleRowCount; i += 1) {
      const spec = specs[i]!;
      const rowNumber = i + 1;
      if (i < activeRowCount) {
        const baseOutputRowIndex = mapTableRowIndex(tableIndex, spec.rowIndex);
        rows.push({
          kind: 'fill',
          group,
          tableIndex,
          templateRowIndex: spec.rowIndex,
          sampleSeq: spec.seq,
          rowNumber,
          outputRowIndex: baseOutputRowIndex,
          slots: buildSlots(spec, rowNumber, false),
        });
        if (i === sampleRowCount - 1 && clonedRowCount > 0) {
          for (let extraOffset = 1; extraOffset <= clonedRowCount; extraOffset += 1) {
            const extraRowNumber = sampleRowCount + extraOffset;
            rows.push({
              kind: 'clone',
              group,
              tableIndex,
              templateRowIndex: spec.rowIndex,
              sampleSeq: spec.seq,
              rowNumber: extraRowNumber,
              outputRowIndex: baseOutputRowIndex + extraOffset,
              slots: buildSlots(spec, extraRowNumber, false),
            });
          }
        }
      } else if (removeUnused) {
        rows.push({
          kind: 'remove',
          group,
          tableIndex,
          templateRowIndex: spec.rowIndex,
          sampleSeq: spec.seq,
          rowNumber,
          outputRowIndex: null,
          slots: buildSlots(spec, rowNumber, false),
        });
      } else {
        rows.push({
          kind: 'blank',
          group,
          tableIndex,
          templateRowIndex: spec.rowIndex,
          sampleSeq: spec.seq,
          rowNumber,
          outputRowIndex: mapTableRowIndex(tableIndex, spec.rowIndex),
          slots: buildSlots(spec, rowNumber, true),
        });
      }
    }

    const plannedGroup: OriginalTemplatePlannedRepeatGroup = {
      group,
      tableIndex,
      sampleRowCount,
      actualRowCount,
      activeRowCount,
      clonedRowCount,
      removedRowCount,
      sampleRowsByIndex,
      rows,
    };
    groups.push(plannedGroup);
    byGroup[group] = plannedGroup;
  }

  return { groups, byGroup, repeatingLocs, mapTableRowIndex };
}

/**
 * Verify that every non-signing repeating key across all sample rows, active overflow rows, slots, and groups
 * is globally unique and disjoint from non-repeating field keys before any values are resolved or used.
 */
function assertUniqueRepeatingFieldKeys(
  pin: OriginalContractTemplatePin,
  sampleSovByIndex: ReadonlyMap<number, readonly TemplatePinField[]>,
  sampleAllowanceByIndex: ReadonlyMap<number, readonly TemplatePinField[]>,
  sovRowCount: number,
  allowanceRowCount: number,
): void {
  const nonRepeatingKeys = new Map<string, string>();
  for (const field of pin.fields) {
    if (field.repeatGroup !== undefined || field.cls === 'blank_until_signing') continue;
    if (!nonRepeatingKeys.has(field.key)) nonRepeatingKeys.set(field.key, field.loc);
  }

  const seenRepeating = new Map<string, { group: TemplateRepeatGroup; rowNumber: number; slot: number; loc: string }>();
  const groups: readonly {
    group: TemplateRepeatGroup;
    sampleByIndex: ReadonlyMap<number, readonly TemplatePinField[]>;
    activeCount: number;
  }[] = [
    { group: 'sov', sampleByIndex: sampleSovByIndex, activeCount: sovRowCount },
    { group: 'allowance', sampleByIndex: sampleAllowanceByIndex, activeCount: allowanceRowCount },
  ];

  for (const { group, sampleByIndex, activeCount } of groups) {
    const sampleCount = sampleByIndex.size;
    if (sampleCount === 0) continue;
    const totalRows = Math.max(sampleCount, activeCount);
    const lastSampleRow = sampleByIndex.get(sampleCount) ?? sampleByIndex.get(1) ?? [];
    for (let rowNumber = 1; rowNumber <= totalRows; rowNumber += 1) {
      const rowFields = sampleByIndex.get(rowNumber) ?? lastSampleRow;
      for (let slot = 0; slot < rowFields.length; slot += 1) {
        const field = rowFields[slot]!;
        if (field.cls === 'blank_until_signing') continue;
        const key = deriveRepeatingFieldKey(pin, sampleByIndex, group, rowNumber, slot);
        const nonRepLoc = nonRepeatingKeys.get(key);
        if (nonRepLoc !== undefined) {
          throw new OriginalTemplateError(
            'template_pin_invalid',
            `Repeating group "${group}" row ${rowNumber} slot ${slot + 1} derives key "${key}", which collides with non-repeating field at ${nonRepLoc}. Specify a distinct repeatKeyTemplate.`,
            { group, rowNumber, slot, key, loc: field.loc, collidesWithLoc: nonRepLoc },
          );
        }
        const prev = seenRepeating.get(key);
        if (prev !== undefined) {
          throw new OriginalTemplateError(
            'template_pin_invalid',
            `Repeating group "${group}" row ${rowNumber} slot ${slot + 1} derives duplicate key "${key}", colliding with ${prev.group} row ${prev.rowNumber} slot ${prev.slot + 1} (${prev.loc}). Specify distinct keys or repeatKeyTemplate values.`,
            {
              group,
              rowNumber,
              slot,
              key,
              loc: field.loc,
              collidesWithGroup: prev.group,
              collidesWithRowNumber: prev.rowNumber,
              collidesWithSlot: prev.slot,
              collidesWithLoc: prev.loc,
            },
          );
        }
        seenRepeating.set(key, { group, rowNumber, slot, loc: field.loc });
      }
    }
  }
}

export type AllowanceMarkupVerification =
  | { ok: true; kind: 'percent'; microPercent: number }
  | { ok: true; kind: 'fixed_fee'; feeCents: number }
  | {
      ok: false;
      reason:
        | 'missing'
        | 'invalid_markup'
        | 'ambiguous_format'
        | 'precision_exceeded'
        | 'out_of_range'
        | 'unapproved_markup'
        | 'reconciliation_mismatch'
        | 'missing_provenance'
        | 'unverifiable_markup';
      message: string;
    };

function safeAggregatePretaxCents(directCostCents: number, microPercent: number): number | null {
  try {
    return chargeBeforeTaxCentsAtMicroPercent(directCostCents, microPercent);
  } catch {
    return null;
  }
}

type SingleRateAllowanceCheck =
  | { ok: true }
  | { ok: false; reason: 'missing_provenance' | 'reconciliation_mismatch'; message: string };

/**
 * Reconcile a known single-rate allowance using the existing Estimate line pricing/rounding
 * (`projectLine` per line summed for ungrouped items, `groupedEstimateAmounts` for grouped items)
 * and the exact saved row totals without altering accepted amounts or loosening cent checks.
 */
function reconcileSingleRateAllowanceLines(
  row: Pick<AllowanceRowModel, 'itemId' | 'name' | 'grouped' | 'directCostCents' | 'pretaxCents' | 'lines'>,
  microPercent: number,
): SingleRateAllowanceCheck {
  if (!Array.isArray(row.lines) || row.lines.length === 0) {
    return {
      ok: false,
      reason: 'missing_provenance',
      message: `Allowance "${row.name}" is missing saved estimate line provenance required to verify ${formatMarkupMicroPercent(microPercent)}; re-open from the accepted estimate revision.`,
    };
  }
  const draftLines: StructuredEstimate['lines'] = [];
  for (const saved of row.lines) {
    if (
      !saved
      || typeof saved.lineId !== 'string'
      || !saved.lineId.trim()
      || !isWholeNonNegative(saved.directCostCents)
      || !isWholeNonNegative(saved.markupMicroPercent)
      || (saved.link !== 'calculated' && saved.link !== 'overridden')
      || typeof saved.taxable !== 'boolean'
    ) {
      return {
        ok: false,
        reason: 'missing_provenance',
        message: `Allowance "${row.name}" has incomplete saved estimate line provenance; re-open from the accepted estimate revision.`,
      };
    }
    if (
      saved.link === 'calculated'
      && (
        saved.quantityThousandths === null
        || (
          !isWholeNonNegative(saved.quantityThousandths)
          && !(typeof saved.quantityThousandths === 'string' && /^\d+$/.test(saved.quantityThousandths))
        )
        || !isWholeNonNegative(saved.unitCostCents)
      )
    ) {
      return {
        ok: false,
        reason: 'missing_provenance',
        message: `Allowance "${row.name}" line "${saved.lineId}" is missing valid saved quantity or unit cost provenance; re-open from the accepted estimate revision.`,
      };
    }
    if (saved.markupMicroPercent !== microPercent) {
      return {
        ok: false,
        reason: 'reconciliation_mismatch',
        message: `Allowance "${row.name}" line "${saved.lineId}" frozen markup (${formatMarkupMicroPercent(saved.markupMicroPercent)}) does not match ${formatMarkupMicroPercent(microPercent)}.`,
      };
    }
    draftLines.push({
      lineId: saved.lineId,
      categoryId: 'allowance',
      itemId: row.itemId,
      name: saved.lineId,
      unit: '',
      note: '',
      quantityThousandths: saved.quantityThousandths,
      unitCostCents: saved.unitCostCents,
      markupBps: null,
      markupMicroPercent: microPercent,
      manualCostCents: saved.link === 'overridden' ? saved.directCostCents : null,
      link: saved.link,
      taxable: saved.taxable,
    });
  }

  if (row.grouped) {
    for (let i = 0; i < draftLines.length; i += 1) {
      const saved = row.lines[i]!;
      const projected = projectLine(draftLines[i]!, 0, null);
      if (projected.chargeStatus !== 'ready' || projected.usedCostCents !== saved.directCostCents) {
        return {
          ok: false,
          reason: 'reconciliation_mismatch',
          message: `Allowance "${row.name}" grouped line "${saved.lineId}" direct cost does not reconcile to its saved estimate row.`,
        };
      }
    }
    const syntheticDraft: StructuredEstimate = {
      jobId: '',
      templateId: '',
      templateName: '',
      taxApplied: false,
      defaultMarkupBps: 0,
      taxRateBps: null,
      categories: [],
      items: [],
      lines: draftLines,
    };
    const grouped = groupedEstimateAmounts(syntheticDraft, draftLines);
    if (grouped.costCents !== row.directCostCents || grouped.afterMarkupCents !== row.pretaxCents) {
      return {
        ok: false,
        reason: 'reconciliation_mismatch',
        message: `Allowance "${row.name}" grouped estimate pricing with markup ${formatMarkupMicroPercent(microPercent)} reconciles to ${grouped.afterMarkupCents === null ? 'unknown' : formatMoney(grouped.afterMarkupCents)}, not included pretax allowance (${formatMoney(row.pretaxCents)}).`,
      };
    }
    return { ok: true };
  }

  let sumCost = 0n;
  let sumPretax = 0n;
  for (let i = 0; i < draftLines.length; i += 1) {
    const saved = row.lines[i]!;
    if (saved.pretaxCents === null || !isWholeNonNegative(saved.pretaxCents)) {
      return {
        ok: false,
        reason: 'missing_provenance',
        message: `Allowance "${row.name}" line "${saved.lineId}" is missing its saved pretax row total; re-open from the accepted estimate revision.`,
      };
    }
    const projected = projectLine(draftLines[i]!, 0, null);
    if (
      projected.chargeStatus !== 'ready'
      || projected.usedCostCents === null
      || projected.usedCostCents !== saved.directCostCents
      || projected.chargeBeforeTaxCents === null
    ) {
      return {
        ok: false,
        reason: 'reconciliation_mismatch',
        message: `Allowance "${row.name}" line "${saved.lineId}" direct cost does not reconcile to its saved estimate row.`,
      };
    }
    if (projected.chargeBeforeTaxCents !== saved.pretaxCents) {
      return {
        ok: false,
        reason: 'reconciliation_mismatch',
        message: `Allowance "${row.name}" line "${saved.lineId}" direct cost (${formatMoney(saved.directCostCents)}) with markup ${formatMarkupMicroPercent(microPercent)} reconciles to ${formatMoney(projected.chargeBeforeTaxCents)}, not saved line pretax (${formatMoney(saved.pretaxCents)}).`,
      };
    }
    sumCost += BigInt(projected.usedCostCents);
    sumPretax += BigInt(projected.chargeBeforeTaxCents);
  }
  if (sumCost !== BigInt(row.directCostCents) || sumPretax !== BigInt(row.pretaxCents)) {
    return {
      ok: false,
      reason: 'reconciliation_mismatch',
      message: `Allowance "${row.name}" saved line totals with markup ${formatMarkupMicroPercent(microPercent)} reconcile to ${formatMoney(Number(sumPretax))}, not included pretax allowance (${formatMoney(row.pretaxCents)}).`,
    };
  }
  return { ok: true };
}

/**
 * Parse an operator-entered agreed markup basis for an allowance row and verify that direct-cost budget
 * plus markup and Estimate line pricing/rounding reconcile exactly to the source-verified saved row totals
 * and included pretax allowance. Refuses missing/empty input (never assumes zero), tax-inclusive rates,
 * substitute rates or dollar fees when a single frozen percentage rate is known, missing provenance,
 * and any 1-cent rounding mismatch.
 */
export function parseAndVerifyAllowanceMarkupBasis(raw: string, row: AllowanceRowModel): AllowanceMarkupVerification {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      reason: 'missing',
      message: `Allowance "${row.name}" requires an agreed markup basis (absence is never assumed to be 0%).`,
    };
  }
  if (/(?:^|[\s(])-\s*[\d$]/.test(trimmed)) {
    return {
      ok: false,
      reason: 'invalid_markup',
      message: `Allowance "${row.name}" markup basis ("${trimmed}") cannot be negative.`,
    };
  }
  const pctMatches = [...trimmed.matchAll(/(?<![\d.$])(\d+(?:\.\d+)?)\s*%/g)];
  const dollarMatches = [...trimmed.matchAll(/\$\s*(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d+))?(?!\d)/g)];
  if ((pctMatches.length > 0 && dollarMatches.length > 0) || pctMatches.length > 1 || dollarMatches.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous_format',
      message: `Allowance "${row.name}" markup basis ("${trimmed}") must specify a single unambiguous markup percentage or fixed dollar markup.`,
    };
  }
  const knownSingleRate = row.inferredMarkupMicroPercent
    ?? (row.markupMicroPercents.length === 1 ? row.markupMicroPercents[0]! : null);
  if (pctMatches.length === 1) {
    const numText = pctMatches[0]![1]!;
    const [wholePart, fracPart = ''] = numText.split('.');
    if (fracPart.length > 6) {
      return {
        ok: false,
        reason: 'precision_exceeded',
        message: `Allowance "${row.name}" markup percentage (${numText}%) exceeds supported 6-decimal precision.`,
      };
    }
    const microBig = BigInt(wholePart!) * 1_000_000n + BigInt(fracPart.padEnd(6, '0'));
    if (microBig > 1_000_000_000n) {
      return {
        ok: false,
        reason: 'out_of_range',
        message: `Allowance "${row.name}" markup percentage (${numText}%) is out of range.`,
      };
    }
    const microPercent = Number(microBig);
    if (knownSingleRate !== null) {
      if (microPercent !== knownSingleRate) {
        return {
          ok: false,
          reason: 'unapproved_markup',
          message: `Allowance "${row.name}" markup (${formatMarkupMicroPercent(microPercent)}) does not match the unambiguous accepted markup (${formatMarkupMicroPercent(knownSingleRate)}).`,
        };
      }
      const lineCheck = reconcileSingleRateAllowanceLines(row, microPercent);
      if (!lineCheck.ok) {
        return lineCheck;
      }
      if (row.inferredMarkupMicroPercent === null) {
        return {
          ok: false,
          reason: 'reconciliation_mismatch',
          message: `Allowance "${row.name}" accepted markup (${formatMarkupMicroPercent(knownSingleRate)}) did not pass reconciliation against saved estimate provenance.`,
        };
      }
      return { ok: true, kind: 'percent', microPercent };
    }
    const computedPretax = chargeBeforeTaxCentsAtMicroPercent(row.directCostCents, microPercent);
    if (computedPretax !== row.pretaxCents) {
      const taxHint = computedPretax === row.budgetCents && row.taxCents > 0
        ? ' (entered rate reconciles to tax-inclusive budget rather than pretax)'
        : '';
      return {
        ok: false,
        reason: 'reconciliation_mismatch',
        message: `Allowance "${row.name}" direct-cost budget (${formatMoney(row.directCostCents)}) with markup ${formatMarkupMicroPercent(microPercent)} reconciles to ${formatMoney(computedPretax)}, not included pretax allowance (${formatMoney(row.pretaxCents)})${taxHint}.`,
      };
    }
    return { ok: true, kind: 'percent', microPercent };
  }
  if (dollarMatches.length === 1) {
    if (knownSingleRate !== null) {
      return {
        ok: false,
        reason: 'unapproved_markup',
        message: `Allowance "${row.name}" has an unambiguous accepted percentage markup (${formatMarkupMicroPercent(knownSingleRate)}); confirm that percentage rather than substituting a dollar markup.`,
      };
    }
    const wholeDigits = dollarMatches[0]![1]!.replace(/,/g, '');
    const centsDigits = dollarMatches[0]![2];
    if (centsDigits !== undefined && centsDigits.length !== 2) {
      return {
        ok: false,
        reason: 'invalid_markup',
        message: `Allowance "${row.name}" fixed dollar markup ("${trimmed}") must specify whole dollars or exact cents.`,
      };
    }
    const feeBig = BigInt(wholeDigits) * 100n + BigInt(centsDigits ?? '0');
    if (feeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      return {
        ok: false,
        reason: 'out_of_range',
        message: `Allowance "${row.name}" fixed dollar markup is out of range.`,
      };
    }
    const feeCents = Number(feeBig);
    if (BigInt(row.directCostCents) + BigInt(feeCents) !== BigInt(row.pretaxCents)) {
      return {
        ok: false,
        reason: 'reconciliation_mismatch',
        message: `Allowance "${row.name}" direct-cost budget (${formatMoney(row.directCostCents)}) plus fixed markup (${formatMoney(feeCents)}) reconciles to ${formatMoney(row.directCostCents + feeCents)}, not included pretax allowance (${formatMoney(row.pretaxCents)}).`,
      };
    }
    return { ok: true, kind: 'fixed_fee', feeCents };
  }
  return {
    ok: false,
    reason: 'unverifiable_markup',
    message: `Allowance "${row.name}" markup basis ("${trimmed}") must state a verifiable markup rate (for example, 15%) that reconciles direct-cost budget (${formatMoney(row.directCostCents)}) to included pretax allowance (${formatMoney(row.pretaxCents)}).`,
  };
}

/** Deterministic SHA-256 digest of a validated template pin's canonical JSON. */
export function originalTemplatePinDigest(pin: OriginalContractTemplatePin): string {
  return sha256Hex(canonicalJson(pin));
}

/** Deterministic server-owned binding digest covering approval revision, pin, filled DOCX, resolved inputs, and notice/attachment options. */
export function originalTemplateBindingDigest(binding: OriginalTemplateBindingIdentity): string {
  return sha256Hex(canonicalJson(binding));
}

/** Validate a runtime-supplied pin's structure, bindings, and field addresses before touching any DOCX bytes. */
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
  const keyClasses = new Map<string, TemplateFieldClass>();
  const repeatTables = new Map<TemplateRepeatGroup, number>();
  const repeatRows = new Map<string, number>();

  const fields: TemplatePinField[] = value.fields.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new OriginalTemplateError('template_pin_invalid', `Field entry ${index} must be an object.`);
    }
    const {
      loc, paragraphInCell, token, dollarPrefixed, key, cls,
      source, note, label, suggestedLiteral, mustMatchBusinessName,
      allowBlankKeyword, blankBehavior, repeatGroup, repeatIndex, repeatKeyTemplate,
    } = entry;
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
    if (source !== undefined && (typeof source !== 'string' || !validBindings.has(source as TemplateValueBinding))) {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" has unsupported source binding "${String(source)}".`);
    }
    if ((cls === 'app_value' || cls === 'calculated') && source === undefined) {
      throw new OriginalTemplateError(
        'template_pin_invalid',
        `Field "${loc}" (${cls}) must specify a source binding so it cannot remain unresolved.`,
        { loc, key, cls },
      );
    }
    if (cls === 'explicit_input' && source !== undefined && sourceBoundBindings.has(source as TemplateValueBinding)) {
      throw new OriginalTemplateError(
        'template_pin_invalid',
        `Source-bound binding "${source}" at "${loc}" cannot be configured as explicit_input.`,
        { loc, key, source },
      );
    }
    const existingClass = keyClasses.get(key);
    if (existingClass !== undefined && existingClass !== cls) {
      throw new OriginalTemplateError(
        'template_pin_invalid',
        `Field key "${key}" cannot mix classes "${existingClass}" and "${cls}".`,
        { loc, key, existingClass, cls },
      );
    }
    keyClasses.set(key, cls as TemplateFieldClass);
    if (note !== undefined && (typeof note !== 'string' || note.length > 400)) {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" note must be a string up to 400 characters.`);
    }
    if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.length > 120)) {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" label must be non-empty text up to 120 characters.`);
    }
    if (suggestedLiteral !== undefined && (typeof suggestedLiteral !== 'string' || suggestedLiteral.length > 400)) {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" suggestedLiteral must be a string up to 400 characters.`);
    }
    if (mustMatchBusinessName !== undefined && typeof mustMatchBusinessName !== 'boolean') {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" mustMatchBusinessName must be boolean.`);
    }
    if (allowBlankKeyword !== undefined && typeof allowBlankKeyword !== 'boolean') {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" allowBlankKeyword must be boolean.`);
    }
    if (blankBehavior !== undefined && (typeof blankBehavior !== 'string' || !validBlankBehaviors.has(blankBehavior as TemplateBlankBehavior))) {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" has unsupported blankBehavior "${String(blankBehavior)}".`);
    }
    if ((repeatGroup !== undefined) !== (repeatIndex !== undefined)) {
      throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" must specify both repeatGroup and repeatIndex together.`);
    }
    if (repeatKeyTemplate !== undefined) {
      if (repeatGroup === undefined) {
        throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" repeatKeyTemplate is only valid on repeating fields.`);
      }
      if (typeof repeatKeyTemplate !== 'string' || !repeatKeyTemplate.includes('{n}') || repeatKeyTemplate.length > 120) {
        throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" repeatKeyTemplate must be a string containing "{n}".`);
      }
    }
    if (repeatGroup !== undefined) {
      if (typeof repeatGroup !== 'string' || !validRepeatGroups.has(repeatGroup as TemplateRepeatGroup)) {
        throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" has unsupported repeatGroup "${String(repeatGroup)}".`);
      }
      if (!isWholeNonNegative(repeatIndex) || repeatIndex < 1) {
        throw new OriginalTemplateError('template_pin_invalid', `Field "${loc}" repeatIndex must be a positive integer.`);
      }
      const tMatch = tableLocPattern.exec(loc);
      if (!tMatch) {
        throw new OriginalTemplateError('template_pin_invalid', `Repeating field "${loc}" must be inside a table cell.`);
      }
      const tableNum = Number(tMatch[1]);
      const rowNum = Number(tMatch[2]);
      const group = repeatGroup as TemplateRepeatGroup;
      const existingTable = repeatTables.get(group);
      if (existingTable !== undefined && existingTable !== tableNum) {
        throw new OriginalTemplateError('template_pin_invalid', `Repeating group "${group}" spans multiple tables (T${existingTable} and T${tableNum}).`);
      }
      repeatTables.set(group, tableNum);
      const rowKey = `${group}:${repeatIndex}`;
      const existingRow = repeatRows.get(rowKey);
      if (existingRow !== undefined && existingRow !== rowNum) {
        throw new OriginalTemplateError('template_pin_invalid', `Repeating group "${group}" row ${repeatIndex} spans multiple table rows.`);
      }
      repeatRows.set(rowKey, rowNum);
    }

    return {
      loc,
      paragraphInCell,
      token,
      dollarPrefixed,
      key,
      cls: cls as TemplateFieldClass,
      ...(source !== undefined ? { source: source as TemplateValueBinding } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(label !== undefined ? { label: label.trim() } : {}),
      ...(suggestedLiteral !== undefined ? { suggestedLiteral } : {}),
      ...(mustMatchBusinessName ? { mustMatchBusinessName: true } : {}),
      ...(allowBlankKeyword ? { allowBlankKeyword: true } : {}),
      ...(blankBehavior !== undefined ? { blankBehavior: blankBehavior as TemplateBlankBehavior } : {}),
      ...(repeatGroup !== undefined ? { repeatGroup: repeatGroup as TemplateRepeatGroup, repeatIndex: repeatIndex as number } : {}),
      ...(repeatKeyTemplate !== undefined ? { repeatKeyTemplate } : {}),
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

  let allowanceBasisKeyTemplate: string | undefined;
  if (value.allowanceBasisKeyTemplate !== undefined) {
    if (
      typeof value.allowanceBasisKeyTemplate !== 'string'
      || !value.allowanceBasisKeyTemplate.includes('{n}')
      || value.allowanceBasisKeyTemplate.length > 120
    ) {
      throw new OriginalTemplateError('template_pin_invalid', 'allowanceBasisKeyTemplate must be a string containing "{n}".');
    }
    allowanceBasisKeyTemplate = value.allowanceBasisKeyTemplate;
  }

  let explicitAmbiguities: string[] | undefined;
  if (value.explicitAmbiguities !== undefined) {
    if (!Array.isArray(value.explicitAmbiguities) || !value.explicitAmbiguities.every((item) => typeof item === 'string' && item.length <= 400)) {
      throw new OriginalTemplateError('template_pin_invalid', 'explicitAmbiguities must be an array of strings up to 400 characters.');
    }
    explicitAmbiguities = [...value.explicitAmbiguities];
  }

  // Verify repeating sample rows are contiguous (1..K), match slot structure across sample rows,
  // have globally distinct non-signing keys across all slots/rows/groups and non-repeating fields,
  // and never derive colliding overflow keys for cloned rows.
  const nonRepeatingKeys = new Map<string, string>();
  for (const field of fields) {
    if (field.repeatGroup !== undefined || field.cls === 'blank_until_signing') continue;
    if (!nonRepeatingKeys.has(field.key)) nonRepeatingKeys.set(field.key, field.loc);
  }
  const seenSampleKeys = new Map<string, { group: TemplateRepeatGroup; repeatIndex: number; slot: number; loc: string }>();
  const derivedSlotPatterns: {
    group: TemplateRepeatGroup;
    sampleCount: number;
    slot: number;
    loc: string;
    pattern: RepeatingKeyPattern;
  }[] = [];

  for (const group of validRepeatGroups) {
    const byIndex = new Map<number, TemplatePinField[]>();
    for (const field of fields) {
      if (field.repeatGroup !== group || field.repeatIndex === undefined) continue;
      const list = byIndex.get(field.repeatIndex) ?? [];
      list.push(field);
      byIndex.set(field.repeatIndex, list);
    }
    if (byIndex.size === 0) continue;
    const indices = [...byIndex.keys()].sort((a, b) => a - b);
    for (let i = 0; i < indices.length; i += 1) {
      if (indices[i] !== i + 1) {
        throw new OriginalTemplateError(
          'template_pin_invalid',
          `Repeating group "${group}" must number sample rows contiguously starting at 1.`,
        );
      }
    }
    const sortedByIndex = new Map<number, readonly TemplatePinField[]>();
    for (const idx of indices) {
      sortedByIndex.set(idx, sortRepeatingFields(byIndex.get(idx)!));
    }
    const firstSorted = sortedByIndex.get(1)!;
    for (const idx of indices) {
      const rowSorted = sortedByIndex.get(idx)!;
      if (rowSorted.length !== firstSorted.length) {
        throw new OriginalTemplateError(
          'template_pin_invalid',
          `Repeating group "${group}" row ${idx} has ${rowSorted.length} fields, expected ${firstSorted.length} matching row 1.`,
        );
      }
      for (let slot = 0; slot < firstSorted.length; slot += 1) {
        const ref = firstSorted[slot]!;
        const cur = rowSorted[slot]!;
        if (cur.cls !== ref.cls || cur.source !== ref.source) {
          throw new OriginalTemplateError(
            'template_pin_invalid',
            `Repeating group "${group}" row ${idx} slot ${slot + 1} (${cur.cls}/${cur.source ?? 'none'}) does not match row 1 (${ref.cls}/${ref.source ?? 'none'}).`,
            { group, repeatIndex: idx, slot, loc: cur.loc },
          );
        }
        if (cur.cls !== 'blank_until_signing') {
          const nonRepLoc = nonRepeatingKeys.get(cur.key);
          if (nonRepLoc !== undefined) {
            throw new OriginalTemplateError(
              'template_pin_invalid',
              `Repeating group "${group}" row ${idx} reuses non-repeating field key "${cur.key}" (${nonRepLoc}); each repeating field needs a distinct key.`,
              { group, repeatIndex: idx, slot, key: cur.key, loc: cur.loc, collidesWithLoc: nonRepLoc },
            );
          }
          const prev = seenSampleKeys.get(cur.key);
          if (prev !== undefined) {
            throw new OriginalTemplateError(
              'template_pin_invalid',
              `Repeating group "${group}" row ${idx} reuses key "${cur.key}" already assigned to ${prev.group} row ${prev.repeatIndex} slot ${prev.slot + 1} (${prev.loc}); each repeating field needs a distinct key.`,
              {
                group,
                repeatIndex: idx,
                slot,
                key: cur.key,
                loc: cur.loc,
                collidesWithGroup: prev.group,
                collidesWithRowNumber: prev.repeatIndex,
                collidesWithSlot: prev.slot,
                collidesWithLoc: prev.loc,
              },
            );
          }
          seenSampleKeys.set(cur.key, { group, repeatIndex: idx, slot, loc: cur.loc });
        }
      }
    }

    const pinHint = { ...(allowanceBasisKeyTemplate ? { allowanceBasisKeyTemplate } : {}) };
    for (let slot = 0; slot < firstSorted.length; slot += 1) {
      const ref = firstSorted[slot]!;
      if (ref.cls === 'blank_until_signing') continue;
      derivedSlotPatterns.push({
        group,
        sampleCount: indices.length,
        slot,
        loc: ref.loc,
        pattern: repeatingFieldKeyPattern(pinHint, sortedByIndex, group, slot),
      });
    }
  }

  for (const entry of derivedSlotPatterns) {
    for (const [nonRepKey, nonRepLoc] of nonRepeatingKeys) {
      const collisionRow = findPatternMatchAbove(entry.pattern, entry.sampleCount, nonRepKey);
      if (collisionRow !== null) {
        throw new OriginalTemplateError(
          'template_pin_invalid',
          `Repeating group "${entry.group}" slot ${entry.slot + 1} (${entry.loc}) derives key "${nonRepKey}" on overflow row ${collisionRow}, colliding with non-repeating field at ${nonRepLoc}. Specify a distinct repeatKeyTemplate.`,
          { group: entry.group, rowNumber: collisionRow, slot: entry.slot, key: nonRepKey, loc: entry.loc, collidesWithLoc: nonRepLoc },
        );
      }
    }
    for (const [sampleKey, sampleMeta] of seenSampleKeys) {
      const collisionRow = findPatternMatchAbove(entry.pattern, entry.sampleCount, sampleKey);
      if (collisionRow !== null) {
        throw new OriginalTemplateError(
          'template_pin_invalid',
          `Repeating group "${entry.group}" slot ${entry.slot + 1} (${entry.loc}) derives key "${sampleKey}" on overflow row ${collisionRow}, colliding with ${sampleMeta.group} sample row ${sampleMeta.repeatIndex} slot ${sampleMeta.slot + 1} (${sampleMeta.loc}). Specify a distinct repeatKeyTemplate.`,
          {
            group: entry.group,
            rowNumber: collisionRow,
            slot: entry.slot,
            key: sampleKey,
            loc: entry.loc,
            collidesWithGroup: sampleMeta.group,
            collidesWithRowNumber: sampleMeta.repeatIndex,
            collidesWithSlot: sampleMeta.slot,
            collidesWithLoc: sampleMeta.loc,
          },
        );
      }
    }
  }

  for (let i = 0; i < derivedSlotPatterns.length; i += 1) {
    const a = derivedSlotPatterns[i]!;
    for (let j = i + 1; j < derivedSlotPatterns.length; j += 1) {
      const b = derivedSlotPatterns[j]!;
      const probeRow = Math.max(a.sampleCount, b.sampleCount) + 1;
      const keyA = applyRepeatingKeyPattern(a.pattern, probeRow);
      const keyB = applyRepeatingKeyPattern(b.pattern, probeRow);
      if (keyA === keyB) {
        throw new OriginalTemplateError(
          'template_pin_invalid',
          `Repeating group "${a.group}" slot ${a.slot + 1} (${a.loc}) and "${b.group}" slot ${b.slot + 1} (${b.loc}) both derive duplicate overflow key "${keyA}" on row ${probeRow}. Specify distinct repeatKeyTemplate values.`,
          {
            group: a.group,
            rowNumber: probeRow,
            slot: a.slot,
            key: keyA,
            loc: a.loc,
            collidesWithGroup: b.group,
            collidesWithRowNumber: probeRow,
            collidesWithSlot: b.slot,
            collidesWithLoc: b.loc,
          },
        );
      }
      const nextA = applyRepeatingKeyPattern(a.pattern, a.sampleCount + 1);
      const matchB = findPatternMatchAbove(b.pattern, b.sampleCount, nextA);
      if (matchB !== null) {
        throw new OriginalTemplateError(
          'template_pin_invalid',
          `Repeating group "${a.group}" slot ${a.slot + 1} (${a.loc}) row ${a.sampleCount + 1} derives key "${nextA}", colliding with "${b.group}" slot ${b.slot + 1} (${b.loc}) row ${matchB}. Specify distinct repeatKeyTemplate values.`,
          {
            group: a.group,
            rowNumber: a.sampleCount + 1,
            slot: a.slot,
            key: nextA,
            loc: a.loc,
            collidesWithGroup: b.group,
            collidesWithRowNumber: matchB,
            collidesWithSlot: b.slot,
            collidesWithLoc: b.loc,
          },
        );
      }
      const nextB = applyRepeatingKeyPattern(b.pattern, b.sampleCount + 1);
      const matchA = findPatternMatchAbove(a.pattern, a.sampleCount, nextB);
      if (matchA !== null) {
        throw new OriginalTemplateError(
          'template_pin_invalid',
          `Repeating group "${b.group}" slot ${b.slot + 1} (${b.loc}) row ${b.sampleCount + 1} derives key "${nextB}", colliding with "${a.group}" slot ${a.slot + 1} (${a.loc}) row ${matchA}. Specify distinct repeatKeyTemplate values.`,
          {
            group: b.group,
            rowNumber: b.sampleCount + 1,
            slot: b.slot,
            key: nextB,
            loc: b.loc,
            collidesWithGroup: a.group,
            collidesWithRowNumber: matchA,
            collidesWithSlot: a.slot,
            collidesWithLoc: a.loc,
          },
        );
      }
    }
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
    ...(allowanceBasisKeyTemplate ? { allowanceBasisKeyTemplate } : {}),
    ...(explicitAmbiguities ? { explicitAmbiguities } : {}),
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
 * incomplete items, or any 1-cent mismatch between pricing totals, Schedule of Values, allowances, and proposal.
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
      `Saved estimate revision ${accepted.estimateRevision} is required to derive pretax Schedule of Values and allowance amounts. Restore the saved estimate revision or re-accept the estimate.`,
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
        taxableGrossCents: null as number | null,
        markupRatesBps: [] as number[],
        markupMicroPercents: [] as number[],
        mixedMarkup: false,
      };
    }
    const microRates = new Set<number>();
    for (const child of children) {
      microRates.add(lineMarkupMicroPercent(child, draft.defaultMarkupBps));
    }
    const markupMicroPercents = [...microRates].sort((a, b) => a - b);
    const markupRatesBps = markupMicroPercents
      .filter((rate) => rate % 10_000 === 0)
      .map((rate) => rate / 10_000);
    const mixedMarkup = markupMicroPercents.length !== 1;
    if (item.grouped) {
      for (const child of children) {
        const projected = projectLine(child, draft.defaultMarkupBps, draft.taxRateBps);
        if (projected.chargeStatus !== 'ready' || projected.usedCostCents === null) {
          return {
            hasLines: true,
            incomplete: true,
            directCostCents: 0,
            pretaxCents: 0,
            taxCents: 0,
            totalCents: 0,
            taxableGrossCents: null as number | null,
            markupRatesBps,
            markupMicroPercents,
            mixedMarkup,
          };
        }
      }
      const grouped = groupedEstimateAmounts(draft, children);
      if (
        grouped.costCents === null
        || grouped.afterMarkupCents === null
        || grouped.taxCents === null
        || grouped.totalCents === null
        || grouped.taxableGrossCents === null
      ) {
        return {
          hasLines: true,
          incomplete: true,
          directCostCents: 0,
          pretaxCents: 0,
          taxCents: 0,
          totalCents: 0,
          taxableGrossCents: null as number | null,
          markupRatesBps,
          markupMicroPercents,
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
        taxableGrossCents: grouped.taxableGrossCents,
        markupRatesBps,
        markupMicroPercents,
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
          taxableGrossCents: null as number | null,
          markupRatesBps,
          markupMicroPercents,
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
      taxableGrossCents: null as number | null,
      markupRatesBps,
      markupMicroPercents,
      mixedMarkup,
    };
  }

  // Schedule of values grouped by categoryId from the accepted revision.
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
      `Schedule of Values pretax sum (${formatMoney(Number(sovPretaxSum))}) does not match contract pretax (${formatMoney(afterMarkupCents)}).`,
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

  // Allowances derived from the exact accepted revision and verified against exact saved packet row totals:
  // pretax + tax === packet.allowances[].budgetCents and every line/group row matches packet.lines.
  const packetLinesById = new Map<string, PacketLine>();
  for (const packetLine of packet.lines) {
    if (packetLinesById.has(packetLine.id)) {
      throw new OriginalTemplateError(
        'reconciliation_mismatch',
        `Accepted estimate packet contains duplicate frozen row "${packetLine.id}".`,
        { lineId: packetLine.id },
      );
    }
    packetLinesById.set(packetLine.id, packetLine);
  }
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
    const children = linesByItem.get(item.itemId) ?? [];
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

    const savedLines: AllowanceLineModel[] = [];
    if (item.grouped) {
      const groupRowId = groupedEstimateRowId(item.itemId);
      const packetLine = packetLinesById.get(groupRowId);
      if (!packetLine || !packetLine.group || packetLine.group.itemId !== item.itemId) {
        throw new OriginalTemplateError(
          'allowance_reconciliation_mismatch',
          `Allowance "${item.name}" is missing its frozen grouped row in the accepted estimate packet. Re-accept the estimate revision to restore complete allowance provenance.`,
          { itemId: item.itemId, expectedRowId: groupRowId },
        );
      }
      const packetChildren = packetLine.group.children;
      if (
        packetChildren.length !== children.length
        || packetChildren.some((pc, idx) => pc.lineId !== children[idx]!.lineId || pc.taxable !== children[idx]!.taxable)
      ) {
        throw new OriginalTemplateError(
          'allowance_reconciliation_mismatch',
          `Allowance "${item.name}" grouped child lines do not match the frozen accepted estimate packet. Re-accept the estimate revision or verify the saved packet.`,
          { itemId: item.itemId, expectedRowId: groupRowId },
        );
      }
      if (
        packetLine.costCents !== priced.directCostCents
        || packetLine.chargeCents !== priced.pretaxCents
        || packetLine.taxCents !== priced.taxCents
        || packetLine.totalCents !== priced.totalCents
        || packetLine.group.taxableGrossCents !== priced.taxableGrossCents
      ) {
        throw new OriginalTemplateError(
          'allowance_reconciliation_mismatch',
          `Allowance "${item.name}" saved grouped estimate amounts do not match its frozen accepted packet row. Re-accept the estimate revision or verify the saved packet.`,
          {
            itemId: item.itemId,
            expectedRowId: groupRowId,
            packetChargeCents: packetLine.chargeCents,
            revisionPretaxCents: priced.pretaxCents,
          },
        );
      }
      for (const child of children) {
        const projected = projectLine(child, draft.defaultMarkupBps, draft.taxRateBps);
        savedLines.push({
          lineId: child.lineId,
          directCostCents: projected.usedCostCents!,
          markupMicroPercent: lineMarkupMicroPercent(child, draft.defaultMarkupBps),
          pretaxCents: null,
          taxCents: null,
          totalCents: null,
          link: child.link,
          quantityThousandths: child.quantityThousandths,
          unitCostCents: child.unitCostCents,
          taxable: child.taxable,
        });
      }
    } else {
      let packetCostSum = 0n;
      let packetPretaxSum = 0n;
      let packetTaxSum = 0n;
      let packetTotalSum = 0n;
      for (const child of children) {
        const projected = projectLine(child, draft.defaultMarkupBps, draft.taxRateBps);
        const packetLine = packetLinesById.get(child.lineId);
        if (!packetLine || packetLine.group) {
          throw new OriginalTemplateError(
            'allowance_reconciliation_mismatch',
            `Allowance "${item.name}" line "${child.lineId}" is missing its frozen row in the accepted estimate packet. Re-accept the estimate revision to restore complete allowance provenance.`,
            { itemId: item.itemId, lineId: child.lineId },
          );
        }
        if (
          packetLine.costCents !== projected.usedCostCents
          || packetLine.chargeCents !== projected.chargeBeforeTaxCents
          || packetLine.taxCents !== projected.taxCents
          || packetLine.totalCents !== projected.totalCents
        ) {
          throw new OriginalTemplateError(
            'allowance_reconciliation_mismatch',
            `Allowance "${item.name}" line "${child.lineId}" saved revision pricing does not match its frozen accepted packet row. Re-accept the estimate revision or verify the saved packet.`,
            {
              itemId: item.itemId,
              lineId: child.lineId,
              packetChargeCents: packetLine.chargeCents,
              revisionPretaxCents: projected.chargeBeforeTaxCents,
            },
          );
        }
        packetCostSum += BigInt(packetLine.costCents);
        packetPretaxSum += BigInt(packetLine.chargeCents);
        packetTaxSum += BigInt(packetLine.taxCents);
        packetTotalSum += BigInt(packetLine.totalCents);
        savedLines.push({
          lineId: child.lineId,
          directCostCents: packetLine.costCents,
          markupMicroPercent: lineMarkupMicroPercent(child, draft.defaultMarkupBps),
          pretaxCents: packetLine.chargeCents,
          taxCents: packetLine.taxCents,
          totalCents: packetLine.totalCents,
          link: child.link,
          quantityThousandths: child.quantityThousandths,
          unitCostCents: child.unitCostCents,
          taxable: child.taxable,
        });
      }
      if (
        packetCostSum !== BigInt(priced.directCostCents)
        || packetPretaxSum !== BigInt(priced.pretaxCents)
        || packetTaxSum !== BigInt(priced.taxCents)
        || packetTotalSum !== BigInt(priced.totalCents)
      ) {
        throw new OriginalTemplateError(
          'allowance_reconciliation_mismatch',
          `Allowance "${item.name}" saved packet line totals do not reconcile to the accepted estimate revision totals.`,
          { itemId: item.itemId },
        );
      }
    }

    const budgetLineRecord = item.allowanceBudget
      ? draft.lines.find((line) => line.lineId === item.allowanceBudget!.lineId)
      : undefined;
    let inferredMarkupMicroPercent: number | null = null;
    let markupReconciliationStatus: AllowanceMarkupStatus = 'missing_markup';
    if (priced.markupMicroPercents.length === 1) {
      const singleRate = priced.markupMicroPercents[0]!;
      const lineCheck = reconcileSingleRateAllowanceLines(
        {
          itemId: item.itemId,
          name: item.name,
          grouped: Boolean(item.grouped),
          directCostCents: priced.directCostCents,
          pretaxCents: priced.pretaxCents,
          lines: savedLines,
        },
        singleRate,
      );
      if (lineCheck.ok) {
        inferredMarkupMicroPercent = singleRate;
        markupReconciliationStatus = 'unambiguous';
      } else {
        markupReconciliationStatus = 'rounding_mismatch';
      }
    } else if (priced.markupMicroPercents.length > 1) {
      markupReconciliationStatus = 'mixed_line_markups';
    }
    allowances.push({
      itemId: item.itemId,
      code: item.code,
      name: item.name,
      specification: item.specification ?? null,
      grouped: Boolean(item.grouped),
      pricingBasis: item.grouped ? 'grouped' : 'per_line',
      directCostCents: priced.directCostCents,
      markupRatesBps: priced.markupRatesBps,
      markupMicroPercents: priced.markupMicroPercents,
      mixedMarkup: priced.mixedMarkup,
      inferredMarkupMicroPercent,
      markupReconciliationStatus,
      lines: savedLines,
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

function allowanceLabel(row: AllowanceRowModel): string {
  return [row.code.trim(), row.name.trim()].filter(Boolean).join(' ');
}

function allowanceBasisSuggestion(row: AllowanceRowModel): string {
  const head = allowanceLabel(row);
  const parts = [head];
  if (row.specification?.trim()) parts.push(row.specification.trim());
  parts.push(`Direct cost: ${formatMoney(row.directCostCents)}`);
  if (row.inferredMarkupMicroPercent !== null) {
    const aggregatePretax = safeAggregatePretaxCents(row.directCostCents, row.inferredMarkupMicroPercent);
    const roundingNote = aggregatePretax !== null && aggregatePretax !== row.pretaxCents
      ? ` (${row.grouped ? 'grouped estimate rounding' : 'per-line estimate rounding'})`
      : '';
    parts.push(`Markup: ${formatMarkupMicroPercent(row.inferredMarkupMicroPercent)}${roundingNote}`);
  } else if (row.markupReconciliationStatus === 'mixed_line_markups') {
    parts.push('Markup: mixed line rates (agreed basis required)');
  } else if (row.markupReconciliationStatus === 'rounding_mismatch') {
    parts.push('Markup: rounding mismatch (agreed basis required)');
  }
  parts.push(`Included pretax: ${formatMoney(row.pretaxCents)}`);
  return parts.join(' | ');
}

function resolveAllowanceBindingForRow(
  row: AllowanceRowModel,
  field: TemplatePinField,
  isSuggestion: boolean,
): string | null {
  switch (field.source) {
    case 'allowance.row.pretax':
      return formatMoneyValue(row.pretaxCents, field.dollarPrefixed);
    case 'allowance.row.directCost':
      return formatMoneyValue(row.directCostCents, field.dollarPrefixed);
    case 'allowance.row.budget':
      return formatMoneyValue(row.budgetCents, field.dollarPrefixed);
    case 'allowance.row.tax':
      return formatMoneyValue(row.taxCents, field.dollarPrefixed);
    case 'allowance.row.markup':
      // Never infer a blended, tax-inclusive, or 0% markup when accepted data is ambiguous or fails rounding reconciliation.
      return row.inferredMarkupMicroPercent !== null
        ? formatMarkupMicroPercent(row.inferredMarkupMicroPercent)
        : null;
    case 'allowance.row.label':
      return allowanceLabel(row) || null;
    case 'allowance.row.name':
      return row.name.trim() || null;
    case 'allowance.row.code':
      return row.code.trim() || null;
    case 'allowance.row.specification':
      return row.specification?.trim() || null;
    case 'allowance.row.basis':
      return isSuggestion ? allowanceBasisSuggestion(row) : (row.specification?.trim() || allowanceLabel(row) || null);
    default:
      return null;
  }
}

function resolveZeroAllowanceCalculatedBinding(field: TemplatePinField): string | null {
  switch (field.source) {
    case 'allowance.row.pretax':
    case 'allowance.row.directCost':
    case 'allowance.row.budget':
    case 'allowance.row.tax':
      return formatMoneyValue(0, field.dollarPrefixed);
    case 'allowance.row.markup':
    case 'allowance.row.code':
    case 'allowance.row.specification':
      return 'N/A';
    case 'allowance.row.label':
    case 'allowance.row.name':
    case 'allowance.row.basis':
      return 'None';
    default:
      return null;
  }
}

function effectiveProofOptions(options?: OriginalTemplateProofOptions): Required<OriginalTemplateProofOptions> {
  return {
    unusedRowMode: options?.unusedRowMode ?? 'remove',
    zeroAllowanceMode: options?.zeroAllowanceMode ?? 'none_row',
    signingBlankMode: options?.signingBlankMode ?? 'ruled_blank',
  };
}

/**
 * Resolve every pinned place generically from the runtime-supplied pin into app values,
 * calculated values, operator-confirmed explicit inputs, prefill suggestions, signing blanks,
 * and explicit readiness blockers.
 */
export function resolveOriginalTemplatePlaces(input: ResolveOriginalTemplateInput): TemplateReadinessReport {
  const { pin, accepted, acceptedSnapshot, proposal, business, acceptedDate, generationDate } = input;
  const { packet } = accepted;
  const registrationCheckDate = input.registrationCheckDate ?? generationDate;
  const proofOptions = effectiveProofOptions(input.proofOptions);
  const reconciliation = reconcileOriginalTemplateMoney(accepted, acceptedSnapshot, proposal);
  const explicitInputs = input.explicitInputs ?? {};
  const issues: string[] = [];
  const explicitAmbiguities: string[] = pin.explicitAmbiguities ? [...pin.explicitAmbiguities] : [];

  // Generic business registration & signer readiness checks.
  const regNumber = business.contractorRegistrationNumber?.trim() ?? '';
  const regExpIso = business.contractorRegistrationExpirationDate?.trim() ?? '';
  const regExpFormatted = formatIsoDate(regExpIso);
  const builderSigner = [business.signerName.trim(), business.signerTitle.trim()].filter(Boolean).join(', ');

  if (!regNumber) issues.push('Contractor registration number is missing in Settings.');
  if (!regExpIso) {
    issues.push('Contractor registration expiration date is missing in Settings.');
  } else if (isIsoDate(regExpIso) && isIsoDate(registrationCheckDate) && regExpIso <= registrationCheckDate) {
    issues.push(`Contractor registration expiration date (${regExpIso}) is on or before ${registrationCheckDate}.`);
  }
  if (!builderSigner) issues.push('Business signer name and title are missing in Settings.');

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

  function resolveBindingValue(binding: TemplateValueBinding, dollarPrefixed: boolean): string | null {
    switch (binding) {
      case 'business.registrationNumber': return regNumber || null;
      case 'business.registrationExpiration': return regExpFormatted || null;
      case 'business.signerNameTitle': return builderSigner || null;
      case 'business.name': return business.name.trim() || null;
      case 'business.contact': return builderContactParts.length ? builderContactParts.join('; ') : null;
      case 'customer.name': return packet.customerName.trim() || null;
      case 'customer.contact': return ownerContactParts.length ? ownerContactParts.join('; ') : null;
      case 'project.label': return projectLabel || null;
      case 'project.siteLabel': return packet.siteLabel.trim() || null;
      case 'project.overview': return packet.overview?.trim() || null;
      case 'acceptance.revision': return String(packet.revision);
      case 'acceptance.date': return acceptedDateLong || null;
      case 'acceptance.proposalReference': return `Attached accepted proposal (Revision ${packet.revision}, dated ${acceptedDateLong})`;
      case 'acceptance.scopeReference': return `Attached accepted proposal (Revision ${packet.revision}, dated ${acceptedDateLong}; ${packet.exclusions.length} listed exclusions)`;
      case 'acceptance.plans': return packet.plans.length ? packet.plans.map((plan) => plan.name).join('; ') : null;
      case 'acceptance.ownerFurnished': return ownerFurnishedParts.length ? ownerFurnishedParts.join('; ') : null;
      case 'schedule.earliestStart': return sched.earliestStart ? `${formatIsoDate(sched.earliestStart)}${sched.hasTentative ? ' (tentative)' : ''}` : null;
      case 'schedule.latestFinish': return sched.latestFinish ? `${formatIsoDate(sched.latestFinish)}${sched.hasTentative ? ' (tentative)' : ''}` : null;
      case 'schedule.confirmedMilestones': return sched.confirmedNames.length ? sched.confirmedNames.join('; ') : null;
      case 'pricing.method': return pin.pricingMethodLabels?.fixedPrice ?? 'Fixed Price';
      case 'pricing.pretax': return formatMoneyValue(reconciliation.pretaxCents, dollarPrefixed);
      case 'pricing.tax': return formatMoneyValue(reconciliation.taxCents, dollarPrefixed);
      case 'pricing.total': return formatMoneyValue(reconciliation.totalCents, dollarPrefixed);
      case 'pricing.taxRate': return formatRate(reconciliation.taxRateBps);
      case 'sov.total': return formatMoneyValue(reconciliation.pretaxCents, dollarPrefixed);
      case 'sov.row.label':
      case 'sov.row.pretax':
      case 'allowance.row.label':
      case 'allowance.row.name':
      case 'allowance.row.code':
      case 'allowance.row.specification':
      case 'allowance.row.basis':
      case 'allowance.row.directCost':
      case 'allowance.row.markup':
      case 'allowance.row.pretax':
      case 'allowance.row.tax':
      case 'allowance.row.budget':
        return null;
    }
  }

  const fieldByKey = new Map<string, TemplatePinField[]>();
  for (const field of pin.fields) {
    const list = fieldByKey.get(field.key);
    if (list) list.push(field);
    else fieldByKey.set(field.key, [field]);
  }

  const repeatPlan = planOriginalTemplateRepeatLayout(pin, { reconciliation, proofOptions });
  const sampleSovByIndex = repeatPlan.byGroup.sov?.sampleRowsByIndex ?? new Map<number, readonly TemplatePinField[]>();
  const sampleAllowanceByIndex = repeatPlan.byGroup.allowance?.sampleRowsByIndex ?? new Map<number, readonly TemplatePinField[]>();

  const firstSovSample = sampleSovByIndex.get(1) ?? [];
  const firstAllowanceSample = sampleAllowanceByIndex.get(1) ?? [];
  const activeAllowanceRowCount = repeatPlan.byGroup.allowance?.activeRowCount ?? 0;

  // Fail closed before any locked-key check, explicit-input lookup, or value assignment if any repeating
  // sample or derived overflow key collides across slots, rows, groups, or non-repeating fields.
  assertUniqueRepeatingFieldKeys(
    pin,
    sampleSovByIndex,
    sampleAllowanceByIndex,
    reconciliation.scheduleOfValues.length,
    activeAllowanceRowCount,
  );

  const resolvedValues: Record<string, string> = {};
  const lockedSourceKeys = new Set<string>();
  const setValue = (key: string, value: string) => {
    const invalid = findInvalidXml10Char(value);
    if (invalid) {
      const label = fieldByKey.get(key)?.[0]?.label;
      const display = label ? `${label} (${key})` : key;
      throw new OriginalTemplateError(
        'template_text_unsupported',
        `${display} contains an XML 1.0-incompatible ${invalid.label} (${invalid.unicode}). Remove or replace it before generating the DOCX.`,
        { key, codePoint: invalid.codePoint, unicode: invalid.unicode, index: invalid.index },
      );
    }
    resolvedValues[key] = value;
  };

  if (typeof input.projectName === 'string') {
    const invalidProjectName = findInvalidXml10Char(input.projectName);
    if (invalidProjectName) {
      throw new OriginalTemplateError(
        'template_text_unsupported',
        `Project name contains an XML 1.0-incompatible ${invalidProjectName.label} (${invalidProjectName.unicode}). Remove or replace it before generating the DOCX.`,
        {
          field: 'projectName',
          codePoint: invalidProjectName.codePoint,
          unicode: invalidProjectName.unicode,
          index: invalidProjectName.index,
        },
      );
    }
  }

  // Collect ALL locked source keys (non-repeating, sample repeating, AND cloned overflow repeating rows)
  // so an operator can never override source-verified revision, price, or direct-cost fields on any row.
  for (const field of pin.fields) {
    if (field.cls === 'app_value' || field.cls === 'calculated') {
      lockedSourceKeys.add(field.key);
    }
  }
  for (let rowNum = 1; rowNum <= reconciliation.scheduleOfValues.length; rowNum += 1) {
    for (let slot = 0; slot < firstSovSample.length; slot += 1) {
      const ref = firstSovSample[slot]!;
      if (ref.cls === 'app_value' || ref.cls === 'calculated') {
        lockedSourceKeys.add(deriveRepeatingFieldKey(pin, sampleSovByIndex, 'sov', rowNum, slot));
      }
    }
  }
  for (let rowNum = 1; rowNum <= activeAllowanceRowCount; rowNum += 1) {
    for (let slot = 0; slot < firstAllowanceSample.length; slot += 1) {
      const ref = firstAllowanceSample[slot]!;
      if (ref.cls === 'app_value' || ref.cls === 'calculated') {
        lockedSourceKeys.add(deriveRepeatingFieldKey(pin, sampleAllowanceByIndex, 'allowance', rowNum, slot));
      }
    }
  }

  // Fail closed if caller-typed explicitInputs attempts to override any source-bound app_value or calculated key,
  // or carries characters outside XML 1.0 before any DOCX can be offered.
  for (const [key, raw] of Object.entries(explicitInputs)) {
    if (lockedSourceKeys.has(key) && typeof raw === 'string' && raw.trim().length > 0) {
      throw new OriginalTemplateError(
        'reconciliation_mismatch',
        `Typed input "${key}" cannot override a source-bound accepted revision, price, direct-cost budget, or business registration field.`,
        { key },
      );
    }
    if (typeof raw === 'string') {
      const invalid = findInvalidXml10Char(raw);
      if (invalid) {
        const label = fieldByKey.get(key)?.[0]?.label;
        const display = label ? `${label} (templateInputs.${key})` : `templateInputs.${key}`;
        throw new OriginalTemplateError(
          'template_text_unsupported',
          `${display} contains an XML 1.0-incompatible ${invalid.label} (${invalid.unicode}). Remove or replace it before generating the DOCX.`,
          {
            field: `templateInputs.${key}`,
            key,
            codePoint: invalid.codePoint,
            unicode: invalid.unicode,
            index: invalid.index,
          },
        );
      }
    }
  }

  const settingsHandledBindings = new Set<TemplateValueBinding>([
    'business.registrationNumber',
    'business.registrationExpiration',
    'business.signerNameTitle',
  ]);
  const reportedMissingRequiredKeys = new Set<string>();

  // 1. Resolve non-repeating app_value & calculated places generically via pin source bindings.
  for (const field of pin.fields) {
    if (field.repeatGroup !== undefined) continue;
    if (field.cls !== 'app_value' && field.cls !== 'calculated') continue;
    const resolved = field.source ? resolveBindingValue(field.source, field.dollarPrefixed) : null;
    if (resolved !== null && resolved.trim().length > 0) {
      setValue(field.key, resolved);
    } else if (!reportedMissingRequiredKeys.has(field.key)) {
      reportedMissingRequiredKeys.add(field.key);
      if (!field.source || !settingsHandledBindings.has(field.source)) {
        issues.push(
          `Missing required source value for pinned place "${field.label ?? field.key}" (${field.loc}).`,
        );
      }
    }
  }

  // 2. Resolve repeating SOV calculated/app_value fields generically across sample AND cloned overflow rows.
  reconciliation.scheduleOfValues.forEach((row, index) => {
    const rowNum = index + 1;
    const sampleRow = sampleSovByIndex.get(rowNum) ?? sampleSovByIndex.get(sampleSovByIndex.size) ?? [];
    sampleRow.forEach((field, slot) => {
      if (field.cls !== 'app_value' && field.cls !== 'calculated') return;
      const key = deriveRepeatingFieldKey(pin, sampleSovByIndex, 'sov', rowNum, slot);
      let resolved: string | null = null;
      if (field.source === 'sov.row.label') resolved = row.label.trim() || null;
      else if (field.source === 'sov.row.pretax') resolved = formatMoneyValue(row.pretaxCents, field.dollarPrefixed);
      else if (field.source) resolved = resolveBindingValue(field.source, field.dollarPrefixed);
      if (resolved !== null && resolved.trim().length > 0) {
        setValue(key, resolved);
      } else {
        issues.push(`Missing required Schedule of Values field "${key}" for row ${rowNum} (${row.label}).`);
      }
    });
  });

  // 3. Explicit inputs: suggestions derived from pin metadata + generic source bindings (NEVER auto-confirmed).
  const activeExplicitKeys: {
    key: string;
    label?: string;
    locs: string[];
    suggestion: string | null;
    note: string;
    dollarPrefixed: boolean;
    mustMatchBusinessName: boolean;
    allowBlankKeyword: boolean;
    sampleToken: string;
    allowanceMarkupRow?: AllowanceRowModel;
  }[] = [];
  const seenExplicit = new Set<string>();

  for (const field of pin.fields) {
    if (field.cls !== 'explicit_input') continue;
    if (field.repeatGroup !== undefined) continue;
    if (seenExplicit.has(field.key)) continue;
    seenExplicit.add(field.key);
    const siblings = fieldByKey.get(field.key) ?? [field];
    const bindingSuggestion = field.source ? resolveBindingValue(field.source, field.dollarPrefixed) : null;
    const suggestion = bindingSuggestion ?? field.suggestedLiteral ?? null;
    activeExplicitKeys.push({
      key: field.key,
      ...(field.label ? { label: field.label } : {}),
      locs: siblings.map((item) => item.loc),
      suggestion,
      note: field.note ?? 'Operator confirmation required.',
      dollarPrefixed: field.dollarPrefixed,
      mustMatchBusinessName: siblings.some((item) => item.mustMatchBusinessName === true),
      allowBlankKeyword: siblings.some((item) => item.allowBlankKeyword === true),
      sampleToken: field.token,
    });
  }

  // Also support any explicit_input fields inside repeating SOV rows if a pin declares them.
  reconciliation.scheduleOfValues.forEach((row, index) => {
    const rowNum = index + 1;
    const sampleRow = sampleSovByIndex.get(rowNum) ?? sampleSovByIndex.get(sampleSovByIndex.size) ?? [];
    sampleRow.forEach((field, slot) => {
      if (field.cls !== 'explicit_input') return;
      const key = deriveRepeatingFieldKey(pin, sampleSovByIndex, 'sov', rowNum, slot);
      if (seenExplicit.has(key)) {
        throw new OriginalTemplateError(
          'template_pin_invalid',
          `Repeating Schedule of Values row ${rowNum} slot ${slot + 1} collides on explicit key "${key}".`,
          { group: 'sov', rowNumber: rowNum, slot, key, loc: field.loc },
        );
      }
      seenExplicit.add(key);
      const existingLocs = (fieldByKey.get(key) ?? []).map((item) => item.loc);
      const tMatch = tableLocPattern.exec(field.loc);
      const fallbackLoc = tMatch ? `T${tMatch[1]}.r${rowNum}.c${tMatch[3]}#${tMatch[4]}` : `sov[${rowNum}].slot${slot + 1}`;
      activeExplicitKeys.push({
        key,
        ...(field.label ? { label: `${field.label} (${rowNum})` } : {}),
        locs: existingLocs.length ? existingLocs : [fallbackLoc],
        suggestion: field.source === 'sov.row.label' ? row.label : (field.suggestedLiteral ?? null),
        note: field.note ?? `Confirm Schedule of Values entry for row ${rowNum}.`,
        dollarPrefixed: field.dollarPrefixed,
        mustMatchBusinessName: false,
        allowBlankKeyword: field.allowBlankKeyword === true,
        sampleToken: field.token,
      });
    });
  });

  // 4. Repeating Allowance rows: resolve every per-field calculated/app_value binding AND collect every
  //    explicit_input field per row (supporting multiple distinct typed inputs per row with exact placement).
  const hasExplicitAllowanceMarkupField = firstAllowanceSample.some(
    (field) => field.cls === 'explicit_input' && field.source === 'allowance.row.markup',
  );

  if (reconciliation.allowances.length > 0 && sampleAllowanceByIndex.size > 0) {
    reconciliation.allowances.forEach((row, index) => {
      const rowNum = index + 1;
      const sampleRow = sampleAllowanceByIndex.get(rowNum) ?? sampleAllowanceByIndex.get(sampleAllowanceByIndex.size)!;

      // If the accepted allowance cannot infer an unambiguous single reconciling markup and the template
      // has no explicit markup basis input to collect and verify an agreed basis, fail closed.
      if (!hasExplicitAllowanceMarkupField && row.inferredMarkupMicroPercent === null) {
        issues.push(
          row.markupReconciliationStatus === 'mixed_line_markups'
            ? `Allowance "${row.name}" has mixed line markups and requires an agreed markup basis that reconciles direct-cost budget (${formatMoney(row.directCostCents)}) to included pretax allowance (${formatMoney(row.pretaxCents)}).`
            : `Allowance "${row.name}" markup and rounding do not unambiguously reconcile direct-cost budget (${formatMoney(row.directCostCents)}) to included pretax allowance (${formatMoney(row.pretaxCents)}).`,
        );
      }

      sampleRow.forEach((field, slot) => {
        if (field.cls === 'blank_until_signing') return;
        const key = deriveRepeatingFieldKey(pin, sampleAllowanceByIndex, 'allowance', rowNum, slot);

        if (field.cls === 'app_value' || field.cls === 'calculated') {
          const resolved = resolveAllowanceBindingForRow(row, field, false);
          if (resolved !== null && resolved.trim().length > 0) {
            setValue(key, resolved);
          } else if (field.source === 'allowance.row.markup') {
            issues.push(
              row.markupReconciliationStatus === 'mixed_line_markups'
                ? `Allowance "${row.name}" has mixed line markups; markup cannot be inferred unambiguously for calculated place "${key}".`
                : `Allowance "${row.name}" markup does not unambiguously reconcile direct-cost budget (${formatMoney(row.directCostCents)}) to included pretax allowance (${formatMoney(row.pretaxCents)}).`,
            );
          } else {
            issues.push(`Missing required source value for allowance row ${rowNum} field "${key}" (${row.name}).`);
          }
          return;
        }

        // explicit_input field inside repeating allowance row
        if (seenExplicit.has(key)) {
          throw new OriginalTemplateError(
            'template_pin_invalid',
            `Repeating allowance row ${rowNum} slot ${slot + 1} collides on explicit key "${key}".`,
            { group: 'allowance', rowNumber: rowNum, slot, key, loc: field.loc },
          );
        }
        seenExplicit.add(key);
        const existingLocs = (fieldByKey.get(key) ?? []).map((item) => item.loc);
        const tMatch = tableLocPattern.exec(field.loc);
        const fallbackLoc = tMatch ? `T${tMatch[1]}.r${rowNum}.c${tMatch[3]}#${tMatch[4]}` : `allowance[${rowNum}].slot${slot + 1}`;
        const suggestion = resolveAllowanceBindingForRow(row, field, true) ?? field.suggestedLiteral ?? null;
        let note = field.note ?? 'Confirm allowance entry.';
        if (field.source === 'allowance.row.markup') {
          if (row.inferredMarkupMicroPercent !== null) {
            const aggregatePretax = safeAggregatePretaxCents(row.directCostCents, row.inferredMarkupMicroPercent);
            if (aggregatePretax !== null && aggregatePretax !== row.pretaxCents) {
              note = `Confirm agreed markup (${formatMarkupMicroPercent(row.inferredMarkupMicroPercent)}): ${row.grouped ? 'grouped' : 'per-line'} estimate rounding reconciles ${formatMoney(row.directCostCents)} direct cost to ${formatMoney(row.pretaxCents)} included pretax (aggregate rounding would be ${formatMoney(aggregatePretax)}).`;
            } else {
              note = field.note ?? `Confirm agreed markup basis (${formatMarkupMicroPercent(row.inferredMarkupMicroPercent)} reconciles ${formatMoney(row.directCostCents)} direct cost to ${formatMoney(row.pretaxCents)} pretax).`;
            }
          } else if (row.markupReconciliationStatus === 'mixed_line_markups') {
            note = `Mixed line markups on "${row.name}": enter an agreed markup basis reconciling ${formatMoney(row.directCostCents)} direct cost to ${formatMoney(row.pretaxCents)} pretax (never blended or assumed 0%).`;
          } else {
            note = `Enter an agreed markup basis reconciling ${formatMoney(row.directCostCents)} direct cost to ${formatMoney(row.pretaxCents)} pretax.`;
          }
        } else if (field.source === 'allowance.row.basis' && row.mixedMarkup) {
          note = 'Mixed line markups on this allowance: confirm basis, included components, and responsibility.';
        }
        activeExplicitKeys.push({
          key,
          ...(field.label ? { label: `${field.label} (${rowNum})` } : {}),
          locs: existingLocs.length ? existingLocs : [fallbackLoc],
          suggestion,
          note,
          dollarPrefixed: field.dollarPrefixed,
          mustMatchBusinessName: false,
          allowBlankKeyword: field.allowBlankKeyword === true,
          sampleToken: field.token,
          ...(field.source === 'allowance.row.markup' ? { allowanceMarkupRow: row } : {}),
        });
      });
    });
  } else if (reconciliation.allowances.length === 0 && sampleAllowanceByIndex.size > 0 && proofOptions.zeroAllowanceMode === 'none_row') {
    const firstRow = sampleAllowanceByIndex.get(1)!;
    let firstExplicitAssigned = false;
    firstRow.forEach((field) => {
      if (field.cls === 'blank_until_signing') return;
      if (field.cls === 'app_value' || field.cls === 'calculated') {
        const resolved = resolveZeroAllowanceCalculatedBinding(field);
        if (resolved !== null && resolved.trim().length > 0) {
          setValue(field.key, resolved);
        } else {
          issues.push(`Missing required zero-allowance value for pinned place "${field.key}" (${field.loc}).`);
        }
        return;
      }
      if (seenExplicit.has(field.key)) {
        throw new OriginalTemplateError(
          'template_pin_invalid',
          `Zero-allowance row collides on explicit key "${field.key}".`,
          { group: 'allowance', rowNumber: 1, key: field.key, loc: field.loc },
        );
      }
      seenExplicit.add(field.key);
      const isPrimary = !firstExplicitAssigned && (
        field.source === 'allowance.row.basis'
        || field.source === 'allowance.row.label'
        || field.source === 'allowance.row.name'
        || field.source === undefined
      );
      if (isPrimary) firstExplicitAssigned = true;
      activeExplicitKeys.push({
        key: field.key,
        ...(field.label ? { label: field.label } : {}),
        locs: [field.loc],
        suggestion: isPrimary ? 'None' : 'N/A',
        note: isPrimary
          ? 'No allowances in accepted estimate; operator explicitly confirms "None".'
          : 'No allowances in accepted estimate; operator explicitly confirms "N/A" or "None".',
        dollarPrefixed: field.dollarPrefixed,
        mustMatchBusinessName: false,
        allowBlankKeyword: field.allowBlankKeyword === true,
        sampleToken: field.token,
      });
    });
  }

  const prefills: TemplateExplicitSuggestion[] = [];
  const missingExplicitInputs: string[] = [];
  const settingsName = business.name.trim();

  for (const item of activeExplicitKeys) {
    const raw = Object.hasOwn(explicitInputs, item.key) ? explicitInputs[item.key] : undefined;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    const confirmed = trimmed.length > 0 ? trimmed : null;
    prefills.push({
      key: item.key,
      ...(item.label ? { label: item.label } : {}),
      locs: item.locs,
      suggestion: item.suggestion,
      note: item.note,
      confirmedValue: confirmed,
    });
    if (confirmed === null) {
      missingExplicitInputs.push(item.key);
    } else if (item.allowBlankKeyword && confirmed.toUpperCase() === 'BLANK') {
      setValue(item.key, proofOptions.signingBlankMode === 'ruled_blank' ? defaultRuledBlank : item.sampleToken);
    } else {
      const value = item.dollarPrefixed ? confirmed.replace(/^\$/, '') : confirmed;
      if (item.allowanceMarkupRow) {
        const verifiedMarkup = parseAndVerifyAllowanceMarkupBasis(value, item.allowanceMarkupRow);
        if (!verifiedMarkup.ok) {
          issues.push(verifiedMarkup.message);
          continue;
        }
      }
      setValue(item.key, value);
      if (item.mustMatchBusinessName && settingsName && value.toLowerCase() !== settingsName.toLowerCase()) {
        issues.push(`Registered business name ("${value}") does not match Settings business name ("${settingsName}").`);
      }
    }
  }

  if (missingExplicitInputs.length > 0) {
    issues.push(
      `Missing ${missingExplicitInputs.length} required explicit template ${missingExplicitInputs.length === 1 ? 'entry' : 'entries'}: ${missingExplicitInputs.slice(0, 6).join(', ')}${missingExplicitInputs.length > 6 ? `, and ${missingExplicitInputs.length - 6} more` : ''}.`,
    );
  }

  // Statutory cancellation notice guard.
  if (input.cancellationNoticeApplies === undefined || input.cancellationNoticeApplies === null) {
    issues.push('Confirm whether a statutory cancellation notice applies to this signing.');
  } else if (input.cancellationNoticeApplies === true) {
    issues.push('A statutory cancellation notice applies to this signing, and no approved cancellation notice form is held. Do not generate one.');
  }

  // 5. Signing blanks (explicitly separated from missing explicit inputs).
  const signingBlanks = pin.fields
    .filter((field) => field.cls === 'blank_until_signing')
    .map((field) => ({
      loc: field.loc,
      key: field.key,
      scope: (field.blankBehavior === 'leave_untouched' ? 'untouched_section' : 'signature_or_initials') as 'signature_or_initials' | 'untouched_section',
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
// Exact WordprocessingML scanner & token / repeating-row replacer
// ---------------------------------------------------------------------------

type Span = { start: number; end: number };

function escapeXml(value: string): string {
  const invalid = findInvalidXml10Char(value);
  if (invalid) {
    throw new OriginalTemplateError(
      'template_text_unsupported',
      `Document text contains an XML 1.0-incompatible ${invalid.label} (${invalid.unicode}). Remove or replace it before generating the DOCX.`,
      { codePoint: invalid.codePoint, unicode: invalid.unicode, index: invalid.index },
    );
  }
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

function readDocumentXmlFromDocx(
  bytes: Uint8Array,
  codecs: Pick<RawDeflateCodecs, 'inflateRaw'>,
  limits?: DocxZipLimits,
): string {
  let parts;
  try {
    parts = readDocxZip(bytes, limits);
  } catch (error) {
    throw new OriginalTemplateError(
      'template_docx_invalid',
      error instanceof DocxZipError ? error.message : 'Could not read DOCX archive.',
    );
  }
  const docPart = parts.find((part) => part.name === 'word/document.xml');
  if (!docPart) throw new OriginalTemplateError('template_docx_invalid', 'DOCX archive is missing word/document.xml.');
  try {
    return utf8Decode.decode(extractZipPart(docPart, codecs, limits));
  } catch (error) {
    throw new OriginalTemplateError(
      'template_docx_invalid',
      error instanceof Error ? error.message : 'Could not decode word/document.xml.',
    );
  }
}

/**
 * Verify a DOCX template against its runtime-supplied pin: exact SHA-256, optional byte length, body paragraph count,
 * table count, and that every pinned token sits whole inside one `<w:t>` node at its exact address.
 */
export function verifyOriginalTemplateDocx(
  docxBytes: Uint8Array,
  pin: OriginalContractTemplatePin,
  codecs: Pick<RawDeflateCodecs, 'inflateRaw'>,
  limits?: DocxZipLimits,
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

  const xml = readDocumentXmlFromDocx(docxBytes, codecs, limits);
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
 * Fill an original DOCX template from a `TemplateReadinessReport`.
 * Refuses before rendering unless every required pinned non-signing place has a verified value.
 * Replaces only pinned tokens at their exact addresses, clones/prunes repeating rows preserving row XML
 * formatting, preserves explicit signing blanks, and keeps every other DOCX entry byte-for-byte intact.
 */
export function fillOriginalContractDocx(
  docxBytes: Uint8Array,
  pin: OriginalContractTemplatePin,
  report: TemplateReadinessReport,
  codecs: RawDeflateCodecs,
  options?: { limits?: DocxZipLimits },
): FilledOriginalTemplateDocx {
  if (!report.customerReady) {
    throw new OriginalTemplateError(
      'template_fill_incomplete',
      `Cannot fill contract template while required places or checks remain unresolved: ${report.issues.join(' ')}`,
      { issues: report.issues, missingExplicitInputs: report.missingExplicitInputs },
    );
  }

  const verified = verifyOriginalTemplateDocx(docxBytes, pin, codecs, options?.limits);
  const { xml } = verified;
  const parsed = parseDocumentXml(xml);
  const { proofOptions, resolvedValues } = report;

  const repeatPlan = planOriginalTemplateRepeatLayout(pin, report);
  const sovGroup = repeatPlan.byGroup.sov;
  const allowanceGroup = repeatPlan.byGroup.allowance;
  const sampleSovByIndex = sovGroup?.sampleRowsByIndex ?? new Map<number, readonly TemplatePinField[]>();
  const sampleAllowanceByIndex = allowanceGroup?.sampleRowsByIndex ?? new Map<number, readonly TemplatePinField[]>();

  assertUniqueRepeatingFieldKeys(
    pin,
    sampleSovByIndex,
    sampleAllowanceByIndex,
    sovGroup?.activeRowCount ?? 0,
    allowanceGroup?.activeRowCount ?? 0,
  );

  let replacedPlaces = 0;
  let signingBlanksPreserved = 0;
  const clonedRows: { table: number; added: number }[] = [];
  const removedRows: { table: number; removed: number }[] = [];

  function resolveFieldSubstitution(field: TemplatePinField): { value: string; preserveToken: boolean } {
    const signingBlank = resolveOriginalTemplateSigningBlank(field, proofOptions);
    if (signingBlank) {
      signingBlanksPreserved += 1;
      return signingBlank;
    }
    const found = Object.hasOwn(resolvedValues, field.key) ? resolvedValues[field.key] : undefined;
    if (found === undefined || found.trim().length === 0) {
      throw new OriginalTemplateError(
        'template_fill_incomplete',
        `Required pinned non-signing place "${field.key}" at ${field.loc} has no resolved value.`,
        { loc: field.loc, key: field.key },
      );
    }
    replacedPlaces += 1;
    return { value: found, preserveToken: false };
  }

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

  // 2. Table replacements (including repeating row cloning/pruning driven by pin repeatGroup).
  const nonRepeatingByTable = new Map<number, Map<number, Map<string, { cellIndex: number; paraIndex: number; items: { order: number; field: TemplatePinField }[] }>>>();
  for (const field of pin.fields) {
    if (repeatPlan.repeatingLocs.has(field.loc)) continue;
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

  const affectedTables = new Set<number>([
    ...nonRepeatingByTable.keys(),
    ...(sovGroup ? [sovGroup.tableIndex] : []),
    ...(allowanceGroup ? [allowanceGroup.tableIndex] : []),
  ]);

  function fillPlannedRepeatRowXml(
    templateRowXml: string,
    plannedRow: Extract<OriginalTemplatePlannedRepeatRow, { kind: 'fill' | 'clone' | 'blank' }>,
  ): string {
    const byCell = new Map<string, { cellIndex: number; paraIndex: number; items: { order: number; loc: string; token: string; value: string; dollarPrefixed: boolean; preserveToken: boolean }[] }>();
    for (const slot of plannedRow.slots) {
      let value: string;
      let preserveToken = false;
      if (slot.signingBlank) {
        signingBlanksPreserved += 1;
        value = slot.signingBlank.value;
        preserveToken = slot.signingBlank.preserveToken;
      } else if (slot.blanked) {
        value = '';
        replacedPlaces += 1;
      } else {
        const val = Object.hasOwn(resolvedValues, slot.key) ? resolvedValues[slot.key] : undefined;
        if (val === undefined || val.trim().length === 0) {
          throw new OriginalTemplateError(
            'template_fill_incomplete',
            `Required repeating non-signing place "${slot.key}" (${plannedRow.group} row ${plannedRow.rowNumber}, ${slot.field.loc}) has no resolved value.`,
            { group: plannedRow.group, rowNumber: plannedRow.rowNumber, key: slot.key, loc: slot.field.loc },
          );
        }
        value = val;
        replacedPlaces += 1;
      }
      const cellKey = `${slot.cellIndex}:${slot.paragraphInCell}`;
      const bucket = byCell.get(cellKey) ?? { cellIndex: slot.cellIndex, paraIndex: slot.paragraphInCell, items: [] };
      bucket.items.push({
        order: slot.order,
        loc: slot.field.loc,
        token: slot.field.token,
        value,
        dollarPrefixed: slot.field.dollarPrefixed,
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

    // Repeating Schedule of Values and Allowance rows from the shared repeat layout plan.
    for (const groupPlan of [sovGroup, allowanceGroup]) {
      if (!groupPlan || groupPlan.tableIndex !== tableIndex) continue;
      const replacementsByTemplateRow = new Map<number, string[]>();
      for (const plannedRow of groupPlan.rows) {
        const span = rowElements[plannedRow.templateRowIndex]!.span;
        const origRow = tableXml.slice(span.start, span.end);
        const bucket = replacementsByTemplateRow.get(plannedRow.templateRowIndex) ?? [];
        if (plannedRow.kind === 'remove') {
          bucket.push('');
        } else {
          bucket.push(fillPlannedRepeatRowXml(origRow, plannedRow));
        }
        replacementsByTemplateRow.set(plannedRow.templateRowIndex, bucket);
      }
      for (const [templateRowIndex, replacements] of replacementsByTemplateRow) {
        const span = rowElements[templateRowIndex]!.span;
        rowEdits.push({ start: span.start, end: span.end, replacement: replacements.join('') });
      }
      if (groupPlan.clonedRowCount > 0) clonedRows.push({ table: tableIndex, added: groupPlan.clonedRowCount });
      if (groupPlan.removedRowCount > 0) removedRows.push({ table: tableIndex, removed: groupPlan.removedRowCount });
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
