import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { noticeToCustomerForm } from '../src/documents/notice-form.ts';

/**
 * A synthetic stand-in for the approved L&I Notice to Customer original. The real agency PDF never enters this
 * repository; this one-page file only shares its published shape: US Letter, the same field names, types and widget
 * rectangles, and the same PDF structure (object streams, a predicted xref stream and an incremental update). Its
 * printed content is synthetic placeholder text.
 */

const encoder = new TextEncoder();

function upPredicted(rows: number[][]) {
  const width = rows[0]!.length;
  const out: number[] = [];
  rows.forEach((row, index) => {
    out.push(2);
    for (let column = 0; column < width; column += 1) out.push((row[column]! - (index ? rows[index - 1]![column]! : 0)) & 0xff);
  });
  return Uint8Array.from(out);
}

type Chunk = string | Uint8Array;

class Builder {
  readonly chunks: Uint8Array[] = [];
  length = 0;

  push(...parts: Chunk[]) {
    for (const part of parts) {
      const bytes = typeof part === 'string' ? encoder.encode(part) : part;
      this.chunks.push(bytes);
      this.length += bytes.length;
    }
  }

  bytes() {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }
}

function xrefStream(entries: Map<number, [number, number, number]>, size: number, extra: string, number: number) {
  const nums = [...entries.keys()].sort((a, b) => a - b);
  const index: number[] = [];
  for (const num of nums) {
    if (index.length && index.at(-2)! + index.at(-1)! === num) index[index.length - 1]! += 1;
    else index.push(num, 1);
  }
  const rows = nums.map((num) => {
    const [type, second, third] = entries.get(num)!;
    return [type, (second >> 16) & 0xff, (second >> 8) & 0xff, second & 0xff, third];
  });
  const data = deflateSync(upPredicted(rows));
  return [
    `${number} 0 obj\n<</Type/XRef/Size ${size}/Index[${index.join(' ')}]/W[1 3 1]/Filter/FlateDecode`
      + `/DecodeParms<</Columns 5/Predictor 12>>${extra}/Length ${data.length}>>stream\r\n`,
    data,
    '\r\nendstream\nendobj\n',
  ] as const;
}

let cached: Uint8Array | undefined;
let cachedEdge: Uint8Array | undefined;

