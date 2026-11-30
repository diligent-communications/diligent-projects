import assert from 'node:assert/strict';
import test from 'node:test';
import {
  commitQuantityText,
  quantityEditsBlockPreview,
  quantityFieldAfterTyping,
  quantityFieldFromCommitted,
  reconcileQuantityField,
  wholeQuantityMessage,
} from './quantity-input.ts';

test('typing 12.5 over 10 keeps the committed quantity and blocks a preview', () => {
  const steps = ['1', '12', '12.', '12.5'];
  const seen = steps.map((raw) => quantityFieldAfterTyping(10, raw));
  for (const field of seen) {
    assert.equal(field.quantity, 10);
    assert.equal(field.committed, 10);
    assert.notEqual(field.quantity, 125);
  }
  assert.equal(seen[0]?.text, '1');
  assert.equal(seen[0]?.error, '');
  assert.equal(quantityEditsBlockPreview([seen[0]!]), true);
  assert.equal(seen[1]?.text, '12');
  assert.equal(seen[1]?.error, '');
  assert.equal(quantityEditsBlockPreview([seen[1]!]), true);
  assert.equal(seen[2]?.text, '12.');
  assert.match(seen[2]?.error ?? '', new RegExp(wholeQuantityMessage));
  assert.match(seen[2]?.error ?? '', /estimate still uses 10/);
  assert.equal(seen[3]?.text, '12.5');
  assert.match(seen[3]?.error ?? '', new RegExp(wholeQuantityMessage));
  assert.match(seen[3]?.error ?? '', /estimate still uses 10/);
  assert.equal(quantityEditsBlockPreview([seen[3]!]), true);

  const rejected = commitQuantityText(10, '12.5');
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.quantity, 10);
  assert.equal(rejected.text, '12.5');
  assert.equal(quantityEditsBlockPreview([rejected]), true);

  const reverted = commitQuantityText(10, '10');
  assert.equal(reverted.accepted, true);
  assert.equal(reverted.quantity, 10);
  assert.equal(reverted.error, '');
  assert.equal(quantityEditsBlockPreview([reverted]), false);
});

test('entering 12 commits that whole quantity and pasting 12.5 never stores 125', () => {
  const typed = quantityFieldAfterTyping(10, '12');
  assert.equal(typed.quantity, 10);
  const committed = commitQuantityText(typed.committed, typed.text);
  assert.equal(committed.accepted, true);
  assert.equal(committed.quantity, 12);
  assert.equal(committed.text, '12');
  assert.equal(committed.error, '');
  assert.equal(quantityEditsBlockPreview([committed]), false);

  const pasted = quantityFieldAfterTyping(12, '12.5');
  assert.equal(pasted.text, '12.5');
  assert.equal(pasted.quantity, 12);
  assert.match(pasted.error, new RegExp(wholeQuantityMessage));
  assert.notEqual(pasted.quantity, 125);
  const pastedCommit = commitQuantityText(12, '12.5');
  assert.equal(pastedCommit.accepted, false);
  assert.equal(pastedCommit.quantity, 12);

  const pastedOntoEmpty = quantityFieldAfterTyping(null, '12.5');
  assert.equal(pastedOntoEmpty.text, '12.5');
  assert.equal(pastedOntoEmpty.quantity, null);
  assert.match(pastedOntoEmpty.error, /estimate still uses no quantity/);
  assert.notEqual(pastedOntoEmpty.quantity, 125);
});

test('an external draft replacement resyncs the input and an unchanged committed quantity keeps 12.5', () => {
  const typed = quantityFieldAfterTyping(14, '12.5');
  assert.equal(typed.text, '12.5');
  assert.match(typed.error, new RegExp(wholeQuantityMessage));
  assert.equal(typed.quantity, 14);
  assert.notEqual(typed.quantity, 125);
  const stillTyping = reconcileQuantityField(typed, 14);
  assert.equal(stillTyping.text, '12.5');
  assert.match(stillTyping.error, new RegExp(wholeQuantityMessage));
  assert.equal(stillTyping.quantity, 14);

  const same = quantityFieldFromCommitted(14);
  const replaced = reconcileQuantityField(same, 11);
  assert.equal(replaced.text, '11');
  assert.equal(replaced.error, '');
  assert.equal(replaced.quantity, 11);
  assert.equal(replaced.committed, 11);

  const staleError = reconcileQuantityField(typed, 11);
  assert.equal(staleError.text, '11');
  assert.equal(staleError.error, '');
  assert.equal(staleError.quantity, 11);
});
