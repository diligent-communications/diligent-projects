import {
  attributedDrawLabel,
  contingencyCents,
  contingencyLedger,
  drawTotals,
  findDraw,
  issueBlockers,
  drawLineTaxChoices,
  issuedDraws,
  issuedTaxCredits,
  lineCeilingCents,
  lineContractCents,
  otherDraftIds,
  priorBilledCents,
  recordedCostCents,
} from './engine.ts';
import { groupedTaxablePart, splitBilledGrossCents } from './line-tax.ts';
import {
  checkedAdd, checkedSum, checkIssueDate, drawItemFields, DrawsError, formatMoney, localBusinessDate,
  type Actor, type DrawBook, type DrawInvoiceLine, type DrawItemFields, type DrawPacketSnapshot, type DrawPacketVersion, type PacketChangeOrder, type PacketCost,
  type DrawAuthorization, type FinalBilling, type PacketCostPlusLine, type PacketGroup, type ScheduleValueRow,
} from './model.ts';
import { freezeDrawPaper, scheduleScope, scheduleValues } from './packet-values.ts';
import { ownerContractAmounts } from './owner-items.ts';

export { checkedAdd, checkedSum };

/* ------------------------------------------------------------------- digest */

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous SHA-256 of UTF-8 text, so the browser and the server compute the same packet digest. */
export function sha256Hex(text: string): string {
  return sha256HexBytes(new TextEncoder().encode(text));
}

/** Synchronous SHA-256 of raw bytes (an uploaded bill file), matching the server's digest. */
export function sha256HexBytes(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const a = w[i - 15] ?? 0;
      const b = w[i - 2] ?? 0;
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = [h[0] ?? 0, h[1] ?? 0, h[2] ?? 0, h[3] ?? 0, h[4] ?? 0, h[5] ?? 0, h[6] ?? 0, h[7] ?? 0];
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + (K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = ((h[0] ?? 0) + a) >>> 0;
    h[1] = ((h[1] ?? 0) + b) >>> 0;
    h[2] = ((h[2] ?? 0) + c) >>> 0;
    h[3] = ((h[3] ?? 0) + d) >>> 0;
    h[4] = ((h[4] ?? 0) + e) >>> 0;
    h[5] = ((h[5] ?? 0) + f) >>> 0;
    h[6] = ((h[6] ?? 0) + g) >>> 0;
    h[7] = ((h[7] ?? 0) + hh) >>> 0;
  }
  return Array.from(h, (word) => word.toString(16).padStart(8, '0')).join('');
}

export function packetDigest(snapshot: Omit<DrawPacketSnapshot, 'digest'> | DrawPacketSnapshot): string {
  const { digest: _ignored, ...content } = snapshot as DrawPacketSnapshot;
  return sha256Hex(canonicalJson(content));
}

export function verifyPacket(snapshot: DrawPacketSnapshot): boolean {
  return packetDigest(snapshot) === snapshot.digest;
}

/* ------------------------------------------------------------------ grouping */

/**
 * Group lines under one heading per category, in Draw-screen order: a category appears where its
 * first line appears, and its split parts follow in screen order. Lines stay keyed by stable id,
 * so two lines with the same label remain two rows.
 */
type CategoryGroup<T> = Omit<PacketGroup, 'lines'> & { lines: T[] };

export function groupLinesForPacket<T extends { lineId: string; categoryId: string }>(
  book: Pick<DrawBook, 'categories'>,
  lines: T[],
): CategoryGroup<T>[] {
  const groups = new Map<string, CategoryGroup<T>>();
  for (const line of lines) {
    let group = groups.get(line.categoryId);
    if (!group) {
      const category = book.categories.find((item) => item.categoryId === line.categoryId);
      group = { categoryId: line.categoryId, heading: category?.name ?? 'Other', lines: [] };
      if (category?.code !== undefined) group.code = category.code;
      groups.set(line.categoryId, group);
    }
    group.lines.push(line);
  }
  return [...groups.values()];
}

/* ------------------------------------------------------------------- packet */

/** What a packet carries besides the book. No invoice number: the Billing invoice owns it and embeds the packet. */
export type PacketMeta = {
  drawNumber: number;
  chargeId: string;
  issuedAt: string;
  /** Business issue date (`YYYY-MM-DD`); empty on a draft preview. */
  issueDate: string;
  authorization?: DrawAuthorization;
  changeOrderAuthorization?: DrawAuthorization;
};

