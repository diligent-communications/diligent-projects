import type { ContractWording } from '../billing/contract-wording.ts';
import { businessLetterhead, type BusinessLetterhead } from '../billing/model.ts';
import { wordingField } from '../billing/wording-fields.ts';
import { sha256Hex } from '../draws/packet.ts';
import { emptyAllowanceItems, estimateRows, estimateTotalLabel, formatCents, formatQuantity, groupedEstimateAmounts, projectLine, readEstimateDraft, type EstimateAmounts, type EstimateCategory, type EstimateItem, type EstimateTemplate, type EstimateTableRow, type LineTableRow, type ProjectedLine, type StructuredEstimate } from '../estimate/model.ts';
import { proposalContent, proposalRows, type ProposalCostRow, type ProposalRow } from '../estimate/proposal.ts';
import { findScheduleTemplate, type ScheduleTemplate } from '../schedule/templates.ts';
import type { IsoDate } from '../schedule/model.ts';
import { canonicalJson, type JobDocument, type JobSnapshot, type LocalRecord } from './revision.ts';

export type PacketLine = {
  id: string;
  name: string;
  category: string;
  unit: string;
  quantity: number | null;
  costCents: number;
  chargeCents: number;
  taxable?: boolean;
  taxCents?: number;
  totalCents?: number;
  group?: { itemId: string; taxableGrossCents: number; children: { lineId: string; taxable: boolean }[] };
  explanation: string | null;
  responsibility: 'Contractor';
};

type PacketOwnerCost = ProposalCostRow & { responsibility: 'Owner'; contractorChargeCents: 0 };

type PacketScopePrice = {
  /** Tax-inclusive subtotal of priced lines, or null when no price is available. */
  pricedTotalCents: number | null;
  incomplete: boolean;
};

type PacketCategory = EstimateCategory & PacketScopePrice & {
  items: (Pick<EstimateItem, 'itemId' | 'code' | 'name'> & PacketScopePrice & { specification?: string; allowance?: true })[];
};

export type PacketAllowance = {
  itemId: string;
  categoryId: string;
  categoryCode: string;
  categoryName: string;
  code: string;
  name: string;
  specification?: string;
  /** Tax-inclusive budget already included in the item and contractor totals, or null while pending. */
  budgetCents: number | null;
  incomplete: boolean;
};

type DatedSchedulePhase = {
  phaseId: string;
  name: string;
  tasks: {
    taskId: string;
    name: string;
    status: 'done' | 'confirmed' | 'tentative';
    start: IsoDate;
    finish: IsoDate;
  }[];
};

export type Packet = {
  schema: 'estimate-packet/v1' | 'estimate-packet/v2';
  digest?: string;
  jobId: string;
  customerName: string;
  siteLabel: string;
  revision: number;
  taxApplied?: false;
  taxRateBps?: number | null;
  tax?: { taxableCents: number; taxCents: number | null; totalWithTaxCents: number | null; partial: boolean };
  amounts?: EstimateAmounts;
  contractorChargeCents: number | null;
  categories?: PacketCategory[];
  overview?: string;
  lines: PacketLine[];
  incomplete: { id: string; name: string; reason: string; taxable?: boolean }[];
  specifications: ProposalRow[];
  ownerPaid: PacketOwnerCost[];
  ownerPaidKnownCents: number | null;
  ownerPaidUnknownCount: number;
  schedule: ScheduleTemplate | null;
  /** When present, the saved dated tasks take precedence over the selected template. */
  datedSchedule?: DatedSchedulePhase[];
  plans: Pick<JobDocument, 'id' | 'name' | 'sha256'>[];
  exclusions: ProposalCostRow[];
  /**
   * What the customer supplies, outside every amount: the proposal's Customer to furnish rows, then each
   * customer-furnished estimate item (`estimate:<itemId>`). Such an item is not contractor scope, so it is not listed
   * in categories, lines or allowances. Omitted when there are none.
   */
  customerFurnished?: ProposalRow[];
  /** Included allowance budgets already in the item and contractor totals. Omitted when there are none. */
  allowances?: PacketAllowance[];
  ownerObligations: ProposalRow[];
  business: BusinessLetterhead | null;
  contract: { wording: string; signerName: string; signerTitle: string; terms: null } | null;
};

