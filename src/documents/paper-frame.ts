import { helveticaAscii, invoiceTextRuns, measureInvoiceText, type InvoiceTextRun } from './invoice-text.ts';
import { formatMoney } from '../draws/model.ts';
import type { FixedTableRow, PaperBlock, PaperDescription, PaperFlowBlock, PaperFlowSection, PaperLogo, PaperPageBlock, PaperSection, ParagraphPart, TableColumn, TableRow } from './paper.ts';

type Face = 'plain' | 'bold' | 'italic' | 'script';
export const gray = { dark: 28, muted: 105, band: 235, mark: 239, light: 242, rule: 205, white: 255 } as const;
type Ink = keyof typeof gray;

export type PaperCommand =
  | { kind: 'text'; value: string; x: number; y: number; size: number; face: Face; ink: Ink; right?: boolean; center?: boolean; angle?: number; runs?: InvoiceTextRun[] }
  | { kind: 'rule'; x: number; y: number; width: number; ink?: Ink; weight?: number }
  | { kind: 'fill' | 'box'; x: number; y: number; width: number; height: number; ink?: Ink }
  | { kind: 'logo'; x: number; y: number; width: number; height: number; logo: PaperLogo };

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

// The waiver positions adjacent plain and bold runs independently. Use full Helvetica
// advances there so rounding over a line of prose does not consume an inter-word space.
function measureWaiver(value: string, size: number, face: Exclude<Face, 'script'>) {
  const advances = helveticaAscii[face === 'bold' ? 'bold' : 'plain'];
  let units = 0;
  for (const char of value) units += advances[char.normalize('NFD').charCodeAt(0) - 32] ?? 1000;
  return units * size / 1000;
}

