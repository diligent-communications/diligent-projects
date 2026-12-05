import { packedHanCoverage, packedLatinAdvances, packedSignatureCoverage } from './fonts/fallback-metrics.ts';

// Base 14 Helvetica advances in thousandths of an em.
export const helveticaAscii = {
  plain: [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584],
  bold: [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584],
};

// Printable WinAnsi characters beyond ASCII, indexed by the source Unicode code point.
export const winAnsiExtended = "\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178\u00a1\u00a2\u00a3\u00a4\u00a5\u00a6\u00a7\u00a8\u00a9\u00aa\u00ab\u00ac\u00ae\u00af\u00b0\u00b1\u00b2\u00b3\u00b4\u00b5\u00b6\u00b7\u00b8\u00b9\u00ba\u00bb\u00bc\u00bd\u00be\u00bf\u00c0\u00c1\u00c2\u00c3\u00c4\u00c5\u00c6\u00c7\u00c8\u00c9\u00ca\u00cb\u00cc\u00cd\u00ce\u00cf\u00d0\u00d1\u00d2\u00d3\u00d4\u00d5\u00d6\u00d7\u00d8\u00d9\u00da\u00db\u00dc\u00dd\u00de\u00df\u00e0\u00e1\u00e2\u00e3\u00e4\u00e5\u00e6\u00e7\u00e8\u00e9\u00ea\u00eb\u00ec\u00ed\u00ee\u00ef\u00f0\u00f1\u00f2\u00f3\u00f4\u00f5\u00f6\u00f7\u00f8\u00f9\u00fa\u00fb\u00fc\u00fd\u00fe\u00ff";
const extendedWidths = {
  plain: [556,222,556,333,1000,556,556,333,1000,667,333,1000,611,222,222,333,333,350,556,1000,333,1000,500,333,944,500,667,333,556,556,556,556,260,556,333,737,370,556,584,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500],
  bold: [556,278,556,500,1000,556,556,333,1000,667,333,1000,611,278,278,500,500,350,556,1000,333,1000,556,333,944,500,667,333,556,556,556,556,280,556,333,737,370,556,584,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556],
};

export type PaperTextMode = 'latin-han-core-v1';
export type HelveticaFace = 'plain' | 'bold' | 'italic';
type FallbackFamily = 'latin' | 'han';
type FallbackWeight = 'regular' | 'bold';
export type PaperFallbackFont = `${FallbackFamily}-${FallbackWeight}`;

export const paperFallbackFonts = {
  'latin-regular': { file: 'ProjectsLatin-Regular.ttf', family: 'Projects Latin', weight: '400' },
  'latin-bold': { file: 'ProjectsLatin-Bold.ttf', family: 'Projects Latin', weight: '700' },
  'han-regular': { file: 'ProjectsHanCore-Regular.ttf', family: 'Projects Han Core', weight: '400' },
  'han-bold': { file: 'ProjectsHanCore-Bold.ttf', family: 'Projects Han Core', weight: '700' },
} as const satisfies Record<PaperFallbackFont, { file: string; family: string; weight: string }>;

export type PaperTextRun = { value: string; x: number; width: number; font?: PaperFallbackFont };

export class UnsupportedPaperText extends Error {
  readonly codePoint: number;
  readonly field?: string;
  constructor(character: string, field?: string) {
    const point = character.codePointAt(0)!;
    const code = `U+${point.toString(16).toUpperCase().padStart(4, '0')}`;
    super(field ? `The paper cannot print Unicode ${code} in ${field}.` : `The paper cannot print Unicode ${code}.`);
    this.name = 'UnsupportedPaperText';
    this.codePoint = point;
    if (field) this.field = field;
  }
}

// Decode on first use of the relevant table. Legacy papers never run these lookups.
let latin: Map<number, readonly [number, number]> | undefined;
let han: string | undefined;
let signatureCoverage: Set<number> | undefined;

