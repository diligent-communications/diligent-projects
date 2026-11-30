import assert from 'node:assert/strict';
import test from 'node:test';
import { documentSizeError, emptyDocumentMessage, maxDocumentBytes, oversizeDocumentMessage } from './limits.ts';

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
