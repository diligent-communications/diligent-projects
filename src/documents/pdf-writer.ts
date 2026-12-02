import type { jsPDF } from 'jspdf';
import type { PaperIdentity } from './paper.ts';

type Face = 'plain' | 'bold' | 'italic' | 'script';

/** The jsPDF adapter. Only this module calls the engine. */
export function pdfWriter(
  Engine: typeof jsPDF,
  { width, height, identity, font, scriptName, orientation }: {
    width: number; height: number; identity: PaperIdentity; font: Uint8Array; scriptName: string;
    orientation?: 'portrait' | 'landscape';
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

  const faces: Record<Face, [string, string]> = {
    plain: ['helvetica', 'normal'],
    bold: ['helvetica', 'bold'],
    italic: ['helvetica', 'italic'],
    script: [scriptName, 'normal'],
  };
  let page = 0;
  return {
    addPage() {
      if (page > 0) pdf.addPage();
      page += 1;
    },
    text(value: string, x: number, y: number, {
      face = 'plain', size = 10, gray = 26, right = false, center = false, angle = 0, noKerning = false,
    }: { face?: Face; size?: number; gray?: number; right?: boolean; center?: boolean; angle?: number; noKerning?: boolean } = {}) {
      if (!value) return;
      pdf.setFont(...faces[face]).setFontSize(size).setTextColor(gray);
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
