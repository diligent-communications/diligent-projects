/**
 * Text the Billing screens print, kept pure so it is tested without a browser. Money is integer cents; a missing
 * tax rate is missing, never "$0.00".
 */
import { formatMoney } from '../draws/model.ts';
import type { InvoiceKind, InvoiceStatus } from './model.ts';

export { formatMoney };

/** The tax-rate text: 825 → "8.25%", 800 → "8%". */
export function taxRateText(bps: number): string {
  const whole = Math.trunc(bps / 100);
  const fraction = bps % 100;
  if (fraction === 0) return `${whole}%`;
  return `${whole}.${String(fraction).padStart(2, '0').replace(/0$/, '')}%`;
}

/** Text in the Tax % field for a rate, empty when not chosen. */
export function taxRateInputText(bps: number | null): string {
  return bps === null ? '' : taxRateText(bps).replace('%', '');
}

/** Dollars typed in an amount field, for a saved line: "1250.00". */
export function amountInputText(cents: number): string {
  return `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

export type TotalsRow = { key: 'subtotal' | 'tax' | 'total'; label: string; value: string; missing: boolean };

/**
 * The totals block of a draft or a face. With no tax rate chosen, Tax says "Choose tax rate" and the total is
 * withheld: neither shows a zero.
 */
export function totalsRows(totals: { subtotalCents: number; taxRateBps: number | null; taxCents: number | null; totalCents: number | null }): TotalsRow[] {
  const taxMissing = totals.taxRateBps === null || totals.taxCents === null || totals.totalCents === null;
  return [
    { key: 'subtotal', label: 'Subtotal', value: formatMoney(totals.subtotalCents), missing: false },
    taxMissing
      ? { key: 'tax', label: 'Tax', value: 'Choose tax rate', missing: true }
      : { key: 'tax', label: `Tax (${taxRateText(totals.taxRateBps as number)})`, value: formatMoney(totals.taxCents), missing: false },
    { key: 'total', label: 'This invoice', value: taxMissing ? '—' : formatMoney(totals.totalCents), missing: taxMissing },
  ];
}

export function statusText(status: InvoiceStatus): string {
  if (status === 'draft') return 'Draft';
  if (status === 'issued') return 'Issued';
  return 'Void';
}

/** The business day of an ISO time, in the viewer's time zone: "2026-11-30". */
export function dayOf(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Invoice prefix plus a sequence padded to 4 digits, as Settings shows it while typing. */
export function nextNumberPreview(prefix: string, nextNumber: number): string {
  return `${prefix}${String(nextNumber).padStart(4, '0')}`;
}

/** The short fingerprint printed in the face footer. */
export function fingerprintText(digest: string): string {
  return digest.slice(0, 12);
}

/** What the register's For column says: "Draw 2 · SYN-JOB-1" for a Draw invoice, the job reference for a standalone one. */
export function forText(row: { kind: InvoiceKind; jobId: string | null; drawNumber?: number | null; final?: boolean }): string {
  if (row.kind === 'draw' && row.drawNumber != null) {
    const draw = `${row.final ? 'Final Draw' : 'Draw'} ${row.drawNumber}`;
    return row.jobId ? `${draw} · ${row.jobId}` : draw;
  }
  return row.jobId ?? '';
}
