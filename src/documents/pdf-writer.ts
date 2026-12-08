import type { jsPDF } from 'jspdf';
import type { PaperIdentity } from './paper.ts';
import {
  serializePdfValue,
  serializeStreamDict,
  type CopiedObject,
  type ImportedPdfDocument,
  type ImportedPdfDocumentPage,
  type ImportedPdfPage,
} from './pdf-page-import.ts';
import { paperFallbackFonts, type PaperFallbackFont } from './paper-text.ts';

type Face = 'plain' | 'bold' | 'italic' | 'serif' | 'script';

/** The jsPDF adapter. Only this module calls the engine. */
export function pdfWriter(
  Engine: typeof jsPDF,
  { width, height, identity, font, scriptName, orientation, readFallbackFont }: {
    width: number; height: number; identity: PaperIdentity; font: Uint8Array; scriptName: string;
    orientation?: 'portrait' | 'landscape';
    readFallbackFont?: (font: PaperFallbackFont) => Uint8Array;
  },
) {
  if (!/^[\dA-F]{32}$/i.test(identity.id)) throw new Error('A PDF file ID must have 32 hex digits.');
  const pdf = new Engine({ unit: 'pt', format: [width, height], orientation, putOnlyUsedFonts: true, compress: false });
  const date = new Date(identity.creationDate).toISOString().slice(0, 19).replace(/[-:T]/g, '');
  pdf.setCreationDate(`D:${date}+00'00'`);
  pdf.setFileId(identity.id);
  const fontFile = `${scriptName}.ttf`;
  pdf.addFileToVFS(fontFile, btoa(Array.from(font, (byte) => String.fromCharCode(byte)).join('')));
  pdf.addFont(fontFile, scriptName, 'normal');

  const fallbackNames = new Map<PaperFallbackFont, string>();
  function useFallback(face: PaperFallbackFont, value: string) {
    const { file } = paperFallbackFonts[face];
    let name = fallbackNames.get(face);
    if (!name) {
      if (!readFallbackFont) throw new Error(`The paper typeface ${file} could not be loaded.`);
      const bytes = readFallbackFont(face);
      const chunks: string[] = [];
      // jsPDF accepts a TrueType binary string. Avoid materializing an array of one string per byte.
      for (let offset = 0; offset < bytes.length; offset += 16384) {
        chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16384)));
      }
      name = file.slice(0, -4);
      pdf.addFileToVFS(file, chunks.join(''));
      pdf.addFont(file, name, 'normal');
      fallbackNames.set(face, name);
    }
    pdf.setFont(name, 'normal');
    // The pinned jsPDF version can log a font parsing error or skip an unmapped glyph.
    // Check its parsed font before drawing so a damaged or wrong asset cannot lose text silently.
    const metadata = pdf.getFont().metadata;
    if (typeof metadata?.characterToGlyph !== 'function' || [...value].some((char) => !metadata.characterToGlyph(char.charCodeAt(0)))) {
      throw new Error(`The paper typeface ${file} could not represent its text.`);
    }
  }

  const faces: Record<Face, [string, string]> = {
    plain: ['helvetica', 'normal'],
    bold: ['helvetica', 'bold'],
    italic: ['helvetica', 'italic'],
    serif: ['times', 'normal'],
    script: [scriptName, 'normal'],
  };
  let page = 0;
  const binary = (bytes: Uint8Array) => {
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 16384) chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16384)));
    return chunks.join('');
  };
  // Imported original pages, written once each as a Form XObject whose shared indirect objects are written once per source document.
  const imported: {
    name: string;
    source: ImportedPdfPage | ImportedPdfDocument;
    page: Pick<ImportedPdfDocumentPage, 'box' | 'resources' | 'content' | 'group'>;
    objects: readonly CopiedObject[];
    objectNumber: number;
  }[] = [];
  let subscribed = false;
  function ensureImportHooks() {
    if (subscribed) return;
    subscribed = true;
    const internal = pdf.internal as unknown as {
      events: { subscribe(event: string, handler: () => void): void };
      newObjectDeferred(): number;
      newObjectDeferredBegin(oid: number, doOutput: boolean): number;
      out(value: string): void;
    };
    internal.events.subscribe('putResources', () => {
      const emitted = new Map<ImportedPdfPage | ImportedPdfDocument, Map<number, number>>();
      for (const item of imported) {
        let numbers = emitted.get(item.source);
        if (!numbers) {
          numbers = new Map<number, number>();
          for (const object of item.objects) numbers.set(object.num, internal.newObjectDeferred());
          emitted.set(item.source, numbers);
          const map = (num: number) => {
            const mapped = numbers!.get(num);
            if (mapped === undefined) throw new Error(`Imported page object ${num} was not copied.`);
            return mapped;
          };
          for (const object of item.objects) {
            internal.newObjectDeferredBegin(map(object.num), true);
            if (object.stream) {
              internal.out(serializeStreamDict(object.value, object.stream.length, map));
              internal.out('stream');
              internal.out(binary(object.stream));
              internal.out('endstream');
            } else {
              internal.out(serializePdfValue(object.value, map));
            }
            internal.out('endobj');
          }
        }
        const map = (num: number) => {
          const mapped = numbers!.get(num);
          if (mapped === undefined) throw new Error(`Imported page object ${num} was not copied.`);
          return mapped;
        };
        const { box, content, group } = item.page;
        item.objectNumber = internal.newObjectDeferred();
        internal.newObjectDeferredBegin(item.objectNumber, true);
        const groupEntry = group ? `/Group ${serializePdfValue(group, map)} ` : '';
        const filter = content.filter ? `/Filter ${serializePdfValue(content.filter, map)}` : '';
        const parms = content.decodeParms ? `/DecodeParms ${serializePdfValue(content.decodeParms, map)}` : '';
        internal.out(`<</Type /XObject /Subtype /Form /FormType 1 /BBox [${box.join(' ')}] /Matrix [1 0 0 1 0 0] `
          + `${groupEntry}/Resources ${serializePdfValue(item.page.resources, map)} ${filter}${parms}/Length ${content.bytes.length}>>`);
        internal.out('stream');
        internal.out(binary(content.bytes));
        internal.out('endstream');
        internal.out('endobj');
      }
    });
    internal.events.subscribe('putXobjectDict', () => {
      for (const item of imported) internal.out(`/${item.name} ${item.objectNumber} 0 R`);
    });
  }
  type ImportedPlacement = { x: number; y: number; width: number; height: number };
  const formatPdfNumber = (value: number) => (Math.abs(value) < 1e-9 ? '0' : value.toFixed(6).replace(/\.?0+$/, ''));
  function resolveImportedPlacement(
    box: readonly [number, number, number, number],
    placement?: ImportedPlacement,
  ) {
    // A full-page placement is the original drawn 1:1 in its own user space, with no scaling or offset.
    if (!placement || (placement.x === 0 && placement.y === 0 && placement.width === width && placement.height === height)) {
      return { identity: true, scale: 1, ox: 0, oy: 0, tx: 0, ty: 0 };
    }
    const srcW = box[2] - box[0];
    const srcH = box[3] - box[1];
    const scale = Math.min(placement.width / srcW, placement.height / srcH);
    const drawW = srcW * scale;
    const drawH = srcH * scale;
    const ox = placement.x + (placement.width - drawW) / 2;
    const oy = placement.y + (placement.height - drawH) / 2;
    // Map Form XObject bottom-up coordinates into page bottom-up space (page height = `height`).
    const tx = ox - box[0] * scale;
    const ty = height - oy - drawH - box[1] * scale;
    return { identity: false, scale, ox, oy, tx, ty };
  }
  function placeImported(
    source: ImportedPdfPage | ImportedPdfDocument,
    page: Pick<ImportedPdfDocumentPage, 'box' | 'resources' | 'content' | 'group'>,
    objects: readonly CopiedObject[],
    placement?: ImportedPlacement,
  ) {
    let entry = imported.find((candidate) => candidate.source === source && candidate.page === page);
    if (!entry) {
      entry = { name: `OF${imported.length}`, source, page, objects, objectNumber: 0 };
      imported.push(entry);
      ensureImportHooks();
    }
    const resolved = resolveImportedPlacement(page.box, placement);
    const matrix = resolved.identity
      ? 'q 1 0 0 1 0 0 cm'
      : `q ${formatPdfNumber(resolved.scale)} 0 0 ${formatPdfNumber(resolved.scale)} ${formatPdfNumber(resolved.tx)} ${formatPdfNumber(resolved.ty)} cm`;
    (pdf.internal as unknown as { write(...values: string[]): void }).write(matrix, `/${entry.name} Do`, 'Q');
    return resolved;
  }
  return {
    addPage() {
      if (page > 0) pdf.addPage();
      page += 1;
    },
    text(value: string, x: number, y: number, {
      face = 'plain', size = 10, gray = 26, right = false, center = false, angle = 0, noKerning = false, fallbackFont,
    }: { face?: Face; size?: number; gray?: number; right?: boolean; center?: boolean; angle?: number; noKerning?: boolean;
      fallbackFont?: PaperFallbackFont } = {}) {
      if (!value) return;
      if (fallbackFont) useFallback(fallbackFont, value);
      else pdf.setFont(...faces[face]);
      pdf.setFontSize(size).setTextColor(gray);
      pdf.text(value, x, y, { align: right ? 'right' : center ? 'center' : 'left', angle, ...(noKerning ? { doKerning: false } : {}) });
    },
    measure(value: string, size: number, face: Face) {
      pdf.setFont(...faces[face]).setFontSize(size);
      return pdf.getTextWidth(value);
    },
    line(x1: number, y1: number, x2: number, y2: number, gray: number, weight = 0.5) {
      pdf.setDrawColor(gray).setLineWidth(weight).line(x1, y1, x2, y2);
    },
    rect(x: number, y: number, w: number, h: number, gray: number, fill: boolean) {
      if (fill) pdf.setFillColor((gray / 255).toFixed(4));
      else pdf.setDrawColor(gray).setLineWidth(0.5);
      pdf.rect(x, y, w, h, fill ? 'F' : 'S');
    },
    image(bytes: Uint8Array, format: 'PNG' | 'JPEG', x: number, y: number, w: number, h: number, id: string, compression?: 'FAST') {
      pdf.addImage(bytes, format, x, y, w, h, id, compression);
    },
    /** Draw an imported original page (full size when kept, or proportionately contained when framed), then each designated field value in the form's Times-Roman. */
    importedPage(
      source: ImportedPdfPage,
      fields: readonly { value: string; x: number; y: number; size: number }[],
      placement?: ImportedPlacement,
    ) {
      const placed = placeImported(source, source, source.objects, placement);
      for (const field of fields) {
        if (!field.value) continue;
        const size = placed.identity ? field.size : field.size * placed.scale;
        const x = placed.identity ? field.x : placed.ox + field.x * placed.scale;
        const y = placed.identity ? field.y : placed.oy + field.y * placed.scale;
        pdf.setFont('times', 'normal').setFontSize(size).setTextColor(0);
        pdf.text(field.value, x, y, { align: 'left', ...{ doKerning: false } });
      }
    },
    /** Draw one page of an imported multi-page original PDF verbatim (optionally proportionately contained), sharing embedded resources across its pages. */
    importedDocumentPage(document: ImportedPdfDocument, pageIndex: number, placement?: ImportedPlacement) {
      const target = document.pages[pageIndex];
      if (!target) throw new Error(`Imported PDF has no page ${pageIndex + 1}.`);
      placeImported(document, target, document.objects, placement);
    },
    bytes() {
      return new Uint8Array(pdf.output('arraybuffer'));
    },
  };
}
