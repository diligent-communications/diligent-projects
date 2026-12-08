import { formatMoney } from '../draws/model.ts';
import { checkPaperSignatureText, checkPaperWrapWhitespace, helveticaAscii, measurePaperText, measureWinAnsiText,
  positionPaperText, UnsupportedPaperText, winAnsiExtended, type HelveticaFace, type PaperFallbackFont, type PaperTextMode, type PaperTextRun } from './paper-text.ts';
import type { FixedTableRow, PaperBlock, PaperDescription, PaperDocumentBlock, PaperFlowBlock, PaperLogo, PaperPageBlock, PaperSection, ParagraphPart, TableColumn, TableRow } from './paper.ts';

type Face = 'plain' | 'bold' | 'italic' | 'serif' | 'script';
type FlowFace = HelveticaFace | 'serif';
export const gray = { dark: 28, muted: 105, band: 235, mark: 239, light: 242, rule: 205, white: 255 } as const;
type Ink = keyof typeof gray;

export type PaperCommand =
  | { kind: 'text'; value: string; x: number; y: number; size: number; face: Face; ink: Ink; right?: boolean; center?: boolean;
      angle?: number; runs?: readonly PaperTextRun[] }
  | { kind: 'rule'; x: number; y: number; width: number; ink?: Ink; weight?: number }
  | { kind: 'fill' | 'box'; x: number; y: number; width: number; height: number; ink?: Ink }
  | { kind: 'logo'; x: number; y: number; width: number; height: number; logo: PaperLogo }
  /** An approved original page carried unchanged, with only its designated fields drawn in. */
  | { kind: 'form'; x: number; y: number; width: number; height: number; form: string; revision: string; sha256: string;
      fields: readonly { name: string; value: string; x: number; y: number; size: number }[] }
  /** One working-preview page of an original-template PDF (never emitted as a kept contract in this build). */
  | { kind: 'original-page'; x: number; y: number; width: number; height: number; title: string; templateSha256: string;
      bindingDigest: string; renderedPdfSha256: string; workingPreviewOnly: boolean;
      pdfVerification?: 'unverified_working_preview' | 'verified_working_preview'; receiptDigest?: string;
      pageIndex: number; pageNumber: number; pageCount: number;
      summary?: readonly { label: string; value: string }[]; signingBlanks?: readonly string[] };

const margin = 28;
const lineHeight = 14;
const blockGap = 12;
const bodySize = 10;
const padding = 6;

// Standard Helvetica widths in hundredths of an em, ASCII 32–126. Keeping the metrics beside
// the layout lets the preview use the same wrapping and page breaks before the PDF engine loads.
const widths = {
  plain: [28,28,35,55,55,89,66,19,33,33,39,58,28,33,28,28,55,55,55,55,55,55,55,55,55,55,28,28,58,58,58,55,101,66,66,72,72,66,61,78,72,28,50,66,55,83,72,78,66,78,72,66,61,72,66,94,66,66,61,28,28,28,47,55,33,55,55,50,55,55,28,55,55,22,22,50,22,83,55,55,55,55,33,50,28,55,50,72,50,50,50,33,26,33,58],
  bold: [28,33,47,55,55,89,72,24,33,33,39,58,28,33,28,33,55,55,55,55,55,55,55,55,55,55,33,33,58,58,58,61,97,72,72,72,72,66,61,78,72,28,55,72,61,83,72,78,66,78,72,66,61,72,66,94,66,66,61,33,28,33,58,55,33,55,61,55,61,55,33,61,61,28,28,55,28,89,61,61,61,61,39,55,33,61,55,78,55,55,50,39,28,39,58],
};

function measureWaiver(value: string, size: number, face: HelveticaFace) {
  const advances = helveticaAscii[face === 'bold' ? 'bold' : 'plain'];
  let units = 0;
  for (const char of value) units += advances[char.normalize('NFD').charCodeAt(0) - 32] ?? 1000;
  return units * size / 1000;
}

// Standard Base 14 Times-Roman ASCII 32–126 widths in thousandths of an em (matching jsPDF 4.2.1).
const timesAscii = [
  250,330,410,500,500,830,780,180,330,330,500,560,250,330,250,280,500,500,500,500,500,500,500,500,500,500,
  280,280,560,560,560,440,920,720,660,660,720,610,550,720,720,330,390,720,610,890,720,720,550,720,660,550,
  610,720,720,940,720,720,610,330,280,330,470,500,330,440,500,440,500,440,330,500,500,280,280,500,280,780,
  500,500,500,500,330,390,280,500,500,720,500,500,440,480,200,480,540,
];
const winAnsiPunctuation: Record<string, readonly [helvetica: number, times: number]> = {
  '\u2013': [556, 500], '\u2014': [1000, 1000], '\u2018': [222, 330], '\u2019': [222, 330],
  '\u201c': [333, 440], '\u201d': [333, 440], '\u2022': [350, 350], '\u2026': [1000, 1000], '\u00a7': [556, 500],
};

function hasNonWinAnsi(value: string): boolean {
  for (const character of value) {
    const point = character.codePointAt(0)!;
    if ((point >= 32 && point <= 126) || point === 9 || point === 10 || point === 13) continue;
    if (winAnsiExtended.includes(character)) continue;
    return true;
  }
  return false;
}

function measureFlow(value: string, size: number, face: FlowFace, textMode?: PaperTextMode) {
  if (textMode && face !== 'serif' && hasNonWinAnsi(value)) return measurePaperText(value, size, face);
  let units = 0;
  for (const char of value) {
    const punct = winAnsiPunctuation[char];
    if (punct) {
      units += face === 'serif' ? punct[1] : punct[0];
      continue;
    }
    const base = char.normalize('NFD')[0]!;
    const index = base.charCodeAt(0) - 32;
    const table = face === 'serif' ? timesAscii : helveticaAscii[face === 'bold' ? 'bold' : 'plain'];
    units += table[index] ?? 1000;
  }
  return units * size / 1000;
}

function wrapFlow(value: string, maxWidth: number, size: number, face: FlowFace = 'plain', textMode?: PaperTextMode): string[] {
  const usePaperMetrics = Boolean(textMode && face !== 'serif' && hasNonWinAnsi(value));
  const measureToken = (token: string) => usePaperMetrics ? measurePaperText(token, size, face as HelveticaFace) : measureFlow(token, size, face);
  const lines: string[] = [];
  for (const rawLine of value.split(/\r?\n/)) {
    let current = '';
    let currentWidth = 0;
    let gap = 0;
    const spaceWidth = measureToken(' ');
    for (const token of rawLine.split(/([^\S\r\n]+)/).filter(Boolean)) {
      if (token.trim() === '') {
        if (current) gap = spaceWidth;
        continue;
      }
      const tokenWidth = measureToken(token);
      if (tokenWidth <= maxWidth) {
        if (current && currentWidth + gap + tokenWidth > maxWidth) {
          lines.push(current);
          current = token;
          currentWidth = tokenWidth;
          gap = 0;
        } else {
          current += (gap ? ' ' : '') + token;
          currentWidth += gap + tokenWidth;
          gap = 0;
        }
      } else {
        if (current) {
          lines.push(current);
          current = '';
          currentWidth = 0;
          gap = 0;
        }
        let piece = '';
        for (const char of token) {
          if (piece && measureToken(piece + char) > maxWidth) {
            lines.push(piece);
            piece = '';
          }
          piece += char;
        }
        if (piece) {
          current = piece;
          currentWidth = measureToken(piece);
        }
      }
    }
    lines.push(current);
  }
  return lines;
}

function fitFlow(value: string, width: number, size: number, face: FlowFace, textMode?: PaperTextMode) {
  const renderedWidth = measureFlow(value, size, face, textMode);
  return Math.min(size, width * size / (renderedWidth || 1));
}

function measure(value: string, size: number, face: Face) {
  if (face === 'script') return [...value].length * size;
  if (face === 'serif') return measureFlow(value, size, 'serif');
  let units = 0;
  for (const char of value) {
    const base = char.normalize('NFD')[0]!;
    units += widths[face === 'italic' ? 'plain' : face][base.charCodeAt(0) - 32] ?? 100;
  }
  return units * size / 100;
}

function text(
  value: string, x: number, y: number, size = bodySize, face: Face = 'plain', ink: Ink = 'dark',
  right = false, angle = 0,
): Extract<PaperCommand, { kind: 'text' }> {
  return { kind: 'text', value, x, y, size, face, ink, right, angle };
}

function rule(x: number, y: number, width: number): Extract<PaperCommand, { kind: 'rule' }> {
  return { kind: 'rule', x, y, width };
}

type Run = { value: string; face: HelveticaFace } | { blank: number };
type RunPosition = { run: Run; x: number };
type MeasureText = (value: string, size: number, face: HelveticaFace) => number;

function paragraphRuns(parts: readonly ParagraphPart[], measureRun: MeasureText): Run[] {
  return parts.flatMap((part): Run[] => {
    if (typeof part === 'string') return [{ value: part, face: 'plain' }];
    if (measureRun === measurePaperText && part.value) checkPaperWrapWhitespace(part.value);
    return part.value?.trim() ? [{ value: part.value, face: 'bold' }] : [{ blank: part.blankWidth }];
  });
}

