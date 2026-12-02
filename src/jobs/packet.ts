import type { ContractWording } from '../billing/contract-wording.ts';
import { businessLetterhead, type BusinessLetterhead } from '../billing/model.ts';
import { wordingField } from '../billing/wording-fields.ts';
import { sha256Hex } from '../draws/packet.ts';
import { estimateRows, estimateTotalLabel, formatCents, formatQuantity, groupedEstimateAmounts, projectLine, readEstimateDraft, type EstimateAmounts, type EstimateCategory, type EstimateItem, type EstimateTemplate, type EstimateTableRow, type LineTableRow, type ProjectedLine, type StructuredEstimate } from '../estimate/model.ts';
import { proposalContent, type ProposalCostRow, type ProposalRow } from '../estimate/proposal.ts';
import { findScheduleTemplate, type ScheduleTemplate } from '../schedule/templates.ts';
import type { IsoDate, ScheduleDocument } from '../schedule/model.ts';
import { canonicalJson, type JobDocument, type JobSnapshot, type LocalRecord, type PinnedPreview } from './revision.ts';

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
  items: (Pick<EstimateItem, 'itemId' | 'code' | 'name'> & PacketScopePrice & { specification?: string })[];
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
  datedSchedule?: DatedSchedulePhase[];
  plans: Pick<JobDocument, 'id' | 'name' | 'sha256'>[];
  exclusions: ProposalCostRow[];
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
  datedSchedule?: Packet['datedSchedule'];
};

/** Project customer-facing dates in the saved phase and task order, without recalculating the plan. */
export function datedProposalSchedule(schedule: ScheduleDocument | undefined): Packet['datedSchedule'] {
  if (!schedule) return undefined;
  const phases = schedule.phases.map(({ phaseId, name }): DatedSchedulePhase => ({ phaseId, name, tasks: [] }));
  const byId = new Map(phases.map((phase) => [phase.phaseId, phase]));
  for (const { phaseId, taskId, name, start, finish, complete, confirmed } of schedule.tasks) {
    if (start === null || finish === null) continue;
    byId.get(phaseId)?.tasks.push({ taskId, name, start, finish, status: complete ? 'done' : confirmed ? 'confirmed' : 'tentative' });
  }
  const dated = phases.filter(({ tasks }) => tasks.length > 0);
  return dated.length ? dated : undefined;
}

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
  return draft.categories.map(({ categoryId, code, name }) => {
    const items = itemsByCategory.get(categoryId) ?? [];
    return {
      categoryId, code, name,
      ...packetScopePrice(
        items.flatMap(({ itemId }) => rowsByItem.get(itemId) ?? []),
        items.some(({ itemId }) => itemsWithPendingTax.has(itemId)),
      ),
      items: items.map(({ itemId, code, name, specification }) => ({
        itemId, code, name, ...(specification == null ? {} : { specification }),
        ...packetScopePrice(rowsByItem.get(itemId) ?? [], itemsWithPendingTax.has(itemId)),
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
  for (const [index, line] of draft.lines.entries()) {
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

  const rows = estimateRows(template, draft);
  const { amounts } = estimateTotalLabel(rows);
  const contractorChargeCents = amounts.totalCents;
  const proposal = proposalContent(snapshot.draft);
  let ownerPaidKnownCents = 0;
  let ownerPaidUnknownCount = 0;
  const ownerPaid = proposal.ownerPaid.map((row): PacketOwnerCost => {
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

  return {
    schema: 'estimate-packet/v2',
    jobId: snapshot.jobId,
    customerName: snapshot.customerName,
    siteLabel: snapshot.siteLabel,
    revision,
    taxRateBps: draft.taxRateBps,
    amounts,
    contractorChargeCents,
    categories: packetCategories(draft, rows, byLineId, groups),
    ...(proposal.overview === undefined ? {} : { overview: proposal.overview }),
    lines,
    incomplete,
    specifications: proposal.specifications.map((row) => ({ ...row })),
    ownerPaid,
    ownerPaidKnownCents: Number.isSafeInteger(ownerPaidKnownCents) ? ownerPaidKnownCents : null,
    ownerPaidUnknownCount,
    schedule: structuredClone(schedule),
    ...(context?.datedSchedule === undefined ? {} : { datedSchedule: context.datedSchedule }),
    plans,
    exclusions: proposal.exclusions.map((row) => ({ ...row })),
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
export function pinFetchedRevision(
  record: LocalRecord, snapshot: JobSnapshot, packet: Packet, source: NonNullable<PinnedPreview['source']>,
): LocalRecord {
  return {
    ...record,
    localRevision: record.localRevision + 1,
    pinnedPreview: structuredClone({ revision: packet.revision, snapshot, packet, source }),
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
