/**
 * Local qualification-only PDF text evidence adapter built on PyMuPDF (MuPDF C engine).
 *
 * IMPORTANT: PyMuPDF is licensed under AGPL-3.0 (or a commercial Artifex license) and shells out
 * to a local Python runtime. It is confined strictly to `checks/` as a local qualification control
 * and is NOT a production or hosted extractor choice.
 *
 * Produces a sealed `ServerOwnedPdfTextEvidence` (`rendered-pdf-text-evidence/v1`) bound to exact
 * PDF bytes via `createTrustedPdfEvidenceAdapter` using four independent signals from MuPDF:
 * 1. Clip-aware text & exact per-character/word bounding boxes (`get_text("rawdict")` with `TEXT_MEDIABOX_CLIP`).
 * 2. Graphics-state & glyph-mapping trace (`get_texttrace()` for `3 Tr` invisible text, opacity, and `0xFFFD` unmapped glyphs)
 *    plus explicit font-dictionary `/ToUnicode` check for `/Type0` `/Identity-H`/`/Identity-V` fonts.
 * 3. Active vector clip-path geometry (`get_drawings(extended=True)` clip scissors) + unclipped diff (`flags=0`)
 *    to detect both fully clipped and partially clipped text (such as fixed-height table cell overflow).
 * 4. Independent 144 DPI raster rendering (`get_pixmap`) to verify visible ink contrast on every span
 *    (catching white-on-white, transparent, invisible, and occluded text while passing white text on dark banners).
 */

import { spawnSync } from 'node:child_process';
import {
  createTrustedPdfEvidenceAdapter,
  type PdfEvidencePage,
  type ServerOwnedPdfTextEvidence,
} from '../src/documents/rendered-contract-completeness.ts';

