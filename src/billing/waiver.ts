import { formatMoney } from '../draws/model.ts';
import type { InvoiceFace } from './model.ts';
import { sampleWordingNotice, unknownWordingField, wordingField } from './wording-fields.ts';

export type WaiverKind = 'conditional_progress' | 'conditional_final';
type WaiverPreview = { title?: string; sample: boolean };

export type WaiverSettings = {
  progressText: string;
  finalText: string;
  signerName: string;
  signerTitle: string;
  enabled?: boolean;
  progress?: WaiverPreview;
  final?: WaiverPreview;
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

export function unknownWaiverField(text: string): string | undefined {
  return unknownWordingField(text, waiverFields, 'waiver_text_invalid')?.field;
}

export function buildDrawWaiver(face: InvoiceFace, settings: WaiverSettings): InvoiceWaiver | undefined {
  const isFinal = face.packet?.final === true;
  const kind = isFinal ? 'conditional_final' : 'conditional_progress';
  const text = isFinal ? settings.finalText : settings.progressText;
  const paper = isFinal ? settings.final : settings.progress;
  if (!text.trim() || (settings.enabled === false && !paper?.sample)) return undefined;

  const fields: Record<(typeof waiverFields)[number], string> = {
    business: face.seller.name,
    customer: face.billTo.name,
    jobSite: face.job?.siteLabel ?? '',
    invoiceNumber: face.number,
    drawNumber: String(face.drawNumber ?? ''),
    amount: formatMoney(face.totalCents),
    throughDate: face.issueDate,
  };
  const fill = (wording: string) => wording.replace(wordingField, (token, field: keyof typeof fields) => Object.hasOwn(fields, field) ? fields[field] : token);
  const title = paper?.title?.trim() ? fill(paper.title) : isFinal ? 'Conditional Final Waiver' : 'Conditional Progress Waiver';
  return {
    kind,
    title: paper?.sample ? `${sampleWordingNotice}\n${title}` : title,
    body: fill(text),
    amountCents: face.totalCents,
    throughDate: face.issueDate,
    claimant: fields.business,
    customer: fields.customer,
    jobSite: fields.jobSite,
    signerName: settings.signerName,
    signerTitle: settings.signerTitle,
  };
}
