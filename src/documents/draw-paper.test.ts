import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { jsPDF } from 'jspdf';
import type { InvoiceWaiver } from '../billing/waiver.ts';
import { authorization, overflowDrawPaper, paperCommands, reprintWorked, workedDrawPaper } from '../../checks/draw-paper-fixture.ts';
import { make, sampleBusiness } from '../../checks/paper-fixture.ts';
import { buildDraftPacketPreview, reprintPacket, verifyPacket } from '../draws/packet.ts';
import { syntheticDrawBook } from '../draws/fixtures.ts';
import { drawHelperRow } from '../draws/engine.ts';
import { lineFinish, lineLimitCell } from '../draws/sheet-figures.ts';
import {
  drawPaper, drawPaperIdentity, drawPaperTextMode, drawPaperUnsupportedTextMessage, frameDrawPaper, renderDrawPaper,
} from './draw-paper.ts';
import { framePaper, paperFallbackFaces, type PaperCommand } from './paper-frame.ts';
import { paperFallbackFonts, UnsupportedPaperText, type PaperFallbackFont } from './paper-text.ts';
import { renderPaper } from './render-paper.ts';

const words = (page: PaperCommand[]) => page.filter((command) => command.kind === 'text');
const text = (page: PaperCommand[]) => words(page).map(({ value }) => value).join('\n');
const details = (packet: ReturnType<typeof workedDrawPaper>['first']) => packet.paper!.sections.flatMap(({ rows }) => rows);

test('the three worked Draws freeze whole-job cents, cost-entry pricing, tax-inclusive order and pool lines', () => {
  const { first, draft, second, third, final } = workedDrawPaper();
  assert.deepEqual(first.paper!.cover, {
    approvedCents: 27800, previousCents: 0, currentCents: 3061, balanceCents: 24739, billedCents: 3061, billedTenths: 110, rowCount: 3,
  });
  assert.deepEqual(draft.paper!.cover, {
    approvedCents: 24296, previousCents: 3061, currentCents: 8782, balanceCents: 12453, billedCents: 11843, billedTenths: 487, rowCount: 7,
  });
  const rows = details(second);
  const check = (name: string, expected: readonly number[]) => assert.deepEqual(rows.find((row) => row.name === name)?.values, expected, name);
  check('Face panel', [217, 109, 54, 54, 217, 0]);
  check('Finish supplies', [1302, 0, 1302, 0, 1302, 0]);
  check('Add window stops', [4531, 0, 1985, 2546, 4531, 0]);
  check('Fit vent grille', [1839, 0, 0, 1839, 1839, 0]);
  check('Extra threshold', [1589, 0, 1589, 0, 1589, 0]);
  check('Unallocated Contingency', [1188, 0, 0, 1188, 1188, 0]);
  assert.equal(rows.find((row) => row.name === 'Add window stops')?.orderLabel, 'Change Order 1');
  assert.equal(rows.find((row) => row.name === 'Fit vent grille')?.orderLabel, undefined);
  assert.deepEqual(second.paper!.totals, [24296, 3061, 8782, 12453, 24296, 0]);
  assert.deepEqual(third.paper!.cover, {
    approvedCents: 27801, previousCents: 11843, currentCents: 15958, balanceCents: 0, billedCents: 27801, billedTenths: 1000, rowCount: 9,
  });
  assert.deepEqual(third.paper!.totals, [27801, 11843, 15958, 0, 27801, 0]);
  assert.deepEqual(third.paper!.sections.flatMap(({ rows }) => rows).find((row) => row.name === 'Finish supplies')?.values, [4807, 1302, 3505, 0, 4807, 0]);
  assert.deepEqual(third.contingency.priorRows, [{ description: 'Extra threshold', amountCents: 1589, costCode: '1113', drawNumber: 2 }]);
  assert.deepEqual(third.paper!.sections.at(-1)?.rows.at(-1)?.values, [0, 0, 0, 0, 0, 0]);
  const withoutCost = structuredClone(final);
  withoutCost.lines = withoutCost.lines.filter((row) => row.lineId !== 'cost-entry');
  withoutCost.draws.forEach((draw) => { draw.entries = draw.entries.filter((row) => row.lineId !== 'cost-entry'); });
  assert.equal(buildDraftPacketPreview(withoutCost, 'third').paper!.cover.approvedCents, 22994);
  for (const packet of [first, second]) {
    assert.ok(verifyPacket(packet));
    assert.deepEqual(packet.paper?.authorization, authorization);
    assert.equal(verifyPacket({ ...packet, paper: { ...packet.paper!, authorization: undefined } }), false);
  }
  const issuedThird = reprintPacket(paperCommands(final, [{ type: 'issue_draw', drawId: 'third' }]), 'third');
  assert.ok(verifyPacket(issuedThird));
  assert.equal(verifyPacket({ ...issuedThird, contingency: { ...issuedThird.contingency, priorRows: [] } }), false);
});

