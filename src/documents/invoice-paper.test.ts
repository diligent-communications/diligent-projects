import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDrawFace } from '../billing/engine.ts';
import { sampleBusiness } from '../../checks/paper-fixture.ts';
import { workedDrawPaper } from '../../checks/draw-paper-fixture.ts';
import { invoicePaper, type InvoicePaperFace } from './invoice-paper.ts';
import { framePaper, type PaperCommand } from './paper-frame.ts';

const face: InvoicePaperFace = {
  number: 'INV-0007', kind: 'standalone', issueDate: '2026-12-01', seller: sampleBusiness,
  billTo: { name: 'Sample Customer', billingAddress: '14 Training Lane' }, job: null, memo: '', replacesNumber: null,
  lines: [{ lineId: 'a', description: 'Install the mock panel', amountCents: 60_000 },
    { lineId: 'b', description: 'Measure the training room', amountCents: 40_000 }],
  subtotalCents: 100_000, taxRateBps: 825, taxCents: 8250, totalCents: 108_250,
};

const words = (page: PaperCommand[]) => page.filter((command) => command.kind === 'text');
const print = (page: PaperCommand[]) => words(page).map((command) => command.value).join('\n');

test('standalone paper shows its one frozen tax amount, amount-side marks, and draft states', () => {
  const [page] = framePaper(invoicePaper({ ...face, memo: 'Synthetic scope note', replacesNumber: 'INV-0003' })).pages;
  const text = print(page!);
  assert.match(text, /Invoice no\.\nINV-0007\nIssue date\nDecember 1, 2026/);
  assert.match(text, /Subtotal\n\$1,000\.00\nSales tax 8\.25% on \$1,000\.00\n\$82\.50\nThis invoice\n\$1,082\.50/);
  assert.match(text, /T = taxable line\. Line amounts are before tax\.\nNOTES\nSynthetic scope note\nReplaces INV-0003 \(void\)\nInvoice INV-0007 · Page 1 of 1/);
  assert.doesNotMatch(text, /PROJECT|Fingerprint|\b(?:due|paid|balance)\b/i);
  const marks = words(page!).filter((word) => word.value === 'T');
  const amounts = words(page!).filter((word) => ['$600.00', '$400.00'].includes(word.value));
  assert.deepEqual(marks.map((mark) => mark.y), amounts.map((amount) => amount.y));
  assert.ok(marks.every((mark) => mark.x > amounts[0]!.x));
  assert.ok(page!.every((command) => command.kind !== 'logo'));
  const exempt = print(framePaper(invoicePaper({ ...face, taxRateBps: 0, taxCents: 0, totalCents: 100_000 })).pages[0]!);
  assert.match(exempt, /Sales tax\n\$0\.00\nThis invoice\n\$1,000\.00/);
  assert.doesNotMatch(exempt, /\nT\n|T = taxable line|NOTES/);
  const draft = print(framePaper(invoicePaper({ ...face, number: null, issueDate: null, taxRateBps: null, taxCents: null, totalCents: null })).pages[0]!);
  assert.match(draft, /DRAFT INVOICE[\s\S]*Invoice no\.\nAssigned when issued\nIssue date\n\n[\s\S]*DRAFT - not issued\. This is not a request for payment\./);
  assert.match(draft, /Sales tax\nNot stated: tax rate missing\nThis invoice\nWithheld until the tax rate is entered/);
  assert.match(draft, /Draft invoice · Page 1 of 1/);
});

test('a Draw preview reads the seven frozen billed amounts and descriptions without its packet', () => {
  const { second } = workedDrawPaper({}, undefined, true);
  const paper = invoicePaper(buildDrawFace({ number: 'INV-0007', seller: sampleBusiness,
    billTo: { customerId: null, name: second.customerLabel, billingAddress: '' }, packet: second, replacesNumber: null }));
  const section = paper.sections?.[0];
  assert.equal(section?.kind, 'flow');
  const table = section.blocks.find((block) => block.kind === 'headed-rows');
  assert.ok(table);
  assert.deepEqual(table.rows.map(({ value, suffix }) => [value, suffix]), [
    ['$0.50', 'T'], ['$18.51', 'T'], ['$6.66', undefined], ['$11.17', 'T'], ['$12.03', 'T'], ['$18.34', 'T'], ['$14.68', 'T'],
  ]);
  assert.deepEqual(table.rows.map((row) => row.text), [
    '1111 - Joinery 1 — Face panel', '1112 - Joinery 2 — Entry frame', '1113 - Joinery 3 — Door fitting',
    '1115 - Joinery 5 — Joinery 5', '2101 - Finishing — Finish supplies', 'Add window stops', 'Extra threshold',
  ]);
  const pages = framePaper(paper).pages;
  assert.equal(pages.length, 1);
  assert.match(print(pages[0]!), /PROJECT\njob-synthetic-1\nTraining Workshop\nDraw: Draw 2/);
  assert.match(print(pages[0]!), /Subtotal\n\$81\.89\nSales tax 8\.25% on \$71\.98\n\$5\.93\nThis invoice\n\$87\.82/);
});

