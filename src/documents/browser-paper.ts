import { jsPDF } from 'jspdf';
import { readPaperFont, readPaperHanFonts } from './browser-paper-font.ts';
import type { PaperDescription, PaperIdentity } from './paper.ts';
import { renderPaper } from './render-paper.ts';

export async function renderBrowserPaper(paper: PaperDescription, identity: PaperIdentity) {
  const han = paper.layout.name === 'invoice' && paper.layout.version === 2 ? await readPaperHanFonts() : undefined;
  return renderPaper(jsPDF, paper, identity, await readPaperFont(), han);
}
