import type { jsPDF } from 'jspdf';
import type { PaperIdentity } from './paper.ts';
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
    bytes() {
      return new Uint8Array(pdf.output('arraybuffer'));
    },
  };
}
