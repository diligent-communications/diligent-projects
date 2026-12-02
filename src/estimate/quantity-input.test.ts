import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { canPinPreview } from '../jobs/packet.ts';
import { screenStatusText, unsavedEditText, type LocalRecord } from '../jobs/revision.ts';
import { deriveDraft, EstimateInputError, freezeTemplate, manualCostBaseline, manualCostTextUnapplied, reconnect, setManualCost, setQuantity, type EstimateDraft, type EstimateTemplate } from './model.ts';
import {
  applyPendingQuantities,
  commitQuantityText,
  noPendingEstimateEdits,
  pendingEditsBlockPreview,
  pendingQuantityCommits,
  prunePendingEdits,
  quantityEditsBlockPreview,
  quantityFieldAfterTyping,
  quantityFieldFromCommitted,
  quantityOutOfRangeMessage,
  reconcileManualCostField,
  reconcileQuantityField,
  savePendingQuantities,
  visiblePendingEdits,
  decimalQuantityMessage,
  withoutPendingLines,
  type PendingEstimateEdits,
} from './quantity-input.ts';

test('an untouched oversized legacy quantity stays displayed and does not block preview', () => {
  const quantity = '9000000000000001000';
  const field = quantityFieldFromCommitted(quantity);
  assert.equal(field.text, '9000000000000001');
  assert.equal(quantityEditsBlockPreview([field]), false);
  assert.deepEqual(pendingQuantityCommits({ carpet: field }), []);
  assert.equal(commitQuantityText(quantity, field.text).accepted, true);
  assert.equal(commitQuantityText(quantity, '9000000000000002').accepted, false);
  assert.equal(commitQuantityText(quantity, '12.5').quantity, 12500);
});

test('typing 12.5001 over 10 keeps the committed quantity and blocks a preview', () => {
  const steps = ['1', '12', '12..', '12.5001'];
  const seen = steps.map((raw) => quantityFieldAfterTyping(10000, raw));
  for (const field of seen) {
    assert.equal(field.quantity, 10000);
    assert.equal(field.committed, 10000);
    assert.notEqual(field.quantity, 125000);
  }
  assert.equal(seen[0]?.text, '1');
  assert.equal(seen[0]?.error, '');
  assert.equal(quantityEditsBlockPreview([seen[0]!]), true);
  assert.equal(seen[1]?.text, '12');
  assert.equal(seen[1]?.error, '');
  assert.equal(quantityEditsBlockPreview([seen[1]!]), true);
  assert.equal(seen[2]?.text, '12..');
  assert.match(seen[2]?.error ?? '', new RegExp(decimalQuantityMessage));
  assert.match(seen[2]?.error ?? '', /estimate still uses 10/);
  assert.equal(seen[3]?.text, '12.5001');
  assert.match(seen[3]?.error ?? '', new RegExp(decimalQuantityMessage));
  assert.match(seen[3]?.error ?? '', /estimate still uses 10/);
  assert.equal(quantityEditsBlockPreview([seen[3]!]), true);

  const rejected = commitQuantityText(10000, '12.5001');
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.quantity, 10000);
  assert.equal(rejected.text, '12.5001');
  assert.equal(quantityEditsBlockPreview([rejected]), true);

  const reverted = commitQuantityText(10000, '10');
  assert.equal(reverted.accepted, true);
  assert.equal(reverted.quantity, 10000);
  assert.equal(reverted.error, '');
  assert.equal(quantityEditsBlockPreview([reverted]), false);
});

test('entering 12 commits that whole quantity and pasting 12.5001 never stores 125', () => {
  const typed = quantityFieldAfterTyping(10000, '12');
  assert.equal(typed.quantity, 10000);
  const committed = commitQuantityText(typed.committed, typed.text);
  assert.equal(committed.accepted, true);
  assert.equal(committed.quantity, 12000);
  assert.equal(committed.text, '12');
  assert.equal(committed.error, '');
  assert.equal(quantityEditsBlockPreview([committed]), false);

  const pasted = quantityFieldAfterTyping(12000, '12.5001');
  assert.equal(pasted.text, '12.5001');
  assert.equal(pasted.quantity, 12000);
  assert.match(pasted.error, new RegExp(decimalQuantityMessage));
  assert.notEqual(pasted.quantity, 125000);
  const pastedCommit = commitQuantityText(12000, '12.5001');
  assert.equal(pastedCommit.accepted, false);
  assert.equal(pastedCommit.quantity, 12000);

  const pastedOntoEmpty = quantityFieldAfterTyping(null, '12.5001');
  assert.equal(pastedOntoEmpty.text, '12.5001');
  assert.equal(pastedOntoEmpty.quantity, null);
  assert.match(pastedOntoEmpty.error, /estimate still uses no quantity/);
  assert.notEqual(pastedOntoEmpty.quantity, 125000);
});