function wrap(runs: readonly Run[], maxWidth: number, size: number, measureRun: MeasureText = measure): RunPosition[][] {
  const lines: RunPosition[][] = [[]];
  let x = 0;
  let gap = 0;
  function nextLine() {
    lines.push([]);
    x = 0;
    gap = 0;
  }

  function add(run: Run, width: number) {
    if (x + gap + width > maxWidth && x > 0) nextLine();
    const line = lines.at(-1)!;
    const previous = line.at(-1);
    if ('value' in run && previous && 'value' in previous.run && previous.run.face === run.face) {
      previous.run.value += (gap ? ' ' : '') + run.value;
    } else {
      line.push({ run, x: x + gap });
    }
    x += gap + width;
    gap = 0;
  }

  for (const run of runs) {
    if ('blank' in run) {
      const blank = Math.min(run.blank, maxWidth);
      add({ blank }, blank);
      continue;
    }
    const { face } = run;
    if (measureRun === measurePaperText || measureRun === measureWinAnsiText) checkPaperWrapWhitespace(run.value);
    for (const token of run.value.split(/(\r?\n|[^\S\r\n]+)/).filter(Boolean)) {
      if (token.includes('\n')) {
        nextLine();
      } else if (token.trim() === '') {
        if (x > 0) gap = measureRun(' ', size, face);
      } else if (measureRun(token, size, face) <= maxWidth) {
        add({ value: token, face }, measureRun(token, size, face));
      } else {
        let piece = '';
        for (const char of token) {
          if (piece && measureRun(piece + char, size, face) > maxWidth) {
            add({ value: piece, face }, measureRun(piece, size, face));
            nextLine();
            piece = '';
          }
          piece += char;
        }
        if (piece) add({ value: piece, face }, measureRun(piece, size, face));
      }
    }
  }
  return lines;
}

function wrappedText(value: string, available: number, size: number, face: HelveticaFace = 'plain', measureRun: MeasureText = measure) {
  return wrap([{ value, face }], available, size, measureRun).map((line) =>
    line.map(({ run }) => 'value' in run ? run.value : '').join(''));
}

function fit(value: string, width: number, size: number, face: Face, measureRun: MeasureText = measure) {
  const renderedWidth = face === 'script' || face === 'serif' ? measure(value, size, face) : measureRun(value, size, face);
  return Math.min(size, width * size / (renderedWidth || 1));
}

function makeLetterhead(paper: PaperDescription, width: number, measureRun: MeasureText) {
  const right = width - margin;
  const leftWidth = (width - margin * 2) * 0.57;
  const rightWidth = right - margin - leftWidth - 18;
  const { name, address, phone, email, website, logo } = paper.letterhead;
  const commands: PaperCommand[] = [];
  let leftY = margin;
  if (logo) {
    const scale = Math.min(150 / logo.width, 34 / logo.height);
    commands.push({ kind: 'logo', logo, x: margin, y: leftY, width: logo.width * scale, height: logo.height * scale });
    leftY += logo.height * scale + 3;
  } else if (name) {
    for (const line of wrappedText(name, leftWidth, 16, 'bold', measureRun)) {
      leftY += 18;
      commands.push(text(line, margin, leftY, 16, 'bold'));
    }
    leftY += 3;
  }

  if (address) {
    for (const line of wrappedText(address, leftWidth, 9, 'plain', measureRun)) {
      leftY += 12;
      commands.push(text(line, margin, leftY, 9));
    }
  }
  const contact = [phone, email, website].filter(Boolean).join('  ·  ');
  if (contact) {
    leftY += 12;
    commands.push(text(contact, margin, leftY, fit(contact, leftWidth, 9, 'plain', measureRun), 'plain', 'muted'));
  }

  let rightY = margin;
  for (const line of wrappedText(paper.title, rightWidth, 16, 'bold', measureRun)) {
    rightY += 18;
    commands.push(text(line, right, rightY, 16, 'bold', 'dark', true));
  }
  if (paper.subject) {
    for (const line of wrappedText(paper.subject, rightWidth, 9, 'plain', measureRun)) {
      rightY += 12;
      commands.push(text(line, right, rightY, 9, 'plain', 'muted', true));
    }
  }
  const bottom = Math.max(leftY, rightY) + 10;
  commands.push(rule(margin, bottom, right - margin));
  return { bottom, commands };
}

function cellValue(column: TableColumn, cell: string | number | null | undefined) {
  if (column.kind === 'money') {
    if (typeof cell === 'string' || (typeof cell === 'number' && !Number.isSafeInteger(cell))) {
      throw new Error('Paper money must use whole cents or null.');
    }
    return formatMoney(cell ?? null);
  }
  return cell == null ? '' : String(cell);
}

function tableRows(columns: readonly TableColumn[], rows: readonly TableRow[], width: number, measureRun: MeasureText) {
  const weight = columns.reduce((total, column) => total + column.weight, 0);
  if (!weight || columns.some((column) => column.weight <= 0)) throw new Error('Paper tables need positive column weights.');
  const columnWidths = columns.map((column) => width * column.weight / weight);

  function row(values: readonly string[], band = false, header = false) {
    const face = band || header ? 'bold' : 'plain';
    const sizes = band ? [width] : columnWidths;
    const lines = values.map((value, index) => wrappedText(value, sizes[index]! - padding * 2, bodySize, face, measureRun));
    const height = Math.max(1, ...lines.map((each) => each.length)) * lineHeight + padding;
    return { height, draw(y: number): PaperCommand[] {
      const commands: PaperCommand[] = [];
      if (band || header) commands.push({ kind: 'fill', x: margin, y, width, height });
      let x = margin;
      for (const [index, cell] of lines.entries()) {
        const cellWidth = sizes[index]!;
        const right = !band && columns[index]?.kind === 'money';
        for (const [line, content] of cell.entries()) {
          commands.push(text(content, x + (right ? cellWidth - padding : padding), y + 13 + line * lineHeight, bodySize, face, 'dark', right));
        }
        x += cellWidth;
      }
      commands.push(rule(margin, y + height, width));
      return commands;
    } };
  }

  return {
    header: row(columns.map(({ heading }) => heading), false, true),
    rows: rows.map((entry) => 'band' in entry
      ? row([entry.band], true)
      : row(columns.map((column, index) => cellValue(column, entry.cells[index])))),
  };
}

function signature(block: Extract<PaperBlock, { kind: 'signature' }>, y: number, measureRun: MeasureText): PaperCommand[] {
  const width = 225;
  const signer = block.line === 'other' ? undefined : block.signer;
  if (measureRun === measurePaperText && signer) {
    checkPaperSignatureText(signer.signerName);
    checkPaperWrapWhitespace(signer.signerTitle);
    measurePaperText(signer.signerTitle.trim(), 9, 'plain');
  }
  const name = signer?.signerName.trim();
  const printed = name ? [name, signer?.signerTitle.trim()].filter(Boolean).join(' · ') : '';
  return [
    ...(name ? [text(name, margin + 4, y + 28, fit(name, width - 8, 26, 'script'), 'script')] : []),
    rule(margin, y + 35, width),
    ...(printed ? [text(printed, margin, y + 48, fit(printed, width, 9, 'plain', measureRun))] : []),
    text(block.role, margin, y + (printed ? 60 : 48), fit(block.role, width, 9, 'plain', measureRun), 'plain', 'muted'),
  ];
}

function sectionMeasure(value: string, size: number, face: Face, textMode?: PaperTextMode) {
  if (textMode && face !== 'script' && face !== 'serif' && hasNonWinAnsi(value)) return measurePaperText(value, size, face);
  return measure(value, size, face);
}

function sectionFit(value: string, width: number, size: number, face: Face, textMode?: PaperTextMode) {
  if (textMode && face !== 'script' && face !== 'serif' && hasNonWinAnsi(value)) return fit(value, width, size, face, measurePaperText);
  return fit(value, width, size, face);
}

function sectionWrap(value: string, available: number, size: number, face: HelveticaFace = 'plain', textMode?: PaperTextMode) {
  return wrappedText(value, available, size, face, textMode && hasNonWinAnsi(value) ? measurePaperText : measure);
}

function sectionHeader(
  paper: PaperDescription, section: PaperSection, width: number, pageNumber?: string, textMode?: PaperTextMode,
) {
  const right = width - margin;
  const span = width - margin * 2;
  const narrow = section.kind === 'table-pages';
  const logoHeight = narrow ? 25 : 34;
  const { name, address, website, email, logo } = paper.letterhead;
  const addressLines = address ? sectionWrap(address.trim().replace(/\r?\n\s*/g, ', '), span * 0.54, 8, 'plain', textMode) : [];
  const addressDepth = Math.max(0, addressLines.length - 1) * 9;
  const bottom = (narrow ? 81 : section.header.compactRule ? 93 : 95) + addressDepth;
  const commands: PaperCommand[] = [];
  if (logo) {
    const scale = Math.min(146 / logo.width, logoHeight / logo.height);
    commands.push({ kind: 'logo', logo, x: margin, y: narrow ? 21 : 23, width: logo.width * scale, height: logo.height * scale });
  } else {
    commands.push(text(name, margin, narrow ? 41 : 47, sectionFit(name, span * 0.52, 16, 'bold', textMode), 'bold'));
  }
  for (const [i, line] of addressLines.entries()) {
    commands.push(text(line, margin, (narrow ? 57 : 69) + 9 * i, 8, 'plain', 'muted'));
  }
  const contact = [website, email].filter(Boolean).join('  •  ');
  if (contact) {
    commands.push(text(contact, margin, (narrow ? 68 : 80) + addressDepth, sectionFit(contact, span * 0.56, 8, 'plain', textMode), 'plain', 'muted'));
  }
  const { title, label, detail } = section.header;
  if (label) commands.push(text(label, right, 30, 8, 'bold', 'muted', true));
  if (title) commands.push(text(title, right, narrow ? 30 : 52, sectionFit(title, span * 0.48, 16, 'bold', textMode), 'bold', 'dark', true));
  if (detail) commands.push(text(detail.text, right, narrow ? 44 : title ? 66 : 46,
    sectionFit(detail.text, narrow ? span * 0.63 : span * 0.46, 8, detail.face, textMode),
    detail.face, detail.face === 'bold' ? 'dark' : 'muted', true));
  if (pageNumber) commands.push(text(pageNumber, right, 55, 8, 'bold', 'muted', true));
  commands.push({ ...rule(margin, bottom, span), weight: narrow ? 1 : 1.4 });
  return { commands, bottom };
}

function authorizationLines(body: string | undefined, width: number, textMode?: PaperTextMode) {
  if (!body) return [];
  const [first, ...rest] = body.trim().split(/\r?\n/);
  return [first, rest.join(' ')].filter(Boolean).flatMap((paragraph) => sectionWrap(paragraph!, width, 8, 'plain', textMode));
}

