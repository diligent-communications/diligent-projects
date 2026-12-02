import { formatMoney } from '../draws/model.ts';
import type { BusinessSigner, InvoiceFace } from './model.ts';
import type { PaperText } from '../documents/paper.ts';
import type { Slots } from '../documents/wording.ts';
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
  paper?: { citation?: string; note?: string; copy: PaperText[] };
};

export const defaultWaivers: WaiverSettings = { progressText: '', finalText: '', signerName: '', signerTitle: '' };
export const waiverTextLimit = 8000;
export const waiverFields = ['business', 'customer', 'jobSite', 'invoiceNumber', 'drawNumber', 'amount', 'throughDate'] as const;

export function unknownWaiverField(text: string): string | undefined {
  return unknownWordingField(text, waiverFields, 'waiver_text_invalid')?.field;
}

export function buildDrawWaiver(face: InvoiceFace, settings: WaiverSettings, signer: BusinessSigner, packetSlots?: Slots): InvoiceWaiver | undefined {
  const isFinal = face.packet?.final === true;
  const kind = isFinal ? 'conditional_final' : 'conditional_progress';
  const text = isFinal ? settings.finalText : settings.progressText;
  const paper = isFinal ? settings.final : settings.progress;
  if (settings.enabled === false || !text.trim()) return undefined;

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
  let packet: InvoiceWaiver['paper'];
  if (packetSlots) {
    const copy: PaperText[] = [];
    let end = 0;
    for (const match of text.matchAll(wordingField)) {
      const start = match.index!;
      if (start > end) copy.push({ text: text.slice(end, start), face: 'plain' });
      const longDate = match[1] === 'throughDate'
        ? new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${face.issueDate}T00:00:00Z`))
        : null;
      copy.push({ text: longDate ?? fill(match[0]), face: 'bold' });
      end = start + match[0].length;
    }
    if (end < text.length) copy.push({ text: text.slice(end), face: 'plain' });
    packet = { copy, ...(packetSlots.citation?.trim() ? { citation: fill(packetSlots.citation.trim()) } : {}),
      ...(packetSlots.note?.trim() ? { note: fill(packetSlots.note.trim()) } : {}) };
  }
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
    signerName: signer.signerName,
    signerTitle: signer.signerTitle,
    ...(packet ? { paper: packet } : {}),
  };
}