test('an external draft replacement resyncs the input and an unchanged committed quantity keeps 12.5001', () => {
  const typed = quantityFieldAfterTyping(14000, '12.5001');
  assert.equal(typed.text, '12.5001');
  assert.match(typed.error, new RegExp(decimalQuantityMessage));
  assert.equal(typed.quantity, 14000);
  assert.notEqual(typed.quantity, 125000);
  const stillTyping = reconcileQuantityField(typed, 14000);
  assert.equal(stillTyping.text, '12.5001');
  assert.match(stillTyping.error, new RegExp(decimalQuantityMessage));
  assert.equal(stillTyping.quantity, 14000);

  const same = quantityFieldFromCommitted(14000);
  const replaced = reconcileQuantityField(same, 11000);
  assert.equal(replaced.text, '11');
  assert.equal(replaced.error, '');
  assert.equal(replaced.quantity, 11000);
  assert.equal(replaced.committed, 11000);

  const staleError = reconcileQuantityField(typed, 11000);
  assert.equal(staleError.text, '11');
  assert.equal(staleError.error, '');
  assert.equal(staleError.quantity, 11000);
});

const exitTemplate = freezeTemplate(JSON.parse(readFileSync(new URL('./template.json', import.meta.url), 'utf8')) as EstimateTemplate);

test('decimal quantity commits exactly in thousandths with normalized display text', () => {
  const draft = deriveDraft(exitTemplate, 'SYN-DECIMAL');
  const typed = quantityFieldAfterTyping(10000, '12.500');
  assert.equal(typed.error, '');
  assert.equal(typed.committed, 10000);
  assert.equal(quantityEditsBlockPreview([typed]), true);
  const committed = commitQuantityText(10000, typed.text);
  assert.equal(committed.quantity, 12500);
  assert.equal(committed.text, '12.5');
  assert.equal(committed.accepted, true);
  assert.equal(quantityEditsBlockPreview([committed]), false);
  const saved = applyPendingQuantities(draft, pendingQuantityCommits({ materials: typed }));
  assert.equal(saved.lines[0]?.quantityThousandths, 12500);
  assert.equal(commitQuantityText(null, '.333').quantity, 333);
});

function exitRecord(draft: EstimateDraft): LocalRecord {
  return {
    snapshot: {
      jobId: 'SYN-EXIT',
      customerName: 'Synthetic Customer',
      customerPhone: '555-0100',
      siteLabel: '100 Synthetic Street',
      templateId: exitTemplate.id,
      draft,
      documents: [],
    },
    baseRevision: 3,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 3,
    stored: true,
    browserSaveError: false,
  };
}

function materialsQuantity(draft: EstimateDraft) {
  return draft.lines.find((line) => line.lineId === 'materials')?.quantityThousandths;
}

test('a valid typed 12 over 10 is saved when the user leaves without Enter or blur', () => {
  const draft = setQuantity(deriveDraft(exitTemplate, 'SYN-EXIT'), 'materials', 10);
  const typed = { materials: quantityFieldAfterTyping(10000, '12') };
  assert.equal(quantityEditsBlockPreview(Object.values(typed)), true, 'unsaved until it is in the draft');
  assert.equal(screenStatusText(exitRecord(draft), true), unsavedEditText);
  assert.doesNotMatch(screenStatusText(exitRecord(draft), true), /Synced to the local API/);
  const commits = pendingQuantityCommits(typed);
  assert.deepEqual(commits, [{ lineId: 'materials', committed: 10000, quantity: 12000 }]);
  const saved = applyPendingQuantities(draft, commits);
  assert.equal(materialsQuantity(saved), 12000);
  // pagehide, then the unmount after Back, must not apply it a second time or over a newer value.
  assert.equal(applyPendingQuantities(saved, commits), saved);
  const outside = setQuantity(draft, 'materials', 30);
  assert.equal(applyPendingQuantities(outside, commits), outside);
  // Once the draft has it, the field reconciles to the committed text and nothing is unsaved.
  const settled = reconcileQuantityField(typed.materials, 12000);
  assert.equal(quantityEditsBlockPreview([settled]), false);
  assert.match(screenStatusText(exitRecord(saved), false), /Synced to the local API, revision 3/);
});