test('draft and issued renderings use the same facts, note styling and separate cover and Schedule of Values', () => {
  const { draft, second, third } = workedDrawPaper();
  const draftPaper = drawPaper(draft, sampleBusiness);
  const [draftCover, draftSchedule] = framePaper(draftPaper).pages.map(text);
  assert.match(draftCover!, /DRAFT Draw 2\nDRAFT NOT FOR SIGNATURE/);
  assert.match(draftCover!, /Not issued\nThis Draw\n\$87\.82\n7 billed line items/);
  assert.match(draftCover!, /48\.7% billed through DRAFT Draw 2  •  \$118\.43 total billed/);
  assert.doesNotMatch(draftCover!, /SAMPLE|Authorization|Customer signs by hand/);
  assert.match(draftCover!, /Change Order 1 is attached to this packet\./);
  assert.match(draftSchedule!, /DRAFT Draw 2.*Not issued\nPage 1 of 1/);
  assert.match(draftSchedule!, /1100 - Site work/);
  assert.match(draftSchedule!, /1111 - Joinery 1  Face panel/);
  assert.equal(draftSchedule!.match(/Cabinet set/g)?.length, 1);
  assert.match(draftSchedule!, /SCOPE OF WORK\nCONTRACT\nPREVIOUS\nTHIS DRAW\nREMAINING\nPROJECTED\nVARIANCE/);
  assert.doesNotMatch(draftCover! + draftSchedule!, /\b(tax|due|paid|fingerprint|waiver)\b|Contract allowances|Cabinet component|synthetic unbilled note/i);
  for (const page of framePaper(draftPaper).pages.slice(0, 2)) {
    assert.equal(words(page).find(({ value }) => value === 'Finish checked during the mock inspection.')?.face, 'italic');
  }
  assert.match(Buffer.from(make(draftPaper)).toString('latin1'), /\/BaseFont \/Helvetica-Oblique/);
  const issued = drawPaper(second, sampleBusiness);
  const progress = framePaper(issued).pages[0]!;
  assert.match(text(progress), /Submitted April 7, 2041/);
  assert.match(text(progress), /Authorization\nSynthetic review sentence one\.\nSynthetic review sentence two\./);
  assert.match(text(progress), /Customer signs by hand/);
  assert.deepEqual(words(progress).filter(({ face }) => face === 'script').map(({ value }) => value), ['Avery Example']);
  const futureDraft = framePaper(drawPaper(third, sampleBusiness)).pages.map(text);
  assert.match(futureDraft[0]!, /DRAFT Final Draw 3.+\n|DRAFT Final Draw 3\n/);
  assert.match(futureDraft[0]!, /\+1 additional billed line shown in the Schedule of Values/);
  assert.match(futureDraft[1]!, /Unallocated Contingency(?:\n\$0\.00){6}/);
  assert.match(futureDraft[1]!, /SCOPE OF WORK\nCONTRACT\nPREVIOUS\nTHIS DRAW\nREMAINING\nPROJECTED\nVARIANCE/);
  const unsigned = { ...sampleBusiness, signerName: '' };
  const noWording = { ...second, paper: { ...second.paper!, authorization: undefined } };
  const blank = framePaper(drawPaper(noWording, unsigned)).pages[0]!;
  assert.match(text(blank), /Authorization\nCustomer signature \/ printed name\nDate\nContractor signature \/ printed name\nDate/);
  assert.doesNotMatch(text(blank), /Synthetic review sentence/);
  assert.ok(words(blank).every(({ face }) => face !== 'script'));
});

test('the cover lists eight of 38 and Schedule pages repeat the table and carried band with totals once', () => {
  const packet = reprintWorked(overflowDrawPaper(), 'overflow');
  const paper = drawPaper({ ...packet, paper: { ...packet.paper!, overview: 'A synthetic overview for this expansion.' } }, sampleBusiness);
  const [cover, pageOne, pageTwo] = framePaper(paper).pages.map(text);
  assert.equal(framePaper(paper).pages.length, 3);
  assert.match(cover!, /38 billed line items/);
  assert.match(cover!, /Training task 08/);
  assert.doesNotMatch(cover!, /Training task 09/);
  assert.match(cover!, /\+30 additional billed lines shown in the Schedule of Values/);
  assert.match(pageOne!, /Page 1 of 2\nProject overview\nA synthetic overview/);
  assert.match(pageOne!, /Training task 33/);
  assert.doesNotMatch(pageOne!, /continued|Contract totals|Training task 34/);
  assert.match(pageTwo!, /Page 2 of 2\nSCOPE OF WORK/);
  assert.match(pageTwo!, /Site work \(continued\)\n.*Training task 34/);
  assert.match(pageTwo!, /Training task 38/);
  assert.match(pageTwo!, /Contract totals/);
  assert.doesNotMatch(pageTwo!, /Project overview/);
  assert.equal(Buffer.from(make(paper)).toString('latin1').match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, 3);
});

