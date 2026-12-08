import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { pinSyntheticNoticeForm, syntheticEdgeContentNoticeFormPdf } from '../checks/approved-form-fixture.ts';
import { noticeToCustomerForm } from '../src/documents/notice-form.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import {
  syntheticOriginalContractTemplate,
  syntheticRenderedAgreementPdf,
  syntheticZeroAllowanceInputs,
} from '../checks/contract-template-fixture.ts';
import {
  verifiedWorkingPreviewKeepBlockedIssue,
  type ContractPacketDocument,
} from '../src/documents/contract-packet.ts';
import type { OriginalContractTemplatePin, TemplateReadinessReport } from '../src/documents/original-contract-template.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { PdfFile, type PdfValue } from '../src/documents/pdf-page-import.ts';
import {
  extractDocxVerificationPlan,
  renderedContractCompletenessSchema,
  renderedPdfTextEvidenceSchema,
  type DocxVerificationPlan,
  type PdfEvidencePage,
  type PdfEvidenceSpan,
  type RenderedContractCompletenessReceipt,
} from '../src/documents/rendered-contract-completeness.ts';
import { canonicalJson } from '../src/jobs/revision.ts';
import {
  contractConverterDocxMediaType,
  contractConverterErrorSchema,
  contractConverterPath,
  contractConverterResponseSchema,
  createFetchContractConverterTransport,
  createServerContractConverter,
  decodeStrictBase64Bounded,
  pinnedLibreOfficeFilter,
  registeredContractConverterExtractor,
  type ContractConverterTransport,
  type ContractConverterTransportRequest,
  type ContractConverterTransportResponse,
} from './contract-converter.ts';
import { createLocalContractConverter, createLoopbackConverterFetcher, parseContractConverterTarget } from './contract-converter-local.ts';
import { nodeContractConverterCodecs } from './contract-template-store.ts';
import { createJobStore } from './job-store.ts';
import { listenerOptions, listenerUsage } from './listen-options.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, runOperation, runOperationAsync, type OperationAnswer } from './operations.ts';

const actor = { kind: 'agent', label: 'Converter integration test' } as const;
const inflate = (bytes: Uint8Array, maxOutputLength = 16 * 1024 * 1024) =>
  new Uint8Array(inflateSync(bytes, { maxOutputLength }));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const shaText = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) {
    assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  }
  return answer.result as T;
}

function refused(answer: OperationAnswer, code: string, status: number) {
  assert.equal(answer.ok, false, `${answer.operation} should refuse with ${code}`);
  if (answer.ok) return assert.fail();
  assert.equal(answer.error.code, code, answer.error.message);
  assert.equal(httpStatus(answer), status);
  return answer.error;
}

function snapshotDataDir(directory: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(directory)) return out;
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      Object.assign(out, snapshotDataDir(full, rel));
    } else {
      out[rel] = sha(readFileSync(full));
    }
  }
  return out;
}

function readPdfPages(bytes: Uint8Array) {
  const file = new PdfFile(bytes, inflate);
  const root = file.dict(file.trailer.entries.get('Root'), 'Catalog');
  const pagesDict = file.dict(root.entries.get('Pages'), 'Pages');
  const kids = file.resolve(pagesDict.entries.get('Kids')) as { items: PdfValue[] };
  return kids.items.map((kid) => {
    const page = file.dict(kid, 'Page');
    const box = (file.resolve(page.entries.get('MediaBox')) as { items: { value: number }[] }).items.map((i) => i.value);
    const contents = page.entries.get('Contents') as { num: number };
    const stream = file.object(contents.num);
    return {
      box,
      content: latin1(file.decode(stream.value, stream.stream!)),
    };
  });
}

type Matrix6 = [number, number, number, number, number, number];
type Box4 = [number, number, number, number];

type DecodedPdfTextDraw = {
  text: string;
  source: 'page' | 'xobject';
  xobjectName?: string;
  paintOrder: number;
  x: number;
  y: number;
  fontSizePt: number;
  box: Box4;
};

type DecodedPdfXObjectDraw = {
  name: string;
  paintOrder: number;
  ctm: Matrix6;
  sourceBox: Box4;
  pageBox: Box4;
  rawStreamBytes: Uint8Array;
};

type DecodedPdfPageGeometry = {
  mediaBox: Box4;
  xobjects: DecodedPdfXObjectDraw[];
  texts: DecodedPdfTextDraw[];
};

function multiplyMatrix(a: Matrix6, b: Matrix6): Matrix6 {
  // PDF row-vector concatenation: p' = p * b * a (when `b` is concatenated onto current CTM `a`).
  return [
    b[0] * a[0] + b[1] * a[2],
    b[0] * a[1] + b[1] * a[3],
    b[2] * a[0] + b[3] * a[2],
    b[2] * a[1] + b[3] * a[3],
    b[4] * a[0] + b[5] * a[2] + a[4],
    b[4] * a[1] + b[5] * a[3] + a[5],
  ];
}