test('typing 12.5001 over 10 is never saved on exit, not even as 1 or 12, and keeps the warning and preview block', () => {
  const draft = setQuantity(deriveDraft(exitTemplate, 'SYN-EXIT'), 'materials', 10);
  for (const raw of ['12..', '12.5001', '1.5001', 'abc']) {
    const typed = { materials: quantityFieldAfterTyping(10000, raw) };
    assert.deepEqual(pendingQuantityCommits(typed), [], raw);
    assert.equal(materialsQuantity(applyPendingQuantities(draft, pendingQuantityCommits(typed))), 10000, raw);
    assert.equal(quantityEditsBlockPreview(Object.values(typed)), true, raw);
    assert.equal(canPinPreview(exitRecord(draft), quantityEditsBlockPreview(Object.values(typed))), false, raw);
  }
  assert.equal(canPinPreview(exitRecord(draft), false), true);
  assert.equal(screenStatusText(exitRecord(draft), true), unsavedEditText);
});

test('an unapplied manual cost blocks a preview and reads as unsaved', () => {
  assert.equal(manualCostTextUnapplied('', null), false);
  assert.equal(manualCostTextUnapplied('230', null), true);
  assert.equal(manualCostTextUnapplied('230', 23000), false);
  assert.equal(manualCostTextUnapplied('230.00', 23000), false);
  assert.equal(manualCostTextUnapplied('231', 23000), true);
  assert.equal(manualCostTextUnapplied('', 23000), true, 'a cleared box is not what the estimate uses');
  assert.equal(manualCostTextUnapplied('23.456', 23000), true);
  assert.equal(manualCostTextUnapplied('abc', null), true);
  const draft = setQuantity(deriveDraft(exitTemplate, 'SYN-EXIT'), 'materials', 10);
  const applied = setManualCost(draft, 'materials', 23000);
  const unapplied = manualCostTextUnapplied('250', 23000);
  assert.equal(canPinPreview(exitRecord(applied), unapplied), false);
  assert.equal(canPinPreview(exitRecord(applied), manualCostTextUnapplied('230.00', 23000)), true);
  const offline = { ...exitRecord(applied), saveState: 'offline' as const, syncError: 'unreachable' as const };
  assert.match(screenStatusText(offline, true), /Not saved yet/);
  assert.match(screenStatusText(offline, true), /The local API is unreachable/);
});

test('after Reconnect the manual cost box is empty and clearing it is not an unapplied edit', () => {
  const draft = setQuantity(deriveDraft(exitTemplate, 'SYN-RECONNECT'), 'materials', 10);
  const overridden = setManualCost(draft, 'materials', 23000);
  const line = (value: EstimateDraft) => value.lines.find((item) => item.lineId === 'materials')!;
  assert.equal(manualCostBaseline(line(overridden)), 23000);
  const connected = reconnect(overridden, 'materials');
  assert.equal(line(connected).manualCostCents, 23000, 'the inactive amount is retained');
  assert.equal(manualCostBaseline(line(connected)), null);
  assert.equal(manualCostTextUnapplied('', manualCostBaseline(line(connected))), false);
  assert.equal(canPinPreview(exitRecord(connected), manualCostTextUnapplied('', manualCostBaseline(line(connected)))), true);
  assert.equal(manualCostTextUnapplied('230', manualCostBaseline(line(connected))), true);
});

