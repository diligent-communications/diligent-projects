/**
 * Pure print-layout planner for the Draws Sheet (`@page draws-sheet`, Letter landscape, 0.5 in margins).
 *
 * Normal-width sheets stay a single table identical to the standard layout. When many Draw columns or wide
 * currency figures would squeeze the Estimate line column below a readable width, the planner splits the
 * Draw columns into the fewest balanced labeled sections so every landscape page keeps readable Estimate
 * line labels and unwrapped numeric columns.
 */
import { ownValue, type DrawInvoiceFact } from './client.ts';
import { drawKindLabel, type DrawSheetRow } from './draws-sheet.ts';
import { formatMoney, formatRate, type Draw } from './model.ts';
import { lineFinish, lineLimitCell, type DrawColumnAmounts } from './sheet-figures.ts';

/** Letter landscape (11 in) minus 0.5 in margins on both sides at 96 CSS px/in. */
export const PRINT_LANDSCAPE_WIDTH_PX = 960;

/** Conservative safety reserve for borders, subpixel rounding, and cross-OS system font metrics. */
const PAGE_SAFETY_BUFFER_PX = 20;

/** Usable printable table width after safety reserve. */
export const PRINT_EFFECTIVE_WIDTH_PX = PRINT_LANDSCAPE_WIDTH_PX - PAGE_SAFETY_BUFFER_PX;

/**
 * Guaranteed minimum readable width for the Estimate line column (2.5 in = 240 px, ~42-48 chars/line),
 * preventing single-letter vertical wrapping even with long labels and large currency amounts.
 */
export const PRINT_MIN_ITEM_WIDTH_PX = 240;

/** Maximum combined width allowed for numeric columns in one printed table section. */
export const PRINT_MAX_NUMERIC_WIDTH_PX = PRINT_EFFECTIVE_WIDTH_PX - PRINT_MIN_ITEM_WIDTH_PX;

const PT_TO_PX = 96 / 72;

type Density = {
  compact: boolean;
  bodyFontPt: number;
  headFontPt: number;
  subFontPt: number;
  cellPadX: number;
};

const NORMAL_DENSITY: Density = {
  compact: false,
  bodyFontPt: 8.5,
  headFontPt: 7.5,
  subFontPt: 6.8,
  cellPadX: 10,
};

const COMPACT_DENSITY: Density = {
  compact: true,
  bodyFontPt: 7.5,
  headFontPt: 7.5,
  subFontPt: 6.8,
  cellPadX: 8,
};

export type PrintDrawColumn = {
  draw: Draw;
  drawNumber: number | undefined;
  title: string;
  subtitle: string;
  widthPx: number;
};

export type PrintSheetSection = {
  index: number;
  total: number;
  includeApproved: boolean;
  draws: readonly PrintDrawColumn[];
  includeTrailing: boolean;
  label: string;
  estimatedNumericWidthPx: number;
  estimatedItemWidthPx: number;
};

export type DrawsSheetPrintPlan = {
  compact: boolean;
  split: boolean;
  pageWidthPx: number;
  minItemWidthPx: number;
  sections: readonly PrintSheetSection[];
};

export type PlanDrawsSheetPrintInput = {
  orderedDraws: readonly Draw[];
  numbers: ReadonlyMap<string, number | undefined>;
  invoices?: Record<string, DrawInvoiceFact>;
  costPlusJob: boolean;
  rows: readonly DrawSheetRow[];
  amounts: DrawColumnAmounts;
  nextDrawNumber: number;
};

/**
 * Conservative proportional sans-serif text width in CSS px (upper bound across Segoe UI, Arial, SF Pro,
 * and Liberation/DejaVu Sans with tabular numerals).
 */
export function measurePrintTextPx(text: string, fontPt: number, bold = false): number {
  if (!text) return 0;
  const fontPx = fontPt * PT_TO_PX;
  let units = 0;
  for (const ch of text) {
    if (ch >= '0' && ch <= '9') {
      units += 0.62;
    } else if (ch === '$' || ch === '−' || ch === '-' || ch === '+') {
      units += 0.62;
    } else if (ch === ',' || ch === '.' || ch === ' ' || ch === ':' || ch === ';' || ch === '·' || ch === 'i' || ch === 'l' || ch === 'I' || ch === '!' || ch === '\'' || ch === '|') {
      units += 0.36;
    } else if (ch === '%' || ch === '—' || ch === 'W' || ch === 'M' || ch === 'w' || ch === 'm') {
      units += 0.86;
    } else if (ch >= 'A' && ch <= 'Z') {
      units += 0.72;
    } else {
      units += 0.58;
    }
  }
  return Math.ceil(units * fontPx * (bold ? 1.07 : 1));
}