function waiverCommands(block: Extract<PaperPageBlock, { kind: 'waiver' }>, width: number, start: number, end: number) {
  const span = width - margin * 2;
  const commands: PaperCommand[] = [
    { ...text(block.title, width / 2, start + 6, fit(block.title, span, 12, 'bold'), 'bold'), center: true },
  ];
  if (block.citation) commands.push({ ...text(block.citation, width / 2, start + 20, fit(block.citation, span, 8.5, 'plain'), 'plain', 'muted'), center: true });
  const paragraphs: Run[][] = [[]];
  for (const part of block.copy) {
    const lines = part.text.split(/\r?\n+/);
    for (const [index, value] of lines.entries()) {
      if (index) paragraphs.push([]);
      if (value) paragraphs.at(-1)!.push({ value, face: part.face });
    }
  }
  const copy = paragraphs.filter((paragraph) => paragraph.length);
  // Use the full legal copy. More text can reflow within the available page before the recap and signature.
  let size = 9.5;
  const noteLines = block.note ? wrappedText(block.note.replace(/\s+/g, ' '), span, 7) : [];
  const noteEnd = end - 20;
  let lines = copy.map((paragraph) => wrap(paragraph, span, size, measureWaiver));
  const contentHeight = () => lines.reduce((height, paragraph) => height + (paragraph.length * 14 + 6) * size / 9.5, 0);
  if (contentHeight() > noteEnd - start - 264 - noteLines.length * 9 && copy.length > 20) {
    copy.splice(0, copy.length, copy.flatMap((paragraph, index) => index ? [{ value: ' ', face: 'plain' }, ...paragraph] : paragraph));
    lines = copy.map((paragraph) => wrap(paragraph, span, size, measureWaiver));
  }
  while (contentHeight() > Math.max(12, noteEnd - start - 264 - noteLines.length * 9)) {
    size *= 0.95;
    lines = copy.map((paragraph) => wrap(paragraph, span, size, measureWaiver));
  }
  let y = start + 42;
  for (const paragraph of lines) {
    for (const line of paragraph) {
      for (const { run, x } of line) if ('value' in run) commands.push(text(run.value, margin + x, y, size, run.face));
      y += 14 * size / 9.5;
    }
    y += 6 * size / 9.5;
  }
  y += 4;
  commands.push({ ...rule(margin, y, span), ink: 'rule' });
  y += 16;
  for (const [column, entries] of [block.left, block.right].entries()) {
    const x = column ? margin + 300 : margin;
    const offset = column ? 78 : 96;
    for (const [index, { label, value }] of entries.entries()) {
      commands.push(text(label, x, y + index * 16, 7, 'bold', 'muted'),
        text(value, x + offset, y + index * 16, fit(value, (column ? span - 300 : 288) - offset, 9, 'plain')));
    }
  }
  y += 88;
  commands.push(text('Dated:', margin, y, 8, 'bold', 'muted'), text(block.date, margin + 40, y, 9));
  const signX = margin + 200;
  if (block.signer) commands.push(text(block.signer, signX + 4, y + 22, fit(block.signer, span - 204, 18, 'script'), 'script'));
  commands.push({ ...rule(signX, y + 30, span - 200), weight: 0.7 },
    text('Signature of claimant / authorized agent', signX, y + 42, 7, 'plain', 'muted'),
    { ...rule(margin, y + 64, span), weight: 0.7 },
    text('Company name', margin, y + 75, 7, 'plain', 'muted'),
    text(block.company, margin, y + 88, fit(block.company, 294, 9, 'bold'), 'bold'),
    text('Title', margin + 300, y + 75, 7, 'plain', 'muted'));
  commands.push(...noteLines.map((line, i) => text(line, margin, noteEnd - (noteLines.length - 1 - i) * 9, 7, 'plain', 'muted')));
  return commands;
}

function framePageBlocks(blocks: readonly PaperPageBlock[], width: number, start: number, end: number, textMode?: PaperTextMode) {
  const right = width - margin;
  const span = width - margin * 2;
  const commands: PaperCommand[] = [];
  let y = start;
  for (const block of blocks) {
    switch (block.kind) {
      case 'waiver':
        commands.push(...waiverCommands(block, width, y, end));
        break;
      case 'facing-values': {
        for (const side of ['left', 'right'] as const) {
          const { label, value, detail } = block[side];
          const end = side === 'right';
          const x = end ? right : margin;
          const available = span * (end ? 0.33 : 0.65);
          const valueSize = end ? block.rightSize ?? 18 : 18;
          commands.push(text(label, x, y + 14, 8, 'bold', 'muted', end),
            text(value, x, y + (end && valueSize === 18 ? 36 : 34), sectionFit(value, available, valueSize, 'bold', textMode), 'bold', 'dark', end));
          if (detail) commands.push(text(detail, x, y + 50, sectionFit(detail, available, end ? 9 : 10, 'plain', textMode), 'plain', 'muted', end));
        }
        y += block.advance ?? 72;
        break;
      }
      case 'metric-boxes': {
        const boxWidth = span / block.entries.length;
        for (const [{ label, value, size }, i] of block.entries.map((entry, index) => [entry, index] as const)) {
          const x = margin + i * boxWidth;
          commands.push({ kind: 'box', x, y, width: boxWidth, height: block.height ?? 42, ink: 'rule' },
            text(label, x + 10, y + 14, sectionFit(label, boxWidth - 20, 7, 'bold', textMode), 'bold', 'muted'),
            text(value, x + 10, y + (block.height ? 34 : 32), sectionFit(value, boxWidth - 20, size ?? 12, 'bold', textMode), 'bold'));
        }
        y += block.advance ?? 64;
        break;
      }
      case 'progress':
        commands.push({ kind: 'fill', x: margin, y, width: span, height: 6, ink: 'light' });
        if (block.portion) commands.push({ kind: 'fill', x: margin, y, width: span * block.portion, height: 6, ink: 'dark' });
        commands.push(text(block.detail, margin, y + 20, sectionFit(block.detail, span, 8, 'plain', textMode), 'plain', 'muted'));
        y += 29;
        break;
      case 'work-list':
        commands.push(text(block.heading, margin, y + 13, 12, 'bold'));
        y += 21;
        for (const entry of block.entries) {
          const amountWidth = Math.max(70, sectionMeasure(entry.amount, 9, 'bold', textMode));
          commands.push(text(entry.name, margin, y + 10, sectionFit(entry.name, span - amountWidth - 10, 9, 'bold', textMode), 'bold'),
            text(entry.amount, right, y + 10, 9, 'bold', 'dark', true));
          if (entry.detail) {
            const { text: detail, face } = entry.detail;
            const line = detail.replace(/\s+/g, ' ');
            commands.push(text(line, margin, y + 19, sectionFit(line, span - amountWidth - 10, 7, face, textMode), face, face === 'bold' ? 'dark' : 'muted'));
          }
          commands.push({ ...rule(margin, y + 21, span), ink: 'rule' });
          y += 25;
        }
        for (const note of [block.note, block.attachment]) {
          if (!note) continue;
          const lines = sectionWrap(note, span, 8, 'plain', textMode);
          commands.push(...lines.map((line, i) => text(line, margin, y + 10 + i * 10, 8, 'plain', 'muted')));
          y += (lines.length - 1) * 10;
          y += 15;
        }
        break;
      case 'titled-copy': {
        commands.push(text(block.heading, margin, y + 13, 11, 'bold'),
          text(block.title, margin, y + 29, sectionFit(block.title, span, 12, 'bold', textMode), 'bold'),
          text(block.subheading, margin, y + 49, 9, 'bold', 'muted'));
        // Leave room below the approval rule for the shared authorization box when present.
        const authorization = blocks.find((entry) => entry.kind === 'authorization');
        const signatureSpace = authorization
          ? 17 + 24 + authorizationLines(authorization.body, span - 24, textMode).length * 10 + (authorization.signatureGap ?? 0)
            + authorization.lines.length * 46
          : 0;
        const available = Math.max(12, end - y - 113 - signatureSpace);
        let size = 10;
        let lines = sectionWrap(block.body, span, size, 'plain', textMode);
        if ((lines.length - 1) * (size + 0.5) > available) {
          // Reflow long scope on the same page without dropping any of its text.
          const copy = block.body.replace(/\s+/g, ' ');
          lines = sectionWrap(copy, span, size, 'plain', textMode);
          while ((lines.length - 1) * (size + 0.5) > available) {
            size *= 0.95;
            lines = sectionWrap(copy, span, size, 'plain', textMode);
          }
        }
        for (const [index, line] of lines.entries()) {
          commands.push(text(line, margin, y + 63 + index * (size + 0.5), size));
        }
        y += 84 + (lines.length - 1) * (size + 0.5);
        commands.push({ ...rule(margin, y, span), ink: 'rule' },
          text(block.status.label, margin, y + 16, 9, 'bold', 'muted'),
          text(block.status.value, margin + 70, y + 16, 10));
        y += 29;
        break;
      }
      case 'authorization': {
        y += 17;
        const top = y;
        const x = margin + 12;
        const lineWidth = Math.min(348, span - 24);
        commands.push(text(block.heading, x, y + 16, 11, 'bold'));
        y += 24;
        for (const line of authorizationLines(block.body, span - 24, textMode)) {
          commands.push(text(line, x, y + 8, 8, 'plain', 'muted'));
          y += 10;
        }
        y += block.signatureGap ?? 0;
        for (const line of block.lines) {
          y += 20;
          if (line.name) commands.push(text(line.name, x + 2, y - 8, fit(line.name, lineWidth - 75, 18, 'script'), 'script'));
          if (line.date) commands.push(text(line.date, x + lineWidth - 5, y - 8, 9, 'plain', 'dark', true));
          commands.push({ ...rule(x, y, lineWidth), weight: 0.7 },
            text(line.label, x, y + 12, 7, 'plain', 'muted'), text('Date', x + lineWidth - 70, y + 12, 7, 'plain', 'muted'));
          y += 26;
        }
        commands.push({ kind: 'box', x: margin, y: top, width: span, height: y - top, ink: 'rule' });
        break;
      }
    }
  }
  return commands;
}

