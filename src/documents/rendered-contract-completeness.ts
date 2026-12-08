/**
 * Pure-TypeScript, renderer-independent contract PDF completeness verifier.
 *
 * Zero Node-only imports and zero npm dependencies (runs identically in Node 24, browsers,
 * and Cloudflare Workers). Does NOT parse arbitrary PDF content streams or font CMaps; instead,
 * it binds exact filled DOCX bytes and rendered PDF bytes (via `docx-zip.ts` + `pdf-page-import.ts`)
 * and verifies source-order visibility, hard line breaks, header/footer isolation, clipping and
 * visibility invariants, and 2D table row/column placement against positioned text evidence from
 * a trusted, clip-aware and visibility-aware PDF extractor adapter.
 */

import { sha256Hex, sha256HexBytes } from '../draws/packet.ts';
import { canonicalJson } from '../jobs/revision.ts';
import {
  DocxZipError,
  extractZipPart,
  readDocxZip,
  type DocxZipLimits,
  type RawDeflateCodecs,
} from './docx-zip.ts';
import {
  originalContractBindingSchema,
  originalTemplateBindingDigest,
  originalTemplatePinDigest,
  type OriginalContractTemplatePin,
  type OriginalTemplateBindingIdentity,
  type TemplatePinField,
  type TemplateReadinessReport,
  type TemplateRepeatGroup,
} from './original-contract-template.ts';
import {
  importPdfDocument,
  PdfImportError,
  type Inflate,
  type PdfExpansionLimits,
} from './pdf-page-import.ts';

export const renderedPdfTextEvidenceSchema = 'rendered-pdf-text-evidence/v1' as const;
export const renderedContractCompletenessSchema = 'rendered-contract-completeness/v1' as const;

export const maxFilledDocxBytes = 8 * 1024 * 1024;
export const maxRenderedContractPdfBytes = 8 * 1024 * 1024;
export const maxRenderedContractPages = 100;
export const maxEvidenceSpansPerPage = 25_000;
export const maxEvidenceTotalSpans = 200_000;
export const maxEvidenceSpanTextLength = 16_384;
export const maxEvidenceWordsPerSpan = 2_048;
export const maxEvidenceTotalTokens = 250_000;
export const maxEvidenceTotalChars = 4_000_000;
export const maxEvidenceRejectedSpansPerPage = 10_000;
export const maxEvidenceTotalRejectedSpans = 50_000;
export const maxEvidenceUnsupportedFeaturesPerPage = 64;
export const maxEvidenceExtractorFieldLength = 128;

const usLetterWidthPt = 612;
const usLetterHeightPt = 792;
const pageBoxTolPt = 1.5;
const minFontSizePt = 4.0;
const minOpacity = 0.05;
const maxWhiteLum = 0.95;
const clipProtrudeTolPt = 1.5;
const hardBreakStepPt = 3.5;
const lineMergeTolPt = 3.5;
const colDisjointTolPt = 4.0;

const hex64 = /^[0-9a-f]{64}$/;
const utf8Decode = new TextDecoder('utf-8', { fatal: true });
const bodyLocRe = /^P(\d+)#(\d+)$/;
const tableLocRe = /^T(\d+)\.r(\d+)\.c(\d+)#(\d+)$/;
const pageNumberPlaceholder = '\uE000';
const defaultRuledBlank = '________________________';
const pageNumberFieldRe = /^\s*(PAGE|NUMPAGES|SECTIONPAGES)(?:\s+(?:\\[*#@][^\s]*|[A-Za-z0-9_-]+))*\s*$/i;
const extractorNameRe = /^[a-z0-9][a-z0-9._-]*$/i;
const serverOwnedEvidenceSeal = Symbol('diligent.projects.serverOwnedPdfEvidence');

const validSpanRejectionReasons: ReadonlySet<PdfSpanRejectionReason> = new Set([
  'invisible_render_mode',
  'transparent',
  'microscopic',
  'clipped',
  'off_page',
  'below_printable_body',
  'white_on_white',
  'hidden_in_raster',
]);

/** Top-down PDF point rectangle: x0 <= x1 (left->right), y0 <= y1 (top->bottom, 0 = top of page). */
export type PdfRect = { x0: number; y0: number; x1: number; y1: number };

export type PdfSpanRejectionReason =
  | 'invisible_render_mode'
  | 'transparent'
  | 'microscopic'
  | 'clipped'
  | 'off_page'
  | 'below_printable_body'
  | 'white_on_white'
  | 'hidden_in_raster';

export type PdfEvidenceWordBox = { text: string; bbox: PdfRect };

export type PdfEvidenceSpan = {
  text: string;
  bbox: PdfRect;
  fontSizePt: number;
  /** PDF text rendering mode (0..7). Required when `visibilityAware: true`; 3 and 7 are invisible. */
  renderMode: number;
  /** Effective fill/stroke opacity in [0, 1]. Required when `visibilityAware: true`. */
  opacity: number;
  /** Relative luminance in [0, 1]. Required when `visibilityAware: true`. */
  colorLuminance: number;
  /** Explicit clip verdict from clip-aware extraction. Required when `clipAware: true`. */
  clipped: boolean;
  hasDarkBackground?: boolean;
  clipBox?: PdfRect;
  /** Independent raster visibility verdict. Required boolean on every span when `rasterVisibilityVerified: true`. */
  rasterVisible?: boolean;
  artifactRole?: 'header' | 'footer' | 'other';
  words?: readonly PdfEvidenceWordBox[];
};

export type PdfRejectedSpanDiagnostic = {
  text: string;
  bbox: PdfRect;
  reason: PdfSpanRejectionReason;
};

export type PdfEvidencePage = {
  pageIndex: number;
  width: number;
  height: number;
  spans: readonly PdfEvidenceSpan[];
  rejectedSpans?: readonly PdfRejectedSpanDiagnostic[];
  unmappedGlyphCount: number;
  unsupportedFeatures?: readonly string[];
};

export type RenderedPdfTextEvidence = {
  schema: typeof renderedPdfTextEvidenceSchema;
  renderedPdfSha256: string;
  extractor: { name: string; version: string };
  capabilities: {
    clipAware: boolean;
    visibilityAware: boolean;
    rasterVisibilityVerified?: boolean;
    clipGeometryVerified?: boolean;
  };
  pages: readonly PdfEvidencePage[];
};

type ServerEvidenceProvenance = {
  readonly adapterName: string;
  readonly adapterVersion: string;
  readonly renderedPdfSha256: string;
  readonly canonicalEvidenceSha256: string;
};

/**
 * Evidence envelope minted exclusively by a server-owned extractor adapter via
 * `createTrustedPdfEvidenceAdapter`. Plain JSON or user-supplied objects cannot carry
 * the non-enumerable provenance seal and are refused fail-closed.
 */
export type ServerOwnedPdfTextEvidence = RenderedPdfTextEvidence & {
  readonly [serverOwnedEvidenceSeal]: ServerEvidenceProvenance;
};

export type TrustedExtractorAllowlistEntry = {
  readonly name: string;
  readonly exactVersion?: string;
  readonly versionPrefix?: string;
};

export type TrustedPdfEvidenceAdapter<TOptions = void> = {
  readonly name: string;
  readonly extract: (pdfBytes: Uint8Array, options?: TOptions) => ServerOwnedPdfTextEvidence;
};

/**
 * Wrap a server-owned PDF text evidence extractor so its output carries an unforgeable
 * provenance seal binding the adapter identity and canonical evidence digest to `pdfBytes`.
 * Authority to supply evidence comes strictly from this server-owned adapter boundary,
 * never from client/user input or an unchecked caller declaration.
 */
export function createTrustedPdfEvidenceAdapter<TOptions = void>(spec: {
  name: string;
  extractRaw: (pdfBytes: Uint8Array, options?: TOptions) => {
    version: string;
    capabilities: RenderedPdfTextEvidence['capabilities'];
    pages: readonly PdfEvidencePage[];
    renderedPdfSha256?: string;
  };
}): TrustedPdfEvidenceAdapter<TOptions> {
  const adapterName = typeof spec.name === 'string' ? spec.name.trim() : '';
  if (!adapterName || adapterName.length > maxEvidenceExtractorFieldLength || !extractorNameRe.test(adapterName)) {
    fail('unsupported_extraction_evidence', 'untrusted_extractor', 'Trusted PDF extractor adapter must declare a valid extractor name.');
  }
  return {
    name: adapterName,
    extract(pdfBytes: Uint8Array, options?: TOptions): ServerOwnedPdfTextEvidence {
      const raw = spec.extractRaw(pdfBytes, options);
      const renderedPdfSha256 = raw.renderedPdfSha256 ?? sha256HexBytes(pdfBytes);
      const payload: RenderedPdfTextEvidence = {
        schema: renderedPdfTextEvidenceSchema,
        renderedPdfSha256,
        extractor: { name: adapterName, version: raw.version },
        capabilities: raw.capabilities,
        pages: raw.pages,
      };
      const canonicalEvidenceSha256 = sha256Hex(canonicalJson(payload));
      const sealed = { ...payload } as ServerOwnedPdfTextEvidence;
      Object.defineProperty(sealed, serverOwnedEvidenceSeal, {
        value: Object.freeze<ServerEvidenceProvenance>({
          adapterName,
          adapterVersion: raw.version,
          renderedPdfSha256,
          canonicalEvidenceSha256,
        }),
        enumerable: false,
        writable: false,
        configurable: false,
      });
      return sealed;
    },
  };
}

export type RenderedContractCompletenessErrorCode =
  | 'docx_digest_mismatch'
  | 'pdf_digest_mismatch'
  | 'rendered_agreement_pdf_invalid'
  | 'unsupported_extraction_evidence'
  | 'rendered_agreement_pdf_unverifiable'
  | 'rendered_agreement_pdf_incomplete';

export type CompletenessFailureReason =
  | 'docx_digest_mismatch'
  | 'binding_required'
  | 'binding_mismatch'
  | 'binding_digest_mismatch'
  | 'pin_digest_mismatch'
  | 'proof_options_mismatch'
  | 'template_fill_incomplete'
  | 'unsupported_template_structure'
  | 'pdf_digest_mismatch'
  | 'pdf_invalid'
  | 'page_count_mismatch'
  | 'page_box_mismatch'
  | 'non_letter_page'
  | 'unsupported_schema'
  | 'untrusted_extractor'
  | 'clip_unaware_extractor'
  | 'visibility_unaware_extractor'
  | 'raster_verification_required'
  | 'malformed_evidence_span'
  | 'evidence_bounds_exceeded'
  | 'unsupported_pdf_feature'
  | 'unmapped_font_glyphs'
  | 'no_extractable_text'
  | 'unreplaced_template_token'
  | 'unexpected_visible_content'
  | 'content_omitted'
  | 'hard_line_break_collapsed'
  | 'column_displaced'
  | 'row_vertical_displaced'
  | 'unsplittable_row_spilled'
  | PdfSpanRejectionReason;

export class RenderedContractCompletenessError extends Error {
  readonly code: RenderedContractCompletenessErrorCode;
  readonly reason: CompletenessFailureReason;
  readonly details: Record<string, unknown>;

  constructor(
    code: RenderedContractCompletenessErrorCode,
    reason: CompletenessFailureReason,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'RenderedContractCompletenessError';
    this.code = code;
    this.reason = reason;
    this.details = { reason, ...details };
  }
}

function fail(
  code: RenderedContractCompletenessErrorCode,
  reason: CompletenessFailureReason,
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new RenderedContractCompletenessError(code, reason, message, details);
}

export type ExpectedFieldMeta = {
  loc: string;
  key: string;
  label?: string;
  cls: TemplatePinField['cls'];
  dollarPrefixed: boolean;
  repeatGroup?: TemplateRepeatGroup;
  repeatRowNumber?: number;
};

export type ExpectedDocxLine = {
  text: string;
  normalized: string;
  lineNumber: number;
  totalLines: number;
  hardBreakBefore: boolean;
};

export type ExpectedDocxCell = {
  cellIndex: number;
  gridColStart: number;
  gridColEnd: number;
  gridSpan: number;
  vMerge: 'restart' | 'continue' | null;
  lines: readonly ExpectedDocxLine[];
  fields: readonly ExpectedFieldMeta[];
};

export type ExpectedDocxRow = {
  rowIndex: number;
  isHeaderRow: boolean;
  cantSplit: boolean;
  cells: readonly ExpectedDocxCell[];
};

export type ExpectedDocxBlock =
  | { kind: 'paragraph'; paragraphIndex: number; lines: readonly ExpectedDocxLine[]; fields: readonly ExpectedFieldMeta[] }
  | { kind: 'table'; tableIndex: number; gridColumnCount: number; rows: readonly ExpectedDocxRow[] };

export type ExpectedHeaderFooterLinePattern = {
  /** Normalized line template using `\uE000` for each standard PAGE / NUMPAGES / SECTIONPAGES field slot. */
  template: string;
  hasPageNumberField: boolean;
};

export type ExpectedHeaderFooterPart = {
  partName: string;
  lines: readonly ExpectedHeaderFooterLinePattern[];
};

export type DocxVerificationPlan = {
  filledDocxSha256: string;
  pageWidthPt: number;
  pageHeightPt: number;
  marginsPt: { top: number; right: number; bottom: number; left: number; header: number; footer: number };
  headerParts: readonly ExpectedHeaderFooterPart[];
  footerParts: readonly ExpectedHeaderFooterPart[];
  headerPhrases: readonly string[];
  footerPhrases: readonly string[];
  forbiddenTokens: readonly string[];
  sharedTokens: readonly string[];
  keptTokens: readonly string[];
  blocks: readonly ExpectedDocxBlock[];
};

export type RenderedContractCompletenessReceipt = {
  schema: typeof renderedContractCompletenessSchema;
  templateSha256: string;
  filledDocxSha256: string;
  renderedPdfSha256: string;
  bindingDigest: string;
  planSha256: string;
  evidenceSha256: string;
  extractor: {
    name: string;
    version: string;
    clipAware: true;
    visibilityAware: true;
    rasterVisibilityVerified: boolean;
    clipGeometryVerified: boolean;
  };
  pageCount: number;
  paragraphsVerified: number;
  tablesVerified: number;
  rowsVerified: number;
  linesVerified: number;
  headerFooterLinesIsolated: number;
  splitCantSplitRows: readonly { tableIndex: number; rowIndex: number; startPage: number; endPage: number }[];
  receiptDigest: string;
};

export type VerifyRenderedContractInput = {
  filledDocxBytes: Uint8Array;
  pin: OriginalContractTemplatePin;
  report: TemplateReadinessReport;
  renderedPdfBytes: Uint8Array;
  evidence: ServerOwnedPdfTextEvidence;
  codecs: Pick<RawDeflateCodecs, 'inflateRaw'> & { inflatePdf: Inflate };
  binding: OriginalTemplateBindingIdentity;
  bindingDigest: string;
  expectedFilledDocxSha256?: string;
  options?: {
    requireRasterVisibility?: boolean;
    rejectSplitCantSplitRows?: boolean;
    allowedExtractors?: readonly TrustedExtractorAllowlistEntry[];
    docxLimits?: DocxZipLimits;
    pdfLimits?: PdfExpansionLimits;
  };
};

// ---------------------------------------------------------------------------
// Text normalization (legal Unicode, ligatures, whitespace, signing blanks)
// ---------------------------------------------------------------------------

const ligatureMap: Record<string, string> = {
  '\uFB00': 'ff', '\uFB01': 'fi', '\uFB02': 'fl', '\uFB03': 'ffi', '\uFB04': 'ffl', '\uFB05': 'st', '\uFB06': 'st',
};

/**
 * Normalize visible legal text: NFC composition, OpenType ligature expansion, curly quotes and
 * Unicode hyphens, soft-hyphen/ZWSP stripping, and whitespace collapsing while keeping `§`, `¶`,
 * `–`, `—`, `°`, digits, `$`, `%`, punctuation, and non-ASCII letters strictly exact.
 */
export function normalizeLegalText(input: string): string {
  return input
    .normalize('NFC')
    .replace(/[\uFB00-\uFB06]/g, (ch) => ligatureMap[ch] ?? ch)
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2010\u2011]/g, '-')
    .replace(/[\u00AD\u200B\uFEFF]/g, '')
    .replace(/[\u00A0\u202F\u2007\u2009\t\r\n]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

const isSigningBlankToken = (token: string) => /^_{10,}$/.test(token);

// ---------------------------------------------------------------------------
// Minimal OOXML scanner for filled DOCX expected spine
// ---------------------------------------------------------------------------

type Span = { start: number; end: number };

function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function findElementSpan(xml: string, tagName: string, openStart: number, limit = xml.length): Span {
  const openEnd = xml.indexOf('>', openStart);
  if (openEnd < 0 || openEnd >= limit) fail('docx_digest_mismatch', 'template_fill_incomplete', `Malformed <${tagName}> in filled DOCX.`);
  if (xml[openEnd - 1] === '/') return { start: openStart, end: openEnd + 1 };

  const openPrefix = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let depth = 1;
  let pos = openEnd + 1;
  while (pos < limit) {
    const nextOpen = xml.indexOf(openPrefix, pos);
    const nextClose = xml.indexOf(closeToken, pos);
    if (nextClose < 0 || nextClose >= limit) fail('docx_digest_mismatch', 'template_fill_incomplete', `Unclosed <${tagName}> in filled DOCX.`);
    if (nextOpen >= 0 && nextOpen < nextClose) {
      const ch = xml[nextOpen + openPrefix.length];
      if (ch === '>' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/') {
        const end = xml.indexOf('>', nextOpen);
        if (end < 0 || end >= limit) fail('docx_digest_mismatch', 'template_fill_incomplete', `Malformed nested <${tagName}> in filled DOCX.`);
        if (xml[end - 1] !== '/') depth += 1;
        pos = end + 1;
        continue;
      }
      pos = nextOpen + openPrefix.length;
      continue;
    }
    depth -= 1;
    pos = nextClose + closeToken.length;
    if (depth === 0) return { start: openStart, end: pos };
  }
  fail('docx_digest_mismatch', 'template_fill_incomplete', `Unclosed <${tagName}> in filled DOCX.`);
}

function directChildren(xml: string, container: Span, targetTags?: readonly string[]): { tag: string; span: Span }[] {
  const openEnd = xml.indexOf('>', container.start);
  if (openEnd < 0 || xml[openEnd - 1] === '/') return [];
  const closeStart = xml.lastIndexOf('</', container.end - 1);
  const targets = targetTags ? new Set(targetTags) : null;
  const results: { tag: string; span: Span }[] = [];
  let pos = openEnd + 1;
  while (pos < closeStart) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0 || lt >= closeStart) break;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) break;
      pos = end + 2;
      continue;
    }
    if (xml[lt + 1] === '/') {
      const gt = xml.indexOf('>', lt + 2);
      if (gt < 0) break;
      pos = gt + 1;
      continue;
    }
    const m = /^<([A-Za-z0-9_:-]+)/.exec(xml.slice(lt, Math.min(lt + 80, closeStart)));
    if (!m) { pos = lt + 1; continue; }
    const span = findElementSpan(xml, m[1]!, lt, closeStart);
    if (!targets || targets.has(m[1]!)) results.push({ tag: m[1]!, span });
    pos = span.end;
  }
  return results;
}

