import { UnsupportedPaperText, winAnsiExtended } from './paper-text.ts';
import type { PdfFormField } from './pdf-page-import.ts';

/**
 * The approved Washington L&I Notice to Customer (form F625-030-000), used as the agency's own page in the kept
 * contract. The original PDF is never shipped in this repository: an install loads its own verified copy, and the
 * page is carried unchanged with only the designated fields drawn in.
 */
export type ApprovedForm = {
  id: string;
  formNumber: string;
  revision: string;
  title: string;
  publisher: string;
  sourceUrl: string;
  /** SHA-256 of the exact approved original. */
  sha256: string;
  box: [number, number, number, number];
  /** Fields the contract fills, keyed by the contract fact that fills them. */
  fill: Record<NoticeFormFact, readonly string[]>;
  /** Fields left blank for the customer at signing. They must exist, and nothing is drawn in them. */
  customer: readonly string[];
  /** Every field of the original, with its type and widget rectangle, as published. */
  fields: readonly Pick<PdfFormField, 'name' | 'type' | 'rect'>[];
};

export type NoticeFormFact = 'businessName' | 'registrationNumber' | 'registrationExpiration' | 'bondOrDeposit';

export const noticeToCustomerForm: ApprovedForm = {
  id: 'wa-lni-notice-to-customer',
  formNumber: 'F625-030-000',
  revision: '12-2015',
  title: 'Notice to Customer',
  publisher: 'Washington State Department of Labor & Industries',
  sourceUrl: 'https://www.lni.wa.gov/forms-publications/F625-030-000.pdf',
  sha256: '70dc3e0ac9fe5ed53c748d61b62ef592e930f3ae1864faef281e2d60fdf6e37c',
  box: [0, 0, 612, 792],
  fill: {
    businessName: ['Business Name'],
    registrationNumber: ['Registration Number'],
    registrationExpiration: ["Expiration of Contractor's Registration"],
    // The bond or deposit amount appears twice on the original; both are filled from the same figure.
    bondOrDeposit: ['State Bond or Deposit Amount', 'State Bond or Deposit to Pay Valid Claims Up To'],
  },
  customer: ['Day', 'Month', 'Year'],
  fields: [
    { name: 'Business Name', type: 'Tx', rect: [129.84, 675.48, 581.52, 693.48] },
    { name: 'Registration Number', type: 'Tx', rect: [395.04, 637.28, 572.4, 655.28] },
    { name: 'State Bond or Deposit Amount', type: 'Tx', rect: [267.24, 618.32, 389.4, 636.32] },
    { name: "Expiration of Contractor's Registration", type: 'Tx', rect: [403.56, 580.4, 568.56, 598.4] },
    { name: 'State Bond or Deposit to Pay Valid Claims Up To', type: 'Tx', rect: [297.84, 494.12, 444.48, 512.12] },
    { name: 'Day', type: 'Tx', rect: [93.84, 174.24, 214.32, 192.24] },
    { name: 'Month', type: 'Tx', rect: [260.28, 174.24, 414.12, 192.24] },
    { name: 'Year', type: 'Tx', rect: [482.503, 174.452, 576.168, 198.212] },
    { name: 'Reset', type: 'Btn', rect: [495.204, 17.7127, 574.318, 47.4597] },
  ],
};

/** The install's copy of an approved form, as checked when it is read. */
export type ApprovedFormState =
  | { state: 'verified'; sha256: string }
  | { state: 'missing' }
  | { state: 'unverified'; sha256: string }
  | { state: 'unreadable'; reason: string };

export function approvedFormName(form: ApprovedForm) {
  return `Washington L&I ${form.title} form ${form.formNumber}`;
}

/** The readiness issue for an install copy that cannot be used, or undefined when it is verified. */
export function approvedFormIssue(form: ApprovedForm, state: ApprovedFormState): string | undefined {
  const name = approvedFormName(form);
  switch (state.state) {
    case 'verified': return undefined;
    case 'missing': return `${name} is not loaded in this install.`;
    case 'unverified': return `${name} in this install does not match the approved original.`;
    case 'unreadable': return `${name} in this install could not be read.`;
  }
}

/** Filled field values frozen into a kept contract, in the original's field order. */
export type NoticeFormFill = {
  form: string;
  revision: string;
  sha256: string;
  fields: { name: string; value: string }[];
};

export function noticeFormFill(form: ApprovedForm, facts: Record<NoticeFormFact, string>): NoticeFormFill {
  const values = new Map<string, string>();
  for (const fact of Object.keys(form.fill) as NoticeFormFact[]) {
    for (const name of form.fill[fact]) values.set(name, facts[fact].trim());
  }
  return {
    form: form.formNumber,
    revision: form.revision,
    sha256: form.sha256,
    fields: form.fields.filter((field) => values.has(field.name)).map((field) => ({ name: field.name, value: values.get(field.name)! })),
  };
}

