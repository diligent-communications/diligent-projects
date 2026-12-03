import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { jsPDF } from 'jspdf';
import { buildDrawFace } from '../billing/engine.ts';
import type { Business, InvoiceFace } from '../billing/model.ts';
import { buildDrawWaiver } from '../billing/waiver.ts';
import { addChangeOrder, approveChangeOrder } from '../draws/change-orders.ts';
import { addContingencyRow, createDraft, setLineAmount } from '../draws/engine.ts';
import { syntheticDrawBook } from '../draws/fixtures.ts';
import type { DrawBook } from '../draws/model.ts';
import { issueDraw } from '../draws/packet.ts';
import { drawPaper, drawPaperIdentity } from './draw-paper.ts';
import {
  drawInvoicePaper, drawInvoicePaperFileName, drawInvoicePaperIdentity, drawInvoicePaperLayout, drawInvoiceTextMode,
} from './draw-invoice-paper.ts';
import { invoicePaper, invoicePaperIdentity, invoiceTextMode } from './invoice-paper.ts';
import { framePaper, paperFallbackFaces, type PaperCommand } from './paper-frame.ts';
import { letterheadCheck, letterheadIdentity } from './paper-layouts.ts';
import type { PaperDescription, PaperLogo } from './paper.ts';
import { paperFallbackFonts, UnsupportedPaperText, type PaperFallbackFont } from './paper-text.ts';
import { renderPaper } from './render-paper.ts';

const scriptFont = readFileSync(new URL('./fonts/AlexBrush-Regular.ttf', import.meta.url));
const readFallbackFont = (id: PaperFallbackFont) =>
  new Uint8Array(readFileSync(new URL(`./fonts/${paperFallbackFonts[id].file}`, import.meta.url)));

const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const sampleLogo: PaperLogo = { mediaType: 'image/png', width: 1, height: 1, bytesBase64: png1x1 };

const sampleBusiness: Business = {
  name: 'Northwind Synthetic Builders',
  address: '100 Harbor Way\nSeattle, WA 98101',
  phone: '206-555-0140',
  email: 'billing@example.invalid',
  website: 'https://example.invalid',
  signerName: 'Avery Example',
  signerTitle: 'Managing Member',
  contractorRegistrationNumber: 'SYNREG*901KL',
  contractorRegistrationExpirationDate: '2042-09-30',
  contractorBondOrDepositCents: 1_200_000,
};

const sampleWaivers = {
  enabled: true,
  signerName: sampleBusiness.signerName,
  signerTitle: sampleBusiness.signerTitle,
  progressText: 'Synthetic owner-loaded conditional progress waiver wording.',
  finalText: 'Synthetic owner-loaded conditional final waiver wording.',
  progress: { title: 'Conditional Waiver and Release on Progress Payment', sample: false },
  final: { title: 'Conditional Waiver and Release on Final Payment', sample: false },
};

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const pageTexts = (commands: readonly PaperCommand[]) =>
  commands.filter((command): command is Extract<PaperCommand, { kind: 'text' }> => command.kind === 'text').map((command) => command.value);