test('money fits at 7.5 points, scope wraps, and each new band stays with its first row', () => {
  const base = drawPaper(workedDrawPaper().draft, sampleBusiness);
  const section = base.sections![1]!;
  assert.equal(section.kind, 'table-pages');
  assert.deepEqual(section.columns.map(({ width }) => width), [226, 55, 55, 55, 55, 55, 55]);
  const numbers = Array(6).fill(999_999_999) as number[];
  const { pages } = framePaper({
    ...base,
    sections: [{ ...section, groups: [
      { band: 'Training group', rows: Array.from({ length: 35 }, (_, index) => ({ cells: [`Lesson ${index}`, ...numbers] })) },
      { band: 'Next group', rows: [{ cells: ['Unusually long scope '.repeat(8) + 'tail', ...numbers] }] },
    ] }],
  });
  const values = words(pages[0]!).filter(({ value }) => value === '$9,999,999.99');
  assert.equal(values.length, 35 * 6);
  assert.ok(values.every(({ size, right }) => size === 7.5 && right));
  assert.doesNotMatch(text(pages[0]!), /Next group/);
  assert.match(text(pages[1]!), /Next group\nUnusually long scope[^\n]*\n.*(?:\n.*)*tail/);
});

test('zero contract and unloaded or sample wording are visible without adding a draft signature', () => {
  const book = syntheticDrawBook();
  book.lines = [];
  book.contingency.fundedCents = null;
  const draft = paperCommands(book, [{ type: 'create_draft', drawId: 'empty' }]);
  const blank = buildDraftPacketPreview(draft, 'empty');
  assert.equal(blank.paper!.cover.billedTenths, 0);
  assert.equal(blank.paper!.cover.rowCount, 0);
  const sample = drawPaper(buildDraftPacketPreview(draft, 'empty', { ...authorization, sample: true }), sampleBusiness);
  const pages = framePaper(sample).pages.map(text);
  assert.match(pages[0]!, /^SAMPLE\n/);
  assert.match(pages[0]!, /0\.0% billed through DRAFT Draw 1.*\$0\.00 total billed/);
  assert.match(pages[0]!, /No line-item charges entered/);
  assert.doesNotMatch(pages.join('\n'), /Authorization|waiver|Synthetic review sentence/);
});

test('only a job with current or earlier Contingency funding prints the band', () => {
  const book = syntheticDrawBook();
  book.contingency.fundedCents = null;
  const draft = paperCommands(book, [{ type: 'create_draft', drawId: 'draft' }]);
  const funded = paperCommands(draft, [{ type: 'fund_contingency', fundedCents: 1_200 }]);
  const cleared = paperCommands(funded, [{ type: 'fund_contingency', fundedCents: null }]);
  const packets = [draft, funded, cleared].map((book) => buildDraftPacketPreview(book, 'draft'));
  const amounts = packets.map((packet) => packet.paper!.sections.find(({ band }) => band === 'Contingency')?.rows[0]?.values);
  assert.deepEqual(amounts, [undefined, [1200, 0, 0, 1200, 1200, 0], [0, 0, 0, 0, 0, 0]]);
  const schedules = packets.map((packet) => text(framePaper(drawPaper(packet, sampleBusiness)).pages[1]!));
  assert.doesNotMatch(schedules[0]!, /Contingency/);
  for (const schedule of schedules.slice(1)) assert.match(schedule!, /\nContingency\nUnallocated Contingency\n/);
  assert.deepEqual(packets[2]!.paper!.totals, packets[0]!.paper!.totals);
});

test('a draft from before tax-inclusive estimate acceptance cannot render a PDF', () => {
  const { progress } = workedDrawPaper();
  const legacyDraft = buildDraftPacketPreview({ ...progress, amountsIncludeTax: undefined }, 'second');
  assert.equal(legacyDraft.paper, undefined);
  assert.throws(() => drawPaper(legacyDraft, sampleBusiness), { code: 'estimate_tax_inclusive_required' });
});