function readAttr(tagXml: string, attr: string): string | undefined {
  const m = new RegExp(`\\b${attr}\\s*=\\s*"([^"]*)"`).exec(tagXml);
  return m ? unescapeXml(m[1]!) : undefined;
}

function readFlagState(propsXml: string, tagName: string): boolean | undefined {
  const m = new RegExp(`<${tagName}\\b([^>]*)/?>`).exec(propsXml);
  if (!m) return undefined;
  const val = readAttr(m[1]!, 'w:val')?.toLowerCase();
  return val === undefined || (val !== '0' && val !== 'false' && val !== 'off');
}

function flagOn(propsXml: string, tagName: string): boolean {
  return readFlagState(propsXml, tagName) === true;
}

const safeAnchorTags: ReadonlySet<string> = new Set([
  'w:bookmarkStart',
  'w:bookmarkEnd',
  'w:permStart',
  'w:permEnd',
]);

const safeParagraphMarkerTags: ReadonlySet<string> = new Set([
  'w:bookmarkStart',
  'w:bookmarkEnd',
  'w:proofErr',
  'w:permStart',
  'w:permEnd',
  'w:lastRenderedPageBreak',
]);

const trackedPropChangeTags: ReadonlySet<string> = new Set([
  'w:pPrChange',
  'w:rPrChange',
  'w:sectPrChange',
  'w:tblPrChange',
  'w:tblGridChange',
  'w:trPrChange',
  'w:tcPrChange',
  'w:ins',
  'w:del',
  'w:moveFrom',
  'w:moveTo',
]);

function failUnsupportedStructure(part: string, container: string, tag: string, detail?: string): never {
  fail(
    'rendered_agreement_pdf_unverifiable',
    'unsupported_template_structure',
    detail ?? `Filled DOCX ${part} contains unsupported OOXML element <${tag}> inside <${container}>.`,
    { part, container, tag },
  );
}

function assertNoTrackedPropChanges(xml: string, propSpan: Span, propTag: string, partName: string): void {
  for (const child of directChildren(xml, propSpan)) {
    if (trackedPropChangeTags.has(child.tag)) {
      failUnsupportedStructure(partName, propTag, child.tag, `Filled DOCX ${partName} contains tracked revision <${child.tag}> inside <${propTag}>.`);
    }
    if (propTag === 'w:pPr' && (child.tag === 'w:rPr' || child.tag === 'w:sectPr')) {
      assertNoTrackedPropChanges(xml, child.span, child.tag, partName);
    }
  }
}

function assertNoUnsupportedCompanionParts(
  parts: readonly { name: string }[],
  readXml: (name: string) => string | undefined,
): void {
  const footnotesXml = readXml('word/footnotes.xml');
  if (footnotesXml) {
    const start = footnotesXml.indexOf('<w:footnotes');
    if (start >= 0) {
      for (const child of directChildren(footnotesXml, findElementSpan(footnotesXml, 'w:footnotes', start))) {
        if (child.tag !== 'w:footnote') {
          failUnsupportedStructure('word/footnotes.xml', 'w:footnotes', child.tag);
        }
        const openTag = footnotesXml.slice(child.span.start, footnotesXml.indexOf('>', child.span.start) + 1);
        const typeAttr = readAttr(openTag, 'w:type');
        if (typeAttr !== 'separator' && typeAttr !== 'continuationSeparator') {
          failUnsupportedStructure('word/footnotes.xml', 'w:footnotes', 'w:footnote', 'Filled DOCX contains footnotes outside the supported main-body verification shape.');
        }
      }
    }
  }

  const endnotesXml = readXml('word/endnotes.xml');
  if (endnotesXml) {
    const start = endnotesXml.indexOf('<w:endnotes');
    if (start >= 0) {
      for (const child of directChildren(endnotesXml, findElementSpan(endnotesXml, 'w:endnotes', start))) {
        if (child.tag !== 'w:endnote') {
          failUnsupportedStructure('word/endnotes.xml', 'w:endnotes', child.tag);
        }
        const openTag = endnotesXml.slice(child.span.start, endnotesXml.indexOf('>', child.span.start) + 1);
        const typeAttr = readAttr(openTag, 'w:type');
        if (typeAttr !== 'separator' && typeAttr !== 'continuationSeparator') {
          failUnsupportedStructure('word/endnotes.xml', 'w:endnotes', 'w:endnote', 'Filled DOCX contains endnotes outside the supported main-body verification shape.');
        }
      }
    }
  }

  const commentsXml = readXml('word/comments.xml');
  if (commentsXml) {
    const start = commentsXml.indexOf('<w:comments');
    if (start >= 0 && directChildren(commentsXml, findElementSpan(commentsXml, 'w:comments', start), ['w:comment']).length > 0) {
      failUnsupportedStructure('word/comments.xml', 'w:comments', 'w:comment', 'Filled DOCX contains comments outside the supported verification shape.');
    }
  }

  for (const part of parts) {
    if (/^word\/afchunk/i.test(part.name)) {
      failUnsupportedStructure(part.name, 'docx', 'w:altChunk', `Filled DOCX contains embedded alternative chunk part "${part.name}".`);
    }
  }
}

function parseDocumentRelationships(relsXml: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!relsXml) return map;
  const start = relsXml.indexOf('<Relationships');
  if (start < 0) return map;
  for (const child of directChildren(relsXml, findElementSpan(relsXml, 'Relationships', start), ['Relationship'])) {
    const openTag = relsXml.slice(child.span.start, relsXml.indexOf('>', child.span.start) + 1);
    const id = readAttr(openTag, 'Id');
    const target = readAttr(openTag, 'Target');
    if (id && target) {
      const clean = target.replace(/^\/+/, '').replace(/^\.\//, '');
      map.set(id, clean.startsWith('word/') ? clean : `word/${clean}`);
    }
  }
  return map;
}

function collectSectPrHeaderFooterRefs(
  xml: string,
  sectSpan: Span,
  rels: ReadonlyMap<string, string>,
  headerPartNames: Set<string>,
  footerPartNames: Set<string>,
): void {
  for (const child of directChildren(xml, sectSpan, ['w:headerReference', 'w:footerReference'])) {
    const openTag = xml.slice(child.span.start, xml.indexOf('>', child.span.start) + 1);
    const rId = readAttr(openTag, 'r:id');
    if (!rId) {
      fail('docx_digest_mismatch', 'template_fill_incomplete', `Filled DOCX <${child.tag}> is missing r:id.`);
    }
    const target = rels.get(rId);
    if (!target) {
      fail('docx_digest_mismatch', 'template_fill_incomplete', `Filled DOCX <${child.tag}> references unknown relationship "${rId}".`);
    }
    if (child.tag === 'w:headerReference') headerPartNames.add(target);
    else footerPartNames.add(target);
  }
}

function parseCapsStyles(stylesXml: string | undefined): Set<string> {
  const caps = new Set<string>();
  const start = stylesXml ? stylesXml.indexOf('<w:styles') : -1;
  if (!stylesXml || start < 0) return caps;
  for (const child of directChildren(stylesXml, findElementSpan(stylesXml, 'w:styles', start), ['w:style'])) {
    const slice = stylesXml.slice(child.span.start, child.span.end);
    const id = readAttr(slice.slice(0, slice.indexOf('>') + 1), 'w:styleId');
    if (id && flagOn(slice, 'w:caps')) caps.add(id);
  }
  return caps;
}

type ParagraphParseContext = {
  partName: string;
  role: 'body' | 'header' | 'footer';
  rels?: ReadonlyMap<string, string>;
  headerPartNames?: Set<string>;
  footerPartNames?: Set<string>;
};

function extractParagraphTextPair(
  paraXml: string,
  capsStyles: ReadonlySet<string>,
  ctx: ParagraphParseContext,
): { display: string; raw: string } {
  const root: Span = { start: 0, end: paraXml.length };
  let paraCaps = false;
  for (const ch of directChildren(paraXml, root, ['w:pPr'])) {
    assertNoTrackedPropChanges(paraXml, ch.span, 'w:pPr', ctx.partName);
    const pPr = paraXml.slice(ch.span.start, ch.span.end);
    const styleId = /<w:pStyle\b[^>]*>/.exec(pPr)?.[0];
    if (styleId && capsStyles.has(readAttr(styleId, 'w:val') ?? '')) paraCaps = true;
    if (ctx.role === 'body' && ctx.rels && ctx.headerPartNames && ctx.footerPartNames) {
      for (const sect of directChildren(paraXml, ch.span, ['w:sectPr'])) {
        collectSectPrHeaderFooterRefs(paraXml, sect.span, ctx.rels, ctx.headerPartNames, ctx.footerPartNames);
      }
    }
  }

  let out = '';
  let rawOut = '';
  const appendBoth = (value: string) => {
    out += value;
    rawOut += value;
  };
  let fieldDepth = 0;
  let fieldState: 'none' | 'instr' | 'result_skip' = 'none';
  let fieldInstr = '';

  const allowPageNumberField = ctx.role === 'header' || ctx.role === 'footer';

  const assertSimplePageFieldChildren = (container: Span) => {
    for (const { tag, span } of directChildren(paraXml, container)) {
      if (safeParagraphMarkerTags.has(tag)) continue;
      if (tag !== 'w:r') failUnsupportedStructure(ctx.partName, 'w:fldSimple', tag);
      for (const rc of directChildren(paraXml, span)) {
        if (rc.tag === 'w:rPr') assertNoTrackedPropChanges(paraXml, rc.span, 'w:rPr', ctx.partName);
        else if (rc.tag !== 'w:t' && rc.tag !== 'w:lastRenderedPageBreak') {
          failUnsupportedStructure(ctx.partName, 'w:fldSimple/w:r', rc.tag);
        }
      }
    }
  };

  const walk = (container: Span, containerTag: string, inheritedCaps: boolean) => {
    for (const { tag, span } of directChildren(paraXml, container)) {
      if (tag === 'w:pPr' && containerTag === 'w:p') continue;
      if (safeParagraphMarkerTags.has(tag)) continue;
      if (tag === 'w:hyperlink') {
        walk(span, 'w:hyperlink', inheritedCaps);
        continue;
      }
      if (tag === 'w:fldSimple') {
        const instr = readAttr(paraXml.slice(span.start, paraXml.indexOf('>', span.start) + 1), 'w:instr') ?? '';
        if (allowPageNumberField && pageNumberFieldRe.test(instr)) {
          assertSimplePageFieldChildren(span);
          appendBoth(pageNumberPlaceholder);
          continue;
        }
        failUnsupportedStructure(ctx.partName, containerTag, 'w:fldSimple', `Filled DOCX ${ctx.partName} contains unsupported <w:fldSimple> field "${instr.trim()}".`);
      }
      if (tag !== 'w:r') {
        failUnsupportedStructure(ctx.partName, containerTag, tag);
      }

      const runKids = directChildren(paraXml, span);
      let vanished = false;
      let runCaps = inheritedCaps;
      for (const rc of runKids) {
        if (rc.tag !== 'w:rPr') continue;
        assertNoTrackedPropChanges(paraXml, rc.span, 'w:rPr', ctx.partName);
        const rPr = paraXml.slice(rc.span.start, rc.span.end);
        if (flagOn(rPr, 'w:vanish') || flagOn(rPr, 'w:webHidden')) vanished = true;
        const rStyle = /<w:rStyle\b[^>]*>/.exec(rPr)?.[0];
        if (rStyle && capsStyles.has(readAttr(rStyle, 'w:val') ?? '')) runCaps = true;
        const explicitCaps = readFlagState(rPr, 'w:caps');
        if (explicitCaps !== undefined) runCaps = explicitCaps;
      }

      for (const rc of runKids) {
        if (rc.tag === 'w:rPr' || rc.tag === 'w:lastRenderedPageBreak' || rc.tag === 'w:softHyphen') continue;
        if (rc.tag === 'w:fldChar') {
          const ft = readAttr(paraXml.slice(rc.span.start, rc.span.end), 'w:fldCharType');
          if (ft === 'begin') {
            if (fieldDepth > 0) failUnsupportedStructure(ctx.partName, 'w:r', 'w:fldChar', `Filled DOCX ${ctx.partName} contains nested complex fields.`);
            fieldDepth = 1;
            fieldState = 'instr';
            fieldInstr = '';
          } else if (ft === 'separate') {
            if (fieldDepth !== 1 || fieldState !== 'instr') failUnsupportedStructure(ctx.partName, 'w:r', 'w:fldChar', `Filled DOCX ${ctx.partName} contains malformed complex field sequence.`);
            if (allowPageNumberField && pageNumberFieldRe.test(fieldInstr)) {
              if (!vanished) appendBoth(pageNumberPlaceholder);
              fieldState = 'result_skip';
            } else {
              failUnsupportedStructure(ctx.partName, 'w:r', 'w:fldChar', `Filled DOCX ${ctx.partName} contains unsupported complex field "${fieldInstr.trim()}".`);
            }
          } else if (ft === 'end') {
            if (fieldDepth !== 1) failUnsupportedStructure(ctx.partName, 'w:r', 'w:fldChar', `Filled DOCX ${ctx.partName} contains unmatched complex field end.`);
            if (fieldState === 'instr') {
              if (allowPageNumberField && pageNumberFieldRe.test(fieldInstr)) {
                if (!vanished) appendBoth(pageNumberPlaceholder);
              } else {
                failUnsupportedStructure(ctx.partName, 'w:r', 'w:fldChar', `Filled DOCX ${ctx.partName} contains unsupported complex field "${fieldInstr.trim()}".`);
              }
            }
            fieldDepth = 0;
            fieldState = 'none';
            fieldInstr = '';
          } else {
            failUnsupportedStructure(ctx.partName, 'w:r', 'w:fldChar');
          }
          continue;
        }
        if (rc.tag === 'w:instrText') {
          if (fieldDepth !== 1 || fieldState !== 'instr') {
            failUnsupportedStructure(ctx.partName, 'w:r', 'w:instrText', `Filled DOCX ${ctx.partName} contains <w:instrText> outside an active field.`);
          }
          const o = paraXml.indexOf('>', rc.span.start);
          const c = paraXml.lastIndexOf('</', rc.span.end - 1);
          if (o >= 0 && c > o) fieldInstr += unescapeXml(paraXml.slice(o + 1, c));
          continue;
        }
        if (rc.tag === 'w:pgNum' && allowPageNumberField) {
          if (!vanished && fieldState === 'none') appendBoth(pageNumberPlaceholder);
          continue;
        }
        if (rc.tag === 'w:fldSimple' && allowPageNumberField) {
          const instr = readAttr(paraXml.slice(rc.span.start, paraXml.indexOf('>', rc.span.start) + 1), 'w:instr') ?? '';
          if (pageNumberFieldRe.test(instr)) {
            assertSimplePageFieldChildren(rc.span);
            if (!vanished && fieldState === 'none') appendBoth(pageNumberPlaceholder);
            continue;
          }
          failUnsupportedStructure(ctx.partName, 'w:r', 'w:fldSimple', `Filled DOCX ${ctx.partName} contains unsupported <w:fldSimple> field "${instr.trim()}".`);
        }
        if (rc.tag === 'w:t') {
          if (vanished || fieldState === 'instr' || fieldState === 'result_skip') continue;
          const o = paraXml.indexOf('>', rc.span.start);
          if (o < 0 || paraXml[o - 1] === '/') continue;
          const c = paraXml.lastIndexOf('</', rc.span.end - 1);
          if (c > o) {
            const raw = unescapeXml(paraXml.slice(o + 1, c));
            if (raw.includes(pageNumberPlaceholder)) {
              failUnsupportedStructure(ctx.partName, 'w:t', 'w:t', `Filled DOCX ${ctx.partName} contains reserved PUA character.`);
            }
            out += runCaps ? raw.toUpperCase() : raw;
            rawOut += raw;
          }
          continue;
        }
        if (rc.tag === 'w:tab') {
          if (!vanished && fieldState === 'none') appendBoth(' ');
          continue;
        }
        if (rc.tag === 'w:br' || rc.tag === 'w:cr') {
          if (!vanished && fieldState === 'none') appendBoth('\n');
          continue;
        }
        if (rc.tag === 'w:noBreakHyphen') {
          if (!vanished && fieldState === 'none') appendBoth('-');
          continue;
        }
        failUnsupportedStructure(ctx.partName, 'w:r', rc.tag);
      }
    }
  };
  walk(root, 'w:p', paraCaps);
  if (fieldDepth !== 0) {
    failUnsupportedStructure(ctx.partName, 'w:p', 'w:fldChar', `Filled DOCX ${ctx.partName} contains an unclosed complex field.`);
  }
  return { display: out, raw: rawOut };
}

function toExpectedLines(rawBlocks: readonly string[]): ExpectedDocxLine[] {
  const built: Omit<ExpectedDocxLine, 'totalLines'>[] = [];
  rawBlocks.forEach((raw, blockIdx) => {
    const parts = raw.split('\n');
    parts.forEach((part, partIdx) => {
      const normalized = normalizeLegalText(part);
      if (!normalized) return;
      built.push({
        text: part.trim(),
        normalized,
        lineNumber: built.length + 1,
        hardBreakBefore: built.length > 0 && (partIdx > 0 || blockIdx > 0),
      });
    });
  });
  return built.map((line) => ({ ...line, totalLines: built.length }));
}

function isPageNumberGallerySdt(xml: string, sdtSpan: Span): boolean {
  const sdtPr = directChildren(xml, sdtSpan, ['w:sdtPr'])[0];
  if (!sdtPr) return false;
  const prXml = xml.slice(sdtPr.span.start, sdtPr.span.end);
  const gallery = /<w:docPartGallery\b[^>]*>/.exec(prXml)?.[0];
  if (!gallery) return false;
  const val = readAttr(gallery, 'w:val') ?? '';
  return /^page\s+numbers/i.test(val);
}

