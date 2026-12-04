import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { jsPDF } from 'jspdf';
import { sampleBusiness } from '../../checks/paper-fixture.ts';
import type { Business } from '../billing/model.ts';
import { invoicePaper, invoicePaperIdentity, invoiceTextMode, type InvoicePaperFace } from './invoice-paper.ts';
import { framePaper, paperFallbackFaces, type PaperCommand } from './paper-frame.ts';
import { measurePaperText, paperFallbackFonts, UnsupportedPaperText, type PaperFallbackFont } from './paper-text.ts';
import { renderPaper } from './render-paper.ts';

const scriptFont = readFileSync(new URL('./fonts/AlexBrush-Regular.ttf', import.meta.url));
const fallbackFont = (id: PaperFallbackFont) => readFileSync(new URL(`./fonts/${paperFallbackFonts[id].file}`, import.meta.url));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const face: InvoicePaperFace = {
  number: 'INV-0007',
  kind: 'standalone',
  issueDate: '2026-12-01',
  seller: sampleBusiness,
  billTo: { name: 'Sample Customer', billingAddress: '14 Training Lane' },
  job: null,
  memo: '',
  replacesNumber: null,
  lines: [
    { lineId: 'a', description: 'Install the mock panel', amountCents: 60_000 },
    { lineId: 'b', description: 'Measure the training room', amountCents: 40_000 },
  ],
  subtotalCents: 100_000,
  taxRateBps: 825,
  taxCents: 8250,
  totalCents: 108_250,
};

const words = (page: PaperCommand[]) => page.filter((command) => command.kind === 'text');
const print = (page: PaperCommand[]) => words(page).map((command) => command.value).join('\n');

test('standalone paper shows frozen tax, amount-side T marks, memo, replacement, and draft states', () => {
  const paper = invoicePaper({ ...face, memo: 'Synthetic scope note', replacesNumber: 'INV-0003' });
  const mode = invoiceTextMode(paper);
  assert.equal(mode, 'latin-han-core-v1');
  const [page] = framePaper(paper, mode).pages;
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
  // A plain WinAnsi invoice loads zero fallback font assets.
  const plainBytes = renderPaper(jsPDF, paper, invoicePaperIdentity(paper), scriptFont, {
    textMode: mode!,
    readFallbackFont: () => { assert.fail('Plain WinAnsi invoice must not load fallback fonts'); },
  });
  assert.match(Buffer.from(plainBytes).toString('latin1'), /\/BaseFont \/Helvetica-Bold/);

  const withJob = print(framePaper(invoicePaper({ ...face, job: { jobId: 'SYN-JOB-42', siteLabel: '220 Oak Ave' } }), mode).pages[0]!);
  assert.match(withJob, /PROJECT\nSYN-JOB-42\n220 Oak Ave/);

  const exempt = print(framePaper(invoicePaper({ ...face, taxRateBps: 0, taxCents: 0, totalCents: 100_000 }), mode).pages[0]!);
  assert.match(exempt, /Sales tax\n\$0\.00\nThis invoice\n\$1,000\.00/);
  assert.doesNotMatch(exempt, /\nT\n|T = taxable line|NOTES/);

  const draft = print(framePaper(invoicePaper({ ...face, number: null, issueDate: null, taxRateBps: null, taxCents: null, totalCents: null }), mode).pages[0]!);
  assert.match(draft, /DRAFT INVOICE[\s\S]*Invoice no\.\nAssigned when issued\nIssue date\n\n[\s\S]*DRAFT - not issued\. This is not a request for payment\./);
  assert.match(draft, /Sales tax\nNot stated: tax rate missing\nThis invoice\nWithheld until the tax rate is entered/);
  assert.match(draft, /Draft invoice · Page 1 of 1/);
  assert.doesNotMatch(draft, /\nDRAFT\n/);
});

test('install-local contractor registration fields never enter invoice paper descriptions or PDF bytes', () => {
  const withRegistration: Business = {
    ...sampleBusiness,
    contractorRegistrationNumber: 'SYNREG*999ZZ',
    contractorRegistrationExpirationDate: '2042-05-01',
    contractorBondOrDepositCents: 3_000_000,
  };
  const baseline = invoicePaper(face);
  const registered = invoicePaper({ ...face, seller: withRegistration });
  assert.deepEqual(registered, baseline);
  const basePdf = renderPaper(jsPDF, baseline, invoicePaperIdentity(baseline), scriptFont, {
    textMode: invoiceTextMode(baseline)!,
    readFallbackFont: fallbackFont,
  });
  const regPdf = renderPaper(jsPDF, registered, invoicePaperIdentity(registered), scriptFont, {
    textMode: invoiceTextMode(registered)!,
    readFallbackFont: fallbackFont,
  });
  assert.equal(sha(regPdf), sha(basePdf));
  assert.doesNotMatch(Buffer.from(regPdf).toString('latin1'), /SYNREG\*999ZZ|2042-05-01/);
});