test('a corrected billed Cost-Plus row keeps the reviewer’s negative Remaining in the issued PDF basis', () => {
  const { progress } = workedDrawPaper();
  const corrected = paperCommands(progress, [
    { type: 'issue_draw', drawId: 'second' },
    { type: 'set_manual_cost', lineId: 'cost-entry', manualCostCents: 500 },
    { type: 'create_draft', drawId: 'third' },
    { type: 'set_line_amount', drawId: 'third', lineId: 'scope-1', currentCents: 1 },
    { type: 'issue_draw', drawId: 'third' },
  ]);
  const packet = reprintWorked(corrected, 'third');
  assert.deepEqual(details(packet).find((row) => row.name === 'Finish supplies')?.values, [650, 1302, 0, -652, 1302, 652]);
  assert.equal(packet.paper.totals[3], packet.paper.cover.balanceCents);
  assert.equal(details(reprintWorked(corrected, 'second')).find((row) => row.name === 'Finish supplies')?.values[0], 1302);
  const row = drawHelperRow(corrected, 'third', 'cost-entry');
  assert.equal(row.approvedCents, 650);
  assert.equal(lineLimitCell(row, true), -652);
  assert.deepEqual(lineFinish(row), { finalCents: 1302, differenceCents: 652 });
});

test('Cost-Plus sheet figures follow the Schedule before, during and after recording costs', () => {
  const { progress, final } = workedDrawPaper();
  const before = structuredClone(progress);
  const line = before.lines.find((row) => row.lineId === 'cost-entry')!;
  line.manualCostCents = null;
  delete line.manualCostEntries;
  before.draws[1]!.entries = before.draws[1]!.entries.filter(({ lineId }) => lineId !== 'cost-entry');
  for (const [book, draw, approved, left] of [
    [before, 'second', 4806, 4806], [progress, 'second', 1302, 0], [final, 'third', 4807, 0],
  ] as const) {
    const row = drawHelperRow(book, draw, 'cost-entry');
    assert.equal(row.approvedCents, approved);
    assert.equal(lineLimitCell(row, false), left);
    assert.equal(lineLimitCell(row, true), left);
    assert.deepEqual(lineFinish(row), { finalCents: approved, differenceCents: 0 });
  }
});
test('a final waiver is the last page with its frozen recap and loaded slots, and zero and draft packets omit it', () => {
  const { final, draft } = workedDrawPaper();
  const packet = reprintWorked(paperCommands(final, [{ type: 'issue_draw', drawId: 'third' }]), 'third');
  const waiver: InvoiceWaiver = { kind: 'conditional_final', title: 'Training final release', body: 'Training body',
    throughDate: packet.issueDate, amountCents: packet.totals.customerChargeCents, claimant: sampleBusiness.name,
    customer: 'Training Owner', jobSite: 'Training Lane', signerName: sampleBusiness.signerName, signerTitle: 'Owner',
    paper: { citation: 'Training citation', copy: [{ text: 'Training body', face: 'plain' }], note: 'Training note' } };
  const pages = framePaper(drawPaper(packet, sampleBusiness, undefined, waiver)).pages;
  const printed = (page: (typeof pages)[number]) => page.flatMap((command) => command.kind === 'text' ? [command.value] : []).join('\n');
  assert.equal(pages.length, 5);
  assert.match(printed(pages[3]!), /Change Order 2/);
  const last = printed(pages[4]!);
  assert.match(last, /LIEN WAIVER & RELEASE\nIncluded with Final Draw 3\nTRAINING FINAL RELEASE\nTraining citation/);
  assert.match(last, /DISPUTED WORK\n\$0\.00[\s\S]*AMOUNT\n\$159\.58[\s\S]*Training note[\s\S]*Conditional final release/);
  assert.doesNotMatch(last, /THROUGH\n/);
  for (const paper of [drawPaper(draft, sampleBusiness, undefined, waiver),
    drawPaper(packet, sampleBusiness, undefined, { ...waiver, amountCents: 0 })]) {
    assert.doesNotMatch(framePaper(paper).pages.map(printed).join('\n'), /LIEN WAIVER & RELEASE/);
  }
});