function transformPoint(m: Matrix6, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function transformBox(m: Matrix6, [x0, y0, x1, y1]: Box4): Box4 {
  const corners = [
    transformPoint(m, x0, y0),
    transformPoint(m, x1, y0),
    transformPoint(m, x0, y1),
    transformPoint(m, x1, y1),
  ];
  return [
    Math.min(...corners.map((c) => c[0])),
    Math.min(...corners.map((c) => c[1])),
    Math.max(...corners.map((c) => c[0])),
    Math.max(...corners.map((c) => c[1])),
  ];
}

function boxesOverlap(a: Box4, b: Box4, epsilon = 0.01): boolean {
  return a[0] < b[2] - epsilon && a[2] > b[0] + epsilon && a[1] < b[3] - epsilon && a[3] > b[1] + epsilon;
}

type StreamToken =
  | { kind: 'num'; value: number }
  | { kind: 'name'; value: string }
  | { kind: 'str'; value: string }
  | { kind: 'arr'; items: StreamToken[] }
  | { kind: 'op'; value: string };

function tokenizePdfContent(content: string): StreamToken[] {
  const tokens: StreamToken[] = [];
  let pos = 0;
  const len = content.length;
  const isWs = (c: number) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
  const isDelim = (c: number) => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;

  const skipWs = () => {
    while (pos < len) {
      const c = content.charCodeAt(pos);
      if (isWs(c)) pos += 1;
      else if (c === 37) {
        while (pos < len && content.charCodeAt(pos) !== 10 && content.charCodeAt(pos) !== 13) pos += 1;
      } else break;
    }
  };

  const readToken = (): StreamToken | null => {
    skipWs();
    if (pos >= len) return null;
    const c = content.charCodeAt(pos);
    if (c === 40) {
      pos += 1;
      let out = '';
      let depth = 1;
      while (pos < len) {
        const ch = content.charCodeAt(pos++);
        if (ch === 92) {
          const next = content.charCodeAt(pos++);
          if (next === 110) out += '\n';
          else if (next === 114) out += '\r';
          else if (next === 116) out += '\t';
          else if (next >= 48 && next <= 55) {
            let oct = next - 48;
            for (let k = 0; k < 2 && pos < len && content.charCodeAt(pos) >= 48 && content.charCodeAt(pos) <= 55; k += 1) {
              oct = oct * 8 + content.charCodeAt(pos++) - 48;
            }
            out += String.fromCharCode(oct & 0xff);
          } else {
            out += String.fromCharCode(next);
          }
          continue;
        }
        if (ch === 40) depth += 1;
        if (ch === 41 && --depth === 0) return { kind: 'str', value: out };
        out += String.fromCharCode(ch);
      }
      return { kind: 'str', value: out };
    }
    if (c === 60 && content.charCodeAt(pos + 1) === 60) {
      pos += 2;
      return { kind: 'op', value: '<<' };
    }
    if (c === 62 && content.charCodeAt(pos + 1) === 62) {
      pos += 2;
      return { kind: 'op', value: '>>' };
    }
    if (c === 60) {
      pos += 1;
      let hex = '';
      while (pos < len && content.charCodeAt(pos) !== 62) {
        const ch = content[pos++]!;
        if (/[0-9A-Fa-f]/.test(ch)) hex += ch;
      }
      pos += 1;
      if (hex.length % 2) hex += '0';
      let out = '';
      for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      return { kind: 'str', value: out };
    }
    if (c === 91) {
      pos += 1;
      const items: StreamToken[] = [];
      for (;;) {
        skipWs();
        if (pos >= len || content.charCodeAt(pos) === 93) {
          pos += 1;
          return { kind: 'arr', items };
        }
        const item = readToken();
        if (!item) break;
        items.push(item);
      }
      return { kind: 'arr', items };
    }
    if (c === 47) {
      pos += 1;
      const start = pos;
      while (pos < len && !isWs(content.charCodeAt(pos)) && !isDelim(content.charCodeAt(pos))) pos += 1;
      return { kind: 'name', value: content.slice(start, pos) };
    }
    const start = pos;
    while (pos < len && !isWs(content.charCodeAt(pos)) && !isDelim(content.charCodeAt(pos))) pos += 1;
    const word = content.slice(start, pos);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return { kind: 'num', value: Number(word) };
    return { kind: 'op', value: word };
  };

  for (;;) {
    const tok = readToken();
    if (!tok) break;
    tokens.push(tok);
  }
  return tokens;
}

/**
 * Decode every page of a real emitted PDF: resolves page /Contents and all Form XObjects, executes graphics-state
 * matrices (`q`/`Q`/`cm`) and text positioning (`BT`/`Tf`/`Tm`/`Td`/`TD`/`Tj`/`TJ`/`Do`) in paint order, and returns
 * exact page-space coordinates and bounding boxes for every drawn text run and Form XObject.
 */
function decodeEmittedPdfGeometry(bytes: Uint8Array): DecodedPdfPageGeometry[] {
  const file = new PdfFile(bytes, inflate);
  const root = file.dict(file.trailer.entries.get('Root'), 'Catalog');
  const pagesDict = file.dict(root.entries.get('Pages'), 'Pages');
  const kids = file.resolve(pagesDict.entries.get('Kids')) as { items: PdfValue[] };

  return kids.items.map((kid) => {
    const page = file.dict(kid, 'Page');
    const mediaBox = (file.resolve(page.entries.get('MediaBox')) as { items: { value: number }[] }).items.map((i) => i.value) as Box4;
    const contents = page.entries.get('Contents') as { num: number };
    const stream = file.object(contents.num);
    const pageContent = latin1(file.decode(stream.value, stream.stream!));
    const resources = file.resolve(page.entries.get('Resources'));
    const xobjMap = new Map<string, { bbox: Box4; matrix: Matrix6; rawStreamBytes: Uint8Array; decodedContent: string }>();
    if (resources?.kind === 'dict') {
      const xobjs = file.resolve(resources.entries.get('XObject'));
      if (xobjs?.kind === 'dict') {
        for (const [name, ref] of xobjs.entries) {
          if (ref.kind !== 'ref') continue;
          const obj = file.object(ref.num);
          if (obj.value.kind !== 'dict' || !obj.stream) continue;
          const subtype = obj.value.entries.get('Subtype');
          if (subtype?.kind !== 'name' || subtype.value !== 'Form') continue;
          const bboxVal = file.resolve(obj.value.entries.get('BBox')) as { items: { value: number }[] } | undefined;
          const bbox = (bboxVal?.items.map((i) => i.value) ?? [0, 0, 612, 792]) as Box4;
          const matVal = file.resolve(obj.value.entries.get('Matrix')) as { items: { value: number }[] } | undefined;
          const matrix = (matVal?.items.map((i) => i.value) ?? [1, 0, 0, 1, 0, 0]) as Matrix6;
          xobjMap.set(name, {
            bbox,
            matrix,
            rawStreamBytes: obj.stream,
            decodedContent: latin1(file.decode(obj.value, obj.stream)),
          });
        }
      }
    }

    const xobjects: DecodedPdfXObjectDraw[] = [];
    const texts: DecodedPdfTextDraw[] = [];
    let paintOrder = 0;

    const walk = (content: string, initialCtm: Matrix6, source: 'page' | 'xobject', xobjectName?: string) => {
      const tokens = tokenizePdfContent(content);
      const stack: Matrix6[] = [];
      let ctm: Matrix6 = [...initialCtm];
      let tm: Matrix6 = [1, 0, 0, 1, 0, 0];
      let tlm: Matrix6 = [1, 0, 0, 1, 0, 0];
      let fontSize = 10;
      let leading = 0;
      let operands: StreamToken[] = [];

      const recordText = (value: string) => {
        if (!value.trim()) return;
        const combined = multiplyMatrix(ctm, tm);
        const [x, y] = transformPoint(combined, 0, 0);
        const scaleY = Math.hypot(combined[2], combined[3]);
        const scaleX = Math.hypot(combined[0], combined[1]);
        const effSize = fontSize * scaleY;
        const estWidth = Math.max(1, value.length * fontSize * 0.48 * scaleX);
        paintOrder += 1;
        texts.push({
          text: value,
          source,
          ...(xobjectName ? { xobjectName } : {}),
          paintOrder,
          x,
          y,
          fontSizePt: effSize,
          box: [x, y - effSize * 0.22, x + estWidth, y + effSize * 0.72],
        });
      };

      for (const tok of tokens) {
        if (tok.kind !== 'op') {
          operands.push(tok);
          continue;
        }
        const op = tok.value;
        const nums = () => operands.filter((o): o is Extract<StreamToken, { kind: 'num' }> => o.kind === 'num').map((o) => o.value);
        switch (op) {
          case 'q':
            stack.push([...ctm]);
            break;
          case 'Q':
            ctm = stack.pop() ?? [...initialCtm];
            break;
          case 'cm': {
            const n = nums();
            if (n.length === 6) ctm = multiplyMatrix(ctm, n as Matrix6);
            break;
          }
          case 'BT':
            tm = [1, 0, 0, 1, 0, 0];
            tlm = [1, 0, 0, 1, 0, 0];
            break;
          case 'Tf': {
            const n = nums();
            if (n.length >= 1) fontSize = n[n.length - 1]!;
            break;
          }
          case 'TL': {
            const n = nums();
            if (n.length >= 1) leading = n[0]!;
            break;
          }
          case 'Tm': {
            const n = nums();
            if (n.length === 6) {
              tm = n as Matrix6;
              tlm = [...tm];
            }
            break;
          }
          case 'Td':
          case 'TD': {
            const n = nums();
            if (n.length >= 2) {
              const [tx, ty] = [n[n.length - 2]!, n[n.length - 1]!];
              if (op === 'TD') leading = -ty;
              tlm = multiplyMatrix(tlm, [1, 0, 0, 1, tx, ty]);
              tm = [...tlm];
            }
            break;
          }
          case 'T*':
            tlm = multiplyMatrix(tlm, [1, 0, 0, 1, 0, -leading]);
            tm = [...tlm];
            break;
          case 'Tj': {
            const str = operands.find((o): o is Extract<StreamToken, { kind: 'str' }> => o.kind === 'str');
            if (str) recordText(str.value);
            break;
          }
          case 'TJ': {
            const arr = operands.find((o): o is Extract<StreamToken, { kind: 'arr' }> => o.kind === 'arr');
            if (arr) {
              const joined = arr.items.filter((i): i is Extract<StreamToken, { kind: 'str' }> => i.kind === 'str').map((i) => i.value).join('');
              recordText(joined);
            }
            break;
          }
          case 'Do': {
            const nameTok = operands.find((o): o is Extract<StreamToken, { kind: 'name' }> => o.kind === 'name');
            if (nameTok && xobjMap.has(nameTok.value)) {
              const xobj = xobjMap.get(nameTok.value)!;
              const childCtm = multiplyMatrix(ctm, xobj.matrix);
              paintOrder += 1;
              xobjects.push({
                name: nameTok.value,
                paintOrder,
                ctm: childCtm,
                sourceBox: xobj.bbox,
                pageBox: transformBox(childCtm, xobj.bbox),
                rawStreamBytes: xobj.rawStreamBytes,
              });
              walk(xobj.decodedContent, childCtm, 'xobject', nameTok.value);
            }
            break;
          }
        }
        operands = [];
      }
    };

    walk(pageContent, [1, 0, 0, 1, 0, 0], 'page');
    return { mediaBox, xobjects, texts };
  });
}

function span(text: string, x0: number, y0: number, x1: number, y1: number, overrides: Partial<PdfEvidenceSpan> = {}): PdfEvidenceSpan {
  return {
    text,
    bbox: { x0, y0, x1, y1 },
    fontSizePt: 10.5,
    renderMode: 0,
    opacity: 1,
    colorLuminance: 0,
    clipped: false,
    rasterVisible: true,
    ...overrides,
  };
}

/** Synthesize a valid multi-page US Letter PDF and matching canonical PDFium evidence for a filled DOCX plan. */
function synthesizeConverterPayload(
  filledDocxBytes: Uint8Array,
  pin: OriginalContractTemplatePin,
  report: TemplateReadinessReport,
  options?: {
    edgeContent?: boolean;
    mutateEvidence?: (evidence: {
      schema: typeof renderedPdfTextEvidenceSchema;
      renderedPdfSha256: string;
      extractor: { name: string; version: string };
      capabilities: {
        clipAware: boolean;
        visibilityAware: boolean;
        rasterVisibilityVerified: boolean;
        clipGeometryVerified: boolean;
      };
      pages: PdfEvidencePage[];
    }) => void;
    mutateEnvelope?: (envelope: Record<string, unknown>) => void;
  },
) {
  const plan: DocxVerificationPlan = extractDocxVerificationPlan(filledDocxBytes, pin, report, nodeContractConverterCodecs);
  const lineH = 13.5;
  const topY = 72;
  const maxBodyY = 700;
  const pagesSpans: PdfEvidenceSpan[][] = [[]];
  let pageIdx = 0;
  let curY = topY;

  const ensureSpace = (needed: number) => {
    if (curY + needed > maxBodyY) {
      pageIdx += 1;
      pagesSpans.push([]);
      curY = topY;
    }
  };

  for (const block of plan.blocks) {
    if (block.kind === 'paragraph') {
      ensureSpace(block.lines.length * lineH + 6);
      for (const ln of block.lines) {
        if (ln.normalized) {
          pagesSpans[pageIdx]!.push(span(ln.normalized, 72, curY, 540, curY + 11));
        }
        curY += lineH;
      }
      curY += 6;
      continue;
    }

    const colCount = Math.max(1, block.gridColumnCount);
    const colW = (540 - 72) / colCount;
    for (const row of block.rows) {
      const maxLines = Math.max(1, ...row.cells.map((cell) => Math.max(1, cell.lines.length)));
      ensureSpace(maxLines * lineH + 8);
      for (const cell of row.cells) {
        const x0 = 72 + cell.gridColStart * colW + 2;
        const x1 = 72 + cell.gridColEnd * colW - 2;
        cell.lines.forEach((ln, idx) => {
          if (!ln.normalized) return;
          const y0 = curY + idx * lineH;
          pagesSpans[pageIdx]!.push(span(ln.normalized, x0, y0, x1, y0 + 11));
        });
      }
      curY += maxLines * lineH + 6;
    }
    curY += 8;
  }

  const pageCount = pagesSpans.length;
  const pdfBytes = syntheticRenderedAgreementPdf(
    Array.from({ length: pageCount }, (_, idx) => ({
      heading: `CHECKED AGREEMENT PAGE ${idx + 1} OF ${pageCount}`,
      lines: [`Synthetic verified agreement body page ${idx + 1}`],
      ...(options?.edgeContent
        ? {
            extraOps: [
              'q 1 g 0 0 612 792 re f Q',
              `BT /F1 8 Tf 10 781 Td (EDGE-TOP-AGREEMENT-PAGE-${idx + 1}) Tj ET`,
              `BT /F1 8 Tf 10 6 Td (EDGE-BOTTOM-AGREEMENT-PAGE-${idx + 1}) Tj ET`,
            ],
          }
        : {}),
    })),
  );
  const renderedPdfSha256 = sha(pdfBytes);

  const pages: PdfEvidencePage[] = pagesSpans.map((spans, idx) => ({
    pageIndex: idx,
    width: 612,
    height: 792,
    spans,
    unmappedGlyphCount: 0,
  }));

  const evidence = {
    schema: renderedPdfTextEvidenceSchema,
    renderedPdfSha256,
    extractor: {
      name: registeredContractConverterExtractor.name,
      version: registeredContractConverterExtractor.exactVersion,
    },
    capabilities: {
      clipAware: true,
      visibilityAware: true,
      rasterVisibilityVerified: true,
      clipGeometryVerified: true,
    },
    pages,
  };
  options?.mutateEvidence?.(evidence);

  const evidenceSha256 = shaText(canonicalJson(evidence));
  const envelope: Record<string, unknown> = {
    schema: contractConverterResponseSchema,
    requestId: 'syn-req-0001',
    filledDocxSha256: sha(filledDocxBytes),
    filledDocxBytes: filledDocxBytes.byteLength,
    renderedPdfSha256,
    renderedPdfBytes: pdfBytes.byteLength,
    renderedPdfBase64: Buffer.from(pdfBytes).toString('base64'),
    converter: {
      engine: 'libreoffice',
      version: 'LibreOffice 26.8.1.1 680(Build:1)',
      filter: pinnedLibreOfficeFilter,
    },
    evidence,
    evidenceSha256,
  };
  options?.mutateEnvelope?.(envelope);

  return {
    pdfBytes,
    renderedPdfSha256,
    pageCount,
    evidenceSha256,
    envelope,
  };
}

function setupAcceptedJob(
  t: TestContext,
  options?: { loadTerms?: boolean; loadDefectNotice?: boolean; sampleDefectNotice?: boolean; loadNoticeForm?: boolean; noticeFormBytes?: Uint8Array },
) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-converter-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let store = createJobStore(directory);
  const clockNow = () => '2026-12-08T12:00:00.000Z';
  const clockToday = () => '2026-12-08';
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, clockNow, clockToday);

  const formPin = pinSyntheticNoticeForm(t, options?.noticeFormBytes);
  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'biz', business: syntheticContractBusiness }));

  const papers: Record<string, Record<string, string>> = {};
  if (options?.loadTerms !== false) {
    papers['contract.terms'] = { body: syntheticContractWording.terms.body };
  }
  if (options?.loadDefectNotice !== false) {
    papers['contract.defect_notice'] = {
      ...(syntheticContractWording.defectNotice.title !== undefined ? { title: syntheticContractWording.defectNotice.title } : {}),
      ...(syntheticContractWording.defectNotice.citation !== undefined ? { citation: syntheticContractWording.defectNotice.citation } : {}),
      body: syntheticContractWording.defectNotice.body,
    };
  }
  if (Object.keys(papers).length > 0) {
    ok(call('documents.load_wording', {
      baseRevision: 1,
      requestId: 'wording',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic notices pack',
        sample: options?.sampleDefectNotice === true,
        papers,
      },
    }));
  }

  if (options?.loadNoticeForm !== false) {
    ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
  }

  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  const loadedTemplate = ok<{ template: { templateId: string; pinDigest: string } }>(
    call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }),
  );

  const jobId = 'SYN-CONV-JOB';
  ok(call('job.create', { jobId, customerName: 'Alder Creek Sample Household', siteLabel: '118 Maple Court, Sampleburg, WA' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 850 })).revision;
  const estimate = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [idx, row] of estimate.rows.filter((r) => r.kind === 'line').entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q${idx}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  const accepted = ok<{ revision: number }>(call('estimate.accept', { jobId, estimateRevision: rev, requestId: 'accept' }));
  const lock = ok<{ packet: { digest: string }; proposalPaper: { sha256: string } }>(call('estimate.lock_status', { jobId }));
  const keptProposal = ok<PaperFile>(call('paper.estimate', { jobId, revision: rev }));

  return {
    directory,
    get store() { return store; },
    restart: () => { store = createJobStore(directory); },
    jobId,
    pin: { ...pin, templateId: 'sample-remodel-contract-v1' },
    pinDigest: loadedTemplate.template.pinDigest,
    drawRevision: accepted.revision,
    estimateRevision: rev,
    packetDigest: lock.packet.digest,
    keptProposalSha256: keptProposal.sha256,
    keptProposalBytesBase64: keptProposal.bytesBase64,
    explicitInputs: syntheticZeroAllowanceInputs(),
    clockNow,
    clockToday,
    call,
  };
}

