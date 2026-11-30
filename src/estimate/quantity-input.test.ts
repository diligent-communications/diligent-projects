import assert from 'node:assert/strict';
import test from 'node:test';
import { applyQuantityText, quantityFieldAfterTyping, quantityFromCommitted, reconcileQuantityField, wholeQuantityMessage } from './quantity-input.ts';

test('typing and pasting a decimal keeps the raw text and never stores 125', () => {
  const steps = ['1', '12', '12.', '12.5'];
  let state = quantityFromCommitted(null);
  const seen = steps.map((raw) => {
    state = applyQuantityText(state, raw);
    return { ...state };
  });
  assert.equal(seen[0]?.text, '1');
  assert.equal(seen[0]?.error, '');
  assert.equal(seen[0]?.quantity, 1);
  assert.equal(seen[1]?.text, '12');
  assert.equal(seen[1]?.error, '');
  assert.equal(seen[1]?.quantity, 12);
  assert.equal(seen[2]?.text, '12.');
  assert.equal(seen[2]?.error, wholeQuantityMessage);
  assert.equal(seen[2]?.quantity, 12);
  assert.equal(seen[3]?.text, '12.5');
  assert.equal(seen[3]?.error, wholeQuantityMessage);
  assert.equal(seen[3]?.quantity, 12);
  assert.notEqual(seen[3]?.quantity, 125);
  assert.equal(seen.some((entry) => entry.quantity === 125), false);

  const pasted = applyQuantityText(quantityFromCommitted(12), '12.5');
  assert.equal(pasted.text, '12.5');
  assert.equal(pasted.error, wholeQuantityMessage);
  assert.equal(pasted.quantity, 12);
  assert.notEqual(pasted.quantity, 125);

  const pastedOntoEmpty = applyQuantityText(quantityFromCommitted(null), '12.5');
  assert.equal(pastedOntoEmpty.text, '12.5');
  assert.equal(pastedOntoEmpty.error, wholeQuantityMessage);
  assert.equal(pastedOntoEmpty.quantity, null);
  assert.notEqual(pastedOntoEmpty.quantity, 125);
});

test('an external draft replacement resyncs the input and an unchanged committed quantity keeps 12.5', () => {
  const typed = quantityFieldAfterTyping(14, '12.5');
  assert.equal(typed.text, '12.5');
  assert.equal(typed.error, wholeQuantityMessage);
  assert.equal(typed.quantity, 14);
  assert.notEqual(typed.quantity, 125);
  const stillTyping = reconcileQuantityField(typed, 14);
  assert.equal(stillTyping.text, '12.5');
  assert.equal(stillTyping.error, wholeQuantityMessage);
  assert.notEqual(stillTyping.quantity, 125);

  const committed = quantityFieldAfterTyping(14, '14');
  const replaced = reconcileQuantityField(committed, 11);
  assert.equal(replaced.text, '11');
  assert.equal(replaced.error, '');
  assert.equal(replaced.quantity, 11);
  assert.equal(replaced.committed, 11);

  const staleError = reconcileQuantityField(typed, 11);
  assert.equal(staleError.text, '11');
  assert.equal(staleError.error, '');
  assert.equal(staleError.quantity, 11);
});
