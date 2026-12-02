import { jsPDF } from 'jspdf';
import { readPaperFont } from './browser-paper-font.ts';
import type { PaperDescription, PaperIdentity } from './paper.ts';
import { renderPaper } from './render-paper.ts';

export async function renderBrowserPaper(paper: PaperDescription, identity: PaperIdentity) {
  return renderPaper(jsPDF, paper, identity, await readPaperFont());
}