test('working Draw packet embeds approved Latin Extended and Han fallback fonts, keeps plain WinAnsi byte-identical, and refuses unsupported Unicode loudly', () => {
  const scriptFont = new Uint8Array(readFileSync(new URL('./fonts/AlexBrush-Regular.ttf', import.meta.url)));
  const readFallbackFont = (id: PaperFallbackFont) =>
    new Uint8Array(readFileSync(new URL(`./fonts/${paperFallbackFonts[id].file}`, import.meta.url)));

  // 1. Plain WinAnsi working Draw packet loads zero fallback fonts and stays byte-for-byte identical.
  const { draft } = workedDrawPaper();
  const plainPaper = drawPaper(draft, sampleBusiness);
  const mode = drawPaperTextMode(plainPaper);
  assert.equal(mode, 'latin-han-core-v1');
  const plainIdentity = drawPaperIdentity(plainPaper);
  const baselineBytes = renderPaper(jsPDF, plainPaper, plainIdentity, scriptFont);
  const optedInPlainBytes = renderDrawPaper(jsPDF, plainPaper, plainIdentity, scriptFont, {
    textMode: mode,
    readFallbackFont: () => { assert.fail('Plain WinAnsi Draw packet must not load fallback fonts'); },
  });
  assert.deepEqual(optedInPlainBytes, baselineBytes);

  // 2. Working Draw packet with invented Han and Latin Extended text in job label, category, scope, note, and overview.
  const unicodeDraft = structuredClone(draft);
  unicodeDraft.jobLabel = '松木屋頂 — Łukasz Dvořák Řezivo';
  unicodeDraft.paper!.overview = '松木與木材工程摘要：Łukasz Řezivo 檢查完成。';
  unicodeDraft.paper!.sections[0]!.band = '1100 - 松木框架 Řezivo';
  const billedRow = unicodeDraft.paper!.sections[0]!.rows.find(({ values }) => values[2] !== 0)!;
  billedRow.name = '松木梁 — Łukasz';
  billedRow.scope = '1111 - 松木木材 Řezivo Dvořák';
  billedRow.note = '備註：木材與 Łukasz Řezivo 已確認';
  billedRow.coverDetail = { text: '備註：木材與 Łukasz Řezivo 已確認', face: 'italic' };

  const unicodePaper = drawPaper(unicodeDraft, sampleBusiness);
  const framed = frameDrawPaper(unicodePaper, mode);
  assert.deepEqual(paperFallbackFaces(framed.pages).sort(), ['han-bold', 'han-regular', 'latin-bold', 'latin-regular']);
  const requested: PaperFallbackFont[] = [];
  const bytes = renderDrawPaper(jsPDF, unicodePaper, drawPaperIdentity(unicodePaper), scriptFont, {
    textMode: mode,
    readFallbackFont: (id) => { requested.push(id); return readFallbackFont(id); },
  });
  assert.deepEqual(requested.sort(), ['han-bold', 'han-regular', 'latin-bold', 'latin-regular']);
  const pdf = Buffer.from(bytes).toString('latin1');
  for (const fontName of [
    'ProjectsLatin-Regular',
    'ProjectsLatin-Bold',
    'ProjectsHanCore-Regular',
    'ProjectsHanCore-Bold',
    'Helvetica',
    'Helvetica-Bold',
    'Helvetica-Oblique',
  ]) {
    assert.ok(pdf.includes(`/BaseFont /${fontName}`), `missing /BaseFont /${fontName}`);
  }
  const codes = new Set(Array.from(pdf.matchAll(/^<[\da-f]{4}>\s*<([\da-f]{4})>$/gim), (match) => Number.parseInt(match[1]!, 16)));
  for (const ch of '松木材屋頂與工程摘要檢完架梁備註已確認ŁřŘ') {
    assert.ok(codes.has(ch.codePointAt(0)!), `ToUnicode missing ${ch} (U+${ch.codePointAt(0)!.toString(16).toUpperCase()})`);
  }

  // 3. Unsupported Unicode scalars and whitespace fail explicitly before loading any fallback font.
  for (const badChar of ['😀', 'Ж', 'あ', '𠮷', '\u00A0', '\u00AD', '\r']) {
    const badDraft = structuredClone(draft);
    const row = badDraft.paper!.sections[0]!.rows.find(({ values }) => values[2] !== 0)!;
    row.note = `Bad note ${badChar}`;
    const badPaper = drawPaper(badDraft, sampleBusiness);
    let thrown: unknown;
    try {
      renderDrawPaper(jsPDF, badPaper, drawPaperIdentity(badPaper), scriptFont, {
        textMode: mode,
        readFallbackFont: () => { assert.fail('Fallback font loaded before Draw text validation'); },
      });
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof UnsupportedPaperText, `expected UnsupportedPaperText for U+${badChar.codePointAt(0)!.toString(16)}`);
    assert.equal(thrown.codePoint, badChar.codePointAt(0));
    const message = drawPaperUnsupportedTextMessage(thrown);
    assert.match(message, new RegExp(`U\\+${badChar.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`));
    assert.match(message, /source text is still saved/i);
  }
});