/**
 * A draft always has its gross Draw amounts. The invoice figures will be unavailable until the billed tax facts are complete.
 */
type PacketViewFields = Omit<DrawPacketSnapshot, 'schema' | 'taxRateBps' | 'totals' | 'digest'> & {
  taxRateBps: number | null;
  totals: Omit<DrawPacketSnapshot['totals'], 'subtotalCents' | 'taxableCents' | 'taxCents' | 'customerChargeCents'> & {
    subtotalCents: number | null;
    taxableCents?: number | null;
    taxCents: number | null;
    customerChargeCents: number | null;
  };
  digest: string | null;
};

export type DrawPacketView = DrawPacketVersion & PacketViewFields;
type PacketVersion2 = Extract<DrawPacketVersion, { schema: 'draw-packet/v2' }>;

/** Text for the approved Contingency amount on a packet: "Not funded" when the pool was not funded (draft or issued). */
export function approvedContingencyText(packet: Pick<DrawPacketView, 'poolFunded' | 'contingency'>): string {
  return packet.poolFunded === false ? 'Not funded' : formatMoney(packet.contingency.fundedCents);
}

/** Text for the Contingency left after this Draw: "Not funded" for an unfunded pool, never a used-up "$0.00". */
export function remainingContingencyText(packet: Pick<DrawPacketView, 'poolFunded' | 'contingency'>): string {
  return packet.poolFunded === false ? 'Not funded' : formatMoney(packet.contingency.remainingAfterCents);
}

/** The date a packet prints: its frozen business issue date, or "Not issued". */
export function packetIssueDateText(packet: Pick<DrawPacketView, 'issueDate'>): string {
  return packet.issueDate ? `Issued ${packet.issueDate}` : 'Not issued';
}

export function formatVariance(cents: number): string {
  const sign = cents < 0 ? '−' : cents > 0 ? '+' : '';
  return sign + formatMoney(Math.abs(cents));
}

/** Identify the order in the Schedule of Values and draft packet. */
export function packetChangeOrderLabel(order: Pick<PacketChangeOrder, 'number' | 'description'>): string {
  return `CO ${order.number} · ${order.description}`;
}

function issuedInvoiceDescription(line: DrawItemFields & { label: string }, grouped = false): string {
  if (!line.itemCode || !line.itemName) return line.label;
  return `${line.itemCode} - ${line.itemName} — ${grouped ? line.itemName : line.label}`;
}

function invoiceLinesForPacket(packet: Pick<DrawPacketView, 'groups' | 'contingency' | 'taxRateBps'> &
    Pick<PacketVersion2, 'costPlus' | 'changeOrders'>, book: DrawBook, issued: boolean): DrawInvoiceLine[] {
  const { groups, costPlus, changeOrders, contingency, taxRateBps } = packet;
  const groupedRows = new Map(book.lines.filter((line) => line.group).map((line) => [line.lineId, line]));
  const rows = [
    ...groups.flatMap((group) => group.lines.map((line) => {
      const source = groupedRows.get(line.lineId);
      return { ...line, description: issued ? issuedInvoiceDescription(line, !!source) : line.label,
        taxableGross: source ? groupedTaxablePart(source, line.priorCents, line.currentCents) : undefined };
    })),
    ...(costPlus ?? []).map((line) => ({ ...line, description: issued ? issuedInvoiceDescription(line) : line.label })),
    ...changeOrders.map((order) => ({
      ...order, lineId: order.changeOrderId, description: issued ? order.description : packetChangeOrderLabel(order),
    })),
    ...contingency.rows.map((row) => ({ ...row, lineId: `contingency:${row.rowId}`, currentCents: row.amountCents })),
  ];
  return rows.filter((row) => row.currentCents > 0).map((row) => {
    const { lineId, description, currentCents, taxable } = row;
    if (!taxable) return { lineId, description, amountCents: currentCents };
    const taxableGross = 'taxableGross' in row ? row.taxableGross ?? currentCents : currentCents;
    return { lineId, description, amountCents: splitBilledGrossCents(currentCents, taxRateBps!, taxableGross).netCents, taxable: true };
  });
}

function finalBilling(approvedCents: number, billedCents: number): FinalBilling {
  return { approvedCents, billedCents, varianceCents: billedCents - approvedCents };
}

/**
 * The one packet builder. Issue freezes its result; the draft preview shows the same figures before
 * issue, so the owner checks exactly what the customer will see.
 */
