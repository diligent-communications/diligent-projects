import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deriveDraft, freezeTemplate, putItem, putLine, readEstimateDraft, reconnect, setManualCost, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { proposalContent } from '../estimate/proposal.ts';
import { buildPacket, canPinPreview, contractorChargeLabel, estimatePacketDigest, packetAmountLabels, pinSavedRevision } from './packet.ts';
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
  assert.equal(packet.taxRateBps, null);
  assert.equal(packet.amounts?.taxCents, 0);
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
  assert.equal(packet.schema, 'estimate-packet/v2');
  assert.deepEqual(packet.ownerPaid, []);
  assert.equal(packet.ownerPaidKnownCents, 0);
  assert.equal(packet.ownerPaidUnknownCount, 0);
  assert.deepEqual(packet.exclusions, []);
  assert.equal(packet.schedule, null);
  assert.deepEqual(packet.plans, [], 'an attached plan appears only when selected');
  assert.equal(packet.contract, null);
  assert.equal(packet.business, null);
  assert.doesNotMatch(JSON.stringify(packet), /sample/i);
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
  assert.equal(edited.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 12000);
  assert.equal(templateOnDisk, readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8'));
  assert.throws(() => pinSavedRevision(edited, template), /saved_revision_required/);
});

test('the packet charge is the sum of the ready lines', () => {
  const snapshot = savedRecord().snapshot;
  const packet = buildPacket(snapshot, 4, template);
  assert.equal(packet.contractorChargeCents, packet.lines.reduce((sum, line) => sum + line.totalCents, 0));
  assert.match(packet.lines.find((line) => line.id === 'carpet')?.explanation ?? '', /lower-cost/);
  assert.deepEqual(packet.specifications, []);
});

test('packet scope keeps saved order and codes, exact grouped prices, and pending plus zero prices', () => {
  const { snapshot } = savedRecord();
  let draft = readEstimateDraft(snapshot.draft!);
  draft = putItem(draft, { itemId: 'framing', name: 'Synthetic revised scope', code: '0690', grouped: true });
  draft = putItem(draft, { itemId: 'synthetic-finish', categoryId: 'rough-carpentry', name: 'Synthetic finish', code: '0695' });
  const fractionalLine = { itemId: 'framing', quantityThousandths: 500, unitCostCents: 1, markupBps: 0 };
  draft = putLine(draft, { ...fractionalLine, lineId: 'materials' });
  draft = putLine(draft, { ...fractionalLine, lineId: 'synthetic-join', name: 'Synthetic join' });
  draft = putLine(draft, { lineId: 'synthetic-pending', itemId: 'synthetic-finish', name: 'Synthetic pending' });
  draft = { ...draft, taxRateBps: 1000, categories: [...draft.categories].reverse(), items: [...draft.items].reverse() };

  const packet = buildPacket({ ...snapshot, draft }, 4, template);
  assert.deepEqual(packet.categories, [
    { categoryId: 'flooring', name: 'Flooring', code: '0900', pricedTotalCents: 0, incomplete: true, items: [
      { itemId: 'flooring-and-doors', name: 'Flooring and doors', code: '0910', pricedTotalCents: 0, incomplete: true },
    ] },
    { categoryId: 'rough-carpentry', name: 'Rough carpentry', code: '0600', pricedTotalCents: 1, incomplete: true, items: [
      { itemId: 'synthetic-finish', name: 'Synthetic finish', code: '0695', pricedTotalCents: null, incomplete: true },
      { itemId: 'framing', name: 'Synthetic revised scope', code: '0690', pricedTotalCents: 1, incomplete: false },
    ] },
  ]);
  assert.equal(packet.contractorChargeCents, 1);
  const digest = estimatePacketDigest(packet);
  const changed = { ...packet, categories: [...packet.categories].reverse() };
  assert.notEqual(estimatePacketDigest(changed), digest);
});

