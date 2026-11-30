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
  name: 'Sample excluded item',
  costCents: 15000,
  reason: 'Sample placeholder for this preview. It is not a saved estimate line, and this cost is not in the contractor subtotal.',
};

const ownerPaid = {
  id: 'OP1',
  name: 'Sample owner-paid permit',
  knownCostCents: 50000,
  responsibility: 'Owner',
  contractorChargeCents: 0,
  obligation: 'Sample placeholder. The owner pays this known cost directly. It is outside the contractor subtotal.',
};

const schedule = [
  { id: 'SYN-T1', name: 'Sample schedule: start work', state: 'confirmed', date: '2026-04-06', dependsOn: null },
  { id: 'SYN-T2', name: 'Sample schedule: follow-on work', state: 'tentative', date: '2026-04-13', dependsOn: 'SYN-T1' },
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
        ? 'The markup for this line could not be rounded to the cent. It is not in the contractor total.'
        : projection.chargeStatus === 'out_of_range'
          ? 'The amount is outside the range this estimate can store. This line is not in the contractor total.'
          : 'Quantity is missing. This line is not in the contractor total.';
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
      `This proposal covers the priced lines in saved revision ${revision}. Rough carpentry materials quantity is ${materials ? materials.quantity ?? 'unknown' : 'not in this revision'}. Flooring carpet is ${carpetText}. No real building, product, or site is specified here.`,
      'The schedule below is a sample placeholder, not a saved job schedule. The dates are examples. They do not confirm labor, delivery, or access.',
      'The sample excluded item and the sample owner-paid permit are placeholders. They stay outside the contractor total. Lines with a missing quantity are listed and are not in that total.',
    ],
    markupReference: {
      id: 'SYN-PLAN-1',
      title: 'Sample plan markup',
      note: 'Sample placeholder, not a measurement or a real plan.',
      documentName: snapshot.documents[0]?.name ?? null,
    },
    contractNote: 'Sample contract for this job. This preview is not signed legal wording, and it records no signature.',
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