function frameFixedTable(section: Extract<PaperSection, { kind: 'table-pages' }>, top: number, end: number, textMode?: PaperTextMode) {
  const { columns, groups, intro, totals } = section;
  const width = columns.reduce((sum, column) => sum + column.width, 0);
  const headerHeight = 16;
  const bandHeight = 14;
  const continuationTop = top + 4;
  const pages: PaperCommand[][] = [];
  let commands: PaperCommand[] = [];
  let y = top;

  function drawRow(row: FixedTableRow, style: 'header' | 'body' | 'total' = 'body') {
    const size = row.size ?? 7.5;
    const face = style === 'body' ? 'plain' : 'bold';
    const scope = String(row.cells[0] ?? '');
    const scopeWidth = columns[0]!.width - 10;
    const lines = sectionMeasure(scope, size, face, textMode) <= scopeWidth && !scope.includes('\n')
      ? [scope] : sectionWrap(scope, scopeWidth, size, face, textMode);
    const details = (row.detail ?? []).flatMap(({ text: value, face: detailFace }) =>
      sectionWrap(value.replace(/\s+/g, ' '), scopeWidth - 4, 6, detailFace, textMode).map((value) => ({ value, face: detailFace })));
    const height = style === 'header' ? headerHeight : style === 'total' ? 19 : 15 + (lines.length - 1) * 9 + details.length * 9;
    return { height, draw() {
      if (style === 'header' || row.shaded) {
        commands.push({ kind: 'fill', x: margin, y, width, height, ink: style === 'header' ? 'dark' : 'light' });
      }
      if (style === 'total') commands.push({ ...rule(margin, y + 1, width), weight: 1 });
      const ink = style === 'header' ? 'white' : 'dark';
      const base = y + (style === 'total' ? 15 : 11);
      for (const [index, value] of lines.entries()) {
        const alignRight = style === 'total';
        commands.push(text(value, margin + (alignRight ? columns[0]!.width - 5 : 5), base + index * 9, size, face, ink, alignRight));
      }
      for (const [index, detail] of details.entries()) {
        commands.push(text(detail.value, margin + 9, base + lines.length * 9 + index * 9,
          6, detail.face, detail.face === 'italic' ? 'muted' : 'dark'));
      }
      let x = margin + columns[0]!.width;
      for (const [i, column] of columns.entries()) {
        if (i === 0) continue;
        const value = style === 'header' ? column.heading : cellValue({ ...column, weight: 1 }, row.cells[i]);
        const cellFace = style === 'body' && column.bold ? 'bold' : face;
        const fontSize = sectionFit(value, column.width - 7, size, cellFace, textMode);
        commands.push(text(value, x + column.width - 5, base, fontSize, cellFace, ink, true));
        x += column.width;
      }
      if (style === 'body') commands.push({ ...rule(margin, y + height, width), ink: 'rule', weight: 0.25 });
      y += height;
    } };
  }

  function nextPage() {
    commands = [];
    pages.push(commands);
    y = continuationTop;
    if (pages.length === 1 && intro) {
      commands.push(text(intro.heading, margin, y + 13, 11, 'bold'));
      y += 18;
      for (const line of sectionWrap(intro.body, width, 9, 'plain', textMode)) {
        commands.push(text(line, margin, y + 10, 9));
        y += 11;
      }
      y += 15;
    }
    drawRow({ cells: columns.map(({ heading }) => heading), size: 7 }, 'header').draw();
  }

  function drawBand(value: string) {
    commands.push({ kind: 'fill', x: margin, y, width, height: bandHeight, ink: 'band' },
      text(value, margin + 5, y + 10, sectionFit(value, width - 10, 8, 'bold', textMode), 'bold'));
    y += bandHeight;
  }

  nextPage();
  const total = drawRow(totals, 'total');
  for (const [groupIndex, group] of groups.entries()) {
    if (!group.rows.length) continue;
    for (const [rowIndex, value] of group.rows.entries()) {
      const row = drawRow(value);
      const isLast = groupIndex === groups.length - 1 && rowIndex === group.rows.length - 1;
      const needed = row.height + (rowIndex === 0 ? bandHeight : 0) + (isLast ? total.height : 0);
      if (y + needed > end) {
        nextPage();
        drawBand(rowIndex === 0 ? group.band : `${group.band} (continued)`);
      } else if (rowIndex === 0) {
        drawBand(group.band);
      }
      row.draw();
    }
  }
  total.draw();
  return pages;
}

const flowMargin = 54;

function flowHeader(
  paper: PaperDescription,
  section: Extract<PaperSection, { kind: 'flow' }>,
  width: number,
  continuation: boolean,
  textMode?: PaperTextMode,
) {
  const span = width - flowMargin * 2;
  const right = width - flowMargin;
  const { name, address, phone, email, website, logo } = paper.letterhead;
  const commands: PaperCommand[] = [];
  let leftY = 48;
  if (logo) {
    const scale = Math.min(140 / logo.width, 30 / logo.height);
    const logoH = logo.height * scale;
    commands.push({ kind: 'logo', logo, x: flowMargin, y: 40, width: logo.width * scale, height: logoH });
    leftY = 40 + logoH + 4;
  } else if (name.trim()) {
    const nameLines = wrapFlow(name.trim(), span * 0.65, 11.5, 'bold', textMode);
    for (const [i, line] of nameLines.entries()) {
      commands.push(text(line, flowMargin, 52 + i * 14, 11.5, 'bold', 'dark'));
    }
    leftY = 52 + (nameLines.length - 1) * 14 + 4;
  }
  const addressText = address.trim().replace(/\r?\n\s*/g, ', ');
  if (addressText) {
    const addressLines = wrapFlow(addressText, span * 0.65, 8.5, 'plain', textMode);
    for (const line of addressLines) {
      leftY += 11;
      commands.push(text(line, flowMargin, leftY, 8.5, 'plain', 'muted'));
    }
  }
  const contact = [phone, email, website].map((part) => part?.trim() ?? '').filter(Boolean).join('  \u2022  ');
  if (contact) {
    leftY += 11;
    commands.push(text(contact, flowMargin, leftY, fitFlow(contact, span * 0.65, 8, 'plain', textMode), 'plain', 'muted'));
  }
  if (section.header.label) {
    commands.push(text(section.header.label, right, 52, fitFlow(section.header.label, span * 0.34, 8, 'bold', textMode), 'bold', 'muted', true));
  }
  const ruleY = Math.max(82, leftY + 12);
  commands.push({ ...rule(flowMargin, ruleY, span), ink: 'dark', weight: 0.9 });

  let y = ruleY;
  const titleText = continuation
    ? (section.continuationTitle ?? `${section.header.title} (continued)`)
    : section.header.title;
  const titleSize = continuation ? 17 : 26;
  const titleStep = continuation ? 21 : 30;
  y += continuation ? 32 : 44;
  const titleLines = wrapFlow(titleText, span, titleSize, 'serif', textMode);
  for (const [i, line] of titleLines.entries()) {
    commands.push(text(line, flowMargin, y + i * titleStep, titleSize, 'serif', 'dark'));
  }
  y += (titleLines.length - 1) * titleStep;

  const subtitle = section.header.detail?.text?.trim();
  if (subtitle) {
    const subSize = continuation ? 9.5 : 10.5;
    const subStep = continuation ? 13 : 14;
    y += continuation ? 15 : 18;
    const subLines = wrapFlow(subtitle, span, subSize, 'plain', textMode);
    for (const [i, line] of subLines.entries()) {
      commands.push(text(line, flowMargin, y + i * subStep, subSize, 'plain', 'muted'));
    }
    y += (subLines.length - 1) * subStep;
  }
  return { commands, bottom: y + (continuation ? 18 : 24) };
}

function flowCopyStyle(tone: 'body' | 'muted' | 'conspicuous' = 'body') {
  if (tone === 'conspicuous') return { face: 'bold' as const, size: 11, leading: 16, paraGap: 9, ink: 'dark' as const };
  if (tone === 'muted') return { face: 'plain' as const, size: 9.5, leading: 13.5, paraGap: 6, ink: 'muted' as const };
  return { face: 'plain' as const, size: 10, leading: 14.5, paraGap: 7, ink: 'dark' as const };
}

function flowMinHeight(block: PaperFlowBlock | undefined, span: number): number {
  if (!block) return 0;
  switch (block.kind) {
    case 'divider': return 24;
    case 'subheading': return wrapFlow(block.text, span, 15, 'serif').length * 19 + 16;
    case 'copy': {
      const style = flowCopyStyle(block.tone);
      return (block.boxed ? 24 : 0) + style.leading * 2;
    }
    case 'facts': return block.rows.length ? (block.rows[0]!.ruled ? 34 : 22) : 0;
    case 'amount-rows': return block.rows.length ? (block.rows[0]!.description ? 38 : 22) : 0;
    case 'banner': return 44;
    case 'signatures': return 80;
  }
}