export function buildDrawPacket(book: DrawBook, drawId: string, meta: PacketMeta): PacketVersion2 & Omit<PacketViewFields, 'digest'> {
  const draw = findDraw(book, drawId);
  const choices = drawLineTaxChoices(book, draw);
  const lines = [];
  const costPlus: PacketCostPlusLine[] = [];
  const costs: PacketCost[] = [];
  const paperLines: (ScheduleValueRow & { lineId: string; categoryId: string })[] = [];
  const entries = new Map(draw.entries.map((entry) => [entry.lineId, entry]));
  const categories = new Map(book.categories.map((category) => [category.categoryId, category]));
  for (const line of book.lines) {
    const { lineId, label, approvedCents } = line;
    const priorCents = priorBilledCents(book, lineId, meta.drawNumber);
    const entry = entries.get(lineId);
    const currentCents = entry?.currentCents ?? 0;
    const taxable = choices.get(lineId) ?? null;
    const note = currentCents > 0 && entry?.note ? { note: entry.note } : {};
    const ceiling = lineCeilingCents(book, line);
    const recorded = line.pricing === 'cost_plus' ? recordedCostCents(book, lineId) : null;
    if (!line.changeOrderId) {
      const path = [categories.get(line.categoryId)?.code, line.itemCode, line.itemName].filter(Boolean).join(' • ');
      paperLines.push({
        lineId, categoryId: line.categoryId, name: label, scope: scheduleScope(line),
        values: scheduleValues(lineContractCents(line, recorded, ceiling), priorCents, currentCents),
        ...note,
        ...(note.note ? { coverDetail: { text: note.note, face: 'italic' } }
          : path ? { coverDetail: { text: path, face: 'plain' } } : {}),
      });
    }
    if (line.pricing === 'cost_plus') {
      costPlus.push({
        lineId, label, pricing: 'cost_plus', estimateCents: approvedCents, priorCents, currentCents, taxable,
        costToDateCents: recorded, markupBps: line.markupBps, billableToDateCents: ceiling,
        ...drawItemFields(line),
        ...note,
      });
      if (line.manualCostCents != null) {
        costs.push({ lineId, source: 'manual', description: 'Hand-entered cost', amountCents: line.manualCostCents });
      }
      for (const bill of book.bills) {
        if (bill.attachedLineId !== lineId) continue;
        const { billId, vendorLabel, billNumber, description, amountCents, documentSha256 } = bill;
        costs.push({ lineId, source: 'vendor_bill', billId, vendorLabel, billNumber, description, amountCents, documentSha256 });
      }
    } else {
      lines.push({
        lineId, label, approvedCents: ceiling ?? approvedCents, priorCents, currentCents, taxable, pricing: 'fixed_price' as const,
        categoryId: line.categoryId, changeOrderId: line.changeOrderId, done: line.done,
        remainingCents: (ceiling ?? approvedCents) - checkedAdd(priorCents, currentCents),
        ...drawItemFields(line),
        ...note,
      });
    }
  }
  const estimateLines = lines.filter((line) => !line.changeOrderId);
  const groups: PacketGroup[] = groupLinesForPacket(book, estimateLines).map(({ lines: groupedLines, ...group }) => ({
    ...group,
    lines: groupedLines.map(({ categoryId: _category, changeOrderId: _order, ...line }) => line),
  }));
  const changeOrders: PacketChangeOrder[] = [];
  for (const order of book.changeOrders ?? []) {
    if (order.status !== 'approved') continue;
    const line = lines.find((row) => row.changeOrderId === order.changeOrderId);
    if (!line) throw new DrawsError('unknown_line', { lineId: order.changeOrderId });
    const { approvedBy, approvedOn } = order.approval;
    const { approvedCents, priorCents, currentCents, remainingCents } = line;
    changeOrders.push({
      changeOrderId: order.changeOrderId, number: order.number, description: order.description, pricing: order.pricing,
      approvedBy, approvedOn, document: order.document ? { fileName: order.document.fileName, sha256: order.document.sha256 } : null,
      attributedLineId: order.attributedLineId, costCode: order.costCode,
      approvedCents, priorCents, currentCents, remainingCents,
      taxable: line.taxable,
      ...(order.scheduleImpactDays !== undefined ? { scheduleImpactDays: order.scheduleImpactDays } : {}),
      ...(order.scope !== undefined ? { scope: order.scope } : {}),
      ...(line.note ? { note: line.note } : {}),
    });
  }
  changeOrders.sort((a, b) => a.number - b.number);
  const ledger = contingencyLedger(book);
  const earlier = issuedDraws(book).filter((item) => item.issue!.drawNumber < meta.drawNumber);
  const priorIssuedContingency = checkedSum(earlier.map((item) => contingencyCents(book, item)));
  const priorRows = earlier.flatMap((item) => {
    const { snapshot, drawNumber } = item.issue!;
    const credits = issuedTaxCredits(book, item)?.contingency;
    return snapshot.contingency.rows.map(({ rowId, description, amountCents, costCode }) => ({
      description, amountCents: checkedAdd(amountCents, credits?.get(rowId) ?? 0), costCode, drawNumber,
    }));
  });
  const totals = drawTotals(book, drawId);
  const funded = ledger.allocatedCents ?? 0;
  const remainingFunded = funded - checkedAdd(priorIssuedContingency, totals.contingencyCents);
  const sections: NonNullable<PacketVersion2['paper']>['sections'] = groupLinesForPacket(book, paperLines)
    .map(({ heading, code, lines }) => ({
      band: [code, heading].filter(Boolean).join(' - '),
      rows: lines.map(({ lineId: _line, categoryId: _category, ...row }) => row),
    }));
  if (changeOrders.length) sections.push({
    band: 'Change-order work',
    rows: changeOrders.map(({ description, number, approvedCents, priorCents, currentCents, note }) => {
      const orderLabel = `Change Order ${number}`;
      return {
        name: description, scope: description,
        values: scheduleValues(approvedCents, priorCents, currentCents),
        coverDetail: { text: `${orderLabel}  ${description}`, face: 'bold' },
        ...(priorCents || currentCents ? { orderLabel } : {}),
        ...(note ? { note } : {}),
      };
    }),
  });
  const hadPool = ledger.allocatedCents != null || book.contingency.hadFunding || earlier.some((item) => {
    const { snapshot } = item.issue!;
    return snapshot.poolFunded === true || snapshot.contingency.fundedCents > 0;
  });
  if (hadPool) {
    const charges: ScheduleValueRow[] = [...priorRows, ...draw.contingencyRows].map((row) => ({
      name: row.description, scope: [row.costCode, row.description].filter(Boolean).join('  '),
      values: scheduleValues(row.amountCents, 'drawNumber' in row ? row.amountCents : 0, 'drawNumber' in row ? 0 : row.amountCents),
      ...(row.costCode ? { coverDetail: { text: row.costCode, face: 'plain' } } : {}),
    }));
    const label = 'Unallocated Contingency';
    sections.push({ band: 'Contingency', rows: [...charges, {
      name: label, scope: label, values: scheduleValues(remainingFunded, 0, 0),
    }] });
  }
  const fixedPrice = {
    approvedCents: checkedSum(estimateLines.map((line) => line.approvedCents)),
    priorCents: checkedSum(estimateLines.map((line) => line.priorCents)),
    currentCents: checkedSum(estimateLines.map((line) => line.currentCents)),
    remainingCents: checkedSum(estimateLines.map((line) => line.remainingCents)),
  };
  const costPlusTotals = {
    estimateCents: checkedSum(costPlus.map((line) => line.estimateCents)),
    priorCents: checkedSum(costPlus.map((line) => line.priorCents)),
    currentCents: checkedSum(costPlus.map((line) => line.currentCents)),
  };
  const changeOrderApprovedCents = checkedSum(changeOrders.map((order) => order.approvedCents));
  const changeOrderPriorCents = checkedSum(changeOrders.map((order) => order.priorCents));
  const contractCents = checkedAdd(fixedPrice.approvedCents, changeOrderApprovedCents, funded);
  const contractPriorCents = checkedAdd(fixedPrice.priorCents, changeOrderPriorCents, priorIssuedContingency);
  const priorBilled = checkedAdd(contractPriorCents, costPlusTotals.priorCents);
  const billedToDate = checkedAdd(priorBilled, totals.grossCents);
  const contractBilledCents = checkedAdd(contractPriorCents, totals.grossCents - costPlusTotals.currentCents);
  const final = draw.final ? {
    'fixed-price': finalBilling(fixedPrice.approvedCents, checkedAdd(fixedPrice.priorCents, fixedPrice.currentCents)),
    'cost-plus': finalBilling(costPlusTotals.estimateCents, checkedAdd(costPlusTotals.priorCents, costPlusTotals.currentCents)),
    'change-orders': finalBilling(changeOrderApprovedCents, checkedAdd(changeOrderPriorCents, checkedSum(changeOrders.map((order) => order.currentCents)))),
    contingency: finalBilling(funded, checkedAdd(priorIssuedContingency, totals.contingencyCents)),
    contract: finalBilling(contractCents, contractBilledCents),
    overall: finalBilling(checkedAdd(contractCents, costPlusTotals.estimateCents), billedToDate),
  } : undefined;
  const ownerAmounts = book.ownerItemAdjustments?.length ? ownerContractAmounts(book) : null;
  const includedAdjustments = book.acceptedPackets?.at(-1)?.ownerAdjustmentCount ?? 0;
  const packet: ReturnType<typeof buildDrawPacket> = {
    schema: 'draw-packet/v2',
    amountsIncludeTax: true,
    jobId: book.jobId,
    customerLabel: book.customerLabel,
    jobLabel: book.jobLabel,
    drawId,
    drawNumber: meta.drawNumber,
    ...(final ? { final: true } : {}),
    chargeId: meta.chargeId,
    issuedAt: meta.issuedAt,
    issueDate: meta.issueDate,
    taxRateBps: totals.taxRateBps,
    ...(totals.invoiceCharges ? { invoiceCharges: totals.invoiceCharges } : {}),
    groups,
    changeOrders,
    pricing: book.pricing ?? 'fixed_price',
    costPlus,
    costs,
    ...(ownerAmounts && { ownerAdjustments: { ...ownerAmounts, entries: book.ownerItemAdjustments!.map(({ owner, at, deltaCents }, index) => ({
      label: owner.label, at, deltaCents, ...(index < includedAdjustments && { includedInAcceptance: true as const }),
    })) } }),
    ...(book.amountsIncludeTax ? { paper: freezeDrawPaper(sections, meta.authorization,
      billedChangeOrders(changeOrders).length ? meta.changeOrderAuthorization : undefined, hadPool) } : {}),
    charges: totals.charges,
    poolFunded: ledger.allocatedCents != null,
    contingency: {
      label: book.contingency.label,
      fundedCents: funded,
      priorIssuedCents: priorIssuedContingency,
      currentCents: totals.contingencyCents,
      remainingAfterCents: remainingFunded,
      priorRows,
      rows: draw.contingencyRows.map((row) => ({
        rowId: row.rowId,
        ...(row.taxable === undefined ? {} : { taxable: row.taxable }),
        description: row.description,
        amountCents: row.amountCents,
        attributedLineId: row.attributedLineId,
        attributedLabel: row.attributedLineId ? attributedDrawLabel(book, row.attributedLineId) : null,
        costCode: row.costCode,
      })),
    },
    totals: {
      ...(final ? { final } : {}),
      fixedPrice,
      costPlus: costPlusTotals,
      contractCents,
      priorBilledCents: priorBilled,
      fixedPriceCurrentCents: totals.fixedPriceCents,
      contingencyCurrentCents: totals.contingencyCents,
      subtotalCents: totals.subtotalCents,
      taxableCents: totals.taxableCents,
      taxCents: totals.taxCents,
      customerChargeCents: totals.customerChargeCents,
      billedToDateCents: billedToDate,
      balanceCents: contractCents - contractBilledCents,
    },
  };
  if (totals.invoiceCharges) packet.invoiceLines = invoiceLinesForPacket(packet, book, Boolean(meta.issueDate));
  return packet;
}

