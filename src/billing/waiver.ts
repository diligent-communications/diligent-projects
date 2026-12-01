import { formatMoney } from '../draws/model.ts';
import type { InvoiceFace } from './model.ts';

export type WaiverKind = 'conditional_progress' | 'conditional_final';

export type WaiverSettings = {
  progressText: string;
  finalText: string;
  signerName: string;
  signerTitle: string;
};

export type InvoiceWaiver = {
  kind: WaiverKind;
  title: string;
  body: string;
  amountCents: number;
  throughDate: string;
  claimant: string;
  customer: string;
  jobSite: string;
  signerName: string;
  signerTitle: string;
};

export const defaultWaivers: WaiverSettings = { progressText: '', finalText: '', signerName: '', signerTitle: '' };
export const waiverTextLimit = 8000;
export const waiverSignerLimit = 200;
export const waiverFields = ['business', 'customer', 'jobSite', 'invoiceNumber', 'drawNumber', 'amount', 'throughDate'] as const;

const placeholder = /\{([^{}\r\n]*)\}/g;

export function unknownWaiverField(text: string): string | undefined {
  for (const [, field] of text.matchAll(placeholder)) {
    if (!waiverFields.some((known) => known === field)) return field;
  }
}

function drawWaiverKind(): WaiverKind {
  return 'conditional_progress';
}

export function buildDrawWaiver(face: InvoiceFace, settings: WaiverSettings): InvoiceWaiver | undefined {
  const kind = drawWaiverKind();
  const text = kind === 'conditional_progress' ? settings.progressText : settings.finalText;
  if (!text.trim()) return undefined;

  const fields: Record<(typeof waiverFields)[number], string> = {
    business: face.seller.name,
    customer: face.billTo.name,
    jobSite: face.job?.siteLabel ?? '',
    invoiceNumber: face.number,
    drawNumber: String(face.drawNumber ?? ''),
    amount: formatMoney(face.totalCents),
    throughDate: face.issueDate,
  };
  return {
    kind,
    title: kind === 'conditional_progress' ? 'Conditional Progress Waiver' : 'Conditional Final Waiver',
    body: text.replace(placeholder, (token, field: keyof typeof fields) => Object.hasOwn(fields, field) ? fields[field] : token),
    amountCents: face.totalCents,
    throughDate: face.issueDate,
    claimant: fields.business,
    customer: fields.customer,
    jobSite: fields.jobSite,
    signerName: settings.signerName,
    signerTitle: settings.signerTitle,
  };
}