export function checkPaperSignatureText(value: string) {
  if (!signatureCoverage) {
    const data = atob(packedSignatureCoverage);
    signatureCoverage = new Set();
    for (let i = 0; i < data.length; i += 2) signatureCoverage.add(data.charCodeAt(i) * 256 + data.charCodeAt(i + 1));
  }
  for (const character of value) {
    if (!signatureCoverage.has(character.codePointAt(0)!)) throw new UnsupportedPaperText(character);
  }
}

function latinWidths() {
  if (!latin) {
    const data = atob(packedLatinAdvances);
    latin = new Map();
    const word = (offset: number) => data.charCodeAt(offset) * 256 + data.charCodeAt(offset + 1);
    for (let i = 0; i < data.length; i += 6) latin.set(word(i), [word(i + 2), word(i + 4)]);
  }
  return latin;
}

function winAnsiUnits(character: string, face: HelveticaFace): number | undefined {
  const point = character.codePointAt(0)!;
  const weight = face === 'bold' ? 'bold' : 'plain';
  return helveticaAscii[weight][point - 32] ?? extendedWidths[weight][winAnsiExtended.indexOf(character)];
}

function metrics(character: string, face: HelveticaFace, field?: string): { units: number; font?: PaperFallbackFont } {
  const units = winAnsiUnits(character, face);
  if (units !== undefined) return { units };
  const point = character.codePointAt(0)!;
  const fontWeight = face === 'bold' ? 'bold' : 'regular';
  if ((point >= 0xA0 && point < 0x250) || (point >= 0x1E00 && point < 0x1F00)) {
    const widths = latinWidths().get(point);
    if (widths) return { units: widths[face === 'bold' ? 1 : 0], font: `latin-${fontWeight}` };
  }
  if (point >= 0x3000 && point <= 0xFFFF) {
    const offset = point - 0x3000;
    han ??= atob(packedHanCoverage);
    if (han.charCodeAt(offset >> 3) & (1 << (offset & 7))) return { units: 1000, font: `han-${fontWeight}` };
  }
  throw new UnsupportedPaperText(character, field);
}

export function measureWinAnsiText(value: string, size: number, face: HelveticaFace, field?: string) {
  let units = 0;
  for (const character of value) {
    const advance = winAnsiUnits(character, face);
    if (advance === undefined) throw new UnsupportedPaperText(character, field);
    units += advance;
  }
  return units * size / 1000;
}

export function measurePaperText(value: string, size: number, face: HelveticaFace, field?: string) {
  let units = 0;
  for (const character of value) units += metrics(character, face, field).units;
  return units * size / 1000;
}

/** Check whitespace the block wrapper would otherwise collapse or trim. */
export function checkPaperWrapWhitespace(value: string, field?: string) {
  const unsupported = value.match(/[^\S \t\r\n]|\r(?!\n)/u)?.[0];
  if (unsupported) throw new UnsupportedPaperText(unsupported, field);
}

/** Position contiguous runs using the same advances used to wrap and fit the block. */
export function positionPaperText(
  { value, x, size, face, right, center }: { value: string; x: number; size: number; face: HelveticaFace; right?: boolean; center?: boolean },
): PaperTextRun[] | undefined {
  const runs: PaperTextRun[] = [];
  let units = 0;
  let usedFallback = false;
  for (const character of value) {
    const { units: advance, font } = metrics(character, face);
    const width = advance * size / 1000;
    const run = runs.at(-1);
    if (run && run.font === font) {
      run.value += character;
      run.width += width;
    } else {
      runs.push({ value: character, x: x + units * size / 1000, width, ...(font ? { font } : {}) });
    }
    units += advance;
    usedFallback ||= font !== undefined;
  }
  if (!usedFallback) return;
  const offset = units * size / 1000 * (right ? 1 : center ? 0.5 : 0);
  if (offset) for (const run of runs) run.x -= offset;
  return runs;
}