function extractHeaderFooterPart(
  partName: string,
  role: 'header' | 'footer',
  xml: string,
  capsStyles: ReadonlySet<string>,
  onRawParagraph?: (raw: string, partName: string) => void,
): ExpectedHeaderFooterPart {
  const expectedRoot = role === 'header' ? 'w:hdr' : 'w:ftr';
  const m = new RegExp(`<${expectedRoot}\\b`).exec(xml);
  if (!m) fail('docx_digest_mismatch', 'template_fill_incomplete', `Filled DOCX ${partName} is missing <${expectedRoot}>.`);
  const lines: ExpectedHeaderFooterLinePattern[] = [];

  const walkTable = (tblSpan: Span) => {
    for (const child of directChildren(xml, tblSpan)) {
      if (safeAnchorTags.has(child.tag)) continue;
      if (child.tag === 'w:tblPr' || child.tag === 'w:tblGrid') {
        assertNoTrackedPropChanges(xml, child.span, child.tag, partName);
        continue;
      }
      if (child.tag !== 'w:tr') failUnsupportedStructure(partName, 'w:tbl', child.tag);
      for (const trChild of directChildren(xml, child.span)) {
        if (safeAnchorTags.has(trChild.tag) || trChild.tag === 'w:tblPrEx') continue;
        if (trChild.tag === 'w:trPr') {
          assertNoTrackedPropChanges(xml, trChild.span, 'w:trPr', partName);
          continue;
        }
        if (trChild.tag !== 'w:tc') failUnsupportedStructure(partName, 'w:tr', trChild.tag);
        walkContainer(trChild.span, 'w:tc');
      }
    }
  };

  const walkContainer = (container: Span, containerTag: string) => {
    for (const child of directChildren(xml, container)) {
      if (safeAnchorTags.has(child.tag)) continue;
      if (child.tag === 'w:tcPr' && containerTag === 'w:tc') {
        assertNoTrackedPropChanges(xml, child.span, 'w:tcPr', partName);
        continue;
      }
      if (child.tag === 'w:p') {
        const { display, raw } = extractParagraphTextPair(xml.slice(child.span.start, child.span.end), capsStyles, { partName, role });
        onRawParagraph?.(raw, partName);
        for (const piece of display.split('\n')) {
          const norm = normalizeLegalText(piece);
          if (norm) lines.push({ template: norm, hasPageNumberField: norm.includes(pageNumberPlaceholder) });
        }
        continue;
      }
      if (child.tag === 'w:tbl') {
        walkTable(child.span);
        continue;
      }
      if (child.tag === 'w:sdt' && isPageNumberGallerySdt(xml, child.span)) {
        for (const sc of directChildren(xml, child.span)) {
          if (sc.tag === 'w:sdtPr' || sc.tag === 'w:sdtEndPr') continue;
          if (sc.tag === 'w:sdtContent') walkContainer(sc.span, 'w:sdtContent');
          else failUnsupportedStructure(partName, 'w:sdt', sc.tag);
        }
        continue;
      }
      failUnsupportedStructure(partName, containerTag, child.tag);
    }
  };

  walkContainer(findElementSpan(xml, expectedRoot, m.index), expectedRoot);
  return { partName, lines };
}

function deriveRepeatingKey(
  pin: OriginalContractTemplatePin,
  samples: ReadonlyMap<number, readonly TemplatePinField[]>,
  group: TemplateRepeatGroup,
  rowNumber: number,
  slot: number,
): string {
  const exact = samples.get(rowNumber)?.[slot];
  if (exact) return exact.key;
  const n = String(rowNumber);
  const firstRow = samples.get(1);
  const lastRow = samples.get(samples.size);
  const first = firstRow?.[slot];
  const last = lastRow?.[slot] ?? first;
  if (!last) return `${group}[${n}].slot${slot + 1}`;
  if (last.repeatKeyTemplate) return last.repeatKeyTemplate.replace(/\{n\}/g, n);
  if (first?.repeatKeyTemplate) return first.repeatKeyTemplate.replace(/\{n\}/g, n);
  if (group === 'allowance' && pin.allowanceBasisKeyTemplate && last.cls === 'explicit_input' && (lastRow?.filter((f) => f.cls === 'explicit_input').length ?? 0) === 1) {
    return pin.allowanceBasisKeyTemplate.replace(/\{n\}/g, n);
  }
  if (first && samples.size >= 2) {
    let pre = 0;
    while (pre < first.key.length && pre < last.key.length && first.key[pre] === last.key[pre]) pre += 1;
    let suf = 0;
    while (suf < first.key.length - pre && suf < last.key.length - pre && first.key[first.key.length - 1 - suf] === last.key[last.key.length - 1 - suf]) suf += 1;
    if (first.key.slice(pre, first.key.length - suf) === '1' && last.key.slice(pre, last.key.length - suf) === String(samples.size)) {
      return `${first.key.slice(0, pre)}${n}${first.key.slice(first.key.length - suf)}`;
    }
  }
  if (first?.key.includes('1')) {
    const idx = first.key.lastIndexOf('1');
    return `${first.key.slice(0, idx)}${n}${first.key.slice(idx + 1)}`;
  }
  return `${last.key}[${n}]`;
}

type ConcretePinnedPlace = {
  loc: string;
  key: string;
  order: number;
  paragraphInCell: number;
  normalizedToken: string;
  cls: TemplatePinField['cls'];
  dollarPrefixed: boolean;
  keepToken: boolean;
  isBlankedUnusedRow: boolean;
  repeatGroup?: TemplateRepeatGroup;
  repeatRowNumber?: number;
};

function isKeptSigningBlankField(
  field: TemplatePinField,
  proofOptions: TemplateReadinessReport['proofOptions'],
): boolean {
  return field.cls === 'blank_until_signing'
    && (field.blankBehavior === 'leave_untouched' || proofOptions.signingBlankMode === 'keep_token');
}

function buildFieldLookup(pin: OriginalContractTemplatePin, report: TemplateReadinessReport) {
  const bodyFields = new Map<number, ExpectedFieldMeta[]>();
  const bodyPlaces = new Map<number, ConcretePinnedPlace[]>();
  const nonRepeatTable = new Map<string, ExpectedFieldMeta[]>();
  const nonRepeatTablePlaces = new Map<string, ConcretePinnedPlace[]>();
  const nonKeptPinTokens = new Set<string>();
  const concreteKeptTokens = new Set<string>();
  type RowSpec = { table: number; rowIndex: number; seq: number; fields: TemplatePinField[] };
  const groups: Record<TemplateRepeatGroup, Map<number, RowSpec>> = { sov: new Map(), allowance: new Map() };

  for (const field of pin.fields) {
    const keepToken = isKeptSigningBlankField(field, report.proofOptions);
    const normalizedToken = normalizeLegalText(field.token);
    if (!keepToken && normalizedToken) nonKeptPinTokens.add(normalizedToken);

    const tMatch = tableLocRe.exec(field.loc);
    if (field.repeatGroup && field.repeatIndex !== undefined && tMatch) {
      const map = groups[field.repeatGroup];
      const spec = map.get(field.repeatIndex) ?? { table: Number(tMatch[1]), rowIndex: Number(tMatch[2]), seq: field.repeatIndex, fields: [] };
      spec.fields.push(field);
      map.set(field.repeatIndex, spec);
      continue;
    }
    const meta: ExpectedFieldMeta = {
      loc: field.loc,
      key: field.key,
      ...(field.label ? { label: field.label } : {}),
      cls: field.cls,
      dollarPrefixed: field.dollarPrefixed,
    };
    const bMatch = bodyLocRe.exec(field.loc);
    if (bMatch) {
      const pIdx = Number(bMatch[1]);
      const list = bodyFields.get(pIdx) ?? [];
      list.push(meta);
      bodyFields.set(pIdx, list);
      const placeList = bodyPlaces.get(pIdx) ?? [];
      placeList.push({
        loc: field.loc,
        key: field.key,
        order: Number(bMatch[2]),
        paragraphInCell: 0,
        normalizedToken,
        cls: field.cls,
        dollarPrefixed: field.dollarPrefixed,
        keepToken,
        isBlankedUnusedRow: false,
      });
      bodyPlaces.set(pIdx, placeList);
      if (keepToken && normalizedToken) concreteKeptTokens.add(normalizedToken);
    } else if (tMatch) {
      const t = Number(tMatch[1]);
      const r = Number(tMatch[2]);
      const c = Number(tMatch[3]);
      const order = Number(tMatch[4]);
      const key = `${t}:${r}:${c}`;
      const list = nonRepeatTable.get(key) ?? [];
      list.push(meta);
      nonRepeatTable.set(key, list);
      const placeKey = `${t}:${r}:${c}:${field.paragraphInCell}`;
      const placeList = nonRepeatTablePlaces.get(placeKey) ?? [];
      placeList.push({
        loc: field.loc,
        key: field.key,
        order,
        paragraphInCell: field.paragraphInCell,
        normalizedToken,
        cls: field.cls,
        dollarPrefixed: field.dollarPrefixed,
        keepToken,
        isBlankedUnusedRow: false,
      });
      nonRepeatTablePlaces.set(placeKey, placeList);
      if (keepToken && normalizedToken) concreteKeptTokens.add(normalizedToken);
    } else {
      fail('docx_digest_mismatch', 'template_fill_incomplete', `Pinned field "${field.key}" has unsupported address "${field.loc}".`, { loc: field.loc, field: field.key });
    }
  }

  const tableCellFields = new Map<string, ExpectedFieldMeta[]>();
  const tableCellPlaces = new Map<string, ConcretePinnedPlace[]>();
  const rowDeltas = new Map<number, { afterRow: number; delta: number }[]>();

  const repeatConfigs: { group: TemplateRepeatGroup; actualCount: number; specs: RowSpec[] }[] = [
    { group: 'sov' as const, actualCount: report.reconciliation.scheduleOfValues.length, specs: [...groups.sov.values()].sort((a, b) => a.seq - b.seq) },
    { group: 'allowance' as const, actualCount: report.reconciliation.allowances.length, specs: [...groups.allowance.values()].sort((a, b) => a.seq - b.seq) },
  ]
    .filter((cfg) => cfg.specs.length > 0)
    .sort((a, b) => a.specs[0]!.table - b.specs[0]!.table || a.specs[0]!.rowIndex - b.specs[0]!.rowIndex);

  for (const { group, actualCount, specs } of repeatConfigs) {
    const tableIdx = specs[0]!.table;
    const sampleCount = specs.length;
    const bySeq = new Map<number, readonly TemplatePinField[]>(specs.map((s) => {
      s.fields.sort((a, b) => {
        const am = tableLocRe.exec(a.loc);
        const bm = tableLocRe.exec(b.loc);
        return (am ? Number(am[3]) : 0) - (bm ? Number(bm[3]) : 0)
          || a.paragraphInCell - b.paragraphInCell
          || (am ? Number(am[4]) : 0) - (bm ? Number(bm[4]) : 0);
      });
      return [s.seq, s.fields] as const;
    }));

    const priorShift = (origRow: number) => {
      let shifted = origRow;
      for (const s of rowDeltas.get(tableIdx) ?? []) if (origRow > s.afterRow) shifted += s.delta;
      return shifted;
    };

    const active = group === 'allowance' && actualCount === 0
      ? (report.proofOptions.zeroAllowanceMode === 'none_row' ? 1 : 0)
      : actualCount;
    const removeUnused = report.proofOptions.unusedRowMode === 'remove'
      || (group === 'allowance' && actualCount === 0 && report.proofOptions.zeroAllowanceMode === 'remove');
    const finalCount = active > sampleCount ? active : removeUnused ? active : sampleCount;
    const delta = finalCount - sampleCount;

    const addRepeatRowPlaces = (i: number, isBlankedUnusedRow: boolean) => {
      const spec = specs[Math.min(i, sampleCount - 1)]!;
      const rowIdx = i < sampleCount
        ? priorShift(spec.rowIndex)
        : priorShift(specs[sampleCount - 1]!.rowIndex) + (i - sampleCount + 1);
      spec.fields.forEach((field, slot) => {
        const m = tableLocRe.exec(field.loc);
        if (!m) return;
        const cellIdx = Number(m[3]);
        const order = Number(m[4]);
        const derivedKey = deriveRepeatingKey(pin, bySeq, group, i + 1, slot);
        const keepToken = isKeptSigningBlankField(field, report.proofOptions);
        const normalizedToken = normalizeLegalText(field.token);
        if (!isBlankedUnusedRow) {
          const cellKey = `${tableIdx}:${rowIdx}:${cellIdx}`;
          const list = tableCellFields.get(cellKey) ?? [];
          list.push({
            loc: `T${tableIdx}.r${rowIdx}.c${cellIdx}`,
            key: derivedKey,
            ...(field.label ? { label: field.label } : {}),
            cls: field.cls,
            dollarPrefixed: field.dollarPrefixed,
            repeatGroup: group,
            repeatRowNumber: i + 1,
          });
          tableCellFields.set(cellKey, list);
        }
        const placeKey = `${tableIdx}:${rowIdx}:${cellIdx}:${field.paragraphInCell}`;
        const placeList = tableCellPlaces.get(placeKey) ?? [];
        placeList.push({
          loc: `T${tableIdx}.r${rowIdx}.c${cellIdx}#${order}`,
          key: derivedKey,
          order,
          paragraphInCell: field.paragraphInCell,
          normalizedToken,
          cls: field.cls,
          dollarPrefixed: field.dollarPrefixed,
          keepToken,
          isBlankedUnusedRow: isBlankedUnusedRow && !keepToken && field.cls !== 'blank_until_signing',
          repeatGroup: group,
          repeatRowNumber: i + 1,
        });
        tableCellPlaces.set(placeKey, placeList);
        if (keepToken && normalizedToken) concreteKeptTokens.add(normalizedToken);
      });
    };

    for (let i = 0; i < active; i += 1) addRepeatRowPlaces(i, false);
    if (!removeUnused && active < sampleCount) {
      for (let i = active; i < sampleCount; i += 1) addRepeatRowPlaces(i, true);
    }

    if (delta !== 0) {
      const list = rowDeltas.get(tableIdx) ?? [];
      list.push({ afterRow: specs[sampleCount - 1]!.rowIndex, delta });
      rowDeltas.set(tableIdx, list);
    }
  }

  for (const [key, metas] of nonRepeatTable) {
    const [t, rOrig, c] = key.split(':').map(Number) as [number, number, number];
    let r = rOrig;
    for (const s of rowDeltas.get(t) ?? []) if (rOrig > s.afterRow) r += s.delta;
    const next = tableCellFields.get(`${t}:${r}:${c}`) ?? [];
    next.push(...metas);
    tableCellFields.set(`${t}:${r}:${c}`, next);
  }
  for (const [key, places] of nonRepeatTablePlaces) {
    const [t, rOrig, c, pInCell] = key.split(':').map(Number) as [number, number, number, number];
    let r = rOrig;
    for (const s of rowDeltas.get(t) ?? []) if (rOrig > s.afterRow) r += s.delta;
    const next = tableCellPlaces.get(`${t}:${r}:${c}:${pInCell}`) ?? [];
    next.push(...places);
    tableCellPlaces.set(`${t}:${r}:${c}:${pInCell}`, next);
  }
  for (const list of bodyPlaces.values()) list.sort((a, b) => a.order - b.order);
  for (const list of tableCellPlaces.values()) list.sort((a, b) => a.order - b.order);

  const forbiddenTokens: string[] = [];
  const sharedTokens: string[] = [];
  for (const tok of nonKeptPinTokens) {
    if (concreteKeptTokens.has(tok)) sharedTokens.push(tok);
    else forbiddenTokens.push(tok);
  }
  forbiddenTokens.sort();
  sharedTokens.sort();
  const keptTokens = [...concreteKeptTokens].sort();

  // Scan the filled DOCX for all shared tokens AND any all-replaced forbidden token that is a strict
  // substring of a kept token (so longer kept tokens never mask an unfilled shorter forbidden token).
  const docScanSet = new Set<string>(sharedTokens);
  for (const forbidden of forbiddenTokens) {
    if (keptTokens.some((kept) => kept.length > forbidden.length && kept.includes(forbidden))) {
      docScanSet.add(forbidden);
    }
  }
  const docScanTokens = [...docScanSet].sort();

  return {
    bodyFields,
    tableCellFields,
    bodyPlaces,
    tableCellPlaces,
    forbiddenTokens,
    sharedTokens,
    keptTokens,
    docScanTokens,
  };
}