type InclusivePacket = Omit<Packet, 'schema' | 'taxRateBps' | 'amounts' | 'categories' | 'lines'> & {
  schema: 'estimate-packet/v2';
  taxRateBps: number | null;
  amounts: EstimateAmounts;
  categories: PacketCategory[];
  lines: (PacketLine & { taxable: boolean; taxCents: number; totalCents: number })[];
};

export function estimatePacketDigest({ digest: _digest, ...content }: Pick<Packet, 'jobId' | 'revision' | 'digest'>): string {
  return sha256Hex(canonicalJson(content));
}

type PacketContext = {
  business: BusinessLetterhead;
  contract: ContractWording;
};

/** A Draw group has its own identity, even when an older estimate reused an item ID as a child's ID. */
export function groupedEstimateRowId(itemId: string) {
  return `group-${sha256Hex(itemId)}`;
}

export function groupedEstimateEntries(draft: StructuredEstimate) {
  const groups = new Map(draft.items.filter((item) => item.grouped).map((item) => [item.itemId, {
    item, id: groupedEstimateRowId(item.itemId), children: [] as StructuredEstimate['lines'],
  }]));
  for (const line of draft.lines) groups.get(line.itemId)?.children.push(line);
  return groups;
}

/** The same owner rows feed the proposal and the first Draw book. Their former pricing basis is kept separately. */
export function ownerEstimateItems(draft: StructuredEstimate) {
  const groups = groupedEstimateEntries(draft);
  const seen = new Set<string>();
  return draft.lines.flatMap((line) => {
    if (!line.ownerSupplied) return [];
    const group = groups.get(line.itemId);
    const id = group?.id ?? line.lineId;
    if (seen.has(id)) return [];
    seen.add(id);
    const children = (group?.children ?? [line]).map((child) => {
      const amounts = projectLine(child, draft.defaultMarkupBps, draft.taxRateBps);
      return { lineId: child.lineId, costCents: amounts.usedCostCents, priced: amounts.chargeStatus === 'ready', amounts };
    });
    const cost = children.every((child) => child.costCents !== null)
      ? children.reduce((sum, child) => sum + child.costCents!, 0) : null;
    const basis = group ? groupedEstimateAmounts(draft, group.children) : null;
    const lineAmounts = children[0]!.amounts;
    const taxPending = draft.taxRateBps === null && (group?.children ?? [line]).some((child) => child.taxable);
    const dormant = {
      contractorCents: basis ? basis.totalCents! : lineAmounts.totalCents!,
      taxCents: basis ? basis.taxCents! : lineAmounts.taxCents!,
      taxableGrossCents: basis ? basis.taxableGrossCents! : line.taxable ? lineAmounts.totalCents! : 0,
    };
    const completeBasis = !taxPending && children.every((child) => child.priced) && Object.values(dormant).every(Number.isSafeInteger);
    return [{ lineId: id, label: group?.item.name ?? line.name, costCents: Number.isSafeInteger(cost) ? cost : null,
      dormant: completeBasis ? dormant : null,
      children: children.map(({ lineId, costCents }) => ({ lineId, costCents })) }];
  });
}

function missingPriceReason(projection: ProjectedLine) {
  if (projection.chargeStatus === 'out_of_range') return 'The amount is outside the range this estimate can store.';
  return projection.quantityStatus === 'missing' ? 'Quantity is missing.' : 'Unit cost is missing.';
}

function packetScopePrice(rows: LineTableRow[], taxPending: boolean): PacketScopePrice {
  const { cents, incompleteCount } = estimateTotalLabel(rows);
  return { pricedTotalCents: cents, incomplete: taxPending || incompleteCount > 0 };
}