function frameFlowSection(
  paper: PaperDescription,
  section: Extract<PaperSection, { kind: 'flow' }>,
  width: number,
  height: number,
  textMode?: PaperTextMode,
) {
  const span = width - flowMargin * 2;
  const right = width - flowMargin;
  const footerRuleY = height - 52;
  const contentEnd = footerRuleY - 14;
  const firstHeader = flowHeader(paper, section, width, false, textMode);
  const contHeader = flowHeader(paper, section, width, true, textMode);
  const pages: { continuation: boolean; commands: PaperCommand[] }[] = [];
  let commands: PaperCommand[] = [];
  let pageStart = firstHeader.bottom;
  let y = pageStart;

  function openPage(continuation: boolean) {
    commands = [];
    pages.push({ continuation, commands });
    pageStart = continuation ? contHeader.bottom : firstHeader.bottom;
    y = pageStart;
  }

  function ensureSpace(needed: number) {
    if (y > pageStart && y + needed > contentEnd) openPage(true);
  }

  openPage(false);

  for (const [blockIndex, block] of section.blocks.entries()) {
    switch (block.kind) {
      case 'banner': {
        const headingLines = wrapFlow(block.heading, span - 24, 9.5, 'bold');
        const itemLines = block.items.flatMap((item) => wrapFlow(`\u2022  ${item}`, span - 24, 9, 'plain'));
        const boxHeight = 10 + headingLines.length * 13.5 + (itemLines.length ? 4 + itemLines.length * 13 : 0) + 10;
        ensureSpace(boxHeight);
        commands.push(
          { kind: 'fill', x: flowMargin, y, width: span, height: boxHeight, ink: 'light' },
          { kind: 'box', x: flowMargin, y, width: span, height: boxHeight, ink: 'rule' },
        );
        let textY = y + 19;
        for (const line of headingLines) {
          commands.push(text(line, flowMargin + 12, textY, 9.5, 'bold', 'dark'));
          textY += 13.5;
        }
        if (itemLines.length) textY += 4;
        for (const line of itemLines) {
          commands.push(text(line, flowMargin + 12, textY, 9, 'plain', 'dark'));
          textY += 13;
        }
        y += boxHeight + 14;
        break;
      }
      case 'facts': {
        const labelWidth = block.labelWidth ?? 122;
        const valueX = flowMargin + labelWidth;
        const valueWidth = span - labelWidth;
        for (const row of block.rows) {
          const labelLines = wrapFlow(row.label, labelWidth - 10, 9.5, 'bold');
          const valueText = row.value?.trim() ?? '';
          const valueLines = valueText ? wrapFlow(valueText, valueWidth, 9.5, 'plain') : [];
          const rowLines = Math.max(labelLines.length, Math.max(1, valueLines.length));
          const rowGap = block.rowGap ?? (row.ruled ? 18 : 7);
          const rowHeight = rowLines * 13 + rowGap;
          ensureSpace(rowHeight);
          for (const [i, line] of labelLines.entries()) {
            commands.push(text(line, flowMargin, y + 10 + i * 13, 9.5, 'bold', 'dark'));
          }
          for (const [i, line] of valueLines.entries()) {
            commands.push(text(line, valueX, y + 10 + i * 13, 9.5, 'plain', 'dark'));
          }
          if (row.ruled) {
            const lineY = y + Math.max(1, valueLines.length) * 13 + 1;
            commands.push({ ...rule(valueX, lineY, valueWidth), ink: 'rule', weight: 0.6 });
          }
          y += rowHeight;
        }
        y += 6;
        break;
      }
      case 'divider': {
        if (y > pageStart) y += 4;
        ensureSpace(20);
        commands.push({ ...rule(flowMargin, y, span), ink: 'rule', weight: 0.6 });
        y += 18;
        break;
      }
      case 'subheading': {
        const lines = wrapFlow(block.text, span, 15, 'serif');
        const subHeight = lines.length * 19 + 8;
        const nextMin = flowMinHeight(section.blocks[blockIndex + 1], span);
        if (y > pageStart) y += 8;
        ensureSpace(subHeight + nextMin);
        for (const [i, line] of lines.entries()) {
          commands.push(text(line, flowMargin, y + 14 + i * 19, 15, 'serif', 'dark'));
        }
        y += subHeight;
        break;
      }
      case 'copy': {
        const style = flowCopyStyle(block.tone);
        const paragraphs = block.text.trim().split(/\r?\n\s*\r?\n/).filter((part) => part.trim().length > 0);
        if (!paragraphs.length) break;
        if (block.boxed) {
          const insetX = 14;
          const insetY = 12;
          const innerWidth = span - insetX * 2;
          const wrapped = paragraphs.map((paragraph) => wrapFlow(paragraph.trim(), innerWidth, style.size, style.face, textMode));
          ensureSpace(insetY * 2 + style.leading);
          let boxTop = y;
          y += insetY;
          for (const [pIndex, lines] of wrapped.entries()) {
            if (pIndex > 0) {
              if (y + style.paraGap + style.leading + insetY > contentEnd) {
                commands.push({ kind: 'box', x: flowMargin, y: boxTop, width: span, height: y + insetY - boxTop, ink: 'dark' });
                openPage(true);
                boxTop = y;
                y += insetY;
              } else {
                y += style.paraGap;
              }
            }
            for (const line of lines) {
              if (y + style.leading + insetY > contentEnd) {
                commands.push({ kind: 'box', x: flowMargin, y: boxTop, width: span, height: y + insetY - boxTop, ink: 'dark' });
                openPage(true);
                boxTop = y;
                y += insetY;
              }
              commands.push(text(line, flowMargin + insetX, y + style.size, style.size, style.face, style.ink));
              y += style.leading;
            }
          }
          commands.push({ kind: 'box', x: flowMargin, y: boxTop, width: span, height: y + insetY - boxTop, ink: 'dark' });
          y += insetY + 12;
        } else {
          for (const [pIndex, paragraph] of paragraphs.entries()) {
            const lines = wrapFlow(paragraph.trim(), span, style.size, style.face, textMode);
            if (pIndex > 0 && y > pageStart) y += style.paraGap;
            for (const line of lines) {
              if (y + style.leading > contentEnd) openPage(true);
              commands.push(text(line, flowMargin, y + style.size, style.size, style.face, style.ink));
              y += style.leading;
            }
          }
          y += 10;
        }
        break;
      }
      case 'amount-rows': {
        for (const row of block.rows) {
          const isTotal = row.emphasis === 'total';
          const isStrong = row.emphasis === 'strong';
          const face: FlowFace = isTotal || isStrong ? 'bold' : 'plain';
          const size = isTotal ? 10.5 : 10;
          const amountWidth = Math.max(88, measureFlow(row.amount, size, face) + 14);
          const labelWidth = span - amountWidth;
          const labelLines = wrapFlow(row.label, labelWidth, size, face);
          const descLines = row.description?.trim() ? wrapFlow(row.description.trim(), labelWidth, 9, 'plain') : [];
          const aboveSpace = row.ruleAbove ? 12 : 0;
          const belowSpace = row.ruleBelow ? 10 : 6;
          const bodyHeight = labelLines.length * 14 + (descLines.length ? descLines.length * 12.5 + 3 : 0);
          ensureSpace(aboveSpace + bodyHeight + belowSpace);
          if (row.ruleAbove) {
            commands.push({ ...rule(flowMargin, y + 3, span), ink: 'rule', weight: 0.6 });
            y += 12;
          }
          for (const [i, line] of labelLines.entries()) {
            commands.push(text(line, flowMargin, y + 10 + i * 14, size, face, 'dark'));
          }
          commands.push(text(row.amount, right, y + 10, fitFlow(row.amount, amountWidth - 4, size, face), face, 'dark', true));
          y += labelLines.length * 14;
          if (descLines.length) {
            y += 3;
            for (const [i, line] of descLines.entries()) {
              commands.push(text(line, flowMargin, y + 8 + i * 12.5, 9, 'plain', 'muted'));
            }
            y += descLines.length * 12.5;
          }
          if (row.ruleBelow) {
            commands.push({ ...rule(flowMargin, y + 5, span), ink: 'rule', weight: 0.5 });
            y += 12;
          } else {
            y += 6;
          }
        }
        y += 6;
        break;
      }
      case 'signatures': {
        const sigLineWidth = 304;
        const dateX = flowMargin + 344;
        const dateWidth = span - 344;
        const headingLines = block.heading ? wrapFlow(block.heading, span, 15, 'serif') : [];
        const noticeLines = block.notice ? wrapFlow(block.notice, span - 20, 9, 'bold') : [];
        const leadLines = block.leadIn ? wrapFlow(block.leadIn, span, 10, 'plain') : [];
        const noticeHeight = noticeLines.length ? noticeLines.length * 13 + 14 : 0;
        const rowsHeight = block.lines.reduce((sum, line) => sum + (line.caption?.trim() ? 76 : 64), 0);
        const totalHeight =
          (headingLines.length ? headingLines.length * 19 + 12 : 0)
          + (noticeHeight ? noticeHeight + 12 : 0)
          + (leadLines.length ? leadLines.length * 14.5 + 14 : 0)
          + rowsHeight;
        if (y > pageStart) y += 10;
        ensureSpace(totalHeight);
        if (headingLines.length) {
          for (const [i, line] of headingLines.entries()) {
            commands.push(text(line, flowMargin, y + 14 + i * 19, 15, 'serif', 'dark'));
          }
          y += headingLines.length * 19 + 12;
        }
        if (noticeLines.length) {
          commands.push(
            { kind: 'fill', x: flowMargin, y, width: span, height: noticeHeight, ink: 'light' },
            { kind: 'box', x: flowMargin, y, width: span, height: noticeHeight, ink: 'rule' },
          );
          for (const [i, line] of noticeLines.entries()) {
            commands.push(text(line, flowMargin + 10, y + 15 + i * 13, 9, 'bold', 'dark'));
          }
          y += noticeHeight + 12;
        }
        if (leadLines.length) {
          for (const [i, line] of leadLines.entries()) {
            commands.push(text(line, flowMargin, y + 10 + i * 14.5, 10, 'plain', 'dark'));
          }
          y += leadLines.length * 14.5 + 14;
        }
        for (const line of block.lines) {
          const ruleY = y + 36;
          commands.push(
            { ...rule(flowMargin, ruleY, sigLineWidth), ink: 'dark', weight: 0.75 },
            { ...rule(dateX, ruleY, dateWidth), ink: 'dark', weight: 0.75 },
            text(line.label, flowMargin, ruleY + 14, fitFlow(line.label, sigLineWidth, 9.5, 'bold'), 'bold', 'dark'),
            text(line.dateLabel ?? 'Date', dateX, ruleY + 14, 9.5, 'plain', 'dark'),
          );
          const caption = line.caption?.trim();
          if (caption) {
            commands.push(text(caption, flowMargin, ruleY + 26, fitFlow(caption, sigLineWidth, 8.5, 'plain'), 'plain', 'muted'));
            y += 76;
          } else {
            y += 64;
          }
        }
        break;
      }
    }
  }

  return pages.map(({ continuation, commands: body }) => ({
    headerCommands: (continuation ? contHeader : firstHeader).commands,
    body,
    footerRuleY,
  }));
}