function moneyWidthPx(cents: number | null, density: Density, bold: boolean): number {
  const text = cents == null ? '—' : formatMoney(cents);
  return measurePrintTextPx(text, density.bodyFontPt, bold) + density.cellPadX;
}

function headerWidthPx(title: string, density: Density): number {
  return measurePrintTextPx(title, density.headFontPt, true) + density.cellPadX;
}

function subtitleWidthPx(subtitle: string, density: Density): number {
  if (!subtitle) return 0;
  const full = measurePrintTextPx(subtitle, density.subFontPt, false) + density.cellPadX;
  const widestToken = subtitle
    .split(/\s+/)
    .reduce((max, token) => Math.max(max, measurePrintTextPx(token, density.subFontPt, false) + density.cellPadX), 0);
  // Short subtitles stay single-line; long subtitles (e.g. "Final · Issued · INV-2026-0012") wrap at spaces.
  return Math.max(widestToken, Math.min(full, 92));
}

function buildDrawColumnMeta(
  orderedDraws: readonly Draw[],
  numbers: ReadonlyMap<string, number | undefined>,
  invoices: Record<string, DrawInvoiceFact> | undefined,
  nextDrawNumber: number,
) {
  return orderedDraws.map((item) => {
    const drawNumber = numbers.get(item.drawId);
    const itemInvoice = ownValue(invoices, item.drawId);
    const invoiceNumber = itemInvoice?.number ?? item.issue?.invoiceNumber;
    const state = item.status === 'draft' ? 'Draft' : itemInvoice?.status === 'void' ? 'Void' : 'Issued';
    const subtitle = [
      ...(drawKindLabel(item) === 'Final Draw' ? ['Final'] : []),
      drawNumber === undefined ? `after Draw ${nextDrawNumber}` : state,
      ...(invoiceNumber && item.issue ? [invoiceNumber] : []),
    ].join(' · ');
    return {
      draw: item,
      drawNumber,
      title: drawNumber === undefined ? 'Draft' : `Draw ${drawNumber}`,
      subtitle,
    };
  });
}

