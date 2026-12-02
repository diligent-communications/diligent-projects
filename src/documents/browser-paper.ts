import { jsPDF } from 'jspdf';
import { readPaperFallbackFont, readPaperFont } from './browser-paper-font.ts';
import { framePaper, paperFallbackFaces } from './paper-frame.ts';
import type { PaperDescription, PaperIdentity } from './paper.ts';
import type { PaperTextMode } from './paper-text.ts';
import { renderPaper, renderPaperFrame } from './render-paper.ts';

export async function renderBrowserPaper(paper: PaperDescription, identity: PaperIdentity, textMode?: PaperTextMode) {
  if (!textMode) return renderPaper(jsPDF, paper, identity, await readPaperFont());
  const frame = framePaper(paper, textMode);
  const fonts = new Map(await Promise.all(paperFallbackFaces(frame.pages).map(async (face) =>
    [face, await readPaperFallbackFont(face)] as const)));
  return renderPaperFrame(jsPDF, frame, identity, await readPaperFont(), paper.letterhead.logo, (face) => fonts.get(face)!);
}