test('decodeStrictBase64Bounded validates canonical RFC 4648 base64 and bounds without Node Buffer', () => {
  const sample = new Uint8Array([0, 1, 2, 253, 254, 255, 42]);
  const encoded = Buffer.from(sample).toString('base64');
  assert.deepEqual(decodeStrictBase64Bounded(encoded, 64), sample);
  assert.equal(decodeStrictBase64Bounded('', 64), null);
  assert.equal(decodeStrictBase64Bounded('not-base64!', 64), null);
  assert.equal(decodeStrictBase64Bounded(`${encoded} `, 64), null);
  // Non-canonical trailing pad bit ("AB==" has 0x01 in low 4 bits of 'B' instead of "AA==").
  assert.equal(decodeStrictBase64Bounded('AB==', 64), null);
  assert.deepEqual(decodeStrictBase64Bounded('AA==', 64), new Uint8Array([0]));
  assert.equal(decodeStrictBase64Bounded(encoded, sample.byteLength - 1), null);
});

test('createFetchContractConverterTransport calls only fixed internal route, rejects bad origins, and bounds streaming responses', async () => {
  assert.throws(() => createFetchContractConverterTransport({ fetch }, { internalOrigin: 'http://127.0.0.1:3000/custom' }));
  assert.throws(() => createFetchContractConverterTransport({ fetch }, { internalOrigin: 'http://user:pass@127.0.0.1:3000' }));
  assert.throws(() => createFetchContractConverterTransport({ fetch }, { internalOrigin: 'ftp://127.0.0.1:3000' }));

  const seen: { url: string; method?: string; contentType?: string | null; redirect?: RequestRedirect }[] = [];
  const transport = createFetchContractConverterTransport(
    {
      async fetch(input, init) {
        const headers = new Headers(init?.headers);
        seen.push({
          url: String(input),
          method: init?.method,
          contentType: headers.get('content-type'),
          redirect: init?.redirect,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      },
    },
    { maxResponseBytes: 2048 },
  );

  const res = await transport({
    method: 'POST',
    path: contractConverterPath,
    contentType: contractConverterDocxMediaType,
    body: new Uint8Array([1, 2, 3, 4]),
    signal: new AbortController().signal,
    timeoutMs: 5000,
  });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, 'http://contract-converter.internal/v1/convert-and-extract');
  assert.equal(seen[0]!.method, 'POST');
  assert.equal(seen[0]!.contentType, contractConverterDocxMediaType);
  assert.equal(seen[0]!.redirect, 'error');

  // Streaming oversize response is canceled and refused immediately without reading unbounded chunks.
  let canceled = false;
  const oversizeTransport = createFetchContractConverterTransport(
    {
      async fetch() {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(1024));
          },
          cancel() {
            canceled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    },
    { maxResponseBytes: 1500 },
  );
  await assert.rejects(
    () => oversizeTransport({
      method: 'POST',
      path: contractConverterPath,
      contentType: contractConverterDocxMediaType,
      body: new Uint8Array([1, 2, 3]),
      signal: new AbortController().signal,
      timeoutMs: 5000,
    }),
    (err: unknown) => (err as { code?: string; details?: { reason?: string } })?.code === 'contract_converter_failed'
      && (err as { details?: { reason?: string } })?.details?.reason === 'response_too_large',
  );
  assert.equal(canceled, true, 'oversize stream must be canceled immediately');
});

test('server converter client validates digests, registered adapter, schema, deadlines, and fails closed with zero retries', async (t) => {
  const ctx = setupAcceptedJob(t);
  const basePreview = ok<{
    originalTemplate: {
      bindingDigest: string;
      binding: NonNullable<ContractPacketDocument['originalTemplate']> & Record<string, unknown>;
      filledDocx: { bytesBase64: string; sha256: string };
      report: TemplateReadinessReport;
    };
  }>(ctx.call('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  }));
  const filledDocxBytes = new Uint8Array(Buffer.from(basePreview.originalTemplate.filledDocx.bytesBase64, 'base64'));
  const renderInput = {
    filledDocxBytes,
    pin: ctx.pin,
    report: basePreview.originalTemplate.report,
    binding: basePreview.originalTemplate.binding as unknown as Parameters<ReturnType<typeof createServerContractConverter>['renderAndVerify']>[0]['binding'],
    bindingDigest: basePreview.originalTemplate.bindingDigest,
  };

  // Helper to assert single-attempt refusal with exact code/reason.
  async function expectRefusal(
    transport: ContractConverterTransport,
    expectedCode: string,
    expectedReason?: string,
    opts?: { timeoutMs?: number; maxResponseBytes?: number },
  ) {
    let calls = 0;
    const converter = createServerContractConverter({
      transport: async (req) => {
        calls += 1;
        return transport(req);
      },
      codecs: nodeContractConverterCodecs,
      ...opts,
    });
    await assert.rejects(
      () => converter.renderAndVerify(renderInput),
      (error: unknown) => {
        const failure = error as { code?: string; details?: { reason?: string } };
        assert.equal(failure.code, expectedCode, `expected ${expectedCode}, got ${String(failure.code)}: ${String(error)}`);
        if (expectedReason !== undefined) {
          assert.equal(failure.details?.reason, expectedReason);
        }
        return true;
      },
    );
    assert.equal(calls, 1, 'converter must never auto-retry on failure');
  }

  // 1. Pre-call tampered bindingDigest refuses BEFORE touching transport (0 calls).
  {
    let calls = 0;
    const converter = createServerContractConverter({
      transport: async () => { calls += 1; return { status: 200, bodyText: '{}' }; },
      codecs: nodeContractConverterCodecs,
    });
    await assert.rejects(
      () => converter.renderAndVerify({ ...renderInput, bindingDigest: '0'.repeat(64) }),
      (err: unknown) => (err as { code?: string })?.code === 'docx_digest_mismatch',
    );
    assert.equal(calls, 0);
  }

  // 2. Timeout aborts signal and fails with contract_converter_timeout (no retry).
  await expectRefusal(
    (req) => new Promise((_resolve, reject) => {
      req.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
    'contract_converter_timeout',
    'timeout',
    { timeoutMs: 100 },
  );

  // 3. Transport failure -> contract_converter_unavailable.
  await expectRefusal(
    async () => { throw new Error('ECONNREFUSED'); },
    'contract_converter_unavailable',
    'transport_error',
  );

  // 4. Service 503 busy -> contract_converter_busy.
  await expectRefusal(
    async () => ({
      status: 503,
      contentType: 'application/json',
      bodyText: JSON.stringify({
        schema: contractConverterErrorSchema,
        requestId: 'r1',
        error: { code: 'service_busy', message: 'Concurrency cap reached.' },
      }),
    }),
    'contract_converter_busy',
    'service_busy',
  );

  // 5. Service 504 timeout -> contract_converter_timeout.
  await expectRefusal(
    async () => ({
      status: 504,
      contentType: 'application/json',
      bodyText: JSON.stringify({
        schema: contractConverterErrorSchema,
        requestId: 'r2',
        error: { code: 'conversion_timeout', message: 'Timed out.' },
      }),
    }),
    'contract_converter_timeout',
    'conversion_timeout',
  );

  // 6. Service 422 page_limit_exceeded -> contract_converter_failed; unknown/older error schema is ignored.
  assert.equal(contractConverterResponseSchema, 'contract-converter-response/v1');
  assert.equal(contractConverterErrorSchema, 'contract-converter-error/v1');
  await expectRefusal(
    async () => ({
      status: 422,
      contentType: 'application/json',
      bodyText: JSON.stringify({
        schema: contractConverterErrorSchema,
        requestId: 'r3',
        error: { code: 'page_limit_exceeded', message: 'Too many pages.' },
      }),
    }),
    'contract_converter_failed',
    'page_limit_exceeded',
  );
  await expectRefusal(
    async () => ({
      status: 422,
      contentType: 'application/json',
      bodyText: JSON.stringify({
        schema: 'contract-converter-error/v0',
        requestId: 'r3b',
        error: { code: 'page_limit_exceeded', message: 'Legacy protocol error should not be parsed.' },
      }),
    }),
    'contract_converter_failed',
    'converter_http_error',
  );

  // 7. Malformed JSON, wrong content type, oversize response, wrong schema, untrusted LO filter.
  await expectRefusal(async () => ({ status: 200, contentType: 'text/plain', bodyText: '{}' }), 'contract_converter_failed', 'invalid_content_type');
  await expectRefusal(async () => ({ status: 200, contentType: 'application/json', bodyText: '{bad' }), 'contract_converter_failed', 'malformed_json');
  await expectRefusal(
    async () => ({ status: 200, contentType: 'application/json', bodyText: 'x'.repeat(2048) }),
    'contract_converter_failed',
    'response_too_large',
    { maxResponseBytes: 1024 },
  );
  for (const badSchema of ['wrong/v1', 'contract-converter-response/v0', 'legacy-convert-and-extract/v1']) {
    await expectRefusal(
      async () => ({
        status: 200,
        contentType: 'application/json',
        bodyText: JSON.stringify({ ...synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report).envelope, schema: badSchema }),
      }),
      'contract_converter_failed',
      'unsupported_response_schema',
    );
  }
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => {
          env.converter = { engine: 'libreoffice', version: '26.8', filter: 'pdf:writer_pdf_Export:{"UseTaggedPDF":{"type":"boolean","value":"true"}}' };
        },
      }).envelope),
    }),
    'contract_converter_failed',
    'untrusted_converter',
  );

  // 8. Tampered DOCX SHA, PDF SHA, PDF bytes, extractor version, extra evidence key, canonical evidence SHA.
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => { env.filledDocxSha256 = 'f'.repeat(64); },
      }).envelope),
    }),
    'docx_digest_mismatch',
    'converter_docx_digest_mismatch',
  );
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => { env.renderedPdfSha256 = 'e'.repeat(64); },
      }).envelope),
    }),
    'pdf_digest_mismatch',
    'pdf_digest_mismatch',
  );
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => { env.renderedPdfBase64 = Buffer.from('NOT-A-PDF').toString('base64'); },
      }).envelope),
    }),
    'rendered_agreement_pdf_invalid',
    'pdf_invalid',
  );
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEvidence: (ev) => { ev.extractor = { name: 'pypdfium2', version: '0.0.0-untrusted' }; },
      }).envelope),
    }),
    'unsupported_extraction_evidence',
    'untrusted_extractor',
  );
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => { (env.evidence as Record<string, unknown>).extraField = true; },
      }).envelope),
    }),
    'unsupported_extraction_evidence',
    'unsupported_schema',
  );
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => { env.evidenceSha256 = 'c'.repeat(64); },
      }).envelope),
    }),
    'unsupported_extraction_evidence',
    'evidence_digest_mismatch',
  );

  // 9. Completeness verifier catches omitted/hidden content even when all transport digests match.
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEvidence: (ev) => {
          const firstPage = ev.pages[0]!;
          ev.pages[0] = {
            ...firstPage,
            spans: firstPage.spans.map((s, idx) => (idx === 2 ? { ...s, rasterVisible: false } : s)),
          };
        },
      }).envelope),
    }),
    'rendered_agreement_pdf_incomplete',
    'hidden_in_raster',
  );
});