const pythonExtractorScript = String.raw`
import json
import sys
import pymupdf

pymupdf.TOOLS.mupdf_display_errors(False)
pdf_bytes = sys.stdin.buffer.read()

try:
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
except Exception as exc:
    print(json.dumps({"error": f"Failed to open PDF: {exc}"}))
    sys.exit(2)

if doc.is_encrypted:
    print(json.dumps({"error": "Encrypted PDFs are not supported."}))
    sys.exit(2)

def rect_obj(r):
    return {
        "x0": round(float(r[0]), 3),
        "y0": round(float(r[1]), 3),
        "x1": round(float(r[2]), 3),
        "y1": round(float(r[3]), 3),
    }

def luminance(color_tuple):
    if not color_tuple:
        return 0.0
    if len(color_tuple) == 1:
        return float(color_tuple[0])
    if len(color_tuple) >= 3:
        r, g, b = float(color_tuple[0]), float(color_tuple[1]), float(color_tuple[2])
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    return 0.0

def color_int_to_rgb(c_int):
    r = ((c_int >> 16) & 0xFF) / 255.0
    g = ((c_int >> 8) & 0xFF) / 255.0
    b = (c_int & 0xFF) / 255.0
    return (r, g, b)

def measure_raster_visibility(pix, bbox, scale):
    x0 = max(0, int(bbox[0] * scale))
    y0 = max(0, int(bbox[1] * scale))
    x1 = min(pix.width, int(bbox[2] * scale) + 1)
    y1 = min(pix.height, int(bbox[3] * scale) + 1)
    if x1 <= x0 or y1 <= y0:
        return False
    n = pix.n
    samples = pix.samples
    stride = pix.stride

    # Sample background pixels along a 1px ring around the span (using median per channel to ignore nearby borders).
    bx0, by0 = max(0, x0 - 2), max(0, y0 - 2)
    bx1, by1 = min(pix.width - 1, x1 + 1), min(pix.height - 1, y1 + 1)
    ring_r, ring_g, ring_b = [], [], []
    step_x = max(1, (bx1 - bx0) // 8)
    for x in range(bx0, bx1 + 1, step_x):
        for y in (by0, by1):
            off = y * stride + x * n
            ring_r.append(samples[off])
            ring_g.append(samples[off + 1])
            ring_b.append(samples[off + 2])
    for y in (by0, (by0 + by1) // 2, by1):
        for x in (bx0, bx1):
            off = y * stride + x * n
            ring_r.append(samples[off])
            ring_g.append(samples[off + 1])
            ring_b.append(samples[off + 2])
    ring_r.sort()
    ring_g.sort()
    ring_b.sort()
    mid = len(ring_r) // 2
    bg_r, bg_g, bg_b = ring_r[mid], ring_g[mid], ring_b[mid]

    contrasting = 0
    for y in range(y0, y1):
        row_off = y * stride
        for x in range(x0, x1):
            off = row_off + x * n
            d = max(abs(samples[off] - bg_r), abs(samples[off + 1] - bg_g), abs(samples[off + 2] - bg_b))
            if d > 22:
                contrasting += 1
                if contrasting >= 3:
                    return True
    return False

def span_words_from_chars(chars):
    words = []
    cur_text = []
    cur_rect = None
    for ch in chars:
        c = ch.get("c", "")
        if not c or c.isspace():
            if cur_text and cur_rect is not None:
                words.append({"text": "".join(cur_text), "bbox": rect_obj(cur_rect)})
                cur_text = []
                cur_rect = None
            continue
        cb = pymupdf.Rect(ch["bbox"])
        cur_text.append(c)
        cur_rect = cb if cur_rect is None else (cur_rect | cb)
    if cur_text and cur_rect is not None:
        words.append({"text": "".join(cur_text), "bbox": rect_obj(cur_rect)})
    return words

dpi = 144
scale = dpi / 72.0
pages_out = []

for page_index, page in enumerate(doc):
    rect = page.rect
    unsupported = []
    unmapped_glyphs = 0

    # Check font dictionaries for subset/CID fonts lacking /ToUnicode (and lacking standard /Encoding for simple fonts)
    for f in page.get_fonts(full=True):
        xref = f[0]
        if xref and xref > 0:
            obj_str = doc.xref_object(xref)
            is_unmapped_type0 = "/Type0" in obj_str and ("/Identity-H" in obj_str or "/Identity-V" in obj_str) and "/ToUnicode" not in obj_str
            is_unmapped_subset_simple = ("/TrueType" in obj_str or "/Type1" in obj_str) and "+" in (f[3] or "") and "/ToUnicode" not in obj_str and "/Encoding" not in obj_str
            if is_unmapped_type0 or is_unmapped_subset_simple:
                if "font_missing_tounicode" not in unsupported:
                    unsupported.append("font_missing_tounicode")

    # Independent raster render for visibility verification
    pix = page.get_pixmap(dpi=dpi, alpha=False)

    # Collect non-full-page vector clip scissors
    drawings = page.get_drawings(extended=True)
    clip_rects = []
    for d in drawings:
        if d.get("type") == "clip":
            sc = pymupdf.Rect(d["scissor"])
            if sc.x0 > 1.5 or sc.y0 > 1.5 or sc.x1 < rect.width - 1.5 or sc.y1 < rect.height - 1.5:
                if sc.width > 1.0 and sc.height > 1.0:
                    clip_rects.append(sc)

    # Graphics-state trace for Tr=3, opacity, and unmapped glyph count
    traces = page.get_texttrace()
    trace_entries = []
    for tr in traces:
        chars = tr.get("chars", [])
        non_ws = 0
        for ch in chars:
            cp = ch[0]
            if cp < 0 or cp == 0xFFFD:
                unmapped_glyphs += 1
            elif not chr(cp).isspace():
                non_ws += 1
        if non_ws == 0 and len(chars) == 0:
            continue
        tb = pymupdf.Rect(tr["bbox"])
        trace_entries.append({
            "rect": tb,
            "type": int(tr.get("type", 0)),
            "opacity": float(tr.get("opacity", 1.0)),
            "lum": luminance(tr.get("color", (0.0, 0.0, 0.0))),
            "size": float(tr.get("size", 0.0)),
        })

    # Clip-aware structured extraction (default flags + MEDIABOX_CLIP)
    clip_flags = pymupdf.TEXTFLAGS_RAWDICT | pymupdf.TEXT_MEDIABOX_CLIP
    raw_clipped = page.get_text("rawdict", flags=clip_flags)
    spans_out = []
    clipped_keys = set()

    for block in raw_clipped.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            for sp in line.get("spans", []):
                chars = sp.get("chars", [])
                text = "".join(ch.get("c", "") for ch in chars)
                if not text.strip():
                    continue
                for ch in chars:
                    c = ch.get("c", "")
                    if c == "\ufffd":
                        unmapped_glyphs += 1

                sb = pymupdf.Rect(sp["bbox"])
                clipped_keys.add((text.strip(), round(sb.x0, 1), round(sb.y0, 1)))

                # Match overlapping trace entry for exact renderMode (type=3), opacity, and luminance
                render_mode = 0
                opacity = 1.0
                lum = luminance(color_int_to_rgb(int(sp.get("color", 0))))
                best_area = 0.0
                for te in trace_entries:
                    inter = sb & te["rect"]
                    area = inter.get_area() if not inter.is_empty else 0.0
                    if area > best_area:
                        best_area = area
                        render_mode = te["type"]
                        opacity = te["opacity"]
                        lum = te["lum"]

                # Check partial clipping against enclosing non-page clip scissor
                enclosing_clip = None
                clipped_partial = False
                sb_area = max(0.01, sb.get_area())
                best_clip_area = 0.0
                for cr in clip_rects:
                    inter = sb & cr
                    if not inter.is_empty:
                        ia = inter.get_area()
                        if ia > best_clip_area and ia >= 0.35 * sb_area:
                            best_clip_area = ia
                            enclosing_clip = cr
                if enclosing_clip is not None:
                    if (
                        sb.x0 < enclosing_clip.x0 - 1.5
                        or sb.y0 < enclosing_clip.y0 - 1.5
                        or sb.x1 > enclosing_clip.x1 + 1.5
                        or sb.y1 > enclosing_clip.y1 + 1.5
                    ):
                        clipped_partial = True

                # Independent raster contrast visibility check
                raster_vis = measure_raster_visibility(pix, sb, scale)
                words = span_words_from_chars(chars)

                entry = {
                    "text": text,
                    "bbox": rect_obj(sb),
                    "fontSizePt": round(float(sp.get("size", 0.0)), 3),
                    "renderMode": max(0, min(7, int(render_mode))),
                    "opacity": round(max(0.0, min(1.0, float(opacity))), 4),
                    "colorLuminance": round(max(0.0, min(1.0, float(lum))), 4),
                    "clipped": bool(clipped_partial),
                    "rasterVisible": bool(raster_vis),
                }
                if enclosing_clip is not None:
                    entry["clipBox"] = rect_obj(enclosing_clip)
                if words:
                    entry["words"] = words
                spans_out.append(entry)

    # Compare against unclipped extraction (flags=0) to report completely clipped or off-page spans in diagnostics
    rejected_out = []
    raw_unclipped = page.get_text("dict", flags=0)
    for block in raw_unclipped.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            for sp in line.get("spans", []):
                txt = sp.get("text", "").strip()
                if not txt:
                    continue
                sb = pymupdf.Rect(sp["bbox"])
                key = (txt, round(sb.x0, 1), round(sb.y0, 1))
                if key in clipped_keys:
                    continue
                # Check if any clipped span already covers this text at the same location
                covered = False
                for existing in spans_out:
                    eb = existing["bbox"]
                    if abs(eb["y0"] - sb.y0) <= 2.5 and abs(eb["x0"] - sb.x0) <= 4.0 and txt in existing["text"]:
                        covered = True
                        break
                if covered:
                    continue
                reason = (
                    "off_page"
                    if (sb.x0 < -0.5 or sb.y0 < -0.5 or sb.x1 > rect.width + 0.5 or sb.y1 > rect.height + 0.5)
                    else "clipped"
                )
                rejected_out.append({
                    "text": txt,
                    "bbox": rect_obj(sb),
                    "reason": reason,
                })

    pages_out.append({
        "pageIndex": page_index,
        "width": round(float(rect.width), 3),
        "height": round(float(rect.height), 3),
        "spans": spans_out,
        "rejectedSpans": rejected_out,
        "unmappedGlyphCount": unmapped_glyphs,
        "unsupportedFeatures": unsupported,
    })

print(json.dumps({
    "version": pymupdf.__version__,
    "pages": pages_out,
}))
`;