// Times-Roman advance widths (thousandths of an em) for WinAnsi 32-126, from the standard Adobe metrics. The form's
// text fields use /TiRo 12, the same face as the writer's standard 'times' font.
const timesRoman = [
  250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500,
  500, 500, 278, 278, 564, 564, 564, 444, 921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
  556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500, 333, 444, 500, 444, 500, 444, 333, 500,
  500, 278, 278, 500, 278, 778, 500, 500, 500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
];
// Times-Roman widths for the printable WinAnsi characters beyond ASCII, in the order of winAnsiExtended, from the same metrics.
const timesRomanExtended = [
  500, 333, 500, 444, 1000, 500, 500, 333, 1000, 556, 333, 889, 611, 333, 333, 444, 444, 350, 500, 1000, 333, 980, 389, 333,
  722, 444, 722, 333, 500, 500, 500, 500, 200, 500, 333, 760, 276, 500, 564, 760, 333, 400, 564, 300, 300, 333, 500, 453,
  250, 333, 300, 310, 500, 750, 750, 750, 444, 722, 722, 722, 722, 722, 722, 889, 667, 611, 611, 611, 611, 333, 333, 333,
  333, 722, 722, 722, 722, 722, 722, 722, 564, 722, 722, 722, 722, 722, 722, 556, 500, 444, 444, 444, 444, 444, 444, 667,
  444, 444, 444, 444, 444, 278, 278, 278, 278, 500, 500, 500, 500, 500, 500, 500, 564, 500, 500, 500, 500, 500, 500, 500,
  500,
];
const timesAscent = 683;
const timesDescent = 217;
const fieldPadding = 2;
const fullSize = 12;
const smallestSize = 7;

export function measureTimesRoman(value: string, size: number, field?: string) {
  let units = 0;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    // The field's standard Times-Roman prints WinAnsi: ASCII and the characters of winAnsiExtended. Anything else is refused.
    const advance = code >= 32 && code <= 126 ? timesRoman[code - 32] : timesRomanExtended[winAnsiExtended.indexOf(char)];
    if (advance === undefined) throw new UnsupportedPaperText(char, field);
    units += advance;
  }
  return (units * size) / 1000;
}

export type NoticeFormText = { name: string; value: string; x: number; y: number; size: number };

/**
 * Place each filled value the way a viewer draws a single-line text field: left aligned two points inside the widget
 * and centred vertically, at the field's 12 pt Times-Roman, reduced only as far as needed to fit the widget.
 * Coordinates are top-down page points like every other paper command.
 */
export function placeNoticeFormText(form: ApprovedForm, fill: NoticeFormFill): NoticeFormText[] {
  const height = form.box[3];
  return fill.fields.map(({ name, value }) => {
    const field = form.fields.find((candidate) => candidate.name === name);
    if (!field) throw new Error(`${form.formNumber} has no field named ${name}.`);
    const [x1, y1, x2, y2] = field.rect;
    const room = x2 - x1 - fieldPadding * 2;
    let size = fullSize;
    while (value && measureTimesRoman(value, size, name) > room) {
      size -= 0.5;
      if (size < smallestSize) throw new NoticeFormValueTooLong(form, name, value);
    }
    const baseline = y1 + (y2 - y1 - ((timesAscent + timesDescent) * size) / 1000) / 2 + (timesDescent * size) / 1000;
    return { name, value, x: Math.round((x1 + fieldPadding) * 100) / 100, y: Math.round((height - baseline) * 100) / 100, size };
  });
}

export class NoticeFormValueTooLong extends Error {
  readonly field: string;

  constructor(form: ApprovedForm, field: string, value: string) {
    super(`${value} does not fit the "${field}" field of form ${form.formNumber}.`);
    this.name = 'NoticeFormValueTooLong';
    this.field = field;
  }
}

/** Refuse an install copy whose page or fields differ from the approved original's published shape. */
export function checkApprovedFormShape(form: ApprovedForm, page: { box: number[]; fields: readonly PdfFormField[] }) {
  if (page.box.some((value, index) => Math.abs(value - form.box[index]!) > 0.001)) {
    return `The page is ${page.box[2]} by ${page.box[3]} points, not US Letter.`;
  }
  if (page.fields.length !== form.fields.length) return `The form has ${page.fields.length} fields, not ${form.fields.length}.`;
  for (const expected of form.fields) {
    const found = page.fields.find((field) => field.name === expected.name);
    if (!found) return `The form has no "${expected.name}" field.`;
    if (found.type !== expected.type) return `The "${expected.name}" field is not a ${expected.type} field.`;
    if (found.rect.some((value, index) => Math.abs(value - expected.rect[index]!) > 0.01)) return `The "${expected.name}" field has moved.`;
  }
  return undefined;
}