function buildSyntheticNoticeFormPdf(extraContentLines: readonly string[] = []): Uint8Array {
  const form = noticeToCustomerForm;
  const fieldObjects = form.fields.map((field, index) => ({ num: 10 + index, field }));
  const widget = ({ num, field }: (typeof fieldObjects)[number]) => {
    const rect = field.rect.join(' ');
    const name = field.name.replace(/[()\\]/g, (char) => `\\${char}`);
    return field.type === 'Btn'
      ? `<</FT/Btn/Ff 65536/T(${name})/Rect[${rect}]/Subtype/Widget/Type/Annot/P 3 0 R/DA(/Helv 12 Tf 0 g)/MK<</CA(RESET)>>>>`
      : `<</FT/Tx/T(${name})/TU(${name})/Rect[${rect}]/Subtype/Widget/Type/Annot/F 4/P 3 0 R/DA(/TiRo 12 Tf 0 g)/MK<<>>>>`;
  };
  // Synthetic printed content: a heading, a ruled line under each fillable field, and a placeholder footer.
  const lines = form.fields.filter((field) => field.type === 'Tx')
    .map((field) => `${field.rect[0]} ${field.rect[1]} m ${field.rect[2]} ${field.rect[1]} l S`).join('\n');
  // Like the agency original, the page itself prints a dollar sign ending where each bond or deposit widget begins.
  const currencyMarks = form.fill.bondOrDeposit.map((name) => {
    const [x1, y1] = form.fields.find((field) => field.name === name)!.rect;
    return `BT /F1 10 Tf ${Math.round((x1 - 5.56) * 100) / 100} ${Math.round((y1 + 1) * 100) / 100} Td ($) Tj ET`;
  });
  const content = deflateSync(encoder.encode([
    ...extraContentLines,
    'q /GS0 gs 0.5 w 0 G',
    lines,
    'Q',
    ...currencyMarks,
    'BT /F1 18 Tf 72 730 Td (SYNTHETIC NOTICE FORM FIXTURE) Tj ET',
    'BT /F1 9 Tf 72 40 Td (Synthetic test page. Not an agency form. F000-000-000 \\(01-2000\\)) Tj ET',
    '',
  ].join('\n')));

  const packed: [number, string][] = [
    [1, '<</Type/Catalog/Pages 2 0 R/AcroForm 7 0 R>>'],
    [2, '<</Type/Pages/Kids[3 0 R]/Count 1>>'],
    [5, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>'],
    [6, '<</Type/ExtGState/CA 1/ca 1>>'],
    [7, `<</Fields[${fieldObjects.map(({ num }) => `${num} 0 R`).join(' ')}]/DA(/Helv 0 Tf 0 g )/DR<</Font<</Helv 5 0 R/TiRo 8 0 R>>>>>>`],
    [8, '<</Type/Font/Subtype/Type1/BaseFont/Times-Roman/Encoding/WinAnsiEncoding>>'],
    ...fieldObjects.map((item) => [item.num, widget(item)] as [number, string]),
  ];
  const offsets: string[] = [];
  let body = '';
  for (const [num, text] of packed) {
    offsets.push(`${num} ${body.length}`);
    body += `${text}\n`;
  }
  const header = `${offsets.join(' ')}\n`;
  const objectStream = deflateSync(encoder.encode(header + body));
  const streamNumber = 30;
  const xrefNumber = 31;

  const out = new Builder();
  out.push('%PDF-1.6\n', Uint8Array.from([37, 0xe2, 0xe3, 0xcf, 0xd3, 10]));
  const entries = new Map<number, [number, number, number]>();
  entries.set(0, [0, 0, 255]);
  packed.forEach(([num], index) => entries.set(num, [2, streamNumber, index]));
  entries.set(3, [1, out.length, 0]);
  out.push(`3 0 obj\n<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/CropBox[0.0 0.0 612.0 792.0]/Rotate 0`
    + `/Resources<</Font<</F1 5 0 R>>/ExtGState<</GS0 6 0 R>>/ProcSet[/PDF/Text]>>/Contents 4 0 R`
    + `/Annots[${fieldObjects.map(({ num }) => `${num} 0 R`).join(' ')}]>>\nendobj\n`);
  entries.set(4, [1, out.length, 0]);
  out.push(`4 0 obj\n<</Filter/FlateDecode/Length 9 0 R>>stream\n`, content, '\nendstream\nendobj\n');
  entries.set(9, [1, out.length, 0]);
  out.push(`9 0 obj\n${content.length}\nendobj\n`);
  entries.set(streamNumber, [1, out.length, 0]);
  out.push(`${streamNumber} 0 obj\n<</Type/ObjStm/N ${packed.length}/First ${encoder.encode(header).length}/Filter/FlateDecode/Length ${objectStream.length}>>stream\n`,
    objectStream, '\nendstream\nendobj\n');
  const firstXref = out.length;
  entries.set(xrefNumber, [1, firstXref, 0]);
  out.push(...xrefStream(entries, xrefNumber + 1, '/Root 1 0 R', xrefNumber));
  out.push(`startxref\n${firstXref}\n%%EOF\n`);

  // Incremental update: a newer ExtGState replaces the packed one, as an edited agency file would carry.
  const update = new Map<number, [number, number, number]>();
  update.set(6, [1, out.length, 0]);
  out.push('6 0 obj\n<</Type/ExtGState/CA 1/ca 1/SA false>>\nendobj\n');
  const secondXref = out.length;
  update.set(xrefNumber + 1, [1, secondXref, 0]);
  out.push(...xrefStream(update, xrefNumber + 2, `/Root 1 0 R/Prev ${firstXref}`, xrefNumber + 1));
  out.push(`startxref\n${secondXref}\n%%EOF\n`);
  return out.bytes();
}

export function syntheticNoticeFormPdf(): Uint8Array {
  if (cached) return cached;
  cached = buildSyntheticNoticeFormPdf();
  return cached;
}

/**
 * Synthetic stand-in with an opaque full-page white background fill and text positioned close to top and bottom page
 * edges (6-10 pt from page bounds), sharing the exact published field geometry of `noticeToCustomerForm`.
 */
export function syntheticEdgeContentNoticeFormPdf(): Uint8Array {
  if (cachedEdge) return cachedEdge;
  cachedEdge = buildSyntheticNoticeFormPdf([
    'q 1 g 0 0 612 792 re f Q',
    'BT /F1 8 Tf 10 781 Td (EDGE-TOP-FORM-CONTENT) Tj ET',
    'BT /F1 8 Tf 10 6 Td (EDGE-BOTTOM-FORM-CONTENT) Tj ET',
  ]);
  return cachedEdge;
}

export const syntheticNoticeFormSha256 = () => createHash('sha256').update(syntheticNoticeFormPdf()).digest('hex');

/**
 * Pin the synthetic stand-in as the approved original for one test, restoring the real pin afterwards. Production code
 * never changes the pin; only tests, which cannot ship the agency file, swap it.
 */
export function pinSyntheticNoticeForm(t: { after(fn: () => void): void }, bytes: Uint8Array = syntheticNoticeFormPdf()) {
  const real = noticeToCustomerForm.sha256;
  const digest = createHash('sha256').update(bytes).digest('hex');
  noticeToCustomerForm.sha256 = digest;
  t.after(() => {
    noticeToCustomerForm.sha256 = real;
  });
  return { bytes, base64: Buffer.from(bytes).toString('base64'), sha256: digest };
}

/** Pin the synthetic stand-in for every test in the calling file. */
export function useSyntheticNoticeForm(hooks: { before(fn: () => void): void; after(fn: () => void): void }) {
  const real = noticeToCustomerForm.sha256;
  hooks.before(() => {
    noticeToCustomerForm.sha256 = syntheticNoticeFormSha256();
  });
  hooks.after(() => {
    noticeToCustomerForm.sha256 = real;
  });
}

/** Load the pinned synthetic stand-in through the supported intake. */
export function loadSyntheticNoticeForm(call: (name: string, input: Record<string, unknown>) => unknown) {
  const answer = call('documents.load_form', { form: noticeToCustomerForm.formNumber, bytesBase64: Buffer.from(syntheticNoticeFormPdf()).toString('base64') });
  if ((answer as { ok?: unknown } | null)?.ok === false) throw new Error(`documents.load_form failed: ${JSON.stringify(answer)}`);
  return answer;
}