test('local HTTP API paper.contract runs end-to-end verified working preview, preserves complete page sequence across reopen, and enforces all security & Standard controls', async (t) => {
  const ctx = setupAcceptedJob(t, { loadTerms: true, loadDefectNotice: true, loadNoticeForm: true });

  let converterCalls = 0;
  let lastRequest: ContractConverterTransportRequest | null = null;
  let transportOverride: ((req: ContractConverterTransportRequest) => Promise<ContractConverterTransportResponse>) | null = null;

  const contractConverter = createServerContractConverter({
    codecs: nodeContractConverterCodecs,
    transport: async (req) => {
      converterCalls += 1;
      lastRequest = req;
      if (transportOverride) return transportOverride(req);
      // Extract the current readiness report from the server store to synthesize valid matching converter output.
      const base = ok<{ originalTemplate: { report: TemplateReadinessReport } }>(ctx.call('paper.contract', {
        jobId: ctx.jobId,
        preview: true,
        templateId: 'sample-remodel-contract-v1',
        templateInputs: ctx.explicitInputs,
        cancellationNoticeApplies: false,
      }));
      const synth = synthesizeConverterPayload(req.body, ctx.pin, base.originalTemplate.report);
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        bodyText: JSON.stringify(synth.envelope),
      };
    },
  });

  const server = createServer((req, res) => {
    void handleApi(ctx.store, req, res, { contractConverter });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;

  async function postOp(operation: string, input: Record<string, unknown>) {
    const res = await fetch(`${origin}/api/operations/${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor, input }),
    });
    return { status: res.status, answer: (await res.json()) as OperationAnswer };
  }

  // Snapshot disk BEFORE verified working preview & refusal controls.
  const diskBefore = snapshotDataDir(ctx.directory);

  // 1. End-to-end verified working preview via real HTTP POST /api/operations/paper.contract.
  const first = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(first.status, 200);
  assert.equal(converterCalls, 1);
  assert.equal(lastRequest!.path, contractConverterPath);
  assert.equal(lastRequest!.contentType, contractConverterDocxMediaType);

  type ContractHttpResult = PaperFile & {
    source: { status: string };
    kept: boolean;
    preview: ContractPacketDocument;
    readiness: { customerReady: boolean; issues: string[] };
    originalTemplate: {
      bindingDigest: string;
      pdfVerification: string;
      verificationReceipt?: RenderedContractCompletenessReceipt;
      keepEligible: boolean;
      filledDocx: { sha256: string; bytesBase64: string };
      renderedPdfSha256: string;
      renderedPageCount: number;
    };
  };
  const verified = ok<ContractHttpResult>(first.answer);
  assert.equal(verified.kept, false);
  assert.equal(verified.source.status, 'working');
  assert.equal(verified.readiness.customerReady, false);
  assert.deepEqual(verified.readiness.issues, [verifiedWorkingPreviewKeepBlockedIssue]);
  assert.equal(verified.originalTemplate.pdfVerification, 'verified_working_preview');
  assert.equal(verified.originalTemplate.keepEligible, false);
  assert.ok(verified.originalTemplate.verificationReceipt);
  assert.equal(verified.originalTemplate.verificationReceipt.schema, renderedContractCompletenessSchema);
  assert.equal(verified.originalTemplate.verificationReceipt.filledDocxSha256, verified.originalTemplate.filledDocx.sha256);
  assert.equal(verified.originalTemplate.verificationReceipt.renderedPdfSha256, verified.originalTemplate.renderedPdfSha256);
  assert.equal(verified.originalTemplate.verificationReceipt.bindingDigest, verified.originalTemplate.bindingDigest);

  // Verify complete composed working preview PDF page sequence:
  // [checked agreement pages 1..N] -> [construction defect notice] -> [original L&I page with authorized fields] -> [frozen Proposal]
  const verifiedPdfBytes = Buffer.from(verified.bytesBase64, 'base64');
  const pages = readPdfPages(verifiedPdfBytes);
  const agreementPages = verified.originalTemplate.renderedPageCount;
  assert.ok(agreementPages >= 1);
  for (let i = 0; i < agreementPages; i += 1) {
    assert.match(pages[i]!.content, /\/OF\d+ Do/, `page ${i + 1} imports actual verified agreement page XObject`);
    assert.match(pages[i]!.content, /DRAFT WORKING PREVIEW - NOT FOR KEEP OR SIGNING/, `page ${i + 1} carries working preview warning frame`);
    assert.match(pages[i]!.content, /Draft working preview - not for signature/, `page ${i + 1} carries not-for-signature footer`);
    assert.match(pages[i]!.content, new RegExp(`Working preview / ${i + 1} of ${pages.length}`));
  }
  const defectPage = pages[agreementPages]!;
  assert.match(defectPage.content, /Construction defect notice/);
  assert.match(defectPage.content, /DRAFT/);
  assert.match(defectPage.content, new RegExp(`Construction defect notice / ${agreementPages + 1} of ${pages.length}`));
  const lniPage = pages[agreementPages + 1]!;
  assert.match(lniPage.content, /\/OF\d+ Do/, 'original L&I agency form page is imported verbatim');
  assert.match(lniPage.content, /DRAFT WORKING PREVIEW - NOT FOR KEEP OR SIGNING/, 'L&I page carries working preview warning frame');
  assert.match(lniPage.content, /Draft working preview - not for signature/, 'L&I page carries not-for-signature footer');
  assert.match(lniPage.content, new RegExp(`Notice to Customer / ${agreementPages + 2} of ${pages.length}`));
  assert.ok(lniPage.content.includes(syntheticContractBusiness.name), 'authorized business name filled on L&I page');
  assert.ok(lniPage.content.includes(syntheticContractBusiness.contractorRegistrationNumber!), 'authorized contractor registration filled on L&I page');
  assert.ok(lniPage.content.includes('30,000.00'), 'authorized bare bond amount filled on L&I page');
  assert.ok(lniPage.content.includes('December 31, 2027'), 'authorized expiration date filled on L&I page');
  assert.doesNotMatch(lniPage.content, /DRAFT PLACEHOLDER - NOT THE AGENCY FORM/);
  const proposalStart = agreementPages + 2;
  assert.ok(pages.length > proposalStart, 'frozen proposal pages follow the L&I form');
  assert.match(pages[proposalStart]!.content, new RegExp(`Accepted proposal / ${proposalStart + 1} of ${pages.length}`));
  assert.match(pages[pages.length - 1]!.content, new RegExp(`Accepted proposal / ${pages.length} of ${pages.length}`));
  assert.deepEqual(snapshotDataDir(ctx.directory), diskBefore, 'verified working preview writes zero files');

  // 2. Reopen after store restart produces identical verified working preview with zero disk writes.
  ctx.restart();
  const reopened = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(reopened.status, 200);
  const reopenedResult = ok<ContractHttpResult>(reopened.answer);
  assert.equal(reopenedResult.sha256, verified.sha256);
  assert.equal(reopenedResult.originalTemplate.bindingDigest, verified.originalTemplate.bindingDigest);
  assert.equal(reopenedResult.originalTemplate.verificationReceipt?.receiptDigest, verified.originalTemplate.verificationReceipt.receiptDigest);
  assert.deepEqual(snapshotDataDir(ctx.directory), diskBefore, 'reopen writes zero files');

  // 3. Caller-supplied evidence or converter URLs are refused (400 invalid_input) with zero converter calls & zero writes.
  const callsBeforeBadInputs = converterCalls;
  for (const forbidden of [
    { evidence: { schema: renderedPdfTextEvidenceSchema } },
    { converterUrl: 'http://127.0.0.1:9999/evil' },
    { rendererUrl: 'https://example.invalid' },
  ]) {
    const res = await postOp('paper.contract', {
      jobId: ctx.jobId,
      preview: true,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: ctx.explicitInputs,
      cancellationNoticeApplies: false,
      ...forbidden,
    });
    assert.equal(res.status, 400);
    refused(res.answer, 'invalid_input', 400);
  }
  assert.equal(converterCalls, callsBeforeBadInputs);

  // 4. Stale binding digest passed without manual PDF fails closed (409 rendered_agreement_pdf_stale) before calling converter.
  const staleRes = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
    renderedAgreementBindingDigest: 'a'.repeat(64),
  });
  assert.equal(staleRes.status, 409);
  refused(staleRes.answer, 'rendered_agreement_pdf_stale', 409);
  assert.equal(converterCalls, callsBeforeBadInputs);

  // 5. Manual attached PDF stays unverified_working_preview without promotion and NEVER calls converter.
  const manualPdfBase64 = Buffer.from(syntheticRenderedAgreementPdf()).toString('base64');
  const manualRes = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
    renderedAgreementPdfBase64: manualPdfBase64,
    renderedAgreementBindingDigest: verified.originalTemplate.bindingDigest,
  });
  assert.equal(manualRes.status, 200);
  assert.equal(converterCalls, callsBeforeBadInputs, 'manual PDF attachment must never invoke converter');
  const manualResult = ok<ContractHttpResult>(manualRes.answer);
  assert.equal(manualResult.originalTemplate.pdfVerification, 'unverified_working_preview');
  assert.equal(manualResult.originalTemplate.verificationReceipt, undefined);
  assert.equal(manualResult.originalTemplate.keepEligible, false);
  const manualPages = readPdfPages(Buffer.from(manualResult.bytesBase64, 'base64'));
  assert.match(manualPages[0]!.content, /WORKING PREVIEW - NOT FOR KEEP OR SIGNING/);
  assert.match(manualPages[0]!.content, /Unverified working preview PDF/);

  // 6. Keep remains blocked for original templates even with server converter configured (both without and with manual PDF).
  const keepNoPdf = await postOp('contract.keep_paper', {
    jobId: ctx.jobId,
    baseRevision: ctx.drawRevision,
    requestId: 'keep-orig-no-pdf',
    estimateRevision: ctx.estimateRevision,
    packetDigest: ctx.packetDigest,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(keepNoPdf.status, 422);
  refused(keepNoPdf.answer, 'rendered_agreement_pdf_required', 422);

  const keepManualPdf = await postOp('contract.keep_paper', {
    jobId: ctx.jobId,
    baseRevision: ctx.drawRevision,
    requestId: 'keep-orig-manual-pdf',
    estimateRevision: ctx.estimateRevision,
    packetDigest: ctx.packetDigest,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
    renderedAgreementPdfBase64: manualPdfBase64,
    renderedAgreementBindingDigest: verified.originalTemplate.bindingDigest,
  });
  assert.equal(keepManualPdf.status, 422);
  refused(keepManualPdf.answer, 'rendered_agreement_pdf_unverified', 422);
  assert.equal(converterCalls, callsBeforeBadInputs);
  assert.deepEqual(snapshotDataDir(ctx.directory), diskBefore, 'refused Keep writes zero files');

  // 7. Failed converter render & mismatch controls write nothing and never auto-retry.
  const callsBeforeFailure = converterCalls;
  transportOverride = async () => ({
    status: 503,
    contentType: 'application/json',
    bodyText: JSON.stringify({
      schema: contractConverterErrorSchema,
      requestId: 'busy-1',
      error: { code: 'service_busy', message: 'Busy' },
    }),
  });
  const busyRes = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(busyRes.status, 503);
  refused(busyRes.answer, 'contract_converter_busy', 503);
  assert.equal(converterCalls, callsBeforeFailure + 1);
  assert.deepEqual(snapshotDataDir(ctx.directory), diskBefore);

  // 8. Mid-flight state mutation (concurrent business settings change changing binding) fails closed in Phase 3.
  transportOverride = async (req) => {
    const base = ok<{ originalTemplate: { report: TemplateReadinessReport } }>(ctx.call('paper.contract', {
      jobId: ctx.jobId,
      preview: true,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: ctx.explicitInputs,
      cancellationNoticeApplies: false,
    }));
    const synth = synthesizeConverterPayload(req.body, ctx.pin, base.originalTemplate.report);
    // Simulate a concurrent business settings mutation while the converter was running!
    const currentSettings = ok<{ revision: number; business: Record<string, unknown> }>(ctx.call('billing.get_settings'));
    ok(ctx.call('billing.update_settings', {
      baseRevision: currentSettings.revision,
      requestId: 'midflight-reg-change',
      business: { ...currentSettings.business, contractorRegistrationNumber: 'CONSTR*999ZZ' },
    }));
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      bodyText: JSON.stringify(synth.envelope),
    };
  };
  const midflightRes = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(midflightRes.status, 409);
  refused(midflightRes.answer, 'rendered_agreement_pdf_stale', 409);
  transportOverride = null;

  // Restore original business settings for Standard contract & kept-byte controls.
  {
    const cur = ok<{ revision: number }>(ctx.call('billing.get_settings'));
    ok(ctx.call('billing.update_settings', { baseRevision: cur.revision, requestId: 'restore-biz', business: syntheticContractBusiness }));
  }

  // 9. Standard composed contract preview, Keep, and kept-byte reopen remain intact with zero converter calls.
  const callsBeforeStandard = converterCalls;
  const standardPreview = await postOp('paper.contract', { jobId: ctx.jobId, preview: true });
  assert.equal(standardPreview.status, 200);
  const standardPreviewResult = ok<PaperFile & { kept: boolean; readiness: { customerReady: boolean } }>(standardPreview.answer);
  assert.equal(standardPreviewResult.kept, false);
  assert.equal(standardPreviewResult.readiness.customerReady, true);

  const keptStandard = await postOp('contract.keep_paper', {
    jobId: ctx.jobId,
    baseRevision: ctx.drawRevision,
    requestId: 'keep-standard-ok',
    estimateRevision: ctx.estimateRevision,
    packetDigest: ctx.packetDigest,
  });
  assert.equal(keptStandard.status, 200);
  const keptMeta = ok<{ data: { paper: { sha256: string } } }>(keptStandard.answer);

  const readKept = await postOp('paper.contract', { jobId: ctx.jobId });
  assert.equal(readKept.status, 200);
  const readKeptFile = ok<PaperFile>(readKept.answer);
  assert.equal(readKeptFile.sha256, keptMeta.data.paper.sha256);

  // Even requesting templateId after Keep returns the immutable kept Standard contract bytes without calling converter.
  const readAfterKeepWithTemplate = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(readAfterKeepWithTemplate.status, 200);
  assert.equal(ok<PaperFile>(readAfterKeepWithTemplate.answer).sha256, keptMeta.data.paper.sha256);
  assert.equal(converterCalls, callsBeforeStandard, 'Standard preview, Keep, and kept reads never invoke converter');

  // Standalone kept accepted proposal PDF bytes remain byte-for-byte unchanged.
  const proposalAfter = ok<PaperFile>(ctx.call('paper.estimate', { jobId: ctx.jobId, revision: ctx.estimateRevision }));
  assert.equal(proposalAfter.sha256, ctx.keptProposalSha256);
  assert.equal(proposalAfter.bytesBase64, ctx.keptProposalBytesBase64);
});

test('verified working preview keeps L&I notice page as a safe placeholder when non-Keep setup (defect notice) is missing or sample', async (t) => {
  const ctx = setupAcceptedJob(t, { loadTerms: false, loadDefectNotice: true, sampleDefectNotice: true, loadNoticeForm: true });

  const contractConverter = createServerContractConverter({
    codecs: nodeContractConverterCodecs,
    transport: async (req) => {
      const base = ok<{ originalTemplate: { report: TemplateReadinessReport } }>(ctx.call('paper.contract', {
        jobId: ctx.jobId,
        preview: true,
        templateId: 'sample-remodel-contract-v1',
        templateInputs: ctx.explicitInputs,
        cancellationNoticeApplies: false,
      }));
      const synth = synthesizeConverterPayload(req.body, ctx.pin, base.originalTemplate.report);
      return { status: 200, contentType: 'application/json', bodyText: JSON.stringify(synth.envelope) };
    },
  });

  const answer = await runOperationAsync(
    ctx.store,
    'paper.contract',
    {
      jobId: ctx.jobId,
      preview: true,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: ctx.explicitInputs,
      cancellationNoticeApplies: false,
    },
    actor,
    { now: ctx.clockNow, today: ctx.clockToday, contractConverter },
  );
  const result = ok<PaperFile & {
    readiness: { customerReady: boolean; sample: boolean; issues: string[] };
    originalTemplate: { pdfVerification: string; renderedPageCount: number; keepEligible: boolean };
  }>(answer);
  assert.equal(result.originalTemplate.pdfVerification, 'verified_working_preview');
  assert.equal(result.originalTemplate.keepEligible, false);
  assert.equal(result.readiness.customerReady, false);
  assert.equal(result.readiness.sample, true);

  const pages = readPdfPages(Buffer.from(result.bytesBase64, 'base64'));
  const n = result.originalTemplate.renderedPageCount;
  // Checked agreement pages still import cleanly with SAMPLE working preview framing...
  assert.match(pages[0]!.content, /\/OF\d+ Do/);
  assert.match(pages[0]!.content, /SAMPLE WORKING PREVIEW - NOT FOR KEEP OR SIGNING/);
  assert.match(pages[0]!.content, /Sample working preview - not for signature/);
  // ...while the L&I page stays a safe placeholder because sample defect notice wording is loaded!
  const lniPage = pages[n + 1]!;
  assert.match(lniPage.content, /SAMPLE PLACEHOLDER - NOT THE AGENCY FORM/);
  assert.doesNotMatch(lniPage.content, /\/OF\d+ Do/);
});

test('verified working preview frames imported agreement pages and filled approved Notice to Customer outside edge-to-edge content without clipping or altering source bytes', async (t) => {
  const edgeFormBytes = syntheticEdgeContentNoticeFormPdf();
  const ctx = setupAcceptedJob(t, {
    loadTerms: true,
    loadDefectNotice: true,
    loadNoticeForm: true,
    noticeFormBytes: edgeFormBytes,
  });

  let syntheticAgreementPdfBytes: Uint8Array | null = null;
  const contractConverter = createServerContractConverter({
    codecs: nodeContractConverterCodecs,
    transport: async (req) => {
      const base = ok<{ originalTemplate: { report: TemplateReadinessReport } }>(ctx.call('paper.contract', {
        jobId: ctx.jobId,
        preview: true,
        templateId: 'sample-remodel-contract-v1',
        templateInputs: ctx.explicitInputs,
        cancellationNoticeApplies: false,
      }));
      const synth = synthesizeConverterPayload(req.body, ctx.pin, base.originalTemplate.report, { edgeContent: true });
      syntheticAgreementPdfBytes = synth.pdfBytes;
      return { status: 200, contentType: 'application/json', bodyText: JSON.stringify(synth.envelope) };
    },
  });

  const server = createServer((req, res) => {
    void handleApi(ctx.store, req, res, { contractConverter });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;

  const diskBefore = snapshotDataDir(ctx.directory);
  const res = await fetch(`${origin}/api/operations/paper.contract`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      actor,
      input: {
        jobId: ctx.jobId,
        preview: true,
        templateId: 'sample-remodel-contract-v1',
        templateInputs: ctx.explicitInputs,
        cancellationNoticeApplies: false,
      },
    }),
  });
  assert.equal(res.status, 200);
  const answer = (await res.json()) as OperationAnswer;
  const result = ok<PaperFile & {
    kept: boolean;
    source: { status: string };
    readiness: { customerReady: boolean; issues: string[] };
    originalTemplate: { pdfVerification: string; renderedPageCount: number; keepEligible: boolean };
  }>(answer);
  assert.equal(result.kept, false);
  assert.equal(result.source.status, 'working');
  assert.equal(result.readiness.customerReady, false);
  assert.equal(result.originalTemplate.pdfVerification, 'verified_working_preview');
  assert.equal(result.originalTemplate.keepEligible, false);
  assert.deepEqual(snapshotDataDir(ctx.directory), diskBefore, 'verified working preview writes zero files');

  const emittedPdfBytes = new Uint8Array(Buffer.from(result.bytesBase64, 'base64'));
  const decodedPages = decodeEmittedPdfGeometry(emittedPdfBytes);
  const agreementCount = result.originalTemplate.renderedPageCount;
  assert.ok(agreementCount >= 1);

  // Extract raw source stream bytes from both source PDFs to verify verbatim XObject stream preservation.
  const sourceAgreementFile = new PdfFile(syntheticAgreementPdfBytes!, inflate);
  const sourceAgreementKids = (sourceAgreementFile.resolve(
    sourceAgreementFile.dict(
      sourceAgreementFile.dict(sourceAgreementFile.trailer.entries.get('Root'), 'Root').entries.get('Pages'),
      'Pages',
    ).entries.get('Kids'),
  ) as { items: PdfValue[] }).items;
  const sourceFormFile = new PdfFile(edgeFormBytes, inflate);
  const sourceFormKids = (sourceFormFile.resolve(
    sourceFormFile.dict(
      sourceFormFile.dict(sourceFormFile.trailer.entries.get('Root'), 'Root').entries.get('Pages'),
      'Pages',
    ).entries.get('Kids'),
  ) as { items: PdfValue[] }).items;
  const sourceFormStreamBytes = sourceFormFile.object(
    (sourceFormFile.dict(sourceFormKids[0], 'Page').entries.get('Contents') as { num: number }).num,
  ).stream!;

  const assertBoxInside = (inner: Box4, outer: Box4, label: string) => {
    assert.ok(
      inner[0] >= outer[0] - 0.5 && inner[1] >= outer[1] - 0.5 && inner[2] <= outer[2] + 0.5 && inner[3] <= outer[3] + 0.5,
      `${label} box [${inner.map((n) => n.toFixed(2)).join(', ')}] must stay inside [${outer.map((n) => n.toFixed(2)).join(', ')}]`,
    );
  };

  // 1. Every imported agreement page carries readable working draft & not-for-signature framing AFTER /OFn Do,
  //    strictly outside the proportionately contained source page content with zero clipping and verbatim source stream bytes.
  for (let i = 0; i < agreementCount; i += 1) {
    const page = decodedPages[i]!;
    assert.deepEqual(page.mediaBox, [0, 0, 612, 792]);
    assert.equal(page.xobjects.length, 1, `agreement page ${i + 1} imports one Form XObject`);
    const xobj = page.xobjects[0]!;
    const sourceAgreementStream = sourceAgreementFile.object(
      (sourceAgreementFile.dict(sourceAgreementKids[i], 'Page').entries.get('Contents') as { num: number }).num,
    ).stream!;
    assert.deepEqual(xobj.rawStreamBytes, sourceAgreementStream, `agreement page ${i + 1} XObject stream is verbatim source bytes`);

    // Proportionate uniform containment inside US Letter mediaBox.
    assert.ok(xobj.ctm[0] > 0.85 && xobj.ctm[0] < 1, `agreement page ${i + 1} is proportionately contained (${xobj.ctm[0]})`);
    assert.ok(Math.abs(xobj.ctm[0] - xobj.ctm[3]) < 1e-4, 'uniform X/Y scale preserves aspect ratio');
    assertBoxInside(xobj.pageBox, page.mediaBox, `agreement page ${i + 1} XObject`);

    const topWarning = page.texts.find((d) => d.source === 'page' && /DRAFT WORKING PREVIEW - NOT FOR KEEP OR SIGNING/.test(d.text));
    const bottomWarning = page.texts.find((d) => d.source === 'page' && /not for signature/i.test(d.text));
    assert.ok(topWarning, `agreement page ${i + 1} must render a readable DRAFT working/not-for-signing header in the PDF`);
    assert.ok(bottomWarning, `agreement page ${i + 1} must render a readable not-for-signature footer in the PDF`);
    assert.ok(topWarning.paintOrder > xobj.paintOrder, `agreement page ${i + 1} top warning paints AFTER imported Form XObject`);
    assert.ok(bottomWarning.paintOrder > xobj.paintOrder, `agreement page ${i + 1} bottom warning paints AFTER imported Form XObject`);
    assert.ok(topWarning.fontSizePt >= 7.5 && bottomWarning.fontSizePt >= 7.5, 'warning text is legible');
    assertBoxInside(topWarning.box, page.mediaBox, `agreement page ${i + 1} top warning`);
    assertBoxInside(bottomWarning.box, page.mediaBox, `agreement page ${i + 1} bottom warning`);
    assert.equal(boxesOverlap(topWarning.box, xobj.pageBox), false, `agreement page ${i + 1} top warning stays outside source page box`);
    assert.equal(boxesOverlap(bottomWarning.box, xobj.pageBox), false, `agreement page ${i + 1} bottom warning stays outside source page box`);

    // Original agreement content AND edge-to-edge content remain present, legible, unclipped, and disjoint from warnings.
    const heading = page.texts.find((d) => d.source === 'xobject' && d.text.includes(`CHECKED AGREEMENT PAGE ${i + 1} OF ${agreementCount}`));
    const edgeTop = page.texts.find((d) => d.source === 'xobject' && d.text.includes(`EDGE-TOP-AGREEMENT-PAGE-${i + 1}`));
    const edgeBottom = page.texts.find((d) => d.source === 'xobject' && d.text.includes(`EDGE-BOTTOM-AGREEMENT-PAGE-${i + 1}`));
    assert.ok(heading && edgeTop && edgeBottom, `agreement page ${i + 1} retains heading and edge content`);
    for (const contentDraw of [heading, edgeTop, edgeBottom]) {
      assert.ok(contentDraw.fontSizePt >= 7, 'contained original text remains legible');
      assertBoxInside(contentDraw.box, xobj.pageBox, `agreement page ${i + 1} ${contentDraw.text}`);
      assertBoxInside(contentDraw.box, page.mediaBox, `agreement page ${i + 1} ${contentDraw.text} mediaBox`);
      assert.equal(boxesOverlap(contentDraw.box, topWarning.box), false, `no overlap between ${contentDraw.text} and top warning`);
      assert.equal(boxesOverlap(contentDraw.box, bottomWarning.box), false, `no overlap between ${contentDraw.text} and bottom warning`);
    }
  }

  // 2. The filled approved Notice to Customer page carries the same working preview frame outside edge-to-edge form
  //    content, keeps the source form stream verbatim, and aligns every authorized filled field inside its scaled widget.
  const lniPage = decodedPages[agreementCount + 1]!;
  assert.deepEqual(lniPage.mediaBox, [0, 0, 612, 792]);
  assert.equal(lniPage.xobjects.length, 1, 'L&I Notice to Customer page imports one Form XObject');
  const formXobj = lniPage.xobjects[0]!;
  assert.deepEqual(formXobj.rawStreamBytes, sourceFormStreamBytes, 'L&I form XObject stream is verbatim source bytes');
  assert.ok(formXobj.ctm[0] > 0.85 && formXobj.ctm[0] < 1, `L&I form page is proportionately contained (${formXobj.ctm[0]})`);
  assert.ok(Math.abs(formXobj.ctm[0] - formXobj.ctm[3]) < 1e-4, 'L&I form uniform scale preserves aspect ratio');
  assertBoxInside(formXobj.pageBox, lniPage.mediaBox, 'L&I form XObject');

  const formTopWarning = lniPage.texts.find((d) => d.source === 'page' && /DRAFT WORKING PREVIEW - NOT FOR KEEP OR SIGNING/.test(d.text));
  const formBottomWarning = lniPage.texts.find((d) => d.source === 'page' && /not for signature/i.test(d.text));
  assert.ok(formTopWarning, 'L&I Notice to Customer page must render a readable DRAFT working/not-for-signing header');
  assert.ok(formBottomWarning, 'L&I Notice to Customer page must render a readable not-for-signature footer');
  assert.ok(formTopWarning.paintOrder > formXobj.paintOrder, 'L&I top warning paints AFTER imported form Form XObject');
  assert.ok(formBottomWarning.paintOrder > formXobj.paintOrder, 'L&I bottom warning paints AFTER imported form Form XObject');
  assert.equal(boxesOverlap(formTopWarning.box, formXobj.pageBox), false, 'L&I top warning stays outside source form box');
  assert.equal(boxesOverlap(formBottomWarning.box, formXobj.pageBox), false, 'L&I bottom warning stays outside source form box');

  const formFixtureHeading = lniPage.texts.find((d) => d.source === 'xobject' && d.text.includes('SYNTHETIC NOTICE FORM FIXTURE'));
  const formEdgeTop = lniPage.texts.find((d) => d.source === 'xobject' && d.text.includes('EDGE-TOP-FORM-CONTENT'));
  const formEdgeBottom = lniPage.texts.find((d) => d.source === 'xobject' && d.text.includes('EDGE-BOTTOM-FORM-CONTENT'));
  assert.ok(formFixtureHeading && formEdgeTop && formEdgeBottom, 'L&I form retains original and edge content');
  for (const contentDraw of [formFixtureHeading, formEdgeTop, formEdgeBottom]) {
    assertBoxInside(contentDraw.box, formXobj.pageBox, `L&I ${contentDraw.text}`);
    assertBoxInside(contentDraw.box, lniPage.mediaBox, `L&I ${contentDraw.text} mediaBox`);
    assert.equal(boxesOverlap(contentDraw.box, formTopWarning.box), false);
    assert.equal(boxesOverlap(contentDraw.box, formBottomWarning.box), false);
  }

  // Authorized filled fields are drawn at scaled coordinates matching the transformed original widget rects.
  const expectedFields: Array<{ name: string; value: string }> = [
    { name: 'Business Name', value: syntheticContractBusiness.name },
    { name: 'Registration Number', value: syntheticContractBusiness.contractorRegistrationNumber! },
    { name: 'State Bond or Deposit Amount', value: '30,000.00' },
    { name: "Expiration of Contractor's Registration", value: 'December 31, 2027' },
    { name: 'State Bond or Deposit to Pay Valid Claims Up To', value: '30,000.00' },
  ];
  for (const expected of expectedFields) {
    const widgetRect = noticeToCustomerForm.fields.find((f) => f.name === expected.name)!.rect;
    const scaledWidget = transformBox(formXobj.ctm, widgetRect);
    const drawn = lniPage.texts.find(
      (d) => d.source === 'page' && d.text === expected.value && d.x >= scaledWidget[0] - 1 && d.x <= scaledWidget[2] && d.y >= scaledWidget[1] - 1 && d.y <= scaledWidget[3],
    );
    assert.ok(drawn, `authorized field ${expected.name} ("${expected.value}") aligns inside its scaled widget [${scaledWidget.map((n) => n.toFixed(1)).join(', ')}]`);
    assert.ok(drawn.fontSizePt >= 9, `authorized field ${expected.name} remains legible`);
  }

  // 3. Standard kept contract carries the exact full-size approved form (identity CTM, zero warning text).
  const keepStd = ok<{ data: { paper: { sha256: string } } }>(ctx.call('contract.keep_paper', {
    jobId: ctx.jobId,
    baseRevision: ctx.drawRevision,
    requestId: 'keep-std-edge-form',
    estimateRevision: ctx.estimateRevision,
    packetDigest: ctx.packetDigest,
  }));
  const keptFile = ok<PaperFile>(ctx.call('paper.contract', { jobId: ctx.jobId }));
  assert.equal(keptFile.sha256, keepStd.data.paper.sha256);
  const keptPages = decodeEmittedPdfGeometry(new Uint8Array(Buffer.from(keptFile.bytesBase64, 'base64')));
  const keptFormPage = keptPages.find((p) => p.xobjects.length === 1)!;
  assert.ok(keptFormPage, 'standard kept contract carries the approved form XObject');
  assert.deepEqual(keptFormPage.xobjects[0]!.ctm, [1, 0, 0, 1, 0, 0], 'standard kept form stays unscaled 1:1 identity');
  assert.equal(
    keptFormPage.texts.some((d) => /WORKING PREVIEW|NOT FOR KEEP OR SIGNING|not for signature/i.test(d.text)),
    false,
    'standard kept form carries zero working preview warning labels',
  );
});

test('server converter enforces caller-visible deadline when injected transport ignores AbortSignal, rejects late evidence without retry, and retains abort cleanup for cooperating fetch', async (t) => {
  const ctx = setupAcceptedJob(t);
  const basePreview = ok<{
    originalTemplate: {
      bindingDigest: string;
      binding: NonNullable<ContractPacketDocument['originalTemplate']> & Record<string, unknown>;
      filledDocx: { bytesBase64: string; sha256: string };
      report: TemplateReadinessReport;
    };
  }>(ctx.call('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  }));
  const filledDocxBytes = new Uint8Array(Buffer.from(basePreview.originalTemplate.filledDocx.bytesBase64, 'base64'));
  const renderInput = {
    filledDocxBytes,
    pin: ctx.pin,
    report: basePreview.originalTemplate.report,
    binding: basePreview.originalTemplate.binding as unknown as Parameters<ReturnType<typeof createServerContractConverter>['renderAndVerify']>[0]['binding'],
    bindingDigest: basePreview.originalTemplate.bindingDigest,
  };
  const validSynth = synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report);

  // 1. Non-cooperating transport that ignores AbortSignal and never resolves must still time out promptly without retry.
  {
    let calls = 0;
    let seenSignal: AbortSignal | null = null;
    const converter = createServerContractConverter({
      timeoutMs: 100,
      codecs: nodeContractConverterCodecs,
      transport: (req) => {
        calls += 1;
        seenSignal = req.signal;
        return new Promise<ContractConverterTransportResponse>(() => {});
      },
    });
    const started = Date.now();
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      await assert.rejects(
        () => Promise.race([
          converter.renderAndVerify(renderInput),
          new Promise<never>((_resolve, reject) => {
            watchdog = setTimeout(() => reject(new Error('deadline_overrun_watchdog')), 500);
          }),
        ]),
        (err: unknown) => (err as { code?: string; details?: { reason?: string } })?.code === 'contract_converter_timeout'
          && (err as { details?: { reason?: string } })?.details?.reason === 'timeout',
      );
    } finally {
      if (watchdog !== undefined) clearTimeout(watchdog);
    }
    assert.ok(Date.now() - started < 500, 'timeout returned promptly past 100ms deadline');
    assert.equal(calls, 1, 'no retry on non-cooperating timeout');
    assert.equal(seenSignal!.aborted, true, 'AbortSignal was still fired at deadline');
  }

  // 2. Non-cooperating transport that ignores AbortSignal and resolves LATE with valid PDF + evidence must NOT be accepted.
  {
    let calls = 0;
    let lateTimer: ReturnType<typeof setTimeout> | undefined;
    let lateResolved = false;
    const converter = createServerContractConverter({
      timeoutMs: 100,
      codecs: nodeContractConverterCodecs,
      transport: () => {
        calls += 1;
        return new Promise<ContractConverterTransportResponse>((resolve) => {
          lateTimer = setTimeout(() => {
            lateResolved = true;
            resolve({
              status: 200,
              contentType: 'application/json',
              bodyText: JSON.stringify(validSynth.envelope),
            });
          }, 180);
        });
      },
    });
    t.after(() => { if (lateTimer !== undefined) clearTimeout(lateTimer); });
    await assert.rejects(
      () => converter.renderAndVerify(renderInput),
      (err: unknown) => (err as { code?: string; details?: { reason?: string } })?.code === 'contract_converter_timeout'
        && (err as { details?: { reason?: string } })?.details?.reason === 'timeout',
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(lateResolved, true, 'late transport did resolve after deadline');
    assert.equal(calls, 1, 'late resolution triggered zero retries');
  }

  // 2b. Valid evidence handed back at the very moment of the abort is already too late.
  {
    const converter = createServerContractConverter({
      timeoutMs: 100,
      codecs: nodeContractConverterCodecs,
      transport: (req) => new Promise<ContractConverterTransportResponse>((resolve) => {
        req.signal.addEventListener('abort', () => {
          resolve({ status: 200, contentType: 'application/json', bodyText: JSON.stringify(validSynth.envelope) });
        });
      }),
    });
    await assert.rejects(
      () => converter.renderAndVerify(renderInput),
      (err: unknown) => (err as { code?: string })?.code === 'contract_converter_timeout',
    );
  }

  // 3. Cooperating fetch transport retains AbortSignal forwarding and cancels open response streams cleanly on timeout.
  {
    let calls = 0;
    let fetchAborted = false;
    let streamCanceled = false;
    const fetchTransport = createFetchContractConverterTransport({
      async fetch(_input, init) {
        calls += 1;
        init?.signal?.addEventListener('abort', () => { fetchAborted = true; });
        const stalledStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x7b])); // partial '{' then stalls
          },
          cancel() {
            streamCanceled = true;
          },
        });
        return new Response(stalledStream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const converter = createServerContractConverter({
      timeoutMs: 100,
      codecs: nodeContractConverterCodecs,
      transport: fetchTransport,
    });
    await assert.rejects(
      () => converter.renderAndVerify(renderInput),
      (err: unknown) => (err as { code?: string; details?: { reason?: string } })?.code === 'contract_converter_timeout'
        && (err as { details?: { reason?: string } })?.details?.reason === 'timeout',
    );
    assert.equal(calls, 1, 'cooperating fetch timeout performs zero retries');
    assert.equal(fetchAborted, true, 'cooperating fetch receives AbortSignal abort');
    assert.equal(streamCanceled, true, 'cooperating fetch cancels stalled response stream on abort');
  }
});

// ---- The local listener's opt-in seam (server/contract-converter-local.ts, `--contract-converter`) ----

const listenEntry = fileURLToPath(new URL('./listen.ts', import.meta.url));
const cwdForOptions = join(tmpdir(), 'projects-converter-options');

async function freeLoopbackPort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, 'close');
  return port;
}

/** The real `server/listen.ts` entry in a child process, so what the operator launches is what is tested. */
function launchListener(t: TestContext, args: string[], env: Record<string, string> = {}) {
  const child = fork(listenEntry, args, { silent: true, execArgv: ['--experimental-strip-types'], env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  let announce!: (line: string) => void;
  const ready = new Promise<string>((resolveReady) => { announce = resolveReady; });
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    const line = /local api pid [^\n]*/.exec(stdout);
    if (line) announce(line[0].trim());
  });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const exited = once(child, 'close').then(([code]) => ({ code: code as number | null, stdout, stderr }));
  const live = () => child.exitCode === null && child.signalCode === null;
  const stop = async () => {
    if (live()) child.kill();
    const late = setTimeout(() => { if (live()) child.kill('SIGKILL'); }, 5000);
    try { return await exited; } finally { clearTimeout(late); }
  };
  t.after(stop);
  return { ready, exited, stop, outcome: Promise.race([ready.then((line) => ({ ready: line })), exited]) };
}

type StubAnswer = { status: number; type?: string; body?: string; headers?: Record<string, string> } | 'hang';

/** A loopback stand-in for the owned converter that records every request it receives. */
async function stubConverter(t: TestContext, answer: (body: Buffer) => StubAnswer | Promise<StubAnswer>) {
  const seen: { method?: string; url?: string; type?: string; headerNames: string[]; body: Buffer }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method, url: req.url, type: req.headers['content-type'], headerNames: Object.keys(req.headers).sort(), body });
      const reply = await answer(body);
      if (reply === 'hang') return;
      res.writeHead(reply.status, { 'content-type': reply.type ?? 'application/json', ...reply.headers }).end(reply.body ?? '');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, port: (server.address() as { port: number }).port };
}

test('the listener names a converter only through an exact loopback launch flag, and refuses anything else before serving', async (t) => {
  assert.equal('contractConverter' in listenerOptions([], cwdForOptions), false, 'no flag, no converter');
  assert.equal('contractConverter' in listenerOptions(['--port', '24659', '--data', 'stores/trial'], cwdForOptions), false);
  assert.equal(listenerOptions(['--contract-converter', 'http://127.0.0.1:24700'], cwdForOptions).contractConverter, 'http://127.0.0.1:24700');
  assert.equal(listenerOptions(['--port', '24659', '--data', 'stores/trial', '--contract-converter', 'http://127.0.0.1:24700'], cwdForOptions).contractConverter, 'http://127.0.0.1:24700');
  for (const target of [
    'http://localhost:24700', 'http://0.0.0.0:24700', 'http://[::1]:24700', 'http://192.168.0.2:24700', 'http://127.0.0.2:24700', 'http://example.test:24700',
    'https://127.0.0.1:24700', 'http://127.0.0.1', 'http://127.0.0.1:24700/', 'http://127.0.0.1:24700/v1/convert-and-extract', 'http://127.0.0.1:24700?x=1',
    'http://127.0.0.1:24700#x', 'http://user:pass@127.0.0.1:24700', 'http://127.0.0.1:080', 'http://127.0.0.1:024700', 'http://127.0.0.1:80', 'http://127.0.0.1:65536',
    'http://127.0.0.1:5197', 'http://127.0.0.1:5199', 'http://127.0.0.1:24659', ' http://127.0.0.1:24700', '127.0.0.1:24700',
  ]) {
    assert.throws(() => listenerOptions(['--port', '24659', '--data', 'stores/trial', '--contract-converter', target], cwdForOptions), /--contract-converter must be http:\/\/127\.0\.0\.1:<port>/, target);
  }
  assert.throws(() => listenerOptions(['--contract-converter', 'http://127.0.0.1:5199'], cwdForOptions), /--contract-converter must be/, 'the default listener is not its own converter');
  for (const args of [['--contract-converter'], ['--contract-converter', 'http://127.0.0.1:24700', '--contract-converter', 'http://127.0.0.1:24701']]) {
    assert.throws(() => listenerOptions(args, cwdForOptions), (error) => (error as Error).message === listenerUsage, args.join(' '));
  }
  assert.throws(() => parseContractConverterTarget('http://127.0.0.1:24700', [24700]));

  // The real entry refuses a bad target before opening the store or the port, and never sends anything.
  const stub = await stubConverter(t, () => ({ status: 500 }));
  const ctx = setupAcceptedJob(t, { loadNoticeForm: false });
  const before = snapshotDataDir(ctx.directory);
  const port = await freeLoopbackPort();
  for (const target of [`http://localhost:${stub.port}`, `http://127.0.0.1:${stub.port}/v1/convert-and-extract`, `http://127.0.0.1:${port}`]) {
    const refusedStart = launchListener(t, ['--port', String(port), '--data', ctx.directory, '--contract-converter', target]);
    const done = await refusedStart.exited;
    assert.equal(done.code, 1, target);
    assert.doesNotMatch(done.stdout, /local api pid/);
    assert.match(done.stderr, /--contract-converter must be http:\/\/127\.0\.0\.1:<port>/);
  }
  assert.deepEqual(snapshotDataDir(ctx.directory), before, 'a refused launch leaves the store untouched');
  assert.equal(stub.seen.length, 0);
});

test('local listener: unconfigured it has no converter; configured it runs the qualified working preview, and an outage touches only that path', { timeout: 120_000 }, async (t) => {
  const ctx = setupAcceptedJob(t, { loadNoticeForm: false });
  const input = { jobId: ctx.jobId, preview: true, templateId: 'sample-remodel-contract-v1', templateInputs: ctx.explicitInputs, cancellationNoticeApplies: false };
  let mode: 'synth' | StubAnswer | ((envelope: Record<string, unknown>) => void) = 'synth';
  const trap = await stubConverter(t, () => ({ status: 500 }));
  const stub = await stubConverter(t, (body) => {
    if (typeof mode === 'object' || mode === 'hang') return mode as StubAnswer;
    const base = ok<{ originalTemplate: { report: TemplateReadinessReport } }>(ctx.call('paper.contract', input));
    const synth = synthesizeConverterPayload(body, ctx.pin, base.originalTemplate.report, typeof mode === 'function' ? { mutateEnvelope: mode } : undefined);
    return { status: 200, type: 'application/json; charset=utf-8', body: JSON.stringify(synth.envelope) };
  });
  const before = snapshotDataDir(ctx.directory);
  const asked = (port: number, operation: string, body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${port}/api/operations/${operation}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor, input: body }),
    }).then(async (res) => ({ status: res.status, answer: (await res.json()) as OperationAnswer }));

  // Unconfigured: today's behaviour. The templated preview carries no rendered agreement, the Standard document is fine, nothing is sent.
  const plainPort = await freeLoopbackPort();
  const plain = launchListener(t, ['--port', String(plainPort), '--data', ctx.directory]);
  assert.doesNotMatch((await plain.outcome as { ready: string }).ready, / contract-converter http/);
  const unverified = ok<{ originalTemplate: { pdfVerification: string; keepEligible: boolean; verificationReceipt?: unknown } }>((await asked(plainPort, 'paper.contract', input)).answer);
  assert.equal(unverified.originalTemplate.pdfVerification, 'none', 'with no converter the templated preview has no rendered agreement');
  assert.equal(unverified.originalTemplate.verificationReceipt, undefined);
  assert.equal((await asked(plainPort, 'paper.contract', { jobId: ctx.jobId, preview: true })).status, 200);
  assert.equal(stub.seen.length, 0, 'an unconfigured listener never contacts a converter');
  await plain.stop();

  // Configured, with a hostile ambient environment that must change nothing.
  const proxy = `http://127.0.0.1:${trap.port}`;
  const hostile = { HTTP_PROXY: proxy, http_proxy: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NODE_USE_ENV_PROXY: '1', CONTRACT_CONVERTER: proxy };
  const port = await freeLoopbackPort();
  const target = `http://127.0.0.1:${stub.port}`;
  const configured = launchListener(t, ['--port', String(port), '--data', ctx.directory, '--contract-converter', target], hostile);
  assert.match((await configured.outcome as { ready: string }).ready, new RegExp(`data .* contract-converter ${target.replaceAll('.', '\\.')}$`));
  assert.equal(stub.seen.length, 0, 'starting the listener sends nothing, not even a health check');

  const first = await asked(port, 'paper.contract', input);
  assert.equal(first.status, 200, JSON.stringify(first.answer));
  const verified = ok<PaperFile & { source: { status: string }; originalTemplate: { pdfVerification: string; keepEligible: boolean; renderedPageCount: number; filledDocx: { sha256: string } } }>(first.answer);
  assert.equal(verified.originalTemplate.pdfVerification, 'verified_working_preview');
  assert.equal(verified.originalTemplate.keepEligible, false);
  assert.equal(verified.source.status, 'working');
  assert.equal(stub.seen.length, 1);
  assert.equal(stub.seen[0]!.method, 'POST');
  assert.equal(stub.seen[0]!.url, contractConverterPath);
  assert.equal(stub.seen[0]!.type, contractConverterDocxMediaType);
  assert.equal(sha(stub.seen[0]!.body), verified.originalTemplate.filledDocx.sha256, 'the converter received the authoritative filled DOCX');
  assert.deepEqual(stub.seen[0]!.headerNames, ['accept', 'connection', 'content-length', 'content-type', 'host'], 'no ambient header, cookie or credential');
  const pages = readPdfPages(Buffer.from(verified.bytesBase64, 'base64'));
  for (let i = 0; i < verified.originalTemplate.renderedPageCount; i += 1) {
    assert.match(pages[i]!.content, /DRAFT WORKING PREVIEW - NOT FOR KEEP OR SIGNING/, `imported page ${i + 1} keeps the warning`);
    assert.match(pages[i]!.content, /Draft working preview - not for signature/);
  }
  assert.deepEqual(trap.seen, [], 'proxy variables are ignored');
  assert.deepEqual(snapshotDataDir(ctx.directory), before, 'the verified preview writes nothing');

  // Manual, Standard and original-template Keep controls are unchanged by the converter, and none reaches it.
  const std = await asked(port, 'paper.contract', { jobId: ctx.jobId, preview: true });
  assert.equal(std.status, 200);
  const keep = await asked(port, 'contract.keep_paper', {
    jobId: ctx.jobId, baseRevision: ctx.drawRevision, requestId: 'keep-original', estimateRevision: ctx.estimateRevision, packetDigest: ctx.packetDigest,
    templateId: 'sample-remodel-contract-v1', templateInputs: ctx.explicitInputs, cancellationNoticeApplies: false,
  });
  assert.equal(keep.answer.ok, false, 'original-template Keep stays refused with a converter configured');
  assert.notEqual(keep.status, 200);
  assert.equal(stub.seen.length, 1);
  assert.deepEqual(snapshotDataDir(ctx.directory), before, 'a refused Keep writes nothing');

  // A busy, mismatched or redirecting converter is one attempt and one refusal, with no PDF and no write.
  const attempt = async (code: string, status: number) => {
    const sent = stub.seen.length;
    const res = await asked(port, 'paper.contract', input);
    assert.equal(res.status, status);
    refused(res.answer, code, status);
    assert.equal(stub.seen.length, sent + 1, `${code}: exactly one attempt`);
    assert.doesNotMatch(JSON.stringify(res.answer), /127\.0\.0\.1|http:\/\//, `${code}: no converter address in the answer`);
    assert.deepEqual(snapshotDataDir(ctx.directory), before);
  };
  mode = { status: 503, body: JSON.stringify({ schema: contractConverterErrorSchema, error: { code: 'service_busy', message: 'Busy' } }) };
  await attempt('contract_converter_busy', 503);
  mode = { status: 302, headers: { location: `${proxy}/elsewhere` } };
  await attempt('contract_converter_failed', 502);
  mode = (envelope) => { envelope.renderedPdfSha256 = 'a'.repeat(64); };
  await attempt('pdf_digest_mismatch', 422);
  mode = (envelope) => { envelope.filledDocxSha256 = 'b'.repeat(64); };
  await attempt('docx_digest_mismatch', 422);
  assert.deepEqual(trap.seen, [], 'a redirect was never followed');
  mode = 'synth';
  assert.equal((await asked(port, 'paper.contract', input)).status, 200, 'the next honest answer works with no restart');

  // The converter going away affects only the verified working path.
  stub.seen.length = 0;
  mode = 'hang';
  const stalled = asked(port, 'paper.contract', input).then(() => 'answered', () => 'dropped');
  assert.equal((await asked(port, 'paper.contract', { jobId: ctx.jobId, preview: true })).status, 200, 'Standard documents are served while a render waits');
  assert.equal((await asked(port, 'job.read', { jobId: ctx.jobId })).status, 200);
  await configured.stop();
  assert.equal(await stalled, 'dropped', 'a render still waiting when the listener ends is never answered');
  const offlinePort = await freeLoopbackPort();
  const offline = launchListener(t, ['--port', String(offlinePort), '--data', ctx.directory, '--contract-converter', `http://127.0.0.1:${await freeLoopbackPort()}`]);
  assert.match((await offline.outcome as { ready: string }).ready, /contract-converter/, 'a listener starts with its converter down');
  assert.equal((await asked(offlinePort, 'job.read', { jobId: ctx.jobId })).status, 200);
  const down = await asked(offlinePort, 'paper.contract', input);
  assert.equal(down.status, 503);
  refused(down.answer, 'contract_converter_unavailable', 503);
  assert.equal((await asked(offlinePort, 'paper.contract', { jobId: ctx.jobId, preview: true })).status, 200);
  assert.deepEqual(snapshotDataDir(ctx.directory), before);
});