/** Build the customer-visible facts for a draft as they stand now, including its digest. */
export function buildPacketSnapshot(book: DrawBook, drawId: string, meta: PacketMeta): DrawPacketSnapshot & PacketVersion2 {
  if (!book.amountsIncludeTax) throw new DrawsError('estimate_tax_inclusive_required');
  const view = buildDrawPacket(book, drawId, meta);
  if (view.paper?.changeOrderAuthorization?.sample) {
    throw new DrawsError('wording_is_sample', { paper: 'change_order.authorization' });
  }
  const { taxableCents, taxCents, subtotalCents, customerChargeCents } = view.totals;
  if (!view.invoiceLines || taxableCents == null || taxCents == null || subtotalCents == null || customerChargeCents == null) {
    throw new DrawsError(view.taxRateBps == null ? 'tax_rate_missing' : 'billed_taxable_missing');
  }
  const content = {
    ...view,
    taxRateBps: view.taxRateBps,
    totals: { ...view.totals, subtotalCents, taxableCents, taxCents, customerChargeCents },
  };
  return deepFreeze({ ...content, digest: packetDigest(content) });
}

/** Deduce the attached order pages from the billing frozen in the packet. */
export function billedChangeOrders(orders: readonly PacketChangeOrder[]): PacketChangeOrder[] {
  return orders.filter((order) => order.priorCents > 0 || order.currentCents > 0).sort((a, b) => a.number - b.number);
}