test('realistic Latin Extended and Han names, addresses, descriptions and memos wrap cleanly and embed ToUnicode', () => {
  const seller: Business = {
    ...sampleBusiness,
    name: 'Łukasz Dvořák & 王小明 Builders',
    address: '100 Māra Āboliņa Way\n張雅婷 Suite 200',
  };
  const description = 'Nguyễn Đặng · İpek Şahin · Željko Đurić — 王小明張雅婷陈伟林志遠劉嘉儀趙欣怡黄慧玲陳美華，定制安装：全部完成！';
  const lines = Array.from({ length: 12 }, (_, index) => ({
    lineId: `mixed-${index}`,
    description: `${index + 1}. ${description}`,
    amountCents: 10_000,
  }));
  const paper = invoicePaper({
    ...face,
    seller,
    billTo: { name: '陳美華 / Łukasz Dvořák', billingAddress: '42 Željko Đurić Blvd\n林志遠区 88号' },
    lines,
    memo: '備註：İpek Şahin 與 劉嘉儀 確認。',
    subtotalCents: 120_000,
    taxCents: 9900,
    totalCents: 129_900,
  });
  const mode = invoiceTextMode(paper)!;
  const frame = framePaper(paper, mode);
  assert.ok(frame.pages.length > 1);
  assert.deepEqual(paperFallbackFaces(frame.pages).sort(), ['han-bold', 'han-regular', 'latin-bold', 'latin-regular']);
  for (const page of frame.pages) {
    for (const command of words(page)) {
      if (command.value === '$100.00' || command.value === '$1,299.00') {
        assert.equal(command.runs, undefined, 'Helvetica amounts keep pure Base 14 Helvetica');
      }
      if (!command.runs) continue;
      const weight = command.face === 'bold' ? 'bold' : 'plain';
      assert.equal(command.runs.map(({ value }) => value).join(''), command.value);
      let cursor = command.runs[0]!.x;
      for (const run of command.runs) {
        assert.ok(Math.abs(run.x - cursor) < 1e-6);
        assert.ok(Math.abs(run.width - measurePaperText(run.value, command.size, weight)) < 1e-6);
        cursor += run.width;
      }
      if (command.x === 54) assert.ok(cursor <= 54 + 390 + 1e-6);
    }
  }
  const requested: PaperFallbackFont[] = [];
  const bytes = renderPaper(jsPDF, paper, invoicePaperIdentity(paper), scriptFont, {
    textMode: mode,
    readFallbackFont: (id) => { requested.push(id); return fallbackFont(id); },
  });
  assert.deepEqual(requested.sort(), ['han-bold', 'han-regular', 'latin-bold', 'latin-regular']);
  const pdf = Buffer.from(bytes).toString('latin1');
  for (const name of ['ProjectsLatin-Regular', 'ProjectsLatin-Bold', 'ProjectsHanCore-Regular', 'ProjectsHanCore-Bold', 'Helvetica']) {
    assert.ok(pdf.includes('/BaseFont /' + name), name);
  }
  const codes = new Set(Array.from(pdf.matchAll(/^<[\da-f]{4}>\s*<([\da-f]{4})>$/gim), (match) => Number.parseInt(match[1]!, 16)));
  // Ž (U+017D) is covered by Base 14 Helvetica WinAnsi; all Latin Extended fallback and Han scalars emit ToUnicode entries.
  for (const character of 'ŁřễĐặİŞĀņć王張陈林劉趙黄華，：！') {
    assert.ok(codes.has(character.codePointAt(0)!), `ToUnicode missing ${character}`);
  }
});

