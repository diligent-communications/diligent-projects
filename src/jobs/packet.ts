import { projectLine, type EstimateTemplate } from '../estimate/model.ts';
import { canonicalJson, type JobSnapshot, type LocalRecord } from './revision.ts';

export type PacketLine = {
  id: string;
  name: string;
  category: string;
  unit: string;
  quantity: number | null;
  costCents: number;
  chargeCents: number;
  explanation: string | null;
};

export type Packet = {
  jobId: string;
  customerName: string;
  siteLabel: string;
  revision: number;
  taxApplied: false;
  contractorChargeCents: number;
  lines: PacketLine[];
  incomplete: { id: string; name: string; reason: string }[];
  excluded: { id: string; name: string; costCents: number; reason: string };
  ownerPaid: {
    id: string;
    name: string;
    knownCostCents: number;
    responsibility: string;
    contractorChargeCents: number;
    obligation: string;
  };
  schedule: { id: string; name: string; state: string; date: string; dependsOn: string | null }[];
  specifications: [string, string, string];
  markupReference: { id: string; title: string; note: string; documentName: string | null };
  contractNote: string;
};

const excluded = {
  id: 'L2',
  name: 'Optional item',
  costCents: 15000,
  reason: 'Excluded from the base proposal. This cost is not in the contractor subtotal.',
};

const ownerPaid = {
  id: 'OP1',
  name: 'Permit',
  knownCostCents: 50000,
  responsibility: 'Owner',
  contractorChargeCents: 0,
  obligation: 'The owner pays this known cost directly. It is outside the contractor subtotal.',
};

const schedule = [
  { id: 'SYN-T1', name: 'Start sample work', state: 'confirmed', date: '2026-04-06', dependsOn: null },
  { id: 'SYN-T2', name: 'Follow sample work', state: 'tentative', date: '2026-04-13', dependsOn: 'SYN-T1' },
];

export function buildPacket(snapshot: JobSnapshot, revision: number, template: EstimateTemplate): Packet {
  if (!snapshot.draft) throw new Error('preview_needs_estimate');
  const categoryName = new Map(template.categories.map((category) => [category.id, category.name]));
  const lines: PacketLine[] = [];
  const incomplete: Packet['incomplete'] = [];
  for (const line of snapshot.draft.lines) {
    const projection = projectLine(line);
    if (projection.chargeStatus !== 'ready' || projection.usedCostCents == null || projection.chargeBeforeTaxCents == null) {
      const reason = projection.chargeStatus === 'rounding_undecided'
        ? 'Markup rounding is undecided. This line is not in the packet totals.'
        : projection.chargeStatus === 'out_of_range'
          ? 'The amount is outside the range this estimate can store. This line is not in the packet totals.'
          : 'Quantity missing. This line is incomplete and is not in the packet totals.';
      incomplete.push({ id: line.lineId, name: line.name, reason });
      continue;
    }
    lines.push({
      id: line.lineId,
      name: line.name,
      category: categoryName.get(line.categoryId) ?? line.categoryId,
      unit: line.unit,
      quantity: line.quantity,
      costCents: projection.usedCostCents,
      chargeCents: projection.chargeBeforeTaxCents,
      explanation: line.lineId === 'carpet' && projection.usedCostCents === 0
        ? `${line.note} The laminate allowance is the base, and carpet can be selected instead at no added charge.`
        : null,
    });
  }
  const materials = lines.find((line) => line.id === 'materials');
  const carpet = lines.find((line) => line.id === 'carpet');
  const carpetText = !carpet
    ? 'not in this revision'
    : carpet.costCents === 0
      ? 'the explained zero-cost line'
      : 'included at the contractor charge shown in pricing';
  return {
    jobId: snapshot.jobId,
    customerName: snapshot.customerName,
    siteLabel: snapshot.siteLabel,
    revision,
    taxApplied: false,
    contractorChargeCents: lines.reduce((sum, line) => sum + line.chargeCents, 0),
    lines,
    incomplete,
    excluded: { ...excluded },
    ownerPaid: { ...ownerPaid },
    schedule: schedule.map((task) => ({ ...task })),
    specifications: [
      `Synthetic specification S1. This sample describes only the lines in this revision. Rough carpentry materials quantity is ${materials ? materials.quantity ?? 'unknown' : 'not in this revision'}. Flooring carpet is ${carpetText}. No real building, product, or site is specified here.`,
      'Synthetic specification S2. The schedule template below is a sample pair of tasks. Dates are illustrative. They do not confirm labor, delivery, or access for a real job.',
      'Synthetic specification S3. Excluded optional work stays out of the contractor subtotal. Incomplete lines are listed and are not in that subtotal. The owner-paid permit is listed with its known cost and is not a contractor charge.',
    ],
    markupReference: {
      id: 'SYN-PLAN-1',
      title: 'Synthetic markup complete',
      note: 'Not a measurement. Completed synthetic plan markup reference. This is not a measured takeoff and not a real plan.',
      documentName: snapshot.documents[0]?.name ?? null,
    },
    contractNote: 'Synthetic sample contract fields for this job only. This preview is not legal wording, and it records no signature.',
  };
}

export function pinSavedRevision(record: LocalRecord, template: EstimateTemplate): LocalRecord {
  if (record.saveState !== 'synced' || record.baseRevision == null || record.pending != null || record.conflict != null || record.tabNotice != null) {
    throw new Error('saved_revision_required');
  }
  const snapshot = structuredClone(record.snapshot);
  return {
    ...record,
    pinnedPreview: {
      revision: record.baseRevision,
      snapshot,
      packet: buildPacket(snapshot, record.baseRevision, template),
    },
  };
}

export function previewStatusText(record: LocalRecord): string {
  const pinned = record.pinnedPreview;
  if (!pinned) return 'No saved preview yet.';
  const changed = canonicalJson(record.snapshot) !== canonicalJson(pinned.snapshot);
  const later = changed ? ' Later edits stay on the working draft and do not change this preview.' : '';
  return `Preview of saved revision ${pinned.revision}.${later}`;
}