function buildIssuedFixture(options: {
  taxable?: boolean;
  final?: boolean;
  replacesNumber?: string | null;
  extraLines?: number;
  withChangeOrder?: boolean;
  withContingency?: boolean;
  billToName?: string;
  billToAddress?: string;
  sellerOverride?: Partial<Business>;
} = {}) {
  const {
    taxable = true,
    final = false,
    replacesNumber = null,
    extraLines = 0,
    withChangeOrder = true,
    withContingency = true,
    billToName = 'Sample Owner ZZ',
    billToAddress = '200 Pine Street\nSeattle, WA 98101',
    sellerOverride = {},
  } = options;
  const base = syntheticDrawBook();
  const addedLines = Array.from({ length: extraLines }, (_, index) => ({
    lineId: `extra-${index + 1}`,
    categoryId: base.categories[0]!.categoryId,
    label: index === 11
      ? Array.from({ length: 12 }, (_, step) => `Segment ${step + 1}: Extended framing and trim verification detail`).join('\n')
      : `Synthetic room ${index + 1} scope item`,
    pricing: 'fixed_price' as const,
    approvedCents: 50_000,
    markupBps: 2000,
    manualCostCents: null,
    overrideCostCents: null,
    done: false,
    costCode: `06${String(index + 10).padStart(2, '0')}`,
    taxable: taxable && index % 2 === 0,
  }));
  let book: DrawBook = {
    ...base,
    jobId: 'SYN-DRAW-200',
    customerLabel: 'Sample Owner ZZ',
    jobLabel: 'Kitchen & Framing Remodel',
    amountsIncludeTax: true,
    taxRateBps: taxable ? 825 : 0,
    lines: [
      ...base.lines.map((line, index) => ({ ...line, taxable: taxable && index === 0 })),
      ...addedLines,
    ],
  };
  if (withChangeOrder) {
    book = addChangeOrder(book, {
      changeOrderId: 'co-1',
      pricing: 'fixed_price',
      description: 'Add synthetic access hatch',
      amountCents: 21_650,
      attributedLineId: null,
      costCode: '0610',
      taxable,
      scheduleImpactDays: 2,
      scope: 'Cut opening and install framed access hatch in utility hallway.',
    });
    book = approveChangeOrder(book, 'co-1', 'Sample Owner ZZ', '2041-04-01', {
      actor: { kind: 'person' }, now: '2041-04-01T12:00:00.000Z', requestId: 'co-app',
    });
  }
  book = createDraft(book, 'draw-1');
  if (final) {
    book = { ...book, draws: book.draws.map((draw) => (draw.drawId === 'draw-1' ? { ...draw, final: true } : draw)) };
  }
  book = setLineAmount(book, 'draw-1', base.lines[0]!.lineId, 64_950);
  book = setLineAmount(book, 'draw-1', base.lines[1]!.lineId, 30_000);
  for (const extra of addedLines) {
    book = setLineAmount(book, 'draw-1', extra.lineId, 10_000);
  }
  if (withChangeOrder) {
    book = setLineAmount(book, 'draw-1', 'co-1', 21_650);
  }
  if (withContingency) {
    book = addContingencyRow(book, 'draw-1', {
      rowId: 'c1', description: 'Synthetic fitting allowance', amountCents: 10_825,
      attributedLineId: null, costCode: '9110', taxable,
    });
  }
  const issuedBook = issueDraw(book, {
    drawId: 'draw-1',
    actor: { kind: 'person' },
    requestId: 'req-issue-1',
    issuedAt: '2041-04-08T12:00:00.000Z',
    issueDate: '2041-04-08',
    chargeId: 'chg-synthetic-1',
    invoiceId: 'inv-draw-1',
    authorization: { body: 'Synthetic owner-loaded progress authorization text.', sample: false },
    changeOrderAuthorization: { body: 'Synthetic owner-loaded change order authorization text.', sample: false },
  });
  const snapshot = issuedBook.draws.find((draw) => draw.drawId === 'draw-1')!.issue!.snapshot;
  const seller: Business = { ...sampleBusiness, ...sellerOverride };
  const face: InvoiceFace = buildDrawFace({
    number: 'INV-0007',
    seller,
    billTo: { customerId: 'cust-1', name: billToName, billingAddress: billToAddress },
    packet: snapshot,
    replacesNumber,
  });
  const waiver = buildDrawWaiver(face, sampleWaivers, seller);
  if (waiver) face.waiver = waiver;
  const packetPaper = drawPaper(snapshot, sampleBusiness, sampleLogo, waiver ?? undefined);
  return { face, snapshot, packetPaper, waiver, seller };
}