function frameDocumentSection(
  paper: PaperDescription,
  section: Extract<PaperSection, { kind: 'document' }>,
  width: number,
  height: number,
  textMode?: PaperTextMode,
) {
  const measureRun = textMode ? measurePaperText : measure;
  const checkText = (value: string) => {
    if (textMode) checkPaperWrapWhitespace(value);
  };
  const wrapText = (value: string, available: number, size: number, face: HelveticaFace = 'plain') =>
    wrappedText(value, available, size, face, measureRun);
  const fitText = (value: string, available: number, size: number, face: HelveticaFace) => {
    checkText(value);
    return fit(value, available, size, face, measureRun);
  };
  const left = 48;
  const right = width - left;
  const valueX = right - 20;
  const bottom = height - 47;
  const span = right - left;
  const pages: PaperCommand[][] = [];
  let page: PaperCommand[] = [];
  let y = 0;

  function nextPage() {
    page = [];
    pages.push(page);
    if (paper.mark) {
      const markWidth = measure(paper.mark, 110, 'bold');
      page.push(text(paper.mark, (width - markWidth * 0.866) / 2, (height + markWidth * 0.5) / 2, 110, 'bold', 'mark', false, 30));
    }
    if (pages.length > 1) {
      const seller = section.header.label ?? '';
      const title = section.header.title;
      checkText(seller);
      checkText(title);
      const name = seller.replace(/[ \t\r\n]+/g, ' ').replace(/^ | $/g, '');
      if (name) page.push(text(name, left, 62, fitText(name, span * 0.44, 12, 'bold'), 'bold'));
      page.push(text(title, right, 62, fitText(title, span * 0.54, 12, 'bold'), 'bold', 'dark', true));
      y = 82;
    }
  }

  function reserve(points: number) {
    if (y + points > bottom) nextPage();
  }

  function heading(block: Extract<PaperDocumentBlock, { kind: 'document-heading' }>) {
    const { name, title, fields, notice } = block;
    page.push(text(title, right, 66, fitText(title, span * 0.40, 22, 'bold'), 'bold', 'dark', true));
    for (const [index, field] of fields.entries()) {
      const baseline = 86 + index * 13;
      checkText(field.label);
      page.push(text(field.label, right - 112, baseline, 9, 'plain', 'muted', true),
        text(field.text, right, baseline, fitText(field.text, 109, 9.5, 'bold'), 'bold', 'dark', true));
    }
    y = 62;
    checkText(name);
    if (name) {
      for (const line of name.split(/\r?\n/).flatMap((part) => wrapText(part, span * 0.56, 16, 'bold'))) {
        reserve(4);
        page.push(text(line, left, y, 16, 'bold'));
        y += 16;
      }
    }
    const details = block.details.flatMap((line) => wrapText(line, span * 0.56, 9));
    for (const line of details) {
      reserve(4);
      page.push(text(line, left, y, 9, 'plain', 'muted'));
      y += 12;
    }
    y = Math.max(pages.length === 1 ? Math.max(128, 102 + fields.length * 13) : 0, y);
    reserve(notice ? 18 : 0);
    if (notice) {
      page.push(text(notice, left, y, fitText(notice, span, 10, 'bold'), 'bold'));
      y += 18;
    }
    page.push({ ...rule(left, y, span), weight: 0.75, ink: 'rule' });
  }

  function pairedDetails(block: Extract<PaperDocumentBlock, { kind: 'paired-details' }>) {
    const gap = 48;
    const columnWidth = block.columns.length === 1 ? (span + gap) / 2 : (span - gap * (block.columns.length - 1)) / block.columns.length;
    const columns = block.columns.map(({ label, lines }, index) => {
      checkText(label);
      return {
        label,
        x: block.columns.length === 1 ? left : left + index * (columnWidth + gap),
        lines: lines.flatMap(({ text: value, face }) => {
          checkText(value);
          return value.split(/\r?\n/).flatMap((part) => wrapText(part, columnWidth, 9.5, face).map((line) => ({ value: line, face })));
        }),
      };
    });
    const depth = Math.max(1, ...columns.map(({ lines }) => lines.length));
    for (let start = 0; start < depth;) {
      reserve(46.5);
      const room = Math.floor((bottom - y - 46.5) / 12.5) + 1;
      const count = Math.min(room, depth - start);
      for (const { x, label, lines } of columns) {
        if (start && start >= lines.length) continue;
        page.push(text(label, x, y + 18, 8, 'bold', 'muted'));
        for (const [index, { value, face }] of lines.slice(start, start + count).entries()) {
          page.push(text(value, x, y + 32 + index * 12.5, 9.5, face));
        }
      }
      y += 46.5 + (count - 1) * 12.5;
      start += count;
      if (start < depth) nextPage();
    }
  }

  function headedRows(block: Extract<PaperDocumentBlock, { kind: 'headed-rows' }>) {
    checkText(block.textHeading);
    checkText(block.valueHeading);
    const columns = block.detailColumns ?? [];
    const detailsWidth = columns.reduce((width, column) => width + column.width, 0);
    let detailRight = valueX - 108 - detailsWidth;
    const detailColumns = columns.map((column) => {
      detailRight += column.width;
      return { ...column, x: detailRight };
    });
    const descriptionWidth = span - 126 - detailsWidth;
    const rows = block.rows.map((row) => ({ ...row, description: wrapText(row.text, descriptionWidth, 9.5) }));
    const firstDepth = (length: number) => 27.5 + (detailColumns.length ? Math.max(0, Math.min(3, length) - 1) : 0) * 12.5;
    function band() {
      page.push({ kind: 'fill', x: left, y, width: span, height: 20, ink: 'band' },
        text(block.textHeading, left + 6, y + 14, 8.5, 'bold', 'muted'),
        ...detailColumns.map(({ heading, x }) => text(heading, x, y + 14, 8.5, 'bold', 'muted', true)),
        text(block.valueHeading, valueX, y + 14, 8.5, 'bold', 'muted', true));
      y += 26;
    }
    reserve(26 + (rows[0] ? firstDepth(rows[0].description.length) : 0));
    band();
    for (const row of rows) {
      const { description } = row;
      for (let start = 0; start < description.length;) {
        if (y + (start === 0 ? firstDepth(description.length) : 27.5) > bottom) {
          nextPage();
          band();
        }
        const room = Math.floor((bottom - y - 27.5) / 12.5) + 1;
        const chunk = description.slice(start, start + room);
        chunk.forEach((line, index) => page.push(text(line, left + 6, y + 12 + index * 12.5, 9.5)));
        if (start === 0) {
          detailColumns.forEach(({ width, x }, index) => {
            const value = row.details?.[index];
            if (value !== undefined) page.push(text(value, x, y + 12, fitText(value, width - 6, 9.5, 'plain'), 'plain', 'dark', true));
          });
          page.push(text(row.value, valueX, y + 12, fitText(row.value, 102, 9.5, 'plain'), 'plain', 'dark', true));
          if (row.suffix) page.push(text(row.suffix, right - 13, y + 12, fitText(row.suffix, 13, 9.5, 'plain')));
        }
        start += chunk.length;
        y += 27.5 + (chunk.length - 1) * 12.5;
        page.push({ ...rule(left, y, span), ink: 'rule' });
      }
    }
  }

  function alignedTotals(block: Extract<PaperDocumentBlock, { kind: 'aligned-totals' }>) {
    const totalOffset = 26 + block.rows.length * 14.5;
    const depth = totalOffset + (block.note ? 17 : 2);
    reserve(depth);
    function measureRow(label: string, value: string, size: number, face: 'plain' | 'bold') {
      checkText(label);
      const valueSize = fitText(value, span * 0.62, size, face);
      const labelRight = Math.min(valueX - 54, valueX - measureRun(value, valueSize, face) - 14);
      const labelSize = fitText(label, Math.max(40, labelRight - left), size, face);
      const labelLeft = labelRight - measureRun(label, labelSize, face);
      return { valueSize, labelRight, labelSize, labelLeft };
    }
    const drawRow = (label: string, value: string, baseline: number, size: number, face: 'plain' | 'bold') => {
      const { valueSize, labelRight, labelSize } = measureRow(label, value, size, face);
      page.push(text(label, labelRight, baseline, labelSize, face, face === 'bold' ? 'dark' : 'muted', true),
        text(value, valueX, baseline, valueSize, face, 'dark', true));
    };
    const totalMetrics = measureRow(block.total.label, block.total.value, 12, 'bold');
    const ruleX = Math.max(left, Math.min(left + span * (216 / 516), totalMetrics.labelLeft));
    block.rows.forEach(({ label, value }, index) => drawRow(label, value, y + 18 + index * 14.5, 9.5, 'plain'));
    page.push({ ...rule(ruleX, y + totalOffset - 12, right - ruleX), weight: 0.75, ink: 'rule' });
    drawRow(block.total.label, block.total.value, y + totalOffset, 12, 'bold');
    if (block.note) {
      checkText(block.note);
      page.push(text(block.note, left, y + depth, 8, 'plain', 'muted'));
    }
    y += block.note ? depth : totalOffset;
  }

  nextPage();
  for (const block of section.blocks) {
    switch (block.kind) {
      case 'document-heading': heading(block); break;
      case 'paired-details': pairedDetails(block); break;
      case 'headed-rows': headedRows(block); break;
      case 'aligned-totals': alignedTotals(block); break;
      case 'document-copy':
        if (block.heading) {
          checkText(block.heading);
          reserve(36);
          y += 23;
          page.push(text(block.heading, left, y, 8, 'bold', 'muted'));
        }
        for (const line of wrapText(block.text, span, block.heading ? 9.5 : 8)) {
          const advance = block.heading ? 12.5 : 20;
          reserve(advance);
          y += advance;
          page.push(text(line, left, y, block.heading ? 9.5 : 8, 'plain', block.heading ? 'dark' : 'muted'));
        }
        break;
    }
  }
  const footerTitle = section.footer.right ?? paper.title;
  checkText(footerTitle);
  const { prefix, separator } = section.pagination;
  for (const [index, current] of pages.entries()) {
    current.push(text(`${footerTitle} · ${prefix}${index + 1}${separator}${pages.length}`, right - 4, height - 26, 8, 'plain', 'muted', true));
  }
  if (textMode) positionPaperCommands(pages);
  return pages;
}

