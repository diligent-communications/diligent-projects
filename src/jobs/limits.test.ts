import assert from 'node:assert/strict';
import test from 'node:test';
import { documentSizeError, emptyDocumentMessage, maxDocumentBytes, nonFiniteNumberPath, oversizeDocumentMessage } from './limits.ts';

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