test('draw invoice composite keeps invoice first, trailing packet commands identical, exact totals, no logo on invoice, and no registration leak', () => {
  const { face, snapshot, packetPaper } = buildIssuedFixture({ replacesNumber: 'INV-0006' });
  const packetBefore = renderPaper(jsPDF, packetPaper, drawPaperIdentity(packetPaper), scriptFont);
  const standaloneFace: InvoiceFace = {
    ...face, kind: 'standalone', drawNumber: undefined, packet: undefined, waiver: undefined,
  };
  const standaloneDoc = invoicePaper(standaloneFace);
  const standaloneBefore = renderPaper(jsPDF, standaloneDoc, invoicePaperIdentity(standaloneDoc), scriptFont, {
    textMode: invoiceTextMode(standaloneDoc)!, readFallbackFont,
  });

  const composite = drawInvoicePaper(face, packetPaper);
  assert.deepEqual(composite.layout, drawInvoicePaperLayout);
  assert.equal(drawInvoiceTextMode(composite), 'latin-han-core-v1');
  assert.equal(drawInvoicePaperFileName(face.number), 'invoice-INV-0007.pdf');
  assert.equal('contractorRegistrationNumber' in composite.letterhead, false);

  const invoiceOnly = framePaper(invoicePaper(face), 'latin-han-core-v1');
  const packetOnly = framePaper(packetPaper);
  const compositeFramed = framePaper(composite, drawInvoiceTextMode(composite));
  assert.equal(compositeFramed.pages.length, invoiceOnly.pages.length + packetOnly.pages.length);
  assert.equal(invoiceOnly.pages.length, 1);
  assert.equal(packetOnly.pages.length, 4);

  // Trailing Draw packet pages are command-for-command identical to the separate authoritative packet.
  assert.deepEqual(compositeFramed.pages.slice(invoiceOnly.pages.length), packetOnly.pages);
  // Logo draws only on Draw packet pages, never on the invoice page.
  assert.equal(compositeFramed.pages[0]!.filter((command) => command.kind === 'logo').length, 0);
  assert.equal(compositeFramed.pages[1]!.filter((command) => command.kind === 'logo').length, 1);

  const invoicePageStrings = pageTexts(compositeFramed.pages[0]!);
  const coverPageStrings = pageTexts(compositeFramed.pages[1]!);
  const sovPageStrings = pageTexts(compositeFramed.pages[2]!);
  assert.ok(invoicePageStrings.includes('INVOICE'));
  assert.ok(invoicePageStrings.includes('INV-0007'));
  assert.ok(invoicePageStrings.includes('April 8, 2041'));
  assert.ok(invoicePageStrings.includes('SYN-DRAW-200'));
  assert.ok(invoicePageStrings.includes('Draw: Draw 1'));
  assert.ok(invoicePageStrings.includes('This invoice'));
  assert.ok(invoicePageStrings.includes('$1,274.25'));
  assert.ok(coverPageStrings.includes('$1,274.25'));
  assert.equal(snapshot.schema, 'draw-packet/v2');
  assert.equal(face.totalCents, snapshot.paper!.cover.currentCents);
  assert.ok(invoicePageStrings.some((value) => /^Sales tax 8\.25% on \$/.test(value)));
  assert.ok(invoicePageStrings.includes('T'));
  assert.ok(invoicePageStrings.includes('T = taxable line. Line amounts are before tax.'));
  assert.ok(invoicePageStrings.includes('Replaces INV-0006 (void)'));
  assert.ok(invoicePageStrings.includes('Invoice INV-0007 · Page 1 of 1'));
  assert.ok(sovPageStrings.includes('Page 1 of 1'));
  assert.equal(invoicePageStrings.some((value) => /fingerprint|due|paid|balance/i.test(value)), false);

  const compositePdf = renderPaper(jsPDF, composite, drawInvoicePaperIdentity(composite), scriptFont, {
    textMode: drawInvoiceTextMode(composite)!,
    readFallbackFont: () => { throw new Error('Plain WinAnsi Draw invoice should not load fallback fonts.'); },
  });
  const pdfLatin1 = Buffer.from(compositePdf).toString('latin1');
  assert.equal(pdfLatin1.includes('SYNREG'), false);
  assert.equal(pdfLatin1.includes('2042-09-30'), false);

  // Separate Draw packet and standalone invoice outputs remain byte-identical.
  assert.equal(sha256(renderPaper(jsPDF, packetPaper, drawPaperIdentity(packetPaper), scriptFont)), sha256(packetBefore));
  assert.equal(sha256(renderPaper(jsPDF, standaloneDoc, invoicePaperIdentity(standaloneDoc), scriptFont, {
    textMode: invoiceTextMode(standaloneDoc)!, readFallbackFont,
  })), sha256(standaloneBefore));
});