function measureColumns(input: PlanDrawsSheetPrintInput, density: Density) {
  const { orderedDraws, numbers, invoices, costPlusJob, rows, amounts, nextDrawNumber } = input;
  const meta = buildDrawColumnMeta(orderedDraws, numbers, invoices, nextDrawNumber);

  let approvedWidthPx = headerWidthPx('Approved', density);
  let percentWidthPx = costPlusJob ? 0 : headerWidthPx('%', density);
  let leftWidthPx = headerWidthPx('Left', density);
  let finalWidthPx = headerWidthPx('Final', density);
  let differenceWidthPx = headerWidthPx('Difference', density);

  const drawWidths = meta.map((col) =>
    Math.max(headerWidthPx(col.title, density), subtitleWidthPx(col.subtitle, density)),
  );

  for (const row of rows) {
    if (row.kind === 'band' || row.kind === 'add' || row.kind === 'change-order-add') continue;
    if (row.kind === 'total') {
      const limit = costPlusJob && row.key !== 'whole-job' ? row.totals.billableCents ?? null : row.totals.leftCents;
      approvedWidthPx = Math.max(approvedWidthPx, moneyWidthPx(row.totals.approvedCents, density, true));
      leftWidthPx = Math.max(leftWidthPx, moneyWidthPx(limit, density, true));
      finalWidthPx = Math.max(finalWidthPx, moneyWidthPx(row.totals.finalCents, density, true));
      differenceWidthPx = Math.max(differenceWidthPx, moneyWidthPx(row.totals.differenceCents, density, true));
      for (let i = 0; i < meta.length; i += 1) {
        const cents = row.totals.amounts[meta[i]!.draw.drawId] ?? 0;
        drawWidths[i] = Math.max(drawWidths[i]!, moneyWidthPx(cents, density, true));
      }
      continue;
    }
    if (row.kind === 'contingency') {
      const amountW = moneyWidthPx(row.row.amountCents, density, false);
      finalWidthPx = Math.max(finalWidthPx, amountW);
      differenceWidthPx = Math.max(differenceWidthPx, amountW);
      for (let i = 0; i < meta.length; i += 1) {
        if (meta[i]!.draw.drawId === row.drawId) {
          drawWidths[i] = Math.max(drawWidths[i]!, amountW);
        }
      }
      continue;
    }
    if (row.kind === 'change-order-draft') {
      approvedWidthPx = Math.max(approvedWidthPx, moneyWidthPx(row.order.amountCents, density, false));
      const zeroW = moneyWidthPx(0, density, false);
      for (let i = 0; i < meta.length; i += 1) {
        drawWidths[i] = Math.max(drawWidths[i]!, zeroW);
      }
      continue;
    }
    const line = row.line;
    const { finalCents, differenceCents } = lineFinish(line);
    approvedWidthPx = Math.max(approvedWidthPx, moneyWidthPx(line.approvedCents, density, false));
    if (!costPlusJob) {
      const pctText = line.pricing === 'cost_plus'
        ? 'Cost+'
        : line.percentCompleteBps == null
          ? '—'
          : formatRate(line.percentCompleteBps);
      percentWidthPx = Math.max(percentWidthPx, measurePrintTextPx(pctText, density.bodyFontPt, false) + density.cellPadX);
    }
    leftWidthPx = Math.max(leftWidthPx, moneyWidthPx(lineLimitCell(line, costPlusJob), density, false));
    finalWidthPx = Math.max(finalWidthPx, moneyWidthPx(finalCents, density, false));
    differenceWidthPx = Math.max(differenceWidthPx, moneyWidthPx(differenceCents, density, false));
    for (let i = 0; i < meta.length; i += 1) {
      const item = meta[i]!.draw;
      const cents = amounts.get(item.drawId)?.lines.get(line.lineId) ?? 0;
      if (cents === 0 && item.issue) continue;
      drawWidths[i] = Math.max(drawWidths[i]!, moneyWidthPx(cents, density, false));
    }
  }

  const draws: PrintDrawColumn[] = meta.map((col, index) => ({
    ...col,
    widthPx: drawWidths[index]!,
  }));
  const trailingWidthPx = percentWidthPx + leftWidthPx + finalWidthPx + differenceWidthPx;
  const totalNumericWidthPx = approvedWidthPx + draws.reduce((sum, col) => sum + col.widthPx, 0) + trailingWidthPx;

  return { approvedWidthPx, draws, trailingWidthPx, totalNumericWidthPx };
}

/** Format a compact, existing-terminology label for a contiguous slice of Draw columns. */
export function formatPrintDrawRange(draws: readonly PrintDrawColumn[]): string {
  if (draws.length === 0) return '';
  if (draws.length === 1) return draws[0]!.title;
  const numbered = draws.filter((col): col is PrintDrawColumn & { drawNumber: number } => col.drawNumber !== undefined);
  const draftCount = draws.length - numbered.length;
  const parts: string[] = [];
  if (numbered.length > 0) {
    let runStart = numbered[0]!.drawNumber;
    let runEnd = runStart;
    const flush = () => {
      parts.push(runStart === runEnd ? `Draw ${runStart}` : `Draw ${runStart}–${runEnd}`);
    };
    for (let i = 1; i < numbered.length; i += 1) {
      const num = numbered[i]!.drawNumber;
      if (num === runEnd + 1) {
        runEnd = num;
      } else {
        flush();
        runStart = num;
        runEnd = num;
      }
    }
    flush();
  }
  if (draftCount === 1) parts.push('Draft');
  else if (draftCount > 1) parts.push('Drafts');
  return parts.join(', ');
}

function formatSectionLabel(
  includeApproved: boolean,
  draws: readonly PrintDrawColumn[],
  includeTrailing: boolean,
  costPlusJob: boolean,
): string {
  const parts: string[] = [];
  if (includeApproved) parts.push('Approved');
  const drawRange = formatPrintDrawRange(draws);
  if (drawRange) parts.push(drawRange);
  if (includeTrailing) parts.push(costPlusJob ? 'Left, Final, Difference' : '%, Left, Final, Difference');
  return parts.join(' · ');
}

