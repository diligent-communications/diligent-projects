import type { ContractWording } from '../billing/contract-wording.ts';
import { businessLetterhead, type BusinessLetterhead } from '../billing/model.ts';
import { wordingField } from '../billing/wording-fields.ts';
import { sha256Hex } from '../draws/packet.ts';
import { formatCents, formatQuantity, projectLine, readEstimateDraft, summarizeEstimate, type EstimateAmounts, type EstimateTemplate } from '../estimate/model.ts';
import { proposalContent, type ProposalCostRow, type ProposalRow } from '../estimate/proposal.ts';
import { findScheduleTemplate, type ScheduleTemplate } from '../schedule/templates.ts';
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
  explanation: string | null;
  responsibility: 'Contractor';
};

type PacketOwnerCost = ProposalCostRow & { responsibility: 'Owner'; contractorChargeCents: 0 };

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
  lines: PacketLine[];
  incomplete: { id: string; name: string; reason: string; taxable?: boolean }[];
  specifications: ProposalRow[];
  ownerPaid: PacketOwnerCost[];
  ownerPaidKnownCents: number | null;
  ownerPaidUnknownCount: number;
  schedule: ScheduleTemplate | null;
  plans: Pick<JobDocument, 'id' | 'name' | 'sha256'>[];
  exclusions: ProposalCostRow[];
  ownerObligations: ProposalRow[];
  business: BusinessLetterhead | null;
  contract: { wording: string; signerName: string; signerTitle: string; terms: null } | null;
};

type InclusivePacket = Omit<Packet, 'schema' | 'taxRateBps' | 'amounts' | 'lines'> & {
  schema: 'estimate-packet/v2';
  taxRateBps: number | null;
  amounts: EstimateAmounts;
  lines: (PacketLine & { taxable: boolean; taxCents: number; totalCents: number })[];
};

export function estimatePacketDigest({ digest: _digest, ...content }: Pick<Packet, 'jobId' | 'revision' | 'digest'>): string {
  return sha256Hex(canonicalJson(content));
}

type PacketContext = {
  business: BusinessLetterhead;
  contract: ContractWording;
};

export function buildPacket(snapshot: JobSnapshot, revision: number, template: EstimateTemplate, context?: PacketContext): InclusivePacket {
  if (!snapshot.draft) throw new Error('preview_needs_estimate');
  const draft = readEstimateDraft(snapshot.draft);
  const categoryName = new Map(template.categories.map((category) => [category.id, category.name]));
  const lines: InclusivePacket['lines'] = [];
  const incomplete: Packet['incomplete'] = [];
  const projections = draft.lines.map((line) => projectLine(line, draft.defaultMarkupBps, draft.taxRateBps));
  for (const [index, line] of draft.lines.entries()) {
    const projection = projections[index]!;
    const { usedCostCents, chargeBeforeTaxCents, taxCents, totalCents } = projection;
    if (usedCostCents === null || chargeBeforeTaxCents === null || taxCents === null || totalCents === null) {
      const reason = projection.chargeStatus === 'out_of_range'
        ? 'The amount is outside the range this estimate can store. This line is not in the contractor total.'
        : projection.quantityStatus === 'missing'
          ? 'Quantity is missing. This line is not in the contractor total.'
          : 'Unit cost is missing. This line is not in the contractor total.';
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

  const { amounts } = summarizeEstimate(projections);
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
    lines,
    incomplete,
    specifications: proposal.specifications.map((row) => ({ ...row })),
    ownerPaid,
    ownerPaidKnownCents: Number.isSafeInteger(ownerPaidKnownCents) ? ownerPaidKnownCents : null,
    ownerPaidUnknownCount,
    schedule: structuredClone(schedule),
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