function frameSections(paper: PaperDescription, width: number, height: number, textMode?: PaperTextMode, packetTextMode?: PaperTextMode) {
  const continuous = paper.pageNumbers === 'continuous';
  const hasFlow = paper.sections!.some((section) => section.kind === 'flow');
  if (!continuous && !hasFlow) {
    const pages: PaperCommand[][] = [];
    const span = width - margin * 2;
    const footerY = height - 24;
    for (const section of paper.sections!) {
      if (section.kind === 'flow') continue;
      if (section.kind === 'document') {
        pages.push(...frameDocumentSection(paper, section, width, height, textMode));
        continue;
      }
      const { bottom } = sectionHeader(paper, section, width, undefined, packetTextMode);
      const contents = section.kind === 'table-pages' ? frameFixedTable(section, bottom, height - 137, packetTextMode)
        : [framePageBlocks(section.blocks, width, bottom + 16, footerY - 5, packetTextMode)];
      for (const [index, commands] of contents.entries()) {
        const { left, center, right } = section.footer;
        const full: PaperCommand[] = [];
        if (paper.mark) {
          const markWidth = measure(paper.mark, 110, 'bold');
          full.push(text(paper.mark, (width - markWidth * 0.866) / 2, (height + markWidth * 0.5) / 2, 110, 'bold', 'mark', false, 30));
        }
        full.push(...sectionHeader(paper, section, width, section.kind === 'table-pages' ? `Page ${index + 1} of ${contents.length}` : undefined, packetTextMode).commands,
          ...commands,
          { ...rule(margin, footerY, span), ink: 'rule' },
          text(left, margin, footerY + 12, sectionFit(left, span * 0.23, 7, 'plain', packetTextMode), 'plain', 'muted'),
          { ...text(center, width / 2, footerY + 12, sectionFit(center, span * 0.50, 7, 'plain', packetTextMode), 'plain', 'muted'), center: true });
        if (right) full.push(text(right, width - margin - 5, footerY + 12, 7, 'plain', 'muted', true));
        pages.push(full);
      }
    }
    return pages;
  }

  type FramedEntry =
    | { kind: 'flow'; section: Extract<PaperSection, { kind: 'flow' }>; pages: ReturnType<typeof frameFlowSection> }
    | { kind: 'document'; pages: PaperCommand[][] }
    | { kind: 'standard'; section: Exclude<PaperSection, { kind: 'flow' | 'document' }>; pages: PaperCommand[][] };

  const framed: FramedEntry[] = [];
  const standardFooterY = height - 24;
  for (const section of paper.sections!) {
    if (section.kind === 'flow') {
      framed.push({ kind: 'flow', section, pages: frameFlowSection(paper, section, width, height, packetTextMode) });
    } else if (section.kind === 'document') {
      framed.push({ kind: 'document', pages: frameDocumentSection(paper, section, width, height, textMode) });
    } else {
      const { bottom } = sectionHeader(paper, section, width, undefined, packetTextMode);
      const contents = section.kind === 'table-pages' ? frameFixedTable(section, bottom, height - 137, packetTextMode)
        : [framePageBlocks(section.blocks, width, bottom + 16, standardFooterY - 5, packetTextMode)];
      framed.push({ kind: 'standard', section, pages: contents });
    }
  }

  const totalPages = framed.reduce((sum, entry) => sum + entry.pages.length, 0);
  const pages: PaperCommand[][] = [];
  let globalPage = 0;

  for (const entry of framed) {
    if (entry.kind === 'document') {
      globalPage += entry.pages.length;
      pages.push(...entry.pages);
    } else if (entry.kind === 'flow') {
      const span = width - flowMargin * 2;
      const right = width - flowMargin;
      for (const [index, page] of entry.pages.entries()) {
        globalPage += 1;
        const full: PaperCommand[] = [];
        if (paper.mark) {
          const markWidth = measure(paper.mark, 110, 'bold');
          full.push(text(paper.mark, (width - markWidth * 0.866) / 2, (height + markWidth * 0.5) / 2, 110, 'bold', 'mark', false, 30));
        }
        const pageTag = continuous
          ? `${entry.section.sectionLabel} / ${globalPage} of ${totalPages}`
          : `${entry.section.sectionLabel} / ${index + 1} of ${entry.pages.length}`;
        const leftText = entry.section.footer.left;
        full.push(
          ...page.headerCommands,
          ...page.body,
          { ...rule(flowMargin, page.footerRuleY, span), ink: 'rule', weight: 0.5 },
          text(leftText, flowMargin, page.footerRuleY + 16, fitFlow(leftText, span * 0.54, 8.5, 'plain', packetTextMode), 'plain', 'muted'),
          text(pageTag, right, page.footerRuleY + 16, fitFlow(pageTag, span * 0.44, 8.5, 'plain', packetTextMode), 'plain', 'muted', true),
        );
        pages.push(full);
      }
    } else {
      const span = width - margin * 2;
      for (const [index, commands] of entry.pages.entries()) {
        globalPage += 1;
        const { left, center, right } = entry.section.footer;
        const full: PaperCommand[] = [];
        if (paper.mark) {
          const markWidth = measure(paper.mark, 110, 'bold');
          full.push(text(paper.mark, (width - markWidth * 0.866) / 2, (height + markWidth * 0.5) / 2, 110, 'bold', 'mark', false, 30));
        }
        const localNumber = !continuous && entry.section.kind === 'table-pages'
          ? `Page ${index + 1} of ${entry.pages.length}`
          : undefined;
        const rightText = continuous
          ? `${right || entry.section.header.title || 'Accepted proposal'} / ${globalPage} of ${totalPages}`
          : right;
        full.push(
          ...sectionHeader(paper, entry.section, width, localNumber, packetTextMode).commands,
          ...commands,
          { ...rule(margin, standardFooterY, span), ink: 'rule' },
          text(left, margin, standardFooterY + 12, sectionFit(left, span * 0.23, 7, 'plain', packetTextMode), 'plain', 'muted'),
          ...(center ? [{ ...text(center, width / 2, standardFooterY + 12, sectionFit(center, span * 0.44, 7, 'plain', packetTextMode), 'plain', 'muted'), center: true }] : []),
          ...(rightText ? [text(rightText, width - margin - 5, standardFooterY + 12, sectionFit(rightText, span * 0.30, 7, 'plain', packetTextMode), 'plain', 'muted', true)] : []),
        );
        pages.push(full);
      }
    }
  }
  return pages;
}

function validateDrawPacketText(paper: PaperDescription, textMode: PaperTextMode) {
  const tools = paperTextHelpers(textMode);
  const checkRaw = (value: string | undefined, field: string) => {
    if (value) tools.checkRaw(value, field);
  };
  const checkSerif = (value: string | undefined, field: string) => {
    if (!value) return;
    checkPaperWrapWhitespace(value, field);
    for (const segment of value.split(/\r?\n|[ \t]+/)) {
      if (segment) withField(field, () => measureWinAnsiText(segment, 10, 'plain'));
    }
  };
  const checkScript = (value: string | undefined, field: string) => {
    if (!value) return;
    checkPaperWrapWhitespace(value, field);
    withField(field, () => checkPaperSignatureText(value));
  };

  checkRaw(paper.letterhead.name, 'letterhead name');
  checkRaw(paper.letterhead.address, 'letterhead address');
  checkRaw(paper.letterhead.phone, 'letterhead phone');
  checkRaw(paper.letterhead.email, 'letterhead email');
  checkRaw(paper.letterhead.website, 'letterhead website');

  for (const section of paper.sections ?? []) {
    checkRaw(section.header.label, 'section header label');
    if (section.kind === 'flow') {
      checkSerif(section.header.title, 'section title');
      checkSerif(section.continuationTitle, 'section continuation title');
      checkRaw(section.sectionLabel, 'section label');
    } else {
      checkRaw(section.header.title, 'section title');
    }
    checkRaw(section.header.detail?.text, 'section header detail');
    checkRaw(section.footer.left, 'footer');
    checkRaw(section.footer.center, 'footer');
    checkRaw(section.footer.right, 'footer');

    if (section.kind === 'page') {
      for (const block of section.blocks) {
        switch (block.kind) {
          case 'facing-values':
            checkRaw(block.left.label, 'cover label');
            checkRaw(block.left.value, 'project label');
            checkRaw(block.left.detail, 'project detail');
            checkRaw(block.right.label, 'cover label');
            checkRaw(block.right.value, 'draw value');
            checkRaw(block.right.detail, 'draw detail');
            break;
          case 'metric-boxes':
            for (const entry of block.entries) {
              checkRaw(entry.label, 'metric label');
              checkRaw(entry.value, 'metric value');
            }
            break;
          case 'progress':
            checkRaw(block.detail, 'progress detail');
            break;
          case 'work-list':
            checkRaw(block.heading, 'work list heading');
            for (const entry of block.entries) {
              checkRaw(entry.name, 'line name');
              checkRaw(entry.amount, 'line amount');
              checkRaw(entry.detail?.text, 'line note');
            }
            checkRaw(block.note, 'work list note');
            checkRaw(block.attachment, 'work list attachment');
            break;
          case 'titled-copy':
            checkRaw(block.heading, 'change order heading');
            checkRaw(block.title, 'change order description');
            checkRaw(block.subheading, 'change order subheading');
            checkRaw(block.body, 'change order scope');
            checkRaw(block.status.label, 'change order status');
            checkRaw(block.status.value, 'change order status');
            break;
          case 'authorization':
            checkRaw(block.heading, 'authorization heading');
            checkRaw(block.body, 'authorization wording');
            for (const line of block.lines) {
              checkRaw(line.label, 'signature label');
              checkRaw(line.date, 'signature date');
              checkScript(line.name, 'signer name');
            }
            break;
          case 'waiver':
            checkRaw(block.title, 'waiver title');
            checkRaw(block.citation, 'waiver citation');
            for (const part of block.copy) checkRaw(part.text, 'waiver copy');
            checkRaw(block.note, 'waiver note');
            for (const entry of [...block.left, ...block.right]) {
              checkRaw(entry.label, 'waiver field');
              checkRaw(entry.value, 'waiver value');
            }
            checkRaw(block.date, 'waiver date');
            checkRaw(block.company, 'waiver company');
            checkScript(block.signer, 'waiver signer');
            break;
        }
      }
    } else if (section.kind === 'table-pages') {
      if (section.intro) {
        checkRaw(section.intro.heading, 'overview heading');
        checkRaw(section.intro.body, 'project overview');
      }
      for (const column of section.columns) checkRaw(column.heading, 'column heading');
      for (const group of section.groups) {
        checkRaw(group.band, 'category');
        for (const row of group.rows) {
          checkRaw(String(row.cells[0] ?? ''), 'scope of work');
          for (const detail of row.detail ?? []) checkRaw(detail.text, 'line note');
        }
      }
      checkRaw(String(section.totals.cells[0] ?? ''), 'totals label');
    } else if (section.kind === 'flow') {
      for (const block of section.blocks) {
        if (block.kind === 'copy') checkRaw(block.text, 'owner item adjustment');
      }
    }
  }
}

