import type { jsPDF } from 'jspdf';
import type { Business } from '../billing/model.ts';
import type { InvoiceWaiver } from '../billing/waiver.ts';
import { scheduleImpactText } from '../draws/change-orders.ts';
import { DrawsError, formatMoney, type DrawPaperFacts } from '../draws/model.ts';
import { operativeContractLabel, ownerContractLabel, workingDrawAllocationLabel } from '../draws/owner-items.ts';
import { billedChangeOrders, sha256Hex, type DrawPacketView } from '../draws/packet.ts';
import { frameDrawPacketPaper, paperFallbackFaces } from './paper-frame.ts';
import type { FixedTableColumn, PaperDescription, PaperIdentity, PaperLogo, PaperSection, PaperText } from './paper.ts';
import type { PaperFallbackFont, PaperTextMode, UnsupportedPaperText } from './paper-text.ts';
import { renderPaperFrame } from './render-paper.ts';

export const drawPaperLayout = { name: 'draw-packet', version: 1 } as const;
const layout = drawPaperLayout;

/** Opt-in fallback text mode bound to the Draw packet layout version. */
export function drawPaperTextMode(paper: Pick<PaperDescription, 'layout'>): PaperTextMode | undefined {
  return paper.layout.name === drawPaperLayout.name && paper.layout.version === drawPaperLayout.version
    ? 'latin-han-core-v1'
    : undefined;
}

/** Actionable user-facing message when a Draw packet contains a Unicode scalar outside the approved font assets. */
export function drawPaperUnsupportedTextMessage(error: UnsupportedPaperText): string {
  const hex = error.codePoint.toString(16).toUpperCase().padStart(4, '0');
  return `The Draw packet PDF cannot print Unicode U+${hex}. The source text is still saved.`;
}
const columns: FixedTableColumn[] = [
  { heading: 'SCOPE OF WORK', width: 226, kind: 'text' },
  ...['CONTRACT', 'PREVIOUS', 'THIS DRAW', 'REMAINING', 'PROJECTED', 'VARIANCE'].map((heading) => ({
    heading, width: 55, kind: 'money' as const, bold: heading === 'THIS DRAW',
  })),
];
const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' });