type AtomicUnit = {
  includeApproved: boolean;
  draws: readonly PrintDrawColumn[];
  includeTrailing: boolean;
  widthPx: number;
};

/**
 * Partition atomic units into the minimum number of sections whose widths stay within `maxWidth`,
 * then balance widths across that exact section count by minimizing the widest section (painter's partition).
 */
function partitionBalanced(units: readonly AtomicUnit[], maxWidth: number): AtomicUnit[][] {
  const n = units.length;
  if (n <= 1) return units.length === 0 ? [] : [[...units]];

  // 1. Greedy pass determines the minimum feasible number of sections.
  let minSections = 1;
  let current = 0;
  for (const unit of units) {
    if (current > 0 && current + unit.widthPx > maxWidth) {
      minSections += 1;
      current = unit.widthPx;
    } else {
      current += unit.widthPx;
    }
  }
  if (minSections <= 1) return [[...units]];

  // 2. Prefix sums for O(1) range width queries.
  const prefix = new Array<number>(n + 1).fill(0);
  for (let i = 0; i < n; i += 1) {
    prefix[i + 1] = prefix[i]! + units[i]!.widthPx;
  }
  const rangeWidth = (start: number, end: number) => prefix[end]! - prefix[start]!;

  // 3. DP: dp[s][i] = minimum possible maximum section width for partitioning units[0..i-1] into s sections.
  const INF = Number.POSITIVE_INFINITY;
  const dp: number[][] = Array.from({ length: minSections + 1 }, () => new Array<number>(n + 1).fill(INF));
  const splitAt: number[][] = Array.from({ length: minSections + 1 }, () => new Array<number>(n + 1).fill(0));
  dp[0]![0] = 0;

  for (let s = 1; s <= minSections; s += 1) {
    for (let i = s; i <= n; i += 1) {
      for (let prev = s - 1; prev < i; prev += 1) {
        const prevCost = dp[s - 1]![prev]!;
        if (prevCost === INF) continue;
        const tailWidth = rangeWidth(prev, i);
        // Never allow a multi-unit section to exceed maxWidth; a single oversized unit is always allowed.
        if (i - prev > 1 && tailWidth > maxWidth) continue;
        const cost = Math.max(prevCost, tailWidth);
        if (cost < dp[s]![i]!) {
          dp[s]![i] = cost;
          splitAt[s]![i] = prev;
        }
      }
    }
  }

  // Reconstruct sections in order.
  const groups: AtomicUnit[][] = [];
  let end = n;
  for (let s = minSections; s >= 1; s -= 1) {
    const start = splitAt[s]![end]!;
    groups.push(units.slice(start, end));
    end = start;
  }
  groups.reverse();
  return groups;
}

function buildSection(
  index: number,
  total: number,
  includeApproved: boolean,
  draws: readonly PrintDrawColumn[],
  includeTrailing: boolean,
  estimatedNumericWidthPx: number,
  costPlusJob: boolean,
): PrintSheetSection {
  return {
    index,
    total,
    includeApproved,
    draws,
    includeTrailing,
    label: formatSectionLabel(includeApproved, draws, includeTrailing, costPlusJob),
    estimatedNumericWidthPx,
    estimatedItemWidthPx: Math.max(0, PRINT_LANDSCAPE_WIDTH_PX - estimatedNumericWidthPx),
  };
}

/**
 * Plan how to lay out the Draws Sheet across one or more Letter landscape table sections.
 * Normal-width sheets return one single section (`split: false`). Wide sheets split across balanced
 * sections so every page preserves a readable Estimate line column and full unwrapped numbers.
 */