function packetCategories(
  draft: StructuredEstimate,
  rows: EstimateTableRow[],
  byLineId: ReadonlyMap<string, ProjectedLine>,
  groups: ReturnType<typeof groupedEstimateEntries>,
): PacketCategory[] {
  const itemsWithPendingTax = new Set<string>();
  if (draft.taxRateBps === null) {
    const scopeLines = draft.lines.filter((line) => {
      if (!line.taxable) return true;
      // Grouped prices use the unrounded basis, so a rounded line zero can still carry taxable cost.
      const hasTaxablePrice = groups.has(line.itemId)
        ? (line.link === 'overridden'
          ? line.manualCostCents !== null && line.manualCostCents > 0
          : Number(line.quantityThousandths) > 0 && line.unitCostCents !== null && line.unitCostCents > 0)
        : (byLineId.get(line.lineId)?.chargeBeforeTaxCents ?? 0) > 0;
      if (hasTaxablePrice) itemsWithPendingTax.add(line.itemId);
      return !hasTaxablePrice;
    });
    if (itemsWithPendingTax.size > 0) rows = estimateRows(null, { ...draft, lines: scopeLines });
  }
  const itemIdByLine = new Map(draft.lines.map(({ lineId, itemId }) => [lineId, itemId]));
  const rowsByItem = new Map<string, LineTableRow[]>();
  for (const row of rows) {
    if (row.kind !== 'line') continue;
    const itemId = itemIdByLine.get(row.lineId)!;
    const itemRows = rowsByItem.get(itemId);
    if (itemRows) itemRows.push(row);
    else rowsByItem.set(itemId, [row]);
  }
  const itemsByCategory = new Map<string, EstimateItem[]>();
  for (const item of draft.items) {
    const items = itemsByCategory.get(item.categoryId);
    if (items) items.push(item);
    else itemsByCategory.set(item.categoryId, [item]);
  }
  const emptyAllowances = new Set(emptyAllowanceItems(draft).map(({ itemId }) => itemId));
  return draft.categories.map(({ categoryId, code, name }) => {
    const items = itemsByCategory.get(categoryId) ?? [];
    return {
      categoryId, code, name,
      ...packetScopePrice(
        items.flatMap(({ itemId }) => rowsByItem.get(itemId) ?? []),
        items.some(({ itemId }) => itemsWithPendingTax.has(itemId) || emptyAllowances.has(itemId)),
      ),
      items: items.map(({ itemId, code, name, specification, allowance }) => ({
        itemId, code, name, ...(specification == null ? {} : { specification }),
        ...(allowance ? { allowance: true as const } : {}),
        ...packetScopePrice(rowsByItem.get(itemId) ?? [], itemsWithPendingTax.has(itemId) || emptyAllowances.has(itemId)),
      })),
    };
  });
}

