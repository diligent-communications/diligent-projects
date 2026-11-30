import assert from 'node:assert/strict';
import test from 'node:test';
import { applyQuantityText, quantityFromCommitted, wholeQuantityMessage } from './quantity-input.ts';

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
