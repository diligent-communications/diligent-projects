import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateRawSync, deflateSync, inflateRawSync, inflateSync } from 'node:zlib';
import { pinSyntheticNoticeForm } from '../../checks/approved-form-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../../checks/contract-paper-fixture.ts';
import {
  syntheticExplicitInputs,
  syntheticOriginalContractTemplate,
  syntheticRenderedAgreementPdf,
} from '../../checks/contract-template-fixture.ts';
import { createJobStore } from '../../server/job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../../server/operations.ts';
import { deriveDraft, readEstimateDraft, type EstimateTemplate } from '../estimate/model.ts';
import { buildPacket, estimatePacketDigest } from '../jobs/packet.ts';
import type { JobSnapshot } from '../jobs/revision.ts';
import type { AcceptedContractSource } from './contract-packet.ts';
import { createDocxZip, extractZipPart, readDocxZip } from './docx-zip.ts';
import {
  fillOriginalContractDocx,
  originalContractBindingSchema,
  originalTemplateBindingDigest,
  originalTemplatePinDigest,
  resolveOriginalTemplatePlaces,
  type OriginalContractTemplatePin,
  type OriginalTemplateBindingIdentity,
} from './original-contract-template.ts';
import { proposalPaper } from './proposal-paper.ts';
import {
  createTrustedPdfEvidenceAdapter,
  extractDocxVerificationPlan,
  maxEvidenceSpanTextLength,
  maxEvidenceWordsPerSpan,
  normalizeLegalText,
  RenderedContractCompletenessError,
  renderedContractCompletenessSchema,
  verifyRenderedContractCompleteness,
  type DocxVerificationPlan,
  type PdfEvidencePage,
  type PdfEvidenceSpan,
  type RenderedPdfTextEvidence,
  type ServerOwnedPdfTextEvidence,
} from './rendered-contract-completeness.ts';
import { canonicalJson } from '../jobs/revision.ts';