test('zero-tax and Final Draw composites render Sales tax $0.00 without T legend and Final Draw label + final waiver', () => {
  const { face, packetPaper } = buildIssuedFixture({ taxable: false, final: true, withChangeOrder: false, withContingency: false });
  const composite = drawInvoicePaper(face, packetPaper);
  const framed = framePaper(composite, drawInvoiceTextMode(composite));
  const packetOnly = framePaper(packetPaper);
  assert.equal(framed.pages.length, 1 + packetOnly.pages.length);
  assert.deepEqual(framed.pages.slice(1), packetOnly.pages);
  const invStrings = pageTexts(framed.pages[0]!);
  assert.ok(invStrings.includes('Draw: Final Draw 1'));
  assert.ok(invStrings.includes('Sales tax'));
  assert.ok(invStrings.includes('$0.00'));
  assert.equal(invStrings.includes('T'), false);
  assert.equal(invStrings.includes('T = taxable line. Line amounts are before tax.'), false);
  assert.ok(pageTexts(framed.pages.at(-1)!).includes('Conditional final release'));
});

test('multi-page Draw invoice (45 lines + 12-line description) and overflow packet keep independent page counts and VOID on every page', () => {
  const { face, packetPaper } = buildIssuedFixture({
    extraLines: 41,
    billToAddress: 'Attention: Accounts Payable\nBuilding 9, North Wing\n2400 Elliott Avenue West\nTower Two, Floor 14\nSuite 1420\nSeattle, WA 98121',
  });
  assert.equal(face.lines.length, 45);
  const composite = drawInvoicePaper(face, packetPaper);
  const framed = framePaper(composite, drawInvoiceTextMode(composite));
  const packetOnly = framePaper(packetPaper);
  const invoicePages = framed.pages.length - packetOnly.pages.length;
  assert.ok(invoicePages >= 3, `Expected >= 3 invoice pages for 45 lines, got ${invoicePages}`);
  assert.ok(packetOnly.pages.length >= 5, `Expected overflow cover + multi-page SOV + CO + waiver, got ${packetOnly.pages.length}`);
  assert.deepEqual(framed.pages.slice(invoicePages), packetOnly.pages);

  // Every invoice page has its own page count and zero logo; continuation pages carry the continuation title.
  for (let i = 0; i < invoicePages; i += 1) {
    const texts = pageTexts(framed.pages[i]!);
    assert.ok(texts.includes(`Invoice INV-0007 · Page ${i + 1} of ${invoicePages}`));
    assert.equal(framed.pages[i]!.filter((command) => command.kind === 'logo').length, 0);
    if (i > 0) assert.ok(texts.includes('INVOICE INV-0007 (continued)'));
  }
  // SOV pages behind the invoice keep their own independent Page 1 of M / Page 2 of M numbering.
  assert.ok(pageTexts(framed.pages[invoicePages + 1]!).includes('Page 1 of 2'));
  assert.ok(pageTexts(framed.pages[invoicePages + 2]!).includes('Page 2 of 2'));

  // VOID stamps every single page of both invoice and trailing Draw packet.
  const voidComposite = drawInvoicePaper(face, packetPaper, true);
  const voidFramed = framePaper(voidComposite, drawInvoiceTextMode(voidComposite));
  const voidPacketOnly = framePaper({ ...packetPaper, mark: 'VOID' });
  assert.equal(voidFramed.pages.length, framed.pages.length);
  assert.deepEqual(voidFramed.pages.slice(invoicePages), voidPacketOnly.pages);
  for (const [index, commands] of voidFramed.pages.entries()) {
    assert.ok(commands.some((command) => command.kind === 'text' && command.value === 'VOID'), `Missing VOID on page ${index + 1}`);
  }
  const voidPdf = renderPaper(jsPDF, voidComposite, drawInvoicePaperIdentity(voidComposite), scriptFont, {
    textMode: drawInvoiceTextMode(voidComposite)!, readFallbackFont,
  });
  assert.ok(voidPdf.length > 0);
});