export function drawPaper(packet: DrawPacketView, business: Business, logo?: PaperLogo, waiver?: InvoiceWaiver): PaperDescription {
  if (packet.schema !== 'draw-packet/v2' || !packet.paper) {
    if (!packet.issueDate) throw new DrawsError('estimate_tax_inclusive_required');
    throw new Error('This Draw has no PDF layout.');
  }
  const { cover, sections, totals, authorization, changeOrderAuthorization } = packet.paper;
  const draft = !packet.issueDate;
  const drawName = `${draft ? 'DRAFT ' : ''}${packet.final ? 'Final ' : ''}Draw ${packet.drawNumber}`;
  const date = draft ? 'Not issued' : dateFormat.format(new Date(`${packet.issueDate}T00:00:00Z`));
  const billed = sections.flatMap(({ rows }) => rows.filter(({ values }) => values[2] !== 0));
  const omitted = cover.rowCount - 8;
  const percent = cover.billedTenths == null ? null : (cover.billedTenths / 10).toFixed(1);
  const split = packet.final ? finalBalanceSplit(packet) : null;
  const footer = { left: business.name, center: `${packet.jobLabel}  •  ${drawName}` };
  const signer = business.signerName.trim();
  const signatureLines = [
    { label: 'Customer signature / printed name' },
    { label: 'Contractor signature / printed name', ...(signer ? { name: signer, date } : {}) },
  ];
  const overview = packet.paper.overview?.trim().slice(0, 1000).replace(/\s+/g, ' ');
  const adjusted = packet.ownerAdjustments;
  const allocationLabel = adjusted ? workingDrawAllocationLabel : 'Approved contract';
  const orders = billedChangeOrders(packet.changeOrders);
  const orderNames = orders.map(({ number }) => `Change Order ${number}`);
  const attachment = orders.length > 0
    ? `${orderNames.join(', ')} ${orders.length === 1 ? 'is' : 'are'} attached to this packet.`
    : undefined;
  const orderPages = orders.map((order, index): PaperSection => ({
    kind: 'page',
    header: {
      label: 'CHANGE ORDER', title: orderNames[index]!, compactRule: true,
      ...(draft ? { detail: { text: 'DRAFT NOT FOR SIGNATURE', face: 'bold' } } : {}),
    },
    footer: { ...footer, right: orderNames[index] },
    blocks: [
      { kind: 'facing-values', left: { label: 'PROJECT', value: packet.jobLabel },
        right: { label: 'Included with', value: drawName, detail: date }, rightSize: 13, advance: 68 },
      { kind: 'metric-boxes', height: 46, advance: 57, entries: [
        { label: 'PRICE CHANGE', value: formatMoney(order.approvedCents), size: 14 },
        { label: 'SCHEDULE IMPACT', value: scheduleImpactText(order.scheduleImpactDays), size: 14 },
        { label: 'STATUS', value: 'Approved' },
      ] },
      { kind: 'titled-copy', heading: 'What changed', title: order.description,
        subheading: 'Scope of the change', body: order.scope?.trim() || 'No description recorded for this change order.',
        status: { label: 'Approval', value: 'Approved' } },
      ...(!draft ? [{
        kind: 'authorization' as const, heading: 'Authorization', body: changeOrderAuthorization?.body,
        signatureGap: 10, lines: signatureLines,
      }] : []),
    ],
  }));
  const waiverPage: PaperSection | undefined = !draft && waiver && waiver.amountCents > 0 ? {
    kind: 'page',
    header: { label: 'LIEN WAIVER & RELEASE', title: '', compactRule: true,
      detail: { text: `Included with ${drawName}`, face: 'plain' } },
    footer: { ...footer, right: waiver.kind === 'conditional_final' ? 'Conditional final release' : 'Conditional progress release' },
    blocks: [{ kind: 'waiver', title: waiver.title.toUpperCase(), citation: waiver.paper?.citation,
      copy: waiver.paper?.copy ?? [{ text: waiver.body, face: 'plain' }], note: waiver.paper?.note,
      left: [
        { label: 'MAKER OF CHECK', value: waiver.customer },
        { label: 'PAYEE OF CHECK', value: waiver.claimant },
        waiver.kind === 'conditional_final' ? { label: 'DISPUTED WORK', value: formatMoney(0) } : { label: 'THROUGH', value: date },
        { label: 'JOB / LOCATED AT', value: waiver.jobSite },
        { label: 'JOB DESCRIPTION', value: packet.jobId },
      ],
      right: [{ label: 'AMOUNT', value: formatMoney(waiver.amountCents) }, { label: 'OWNER', value: waiver.customer }],
      date, signer: waiver.signerName, company: waiver.claimant,
    }],
  } : undefined;

  return {
    layout, page: { size: 'letter', direction: 'upright' },
    letterhead: {
      name: business.name, address: business.address, website: business.website, email: business.email, phone: '',
      ...(logo ? { logo: { mediaType: logo.mediaType, width: logo.width, height: logo.height, bytesBase64: logo.bytesBase64 } } : {}),
    },
    title: drawName, shortName: drawName, subject: packet.jobLabel,
    ...(authorization?.sample || (orders.length && changeOrderAuthorization?.sample) ? { mark: 'SAMPLE' } : {}),
    blocks: [],
    sections: [
      {
        kind: 'page',
        header: {
          label: 'PAYMENT APPLICATION', title: drawName,
          detail: draft ? { text: 'DRAFT NOT FOR SIGNATURE', face: 'bold' } : { text: 'Progress billing', face: 'plain' },
        },
        footer: { ...footer, ...(draft ? {} : { right: 'Customer signs by hand' }) },
        blocks: [
          { kind: 'facing-values',
            left: { label: 'PROJECT', value: packet.jobLabel, detail: draft ? date : `Submitted ${date}` },
            right: { label: 'This Draw', value: formatMoney(cover.currentCents), detail: `${cover.rowCount} billed line ${cover.rowCount === 1 ? 'item' : 'items'}` },
          },
          ...(adjusted ? [{ kind: 'metric-boxes' as const, entries: [
            { label: ownerContractLabel(adjusted.basis), value: formatMoney(adjusted.signedCents) },
            { label: operativeContractLabel, value: formatMoney(adjusted.operativeCents) },
          ] }] : []),
          { kind: 'metric-boxes', entries: [
            { label: allocationLabel, value: formatMoney(cover.approvedCents) },
            { label: 'Previously billed', value: formatMoney(cover.previousCents) },
            ...(split ? [
              { label: 'Remaining work', value: formatMoney(split.remainingWorkCents) },
              { label: 'Unused Contingency', value: formatMoney(split.unusedContingencyCents) },
            ] : [{ label: 'Balance after this draw', value: formatMoney(cover.balanceCents) }]),
          ] },
          { kind: 'progress', portion: cover.billedTenths == null ? null : cover.billedTenths / 1000,
            detail: `${percent == null ? '' : `${percent}% ${split ? `of ${allocationLabel.toLowerCase()} ` : ''}billed through ${drawName}  •  `}${formatMoney(cover.billedCents)} total billed`,
          },
          { kind: 'work-list', heading: 'Work included in this draw',
            entries: billed.slice(0, 8).map((row) => ({ name: row.name, amount: formatMoney(row.values[2]), detail: row.coverDetail })),
            note: omitted > 0 ? `+${omitted} additional billed ${omitted === 1 ? 'line' : 'lines'} shown in the Schedule of Values`
              : billed.length === 0 ? 'No line-item charges entered' : undefined,
            attachment,
          },
          ...(!draft ? [{
            kind: 'authorization' as const, heading: 'Authorization', body: authorization?.body,
            lines: signatureLines,
          }] : []),
        ],
      },
      {
        kind: 'table-pages',
        header: { title: 'Schedule of Values', detail: { text: [packet.jobLabel, drawName, date].join('  •  '), face: 'plain' } },
        footer: { ...footer, right: 'Schedule of Values' },
        intro: overview ? { heading: 'Project overview', body: overview } : undefined,
        columns,
        groups: sections.map(({ band, rows }) => ({
          band,
          rows: rows.map(({ scope, values, note, orderLabel }) => {
            const detail: PaperText[] = [];
            if (orderLabel) detail.push({ text: orderLabel, face: 'bold' });
            if (note && values[2] !== 0) detail.push({ text: note, face: 'italic' });
            return { cells: [scope, ...values], shaded: values[2] !== 0, detail };
          }),
        })),
        totals: { cells: [adjusted ? workingDrawAllocationLabel : 'Contract totals', ...totals], size: 8 },
      },
      ...(adjusted ? [{
        kind: 'flow' as const, sectionLabel: 'Owner item adjustments', continuationTitle: 'Owner item adjustments (continued)',
        header: { title: 'Owner item adjustments' }, footer,
        blocks: [
          { kind: 'copy' as const, text: `${ownerContractLabel(adjusted.basis)} ${formatMoney(adjusted.signedCents)}. ${operativeContractLabel} ${formatMoney(adjusted.operativeCents)}.` },
          ...adjusted.entries.map((entry) => ({ kind: 'copy' as const, text: `${entry.at.slice(0, 10)} · ${entry.label} · ${formatMoney(entry.deltaCents)}${entry.includedInAcceptance ? ' · Included in acceptance' : ''}` })),
        ],
      }] : []),
      ...orderPages,
      ...(waiverPage ? [waiverPage] : []),
    ],
  };
}

