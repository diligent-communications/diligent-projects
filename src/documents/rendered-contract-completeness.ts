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
import type {
  OriginalContractTemplatePin,
  OriginalTemplateBindingIdentity,
  TemplatePinField,
  TemplateReadinessReport,
  TemplateRepeatGroup,
} from './original-contract-template.ts';
import {
  importPdfDocument,
  PdfImportError,
  type Inflate,
  type PdfExpansionLimits,
} from './pdf-page-import.ts';

export const renderedPdfTextEvidenceSchema = 'rendered-pdf-text-evidence/v1' as const;
export const renderedContractCompletenessSchema = 'rendered-contract-completeness/v1' as const;

export const maxRenderedContractPdfBytes = 8 * 1024 * 1024;
export const maxRenderedContractPages = 100;
export const maxEvidenceSpansPerPage = 25_000;
export const maxEvidenceTotalSpans = 200_000;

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
const dynamicFieldRe = /\b(PAGE|NUMPAGES|DATE|TIME|SAVEDATE|PRINTDATE|SECTIONPAGES)\b/i;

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
  renderMode?: number;
  opacity?: number;
  colorLuminance?: number;
  hasDarkBackground?: boolean;
  clipped?: boolean;
  clipBox?: PdfRect;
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

export type RenderedContractCompletenessErrorCode =
  | 'docx_digest_mismatch'
  | 'pdf_digest_mismatch'
  | 'rendered_agreement_pdf_invalid'
  | 'unsupported_extraction_evidence'
  | 'rendered_agreement_pdf_unverifiable'
  | 'rendered_agreement_pdf_incomplete';

export type CompletenessFailureReason =
  | 'docx_digest_mismatch'
  | 'binding_mismatch'
  | 'template_fill_incomplete'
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
  | 'unsupported_pdf_feature'
  | 'unmapped_font_glyphs'
  | 'no_extractable_text'
  | 'unreplaced_template_token'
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

export type DocxVerificationPlan = {
  filledDocxSha256: string;
  pageWidthPt: number;
  pageHeightPt: number;
  marginsPt: { top: number; right: number; bottom: number; left: number; header: number; footer: number };
  headerPhrases: readonly string[];
  footerPhrases: readonly string[];
  forbiddenTokens: readonly string[];
  blocks: readonly ExpectedDocxBlock[];
};