function verifyParagraphSharedTokens(
  raw: string,
  places: readonly ConcretePinnedPlace[],
  containerLabel: string,
  docScanTokens: readonly string[],
  docScanTokenSet: ReadonlySet<string>,
  resolvedValues: Readonly<Record<string, string>>,
): void {
  if (docScanTokens.length === 0) return;
  const rawLines = raw.split('\n').map(normalizeLegalText);

  // 1. Verify zero unreplaced occurrences of any scanned token remain outside this paragraph's exact kept places.
  const maskBudgets = new Map<string, number>();
  for (const place of places) {
    if (place.keepToken && place.normalizedToken) {
      maskBudgets.set(place.normalizedToken, (maskBudgets.get(place.normalizedToken) ?? 0) + 1);
    } else if (
      !place.keepToken
      && !place.isBlankedUnusedRow
      && place.cls === 'blank_until_signing'
      && docScanTokens.some((tok) => tok.length < defaultRuledBlank.length && defaultRuledBlank.includes(tok))
    ) {
      maskBudgets.set(defaultRuledBlank, (maskBudgets.get(defaultRuledBlank) ?? 0) + 1);
    }
  }
  const maskEntries = [...maskBudgets.entries()].sort((a, b) => b[0].length - a[0].length);
  const residualLines = [...rawLines];
  for (const [tok, budget] of maskEntries) {
    let remaining = budget;
    for (let li = 0; li < residualLines.length && remaining > 0; li += 1) {
      let line = residualLines[li]!;
      let pos = 0;
      while (remaining > 0) {
        const at = line.indexOf(tok, pos);
        if (at < 0) break;
        line = `${line.slice(0, at)}${pageNumberPlaceholder}${line.slice(at + tok.length)}`;
        pos = at + 1;
        remaining -= 1;
      }
      residualLines[li] = line;
    }
  }
  for (const scanTok of docScanTokens) {
    for (const line of residualLines) {
      if (line.includes(scanTok)) {
        const nonKeptPlace = places.find((p) => !p.keepToken && p.normalizedToken === scanTok);
        const targetLoc = nonKeptPlace?.loc ?? containerLabel;
        fail(
          'rendered_agreement_pdf_incomplete',
          'unreplaced_template_token',
          `Unreplaced template placeholder ${scanTok} remains in filled DOCX at ${targetLoc}.`,
          {
            token: scanTok,
            loc: targetLoc,
            ...(nonKeptPlace
              ? {
                  field: nonKeptPlace.key,
                  ...(nonKeptPlace.repeatGroup ? { repeatGroup: nonKeptPlace.repeatGroup, repeatRowNumber: nonKeptPlace.repeatRowNumber } : {}),
                }
              : {}),
          },
        );
      }
    }
  }

  // 2. For any paragraph holding a scanned token place, verify every concrete place's verified fill or kept token in order.
  if (!places.some((p) => docScanTokenSet.has(p.normalizedToken))) return;

  let lineIdx = 0;
  let charIdx = 0;
  const advanceMatch = (needle: string, requireNextLine: boolean): boolean => {
    const startLine = requireNextLine ? lineIdx + 1 : lineIdx;
    for (let li = startLine; li < rawLines.length; li += 1) {
      const from = li === lineIdx && !requireNextLine ? charIdx : 0;
      const at = rawLines[li]!.indexOf(needle, from);
      if (at >= 0) {
        lineIdx = li;
        charIdx = at + needle.length;
        return true;
      }
    }
    return false;
  };

  for (const place of places) {
    if (place.keepToken) {
      if (!advanceMatch(place.normalizedToken, false)) {
        fail(
          'docx_digest_mismatch',
          'template_fill_incomplete',
          `Expected kept signing-blank token ${place.normalizedToken} at ${place.loc} is missing or out of order in filled DOCX.`,
          {
            loc: place.loc,
            field: place.key,
            token: place.normalizedToken,
            ...(place.repeatGroup ? { repeatGroup: place.repeatGroup, repeatRowNumber: place.repeatRowNumber } : {}),
          },
        );
      }
      continue;
    }
    if (place.isBlankedUnusedRow) continue;
    if (place.cls === 'blank_until_signing') {
      const expectedBlank = place.dollarPrefixed ? `$${defaultRuledBlank}` : defaultRuledBlank;
      if (!advanceMatch(expectedBlank, false)) {
        fail(
          'docx_digest_mismatch',
          'template_fill_incomplete',
          `Expected signing blank replacement at ${place.loc} is missing or out of order in filled DOCX.`,
          {
            loc: place.loc,
            field: place.key,
            token: place.normalizedToken,
            ...(place.repeatGroup ? { repeatGroup: place.repeatGroup, repeatRowNumber: place.repeatRowNumber } : {}),
          },
        );
      }
      continue;
    }

    const resolved = Object.hasOwn(resolvedValues, place.key) ? resolvedValues[place.key] : undefined;
    if (resolved === undefined || resolved.trim().length === 0) {
      fail(
        'docx_digest_mismatch',
        'template_fill_incomplete',
        `Required pinned non-signing place "${place.key}" at ${place.loc} has no resolved value.`,
        {
          loc: place.loc,
          field: place.key,
          token: place.normalizedToken,
          ...(place.repeatGroup ? { repeatGroup: place.repeatGroup, repeatRowNumber: place.repeatRowNumber } : {}),
        },
      );
    }
    const expLines = resolved.split(/\r?\n/).map(normalizeLegalText).filter(Boolean);
    if (
      docScanTokenSet.has(place.normalizedToken)
      && (normalizeLegalText(resolved).includes(place.normalizedToken) || expLines.some((l) => l.includes(place.normalizedToken)))
    ) {
      fail(
        'rendered_agreement_pdf_incomplete',
        'unreplaced_template_token',
        `Resolved value for non-kept place "${place.key}" at ${place.loc} contains unreplaced placeholder ${place.normalizedToken}.`,
        {
          token: place.normalizedToken,
          loc: place.loc,
          field: place.key,
          ...(place.repeatGroup ? { repeatGroup: place.repeatGroup, repeatRowNumber: place.repeatRowNumber } : {}),
        },
      );
    }
    if (expLines.length === 0) {
      fail(
        'docx_digest_mismatch',
        'template_fill_incomplete',
        `Required pinned non-signing place "${place.key}" at ${place.loc} normalized to empty text.`,
        { loc: place.loc, field: place.key, token: place.normalizedToken },
      );
    }
    if (place.dollarPrefixed) expLines[0] = `$${expLines[0]!}`;
    for (let ei = 0; ei < expLines.length; ei += 1) {
      if (!advanceMatch(expLines[ei]!, ei > 0)) {
        fail(
          'docx_digest_mismatch',
          'template_fill_incomplete',
          `Filled DOCX at ${place.loc} does not contain the verified bound value for "${place.key}".`,
          {
            loc: place.loc,
            field: place.key,
            token: place.normalizedToken,
            ...(place.repeatGroup ? { repeatGroup: place.repeatGroup, repeatRowNumber: place.repeatRowNumber } : {}),
          },
        );
      }
    }
  }
}

/** Extract the authoritative expected verification spine directly from `filledDocxBytes` + `pin` + `report`. */
export function extractDocxVerificationPlan(
  filledDocxBytes: Uint8Array,
  pin: OriginalContractTemplatePin,
  report: TemplateReadinessReport,
  codecs: Pick<RawDeflateCodecs, 'inflateRaw'>,
  limits?: DocxZipLimits,
): DocxVerificationPlan {
  let parts;
  try {
    parts = readDocxZip(filledDocxBytes, limits);
  } catch (error) {
    fail('docx_digest_mismatch', 'template_fill_incomplete', error instanceof DocxZipError ? error.message : 'Filled DOCX archive could not be read.');
  }

  const readXml = (name: string): string | undefined => {
    const part = parts.find((p) => p.name === name);
    if (!part) return undefined;
    try { return utf8Decode.decode(extractZipPart(part, codecs, limits)); }
    catch { fail('docx_digest_mismatch', 'template_fill_incomplete', `Filled DOCX entry "${name}" could not be decoded.`); }
  };

  const docXml = readXml('word/document.xml');
  if (!docXml) fail('docx_digest_mismatch', 'template_fill_incomplete', 'Filled DOCX archive is missing word/document.xml.');
  assertNoUnsupportedCompanionParts(parts, readXml);
  const capsStyles = parseCapsStyles(readXml('word/styles.xml'));
  const rels = parseDocumentRelationships(readXml('word/_rels/document.xml.rels'));

  const docRootStart = docXml.indexOf('<w:document');
  if (docRootStart < 0) fail('docx_digest_mismatch', 'template_fill_incomplete', 'Filled DOCX word/document.xml is missing <w:document>.');
  const docRootSpan = findElementSpan(docXml, 'w:document', docRootStart);
  let bodySpan: Span | undefined;
  for (const rootChild of directChildren(docXml, docRootSpan)) {
    if (rootChild.tag === 'w:body') {
      if (bodySpan) failUnsupportedStructure('word/document.xml', 'w:document', 'w:body', 'Filled DOCX word/document.xml contains multiple <w:body> elements.');
      bodySpan = rootChild.span;
    } else if (rootChild.tag === 'w:background') {
      if (directChildren(docXml, rootChild.span).length > 0) {
        failUnsupportedStructure('word/document.xml', 'w:background', directChildren(docXml, rootChild.span)[0]!.tag);
      }
    } else {
      failUnsupportedStructure('word/document.xml', 'w:document', rootChild.tag);
    }
  }
  if (!bodySpan) fail('docx_digest_mismatch', 'template_fill_incomplete', 'Filled DOCX word/document.xml is missing <w:body>.');

  const referencedHeaders = new Set<string>();
  const referencedFooters = new Set<string>();
  let pageWidthPt = usLetterWidthPt;
  let pageHeightPt = usLetterHeightPt;
  const marginsPt = { top: 72, right: 72, bottom: 72, left: 72, header: 36, footer: 36 };
  const bodyChildren = directChildren(docXml, bodySpan);

  for (const child of bodyChildren) {
    if (child.tag === 'w:sectPr') {
      assertNoTrackedPropChanges(docXml, child.span, 'w:sectPr', 'word/document.xml');
      collectSectPrHeaderFooterRefs(docXml, child.span, rels, referencedHeaders, referencedFooters);
      const sectXml = docXml.slice(child.span.start, child.span.end);
      const pgSz = /<w:pgSz\b[^>]*>/.exec(sectXml)?.[0];
      if (pgSz) {
        const w = Number(readAttr(pgSz, 'w:w'));
        const h = Number(readAttr(pgSz, 'w:h'));
        if (Number.isFinite(w) && w > 0) pageWidthPt = w / 20;
        if (Number.isFinite(h) && h > 0) pageHeightPt = h / 20;
      }
      const pgMar = /<w:pgMar\b[^>]*>/.exec(sectXml)?.[0];
      if (pgMar) {
        for (const key of ['top', 'right', 'bottom', 'left', 'header', 'footer'] as const) {
          const val = Number(readAttr(pgMar, `w:${key}`));
          if (Number.isFinite(val) && val >= 0) marginsPt[key] = val / 20;
        }
      }
    } else if (child.tag !== 'w:p' && child.tag !== 'w:tbl' && !safeAnchorTags.has(child.tag)) {
      failUnsupportedStructure('word/document.xml', 'w:body', child.tag);
    }
  }

  const {
    bodyFields,
    tableCellFields,
    bodyPlaces,
    tableCellPlaces,
    forbiddenTokens,
    sharedTokens,
    keptTokens,
    docScanTokens,
  } = buildFieldLookup(pin, report);
  const docScanTokenSet = new Set(docScanTokens);
  const visitedBodyPlaces = new Set<number>();
  const visitedCellPlaces = new Set<string>();
  const blocks: ExpectedDocxBlock[] = [];
  let pIdx = 0;
  let tIdx = 0;
  const bodyParaCtx: ParagraphParseContext = {
    partName: 'word/document.xml',
    role: 'body',
    rels,
    headerPartNames: referencedHeaders,
    footerPartNames: referencedFooters,
  };

  const collectCellParagraphs = (xml: string, container: Span, tableIndex: number, rowIndex: number, cellIndex: number): string[] => {
    const texts: string[] = [];
    let directParaIdx = 0;
    const walkCell = (c: Span, isDirectCell: boolean) => {
      for (const child of directChildren(xml, c)) {
        if (safeAnchorTags.has(child.tag)) continue;
        if (child.tag === 'w:tcPr') {
          assertNoTrackedPropChanges(xml, child.span, 'w:tcPr', 'word/document.xml');
          continue;
        }
        if (child.tag === 'w:p') {
          const { display, raw } = extractParagraphTextPair(xml.slice(child.span.start, child.span.end), capsStyles, bodyParaCtx);
          if (isDirectCell) {
            const pInCell = directParaIdx++;
            const placeKey = `${tableIndex}:${rowIndex}:${cellIndex}:${pInCell}`;
            visitedCellPlaces.add(placeKey);
            verifyParagraphSharedTokens(
              raw,
              tableCellPlaces.get(placeKey) ?? [],
              `T${tableIndex}.r${rowIndex}.c${cellIndex}`,
              docScanTokens,
              docScanTokenSet,
              report.resolvedValues,
            );
          } else {
            verifyParagraphSharedTokens(
              raw,
              [],
              `T${tableIndex}.r${rowIndex}.c${cellIndex}`,
              docScanTokens,
              docScanTokenSet,
              report.resolvedValues,
            );
          }
          texts.push(display);
          continue;
        }
        if (child.tag === 'w:tbl') {
          for (const tblChild of directChildren(xml, child.span)) {
            if (safeAnchorTags.has(tblChild.tag)) continue;
            if (tblChild.tag === 'w:tblPr' || tblChild.tag === 'w:tblGrid') {
              assertNoTrackedPropChanges(xml, tblChild.span, tblChild.tag, 'word/document.xml');
              continue;
            }
            if (tblChild.tag !== 'w:tr') failUnsupportedStructure('word/document.xml', 'w:tbl', tblChild.tag);
            for (const trChild of directChildren(xml, tblChild.span)) {
              if (safeAnchorTags.has(trChild.tag) || trChild.tag === 'w:tblPrEx') continue;
              if (trChild.tag === 'w:trPr') {
                assertNoTrackedPropChanges(xml, trChild.span, 'w:trPr', 'word/document.xml');
                continue;
              }
              if (trChild.tag !== 'w:tc') failUnsupportedStructure('word/document.xml', 'w:tr', trChild.tag);
              walkCell(trChild.span, false);
            }
          }
          continue;
        }
        failUnsupportedStructure('word/document.xml', 'w:tc', child.tag);
      }
    };
    walkCell(container, true);
    return texts;
  };

  for (const child of bodyChildren) {
    if (child.tag !== 'w:p' && child.tag !== 'w:tbl') continue;
    if (child.tag === 'w:p') {
      const idx = pIdx++;
      const { display, raw } = extractParagraphTextPair(docXml.slice(child.span.start, child.span.end), capsStyles, bodyParaCtx);
      visitedBodyPlaces.add(idx);
      verifyParagraphSharedTokens(
        raw,
        bodyPlaces.get(idx) ?? [],
        `P${idx}`,
        docScanTokens,
        docScanTokenSet,
        report.resolvedValues,
      );
      const lines = toExpectedLines([display]);
      if (lines.length > 0) blocks.push({ kind: 'paragraph', paragraphIndex: idx, lines, fields: bodyFields.get(idx) ?? [] });
    } else {
      const idx = tIdx++;
      const tblXml = docXml.slice(child.span.start, child.span.end);
      const tblChildren = directChildren(tblXml, { start: 0, end: tblXml.length });
      const rowEls: { tag: string; span: Span }[] = [];
      for (const tc of tblChildren) {
        if (safeAnchorTags.has(tc.tag)) continue;
        if (tc.tag === 'w:tblPr' || tc.tag === 'w:tblGrid') {
          assertNoTrackedPropChanges(tblXml, tc.span, tc.tag, 'word/document.xml');
          continue;
        }
        if (tc.tag !== 'w:tr') failUnsupportedStructure('word/document.xml', 'w:tbl', tc.tag);
        rowEls.push(tc);
      }
      let maxCols = 0;
      const rows: ExpectedDocxRow[] = rowEls.map((rowEl, rIdx) => {
        const rowXml = tblXml.slice(rowEl.span.start, rowEl.span.end);
        const rowChildren = directChildren(rowXml, { start: 0, end: rowXml.length });
        let trPrXml = '';
        const cellEls: { tag: string; span: Span }[] = [];
        for (const rc of rowChildren) {
          if (safeAnchorTags.has(rc.tag) || rc.tag === 'w:tblPrEx') continue;
          if (rc.tag === 'w:trPr') {
            assertNoTrackedPropChanges(rowXml, rc.span, 'w:trPr', 'word/document.xml');
            trPrXml = rowXml.slice(rc.span.start, rc.span.end);
            continue;
          }
          if (rc.tag !== 'w:tc') failUnsupportedStructure('word/document.xml', 'w:tr', rc.tag);
          cellEls.push(rc);
        }
        let gridCol = 0;
        const cells: ExpectedDocxCell[] = cellEls.map((cellEl, cIdx) => {
          const cellXml = rowXml.slice(cellEl.span.start, cellEl.span.end);
          const tcPr = directChildren(cellXml, { start: 0, end: cellXml.length }, ['w:tcPr'])[0];
          const tcPrXml = tcPr ? cellXml.slice(tcPr.span.start, tcPr.span.end) : '';
          const gsMatch = /<w:gridSpan\b[^>]*>/.exec(tcPrXml)?.[0];
          const parsedSpan = gsMatch ? Number(readAttr(gsMatch, 'w:val')) : 1;
          const gridSpan = Number.isSafeInteger(parsedSpan) && parsedSpan >= 1 ? parsedSpan : 1;
          const vmMatch = /<w:vMerge\b[^>]*>/.exec(tcPrXml)?.[0];
          const vMerge = vmMatch ? (readAttr(vmMatch, 'w:val') === 'restart' ? 'restart' : 'continue') : null;
          const gridColStart = gridCol;
          const gridColEnd = gridCol + gridSpan;
          gridCol = gridColEnd;
          return {
            cellIndex: cIdx,
            gridColStart,
            gridColEnd,
            gridSpan,
            vMerge,
            lines: toExpectedLines(collectCellParagraphs(cellXml, { start: 0, end: cellXml.length }, idx, rIdx, cIdx)),
            fields: tableCellFields.get(`${idx}:${rIdx}:${cIdx}`) ?? [],
          };
        });
        if (gridCol > maxCols) maxCols = gridCol;
        return { rowIndex: rIdx, isHeaderRow: flagOn(trPrXml, 'w:tblHeader'), cantSplit: flagOn(trPrXml, 'w:cantSplit'), cells };
      });
      blocks.push({ kind: 'table', tableIndex: idx, gridColumnCount: maxCols, rows });
    }
  }

  if (docScanTokens.length > 0) {
    for (const [paraIdx, places] of bodyPlaces) {
      if (visitedBodyPlaces.has(paraIdx)) continue;
      const missing = places.find((p) => docScanTokenSet.has(p.normalizedToken));
      if (missing) {
        fail(
          'docx_digest_mismatch',
          'template_fill_incomplete',
          `Pinned body paragraph P${paraIdx} for "${missing.key}" (${missing.loc}) is missing from filled DOCX.`,
          { loc: missing.loc, field: missing.key, token: missing.normalizedToken },
        );
      }
    }
    for (const [placeKey, places] of tableCellPlaces) {
      if (visitedCellPlaces.has(placeKey)) continue;
      const missing = places.find((p) => docScanTokenSet.has(p.normalizedToken));
      if (missing) {
        fail(
          'docx_digest_mismatch',
          'template_fill_incomplete',
          `Pinned table cell paragraph for "${missing.key}" (${missing.loc}) is missing from filled DOCX.`,
          {
            loc: missing.loc,
            field: missing.key,
            token: missing.normalizedToken,
            ...(missing.repeatGroup ? { repeatGroup: missing.repeatGroup, repeatRowNumber: missing.repeatRowNumber } : {}),
          },
        );
      }
    }
  }

  const verifyHeaderFooterRaw = (raw: string, partName: string) => {
    verifyParagraphSharedTokens(raw, [], partName, docScanTokens, docScanTokenSet, report.resolvedValues);
  };
  const headerParts: ExpectedHeaderFooterPart[] = [];
  for (const partName of [...referencedHeaders].sort()) {
    const xml = readXml(partName);
    if (!xml) fail('docx_digest_mismatch', 'template_fill_incomplete', `Filled DOCX is missing referenced header part "${partName}".`);
    const parsed = extractHeaderFooterPart(partName, 'header', xml, capsStyles, verifyHeaderFooterRaw);
    if (parsed.lines.length > 0) headerParts.push(parsed);
  }
  const footerParts: ExpectedHeaderFooterPart[] = [];
  for (const partName of [...referencedFooters].sort()) {
    const xml = readXml(partName);
    if (!xml) fail('docx_digest_mismatch', 'template_fill_incomplete', `Filled DOCX is missing referenced footer part "${partName}".`);
    const parsed = extractHeaderFooterPart(partName, 'footer', xml, capsStyles, verifyHeaderFooterRaw);
    if (parsed.lines.length > 0) footerParts.push(parsed);
  }
  const headerPhrases = headerParts.flatMap((hp) => hp.lines.map((l) => l.template.replaceAll(pageNumberPlaceholder, '#')));
  const footerPhrases = footerParts.flatMap((fp) => fp.lines.map((l) => l.template.replaceAll(pageNumberPlaceholder, '#')));

  return {
    filledDocxSha256: sha256HexBytes(filledDocxBytes),
    pageWidthPt,
    pageHeightPt,
    marginsPt,
    headerParts,
    footerParts,
    headerPhrases,
    footerPhrases,
    forbiddenTokens,
    sharedTokens,
    keptTokens,
    blocks,
  };
}

