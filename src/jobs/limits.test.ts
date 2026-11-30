import assert from 'node:assert/strict';
import test from 'node:test';
import { documentSizeError, emptyDocumentMessage, maxDocumentBytes, nonFiniteNumberPath, oversizeDocumentMessage, refusedJsonNumber } from './limits.ts';

test('an empty file is refused at attach time with a clear message', () => {
  assert.equal(documentSizeError(0), emptyDocumentMessage);
  assert.equal(emptyDocumentMessage, 'File is empty (0 bytes). Choose a non-empty file.');
});

test('a normal file is accepted, up to and including the limit', () => {
  assert.equal(documentSizeError(1), null);
  assert.equal(documentSizeError(2048), null);
  assert.equal(documentSizeError(maxDocumentBytes), null);
});

test('an oversize file is refused', () => {
  assert.equal(documentSizeError(maxDocumentBytes + 1), oversizeDocumentMessage);
});

test('a number JSON cannot carry is found wherever it sits, so it is refused rather than sent as null', () => {
  assert.equal(nonFiniteNumberPath({ jobId: 'SYN-JOB-1', quantity: 3, draft: { lines: [{ quantity: null }] } }), null);
  assert.equal(nonFiniteNumberPath({ quantity: Infinity }), 'input.quantity');
  assert.equal(nonFiniteNumberPath({ quantity: Number('9'.repeat(400)) }), 'input.quantity');
  assert.equal(nonFiniteNumberPath({ draft: { lines: [{ quantity: 1 }, { manualCostCents: -Infinity }] } }), 'input.draft.lines[1].manualCostCents');
  assert.equal(nonFiniteNumberPath({ baseRevision: NaN }, 'body'), 'body.baseRevision');
});

test('raw JSON numbers must be plain whole numbers in the safe-integer range; text in strings is skipped', () => {
  for (const literal of ['1e-400', '2.0000000000000001', '0.99999999999999999999', '9007199254740991.4', '1.0', '1e3', '1.5', '-0.0', '1E2', '9007199254740992', '-9007199254740992', '1e400', '9'.repeat(400)]) {
    assert.equal(refusedJsonNumber(`{"input":{"quantity":${literal}}}`), literal, literal);
  }
  assert.equal(refusedJsonNumber('{"a":[0,7,-3,9007199254740991,-9007199254740991],"b":null,"c":true}'), null);
  // Digits, dots and exponents inside strings, including after escaped quotes, are not numbers.
  assert.equal(refusedJsonNumber('{"note":"1.5 \\" 1e-400 \\\\","x":"2.0","1.5":2}'), null);
  assert.equal(refusedJsonNumber('{"note":"a\\"","q":2.5}'), '2.5');
  // The first refused number is the one reported, wherever it is.
  assert.equal(refusedJsonNumber('[1,2,[3,{"k":4.25}],5e1]'), '4.25');
});