export type RenderedContractCompletenessReceipt = {
  schema: typeof renderedContractCompletenessSchema;
  templateSha256: string;
  filledDocxSha256: string;
  renderedPdfSha256: string;
  bindingDigest: string | null;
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
  evidence: RenderedPdfTextEvidence;
  codecs: Pick<RawDeflateCodecs, 'inflateRaw'> & { inflatePdf: Inflate };
  binding?: OriginalTemplateBindingIdentity | null;
  bindingDigest?: string | null;
  expectedFilledDocxSha256?: string;
  options?: {
    requireRasterVisibility?: boolean;
    rejectSplitCantSplitRows?: boolean;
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

function flagOn(propsXml: string, tagName: string): boolean {
  const m = new RegExp(`<${tagName}\\b([^>]*)/?>`).exec(propsXml);
  if (!m) return false;
  const val = readAttr(m[1]!, 'w:val')?.toLowerCase();
  return val === undefined || (val !== '0' && val !== 'false' && val !== 'off');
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

function extractParagraphText(paraXml: string, capsStyles: ReadonlySet<string>): string {
  const root: Span = { start: 0, end: paraXml.length };
  let paraCaps = false;
  for (const ch of directChildren(paraXml, root, ['w:pPr'])) {
    const pPr = paraXml.slice(ch.span.start, ch.span.end);
    const styleId = /<w:pStyle\b[^>]*>/.exec(pPr)?.[0];
    if ((styleId && capsStyles.has(readAttr(styleId, 'w:val') ?? '')) || flagOn(pPr, 'w:caps')) paraCaps = true;
  }

  let out = '';
  let fieldDepth = 0;
  let fieldState: 'none' | 'instr' | 'result' = 'none';
  let fieldInstr = '';

  const walk = (container: Span, inheritedCaps: boolean) => {
    for (const { tag, span } of directChildren(paraXml, container)) {
      if (tag === 'w:pPr' || tag === 'w:del' || tag === 'w:moveFrom' || tag === 'w:bookmarkStart' || tag === 'w:bookmarkEnd' || tag === 'w:proofErr') continue;
      if (tag === 'w:fldSimple') {
        const instr = readAttr(paraXml.slice(span.start, paraXml.indexOf('>', span.start) + 1), 'w:instr') ?? '';
        if (!dynamicFieldRe.test(instr)) walk(span, inheritedCaps);
        continue;
      }
      if (tag === 'w:hyperlink' || tag === 'w:ins' || tag === 'w:smartTag') { walk(span, inheritedCaps); continue; }
      if (tag === 'w:sdt') {
        for (const c of directChildren(paraXml, span, ['w:sdtContent'])) walk(c.span, inheritedCaps);
        continue;
      }
      if (tag !== 'w:r') continue;

      const runKids = directChildren(paraXml, span);
      let vanished = false;
      let runCaps = inheritedCaps;
      for (const rc of runKids) {
        if (rc.tag !== 'w:rPr') continue;
        const rPr = paraXml.slice(rc.span.start, rc.span.end);
        if (flagOn(rPr, 'w:vanish') || flagOn(rPr, 'w:webHidden')) vanished = true;
        if (flagOn(rPr, 'w:caps')) runCaps = true;
        const rStyle = /<w:rStyle\b[^>]*>/.exec(rPr)?.[0];
        if (rStyle && capsStyles.has(readAttr(rStyle, 'w:val') ?? '')) runCaps = true;
      }
      if (vanished) continue;

      for (const rc of runKids) {
        if (rc.tag === 'w:rPr' || rc.tag === 'w:delText') continue;
        if (rc.tag === 'w:fldChar') {
          const ft = readAttr(paraXml.slice(rc.span.start, rc.span.end), 'w:fldCharType');
          if (ft === 'begin') { fieldDepth += 1; if (fieldDepth === 1) { fieldState = 'instr'; fieldInstr = ''; } }
          else if (ft === 'separate' && fieldDepth === 1) fieldState = 'result';
          else if (ft === 'end' && fieldDepth > 0) { fieldDepth -= 1; if (fieldDepth === 0) { fieldState = 'none'; fieldInstr = ''; } }
          continue;
        }
        if (rc.tag === 'w:instrText') {
          if (fieldDepth > 0) {
            const o = paraXml.indexOf('>', rc.span.start);
            const c = paraXml.lastIndexOf('</', rc.span.end - 1);
            if (o >= 0 && c > o) fieldInstr += unescapeXml(paraXml.slice(o + 1, c));
          }
          continue;
        }
        if (fieldState === 'instr' || (fieldState === 'result' && dynamicFieldRe.test(fieldInstr))) continue;
        if (rc.tag === 'w:t') {
          const o = paraXml.indexOf('>', rc.span.start);
          if (o < 0 || paraXml[o - 1] === '/') continue;
          const c = paraXml.lastIndexOf('</', rc.span.end - 1);
          if (c > o) {
            const raw = unescapeXml(paraXml.slice(o + 1, c));
            out += runCaps ? raw.toUpperCase() : raw;
          }
        } else if (rc.tag === 'w:tab') out += ' ';
        else if (rc.tag === 'w:br' || rc.tag === 'w:cr') out += '\n';
        else if (rc.tag === 'w:noBreakHyphen') out += '-';
      }
    }
  };
  walk(root, paraCaps);
  return out;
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

function extractHeaderFooterPhrases(xml: string, capsStyles: ReadonlySet<string>): string[] {
  const m = /<w:(hdr|ftr)\b/.exec(xml);
  if (!m) return [];
  const phrases: string[] = [];
  const walk = (container: Span) => {
    for (const child of directChildren(xml, container, ['w:p', 'w:tbl'])) {
      if (child.tag === 'w:p') {
        for (const part of extractParagraphText(xml.slice(child.span.start, child.span.end), capsStyles).split('\n')) {
          const norm = normalizeLegalText(part);
          if (norm) phrases.push(norm);
        }
      } else {
        for (const tr of directChildren(xml, child.span, ['w:tr'])) {
          for (const tc of directChildren(xml, tr.span, ['w:tc'])) walk(tc.span);
        }
      }
    }
  };
  walk(findElementSpan(xml, `w:${m[1]!}`, m.index));
  return phrases;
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

function buildFieldLookup(pin: OriginalContractTemplatePin, report: TemplateReadinessReport) {
  const bodyFields = new Map<number, ExpectedFieldMeta[]>();
  const nonRepeatTable = new Map<string, ExpectedFieldMeta[]>();
  const forbidden = new Set<string>();
  type RowSpec = { table: number; rowIndex: number; seq: number; fields: TemplatePinField[] };
  const groups: Record<TemplateRepeatGroup, Map<number, RowSpec>> = { sov: new Map(), allowance: new Map() };

  for (const field of pin.fields) {
    const keepToken = field.cls === 'blank_until_signing' && (field.blankBehavior === 'leave_untouched' || report.proofOptions.signingBlankMode === 'keep_token');
    if (!keepToken && field.token.trim()) forbidden.add(normalizeLegalText(field.token));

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
      const list = bodyFields.get(Number(bMatch[1])) ?? [];
      list.push(meta);
      bodyFields.set(Number(bMatch[1]), list);
    } else if (tMatch) {
      const key = `${Number(tMatch[1])}:${Number(tMatch[2])}:${Number(tMatch[3])}`;
      const list = nonRepeatTable.get(key) ?? [];
      list.push(meta);
      nonRepeatTable.set(key, list);
    }
  }

  const tableCellFields = new Map<string, ExpectedFieldMeta[]>();
  const rowDeltas = new Map<number, { afterRow: number; delta: number }[]>();

  const registerRepeat = (group: TemplateRepeatGroup, actualCount: number) => {
    const specs = [...groups[group].values()].sort((a, b) => a.seq - b.seq);
    if (specs.length === 0) return;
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

    const active = group === 'allowance' && actualCount === 0
      ? (report.proofOptions.zeroAllowanceMode === 'none_row' ? 1 : 0)
      : actualCount;
    const removeUnused = report.proofOptions.unusedRowMode === 'remove'
      || (group === 'allowance' && actualCount === 0 && report.proofOptions.zeroAllowanceMode === 'remove');
    const finalCount = active > sampleCount ? active : removeUnused ? active : sampleCount;
    const delta = finalCount - sampleCount;
    if (delta !== 0) {
      const list = rowDeltas.get(tableIdx) ?? [];
      list.push({ afterRow: specs[sampleCount - 1]!.rowIndex, delta });
      rowDeltas.set(tableIdx, list);
    }
    for (let i = 0; i < active; i += 1) {
      const spec = specs[Math.min(i, sampleCount - 1)]!;
      const rowIdx = specs[0]!.rowIndex + i;
      spec.fields.forEach((field, slot) => {
        const m = tableLocRe.exec(field.loc);
        if (!m) return;
        const cellIdx = Number(m[3]);
        const key = `${tableIdx}:${rowIdx}:${cellIdx}`;
        const list = tableCellFields.get(key) ?? [];
        list.push({
          loc: `T${tableIdx}.r${rowIdx}.c${cellIdx}`,
          key: deriveRepeatingKey(pin, bySeq, group, i + 1, slot),
          ...(field.label ? { label: field.label } : {}),
          cls: field.cls,
          dollarPrefixed: field.dollarPrefixed,
          repeatGroup: group,
          repeatRowNumber: i + 1,
        });
        tableCellFields.set(key, list);
      });
    }
  };

  registerRepeat('sov', report.reconciliation.scheduleOfValues.length);
  registerRepeat('allowance', report.reconciliation.allowances.length);

  for (const [key, metas] of nonRepeatTable) {
    const [t, rOrig, c] = key.split(':').map(Number) as [number, number, number];
    let r = rOrig;
    for (const s of rowDeltas.get(t) ?? []) if (r > s.afterRow) r += s.delta;
    const next = tableCellFields.get(`${t}:${r}:${c}`) ?? [];
    next.push(...metas);
    tableCellFields.set(`${t}:${r}:${c}`, next);
  }
  return { bodyFields, tableCellFields, forbiddenTokens: [...forbidden] };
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
  const capsStyles = parseCapsStyles(readXml('word/styles.xml'));

  const headerPhrases: string[] = [];
  const footerPhrases: string[] = [];
  for (const part of parts) {
    if (/^word\/header\d*\.xml$/i.test(part.name)) headerPhrases.push(...extractHeaderFooterPhrases(readXml(part.name) ?? '', capsStyles));
    else if (/^word\/footer\d*\.xml$/i.test(part.name)) footerPhrases.push(...extractHeaderFooterPhrases(readXml(part.name) ?? '', capsStyles));
  }

  const bodyStart = docXml.indexOf('<w:body');
  if (bodyStart < 0) fail('docx_digest_mismatch', 'template_fill_incomplete', 'Filled DOCX word/document.xml is missing <w:body>.');
  const bodySpan = findElementSpan(docXml, 'w:body', bodyStart);

  let pageWidthPt = usLetterWidthPt;
  let pageHeightPt = usLetterHeightPt;
  const marginsPt = { top: 72, right: 72, bottom: 72, left: 72, header: 36, footer: 36 };
  const lastSect = directChildren(docXml, bodySpan, ['w:sectPr']).at(-1);
  if (lastSect) {
    const sectXml = docXml.slice(lastSect.span.start, lastSect.span.end);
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
  }

  const { bodyFields, tableCellFields, forbiddenTokens } = buildFieldLookup(pin, report);
  const blocks: ExpectedDocxBlock[] = [];
  let pIdx = 0;
  let tIdx = 0;

  const collectCellParagraphs = (xml: string, container: Span): string[] => {
    const texts: string[] = [];
    const walk = (c: Span) => {
      for (const child of directChildren(xml, c, ['w:p', 'w:tbl'])) {
        if (child.tag === 'w:p') texts.push(extractParagraphText(xml.slice(child.span.start, child.span.end), capsStyles));
        else for (const tr of directChildren(xml, child.span, ['w:tr'])) for (const tc of directChildren(xml, tr.span, ['w:tc'])) walk(tc.span);
      }
    };
    walk(container);
    return texts;
  };

  for (const child of directChildren(docXml, bodySpan, ['w:p', 'w:tbl'])) {
    if (child.tag === 'w:p') {
      const idx = pIdx++;
      const lines = toExpectedLines([extractParagraphText(docXml.slice(child.span.start, child.span.end), capsStyles)]);
      if (lines.length > 0) blocks.push({ kind: 'paragraph', paragraphIndex: idx, lines, fields: bodyFields.get(idx) ?? [] });
    } else {
      const idx = tIdx++;
      const tblXml = docXml.slice(child.span.start, child.span.end);
      let maxCols = 0;
      const rows: ExpectedDocxRow[] = directChildren(tblXml, { start: 0, end: tblXml.length }, ['w:tr']).map((rowEl, rIdx) => {
        const rowXml = tblXml.slice(rowEl.span.start, rowEl.span.end);
        const trPr = directChildren(rowXml, { start: 0, end: rowXml.length }, ['w:trPr'])[0];
        const trPrXml = trPr ? rowXml.slice(trPr.span.start, trPr.span.end) : '';
        let gridCol = 0;
        const cells: ExpectedDocxCell[] = directChildren(rowXml, { start: 0, end: rowXml.length }, ['w:tc']).map((cellEl, cIdx) => {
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
            lines: toExpectedLines(collectCellParagraphs(cellXml, { start: 0, end: cellXml.length })),
            fields: tableCellFields.get(`${idx}:${rIdx}:${cIdx}`) ?? [],
          };
        });
        if (gridCol > maxCols) maxCols = gridCol;
        return { rowIndex: rIdx, isHeaderRow: flagOn(trPrXml, 'w:tblHeader'), cantSplit: flagOn(trPrXml, 'w:cantSplit'), cells };
      });
      blocks.push({ kind: 'table', tableIndex: idx, gridColumnCount: maxCols, rows });
    }
  }

  return { filledDocxSha256: sha256HexBytes(filledDocxBytes), pageWidthPt, pageHeightPt, marginsPt, headerPhrases, footerPhrases, forbiddenTokens, blocks };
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
};

type RejectedDiag = {
  pageIndex: number;
  normalized: string;
  bbox: PdfRect;
  reason: PdfSpanRejectionReason;
};

function isFiniteRect(rect: unknown): rect is PdfRect {
  if (!rect || typeof rect !== 'object') return false;
  const r = rect as Record<string, unknown>;
  return typeof r.x0 === 'number' && Number.isFinite(r.x0)
    && typeof r.y0 === 'number' && Number.isFinite(r.y0)
    && typeof r.x1 === 'number' && Number.isFinite(r.x1)
    && typeof r.y1 === 'number' && Number.isFinite(r.y1)
    && r.x0 <= r.x1 + 0.01 && r.y0 <= r.y1 + 0.01;
}

function spanRejectionReason(span: PdfEvidenceSpan, pageW: number, pageH: number, printableBottomPt: number): PdfSpanRejectionReason | null {
  const mode = span.renderMode ?? 0;
  if (mode === 3 || mode === 7) return 'invisible_render_mode';
  if ((span.opacity ?? 1) <= minOpacity) return 'transparent';
  if (span.fontSizePt < minFontSizePt) return 'microscopic';
  if (span.clipped === true) return 'clipped';
  if (span.clipBox) {
    const { bbox: b, clipBox: c } = span;
    if (b.x0 < c.x0 - clipProtrudeTolPt || b.y0 < c.y0 - clipProtrudeTolPt || b.x1 > c.x1 + clipProtrudeTolPt || b.y1 > c.y1 + clipProtrudeTolPt) {
      return 'clipped';
    }
  }
  if (span.bbox.x0 < -0.5 || span.bbox.y0 < -0.5 || span.bbox.x1 > pageW + 0.5 || span.bbox.y1 > pageH + 0.5) return 'off_page';
  if (span.rasterVisible === false) return 'hidden_in_raster';
  if (span.colorLuminance !== undefined && span.colorLuminance > maxWhiteLum && span.hasDarkBackground !== true && span.rasterVisible !== true) {
    return 'white_on_white';
  }
  if (span.artifactRole !== 'footer' && span.bbox.y1 > printableBottomPt) return 'below_printable_body';
  return null;
}

function spanToWordBoxes(span: PdfEvidenceSpan): PdfEvidenceWordBox[] {
  if (Array.isArray(span.words) && span.words.length > 0) {
    const out: PdfEvidenceWordBox[] = [];
    for (const w of span.words) {
      if (!isFiniteRect(w.bbox)) fail('unsupported_extraction_evidence', 'malformed_evidence_span', 'Extractor word entry has invalid coordinates.');
      const norm = normalizeLegalText(w.text);
      if (!norm) continue;
      for (const piece of norm.split(' ')) if (piece) out.push({ text: piece, bbox: w.bbox });
    }
    return out;
  }
  const words = normalizeLegalText(span.text).split(' ').filter(Boolean);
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

function sortReadingOrder(tokens: readonly PdfToken[]): PdfToken[] {
  return [...tokens].sort((a, b) =>
    a.pageIndex - b.pageIndex
    || (Math.abs(a.bbox.y0 - b.bbox.y0) > lineMergeTolPt ? a.bbox.y0 - b.bbox.y0 : a.bbox.x0 - b.bbox.x0),
  );
}

function isolateHeadersFooters(
  pagesTokens: readonly (readonly PdfToken[])[],
  plan: DocxVerificationPlan,
  pageHeights: readonly number[],
): { bodyTokens: PdfToken[]; headerFooterTokens: PdfToken[]; isolatedLineCount: number } {
  type VLine = { pageIndex: number; y0: number; y1: number; text: string; tokens: PdfToken[]; artifactRole?: PdfToken['artifactRole'] };
  const linesByPage: VLine[][] = pagesTokens.map((tokens) => {
    const lines: VLine[] = [];
    for (const tok of sortReadingOrder(tokens)) {
      const line = lines.find((l) => Math.abs(l.y0 - tok.bbox.y0) <= lineMergeTolPt && l.artifactRole === tok.artifactRole);
      if (line) {
        line.tokens.push(tok);
        line.y0 = Math.min(line.y0, tok.bbox.y0);
        line.y1 = Math.max(line.y1, tok.bbox.y1);
      } else {
        lines.push({ pageIndex: tok.pageIndex, y0: tok.bbox.y0, y1: tok.bbox.y1, text: '', tokens: [tok], ...(tok.artifactRole ? { artifactRole: tok.artifactRole } : {}) });
      }
    }
    for (const l of lines) {
      l.tokens.sort((a, b) => a.bbox.x0 - b.bbox.x0);
      l.text = l.tokens.map((t) => t.text).join(' ');
    }
    return lines;
  });

  const hdrPhrases = plan.headerPhrases.map(normalizeLegalText).filter(Boolean);
  const ftrPhrases = plan.footerPhrases.map(normalizeLegalText).filter(Boolean);
  const topZonePt = Math.max(54, plan.marginsPt.top - 4) + 8;
  const botZoneOffsetPt = Math.max(54, plan.marginsPt.bottom - 4) + 8;

  const topRepeats = new Map<string, Set<number>>();
  const botRepeats = new Map<string, Set<number>>();
  linesByPage.forEach((lines, p) => {
    const h = pageHeights[p] ?? plan.pageHeightPt;
    for (const l of lines) {
      if (l.y1 <= topZonePt) {
        const k = `${Math.round(l.y0 / 4)}:${l.text}`;
        (topRepeats.get(k) ?? topRepeats.set(k, new Set()).get(k)!).add(p);
      }
      if (l.y0 >= h - botZoneOffsetPt) {
        const k = `${Math.round(l.y0 / 4)}:${l.text.replace(/\d+/g, '#')}`;
        (botRepeats.get(k) ?? botRepeats.set(k, new Set()).get(k)!).add(p);
      }
    }
  });

  const bodyTokens: PdfToken[] = [];
  const headerFooterTokens: PdfToken[] = [];
  let isolatedLineCount = 0;

  linesByPage.forEach((lines, p) => {
    const h = pageHeights[p] ?? plan.pageHeightPt;
    for (const l of lines) {
      const inTop = l.y1 <= topZonePt;
      const inBot = l.y0 >= h - botZoneOffsetPt;
      const isHdr = inTop && (hdrPhrases.some((ph) => l.text === ph || l.text.includes(ph) || ph.includes(l.text)) || (topRepeats.get(`${Math.round(l.y0 / 4)}:${l.text}`)?.size ?? 0) >= 2);
      const isFtr = inBot && (/^(?:page\s+)?\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(l.text) || ftrPhrases.some((ph) => l.text === ph || l.text.includes(ph) || ph.includes(l.text)) || (botRepeats.get(`${Math.round(l.y0 / 4)}:${l.text.replace(/\d+/g, '#')}`)?.size ?? 0) >= 2);
      if (l.artifactRole === 'header' || l.artifactRole === 'footer' || isHdr || isFtr) {
        headerFooterTokens.push(...l.tokens);
        isolatedLineCount += 1;
      } else {
        bodyTokens.push(...l.tokens);
      }
    }
  });
  return { bodyTokens: sortReadingOrder(bodyTokens), headerFooterTokens, isolatedLineCount };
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
  const localConsumed = new Set(consumed);
  const allIds: number[] = [];
  let lineMinPos = bounds.minPos;
  let firstRange: MatchedRange | null = null;
  let lastRange: MatchedRange | null = null;
  let minX0 = Infinity;
  let maxX1 = -Infinity;
  const tableLocDetails = ctx.tableIndex !== undefined ? { tableIndex: ctx.tableIndex, rowIndex: ctx.rowIndex, cellIndex: ctx.cellIndex } : {};

  for (const line of lines) {
    const hit = matchLogicalLine(line.normalized, candidates, localConsumed, { ...bounds, minPos: lineMinPos });
    if (!hit) {
      if (line.hardBreakBefore && lastRange) {
        const collapsed = matchLogicalLine(line.normalized, candidates, localConsumed, { ...bounds, minPos: { pageIndex: lastRange.endPage, y: lastRange.endY0 - lineMergeTolPt } });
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
    for (const id of hit.tokenIds) { localConsumed.add(id); allIds.push(id); }
    firstRange ??= hit;
    lastRange = hit;
    minX0 = Math.min(minX0, hit.minX0);
    maxX1 = Math.max(maxX1, hit.maxX1);
    lineMinPos = { pageIndex: hit.endPage, y: hit.endY0 + hardBreakStepPt };
  }

  for (const id of allIds) consumed.add(id);
  return { tokenIds: allIds, startPage: firstRange!.startPage, endPage: lastRange!.endPage, startY0: firstRange!.startY0, endY0: lastRange!.endY0, endY1: lastRange!.endY1, minX0, maxX1 };
}

function consumeContinuationHeaders(
  headerRows: readonly ExpectedDocxRow[],
  startPage: number,
  maxPage: number,
  bodyTokens: readonly PdfToken[],
  consumed: Set<number>,
  colBands: ReadonlyMap<number, { minX: number; maxX: number }>,
  topMarginPt: number,
): void {
  for (let pageIdx = startPage + 1; pageIdx <= maxPage; pageIdx += 1) {
    const tentative = new Set<number>();
    let ok = true;
    let prevEndX = -Infinity;
    for (const hRow of headerRows) {
      for (const cell of hRow.cells) {
        if (cell.lines.length === 0) continue;
        const band = cell.gridSpan === 1 ? colBands.get(cell.gridColStart) : undefined;
        let lineCursor: CursorPos = { pageIndex: pageIdx, y: 0 };
        for (const line of cell.lines) {
          const hit = matchLogicalLine(line.normalized, bodyTokens, new Set([...consumed, ...tentative]), {
            minPos: lineCursor,
            maxPos: { pageIndex: pageIdx, y: topMarginPt + 90 },
            minX: band ? band.minX - 18 : prevEndX - colDisjointTolPt,
            ...(band ? { maxX: band.maxX + 18 } : {}),
            singleColumnMode: true,
          });
          if (!hit) { ok = false; break; }
          for (const id of hit.tokenIds) tentative.add(id);
          prevEndX = Math.max(prevEndX, hit.maxX1);
          lineCursor = { pageIndex: pageIdx, y: hit.endY0 + hardBreakStepPt };
        }
        if (!ok) break;
      }
      if (!ok) break;
    }
    if (ok && tentative.size > 0) for (const id of tentative) consumed.add(id);
  }
}

// ---------------------------------------------------------------------------
// Main verification entry point
// ---------------------------------------------------------------------------

/**
 * Verify that `renderedPdfBytes` (with its trusted clip-aware/visibility-aware `evidence`)
 * visibly renders every required agreement paragraph, line break, table row, and cell amount
 * from `filledDocxBytes` in source order and in the right 2D row/column position.
 */
export function verifyRenderedContractCompleteness(input: VerifyRenderedContractInput): RenderedContractCompletenessReceipt {
  const { filledDocxBytes, pin, report, renderedPdfBytes, evidence, codecs, binding, bindingDigest, expectedFilledDocxSha256, options } = input;

  // 1. Validate DOCX readiness and exact byte/binding identity.
  if (!report.customerReady) fail('docx_digest_mismatch', 'template_fill_incomplete', 'Cannot verify rendered PDF while template readiness has unresolved issues.', { issues: report.issues });
  const actualDocxSha256 = sha256HexBytes(filledDocxBytes);
  if (expectedFilledDocxSha256 !== undefined && expectedFilledDocxSha256 !== actualDocxSha256) {
    fail('docx_digest_mismatch', 'docx_digest_mismatch', 'Filled DOCX bytes do not match expectedFilledDocxSha256.', { expectedFilledDocxSha256, actualFilledDocxSha256: actualDocxSha256 });
  }
  if (binding) {
    if (binding.filledDocxSha256 !== actualDocxSha256 || binding.templateSha256 !== pin.templateSha256 || canonicalJson(binding.resolvedValues) !== canonicalJson(report.resolvedValues)) {
      fail('docx_digest_mismatch', 'binding_mismatch', 'Filled DOCX, template digest, or resolvedValues do not match the server-owned binding identity.', { expectedFilledDocxSha256: binding.filledDocxSha256, actualFilledDocxSha256: actualDocxSha256 });
    }
  }

  // 2. Validate rendered PDF bytes and upright US Letter structure via existing importPdfDocument.
  if (renderedPdfBytes.byteLength === 0 || renderedPdfBytes.byteLength > maxRenderedContractPdfBytes) {
    fail('rendered_agreement_pdf_invalid', 'pdf_invalid', `Rendered agreement PDF size (${renderedPdfBytes.byteLength} bytes) is outside allowed bounds.`, { byteLength: renderedPdfBytes.byteLength });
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

  // 3. Validate trusted extractor contract and exact PDF SHA-256 / page-geometry correspondence.
  if (!evidence || typeof evidence !== 'object' || evidence.schema !== renderedPdfTextEvidenceSchema) {
    fail('unsupported_extraction_evidence', 'unsupported_schema', `Unsupported PDF extraction evidence schema (expected ${renderedPdfTextEvidenceSchema}).`);
  }
  if (!hex64.test(evidence.renderedPdfSha256) || evidence.renderedPdfSha256 !== actualPdfSha256) {
    fail('pdf_digest_mismatch', 'pdf_digest_mismatch', 'Extraction evidence renderedPdfSha256 does not match renderedPdfBytes.', { evidencePdfSha256: evidence.renderedPdfSha256, actualPdfSha256 });
  }
  if (!evidence.extractor?.name?.trim() || !evidence.extractor?.version?.trim()) {
    fail('unsupported_extraction_evidence', 'untrusted_extractor', 'Extraction evidence must identify a named, versioned PDF extractor.');
  }
  if (evidence.capabilities?.clipAware !== true) {
    fail('unsupported_extraction_evidence', 'clip_unaware_extractor', 'Extraction evidence must come from a clip-aware PDF extractor.', { extractor: evidence.extractor });
  }
  if (evidence.capabilities?.visibilityAware !== true) {
    fail('unsupported_extraction_evidence', 'visibility_unaware_extractor', 'Extraction evidence must come from a visibility-aware PDF extractor.', { extractor: evidence.extractor });
  }
  if (options?.requireRasterVisibility && evidence.capabilities.rasterVisibilityVerified !== true) {
    fail('unsupported_extraction_evidence', 'raster_verification_required', 'Independent raster visibility verification was required but not provided.', { extractor: evidence.extractor });
  }
  if (!Array.isArray(evidence.pages) || evidence.pages.length !== importedPdf.pages.length) {
    fail('unsupported_extraction_evidence', 'page_count_mismatch', `Extraction evidence reports ${Array.isArray(evidence.pages) ? evidence.pages.length : 0} pages, but PDF has ${importedPdf.pages.length}.`);
  }

  // 4. Extract expected DOCX spine and validate/filter positioned evidence spans.
  const plan = extractDocxVerificationPlan(filledDocxBytes, pin, report, codecs, options?.docxLimits);

  let nextTokenId = 1;
  let totalSpans = 0;
  let totalUnmapped = 0;
  const allTokensByPage: PdfToken[][] = [];
  const rejectedDiagnostics: RejectedDiag[] = [];
  const pageHeights: number[] = [];

  for (let i = 0; i < evidence.pages.length; i += 1) {
    const evPage = evidence.pages[i]!;
    const [, , pdfW, pdfH] = importedPdf.pages[i]!.box;
    if (evPage.pageIndex !== i || !Number.isFinite(evPage.width) || !Number.isFinite(evPage.height) || Math.abs(evPage.width - pdfW) > pageBoxTolPt || Math.abs(evPage.height - pdfH) > pageBoxTolPt) {
      fail('unsupported_extraction_evidence', 'page_box_mismatch', `Evidence page ${i + 1} box (${evPage.width}x${evPage.height}) does not match PDF box (${pdfW}x${pdfH}).`, { page: i + 1 });
    }
    if (Array.isArray(evPage.unsupportedFeatures) && evPage.unsupportedFeatures.length > 0) {
      fail('rendered_agreement_pdf_unverifiable', 'unsupported_pdf_feature', `Rendered PDF page ${i + 1} uses unsupported features: ${evPage.unsupportedFeatures.join(', ')}.`, { page: i + 1, unsupportedFeatures: evPage.unsupportedFeatures });
    }
    if (!Number.isSafeInteger(evPage.unmappedGlyphCount) || evPage.unmappedGlyphCount < 0) {
      fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence page ${i + 1} has invalid unmappedGlyphCount.`, { page: i + 1 });
    }
    totalUnmapped += evPage.unmappedGlyphCount;
    if (!Array.isArray(evPage.spans) || evPage.spans.length > maxEvidenceSpansPerPage || (totalSpans += evPage.spans.length) > maxEvidenceTotalSpans) {
      fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence span count on page ${i + 1} is invalid or exceeds caps.`, { page: i + 1 });
    }

    pageHeights.push(evPage.height);
    const printableBottomPt = evPage.height - Math.max(18, Math.min(plan.marginsPt.bottom, plan.marginsPt.footer) * 0.5);
    for (const rej of evPage.rejectedSpans ?? []) {
      if (rej && typeof rej.text === 'string' && isFiniteRect(rej.bbox)) {
        const norm = normalizeLegalText(rej.text);
        if (norm) rejectedDiagnostics.push({ pageIndex: i, normalized: norm, bbox: rej.bbox, reason: rej.reason });
      }
    }

    const pageTokens: PdfToken[] = [];
    for (const span of evPage.spans) {
      if (!span || typeof span.text !== 'string' || !isFiniteRect(span.bbox) || typeof span.fontSizePt !== 'number' || !Number.isFinite(span.fontSizePt) || span.fontSizePt <= 0 || (span.opacity !== undefined && (!Number.isFinite(span.opacity) || span.opacity < 0 || span.opacity > 1)) || (span.clipBox !== undefined && !isFiniteRect(span.clipBox))) {
        fail('unsupported_extraction_evidence', 'malformed_evidence_span', `Evidence on page ${i + 1} contains a malformed span.`, { page: i + 1 });
      }
      const norm = normalizeLegalText(span.text);
      if (!norm) continue;
      const rejection = spanRejectionReason(span, evPage.width, evPage.height, printableBottomPt);
      if (rejection) {
        rejectedDiagnostics.push({ pageIndex: i, normalized: norm, bbox: span.bbox, reason: rejection });
        continue;
      }
      for (const wb of spanToWordBoxes(span)) {
        pageTokens.push({ id: nextTokenId++, pageIndex: i, text: wb.text, bbox: wb.bbox, ...(span.artifactRole ? { artifactRole: span.artifactRole } : {}) });
      }
    }
    allTokensByPage.push(pageTokens);
  }

  if (totalUnmapped > 0) fail('rendered_agreement_pdf_unverifiable', 'unmapped_font_glyphs', `Rendered PDF contains ${totalUnmapped} unmapped font glyph(s) without valid Unicode mappings.`, { unmappedGlyphCount: totalUnmapped });
  if (allTokensByPage.every((list) => list.length === 0)) fail('rendered_agreement_pdf_unverifiable', 'no_extractable_text', 'Rendered PDF contains zero extractable visible text (rasterized or outlined output).');

  // 5. Isolate running headers/footers and verify zero unreplaced template tokens remain.
  const { bodyTokens, headerFooterTokens, isolatedLineCount } = isolateHeadersFooters(allTokensByPage, plan, pageHeights);
  if (plan.forbiddenTokens.length > 0) {
    for (const tok of [...bodyTokens, ...headerFooterTokens]) {
      for (const forbidden of plan.forbiddenTokens) {
        if (tok.text.includes(forbidden)) {
          fail('rendered_agreement_pdf_incomplete', 'unreplaced_template_token', `Unreplaced template placeholder ${forbidden} is visible on page ${tok.pageIndex + 1}.`, { token: forbidden, page: tok.pageIndex + 1 });
        }
      }
    }
  }

  // 6. Walk expected DOCX spine in strict source order with 2D table row/column anti-decoy invariants.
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

    const tableStartPage = docCursor.pageIndex;
    let tableRowMinPos: CursorPos = { pageIndex: docCursor.pageIndex, y: Math.max(0, docCursor.y - 2) };
    const colBands = new Map<number, { minX: number; maxX: number }>();
    const headerRows = block.rows.filter((r) => r.isHeaderRow);
    let contHeadersConsumed = false;

    for (const row of block.rows) {
      const nonEmpty = row.cells.filter((c) => c.lines.length > 0);
      if (nonEmpty.length === 0) continue;
      if (!row.isHeaderRow && headerRows.length > 0 && !contHeadersConsumed) {
        consumeContinuationHeaders(headerRows, tableStartPage, evidence.pages.length - 1, bodyTokens, consumed, colBands, plan.marginsPt.top);
        contHeadersConsumed = true;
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
            const wrongCol = matchLogicalLine(firstLine.normalized, bodyTokens, new Set(consumed), { minPos: tableRowMinPos });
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
            // If a rejected (clipped/hidden/white-on-white/transparent/Tr=3) span exists inside this row's own band & column, report that exact root cause.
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
    docCursor = tableRowMinPos;
    tablesVerified += 1;
  }

  const receiptBody = {
    schema: renderedContractCompletenessSchema,
    templateSha256: pin.templateSha256,
    filledDocxSha256: plan.filledDocxSha256,
    renderedPdfSha256: actualPdfSha256,
    bindingDigest: bindingDigest ?? null,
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
