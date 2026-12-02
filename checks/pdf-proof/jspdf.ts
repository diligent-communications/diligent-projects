import { jsPDF } from 'jspdf';
import { pdfWriter } from '../../src/documents/pdf-writer.ts';
import { drawProof, letter, type ProofInput } from './layout.ts';

export async function makeProof(input: ProofInput): Promise<Uint8Array> {
  const writer = pdfWriter(jsPDF, { ...letter, identity: input, font: input.font, scriptName: 'Allura' });
  drawProof({
    ...writer,
    logo(format, x, y, width, height) {
      writer.image(format === 'PNG' ? input.png : input.jpeg, format, x, y, width, height, format);
    },
  }, input.pages);
  return writer.bytes();
}