function measure(value: string, size: number, face: Face) {
  if (face === 'script') return [...value].length * size;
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

type Run = { value: string; face: Exclude<Face, 'script'> } | { blank: number };
type RunPosition = { run: Run; x: number };

function paragraphRuns(parts: readonly ParagraphPart[]): Run[] {
  return parts.flatMap((part): Run[] => {
    if (typeof part === 'string') return [{ value: part, face: 'plain' }];
    return part.value?.trim() ? [{ value: part.value, face: 'bold' }] : [{ blank: part.blankWidth }];
  });
}

function wrap(runs: readonly Run[], maxWidth: number, size: number, measureRun: typeof measureWaiver = measure): RunPosition[][] {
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

function wrappedText(value: string, available: number, size: number, face: Exclude<Face, 'script'> = 'plain', measureRun: typeof measureWaiver = measure) {
  return wrap([{ value, face }], available, size, measureRun).map((line) =>
    line.map(({ run }) => 'value' in run ? run.value : '').join(''));
}

function fit<F extends Face>(value: string, width: number, size: number, face: F,
  measureRun: (value: string, size: number, face: F) => number = measure) {
  return Math.min(size, width * size / (measureRun(value, size, face) || 1));
}

function makeLetterhead(paper: PaperDescription, width: number) {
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
    for (const line of wrappedText(name, leftWidth, 16, 'bold')) {
      leftY += 18;
      commands.push(text(line, margin, leftY, 16, 'bold'));
    }
    leftY += 3;
  }

  if (address) {
    for (const line of wrappedText(address, leftWidth, 9)) {
      leftY += 12;
      commands.push(text(line, margin, leftY, 9));
    }
  }
  const contact = [phone, email, website].filter(Boolean).join('  ·  ');
  if (contact) {
    leftY += 12;
    commands.push(text(contact, margin, leftY, fit(contact, leftWidth, 9, 'plain'), 'plain', 'muted'));
  }

  let rightY = margin;
  for (const line of wrappedText(paper.title, rightWidth, 16, 'bold')) {
    rightY += 18;
    commands.push(text(line, right, rightY, 16, 'bold', 'dark', true));
  }
  if (paper.subject) {
    for (const line of wrappedText(paper.subject, rightWidth, 9)) {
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

function tableRows(columns: readonly TableColumn[], rows: readonly TableRow[], width: number) {
  const weight = columns.reduce((total, column) => total + column.weight, 0);
  if (!weight || columns.some((column) => column.weight <= 0)) throw new Error('Paper tables need positive column weights.');
  const columnWidths = columns.map((column) => width * column.weight / weight);

  function row(values: readonly string[], band = false, header = false) {
    const face = band || header ? 'bold' : 'plain';
    const sizes = band ? [width] : columnWidths;
    const lines = values.map((value, index) => wrappedText(value, sizes[index]! - padding * 2, bodySize, face));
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

function signature(block: Extract<PaperBlock, { kind: 'signature' }>, y: number): PaperCommand[] {
  const width = 225;
  const signer = block.line === 'other' ? undefined : block.signer;
  const name = signer?.signerName.trim();
  const printed = name ? [name, signer?.signerTitle.trim()].filter(Boolean).join(' · ') : '';
  return [
    ...(name ? [text(name, margin + 4, y + 28, fit(name, width - 8, 26, 'script'), 'script')] : []),
    rule(margin, y + 35, width),
    ...(printed ? [text(printed, margin, y + 48, fit(printed, width, 9, 'plain'))] : []),
    text(block.role, margin, y + (printed ? 60 : 48), fit(block.role, width, 9, 'plain'), 'plain', 'muted'),
  ];
}

function sectionHeader(
  paper: PaperDescription, section: Exclude<PaperSection, PaperFlowSection>, width: number, pageNumber?: string,
) {
  const right = width - margin;
  const span = width - margin * 2;
  const narrow = section.kind === 'table-pages';
  const logoHeight = narrow ? 25 : 34;
  const { name, address, website, email, logo } = paper.letterhead;
  const addressLines = address ? wrappedText(address.trim().replace(/\r?\n\s*/g, ', '), span * 0.54, 8) : [];
  const addressDepth = Math.max(0, addressLines.length - 1) * 9;
  const bottom = (narrow ? 81 : section.header.compactRule ? 93 : 95) + addressDepth;
  const commands: PaperCommand[] = [];
  if (logo) {
    const scale = Math.min(146 / logo.width, logoHeight / logo.height);
    commands.push({ kind: 'logo', logo, x: margin, y: narrow ? 21 : 23, width: logo.width * scale, height: logo.height * scale });
  } else {
    commands.push(text(name, margin, narrow ? 41 : 47, fit(name, span * 0.52, 16, 'bold'), 'bold'));
  }
  for (const [i, line] of addressLines.entries()) {
    commands.push(text(line, margin, (narrow ? 57 : 69) + 9 * i, 8, 'plain', 'muted'));
  }
  const contact = [website, email].filter(Boolean).join('  •  ');
  if (contact) {
    commands.push(text(contact, margin, (narrow ? 68 : 80) + addressDepth, fit(contact, span * 0.56, 8, 'plain'), 'plain', 'muted'));
  }
  const { title, label, detail } = section.header;
  if (label) commands.push(text(label, right, 30, 8, 'bold', 'muted', true));
  if (title) commands.push(text(title, right, narrow ? 30 : 52, fit(title, span * 0.48, 16, 'bold'), 'bold', 'dark', true));
  if (detail) commands.push(text(detail.text, right, narrow ? 44 : title ? 66 : 46,
    fit(detail.text, narrow ? span * 0.63 : span * 0.46, 8, detail.face),
    detail.face, detail.face === 'bold' ? 'dark' : 'muted', true));
  if (pageNumber) commands.push(text(pageNumber, right, 55, 8, 'bold', 'muted', true));
  commands.push({ ...rule(margin, bottom, span), weight: narrow ? 1 : 1.4 });
  return { commands, bottom };
}

function authorizationLines(body: string | undefined, width: number) {
  if (!body) return [];
  const [first, ...rest] = body.trim().split(/\r?\n/);
  return [first, rest.join(' ')].filter(Boolean).flatMap((paragraph) => wrappedText(paragraph!, width, 8));
}

/** Enlarge the existing word gaps without moving or restyling the individual glyphs. */
function justifyWaiverLine(line: RunPosition[], span: number, size: number): RunPosition[] {
  const words = line.flatMap(({ run, x }) => {
    if (!('value' in run)) return [];
    let next = x;
    return run.value.split(' ').map((value) => {
      const width = measureWaiver(value, size, run.face);
      const word = { run: { value, face: run.face }, x: next, right: next + width };
      next += width + measureWaiver(' ', size, run.face);
      return word;
    });
  });
  const gaps = words.map((word, index) => index > 0 && word.x - words[index - 1]!.right > 0.01);
  const count = gaps.filter(Boolean).length;
  if (!count) return line;
  const extra = (span - words.at(-1)!.right) / count;
  // Keep a ragged edge when a long following token would more than double the word gaps.
  if (extra > measureWaiver(' ', size, 'plain')) return line;
  let offset = 0;
  return words.map(({ run, x }, index) => {
    if (gaps[index]) offset += extra;
    return { run, x: x + offset };
  });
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
    for (const [index, line] of paragraph.entries()) {
      const runs = block.justify && index < paragraph.length - 1 ? justifyWaiverLine(line, span, size) : line;
      for (const { run, x } of runs) if ('value' in run) commands.push(text(run.value, margin + x, y, size, run.face));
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

function framePageBlocks(blocks: readonly PaperPageBlock[], width: number, start: number, end: number) {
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
            text(value, x, y + (end && valueSize === 18 ? 36 : 34), fit(value, available, valueSize, 'bold'), 'bold', 'dark', end));
          if (detail) commands.push(text(detail, x, y + 50, fit(detail, available, end ? 9 : 10, 'plain'), 'plain', 'muted', end));
        }
        y += block.advance ?? 72;
        break;
      }
      case 'metric-boxes': {
        const boxWidth = span / block.entries.length;
        for (const [{ label, value, size }, i] of block.entries.map((entry, index) => [entry, index] as const)) {
          const x = margin + i * boxWidth;
          commands.push({ kind: 'box', x, y, width: boxWidth, height: block.height ?? 42, ink: 'rule' },
            text(label, x + 10, y + 14, fit(label, boxWidth - 20, 7, 'bold'), 'bold', 'muted'),
            text(value, x + 10, y + (block.height ? 34 : 32), fit(value, boxWidth - 20, size ?? 12, 'bold'), 'bold'));
        }
        y += block.advance ?? 64;
        break;
      }
      case 'progress':
        commands.push({ kind: 'fill', x: margin, y, width: span, height: 6, ink: 'light' });
        if (block.portion) commands.push({ kind: 'fill', x: margin, y, width: span * block.portion, height: 6, ink: 'dark' });
        commands.push(text(block.detail, margin, y + 20, fit(block.detail, span, 8, 'plain'), 'plain', 'muted'));
        y += 29;
        break;
      case 'work-list':
        commands.push(text(block.heading, margin, y + 13, 12, 'bold'));
        y += 21;
        for (const entry of block.entries) {
          const amountWidth = Math.max(70, measure(entry.amount, 9, 'bold'));
          commands.push(text(entry.name, margin, y + 10, fit(entry.name, span - amountWidth - 10, 9, 'bold'), 'bold'),
            text(entry.amount, right, y + 10, 9, 'bold', 'dark', true));
          if (entry.detail) {
            const { text: detail, face } = entry.detail;
            const line = detail.replace(/\s+/g, ' ');
            commands.push(text(line, margin, y + 19, fit(line, span - amountWidth - 10, 7, face), face, face === 'bold' ? 'dark' : 'muted'));
          }
          commands.push({ ...rule(margin, y + 21, span), ink: 'rule' });
          y += 25;
        }
        for (const note of [block.note, block.attachment]) {
          if (!note) continue;
          const lines = wrappedText(note, span, 8);
          commands.push(...lines.map((line, i) => text(line, margin, y + 10 + i * 10, 8, 'plain', 'muted')));
          y += (lines.length - 1) * 10;
          y += 15;
        }
        break;
      case 'titled-copy': {
        commands.push(text(block.heading, margin, y + 13, 11, 'bold'),
          text(block.title, margin, y + 29, fit(block.title, span, 12, 'bold'), 'bold'),
          text(block.subheading, margin, y + 49, 9, 'bold', 'muted'));
        // Leave room below the approval rule for the shared authorization box when present.
        const authorization = blocks.find((entry) => entry.kind === 'authorization');
        const signatureSpace = authorization
          ? 17 + 24 + authorizationLines(authorization.body, span - 24).length * 10 + (authorization.signatureGap ?? 0)
            + authorization.lines.length * 46
          : 0;
        const available = Math.max(12, end - y - 113 - signatureSpace);
        let size = 10;
        let lines = wrappedText(block.body, span, size);
        if ((lines.length - 1) * (size + 0.5) > available) {
          // Reflow long scope on the same page without dropping any of its text.
          const copy = block.body.replace(/\s+/g, ' ');
          lines = wrappedText(copy, span, size);
          while ((lines.length - 1) * (size + 0.5) > available) {
            size *= 0.95;
            lines = wrappedText(copy, span, size);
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
        for (const line of authorizationLines(block.body, span - 24)) {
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

function frameFixedTable(section: Extract<PaperSection, { kind: 'table-pages' }>, top: number, end: number) {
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
    const lines = measure(scope, size, face) <= scopeWidth && !scope.includes('\n')
      ? [scope] : wrappedText(scope, scopeWidth, size, face);
    const details = (row.detail ?? []).flatMap(({ text: value, face: detailFace }) =>
      wrappedText(value.replace(/\s+/g, ' '), scopeWidth - 4, 6, detailFace).map((value) => ({ value, face: detailFace })));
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
        const fontSize = fit(value, column.width - 7, size, cellFace);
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
      for (const line of wrappedText(intro.body, width, 9)) {
        commands.push(text(line, margin, y + 10, 9));
        y += 11;
      }
      y += 15;
    }
    drawRow({ cells: columns.map(({ heading }) => heading), size: 7 }, 'header').draw();
  }

  function drawBand(value: string) {
    commands.push({ kind: 'fill', x: margin, y, width, height: bandHeight, ink: 'band' },
      text(value, margin + 5, y + 10, fit(value, width - 10, 8, 'bold'), 'bold'));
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

function frameFlow(section: PaperFlowSection, mark: PaperDescription['mark'], width: number, height: number, invoiceUnicode: boolean) {
  const measureRun = invoiceUnicode ? measureInvoiceText : measure;
  const wrapText = (value: string, available: number, size: number, face: Exclude<Face, 'script'> = 'plain') =>
    wrappedText(value, available, size, face, measureRun);
  const fitText = (value: string, available: number, size: number, face: Exclude<Face, 'script'>) =>
    fit(value, available, size, face, measureRun);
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
    if (mark) {
      const markWidth = measure(mark, 110, 'bold');
      page.push(text(mark, (width - markWidth * 0.866) / 2, (height + markWidth * 0.5) / 2, 110, 'bold', 'mark', false, 30));
    }
    if (pages.length > 1) {
      const { left: seller, right: title } = section.continuation;
      const name = invoiceUnicode ? seller.replace(/\s+/g, ' ').trim() : seller;
      page.push(text(name, left, 62, fitText(name, span * 0.44, 12, 'bold'), 'bold'),
        text(title, right, 62, fitText(title, span * 0.54, 12, 'bold'), 'bold', 'dark', true));
      y = 82;
    }
  }

  function reserve(points: number) {
    if (y + points > bottom) nextPage();
  }

  function heading(block: Extract<PaperFlowBlock, { kind: 'document-heading' }>) {
    const { name, title, fields, notice } = block;
    page.push(text(title, right, 66, fitText(title, span * 0.40, 22, 'bold'), 'bold', 'dark', true));
    for (const [index, field] of fields.entries()) {
      const baseline = 86 + index * 13;
      page.push(text(field.label, right - 112, baseline, 9, 'plain', 'muted', true),
        text(field.text, right, baseline, fitText(field.text, 109, 9.5, 'bold'), 'bold', 'dark', true));
    }
    y = 62;
    for (const line of name.split(/\r?\n/).flatMap((part) => wrapText(part, span * 0.56, 16, 'bold'))) {
      reserve(4);
      page.push(text(line, left, y, 16, 'bold'));
      y += 16;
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

  function pairedDetails(block: Extract<PaperFlowBlock, { kind: 'paired-details' }>) {
    const gap = 48;
    const columnWidth = block.columns.length === 1 ? (span + gap) / 2 : (span - gap * (block.columns.length - 1)) / block.columns.length;
    const columns = block.columns.map(({ label, lines }, index) => ({
      label, x: block.columns.length === 1 ? left : left + index * (columnWidth + gap),
      lines: lines.flatMap(({ text: value, face }) => value.split(/\r?\n/).flatMap((part) =>
        wrapText(part, columnWidth, 9.5, face).map((line) => ({ value: line, face })))),
    }));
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

  function headedRows(block: Extract<PaperFlowBlock, { kind: 'headed-rows' }>) {
    function band() {
      page.push({ kind: 'fill', x: left, y, width: span, height: 20, ink: 'band' },
        text(block.textHeading, left + 6, y + 14, 8.5, 'bold', 'muted'),
        text(block.valueHeading, valueX, y + 14, 8.5, 'bold', 'muted', true));
      y += 26;
    }
    reserve(26 + (block.rows.length ? 27.5 : 0));
    band();
    for (const row of block.rows) {
      const description = wrapText(row.text, span - 126, 9.5);
      for (let start = 0; start < description.length;) {
        if (y + 27.5 > bottom) {
          nextPage();
          band();
        }
        const room = Math.floor((bottom - y - 27.5) / 12.5) + 1;
        const chunk = description.slice(start, start + room);
        chunk.forEach((line, index) => page.push(text(line, left + 6, y + 12 + index * 12.5, 9.5)));
        if (start === 0) {
          page.push(text(row.value, valueX, y + 12, fitText(row.value, 102, 9.5, 'plain'), 'plain', 'dark', true));
          if (row.suffix) page.push(text(row.suffix, right - 13, y + 12, fitText(row.suffix, 13, 9.5, 'plain')));
        }
        start += chunk.length;
        y += 27.5 + (chunk.length - 1) * 12.5;
        page.push({ ...rule(left, y, span), ink: 'rule' });
      }
    }
  }

  function alignedTotals(block: Extract<PaperFlowBlock, { kind: 'aligned-totals' }>) {
    const totalOffset = 26 + block.rows.length * 14.5;
    const depth = totalOffset + (block.note ? 17 : 2);
    reserve(depth);
    const ruleX = left + span * (216 / 516);
    function row(label: string, value: string, baseline: number, size: number, face: 'plain' | 'bold') {
      const labelRight = Math.min(valueX - 54, valueX - measureRun(value, size, face) - 14);
      page.push(text(label, labelRight, baseline, size, face, face === 'bold' ? 'dark' : 'muted', true),
        text(value, valueX, baseline, size, face, 'dark', true));
    }
    block.rows.forEach(({ label, value }, index) => row(label, value, y + 18 + index * 14.5, 9.5, 'plain'));
    page.push({ ...rule(ruleX, y + totalOffset - 12, right - ruleX), weight: 0.75, ink: 'rule' });
    row(block.total.label, block.total.value, y + totalOffset, 12, 'bold');
    if (block.note) page.push(text(block.note, left, y + depth, 8, 'plain', 'muted'));
    y += block.note ? depth : totalOffset;
  }

  nextPage();
  for (const block of section.blocks) {
    switch (block.kind) {
      case 'document-heading': heading(block); break;
      case 'paired-details': pairedDetails(block); break;
      case 'headed-rows': headedRows(block); break;
      case 'aligned-totals': alignedTotals(block); break;
      case 'flow-copy':
        if (block.heading) {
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
  const { title, pagination } = section.footer;
  for (const [index, current] of pages.entries()) {
    current.push(text(`${title} · ${pagination.prefix}${index + 1}${pagination.separator}${pages.length}`, right - 4, height - 26, 8, 'plain', 'muted', true));
  }
  if (invoiceUnicode) {
    for (const commands of pages) {
      for (const command of commands) {
        if (command.kind !== 'text' || command.face === 'script') continue;
        const mixed = invoiceTextRuns(command.value, command.size, command.face);
        if (!mixed) continue;
        const start = command.x - (command.right ? mixed.width : command.center ? mixed.width / 2 : 0);
        command.runs = mixed.runs.map((run) => ({ ...run, x: start + run.x }));
      }
    }
  }
  return pages;
}

function frameSections(paper: PaperDescription, width: number, height: number) {
  const pages: PaperCommand[][] = [];
  const span = width - margin * 2;
  const footerY = height - 24;
  for (const section of paper.sections!) {
    if (section.kind === 'flow') {
      pages.push(...frameFlow(section, paper.mark, width, height, paper.layout.name === 'invoice' && paper.layout.version === 2));
      continue;
    }
    const { bottom } = sectionHeader(paper, section, width);
    const contents = section.kind === 'table-pages' ? frameFixedTable(section, bottom, height - 137)
      : [framePageBlocks(section.blocks, width, bottom + 16, footerY - 5)];
    for (const [index, commands] of contents.entries()) {
      const { left, center, right } = section.footer;
      const full: PaperCommand[] = [];
      if (paper.mark) {
        const markWidth = measure(paper.mark, 110, 'bold');
        full.push(text(paper.mark, (width - markWidth * 0.866) / 2, (height + markWidth * 0.5) / 2, 110, 'bold', 'mark', false, 30));
      }
      full.push(...sectionHeader(paper, section, width, section.kind === 'table-pages' ? `Page ${index + 1} of ${contents.length}` : undefined).commands,
        ...commands,
        { ...rule(margin, footerY, span), ink: 'rule' },
        text(left, margin, footerY + 12, fit(left, span * 0.23, 7, 'plain'), 'plain', 'muted'),
        { ...text(center, width / 2, footerY + 12, fit(center, span * 0.50, 7, 'plain'), 'plain', 'muted'), center: true });
      if (right) full.push(text(right, width - margin - 5, footerY + 12, 7, 'plain', 'muted', true));
      pages.push(full);
    }
  }
  return pages;
}

/** Read back previously stored preview descriptions with their original geometry. */
function frameLegacyInvoice(paper: PaperDescription, width: number, height: number) {
  const invoice = paper.invoice!;
  const left = 48;
  const right = width - left;
  const amount = right - 20;
  const bottom = height - 47;
  const span = right - left;
  const heading = invoice.number ? 'INVOICE' : 'DRAFT INVOICE';
  const name = paper.letterhead.name;
  const pages: PaperCommand[][] = [];
  let page: PaperCommand[] = [];
  let y = 0;

  function band() {
    page.push({ kind: 'fill', x: left, y, width: span, height: 20, ink: 'band' },
      text('Description', left + 6, y + 14, 8.5, 'bold', 'muted'), text('Amount', amount, y + 14, 8.5, 'bold', 'muted', true));
    y += 26;
  }

  function nextPage(withRows: boolean) {
    page = [];
    pages.push(page);
    if (paper.mark) {
      const markWidth = measure(paper.mark, 110, 'bold');
      page.push(text(paper.mark, (width - markWidth * 0.866) / 2, (height + markWidth * 0.5) / 2, 110, 'bold', 'mark', false, 30));
    }
    if (pages.length > 1) {
      const continued = `${heading}${invoice.number ? ` ${invoice.number}` : ''} (continued)`;
      page.push(text(name, left, 62, fit(name, span * 0.44, 12, 'bold'), 'bold'),
        text(continued, right, 62, fit(continued, span * 0.54, 12, 'bold'), 'bold', 'dark', true));
      y = 82;
    } else {
      page.push(text(name, left, 62, fit(name, span * 0.59, 16, 'bold'), 'bold'), text(heading, right, 66, 22, 'bold', 'dark', true));
      const seller = invoice.sellerLines.flatMap((line) => wrappedText(line, span * 0.56, 9));
      seller.forEach((line, i) => page.push(text(line, left, 78 + i * 12, 9, 'plain', 'muted')));
      for (const [i, [label, value]] of [['Invoice no.', invoice.number ?? 'Assigned when issued'], ['Issue date', invoice.date]].entries()) {
        page.push(text(label!, right - 112, 86 + i * 13, 9, 'plain', 'muted', true),
          text(value!, right, 86 + i * 13, fit(value!, 109, 9.5, 'bold'), 'bold', 'dark', true));
      }
      const ruleY = Math.max(128, 90 + Math.max(0, seller.length - 1) * 12);
      const top = ruleY + (invoice.number ? 0 : 18);
      if (!invoice.number) page.push(text('DRAFT - not issued. This is not a request for payment.', left, ruleY, 10, 'bold'));
      page.push({ ...rule(left, top, span), weight: 0.75, ink: 'rule' });
      let last = top + 32;
      for (const [label, party, x] of [['BILL TO', invoice.customer, left], ['PROJECT', invoice.project, 330]] as const) {
        if (!party && label === 'PROJECT') continue;
        const max = label === 'PROJECT' ? right - x : 258;
        page.push(text(label, x, top + 18, 8, 'bold', 'muted'));
        if (!party) continue;
        page.push(text(party.name, x, top + 32, fit(party.name, max, 9.5, 'bold'), 'bold'));
        const details = party.details.flatMap((line) => wrappedText(line, max, 9.5));
        details.forEach((line, i) => page.push(text(line, x, top + 44.5 + i * 12.5, 9.5)));
        last = Math.max(last, top + 32 + details.length * 12.5);
      }
      y = last + 14.5;
    }
    if (withRows) band();
  }

  nextPage(true);
  for (const row of invoice.rows) {
    const description = wrappedText(row.description, span - 126, 9.5);
    let start = 0;
    while (start < description.length) {
      const room = Math.floor((bottom - y - 27.5) / 12.5) + 1;
      if (room < 1) { nextPage(true); continue; }
      const chunk = description.slice(start, start + room);
      chunk.forEach((line, i) => page.push(text(line, left + 6, y + 12 + i * 12.5, 9.5)));
      if (start === 0) {
        page.push(text(row.amount, amount, y + 12, fit(row.amount, 102, 9.5, 'plain'), 'plain', 'dark', true));
        if (row.taxable) page.push(text('T', right - 13, y + 12, 9.5));
      }
      start += chunk.length;
      y += 27.5 + (chunk.length - 1) * 12.5;
      page.push({ ...rule(left, y, span), ink: 'rule' });
      if (start < description.length) nextPage(true);
    }
  }

  if (y + (invoice.taxable ? 72 : 57) > bottom) nextPage(false);
  const { totals } = invoice;
  function totalRow(label: string, value: string, baseline: number, size: number, face: 'plain' | 'bold') {
    const labelRight = Math.min(amount - 54, amount - measure(value, size, face) - 14);
    page.push(text(label, labelRight, baseline, size, face, face === 'bold' ? 'dark' : 'muted', true),
      text(value, amount, baseline, size, face, 'dark', true));
  }
  totalRow('Subtotal', totals.subtotal, y + 18, 9.5, 'plain');
  totalRow(totals.taxLabel, totals.tax, y + 32.5, 9.5, 'plain');
  page.push({ ...rule(264, y + 43, right - 264), weight: 0.75, ink: 'rule' });
  totalRow('This invoice', totals.total, y + 55, 12, 'bold');
  if (invoice.taxable) page.push(text('T = taxable line. Line amounts are before tax.', left, y + 72, 8, 'plain', 'muted'));
  y += invoice.taxable ? 72 : 55;

  if (invoice.memo.trim()) {
    if (y + 36 > bottom) nextPage(false);
    y += 23;
    page.push(text('NOTES', left, y, 8, 'bold', 'muted'));
    for (const line of wrappedText(invoice.memo.trim(), span, 9.5)) {
      if (y + 12.5 > bottom) nextPage(false);
      y += 12.5;
      page.push(text(line, left, y, 9.5));
    }
  }
  if (invoice.replaces) {
    if (y + 20 > bottom) nextPage(false);
    page.push(text(invoice.replaces, left, y + 20, 8, 'plain', 'muted'));
  }
  for (const [index, current] of pages.entries()) {
    current.push(text(`${paper.title} · Page ${index + 1} of ${pages.length}`, right - 4, height - 26, 8, 'plain', 'muted', true));
  }
  return pages;
}

/** Lay out the fixed pages once. The visual preview and the writer consume the same positioned words and rules. */
export function framePaper(paper: PaperDescription) {
  const wide = paper.page.direction === 'wide';
  const [width, height] = wide ? [792, 612] : [612, 792];
  if (paper.invoice) return { width, height, pages: frameLegacyInvoice(paper, width, height) };
  if (paper.sections) return { width, height, pages: frameSections(paper, width, height) };
  const contentWidth = width - margin * 2;
  const header = makeLetterhead(paper, width);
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
        const table = tableRows(block.columns, block.rows, contentWidth);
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
        const lines = wrappedText(block.text, contentWidth, 13, 'bold');
        return { heading: true, height: lines.length * 16, draw() {
          for (const line of lines) {
            page.push(text(line, margin, y + 12, 13, 'bold'));
            y += 16;
          }
        } };
      }
      case 'signature':
        return { height: 64, draw() {
          page.push(...signature(block, y));
          y += 64;
        } };
      case 'paragraph':
      case 'box': {
        const inset = block.kind === 'box' ? padding : 0;
        const lines = wrap(paragraphRuns(block.parts), contentWidth - inset * 2, bodySize);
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
      text(left, margin, footer + 12, fit(left, contentWidth - 90, 9, 'plain'), 'plain', 'muted'),
      text(`Page ${index + 1} of ${pages.length}`, width - margin, footer + 12, 9, 'plain', 'muted', true),
    );
  }
  return { width, height, pages };
}