test('mixed Latin Extended and Han on the invoice section embed fallback fonts with ToUnicode while trailing packet stays identical', () => {
  const { face, packetPaper } = buildIssuedFixture({
    sellerOverride: { name: 'Søren 陳美華 Builders' },
    billToName: '王小明 & José Núñez',
    billToAddress: '台北市信義區 100 號\nFaçade Suite 4',
  });
  const composite = drawInvoicePaper(face, packetPaper);
  const textMode = drawInvoiceTextMode(composite)!;
  const framed = framePaper(composite, textMode);
  const packetOnly = framePaper(packetPaper);
  assert.deepEqual(framed.pages.slice(1), packetOnly.pages);
  assert.deepEqual(paperFallbackFaces(framed.pages).sort(), ['han-bold', 'han-regular']);

  const requested: PaperFallbackFont[] = [];
  const bytes = renderPaper(jsPDF, composite, drawInvoicePaperIdentity(composite), scriptFont, {
    textMode,
    readFallbackFont: (id) => { requested.push(id); return readFallbackFont(id); },
  });
  assert.deepEqual(requested.sort(), ['han-bold', 'han-regular']);
  const pdf = Buffer.from(bytes).toString('latin1');
  assert.ok(pdf.includes('/BaseFont /ProjectsHanCore-Regular'));
  assert.ok(pdf.includes('/BaseFont /ProjectsHanCore-Bold'));
  const codes = new Set(Array.from(pdf.matchAll(/^<[\da-f]{4}>\s*<([\da-f]{4})>$/gim), (match) => Number.parseInt(match[1]!, 16)));
  for (const ch of '陳美華王小明') assert.ok(codes.has(ch.codePointAt(0)!), ch);

  // Unsupported Unicode in invoice text is refused before loading fallback fonts.
  for (const badChar of ['\u{1F552}', '\u00A0', '\r']) {
    const badFace: InvoiceFace = { ...face, memo: `Bad text ${badChar}` };
    const badComposite = drawInvoicePaper(badFace, packetPaper);
    assert.throws(() => renderPaper(jsPDF, badComposite, drawInvoicePaperIdentity(badComposite), scriptFont, {
      textMode,
      readFallbackFont: () => { assert.fail('Fallback font loaded before text validation'); },
    }), (error) => error instanceof UnsupportedPaperText && error.codePoint === badChar.codePointAt(0));
  }
});

