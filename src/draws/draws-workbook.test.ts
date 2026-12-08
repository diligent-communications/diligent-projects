// The customer Draws workbook: its figures against the Draws sheet in whole cents, its formulas after an edit, what
// it refuses, and what can never be in the file. Synthetic records only.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { cedarEstimateImport, cedarHistory, cedarJobId, files, pineEstimateImport, pineHeldHistory, pineJobId } from '../../checks/history-transfer-fixture.ts';
import { sampleBusiness } from '../../checks/paper-fixture.ts';
import { authorization, paperCommands, workedDrawPaper } from '../../checks/draw-paper-fixture.ts';
import { drawsStoreFor } from '../../server/draws-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import { extractZipPart, readDocxZip } from '../documents/docx-zip.ts';
import { applyDrawCommand } from './commands.ts';
import { drawSheetRows } from './draws-sheet.ts';
import { columnName, drawsWorkbookBytes, drawsWorkbookFileName } from './draws-xlsx.ts';
import { customerDrawSheet, mismatchReason, separateTaxReason, type CustomerDrawSheet } from './draws-workbook.ts';
import { drawHelperRows, lineAvailability } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import issuedBeforeLineTax from './issued-before-tax.fixture.json' with { type: 'json' };
import type { DrawBook } from './model.ts';
import { groupLinesForPacket } from './packet.ts';
import { drawColumnAmounts, drawJobSummary, lineFinish, lineLimitCell, sheetDraws } from './sheet-figures.ts';

type Value = number | string | null;
type Cell = { formula?: string; value: Value };
type Workbook = { cells: Map<string, Cell>; xml: string; parts: Map<string, string> };

async function open(sheet: CustomerDrawSheet): Promise<Workbook> {
  const parts = new Map<string, string>();
  for (const part of readDocxZip(drawsWorkbookBytes(sheet))) {
    parts.set(part.name, new TextDecoder().decode(await extractZipPart(part, { inflateRaw: () => { throw new Error('Parts are stored.'); } })));
  }
  const xml = parts.get('xl/worksheets/sheet1.xml')!;
  const cells = new Map<string, Cell>();
  const text = (value: string) => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  for (const [, address, attributes, body = ''] of xml.matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>(.*?)<\/c>)/gs)) {
    const formula = /<f>(.*?)<\/f>/s.exec(body)?.[1];
    const inline = /<t[^>]*>(.*?)<\/t>/s.exec(body)?.[1];
    const raw = /<v>(.*?)<\/v>/s.exec(body)?.[1];
    const value = inline !== undefined ? text(inline) : raw === undefined ? null : /t="str"/.test(attributes!) ? raw : Number(raw);
    cells.set(address!, { ...(formula ? { formula: text(formula) } : {}), value });
  }
  return { cells, xml, parts };
}