test('scope totals keep unknown tax pending and retain known prices through zero and nonzero rates', () => {
  const { snapshot } = savedRecord();
  let draft = readEstimateDraft(snapshot.draft!);
  draft = putItem(draft, { itemId: 'framing', grouped: true });
  draft = putItem(draft, { itemId: 'synthetic-labor', categoryId: 'rough-carpentry', name: 'Synthetic labor' });
  draft = putLine(draft, { lineId: 'synthetic-group-labor', itemId: 'framing', name: 'Synthetic group labor',
    quantityThousandths: 500, unitCostCents: 201, markupBps: 0, taxable: false });
  draft = putLine(draft, { lineId: 'synthetic-labor-line', itemId: 'synthetic-labor', name: 'Synthetic labor line',
    quantityThousandths: 1000, unitCostCents: 200, markupBps: 0, taxable: false });
  draft = putLine(draft, { lineId: 'exterior-doors', quantityThousandths: 1000 });
  draft = putItem(draft, { itemId: 'synthetic-zero', categoryId: 'flooring', name: 'Synthetic zero' });
  draft = putLine(draft, { lineId: 'synthetic-zero-line', itemId: 'synthetic-zero', name: 'Synthetic zero line',
    quantityThousandths: 1000, unitCostCents: 0, markupBps: 0 });
  draft = putItem(draft, { itemId: 'synthetic-supply', categoryId: 'flooring', name: 'Synthetic supply' });
  draft = putLine(draft, { lineId: 'synthetic-supply-line', itemId: 'synthetic-supply', name: 'Synthetic supply line',
    quantityThousandths: 1000, unitCostCents: 1000, markupBps: 0 });

  const prices = (taxRateBps: number | null) => buildPacket({ ...snapshot, draft: { ...draft, taxRateBps } }, 4, template)
    .categories.map((category) => [category.categoryId, category.pricedTotalCents, category.incomplete, category.items
      .map(({ itemId, pricedTotalCents, incomplete }) => [itemId, pricedTotalCents, incomplete])]);

  assert.deepEqual(prices(null), [
    ['rough-carpentry', 301, true, [['framing', 101, true], ['synthetic-labor', 200, false]]],
    ['flooring', 0, true, [['flooring-and-doors', 0, true], ['synthetic-zero', 0, false], ['synthetic-supply', null, true]]],
  ]);
  assert.deepEqual(prices(0), [
    ['rough-carpentry', 22301, false, [['framing', 22101, false], ['synthetic-labor', 200, false]]],
    ['flooring', 50500, false, [['flooring-and-doors', 49500, false], ['synthetic-zero', 0, false], ['synthetic-supply', 1000, false]]],
  ]);
  assert.deepEqual(prices(825), [
    ['rough-carpentry', 24116, false, [['framing', 23916, false], ['synthetic-labor', 200, false]]],
    ['flooring', 54667, false, [['flooring-and-doors', 53584, false], ['synthetic-zero', 0, false], ['synthetic-supply', 1083, false]]],
  ]);
});

test('without a tax rate a fractional zero charge is known only at the ungrouped rounding boundary', () => {
  const { snapshot } = savedRecord();
  let draft = readEstimateDraft(snapshot.draft!);
  draft = putItem(draft, { itemId: 'synthetic-fraction-group', categoryId: 'rough-carpentry', name: 'Synthetic group', grouped: true });
  const fractional = { quantityThousandths: 1, unitCostCents: 475, markupBps: 0, taxable: true };
  draft = putLine(draft, { ...fractional, lineId: 'materials' });
  draft = putLine(draft, { ...fractional, lineId: 'synthetic-fraction', itemId: 'synthetic-fraction-group', name: 'Synthetic fraction' });
  const packet = buildPacket({ ...snapshot, draft }, 4, template);
  const scope = packet.categories[0]!;
  assert.equal(packet.lines.find(({ id }) => id === 'materials')?.chargeCents, 0);
  assert.equal(scope.pricedTotalCents, 0);
  assert.equal(scope.incomplete, true);
  assert.deepEqual(scope.items.map(({ itemId, pricedTotalCents, incomplete }) => [itemId, pricedTotalCents, incomplete]), [
    ['framing', 0, false],
    ['synthetic-fraction-group', null, true],
  ]);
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
  assert.equal(priced.lines.find((line) => line.id === 'carpet')?.explanation, null);
  assert.equal(priced.lines.find((line) => line.id === 'carpet')?.chargeCents, 100);
});

