/**
 * The Draws workbook: one worksheet in the Draws sheet's order, Letter landscape, written as plain OOXML.
 *
 * The package holds six parts and nothing else: no shared strings, document properties, macros, links, comments or
 * hidden sheets, rows or columns. Every label is a literal inline string, and every formula is built here from cell
 * addresses only, so no saved text is ever read as a formula.
 *
 * Formula design. Typed amounts are Approved, each Draw cell and Owner paid. Everything else is a formula whose
 * cached value is worked out here in whole cents from those same cells:
 *   line      Billed to date = the issued Draw cells
 *             Left to bill   = Approved − every Draw cell − Owner paid (a Cost-Plus job's fixed lines show Approved,
 *                              and only while no Draw cell or Owner paid is against them)
 *             Projected final = the larger of Approved and every Draw cell
 *             Over (under)   = Projected final − Approved
 *   pool      the same three against the Contingency charge rows, which carry no totals of their own. With no amount
 *             entered its Left is blank, and the whole job's Left still takes off what it has spent and paid
 *   subtotal  the sum of its own rows; the whole job sums every line, charge and the pool once, never a subtotal
 * An unknown Approved leaves its line's Left, Final and Over blank, and any total that needs it blank.
 */
import { crc32Bytes, writeDocxZip, type ZipPart } from '../documents/docx-zip.ts';
import { rowFigures, type CustomerDrawRow, type CustomerDrawSheet } from './draws-workbook.ts';

export const xlsxMediaType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function drawsWorkbookFileName(sheet: Pick<CustomerDrawSheet, 'jobLabel'>): string {
  // eslint-disable-next-line no-control-regex
  const job = sheet.jobLabel.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[. ]+$/, '');
  return job ? `Draws - ${job}.xlsx` : 'Draws.xlsx';
}

/** Style indexes in `styles` below. */
const style = {
  plain: 0, title: 1, text: 2, indent: 3, head: 4, headText: 5, category: 6, item: 7,
  money: 8, change: 9, totalText: 10, totalMoney: 11, totalChange: 12, notice: 13,
} as const;

const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00;\\-&quot;$&quot;#,##0.00;&quot;$&quot;0.00"/><numFmt numFmtId="165" formatCode="&quot;$&quot;#,##0.00;\\(&quot;$&quot;#,##0.00\\);&quot;$&quot;0.00"/></numFmts>
<fonts count="5"><font><sz val="10"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="14"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="10"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font><font><i/><sz val="10"/><name val="Calibri"/><family val="2"/></font></fonts>
<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F2937"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE5E7EB"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF3F4F6"/></patternFill></fill></fills>
<borders count="3"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="medium"/><diagonal/></border><border><left/><right/><top style="thin"/><bottom style="thin"/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="14">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" quotePrefix="1" applyFont="1"/>
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1" indent="2"/></xf>
<xf numFmtId="49" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="bottom" wrapText="1"/></xf>
<xf numFmtId="49" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="bottom" wrapText="1"/></xf>
<xf numFmtId="49" fontId="3" fillId="2" borderId="0" xfId="0" quotePrefix="1" applyFont="1" applyFill="1"/>
<xf numFmtId="49" fontId="2" fillId="4" borderId="0" xfId="0" quotePrefix="1" applyFont="1" applyFill="1"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="49" fontId="2" fillId="0" borderId="2" xfId="0" quotePrefix="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="164" fontId="2" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="165" fontId="2" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf>
<xf numFmtId="49" fontId="4" fillId="0" borderId="0" xfId="0" quotePrefix="1" applyFont="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

const heldNotice = 'Billing is held until a contract and funding basis is approved. These figures are history from earlier records, not a balance to bill.';

const codeWidth = 9;
const labelWidth = 42;
const moneyWidth = 13.5;
const lineHeightPoints = 13.5;
/** Letter landscape less the margins below, and the smallest print scale kept before a second page across. */
const printableWidthPx = 10.2 * 96;
const minimumScale = 0.68;

const columnPx = (width: number) => Math.round(width * 7 + 5);

/**
 * How many lines a wrapped cell needs. Excel does not size rows written with a set height, and a short guess hides
 * text, so capitals count wide and only spaces and thin letters count narrow.
 */
