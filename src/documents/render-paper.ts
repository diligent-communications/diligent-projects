import type { jsPDF } from 'jspdf';
import { framePaper, gray } from './paper-frame.ts';
import { grayscaleLogo } from './paper-logo.ts';
import type { PaperDescription, PaperIdentity } from './paper.ts';
import { pdfWriter, type PaperHanFonts } from './pdf-writer.ts';

export function renderPaper(Engine: typeof jsPDF, paper: PaperDescription, identity: PaperIdentity, font: Uint8Array, hanFonts?: PaperHanFonts) {
  const { width, height, pages } = framePaper(paper);
  const writer = pdfWriter(Engine, { width, height, identity, font, hanFonts, scriptName: 'AlexBrush',
    orientation: paper.page.direction === 'wide' ? 'landscape' : 'portrait' });
  const logo = paper.letterhead.logo ? grayscaleLogo(paper.letterhead.logo) : undefined;

  for (const commands of pages) {
    writer.addPage();
    for (const command of commands) {
      const { x, y } = command;
      switch (command.kind) {
        case 'text': {
          const options = { ...command, gray: gray[command.ink], noKerning: true };
          if (command.runs) {
            for (const run of command.runs) {
              writer.text(run.value, run.x, y, { ...options, right: false, center: false, han: run.han });
            }
          } else {
            writer.text(command.value, x, y, options);
          }
          break;
        }
        case 'rule': writer.line(x, y, x + command.width, y, gray[command.ink ?? 'dark'], command.weight); break;
        case 'fill': writer.rect(x, y, command.width, command.height, gray[command.ink ?? 'band'], true); break;
        case 'box': writer.rect(x, y, command.width, command.height, gray[command.ink ?? 'dark'], false); break;
        case 'logo': writer.image(logo!, 'PNG', x, y, command.width, command.height, 'letterhead', 'FAST'); break;
      }
    }
  }
  return writer.bytes();
}