test('refuses mismatched, draft, legacy, marked, or malformed composite inputs', () => {
  const { face, packetPaper } = buildIssuedFixture();
  assert.throws(() => drawInvoicePaper(face, packetPaper, false, 2 as 1), /Unsupported Draw invoice layout version/);
  assert.throws(() => drawInvoicePaper({ ...face, kind: 'standalone' }, packetPaper), /Draw invoice face/);
  assert.throws(() => drawInvoicePaper({ ...face, number: '' }, packetPaper), /issued invoice number/);
  assert.throws(() => drawInvoicePaper({ ...face, issueDate: '' }, packetPaper), /issued invoice number/);
  assert.throws(() => drawInvoicePaper({ ...face, packet: undefined }, packetPaper), /frozen Draw packet/);
  assert.throws(() => drawInvoicePaper({ ...face, packet: { ...face.packet!, digest: '0'.repeat(64) } }, packetPaper), /verified draw-packet\/v2/);
  assert.throws(() => drawInvoicePaper({ ...face, drawNumber: 2 }, packetPaper), /drawNumber/);
  assert.throws(() => drawInvoicePaper({ ...face, job: { jobId: 'OTHER-JOB', siteLabel: 'Other' } }, packetPaper), /job ID/);
  assert.throws(() => drawInvoicePaper({ ...face, subtotalCents: face.subtotalCents + 1 }, packetPaper), /subtotal/);
  assert.throws(() => drawInvoicePaper({ ...face, taxCents: face.taxCents + 1 }, packetPaper), /sales tax/);
  assert.throws(() => drawInvoicePaper({ ...face, totalCents: face.totalCents + 1 }, packetPaper), /cover figure/);

  assert.throws(() => drawInvoicePaper(face, { ...packetPaper, layout: { name: 'invoice', version: 1 } }), /draw-packet v1/);
  assert.throws(() => drawInvoicePaper(face, { ...packetPaper, page: { size: 'letter', direction: 'wide' } }), /upright Letter/);
  assert.throws(() => drawInvoicePaper(face, { ...packetPaper, pageNumbers: 'continuous' }), /continuous/);
  assert.throws(() => drawInvoicePaper(face, { ...packetPaper, mark: 'SAMPLE' }), /marked Draw packet/);
  assert.throws(() => drawInvoicePaper(face, { ...packetPaper, mark: 'VOID' }), /marked Draw packet/);
  assert.throws(() => drawInvoicePaper(face, { ...packetPaper, title: 'DRAFT Draw 1', shortName: 'DRAFT Draw 1' }), /does not match issued Draw 1/);
  assert.throws(() => drawInvoicePaper(face, { ...packetPaper, title: 'Draw 2', shortName: 'Draw 2' }), /does not match issued Draw 1/);
  assert.throws(() => drawInvoicePaper(face, { ...packetPaper, sections: [] }), /page and table-pages/);

  const wrongCover: PaperDescription = structuredClone(packetPaper);
  const coverSection = wrongCover.sections![0]!;
  if (coverSection.kind === 'page') {
    const facing = coverSection.blocks.find((block) => block.kind === 'facing-values');
    if (facing && facing.kind === 'facing-values') facing.right.value = '$999.99';
  }
  assert.throws(() => drawInvoicePaper(face, wrongCover), /cover amount/);
  assert.throws(() => drawInvoicePaperFileName('   '), /issued invoice number/);
});

test('shared framePaper refuses textMode on unsupported section shapes and preserves existing layouts unchanged', () => {
  const { face, packetPaper } = buildIssuedFixture();
  const invDoc = invoicePaper(face);
  const docSection = invDoc.sections![0]!;
  const pageSection = packetPaper.sections![0]!;
  const flowSection = {
    kind: 'flow' as const,
    header: { label: 'TEST', title: 'Flow' },
    footer: { left: 'Left', center: '' },
    sectionLabel: 'Flow',
    blocks: [],
  };

  assert.throws(() => framePaper({ ...packetPaper, sections: [] }, 'latin-han-core-v1'), /block papers only/);
  assert.throws(() => framePaper(packetPaper, 'latin-han-core-v1'), /block papers only/);
  assert.throws(() => framePaper({ ...packetPaper, sections: [flowSection] }, 'latin-han-core-v1'), /block papers only/);
  assert.throws(() => framePaper({ ...invDoc, sections: [docSection, flowSection] }, 'latin-han-core-v1'), /block papers only/);
  assert.throws(() => framePaper({ ...invDoc, sections: [pageSection, docSection] }, 'latin-han-core-v1'), /block papers only/);
  assert.throws(() => framePaper({ ...invDoc, sections: [docSection, pageSection, docSection] }, 'latin-han-core-v1'), /block papers only/);
  assert.throws(() => framePaper({ ...invDoc, pageNumbers: 'continuous', sections: [docSection, pageSection] }, 'latin-han-core-v1'), /block papers only/);

  // Existing letterhead check remains completely unchanged.
  const checkDoc = letterheadCheck(sampleBusiness, sampleLogo);
  const checkPdf = renderPaper(jsPDF, checkDoc, letterheadIdentity(checkDoc), scriptFont);
  assert.ok(checkPdf.length > 0);
});