export function planDrawsSheetPrint(input: PlanDrawsSheetPrintInput): DrawsSheetPrintPlan {
  const { orderedDraws, costPlusJob } = input;

  // 1. Preserve standard single-table normal-density layout for <= 5 draws when it fits comfortably.
  if (orderedDraws.length <= 5) {
    const normal = measureColumns(input, NORMAL_DENSITY);
    if (normal.totalNumericWidthPx <= PRINT_MAX_NUMERIC_WIDTH_PX) {
      return {
        compact: false,
        split: false,
        pageWidthPx: PRINT_LANDSCAPE_WIDTH_PX,
        minItemWidthPx: PRINT_MIN_ITEM_WIDTH_PX,
        sections: [
          buildSection(0, 1, true, normal.draws, true, normal.totalNumericWidthPx, costPlusJob),
        ],
      };
    }
  }

  // 2. Check compact single-table layout (7.5pt, matching existing data-many-draws="true").
  const compact = measureColumns(input, COMPACT_DENSITY);
  if (compact.totalNumericWidthPx <= PRINT_MAX_NUMERIC_WIDTH_PX) {
    return {
      compact: true,
      split: false,
      pageWidthPx: PRINT_LANDSCAPE_WIDTH_PX,
      minItemWidthPx: PRINT_MIN_ITEM_WIDTH_PX,
      sections: [
        buildSection(0, 1, true, compact.draws, true, compact.totalNumericWidthPx, costPlusJob),
      ],
    };
  }

  // 3. Split across balanced landscape sections, keeping Approved with Draw 1 and Trailing with the final Draw
  // whenever those pairs fit within the numeric budget (preventing orphan Approved-only or Trailing-only pages).
  const units: AtomicUnit[] = [];
  const draws = compact.draws;
  if (draws.length === 0) {
    units.push({
      includeApproved: true,
      draws: [],
      includeTrailing: true,
      widthPx: compact.approvedWidthPx + compact.trailingWidthPx,
    });
  } else if (draws.length === 1) {
    const only = draws[0]!;
    if (compact.approvedWidthPx + only.widthPx <= PRINT_MAX_NUMERIC_WIDTH_PX) {
      units.push({ includeApproved: true, draws: [only], includeTrailing: false, widthPx: compact.approvedWidthPx + only.widthPx });
      units.push({ includeApproved: false, draws: [], includeTrailing: true, widthPx: compact.trailingWidthPx });
    } else {
      units.push({ includeApproved: true, draws: [], includeTrailing: false, widthPx: compact.approvedWidthPx });
      units.push({ includeApproved: false, draws: [only], includeTrailing: false, widthPx: only.widthPx });
      units.push({ includeApproved: false, draws: [], includeTrailing: true, widthPx: compact.trailingWidthPx });
    }
  } else {
    const pairFirst = compact.approvedWidthPx + draws[0]!.widthPx <= PRINT_MAX_NUMERIC_WIDTH_PX;
    const pairLast = draws.at(-1)!.widthPx + compact.trailingWidthPx <= PRINT_MAX_NUMERIC_WIDTH_PX;
    const startIdx = pairFirst ? 1 : 0;
    const endIdx = pairLast ? draws.length - 1 : draws.length;

    if (pairFirst) {
      units.push({
        includeApproved: true,
        draws: [draws[0]!],
        includeTrailing: false,
        widthPx: compact.approvedWidthPx + draws[0]!.widthPx,
      });
    } else {
      units.push({ includeApproved: true, draws: [], includeTrailing: false, widthPx: compact.approvedWidthPx });
    }

    for (let i = startIdx; i < endIdx; i += 1) {
      const col = draws[i]!;
      units.push({ includeApproved: false, draws: [col], includeTrailing: false, widthPx: col.widthPx });
    }

    if (pairLast) {
      const last = draws.at(-1)!;
      units.push({
        includeApproved: false,
        draws: [last],
        includeTrailing: true,
        widthPx: last.widthPx + compact.trailingWidthPx,
      });
    } else {
      units.push({ includeApproved: false, draws: [], includeTrailing: true, widthPx: compact.trailingWidthPx });
    }
  }

  const groups = partitionBalanced(units, PRINT_MAX_NUMERIC_WIDTH_PX);
  const total = groups.length;
  const sections = groups.map((group, index) => {
    const includeApproved = group.some((unit) => unit.includeApproved);
    const includeTrailing = group.some((unit) => unit.includeTrailing);
    const sectionDraws = group.flatMap((unit) => unit.draws);
    const widthPx = group.reduce((sum, unit) => sum + unit.widthPx, 0);
    return buildSection(index, total, includeApproved, sectionDraws, includeTrailing, widthPx, costPlusJob);
  });

  return {
    compact: true,
    split: sections.length > 1,
    pageWidthPx: PRINT_LANDSCAPE_WIDTH_PX,
    minItemWidthPx: PRINT_MIN_ITEM_WIDTH_PX,
    sections,
  };
}