export function buildPacket(snapshot: JobSnapshot, revision: number, template: EstimateTemplate, context?: PacketContext): InclusivePacket {
  if (!snapshot.draft) throw new Error('preview_needs_estimate');
  const draft = readEstimateDraft(snapshot.draft);
  const categoryName = new Map(template.categories.map((category) => [category.id, category.name]));
  const lines: InclusivePacket['lines'] = [];
  const incomplete: Packet['incomplete'] = [];
  const projections = draft.lines.map((line) => projectLine(line, draft.defaultMarkupBps, draft.taxRateBps));
  const byLineId = new Map(projections.map((projection) => [projection.lineId, projection]));
  const groups = groupedEstimateEntries(draft);
  const includedGroups = new Set<string>();
  const furnishedIds = new Set(draft.items.filter((item) => item.customerFurnished).map(({ itemId }) => itemId));
  for (const [index, line] of draft.lines.entries()) {
    if (line.ownerSupplied || furnishedIds.has(line.itemId)) continue;
    const group = groups.get(line.itemId);
    if (group) {
      if (includedGroups.has(group.id)) continue;
      includedGroups.add(group.id);
      const amounts = groupedEstimateAmounts(draft, group.children);
      const { costCents, afterMarkupCents, taxCents, totalCents, taxableGrossCents } = amounts;
      const missing = group.children.map((child) => byLineId.get(child.lineId)!).find((projection) => projection.chargeStatus !== 'ready');
      if (missing) incomplete.push({ id: group.id, name: group.item.name, reason: missingPriceReason(missing) });
      if (costCents === null || afterMarkupCents === null || taxCents === null || totalCents === null || taxableGrossCents === null) continue;
      lines.push({
        id: group.id, name: group.item.name, category: categoryName.get(line.categoryId) ?? line.categoryId,
        unit: '', quantity: null, costCents, chargeCents: afterMarkupCents, taxable: taxableGrossCents > 0, taxCents, totalCents,
        explanation: null, responsibility: 'Contractor',
        group: { itemId: group.item.itemId, taxableGrossCents, children: group.children.map(({ lineId, taxable }) => ({ lineId, taxable })) },
      });
      continue;
    }
    const projection = projections[index]!;
    const { usedCostCents, chargeBeforeTaxCents, taxCents, totalCents } = projection;
    if (usedCostCents === null || chargeBeforeTaxCents === null || taxCents === null || totalCents === null) {
      const reason = `${missingPriceReason(projection)} This line is not in the contractor total.`;
      incomplete.push({ id: line.lineId, name: line.name, reason, taxable: line.taxable });
      continue;
    }
    lines.push({
      id: line.lineId,
      name: line.name,
      category: categoryName.get(line.categoryId) ?? line.categoryId,
      unit: line.unit,
      quantity: line.quantityThousandths === null ? null : Number(formatQuantity(line.quantityThousandths)),
      costCents: usedCostCents,
      chargeCents: chargeBeforeTaxCents,
      taxable: line.taxable,
      taxCents,
      totalCents,
      explanation: chargeBeforeTaxCents === 0 ? line.note : null,
      responsibility: 'Contractor',
    });
  }
  for (const item of emptyAllowanceItems(draft)) {
    incomplete.push({ id: item.itemId, name: item.name, reason: 'Allowance has no lines. This item is not in the contractor total.' });
  }

  const rows = estimateRows(template, draft);
  const { amounts } = estimateTotalLabel(rows);
  const contractorChargeCents = amounts.totalCents;
  const proposal = proposalContent(snapshot.draft);
  const customerFurnished = [
    ...proposalRows(proposal, 'customer_furnished').map(({ id, text }) => ({ id, text })),
    ...draft.items.filter((item) => item.customerFurnished).map(({ itemId, name, specification }) => ({
      id: `estimate:${itemId}`, text: specification ? `${name}: ${specification}` : name,
    })),
  ];
  let ownerPaidKnownCents = 0;
  let ownerPaidUnknownCount = 0;
  const estimateOwnerRows = ownerEstimateItems(draft).map(({ lineId, label, costCents }) => ({ id: `estimate:${lineId}`, text: label, costCents }));
  const ownerPaid = [...proposal.ownerPaid, ...estimateOwnerRows].map((row): PacketOwnerCost => {
    if (row.costCents === null) ownerPaidUnknownCount += 1;
    else ownerPaidKnownCents += row.costCents;
    return { ...row, responsibility: 'Owner', contractorChargeCents: 0 };
  });
  const schedule = proposal.scheduleTemplateId === null ? null : findScheduleTemplate(proposal.scheduleTemplateId) ?? null;
  const documents = new Map(snapshot.documents.map((document) => [document.id, document]));
  const plans = proposal.planDocumentIds.flatMap((documentId) => {
    const document = documents.get(documentId);
    return document ? [{ id: document.id, name: document.name, sha256: document.sha256 }] : [];
  });
  const letterhead = context && businessLetterhead(context.business);
  const business = letterhead && Object.values(letterhead).some((value) => value.trim()) ? letterhead : null;
  const wording = context?.contract;
  const fields: Record<string, string | undefined> = {
    business: business?.name,
    customer: snapshot.customerName,
    jobSite: snapshot.siteLabel,
    contractAmount: contractorChargeCents === null ? undefined : formatCents(contractorChargeCents),
    estimateRevision: String(revision),
  };

  const billableIds = new Set(draft.lines.filter((line) => !line.ownerSupplied).map(({ itemId }) => itemId));
  const ownerIds = new Set(draft.lines.filter((line) => line.ownerSupplied).map(({ itemId }) => itemId));
  // Customer-furnished items are the customer's scope: like whole owner items, they are left out of the categories.
  const furnishedLines = new Set(draft.lines.filter((line) => furnishedIds.has(line.itemId)).map(({ lineId }) => lineId));
  const furnishedOnlyCategories = new Set(draft.categories.filter(({ categoryId }) => {
    const items = draft.items.filter((item) => item.categoryId === categoryId);
    return items.length > 0 && items.every(({ itemId }) => furnishedIds.has(itemId));
  }).map(({ categoryId }) => categoryId));
  const billableDraft = ownerIds.size || furnishedIds.size ? {
    ...draft,
    categories: furnishedOnlyCategories.size ? draft.categories.filter(({ categoryId }) => !furnishedOnlyCategories.has(categoryId)) : draft.categories,
    lines: draft.lines.filter((line) => !line.ownerSupplied && !furnishedIds.has(line.itemId)),
    items: draft.items.filter(({ itemId }) => !furnishedIds.has(itemId) && (!ownerIds.has(itemId) || billableIds.has(itemId))),
  } : draft;
  const categories = packetCategories(billableDraft, rows.filter((row) => row.kind === 'category'
    ? !furnishedOnlyCategories.has(row.categoryId)
    : !row.ownerSupplied && !furnishedLines.has(row.lineId)), byLineId, groups);
  const allowances: PacketAllowance[] = categories.flatMap((category) => category.items.flatMap((item) => {
    if (!item.allowance) return [];
    const incomplete = item.incomplete || item.pricedTotalCents === null;
    return [{
      itemId: item.itemId,
      categoryId: category.categoryId,
      categoryCode: category.code,
      categoryName: category.name,
      code: item.code,
      name: item.name,
      ...(item.specification === undefined ? {} : { specification: item.specification }),
      budgetCents: incomplete ? null : item.pricedTotalCents,
      incomplete,
    }];
  }));

  return {
    schema: 'estimate-packet/v2',
    jobId: snapshot.jobId,
    customerName: snapshot.customerName,
    siteLabel: snapshot.siteLabel,
    revision,
    taxRateBps: draft.taxRateBps,
    amounts,
    contractorChargeCents,
    categories,
    ...(proposal.overview === undefined ? {} : { overview: proposal.overview }),
    lines,
    incomplete,
    specifications: proposal.specifications.map((row) => ({ ...row })),
    ownerPaid,
    ownerPaidKnownCents: Number.isSafeInteger(ownerPaidKnownCents) ? ownerPaidKnownCents : null,
    ownerPaidUnknownCount,
    schedule: structuredClone(schedule),
    plans,
    exclusions: proposal.exclusions.map((row) => ({ ...row })),
    ...(customerFurnished.length ? { customerFurnished } : {}),
    ...(allowances.length ? { allowances } : {}),
    ownerObligations: proposal.ownerObligations.map((row) => ({ ...row })),
    business,
    contract: wording && Object.values(wording).some((value) => value.trim()) ? {
      // The acceptance date and contingency are available only when building the accepted packet.
      wording: wording.text.replace(wordingField, (token, field: string) => Object.hasOwn(fields, field) ? fields[field] ?? token : token),
      signerName: wording.signerName,
      signerTitle: wording.signerTitle,
      terms: null,
    } : null,
  };
}