test('unapplied manual cost and invalid quantity text stay pending across screen switches until applied or cleared', () => {
  const draft = setQuantity(deriveDraft(exitTemplate, 'SYN-ROUTE'), 'materials', 10);
  // Typed on the Estimate screen: 230 in Materials manual cost (not applied) and 12.5001 in a quantity.
  const typed: PendingEstimateEdits = {
    quantityFields: { 'exterior-doors': quantityFieldAfterTyping(null, '12.5001') },
    manualCostFields: { materials: { text: '230', baseline: null } },
  };
  // Leaving Estimate saves no invalid quantity, so the draft is unchanged and the job screen still holds the text.
  assert.deepEqual(pendingQuantityCommits(visiblePendingEdits(typed, exitTemplate, draft).quantityFields), []);
  for (const screen of ['job', 'preview', 'back', 'estimate']) {
    const shown = visiblePendingEdits(typed, exitTemplate, draft);
    assert.equal(shown.manualCostFields.materials?.text, '230', screen);
    assert.equal(shown.quantityFields['exterior-doors']?.text, '12.5001', screen);
    assert.equal(pendingEditsBlockPreview(typed, exitTemplate, draft), true, screen);
    assert.equal(canPinPreview(exitRecord(draft), pendingEditsBlockPreview(typed, exitTemplate, draft)), false, screen);
  }
  assert.equal(pendingEditsBlockPreview(noPendingEstimateEdits, exitTemplate, draft), false);

  // Applying the manual cost resyncs that box; the invalid quantity still blocks.
  const applied = setManualCost(draft, 'materials', 23000);
  assert.equal(visiblePendingEdits(typed, exitTemplate, applied).manualCostFields.materials?.text, '230.00');
  assert.equal(pendingEditsBlockPreview(typed, exitTemplate, applied), true);
  // Clearing the quantity box back to the stored value lifts the block.
  const cleared: PendingEstimateEdits = { ...typed, quantityFields: { 'exterior-doors': quantityFieldAfterTyping(null, '') } };
  assert.equal(pendingEditsBlockPreview(cleared, exitTemplate, applied), false);
  assert.equal(canPinPreview(exitRecord(applied), pendingEditsBlockPreview(cleared, exitTemplate, applied)), true);
  // Clearing the unapplied manual cost text instead also lifts its block.
  const manualCleared: PendingEstimateEdits = { quantityFields: {}, manualCostFields: { materials: { text: '', baseline: null } } };
  assert.equal(pendingEditsBlockPreview(manualCleared, exitTemplate, draft), false);
});

test('a valid typed quantity still commits on leaving Estimate and then stops blocking', () => {
  const draft = setQuantity(deriveDraft(exitTemplate, 'SYN-ROUTE'), 'materials', 10);
  const typed: PendingEstimateEdits = { quantityFields: { materials: quantityFieldAfterTyping(10000, '12') }, manualCostFields: {} };
  assert.equal(pendingEditsBlockPreview(typed, exitTemplate, draft), true);
  const saved = applyPendingQuantities(draft, pendingQuantityCommits(visiblePendingEdits(typed, exitTemplate, draft).quantityFields));
  assert.equal(materialsQuantity(saved), 12000);
  assert.equal(pendingEditsBlockPreview(typed, exitTemplate, saved), false);
});

test('an outside change to the applied manual cost resyncs the box', () => {
  const draft = setManualCost(setQuantity(deriveDraft(exitTemplate, 'SYN-ROUTE'), 'materials', 10), 'materials', 23000);
  const typed: PendingEstimateEdits = { quantityFields: {}, manualCostFields: { materials: { text: '250', baseline: 23000 } } };
  assert.equal(pendingEditsBlockPreview(typed, exitTemplate, draft), true);
  const outside = setManualCost(draft, 'materials', 24000);
  assert.equal(visiblePendingEdits(typed, exitTemplate, outside).manualCostFields.materials?.text, '240.00');
  assert.equal(pendingEditsBlockPreview(typed, exitTemplate, outside), false);
  assert.equal(reconcileManualCostField(undefined, null).text, '');
});