// ---------------------------------------------------------------------------
// Evidence validation, visibility enforcement, tokenization, header isolation
// ---------------------------------------------------------------------------

type PdfToken = {
  id: number;
  pageIndex: number;
  text: string;
  bbox: PdfRect;
  artifactRole?: 'header' | 'footer' | 'other';
  coreRejectedSpanId?: number;
};

type RejectedDiag = {
  pageIndex: number;
  normalized: string;
  bbox: PdfRect;
  reason: PdfSpanRejectionReason;
};

type CoreRejectedVisibleSpan = {
  id: number;
  pageIndex: number;
  normalized: string;
  bbox: PdfRect;
  reason: PdfSpanRejectionReason;
};

const potentiallyVisibleRejectionReasons: ReadonlySet<PdfSpanRejectionReason> = new Set([
  'microscopic',
  'clipped',
  'off_page',
  'below_printable_body',
]);

function isCoreRejectedSpanPotentiallyVisible(
  span: PdfEvidenceSpan,
  reason: PdfSpanRejectionReason,
  pageW: number,
  pageH: number,
): boolean {
  if (!potentiallyVisibleRejectionReasons.has(reason)) return false;
  if (span.rasterVisible === false) return false;
  if (span.colorLuminance > maxWhiteLum && span.hasDarkBackground !== true && span.rasterVisible !== true) return false;
  if (span.bbox.x1 <= 0 || span.bbox.y1 <= 0 || span.bbox.x0 >= pageW || span.bbox.y0 >= pageH) return false;
  return true;
}

function isFiniteRect(rect: unknown): rect is PdfRect {
  if (!rect || typeof rect !== 'object') return false;
  const r = rect as Record<string, unknown>;
  return typeof r.x0 === 'number' && Number.isFinite(r.x0)
    && typeof r.y0 === 'number' && Number.isFinite(r.y0)
    && typeof r.x1 === 'number' && Number.isFinite(r.x1)
    && typeof r.y1 === 'number' && Number.isFinite(r.y1)
    && r.x0 <= r.x1 + 0.01 && r.y0 <= r.y1 + 0.01;
}

type EvidenceValidationCounters = {
  totalSpans: number;
  totalRejectedSpans: number;
  totalChars: number;
  totalTokens: number;
};

function validateEvidenceSpan(
  span: unknown,
  capabilities: RenderedPdfTextEvidence['capabilities'],
  pageIdx: number,
  counters: EvidenceValidationCounters,
): asserts span is PdfEvidenceSpan {
  if (!span || typeof span !== 'object') {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence on page ${pageIdx + 1} contains a non-object span.`, { page: pageIdx + 1 });
  }
  const s = span as Record<string, unknown>;
  if (typeof s.text !== 'string') {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} is missing string text.`, { page: pageIdx + 1 });
  }
  if (s.text.length > maxEvidenceSpanTextLength) {
    fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Evidence span text length on page ${pageIdx + 1} exceeds ${maxEvidenceSpanTextLength} characters.`, { page: pageIdx + 1, length: s.text.length });
  }
  counters.totalChars += s.text.length;
  if (counters.totalChars > maxEvidenceTotalChars) {
    fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Total evidence character count exceeds ${maxEvidenceTotalChars}.`, { page: pageIdx + 1, totalChars: counters.totalChars });
  }
  if (!isFiniteRect(s.bbox)) {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} has invalid bbox.`, { page: pageIdx + 1 });
  }
  if (typeof s.fontSizePt !== 'number' || !Number.isFinite(s.fontSizePt) || s.fontSizePt <= 0) {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} has invalid fontSizePt.`, { page: pageIdx + 1 });
  }
  // Explicit typed visibility fields required whenever visibilityAware: true (never filled optimistically).
  if (typeof s.renderMode !== 'number' || !Number.isSafeInteger(s.renderMode) || s.renderMode < 0 || s.renderMode > 7) {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} is missing integer renderMode (0..7) required for visibilityAware evidence.`, { page: pageIdx + 1, missingOrInvalidField: 'renderMode' });
  }
  if (typeof s.opacity !== 'number' || !Number.isFinite(s.opacity) || s.opacity < 0 || s.opacity > 1) {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} is missing numeric opacity [0..1] required for visibilityAware evidence.`, { page: pageIdx + 1, missingOrInvalidField: 'opacity' });
  }
  if (typeof s.colorLuminance !== 'number' || !Number.isFinite(s.colorLuminance) || s.colorLuminance < 0 || s.colorLuminance > 1) {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} is missing numeric colorLuminance [0..1] required for visibilityAware evidence.`, { page: pageIdx + 1, missingOrInvalidField: 'colorLuminance' });
  }
  if (s.hasDarkBackground !== undefined && typeof s.hasDarkBackground !== 'boolean') {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} has non-boolean hasDarkBackground.`, { page: pageIdx + 1, missingOrInvalidField: 'hasDarkBackground' });
  }
  // Explicit typed clip verdict required whenever clipAware: true.
  if (typeof s.clipped !== 'boolean') {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} is missing boolean clipped required for clipAware evidence.`, { page: pageIdx + 1, missingOrInvalidField: 'clipped' });
  }
  if (s.clipBox !== undefined && !isFiniteRect(s.clipBox)) {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} has invalid clipBox.`, { page: pageIdx + 1, missingOrInvalidField: 'clipBox' });
  }
  // Explicit typed rasterVisible boolean required on every span whenever rasterVisibilityVerified: true.
  if (capabilities.rasterVisibilityVerified === true) {
    if (typeof s.rasterVisible !== 'boolean') {
      fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} is missing boolean rasterVisible required when rasterVisibilityVerified is true.`, { page: pageIdx + 1, missingOrInvalidField: 'rasterVisible' });
    }
  } else if (s.rasterVisible !== undefined && typeof s.rasterVisible !== 'boolean') {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} has non-boolean rasterVisible.`, { page: pageIdx + 1, missingOrInvalidField: 'rasterVisible' });
  }
  if (s.artifactRole !== undefined && s.artifactRole !== 'header' && s.artifactRole !== 'footer' && s.artifactRole !== 'other') {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} has invalid artifactRole.`, { page: pageIdx + 1, missingOrInvalidField: 'artifactRole' });
  }
  if (s.words !== undefined) {
    if (!Array.isArray(s.words)) {
      fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} has non-array words.`, { page: pageIdx + 1 });
    }
    if (s.words.length > maxEvidenceWordsPerSpan) {
      fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Evidence span word count on page ${pageIdx + 1} exceeds ${maxEvidenceWordsPerSpan}.`, { page: pageIdx + 1, wordCount: s.words.length });
    }
    for (const w of s.words) {
      if (!w || typeof w !== 'object' || typeof (w as Record<string, unknown>).text !== 'string' || !isFiniteRect((w as Record<string, unknown>).bbox)) {
        fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span on page ${pageIdx + 1} contains a malformed word entry.`, { page: pageIdx + 1 });
      }
      const wt = (w as { text: string }).text;
      if (wt.length > maxEvidenceSpanTextLength) {
        fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Evidence word text length on page ${pageIdx + 1} exceeds ${maxEvidenceSpanTextLength}.`, { page: pageIdx + 1, length: wt.length });
      }
      counters.totalChars += wt.length;
      if (counters.totalChars > maxEvidenceTotalChars) {
        fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Total evidence character count exceeds ${maxEvidenceTotalChars}.`, { page: pageIdx + 1, totalChars: counters.totalChars });
      }
    }
  }
}

function spanRejectionReason(span: PdfEvidenceSpan, pageW: number, pageH: number, printableBottomPt: number): PdfSpanRejectionReason | null {
  if (span.renderMode === 3 || span.renderMode === 7) return 'invisible_render_mode';
  if (span.opacity <= minOpacity) return 'transparent';
  if (span.fontSizePt < minFontSizePt) return 'microscopic';
  if (span.clipped) return 'clipped';
  if (span.clipBox) {
    const { bbox: b, clipBox: c } = span;
    if (b.x0 < c.x0 - clipProtrudeTolPt || b.y0 < c.y0 - clipProtrudeTolPt || b.x1 > c.x1 + clipProtrudeTolPt || b.y1 > c.y1 + clipProtrudeTolPt) {
      return 'clipped';
    }
  }
  if (span.bbox.x0 < -0.5 || span.bbox.y0 < -0.5 || span.bbox.x1 > pageW + 0.5 || span.bbox.y1 > pageH + 0.5) return 'off_page';
  if (span.rasterVisible === false) return 'hidden_in_raster';
  if (span.colorLuminance > maxWhiteLum && span.hasDarkBackground !== true && span.rasterVisible !== true) {
    return 'white_on_white';
  }
  if (span.artifactRole !== 'footer' && span.bbox.y1 > printableBottomPt) return 'below_printable_body';
  return null;
}