function linesNeeded(text: string, width: number): number {
  let units = 0;
  for (const character of text) units += /[ .,:;'ilI1|!()]/.test(character) ? 0.55 : /[A-HJ-Z@%&mw—]/.test(character) ? 1.25 : 0.95;
  return Math.max(1, Math.ceil(units / (width - 1)));
}

export function columnName(index: number): string {
  let name = '';
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  return name;
}

function xmlText(value: string): string {
  return value
    // Excel reads `_x0041_` inside a string as a character; keep a typed one as typed.
    .replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f￾￿]/g, ' ')
    .replace(/\p{Surrogate}/gu, ' ')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A cell's formula and the value it starts at, in cents. Null starts blank. */
type Worked = { formula: string; cents: number | null };

const textCell = (address: string, value: string, styleId: number) => (value === ''
  ? `<c r="${address}" s="${styleId}"/>`
  : `<c r="${address}" s="${styleId}" t="inlineStr"><is><t xml:space="preserve">${xmlText(value)}</t></is></c>`);

const amountCell = (address: string, cents: number | null, styleId: number) => (cents === null
  ? `<c r="${address}" s="${styleId}"/>`
  : `<c r="${address}" s="${styleId}"><v>${(cents / 100).toFixed(2)}</v></c>`);

const formulaCell = (address: string, worked: Worked, styleId: number) => (worked.cents === null
  ? `<c r="${address}" s="${styleId}" t="str"><f>${xmlText(worked.formula)}</f><v></v></c>`
  : `<c r="${address}" s="${styleId}"><f>${xmlText(worked.formula)}</f><v>${(worked.cents / 100).toFixed(2)}</v></c>`);

/**
 * Addresses of one column's rows as few ranges. `blank` rows hold no amount, so a range may run through them and an
 * amount-free heading does not split it.
 */
function ranges(column: string, rows: readonly number[], blank: ReadonlySet<number>): string[] {
  const parts: [number, number][] = [];
  for (const row of [...rows].sort((a, b) => a - b)) {
    const open = parts.at(-1);
    let gap = open ? open[1] + 1 : row;
    while (open && gap < row && blank.has(gap)) gap += 1;
    if (open && gap === row) open[1] = row;
    else parts.push([row, row]);
  }
  return parts.map(([from, to]) => (from === to ? `${column}${from}` : `${column}${from}:${column}${to}`));
}

/** SUM or COUNT over any number of ranges, within Excel's limit on arguments. */
function over(fn: 'SUM' | 'COUNT', args: string[]): string {
  if (args.length <= 200) return `${fn}(${args.join(',')})`;
  const chunks: string[] = [];
  for (let from = 0; from < args.length; from += 200) chunks.push(`${fn}(${args.slice(from, from + 200).join(',')})`);
  return over('SUM', chunks);
}

const add = (values: readonly (number | null)[]) => values.reduce<number>((total, value) => total + (value ?? 0), 0);

type Figures = {
  approved: number | null; draws: (number | null)[]; billed: number | null; paid: number | null;
  left: number | null; final: number | null; change: number | null;
  /** What the row adds to a total's Left, and the formula term that keeps an unfunded pool in it. */
  jobLeft: number | null; unfundedTerm?: string;
};