test('multiline seller, customer and job details paginate without cropping and carry the first table band', () => {
  const address = (label: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${label} ${String(index + 1).padStart(2, '0')}`);
  const seller = address('Seller', 52);
  const customer = address('Unit', 52);
  const job = address('Site', 24);
  assert.ok(customer.join('\n').length < 500);
  const paper = invoicePaper({
    ...face,
    seller: { ...face.seller, address: seller.join('\n') },
    billTo: { name: 'Training Buyer', billingAddress: customer.join('\n') },
    job: { jobId: 'job-training', siteLabel: job.join('\n') },
  });
  const { pages, height } = framePaper(paper, invoiceTextMode(paper));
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

test('45-line pagination, split 12-line description, VOID on every page, and unsplit totals on a new page', () => {
  const lines = Array.from({ length: 45 }, (_, i) => ({ lineId: `line-${i}`, description: `Training line ${i + 1}`, amountCents: 100 }));
  const mode = invoiceTextMode(invoicePaper(face));
  const pages = framePaper(invoicePaper({ ...face, lines }, true), mode).pages;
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
  const split = framePaper(invoicePaper({
    ...face,
    lines: [...lines.slice(0, 17), { lineId: 'long', description, amountCents: 24_682 }],
  }), mode).pages;
  assert.ok(print(split[0]!).includes('Scope continuation 1'));
  assert.ok(print(split[1]!).includes('Scope continuation 12'));
  assert.equal(split.flatMap(words).filter((word) => word.value === '$246.82').length, 1);
  assert.equal(split.flatMap(words).filter((word) => word.value === 'T').length, 18);

  // When lines fill page 1 with no room for totals, totals and the T legend move together onto page 2 without a table band.
  const exactFit = Array.from({ length: 19 }, (_, i) => ({ lineId: `fit-${i}`, description: `Exact row ${i + 1}`, amountCents: 100 }));
  const totalsMoved = framePaper(invoicePaper({ ...face, lines: exactFit }), mode).pages;
  assert.equal(totalsMoved.length, 2);
  assert.doesNotMatch(print(totalsMoved[1]!), /\nDescription\nAmount\n/);
  assert.match(print(totalsMoved[1]!), /Subtotal[\s\S]*This invoice[\s\S]*T = taxable line\. Line amounts are before tax\./);
});

test('unsupported Unicode and whitespace are refused explicitly without stripping or substitution', () => {
  for (const character of ['\u{1F552}', '𠮷', '龘', 'Ж', 'あ', 'ح', '\u00A0', '\u00AD', '\u2002', '\r']) {
    const bad = invoicePaper({ ...face, memo: `Note ${character}` });
    assert.throws(
      () => framePaper(bad, invoiceTextMode(bad)),
      (error) => error instanceof UnsupportedPaperText && error.codePoint === character.codePointAt(0),
      `U+${character.codePointAt(0)!.toString(16)}`,
    );
  }
});

test('mixed standalone paper repeats the quantity and unit price headings and only prints values on the first fragment', () => {
  const priced = {
    lineId: 'long',
    description: Array.from({ length: 25 }, (_, index) => `Priced scope segment ${index + 1}`).join('\n'),
    quantityThousandths: 1125, unitPriceCents: 764, amountCents: 860,
  };
  const lines = [
    ...Array.from({ length: 16 }, (_, index) => ({ lineId: `flat-${index}`, description: `Flat fee ${index + 1}`, amountCents: 1234 })),
    priced,
    { lineId: 'zero', description: 'Zero units', quantityThousandths: 0, unitPriceCents: 942, amountCents: 0 },
  ];
  const mixed = { ...face, lines, subtotalCents: 20604, taxCents: 1700, totalCents: 22304 };
  for (const [invoice, voided] of [[{ ...mixed, number: null, issueDate: null }, false], [mixed, false], [mixed, true]] as const) {
    const paper = invoicePaper(invoice, voided);
    const mode = invoiceTextMode(paper)!;
    const pages = framePaper(paper, mode).pages;
    assert.ok(pages.length >= 2);
    const texts = pages.flatMap(words);
    const longStarts = pages.find((page) => print(page).includes('Priced scope segment 1\n'));
    assert.ok(longStarts);
    const firstFragment = words(longStarts);
    assert.equal(firstFragment.find(({ value }) => value === 'Priced scope segment 1')?.y, firstFragment.find(({ value }) => value === '1.125')?.y);
    assert.equal(firstFragment.find(({ value }) => value === '$7.64')?.y, firstFragment.find(({ value }) => value === '$8.60')?.y);
    assert.match(print(pages[0]!), /Flat fee 1\n\$12\.34\nT\n/);
    assert.ok(texts.some(({ value }) => value === 'Priced scope segment 25'));
    for (const value of ['1.125', '$7.64', '$8.60', 'This invoice']) {
      assert.equal(texts.filter((word) => word.value === value).length, 1, value);
    }
    for (const page of pages.filter((page) => print(page).includes('Priced scope segment'))) {
      assert.match(print(page), /Description\nQty\nUnit price\nAmount/);
    }
    for (const page of pages) assert.equal(words(page)[0]?.value === 'VOID', voided);
    const bytes = renderPaper(jsPDF, paper, invoicePaperIdentity(paper), scriptFont, { textMode: mode, readFallbackFont: fallbackFont });
    const pdf = Buffer.from(bytes).toString('latin1');
    assert.equal(pdf.match(/\(\$7\.64\) Tj/g)?.length, 1);
    assert.equal(pdf.match(/\(VOID\) Tj/g)?.length ?? 0, voided ? pages.length : 0);
  }
  assert.doesNotMatch(print(framePaper(invoicePaper(face), invoiceTextMode(invoicePaper(face))).pages[0]!), /Qty|Unit price/);
});