test('N1: a saved quantity is deleted from pending state and does not return when another tab sets the old value back', () => {
  const draft = setQuantity(deriveDraft(exitTemplate, 'SYN-ROUTE'), 'materials', 12);
  const typed: PendingEstimateEdits = { quantityFields: { materials: quantityFieldAfterTyping(12000, '14') }, manualCostFields: {} };
  // Leave Estimate: 14 is saved and that line's pending entry is removed.
  const commits = pendingQuantityCommits(visiblePendingEdits(typed, exitTemplate, draft).quantityFields);
  const saved = applyPendingQuantities(draft, commits);
  assert.equal(materialsQuantity(saved), 14000);
  const afterLeave: PendingEstimateEdits = { ...typed, quantityFields: withoutPendingLines(typed.quantityFields, commits.map((commit) => commit.lineId)) };
  assert.deepEqual(afterLeave.quantityFields, {});
  // Even if the entry had survived, the draft change to 14 prunes it from state rather than hiding it.
  assert.deepEqual(prunePendingEdits(typed, exitTemplate, saved).quantityFields, {});

  // Another tab sets the quantity back to 12.
  const external = setQuantity(saved, 'materials', 12);
  for (const pending of [afterLeave, prunePendingEdits(typed, exitTemplate, saved)]) {
    const pruned = prunePendingEdits(pending, exitTemplate, external);
    assert.deepEqual(pruned, noPendingEstimateEdits);
    assert.equal(visiblePendingEdits(pruned, exitTemplate, external).quantityFields.materials?.text, '12');
    assert.equal(pendingEditsBlockPreview(pruned, exitTemplate, external), false);
    assert.equal(canPinPreview(exitRecord(external), pendingEditsBlockPreview(pruned, exitTemplate, external)), true);
    // A later leave or hidden-tab flush saves nothing, so 12 is not overwritten with 14.
    const later = pendingQuantityCommits(visiblePendingEdits(pruned, exitTemplate, external).quantityFields);
    assert.deepEqual(later, []);
    assert.equal(materialsQuantity(applyPendingQuantities(external, later)), 12000);
  }
});

test('N2: an applied manual cost is deleted from pending state, so Reconnect leaves an empty, synced box', () => {
  const line = (value: EstimateDraft) => value.lines.find((item) => item.lineId === 'materials')!;
  const draft = setQuantity(deriveDraft(exitTemplate, 'SYN-ROUTE'), 'materials', 10);
  const typed: PendingEstimateEdits = { quantityFields: {}, manualCostFields: { materials: { text: '230', baseline: manualCostBaseline(line(draft)) } } };
  assert.equal(pendingEditsBlockPreview(typed, exitTemplate, draft), true);
  // Use manual cost: 230.00 is applied and the entry is removed.
  const applied = setManualCost(draft, 'materials', 23000);
  const afterApply: PendingEstimateEdits = { ...typed, manualCostFields: withoutPendingLines(typed.manualCostFields, ['materials']) };
  assert.deepEqual(afterApply.manualCostFields, {});
  assert.deepEqual(prunePendingEdits(typed, exitTemplate, applied).manualCostFields, {});
  assert.equal(visiblePendingEdits(afterApply, exitTemplate, applied).manualCostFields.materials?.text, '230.00');

  // Reconnect without reloading: the baseline returns to none.
  const connected = reconnect(applied, 'materials');
  for (const pending of [afterApply, prunePendingEdits(typed, exitTemplate, applied)]) {
    const pruned = prunePendingEdits(pending, exitTemplate, connected);
    assert.deepEqual(pruned.manualCostFields, {});
    assert.equal(visiblePendingEdits(pruned, exitTemplate, connected).manualCostFields.materials?.text, '');
    const unsavedEdit = pendingEditsBlockPreview(pruned, exitTemplate, connected);
    assert.equal(unsavedEdit, false);
    assert.equal(canPinPreview(exitRecord(connected), unsavedEdit), true);
  }
});