const muPdfQualificationAdapter = createTrustedPdfEvidenceAdapter<{ pythonCommand?: string; timeoutMs?: number }>({
  name: 'pymupdf',
  extractRaw(pdfBytes, options) {
    const pythonCommand = options?.pythonCommand ?? 'python';
    const result = spawnSync(pythonCommand, ['-c', pythonExtractorScript], {
      input: Buffer.from(pdfBytes),
      maxBuffer: 32 * 1024 * 1024,
      timeout: options?.timeoutMs ?? 30_000,
    });

    if (result.error) {
      throw new Error(`MuPDF extractor failed to launch (${pythonCommand}): ${result.error.message}`);
    }
    const stdout = result.stdout.toString('utf8').trim();
    const stderr = result.stderr.toString('utf8').trim();
    if (result.status !== 0) {
      throw new Error(`MuPDF extractor exited with code ${result.status}: ${stdout || stderr || 'no output'}`);
    }

    const parsed = JSON.parse(stdout) as {
      version?: string;
      pages?: PdfEvidencePage[];
      error?: string;
    };
    if (parsed.error || !parsed.version || !Array.isArray(parsed.pages)) {
      throw new Error(`MuPDF extractor returned invalid payload: ${parsed.error ?? stdout.slice(0, 200)}`);
    }

    return {
      version: parsed.version,
      capabilities: {
        clipAware: true,
        visibilityAware: true,
        rasterVisibilityVerified: true,
        clipGeometryVerified: true,
      },
      pages: parsed.pages,
    };
  },
});

/**
 * Extract clip-aware, visibility-aware, raster-verified positioned text evidence from `pdfBytes`
 * using the local PyMuPDF (MuPDF) qualification adapter. Fails closed if Python/PyMuPDF is unavailable or fails.
 */
export function extractPdfTextEvidenceWithMuPdf(
  pdfBytes: Uint8Array,
  options?: { pythonCommand?: string; timeoutMs?: number },
): ServerOwnedPdfTextEvidence {
  return muPdfQualificationAdapter.extract(pdfBytes, options);
}