export function drawsWorksheet(sheet: CustomerDrawSheet) {
  const { columns, rows, held, ownerPaidColumn, costPlusJob } = sheet;
  const hasDraft = columns.some((column) => !column.billed);

  let next = 0;
  const take = () => columnName(next++);
  const codeColumn = take();
  const labelColumn = take();
  const approvedColumn = take();
  const drawColumns = columns.map(take);
  const billedColumn = take();
  const paidColumn = ownerPaidColumn ? take() : null;
  const leftColumn = take();
  const finalColumn = take();
  const changeColumn = take();

  const headings = [
    'Code', 'Description', costPlusJob ? 'Approved' : 'Approved bid',
    ...columns.map((column) => `${column.title}\n${column.state}`),
    'Billed to date\nIssued',
    ...(ownerPaidColumn ? ['Owner paid'] : []),
    `${costPlusJob ? 'Billable' : 'Left to bill'}${hasDraft && !costPlusJob && !held ? '\nAfter drafts' : ''}`,
    'Projected final',
    costPlusJob ? 'Difference' : 'Over (under) bid',
  ];

  const notice = held ? heldNotice : null;
  const headerRow = notice ? 4 : 3;
  const firstRow = headerRow + 1;
  const rowNumber = (index: number) => firstRow + index;
  const blank = new Set(rows.flatMap((row, index) => (row.kind === 'band' ? [rowNumber(index)] : [])));
  const figures: (Figures | null)[] = rows.map(() => null);
  const charges = rows.flatMap((row, index) => (row.kind === 'charge' ? [{ row, index }] : []));
  const chargeCents = add(charges.flatMap(({ row }) => row.draws));

  /** The Draw cells of one row, as ranges across the row. */
  const across = (row: number, only: readonly number[]) => {
    const parts: [number, number][] = [];
    for (const column of only) {
      const open = parts.at(-1);
      if (open && open[1] === column - 1) open[1] = column;
      else parts.push([column, column]);
    }
    return parts.map(([from, to]) => (from === to ? `${drawColumns[from]}${row}` : `${drawColumns[from]}${row}:${drawColumns[to]}${row}`));
  };
  const everyDraw = columns.map((_, index) => index);
  const issuedDraws = everyDraw.filter((index) => columns[index]!.billed);
  const billedCell = (row: number, draws: (number | null)[]): Worked => ({
    formula: issuedDraws.length ? `ROUND(${over('SUM', across(row, issuedDraws))},2)` : '0',
    cents: add(issuedDraws.map((index) => draws[index] ?? null)),
  });

  const dataRows: string[] = rows.map(() => '');
  const write = (index: number, cells: string[], height = 1) => {
    const attributes = height > 1 ? ` ht="${height * lineHeightPoints}" customHeight="1"` : '';
    dataRows[index] = `<row r="${rowNumber(index)}"${attributes}>${cells.join('')}</row>`;
  };

  const writeRow = (row: Exclude<CustomerDrawRow, { kind: 'total' }>, index: number) => {
    const at = rowNumber(index);
    if (row.kind === 'band') {
      const id = row.level === 'category' ? style.category : style.item;
      const cells = headings.map((_, column) => textCell(`${columnName(column)}${at}`, column === 1 ? row.label : '', id));
      write(index, cells);
      return;
    }
    if (row.kind === 'charge') {
      const billed = billedCell(at, row.draws);
      figures[index] = { approved: null, draws: row.draws, billed: billed.cents, paid: null, left: null, final: null, change: null, jobLeft: null };
      write(index, [
        textCell(`${codeColumn}${at}`, row.code, style.text),
        textCell(`${labelColumn}${at}`, row.label, row.indented ? style.indent : style.text),
        amountCell(`${approvedColumn}${at}`, null, style.money),
        ...row.draws.map((cents, column) => amountCell(`${drawColumns[column]}${at}`, cents, style.money)),
        formulaCell(`${billedColumn}${at}`, billed, style.money),
        ...(paidColumn ? [amountCell(`${paidColumn}${at}`, null, style.money)] : []),
        amountCell(`${leftColumn}${at}`, null, style.money),
        amountCell(`${finalColumn}${at}`, null, style.money),
        amountCell(`${changeColumn}${at}`, null, style.change),
      ], Math.max(linesNeeded(row.label, labelWidth - (row.indented ? 4 : 0)), linesNeeded(row.code, codeWidth)));
      return;
    }

    const approvedAt = `${approvedColumn}${at}`;
    const paidText = paidColumn ? `-N(${paidColumn}${at})` : '';
    const isPool = row.kind === 'pool';
    // The pool is spent by the charge rows, wherever the sheet places them.
    const spentCells = isPool ? charges.flatMap(({ index: charge }) => across(rowNumber(charge), everyDraw)) : across(at, everyDraw);
    const spentText = spentCells.length ? over('SUM', spentCells) : '0';
    const figure = rowFigures(row, chargeCents);
    const approvedText = isPool ? `N(${approvedAt})` : approvedAt;
    const guard = (formula: string) => (isPool ? formula : `IF(COUNT(${approvedAt})=0,"",${formula})`);
    const limit = row.kind === 'line' && row.left === 'limit';
    const usedText = `${spentText}${paidColumn ? `+N(${paidColumn}${at})` : ''}`;
    const left: Worked | null = held ? null : {
      // The pool is guarded here too: with no amount entered it has no balance to state.
      formula: `IF(COUNT(${approvedAt})=0,"",${limit ? `IF(ROUND(${usedText},2)=0,${approvedAt},"")` : `ROUND(${approvedAt}-${spentText}${paidText},2)`})`,
      cents: figure.left,
    };
    const final: Worked | null = held ? null : {
      formula: guard(`ROUND(MAX(${approvedText},${spentText}),2)`),
      cents: figure.final,
    };
    const change: Worked | null = held ? null : {
      formula: isPool ? `ROUND(${finalColumn}${at}-${approvedText},2)` : `IF(COUNT(${finalColumn}${at})=0,"",ROUND(${finalColumn}${at}-${approvedAt},2))`,
      cents: figure.change,
    };
    const draws = row.kind === 'line' ? row.draws : columns.map(() => null);
    const billed = row.kind === 'line' ? billedCell(at, draws) : null;
    figures[index] = {
      approved: row.approvedCents, draws, billed: billed?.cents ?? null, paid: row.ownerPaidCents,
      left: left?.cents ?? null, final: final?.cents ?? null, change: change?.cents ?? null,
      jobLeft: held ? null : figure.jobLeft,
      ...(isPool ? { unfundedTerm: `-IF(COUNT(${approvedAt})=0,${usedText},0)` } : {}),
    };
    const result = (column: string, worked: Worked | null, id: number) =>
      (worked ? formulaCell(`${column}${at}`, worked, id) : amountCell(`${column}${at}`, null, id));
    const indented = row.kind === 'line' && row.indented;
    write(index, [
      textCell(`${codeColumn}${at}`, row.kind === 'line' ? row.code : '', style.text),
      textCell(`${labelColumn}${at}`, row.label, indented ? style.indent : style.text),
      amountCell(approvedAt, row.approvedCents, style.money),
      ...draws.map((cents, column) => amountCell(`${drawColumns[column]}${at}`, cents, style.money)),
      result(billedColumn, billed, style.money),
      ...(paidColumn ? [amountCell(`${paidColumn}${at}`, row.ownerPaidCents, style.money)] : []),
      result(leftColumn, left, style.money),
      result(finalColumn, final, style.money),
      result(changeColumn, change, style.change),
    ], Math.max(linesNeeded(row.label, labelWidth - (indented ? 4 : 0)), row.kind === 'line' ? linesNeeded(row.code, codeWidth) : 1));
  };

  rows.forEach((row, index) => { if (row.kind !== 'total') writeRow(row, index); });
  // Totals are worked after every other row, from the figures those rows start at.
  rows.forEach((row, index) => {
    if (row.kind !== 'total') return;
    const at = rowNumber(index);
    const members = row.members.map((member) => ({ member, row: rows[member]!, figures: figures[member]!, at: rowNumber(member) }));
    const sum = (column: string, of: typeof members, value: (figures: Figures) => number | null, term = ''): Worked => ({
      formula: of.length ? `ROUND(${over('SUM', ranges(column, of.map((member) => member.at), blank))}${term},2)` : '0',
      cents: add(of.map((member) => value(member.figures))),
    });
    const moneyRows = members.filter((member) => member.row.kind === 'line' || member.row.kind === 'charge');
    const valued = members.filter((member) => member.row.kind === 'line' || member.row.kind === 'pool');
    const lines = members.filter((member) => member.row.kind === 'line');
    /** Blank while any line it covers is unknown, as on the sheet. */
    const known = (column: string, value: (figures: Figures) => number | null, term = ''): Worked | null => {
      if (held) return null;
      const total = sum(column, valued, value, term);
      if (!lines.length) return total;
      const covered = ranges(column, lines.map((member) => member.at), blank);
      return {
        formula: `IF(${over('COUNT', covered)}<${lines.length},"",${total.formula})`,
        cents: lines.some((member) => value(member.figures) === null) ? null : total.cents,
      };
    };
    const result = (column: string, worked: Worked | null, id: number) =>
      (worked ? formulaCell(`${column}${at}`, worked, id) : amountCell(`${column}${at}`, null, id));
    const cells = [
      textCell(`${codeColumn}${at}`, '', style.totalText),
      textCell(`${labelColumn}${at}`, row.label, style.totalText),
      result(approvedColumn, known(approvedColumn, (value) => value.approved), style.totalMoney),
      ...drawColumns.map((column, draw) => formulaCell(`${column}${at}`, sum(column, moneyRows, (value) => value.draws[draw] ?? null), style.totalMoney)),
      formulaCell(`${billedColumn}${at}`, sum(billedColumn, moneyRows, (value) => value.billed), style.totalMoney),
      ...(paidColumn ? [formulaCell(`${paidColumn}${at}`, sum(paidColumn, valued, (value) => value.paid), style.totalMoney)] : []),
      result(leftColumn, known(leftColumn, (value) => value.jobLeft, valued.map((member) => member.figures.unfundedTerm ?? '').join('')), style.totalMoney),
      result(finalColumn, known(finalColumn, (value) => value.final), style.totalMoney),
      result(changeColumn, known(changeColumn, (value) => value.change), style.totalChange),
    ];
    write(index, cells, linesNeeded(row.label, labelWidth));
  });

  const widths = [codeWidth, labelWidth, ...headings.slice(2).map(() => moneyWidth)];
  const repeatedPx = columnPx(codeWidth) + columnPx(labelWidth);
  const moneyPx = (headings.length - 2) * columnPx(moneyWidth);
  const pagesWide = Math.max(1, Math.ceil(moneyPx / (printableWidthPx / minimumScale - repeatedPx)));
  const lastRow = rowNumber(rows.length - 1);

  const title = [
    `<row r="1" ht="21" customHeight="1">${textCell('A1', sheet.jobLabel, style.title)}</row>`,
    `<row r="2">${textCell('A2', `${sheet.customerLabel} · Draws${costPlusJob ? ' · Cost-Plus' : ''}`, style.plain)}</row>`,
    ...(notice ? [`<row r="3" ht="${lineHeightPoints * 2}" customHeight="1">${textCell('A3', notice, style.notice)}</row>`] : []),
    `<row r="${headerRow}" ht="${lineHeightPoints * 2 + 3}" customHeight="1">${headings.map((heading, column) =>
      textCell(`${columnName(column)}${headerRow}`, heading, column < 2 ? style.headText : style.head)).join('')}</row>`,
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
<dimension ref="A1:${changeColumn}${lastRow}"/>
<sheetViews><sheetView workbookViewId="0"><pane xSplit="2" ySplit="${headerRow}" topLeftCell="C${firstRow}" activePane="bottomRight" state="frozen"/><selection pane="bottomRight" activeCell="C${firstRow}" sqref="C${firstRow}"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="${lineHeightPoints}"/>
<cols>${widths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('')}</cols>
<sheetData>${title.join('')}${dataRows.join('')}</sheetData>
${notice ? `<mergeCells count="1"><mergeCell ref="A3:${changeColumn}3"/></mergeCells>` : ''}
<printOptions horizontalCentered="1"/>
<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.6" header="0.3" footer="0.3"/>
<pageSetup paperSize="1" orientation="landscape" fitToWidth="${pagesWide}" fitToHeight="0"/>
<headerFooter><oddFooter>&amp;RPage &amp;P of &amp;N</oddFooter></headerFooter>
</worksheet>`;
  return { xml, headerRow };
}

const relationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export function drawsWorkbookBytes(sheet: CustomerDrawSheet): Uint8Array {
  const worksheet = drawsWorksheet(sheet);
  const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const entries: [string, string][] = [
    ['[Content_Types].xml', `${declaration}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${type}.worksheet+xml"/></Types>`],
    ['_rels/.rels', `${declaration}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationships}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${declaration}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${relationships}"><bookViews><workbookView/></bookViews><sheets><sheet name="Draws" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">Draws!$A:$B,Draws!$${worksheet.headerRow}:$${worksheet.headerRow}</definedName></definedNames><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${declaration}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationships}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${relationships}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', styles],
    ['xl/worksheets/sheet1.xml', worksheet.xml],
  ];
  const encoder = new TextEncoder();
  return writeDocxZip(entries.map(([name, text]): ZipPart => {
    const bytes = encoder.encode(text);
    // Stored without compression, with the fixed 1980-01-01 date: the same sheet always gives the same file.
    return {
      name, compressionMethod: 0, generalPurposeBitFlag: 0x0800, modTime: 0, modDate: 0x0021,
      crc32: crc32Bytes(bytes), compressedSize: bytes.length, uncompressedSize: bytes.length, compressedBytes: bytes,
    };
  }));
}

/** Hand the finished file to the browser. Nothing is sent anywhere and nothing is saved in the app. */
export function downloadDrawsWorkbook(sheet: CustomerDrawSheet): void {
  const url = URL.createObjectURL(new Blob([Uint8Array.from(drawsWorkbookBytes(sheet))], { type: xlsxMediaType }));
  const link = window.document.createElement('a');
  link.href = url;
  link.download = drawsWorkbookFileName(sheet);
  link.rel = 'noopener';
  window.document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
