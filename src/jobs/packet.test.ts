import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deriveDraft, freezeTemplate, reconnect, setManualCost, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { buildPacket, canPinPreview, contractorChargeLabel, packetAmountLabels, pinSavedRevision } from './packet.ts';
import { canonicalJson, type LocalRecord } from './revision.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);
const templateOnDisk = readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8');

function savedRecord(): LocalRecord {
  return {
    snapshot: {
      jobId: 'SYN-JOB-1',
      customerName: 'Synthetic Customer',
      customerPhone: '555-0100',
      siteLabel: '100 Synthetic Street',
      templateId: template.id,
      draft: deriveDraft(template, 'SYN-JOB-1'),
      documents: [{ id: 'doc-1', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 80, sha256: 'abc' }],
    },
    baseRevision: 4,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: { 'doc-1': 'server' },
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 4,
    stored: true,
    browserSaveError: false,
  };
}

test('a saved revision previews the starter charge and leaves later edits outside that preview', () => {
  const record = savedRecord();
  const pinned = pinSavedRevision(record, template);
  const packet = pinned.pinnedPreview?.packet;
  if (!packet) throw new Error('missing_preview');
  assert.equal(packet.revision, 4);
  assert.equal(packet.contractorChargeCents, 22000);
  assert.equal(packet.taxApplied, false);
  const materials = packet.lines.find((line) => line.id === 'materials');
  const carpet = packet.lines.find((line) => line.id === 'carpet');
  assert.equal(materials?.quantity, 10);
  assert.equal(materials?.chargeCents, 22000);
  assert.equal(carpet?.costCents, 0);
  assert.equal(carpet?.explanation, '$0.00 lower-cost carpet substitution covered under the laminate flooring allowance. There is no added charge when carpet is substituted for laminate.');
  assert.equal(carpet?.explanation?.includes('tile'), false);
  assert.equal(carpet?.explanation?.includes('excluded from'), false);
  assert.equal(packetAmountLabels(packet).charge, 'Partial contractor proposed charge (incomplete estimate)');
  assert.equal(packetAmountLabels(packet).subtotal, 'Partial contractor subtotal');
  assert.equal(packet.lines.some((line) => line.id === 'exterior-doors'), false);
  assert.match(packet.incomplete.find((line) => line.id === 'exterior-doors')?.reason ?? '', /Quantity is missing/);
  assert.equal(packet.ownerPaid.knownCostCents, 50000);
  assert.equal(packet.ownerPaid.contractorChargeCents, 0);
  assert.equal(packet.excluded.costCents, 15000);
  assert.equal(packet.schedule[0]?.id, 'SYN-T1');
  assert.equal(packet.markupReference.id, 'SYN-PLAN-1');
  assert.equal(packet.markupReference.documentName, null);
  assert.equal(packet.markupReference.note, 'Sample plan markup placeholder (not generated from uploaded attachments)');
  assert.equal(packet.markupReference.note.includes(record.snapshot.documents[0]?.name ?? 'synthetic-plan.txt'), false);
  assert.match(packet.contractNote, /no signature/);
  assert.equal(canonicalJson(pinned.snapshot), canonicalJson(record.snapshot));

  const edited = {
    ...pinned,
    snapshot: {
      ...pinned.snapshot,
      draft: setQuantity(pinned.snapshot.draft!, 'materials', 12),
    },
    pending: { opId: 'op-later', snapshot: pinned.snapshot, submitted: false },
    saveState: 'local' as const,
  };
  assert.equal(edited.pinnedPreview?.packet.lines.find((line) => line.id === 'materials')?.quantity, 10);
  assert.equal(edited.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity, 12);
  assert.equal(templateOnDisk, readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8'));
  assert.throws(() => pinSavedRevision(edited, template), /saved_revision_required/);
});

test('the packet charge is the sum of the ready lines', () => {
  const snapshot = savedRecord().snapshot;
  const packet = buildPacket(snapshot, 4, template);
  assert.equal(packet.contractorChargeCents, packet.lines.reduce((sum, line) => sum + line.chargeCents, 0));
  assert.match(packet.specifications[0] ?? '', /zero-cost/);
  assert.equal(packet.specifications.some((text) => text.includes('second letter page')), false);
});

test('a ready manual charge stays in the packet when quantity is unknown', () => {
  const snapshot = savedRecord().snapshot;
  const draft = setManualCost(snapshot.draft!, 'exterior-doors', 45000);
  const packet = buildPacket({ ...snapshot, draft }, 4, template);
  const doors = packet.lines.find((line) => line.id === 'exterior-doors');
  assert.equal(doors?.quantity, null);
  assert.equal(doors?.chargeCents, 49500);
  assert.equal(packet.incomplete.some((line) => line.id === 'exterior-doors'), false);
  assert.equal(packet.contractorChargeCents, 22000 + 49500);
  assert.equal(packetAmountLabels(packet).charge, 'Contractor proposed charge');
  assert.equal(packetAmountLabels(packet).subtotal, 'Contractor subtotal');
  const carpeted = setManualCost(draft, 'carpet', 100);
  const priced = buildPacket({ ...snapshot, draft: carpeted }, 4, template);
  assert.equal(priced.specifications.some((text) => text.includes('zero-cost')), false);
  assert.equal(priced.lines.find((line) => line.id === 'carpet')?.chargeCents, 100);
});

test('a cleared quantity is pending in specifications and is not called absent', () => {
  const snapshot = savedRecord().snapshot;
  const draft = setQuantity(setQuantity(snapshot.draft!, 'materials', null), 'carpet', null);
  const packet = buildPacket({ ...snapshot, draft }, 4, template);
  const specifications = packet.specifications.join('\n');
  assert.match(specifications, /Rough carpentry materials quantity is pending and not yet entered/);
  assert.match(specifications, /Flooring carpet is pending and not yet entered/);
  assert.equal(specifications.includes('not in this revision'), false);
  assert.match(packet.incomplete.find((line) => line.id === 'materials')?.reason ?? '', /Quantity is missing/);
  assert.match(packet.incomplete.find((line) => line.id === 'carpet')?.reason ?? '', /Quantity is missing/);

  const removed = {
    ...snapshot,
    draft: {
      ...draft,
      lines: draft.lines.filter((line) => line.lineId !== 'materials' && line.lineId !== 'carpet'),
    },
  };
  const absent = buildPacket(removed, 4, template).specifications.join('\n');
  assert.match(absent, /Rough carpentry materials quantity is not in this revision/);
  assert.match(absent, /Flooring carpet is not in this revision/);
});

test('a cleared quantity after an override and Reconnect is still pending, not unknown', () => {
  const snapshot = savedRecord().snapshot;
  const overridden = setManualCost(snapshot.draft!, 'materials', 1005);
  const reconnected = reconnect(overridden, 'materials');
  assert.equal(reconnected.lines.find((line) => line.lineId === 'materials')?.manualCostCents, 1005);
  const draft = setQuantity(setQuantity(reconnected, 'materials', null), 'carpet', null);
  const specifications = buildPacket({ ...snapshot, draft }, 31, template).specifications.join('\n');
  assert.match(specifications, /Rough carpentry materials quantity is pending and not yet entered/);
  assert.match(specifications, /Flooring carpet is pending and not yet entered/);
  assert.equal(specifications.includes('quantity is unknown'), false);

  const stillOverridden = setQuantity(overridden, 'materials', null);
  const active = buildPacket({ ...snapshot, draft: stillOverridden }, 31, template).specifications.join('\n');
  assert.match(active, /Rough carpentry materials quantity is unknown/);
});

test('a $230.05 line at 10% markup stays in the contractor charge', () => {
  const snapshot = savedRecord().snapshot;
  const draft = setManualCost(snapshot.draft!, 'materials', 23005);
  const packet = buildPacket({ ...snapshot, draft }, 4, template);
  const materials = packet.lines.find((line) => line.id === 'materials');
  assert.equal(materials?.chargeCents, 25306);
  assert.equal(packet.incomplete.some((line) => line.id === 'materials'), false);
  assert.equal(packet.contractorChargeCents, packet.lines.reduce((sum, line) => sum + line.chargeCents, 0));
  assert.match(packet.excluded.name, /Sample excluded item/);
  assert.match(packet.ownerPaid.name, /Sample owner-paid permit/);
  assert.match(packet.schedule[0]?.name ?? '', /Sample schedule/);
});

test('a proposal with no priced lines is unknown, and an explicit $0 line stays $0.00', () => {
  const snapshot = savedRecord().snapshot;
  const cleared = setQuantity(setQuantity(snapshot.draft!, 'materials', null), 'carpet', null);
  const unknown = buildPacket({ ...snapshot, draft: cleared }, 4, template);
  assert.equal(unknown.lines.length, 0);
  assert.equal(unknown.contractorChargeCents, null);
  assert.notEqual(unknown.contractorChargeCents, 0);
  assert.equal(contractorChargeLabel(unknown.contractorChargeCents), 'Unknown (no priced lines)');

  const carpetOnly = setQuantity(snapshot.draft!, 'materials', null);
  const zero = buildPacket({ ...snapshot, draft: carpetOnly }, 4, template);
  const carpet = zero.lines.find((line) => line.id === 'carpet');
  assert.equal(carpet?.quantity, 1);
  assert.equal(carpet?.costCents, 0);
  assert.equal(zero.lines.length, 1);
  assert.equal(zero.contractorChargeCents, 0);
  assert.equal(contractorChargeLabel(zero.contractorChargeCents), '$0.00');
  const previewSource = ['PacketPreview', 'ProposalPaper', 'ContractPaper']
    .map((file) => readFileSync(new URL(`../ui/${file}.tsx`, import.meta.url), 'utf8'))
    .join('\n');
  assert.equal(previewSource.split('contractorChargeLabel(packet.contractorChargeCents)').length - 1, 3);
  assert.equal(previewSource.includes('Attached source on this job'), false);
  assert.equal(previewSource.includes('documents[0]'), false);
});

test('a preview can be pinned only when details, quantities, and the saved copy are ready', () => {
  const ready = savedRecord();
  assert.equal(canPinPreview(ready, false), true);

  const blankName = savedRecord();
  blankName.snapshot = { ...blankName.snapshot, customerName: '' };
  assert.equal(canPinPreview(blankName, false), false);

  const blankSite = savedRecord();
  blankSite.snapshot = { ...blankSite.snapshot, siteLabel: '   ' };
  assert.equal(canPinPreview(blankSite, false), false);

  assert.equal(canPinPreview(ready, true), false);
  assert.equal(canPinPreview({
    ...ready,
    conflict: { serverRevision: 3, serverSnapshot: ready.snapshot },
  }, false), false);
  assert.equal(canPinPreview({
    ...ready,
    tabNotice: { localRevision: 5, snapshot: ready.snapshot },
  }, false), false);
});