/** Work the workbook's own formulas, which use only these functions, with the given cells changed. */
function recalculate(book: Workbook, edits: Record<string, number> = {}) {
  const memo = new Map<string, Value>();
  const read = (address: string): Value => {
    if (address in edits) return edits[address]!;
    if (memo.has(address)) return memo.get(address)!;
    const cell = book.cells.get(address);
    const value = cell?.formula ? evaluate(cell.formula) : cell?.value ?? null;
    memo.set(address, value);
    return value;
  };
  const range = (from: string, to: string): Value[] => {
    const [, a, rowA] = /^([A-Z]+)(\d+)$/.exec(from)!;
    const [, b, rowB] = /^([A-Z]+)(\d+)$/.exec(to)!;
    const columns = Array.from({ length: 80 }, (_, index) => columnName(index));
    const out: Value[] = [];
    for (let column = columns.indexOf(a!); column <= columns.indexOf(b!); column += 1) {
      for (let row = Number(rowA); row <= Number(rowB); row += 1) out.push(read(`${columns[column]}${row}`));
    }
    return out;
  };
  const numbers = (args: unknown[]) => args.flat(3).filter((value): value is number => typeof value === 'number');
  const functions = {
    SUM: (...args: unknown[]) => numbers(args).reduce((total, value) => total + value, 0),
    COUNT: (...args: unknown[]) => numbers(args).length,
    MAX: (...args: unknown[]) => Math.max(...numbers(args)),
    ROUND: (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places,
    IF: (condition: boolean, then: Value, otherwise: Value) => (condition ? then : otherwise),
    N: (value: Value) => (typeof value === 'number' ? value : 0),
  };
  const evaluate = (formula: string): Value => {
    const code = formula
      .replace(/([A-Z]+\d+):([A-Z]+\d+)/g, 'range("$1","$2")')
      .replace(/(?<![A-Z"])([A-Z]+\d+)(?![\d"])/g, 'read("$1")')
      .replace(/(?<![<>])=/g, '===');
    const names = Object.keys(functions);
    return new Function('read', 'range', ...names, `return (${code});`)(read, range, ...Object.values(functions)) as Value;
  };
  return read;
}

/** Whole cents, with no negative zero. */
const cents = (value: Value) => (typeof value === 'number' ? Math.round(value * 100) + 0 : null);

function project(book: DrawBook): CustomerDrawSheet {
  const result = customerDrawSheet(book);
  if (!result.ok) assert.fail(result.reason);
  return result.sheet;
}

function layout(book: Workbook) {
  const headerRow = Number(/ySplit="(\d+)"/.exec(book.xml)![1]);
  const headings: string[] = [];
  for (let column = 0; book.cells.has(`${columnName(column)}${headerRow}`); column += 1) {
    headings.push(String(book.cells.get(`${columnName(column)}${headerRow}`)!.value ?? ''));
  }
  const column = (start: string) => {
    const index = headings.findIndex((heading) => heading.startsWith(start));
    assert.notEqual(index, -1, `No column "${start}" in ${headings.join(' | ')}`);
    return columnName(index);
  };
  const row = (label: string) => {
    const found = [...book.cells].find(([address, cell]) => /^B\d+$/.test(address) && cell.value === label);
    assert.ok(found, `No row "${label}"`);
    return Number(found[0].slice(1));
  };
  return { headings, column, row, at: (label: string, start: string) => `${column(start)}${row(label)}` };
}

/** Every cached value is what the formula itself works out to. */
function assertCachedValuesHold(book: Workbook) {
  const read = recalculate(book);
  for (const [address, cell] of book.cells) {
    if (!cell.formula) continue;
    assert.equal(cents(read(address)), cents(cell.value), `${address} ${cell.formula}`);
  }
}

/**
 * Against the Draws sheet itself, with the newest Draw selected: every Draw column of every total, and the approved,
 * left, final and difference figures of every total, to the cent. Blank where the sheet does not know.
 */
function assertMatchesSheet(source: DrawBook, book: Workbook) {
  const draws = sheetDraws(source);
  const lines = groupLinesForPacket(source, drawHelperRows(source, draws.at(-1)!.drawId)).flatMap((group) => group.lines);
  const amounts = drawColumnAmounts(source, draws);
  const approvedOrders = { ...source, changeOrders: (source.changeOrders ?? []).filter((order) => order.status === 'approved') };
  const totals = drawSheetRows(approvedOrders, lines, draws, amounts, false).filter((row) => row.kind === 'total');
  const { column, row, headings } = layout(book);
  const first = headings.indexOf(headings.find((heading) => /^(Draw \d|Draft)/.test(heading))!);
  for (const total of totals) {
    const at = row(total.label);
    draws.forEach((draw, index) => {
      assert.equal(cents(book.cells.get(`${columnName(first + index)}${at}`)!.value), total.totals.amounts[draw.drawId] ?? 0, `${total.label} ${draw.drawId}`);
    });
    const value = (start: string) => cents(book.cells.get(`${column(start)}${at}`)!.value);
    const left = source.pricing === 'cost_plus' ? value('Billable') : value('Left to bill');
    assert.equal(value('Approved'), total.totals.approvedCents, `${total.label} approved`);
    assert.equal(value('Projected final'), total.totals.finalCents, `${total.label} final`);
    assert.equal(value(source.pricing === 'cost_plus' ? 'Difference' : 'Over (under)'), total.totals.differenceCents, `${total.label} difference`);
    const sheetLeft = source.pricing === 'cost_plus' && total.key !== 'whole-job' ? total.totals.billableCents : total.totals.leftCents;
    assert.equal(left, sheetLeft ?? null, `${total.label} left`);
  }
}

const sentinel = 'PRIVATE-SENTINEL';

/**
 * Issued and draft Draws, an approved order under its line, a draft and a voided order, contingency charges under a
 * line and alone, owner purchases (one reversed), and private text and cost figures that must not travel.
 */
function mixedBook(): DrawBook {
  const base = syntheticDrawBook(825);
  base.categories[0]!.code = '1000';
  Object.assign(base.lines[0]!, { itemId: 'foundation', itemCode: '1010', itemName: 'Concrete package' });
  base.lines[1]!.approvedCents = 2_400_033;
  const amounts = (drawId: string, entries: [string, number][]) =>
    entries.map(([lineId, currentCents]) => ({ type: 'set_line_amount' as const, drawId, lineId, currentCents }));
  const book = paperCommands(base, [
    { type: 'add_change_order', changeOrder: { changeOrderId: 'order-gate', description: 'Side gate', amountCents: 45_007, taxable: true, attributedLineId: 'ln-foundation' } },
    { type: 'approve_change_order', changeOrderId: 'order-gate', approvedBy: `${sentinel} approver`, approvedOn: '2026-11-01' },
    { type: 'add_change_order', changeOrder: { changeOrderId: 'order-void', description: `${sentinel} voided order`, amountCents: 777_701, taxable: true } },
    { type: 'approve_change_order', changeOrderId: 'order-void', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-01' },
    { type: 'void_change_order', changeOrderId: 'order-void', reason: `${sentinel} void reason` },
    { type: 'add_change_order', changeOrder: { changeOrderId: 'order-draft', description: `${sentinel} unapproved order`, amountCents: 888_802, taxable: true, attributedLineId: 'ln-walls' } },
    { type: 'set_manual_cost', lineId: 'ln-grading', manualCostCents: 123_457 },
    { type: 'create_draft', drawId: 'first' },
    ...amounts('first', [['ln-foundation', 400_000], ['ln-walls', 600_011]]),
    { type: 'set_line_note', drawId: 'first', lineId: 'ln-walls', note: `${sentinel} note` },
    { type: 'add_contingency_row', drawId: 'first', row: { rowId: 'reserve-a', description: 'Extra footing', amountCents: 20_001, taxable: true, attributedLineId: 'ln-foundation', costCode: '1015' } },
    { type: 'issue_draw', drawId: 'first', issueDate: '2041-04-07' },
    { type: 'create_draft', drawId: 'second' },
    ...amounts('second', [['ln-foundation', 600_000], ['ln-grading', 150_000], ['order-gate', 12_003]]),
    { type: 'add_contingency_row', drawId: 'second', row: { rowId: 'reserve-b', description: 'Extra drain', amountCents: 30_002, taxable: true, attributedLineId: null, costCode: null } },
  ], authorization);
  const audit = { actor: { kind: 'person' as const, label: `${sentinel} actor` }, requestId: `${sentinel}-request`, at: '2026-11-08T12:00:00.000Z' };
  const purchase = (customerDrawId: string, sourceLineId: string | null, amountCents: number) => ({
    ...audit, customerDrawId, sourceLineId, sourceLabel: 'Source', amountCents, description: `${sentinel} purchase`, date: '2026-11-08',
  });
  book.customerDraws = [purchase('buy-a', 'ln-walls', 50_005), purchase('buy-b', null, 10_004), { ...purchase('buy-c', 'ln-paint-a', 99_999), reversal: audit }];
  book.bills = [{ billId: `${sentinel}-bill`, vendorName: `${sentinel} Vendor`, amountCents: 654_321 } as unknown as DrawBook['bills'][number]];
  return book;
}

test('the workbook keeps sheet order, billing labels and codes, and matches every Draws total to the cent', async () => {
  const source = mixedBook();
  const sheet = project(source);
  assert.deepEqual(sheet.columns, [{ title: 'Draw 1', state: 'Issued', billed: true }, { title: 'Draw 2', state: 'Draft', billed: false }]);
  const book = await open(sheet);
  const { headings, at } = layout(book);
  assert.deepEqual(headings, ['Code', 'Description', 'Approved bid', 'Draw 1\nIssued', 'Draw 2\nDraft', 'Billed to date\nIssued', 'Owner paid', 'Left to bill\nAfter drafts', 'Projected final', 'Over (under) bid']);
  assert.deepEqual(sheet.rows.map((row) => ('code' in row && row.code ? `${row.code} ${row.label}` : row.label)), [
    '1000 — Site work', '1010 — Concrete package', '1010 Foundation', 'CO 1 Side gate', '1015 Contingency · Extra footing', 'Grading',
    'Framing', 'Wall framing', 'Finishes', 'Paint', 'Paint', 'Lines total',
    'Change orders', 'Change orders total (1 shown under their lines)',
    'Contingency', 'Contingency amount', 'Contingency · Extra drain', 'Total, whole job',
  ]);
  assertCachedValuesHold(book);
  assertMatchesSheet(source, book);

  assert.equal(book.cells.get(at('Foundation', 'Code'))!.value, '1010');
  assert.equal(book.cells.get(at('Side gate', 'Code'))!.value, 'CO 1');
  assert.equal(book.cells.get(at('Contingency · Extra footing', 'Code'))!.value, '1015');
  // A frozen Draw's zero stays blank; a draft's zero is zero; an owner purchase is counted once, on its own source.
  assert.equal(book.cells.get(at('Grading', 'Draw 1'))!.value, null);
  assert.equal(book.cells.get(at('Wall framing', 'Draw 2'))!.value, 0);
  assert.equal(cents(book.cells.get(at('Wall framing', 'Owner paid'))!.value), 50_005);
  assert.equal(cents(book.cells.get(at('Contingency amount', 'Owner paid'))!.value), 10_004);
  assert.equal(cents(book.cells.get(at('Total, whole job', 'Owner paid'))!.value), 60_009);
  assert.equal(cents(book.cells.get(at('Wall framing', 'Left to bill'))!.value), 2_400_033 - 600_011 - 50_005);
  assert.equal(cents(book.cells.get(at('Contingency amount', 'Left to bill'))!.value), 500_000 - 50_003 - 10_004);
  assert.equal(cents(book.cells.get(at('Foundation', 'Over (under)'))!.value), 0);
  assert.equal(cents(book.cells.get(at('Foundation', 'Left to bill'))!.value), 0);
  assert.equal(book.cells.get(at('Contingency · Extra footing', 'Left to bill'))!.value, null);
});

test('changing a typed amount reworks its line, its column and every total that covers it', async () => {
  const book = await open(project(mixedBook()));
  const { at } = layout(book);
  const watched = [
    at('Wall framing', 'Left to bill'), at('Wall framing', 'Projected final'), at('Wall framing', 'Over (under)'), at('Wall framing', 'Billed to date'),
    at('Lines total', 'Draw 1'), at('Lines total', 'Left to bill'), at('Lines total', 'Billed to date'),
    at('Total, whole job', 'Draw 1'), at('Total, whole job', 'Left to bill'), at('Total, whole job', 'Projected final'),
  ];
  const before = watched.map((address) => cents(recalculate(book)(address))!);
  const edited = recalculate(book, { [at('Wall framing', 'Draw 1')]: (600_011 + 2_000_000) / 100 });
  const after = watched.map((address) => cents(edited(address))!);
  const over = 600_011 + 2_000_000 + 50_005 - 2_400_033;
  assert.deepEqual(after.map((value, index) => value - before[index]!), [
    -2_000_000, 2_600_011 - 2_400_033, 2_600_011 - 2_400_033, 2_000_000,
    2_000_000, -2_000_000, 2_000_000,
    2_000_000, -2_000_000, 2_600_011 - 2_400_033,
  ]);
  assert.equal(after[0], -over);
  // The approved figure and the owner purchase are typed amounts too.
  const approved = recalculate(book, { [at('Foundation', 'Approved')]: 20_000 });
  assert.equal(cents(approved(at('Foundation', 'Left to bill'))), 2_000_000 - 1_000_000);
  assert.equal(cents(approved(at('Total, whole job', 'Approved')))! - cents(recalculate(book)(at('Total, whole job', 'Approved')))!, 1_000_000);
  const charge = recalculate(book, { [at('Contingency · Extra drain', 'Draw 2')]: 6000 });
  assert.equal(cents(charge(at('Contingency amount', 'Projected final'))), 620_001);
  assert.equal(cents(charge(at('Contingency amount', 'Left to bill'))), 500_000 - 620_001 - 10_004);
});

test('no private text, cost, record ID or unapproved order is anywhere in the file', async () => {
  const source = mixedBook();
  const book = await open(project(source));
  const everything = [...book.parts].map(([name, text]) => `${name}\n${text}`).join('\n');
  const ids = [source.jobId, ...source.lines.map((line) => line.lineId), 'order-draft', 'order-void', 'reserve-a', 'buy-a', 'first', 'second',
    ...source.draws.flatMap((draw) => (draw.issue?.invoiceId ? [draw.issue.invoiceId] : []))];
  for (const banned of [sentinel, '1234.57', '6543.21', '7777.01', '8888.02', '999.99', ...ids.filter((id) => !['first', 'second'].includes(id))]) {
    assert.equal(everything.includes(banned), false, `${banned} is in the workbook`);
  }
});

test('the package is one visible sheet with no links, macros, comments or extra parts, set for Letter landscape', async () => {
  const book = await open(project(mixedBook()));
  assert.deepEqual([...book.parts.keys()], ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml']);
  assert.equal([...book.parts.get('xl/workbook.xml')!.matchAll(/<sheet /g)].length, 1);
  const everything = [...book.parts.values()].join('\n');
  assert.doesNotMatch(everything, /hidden="|state="(very)?[Hh]idden"|TargetMode|<hyperlink|HYPERLINK|externalLink|vbaProject|<comment|legacyDrawing|sharedStrings|docProps/);
  assert.match(book.xml, /<pageSetup paperSize="1" orientation="landscape" fitToWidth="1" fitToHeight="0"\/>/);
  assert.match(book.parts.get('xl/workbook.xml')!, /_xlnm\.Print_Titles[^>]*>Draws!\$A:\$B,Draws!\$3:\$3</);
});

test('saved text stays text: a label that looks like a formula, an escape or a control character', async () => {
  const source = syntheticDrawBook(0);
  source.lines[0]!.label = '=HYPERLINK("http://example.invalid","x") & <b> _x0041_ \u0007end';
  source.lines[1]!.label = '+SUM(A1:A9)';
  source.jobLabel = '@cmd|calc / "North" <wing>';
  const book = await open(project(paperCommands(source, [{ type: 'create_draft', drawId: 'one' }])));
  const labels = [...book.cells].filter(([address]) => address.startsWith('B')).map(([, cell]) => cell);
  assert.ok(labels.some((cell) => cell.value === '=HYPERLINK("http://example.invalid","x") & <b> _x005F_x0041_  end' && !cell.formula));
  assert.ok(labels.some((cell) => cell.value === '+SUM(A1:A9)' && !cell.formula));
  assert.equal([...book.cells.values()].some((cell) => /HYPERLINK|example|cmd/.test(cell.formula ?? '')), false);
  assert.equal(drawsWorkbookFileName(source), 'Draws - @cmd calc North wing.xlsx');
});

test('an unknown amount stays blank, a confirmed zero stays zero, and totals that need the unknown stay blank', async () => {
  const source = syntheticDrawBook(0);
  // A Cost-Plus line with a recorded cost and no markup has no price yet: its amount is unknown.
  Object.assign(source.lines[2]!, { pricing: 'cost_plus', markupBps: null, manualCostCents: 100_000 });
  source.lines[3]!.approvedCents = 0;
  source.contingency.fundedCents = null;
  const worked = paperCommands(source, [{ type: 'create_draft', drawId: 'one' }, { type: 'set_line_amount', drawId: 'one', lineId: 'ln-foundation', currentCents: 10_000 }]);
  const book = await open(project(worked));
  const { at } = layout(book);
  assertCachedValuesHold(book);
  assertMatchesSheet(worked, book);
  for (const start of ['Approved', 'Left to bill', 'Projected final', 'Over (under)']) {
    assert.equal(cents(book.cells.get(at('Grading · Cost-Plus', start))!.value), null, `Grading ${start}`);
    assert.equal(cents(book.cells.get(at('Total, whole job', start))!.value), null, `Total ${start}`);
  }
  assert.equal(cents(book.cells.get(at('Fixed-price total', 'Approved'))!.value), 3_550_000);
  assert.ok([...book.cells].some(([address, cell]) => address.startsWith('C') && cell.value === 0 && !cell.formula));
  // Typing the missing amount completes the line and the totals.
  const filled = recalculate(book, { [at('Grading · Cost-Plus', 'Approved')]: 3000 });
  assert.equal(cents(filled(at('Grading · Cost-Plus', 'Left to bill'))), 300_000);
  assert.equal(typeof filled(at('Total, whole job', 'Approved')), 'number');
});

test('Cost-Plus lines, a released line and a final Draw match the sheet', async () => {
  const worked = workedDrawPaper();
  for (const source of [worked.beforeCosts, worked.progress, worked.final]) {
    const book = await open(project(source));
    assertCachedValuesHold(book);
    assertMatchesSheet(source, book);
  }
  assert.equal(project(worked.final).columns.at(-1)!.state, 'Final · Draft');

  const costPlus = syntheticDrawBook(0);
  costPlus.pricing = 'cost_plus';
  costPlus.lines = costPlus.lines.map((line) => ({ ...line, pricing: 'cost_plus' as const }));
  const billed = paperCommands(costPlus, [
    { type: 'create_draft', drawId: 'one' }, { type: 'set_manual_cost', lineId: 'ln-foundation', manualCostCents: 100_000 },
    { type: 'set_line_amount', drawId: 'one', lineId: 'ln-foundation', currentCents: 50_000 },
  ]);
  const book = await open(project(billed));
  assert.equal(layout(book).headings.includes('Owner paid'), false);
  assertCachedValuesHold(book);
  assertMatchesSheet(billed, book);
});

test('a void invoice and a second draft are named on their columns', () => {
  const source = paperCommands(syntheticDrawBook(0), [
    { type: 'create_draft', drawId: 'one' }, { type: 'set_line_amount', drawId: 'one', lineId: 'ln-walls', currentCents: 1000 },
    { type: 'issue_draw', drawId: 'one', issueDate: '2041-04-07' },
    { type: 'create_draft', drawId: 'two' }, { type: 'create_draft', drawId: 'three' },
  ], authorization);
  const result = customerDrawSheet(source, { one: { invoiceId: 'inv', invoiceNumber: 'INV-0001', status: 'void' } as never });
  assert.ok(result.ok);
  assert.deepEqual(result.sheet.columns.map(({ title, state, billed }) => `${title} ${state} ${billed}`),
    ['Draw 1 Void true', 'Draw 2 Draft false', 'Draft Draft after Draw 2 false']);
  assert.equal(JSON.stringify(result.sheet).includes('INV-0001'), false);
});

test('a workbook that would mislead is refused with a reason', () => {
  assert.deepEqual(customerDrawSheet(syntheticDrawBook(0)), { ok: false, reason: 'There are no Draws to put in a workbook yet.' });

  const separate = paperCommands(syntheticDrawBook(825), [{ type: 'create_draft', drawId: 'one' }]);
  delete separate.amountsIncludeTax;
  assert.deepEqual(customerDrawSheet(separate), { ok: false, reason: separateTaxReason });

  const twice = paperCommands(syntheticDrawBook(0), [
    { type: 'create_draft', drawId: 'one' }, { type: 'create_draft', drawId: 'two' },
    { type: 'set_line_amount', drawId: 'one', lineId: 'ln-grading', currentCents: 200_000 },
  ]);
  twice.draws[1]!.entries = structuredClone(twice.draws[0]!.entries);
  const result = customerDrawSheet(twice);
  assert.equal(result.ok, false);
  assert.match((result as { reason: string }).reason, /Draft Draws together bill more than Grading allows/);
});

function ok(answer: OperationAnswer) {
  if (!answer.ok) assert.fail(`${answer.operation} refused ${answer.error.code}: ${answer.error.message}`);
  return answer.result as Record<string, any>;
}

function carriedBook(t: TestContext): DrawBook {
  const directory = mkdtempSync(join(tmpdir(), 'projects-draws-workbook-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const run = (name: string, input: Record<string, unknown>) =>
    runOperation(store, name, input, { kind: 'agent', label: 'Synthetic workbook test' }, () => '2026-12-07T12:00:00.000Z', () => '2026-12-07', true);
  ok(run('billing.update_settings', { baseRevision: 1, requestId: 'settings-1', business: sampleBusiness }));
  const revision = ok(run('estimate.import', cedarEstimateImport())).revision as number;
  for (const file of Object.values(files)) {
    ok(run('draws.keep_history_original', {
      jobId: cedarJobId, sha256: file.document.sha256, byteLength: file.document.byteLength, documentBase64: file.bytes.toString('base64'),
    }));
  }
  const history = cedarHistory();
  const reviewedDigest = ok(run('draws.check_history', { jobId: cedarJobId, expectedEstimateRevision: revision, history })).historyDigest;
  ok(run('draws.import_history', { jobId: cedarJobId, requestId: 'import-1', expectedEstimateRevision: revision, reviewedDigest, history }));
  return structuredClone(drawsStoreFor(store).read(cedarJobId)!.book) as DrawBook;
}

test('carried submitted Draws keep their filed figures; a held book gets no balance and no balance formula', async (t) => {
  const carried = carriedBook(t);
  const live = await open(project(carried));
  assertCachedValuesHold(live);
  assertMatchesSheet(carried, live);
  assert.deepEqual(project(carried).columns.map((column) => column.state), ['Submitted', 'Submitted', 'Submitted', 'Draft']);

  const held = structuredClone(carried);
  held.transfer = { ...held.transfer!, billingHold: { reason: 'contract_and_funding_basis_pending', at: '2026-12-07T12:00:00.000Z' } };
  const book = await open(project(held));
  const { headings, row } = layout(book);
  assertCachedValuesHold(book);
  assert.match(String(book.cells.get('A3')!.value), /^Billing is held until a contract and funding basis is approved\./);
  const balance = ['Approved', 'Left to bill', 'Projected final', 'Over (under)'].map((start) => columnName(headings.findIndex((heading) => heading.startsWith(start))));
  const headerRow = Number(/ySplit="(\d+)"/.exec(book.xml)![1]);
  for (const [address, cell] of book.cells) {
    const [, column, at] = /^([A-Z]+)(\d+)$/.exec(address)!;
    if (balance.includes(column!) && Number(at) > headerRow) {
      assert.ok(!cell.formula && (cell.value === null || typeof cell.value === 'string'), `${address} has ${cell.value}`);
    }
  }
  const draws = sheetDraws(held);
  const amounts = drawColumnAmounts(held, draws);
  draws.forEach((draw, index) => {
    assert.equal(cents(book.cells.get(`${columnName(3 + index)}${row('Total, whole job')}`)!.value), amounts.get(draw.drawId)!.subtotalCents);
  });
});

test('many Draw columns spread across pages with the code and description repeated', async () => {
  let source = paperCommands(syntheticDrawBook(0), [{ type: 'create_draft', drawId: 'd1' }], authorization);
  for (let number = 1; number <= 11; number += 1) {
    source = paperCommands(source, [
      { type: 'set_line_amount', drawId: `d${number}`, lineId: 'ln-walls', currentCents: 1000 + number },
      { type: 'issue_draw', drawId: `d${number}`, issueDate: '2041-04-07' },
      { type: 'create_draft', drawId: `d${number + 1}` },
    ], authorization);
  }
  const book = await open(project(source));
  assert.match(book.xml, /fitToWidth="2" fitToHeight="0"/);
  assertCachedValuesHold(book);
  assertMatchesSheet(source, book);
});

test('a carried held history with closed lines and orders billed inside lines exports history only', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-draws-workbook-held-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const run = (name: string, input: Record<string, unknown>) =>
    runOperation(store, name, input, { kind: 'agent', label: 'Synthetic workbook test' }, () => '2026-12-07T12:00:00.000Z', () => '2026-12-07', true);
  const revision = ok(run('estimate.import', pineEstimateImport())).revision as number;
  const file = files.d2!;
  ok(run('draws.keep_history_original', { jobId: pineJobId, sha256: file.document.sha256, byteLength: file.document.byteLength, documentBase64: file.bytes.toString('base64') }));
  const history = pineHeldHistory();
  const reviewedDigest = ok(run('draws.check_history', { jobId: pineJobId, expectedEstimateRevision: revision, history })).historyDigest;
  ok(run('draws.import_history', { jobId: pineJobId, requestId: 'import-pine', expectedEstimateRevision: revision, reviewedDigest, history }));
  const held = drawsStoreFor(store).read(pineJobId)!.book;

  const sheet = project(held);
  assert.equal(sheet.held, true);
  assert.deepEqual(sheet.columns.map((column) => column.state), ['Submitted', 'Submitted', 'Submitted', 'Draft']);
  const book = await open(sheet);
  assertCachedValuesHold(book);
  const { row } = layout(book);
  const draws = sheetDraws(held);
  const amounts = drawColumnAmounts(held, draws);
  draws.forEach((draw, index) => {
    assert.equal(cents(book.cells.get(`${columnName(3 + index)}${row('Total, whole job')}`)!.value), amounts.get(draw.drawId)!.subtotalCents);
  });
  // The submitted rows add to what the source filed; the held draft is not billed to date.
  const { column } = layout(book);
  assert.equal(cents(book.cells.get(`${column('Billed to date')}${row('Total, whole job')}`)!.value), 839_000);
  assert.equal(JSON.stringify(sheet).includes('Synthetic verbal approver'), false);
  assert.equal(JSON.stringify(sheet).includes('Synthetic office recorder'), false);
});
const synthetic = { actor: { kind: 'person' as const, label: 'Synthetic' }, requestId: 'synthetic-request', at: '2026-12-08T12:00:00.000Z' };
const ownerPurchase = (sourceLineId: string | null, amountCents: number) => ({
  ...synthetic, customerDrawId: `purchase-${sourceLineId}`, sourceLineId, sourceLabel: 'Source', amountCents, description: 'Synthetic purchase', date: '2026-12-08',
});
const bill = (drawId: string, lineId: string, currentCents: number) => ({ type: 'set_line_amount' as const, drawId, lineId, currentCents });
const issue = (drawId: string) => ({ type: 'issue_draw' as const, drawId, issueDate: '2041-04-07' });

/** The Draws sheet's Left, Final and Difference for one line, with the given Draw selected. */
function screen(book: DrawBook, lineId: string, drawId = sheetDraws(book).at(-1)!.drawId) {
  const row = drawHelperRows(book, drawId).find((line) => line.lineId === lineId)!;
  const { finalCents, differenceCents } = lineFinish(row);
  return [lineLimitCell(row, book.pricing === 'cost_plus'), finalCents, differenceCents];
}

/** The workbook's Left (or Billable), Projected final and Over for one row. */
function written(book: Workbook, label: string, read = (address: string) => book.cells.get(address)!.value) {
  const { headings, at } = layout(book);
  const left = headings.some((heading) => heading.startsWith('Billable')) ? 'Billable' : 'Left to bill';
  const over = left === 'Billable' ? 'Difference' : 'Over (under)';
  return [left, 'Projected final', over].map((start) => cents(read(at(label, start))));
}

test('an owner-paid line on a newest issued Draw shows one balance on the Draws sheet and in the workbook', async () => {
  const source = paperCommands(syntheticDrawBook(0), [{ type: 'create_draft', drawId: 'one' }, bill('one', 'ln-walls', 600_000), issue('one')], authorization);
  source.customerDraws = [ownerPurchase('ln-walls', 50_000)];
  const left = 2_400_000 - 600_000 - 50_000;
  assert.equal(lineAvailability(source, source.lines[1]!).remainingCents, left);
  assert.deepEqual(screen(source, 'ln-walls'), [left, 2_400_000, 0]);
  const book = await open(project(source));
  assert.deepEqual(written(book, 'Wall framing'), screen(source, 'ln-walls'));
  assertCachedValuesHold(book);
  assertMatchesSheet(source, book);
  assert.equal(cents(book.cells.get(layout(book).at('Total, whole job', 'Left to bill'))!.value), drawJobSummary(source).leftCents);
  // The issued Draw's frozen amount and what it had billed are untouched.
  assert.deepEqual(drawHelperRows(source, 'one').filter((row) => row.lineId === 'ln-walls').map((row) => [row.priorBilledCents, row.actualDrawCents, row.toDateCents]), [[0, 600_000, 600_000]]);
});

test('an earlier Draw keeps its own cutoff, and the workbook covers every draft where the sheet shows one', async () => {
  const one = paperCommands(syntheticDrawBook(0), [{ type: 'create_draft', drawId: 'one' }, bill('one', 'ln-walls', 600_000), issue('one')], authorization);
  const later = paperCommands(one, [{ type: 'create_draft', drawId: 'two' }, bill('two', 'ln-walls', 100_000)]);
  later.customerDraws = [ownerPurchase('ln-walls', 50_000)];
  assert.equal(screen(later, 'ln-walls', 'one')[0], 1_800_000, 'Draw 1 is not rewritten by what followed it');
  assert.equal(screen(later, 'ln-walls', 'two')[0], 1_650_000);
  assertMatchesSheet(later, await open(project(later)));

  const twoDrafts = paperCommands(one, [
    { type: 'create_draft', drawId: 'two' }, { type: 'create_draft', drawId: 'three' }, bill('two', 'ln-walls', 100_000), bill('three', 'ln-walls', 200_000),
  ]);
  const book = await open(project(twoDrafts));
  assert.equal(screen(twoDrafts, 'ln-walls', 'three')[0], 1_600_000);
  assert.deepEqual(written(book, 'Wall framing'), [1_500_000, 2_400_000, 0]);
  assert.equal(lineAvailability(twoDrafts, twoDrafts.lines[1]!).remainingCents, 1_500_000);
});

/** A Draw issued with tax on top, before inclusive acceptance: that tax is credited against its lines. */
function taxOnTopBook(): DrawBook {
  const packet = structuredClone(issuedBeforeLineTax.face.packet) as unknown as NonNullable<DrawBook['draws'][number]['issue']>['snapshot'];
  const book = syntheticDrawBook(825);
  book.draws.push({
    drawId: packet.drawId, status: 'issued',
    entries: packet.groups.flatMap((group) => group.lines.map((line) => ({ lineId: line.lineId, currentCents: line.currentCents, percentCompleteBps: null }))),
    contingencyRows: packet.contingency.rows,
    issue: { snapshot: packet, drawNumber: 1, issuedAt: synthetic.at, chargeId: 'synthetic-charge', invoiceId: 'synthetic-invoice', actor: synthetic.actor, requestId: synthetic.requestId },
  });
  return book;
}

test('tax credited on a newest issued Draw comes off Left on both, and a figure that cannot be matched makes no workbook', async () => {
  const source = taxOnTopBook();
  const remaining = lineAvailability(source, source.lines[0]!).remainingCents!;
  assert.equal(remaining, 350_500);
  assert.equal(screen(source, 'ln-foundation')[0], remaining);
  const book = await open(project(source));
  assert.equal(written(book, 'Foundation')[0], remaining);
  assertMatchesSheet(source, book);

  // Re-accepted at the net amount: the credit puts the line over, which the sheet's Final does not count.
  source.lines[0]!.approvedCents = 600_000;
  assert.deepEqual(screen(source, 'ln-foundation'), [-49_500, 600_000, 0]);
  assert.deepEqual(customerDrawSheet(source), { ok: false, reason: mismatchReason });
});

test('a Cost-Plus job states no Billable for a fixed change order once it is billed, and keeps signed Cost-Plus balances', async () => {
  const base = syntheticDrawBook(0);
  base.pricing = 'cost_plus';
  base.lines = base.lines.map((line) => ({ ...line, pricing: 'cost_plus' as const }));
  const unbilled = paperCommands(base, [
    { type: 'add_change_order', changeOrder: { changeOrderId: 'order-gate', description: 'Side gate', amountCents: 45_000, taxable: true } },
    { type: 'approve_change_order', changeOrderId: 'order-gate', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-01' },
    { type: 'set_manual_cost', lineId: 'ln-foundation', manualCostCents: 100_000 },
    { type: 'create_draft', drawId: 'one' },
  ], authorization);
  const before = await open(project(unbilled));
  assertCachedValuesHold(before);
  assertMatchesSheet(unbilled, before);
  assert.equal(written(before, 'Side gate')[0], 45_000, 'nothing billed: the limit is also what is left');
  // Billing it in the file blanks the limit and the totals that would carry it.
  const draw = layout(before).at('Side gate', 'Draw 1');
  const edited = recalculate(before, { [draw]: 1 });
  for (const label of ['Side gate', 'Change orders total', 'Total, whole job']) assert.equal(written(before, label, edited)[0], null, label);

  const billed = paperCommands(unbilled, [
    bill('one', 'order-gate', 45_000), bill('one', 'ln-foundation', 120_000), issue('one'),
    { type: 'set_manual_cost', lineId: 'ln-foundation', manualCostCents: 50_000 },
  ], authorization);
  const book = await open(project(billed));
  assertCachedValuesHold(book);
  assert.deepEqual(written(book, 'Side gate'), [null, 45_000, 0]);
  assert.equal(written(book, 'Change orders total')[0], null);
  assert.equal(written(book, 'Total, whole job')[0], null);
  assert.deepEqual(written(book, 'Foundation'), [-60_000, 120_000, 60_000]);
  assert.deepEqual(written(book, 'Foundation'), screen(billed, 'ln-foundation'));
  assert.equal(typeof written(book, 'Lines total')[0], 'number');
  // The Draws sheet still shows its billing limit.
  assert.equal(screen(billed, 'order-gate')[0], 45_000);
  // Taking the billing back out of the file brings the limit back.
  const cleared = recalculate(book, { [layout(book).at('Side gate', 'Draw 1')]: 0 });
  assert.equal(written(book, 'Side gate', cleared)[0], 45_000);
});

test('a finished line carries no release note to the customer, and its release stays in the approved funding', async () => {
  const unfinished = paperCommands(syntheticDrawBook(0), [
    { type: 'create_draft', drawId: 'one' }, bill('one', 'ln-walls', 600_000), issue('one'), { type: 'create_draft', drawId: 'two' },
  ], authorization);
  const finished = applyDrawCommand(unfinished, { type: 'finish_line', drawId: 'two', lineId: 'ln-walls', confirmedCents: 1_800_000, confirmedRevision: 7 }, {
    actor: synthetic.actor, requestId: 'finish', now: synthetic.at, chargeId: 'finish-charge', baseRevision: 7, lineTransferOwner: true,
  });
  assert.equal(drawHelperRows(finished, 'two').find((row) => row.lineId === 'ln-walls')!.releasedCents, 1_800_000);
  const sheet = project(finished);
  const book = await open(sheet);
  assertCachedValuesHold(book);
  assertMatchesSheet(finished, book);
  const { at, row } = layout(book);
  assert.equal(book.cells.get(`B${row('Wall framing')}`)!.value, 'Wall framing');
  assert.doesNotMatch([...book.parts.values()].join('\n'), /Released|\(Bid |\$24,000\.00|\$18,000\.00/);
  assert.equal(cents(book.cells.get(at('Wall framing', 'Approved'))!.value), 600_000);
  assert.equal(cents(book.cells.get(at('Contingency amount', 'Approved'))!.value), 500_000 + 1_800_000);
  const was = await open(project(unfinished));
  for (const start of ['Approved', 'Draw 1', 'Draw 2', 'Billed to date']) {
    assert.equal(cents(book.cells.get(at('Total, whole job', start))!.value), cents(was.cells.get(layout(was).at('Total, whole job', start))!.value), start);
  }
});

test('an unfunded Contingency amount starts with no Left of its own, while the whole job still counts its charges and owner purchases', async () => {
  const funded = paperCommands(syntheticDrawBook(0), [
    { type: 'create_draft', drawId: 'one' }, bill('one', 'ln-walls', 600_000),
    { type: 'add_contingency_row', drawId: 'one', row: { rowId: 'reserve', description: 'Extra footing', amountCents: 20_000, taxable: true, attributedLineId: null, costCode: null } },
  ], authorization);
  funded.customerDraws = [ownerPurchase(null, 3_000)];
  // The commands refuse a charge on an unfunded pool, but a saved draft can carry one; it only blocks issuing.
  const source = structuredClone(funded);
  source.contingency.fundedCents = null;
  const book = await open(project(source));
  assertCachedValuesHold(book);
  assertMatchesSheet(source, book);
  const pool = 'Contingency amount';
  const whole = 'Total, whole job';
  const approved = layout(book).at(pool, 'Approved');
  assert.deepEqual(written(book, pool), [null, 20_000, 20_000]);
  assert.deepEqual(written(book, whole), [3_677_000, 4_320_000, 20_000]);

  // Entering an amount in the file, zero included, gives the pool the balance that amount would leave.
  const zero = recalculate(book, { [approved]: 0 });
  assert.deepEqual(written(book, pool, zero), [-23_000, 20_000, 20_000]);
  assert.deepEqual(written(book, whole, zero), [3_677_000, 4_320_000, 20_000]);
  const entered = recalculate(book, { [approved]: 5000 });
  const was = await open(project(funded));
  for (const label of [pool, whole]) assert.deepEqual(written(book, label, entered), written(was, label), label);
  assert.deepEqual(written(was, pool), [477_000, 500_000, 0]);

  // A pool funded at zero is a known amount, so its balance shows.
  source.contingency.fundedCents = 0;
  assert.deepEqual(written(await open(project(source)), pool), [-23_000, 20_000, 20_000]);
});