function spanToWordBoxes(span: PdfEvidenceSpan): PdfEvidenceWordBox[] {
  if (Array.isArray(span.words) && span.words.length > 0) {
    const out: PdfEvidenceWordBox[] = [];
    for (const w of span.words) {
      const norm = normalizeLegalText(w.text);
      if (!norm) continue;
      for (const piece of norm.split(' ')) {
        if (!piece) continue;
        if (out.length >= maxEvidenceWordsPerSpan) {
          fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Tokenized word count for a single span exceeds ${maxEvidenceWordsPerSpan}.`);
        }
        out.push({ text: piece, bbox: w.bbox });
      }
    }
    return out;
  }
  const words = normalizeLegalText(span.text).split(' ').filter(Boolean);
  if (words.length > maxEvidenceWordsPerSpan) {
    fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Tokenized word count for a single span exceeds ${maxEvidenceWordsPerSpan}.`, { wordCount: words.length });
  }
  if (words.length <= 1) return words.length === 1 ? [{ text: words[0]!, bbox: span.bbox }] : [];
  const totalChars = words.reduce((s, w) => s + w.length, 0) + (words.length - 1);
  const width = Math.max(0, span.bbox.x1 - span.bbox.x0);
  let cursor = 0;
  return words.map((w) => {
    const box: PdfRect = {
      x0: span.bbox.x0 + width * (cursor / Math.max(1, totalChars)),
      y0: span.bbox.y0,
      x1: span.bbox.x0 + width * ((cursor + w.length) / Math.max(1, totalChars)),
      y1: span.bbox.y1,
    };
    cursor += w.length + 1;
    return { text: w, bbox: box };
  });
}

/** Deterministic, strictly transitive reading-order sort via visual-line sweep clustering. */
function sortReadingOrder(tokens: readonly PdfToken[]): PdfToken[] {
  const byY = [...tokens].sort((a, b) => a.pageIndex - b.pageIndex || a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0 || a.id - b.id);
  const ordered: PdfToken[] = [];
  let line: PdfToken[] = [];
  let linePage = -1;
  let lineAnchorY = -Infinity;
  const flush = () => {
    if (line.length === 0) return;
    line.sort((a, b) => a.bbox.x0 - b.bbox.x0 || a.bbox.y0 - b.bbox.y0 || a.id - b.id);
    ordered.push(...line);
    line = [];
  };
  for (const tok of byY) {
    if (line.length === 0 || tok.pageIndex !== linePage || tok.bbox.y0 - lineAnchorY > lineMergeTolPt) {
      flush();
      linePage = tok.pageIndex;
      lineAnchorY = tok.bbox.y0;
    }
    line.push(tok);
  }
  flush();
  return ordered;
}

function matchesHeaderFooterPattern(
  pattern: ExpectedHeaderFooterLinePattern,
  candidateText: string,
  maxExpectedPageNum: number,
): boolean {
  if (!pattern.hasPageNumberField) return candidateText === pattern.template;
  const literalParts = pattern.template.split(pageNumberPlaceholder);
  const escaped = literalParts.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`^${escaped.join('(\\d+)')}$`);
  const match = re.exec(candidateText);
  if (!match) return false;
  for (let i = 1; i < match.length; i += 1) {
    const n = Number(match[i]);
    if (!Number.isSafeInteger(n) || n < 1 || n > maxExpectedPageNum) return false;
  }
  return true;
}

type VisualLine = { pageIndex: number; y0: number; y1: number; text: string; tokens: PdfToken[] };

function matchPartToZoneLines(
  part: ExpectedHeaderFooterPart,
  zoneLines: readonly VisualLine[],
  maxExpectedPageNum: number,
): Set<number> {
  const matched = new Set<number>();
  let cursor = 0;
  for (const pat of part.lines) {
    let found = false;
    for (let i = cursor; i < zoneLines.length; i += 1) {
      let combined = '';
      const maxWrapLines = Math.min(4, zoneLines.length - i);
      for (let spanLen = 0; spanLen < maxWrapLines; spanLen += 1) {
        combined = spanLen === 0 ? zoneLines[i]!.text : `${combined} ${zoneLines[i + spanLen]!.text}`;
        if (matchesHeaderFooterPattern(pat, combined, maxExpectedPageNum)) {
          for (let k = i; k <= i + spanLen; k += 1) matched.add(k);
          cursor = i + spanLen + 1;
          found = true;
          break;
        }
      }
      if (found) break;
    }
  }
  return matched;
}

function buildVisualLines(tokens: readonly PdfToken[]): VisualLine[] {
  const lines: VisualLine[] = [];
  for (const tok of sortReadingOrder(tokens)) {
    const line = lines.find((l) => Math.abs(l.y0 - tok.bbox.y0) <= lineMergeTolPt);
    if (line) {
      line.tokens.push(tok);
      line.y0 = Math.min(line.y0, tok.bbox.y0);
      line.y1 = Math.max(line.y1, tok.bbox.y1);
    } else {
      lines.push({ pageIndex: tok.pageIndex, y0: tok.bbox.y0, y1: tok.bbox.y1, text: '', tokens: [tok] });
    }
  }
  for (const l of lines) {
    l.tokens.sort((a, b) => a.bbox.x0 - b.bbox.x0 || a.id - b.id);
    l.text = l.tokens.map((t) => t.text).join(' ');
  }
  lines.sort((a, b) => a.y0 - b.y0);
  return lines;
}

function isolateHeadersFooters(
  pagesTokens: readonly (readonly PdfToken[])[],
  plan: DocxVerificationPlan,
  pageHeights: readonly number[],
  belowPrintableTokensByPage: readonly (readonly PdfToken[])[] = [],
): {
  bodyTokens: PdfToken[];
  headerFooterTokens: PdfToken[];
  isolatedLineCount: number;
  isolatedBelowTokenIds: Set<number>;
} {
  // Positive-only running furniture isolation:
  // A line is isolated ONLY if it lies strictly inside the DOCX header/footer margin zone AND
  // matches a referenced DOCX header/footer part pattern 1-to-1 (never guessed by repetition or substring).
  const headerZoneMaxY = plan.marginsPt.top + 4;
  const maxExpectedPageNum = Math.max(1, pagesTokens.length);
  const bodyTokens: PdfToken[] = [];
  const headerFooterTokens: PdfToken[] = [];
  const isolatedBelowTokenIds = new Set<number>();
  let isolatedLineCount = 0;

  pagesTokens.forEach((pageTokens, p) => {
    const lines = buildVisualLines(pageTokens);
    const h = pageHeights[p] ?? plan.pageHeightPt;
    const footerZoneMinY = h - plan.marginsPt.bottom - 4;
    const isolatedHeaderIndices = new Set<number>();
    const isolatedNormalTokenIds = new Set<number>();

    if (plan.headerParts.length > 0) {
      const topIndices: number[] = [];
      const topLines: VisualLine[] = [];
      lines.forEach((l, idx) => {
        if (l.y1 <= headerZoneMaxY) {
          topIndices.push(idx);
          topLines.push(l);
        }
      });
      if (topLines.length > 0) {
        let best = new Set<number>();
        for (const part of plan.headerParts) {
          const hit = matchPartToZoneLines(part, topLines, maxExpectedPageNum);
          if (hit.size > best.size) best = hit;
        }
        for (const localIdx of best) {
          const origIdx = topIndices[localIdx]!;
          isolatedHeaderIndices.add(origIdx);
          const line = lines[origIdx]!;
          for (const tok of line.tokens) isolatedNormalTokenIds.add(tok.id);
          headerFooterTokens.push(...line.tokens);
          isolatedLineCount += 1;
        }
      }
    }

    if (plan.footerParts.length > 0) {
      const footerCandidateTokens: PdfToken[] = [];
      lines.forEach((l, idx) => {
        if (!isolatedHeaderIndices.has(idx) && l.y0 >= footerZoneMinY) {
          footerCandidateTokens.push(...l.tokens);
        }
      });
      for (const bt of belowPrintableTokensByPage[p] ?? []) footerCandidateTokens.push(bt);
      if (footerCandidateTokens.length > 0) {
        const botLines = buildVisualLines(footerCandidateTokens).filter((l) => l.y0 >= footerZoneMinY);
        if (botLines.length > 0) {
          let best = new Set<number>();
          for (const part of plan.footerParts) {
            const hit = matchPartToZoneLines(part, botLines, maxExpectedPageNum);
            if (hit.size > best.size) best = hit;
          }
          for (const localIdx of best) {
            const line = botLines[localIdx]!;
            for (const tok of line.tokens) {
              if (tok.coreRejectedSpanId !== undefined) isolatedBelowTokenIds.add(tok.id);
              else isolatedNormalTokenIds.add(tok.id);
            }
            headerFooterTokens.push(...line.tokens);
            isolatedLineCount += 1;
          }
        }
      }
    }

    for (const tok of pageTokens) {
      if (!isolatedNormalTokenIds.has(tok.id)) bodyTokens.push(tok);
    }
  });

  return { bodyTokens: sortReadingOrder(bodyTokens), headerFooterTokens, isolatedLineCount, isolatedBelowTokenIds };
}

// ---------------------------------------------------------------------------
// Source-order & 2D spatial matching engine
// ---------------------------------------------------------------------------

type CursorPos = { pageIndex: number; y: number };
const cmpPos = (a: CursorPos, b: CursorPos) => a.pageIndex - b.pageIndex || a.y - b.y;

type MatchedRange = {
  tokenIds: number[];
  startPage: number;
  endPage: number;
  startY0: number;
  endY0: number;
  endY1: number;
  minX0: number;
  maxX1: number;
};

type SearchBounds = {
  minPos: CursorPos;
  maxPos?: CursorPos;
  minX?: number;
  maxX?: number;
  singleColumnMode?: boolean;
};

const tokenMatches = (pdfTok: string, expected: string) =>
  pdfTok === expected || (isSigningBlankToken(expected) && isSigningBlankToken(pdfTok));

function matchLogicalLine(
  expectedNorm: string,
  candidates: readonly PdfToken[],
  consumed: ReadonlySet<number>,
  bounds: SearchBounds,
): MatchedRange | null {
  const words = expectedNorm.split(' ').filter(Boolean);
  if (words.length === 0) return null;

  const eligible = candidates.filter((t) => {
    if (consumed.has(t.id)) return false;
    if (t.pageIndex < bounds.minPos.pageIndex || (t.pageIndex === bounds.minPos.pageIndex && t.bbox.y0 < bounds.minPos.y)) return false;
    if (bounds.maxPos && (t.pageIndex > bounds.maxPos.pageIndex || (t.pageIndex === bounds.maxPos.pageIndex && t.bbox.y0 > bounds.maxPos.y))) return false;
    if (bounds.minX !== undefined && t.bbox.x0 < bounds.minX) return false;
    if (bounds.maxX !== undefined && t.bbox.x1 > bounds.maxX) return false;
    return true;
  });

  for (let startIdx = 0; startIdx < eligible.length; startIdx += 1) {
    const matched: PdfToken[] = [];
    let tokIdx = startIdx;
    let wordIdx = 0;
    let ok = true;
    let rightWall = bounds.maxX ?? Infinity;

    while (wordIdx < words.length) {
      if (tokIdx >= eligible.length) { ok = false; break; }
      const expected = words[wordIdx]!;
      const cur = eligible[tokIdx]!;

      // In table single-column mode, skip sibling-column tokens strictly to the right without skipping any in-column token.
      if (bounds.singleColumnMode && matched.length > 0) {
        if (cur.bbox.x0 >= rightWall - 2) { tokIdx += 1; continue; }
        const prev = matched[matched.length - 1]!;
        let cellMaxX1 = prev.bbox.x1;
        for (const m of matched) if (m.bbox.x1 > cellMaxX1) cellMaxX1 = m.bbox.x1;
        if (
          cur.pageIndex === prev.pageIndex
          && cur.bbox.x0 > cellMaxX1 + 12
          && !tokenMatches(cur.text, expected)
          && !expected.startsWith(cur.text)
        ) {
          rightWall = Math.min(rightWall, cur.bbox.x0);
          tokIdx += 1;
          continue;
        }
      }

      if (matched.length > 0) {
        const prev = matched[matched.length - 1]!;
        if (cur.pageIndex < prev.pageIndex) { ok = false; break; }
        if (cur.pageIndex === prev.pageIndex) {
          const sameLine = Math.abs(cur.bbox.y0 - prev.bbox.y0) <= lineMergeTolPt;
          if ((sameLine && cur.bbox.x0 < prev.bbox.x0 - 2) || (!sameLine && (cur.bbox.y0 < prev.bbox.y0 - lineMergeTolPt || cur.bbox.y0 - prev.bbox.y1 > 42))) {
            ok = false;
            break;
          }
        }
      }

      if (tokenMatches(cur.text, expected)) {
        matched.push(cur);
        tokIdx += 1;
        wordIdx += 1;
        continue;
      }

      // Join renderer-split pieces of one expected word (e.g. "$" + "4,600.00", "fixed-" + "price", split underscores).
      if (expected.startsWith(cur.text) || (isSigningBlankToken(expected) && /^_+$/.test(cur.text))) {
        let joined = cur.text;
        const pieces: PdfToken[] = [cur];
        let look = tokIdx + 1;
        while (look < eligible.length && joined.length < expected.length) {
          const nxt = eligible[look]!;
          const prevP = pieces[pieces.length - 1]!;
          const sameLine = nxt.pageIndex === prevP.pageIndex && Math.abs(nxt.bbox.y0 - prevP.bbox.y0) <= lineMergeTolPt;
          const nextWrap = (nxt.pageIndex === prevP.pageIndex && nxt.bbox.y0 > prevP.bbox.y0 + lineMergeTolPt && nxt.bbox.y0 - prevP.bbox.y1 <= 24) || nxt.pageIndex === prevP.pageIndex + 1;
          if (!sameLine && !nextWrap) break;
          if (isSigningBlankToken(expected)) {
            if (!/^_+$/.test(nxt.text)) break;
            joined += nxt.text;
            pieces.push(nxt);
            look += 1;
            if (isSigningBlankToken(joined)) break;
          } else if (expected.startsWith(joined + nxt.text)) {
            joined += nxt.text;
            pieces.push(nxt);
            look += 1;
          } else break;
        }
        if (tokenMatches(joined, expected)) {
          matched.push(...pieces);
          tokIdx = look;
          wordIdx += 1;
          continue;
        }
      }
      ok = false;
      break;
    }

    if (ok && matched.length > 0) {
      const first = matched[0]!;
      const last = matched[matched.length - 1]!;
      let minX0 = Infinity;
      let maxX1 = -Infinity;
      let endY1 = last.bbox.y1;
      for (const t of matched) {
        if (t.bbox.x0 < minX0) minX0 = t.bbox.x0;
        if (t.bbox.x1 > maxX1) maxX1 = t.bbox.x1;
        if (t.pageIndex === last.pageIndex && t.bbox.y1 > endY1) endY1 = t.bbox.y1;
      }
      return { tokenIds: matched.map((t) => t.id), startPage: first.pageIndex, endPage: last.pageIndex, startY0: first.bbox.y0, endY0: last.bbox.y0, endY1, minX0, maxX1 };
    }
  }
  return null;
}

function findRejectedHit(expectedNorm: string, rejected: readonly RejectedDiag[], filter?: (d: RejectedDiag) => boolean): RejectedDiag | undefined {
  const pool = filter ? rejected.filter(filter) : rejected;
  for (const d of pool) {
    if ((d.normalized === expectedNorm || d.normalized.includes(expectedNorm) || expectedNorm.includes(d.normalized)) && d.normalized.length >= Math.min(4, expectedNorm.length)) {
      return d;
    }
  }
  for (const w of expectedNorm.split(' ').filter((tok) => tok.length >= 4 || /^\$?\d/.test(tok))) {
    const hit = pool.find((d) => d.normalized.includes(w));
    if (hit) return hit;
  }
  return undefined;
}

function fieldDetails(fields: readonly ExpectedFieldMeta[]): Record<string, unknown> {
  const f = fields[0];
  return f ? { field: f.key, ...(f.label ? { fieldLabel: f.label } : {}), loc: f.loc, ...(f.repeatGroup ? { repeatGroup: f.repeatGroup, repeatRowNumber: f.repeatRowNumber } : {}) } : {};
}

function matchOrderedLines(
  lines: readonly ExpectedDocxLine[],
  candidates: readonly PdfToken[],
  consumed: Set<number>,
  bounds: SearchBounds,
  ctx: { label: string; fields: readonly ExpectedFieldMeta[]; rejected: readonly RejectedDiag[]; tableIndex?: number; rowIndex?: number; cellIndex?: number },
): MatchedRange {
  const added: number[] = [];
  let lineMinPos = bounds.minPos;
  let firstRange: MatchedRange | null = null;
  let lastRange: MatchedRange | null = null;
  let minX0 = Infinity;
  let maxX1 = -Infinity;
  const tableLocDetails = ctx.tableIndex !== undefined ? { tableIndex: ctx.tableIndex, rowIndex: ctx.rowIndex, cellIndex: ctx.cellIndex } : {};

  try {
    for (const line of lines) {
      const hit = matchLogicalLine(line.normalized, candidates, consumed, { ...bounds, minPos: lineMinPos });
      if (!hit) {
        if (line.hardBreakBefore && lastRange) {
          const collapsed = matchLogicalLine(line.normalized, candidates, consumed, { ...bounds, minPos: { pageIndex: lastRange.endPage, y: lastRange.endY0 - lineMergeTolPt } });
          if (collapsed && collapsed.startPage === lastRange.endPage && collapsed.startY0 < lastRange.endY0 + hardBreakStepPt) {
            fail('rendered_agreement_pdf_incomplete', 'hard_line_break_collapsed', `Hard line break before line ${line.lineNumber} of ${line.totalLines} in ${ctx.label} collapsed onto the prior visual line on page ${collapsed.startPage + 1}.`, { ...fieldDetails(ctx.fields), ...tableLocDetails, lineNumber: line.lineNumber, totalLines: line.totalLines, page: collapsed.startPage + 1, expectedSnippet: line.normalized.slice(0, 80) });
          }
        }
        const rej = findRejectedHit(line.normalized, ctx.rejected);
        if (rej) {
          fail('rendered_agreement_pdf_incomplete', rej.reason, `Expected text in ${ctx.label} (line ${line.lineNumber} of ${line.totalLines}) was not visibly rendered (${rej.reason}) on page ${rej.pageIndex + 1}.`, { ...fieldDetails(ctx.fields), ...tableLocDetails, lineNumber: line.lineNumber, totalLines: line.totalLines, page: rej.pageIndex + 1, yTop: Math.round(rej.bbox.y0 * 10) / 10, expectedSnippet: line.normalized.slice(0, 80) });
        }
        fail('rendered_agreement_pdf_incomplete', 'content_omitted', `Expected text in ${ctx.label} (line ${line.lineNumber} of ${line.totalLines}) is missing or misplaced in the rendered PDF.`, { ...fieldDetails(ctx.fields), ...tableLocDetails, lineNumber: line.lineNumber, totalLines: line.totalLines, expectedSnippet: line.normalized.slice(0, 80) });
      }
      for (const id of hit.tokenIds) { consumed.add(id); added.push(id); }
      firstRange ??= hit;
      lastRange = hit;
      minX0 = Math.min(minX0, hit.minX0);
      maxX1 = Math.max(maxX1, hit.maxX1);
      lineMinPos = { pageIndex: hit.endPage, y: hit.endY0 + hardBreakStepPt };
    }
  } catch (err) {
    for (const id of added) consumed.delete(id);
    throw err;
  }

  return { tokenIds: added, startPage: firstRange!.startPage, endPage: lastRange!.endPage, startY0: firstRange!.startY0, endY0: lastRange!.endY0, endY1: lastRange!.endY1, minX0, maxX1 };
}

type CandidateContinuationHeader = {
  tokenIds: number[];
  startY0: number;
  endY1: number;
};

/**
 * Identify candidate repeated `<w:tblHeader/>` blocks sitting at the very top of later pages.
 * Candidates are committed ONLY after the table finishes if the table actually continued body
 * rows onto that page below the candidate header.
 */
function findCandidateContinuationHeaders(
  headerRows: readonly ExpectedDocxRow[],
  headerEndPage: number,
  maxPage: number,
  bodyTokens: readonly PdfToken[],
  consumed: Set<number>,
  colBands: ReadonlyMap<number, { minX: number; maxX: number }>,
  topMarginPt: number,
): Map<number, CandidateContinuationHeader> {
  const candidates = new Map<number, CandidateContinuationHeader>();
  for (let pageIdx = headerEndPage + 1; pageIdx <= maxPage; pageIdx += 1) {
    let firstUnconsumedY = Infinity;
    for (const t of bodyTokens) {
      if (t.pageIndex === pageIdx && !consumed.has(t.id) && t.bbox.y0 < firstUnconsumedY) {
        firstUnconsumedY = t.bbox.y0;
      }
    }
    if (!Number.isFinite(firstUnconsumedY) || firstUnconsumedY > topMarginPt + 36) continue;

    const added: number[] = [];
    let ok = true;
    let rowMinY = Math.max(0, firstUnconsumedY - lineMergeTolPt);
    let candStartY0 = Infinity;
    let candEndY1 = -Infinity;

    for (let rIdx = 0; rIdx < headerRows.length; rIdx += 1) {
      const hRow = headerRows[rIdx]!;
      const nonEmpty = hRow.cells.filter((c) => c.lines.length > 0);
      if (nonEmpty.length === 0) continue;

      const rowMatches: MatchedRange[] = [];
      let prevEndX = -Infinity;

      for (const cell of nonEmpty) {
        const band = cell.gridSpan === 1 ? colBands.get(cell.gridColStart) : undefined;
        let lineCursor: CursorPos = { pageIndex: pageIdx, y: rowMinY };
        const cellIds: number[] = [];
        let cellStartY0 = Infinity;
        let cellEndY0 = -Infinity;
        let cellEndY1 = -Infinity;
        let cellMinX0 = Infinity;
        let cellMaxX1 = -Infinity;

        for (const line of cell.lines) {
          const hit = matchLogicalLine(line.normalized, bodyTokens, consumed, {
            minPos: lineCursor,
            maxPos: { pageIndex: pageIdx, y: firstUnconsumedY + 90 },
            minX: band ? Math.max(band.minX - 18, prevEndX - colDisjointTolPt) : prevEndX - colDisjointTolPt,
            ...(band ? { maxX: band.maxX + 18 } : {}),
            singleColumnMode: true,
          });
          if (!hit || hit.startPage !== pageIdx || hit.endPage !== pageIdx) { ok = false; break; }
          for (const id of hit.tokenIds) { consumed.add(id); added.push(id); cellIds.push(id); }
          cellStartY0 = Math.min(cellStartY0, hit.startY0);
          cellEndY0 = Math.max(cellEndY0, hit.endY0);
          cellEndY1 = Math.max(cellEndY1, hit.endY1);
          cellMinX0 = Math.min(cellMinX0, hit.minX0);
          cellMaxX1 = Math.max(cellMaxX1, hit.maxX1);
          lineCursor = { pageIndex: pageIdx, y: hit.endY0 + hardBreakStepPt };
        }
        if (!ok) break;
        rowMatches.push({
          tokenIds: cellIds,
          startPage: pageIdx,
          endPage: pageIdx,
          startY0: cellStartY0,
          endY0: cellEndY0,
          endY1: cellEndY1,
          minX0: cellMinX0,
          maxX1: cellMaxX1,
        });
        prevEndX = Math.max(prevEndX, cellMaxX1);
      }
      if (!ok || rowMatches.length === 0) { ok = false; break; }

      // Require the first repeated header row to begin at the very top of pageIdx's unconsumed body content,
      // and enforce 2D intra-row vertical coherence across all sibling cells of the repeated header row.
      let rowStartY0 = Infinity;
      let rowMaxEndY1 = -Infinity;
      for (const m of rowMatches) {
        if (m.startY0 < rowStartY0) rowStartY0 = m.startY0;
        if (m.endY1 > rowMaxEndY1) rowMaxEndY1 = m.endY1;
      }
      if (rIdx === 0 && rowStartY0 > firstUnconsumedY + lineMergeTolPt) { ok = false; break; }
      if (rowMatches.length >= 2) {
        for (const m of rowMatches) {
          let otherMinStart = Infinity;
          let otherMaxEnd = -Infinity;
          for (const sib of rowMatches) {
            if (sib === m) continue;
            if (sib.startY0 < otherMinStart) otherMinStart = sib.startY0;
            if (sib.endY1 > otherMaxEnd) otherMaxEnd = sib.endY1;
          }
          const allowedMaxStartY = Math.max(otherMinStart + 3.5, otherMaxEnd - 1.5);
          if (m.startY0 > allowedMaxStartY) { ok = false; break; }
        }
        if (!ok) break;
      }

      candStartY0 = Math.min(candStartY0, rowStartY0);
      candEndY1 = Math.max(candEndY1, rowMaxEndY1);
      rowMinY = Math.max(0, rowMaxEndY1 - 3);
    }

    // Roll back before returning; caller tentatively activates candidates during this table and commits only used pages.
    for (const id of added) consumed.delete(id);
    if (ok && added.length > 0) {
      candidates.set(pageIdx, { tokenIds: added, startY0: candStartY0, endY1: candEndY1 });
    }
  }
  return candidates;
}

function matchesAllowedExtractors(
  extractor: { name: string; version: string },
  allowlist: readonly TrustedExtractorAllowlistEntry[],
): boolean {
  if (allowlist.length === 0) return false;
  return allowlist.some((entry) => {
    if (entry.name !== extractor.name) return false;
    if (entry.exactVersion !== undefined && extractor.version !== entry.exactVersion) return false;
    if (entry.versionPrefix !== undefined && !extractor.version.startsWith(entry.versionPrefix)) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// Main verification entry point
// ---------------------------------------------------------------------------

/**
 * Verify that `renderedPdfBytes` (with its server-owned clip-aware/visibility-aware `evidence`)
 * visibly renders every required agreement paragraph, line break, table row, and cell amount
 * from `filledDocxBytes` in source order and in the right 2D row/column position, with one-to-one
 * visible body reconciliation (no unexpected extra or duplicated body content).
 */
export function verifyRenderedContractCompleteness(input: VerifyRenderedContractInput): RenderedContractCompletenessReceipt {
  const { filledDocxBytes, pin, report, renderedPdfBytes, evidence, codecs, binding, bindingDigest, expectedFilledDocxSha256, options } = input;

  // 1. Validate server-produced binding, exact DOCX SHA, pinDigest, proofOptions, and recomputed bindingDigest
  //    BEFORE trusting the verification plan, extraction evidence, or receipt.
  if (!report.customerReady) {
    fail('docx_digest_mismatch', 'template_fill_incomplete', 'Cannot verify rendered PDF while template readiness has unresolved issues.', { issues: report.issues });
  }
  if (!filledDocxBytes || filledDocxBytes.byteLength === 0 || filledDocxBytes.byteLength > maxFilledDocxBytes) {
    fail('docx_digest_mismatch', 'template_fill_incomplete', `Filled DOCX size (${filledDocxBytes?.byteLength ?? 0} bytes) is outside allowed bounds.`, { byteLength: filledDocxBytes?.byteLength ?? 0 });
  }
  if (!binding || typeof binding !== 'object') {
    fail('docx_digest_mismatch', 'binding_required', 'Server-produced original template binding identity is required.');
  }
  if (
    binding.schema !== originalContractBindingSchema
    || !hex64.test(binding.filledDocxSha256)
    || !hex64.test(binding.templateSha256)
    || !hex64.test(binding.pinDigest)
    || !binding.proofOptions
    || typeof binding.proofOptions !== 'object'
  ) {
    fail('docx_digest_mismatch', 'binding_mismatch', 'Server-produced binding identity is malformed or missing required cryptographic digests.');
  }
  const actualDocxSha256 = sha256HexBytes(filledDocxBytes);
  if (expectedFilledDocxSha256 !== undefined) {
    if (!hex64.test(expectedFilledDocxSha256) || expectedFilledDocxSha256 !== actualDocxSha256 || expectedFilledDocxSha256 !== binding.filledDocxSha256) {
      fail('docx_digest_mismatch', 'docx_digest_mismatch', 'Filled DOCX bytes do not match expectedFilledDocxSha256 and binding.filledDocxSha256.', { expectedFilledDocxSha256, bindingFilledDocxSha256: binding.filledDocxSha256, actualFilledDocxSha256: actualDocxSha256 });
    }
  }
  if (binding.filledDocxSha256 !== actualDocxSha256) {
    fail('docx_digest_mismatch', 'docx_digest_mismatch', 'Filled DOCX bytes do not match binding.filledDocxSha256.', { expectedFilledDocxSha256: binding.filledDocxSha256, actualFilledDocxSha256: actualDocxSha256 });
  }
  const actualPinDigest = originalTemplatePinDigest(pin);
  if (
    binding.pinDigest !== actualPinDigest
    || binding.templateSha256 !== pin.templateSha256
    || (pin.templateId !== undefined && binding.templateId !== pin.templateId)
  ) {
    fail('docx_digest_mismatch', 'pin_digest_mismatch', 'Template pin digest or template identity does not match binding.', { expectedPinDigest: binding.pinDigest, actualPinDigest });
  }
  if (canonicalJson(binding.proofOptions) !== canonicalJson(report.proofOptions)) {
    fail('docx_digest_mismatch', 'proof_options_mismatch', 'Template readiness report proofOptions do not match binding.proofOptions.');
  }
  if (canonicalJson(binding.resolvedValues) !== canonicalJson(report.resolvedValues)) {
    fail('docx_digest_mismatch', 'binding_mismatch', 'Template readiness report resolvedValues do not match binding.resolvedValues.');
  }
  if (typeof bindingDigest !== 'string' || !bindingDigest.trim()) {
    fail('docx_digest_mismatch', 'binding_required', 'Server-produced bindingDigest is required.');
  }
  const recomputedBindingDigest = originalTemplateBindingDigest(binding);
  if (!hex64.test(bindingDigest) || bindingDigest !== recomputedBindingDigest) {
    fail('docx_digest_mismatch', 'binding_digest_mismatch', 'Supplied bindingDigest does not match the recomputed digest of binding.', { expectedBindingDigest: recomputedBindingDigest, suppliedBindingDigest: bindingDigest });
  }

  // 2. Validate rendered PDF bytes and upright US Letter structure via existing importPdfDocument.
  if (!renderedPdfBytes || renderedPdfBytes.byteLength === 0 || renderedPdfBytes.byteLength > maxRenderedContractPdfBytes) {
    fail('rendered_agreement_pdf_invalid', 'pdf_invalid', `Rendered agreement PDF size (${renderedPdfBytes?.byteLength ?? 0} bytes) is outside allowed bounds.`, { byteLength: renderedPdfBytes?.byteLength ?? 0 });
  }
  const actualPdfSha256 = sha256HexBytes(renderedPdfBytes);
  let importedPdf;
  try {
    importedPdf = importPdfDocument(renderedPdfBytes, codecs.inflatePdf, { allowGroup: true, maxPages: maxRenderedContractPages, ...options?.pdfLimits });
  } catch (error) {
    fail('rendered_agreement_pdf_invalid', 'pdf_invalid', error instanceof PdfImportError ? error.message : 'Rendered agreement PDF could not be parsed.');
  }
  for (const page of importedPdf.pages) {
    const [x0, y0, w, h] = page.box;
    if (x0 !== 0 || y0 !== 0 || Math.abs(w - usLetterWidthPt) > pageBoxTolPt || Math.abs(h - usLetterHeightPt) > pageBoxTolPt) {
      fail('rendered_agreement_pdf_invalid', 'non_letter_page', `Rendered PDF page ${page.pageIndex + 1} box [${page.box.join(', ')}] is not upright US Letter.`, { page: page.pageIndex + 1, box: page.box });
    }
  }

  // 3. Validate server-owned adapter provenance, extractor contract, capability flags, and PDF SHA-256.
  if (!evidence || typeof evidence !== 'object') {
    fail('unsupported_extraction_evidence', 'untrusted_extractor', 'Extraction evidence must be produced by a server-owned PDF extractor adapter.');
  }
  const seal = (evidence as Partial<ServerOwnedPdfTextEvidence>)[serverOwnedEvidenceSeal];
  if (!seal || typeof seal !== 'object') {
    fail('unsupported_extraction_evidence', 'untrusted_extractor', 'Extraction evidence lacks a server-owned adapter provenance seal; user-supplied or caller-declared evidence is refused.');
  }
  if (evidence.schema !== renderedPdfTextEvidenceSchema) {
    fail('unsupported_extraction_evidence', 'unsupported_schema', `Unsupported PDF extraction evidence schema (expected ${renderedPdfTextEvidenceSchema}).`);
  }
  if (!hex64.test(evidence.renderedPdfSha256) || evidence.renderedPdfSha256 !== actualPdfSha256) {
    fail('pdf_digest_mismatch', 'pdf_digest_mismatch', 'Extraction evidence renderedPdfSha256 does not match renderedPdfBytes.', { evidencePdfSha256: evidence.renderedPdfSha256, actualPdfSha256 });
  }
  if (
    !evidence.extractor
    || typeof evidence.extractor !== 'object'
    || typeof evidence.extractor.name !== 'string'
    || typeof evidence.extractor.version !== 'string'
  ) {
    fail('unsupported_extraction_evidence', 'untrusted_extractor', 'Extraction evidence must identify a named, versioned PDF extractor.');
  }
  const extName = evidence.extractor.name.trim();
  const extVersion = evidence.extractor.version.trim();
  if (
    !extName
    || !extVersion
    || extName !== evidence.extractor.name
    || extVersion !== evidence.extractor.version
    || extName.length > maxEvidenceExtractorFieldLength
    || extVersion.length > maxEvidenceExtractorFieldLength
    || !extractorNameRe.test(extName)
    || extName !== seal.adapterName
    || extVersion !== seal.adapterVersion
    || evidence.renderedPdfSha256 !== seal.renderedPdfSha256
  ) {
    fail('unsupported_extraction_evidence', 'untrusted_extractor', 'Extraction evidence extractor identity does not match the server-owned adapter provenance.');
  }
  if (options?.allowedExtractors !== undefined && !matchesAllowedExtractors(evidence.extractor, options.allowedExtractors)) {
    fail('unsupported_extraction_evidence', 'untrusted_extractor', `PDF extractor "${extName}@${extVersion}" is not permitted by the server allowlist.`, { extractor: evidence.extractor });
  }
  if (!evidence.capabilities || typeof evidence.capabilities !== 'object') {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', 'Extraction evidence is missing capabilities metadata.');
  }
  if (evidence.capabilities.clipAware !== true) {
    fail('unsupported_extraction_evidence', 'clip_unaware_extractor', 'Extraction evidence must come from a clip-aware PDF extractor.', { extractor: evidence.extractor });
  }
  if (evidence.capabilities.visibilityAware !== true) {
    fail('unsupported_extraction_evidence', 'visibility_unaware_extractor', 'Extraction evidence must come from a visibility-aware PDF extractor.', { extractor: evidence.extractor });
  }
  if (evidence.capabilities.rasterVisibilityVerified !== undefined && typeof evidence.capabilities.rasterVisibilityVerified !== 'boolean') {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', 'Extraction evidence capability rasterVisibilityVerified must be boolean when present.');
  }
  if (evidence.capabilities.clipGeometryVerified !== undefined && typeof evidence.capabilities.clipGeometryVerified !== 'boolean') {
    fail('unsupported_extraction_evidence', 'malformed_evidence_span', 'Extraction evidence capability clipGeometryVerified must be boolean when present.');
  }
  if (options?.requireRasterVisibility && evidence.capabilities.rasterVisibilityVerified !== true) {
    fail('unsupported_extraction_evidence', 'raster_verification_required', 'Independent raster visibility verification was required but not provided.', { extractor: evidence.extractor });
  }
  if (!Array.isArray(evidence.pages) || evidence.pages.length !== importedPdf.pages.length) {
    fail('unsupported_extraction_evidence', 'page_count_mismatch', `Extraction evidence reports ${Array.isArray(evidence.pages) ? evidence.pages.length : 0} pages, but PDF has ${importedPdf.pages.length}.`);
  }

  // 4. Extract expected DOCX spine (strict OOXML allowlist) and validate/filter positioned evidence spans with strict bounds.
  const plan = extractDocxVerificationPlan(filledDocxBytes, pin, report, codecs, options?.docxLimits);
  const planSha256 = sha256Hex(canonicalJson(plan));

  let nextTokenId = 1;
  let nextCoreRejectedId = 1;
  let totalUnmapped = 0;
  const counters: EvidenceValidationCounters = { totalSpans: 0, totalRejectedSpans: 0, totalChars: 0, totalTokens: 0 };
  const allTokensByPage: PdfToken[][] = [];
  const belowPrintableTokensByPage: PdfToken[][] = [];
  const belowPrintableTokenIdsBySpan = new Map<number, number[]>();
  const rejectedDiagnostics: RejectedDiag[] = [];
  const coreRejectedVisible: CoreRejectedVisibleSpan[] = [];
  const pageHeights: number[] = [];

  for (let i = 0; i < evidence.pages.length; i += 1) {
    const evPage = evidence.pages[i];
    if (!evPage || typeof evPage !== 'object') {
      fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence page ${i + 1} is malformed.`, { page: i + 1 });
    }
    const [, , pdfW, pdfH] = importedPdf.pages[i]!.box;
    if (evPage.pageIndex !== i || !Number.isFinite(evPage.width) || !Number.isFinite(evPage.height) || Math.abs(evPage.width - pdfW) > pageBoxTolPt || Math.abs(evPage.height - pdfH) > pageBoxTolPt) {
      fail('unsupported_extraction_evidence', 'page_box_mismatch', `Evidence page ${i + 1} box (${evPage.width}x${evPage.height}) does not match PDF box (${pdfW}x${pdfH}).`, { page: i + 1 });
    }
    if (evPage.unsupportedFeatures !== undefined) {
      if (!Array.isArray(evPage.unsupportedFeatures)) {
        fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence page ${i + 1} has non-array unsupportedFeatures.`, { page: i + 1 });
      }
      if (evPage.unsupportedFeatures.length > maxEvidenceUnsupportedFeaturesPerPage) {
        fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Evidence page ${i + 1} unsupportedFeatures count exceeds ${maxEvidenceUnsupportedFeaturesPerPage}.`, { page: i + 1 });
      }
      for (const feat of evPage.unsupportedFeatures) {
        if (typeof feat !== 'string' || !feat.trim() || feat.length > maxEvidenceExtractorFieldLength) {
          fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence page ${i + 1} contains a malformed unsupportedFeatures entry.`, { page: i + 1 });
        }
      }
      if (evPage.unsupportedFeatures.length > 0) {
        fail('rendered_agreement_pdf_unverifiable', 'unsupported_pdf_feature', `Rendered PDF page ${i + 1} uses unsupported features: ${evPage.unsupportedFeatures.join(', ')}.`, { page: i + 1, unsupportedFeatures: evPage.unsupportedFeatures });
      }
    }
    if (!Number.isSafeInteger(evPage.unmappedGlyphCount) || evPage.unmappedGlyphCount < 0) {
      fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence page ${i + 1} has invalid unmappedGlyphCount.`, { page: i + 1 });
    }
    totalUnmapped += evPage.unmappedGlyphCount;
    if (!Array.isArray(evPage.spans)) {
      fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence page ${i + 1} has non-array spans.`, { page: i + 1 });
    }
    if (evPage.spans.length > maxEvidenceSpansPerPage || (counters.totalSpans += evPage.spans.length) > maxEvidenceTotalSpans) {
      fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Evidence span count on page ${i + 1} exceeds allowed caps.`, { page: i + 1, pageSpans: evPage.spans.length, totalSpans: counters.totalSpans });
    }

    pageHeights.push(evPage.height);
    const printableBottomPt = evPage.height - Math.max(18, Math.min(plan.marginsPt.bottom, plan.marginsPt.footer) * 0.5);

    if (evPage.rejectedSpans !== undefined) {
      if (!Array.isArray(evPage.rejectedSpans)) {
        fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence page ${i + 1} has non-array rejectedSpans.`, { page: i + 1 });
      }
      if (evPage.rejectedSpans.length > maxEvidenceRejectedSpansPerPage || (counters.totalRejectedSpans += evPage.rejectedSpans.length) > maxEvidenceTotalRejectedSpans) {
        fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Evidence rejectedSpans count on page ${i + 1} exceeds allowed caps.`, { page: i + 1 });
      }
      for (const rej of evPage.rejectedSpans) {
        if (!rej || typeof rej !== 'object' || typeof rej.text !== 'string' || !isFiniteRect(rej.bbox) || !validSpanRejectionReasons.has(rej.reason)) {
          fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence page ${i + 1} contains a malformed rejectedSpans entry.`, { page: i + 1 });
        }
        if (rej.text.length > maxEvidenceSpanTextLength || (counters.totalChars += rej.text.length) > maxEvidenceTotalChars) {
          fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Evidence rejectedSpans text length on page ${i + 1} exceeds allowed caps.`, { page: i + 1 });
        }
        const norm = normalizeLegalText(rej.text);
        if (norm) rejectedDiagnostics.push({ pageIndex: i, normalized: norm, bbox: rej.bbox, reason: rej.reason });
      }
    }

    const pageTokens: PdfToken[] = [];
    const pageBelowPrintableTokens: PdfToken[] = [];
    for (const span of evPage.spans) {
      validateEvidenceSpan(span, evidence.capabilities, i, counters);
      const norm = normalizeLegalText(span.text);
      if (!norm) continue;
      const rejection = spanRejectionReason(span, evPage.width, evPage.height, printableBottomPt);
      if (rejection) {
        rejectedDiagnostics.push({ pageIndex: i, normalized: norm, bbox: span.bbox, reason: rejection });
        if (isCoreRejectedSpanPotentiallyVisible(span, rejection, evPage.width, evPage.height)) {
          const spanId = nextCoreRejectedId++;
          coreRejectedVisible.push({ id: spanId, pageIndex: i, normalized: norm, bbox: span.bbox, reason: rejection });
          if (rejection === 'below_printable_body') {
            const spanTokenIds: number[] = [];
            for (const wb of spanToWordBoxes(span)) {
              counters.totalTokens += 1;
              if (counters.totalTokens > maxEvidenceTotalTokens) {
                fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Total extracted evidence token count exceeds ${maxEvidenceTotalTokens}.`, { page: i + 1, totalTokens: counters.totalTokens });
              }
              const tokId = nextTokenId++;
              spanTokenIds.push(tokId);
              pageBelowPrintableTokens.push({ id: tokId, pageIndex: i, text: wb.text, bbox: wb.bbox, coreRejectedSpanId: spanId });
            }
            belowPrintableTokenIdsBySpan.set(spanId, spanTokenIds);
          }
        }
        continue;
      }
      for (const wb of spanToWordBoxes(span)) {
        counters.totalTokens += 1;
        if (counters.totalTokens > maxEvidenceTotalTokens) {
          fail('unsupported_extraction_evidence', 'evidence_bounds_exceeded', `Total extracted evidence token count exceeds ${maxEvidenceTotalTokens}.`, { page: i + 1, totalTokens: counters.totalTokens });
        }
        pageTokens.push({ id: nextTokenId++, pageIndex: i, text: wb.text, bbox: wb.bbox, ...(span.artifactRole ? { artifactRole: span.artifactRole } : {}) });
      }
    }
    allTokensByPage.push(pageTokens);
    belowPrintableTokensByPage.push(pageBelowPrintableTokens);
  }

  // Recompute canonical evidence SHA-256 after all bounds are verified and confirm the sealed payload was not mutated in place.
  const canonicalEvidence: RenderedPdfTextEvidence = {
    schema: evidence.schema,
    renderedPdfSha256: evidence.renderedPdfSha256,
    extractor: evidence.extractor,
    capabilities: evidence.capabilities,
    pages: evidence.pages,
  };
  const evidenceSha256 = sha256Hex(canonicalJson(canonicalEvidence));
  if (evidenceSha256 !== seal.canonicalEvidenceSha256) {
    fail('unsupported_extraction_evidence', 'untrusted_extractor', 'Extraction evidence payload was mutated after being produced by the server-owned adapter.');
  }

  if (totalUnmapped > 0) fail('rendered_agreement_pdf_unverifiable', 'unmapped_font_glyphs', `Rendered PDF contains ${totalUnmapped} unmapped font glyph(s) without valid Unicode mappings.`, { unmappedGlyphCount: totalUnmapped });
  if (allTokensByPage.every((list) => list.length === 0)) fail('rendered_agreement_pdf_unverifiable', 'no_extractable_text', 'Rendered PDF contains zero extractable visible text (rasterized or outlined output).');

  // 5. Isolate positively identified running headers/footers and verify zero unreplaced template tokens remain.
  const { bodyTokens, headerFooterTokens, isolatedLineCount, isolatedBelowTokenIds } = isolateHeadersFooters(
    allTokensByPage,
    plan,
    pageHeights,
    belowPrintableTokensByPage,
  );
  const exemptedCoreRejectedSpanIds = new Set<number>();
  for (const [spanId, tokIds] of belowPrintableTokenIdsBySpan) {
    if (tokIds.length > 0 && tokIds.every((id) => isolatedBelowTokenIds.has(id))) {
      exemptedCoreRejectedSpanIds.add(spanId);
    }
  }
  const keptTokensLongestFirst = [...plan.keptTokens].sort((a, b) => b.length - a.length);
  const maskLongerKeptTokens = (text: string, target: string): string => {
    let out = text;
    for (const kept of keptTokensLongestFirst) {
      if (kept.length > target.length && kept.includes(target) && out.includes(kept)) {
        out = out.replaceAll(kept, pageNumberPlaceholder);
      }
    }
    return out;
  };
  const scanVisualLinesForTokens = (tokens: readonly PdfToken[], needles: readonly string[], maskKept: boolean) => {
    if (needles.length === 0 || tokens.length === 0) return;
    const byPage = new Map<number, PdfToken[]>();
    for (const tok of tokens) {
      const list = byPage.get(tok.pageIndex) ?? [];
      list.push(tok);
      byPage.set(tok.pageIndex, list);
    }
    for (const [pageIdx, pageToks] of byPage) {
      for (const line of buildVisualLines(pageToks)) {
        for (const needle of needles) {
          const text = maskKept ? maskLongerKeptTokens(line.text, needle) : line.text;
          if (text.includes(needle)) {
            fail('rendered_agreement_pdf_incomplete', 'unreplaced_template_token', `Unreplaced template placeholder ${needle} is visible on page ${pageIdx + 1}.`, { token: needle, page: pageIdx + 1 });
          }
        }
      }
    }
  };
  if (plan.forbiddenTokens.length > 0) {
    const singleWordForbidden = plan.forbiddenTokens.filter((t) => !t.includes(' '));
    const multiWordForbidden = plan.forbiddenTokens.filter((t) => t.includes(' '));
    if (singleWordForbidden.length > 0) {
      for (const tok of [...bodyTokens, ...headerFooterTokens]) {
        for (const forbidden of singleWordForbidden) {
          if (maskLongerKeptTokens(tok.text, forbidden).includes(forbidden)) {
            fail('rendered_agreement_pdf_incomplete', 'unreplaced_template_token', `Unreplaced template placeholder ${forbidden} is visible on page ${tok.pageIndex + 1}.`, { token: forbidden, page: tok.pageIndex + 1 });
          }
        }
      }
    }
    if (multiWordForbidden.length > 0) {
      scanVisualLinesForTokens(bodyTokens, multiWordForbidden, true);
      scanVisualLinesForTokens(headerFooterTokens, multiWordForbidden, true);
    }
  }
  if (plan.sharedTokens.length > 0 && headerFooterTokens.length > 0) {
    const singleWordShared = plan.sharedTokens.filter((t) => !t.includes(' '));
    const multiWordShared = plan.sharedTokens.filter((t) => t.includes(' '));
    for (const tok of headerFooterTokens) {
      for (const shared of singleWordShared) {
        if (tok.text.includes(shared)) {
          fail('rendered_agreement_pdf_incomplete', 'unreplaced_template_token', `Unreplaced template placeholder ${shared} is visible on page ${tok.pageIndex + 1}.`, { token: shared, page: tok.pageIndex + 1 });
        }
      }
    }
    scanVisualLinesForTokens(headerFooterTokens, multiWordShared, false);
  }

  // 6. Walk expected DOCX spine in strict source order with 2D table row/column anti-decoy invariants.
  const tokenById = new Map<number, PdfToken>(bodyTokens.map((t) => [t.id, t]));
  const consumed = new Set<number>();
  let docCursor: CursorPos = { pageIndex: 0, y: 0 };
  let paragraphsVerified = 0;
  let tablesVerified = 0;
  let rowsVerified = 0;
  let linesVerified = 0;
  const splitCantSplitRows: { tableIndex: number; rowIndex: number; startPage: number; endPage: number }[] = [];

  for (const block of plan.blocks) {
    if (block.kind === 'paragraph') {
      const hit = matchOrderedLines(block.lines, bodyTokens, consumed, { minPos: { pageIndex: docCursor.pageIndex, y: Math.max(0, docCursor.y - 2) } }, { label: `paragraph P${block.paragraphIndex}`, fields: block.fields, rejected: rejectedDiagnostics });
      docCursor = { pageIndex: hit.endPage, y: hit.endY0 + hardBreakStepPt };
      paragraphsVerified += 1;
      linesVerified += block.lines.length;
      continue;
    }

    let tableRowMinPos: CursorPos = { pageIndex: docCursor.pageIndex, y: Math.max(0, docCursor.y - 2) };
    const colBands = new Map<number, { minX: number; maxX: number }>();
    let leadingHeaderCount = 0;
    while (leadingHeaderCount < block.rows.length && block.rows[leadingHeaderCount]!.isHeaderRow) leadingHeaderCount += 1;
    const headerRows = block.rows.slice(0, leadingHeaderCount);
    let headerEndPage = docCursor.pageIndex;
    let candidateContHeaders = new Map<number, CandidateContinuationHeader>();
    let contHeadersPrepared = false;
    const bodyRowMinYByPage = new Map<number, number>();

    for (let rowPos = 0; rowPos < block.rows.length; rowPos += 1) {
      const row = block.rows[rowPos]!;
      const isLeadingHeader = rowPos < leadingHeaderCount;
      const nonEmpty = row.cells.filter((c) => c.lines.length > 0);
      if (nonEmpty.length === 0) continue;

      if (!isLeadingHeader && headerRows.length > 0 && !contHeadersPrepared) {
        candidateContHeaders = findCandidateContinuationHeaders(headerRows, headerEndPage, evidence.pages.length - 1, bodyTokens, consumed, colBands, plan.marginsPt.top);
        for (const cand of candidateContHeaders.values()) {
          for (const id of cand.tokenIds) consumed.add(id);
        }
        contHeadersPrepared = true;
      }

      const cellMatches: { cell: ExpectedDocxCell; match: MatchedRange; minAllowedX: number; maxAllowedX?: number }[] = [];
      let prevEndX = -Infinity;

      for (const cell of nonEmpty) {
        let minAllowedX = prevEndX > -Infinity ? prevEndX - colDisjointTolPt : 0;
        let maxAllowedX: number | undefined;
        if (cell.gridSpan === 1) {
          for (let lc = cell.gridColStart - 1; lc >= 0; lc -= 1) {
            const b = colBands.get(lc);
            if (b) { minAllowedX = Math.max(minAllowedX, b.maxX - colDisjointTolPt); break; }
          }
          for (let rc = cell.gridColEnd; rc < block.gridColumnCount; rc += 1) {
            const b = colBands.get(rc);
            if (b) { maxAllowedX = b.minX + colDisjointTolPt; break; }
          }
        }

        let hit: MatchedRange;
        try {
          hit = matchOrderedLines(cell.lines, bodyTokens, consumed, { minPos: tableRowMinPos, minX: minAllowedX, ...(maxAllowedX !== undefined ? { maxX: maxAllowedX } : {}), singleColumnMode: true }, { label: `T${block.tableIndex}.r${row.rowIndex}.c${cell.cellIndex}`, fields: cell.fields, rejected: rejectedDiagnostics, tableIndex: block.tableIndex, rowIndex: row.rowIndex, cellIndex: cell.cellIndex });
        } catch (err) {
          if (err instanceof RenderedContractCompletenessError && err.reason === 'content_omitted' && (minAllowedX > 0 || maxAllowedX !== undefined)) {
            const firstLine = cell.lines[0]!;
            const wrongCol = matchLogicalLine(firstLine.normalized, bodyTokens, consumed, { minPos: tableRowMinPos });
            if (wrongCol && (wrongCol.minX0 < minAllowedX || (maxAllowedX !== undefined && wrongCol.maxX1 > maxAllowedX))) {
              fail('rendered_agreement_pdf_incomplete', 'column_displaced', `Cell T${block.tableIndex}.r${row.rowIndex}.c${cell.cellIndex} appeared outside column ${cell.gridColStart} bounds on page ${wrongCol.startPage + 1}.`, { ...fieldDetails(cell.fields), tableIndex: block.tableIndex, rowIndex: row.rowIndex, cellIndex: cell.cellIndex, page: wrongCol.startPage + 1, foundX0: Math.round(wrongCol.minX0 * 10) / 10, minAllowedX: Math.round(minAllowedX * 10) / 10, ...(maxAllowedX !== undefined ? { maxAllowedX: Math.round(maxAllowedX * 10) / 10 } : {}), expectedSnippet: firstLine.normalized.slice(0, 80) });
            }
          }
          throw err;
        }
        cellMatches.push({ cell, match: hit, minAllowedX, ...(maxAllowedX !== undefined ? { maxAllowedX } : {}) });
        prevEndX = Math.max(prevEndX, hit.maxX1);
        linesVerified += cell.lines.length;
      }

      // 2D intra-row vertical & page coherence across sibling cells (defeats decoys in adjacent rows or below final row).
      if (cellMatches.length >= 2) {
        for (const entry of cellMatches) {
          const { cell, match, minAllowedX, maxAllowedX } = entry;
          let otherMaxEnd: CursorPos = { pageIndex: -1, y: -Infinity };
          let otherMinStart: CursorPos = { pageIndex: Infinity, y: Infinity };
          let otherMinStartSamePage = Infinity;
          for (const sib of cellMatches) {
            if (sib === entry) continue;
            const sibStart: CursorPos = { pageIndex: sib.match.startPage, y: sib.match.startY0 };
            const sibEnd: CursorPos = { pageIndex: sib.match.endPage, y: sib.match.endY1 };
            if (cmpPos(sibStart, otherMinStart) < 0) otherMinStart = sibStart;
            if (cmpPos(sibEnd, otherMaxEnd) > 0) otherMaxEnd = sibEnd;
            if (sib.match.startPage === match.startPage && sib.match.startY0 < otherMinStartSamePage) otherMinStartSamePage = sib.match.startY0;
          }

          const allowedMaxStartY = Math.max(Number.isFinite(otherMinStartSamePage) ? otherMinStartSamePage + 3.5 : -Infinity, otherMaxEnd.y - 1.5);
          const verticallyDisplaced = match.startPage > otherMaxEnd.pageIndex || (match.startPage === otherMaxEnd.pageIndex && match.startY0 > allowedMaxStartY);
          if (verticallyDisplaced) {
            const rootCause = findRejectedHit(cell.lines[0]!.normalized, rejectedDiagnostics, (d) =>
              d.pageIndex >= otherMinStart.pageIndex && d.pageIndex <= otherMaxEnd.pageIndex
              && d.bbox.x0 >= minAllowedX - 4 && (maxAllowedX === undefined || d.bbox.x1 <= maxAllowedX + 4)
              && (d.pageIndex > otherMinStart.pageIndex || d.bbox.y0 >= otherMinStart.y - 6)
              && (d.pageIndex < otherMaxEnd.pageIndex || d.bbox.y0 <= otherMaxEnd.y + 6),
            );
            if (rootCause) {
              fail('rendered_agreement_pdf_incomplete', rootCause.reason, `Expected text in T${block.tableIndex}.r${row.rowIndex}.c${cell.cellIndex} was not visibly rendered (${rootCause.reason}) on page ${rootCause.pageIndex + 1}.`, { ...fieldDetails(cell.fields), tableIndex: block.tableIndex, rowIndex: row.rowIndex, cellIndex: cell.cellIndex, page: rootCause.pageIndex + 1, yTop: Math.round(rootCause.bbox.y0 * 10) / 10, expectedSnippet: cell.lines[0]!.normalized.slice(0, 80) });
            }
            fail('rendered_agreement_pdf_incomplete', 'row_vertical_displaced', `Cell T${block.tableIndex}.r${row.rowIndex}.c${cell.cellIndex} matched below row ${row.rowIndex}'s vertical band on page ${match.startPage + 1}.`, { ...fieldDetails(cell.fields), tableIndex: block.tableIndex, rowIndex: row.rowIndex, cellIndex: cell.cellIndex, page: match.startPage + 1, foundYTop: Math.round(match.startY0 * 10) / 10, maxAllowedYTop: Math.round(allowedMaxStartY * 10) / 10, expectedSnippet: cell.lines[0]?.normalized.slice(0, 80) });
          }
        }
      }

      for (const { cell, match } of cellMatches) {
        if (cell.gridSpan !== 1) continue;
        const band = colBands.get(cell.gridColStart);
        colBands.set(cell.gridColStart, band ? { minX: Math.min(band.minX, match.minX0), maxX: Math.max(band.maxX, match.maxX1) } : { minX: match.minX0, maxX: match.maxX1 });
      }

      let rowMinPage = Infinity;
      let rowMaxEnd: CursorPos = { pageIndex: -1, y: -Infinity };
      for (const { match } of cellMatches) {
        if (match.startPage < rowMinPage) rowMinPage = match.startPage;
        const end: CursorPos = { pageIndex: match.endPage, y: match.endY1 };
        if (cmpPos(end, rowMaxEnd) > 0) rowMaxEnd = end;
        if (!isLeadingHeader) {
          for (const id of match.tokenIds) {
            const tok = tokenById.get(id);
            if (!tok) continue;
            const prevMin = bodyRowMinYByPage.get(tok.pageIndex);
            if (prevMin === undefined || tok.bbox.y0 < prevMin) bodyRowMinYByPage.set(tok.pageIndex, tok.bbox.y0);
          }
        }
      }
      if (isLeadingHeader) {
        headerEndPage = Math.max(headerEndPage, rowMaxEnd.pageIndex);
      }
      if (row.cantSplit && rowMaxEnd.pageIndex > rowMinPage) {
        splitCantSplitRows.push({ tableIndex: block.tableIndex, rowIndex: row.rowIndex, startPage: rowMinPage + 1, endPage: rowMaxEnd.pageIndex + 1 });
        if (options?.rejectSplitCantSplitRows) {
          fail('rendered_agreement_pdf_incomplete', 'unsplittable_row_spilled', `Unsplittable (<w:cantSplit/>) row T${block.tableIndex}.r${row.rowIndex} split across pages ${rowMinPage + 1}-${rowMaxEnd.pageIndex + 1}.`, { tableIndex: block.tableIndex, rowIndex: row.rowIndex, startPage: rowMinPage + 1, endPage: rowMaxEnd.pageIndex + 1 });
        }
      }
      tableRowMinPos = { pageIndex: rowMaxEnd.pageIndex, y: Math.max(0, rowMaxEnd.y - 3) };
      rowsVerified += 1;
    }

    // Release any candidate continuation headers on pages where this table did NOT actually continue body content.
    for (const [pageIdx, cand] of candidateContHeaders) {
      const bodyMinY = bodyRowMinYByPage.get(pageIdx);
      const tableActuallyContinuedHere = bodyMinY !== undefined && bodyMinY >= cand.endY1 - 3;
      if (!tableActuallyContinuedHere) {
        for (const id of cand.tokenIds) consumed.delete(id);
      }
    }

    docCursor = tableRowMinPos;
    tablesVerified += 1;
  }

  // 7. One-to-one visible body content reconciliation: fail closed on any unconsumed visible body token
  //    or any potentially visible core-rejected extra span not exempted as exact referenced footer furniture.
  const unconsumedBodyTokens = bodyTokens.filter((t) => !consumed.has(t.id));
  if (unconsumedBodyTokens.length > 0) {
    const first = unconsumedBodyTokens[0]!;
    const sameLineTokens = unconsumedBodyTokens.filter(
      (t) => t.pageIndex === first.pageIndex && Math.abs(t.bbox.y0 - first.bbox.y0) <= lineMergeTolPt,
    );
    const unexpectedSnippet = sameLineTokens.map((t) => t.text).join(' ').slice(0, 120);
    fail(
      'rendered_agreement_pdf_incomplete',
      'unexpected_visible_content',
      `Rendered PDF contains ${unconsumedBodyTokens.length} unexpected visible body token(s) not present in the filled DOCX, starting on page ${first.pageIndex + 1}: "${unexpectedSnippet}".`,
      {
        unconsumedTokenCount: unconsumedBodyTokens.length,
        page: first.pageIndex + 1,
        yTop: Math.round(first.bbox.y0 * 10) / 10,
        x0: Math.round(first.bbox.x0 * 10) / 10,
        unexpectedSnippet,
      },
    );
  }
  const unexpectedRejectedVisible = coreRejectedVisible.filter((s) => !exemptedCoreRejectedSpanIds.has(s.id));
  if (unexpectedRejectedVisible.length > 0) {
    unexpectedRejectedVisible.sort(
      (a, b) => a.pageIndex - b.pageIndex || a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0 || a.id - b.id,
    );
    const first = unexpectedRejectedVisible[0]!;
    const sameLineSpans = unexpectedRejectedVisible.filter(
      (s) => s.pageIndex === first.pageIndex && Math.abs(s.bbox.y0 - first.bbox.y0) <= lineMergeTolPt,
    );
    const unexpectedSnippet = sameLineSpans.map((s) => s.normalized).join(' ').slice(0, 120);
    fail(
      'rendered_agreement_pdf_incomplete',
      'unexpected_visible_content',
      `Rendered PDF contains ${unexpectedRejectedVisible.length} unexpected visible rejected span(s) (${first.reason}) not present in the filled DOCX, starting on page ${first.pageIndex + 1}: "${unexpectedSnippet}".`,
      {
        unexpectedRejectedSpanCount: unexpectedRejectedVisible.length,
        rejectionReason: first.reason,
        page: first.pageIndex + 1,
        yTop: Math.round(first.bbox.y0 * 10) / 10,
        x0: Math.round(first.bbox.x0 * 10) / 10,
        unexpectedSnippet,
      },
    );
  }

  const receiptBody = {
    schema: renderedContractCompletenessSchema,
    templateSha256: pin.templateSha256,
    filledDocxSha256: plan.filledDocxSha256,
    renderedPdfSha256: actualPdfSha256,
    bindingDigest: recomputedBindingDigest,
    planSha256,
    evidenceSha256,
    extractor: {
      name: evidence.extractor.name,
      version: evidence.extractor.version,
      clipAware: true as const,
      visibilityAware: true as const,
      rasterVisibilityVerified: evidence.capabilities.rasterVisibilityVerified === true,
      clipGeometryVerified: evidence.capabilities.clipGeometryVerified === true,
    },
    pageCount: importedPdf.pages.length,
    paragraphsVerified,
    tablesVerified,
    rowsVerified,
    linesVerified,
    headerFooterLinesIsolated: isolatedLineCount,
    splitCantSplitRows,
  };
  return { ...receiptBody, receiptDigest: sha256Hex(canonicalJson(receiptBody)) };
}
