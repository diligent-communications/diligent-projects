import PDFDocument, { registerStdFonts } from 'pdfkit';
import helvetica from 'pdfkit/standard-fonts/Helvetica';
import helveticaBold from 'pdfkit/standard-fonts/HelveticaBold';
import { drawProof, letter } from './layout.ts';

registerStdFonts(helvetica, helveticaBold);
const fonts = { plain: 'Helvetica', bold: 'Helvetica-Bold', script: 'Allura' };

export async function makeProof(input) {
  const pdf = new PDFDocument({
    size: [letter.width, letter.height],
    margin: 0,
    autoFirstPage: false,
    compress: false,
    info: { CreationDate: new Date(input.creationDate) },
  });
  // PDFKit derives this from document metadata by default. Its public API
  // has no setter for an exact trailer ID supplied by the caller.
  pdf._id = Uint8Array.from(input.id.match(/../g), (pair) => Number.parseInt(pair, 16));
  pdf.registerFont(fonts.script, input.font);
  const chunks = [];
  const output = new Promise((resolve, reject) => {
    pdf.on('error', reject);
    pdf.on('data', (chunk) => chunks.push(chunk));
    pdf.on('end', () => {
      const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      resolve(bytes);
    });
  });

  drawProof({
    addPage() {
      pdf.addPage();
    },
    text(value, x, y, { face = 'plain', size = 10, gray = 26, right = false, angle = 0 } = {}) {
      pdf.font(fonts[face]).fontSize(size).fillColor([gray, gray, gray]);
      const start = right ? x - pdf.widthOfString(value) : x;
      pdf.save();
      if (angle) pdf.rotate(-angle, { origin: [start, y] });
      pdf.text(value, start, y, { baseline: 'alphabetic', lineBreak: false });
      pdf.restore();
    },
    measure(value, size, face) {
      return pdf.font(fonts[face]).fontSize(size).widthOfString(value);
    },
    line(x1, y1, x2, y2, gray) {
      pdf.strokeColor([gray, gray, gray]).lineWidth(0.5).moveTo(x1, y1).lineTo(x2, y2).stroke();
    },
    logo(format, x, y, width, height) {
      pdf.image(format === 'PNG' ? input.png : input.jpeg, x, y, { width, height });
    },
  }, input.pages);
  pdf.end();
  return output;
}
