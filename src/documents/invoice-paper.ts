import { businessLetterhead, type InvoiceFace, type InvoiceLayoutVersion } from '../billing/model.ts';
import { drawTaxLabel, formatMoney } from '../draws/model.ts';
import { sha256Hex } from '../draws/packet.ts';
import { formatQuantity } from '../estimate/model.ts';
import type { PaperDescription, PaperDocumentBlock, PaperIdentity, PaperLayout, PaperText } from './paper.ts';
import type { PaperTextMode } from './paper-text.ts';

export const invoicePaperLayout = { name: 'invoice', version: 1 } as const satisfies PaperLayout;

export type InvoicePaperFace = Pick<InvoiceFace,
  'kind' | 'seller' | 'job' | 'lines' | 'memo' | 'subtotalCents' | 'taxRateBps' | 'replacesNumber' | 'drawNumber' | 'packet'> & {
  number: string | null;
  issueDate: string | null;
  billTo: Pick<InvoiceFace['billTo'], 'name' | 'billingAddress'> | null;
  taxCents: number | null;
  totalCents: number | null;
};

const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' });
// Trim only ASCII spaces, tabs, LF and CRLF so unsupported Unicode whitespace or bare CR reaches paper validation intact.
const trimAscii = (value: string) => value.replace(/^[ \t]+|[ \t]+$/g, '');
const trimAsciiBlock = (value: string) => value.replace(/^(?:\r\n|[ \t\n])+/, '').replace(/(?:\r\n|[ \t\n])+$/, '');
const linesOf = (value: string) => value.split(/\r?\n/).map(trimAscii).filter(Boolean);

/** Opt-in fallback text mode bound to each invoice layout version. */
export function invoiceTextMode(paper: Pick<PaperDescription, 'layout'>): PaperTextMode | undefined {
  return paper.layout.name === invoicePaperLayout.name && paper.layout.version === invoicePaperLayout.version
    ? 'latin-han-core-v1'
    : undefined;
}

export function invoicePaper(face: InvoicePaperFace, voided = false, version: InvoiceLayoutVersion = invoicePaperLayout.version): PaperDescription {
  if (version !== 1) throw new Error(`Unsupported invoice layout version ${String(version)}.`);
  // Project only printed letterhead fields so install-local registration details never enter invoice papers.
  const seller = businessLetterhead(face.seller);
  const { number, job, billTo, kind, drawNumber, packet, taxRateBps, subtotalCents, taxCents, totalCents } = face;
  const rows = face.lines.map(({ description, amountCents, taxable, quantityThousandths, unitPriceCents }) => ({
    text: description,
    value: formatMoney(amountCents),
    ...((kind === 'standalone' ? taxRateBps !== 0 : taxable === true) ? { suffix: 'T' } : {}),
    ...(kind === 'standalone' && quantityThousandths !== undefined && unitPriceCents !== undefined
      ? { details: [formatQuantity(quantityThousandths), formatMoney(unitPriceCents)] }
      : {}),
  }));
  const taxable = rows.some((row) => row.suffix);
  const taxableCents = kind === 'standalone' ? subtotalCents : packet?.totals.taxableCents ??
    face.lines.reduce((cents, line) => cents + (line.taxable ? line.amountCents : 0), 0);
  const title = number ? `Invoice ${number}` : 'Draft invoice';
  const heading = number ? 'INVOICE' : 'DRAFT INVOICE';
  const details = (name: string, values: readonly string[]): PaperText[] => [
    { text: name, face: 'bold' }, ...values.map((text): PaperText => ({ text, face: 'plain' })),
  ];
  const contact = [trimAscii(seller.phone), trimAscii(seller.email)].filter(Boolean).join(' · ');
  const website = seller.website ? trimAscii(seller.website) : '';
  const memo = trimAsciiBlock(face.memo);
  const blocks: PaperDocumentBlock[] = [
    {
      kind: 'document-heading',
      name: seller.name,
      title: heading,
      details: [...linesOf(seller.address), contact, website].filter(Boolean),
      fields: [
        { label: 'Invoice no.', text: number ?? 'Assigned when issued' },
        { label: 'Issue date', text: face.issueDate ? dateFormat.format(new Date(`${face.issueDate}T00:00:00Z`)) : '' },
      ],
      ...(!number ? { notice: 'DRAFT - not issued. This is not a request for payment.' } : {}),
    },
    {
      kind: 'paired-details',
      columns: [
        { label: 'BILL TO', lines: billTo ? details(billTo.name, linesOf(billTo.billingAddress)) : [] },
        ...(job ? [{
          label: 'PROJECT',
          lines: details(job.jobId, [
            ...linesOf(job.siteLabel),
            ...(kind === 'draw' && drawNumber != null ? [`Draw: ${packet?.final ? 'Final ' : ''}Draw ${drawNumber}`] : []),
          ]),
        }] : []),
      ],
    },
    {
      kind: 'headed-rows',
      textHeading: 'Description',
      valueHeading: 'Amount',
      ...(rows.some((row) => row.details) ? { detailColumns: [
        { heading: 'Qty', width: 88 },
        { heading: 'Unit price', width: 108 },
      ] } : {}),
      rows,
    },
    {
      kind: 'aligned-totals',
      rows: [
        { label: 'Subtotal', value: formatMoney(subtotalCents) },
        {
          label: taxable && taxRateBps != null ? drawTaxLabel(taxRateBps, taxableCents, 'Sales tax') : 'Sales tax',
          value: taxCents == null ? 'Not stated: tax rate missing' : formatMoney(taxCents),
        },
      ],
      total: {
        label: 'This invoice',
        value: totalCents == null ? 'Withheld until the tax rate is entered' : formatMoney(totalCents),
      },
      ...(taxable ? { note: 'T = taxable line. Line amounts are before tax.' } : {}),
    },
  ];
  if (memo) blocks.push({ kind: 'document-copy', heading: 'NOTES', text: memo });
  if (face.replacesNumber) blocks.push({ kind: 'document-copy', text: `Replaces ${face.replacesNumber} (void)` });
  return {
    layout: { name: invoicePaperLayout.name, version },
    page: { size: 'letter', direction: 'upright' },
    letterhead: seller,
    title,
    shortName: title,
    subject: billTo?.name ?? '',
    blocks: [],
    ...(voided ? { mark: 'VOID' } : {}),
    sections: [{
      kind: 'document',
      header: { label: seller.name, title: `${heading}${number ? ` ${number}` : ''} (continued)` },
      footer: { left: '', center: '', right: title },
      pagination: { prefix: 'Page ', separator: ' of ' },
      blocks,
    }],
  };
}

export function invoicePaperIdentity(paper: PaperDescription): PaperIdentity {
  return { creationDate: '2000-01-01T00:00:00Z', id: sha256Hex(JSON.stringify(paper)).slice(0, 32).toUpperCase() };
}

export function invoicePaperFileName(number: string | null): string {
  return number ? `invoice-${number}.pdf` : 'draft-invoice.pdf';
}