test('the local converter fetcher reaches only its own route, once, and holds its deadline without a retry', async (t) => {
  const ctx = setupAcceptedJob(t, { loadNoticeForm: false });
  const prepared = ok<{
    originalTemplate: {
      bindingDigest: string;
      binding: Parameters<ReturnType<typeof createServerContractConverter>['renderAndVerify']>[0]['binding'];
      filledDocx: { bytesBase64: string };
      report: TemplateReadinessReport;
    };
  }>(ctx.call('paper.contract', {
    jobId: ctx.jobId, preview: true, templateId: 'sample-remodel-contract-v1', templateInputs: ctx.explicitInputs, cancellationNoticeApplies: false,
  })).originalTemplate;
  const renderInput = {
    filledDocxBytes: new Uint8Array(Buffer.from(prepared.filledDocx.bytesBase64, 'base64')),
    pin: ctx.pin,
    report: prepared.report,
    binding: prepared.binding,
    bindingDigest: prepared.bindingDigest,
  };

  const stalled = await stubConverter(t, () => 'hang');
  const started = Date.now();
  await assert.rejects(
    () => createLocalContractConverter(`http://127.0.0.1:${stalled.port}`, { timeoutMs: 300 }).renderAndVerify(renderInput),
    (error) => (error as { code?: string }).code === 'contract_converter_timeout',
  );
  assert.ok(Date.now() - started < 5000);
  await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  assert.equal(stalled.seen.length, 1, 'one attempt and no retry after the deadline');
  assert.equal(stalled.seen[0]!.url, contractConverterPath);

  const fetcher = createLoopbackConverterFetcher(`http://127.0.0.1:${stalled.port}`);
  const route = `http://127.0.0.1:${stalled.port}${contractConverterPath}`;
  const body = new Uint8Array([1]);
  for (const [url, init] of [
    [`http://127.0.0.1:${stalled.port}/other`, { method: 'POST', body, redirect: 'error' }],
    [`http://localhost:${stalled.port}${contractConverterPath}`, { method: 'POST', body, redirect: 'error' }],
    [route, { method: 'GET', redirect: 'error' }],
    [route, { method: 'POST', body, redirect: 'follow' }],
    [route, { method: 'POST', body: 'text', redirect: 'error' }],
  ] as const) {
    await assert.rejects(() => fetcher.fetch(url, init as RequestInit), /only sends the converter route/, `${url} ${init.method}`);
  }
  assert.equal(stalled.seen.length, 1, 'a refused request is never sent');

  // Only the exact literal loopback target can build a converter, and only its fixed route can be sent.
  for (const target of ['http://localhost:24700', 'http://127.0.0.1:24700/x', 'https://127.0.0.1:24700', 'http://127.0.0.1']) {
    assert.throws(() => createLocalContractConverter(target), /--contract-converter must be/, target);
  }
});

