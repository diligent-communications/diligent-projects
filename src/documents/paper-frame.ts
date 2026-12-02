import { formatMoney } from '../draws/model.ts';
import type { PaperBlock, PaperDescription, PaperLogo, ParagraphPart, TableColumn, TableRow } from './paper.ts';

type Face = 'plain' | 'bold' | 'script';
type Ink = 'dark' | 'muted' | 'band' | 'mark';
export const gray = { dark: 28, muted: 105, band: 235, mark: 239 } as const;

export type PaperCommand =
  | { kind: 'text'; value: string; x: number; y: number; size: number; face: Face; ink: Ink; right?: boolean; angle?: number }
  | { kind: 'rule'; x: number; y: number; width: number }
  | { kind: 'fill' | 'box'; x: number; y: number; width: number; height: number }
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

function measure(value: string, size: number, face: Face) {
  if (face === 'script') return [...value].length * size;
  let units = 0;
  for (const char of value) {
    const base = char.normalize('NFD')[0]!;
    units += widths[face][base.charCodeAt(0) - 32] ?? 100;
  }
  return units * size / 100;
}

function text(
  value: string, x: number, y: number, size = bodySize, face: Face = 'plain', ink: Ink = 'dark',
  right = false, angle = 0,
): PaperCommand {
  return { kind: 'text', value, x, y, size, face, ink, right, angle };
}

function rule(x: number, y: number, width: number): PaperCommand {
  return { kind: 'rule', x, y, width };
}

type Run = { value: string; face: 'bold' | 'plain' } | { blank: number };
type RunPosition = { run: Run; x: number };

function paragraphRuns(parts: readonly ParagraphPart[]): Run[] {
  return parts.flatMap((part): Run[] => {
    if (typeof part === 'string') return [{ value: part, face: 'plain' }];
    return part.value?.trim() ? [{ value: part.value, face: 'bold' }] : [{ blank: part.blankWidth }];
  });
}

function wrap(runs: readonly Run[], maxWidth: number, size: number): RunPosition[][] {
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
        if (x > 0) gap = measure(' ', size, face);
      } else if (measure(token, size, face) <= maxWidth) {
        add({ value: token, face }, measure(token, size, face));
      } else {
        let piece = '';
        for (const char of token) {
          if (piece && measure(piece + char, size, face) > maxWidth) {
            add({ value: piece, face }, measure(piece, size, face));
            nextLine();
            piece = '';
          }
          piece += char;
        }
        if (piece) add({ value: piece, face }, measure(piece, size, face));
      }
    }
  }
  return lines;
}

function wrappedText(value: string, available: number, size: number, face: 'plain' | 'bold' = 'plain') {
  return wrap([{ value, face }], available, size).map((line) =>
    line.map(({ run }) => 'value' in run ? run.value : '').join(''));
}

function fit(value: string, width: number, size: number, face: Face) {
  return Math.min(size, width * size / (measure(value, size, face) || 1));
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

/** Lay out the fixed pages once. The visual preview and the writer consume the same positioned words and rules. */
export function framePaper(paper: PaperDescription) {
  const wide = paper.page.direction === 'wide';
  const [width, height] = wide ? [792, 612] : [612, 792];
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
