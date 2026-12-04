import { businessLetterhead, type InvoiceFace, type InvoiceLayoutVersion } from '../billing/model.ts';
import { formatMoney } from '../draws/model.ts';
import { checkedAdd, checkedSum, sha256Hex, verifyPacket } from '../draws/packet.ts';
import { invoicePaper, invoicePaperFileName } from './invoice-paper.ts';
import type { PaperDescription, PaperIdentity, PaperLayout } from './paper.ts';
import type { PaperTextMode } from './paper-text.ts';

export const drawInvoicePaperLayout = { name: 'draw-invoice', version: 1 } as const satisfies PaperLayout;

/** Opt-in fallback text mode for the invoice section of a Draw invoice composite. */
export function drawInvoiceTextMode(paper: Pick<PaperDescription, 'layout'>): PaperTextMode | undefined {
  return paper.layout.name === drawInvoicePaperLayout.name && paper.layout.version === drawInvoicePaperLayout.version
    ? 'latin-han-core-v1'
    : undefined;
}

function coverPrintedAmount(packetPaper: PaperDescription): string | null {
  const first = packetPaper.sections?.[0];
  if (!first || first.kind !== 'page') return null;
  const facing = first.blocks.find((block) => block.kind === 'facing-values');
  return facing && facing.kind === 'facing-values' ? facing.right.value : null;
}

/**
 * Compose an issued Draw invoice PDF description: the approved invoice section first, followed by the verified
 * frozen Draw packet sections unchanged (cover, Schedule of Values, billed change orders, and conditional waiver).
 */
export function drawInvoicePaper(
  face: InvoiceFace,
  packetPaper: PaperDescription,
  voided = false,
  version: InvoiceLayoutVersion = drawInvoicePaperLayout.version,
): PaperDescription {
  if (version !== 1) throw new Error(`Unsupported Draw invoice layout version ${String(version)}.`);
  if (face.kind !== 'draw') throw new Error('Draw invoice composite requires a Draw invoice face.');
  if (!face.number?.trim() || !face.issueDate?.trim()) {
    throw new Error('Draw invoice composite requires an issued invoice number and issue date.');
  }
  const packet = face.packet;
  if (!packet || face.drawNumber == null) throw new Error('Draw invoice composite requires a frozen Draw packet.');
  if (packet.schema !== 'draw-packet/v2' || !packet.paper || !verifyPacket(packet)) {
    throw new Error('Draw invoice composite requires a verified draw-packet/v2 snapshot.');
  }
  if (face.drawNumber !== packet.drawNumber) {
    throw new Error(`Draw invoice drawNumber (${face.drawNumber}) does not match packet drawNumber (${packet.drawNumber}).`);
  }
  if (face.job?.jobId !== packet.jobId) {
    throw new Error('Draw invoice job ID does not match the frozen Draw packet.');
  }
  const lineSubtotal = checkedSum(face.lines.map((line) => line.amountCents));
  if (lineSubtotal !== face.subtotalCents || face.subtotalCents !== packet.totals.subtotalCents) {
    throw new Error('Draw invoice subtotal does not match the frozen Draw packet.');
  }
  if (face.taxCents !== packet.totals.taxCents) {
    throw new Error('Draw invoice sales tax does not match the frozen Draw packet.');
  }
  if (checkedAdd(face.subtotalCents, face.taxCents) !== face.totalCents
      || face.totalCents !== packet.totals.customerChargeCents
      || face.totalCents !== packet.paper.cover.currentCents) {
    throw new Error('Draw invoice total does not match the Draw packet cover figure.');
  }

  if (packetPaper.layout.name !== 'draw-packet' || packetPaper.layout.version !== 1) {
    throw new Error('Draw invoice composite requires a draw-packet v1 paper description.');
  }
  if (packetPaper.page.size !== 'letter' || packetPaper.page.direction !== 'upright') {
    throw new Error('Draw invoice composite requires an upright Letter Draw packet.');
  }
  if (packetPaper.pageNumbers === 'continuous') {
    throw new Error('Draw invoice composite does not support continuous page numbering.');
  }
  if (packetPaper.mark) {
    throw new Error(`Draw invoice composite cannot compose from a marked Draw packet (${packetPaper.mark}).`);
  }
  // A packet issued after an owner-item adjustment carries its Owner item adjustments flow section; keep it as is.
  const packetSections = packetPaper.sections;
  if (!packetSections || packetSections.length === 0 || packetSections[0]!.kind !== 'page'
      || !packetSections.every((section) => section.kind === 'page' || section.kind === 'table-pages' || section.kind === 'flow')) {
    throw new Error('Draw invoice composite requires Draw packet page and table-pages sections, with any owner adjustments flow.');
  }
  const expectedDrawName = `${packet.final ? 'Final ' : ''}Draw ${packet.drawNumber}`;
  if (packetPaper.title !== expectedDrawName || packetPaper.shortName !== expectedDrawName) {
    throw new Error(`Draw packet paper (${packetPaper.title}) does not match issued ${expectedDrawName}.`);
  }
  const printedCoverAmount = coverPrintedAmount(packetPaper);
  const expectedCoverAmount = formatMoney(face.totalCents);
  if (printedCoverAmount !== expectedCoverAmount) {
    throw new Error(`Draw packet cover amount (${printedCoverAmount ?? 'missing'}) does not match invoice total (${expectedCoverAmount}).`);
  }

  const invoice = invoicePaper(face, voided, version);
  const baseLetterhead = businessLetterhead(packetPaper.letterhead);
  const letterhead = {
    name: baseLetterhead.name,
    address: baseLetterhead.address,
    website: packetPaper.letterhead.website ?? '',
    email: baseLetterhead.email,
    phone: packetPaper.letterhead.phone,
    ...(packetPaper.letterhead.logo ? { logo: { ...packetPaper.letterhead.logo } } : {}),
  };

  return {
    layout: { name: drawInvoicePaperLayout.name, version },
    page: { size: 'letter', direction: 'upright' },
    letterhead,
    title: invoice.title,
    shortName: invoice.shortName,
    subject: invoice.subject,
    blocks: [],
    ...(voided ? { mark: 'VOID' } : {}),
    sections: [...invoice.sections!, ...packetSections],
  };
}

export function drawInvoicePaperIdentity(paper: PaperDescription): PaperIdentity {
  return { creationDate: '2000-01-01T00:00:00Z', id: sha256Hex(JSON.stringify(paper)).slice(0, 32).toUpperCase() };
}

export function drawInvoicePaperFileName(number: string): string {
  if (!number.trim()) throw new Error('Draw invoice PDF file name requires an issued invoice number.');
  return invoicePaperFileName(number);
}
