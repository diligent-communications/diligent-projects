import type { InvoiceFace } from '../billing/model.ts';
import { drawTaxLabel, formatMoney } from '../draws/model.ts';
import { sha256Hex } from '../draws/packet.ts';
import type { PaperDescription, PaperIdentity } from './paper.ts';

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

export function invoicePaper(face: InvoicePaperFace, voided = false): PaperDescription {
  const { number, seller, job, billTo, kind, drawNumber, packet, taxRateBps, subtotalCents, taxCents, totalCents } = face;
  const rows = face.lines.map(({ description, amountCents, taxable }) => ({
    description, amount: formatMoney(amountCents), taxable: kind === 'standalone' ? taxRateBps !== 0 : taxable === true,
  }));
  const taxable = rows.some((row) => row.taxable);
  const taxableCents = kind === 'standalone' ? subtotalCents : packet?.totals.taxableCents ??
    face.lines.reduce((cents, line) => cents + (line.taxable ? line.amountCents : 0), 0);
  const title = number ? `Invoice ${number}` : 'Draft invoice';
  return {
    layout: { name: 'invoice', version: 1 }, page: { size: 'letter', direction: 'upright' },
    letterhead: seller, title, shortName: title, subject: billTo?.name ?? '', blocks: [],
    ...(voided ? { mark: 'VOID' } : {}),
    invoice: {
      number, date: face.issueDate ? dateFormat.format(new Date(`${face.issueDate}T00:00:00Z`)) : '',
      sellerLines: [...linesOf(seller.address), [seller.phone, seller.email].filter(Boolean).join(' · '), seller.website ?? ''].filter(Boolean),
      ...(billTo ? { customer: { name: billTo.name, details: linesOf(billTo.billingAddress) } } : {}),
      ...(job ? { project: { name: job.jobId, details: [
        ...linesOf(job.siteLabel), ...(kind === 'draw' && drawNumber != null ? [`Draw: ${packet?.final ? 'Final ' : ''}Draw ${drawNumber}`] : []),
      ] } } : {}),
      rows, taxable, memo: face.memo,
      totals: {
        subtotal: formatMoney(subtotalCents),
        taxLabel: taxable && taxRateBps != null ? drawTaxLabel(taxRateBps, taxableCents, 'Sales tax') : 'Sales tax',
        tax: taxCents == null ? 'Not stated: tax rate missing' : formatMoney(taxCents),
        total: totalCents == null ? 'Withheld until the tax rate is entered' : formatMoney(totalCents),
      },
      ...(face.replacesNumber ? { replaces: `Replaces ${face.replacesNumber} (void)` } : {}),
    },
  };
}

export function invoicePaperIdentity(paper: PaperDescription): PaperIdentity {
  return { creationDate: '2000-01-01T00:00:00Z', id: sha256Hex(JSON.stringify(paper)).slice(0, 32).toUpperCase() };
}

export function invoicePaperFileName(number: string | null): string {
  return number ? `invoice-${number}.pdf` : 'draft-invoice.pdf';
}
