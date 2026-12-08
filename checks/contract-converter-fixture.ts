import { createHash } from 'node:crypto';
import { nodeDocxCodecs } from '../server/approved-source-codecs.ts';
import {
  contractConverterResponseSchema, pinnedLibreOfficeFilter, registeredContractConverterExtractor,
} from '../server/contract-converter.ts';
import type { OriginalContractTemplatePin, TemplateReadinessReport } from '../src/documents/original-contract-template.ts';
import {
  extractDocxVerificationPlan, renderedPdfTextEvidenceSchema, type DocxVerificationPlan, type PdfEvidencePage, type PdfEvidenceSpan,
} from '../src/documents/rendered-contract-completeness.ts';
import { canonicalJson } from '../src/jobs/revision.ts';
import { syntheticRenderedAgreementPdf } from './contract-template-fixture.ts';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const shaText = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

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

/** Generate a synthetic PDF and invented extraction evidence for testing the verifier against a filled DOCX plan. */
export function synthesizeConverterPayload(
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
  const plan: DocxVerificationPlan = extractDocxVerificationPlan(filledDocxBytes, pin, report, nodeDocxCodecs);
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
