import type { InvoiceFace, InvoiceLayoutVersion } from '../billing/model.ts';
import { drawTaxLabel, formatMoney } from '../draws/model.ts';
import { sha256Hex } from '../draws/packet.ts';
import type { PaperDescription, PaperFlowBlock, PaperIdentity, PaperText } from './paper.ts';

export type InvoicePaperFace = Pick<InvoiceFace,
  'kind' | 'seller' | 'job' | 'lines' | 'memo' | 'subtotalCents' | 'taxRateBps' | 'replacesNumber' | 'drawNumber' | 'packet'> & {
  number: string | null;
  issueDate: string | null;
  billTo: Pick<InvoiceFace['billTo'], 'name' | 'billingAddress'> | null;
  taxCents: number | null;
  totalCents: number | null;
};

const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' });
const linesOf = (value: string) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

export function invoicePaper(face: InvoicePaperFace, voided = false, version: InvoiceLayoutVersion = 2): PaperDescription {
  const { number, seller, job, billTo, kind, drawNumber, packet, taxRateBps, subtotalCents, taxCents, totalCents } = face;
  const rows = face.lines.map(({ description, amountCents, taxable }) => ({
    description, amount: formatMoney(amountCents), taxable: kind === 'standalone' ? taxRateBps !== 0 : taxable === true,
  }));
  const taxable = rows.some((row) => row.taxable);
  const taxableCents = kind === 'standalone' ? subtotalCents : packet?.totals.taxableCents ??
    face.lines.reduce((cents, line) => cents + (line.taxable ? line.amountCents : 0), 0);
  const title = number ? `Invoice ${number}` : 'Draft invoice';
  const heading = number ? 'INVOICE' : 'DRAFT INVOICE';
  const details = (name: string, values: readonly string[]): PaperText[] => [
    { text: name, face: 'bold' }, ...values.map((text): PaperText => ({ text, face: 'plain' })),
  ];
  const blocks: PaperFlowBlock[] = [
    { kind: 'document-heading', name: seller.name, title: heading,
      details: [...linesOf(seller.address), [seller.phone, seller.email].filter(Boolean).join(' · '), seller.website ?? ''].filter(Boolean),
      fields: [
        { label: 'Invoice no.', text: number ?? 'Assigned when issued' },
        { label: 'Issue date', text: face.issueDate ? dateFormat.format(new Date(`${face.issueDate}T00:00:00Z`)) : '' },
      ],
      ...(!number ? { notice: 'DRAFT - not issued. This is not a request for payment.' } : {}),
    },
    { kind: 'paired-details', columns: [
      { label: 'BILL TO', lines: billTo ? details(billTo.name, linesOf(billTo.billingAddress)) : [] },
      ...(job ? [{ label: 'PROJECT', lines: details(job.jobId, [
        ...linesOf(job.siteLabel), ...(kind === 'draw' && drawNumber != null ? [`Draw: ${packet?.final ? 'Final ' : ''}Draw ${drawNumber}`] : []),
      ]) }] : []),
    ] },
    { kind: 'headed-rows', textHeading: 'Description', valueHeading: 'Amount',
      rows: rows.map(({ description, amount, taxable }) => ({ text: description, value: amount, ...(taxable ? { suffix: 'T' } : {}) })) },
    { kind: 'aligned-totals', rows: [
      { label: 'Subtotal', value: formatMoney(subtotalCents) },
      { label: taxable && taxRateBps != null ? drawTaxLabel(taxRateBps, taxableCents, 'Sales tax') : 'Sales tax',
        value: taxCents == null ? 'Not stated: tax rate missing' : formatMoney(taxCents) },
    ], total: { label: 'This invoice', value: totalCents == null ? 'Withheld until the tax rate is entered' : formatMoney(totalCents) },
    ...(taxable ? { note: 'T = taxable line. Line amounts are before tax.' } : {}) },
  ];
  if (face.memo.trim()) blocks.push({ kind: 'flow-copy', heading: 'NOTES', text: face.memo.trim() });
  if (face.replacesNumber) blocks.push({ kind: 'flow-copy', text: `Replaces ${face.replacesNumber} (void)` });
  return {
    layout: { name: 'invoice', version }, page: { size: 'letter', direction: 'upright' },
    letterhead: seller, title, shortName: title, subject: billTo?.name ?? '', blocks: [],
    ...(voided ? { mark: 'VOID' } : {}),
    sections: [{ kind: 'flow', continuation: { left: seller.name, right: `${heading}${number ? ` ${number}` : ''} (continued)` },
      footer: { title, pagination: { prefix: 'Page ', separator: ' of ' } }, blocks }],
  };
}

export function invoicePaperIdentity(paper: PaperDescription): PaperIdentity {
  return { creationDate: '2000-01-01T00:00:00Z', id: sha256Hex(JSON.stringify(paper)).slice(0, 32).toUpperCase() };
}

export function invoicePaperFileName(number: string | null): string {
  return number ? `invoice-${number}.pdf` : 'draft-invoice.pdf';
}