/**
 * A Final Draw's balance after the Draw, split into remaining work and unused Contingency. The unused pool is the
 * packet's frozen, digested `contingency.remainingAfterCents`; the remaining work is the rest of the frozen cover
 * balance, so the two add up to it, and stays unknown when the balance is.
 *
 * Whether to split follows the paper's frozen `pool` fact: the packet builder sets it for a job that has ever had a
 * pool, including one funded earlier and unfunded since. A job that never had a pool has no split, whatever its
 * estimate categories and lines are called, and so does a packet frozen before the fact existed.
 */
export function finalBalanceSplit(packet: { paper?: DrawPaperFacts; contingency: { remainingAfterCents: number } }): { remainingWorkCents: number | null; unusedContingencyCents: number } | null {
  if (!packet.paper?.pool) return null;
  const unusedContingencyCents = packet.contingency.remainingAfterCents;
  const { balanceCents } = packet.paper.cover;
  return { remainingWorkCents: balanceCents == null ? null : balanceCents - unusedContingencyCents, unusedContingencyCents };
}

/** Lay out a Draw packet using the shared vector framer, with optional Latin Extended + Han fallback runs. */
export function frameDrawPaper(paper: PaperDescription, textMode?: PaperTextMode) {
  return frameDrawPacketPaper(paper, textMode);
}

/** Render a Draw packet PDF through the shared renderPaperFrame / pdfWriter kit with optional fallback fonts. */
export function renderDrawPaper(
  Engine: typeof jsPDF,
  paper: PaperDescription,
  identity: PaperIdentity,
  font: Uint8Array,
  options?: { textMode?: PaperTextMode; readFallbackFont?: (font: PaperFallbackFont) => Uint8Array },
): Uint8Array {
  const framed = frameDrawPaper(paper, options?.textMode);
  const neededFaces = paperFallbackFaces(framed.pages);
  if (neededFaces.length > 0 && !options?.readFallbackFont) {
    throw new Error(
      `The Draw packet requires fallback font(s) (${neededFaces.join(', ')}) for non-WinAnsi text; pass readFallbackFont.`,
    );
  }
  return renderPaperFrame(Engine, framed, identity, font, paper.letterhead.logo, options?.readFallbackFont);
}

export function drawPaperIdentity(paper: PaperDescription): PaperIdentity {
  return { creationDate: '2000-01-01T00:00:00Z', id: sha256Hex(JSON.stringify(paper)).slice(0, 32).toUpperCase() };
}

export function drawPaperFileName(drawNumber: number): string {
  return `draw-${drawNumber}-packet.pdf`;
}
