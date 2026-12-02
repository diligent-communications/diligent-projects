import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { InvoiceWaiver } from '../billing/waiver.ts';
import { authorization, overflowDrawPaper, paperCommands, reprintWorked, workedDrawPaper } from '../../checks/draw-paper-fixture.ts';
import { make, sampleBusiness } from '../../checks/paper-fixture.ts';
import { buildDraftPacketPreview, reprintPacket, verifyPacket } from '../draws/packet.ts';
import { syntheticDrawBook } from '../draws/fixtures.ts';
import { drawHelperRow } from '../draws/engine.ts';
import { lineFinish, lineLimitCell } from '../draws/sheet-figures.ts';
import { drawPaper } from './draw-paper.ts';
import { framePaper, type PaperCommand } from './paper-frame.ts';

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

test('the issued waiver fills nonfinal lines and keeps the natural final lines and bold fact', () => {
  const { final } = workedDrawPaper();
  const packet = reprintWorked(paperCommands(final, [{ type: 'issue_draw', drawId: 'third' }]), 'third');
  const waiver: InvoiceWaiver = {
    kind: 'conditional_final', title: 'Training final release', body: 'Training body',
    throughDate: packet.issueDate, amountCents: packet.totals.customerChargeCents, claimant: sampleBusiness.name,
    customer: 'Training Owner', jobSite: 'Training Lane', signerName: sampleBusiness.signerName, signerTitle: 'Owner',
    paper: { copy: [
      { text: 'sample copy '.repeat(6), face: 'plain' },
      { text: 'Draw Three', face: 'bold' },
      { text: `${' sample copy'.repeat(7)}\n${'sample copy '.repeat(12).trimEnd()}`, face: 'plain' },
    ] },
  };
  const paper = drawPaper(packet, sampleBusiness, undefined, waiver);
  const section = paper.sections?.at(-1);
  assert.ok(section?.kind === 'page');
  const block = section.blocks[0];
  assert.ok(block?.kind === 'waiver');
  const natural = framePaper({ ...paper, sections: [{ ...section, blocks: [{ ...block, justify: undefined }] }] });
  const framed = framePaper(paper);
  const copyLines = (page: PaperCommand[]) => {
    const title = page.findIndex((command) => command.kind === 'text' && command.value === block.title);
    assert.ok(title >= 0);
    const recap = page.findIndex((command, index) => index > title && command.kind === 'rule');
    assert.ok(recap > title);
    const body = words(page.slice(title + 1, recap));
    const baselines = new Set(body.map(({ y }) => y));
    return [...baselines].map((y) => body.filter((command) => command.y === y));
  };
  const naturalLines = copyLines(natural.pages[0]!);
  const lines = copyLines(framed.pages.at(-1)!);
  const copies = (count: number) => 'sample copy '.repeat(count).trimEnd();
  assert.deepEqual(naturalLines.map((line) => line.map(({ value, x, y, face, size }) =>
    [value, Number(x.toFixed(3)), y, face, size])), [
    [
      [copies(6), 28, 151, 'plain', 9.5],
      ['Draw Three', 363.787, 151, 'bold', 9.5],
      [copies(3), 418.165, 151, 'plain', 9.5],
    ],
    [[copies(4), 28, 165, 'plain', 9.5]],
    [[`${copies(9)} sample`, 28, 185, 'plain', 9.5]],
    [['copy sample copy sample copy', 28, 199, 'plain', 9.5]],
  ], 'omitting justification preserves the original runs and positions');
  assert.equal(lines.length, 4);
  assert.deepEqual(lines[1], naturalLines[1], 'the first paragraph ends with natural spacing');
  assert.deepEqual(lines[3], naturalLines[3], 'the second paragraph ends with natural spacing');

  // Standard Helvetica advances in ems for the fixture words, with no kerning.
  const advances = new Map([['sample', 3.223], ['copy', 2.112], ['Draw', 2.445], ['Three', 2.723]]);
  const rightEdge = ({ value, x, size }: ReturnType<typeof words>[number]) => {
    const tokens = value.split(' ');
    const width = tokens.reduce((total, token) => total + advances.get(token)!, (tokens.length - 1) * 0.278);
    return x + width * size;
  };
  for (const index of [0, 2]) {
    const line = lines[index]!;
    const original = naturalLines[index]!;
    assert.equal(line[0]!.x, 28);
    assert.equal(line[0]!.y, original[0]!.y);
    assert.ok(Math.abs(rightEdge(line.at(-1)!) - (framed.width - 28)) < 0.01,
      `paragraph ${index / 2 + 1} nonfinal line reaches the right margin`);
    assert.deepEqual(line.map(({ value, face }) => [value, face]),
      original.flatMap(({ value, face }) => value.split(' ').map((word) => [word, face])));
    for (const [wordIndex, word] of line.slice(0, -1).entries()) {
      assert.ok(rightEdge(word) < line[wordIndex + 1]!.x, `a gap follows word ${wordIndex + 1}`);
    }
  }
});

test('a nearly full-width waiver token wraps without stretching a two-word line', () => {
  const { final } = workedDrawPaper();
  const packet = reprintWorked(paperCommands(final, [{ type: 'issue_draw', drawId: 'third' }]), 'third');
  const token = 'W'.repeat(61);
  const waiver: InvoiceWaiver = {
    kind: 'conditional_final', title: 'Training final release', body: '',
    throughDate: packet.issueDate, amountCents: packet.totals.customerChargeCents, claimant: sampleBusiness.name,
    customer: 'Training Owner', jobSite: 'Training Lane', signerName: sampleBusiness.signerName, signerTitle: 'Owner',
    paper: { copy: [{ text: `Training wording ${token}`, face: 'plain' }] },
  };
  const page = words(framePaper(drawPaper(packet, sampleBusiness, undefined, waiver)).pages.at(-1)!);
  const prefix = page.find(({ value }) => value === 'Training wording');
  const wrapped = page.find(({ value }) => value === token);
  assert.ok(prefix && wrapped, 'the short line keeps its natural run and the token stays whole');
  assert.equal(prefix.x, wrapped.x);
  assert.ok(wrapped.y > prefix.y);
});
