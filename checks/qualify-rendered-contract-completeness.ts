/**
 * Local qualification runner for rendered-contract PDF completeness verification:
 * Converts 100% independently invented synthetic DOCX contracts through a pinned local
 * LibreOffice container (`CONVERTER_QUAL_IMAGE` / `CONVERTER_QUAL_IMAGE_ID`, `--rm --network none`),
 * extracts clip-aware + visibility-aware + 144 DPI raster-verified evidence via PyMuPDF,
 * runs `verifyRenderedContractCompleteness` on real converter outputs and real-PDF mutations,
 * and confirms direct server `contract.keep_paper` still refuses externally supplied PDFs with zero writes.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { deflateRawSync, inflateRawSync, inflateSync } from 'node:zlib';
import { createJobStore } from '../server/job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../server/operations.ts';
import type { AcceptedContractSource } from '../src/documents/contract-packet.ts';
import { createDocxZip, extractZipPart, readDocxZip } from '../src/documents/docx-zip.ts';
import {
  fillOriginalContractDocx,
  originalContractBindingSchema,
  originalTemplateBindingDigest,
  originalTemplatePinDigest,
  resolveOriginalTemplatePlaces,
  type OriginalContractTemplatePin,
  type OriginalTemplateBindingIdentity,
} from '../src/documents/original-contract-template.ts';
import { proposalPaper } from '../src/documents/proposal-paper.ts';
import {
  createTrustedPdfEvidenceAdapter,
  RenderedContractCompletenessError,
  verifyRenderedContractCompleteness,
  type PdfEvidencePage,
  type PdfEvidenceSpan,
  type RenderedPdfTextEvidence,
  type ServerOwnedPdfTextEvidence,
} from '../src/documents/rendered-contract-completeness.ts';
import { deriveDraft, readEstimateDraft, type EstimateTemplate } from '../src/estimate/model.ts';
import { buildPacket, estimatePacketDigest } from '../src/jobs/packet.ts';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import { pinSyntheticNoticeForm } from './approved-form-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from './contract-paper-fixture.ts';
import { syntheticExplicitInputs, syntheticOriginalContractTemplate } from './contract-template-fixture.ts';
import { extractPdfTextEvidenceWithMuPdf } from './pdf-text-evidence-mupdf.ts';

const pinnedImageTag = process.env.CONVERTER_QUAL_IMAGE?.trim() || '';
const pinnedImageId = process.env.CONVERTER_QUAL_IMAGE_ID?.trim() || '';

const codecs = {
  deflateRaw: (b: Uint8Array) => new Uint8Array(deflateRawSync(b)),
  inflateRaw: (b: Uint8Array, max = 16 * 1024 * 1024) => new Uint8Array(inflateRawSync(b, { maxOutputLength: max })),
  inflatePdf: (b: Uint8Array, max = 16 * 1024 * 1024) => new Uint8Array(inflateSync(b, { maxOutputLength: max })),
};
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function assertPinnedImageAvailable() {
  if (!pinnedImageTag || !pinnedImageId) {
    throw new Error('Set CONVERTER_QUAL_IMAGE and CONVERTER_QUAL_IMAGE_ID to a pinned local LibreOffice image before running qualification.');
  }
  const inspect = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', pinnedImageTag], { encoding: 'utf8' });
  if (inspect.status !== 0) {
    throw new Error(`Pinned local converter image ${pinnedImageTag} is unavailable: ${inspect.stderr || inspect.error?.message}`);
  }
  const actualId = inspect.stdout.trim();
  if (actualId !== pinnedImageId) {
    throw new Error(`Pinned image digest mismatch for ${pinnedImageTag}: expected ${pinnedImageId}, got ${actualId}`);
  }
  return actualId;
}

function convertDocxBatchInPinnedContainer(workDir: string, fileNames: readonly string[]) {
  const containerArgs = fileNames.map((f) => `/work/${f}`).join(' ');
  const cmd = `libreoffice -env:UserInstallation=file:///tmp/lo-qual --headless --norestore --nolockcheck --nodefault --nofirststartwizard --convert-to pdf:writer_pdf_Export --outdir /work ${containerArgs}`;
  const res = spawnSync(
    'docker',
    ['run', '--rm', '--network', 'none', '-v', `${workDir}:/work`, '--entrypoint', '/bin/sh', pinnedImageTag, '-c', cmd],
    { encoding: 'utf8', timeout: 120_000 },
  );
  if (res.status !== 0) {
    throw new Error(`Pinned LibreOffice conversion failed (exit ${res.status}): ${res.stdout}\n${res.stderr}`);
  }
}

function buildEstimateAndProposal() {
  const template: EstimateTemplate = {
    id: 'qual-est-completeness',
    name: 'Qualification Completeness Estimate',
    defaultMarkupBps: 1500,
    categories: [
      { id: 'cat-1', code: '100', name: 'Shell', items: [] },
      { id: 'cat-2', code: '200', name: 'Interior', items: [] },
      { id: 'cat-3', code: '300', name: 'Mechanical', items: [] },
    ],
  };
  const draft = readEstimateDraft(deriveDraft(template, 'QUAL-COMPLETENESS'));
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
    { lineId: 'l2', categoryId: 'cat-2', itemId: 'i2', name: 'Flooring Allowance', unit: 'ls', quantityThousandths: 1000, unitCostCents: 400000, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l3', categoryId: 'cat-2', itemId: 'i3', name: 'Lighting Allowance', unit: 'ls', quantityThousandths: 1000, unitCostCents: 400000, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l4', categoryId: 'cat-3', itemId: 'i4', name: 'Appliance Allowance', unit: 'ls', quantityThousandths: 1000, unitCostCents: 200000, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
  ];
  const snapshot: JobSnapshot = {
    jobId: 'QUAL-COMPLETENESS',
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
  return { snapshot, accepted, proposal, packet };
}

function buildTemplateVariant(opts: {
  withHeaderDecoy?: boolean;
  withStandardPageFooter?: boolean;
  cantSplit?: boolean;
  exactRowHeight?: boolean;
  darkHeader?: boolean;
  fontFamily?: string;
  vAlign?: 'bottom';
  whiteRow1Amount?: boolean;
  withSharedSigningBlankToken?: boolean;
}): { docxBytes: Uint8Array; pin: OriginalContractTemplatePin } {
  const base = syntheticOriginalContractTemplate();
  const parts = readDocxZip(base.docxBytes);
  const utf8 = new TextDecoder('utf-8');
  let docXml = utf8.decode(extractZipPart(parts.find((p) => p.name === 'word/document.xml')!, codecs));
  let stylesXml = utf8.decode(extractZipPart(parts.find((p) => p.name === 'word/styles.xml')!, codecs));
  let ctXml = utf8.decode(extractZipPart(parts.find((p) => p.name === '[Content_Types].xml')!, codecs));
  let relsXml = utf8.decode(extractZipPart(parts.find((p) => p.name === 'word/_rels/document.xml.rels')!, codecs));

  docXml = docXml.replace(
    'General sample clause P3 for synthetic fixture testing.',
    'Clause § 3.1 — Owner “Café Alder” &amp; Builder’s fixed-price finish/flooring, baffle &amp; waffle terms apply.',
  );
  if (opts.fontFamily) {
    stylesXml = stylesXml.replace(
      '</w:styles>',
      `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${opts.fontFamily}" w:hAnsi="${opts.fontFamily}" w:cs="${opts.fontFamily}"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`,
    );
  }
  if (opts.cantSplit || opts.exactRowHeight) {
    const trPr = opts.exactRowHeight
      ? '<w:trPr><w:cantSplit/><w:trHeight w:val="720" w:hRule="exact"/></w:trPr>'
      : '<w:trPr><w:cantSplit/></w:trPr>';
    docXml = docXml.replace(/<w:tr>(?!<w:trPr>)/g, `<w:tr>${trPr}`);
  }
  if (opts.darkHeader) {
    docXml = docXml.replace(/w:fill="EDEDED"/g, 'w:fill="1B365D"');
    docXml = docXml.replace(/(<w:tr><w:trPr><w:tblHeader\/><\/w:trPr>.*?<\/w:tr>)/g, (m) =>
      m.replace(/<w:r><w:t/g, '<w:r><w:rPr><w:color w:val="FFFFFF"/><w:b/></w:rPr><w:t'),
    );
  }
  if (opts.vAlign) {
    docXml = docXml.replace(/<w:tcPr>/g, `<w:tcPr><w:vAlign w:val="${opts.vAlign}"/>`);
  }
  if (opts.whiteRow1Amount) {
    docXml = docXml.replace('$[[K24]]', '</w:t></w:r><w:r><w:rPr><w:color w:val="FFFFFF"/></w:rPr><w:t>$[[K24]]');
  }
  let pinFields = base.pin.fields;
  if (opts.withSharedSigningBlankToken) {
    docXml = docXml
      .replace('[[K02]]', '[SharedRef]')
      .replace('[[K32]]', '[SharedRef]')
      .replace('[[K35]]', '[SharedRef]');
    pinFields = base.pin.fields.map((f) =>
      f.loc === 'T0.r1.c1#0' || f.loc === 'T4.r1.c1#0' || f.loc === 'T4.r3.c1#0'
        ? { ...f, token: '[SharedRef]' }
        : f,
    );
  }

  const entries: { name: string; content: string | Uint8Array }[] = [];
  if (opts.withHeaderDecoy) {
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
    entries.push({
      name: 'word/header1.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>SYNTHETIC CONTRACT HEADER — REF $4,600.00</w:t></w:r></w:p></w:hdr>`,
    });
  }

  const standardFooterXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> of </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:ftr>`;

  for (const p of parts) {
    if (p.name === 'word/document.xml') entries.push({ name: p.name, content: docXml });
    else if (p.name === 'word/styles.xml') entries.push({ name: p.name, content: stylesXml });
    else if (p.name === '[Content_Types].xml') entries.push({ name: p.name, content: ctXml });
    else if (p.name === 'word/_rels/document.xml.rels') entries.push({ name: p.name, content: relsXml });
    else if (p.name === 'word/footer1.xml' && opts.withStandardPageFooter) entries.push({ name: p.name, content: standardFooterXml });
    else entries.push({ name: p.name, content: extractZipPart(p, codecs) });
  }
  const docxBytes = createDocxZip(entries, codecs);
  return {
    docxBytes,
    pin: { ...base.pin, fields: pinFields, templateSha256: sha256(docxBytes), templateByteLength: docxBytes.byteLength },
  };
}

/** Generate mutated real LibreOffice PDFs from `clean.pdf` (and `sharedPdfPath`) via PyMuPDF to test real-PDF adversarial cases. */
function generateRealPdfMutations(workDir: string, cleanPdfPath: string, sharedPdfPath: string) {
  const py = String.raw`
import os, re, sys, pymupdf

work_dir, clean_path, shared_path = sys.argv[1], sys.argv[2], sys.argv[3]

def save_mut(name, fn, src_path=clean_path):
    doc = pymupdf.open(src_path)
    fn(doc)
    doc.save(os.path.join(work_dir, name))
    doc.close()

def find_rects(page, needle):
    return sorted(page.search_for(needle), key=lambda r: (round(r.y0, 1), round(r.x0, 1)))

# 1. Remove Row 1 $4,600.00 while header, Row 2, and body prose below Table T3 all show $4,600.00
def mut_omitted_row1(doc):
    p = doc[1]
    rects = [r for r in find_rects(p, "$4,600.00") if r.y0 > 100]
    assert len(rects) == 2, f"Expected 2 body $4,600.00, got {len(rects)}"
    p.add_redact_annot(rects[0], fill=(1, 1, 1))
    p.apply_redactions()
    p.insert_text((rects[0].x0, 620), "$4,600.00", fontsize=10.5, fontname="helv", color=(0, 0, 0))
save_mut("mut-omitted-row1-decoys.pdf", mut_omitted_row1)

# 2. Remove LAST Row 3 $2,300.00 and draw decoy $2,300.00 at exact same Column 4 X just below Table T3
def mut_omitted_last_row(doc):
    p = doc[1]
    rects = [r for r in find_rects(p, "$2,300.00") if r.x0 > 400]
    assert len(rects) == 1, f"Expected 1 col4 $2,300.00, got {len(rects)}"
    r3 = rects[0]
    p.add_redact_annot(r3, fill=(1, 1, 1))
    p.apply_redactions()
    # Row 3 scope ends around y=545.2; put decoy immediately below at y=560 at identical x0
    p.insert_text((r3.x0, 560), "$2,300.00", fontsize=10.5, fontname="helv", color=(0, 0, 0))
save_mut("mut-omitted-last-row-decoy.pdf", mut_omitted_last_row)

# 3. Displace Row 2 $4,600.00 horizontally into Column 0 (below Row 2's label, still in Row 2's vertical band)
def mut_col_displaced(doc):
    p = doc[1]
    rects = [r for r in find_rects(p, "$4,600.00") if r.y0 > 100]
    r2 = rects[1]
    p.add_redact_annot(r2, fill=(1, 1, 1))
    p.apply_redactions()
    p.insert_text((60, r2.y1 + 30), "$4,600.00", fontsize=10.5, fontname="helv", color=(0, 0, 0))
save_mut("mut-col-displaced.pdf", mut_col_displaced)

# 4. Occlude black Row 2 $4,600.00 under an opaque white rectangle (text remains in content stream!)
def mut_raster_occluded(doc):
    p = doc[1]
    rects = [r for r in find_rects(p, "$4,600.00") if r.y0 > 100]
    r2 = rects[1]
    p.draw_rect(pymupdf.Rect(r2.x0 - 2, r2.y0 - 2, r2.x1 + 2, r2.y1 + 2), color=(1, 1, 1), fill=(1, 1, 1), overlay=True)
save_mut("mut-raster-occluded.pdf", mut_raster_occluded)

# 5. Redact Row 2 $4,600.00 and re-insert with invisible render_mode=3 (3 Tr)
def mut_invisible_tr3(doc):
    p = doc[1]
    rects = [r for r in find_rects(p, "$4,600.00") if r.y0 > 100]
    r2 = rects[1]
    p.add_redact_annot(r2, fill=(1, 1, 1))
    p.apply_redactions()
    p.insert_text((r2.x0, r2.y1 - 2), "$4,600.00", fontsize=10.5, fontname="helv", render_mode=3)
save_mut("mut-invisible-tr3.pdf", mut_invisible_tr3)

# 6. Redact Row 2 $4,600.00 and re-insert transparent (fill_opacity=0)
def mut_transparent_ca0(doc):
    p = doc[1]
    rects = [r for r in find_rects(p, "$4,600.00") if r.y0 > 100]
    r2 = rects[1]
    p.add_redact_annot(r2, fill=(1, 1, 1))
    p.apply_redactions()
    p.insert_text((r2.x0, r2.y1 - 2), "$4,600.00", fontsize=10.5, fontname="helv", color=(0, 0, 0), fill_opacity=0.0)
save_mut("mut-transparent-ca0.pdf", mut_transparent_ca0)

# 7. Redact Row 2 $4,600.00 and re-insert off-page below MediaBox (y=810)
def mut_off_page(doc):
    p = doc[1]
    rects = [r for r in find_rects(p, "$4,600.00") if r.y0 > 100]
    r2 = rects[1]
    p.add_redact_annot(r2, fill=(1, 1, 1))
    p.apply_redactions()
    p.insert_text((r2.x0, 810), "$4,600.00", fontsize=10.5, fontname="helv", color=(0, 0, 0))
save_mut("mut-off-page.pdf", mut_off_page)

# 8. Rasterize real LibreOffice clean.pdf to image-only US Letter PDF (zero extractable text)
src = pymupdf.open(clean_path)
img_doc = pymupdf.open()
for page in src:
    pix = page.get_pixmap(dpi=96, alpha=False)
    np = img_doc.new_page(width=612, height=792)
    np.insert_image(pymupdf.Rect(0, 0, 612, 792), stream=pix.tobytes("png"))
img_doc.save(os.path.join(work_dir, "mut-rasterized-image-only.pdf"), deflate=True)
img_doc.close()
src.close()

# 9. Strip /ToUnicode from embedded subset fonts in real LibreOffice PDF
doc_tu = pymupdf.open(clean_path)
stripped = 0
seen_xrefs = set()
for page in doc_tu:
    for f in page.get_fonts(full=True):
        xref = f[0]
        if xref in seen_xrefs:
            continue
        seen_xrefs.add(xref)
        obj_str = doc_tu.xref_object(xref)
        if "/ToUnicode" in obj_str:
            cleaned = re.sub(r"/ToUnicode\s+\d+\s+\d+\s+R", "", obj_str)
            doc_tu.update_object(xref, cleaned)
            stripped += 1
assert stripped > 0, "Expected at least one embedded font with /ToUnicode"
doc_tu.save(os.path.join(work_dir, "mut-stripped-tounicode.pdf"))
doc_tu.close()

# 10. H1: Inject an extra visible clause with a decoy dollar amount into clean.pdf without removing any expected content
def mut_extra_visible_clause(doc):
    p = doc[0]
    p.insert_text((54, 650), "Owner shall instead pay $5,000.00.", fontsize=10.5, fontname="helv", color=(0, 0, 0))
save_mut("mut-extra-visible-clause.pdf", mut_extra_visible_clause)

# 11. H1: Inject an extra visible row amount below Table T3 on page 2 without removing any expected content
def mut_extra_visible_row(doc):
    p = doc[1]
    p.insert_text((54, 620), "Extra Allowance", fontsize=10.5, fontname="helv", color=(0, 0, 0))
    p.insert_text((454, 620), "$9,999.00", fontsize=10.5, fontname="helv", color=(0, 0, 0))
save_mut("mut-extra-visible-row.pdf", mut_extra_visible_row)

# 12. H1 residual (R1): Tiny readable extra text (microscopic: 3.8 pt < 4.0 pt)
def mut_h1_microscopic(doc):
    p = doc[0]
    p.insert_text((54, 650), "Owner shall instead pay $5,000.00.", fontsize=3.8, fontname="helv", color=(0, 0, 0))
save_mut("mut-h1-microscopic.pdf", mut_h1_microscopic)

# 13. H1 residual (R1): Extra readable text near the page bottom (below_printable_body: y1 > 774)
def mut_h1_below_printable_body(doc):
    p = doc[0]
    p.insert_text((54, 786), "Owner shall instead pay $5,000.00.", fontsize=7.0, fontname="helv", color=(0, 0, 0))
save_mut("mut-h1-below-printable-body.pdf", mut_h1_below_printable_body)

# 14. H1 residual (R1): Extra partially clipped text (clip rectangle trims > 1.5 pt off bottom of bbox while text stays readable)
def mut_h1_partially_clipped(doc):
    p = doc[0]
    src_clip = pymupdf.open()
    sp = src_clip.new_page(width=240, height=11)
    sp.insert_text((4, 10.5), "Owner shall instead pay $5,000.00.", fontsize=10.5, fontname="helv", color=(0, 0, 0))
    p.show_pdf_page(pymupdf.Rect(50, 638, 290, 649), src_clip, 0, clip=pymupdf.Rect(0, 0, 240, 11))
    src_clip.close()
save_mut("mut-h1-partially-clipped.pdf", mut_h1_partially_clipped)

# 15. H1 residual (R1): Extra partly off-page text (crosses right edge past 612 pt while still visible on page)
def mut_h1_partly_off_page(doc):
    p = doc[0]
    p.insert_text((510, 650), "Owner shall instead pay $5,000.00.", fontsize=10.5, fontname="helv", color=(0, 0, 0))
save_mut("mut-h1-partly-off-page.pdf", mut_h1_partly_off_page)

# 16. Shared token: duplicate [SharedRef] injected on page 1 outside the allowed leave_untouched place
def mut_shared_extra_dup(doc):
    p = doc[0]
    p.insert_text((420, 650), "[SharedRef]", fontsize=10.5, fontname="helv", color=(0, 0, 0))
save_mut("mut-shared-extra-dup.pdf", mut_shared_extra_dup, src_path=shared_path)

# 17. Shared token: all-replaced marker [[K03]] leaked onto page 1 still fails with unreplaced_template_token
def mut_shared_nonshared_leaked(doc):
    p = doc[0]
    p.insert_text((420, 650), "[[K03]]", fontsize=10.5, fontname="helv", color=(0, 0, 0))
save_mut("mut-shared-nonshared-leaked.pdf", mut_shared_nonshared_leaked, src_path=shared_path)
`;
  const res = spawnSync('python', ['-c', py, workDir, cleanPdfPath, sharedPdfPath], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`Failed to generate real PDF mutations: ${res.stdout}\n${res.stderr}`);
  }
}