test('a cleared quantity is reported under incomplete work and a removed line is absent', () => {
  const snapshot = savedRecord().snapshot;
  const draft = setQuantity(setQuantity(snapshot.draft!, 'materials', null), 'carpet', null);
  const packet = buildPacket({ ...snapshot, draft }, 4, template);
  assert.deepEqual(packet.specifications, []);
  assert.equal(packet.lines.some((line) => line.id === 'materials' || line.id === 'carpet'), false);
  assert.match(packet.incomplete.find((line) => line.id === 'materials')?.reason ?? '', /Quantity is missing/);
  assert.match(packet.incomplete.find((line) => line.id === 'carpet')?.reason ?? '', /Quantity is missing/);

  const removed = {
    ...snapshot,
    draft: {
      ...draft,
      lines: draft.lines.filter((line) => line.lineId !== 'materials' && line.lineId !== 'carpet'),
    },
  };
  const absent = buildPacket(removed, 4, template);
  assert.equal([...absent.lines, ...absent.incomplete].some((line) => line.id === 'materials' || line.id === 'carpet'), false);
});

test('Reconnect makes a cleared quantity incomplete while a manual override can price it', () => {
  const snapshot = savedRecord().snapshot;
  const overridden = setManualCost(snapshot.draft!, 'materials', 1005);
  const reconnected = reconnect(overridden, 'materials');
  assert.equal(reconnected.lines.find((line) => line.lineId === 'materials')?.manualCostCents, 1005);
  const draft = setQuantity(setQuantity(reconnected, 'materials', null), 'carpet', null);
  const reconnectedPacket = buildPacket({ ...snapshot, draft }, 31, template);
  assert.match(reconnectedPacket.incomplete.find((line) => line.id === 'materials')?.reason ?? '', /Quantity is missing/);
  assert.match(reconnectedPacket.incomplete.find((line) => line.id === 'carpet')?.reason ?? '', /Quantity is missing/);
  assert.equal(reconnectedPacket.lines.some((line) => line.id === 'materials'), false);

  const stillOverridden = setQuantity(overridden, 'materials', null);
  const active = buildPacket({ ...snapshot, draft: stillOverridden }, 31, template);
  assert.equal(active.lines.find((line) => line.id === 'materials')?.quantity, null);
  assert.equal(active.lines.find((line) => line.id === 'materials')?.costCents, 1005);
  assert.equal(active.incomplete.some((line) => line.id === 'materials'), false);
});

test('a $230.05 line at 10% markup stays in the contractor charge', () => {
  const snapshot = savedRecord().snapshot;
  const draft = setManualCost(snapshot.draft!, 'materials', 23005);
  const packet = buildPacket({ ...snapshot, draft }, 4, template);
  const materials = packet.lines.find((line) => line.id === 'materials');
  assert.equal(materials?.chargeCents, 25306);
  assert.equal(packet.incomplete.some((line) => line.id === 'materials'), false);
  assert.equal(packet.contractorChargeCents, packet.lines.reduce((sum, line) => sum + line.totalCents, 0));
  assert.deepEqual(packet.exclusions, []);
  assert.deepEqual(packet.ownerPaid, []);
  assert.equal(packet.schedule, null);
});

