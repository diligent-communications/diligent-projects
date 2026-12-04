import { formatMoney } from '../draws/model.ts';
import { wordingField } from '../billing/wording-fields.ts';
import type { BusinessLetterhead } from '../billing/model.ts';
import { paperTextHelpers, type PaperCommand } from './paper-frame.ts';
import type { Slots } from './wording.ts';
import type { PaperLogo } from './paper.ts';

export const progressWaiverLayout = { name: 'unconditional-progress-waiver', version: 1 } as const;

export type ProgressWaiverFacts = {
  payer: string;
  propertyOwner: string;
  amountCents: number;
  throughDate: string;
  executionDate: string;
  claimant: string;
  signer: string;
  signerTitle: string;
  projectName: string;
  projectAddress: string;
};

export type ProgressWaiverSelection = {
  invoiceId: string;
  jobId: string;
  drawId: string;
  baseRevision: number;
  drawRevision: number;
  faceDigest: string;
  packetDigest: string;
  invoiceSha256: string;
  packetSha256: string;
};

export type KeptProgressWaiver = {
  selection: ProgressWaiverSelection;
  facts: ProgressWaiverFacts;
  wordingSha256: string;
  receipt?: { documentId: string; sha256: string };
  paper: { sha256: string; previewSha256: string };
};

export type ProgressWaiverOffer = {
  selection: ProgressWaiverSelection;
  invoiceNumber: string;
  amountCents: number;
  wording: { status: 'missing' | 'sample' | 'ready'; sha256: string | null };
  defaults: Pick<ProgressWaiverFacts, 'claimant' | 'signer' | 'signerTitle' | 'projectAddress'>;
  receipts: { id: string; name: string; sha256: string }[];
};

const fromLeft = 28;
const toRight = 584;
const bodyWidth = toRight - fromLeft;
const text = paperTextHelpers('latin-han-core-v1');
const formatDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' });
const day = (value: string) => formatDate.format(new Date(value + 'T00:00:00Z'));

export class ProgressWaiverLayoutError extends Error {
  readonly field: string;

  constructor(field: string) {
    super('A field does not fit the approved one-page waiver.');
    this.field = field;
  }
}

/** The approved standalone map uses fixed recap, execution and signature positions. Never push them onto another page. */
export function frameProgressWaiver(
  facts: ProgressWaiverFacts, slots: Slots, business: BusinessLetterhead, invoiceNumber: string, drawNumber: number, logo?: PaperLogo,
) {
  const { payer, propertyOwner, claimant, amountCents, projectName, projectAddress, throughDate, executionDate } = facts;
  const fields: Record<string, string> = {
    business: claimant, customer: payer, jobSite: projectAddress, invoiceNumber, drawNumber: String(drawNumber),
    amount: formatMoney(amountCents), throughDate: day(throughDate),
  };
  const fill = (value: string) => value.replace(wordingField, (token, name: string) => Object.hasOwn(fields, name) ? fields[name]! : token);
  const commands: PaperCommand[] = [];
  function line(value: string, x: number, y: number, size: number, available: number, field: string,
    style: { align?: 'center' | 'right'; bold?: boolean; muted?: boolean } = {}) {
    const face = style.bold ? 'bold' : 'plain';
    if (text.measure(value, size, face, field) > available) throw new ProgressWaiverLayoutError(field);
    commands.push({ kind: 'text', value, x, y, size, face, ink: style.muted ? 'muted' : 'dark',
      center: style.align === 'center', right: style.align === 'right' });
  }
  function rule(x: number, y: number, width: number, signature = false) {
    commands.push({ kind: 'rule', x, y, width, ink: signature ? 'dark' : 'rule', weight: signature ? 0.7 : 0.5 });
  }
  function label(name: string, x: number, y: number) {
    line(name, x, y, 7, bodyWidth, name, { muted: true, bold: true });
  }
  function fit(value: string, x: number, y: number, available: number, field: string) {
    const size = text.fit(value, available, 9, 'plain', field);
    if (size < 7) throw new ProgressWaiverLayoutError(field);
    line(value, x, y, size, available, field);
  }

  if (logo) {
    const scale = Math.min(146 / logo.width, 34 / logo.height);
    commands.push({ kind: 'logo', logo, x: fromLeft, y: 20, width: logo.width * scale, height: logo.height * scale });
  } else {
    line(claimant, fromLeft, 38, 14, 330, 'claimant', { bold: true });
  }
  if (business.address) fit(business.address.replace(/\s+/g, ' '), fromLeft, 63, 330, 'businessAddress');
  line('Draw ' + drawNumber + ' · ' + invoiceNumber, toRight, 37, 8, 220, 'invoiceNumber', { align: 'right', muted: true });
  rule(fromLeft, 71, bodyWidth);
  line(fill(slots.title?.trim() || 'Unconditional Progress Waiver'), 306, 94, 13, bodyWidth, 'title', { align: 'center', bold: true });
  if (slots.citation?.trim()) line(fill(slots.citation.trim()), 306, 110, 8, bodyWidth, 'citation', { align: 'center', muted: true });

  let base = 133;
  const body = fill(slots.body);
  for (const paragraph of body.trim().split(/\r?\n/)) {
    for (const part of text.wrap(paragraph, bodyWidth, 9, 'plain', 'body')) {
      if (base > 399) throw new ProgressWaiverLayoutError('body');
      line(part, fromLeft, base, 9, bodyWidth, 'body');
      base += 12;
    }
    if (!paragraph.trim()) base += 5;
  }
  if (slots.note?.trim()) {
    for (const part of text.wrap(fill(slots.note), bodyWidth, 8, 'plain', 'note')) {
      if (base > 411) throw new ProgressWaiverLayoutError('note');
      line(part, fromLeft, base, 8, bodyWidth, 'note');
      base += 10;
    }
  }

  rule(fromLeft, 423.4, bodyWidth);
  label('AMOUNT OF CHECK', 28, 439.4);
  fit(formatMoney(amountCents), 146, 439.4, 170, 'amountCents');
  label('YOUR CUSTOMER', 328, 439.4);
  fit(payer, 406, 439.4, 178, 'payer');
  label('OWNER', 28, 454.4);
  fit(propertyOwner, 146, 454.4, 170, 'propertyOwner');
  label('THROUGH', 328, 454.4);
  fit(day(throughDate), 406, 454.4, 178, 'throughDate');
  label('PROJECT NAME AND ADDRESS', 28, 469.4);
  fit(projectName + ' / ' + projectAddress, 146, 469.4, 438, 'project');
  label('Dated:', 28, 490.4);
  fit(day(executionDate), 64, 490.4, 240, 'executionDate');
  label('Company name', 28, 508.4);
  fit(claimant, 120, 508.4, 464, 'claimant');
  label('By:', 28, 524.4);
  rule(56, 536.4, 528, true);
  fit(facts.signer, 56, 548.4, 528, 'signer');
  rule(28, 570.4, 300, true);
  label('Title', 28, 581.4);
  if (facts.signerTitle) fit(facts.signerTitle, 56, 581.4, 272, 'signerTitle');
  rule(28, 768, bodyWidth);
  line(invoiceNumber, 28, 780, 8, 240, 'invoiceNumber', { muted: true });
  line('Page 1 of 1', 584, 780, 8, 140, 'page number', { align: 'right', muted: true });
  const pages = [commands];
  text.position(pages);
  return { width: 612, height: 792, pages };
}