/**
 * Lay out a Draw packet (`draw-packet` v1) with optional Latin Extended + Han fallback text support.
 * Plain WinAnsi packets produce identical commands to `framePaper(paper)`; non-WinAnsi packets position
 * exact fallback runs and refuse unsupported Unicode explicitly before any font asset is loaded.
 */
export function frameDrawPacketPaper(paper: PaperDescription, textMode?: PaperTextMode) {
  if (!textMode) return framePaper(paper);
  const wide = paper.page.direction === 'wide';
  const [width, height] = wide ? [792, 612] : [612, 792];
  if (!paper.sections || paper.sections.length === 0
    || !paper.sections.every((section) => section.kind === 'page' || section.kind === 'table-pages' || section.kind === 'flow')) {
    throw new Error('Draw packet fallback text mode requires draw-packet sections.');
  }
  validateDrawPacketText(paper, textMode);
  const pages = frameSections(paper, width, height, undefined, textMode);
  positionPaperCommands(pages);
  for (const commands of pages) {
    for (const command of commands) {
      if (command.kind !== 'text') continue;
      if (command.face === 'serif') measureWinAnsiText(command.value, command.size, 'plain');
      else if (command.face === 'script') checkPaperSignatureText(command.value);
    }
  }
  return { width, height, pages };
}

/** Lay out the fixed pages once. The visual preview and the writer consume the same positioned words and rules. */
export function framePaper(paper: PaperDescription, textMode?: PaperTextMode) {
  const wide = paper.page.direction === 'wide';
  const [width, height] = wide ? [792, 612] : [612, 792];
  if (paper.sections) {
    const firstNonDocument = paper.sections.findIndex((section) => section.kind !== 'document');
    const supportsTextMode = paper.pageNumbers !== 'continuous'
      && paper.sections.length > 0
      && paper.sections[0]!.kind === 'document'
      && (firstNonDocument === -1
        || (paper.sections[firstNonDocument]!.kind !== 'flow'
          && paper.sections.slice(firstNonDocument).every((section) => section.kind === 'page' || section.kind === 'table-pages' || section.kind === 'flow')));
    if (textMode && !supportsTextMode) throw new Error('Local fallback is available for block papers only.');
    return { width, height, pages: frameSections(paper, width, height, textMode) };
  }
  const measureRun = textMode ? measurePaperText : measure;
  const contentWidth = width - margin * 2;
  const header = makeLetterhead(paper, width, measureRun);
  const start = header.bottom + 16;
  const footer = height - margin - 15;
  const end = footer - 10;
  const pages: PaperCommand[][] = [];
  let page: PaperCommand[] = [];
  let y = start;

  function nextPage() {
    page = [];
    if (paper.mark) {
      const size = 110;
      const markWidth = measure(paper.mark, size, 'bold');
      page.push(text(paper.mark, (width - markWidth * 0.866) / 2, (height + markWidth * 0.5) / 2, size, 'bold', 'mark', false, 30));
    }
    page.push(...header.commands);
    pages.push(page);
    y = start;
  }

  function ensureSpace(needed: number) {
    if (needed > end - start) throw new Error('A paper block is taller than the printable area.');
    if (y + needed > end) nextPage();
  }

  const items = paper.blocks.map((block) => {
    switch (block.kind) {
      case 'table': {
        const table = tableRows(block.columns, block.rows, contentWidth, measureRun);
        return { height: table.header.height + (table.rows[0]?.height ?? 0), draw() {
          for (const [index, row] of table.rows.entries()) {
            if (index === 0 || y + row.height > end) {
              ensureSpace(table.header.height + row.height);
              page.push(...table.header.draw(y));
              y += table.header.height;
            }
            page.push(...row.draw(y));
            y += row.height;
          }
        } };
      }
      case 'heading': {
        const lines = wrappedText(block.text, contentWidth, 13, 'bold', measureRun);
        return { heading: true, height: lines.length * 16, draw() {
          for (const line of lines) {
            page.push(text(line, margin, y + 12, 13, 'bold'));
            y += 16;
          }
        } };
      }
      case 'signature':
        return { height: 64, draw() {
          page.push(...signature(block, y, measureRun));
          y += 64;
        } };
      case 'paragraph':
      case 'box': {
        const inset = block.kind === 'box' ? padding : 0;
        const lines = wrap(paragraphRuns(block.parts, measureRun), contentWidth - inset * 2, bodySize, measureRun);
        const height = lines.length * lineHeight + inset * 2;
        return { height: inset ? height : lineHeight, draw() {
          if (inset) page.push({ kind: 'box', x: margin, y, width: contentWidth, height });
          y += inset;
          for (const line of lines) {
            if (!inset) ensureSpace(lineHeight);
            for (const { run, x } of line) {
              if ('value' in run) page.push(text(run.value, margin + inset + x, y + 10, bodySize, run.face));
              else page.push(rule(margin + inset + x, y + 11, run.blank));
            }
            y += lineHeight;
          }
          y += inset;
        } };
      }
    }
  });

  nextPage();
  for (const [index, item] of items.entries()) {
    let needed = item.height;
    if ('heading' in item) {
      for (let next = index + 1; next < items.length; next += 1) {
        const following = items[next]!;
        needed += blockGap + following.height;
        if (!('heading' in following)) break;
      }
    }
    ensureSpace(needed);
    item.draw();
    y += blockGap;
  }

  for (const [index, commands] of pages.entries()) {
    const left = [paper.shortName, paper.number].filter(Boolean).join(' · ');
    commands.push(
      rule(margin, footer, contentWidth),
      text(left, margin, footer + 12, fit(left, contentWidth - 90, 9, 'plain', measureRun), 'plain', 'muted'),
      text(`Page ${index + 1} of ${pages.length}`, width - margin, footer + 12, 9, 'plain', 'muted', true),
    );
  }
  if (textMode) positionPaperCommands(pages);
  return { width, height, pages };
}

function positionPaperCommands(pages: readonly (readonly PaperCommand[])[]) {
  for (const commands of pages) {
    for (const command of commands) {
      if (command.kind !== 'text' || command.face === 'script' || command.face === 'serif' || command.runs) continue;
      const runs = positionPaperText({ ...command, face: command.face });
      if (runs) command.runs = runs;
    }
  }
}

function withField<T>(field: string | undefined, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof UnsupportedPaperText && field && !error.field) {
      throw new UnsupportedPaperText(String.fromCodePoint(error.codePoint), field);
    }
    throw error;
  }
}

/** Shared text measurement, wrapping, validation, command and fallback-positioning helpers for standalone paper layouts. */
export function paperTextHelpers(textMode?: PaperTextMode) {
  const measureRun: MeasureText = textMode ? measurePaperText : measureWinAnsiText;
  return {
    measure(value: string, size: number, face: HelveticaFace = 'plain', field?: string) {
      return withField(field, () => measureRun(value, size, face));
    },
    check(value: string, field?: string) {
      checkPaperWrapWhitespace(value, field);
    },
    checkRaw(value: string, field?: string) {
      checkPaperWrapWhitespace(value, field);
      for (const segment of value.split(/\r?\n|[ \t]+/)) {
        if (segment) withField(field, () => measureRun(segment, 10, 'plain'));
      }
    },
    fit(value: string, width: number, size: number, face: HelveticaFace = 'plain', field?: string) {
      checkPaperWrapWhitespace(value, field);
      return withField(field, () => fit(value, width, size, face, measureRun));
    },
    wrap(value: string, available: number, size: number, face: HelveticaFace = 'plain', field?: string) {
      checkPaperWrapWhitespace(value, field);
      return withField(field, () => wrappedText(value, available, size, face, measureRun));
    },
    text,
    position(pages: readonly (readonly PaperCommand[])[]) {
      if (!textMode) {
        for (const commands of pages) {
          for (const command of commands) {
            if (command.kind !== 'text' || command.face === 'script' || command.face === 'serif') continue;
            measureWinAnsiText(command.value, command.size, command.face);
          }
        }
        return;
      }
      positionPaperCommands(pages);
    },
  };
}

export function paperFallbackFaces(pages: readonly (readonly PaperCommand[])[]) {
  const fonts = new Set<PaperFallbackFont>();
  for (const commands of pages) {
    for (const command of commands) {
      if (command.kind !== 'text' || !command.runs) continue;
      for (const run of command.runs) if (run.font) fonts.add(run.font);
    }
  }
  return [...fonts];
}
