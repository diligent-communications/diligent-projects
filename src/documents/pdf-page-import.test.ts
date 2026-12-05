import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { jsPDF } from 'jspdf';
import { syntheticNoticeFormPdf } from '../../checks/approved-form-fixture.ts';
import { checkApprovedFormShape, measureTimesRoman, noticeFormFill, noticeToCustomerForm, placeNoticeFormText } from './notice-form.ts';
import { importPdfPage, PdfFile, PdfImportError, serializePdfValue } from './pdf-page-import.ts';

const inflate = (bytes: Uint8Array) => new Uint8Array(inflateSync(bytes));
const encoder = new TextEncoder();

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array) {
  outer: for (let index = 0; index + needle.length <= haystack.length; index += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) if (haystack[index + offset] !== needle[offset]) continue outer;
    return index;
  }
  return -1;
}

/** A small classic-xref PDF with the given page dictionaries (each `<<...>>` without /Parent). */
function classicPdf(pages: string[], trailerExtra = '') {
  const objects = [
    `<</Type/Catalog/Pages 2 0 R>>`,
    `<</Type/Pages/Kids[${pages.map((_, index) => `${3 + index} 0 R`).join(' ')}]/Count ${pages.length}>>`,
    ...pages.map((page) => page.replace(/^<</, '<</Parent 2 0 R')),
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R${trailerExtra}>>\nstartxref\n${xref}\n%%EOF\n`;
  return encoder.encode(body);
}

test('the synthetic stand-in imports through object streams, a predicted xref stream and an incremental update', () => {
  const bytes = syntheticNoticeFormPdf();
  const page = importPdfPage(bytes, inflate);
  assert.deepEqual(page.box, [0, 0, 612, 792]);
  assert.equal(checkApprovedFormShape(noticeToCustomerForm, page), undefined);
  assert.deepEqual(page.fields.map((field) => field.name), noticeToCustomerForm.fields.map((field) => field.name));
  assert.ok(page.fields.filter((field) => field.type === 'Tx').every((field) => field.flags === 4 && field.appearance === '/TiRo 12 Tf 0 g'));
  // Only what the page's resources reach is copied: the font and the newer ExtGState from the incremental update.
  assert.deepEqual(page.objects.map((object) => object.num), [5, 6]);
  const state = page.objects.find((object) => object.num === 6)!.value;
  assert.equal(state.kind === 'dict' && state.entries.get('SA')?.kind, 'bool');
  // The content stream is carried as its exact encoded bytes, with its own filter.
  assert.ok(indexOfBytes(bytes, page.content.bytes) > 0);
  assert.deepEqual(page.content.filter, { kind: 'name', value: 'FlateDecode' });
  assert.match(new TextDecoder('latin1').decode(inflate(page.content.bytes)), /SYNTHETIC NOTICE FORM FIXTURE/);
});

test('the import refuses anything it cannot carry exactly', () => {
  const letter = '<</Type/Page/MediaBox[0 0 612 792]/Resources<<>>>>';
  assert.throws(() => importPdfPage(encoder.encode('not a pdf'), inflate), PdfImportError);
  assert.throws(() => importPdfPage(classicPdf([letter, letter]), inflate), /exactly one page, found 2/);
  assert.throws(() => importPdfPage(classicPdf([letter.replace('/Type/Page', '/Type/Page/Rotate 90')]), inflate), /rotated/);
  assert.throws(() => importPdfPage(classicPdf([letter.replace('[0 0 612 792]', '[10 10 612 792]')]), inflate), /origin/);
  assert.throws(() => importPdfPage(classicPdf([letter.replace('/Type/Page', '/Type/Page/Group<</S/Transparency>>')]), inflate), /group/);
  assert.throws(() => importPdfPage(classicPdf([letter.replace('/Type/Page', '/Type/Page/UserUnit 2')]), inflate), /UserUnit/);
  assert.throws(() => importPdfPage(classicPdf([letter], '/Encrypt<<>>'), inflate), /Encrypted/);
  const single = importPdfPage(classicPdf([letter]), inflate);
  assert.deepEqual(single.box, [0, 0, 612, 792]);
  assert.equal(checkApprovedFormShape(noticeToCustomerForm, single), 'The form has 0 fields, not 9.');
});

test('values serialize back to PDF syntax with references renumbered', () => {
  const file = new PdfFile(classicPdf(['<</Type/Page/MediaBox[0 0 612 792]/Resources<</X<</A (a\\)b) /N#20m <00ff> /R 1 0 R /F -1.50 /T true /Z null>>>>>>']), inflate);
  const page = file.dict({ kind: 'ref', num: 3, gen: 0 }, 'page');
  const value = page.entries.get('Resources')!;
  assert.equal(serializePdfValue(value, (num) => num + 40), '<</X <</A <612962> /N#20m <00ff> /R 41 0 R /F -1.50 /T true /Z null>>>>');
});

test('form text is measured with the standard Times-Roman widths, and placed inside each widget', () => {
  const pdf = new jsPDF({ unit: 'pt', format: 'letter' });
  pdf.setFont('times', 'normal').setFontSize(12);
  // The writer's own table truncates the standard Adobe widths to tens of units; the fit check uses the exact widths that
  // a viewer applies to the unembedded standard font. Left-aligned text does not depend on either.
  for (let code = 32; code <= 126; code += 1) {
    const char = String.fromCharCode(code);
    assert.ok(Math.abs(measureTimesRoman(char, 12) - pdf.getTextWidth(char)) < 0.12, `width of ${JSON.stringify(char)}`);
  }
  // WinAnsi characters beyond ASCII print in the standard font with their own Times-Roman widths; others are refused.
  assert.equal(measureTimesRoman('O’Neil Café', 12), measureTimesRoman("O'Neil Cafe", 12) + ((333 - 180) + (444 - 444)) * 12 / 1000);
  assert.ok(Math.abs(measureTimesRoman('’éÆ€', 12) - pdf.getTextWidth('’éÆ€')) < 0.12 * 4);
  assert.throws(() => measureTimesRoman('Łuk', 12, 'Business Name'), /U\+0141 in Business Name/);

  const fill = noticeFormFill(noticeToCustomerForm, {
    businessName: 'Sample Builder Co.', registrationNumber: 'SYNBLDR*001AB', registrationExpiration: 'December 31, 2027', bondOrDeposit: '$30,000.00',
  });
  assert.deepEqual(fill.fields.map((field) => field.name), [
    'Business Name', 'Registration Number', 'State Bond or Deposit Amount', "Expiration of Contractor's Registration",
    'State Bond or Deposit to Pay Valid Claims Up To',
  ]);
  const placed = placeNoticeFormText(noticeToCustomerForm, fill);
  for (const text of placed) {
    const [x1, y1, x2, y2] = noticeToCustomerForm.fields.find((field) => field.name === text.name)!.rect;
    const baseline = 792 - text.y;
    assert.equal(text.size, 12);
    assert.equal(text.x, Math.round((x1 + 2) * 100) / 100);
    assert.ok(baseline > y1 && baseline + text.size * 0.683 < y2, `${text.name} sits inside its widget`);
    assert.ok(text.x + measureTimesRoman(text.value, text.size) <= x2 - 2, `${text.name} fits its widget`);
  }
  const long = placeNoticeFormText(noticeToCustomerForm, { ...fill, fields: [{ name: 'Registration Number', value: 'WWWWWWWWWWWWWWWWWW' }] });
  assert.ok(long[0]!.size < 12 && long[0]!.size >= 7);
  assert.throws(() => placeNoticeFormText(noticeToCustomerForm, { ...fill, fields: [{ name: 'Registration Number', value: 'W'.repeat(40) }] }),
    /does not fit the "Registration Number" field/);
});