test('multiline seller, customer and job details fit above the footer and carry the first table band with its row', () => {
  const address = (label: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${label} ${String(index + 1).padStart(2, '0')}`);
  const seller = address('Seller', 52);
  const customer = address('Unit', 52);
  const job = address('Site', 24);
  assert.ok(customer.join('\n').length < 500);
  const paper = invoicePaper({ ...face,
    seller: { ...face.seller, address: seller.join('\n') },
    billTo: { name: 'Training Buyer', billingAddress: customer.join('\n') },
    job: { jobId: 'job-training', siteLabel: job.join('\n') },
  });
  const { pages, height } = framePaper(paper);
  const printed = pages.flatMap(words);
  assert.ok(pages.length > 1);
  for (const value of [...seller, ...customer, ...job]) {
    const matching = printed.filter((word) => word.value === value);
    assert.equal(matching.length, 1, value);
    assert.ok(matching[0]!.y + 4 < height - 26, value);
  }
  const table = pages.find((page) => print(page).includes('\nDescription\nAmount\n'));
  assert.ok(table);
  assert.match(print(table), /Description\nAmount\nInstall the mock panel/);
  assert.ok(table.every((command) => command.y <= height - 26));
  assert.equal(printed.filter(({ value }) => value === 'This invoice').length, 1);
});

test('invoice page breaks keep one complete totals block and never repeat a split row amount', () => {
  const lines = Array.from({ length: 45 }, (_, i) => ({ lineId: `line-${i}`, description: `Training line ${i + 1}`, amountCents: 100 }));
  const pages = framePaper(invoicePaper({ ...face, lines }, true)).pages;
  assert.equal(pages.length, 3);
  for (const [i, page] of pages.entries()) {
    const text = print(page);
    assert.match(text, new RegExp(`Invoice INV-0007 · Page ${i + 1} of 3`));
    assert.match(text, /\nDescription\nAmount\n/);
    assert.match(text, i ? /INVOICE INV-0007 \(continued\)/ : /\nINVOICE\n/);
    assert.equal(words(page)[0]?.value, 'VOID');
    assert.equal(text.includes('This invoice'), i === 2);
  }
  const description = Array.from({ length: 12 }, (_, i) => `Scope continuation ${i + 1}`).join('\n');
  const split = framePaper(invoicePaper({ ...face, kind: 'draw', lines: [
    ...lines.slice(0, 17), { lineId: 'long', description, amountCents: 24_682, taxable: true },
  ] })).pages;
  assert.ok(print(split[0]!).includes('Scope continuation 1'));
  assert.ok(print(split[1]!).includes('Scope continuation 12'));
  assert.equal(split.flatMap(words).filter((word) => word.value === '$246.82').length, 1);
  assert.equal(split.flatMap(words).filter((word) => word.value === 'T').length, 1);
});

test('mixed-script invoice runs retain the source characters and fit the existing description column', () => {
  const fragment = 'Café李門 Œuvre — €50. ';
  const description = fragment.repeat(15).trim();
  const lines = Array.from({ length: 8 }, (_, index) => ({
    lineId: `mixed-${index}`, description, amountCents: 100,
  }));
  const paper = invoicePaper({ ...face, lines, billTo: { name: 'Training 李門', billingAddress: '' } });
  const { pages, height } = framePaper(paper);
  const commands = pages.flatMap(words);
  const rows = commands.filter((command) => command.x === 54 && command.value !== 'Description');
  assert.ok(pages.length > 1);
  assert.ok(rows.map(({ value }) => value).join(' ') === Array(lines.length).fill(description).join(' '));
  for (const { runs, x, y, size } of rows.filter((command) => command.runs)) {
    assert.ok(y < height - 47);
    let next = x;
    for (const run of runs!) {
      assert.ok(Math.abs(run.x - next) < 0.000001);
      if (run.han) assert.ok(Math.abs(run.width - [...run.value].length * size) < 0.000001);
      next += run.width;
    }
    assert.ok(next <= x + 390 + 0.000001);
  }
  assert.equal(commands.filter(({ value }) => value === '$1.00').length, lines.length);
  assert.equal(commands.filter(({ value }) => value === 'This invoice').length, 1);
});