export function pinSavedRevision(record: LocalRecord, template: EstimateTemplate): LocalRecord {
  if (record.saveState !== 'synced' || record.baseRevision == null || record.pending != null || record.conflict != null || record.tabNotice != null) {
    throw new Error('saved_revision_required');
  }
  const snapshot = structuredClone(record.snapshot);
  return {
    ...record,
    localRevision: record.localRevision + 1,
    pinnedPreview: {
      revision: record.baseRevision,
      snapshot,
      packet: buildPacket(snapshot, record.baseRevision, template),
    },
  };
}

/** Store the local API's packet alongside the exact saved snapshot it describes. */
export function pinFetchedRevision(record: LocalRecord, snapshot: JobSnapshot, packet: Packet): LocalRecord {
  return {
    ...record,
    localRevision: record.localRevision + 1,
    pinnedPreview: structuredClone({ revision: packet.revision, snapshot, packet }),
  };
}

export function contractorChargeLabel(cents: number | null): string {
  if (cents == null) return 'Unknown (no priced lines)';
  return formatCents(cents);
}

export function detailsReady(snapshot: JobSnapshot): boolean {
  return snapshot.customerName.trim() !== '' && snapshot.siteLabel.trim() !== '';
}

export function canPinPreview(record: LocalRecord, quantityBlocked: boolean): boolean {
  return detailsReady(record.snapshot)
    && !quantityBlocked
    && record.stored
    && !record.browserSaveError
    && record.saveState === 'synced'
    && record.baseRevision != null
    && record.pending == null
    && record.conflict == null
    && record.tabNotice == null
    && record.snapshot.draft != null;
}

export function packetAmountLabels(packet: Packet): { charge: string; subtotal: string } {
  if (packet.incomplete.length === 0) {
    return { charge: 'Contractor proposed charge', subtotal: 'Contractor subtotal' };
  }
  return {
    charge: 'Partial contractor proposed charge (incomplete estimate)',
    subtotal: 'Partial contractor subtotal',
  };
}

export function previewStatusText(record: LocalRecord): string {
  const pinned = record.pinnedPreview;
  if (!pinned) return 'No saved preview yet.';
  const changed = canonicalJson(record.snapshot) !== canonicalJson(pinned.snapshot);
  const later = changed ? ' Later edits stay on the working draft and do not change this preview.' : '';
  return `Preview of saved revision ${pinned.revision}.${later}`;
}