test('pruning keeps 12.5001 and unapplied 230 typed against an unchanged draft, and drops only stale lines', () => {
  const draft = setQuantity(deriveDraft(exitTemplate, 'SYN-ROUTE'), 'materials', 10);
  const typed: PendingEstimateEdits = {
    quantityFields: { 'exterior-doors': quantityFieldAfterTyping(null, '12.5001') },
    manualCostFields: { materials: { text: '230', baseline: null } },
  };
  assert.equal(prunePendingEdits(typed, exitTemplate, draft), typed, 'nothing stale, same object');
  for (const screen of ['job', 'preview', 'back', 'estimate']) {
    const kept = prunePendingEdits(typed, exitTemplate, draft);
    assert.equal(kept.quantityFields['exterior-doors']?.text, '12.5001', screen);
    assert.equal(kept.manualCostFields.materials?.text, '230', screen);
    assert.equal(pendingEditsBlockPreview(kept, exitTemplate, draft), true, screen);
  }
  // An actual change to Materials drops only the Materials manual text; the 12.5001 quantity still blocks.
  const changed = setManualCost(draft, 'materials', 24000);
  const pruned = prunePendingEdits(typed, exitTemplate, changed);
  assert.deepEqual(pruned.manualCostFields, {});
  assert.equal(pruned.quantityFields['exterior-doors']?.text, '12.5001');
  assert.equal(pendingEditsBlockPreview(pruned, exitTemplate, changed), true);
});

test('exit save keeps a refused out-of-range quantity and its error pending, and removes only the applied line', () => {
  const draft = setQuantity(deriveDraft(exitTemplate, 'SYN-RANGE'), 'materials', 10);
  assert.throws(() => setQuantity(draft, 'materials', 500000000), (error) => error instanceof EstimateInputError && error.code === 'amount_out_of_range');
  const typed: PendingEstimateEdits = {
    quantityFields: {
      materials: quantityFieldAfterTyping(10000, '500000000'),
      'exterior-doors': quantityFieldAfterTyping(null, '3'),
    },
    manualCostFields: {},
  };
  const commits = pendingQuantityCommits(visiblePendingEdits(typed, exitTemplate, draft).quantityFields);
  assert.deepEqual(commits.map((commit) => commit.lineId).sort(), ['exterior-doors', 'materials']);

  // pagehide, a hidden tab, Back or another screen: the valid line is saved, the out-of-range line is refused.
  const outcome = savePendingQuantities(draft, commits);
  assert.deepEqual(outcome.applied, ['exterior-doors']);
  assert.equal(outcome.draft.lines.find((line) => line.lineId === 'exterior-doors')?.quantityThousandths, 3000);
  assert.equal(materialsQuantity(outcome.draft), 10000, 'the draft keeps the quantity the out-of-range text was typed over');
  assert.deepEqual(Object.keys(outcome.refused), ['materials']);
  assert.equal(outcome.refused.materials?.text, '500000000');
  assert.equal(outcome.refused.materials?.committed, 10000);
  assert.equal(outcome.refused.materials?.error, quantityOutOfRangeMessage);
  assert.equal(applyPendingQuantities(draft, commits).lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 10000);

  // Pending state after the exit save: the applied line is gone, the refused line keeps its text and range error.
  const afterLeave: PendingEstimateEdits = {
    ...typed,
    quantityFields: { ...withoutPendingLines(typed.quantityFields, outcome.applied), ...outcome.refused },
  };
  assert.deepEqual(Object.keys(afterLeave.quantityFields), ['materials']);
  assert.deepEqual(prunePendingEdits(afterLeave, exitTemplate, outcome.draft), afterLeave, 'the refused entry is not pruned');
  const shown = visiblePendingEdits(afterLeave, exitTemplate, outcome.draft).quantityFields;
  assert.equal(shown.materials?.text, '500000000');
  assert.equal(shown.materials?.error, quantityOutOfRangeMessage);
  assert.equal(shown['exterior-doors']?.text, '3');
  assert.equal(pendingEditsBlockPreview(afterLeave, exitTemplate, outcome.draft), true);
  assert.equal(canPinPreview(exitRecord(outcome.draft), pendingEditsBlockPreview(afterLeave, exitTemplate, outcome.draft)), false);
  assert.equal(screenStatusText(exitRecord(outcome.draft), pendingEditsBlockPreview(afterLeave, exitTemplate, outcome.draft)), unsavedEditText);

  // A second exit (pagehide, then the unmount) refuses it again and changes nothing.
  const again = savePendingQuantities(outcome.draft, pendingQuantityCommits(shown));
  assert.equal(again.draft, outcome.draft);
  assert.deepEqual(again.applied, []);
  assert.equal(again.refused.materials?.error, quantityOutOfRangeMessage);
});