test('the saved proposal keeps account of known and unknown owner costs outside the estimate price', () => {
  const snapshot = savedRecord().snapshot;
  const draft = setQuantity(snapshot.draft!, 'exterior-doors', 3);
  draft.proposal = {
    ...proposalContent(draft),
    specifications: [{ id: 'scope', text: 'Use the listed framing finish.' }],
    ownerPaid: [{ id: 'permit', text: 'Building permit', costCents: 50000 }, { id: 'other-permit', text: 'Street permit', costCents: null }],
    exclusions: [{ id: 'guards', text: 'Gutter guards', costCents: 15000 }, { id: 'landscape', text: 'Landscaping', costCents: null }],
    ownerObligations: [{ id: 'access', text: 'Provide site access.' }],
    planDocumentIds: ['doc-1'],
    scheduleTemplateId: 'house-build-starter',
  };
  const packet = buildPacket({ ...snapshot, draft }, 4, template, {
    business: { name: 'Synthetic Builder', address: '10 Synthetic Way', phone: '', email: '' },
    contract: { text: '{business} proposes {contractAmount} at {jobSite} for {customer} (revision {estimateRevision}, accepted {acceptedDate}).', signerName: 'Synthetic Signer', signerTitle: 'Manager' },
  });
  assert.deepEqual(packet.lines.map((line) => [line.id, line.chargeCents, line.responsibility]), [
    ['materials', 22000, 'Contractor'], ['carpet', 0, 'Contractor'], ['exterior-doors', 148500, 'Contractor'],
  ]);
  assert.equal(packet.contractorChargeCents, 170500);
  assert.deepEqual(packet.specifications, draft.proposal.specifications);
  assert.deepEqual(packet.ownerPaid, draft.proposal.ownerPaid.map((row) => ({ ...row, responsibility: 'Owner', contractorChargeCents: 0 })));
  assert.equal(packet.ownerPaidKnownCents, 50000);
  assert.equal(packet.ownerPaidUnknownCount, 1);
  assert.deepEqual(packet.exclusions, draft.proposal.exclusions);
  assert.deepEqual(packet.ownerObligations, draft.proposal.ownerObligations);
  assert.deepEqual(packet.plans, [{ id: 'doc-1', name: 'synthetic-plan.txt', sha256: 'abc' }]);
  assert.equal(packet.schedule?.name, 'House build starter');
  assert.deepEqual(packet.schedule?.phases.map((phase) => phase.phaseId), ['site', 'framing', 'rough', 'finish']);
  assert.deepEqual(packet.schedule?.phases[0]?.tasks[1], { taskId: 'excavation', name: 'Excavation', durationDays: 2, predecessorId: 'site-layout', lagDays: 0 });
  assert.doesNotMatch(JSON.stringify(packet.schedule), /\d{4}-\d{2}-\d{2}/);
  assert.equal(packet.business?.name, 'Synthetic Builder');
  assert.deepEqual(packet.contract, {
    wording: 'Synthetic Builder proposes $1,705.00 at 100 Synthetic Street for Synthetic Customer (revision 4, accepted {acceptedDate}).',
    signerName: 'Synthetic Signer', signerTitle: 'Manager', terms: null,
  });
  assert.doesNotMatch(JSON.stringify(packet), /sample/i);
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
  const zeroWithoutTemplateId = buildPacket({ ...snapshot, draft: {
    ...carpetOnly, lines: carpetOnly.lines.map((line) => line.lineId === 'carpet' ? { ...line, lineId: 'alternate', note: 'No charge for this alternate.' } : line),
  } }, 4, template);
  assert.equal(zeroWithoutTemplateId.lines[0]?.explanation, 'No charge for this alternate.');
  const previewSource = ['PacketPreview', 'ProposalPaper', 'ContractPaper']
    .map((file) => readFileSync(new URL(`../ui/${file}.tsx`, import.meta.url), 'utf8'))
    .join('\n');
  assert.equal(previewSource.split('contractorChargeLabel(packet.contractorChargeCents)').length - 1, 2, 'one charge on each paper');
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

test('included allowances repeat complete grouped and ungrouped item totals once, keep zero distinct from pending, and are never inferred', () => {
  const { snapshot } = savedRecord();
  let draft = readEstimateDraft(snapshot.draft!);
  // Starter carpet uses unit "allowance" and $0.00; an unmarked item named with "allowance" must stay non-allowance too.
  draft = putLine(draft, { lineId: 'exterior-doors', quantityThousandths: 2000 });
  draft = putItem(draft, { itemId: 'unmarked-allowance', categoryId: 'flooring', code: '0920', name: 'Synthetic tile allowance' });
  draft = putLine(draft, { lineId: 'unmarked-line', itemId: 'unmarked-allowance', name: 'Synthetic tile', quantityThousandths: 1000, unitCostCents: 10_000, markupBps: 0 });
  draft = { ...draft, taxRateBps: 825 };
  const baseline = buildPacket({ ...snapshot, draft }, 4, template);
  assert.equal(Object.hasOwn(baseline, 'allowances'), false);
  assert.ok(baseline.categories.flatMap(({ items }) => items).every((item) => !Object.hasOwn(item, 'allowance')));
  const baselineDigest = estimatePacketDigest(baseline);

  // Add grouped (fractional + mixed tax), ungrouped, zero, partial, and empty allowance items.
  draft = putItem(draft, {
    itemId: 'framing', grouped: true, allowance: true, specification: 'Synthetic framing allowance budget.',
  });
  draft = putLine(draft, { lineId: 'materials', quantityThousandths: 500, unitCostCents: 1, markupBps: 0, taxable: true });
  draft = putLine(draft, { lineId: 'framing-part-2', itemId: 'framing', name: 'Synthetic second half', quantityThousandths: 500, unitCostCents: 1, markupBps: 0, taxable: true });
  draft = putLine(draft, { lineId: 'framing-exempt', itemId: 'framing', name: 'Synthetic exempt part', quantityThousandths: 1000, unitCostCents: 1000, markupBps: 2000, taxable: false });

  draft = putItem(draft, { itemId: 'fixtures', categoryId: 'flooring', code: '0930', name: 'Synthetic plumbing fixtures', allowance: true, specification: 'Faucets and trim.' });
  draft = putLine(draft, { lineId: 'fixtures-main', itemId: 'fixtures', name: 'Fixtures', quantityThousandths: 2000, unitCostCents: 2137, markupBps: 2000, taxable: true });

  draft = putItem(draft, { itemId: 'zero-allowance', categoryId: 'flooring', code: '0940', name: 'Synthetic zero allowance', allowance: true });
  draft = putLine(draft, { lineId: 'zero-line', itemId: 'zero-allowance', name: 'Zero budget', quantityThousandths: 1000, unitCostCents: 0, markupBps: 0, taxable: true });

  const completeWithoutFlags = { ...draft, items: draft.items.map(({ allowance: _a, ...item }) => item) };
  const withoutFlagsPacket = buildPacket({ ...snapshot, draft: completeWithoutFlags }, 4, template);
  const withFlagsPacket = buildPacket({ ...snapshot, draft }, 4, template);

  // Marking items as allowances never changes contractor totals, category totals, item totals, or Draw lines.
  assert.equal(withFlagsPacket.contractorChargeCents, withoutFlagsPacket.contractorChargeCents);
  assert.deepEqual(withFlagsPacket.amounts, withoutFlagsPacket.amounts);
  assert.deepEqual(withFlagsPacket.lines, withoutFlagsPacket.lines);
  assert.deepEqual(
    withFlagsPacket.categories.map(({ categoryId, pricedTotalCents, incomplete }) => [categoryId, pricedTotalCents, incomplete]),
    withoutFlagsPacket.categories.map(({ categoryId, pricedTotalCents, incomplete }) => [categoryId, pricedTotalCents, incomplete]),
  );

  // Grouped allowance total: exact ($0.01 * 1.0825) + ($10.00 * 1.20) = 1.0825 + 1200 = 1201 cents.
  // Ungrouped fixtures total: round(4274 * 1.20) = 5129; tax = round(5129 * 0.0825) = 423; total = 5552 cents.
  assert.deepEqual(withFlagsPacket.allowances, [
    {
      itemId: 'framing', categoryId: 'rough-carpentry', categoryCode: '0600', categoryName: 'Rough carpentry',
      code: '0610', name: 'Framing', specification: 'Synthetic framing allowance budget.',
      budgetCents: 1201, incomplete: false,
    },
    {
      itemId: 'fixtures', categoryId: 'flooring', categoryCode: '0900', categoryName: 'Flooring',
      code: '0930', name: 'Synthetic plumbing fixtures', specification: 'Faucets and trim.',
      budgetCents: 5552, incomplete: false,
    },
    {
      itemId: 'zero-allowance', categoryId: 'flooring', categoryCode: '0900', categoryName: 'Flooring',
      code: '0940', name: 'Synthetic zero allowance',
      budgetCents: 0, incomplete: false,
    },
  ]);

  // Fixed scope + included allowance budgets reconcile to the exact cent with contractorChargeCents.
  const allowanceSum = withFlagsPacket.allowances!.reduce((sum, entry) => sum + (entry.budgetCents ?? 0), 0);
  const fixedScopeSum = withFlagsPacket.categories.flatMap(({ items }) => items)
    .filter((item) => !item.allowance)
    .reduce((sum, item) => sum + (item.pricedTotalCents ?? 0), 0);
  assert.equal(fixedScopeSum + allowanceSum, withFlagsPacket.contractorChargeCents);

  // Pending tax rate leaves taxable allowances pending (null) while keeping entered $0.00 as 0.
  const pendingTax = buildPacket({ ...snapshot, draft: { ...draft, taxRateBps: null } }, 4, template);
  assert.deepEqual(pendingTax.allowances?.map(({ itemId, budgetCents, incomplete }) => [itemId, budgetCents, incomplete]), [
    ['framing', null, true],
    ['fixtures', null, true],
    ['zero-allowance', 0, false],
  ]);

  // Partial multi-line allowance (one priced, one missing qty) and empty 0-line allowance stay pending (budgetCents: null).
  let withIncomplete = putItem(draft, { itemId: 'partial-allowance', categoryId: 'flooring', code: '0950', name: 'Synthetic partial allowance', allowance: true });
  withIncomplete = putLine(withIncomplete, { lineId: 'partial-priced', itemId: 'partial-allowance', name: 'Priced part', quantityThousandths: 1000, unitCostCents: 5000, markupBps: 0 });
  withIncomplete = putLine(withIncomplete, { lineId: 'partial-missing', itemId: 'partial-allowance', name: 'Pending part' });
  withIncomplete = putItem(withIncomplete, { itemId: 'empty-allowance', categoryId: 'flooring', code: '0960', name: 'Synthetic empty allowance', allowance: true });
  const incompletePacket = buildPacket({ ...snapshot, draft: withIncomplete }, 4, template);
  assert.deepEqual(
    incompletePacket.allowances?.filter(({ itemId }) => itemId === 'partial-allowance' || itemId === 'empty-allowance')
      .map(({ itemId, budgetCents, incomplete }) => [itemId, budgetCents, incomplete]),
    [['partial-allowance', null, true], ['empty-allowance', null, true]],
  );

  // An empty 0-line allowance item keeps its item, parent category, packet.incomplete and labels partial even when every other item is priced.
  const onlyEmptyAllowance = putItem(draft, { itemId: 'empty-allowance', categoryId: 'flooring', code: '0960', name: 'Synthetic empty allowance', allowance: true });
  const emptyPacket = buildPacket({ ...snapshot, draft: onlyEmptyAllowance }, 4, template);
  const flooringCategory = emptyPacket.categories.find(({ categoryId }) => categoryId === 'flooring')!;
  const emptyItem = flooringCategory.items.find(({ itemId }) => itemId === 'empty-allowance')!;
  assert.deepEqual([emptyItem.allowance, emptyItem.pricedTotalCents, emptyItem.incomplete], [true, null, true]);
  assert.equal(flooringCategory.incomplete, true);
  assert.equal(flooringCategory.pricedTotalCents, withFlagsPacket.categories.find(({ categoryId }) => categoryId === 'flooring')!.pricedTotalCents);
  assert.deepEqual(emptyPacket.incomplete.map(({ id }) => id), ['empty-allowance']);
  assert.equal(packetAmountLabels(emptyPacket).charge, 'Partial contractor proposed charge (incomplete estimate)');
  assert.equal(packetAmountLabels(emptyPacket).subtotal, 'Partial contractor subtotal');

  // Entering an explicit $0.00 line resolves the empty allowance to complete $0.00 across item, category, packet and labels.
  const enteredZero = putLine(onlyEmptyAllowance, { lineId: 'empty-zero-line', itemId: 'empty-allowance', name: 'Zero budget', quantityThousandths: 1000, unitCostCents: 0, markupBps: 0 });
  const resolvedPacket = buildPacket({ ...snapshot, draft: enteredZero }, 4, template);
  const resolvedCategory = resolvedPacket.categories.find(({ categoryId }) => categoryId === 'flooring')!;
  const resolvedItem = resolvedCategory.items.find(({ itemId }) => itemId === 'empty-allowance')!;
  assert.deepEqual([resolvedItem.allowance, resolvedItem.pricedTotalCents, resolvedItem.incomplete], [true, 0, false]);
  assert.equal(resolvedCategory.incomplete, false);
  assert.deepEqual(resolvedPacket.incomplete, []);
  assert.equal(packetAmountLabels(resolvedPacket).charge, 'Contractor proposed charge');
  assert.deepEqual(resolvedPacket.allowances?.find(({ itemId }) => itemId === 'empty-allowance')?.budgetCents, 0);

  // Clearing allowance back to false restores absence and exact baseline digest.
  let cleared = readEstimateDraft(snapshot.draft!);
  cleared = putLine(cleared, { lineId: 'exterior-doors', quantityThousandths: 2000 });
  cleared = putItem(cleared, { itemId: 'unmarked-allowance', categoryId: 'flooring', code: '0920', name: 'Synthetic tile allowance', allowance: true });
  cleared = putLine(cleared, { lineId: 'unmarked-line', itemId: 'unmarked-allowance', name: 'Synthetic tile', quantityThousandths: 1000, unitCostCents: 10_000, markupBps: 0 });
  cleared = putItem({ ...cleared, taxRateBps: 825 }, { itemId: 'unmarked-allowance', allowance: false });
  const clearedPacket = buildPacket({ ...snapshot, draft: cleared }, 4, template);
  assert.equal(Object.hasOwn(clearedPacket, 'allowances'), false);
  assert.equal(estimatePacketDigest(clearedPacket), baselineDigest);
});
