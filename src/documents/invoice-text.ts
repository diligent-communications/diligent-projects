// Base 14 Helvetica advances in thousandths of an em.
export const helveticaAscii = {
  plain: [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584],
  bold: [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584],
};

// Printable WinAnsi characters beyond ASCII, indexed by the source Unicode code point.
const extended = "\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178\u00a1\u00a2\u00a3\u00a4\u00a5\u00a6\u00a7\u00a8\u00a9\u00aa\u00ab\u00ac\u00ae\u00af\u00b0\u00b1\u00b2\u00b3\u00b4\u00b5\u00b6\u00b7\u00b8\u00b9\u00ba\u00bb\u00bc\u00bd\u00be\u00bf\u00c0\u00c1\u00c2\u00c3\u00c4\u00c5\u00c6\u00c7\u00c8\u00c9\u00ca\u00cb\u00cc\u00cd\u00ce\u00cf\u00d0\u00d1\u00d2\u00d3\u00d4\u00d5\u00d6\u00d7\u00d8\u00d9\u00da\u00db\u00dc\u00dd\u00de\u00df\u00e0\u00e1\u00e2\u00e3\u00e4\u00e5\u00e6\u00e7\u00e8\u00e9\u00ea\u00eb\u00ec\u00ed\u00ee\u00ef\u00f0\u00f1\u00f2\u00f3\u00f4\u00f5\u00f6\u00f7\u00f8\u00f9\u00fa\u00fb\u00fc\u00fd\u00fe\u00ff";
const extendedWidths = {
  plain: [556,222,556,333,1000,556,556,333,1000,667,333,1000,611,222,222,333,333,350,556,1000,333,1000,500,333,944,500,667,333,556,556,556,556,260,556,333,737,370,556,584,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500],
  bold: [556,278,556,500,1000,556,556,333,1000,667,333,1000,611,278,278,500,500,350,556,1000,333,1000,556,333,944,500,667,333,556,556,556,556,280,556,333,737,370,556,584,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556],
};
const han = new Set(['\u674e', '\u9580']);
export const paperHanFamily = 'Projects Han';

export type InvoiceTextRun = { value: string; x: number; width: number; han: boolean };

export class UnsupportedInvoiceText extends Error {
  constructor(char: string) {
    const codePoint = char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
    super(`The invoice PDF cannot print Unicode U+${codePoint}. The source text is still saved.`);
  }
}

function advance(char: string, face: 'plain' | 'bold' | 'italic') {
  if (han.has(char)) return 1000;
  const weight = face === 'bold' ? 'bold' : 'plain';
  const ascii = helveticaAscii[weight][char.charCodeAt(0) - 32];
  const width = ascii ?? extendedWidths[weight][extended.indexOf(char)];
  if (width === undefined) throw new UnsupportedInvoiceText(char);
  return width;
}

export function measureInvoiceText(value: string, size: number, face: 'plain' | 'bold' | 'italic') {
  let width = 0;
  for (const char of value) width += advance(char, face);
  return width * size / 1000;
}

export function invoiceTextRuns(value: string, size: number, face: 'plain' | 'bold' | 'italic') {
  const runs: InvoiceTextRun[] = [];
  let x = 0;
  let hasHan = false;
  for (const char of value) {
    const fallback = han.has(char);
    const width = advance(char, face) * size / 1000;
    const current = runs.at(-1);
    if (current?.han === fallback) {
      current.value += char;
      current.width += width;
    } else {
      runs.push({ value: char, x, width, han: fallback });
    }
    hasHan ||= fallback;
    x += width;
  }
  return hasHan ? { runs, width: x } : undefined;
}
