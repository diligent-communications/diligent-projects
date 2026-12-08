import type { jsPDF } from 'jspdf';
import { framePaper, gray } from './paper-frame.ts';
import { grayscaleLogo } from './paper-logo.ts';
import type { PaperDescription, PaperIdentity, PaperLogo } from './paper.ts';
import type { PaperFallbackFont, PaperTextMode } from './paper-text.ts';
import type { ImportedPdfDocument, ImportedPdfPage } from './pdf-page-import.ts';
import { pdfWriter } from './pdf-writer.ts';

type ReadFallbackFont = (font: PaperFallbackFont) => Uint8Array;
/** The verified original page for an approved form, by the SHA-256 of the original PDF. */
export type ReadApprovedForm = (sha256: string) => ImportedPdfPage;
/** The verified multi-page rendered PDF of a filled original contract template, by its SHA-256. */
export type ReadOriginalContractPdf = (sha256: string) => ImportedPdfDocument;

export function renderPaper(Engine: typeof jsPDF, paper: PaperDescription, identity: PaperIdentity, font: Uint8Array,
  options?: { textMode: PaperTextMode; readFallbackFont: ReadFallbackFont }) {
  return renderPaperFrame(Engine, framePaper(paper, options?.textMode), identity, font, paper.letterhead.logo, options?.readFallbackFont);
}

export function renderPaperFrame(Engine: typeof jsPDF, { width, height, pages }: ReturnType<typeof framePaper>,
  identity: PaperIdentity, font: Uint8Array, paperLogo?: PaperLogo, readFallbackFont?: ReadFallbackFont,
  readApprovedForm?: ReadApprovedForm, readOriginalContractPdf?: ReadOriginalContractPdf) {
  const writer = pdfWriter(Engine, { width, height, identity, font, scriptName: 'AlexBrush', readFallbackFont,
    orientation: width > height ? 'landscape' : 'portrait' });
  const logo = paperLogo ? grayscaleLogo(paperLogo) : undefined;

  for (const commands of pages) {
    writer.addPage();
    for (const command of commands) {
      const { x, y } = command;
      switch (command.kind) {
        case 'text': {
          const options = { ...command, gray: gray[command.ink], noKerning: true };
          if (command.runs) {
            for (const run of command.runs) {
              writer.text(run.value, run.x, y, { ...options, right: false, center: false, fallbackFont: run.font });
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
        case 'form': {
          if (!readApprovedForm) throw new Error(`The original ${command.form} page is needed to make this PDF.`);
          writer.importedPage(readApprovedForm(command.sha256), command.fields, command);
          break;
        }
        case 'original-page': {
          if (!readOriginalContractPdf) throw new Error('The rendered original contract PDF is needed to make this packet.');
          writer.importedDocumentPage(readOriginalContractPdf(command.renderedPdfSha256), command.pageIndex, command);
          break;
        }
      }
    }
  }
  return writer.bytes();
}