const codecs = {
  deflateRaw: (bytes: Uint8Array) => new Uint8Array(deflateRawSync(bytes)),
  inflateRaw: (bytes: Uint8Array, maxOutputLength?: number) =>
    new Uint8Array(inflateRawSync(bytes, maxOutputLength !== undefined ? { maxOutputLength } : undefined)),
  inflatePdf: (bytes: Uint8Array, maxOutputLength?: number) =>
    new Uint8Array(inflateSync(bytes, maxOutputLength !== undefined ? { maxOutputLength } : undefined)),
};
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function buildBlankLetterPdf(pageCount: number, box: [number, number, number, number] = [0, 0, 612, 792]): Uint8Array {
  const enc = new TextEncoder();
  const objs: { num: number; body: Uint8Array }[] = [];
  const kids = Array.from({ length: pageCount }, (_, i) => `${3 + i * 2} 0 R`).join(' ');
  objs.push({ num: 1, body: enc.encode('<</Type /Catalog /Pages 2 0 R>>') });
  objs.push({ num: 2, body: enc.encode(`<</Type /Pages /Kids [${kids}] /Count ${pageCount}>>`) });
  for (let i = 0; i < pageCount; i += 1) {
    const pNum = 3 + i * 2;
    const cNum = 4 + i * 2;
    const streamData = deflateSync(enc.encode(`% synthetic page ${i + 1}\n`));
    objs.push({
      num: pNum,
      body: enc.encode(
        `<</Type /Page /Parent 2 0 R /MediaBox [${box.join(' ')}] /CropBox [${box.join(' ')}] /Rotate 0 /Resources <<>> /Contents ${cNum} 0 R>>`,
      ),
    });
    const head = enc.encode(`<</Filter /FlateDecode /Length ${streamData.length}>>\nstream\n`);
    const tail = enc.encode('\nendstream');
    const full = new Uint8Array(head.length + streamData.length + tail.length);
    full.set(head, 0);
    full.set(streamData, head.length);
    full.set(tail, head.length + streamData.length);
    objs.push({ num: cNum, body: full });
  }
  const chunks: Uint8Array[] = [enc.encode('%PDF-1.6\n')];
  let offset = chunks[0]!.length;
  const offsets = new Map<number, number>();
  for (const o of objs) {
    offsets.set(o.num, offset);
    const pre = enc.encode(`${o.num} 0 obj\n`);
    const suf = enc.encode('\nendobj\n');
    chunks.push(pre, o.body, suf);
    offset += pre.length + o.body.length + suf.length;
  }
  const maxNum = objs.reduce((m, o) => Math.max(m, o.num), 0);
  let xref = `xref\n0 ${maxNum + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= maxNum; n += 1) {
    const pos = offsets.get(n);
    xref += pos !== undefined ? `${String(pos).padStart(10, '0')} 00000 n \n` : '0000000000 65535 f \n';
  }
  xref += `trailer\n<</Size ${maxNum + 1} /Root 1 0 R>>\nstartxref\n${offset}\n%%EOF\n`;
  chunks.push(enc.encode(xref));
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

function buildSyntheticContractContext(explicitOverrides: Record<string, string> = {}) {
  const base = syntheticOriginalContractTemplate();
  const parts = readDocxZip(base.docxBytes);
  const utf8 = new TextDecoder('utf-8');
  let docXml = utf8.decode(extractZipPart(parts.find((p) => p.name === 'word/document.xml')!, codecs));
  let ctXml = utf8.decode(extractZipPart(parts.find((p) => p.name === '[Content_Types].xml')!, codecs));
  let relsXml = utf8.decode(extractZipPart(parts.find((p) => p.name === 'word/_rels/document.xml.rels')!, codecs));

  docXml = docXml.replace(
    'General sample clause P3 for synthetic fixture testing.',
    'Clause § 3.1 — Owner “Café Alder” &amp; Builder’s fixed-price finish/flooring, baffle &amp; waffle terms apply.',
  );
  docXml = docXml.replace(/<w:tr>(?!<w:trPr>)/g, '<w:tr><w:trPr><w:cantSplit/></w:trPr>');
  docXml = docXml.replace(
    '<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter1"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>',
    '<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader1"/><w:footerReference w:type="default" r:id="rIdFooter1"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1080" w:bottom="1440" w:left="1080" w:header="720" w:footer="720"/></w:sectPr>',
  );
  ctXml = ctXml.replace(
    '</Types>',
    '  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>\n</Types>',
  );
  relsXml = relsXml.replace(
    '</Relationships>',
    '  <Relationship Id="rIdHeader1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>\n</Relationships>',
  );
  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>SYNTHETIC CONTRACT HEADER — REF $4,600.00</w:t></w:r></w:p></w:hdr>`;
  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> of </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:ftr>`;

  const entries = parts.map((p) => {
    if (p.name === 'word/document.xml') return { name: p.name, content: docXml };
    if (p.name === '[Content_Types].xml') return { name: p.name, content: ctXml };
    if (p.name === 'word/_rels/document.xml.rels') return { name: p.name, content: relsXml };
    if (p.name === 'word/footer1.xml') return { name: p.name, content: footerXml };
    return { name: p.name, content: extractZipPart(p, codecs) };
  });
  entries.push({ name: 'word/header1.xml', content: headerXml });
  const templateBytes = createDocxZip(entries, codecs);
  const pin: OriginalContractTemplatePin = {
    ...base.pin,
    templateSha256: sha256(templateBytes),
    templateByteLength: templateBytes.byteLength,
  };

  const template: EstimateTemplate = {
    id: 'syn-est-completeness',
    name: 'Synthetic Completeness Estimate',
    defaultMarkupBps: 1500,
    categories: [
      { id: 'cat-1', code: '100', name: 'Shell', items: [] },
      { id: 'cat-2', code: '200', name: 'Interior', items: [] },
      { id: 'cat-3', code: '300', name: 'Mechanical', items: [] },
    ],
  };
  const draft = readEstimateDraft(deriveDraft(template, 'SYN-COMPLETENESS'));
  draft.taxRateBps = 850;
  draft.defaultMarkupBps = 1500;
  draft.categories = [
    { categoryId: 'cat-1', code: '100', name: 'Site & Shell' },
    { categoryId: 'cat-2', code: '200', name: 'Interior Finishes' },
    { categoryId: 'cat-3', code: '300', name: 'Mechanical Systems' },
  ];
  draft.items = [
    { itemId: 'i1', categoryId: 'cat-1', code: '100.1', name: 'Shell Structure', grouped: false },
    { itemId: 'i2', categoryId: 'cat-2', code: '200.1', name: 'Flooring Package', allowance: true, specification: 'Oak & tile', allowanceBudget: { lineId: 'l2' } },
    { itemId: 'i3', categoryId: 'cat-2', code: '200.2', name: 'Lighting Fixtures', allowance: true, specification: 'Decorative fixtures', allowanceBudget: { lineId: 'l3' } },
    { itemId: 'i4', categoryId: 'cat-3', code: '300.1', name: 'Appliance Suite', allowance: true, specification: 'Kitchen appliances', allowanceBudget: { lineId: 'l4' } },
  ];
  draft.lines = [
    { lineId: 'l1', categoryId: 'cat-1', itemId: 'i1', name: 'Framing', unit: 'ls', quantityThousandths: 1000, unitCostCents: 10000000, markupBps: null, taxable: true, note: '', manualCostCents: null, link: 'calculated' },
    // Two distinct allowances sharing identical $4,600.00 pretax + one $2,300.00 final allowance row.
    { lineId: 'l2', categoryId: 'cat-2', itemId: 'i2', name: 'Flooring Allowance', unit: 'ls', quantityThousandths: 1000, unitCostCents: 400000, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l3', categoryId: 'cat-2', itemId: 'i3', name: 'Lighting Allowance', unit: 'ls', quantityThousandths: 1000, unitCostCents: 400000, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l4', categoryId: 'cat-3', itemId: 'i4', name: 'Appliance Allowance', unit: 'ls', quantityThousandths: 1000, unitCostCents: 200000, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
  ];
  const snapshot: JobSnapshot = {
    jobId: 'SYN-COMPLETENESS',
    customerName: 'Jordan & Casey Sample',
    customerEmail: 'sample@example.invalid',
    customerPhone: '555-0199',
    siteLabel: '100 Example Lane, Sampletown',
    templateId: template.id,
    draft,
    documents: [],
  };
  const basePacket = buildPacket(snapshot, 2, template, {
    business: syntheticContractBusiness,
    contract: { text: '', signerName: syntheticContractBusiness.signerName, signerTitle: syntheticContractBusiness.signerTitle },
  });
  const acceptedNoDigest = {
    ...basePacket,
    contract: {
      wording: '',
      signerName: syntheticContractBusiness.signerName,
      signerTitle: syntheticContractBusiness.signerTitle,
      terms: { pricing: 'fixed_price' as const, costPlusLines: [], contingencyCents: null },
    },
  };
  const packet = { ...acceptedNoDigest, digest: estimatePacketDigest(acceptedNoDigest) };
  const accepted: AcceptedContractSource = { estimateRevision: 2, acceptedAt: '2026-12-08T01:00:00Z', packet };
  const proposal = proposalPaper({
    packet: { ...packet, contract: null },
    business: syntheticContractBusiness,
    projectName: packet.siteLabel,
    date: '2026-12-08',
    mode: 'accepted',
    requireAcceptedReady: true,
  });

  const report = resolveOriginalTemplatePlaces({
    pin,
    accepted,
    acceptedSnapshot: snapshot,
    proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-08',
    generationDate: '2026-12-08',
    explicitInputs: {
      ...syntheticExplicitInputs(),
      'client.name': 'Jordan & Casey Sample',
      'contractor.legalName': syntheticContractBusiness.name,
      'allowances.row1.item': '200.1 Flooring Package',
      'allowances.row1.scope': 'Install engineered oak finish flooring across main living area and hallways, including underlayment, transitions, and trim.',
      'allowances.row1.markup': '15%',
      'allowances.row2.item': '200.2 Lighting Fixtures',
      'allowances.row2.scope': 'Supply and install interior and exterior decorative lighting fixtures per fixture schedule.',
      'allowances.row2.markup': '15%',
      'allowances.row3.item': '300.1 Appliance Suite',
      'allowances.row3.scope': 'Supply and install kitchen range, hood, dishwasher, and refrigerator.',
      'allowances.row3.markup': '15%',
      ...explicitOverrides,
    },
    cancellationNoticeApplies: false,
  });
  assert.equal(report.customerReady, true, report.issues.join('; '));
  const filled = fillOriginalContractDocx(templateBytes, pin, report, codecs);
  const binding: OriginalTemplateBindingIdentity = {
    schema: originalContractBindingSchema,
    jobId: 'SYN-COMPLETENESS',
    estimateRevision: 2,
    packetDigest: packet.digest,
    proposalPaper: { sha256: 'a'.repeat(64), previewSha256: 'b'.repeat(64) },
    templateId: pin.templateId ?? 'sample-remodel-contract-v1',
    templateSha256: pin.templateSha256,
    pinDigest: originalTemplatePinDigest(pin),
    filledDocxSha256: filled.sha256,
    projectName: packet.siteLabel,
    resolvedValues: report.resolvedValues,
    cancellationNoticeApplies: false,
    proofOptions: report.proofOptions,
    noticeForm: { formNumber: 'F625-030-000', revision: '06-2025', state: 'verified', sha256: 'd'.repeat(64) },
  };
  return {
    pin,
    report,
    filled,
    binding,
    bindingDigest: originalTemplateBindingDigest(binding),
    plan: extractDocxVerificationPlan(filled.docxBytes, pin, report, codecs),
  };
}

const syntheticTrustedAdapter = createTrustedPdfEvidenceAdapter<{
  pages: readonly PdfEvidencePage[];
  capabilities?: RenderedPdfTextEvidence['capabilities'];
  version?: string;
  renderedPdfSha256?: string;
}>({
  name: 'synthetic-trusted-adapter',
  extractRaw(_pdfBytes, opts) {
    return {
      version: opts?.version ?? '1.0.0',
      capabilities: opts?.capabilities ?? {
        clipAware: true,
        visibilityAware: true,
        rasterVisibilityVerified: true,
        clipGeometryVerified: true,
      },
      pages: opts?.pages ?? [],
      ...(opts?.renderedPdfSha256 !== undefined ? { renderedPdfSha256: opts.renderedPdfSha256 } : {}),
    };
  },
});

function fullSpan(partial: { text: string; bbox: PdfEvidenceSpan['bbox']; fontSizePt?: number } & Partial<PdfEvidenceSpan>): PdfEvidenceSpan {
  return {
    fontSizePt: 10.5,
    renderMode: 0,
    opacity: 1,
    colorLuminance: 0,
    clipped: false,
    rasterVisible: true,
    ...partial,
  };
}

/** Synthesize positioned clip-aware evidence from a plan with configurable soft-wrap, ligatures, alignment, and scanline order. */
function layoutPlanAsEvidence(
  plan: DocxVerificationPlan,
  opts?: {
    wrapChars?: number;
    useLigatures?: boolean;
    useDecomposedAccent?: boolean;
    splitDollarToken?: boolean;
    verticalAlign?: 'top' | 'middle' | 'bottom';
    yShiftPt?: number;
    scanlineOrder?: boolean;
    darkHeaderBand?: boolean;
    addRunningHeaderDecoy?: boolean;
    addFooterPageNumbers?: boolean;
    capabilities?: RenderedPdfTextEvidence['capabilities'];
    mutateSpan?: (meta: { blockKind: 'paragraph' | 'table'; tableIndex?: number; rowIndex?: number; cellIndex?: number; lineNumber: number; span: PdfEvidenceSpan; pageIndex: number }) => PdfEvidenceSpan | null;
    extraSpansByPage?: Record<number, PdfEvidenceSpan[]>;
    extraRejectedByPage?: Record<number, NonNullable<PdfEvidencePage['rejectedSpans']>[number][]>;
  },
): { pdfBytes: Uint8Array; evidence: ServerOwnedPdfTextEvidence } {
  const wrapChars = opts?.wrapChars ?? 56;
  const lineH = 13.5;
  const topY = 72 + (opts?.yShiftPt ?? 0);
  const maxBodyY = 710;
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

  const transformText = (raw: string): string => {
    let out = raw;
    if (opts?.useLigatures) out = out.replace(/ffi/g, '\uFB03').replace(/fi/g, '\uFB01').replace(/fl/g, '\uFB02').replace(/ff/g, '\uFB00');
    if (opts?.useDecomposedAccent) out = out.replace(/é/g, 'e\u0301');
    return out;
  };

  const wrapWords = (text: string, maxChars: number): string[] => {
    const words = text.split(' ').filter(Boolean);
    const out: string[] = [];
    let line = '';
    for (const w of words) {
      if (!line) line = w;
      else if (line.length + 1 + w.length <= maxChars) line += ` ${w}`;
      else { out.push(line); line = w; }
    }
    if (line) out.push(line);
    return out;
  };

  const emitTextSpan = (
    p: number,
    x0: number,
    y0: number,
    text: string,
    maxW: number,
    extra?: Partial<PdfEvidenceSpan>,
  ): PdfEvidenceSpan => {
    const rendered = transformText(text);
    const width = Math.min(maxW, Math.max(12, rendered.length * 5.2));
    return {
      text: rendered,
      bbox: { x0, y0, x1: x0 + width, y1: y0 + 11 },
      fontSizePt: 10.5,
      renderMode: 0,
      opacity: 1,
      colorLuminance: 0,
      clipped: false,
      rasterVisible: true,
      ...extra,
    };
  };

  for (const block of plan.blocks) {
    if (block.kind === 'paragraph') {
      for (const line of block.lines) {
        const wrapped = wrapWords(line.normalized, wrapChars);
        for (const wLine of wrapped) {
          ensureSpace(lineH);
          const sp = emitTextSpan(pageIdx, 54, curY, wLine, 500);
          const mutated = opts?.mutateSpan ? opts.mutateSpan({ blockKind: 'paragraph', lineNumber: line.lineNumber, span: sp, pageIndex: pageIdx }) : sp;
          if (mutated) pagesSpans[pageIdx]!.push(mutated);
          curY += lineH;
        }
      }
      curY += 4;
      continue;
    }

    const colCount = Math.max(1, block.gridColumnCount);
    const colW = Math.floor(504 / colCount);
    const colXs = Array.from({ length: colCount }, (_, c) => 54 + c * colW);
    const headerRows = block.rows.filter((r) => r.isHeaderRow);

    const drawRowHeaderOnCurrentPage = () => {
      for (const hRow of headerRows) {
        let rowH = lineH;
        for (const cell of hRow.cells) {
          const cx = colXs[cell.gridColStart]!;
          const cw = colW * cell.gridSpan - 8;
          let cy = curY;
          for (const line of cell.lines) {
            for (const wLine of wrapWords(line.normalized, Math.max(12, Math.floor(cw / 5.5)))) {
              pagesSpans[pageIdx]!.push(emitTextSpan(pageIdx, cx, cy, wLine, cw, opts?.darkHeaderBand ? { colorLuminance: 1, hasDarkBackground: true, rasterVisible: true } : {}));
              cy += lineH;
            }
          }
          rowH = Math.max(rowH, cy - curY);
        }
        curY += rowH + 2;
      }
    };

    for (const row of block.rows) {
      // Lay out each cell's visual lines first to measure row height & support multi-page rows.
      const cellLayouts = row.cells.map((cell) => {
        const cx = colXs[cell.gridColStart]!;
        const cw = colW * cell.gridSpan - 8;
        const maxChars = Math.max(10, Math.floor(cw / 5.6));
        const visual: { text: string; lineNumber: number }[] = [];
        for (const line of cell.lines) {
          for (const wLine of wrapWords(line.normalized, maxChars)) {
            visual.push({ text: wLine, lineNumber: line.lineNumber });
          }
        }
        return { cell, cx, cw, visual };
      });

      const maxLines = Math.max(1, ...cellLayouts.map((c) => c.visual.length));
      const rowHeight = maxLines * lineH;
      if (rowHeight <= maxBodyY - topY && curY + rowHeight > maxBodyY) {
        pageIdx += 1;
        pagesSpans.push([]);
        curY = topY;
        if (!row.isHeaderRow && headerRows.length > 0) drawRowHeaderOnCurrentPage();
      }

      const rowStartPage = pageIdx;
      const rowStartY = curY;
      let rowEndPage = pageIdx;
      let rowEndY = curY + lineH;

      for (const cl of cellLayouts) {
        let p = rowStartPage;
        const slack = Math.max(0, (maxLines - cl.visual.length) * lineH);
        const vOffset =
          rowHeight > maxBodyY - topY
            ? 0
            : opts?.verticalAlign === 'bottom'
              ? slack
              : opts?.verticalAlign === 'middle'
                ? slack / 2
                : 0;
        let y = rowStartY + vOffset;

        for (const item of cl.visual) {
          if (y + lineH > maxBodyY) {
            p += 1;
            while (pagesSpans.length <= p) pagesSpans.push([]);
            pageIdx = Math.max(pageIdx, p);
            const savedPage = pageIdx;
            const savedY = curY;
            pageIdx = p;
            curY = topY;
            if (!row.isHeaderRow && headerRows.length > 0 && pagesSpans[p]!.length === 0) {
              drawRowHeaderOnCurrentPage();
            }
            y = curY;
            pageIdx = savedPage;
            curY = savedY;
          }

          if (opts?.splitDollarToken && item.text.startsWith('$') && item.text.length > 1) {
            const sp1 = emitTextSpan(p, cl.cx, y, '$', 8);
            const sp2 = emitTextSpan(p, cl.cx + 6, y, item.text.slice(1), cl.cw - 6);
            const m1 = opts?.mutateSpan ? opts.mutateSpan({ blockKind: 'table', tableIndex: block.tableIndex, rowIndex: row.rowIndex, cellIndex: cl.cell.cellIndex, lineNumber: item.lineNumber, span: sp1, pageIndex: p }) : sp1;
            const m2 = opts?.mutateSpan ? opts.mutateSpan({ blockKind: 'table', tableIndex: block.tableIndex, rowIndex: row.rowIndex, cellIndex: cl.cell.cellIndex, lineNumber: item.lineNumber, span: sp2, pageIndex: p }) : sp2;
            if (m1) pagesSpans[p]!.push(m1);
            if (m2) pagesSpans[p]!.push(m2);
          } else {
            const sp = emitTextSpan(
              p,
              cl.cx,
              y,
              item.text,
              cl.cw,
              row.isHeaderRow && opts?.darkHeaderBand ? { colorLuminance: 1, hasDarkBackground: true, rasterVisible: true } : {},
            );
            const mutated = opts?.mutateSpan
              ? opts.mutateSpan({ blockKind: 'table', tableIndex: block.tableIndex, rowIndex: row.rowIndex, cellIndex: cl.cell.cellIndex, lineNumber: item.lineNumber, span: sp, pageIndex: p })
              : sp;
            if (mutated) pagesSpans[p]!.push(mutated);
          }
          y += lineH;
          if (p > rowEndPage || (p === rowEndPage && y > rowEndY)) {
            rowEndPage = p;
            rowEndY = y;
          }
        }
      }

      pageIdx = rowEndPage;
      curY = rowEndY + 3;
    }
    curY += 6;
  }

  // Add running headers & footers (including $4,600.00 decoy in header on every page).
  const totalPages = pagesSpans.length;
  for (let p = 0; p < totalPages; p += 1) {
    if (opts?.addRunningHeaderDecoy !== false) {
      pagesSpans[p]!.unshift({
        text: 'SYNTHETIC CONTRACT HEADER — REF $4,600.00',
        bbox: { x0: 54, y0: 36, x1: 272, y1: 48 },
        fontSizePt: 9.5,
        renderMode: 0,
        opacity: 1,
        colorLuminance: 0,
        clipped: false,
        rasterVisible: true,
      });
    }
    if (opts?.addFooterPageNumbers !== false) {
      pagesSpans[p]!.push({
        text: `Page ${p + 1} of ${totalPages}`,
        bbox: { x0: 270, y0: 756, x1: 330, y1: 766 },
        fontSizePt: 8.5,
        renderMode: 0,
        opacity: 1,
        colorLuminance: 0,
        clipped: false,
        rasterVisible: true,
        artifactRole: 'footer',
      });
    }
    for (const extra of opts?.extraSpansByPage?.[p] ?? []) pagesSpans[p]!.push(extra);
    if (opts?.scanlineOrder) {
      pagesSpans[p]!.sort((a, b) => Math.round(a.bbox.y0) - Math.round(b.bbox.y0) || a.bbox.x0 - b.bbox.x0);
    }
  }

  const pdfBytes = buildBlankLetterPdf(totalPages);
  const pages: PdfEvidencePage[] = pagesSpans.map((spans, i) => ({
    pageIndex: i,
    width: 612,
    height: 792,
    spans,
    ...(opts?.extraRejectedByPage?.[i] ? { rejectedSpans: opts.extraRejectedByPage[i] } : {}),
    unmappedGlyphCount: 0,
  }));
  const evidence = syntheticTrustedAdapter.extract(pdfBytes, {
    pages,
    ...(opts?.capabilities ? { capabilities: opts.capabilities } : {}),
  });
  return { pdfBytes, evidence };
}

test('normalizeLegalText handles NFC accents, OpenType ligatures, curly quotes, hyphens, and preserves legal symbols strictly', () => {
  assert.equal(
    normalizeLegalText('Clause § 3.1 — Owner “Cafe\u0301 Alder” & Builder’s \uFB01xed\u2011price \uFB02ooring\u00AD\u00A0ba\uFB04e $4,600.00'),
    'Clause § 3.1 — Owner "Café Alder" & Builder\'s fixed-price flooring baffle $4,600.00',
  );
  // En-dash vs em-dash vs hyphen stay strictly distinct.
  assert.notEqual(normalizeLegalText('a – b'), normalizeLegalText('a — b'));
  assert.notEqual(normalizeLegalText('a — b'), normalizeLegalText('a - b'));
});

test('passes complete multi-page agreement with ligatures, NFC accents, soft reflows, header decoys, dark header bands, and non-identical rerenders', () => {
  const ctx = buildSyntheticContractContext();

  // Rerender A: ligatures + decomposed accent + dark header band + running header $4,600.00 decoy + cell order.
  const runA = layoutPlanAsEvidence(ctx.plan, {
    wrapChars: 54,
    useLigatures: true,
    useDecomposedAccent: true,
    darkHeaderBand: true,
    addRunningHeaderDecoy: true,
  });
  const receiptA = verifyRenderedContractCompleteness({
    filledDocxBytes: ctx.filled.docxBytes,
    pin: ctx.pin,
    report: ctx.report,
    renderedPdfBytes: runA.pdfBytes,
    evidence: runA.evidence,
    codecs,
    binding: ctx.binding,
    bindingDigest: ctx.bindingDigest,
    options: { requireRasterVisibility: true },
  });
  assert.equal(receiptA.schema, renderedContractCompletenessSchema);
  assert.equal(receiptA.filledDocxSha256, ctx.filled.sha256);
  assert.equal(receiptA.renderedPdfSha256, sha256(runA.pdfBytes));
  assert.equal(receiptA.bindingDigest, ctx.bindingDigest);
  assert.equal(receiptA.planSha256, createHash('sha256').update(canonicalJson(ctx.plan)).digest('hex'));
  assert.equal(
    receiptA.evidenceSha256,
    createHash('sha256')
      .update(canonicalJson({
        schema: runA.evidence.schema,
        renderedPdfSha256: runA.evidence.renderedPdfSha256,
        extractor: runA.evidence.extractor,
        capabilities: runA.evidence.capabilities,
        pages: runA.evidence.pages,
      }))
      .digest('hex'),
  );
  assert.equal(receiptA.tablesVerified, 5);
  assert.equal(receiptA.rowsVerified, 25);
  assert.equal(receiptA.headerFooterLinesIsolated, receiptA.pageCount * 2);

  // Rerender B: same exact filledDocxBytes, different PDF bytes (narrow wrap, split '$' tokens, middle-aligned cells, scanline order, y-shift).
  const runB = layoutPlanAsEvidence(ctx.plan, {
    wrapChars: 24,
    splitDollarToken: true,
    verticalAlign: 'middle',
    yShiftPt: 2.25,
    scanlineOrder: true,
  });
  assert.notEqual(sha256(runB.pdfBytes), sha256(runA.pdfBytes));
  const receiptB = verifyRenderedContractCompleteness({
    filledDocxBytes: ctx.filled.docxBytes,
    pin: ctx.pin,
    report: ctx.report,
    renderedPdfBytes: runB.pdfBytes,
    evidence: runB.evidence,
    codecs,
    binding: ctx.binding,
    bindingDigest: ctx.bindingDigest,
  });
  assert.equal(receiptB.filledDocxSha256, receiptA.filledDocxSha256);
  assert.equal(receiptB.planSha256, receiptA.planSha256);
  assert.notEqual(receiptB.renderedPdfSha256, receiptA.renderedPdfSha256);
  assert.notEqual(receiptB.evidenceSha256, receiptA.evidenceSha256);
  assert.notEqual(receiptB.receiptDigest, receiptA.receiptDigest);
});

test('handles over-tall cantSplit rows: passes clean multi-page split with repeated headers and fails closed on clipped/omitted overflow', () => {
  const tallLines = Array.from({ length: 60 }, (_, i) => `Spec line ${String(i + 1).padStart(2, '0')} — finish flooring detail`).join('\n');
  const ctx = buildSyntheticContractContext({ 'allowances.row1.scope': tallLines });

  // Clean LibreOffice-style split across pages with repeated <w:tblHeader/> and all 60 lines + $4,600.00 visible.
  const cleanSplit = layoutPlanAsEvidence(ctx.plan);
  const receipt = verifyRenderedContractCompleteness({
    filledDocxBytes: ctx.filled.docxBytes,
    pin: ctx.pin,
    report: ctx.report,
    renderedPdfBytes: cleanSplit.pdfBytes,
    evidence: cleanSplit.evidence,
    codecs,
    binding: ctx.binding,
    bindingDigest: ctx.bindingDigest,
  });
  assert.equal(receipt.splitCantSplitRows.length, 1);
  assert.equal(receipt.splitCantSplitRows[0]!.tableIndex, 3);
  assert.equal(receipt.splitCantSplitRows[0]!.rowIndex, 1);

  // Strict cantSplit mode rejects split unsplittable rows when requested.
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: cleanSplit.pdfBytes,
        evidence: cleanSplit.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
        options: { rejectSplitCantSplitRows: true },
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unsplittable_row_spilled',
  );

  // Word-style over-tall cantSplit failure: lines 48..60 clipped out + Row 1 $4,600.00 omitted while running header & Row 2 still show $4,600.00.
  const clippedOverflow = layoutPlanAsEvidence(ctx.plan, {
    mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, lineNumber, span }) => {
      if (blockKind === 'table' && tableIndex === 3 && rowIndex === 1 && cellIndex === 1 && lineNumber >= 48) {
        return { ...span, clipped: true };
      }
      if (blockKind === 'table' && tableIndex === 3 && rowIndex === 1 && cellIndex === 4) {
        return null;
      }
      return span;
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: clippedOverflow.pdfBytes,
        evidence: clippedOverflow.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'clipped'
      && err.details.field === 'allowances.row1.scope'
      && err.details.lineNumber === 48,
  );
});

test('defeats duplicated dollar decoys in running headers, adjacent rows, wrong columns, and below the final row', () => {
  const ctx = buildSyntheticContractContext();

  // Decoy 1: Row 1 $4,600.00 omitted while $4,600.00 exists in running headers, in Row 2 directly below, and in body prose after T3.
  const decoyAdjacent = layoutPlanAsEvidence(ctx.plan, {
    mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, span }) =>
      blockKind === 'table' && tableIndex === 3 && rowIndex === 1 && cellIndex === 4 ? null : span,
    extraSpansByPage: {
      1: [fullSpan({ text: '$4,600.00', bbox: { x0: 454, y0: 660, x1: 500, y1: 671 } })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: decoyAdjacent.pdfBytes,
        evidence: decoyAdjacent.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'row_vertical_displaced'
      && err.details.field === 'allowances.row1.amount',
  );

  // Decoy 2: LAST Allowance Row (Row 3, $2,300.00) omitted while decoy $2,300.00 sits at exact Column 4 X just below Row 3.
  let row3Col4X = 454;
  let row3BottomY = 0;
  let row3Page = 0;
  const baseline = layoutPlanAsEvidence(ctx.plan, {
    mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, span, pageIndex }) => {
      if (blockKind === 'table' && tableIndex === 3 && rowIndex === 3) {
        row3Page = pageIndex;
        row3BottomY = Math.max(row3BottomY, span.bbox.y1);
        if (cellIndex === 4) row3Col4X = span.bbox.x0;
      }
      return span;
    },
  });
  assert.ok(baseline.pdfBytes.byteLength > 0);
  const decoyBelowLast = layoutPlanAsEvidence(ctx.plan, {
    mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, span }) =>
      blockKind === 'table' && tableIndex === 3 && rowIndex === 3 && cellIndex === 4 ? null : span,
    extraSpansByPage: {
      [row3Page]: [fullSpan({ text: '$2,300.00', bbox: { x0: row3Col4X, y0: row3BottomY + 2, x1: row3Col4X + 46, y1: row3BottomY + 13 } })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: decoyBelowLast.pdfBytes,
        evidence: decoyBelowLast.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'row_vertical_displaced'
      && err.details.field === 'allowances.row3.amount',
  );

  // Decoy 3: Row 2 $4,600.00 displaced horizontally into Column 1/2 (well left of Column 4) inside Row 2's vertical band.
  const wrongColumn = layoutPlanAsEvidence(ctx.plan, {
    mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, span }) =>
      blockKind === 'table' && tableIndex === 3 && rowIndex === 2 && cellIndex === 4
        ? { ...span, bbox: { x0: 112, y0: span.bbox.y0 + 28, x1: 148, y1: span.bbox.y1 + 28 } }
        : span,
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: wrongColumn.pdfBytes,
        evidence: wrongColumn.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'column_displaced'
      && err.details.field === 'allowances.row2.amount',
  );
});

test('rejects clipped, off-page, invisible, transparent, microscopic, white-on-white, raster-occluded, dropped, collapsed-break, and unreplaced-token defects', () => {
  const ctx = buildSyntheticContractContext({ 'allowances.row1.scope': 'Line Alpha\nLine Beta\nLine Gamma' });

  const visibilityCases: { name: string; expectedReason: string; capabilities?: RenderedPdfTextEvidence['capabilities']; mutate: (sp: PdfEvidenceSpan) => PdfEvidenceSpan }[] = [
    { name: 'clipBox partial clip', expectedReason: 'clipped', mutate: (sp) => ({ ...sp, clipBox: { x0: sp.bbox.x0, y0: sp.bbox.y0, x1: sp.bbox.x1, y1: sp.bbox.y1 - 3.5 } }) },
    { name: 'off-page y', expectedReason: 'off_page', mutate: (sp) => ({ ...sp, bbox: { x0: sp.bbox.x0, y0: 800, x1: sp.bbox.x1, y1: 811 } }) },
    { name: 'below printable body', expectedReason: 'below_printable_body', mutate: (sp) => ({ ...sp, bbox: { x0: sp.bbox.x0, y0: 774, x1: sp.bbox.x1, y1: 786 } }) },
    { name: 'invisible 3 Tr', expectedReason: 'invisible_render_mode', mutate: (sp) => ({ ...sp, renderMode: 3 }) },
    { name: 'transparent ca=0', expectedReason: 'transparent', mutate: (sp) => ({ ...sp, opacity: 0 }) },
    { name: 'microscopic font', expectedReason: 'microscopic', mutate: (sp) => ({ ...sp, fontSizePt: 2.0 }) },
    {
      name: 'white-on-white (vector-only evidence without raster)',
      expectedReason: 'white_on_white',
      capabilities: { clipAware: true, visibilityAware: true, rasterVisibilityVerified: false, clipGeometryVerified: true },
      mutate: (sp) => {
        const next: PdfEvidenceSpan = { ...sp, colorLuminance: 0.99, hasDarkBackground: false };
        delete next.rasterVisible;
        return next;
      },
    },
    { name: 'occluded in raster', expectedReason: 'hidden_in_raster', mutate: (sp) => ({ ...sp, colorLuminance: 0, rasterVisible: false }) },
  ];

  for (const vc of visibilityCases) {
    const mutated = layoutPlanAsEvidence(ctx.plan, {
      ...(vc.capabilities ? { capabilities: vc.capabilities } : {}),
      mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, span }) =>
        blockKind === 'table' && tableIndex === 3 && rowIndex === 2 && cellIndex === 4 ? vc.mutate(span) : span,
    });
    assert.throws(
      () =>
        verifyRenderedContractCompleteness({
          filledDocxBytes: ctx.filled.docxBytes,
          pin: ctx.pin,
          report: ctx.report,
          renderedPdfBytes: mutated.pdfBytes,
          evidence: mutated.evidence,
          codecs,
          binding: ctx.binding,
          bindingDigest: ctx.bindingDigest,
        }),
      (err: unknown) =>
        err instanceof RenderedContractCompletenessError
        && err.code === 'rendered_agreement_pdf_incomplete'
        && err.reason === vc.expectedReason,
      `Expected ${vc.name} to fail with ${vc.expectedReason}`,
    );
  }

  // Dropped trailing line of multi-line scope.
  const droppedLine = layoutPlanAsEvidence(ctx.plan, {
    mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, lineNumber, span }) =>
      blockKind === 'table' && tableIndex === 3 && rowIndex === 1 && cellIndex === 1 && lineNumber === 3 ? null : span,
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: droppedLine.pdfBytes,
        evidence: droppedLine.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.reason === 'content_omitted'
      && err.details.lineNumber === 3,
  );

  // Collapsed hard <w:br/> onto the same visual line.
  let line1Y = 0;
  let line1EndX = 0;
  const collapsedBreak = layoutPlanAsEvidence(ctx.plan, {
    mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, lineNumber, span }) => {
      if (blockKind === 'table' && tableIndex === 3 && rowIndex === 1 && cellIndex === 1) {
        if (lineNumber === 1) { line1Y = span.bbox.y0; line1EndX = span.bbox.x1; }
        if (lineNumber === 2) return { ...span, bbox: { x0: line1EndX + 3, y0: line1Y, x1: line1EndX + 42, y1: line1Y + 11 } };
      }
      return span;
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: collapsedBreak.pdfBytes,
        evidence: collapsedBreak.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.reason === 'hard_line_break_collapsed'
      && err.details.lineNumber === 2,
  );

  // Unreplaced template token remaining visible in rendered PDF.
  const leakedToken = layoutPlanAsEvidence(ctx.plan, {
    extraSpansByPage: {
      0: [fullSpan({ text: '[[K08]]', bbox: { x0: 420, y0: 680, x1: 465, y1: 691 }, fontSizePt: 10 })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: leakedToken.pdfBytes,
        evidence: leakedToken.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.reason === 'unreplaced_template_token'
      && err.details.token === '[[K08]]',
  );
});

test('H1: enforces one-to-one visible body reconciliation and refuses extra clauses, extra/duplicated rows, and guessed headers', () => {
  const ctx = buildSyntheticContractContext();

  // H1.1: Extra injected clause sentence cleanly laid out between paragraphs P3 and P4 fails with unexpected_visible_content.
  const planWithExtraClause: DocxVerificationPlan = {
    ...ctx.plan,
    blocks: ctx.plan.blocks.flatMap((b) =>
      b.kind === 'paragraph' && b.paragraphIndex === 3
        ? [
            b,
            {
              kind: 'paragraph' as const,
              paragraphIndex: 999,
              lines: [{ text: 'Owner shall instead pay $5,000.00.', normalized: 'Owner shall instead pay $5,000.00.', lineNumber: 1, totalLines: 1, hardBreakBefore: false }],
              fields: [],
            },
          ]
        : [b],
    ),
  };
  const extraClause = layoutPlanAsEvidence(planWithExtraClause);
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: extraClause.pdfBytes,
        evidence: extraClause.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unexpected_visible_content'
      && String(err.details.unexpectedSnippet).includes('$5,000.00'),
  );

  // H1.2: Extra table row cleanly laid out between T2 row 1 and row 2 (Extra Scope | $9,999.00) fails with unexpected_visible_content.
  const planWithExtraRow: DocxVerificationPlan = {
    ...ctx.plan,
    blocks: ctx.plan.blocks.map((b) => {
      if (b.kind !== 'table' || b.tableIndex !== 2) return b;
      const injectedRow = {
        rowIndex: 99,
        isHeaderRow: false,
        cantSplit: false,
        cells: [
          { cellIndex: 0, gridColStart: 0, gridColEnd: 1, gridSpan: 1, vMerge: null, lines: [{ text: 'Extra Scope', normalized: 'Extra Scope', lineNumber: 1, totalLines: 1, hardBreakBefore: false }], fields: [] },
          { cellIndex: 1, gridColStart: 1, gridColEnd: 2, gridSpan: 1, vMerge: null, lines: [{ text: '$9,999.00', normalized: '$9,999.00', lineNumber: 1, totalLines: 1, hardBreakBefore: false }], fields: [] },
        ],
      };
      return { ...b, rows: [b.rows[0]!, b.rows[1]!, injectedRow, ...b.rows.slice(2)] };
    }),
  };
  const extraTableRow = layoutPlanAsEvidence(planWithExtraRow);
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: extraTableRow.pdfBytes,
        evidence: extraTableRow.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unexpected_visible_content',
  );

  // H1.3: Duplicated table row (T3 row 1 rendered twice in sequence) fails with unexpected_visible_content.
  const planWithDupRow: DocxVerificationPlan = {
    ...ctx.plan,
    blocks: ctx.plan.blocks.map((b) =>
      b.kind === 'table' && b.tableIndex === 3
        ? { ...b, rows: [b.rows[0]!, b.rows[1]!, b.rows[1]!, ...b.rows.slice(2)] }
        : b,
    ),
  };
  const duplicatedRow = layoutPlanAsEvidence(planWithDupRow);
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: duplicatedRow.pdfBytes,
        evidence: duplicatedRow.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unexpected_visible_content',
  );

  // H1.4: Body amount in top margin cannot be ignored by substring header match or spoofed artifactRole.
  const topZoneBodyAmount = layoutPlanAsEvidence(ctx.plan, {
    extraSpansByPage: {
      0: [fullSpan({ text: '$4,600.00', bbox: { x0: 454, y0: 54, x1: 500, y1: 65 }, artifactRole: 'header' })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: topZoneBodyAmount.pdfBytes,
        evidence: topZoneBodyAmount.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unexpected_visible_content',
  );

  // H1.5: Extra text appended to a real running header line cannot be ignored by includes() matching.
  const injectedHeaderAmount = layoutPlanAsEvidence(ctx.plan, {
    addRunningHeaderDecoy: false,
    extraSpansByPage: {
      0: [fullSpan({ text: 'SYNTHETIC CONTRACT HEADER — REF $4,600.00 EXTRA $9,999.00', bbox: { x0: 54, y0: 36, x1: 350, y1: 48 }, fontSizePt: 9.5 })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: injectedHeaderAmount.pdfBytes,
        evidence: injectedHeaderAmount.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unexpected_visible_content',
  );

  // H1.6: Repeated text in top margin on 2+ pages when DOCX has NO header part is NOT guessed as a header.
  const baseNoHdr = syntheticOriginalContractTemplate();
  const basePlanCtx = (() => {
    const parts = readDocxZip(baseNoHdr.docxBytes);
    const utf8 = new TextDecoder('utf-8');
    const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> of </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:ftr>`;
    const templateBytes = createDocxZip(parts.map((p) => ({ name: p.name, content: p.name === 'word/footer1.xml' ? footerXml : extractZipPart(p, codecs) })), codecs);
    const pin: OriginalContractTemplatePin = { ...baseNoHdr.pin, templateSha256: sha256(templateBytes), templateByteLength: templateBytes.byteLength };
    const filled = fillOriginalContractDocx(templateBytes, pin, ctx.report, codecs);
    const binding: OriginalTemplateBindingIdentity = {
      ...ctx.binding,
      templateSha256: pin.templateSha256,
      pinDigest: originalTemplatePinDigest(pin),
      filledDocxSha256: filled.sha256,
    };
    return { pin, filled, binding, bindingDigest: originalTemplateBindingDigest(binding), plan: extractDocxVerificationPlan(filled.docxBytes, pin, ctx.report, codecs) };
  })();
  const guessedHeader = layoutPlanAsEvidence(basePlanCtx.plan, {
    addRunningHeaderDecoy: false,
    extraSpansByPage: {
      0: [fullSpan({ text: 'Bonus Charge $9,999.00', bbox: { x0: 54, y0: 36, x1: 180, y1: 48 } })],
      1: [fullSpan({ text: 'Bonus Charge $9,999.00', bbox: { x0: 54, y0: 36, x1: 180, y1: 48 } })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: basePlanCtx.filled.docxBytes,
        pin: basePlanCtx.pin,
        report: ctx.report,
        renderedPdfBytes: guessedHeader.pdfBytes,
        evidence: guessedHeader.evidence,
        codecs,
        binding: basePlanCtx.binding,
        bindingDigest: basePlanCtx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unexpected_visible_content',
  );

  // H1.7: Stray duplicated table header row on a page where T0 did NOT continue is refused (not consumed as continuation header).
  const strayContHeader = layoutPlanAsEvidence(ctx.plan, {
    extraSpansByPage: {
      1: [
        fullSpan({ text: 'Item', bbox: { x0: 54, y0: 72, x1: 90, y1: 83 } }),
        fullSpan({ text: 'Entry', bbox: { x0: 306, y0: 72, x1: 345, y1: 83 } }),
      ],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: strayContHeader.pdfBytes,
        evidence: strayContHeader.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unexpected_visible_content',
  );
});

test('H1 residual (R1): fails closed on visible core-rejected extra content while exempting only exact referenced footers and known-invisible or adapter-diagnostic spans', () => {
  const ctx = buildSyntheticContractContext();

  const assertFailsUnexpected = (
    label: string,
    run: ReturnType<typeof layoutPlanAsEvidence>,
    expectedSnippetPart?: string,
    overrideCtx?: {
      filledDocxBytes: Uint8Array;
      pin: OriginalContractTemplatePin;
      binding: OriginalTemplateBindingIdentity;
      bindingDigest: string;
    },
  ) => {
    assert.throws(
      () =>
        verifyRenderedContractCompleteness({
          filledDocxBytes: overrideCtx?.filledDocxBytes ?? ctx.filled.docxBytes,
          pin: overrideCtx?.pin ?? ctx.pin,
          report: ctx.report,
          renderedPdfBytes: run.pdfBytes,
          evidence: run.evidence,
          codecs,
          binding: overrideCtx?.binding ?? ctx.binding,
          bindingDigest: overrideCtx?.bindingDigest ?? ctx.bindingDigest,
        }),
      (err: unknown) =>
        err instanceof RenderedContractCompletenessError
        && err.code === 'rendered_agreement_pdf_incomplete'
        && err.reason === 'unexpected_visible_content'
        && (!expectedSnippetPart || String(err.details.unexpectedSnippet).includes(expectedSnippetPart)),
      `Expected ${label} to fail closed with unexpected_visible_content`,
    );
  };

  // R1.1: Tiny readable extra text (microscopic: 3.8 pt < 4.0 pt) must not vanish.
  assertFailsUnexpected(
    'microscopic readable extra text',
    layoutPlanAsEvidence(ctx.plan, {
      extraSpansByPage: {
        0: [fullSpan({ text: 'Owner shall instead pay $5,000.00.', bbox: { x0: 54, y0: 650, x1: 165, y1: 654.5 }, fontSizePt: 3.8 })],
      },
    }),
    '$5,000.00',
  );

  // R1.2: Extra readable text near the page bottom (below_printable_body: y1 > 774) must not vanish.
  assertFailsUnexpected(
    'below_printable_body extra text',
    layoutPlanAsEvidence(ctx.plan, {
      extraSpansByPage: {
        0: [fullSpan({ text: 'Owner shall instead pay $5,000.00.', bbox: { x0: 54, y0: 779, x1: 205, y1: 788 }, fontSizePt: 7.0 })],
      },
    }),
    '$5,000.00',
  );

  // R1.3: Extra partially clipped text (clipped: true or clipBox trimming >= 1.5 pt, rasterVisible: true) must not vanish.
  assertFailsUnexpected(
    'partially clipped extra text (clipped flag)',
    layoutPlanAsEvidence(ctx.plan, {
      extraSpansByPage: {
        0: [fullSpan({
          text: 'Owner shall instead pay $5,000.00.',
          bbox: { x0: 54, y0: 650, x1: 230, y1: 661 },
          clipped: true,
          clipBox: { x0: 54, y0: 650, x1: 230, y1: 659 },
        })],
      },
    }),
    '$5,000.00',
  );
  assertFailsUnexpected(
    'partially clipped extra text (clipBox protrusion)',
    layoutPlanAsEvidence(ctx.plan, {
      extraSpansByPage: {
        0: [fullSpan({
          text: 'Owner shall instead pay $5,000.00.',
          bbox: { x0: 54, y0: 650, x1: 230, y1: 661 },
          clipped: false,
          clipBox: { x0: 54, y0: 650, x1: 230, y1: 658.5 },
        })],
      },
    }),
    '$5,000.00',
  );

  // R1.4: Extra partly off-page text (crosses right or bottom page edge, still partly on page) must not vanish.
  assertFailsUnexpected(
    'partly off-page right-edge extra text',
    layoutPlanAsEvidence(ctx.plan, {
      extraSpansByPage: {
        0: [fullSpan({ text: 'Owner shall instead pay $5,000.00.', bbox: { x0: 480, y0: 650, x1: 625, y1: 661 } })],
      },
    }),
    'Owner',
  );
  assertFailsUnexpected(
    'partly off-page bottom-edge extra text',
    layoutPlanAsEvidence(ctx.plan, {
      extraSpansByPage: {
        0: [fullSpan({ text: 'Owner shall instead pay $5,000.00.', bbox: { x0: 54, y0: 785, x1: 230, y1: 796 } })],
      },
    }),
    '$5,000.00',
  );

  // R1.5: Arbitrary footer-like additions below printable bottom must fail closed:
  // (a) modified footer text, (b) duplicate exact footer text on a page that already has its footer,
  // (c) footer-like text when DOCX has no referenced footer part.
  assertFailsUnexpected(
    'modified footer-like text below printable bottom',
    layoutPlanAsEvidence(ctx.plan, {
      addFooterPageNumbers: false,
      extraSpansByPage: {
        0: [fullSpan({ text: 'Page 1 of 2 — Fee $500.00', bbox: { x0: 210, y0: 778, x1: 350, y1: 787 }, fontSizePt: 8.5 })],
      },
    }),
    '$500.00',
  );
  assertFailsUnexpected(
    'duplicate exact footer text below printable bottom',
    layoutPlanAsEvidence(ctx.plan, {
      extraSpansByPage: {
        0: [fullSpan({ text: 'Page 1 of 2', bbox: { x0: 270, y0: 778, x1: 330, y1: 787 }, fontSizePt: 8.5 })],
      },
    }),
    'Page 1 of 2',
  );

  const noFooterCtx = (() => {
    const baseParts = readDocxZip(ctx.filled.docxBytes);
    const utf8 = new TextDecoder('utf-8');
    const docXml = utf8.decode(extractZipPart(baseParts.find((p) => p.name === 'word/document.xml')!, codecs))
      .replace(/<w:footerReference[^>]*\/>/g, '');
    const entries = baseParts
      .filter((p) => p.name !== 'word/footer1.xml')
      .map((p) => ({ name: p.name, content: p.name === 'word/document.xml' ? docXml : extractZipPart(p, codecs) }));
    const templateBytes = createDocxZip(entries, codecs);
    const pin: OriginalContractTemplatePin = { ...ctx.pin, templateSha256: sha256(templateBytes), templateByteLength: templateBytes.byteLength };
    const binding: OriginalTemplateBindingIdentity = {
      ...ctx.binding,
      templateSha256: pin.templateSha256,
      pinDigest: originalTemplatePinDigest(pin),
      filledDocxSha256: sha256(templateBytes),
    };
    return {
      filledDocxBytes: templateBytes,
      pin,
      binding,
      bindingDigest: originalTemplateBindingDigest(binding),
      plan: extractDocxVerificationPlan(templateBytes, pin, ctx.report, codecs),
    };
  })();
  assertFailsUnexpected(
    'footer-like text below printable bottom when DOCX has no footer part',
    layoutPlanAsEvidence(noFooterCtx.plan, {
      addFooterPageNumbers: false,
      extraSpansByPage: {
        0: [fullSpan({ text: 'Page 1 of 2', bbox: { x0: 270, y0: 778, x1: 330, y1: 787 }, fontSizePt: 8.5 })],
      },
    }),
    'Page 1 of 2',
    noFooterCtx,
  );

  // R1.6: Positive control — genuine exact referenced footer sitting below printableBottomPt (without artifactRole) passes.
  const lowFooterBaseline = layoutPlanAsEvidence(ctx.plan, { addFooterPageNumbers: false });
  const totalPages = lowFooterBaseline.evidence.pages.length;
  const lowFooterSpans: Record<number, PdfEvidenceSpan[]> = {};
  for (let p = 0; p < totalPages; p += 1) {
    lowFooterSpans[p] = [
      fullSpan({
        text: `Page ${p + 1} of ${totalPages}`,
        bbox: { x0: 270, y0: 778, x1: 330, y1: 787 },
        fontSizePt: 8.5,
      }),
    ];
  }
  const lowFooterRun = layoutPlanAsEvidence(ctx.plan, {
    addFooterPageNumbers: false,
    extraSpansByPage: lowFooterSpans,
  });
  const lowFooterReceipt = verifyRenderedContractCompleteness({
    filledDocxBytes: ctx.filled.docxBytes,
    pin: ctx.pin,
    report: ctx.report,
    renderedPdfBytes: lowFooterRun.pdfBytes,
    evidence: lowFooterRun.evidence,
    codecs,
    binding: ctx.binding,
    bindingDigest: ctx.bindingDigest,
  });
  assert.equal(lowFooterReceipt.headerFooterLinesIsolated, totalPages * 2);

  // R1.7: Known-invisible core-rejected extra spans and adapter-supplied rejectedSpans diagnostics stay excluded.
  const invisibleAndAdapterNoise = layoutPlanAsEvidence(ctx.plan, {
    extraSpansByPage: {
      0: [
        fullSpan({ text: 'Invisible Tr3 note', bbox: { x0: 54, y0: 640, x1: 180, y1: 651 }, renderMode: 3, rasterVisible: false }),
        fullSpan({ text: 'Transparent note', bbox: { x0: 54, y0: 655, x1: 180, y1: 666 }, opacity: 0, rasterVisible: false }),
        fullSpan({ text: 'Raster occluded note', bbox: { x0: 54, y0: 670, x1: 180, y1: 681 }, rasterVisible: false }),
        fullSpan({ text: 'Fully clipped invisible', bbox: { x0: 54, y0: 685, x1: 180, y1: 696 }, clipped: true, rasterVisible: false }),
        fullSpan({ text: 'Microscopic invisible', bbox: { x0: 54, y0: 700, x1: 120, y1: 703 }, fontSizePt: 2.5, rasterVisible: false }),
      ],
    },
    extraRejectedByPage: {
      0: [
        { text: 'fi ligature adapter diff', bbox: { x0: 54, y0: 200, x1: 140, y1: 211 }, reason: 'clipped' },
        { text: 'off-page adapter diff', bbox: { x0: 54, y0: 810, x1: 140, y1: 821 }, reason: 'off_page' },
      ],
    },
  });
  const cleanInvisibleReceipt = verifyRenderedContractCompleteness({
    filledDocxBytes: ctx.filled.docxBytes,
    pin: ctx.pin,
    report: ctx.report,
    renderedPdfBytes: invisibleAndAdapterNoise.pdfBytes,
    evidence: invisibleAndAdapterNoise.evidence,
    codecs,
    binding: ctx.binding,
    bindingDigest: ctx.bindingDigest,
  });
  assert.equal(cleanInvisibleReceipt.tablesVerified, 5);

  // Non-raster vector-only evidence: white-on-white and wholly off-page extra spans stay excluded.
  const vectorOnlyInvisible = layoutPlanAsEvidence(ctx.plan, {
    capabilities: { clipAware: true, visibilityAware: true, rasterVisibilityVerified: false, clipGeometryVerified: true },
    mutateSpan: ({ span }) => {
      const next: PdfEvidenceSpan = { ...span };
      delete next.rasterVisible;
      return next;
    },
    extraSpansByPage: {
      0: [
        (() => {
          const sp = fullSpan({ text: 'White on white micro', bbox: { x0: 54, y0: 650, x1: 140, y1: 654 }, fontSizePt: 3.5, colorLuminance: 0.99, hasDarkBackground: false });
          delete sp.rasterVisible;
          return sp;
        })(),
        (() => {
          const sp = fullSpan({ text: 'Wholly off-page text', bbox: { x0: 54, y0: 810, x1: 180, y1: 821 } });
          delete sp.rasterVisible;
          return sp;
        })(),
      ],
    },
  });
  const vectorInvisibleReceipt = verifyRenderedContractCompleteness({
    filledDocxBytes: ctx.filled.docxBytes,
    pin: ctx.pin,
    report: ctx.report,
    renderedPdfBytes: vectorOnlyInvisible.pdfBytes,
    evidence: vectorOnlyInvisible.evidence,
    codecs,
    binding: ctx.binding,
    bindingDigest: ctx.bindingDigest,
  });
  assert.equal(vectorInvisibleReceipt.tablesVerified, 5);
});

test('H2: refuses unsupported OOXML containers, text boxes, footnotes, symbols, and tracked changes with unsupported_template_structure', () => {
  const ctx = buildSyntheticContractContext();
  const baseParts = readDocxZip(ctx.filled.docxBytes);
  const utf8 = new TextDecoder('utf-8');
  const origDocXml = utf8.decode(extractZipPart(baseParts.find((p) => p.name === 'word/document.xml')!, codecs));

  const buildMutatedDocx = (mutateDocXml: (xml: string) => string, extraParts: { name: string; content: string }[] = []) => {
    const mutatedXml = mutateDocXml(origDocXml);
    assert.notEqual(mutatedXml, origDocXml, 'DOCX XML mutation did not match expected anchor');
    const entries: { name: string; content: string | Uint8Array }[] = baseParts.map((p) => ({
      name: p.name,
      content: p.name === 'word/document.xml' ? mutatedXml : extractZipPart(p, codecs),
    }));
    for (const ep of extraParts) entries.push(ep);
    return createDocxZip(entries, codecs);
  };

  const p5Re = /<w:p>(?:(?!<\/w:p>)[^])*?General sample clause P5 for synthetic fixture testing\.(?:(?!<\/w:p>)[^])*?<\/w:p>/;
  const t2Row1Re = /<w:tr>(?:(?!<\/w:tr>)[^])*?Site &amp; Shell(?:(?!<\/w:tr>)[^])*?<\/w:tr>/;

  const h2Cases: { name: string; build: () => Uint8Array }[] = [
    { name: 'body-level w:sdt wrapper', build: () => buildMutatedDocx((xml) => xml.replace(p5Re, (m) => `<w:sdt><w:sdtContent>${m}</w:sdtContent></w:sdt>`)) },
    { name: 'body-level w:customXml wrapper', build: () => buildMutatedDocx((xml) => xml.replace(p5Re, (m) => `<w:customXml w:element="clause">${m}</w:customXml>`)) },
    { name: 'row-level w:sdt wrapper', build: () => buildMutatedDocx((xml) => xml.replace(t2Row1Re, (m) => `<w:sdt><w:sdtContent>${m}</w:sdtContent></w:sdt>`)) },
    { name: 'cell-level w:sdt wrapper', build: () => buildMutatedDocx((xml) => xml.replace('End of sample contract fixture.', 'End of sample contract fixture.</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:sdt><w:sdtContent><w:p><w:r><w:t>Hidden Cell</w:t></w:r></w:p></w:sdtContent></w:sdt></w:tc></w:tr></w:tbl><w:p><w:r><w:t>')) },
    { name: 'paragraph-level w:sdt wrapper', build: () => buildMutatedDocx((xml) => xml.replace(p5Re, '<w:p><w:sdt><w:sdtContent><w:r><w:t>Inline SDT</w:t></w:r></w:sdtContent></w:sdt></w:p>')) },
    { name: 'mc:AlternateContent text box', build: () => buildMutatedDocx((xml) => xml.replace('General sample clause P5', 'General sample clause P5</w:t></w:r><w:r><mc:AlternateContent><mc:Choice><w:drawing><w:txbxContent><w:p><w:r><w:t>Boxed text</w:t></w:r></w:p></w:txbxContent></w:drawing></mc:Choice></mc:AlternateContent></w:r><w:r><w:t>')) },
    { name: 'w:pict text box', build: () => buildMutatedDocx((xml) => xml.replace('General sample clause P5', 'General sample clause P5</w:t></w:r><w:r><w:pict><w:txbxContent><w:p><w:r><w:t>VML box</w:t></w:r></w:p></w:txbxContent></w:pict></w:r><w:r><w:t>')) },
    { name: 'w:altChunk in body', build: () => buildMutatedDocx((xml) => xml.replace(p5Re, (m) => `${m}<w:altChunk r:id="rIdAlt1"/>`)) },
    { name: 'in-run w:sym checkbox glyph', build: () => buildMutatedDocx((xml) => xml.replace('General sample clause P5', 'General sample clause P5</w:t></w:r><w:r><w:sym w:font="Wingdings" w:char="F0FE"/></w:r><w:r><w:t>')) },
    { name: 'footnoteReference in document.xml', build: () => buildMutatedDocx((xml) => xml.replace('General sample clause P5', 'General sample clause P5</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:t>')) },
    { name: 'real footnote in word/footnotes.xml', build: () => {
      const entries: { name: string; content: string | Uint8Array }[] = baseParts.map((p) => ({ name: p.name, content: extractZipPart(p, codecs) }));
      entries.push({ name: 'word/footnotes.xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:type="separator" w:id="-1"><w:p/></w:footnote><w:footnote w:id="1"><w:p><w:r><w:t>Hidden fee $500.00</w:t></w:r></w:p></w:footnote></w:footnotes>` });
      return createDocxZip(entries, codecs);
    } },
    { name: 'real endnote in word/endnotes.xml', build: () => {
      const entries: { name: string; content: string | Uint8Array }[] = baseParts.map((p) => ({ name: p.name, content: extractZipPart(p, codecs) }));
      entries.push({ name: 'word/endnotes.xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:endnote w:id="1"><w:p><w:r><w:t>Endnote term</w:t></w:r></w:p></w:endnote></w:endnotes>` });
      return createDocxZip(entries, codecs);
    } },
    { name: 'tracked insertion w:ins', build: () => buildMutatedDocx((xml) => xml.replace(p5Re, '<w:p><w:ins w:id="1" w:author="Test"><w:r><w:t>Inserted clause</w:t></w:r></w:ins></w:p>')) },
    { name: 'tracked deletion w:del', build: () => buildMutatedDocx((xml) => xml.replace(p5Re, '<w:p><w:del w:id="2" w:author="Test"><w:r><w:delText>Deleted clause</w:delText></w:r></w:del></w:p>')) },
    { name: 'tracked moveFrom', build: () => buildMutatedDocx((xml) => xml.replace(p5Re, '<w:p><w:moveFrom w:id="3" w:author="Test"><w:r><w:t>Moved clause</w:t></w:r></w:moveFrom></w:p>')) },
    { name: 'tracked moveTo', build: () => buildMutatedDocx((xml) => xml.replace(p5Re, '<w:p><w:moveTo w:id="4" w:author="Test"><w:r><w:t>Moved clause</w:t></w:r></w:moveTo></w:p>')) },
    { name: 'tracked row deletion w:trPr/w:del', build: () => buildMutatedDocx((xml) => xml.replace('<w:trPr><w:cantSplit/></w:trPr>', '<w:trPr><w:cantSplit/><w:del w:id="5" w:author="Test"/></w:trPr>')) },
  ];

  for (const tc of h2Cases) {
    const badDocx = tc.build();
    assert.throws(
      () => extractDocxVerificationPlan(badDocx, ctx.pin, ctx.report, codecs),
      (err: unknown) =>
        err instanceof RenderedContractCompletenessError
        && err.code === 'rendered_agreement_pdf_unverifiable'
        && err.reason === 'unsupported_template_structure',
      `Expected ${tc.name} to fail closed with unsupported_template_structure`,
    );
  }

  // Positive control: standard Word separator-only word/footnotes.xml with no real footnotes is accepted.
  const entriesWithSepOnly: { name: string; content: string | Uint8Array }[] = baseParts.map((p) => ({ name: p.name, content: extractZipPart(p, codecs) }));
  entriesWithSepOnly.push({
    name: 'word/footnotes.xml',
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:type="separator" w:id="-1"><w:p/></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p/></w:footnote></w:footnotes>`,
  });
  const sepOnlyDocx = createDocxZip(entriesWithSepOnly, codecs);
  const sepPlan = extractDocxVerificationPlan(sepOnlyDocx, ctx.pin, ctx.report, codecs);
  assert.ok(sepPlan.blocks.length > 0);
  assert.equal(sepPlan.footerParts.length, 1);
  assert.equal(sepPlan.footerParts[0]!.lines[0]!.hasPageNumberField, true);
});

test('H3: requires server-produced binding and verifies expected DOCX SHA, pinDigest, proofOptions, and recomputed bindingDigest', () => {
  const ctx = buildSyntheticContractContext();
  const good = layoutPlanAsEvidence(ctx.plan);

  // H3.1: Omitted binding (even with forged bindingDigest) fails closed with binding_required.
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: good.evidence,
        codecs,
        binding: undefined as unknown as OriginalTemplateBindingIdentity,
        bindingDigest: 'e'.repeat(64),
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'docx_digest_mismatch' && err.reason === 'binding_required',
  );

  // H3.2: Omitted bindingDigest fails closed with binding_required.
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: good.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: undefined as unknown as string,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'docx_digest_mismatch' && err.reason === 'binding_required',
  );

  // H3.3: Mismatched bindingDigest (e.g. digest of another job's binding) fails closed with binding_digest_mismatch.
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: good.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: 'e'.repeat(64),
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'docx_digest_mismatch' && err.reason === 'binding_digest_mismatch',
  );

  // H3.4: Mismatched binding.pinDigest fails closed with pin_digest_mismatch.
  const wrongPinBinding: OriginalTemplateBindingIdentity = { ...ctx.binding, pinDigest: 'c'.repeat(64) };
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: good.evidence,
        codecs,
        binding: wrongPinBinding,
        bindingDigest: originalTemplateBindingDigest(wrongPinBinding),
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'docx_digest_mismatch' && err.reason === 'pin_digest_mismatch',
  );

  // H3.5: Mismatched binding.proofOptions vs report.proofOptions fails closed with proof_options_mismatch.
  const wrongProofBinding: OriginalTemplateBindingIdentity = {
    ...ctx.binding,
    proofOptions: { ...ctx.binding.proofOptions, unusedRowMode: 'keep_blank' },
  };
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: good.evidence,
        codecs,
        binding: wrongProofBinding,
        bindingDigest: originalTemplateBindingDigest(wrongProofBinding),
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'docx_digest_mismatch' && err.reason === 'proof_options_mismatch',
  );

  // H3.6: Substitute filled DOCX bytes (even matching the PDF) fails closed against binding.filledDocxSha256.
  const altCtx = buildSyntheticContractContext({ 'payment.deposit': '500.00' });
  const altGood = layoutPlanAsEvidence(altCtx.plan);
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: altCtx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: altGood.pdfBytes,
        evidence: altGood.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'docx_digest_mismatch' && err.reason === 'docx_digest_mismatch',
  );
});

test('H4: enforces server-owned adapter provenance, typed per-span fields matching capabilities, bounds, and canonical digests', () => {
  const ctx = buildSyntheticContractContext();
  const good = layoutPlanAsEvidence(ctx.plan);

  // H4.1: Plain JSON / caller-declared evidence without server-owned adapter seal is refused.
  const plainJsonEvidence = JSON.parse(JSON.stringify(good.evidence)) as ServerOwnedPdfTextEvidence;
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: plainJsonEvidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'unsupported_extraction_evidence' && err.reason === 'untrusted_extractor',
  );

  // H4.2: Post-extraction in-place tampering of sealed evidence is refused.
  const tampered = layoutPlanAsEvidence(ctx.plan);
  (tampered.evidence.pages[0]!.spans[0] as { fontSizePt: number }).fontSizePt = 11.25;
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: tampered.pdfBytes,
        evidence: tampered.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'unsupported_extraction_evidence' && err.reason === 'untrusted_extractor',
  );

  // H4.3: Extractor allowlist refuses non-allowlisted adapter name or version.
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: good.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
        options: { allowedExtractors: [{ name: 'other-trusted-adapter', versionPrefix: '2.' }] },
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'unsupported_extraction_evidence' && err.reason === 'untrusted_extractor',
  );

  // H4.4: Bare spans claiming clipAware + visibilityAware + rasterVisibilityVerified + clipGeometryVerified fail closed.
  const barePages: PdfEvidencePage[] = good.evidence.pages.map((p) => ({
    ...p,
    spans: p.spans.map((sp) => ({ text: sp.text, bbox: sp.bbox, fontSizePt: sp.fontSizePt }) as unknown as PdfEvidenceSpan),
  }));
  const bareEvidence = syntheticTrustedAdapter.extract(good.pdfBytes, { pages: barePages });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: bareEvidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
        options: { requireRasterVisibility: true },
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'unsupported_extraction_evidence' && err.reason === 'malformed_evidence_span',
  );

  // H4.5: Each required per-span field missing individually fails closed (no optimistic defaults).
  const missingFieldCases: { field: string; mutate: (sp: PdfEvidenceSpan) => PdfEvidenceSpan }[] = [
    { field: 'renderMode', mutate: (sp) => { const c = { ...sp } as Record<string, unknown>; delete c.renderMode; return c as unknown as PdfEvidenceSpan; } },
    { field: 'opacity', mutate: (sp) => { const c = { ...sp } as Record<string, unknown>; delete c.opacity; return c as unknown as PdfEvidenceSpan; } },
    { field: 'colorLuminance', mutate: (sp) => { const c = { ...sp } as Record<string, unknown>; delete c.colorLuminance; return c as unknown as PdfEvidenceSpan; } },
    { field: 'clipped', mutate: (sp) => { const c = { ...sp } as Record<string, unknown>; delete c.clipped; return c as unknown as PdfEvidenceSpan; } },
    { field: 'rasterVisible', mutate: (sp) => { const c = { ...sp } as Record<string, unknown>; delete c.rasterVisible; return c as unknown as PdfEvidenceSpan; } },
  ];
  for (const mf of missingFieldCases) {
    const mutated = layoutPlanAsEvidence(ctx.plan, {
      mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, span }) =>
        blockKind === 'table' && tableIndex === 3 && rowIndex === 1 && cellIndex === 4 ? mf.mutate(span) : span,
    });
    assert.throws(
      () =>
        verifyRenderedContractCompleteness({
          filledDocxBytes: ctx.filled.docxBytes,
          pin: ctx.pin,
          report: ctx.report,
          renderedPdfBytes: mutated.pdfBytes,
          evidence: mutated.evidence,
          codecs,
          binding: ctx.binding,
          bindingDigest: ctx.bindingDigest,
        }),
      (err: unknown) =>
        err instanceof RenderedContractCompletenessError
        && err.code === 'unsupported_extraction_evidence'
        && err.reason === 'malformed_evidence_span'
        && err.details.missingOrInvalidField === mf.field,
      `Expected missing ${mf.field} to fail closed with malformed_evidence_span`,
    );
  }

  // H4.6: Input size bounds fail closed with evidence_bounds_exceeded.
  const oversizeText = layoutPlanAsEvidence(ctx.plan, {
    extraSpansByPage: {
      0: [fullSpan({ text: 'A'.repeat(maxEvidenceSpanTextLength + 1), bbox: { x0: 54, y0: 680, x1: 200, y1: 691 } })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: oversizeText.pdfBytes,
        evidence: oversizeText.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'unsupported_extraction_evidence' && err.reason === 'evidence_bounds_exceeded',
  );

  const oversizeWords = layoutPlanAsEvidence(ctx.plan, {
    extraSpansByPage: {
      0: [fullSpan({
        text: 'x',
        bbox: { x0: 54, y0: 680, x1: 200, y1: 691 },
        words: Array.from({ length: maxEvidenceWordsPerSpan + 1 }, () => ({ text: 'w', bbox: { x0: 54, y0: 680, x1: 60, y1: 691 } })),
      })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: oversizeWords.pdfBytes,
        evidence: oversizeWords.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'unsupported_extraction_evidence' && err.reason === 'evidence_bounds_exceeded',
  );
});

test('fails closed on unsupported extraction evidence, unmapped glyphs, raster-only PDFs, and exact DOCX/PDF/binding mismatches', () => {
  const ctx = buildSyntheticContractContext();
  const good = layoutPlanAsEvidence(ctx.plan);

  // Clip-unaware extractor (e.g. naive pypdf stream dump).
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: syntheticTrustedAdapter.extract(good.pdfBytes, {
          pages: good.evidence.pages,
          capabilities: { ...good.evidence.capabilities, clipAware: false },
        }),
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'unsupported_extraction_evidence' && err.reason === 'clip_unaware_extractor',
  );

  // Visibility-unaware extractor.
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: syntheticTrustedAdapter.extract(good.pdfBytes, {
          pages: good.evidence.pages,
          capabilities: { ...good.evidence.capabilities, visibilityAware: false },
        }),
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'unsupported_extraction_evidence' && err.reason === 'visibility_unaware_extractor',
  );

  // Missing independent raster visibility when required.
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: syntheticTrustedAdapter.extract(good.pdfBytes, {
          pages: good.evidence.pages,
          capabilities: { clipAware: true, visibilityAware: true },
        }),
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
        options: { requireRasterVisibility: true },
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'unsupported_extraction_evidence' && err.reason === 'raster_verification_required',
  );

  // Unmapped font glyphs (missing /ToUnicode CMap).
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: syntheticTrustedAdapter.extract(good.pdfBytes, {
          pages: good.evidence.pages.map((p, i) => (i === 0 ? { ...p, unmappedGlyphCount: 12 } : p)),
        }),
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'rendered_agreement_pdf_unverifiable' && err.reason === 'unmapped_font_glyphs',
  );

  // Rasterized / image-only PDF (zero extractable text).
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: syntheticTrustedAdapter.extract(good.pdfBytes, {
          pages: good.evidence.pages.map((p) => ({ ...p, spans: [] })),
        }),
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'rendered_agreement_pdf_unverifiable' && err.reason === 'no_extractable_text',
  );

  // Evidence SHA-256 mismatch against renderedPdfBytes.
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: syntheticTrustedAdapter.extract(good.pdfBytes, {
          pages: good.evidence.pages,
          renderedPdfSha256: '0'.repeat(64),
        }),
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'pdf_digest_mismatch',
  );

  // Filled DOCX SHA-256 mismatch against expected digest / binding.
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: good.pdfBytes,
        evidence: good.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
        expectedFilledDocxSha256: 'f'.repeat(64),
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'docx_digest_mismatch',
  );

  // Non-US-Letter PDF (A4 595 x 842) refused.
  const a4Pdf = buildBlankLetterPdf(good.evidence.pages.length, [0, 0, 595, 842]);
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: a4Pdf,
        evidence: syntheticTrustedAdapter.extract(a4Pdf, { pages: good.evidence.pages }),
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) => err instanceof RenderedContractCompletenessError && err.code === 'rendered_agreement_pdf_invalid' && err.reason === 'non_letter_page',
  );
});

function snapshotDirHashes(directory: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(directory)) return out;
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(out, snapshotDirHashes(full, rel));
    else out[rel] = sha256(new Uint8Array(readFileSync(full)));
  }
  return out;
}

test('direct server contract.keep_paper continues to refuse externally supplied PDFs with zero writes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'projects-completeness-keep-refusal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const formPin = pinSyntheticNoticeForm(t);
  const store = createJobStore(dir);
  const actor = { kind: 'agent', label: 'Completeness keep refusal check' } as const;
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => '2026-12-08T01:00:00.000Z', () => '2026-12-08');
  const ok = <T>(ans: OperationAnswer): T => {
    if (!ans.ok) throw new Error(`${ans.operation} failed: ${ans.error.code} ${ans.error.message}`);
    return ans.result as T;
  };

  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'req-biz', business: syntheticContractBusiness }));
  const { terms, defectNotice } = syntheticContractWording;
  ok(call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'req-wording',
    pack: {
      schema: 'wording-pack/v1',
      source: 'synthetic-test',
      sample: false,
      papers: {
        'contract.terms': { body: terms.body },
        'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
      },
    },
  }));
  ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));

  const tpl = syntheticOriginalContractTemplate();
  const templateId = tpl.pin.templateId ?? 'sample-remodel-contract-v1';
  ok(call('documents.load_contract_template', { templateId, pin: tpl.pin, docxBase64: tpl.docxBase64 }));

  const jobId = 'SYN-KEEP-REFUSAL';
  ok(call('job.create', { jobId, customerName: 'Jordan & Casey Sample', siteLabel: '100 Example Lane, Sampletown' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'req-start' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'req-tax', taxRateBps: 850 })).revision;
  const estimate = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [idx, row] of estimate.rows.filter((r) => r.kind === 'line').entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `req-q-${idx}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  const accepted = ok<{ revision: number }>(call('estimate.accept', { jobId, estimateRevision: rev, requestId: 'req-accept' }));
  const lock = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId }));

  const templateInputs = {
    ...syntheticExplicitInputs(),
    'client.name': 'Jordan & Casey Sample',
    'contractor.legalName': syntheticContractBusiness.name,
    'site.location': '100 Example Lane, Sampletown',
    'allowances.row1.item': 'None',
    'allowances.row1.scope': 'N/A',
    'allowances.row1.markup': 'N/A',
  };

  const preview = ok<{
    readiness: { customerReady: boolean };
    originalTemplate: { bindingDigest: string; keepEligible: boolean; pdfVerification: string };
  }>(call('paper.contract', {
    jobId,
    preview: true,
    templateId,
    templateInputs,
    cancellationNoticeApplies: false,
  }));
  assert.equal(preview.readiness.customerReady, false);
  assert.equal(preview.originalTemplate.keepEligible, false);

  const diskBefore = snapshotDirHashes(dir);
  const manualPdfBase64 = Buffer.from(syntheticRenderedAgreementPdf()).toString('base64');
  const keepAnswer = call('contract.keep_paper', {
    requestId: 'req-keep-manual',
    jobId,
    baseRevision: accepted.revision,
    estimateRevision: rev,
    packetDigest: lock.packet.digest,
    templateId,
    templateInputs,
    cancellationNoticeApplies: false,
    renderedAgreementPdfBase64: manualPdfBase64,
    renderedAgreementBindingDigest: preview.originalTemplate.bindingDigest,
  });

  assert.equal(keepAnswer.ok, false);
  if (!keepAnswer.ok) {
    assert.equal(httpStatus(keepAnswer), 422);
    assert.equal(keepAnswer.error.code, 'rendered_agreement_pdf_unverified');
    assert.equal(keepAnswer.error.details?.reason, 'untrusted_manual_pdf');
  }
  assert.deepEqual(snapshotDirHashes(dir), diskBefore);
});

/** Build a wholly invented synthetic contract context allowing custom XML/pin/proof/allowance overrides. */
function buildCustomSyntheticContractContext(opts: {
  transformDocXml?: (docXml: string) => string;
  transformHeaderXml?: (headerXml: string) => string;
  transformPin?: (pin: OriginalContractTemplatePin) => OriginalContractTemplatePin;
  allowanceCount?: 0 | 1 | 3;
  proofOptions?: {
    unusedRowMode?: 'remove' | 'keep_blank';
    zeroAllowanceMode?: 'none_row' | 'remove';
    signingBlankMode?: 'ruled_blank' | 'keep_token';
  };
  explicitOverrides?: Record<string, string>;
}) {
  const base = syntheticOriginalContractTemplate();
  const parts = readDocxZip(base.docxBytes);
  const utf8 = new TextDecoder('utf-8');
  let docXml = utf8.decode(extractZipPart(parts.find((p) => p.name === 'word/document.xml')!, codecs));
  let ctXml = utf8.decode(extractZipPart(parts.find((p) => p.name === '[Content_Types].xml')!, codecs));
  let relsXml = utf8.decode(extractZipPart(parts.find((p) => p.name === 'word/_rels/document.xml.rels')!, codecs));

  docXml = docXml.replace(
    '<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter1"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>',
    '<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader1"/><w:footerReference w:type="default" r:id="rIdFooter1"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1080" w:bottom="1440" w:left="1080" w:header="720" w:footer="720"/></w:sectPr>',
  );
  if (opts.transformDocXml) docXml = opts.transformDocXml(docXml);
  ctXml = ctXml.replace(
    '</Types>',
    '  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>\n</Types>',
  );
  relsXml = relsXml.replace(
    '</Relationships>',
    '  <Relationship Id="rIdHeader1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>\n</Relationships>',
  );
  let headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>SYNTHETIC CONTRACT HEADER — REF $4,600.00</w:t></w:r></w:p></w:hdr>`;
  if (opts.transformHeaderXml) headerXml = opts.transformHeaderXml(headerXml);
  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> of </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:ftr>`;

  const entries = parts.map((p) => {
    if (p.name === 'word/document.xml') return { name: p.name, content: docXml };
    if (p.name === '[Content_Types].xml') return { name: p.name, content: ctXml };
    if (p.name === 'word/_rels/document.xml.rels') return { name: p.name, content: relsXml };
    if (p.name === 'word/footer1.xml') return { name: p.name, content: footerXml };
    return { name: p.name, content: extractZipPart(p, codecs) };
  });
  entries.push({ name: 'word/header1.xml', content: headerXml });
  const templateBytes = createDocxZip(entries, codecs);
  let pin: OriginalContractTemplatePin = {
    ...base.pin,
    templateSha256: sha256(templateBytes),
    templateByteLength: templateBytes.byteLength,
  };
  if (opts.transformPin) {
    pin = {
      ...opts.transformPin(pin),
      templateSha256: sha256(templateBytes),
      templateByteLength: templateBytes.byteLength,
    };
  }

  const allowanceCount = opts.allowanceCount ?? 3;
  const template: EstimateTemplate = {
    id: 'syn-est-shared-token',
    name: 'Synthetic Shared Token Estimate',
    defaultMarkupBps: 1500,
    categories: [
      { id: 'cat-1', code: '100', name: 'Shell', items: [] },
      { id: 'cat-2', code: '200', name: 'Interior', items: [] },
      { id: 'cat-3', code: '300', name: 'Mechanical', items: [] },
    ],
  };
  const draft = readEstimateDraft(deriveDraft(template, 'SYN-SHARED-TOK'));
  draft.taxRateBps = 850;
  draft.defaultMarkupBps = 1500;
  draft.categories = [
    { categoryId: 'cat-1', code: '100', name: 'Site & Shell' },
    { categoryId: 'cat-2', code: '200', name: 'Interior Finishes' },
    { categoryId: 'cat-3', code: '300', name: 'Mechanical Systems' },
  ];
  draft.items = [
    { itemId: 'i1', categoryId: 'cat-1', code: '100.1', name: 'Shell Structure', grouped: false },
    ...(allowanceCount >= 1
      ? [{ itemId: 'i2', categoryId: 'cat-2', code: '200.1', name: 'Flooring Package', allowance: true, specification: 'Oak & tile', allowanceBudget: { lineId: 'l2' } }]
      : []),
    ...(allowanceCount >= 3
      ? [
          { itemId: 'i3', categoryId: 'cat-2', code: '200.2', name: 'Lighting Fixtures', allowance: true, specification: 'Decorative fixtures', allowanceBudget: { lineId: 'l3' } },
          { itemId: 'i4', categoryId: 'cat-3', code: '300.1', name: 'Appliance Suite', allowance: true, specification: 'Kitchen appliances', allowanceBudget: { lineId: 'l4' } },
        ]
      : []),
  ];
  draft.lines = [
    { lineId: 'l1', categoryId: 'cat-1', itemId: 'i1', name: 'Framing', unit: 'ls', quantityThousandths: 1000, unitCostCents: 10000000, markupBps: null, taxable: true, note: '', manualCostCents: null, link: 'calculated' },
    ...(allowanceCount >= 1
      ? [{ lineId: 'l2', categoryId: 'cat-2', itemId: 'i2', name: 'Flooring Allowance', unit: 'ls', quantityThousandths: 1000, unitCostCents: 400000, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated' as const, allowance: true as const }]
      : []),
    ...(allowanceCount >= 3
      ? [
          { lineId: 'l3', categoryId: 'cat-2', itemId: 'i3', name: 'Lighting Allowance', unit: 'ls', quantityThousandths: 1000, unitCostCents: 400000, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated' as const, allowance: true as const },
          { lineId: 'l4', categoryId: 'cat-3', itemId: 'i4', name: 'Appliance Allowance', unit: 'ls', quantityThousandths: 1000, unitCostCents: 200000, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated' as const, allowance: true as const },
        ]
      : []),
  ];
  const snapshot: JobSnapshot = {
    jobId: 'SYN-SHARED-TOK',
    customerName: 'Jordan & Casey Sample',
    customerEmail: 'sample@example.invalid',
    customerPhone: '555-0199',
    siteLabel: '100 Example Lane, Sampletown',
    templateId: template.id,
    draft,
    documents: [],
  };
  const basePacket = buildPacket(snapshot, 2, template, {
    business: syntheticContractBusiness,
    contract: { text: '', signerName: syntheticContractBusiness.signerName, signerTitle: syntheticContractBusiness.signerTitle },
  });
  const acceptedNoDigest = {
    ...basePacket,
    contract: {
      wording: '',
      signerName: syntheticContractBusiness.signerName,
      signerTitle: syntheticContractBusiness.signerTitle,
      terms: { pricing: 'fixed_price' as const, costPlusLines: [], contingencyCents: null },
    },
  };
  const packet = { ...acceptedNoDigest, digest: estimatePacketDigest(acceptedNoDigest) };
  const accepted: AcceptedContractSource = { estimateRevision: 2, acceptedAt: '2026-12-08T01:00:00Z', packet };
  const proposal = proposalPaper({
    packet: { ...packet, contract: null },
    business: syntheticContractBusiness,
    projectName: packet.siteLabel,
    date: '2026-12-08',
    mode: 'accepted',
    requireAcceptedReady: true,
  });

  const allowanceInputs: Record<string, string> = allowanceCount === 0
    ? { 'allowances.row1.item': 'None', 'allowances.row1.scope': 'N/A', 'allowances.row1.markup': 'N/A' }
    : allowanceCount === 1
      ? { 'allowances.row1.item': '200.1 Flooring Package', 'allowances.row1.scope': 'Oak finish flooring package.', 'allowances.row1.markup': '15%' }
      : {
          'allowances.row1.item': '200.1 Flooring Package',
          'allowances.row1.scope': 'Oak finish flooring package.',
          'allowances.row1.markup': '15%',
          'allowances.row2.item': '200.2 Lighting Fixtures',
          'allowances.row2.scope': 'Interior decorative fixtures.',
          'allowances.row2.markup': '15%',
          'allowances.row3.item': '300.1 Appliance Suite',
          'allowances.row3.scope': 'Kitchen appliance suite.',
          'allowances.row3.markup': '15%',
        };

  const report = resolveOriginalTemplatePlaces({
    pin,
    accepted,
    acceptedSnapshot: snapshot,
    proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-08',
    generationDate: '2026-12-08',
    explicitInputs: {
      ...syntheticExplicitInputs(),
      'client.name': 'Jordan & Casey Sample',
      'contractor.legalName': syntheticContractBusiness.name,
      'site.location': '100 Example Lane, Sampletown',
      ...allowanceInputs,
      ...opts.explicitOverrides,
    },
    cancellationNoticeApplies: false,
    ...(opts.proofOptions ? { proofOptions: opts.proofOptions } : {}),
  });
  assert.equal(report.customerReady, true, report.issues.join('; '));
  const filled = fillOriginalContractDocx(templateBytes, pin, report, codecs);
  const binding: OriginalTemplateBindingIdentity = {
    schema: originalContractBindingSchema,
    jobId: 'SYN-SHARED-TOK',
    estimateRevision: 2,
    packetDigest: packet.digest,
    proposalPaper: { sha256: 'a'.repeat(64), previewSha256: 'b'.repeat(64) },
    templateId: pin.templateId ?? 'sample-remodel-contract-v1',
    templateSha256: pin.templateSha256,
    pinDigest: originalTemplatePinDigest(pin),
    filledDocxSha256: filled.sha256,
    projectName: packet.siteLabel,
    resolvedValues: report.resolvedValues,
    cancellationNoticeApplies: false,
    proofOptions: report.proofOptions,
    noticeForm: { formNumber: 'F625-030-000', revision: '06-2025', state: 'verified', sha256: 'd'.repeat(64) },
  };
  return {
    pin,
    report,
    filled,
    binding,
    bindingDigest: originalTemplateBindingDigest(binding),
    plan: extractDocxVerificationPlan(filled.docxBytes, pin, report, codecs),
  };
}

function mutateFilledDocxAndRebind(
  ctx: ReturnType<typeof buildCustomSyntheticContractContext>,
  transform: (docXml: string) => string,
  targetPart = 'word/document.xml',
) {
  const parts = readDocxZip(ctx.filled.docxBytes);
  const utf8 = new TextDecoder('utf-8');
  let mutated = false;
  const nextBytes = createDocxZip(
    parts.map((p) => {
      if (p.name === targetPart) {
        const orig = utf8.decode(extractZipPart(p, codecs));
        const next = transform(orig);
        assert.notEqual(next, orig, `Expected mutation on ${targetPart} to modify XML`);
        mutated = true;
        return { name: p.name, content: next };
      }
      return { name: p.name, content: extractZipPart(p, codecs) };
    }),
    codecs,
  );
  assert.equal(mutated, true, `Target part ${targetPart} not found in DOCX`);
  const binding: OriginalTemplateBindingIdentity = {
    ...ctx.binding,
    filledDocxSha256: sha256(nextBytes),
  };
  return {
    filledDocxBytes: nextBytes,
    binding,
    bindingDigest: originalTemplateBindingDigest(binding),
  };
}

test('shared marker: permits deliberate leave_untouched signing blank after verifying every concrete non-kept place and enforces 1-to-1 PDF reconciliation', () => {
  // 1. Positive control: single-word marker [SharedRef] shared across explicit_input (T0.r1.c1),
  //    replaced signing_blank (T4.r1.c1 -> underscores), and deliberate leave_untouched blank (T4.r3.c1);
  //    plus multi-word marker [Shared Note] shared across explicit_input (P7#0) and leave_untouched (T4.r4.c1).
  const ctx = buildCustomSyntheticContractContext({
    transformDocXml: (xml) =>
      xml
        .replace('[[K02]]', '[SharedRef]')
        .replace('[[K32]]', '[SharedRef]')
        .replace('[[K35]]', '[SharedRef]')
        .replace('[[K08]]', '[Shared Note]')
        .replace('$[[K36]]', '[Shared Note]'),
    transformPin: (pin) => ({
      ...pin,
      fields: pin.fields.map((f) => {
        if (f.loc === 'T0.r1.c1#0' || f.loc === 'T4.r1.c1#0' || f.loc === 'T4.r3.c1#0') return { ...f, token: '[SharedRef]' };
        if (f.loc === 'P7#0') return { ...f, token: '[Shared Note]' };
        if (f.loc === 'T4.r4.c1#0') return { ...f, token: '[Shared Note]', dollarPrefixed: false };
        return f;
      }),
    }),
  });

  assert.deepEqual(ctx.plan.sharedTokens, ['[Shared Note]', '[SharedRef]']);
  assert.equal(ctx.plan.forbiddenTokens.includes('[SharedRef]'), false);
  assert.equal(ctx.plan.forbiddenTokens.includes('[Shared Note]'), false);
  // Non-shared marker (replaced everywhere) remains globally forbidden.
  assert.equal(ctx.plan.forbiddenTokens.includes('[[K03]]'), true);

  const clean = layoutPlanAsEvidence(ctx.plan, { addRunningHeaderDecoy: true, addFooterPageNumbers: true });
  const receipt = verifyRenderedContractCompleteness({
    filledDocxBytes: ctx.filled.docxBytes,
    pin: ctx.pin,
    report: ctx.report,
    renderedPdfBytes: clean.pdfBytes,
    evidence: clean.evidence,
    codecs,
    binding: ctx.binding,
    bindingDigest: ctx.bindingDigest,
  });
  assert.equal(receipt.schema, renderedContractCompletenessSchema);
  assert.ok(receipt.rowsVerified >= 20);

  // 2. Negative control: duplicate shared token injected outside its allowed signing-blank place in PDF.
  const dupOutside = layoutPlanAsEvidence(ctx.plan, {
    addRunningHeaderDecoy: true,
    addFooterPageNumbers: true,
    extraSpansByPage: {
      0: [fullSpan({ text: '[SharedRef]', bbox: { x0: 420, y0: 680, x1: 480, y1: 691 }, fontSizePt: 10 })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: dupOutside.pdfBytes,
        evidence: dupOutside.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unexpected_visible_content',
  );

  // 3. Negative control: duplicate shared token hidden as microscopic (R1) extra span on page 1.
  const dupMicroscopic = layoutPlanAsEvidence(ctx.plan, {
    addRunningHeaderDecoy: true,
    addFooterPageNumbers: true,
    extraSpansByPage: {
      0: [fullSpan({ text: '[SharedRef]', bbox: { x0: 420, y0: 680, x1: 455, y1: 684 }, fontSizePt: 3.5 })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: dupMicroscopic.pdfBytes,
        evidence: dupMicroscopic.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unexpected_visible_content',
  );

  // 4. Negative control: unfilled required place in PDF only (filled value replaced with shared token in PDF).
  const unfilledInPdf = layoutPlanAsEvidence(ctx.plan, {
    addRunningHeaderDecoy: true,
    addFooterPageNumbers: true,
    mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, span }) => {
      if (blockKind === 'table' && tableIndex === 0 && rowIndex === 1 && cellIndex === 1) {
        return { ...span, text: '[SharedRef]' };
      }
      return span;
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: unfilledInPdf.pdfBytes,
        evidence: unfilledInPdf.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'content_omitted',
  );

  // 5. Negative control: misplaced shared token in PDF (dropped from T4.r3.c1 and moved to page 1).
  const misplacedInPdf = layoutPlanAsEvidence(ctx.plan, {
    addRunningHeaderDecoy: true,
    addFooterPageNumbers: true,
    mutateSpan: ({ blockKind, tableIndex, rowIndex, cellIndex, span }) => {
      if (blockKind === 'table' && tableIndex === 4 && rowIndex === 3 && cellIndex === 1) {
        return null;
      }
      return span;
    },
    extraSpansByPage: {
      0: [fullSpan({ text: '[SharedRef]', bbox: { x0: 420, y0: 680, x1: 480, y1: 691 }, fontSizePt: 10 })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: misplacedInPdf.pdfBytes,
        evidence: misplacedInPdf.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'content_omitted',
  );

  // 6. Negative control: unfilled required place in filled DOCX itself (even with recomputed matching binding!).
  const unfilledReqDocx = mutateFilledDocxAndRebind(ctx, (xml) => xml.replace('Jordan &amp; Casey Sample', '[SharedRef]'));
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: unfilledReqDocx.filledDocxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: clean.pdfBytes,
        evidence: clean.evidence,
        codecs,
        binding: unfilledReqDocx.binding,
        bindingDigest: unfilledReqDocx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unreplaced_template_token'
      && err.details.token === '[SharedRef]',
  );

  // 7. Negative control: replaced signing_blank (T4.r1.c1) left unreplaced with shared token in filled DOCX.
  const unfilledSigningBlankDocx = mutateFilledDocxAndRebind(ctx, (xml) =>
    xml.replace('Date: ________________________', 'Date: [SharedRef]'),
  );
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: unfilledSigningBlankDocx.filledDocxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: clean.pdfBytes,
        evidence: clean.evidence,
        codecs,
        binding: unfilledSigningBlankDocx.binding,
        bindingDigest: unfilledSigningBlankDocx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unreplaced_template_token'
      && err.details.token === '[SharedRef]',
  );

  // 8. Negative control: non-kept place overwritten with wrong value (not matching binding.resolvedValues).
  const wrongBoundValueDocx = mutateFilledDocxAndRebind(ctx, (xml) => xml.replace('Jordan &amp; Casey Sample', 'Altered Client Name'));
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: wrongBoundValueDocx.filledDocxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: clean.pdfBytes,
        evidence: clean.evidence,
        codecs,
        binding: wrongBoundValueDocx.binding,
        bindingDigest: wrongBoundValueDocx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'docx_digest_mismatch'
      && err.reason === 'template_fill_incomplete',
  );

  // 9. Negative control: unpinned shared token leaked in header part of filled DOCX.
  const leakedHeaderDocx = mutateFilledDocxAndRebind(
    ctx,
    (hdrXml) => hdrXml.replace('SYNTHETIC CONTRACT HEADER — REF $4,600.00', 'SYNTHETIC CONTRACT HEADER — REF $4,600.00 [SharedRef]'),
    'word/header1.xml',
  );
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: leakedHeaderDocx.filledDocxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: clean.pdfBytes,
        evidence: clean.evidence,
        codecs,
        binding: leakedHeaderDocx.binding,
        bindingDigest: leakedHeaderDocx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unreplaced_template_token'
      && err.details.token === '[SharedRef]',
  );

  // 10. Negative control: all-replaced non-shared marker ([[K03]]) retains existing global Step 5 refusal.
  const leakedAllReplaced = layoutPlanAsEvidence(ctx.plan, {
    addRunningHeaderDecoy: true,
    addFooterPageNumbers: true,
    extraSpansByPage: {
      0: [fullSpan({ text: '[[K03]]', bbox: { x0: 420, y0: 680, x1: 465, y1: 691 }, fontSizePt: 10 })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: ctx.filled.docxBytes,
        pin: ctx.pin,
        report: ctx.report,
        renderedPdfBytes: leakedAllReplaced.pdfBytes,
        evidence: leakedAllReplaced.evidence,
        codecs,
        binding: ctx.binding,
        bindingDigest: ctx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unreplaced_template_token'
      && err.details.token === '[[K03]]',
  );
});

test('shared marker: handles repeated table rows (cloned rows, blanked unused rows, shifted rows), same-paragraph mixed places, and substring collisions', () => {
  // 1. Repeated allowance table rows (3 actual allowances > 2 sample rows -> cloned row 3) sharing [RowNote] with leave_untouched T4.r3.c1.
  const clonedCtx = buildCustomSyntheticContractContext({
    allowanceCount: 3,
    transformDocXml: (xml) =>
      xml
        .replace('[[K21]]', '[RowNote]')
        .replace('[[K26]]', '[RowNote]')
        .replace('[[K35]]', '[RowNote]'),
    transformPin: (pin) => ({
      ...pin,
      fields: pin.fields.map((f) =>
        f.loc === 'T3.r1.c1#0' || f.loc === 'T3.r2.c1#0' || f.loc === 'T4.r3.c1#0'
          ? { ...f, token: '[RowNote]' }
          : f,
      ),
    }),
  });
  assert.deepEqual(clonedCtx.plan.sharedTokens, ['[RowNote]']);
  const clonedClean = layoutPlanAsEvidence(clonedCtx.plan, { addRunningHeaderDecoy: true, addFooterPageNumbers: true });
  verifyRenderedContractCompleteness({
    filledDocxBytes: clonedCtx.filled.docxBytes,
    pin: clonedCtx.pin,
    report: clonedCtx.report,
    renderedPdfBytes: clonedClean.pdfBytes,
    evidence: clonedClean.evidence,
    codecs,
    binding: clonedCtx.binding,
    bindingDigest: clonedCtx.bindingDigest,
  });

  // Negative: cloned overflow row 3 left unfilled with [RowNote] in filled DOCX -> must fail closed!
  const clonedRow3Unfilled = mutateFilledDocxAndRebind(clonedCtx, (xml) =>
    xml.replace('Kitchen appliance suite.', '[RowNote]'),
  );
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: clonedRow3Unfilled.filledDocxBytes,
        pin: clonedCtx.pin,
        report: clonedCtx.report,
        renderedPdfBytes: clonedClean.pdfBytes,
        evidence: clonedClean.evidence,
        codecs,
        binding: clonedRow3Unfilled.binding,
        bindingDigest: clonedRow3Unfilled.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unreplaced_template_token'
      && err.details.token === '[RowNote]',
  );

  // 2. Unused repeating sample row under unusedRowMode: 'keep_blank' (1 allowance < 2 sample rows).
  const keepBlankCtx = buildCustomSyntheticContractContext({
    allowanceCount: 1,
    proofOptions: { unusedRowMode: 'keep_blank', zeroAllowanceMode: 'none_row', signingBlankMode: 'ruled_blank' },
    transformDocXml: (xml) =>
      xml
        .replace('[[K21]]', '[RowNote]')
        .replace('[[K26]]', '[RowNote]')
        .replace('[[K35]]', '[RowNote]'),
    transformPin: (pin) => ({
      ...pin,
      fields: pin.fields.map((f) =>
        f.loc === 'T3.r1.c1#0' || f.loc === 'T3.r2.c1#0' || f.loc === 'T4.r3.c1#0'
          ? { ...f, token: '[RowNote]' }
          : f,
      ),
    }),
  });
  const keepBlankClean = layoutPlanAsEvidence(keepBlankCtx.plan, { addRunningHeaderDecoy: true, addFooterPageNumbers: true });
  verifyRenderedContractCompleteness({
    filledDocxBytes: keepBlankCtx.filled.docxBytes,
    pin: keepBlankCtx.pin,
    report: keepBlankCtx.report,
    renderedPdfBytes: keepBlankClean.pdfBytes,
    evidence: keepBlankClean.evidence,
    codecs,
    binding: keepBlankCtx.binding,
    bindingDigest: keepBlankCtx.bindingDigest,
  });

  // Negative: blanked unused sample row 2 still carries unreplaced [RowNote] in filled DOCX -> must fail closed!
  const unblankedUnusedRow = mutateFilledDocxAndRebind(keepBlankCtx, (xml) => {
    const marker = 'Oak finish flooring package.';
    const idx = xml.indexOf(marker);
    assert.ok(idx > 0);
    // Inject [RowNote] into the immediately following unused blanked row's second cell.
    const nextRowStart = xml.indexOf('<w:tr>', idx);
    assert.ok(nextRowStart > idx);
    const cell2Empty = xml.indexOf('<w:t xml:space="preserve"></w:t>', nextRowStart);
    const emptyT = cell2Empty >= 0 ? cell2Empty : xml.indexOf('<w:t></w:t>', nextRowStart);
    assert.ok(emptyT > nextRowStart);
    const emptyTag = cell2Empty >= 0 ? '<w:t xml:space="preserve"></w:t>' : '<w:t></w:t>';
    return `${xml.slice(0, emptyT)}<w:t>[RowNote]</w:t>${xml.slice(emptyT + emptyTag.length)}`;
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: unblankedUnusedRow.filledDocxBytes,
        pin: keepBlankCtx.pin,
        report: keepBlankCtx.report,
        renderedPdfBytes: keepBlankClean.pdfBytes,
        evidence: keepBlankClean.evidence,
        codecs,
        binding: unblankedUnusedRow.binding,
        bindingDigest: unblankedUnusedRow.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unreplaced_template_token'
      && err.details.token === '[RowNote]',
  );

  // 3. Same paragraph holding BOTH a fill-required place (#0) and a leave_untouched place (#1) with identical token [SamePara].
  const sameParaCtx = buildCustomSyntheticContractContext({
    allowanceCount: 1,
    transformDocXml: (xml) =>
      xml.replace('[[K08]]', '[SamePara] / Signer Ack: [SamePara]'),
    transformPin: (pin) => ({
      ...pin,
      places: pin.places + 1,
      fields: [
        ...pin.fields.map((f) => (f.loc === 'P7#0' ? { ...f, token: '[SamePara]' } : f)),
        {
          loc: 'P7#1',
          paragraphInCell: 0,
          token: '[SamePara]',
          dollarPrefixed: false,
          key: 'scope.signerAckBlank',
          cls: 'blank_until_signing',
          blankBehavior: 'leave_untouched',
        },
      ],
    }),
  });
  const sameParaClean = layoutPlanAsEvidence(sameParaCtx.plan, { addRunningHeaderDecoy: true, addFooterPageNumbers: true });
  verifyRenderedContractCompleteness({
    filledDocxBytes: sameParaCtx.filled.docxBytes,
    pin: sameParaCtx.pin,
    report: sameParaCtx.report,
    renderedPdfBytes: sameParaClean.pdfBytes,
    evidence: sameParaClean.evidence,
    codecs,
    binding: sameParaCtx.binding,
    bindingDigest: sameParaCtx.bindingDigest,
  });

  // Negative: swapped order in same paragraph ([SamePara] before filled value) -> fails closed!
  const scopeVal = sameParaCtx.report.resolvedValues['scope.summary']!;
  const swappedSamePara = mutateFilledDocxAndRebind(sameParaCtx, (xml) =>
    xml.replace(`${scopeVal} / Signer Ack: [SamePara]`, `[SamePara] / Signer Ack: ${scopeVal}`),
  );
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: swappedSamePara.filledDocxBytes,
        pin: sameParaCtx.pin,
        report: sameParaCtx.report,
        renderedPdfBytes: sameParaClean.pdfBytes,
        evidence: sameParaClean.evidence,
        codecs,
        binding: swappedSamePara.binding,
        bindingDigest: swappedSamePara.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'docx_digest_mismatch'
      && err.reason === 'template_fill_incomplete',
  );

  // 4. Shorter all-replaced forbidden token [Mark] is a strict substring of longer kept token [[Mark]].
  const subCtx = buildCustomSyntheticContractContext({
    allowanceCount: 1,
    transformDocXml: (xml) =>
      xml
        .replace('[[K02]]', '[Mark]')
        .replace('[[K35]]', '[[Mark]]'),
    transformPin: (pin) => ({
      ...pin,
      fields: pin.fields.map((f) => {
        if (f.loc === 'T0.r1.c1#0') return { ...f, token: '[Mark]' };
        if (f.loc === 'T4.r3.c1#0') return { ...f, token: '[[Mark]]' };
        return f;
      }),
    }),
  });
  assert.equal(subCtx.plan.forbiddenTokens.includes('[Mark]'), true);
  assert.equal(subCtx.plan.keptTokens.includes('[[Mark]]'), true);
  const subClean = layoutPlanAsEvidence(subCtx.plan, { addRunningHeaderDecoy: true, addFooterPageNumbers: true });
  verifyRenderedContractCompleteness({
    filledDocxBytes: subCtx.filled.docxBytes,
    pin: subCtx.pin,
    report: subCtx.report,
    renderedPdfBytes: subClean.pdfBytes,
    evidence: subClean.evidence,
    codecs,
    binding: subCtx.binding,
    bindingDigest: subCtx.bindingDigest,
  });

  // Negative: leaking shorter forbidden token [Mark] on page 1 still fails with unreplaced_template_token!
  const subLeaked = layoutPlanAsEvidence(subCtx.plan, {
    addRunningHeaderDecoy: true,
    addFooterPageNumbers: true,
    extraSpansByPage: {
      0: [fullSpan({ text: '[Mark]', bbox: { x0: 420, y0: 680, x1: 465, y1: 691 }, fontSizePt: 10 })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: subCtx.filled.docxBytes,
        pin: subCtx.pin,
        report: subCtx.report,
        renderedPdfBytes: subLeaked.pdfBytes,
        evidence: subLeaked.evidence,
        codecs,
        binding: subCtx.binding,
        bindingDigest: subCtx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unreplaced_template_token'
      && err.details.token === '[Mark]',
  );

  // 5. Shifted non-repeating row below repeating rows: when SOV rows clone (3 actual > 2 sample) and a shared
  //    leave_untouched token sits on the total/footer row below (T2.r3 -> shifted to T2.r4), verification tracks the exact shifted row.
  const shiftedRowCtx = buildCustomSyntheticContractContext({
    allowanceCount: 3,
    transformDocXml: (xml) =>
      xml
        .replace('[[K02]]', '[ShiftedBlank]')
        .replace('Total Breakdown', 'Total Breakdown [ShiftedBlank]'),
    transformPin: (pin) => ({
      ...pin,
      places: pin.places + 1,
      fields: [
        ...pin.fields.map((f) => (f.loc === 'T0.r1.c1#0' ? { ...f, token: '[ShiftedBlank]' } : f)),
        {
          loc: 'T2.r3.c0#0',
          paragraphInCell: 0,
          token: '[ShiftedBlank]',
          dollarPrefixed: false,
          key: 'breakdown.footerInitials',
          cls: 'blank_until_signing',
          blankBehavior: 'leave_untouched',
        },
      ],
    }),
  });
  assert.deepEqual(shiftedRowCtx.plan.sharedTokens, ['[ShiftedBlank]']);
  const shiftedClean = layoutPlanAsEvidence(shiftedRowCtx.plan, { addRunningHeaderDecoy: true, addFooterPageNumbers: true });
  verifyRenderedContractCompleteness({
    filledDocxBytes: shiftedRowCtx.filled.docxBytes,
    pin: shiftedRowCtx.pin,
    report: shiftedRowCtx.report,
    renderedPdfBytes: shiftedClean.pdfBytes,
    evidence: shiftedClean.evidence,
    codecs,
    binding: shiftedRowCtx.binding,
    bindingDigest: shiftedRowCtx.bindingDigest,
  });

  // 6. Pruned repeating row: if a marker's ONLY leave_untouched place is in a repeating allowance row that gets removed
  //    under zeroAllowanceMode: 'remove', zero concrete kept places remain, so it stays globally forbidden in forbiddenTokens.
  const prunedKeptCtx = buildCustomSyntheticContractContext({
    allowanceCount: 0,
    proofOptions: { unusedRowMode: 'remove', zeroAllowanceMode: 'remove', signingBlankMode: 'ruled_blank' },
    transformDocXml: (xml) =>
      xml
        .replace('[[K02]]', '[PrunedOnly]')
        .replace('[[K21]]', '[[K21]] [PrunedOnly]')
        .replace('[[K26]]', '[[K26]] [PrunedOnly]'),
    transformPin: (pin) => ({
      ...pin,
      places: pin.places + 2,
      fields: [
        ...pin.fields.map((f) => (f.loc === 'T0.r1.c1#0' ? { ...f, token: '[PrunedOnly]' } : f)),
        {
          loc: 'T3.r1.c1#1',
          paragraphInCell: 0,
          token: '[PrunedOnly]',
          dollarPrefixed: false,
          key: 'allowances.row1.initBlank',
          cls: 'blank_until_signing',
          blankBehavior: 'leave_untouched',
          repeatGroup: 'allowance',
          repeatIndex: 1,
        },
        {
          loc: 'T3.r2.c1#1',
          paragraphInCell: 0,
          token: '[PrunedOnly]',
          dollarPrefixed: false,
          key: 'allowances.row2.initBlank',
          cls: 'blank_until_signing',
          blankBehavior: 'leave_untouched',
          repeatGroup: 'allowance',
          repeatIndex: 2,
        },
      ],
    }),
  });
  assert.equal(prunedKeptCtx.plan.sharedTokens.includes('[PrunedOnly]'), false);
  assert.equal(prunedKeptCtx.plan.forbiddenTokens.includes('[PrunedOnly]'), true);
  const prunedLeaked = layoutPlanAsEvidence(prunedKeptCtx.plan, {
    addRunningHeaderDecoy: true,
    addFooterPageNumbers: true,
    extraSpansByPage: {
      0: [fullSpan({ text: '[PrunedOnly]', bbox: { x0: 420, y0: 680, x1: 485, y1: 691 }, fontSizePt: 10 })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: prunedKeptCtx.filled.docxBytes,
        pin: prunedKeptCtx.pin,
        report: prunedKeptCtx.report,
        renderedPdfBytes: prunedLeaked.pdfBytes,
        evidence: prunedLeaked.evidence,
        codecs,
        binding: prunedKeptCtx.binding,
        bindingDigest: prunedKeptCtx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unreplaced_template_token'
      && err.details.token === '[PrunedOnly]',
  );

  // 7. Multi-word non-shared forbidden token leaked onto a PDF visual line fails closed with unreplaced_template_token.
  const multiWordForbiddenCtx = buildCustomSyntheticContractContext({
    allowanceCount: 1,
    transformDocXml: (xml) => xml.replace('[[K08]]', '[Client Scope Ref]'),
    transformPin: (pin) => ({
      ...pin,
      fields: pin.fields.map((f) => (f.loc === 'P7#0' ? { ...f, token: '[Client Scope Ref]' } : f)),
    }),
  });
  assert.equal(multiWordForbiddenCtx.plan.forbiddenTokens.includes('[Client Scope Ref]'), true);
  const multiWordLeaked = layoutPlanAsEvidence(multiWordForbiddenCtx.plan, {
    addRunningHeaderDecoy: true,
    addFooterPageNumbers: true,
    extraSpansByPage: {
      0: [fullSpan({ text: '[Client Scope Ref]', bbox: { x0: 360, y0: 680, x1: 470, y1: 691 }, fontSizePt: 10 })],
    },
  });
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: multiWordForbiddenCtx.filled.docxBytes,
        pin: multiWordForbiddenCtx.pin,
        report: multiWordForbiddenCtx.report,
        renderedPdfBytes: multiWordLeaked.pdfBytes,
        evidence: multiWordLeaked.evidence,
        codecs,
        binding: multiWordForbiddenCtx.binding,
        bindingDigest: multiWordForbiddenCtx.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'rendered_agreement_pdf_incomplete'
      && err.reason === 'unreplaced_template_token'
      && err.details.token === '[Client Scope Ref]',
  );
});

test('shared repeat-row plan: filler and verifier agree on scrambled slot order, repeatKeyTemplate overflow keys, keep_token signing blanks, and upward pruned-row shifts', () => {
  // 1. Scrambled repeating-field order in pin.fields + custom repeatKeyTemplate on cloned overflow row 3
  //    + signingBlankMode: 'keep_token' keeping a shared signing_blank marker ([KeepSign]) alongside a replaced field.
  const overflowKeyCtx = buildCustomSyntheticContractContext({
    allowanceCount: 3,
    proofOptions: { unusedRowMode: 'remove', zeroAllowanceMode: 'none_row', signingBlankMode: 'keep_token' },
    transformDocXml: (xml) =>
      xml
        .replace('[[K02]]', '[KeepSign]')
        .replace('[[K31]]', '[KeepSign]')
        .replace('[[K21]]', '[CustomScope]')
        .replace('[[K26]]', '[CustomScope]')
        .replace('[[K35]]', '[CustomScope]'),
    transformPin: (pin) => {
      const updated = pin.fields.map((f) => {
        if (f.loc === 'T0.r1.c1#0' || f.loc === 'T4.r1.c0#0') return { ...f, token: '[KeepSign]' };
        if (f.loc === 'T3.r1.c1#0' || f.loc === 'T3.r2.c1#0') {
          return { ...f, token: '[CustomScope]', repeatKeyTemplate: 'custom.alw.{n}.scope' };
        }
        if (f.loc === 'T4.r3.c1#0') return { ...f, token: '[CustomScope]' };
        return f;
      });
      // Reverse repeating fields so pin declaration order differs from cell/paragraph/order sort.
      const repeating = updated.filter((f) => f.repeatGroup !== undefined).reverse();
      const nonRepeating = updated.filter((f) => f.repeatGroup === undefined);
      return { ...pin, fields: [...nonRepeating, ...repeating] };
    },
    explicitOverrides: {
      'custom.alw.3.scope': 'Custom keyed appliance suite.',
    },
  });
  assert.deepEqual(overflowKeyCtx.plan.sharedTokens, ['[CustomScope]', '[KeepSign]']);
  assert.equal(overflowKeyCtx.report.resolvedValues['custom.alw.3.scope'], 'Custom keyed appliance suite.');
  const overflowKeyClean = layoutPlanAsEvidence(overflowKeyCtx.plan, { addRunningHeaderDecoy: true, addFooterPageNumbers: true });
  verifyRenderedContractCompleteness({
    filledDocxBytes: overflowKeyCtx.filled.docxBytes,
    pin: overflowKeyCtx.pin,
    report: overflowKeyCtx.report,
    renderedPdfBytes: overflowKeyClean.pdfBytes,
    evidence: overflowKeyClean.evidence,
    codecs,
    binding: overflowKeyCtx.binding,
    bindingDigest: overflowKeyCtx.bindingDigest,
  });

  // Negative: wrong value in cloned overflow row 3 fails closed via the shared custom repeatKeyTemplate key.
  const wrongOverflowValue = mutateFilledDocxAndRebind(overflowKeyCtx, (xml) =>
    xml.replace('Custom keyed appliance suite.', 'Unexpected overflow wording.'),
  );
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: wrongOverflowValue.filledDocxBytes,
        pin: overflowKeyCtx.pin,
        report: overflowKeyCtx.report,
        renderedPdfBytes: overflowKeyClean.pdfBytes,
        evidence: overflowKeyClean.evidence,
        codecs,
        binding: wrongOverflowValue.binding,
        bindingDigest: wrongOverflowValue.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'docx_digest_mismatch'
      && err.reason === 'template_fill_incomplete'
      && err.details.field === 'custom.alw.3.scope',
  );

  // 2. Upward row shift: 1 SOV category (< 2 sample rows) under unusedRowMode: 'remove' prunes T2.r2
  //    and shifts the non-repeating footer row from T2.r3 up to T2.r2.
  const prunedShiftCtx = buildCustomSyntheticContractContext({
    allowanceCount: 0,
    proofOptions: { unusedRowMode: 'remove', zeroAllowanceMode: 'none_row', signingBlankMode: 'ruled_blank' },
    transformDocXml: (xml) =>
      xml
        .replace('[[K02]]', '[UpShiftBlank]')
        .replace('Total Breakdown', 'Total Breakdown [UpShiftBlank]'),
    transformPin: (pin) => ({
      ...pin,
      places: pin.places + 1,
      fields: [
        ...pin.fields.map((f) => (f.loc === 'T0.r1.c1#0' ? { ...f, token: '[UpShiftBlank]' } : f)),
        {
          loc: 'T2.r3.c0#0',
          paragraphInCell: 0,
          token: '[UpShiftBlank]',
          dollarPrefixed: false,
          key: 'breakdown.footerUpShift',
          cls: 'blank_until_signing',
          blankBehavior: 'leave_untouched',
        },
      ],
    }),
  });
  assert.deepEqual(prunedShiftCtx.plan.sharedTokens, ['[UpShiftBlank]']);
  const sovTable = prunedShiftCtx.plan.blocks.find((b) => b.kind === 'table' && b.tableIndex === 2);
  assert.ok(sovTable && sovTable.kind === 'table');
  assert.equal(sovTable.rows.length, 3);
  assert.ok(sovTable.rows[2]!.cells[0]!.fields.some((f) => f.key === 'breakdown.footerUpShift'));
  const prunedShiftClean = layoutPlanAsEvidence(prunedShiftCtx.plan, { addRunningHeaderDecoy: true, addFooterPageNumbers: true });
  verifyRenderedContractCompleteness({
    filledDocxBytes: prunedShiftCtx.filled.docxBytes,
    pin: prunedShiftCtx.pin,
    report: prunedShiftCtx.report,
    renderedPdfBytes: prunedShiftClean.pdfBytes,
    evidence: prunedShiftClean.evidence,
    codecs,
    binding: prunedShiftCtx.binding,
    bindingDigest: prunedShiftCtx.bindingDigest,
  });

  // Negative: removing the kept shared token from the upward-shifted row fails closed.
  const missingShiftedBlank = mutateFilledDocxAndRebind(prunedShiftCtx, (xml) =>
    xml.replace('Total Breakdown [UpShiftBlank]', 'Total Breakdown'),
  );
  assert.throws(
    () =>
      verifyRenderedContractCompleteness({
        filledDocxBytes: missingShiftedBlank.filledDocxBytes,
        pin: prunedShiftCtx.pin,
        report: prunedShiftCtx.report,
        renderedPdfBytes: prunedShiftClean.pdfBytes,
        evidence: prunedShiftClean.evidence,
        codecs,
        binding: missingShiftedBlank.binding,
        bindingDigest: missingShiftedBlank.bindingDigest,
      }),
    (err: unknown) =>
      err instanceof RenderedContractCompletenessError
      && err.code === 'docx_digest_mismatch'
      && err.reason === 'template_fill_incomplete'
      && err.details.field === 'breakdown.footerUpShift',
  );
});