/**
 * A full line-by-line preview of a draft's packet, built by the same builder issue uses. It has the
 * Draw number it would get if issued now, and no charge or digest yet.
 */
export function buildDraftPacketPreview(
  book: DrawBook, drawId: string, authorization?: DrawAuthorization, changeOrderAuthorization?: DrawAuthorization,
): PacketVersion2 & PacketViewFields {
  const draw = findDraw(book, drawId);
  if (draw.status !== 'draft') throw new DrawsError('draw_already_issued', { drawId });
  const view = buildDrawPacket(book, drawId, {
    drawNumber: issuedDraws(book).length + 1,
    chargeId: '',
    issuedAt: '',
    issueDate: '',
    authorization,
    changeOrderAuthorization,
  });
  return { ...view, digest: null };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export type IssueRequest = {
  drawId: string;
  requestId: string;
  chargeId: string;
  issuedAt: string;
  /** Business issue date (`YYYY-MM-DD`). Left out, it is the local calendar day of `issuedAt` where issue runs. */
  issueDate?: string;
  actor: Actor;
  /** The Billing invoice the server issues for this Draw (derived from job, Draw and request). The browser preview has none. */
  invoiceId?: string;
  /** The Billing customer to bill; left out, the invoice bills the Draw book's customer label. */
  billToCustomerId?: string | null;
  authorization?: DrawAuthorization;
  changeOrderAuthorization?: DrawAuthorization;
};

/**
 * Lock a draft: re-check every limit against the current book, assign the next Draw number,
 * and freeze its packet. Later renames, edits and new charges never reach the frozen packet.
 * The issue record keeps the reference to the Billing invoice; the number lives on that invoice.
 */
export function issueDraw(book: DrawBook, request: IssueRequest): DrawBook {
  const draw = findDraw(book, request.drawId);
  if (draw.status === 'issued') throw new DrawsError('draw_already_issued', { drawId: request.drawId, chargeId: draw.issue?.chargeId });
  if (request.authorization?.sample) throw new DrawsError('wording_is_sample', { paper: 'draw.authorization' });
  const blockers = issueBlockers(book, request.drawId);
  if (blockers.includes('final_other_drafts_open')) {
    throw new DrawsError('final_other_drafts_open', { blockers, drawIds: otherDraftIds(book, request.drawId) });
  }
  if (blockers.length > 0) throw new DrawsError(blockers[0] ?? 'issue_blocked', { blockers });
  const drawNumber = issuedDraws(book).length + 1;
  const issueDate = checkIssueDate(request.issueDate ?? localBusinessDate(request.issuedAt), request.issuedAt);
  const snapshot = buildPacketSnapshot(book, request.drawId, {
    drawNumber,
    chargeId: request.chargeId,
    issuedAt: request.issuedAt,
    issueDate,
    authorization: request.authorization,
    changeOrderAuthorization: request.changeOrderAuthorization,
  });
  const next = structuredClone(book);
  const target = findDraw(next, request.drawId);
  target.status = 'issued';
  target.issue = {
    chargeId: request.chargeId,
    drawNumber,
    ...(request.invoiceId ? { invoiceId: request.invoiceId, billToCustomerId: request.billToCustomerId ?? null } : {}),
    issuedAt: request.issuedAt,
    actor: request.actor,
    requestId: request.requestId,
    snapshot: structuredClone(snapshot),
  };
  return next;
}

/** The stored packet for an issued Draw, exactly as issued. Refuses a packet whose digest no longer matches. */
export function reprintPacket(book: DrawBook, drawId: string): DrawPacketSnapshot {
  const draw = findDraw(book, drawId);
  if (draw.status !== 'issued' || !draw.issue) throw new DrawsError('draw_not_issued', { drawId });
  const snapshot = draw.issue.snapshot;
  if (!verifyPacket(snapshot)) throw new DrawsError('packet_digest_mismatch', { drawId });
  return deepFreeze(structuredClone(snapshot));
}