type QualResult = { id: string; expected: 'PASS' | 'FAIL'; actual: 'PASS' | 'FAIL'; detail: string; ms: number };

async function main() {
  const imageId = assertPinnedImageAvailable();
  const workDir = mkdtempSync(join(tmpdir(), 'projects-completeness-qual-'));
  const results: QualResult[] = [];
  try {
    const { snapshot, accepted, proposal, packet } = buildEstimateAndProposal();
    const baseInputs = {
      ...syntheticExplicitInputs(),
      'client.name': 'Jordan & Casey Sample',
      'contractor.legalName': syntheticContractBusiness.name,
      'site.location': '100 Example Lane, Sampletown',
      'allowances.row1.item': '200.1 Flooring Package',
      'allowances.row1.scope': 'Install engineered oak finish flooring across main living area and hallways, including underlayment, transitions, and trim.',
      'allowances.row1.markup': '15%',
      'allowances.row2.item': '200.2 Lighting Fixtures',
      'allowances.row2.scope': 'Supply and install interior and exterior decorative lighting fixtures per fixture schedule.',
      'allowances.row2.markup': '15%',
      'allowances.row3.item': '300.1 Appliance Suite',
      'allowances.row3.scope': 'Supply and install kitchen range, hood, dishwasher, and refrigerator.',
      'allowances.row3.markup': '15%',
    };

    const prepareDocx = (name: string, variant: ReturnType<typeof buildTemplateVariant>, overrides: Record<string, string> = {}) => {
      const report = resolveOriginalTemplatePlaces({
        pin: variant.pin,
        accepted,
        acceptedSnapshot: snapshot,
        proposal,
        business: syntheticContractBusiness,
        acceptedDate: '2026-12-08',
        generationDate: '2026-12-08',
        explicitInputs: { ...baseInputs, ...overrides },
        cancellationNoticeApplies: false,
      });
      assert.equal(report.customerReady, true, `${name} not ready: ${report.issues.join('; ')}`);
      const filled = fillOriginalContractDocx(variant.docxBytes, variant.pin, report, codecs);
      const binding: OriginalTemplateBindingIdentity = {
        schema: originalContractBindingSchema,
        jobId: snapshot.jobId,
        estimateRevision: accepted.estimateRevision,
        packetDigest: packet.digest,
        proposalPaper: { sha256: 'a'.repeat(64), previewSha256: 'b'.repeat(64) },
        templateId: variant.pin.templateId ?? 'sample-remodel-contract-v1',
        templateSha256: variant.pin.templateSha256,
        pinDigest: originalTemplatePinDigest(variant.pin),
        filledDocxSha256: filled.sha256,
        projectName: packet.siteLabel,
        resolvedValues: report.resolvedValues,
        cancellationNoticeApplies: false,
        proofOptions: report.proofOptions,
        noticeForm: { formNumber: 'F625-030-000', revision: '06-2025', state: 'verified', sha256: 'd'.repeat(64) },
      };
      writeFileSync(join(workDir, `${name}.docx`), filled.docxBytes);
      return { name, pin: variant.pin, report, filled, binding, bindingDigest: originalTemplateBindingDigest(binding) };
    };

    const cleanTpl = buildTemplateVariant({ withHeaderDecoy: true, withStandardPageFooter: true, cantSplit: true });
    const exactClipTpl = buildTemplateVariant({ withHeaderDecoy: true, withStandardPageFooter: true, cantSplit: true, exactRowHeight: true });
    const darkSerifTpl = buildTemplateVariant({ darkHeader: true, withStandardPageFooter: true, fontFamily: 'Caladea' });
    const whiteAmtTpl = buildTemplateVariant({ withHeaderDecoy: true, withStandardPageFooter: true, whiteRow1Amount: true });
    const bottomAlignTpl = buildTemplateVariant({ vAlign: 'bottom', withStandardPageFooter: true });
    const sharedTokTpl = buildTemplateVariant({ withHeaderDecoy: true, withStandardPageFooter: true, cantSplit: true, withSharedSigningBlankToken: true });

    const tallLines = Array.from({ length: 65 }, (_, i) => `Spec line ${String(i + 1).padStart(2, '0')} — finish flooring detail`).join('\n');
    const cClean = prepareDocx('lo-clean', cleanTpl);
    const cOvertall = prepareDocx('lo-overtall-cantsplit', cleanTpl, { 'allowances.row1.scope': tallLines });
    const cExactClip = prepareDocx('lo-exact-height-clip', exactClipTpl, { 'allowances.row1.scope': 'Line 1 visible\nLine 2 visible\nLine 3 clipped\nLine 4 clipped\nLine 5 clipped\nLine 6 clipped\nLine 7 clipped' });
    const cDarkSerif = prepareDocx('lo-dark-header-serif', darkSerifTpl);
    const cWhiteAmt = prepareDocx('lo-white-on-white-amount', whiteAmtTpl);
    const cBottomTall = prepareDocx('lo-valign-bottom-overtall', bottomAlignTpl, { 'allowances.row1.scope': tallLines });
    const cShared = prepareDocx('lo-shared-token', sharedTokTpl);

    // Convert all 7 real DOCX cases in one-shot --network none pinned LibreOffice container.
    convertDocxBatchInPinnedContainer(workDir, [
      'lo-clean.docx',
      'lo-overtall-cantsplit.docx',
      'lo-exact-height-clip.docx',
      'lo-dark-header-serif.docx',
      'lo-white-on-white-amount.docx',
      'lo-valign-bottom-overtall.docx',
      'lo-shared-token.docx',
    ]);

    // Second independent conversion of the exact same filled DOCX into a subdirectory (produces non-identical PDF bytes).
    const rerenderDir = join(workDir, 'rerender');
    mkdirSync(rerenderDir, { recursive: true });
    writeFileSync(join(rerenderDir, 'lo-clean.docx'), cClean.filled.docxBytes);
    // Sleep-free distinct second run (LibreOffice emits fresh CreationDate / trailer ID across runs).
    convertDocxBatchInPinnedContainer(rerenderDir, ['lo-clean.docx']);

    // Mutate the real LibreOffice lo-clean.pdf and lo-shared-token.pdf for adversarial real-PDF regression checks.
    generateRealPdfMutations(workDir, join(workDir, 'lo-clean.pdf'), join(workDir, 'lo-shared-token.pdf'));

    const qualOverrideAdapter = createTrustedPdfEvidenceAdapter<{
      version: string;
      capabilities: RenderedPdfTextEvidence['capabilities'];
      pages: readonly PdfEvidencePage[];
      renderedPdfSha256?: string;
    }>({
      name: 'pymupdf',
      extractRaw(_bytes, o) {
        return o!;
      },
    });

    const runCase = (
      id: string,
      expected: 'PASS' | 'FAIL',
      ctx: ReturnType<typeof prepareDocx>,
      pdfPath: string,
      opts?: {
        expectedCode?: string;
        expectedReasons?: readonly string[];
        rejectSplitCantSplitRows?: boolean;
        overrideBindingDigest?: string;
        overrideDocxBytes?: Uint8Array;
        overrideEvidence?: (ev: ServerOwnedPdfTextEvidence, pdfBytes: Uint8Array) => ServerOwnedPdfTextEvidence;
      },
    ) => {
      const pdfBytes = new Uint8Array(readFileSync(pdfPath));
      const baseEv = extractPdfTextEvidenceWithMuPdf(pdfBytes);
      const evidence = opts?.overrideEvidence ? opts.overrideEvidence(baseEv, pdfBytes) : baseEv;
      const t0 = performance.now();
      try {
        const receipt = verifyRenderedContractCompleteness({
          filledDocxBytes: opts?.overrideDocxBytes ?? ctx.filled.docxBytes,
          pin: ctx.pin,
          report: ctx.report,
          renderedPdfBytes: pdfBytes,
          evidence,
          codecs,
          binding: ctx.binding,
          bindingDigest: opts?.overrideBindingDigest ?? ctx.bindingDigest,
          options: {
            requireRasterVisibility: true,
            allowedExtractors: [{ name: 'pymupdf' }],
            ...(opts?.rejectSplitCantSplitRows ? { rejectSplitCantSplitRows: true } : {}),
          },
        });
        const ms = Math.round((performance.now() - t0) * 10) / 10;
        assert.equal(expected, 'PASS', `${id}: expected FAIL but got PASS`);
        results.push({
          id,
          expected,
          actual: 'PASS',
          detail: `pages=${receipt.pageCount} rows=${receipt.rowsVerified} lines=${receipt.linesVerified} hfIsolated=${receipt.headerFooterLinesIsolated} splitCantSplit=${receipt.splitCantSplitRows.length} pdfSha=${receipt.renderedPdfSha256.slice(0, 12)}`,
          ms,
        });
      } catch (err) {
        const ms = Math.round((performance.now() - t0) * 10) / 10;
        assert.equal(expected, 'FAIL', `${id}: expected PASS but threw ${err instanceof Error ? err.message : String(err)}`);
        assert.ok(err instanceof RenderedContractCompletenessError, `${id}: unexpected non-completeness error: ${String(err)}`);
        if (opts?.expectedCode) assert.equal(err.code, opts.expectedCode, `${id}: wrong code ${err.code}`);
        if (opts?.expectedReasons) assert.ok(opts.expectedReasons.includes(err.reason), `${id}: unexpected reason ${err.reason} (expected ${opts.expectedReasons.join('|')})`);
        results.push({
          id,
          expected,
          actual: 'FAIL',
          detail: `${err.code} (${err.reason}): ${err.message}`,
          ms,
        });
      }
    };

    // Real LibreOffice PASS cases
    runCase('lo_pass_clean', 'PASS', cClean, join(workDir, 'lo-clean.pdf'));
    const cleanSha1 = sha256(new Uint8Array(readFileSync(join(workDir, 'lo-clean.pdf'))));
    const cleanSha2 = sha256(new Uint8Array(readFileSync(join(rerenderDir, 'lo-clean.pdf'))));
    runCase('lo_pass_rerender_same_docx', 'PASS', cClean, join(rerenderDir, 'lo-clean.pdf'));
    runCase('lo_pass_dark_header_serif', 'PASS', cDarkSerif, join(workDir, 'lo-dark-header-serif.pdf'));
    runCase('lo_pass_overtall_cantsplit_split', 'PASS', cOvertall, join(workDir, 'lo-overtall-cantsplit.pdf'));
    runCase('lo_fail_overtall_cantsplit_strict', 'FAIL', cOvertall, join(workDir, 'lo-overtall-cantsplit.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['unsplittable_row_spilled'],
      rejectSplitCantSplitRows: true,
    });
    runCase('lo_pass_valign_bottom_overtall', 'PASS', cBottomTall, join(workDir, 'lo-valign-bottom-overtall.pdf'));

    // Real LibreOffice FAIL cases (genuine LibreOffice clipping & hidden text)
    runCase('lo_fail_exact_height_clip', 'FAIL', cExactClip, join(workDir, 'lo-exact-height-clip.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['clipped'],
    });
    runCase('lo_fail_white_on_white_amount', 'FAIL', cWhiteAmt, join(workDir, 'lo-white-on-white-amount.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['hidden_in_raster', 'white_on_white'],
    });

    // Real LibreOffice PDF mutation FAIL cases
    runCase('mut_fail_omitted_row1_decoys', 'FAIL', cClean, join(workDir, 'mut-omitted-row1-decoys.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['row_vertical_displaced'],
    });
    runCase('mut_fail_omitted_last_row_decoy', 'FAIL', cClean, join(workDir, 'mut-omitted-last-row-decoy.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['row_vertical_displaced'],
    });
    runCase('mut_fail_column_displaced', 'FAIL', cClean, join(workDir, 'mut-col-displaced.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['column_displaced'],
    });
    runCase('mut_fail_raster_occluded_white_box', 'FAIL', cClean, join(workDir, 'mut-raster-occluded.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['hidden_in_raster'],
    });
    runCase('mut_fail_invisible_tr3', 'FAIL', cClean, join(workDir, 'mut-invisible-tr3.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['invisible_render_mode', 'hidden_in_raster'],
    });
    runCase('mut_fail_transparent_ca0', 'FAIL', cClean, join(workDir, 'mut-transparent-ca0.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['transparent', 'hidden_in_raster'],
    });
    runCase('mut_fail_off_page', 'FAIL', cClean, join(workDir, 'mut-off-page.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['off_page', 'content_omitted'],
    });
    runCase('mut_fail_rasterized_image_only', 'FAIL', cClean, join(workDir, 'mut-rasterized-image-only.pdf'), {
      expectedCode: 'rendered_agreement_pdf_unverifiable',
      expectedReasons: ['no_extractable_text'],
    });
    runCase('mut_fail_stripped_tounicode', 'FAIL', cClean, join(workDir, 'mut-stripped-tounicode.pdf'), {
      expectedCode: 'rendered_agreement_pdf_unverifiable',
      expectedReasons: ['unsupported_pdf_feature', 'unmapped_font_glyphs'],
    });
    runCase('mut_fail_clip_unaware_evidence', 'FAIL', cClean, join(workDir, 'lo-clean.pdf'), {
      expectedCode: 'unsupported_extraction_evidence',
      expectedReasons: ['clip_unaware_extractor'],
      overrideEvidence: (ev, pdfBytes) => qualOverrideAdapter.extract(pdfBytes, {
        version: ev.extractor.version,
        capabilities: { ...ev.capabilities, clipAware: false },
        pages: ev.pages,
      }),
    });
    runCase('mut_fail_pdf_digest_mismatch', 'FAIL', cClean, join(workDir, 'lo-clean.pdf'), {
      expectedCode: 'pdf_digest_mismatch',
      expectedReasons: ['pdf_digest_mismatch'],
      overrideEvidence: (ev, pdfBytes) => qualOverrideAdapter.extract(pdfBytes, {
        version: ev.extractor.version,
        capabilities: ev.capabilities,
        pages: ev.pages,
        renderedPdfSha256: '0'.repeat(64),
      }),
    });

    // H1–H4 real-PDF qualification controls
    runCase('mut_fail_h1_extra_visible_clause', 'FAIL', cClean, join(workDir, 'mut-extra-visible-clause.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['unexpected_visible_content'],
    });
    runCase('mut_fail_h1_extra_visible_row', 'FAIL', cClean, join(workDir, 'mut-extra-visible-row.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['unexpected_visible_content'],
    });
    runCase('mut_fail_h1_r1_microscopic_extra', 'FAIL', cClean, join(workDir, 'mut-h1-microscopic.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['unexpected_visible_content'],
    });
    runCase('mut_fail_h1_r1_below_printable_body_extra', 'FAIL', cClean, join(workDir, 'mut-h1-below-printable-body.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['unexpected_visible_content'],
    });
    runCase('mut_fail_h1_r1_partially_clipped_extra', 'FAIL', cClean, join(workDir, 'mut-h1-partially-clipped.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['unexpected_visible_content'],
    });
    runCase('mut_fail_h1_r1_partly_off_page_extra', 'FAIL', cClean, join(workDir, 'mut-h1-partly-off-page.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['unexpected_visible_content'],
    });
    const sdtCtx = (() => {
      const baseParts = readDocxZip(cClean.filled.docxBytes);
      const utf8 = new TextDecoder('utf-8');
      const docXml = utf8.decode(extractZipPart(baseParts.find((p) => p.name === 'word/document.xml')!, codecs));
      const p5Re = /<w:p>(?:(?!<\/w:p>)[^])*?General sample clause P5 for synthetic fixture testing\.(?:(?!<\/w:p>)[^])*?<\/w:p>/;
      const mutatedXml = docXml.replace(p5Re, (m) => `<w:sdt><w:sdtContent>${m}</w:sdtContent></w:sdt>`);
      const sdtBytes = createDocxZip(baseParts.map((p) => ({ name: p.name, content: p.name === 'word/document.xml' ? mutatedXml : extractZipPart(p, codecs) })), codecs);
      const sdtBinding: OriginalTemplateBindingIdentity = { ...cClean.binding, filledDocxSha256: sha256(sdtBytes) };
      return {
        ...cClean,
        filled: { ...cClean.filled, docxBytes: sdtBytes, sha256: sha256(sdtBytes) },
        binding: sdtBinding,
        bindingDigest: originalTemplateBindingDigest(sdtBinding),
      };
    })();
    runCase('mut_fail_h2_body_sdt_structure', 'FAIL', sdtCtx, join(workDir, 'lo-clean.pdf'), {
      expectedCode: 'rendered_agreement_pdf_unverifiable',
      expectedReasons: ['unsupported_template_structure'],
    });
    runCase('mut_fail_h3_binding_digest_mismatch', 'FAIL', cClean, join(workDir, 'lo-clean.pdf'), {
      expectedCode: 'docx_digest_mismatch',
      expectedReasons: ['binding_digest_mismatch'],
      overrideBindingDigest: 'e'.repeat(64),
    });
    runCase('mut_fail_h4_unsealed_caller_evidence', 'FAIL', cClean, join(workDir, 'lo-clean.pdf'), {
      expectedCode: 'unsupported_extraction_evidence',
      expectedReasons: ['untrusted_extractor'],
      overrideEvidence: (ev) => JSON.parse(JSON.stringify(ev)) as ServerOwnedPdfTextEvidence,
    });
    runCase('mut_fail_h4_bare_spans_evidence', 'FAIL', cClean, join(workDir, 'lo-clean.pdf'), {
      expectedCode: 'unsupported_extraction_evidence',
      expectedReasons: ['malformed_evidence_span'],
      overrideEvidence: (ev, pdfBytes) => qualOverrideAdapter.extract(pdfBytes, {
        version: ev.extractor.version,
        capabilities: ev.capabilities,
        pages: ev.pages.map((p) => ({
          ...p,
          spans: p.spans.map((sp) => ({ text: sp.text, bbox: sp.bbox, fontSizePt: sp.fontSizePt }) as unknown as PdfEvidenceSpan),
        })),
      }),
    });

    // Shared signing-blank marker real-PDF qualification controls
    runCase('lo_pass_shared_token_leave_untouched', 'PASS', cShared, join(workDir, 'lo-shared-token.pdf'));
    runCase('mut_fail_shared_token_extra_duplicate', 'FAIL', cShared, join(workDir, 'mut-shared-extra-dup.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['unexpected_visible_content'],
    });
    runCase('mut_fail_shared_nonshared_token_leaked', 'FAIL', cShared, join(workDir, 'mut-shared-nonshared-leaked.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['unreplaced_template_token'],
    });
    const sharedUnfilledDocxCtx = (() => {
      const baseParts = readDocxZip(cShared.filled.docxBytes);
      const utf8 = new TextDecoder('utf-8');
      const docXml = utf8.decode(extractZipPart(baseParts.find((p) => p.name === 'word/document.xml')!, codecs));
      const mutatedXml = docXml.replace('Jordan &amp; Casey Sample', '[SharedRef]');
      assert.notEqual(mutatedXml, docXml);
      const badBytes = createDocxZip(baseParts.map((p) => ({ name: p.name, content: p.name === 'word/document.xml' ? mutatedXml : extractZipPart(p, codecs) })), codecs);
      const badBinding: OriginalTemplateBindingIdentity = { ...cShared.binding, filledDocxSha256: sha256(badBytes) };
      return {
        ...cShared,
        filled: { ...cShared.filled, docxBytes: badBytes, sha256: sha256(badBytes) },
        binding: badBinding,
        bindingDigest: originalTemplateBindingDigest(badBinding),
      };
    })();
    runCase('mut_fail_shared_token_unfilled_required_docx', 'FAIL', sharedUnfilledDocxCtx, join(workDir, 'lo-shared-token.pdf'), {
      expectedCode: 'rendered_agreement_pdf_incomplete',
      expectedReasons: ['unreplaced_template_token'],
    });

    // Direct server Keep refusal check with the real, 100%-complete LibreOffice PDF!
    const snapshotDir = (directory: string, prefix = ''): Record<string, string> => {
      const out: Record<string, string> = {};
      if (!existsSync(directory)) return out;
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = join(directory, entry.name);
        if (entry.isDirectory()) Object.assign(out, snapshotDir(full, rel));
        else out[rel] = sha256(new Uint8Array(readFileSync(full)));
      }
      return out;
    };
    const cleanups: (() => void)[] = [];
    const formPin = pinSyntheticNoticeForm({ after: (fn) => cleanups.push(fn) });
    try {
      const storeDir = join(workDir, 'disposable-store');
      mkdirSync(storeDir, { recursive: true });
      const store = createJobStore(storeDir);
      const actor = { kind: 'agent', label: 'Live completeness qualification' } as const;
      const call = (name: string, input: Record<string, unknown> = {}) =>
        runOperation(store, name, input, actor, () => '2026-12-08T01:00:00.000Z', () => '2026-12-08');
      const ok = <T>(ans: OperationAnswer): T => {
        if (!ans.ok) throw new Error(`${ans.operation}: ${ans.error.code} ${ans.error.message}`);
        return ans.result as T;
      };
      const settings = ok<{ revision: number }>(call('billing.get_settings'));
      ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'q-biz', business: syntheticContractBusiness }));
      const { terms, defectNotice } = syntheticContractWording;
      ok(call('documents.load_wording', {
        baseRevision: 1,
        requestId: 'q-wording',
        pack: {
          schema: 'wording-pack/v1',
          source: 'qual',
          sample: false,
          papers: {
            'contract.terms': { body: terms.body },
            'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
          },
        },
      }));
      ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
      const templateId = cClean.pin.templateId ?? 'sample-remodel-contract-v1';
      ok(call('documents.load_contract_template', {
        templateId,
        pin: cClean.pin,
        docxBase64: Buffer.from(cleanTpl.docxBytes).toString('base64'),
      }));
      const jobId = 'QUAL-KEEP-REFUSAL';
      ok(call('job.create', { jobId, customerName: 'Jordan & Casey Sample', siteLabel: '100 Example Lane, Sampletown' }));
      let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'q-start' })).revision;
      rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'q-tax', taxRateBps: 850 })).revision;
      const estimate = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
      for (const [idx, row] of estimate.rows.filter((r) => r.kind === 'line').entries()) {
        rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q-qty-${idx}`, lineId: row.lineId, quantity: 1 })).revision;
      }
      const acc = ok<{ revision: number }>(call('estimate.accept', { jobId, estimateRevision: rev, requestId: 'q-acc' }));
      const lock = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId }));
      const keepInputs = { ...baseInputs, 'site.location': '100 Example Lane, Sampletown', 'allowances.row1.item': 'None', 'allowances.row1.scope': 'N/A', 'allowances.row1.markup': 'N/A' };
      const prev = ok<{ originalTemplate: { bindingDigest: string; keepEligible: boolean; pdfVerification: string } }>(call('paper.contract', {
        jobId,
        preview: true,
        templateId,
        templateInputs: keepInputs,
        cancellationNoticeApplies: false,
      }));
      const diskBefore = snapshotDir(storeDir);
      const realPdfBase64 = readFileSync(join(workDir, 'lo-clean.pdf')).toString('base64');
      const keepAns = call('contract.keep_paper', {
        requestId: 'q-keep',
        jobId,
        baseRevision: acc.revision,
        estimateRevision: rev,
        packetDigest: lock.packet.digest,
        templateId,
        templateInputs: keepInputs,
        cancellationNoticeApplies: false,
        renderedAgreementPdfBase64: realPdfBase64,
        renderedAgreementBindingDigest: prev.originalTemplate.bindingDigest,
      });
      assert.equal(keepAns.ok, false);
      if (!keepAns.ok) {
        assert.equal(httpStatus(keepAns), 422);
        assert.equal(keepAns.error.code, 'rendered_agreement_pdf_unverified');
        assert.equal(keepAns.error.details?.reason, 'untrusted_manual_pdf');
      }
      assert.deepEqual(snapshotDir(storeDir), diskBefore);
      results.push({
        id: 'server_keep_refusal_real_pdf',
        expected: 'FAIL',
        actual: 'FAIL',
        detail: 'HTTP 422 rendered_agreement_pdf_unverified (untrusted_manual_pdf), zero writes',
        ms: 0,
      });
    } finally {
      for (const fn of cleanups) fn();
    }

    console.log(JSON.stringify({
      pinnedImageTag,
      pinnedImageId: imageId,
      nonIdenticalRerenderDistinctPdfBytes: cleanSha1 !== cleanSha2,
      cleanPdfSha1: cleanSha1.slice(0, 12),
      cleanPdfSha2: cleanSha2.slice(0, 12),
      passedCount: results.length,
      results,
    }, null, 2));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
