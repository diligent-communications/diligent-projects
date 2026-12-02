import { jsPDF } from 'jspdf';
import { drawProof, letter, type Face, type ProofInput } from './layout.ts';

const faces: Record<Face, [string, string]> = {
  plain: ['helvetica', 'normal'],
  bold: ['helvetica', 'bold'],
  script: ['Allura', 'normal'],
};

export async function makeProof(input: ProofInput): Promise<Uint8Array> {
  const pdf = new jsPDF({ unit: 'pt', format: [letter.width, letter.height], putOnlyUsedFonts: true, compress: false });
  const date = new Date(input.creationDate).toISOString().slice(0, 19).replace(/[-:T]/g, '');
  pdf.setCreationDate(`D:${date}+00'00'`);
  pdf.setFileId(input.id);
  // VFS takes binary strings or base64. btoa exists in the browser and Node 24.
  const font = Array.from(input.font, (byte) => String.fromCharCode(byte)).join('');
  pdf.addFileToVFS('Allura.ttf', btoa(font));
  pdf.addFont('Allura.ttf', 'Allura', 'normal');

  let currentPage = 0;
  drawProof({
    addPage() {
      if (currentPage > 0) pdf.addPage();
      currentPage += 1;
    },
    text(value, x, y, { face = 'plain', size = 10, gray = 26, right = false, angle = 0 } = {}) {
      pdf.setFont(...faces[face]).setFontSize(size).setTextColor(gray);
      pdf.text(value, x, y, { align: right ? 'right' : 'left', angle });
    },
    measure(value, size, face) {
      pdf.setFont(...faces[face]).setFontSize(size);
      return pdf.getTextWidth(value);
    },
    line(x1, y1, x2, y2, gray) {
      pdf.setDrawColor(gray).setLineWidth(0.5).line(x1, y1, x2, y2);
    },
    logo(format, x, y, width, height) {
      pdf.addImage(format === 'PNG' ? input.png : input.jpeg, format, x, y, width, height, format);
    },
  }, input.pages);
  return new Uint8Array(pdf.output('arraybuffer'));
}