test('local listener with a container converter it cannot reach: starts, refuses only that preview once, and writes nothing', { timeout: 60_000 }, async (t) => {
  const ctx = setupAcceptedJob(t, { loadNoticeForm: false });
  const before = snapshotDataDir(ctx.directory);
  // No such program exists, so nothing is run: this is the engine-or-CLI outage, through the real entry.
  const docker = ['Q:', 'no-such-docker-desktop', 'resources', 'bin', 'docker.exe'].join(String.fromCharCode(92));
  const flags = ['--contract-converter-docker', docker, '--contract-converter-container', 'a1'.repeat(32), '--contract-converter-image', `sha256:${'b2'.repeat(32)}`];
  const port = await freeLoopbackPort();
  const listener = launchListener(t, ['--port', String(port), '--data', ctx.directory, ...flags]);
  assert.match((await listener.outcome as { ready: string }).ready, / contract-converter container$/);
  const asked = (operation: string, body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${port}/api/operations/${operation}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor, input: body }),
    }).then(async (res) => ({ status: res.status, answer: (await res.json()) as OperationAnswer }));
  const input = { jobId: ctx.jobId, preview: true, templateId: 'sample-remodel-contract-v1', templateInputs: ctx.explicitInputs, cancellationNoticeApplies: false };

  const down = await asked('paper.contract', input);
  assert.equal(down.status, 503);
  const error = refused(down.answer, 'contract_converter_unavailable', 503);
  assert.equal(error.details?.reason, 'docker_unavailable');
  assert.doesNotMatch(JSON.stringify(down.answer), /no-such-docker|npipe|bytesBase64/);
  assert.equal((await asked('paper.contract', { jobId: ctx.jobId, preview: true })).status, 200, 'Standard documents are unaffected');
  assert.equal((await asked('job.read', { jobId: ctx.jobId })).status, 200);
  assert.deepEqual(snapshotDataDir(ctx.directory), before);

  const both = launchListener(t, ['--port', String(await freeLoopbackPort()), '--data', ctx.directory, ...flags, '--contract-converter', 'http://127.0.0.1:24700']);
  const refusedStart = await both.exited;
  assert.equal(refusedStart.code, 1);
  assert.match(refusedStart.stderr, /Name one converter/);
});
