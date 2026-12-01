/** The contract fill-in check. A name that is not on the list is returned as typed. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { contractFields, unknownContractField } from './contract-wording.ts';

test('every allowed contract field is accepted, and a misspelt one is named', () => {
  const wording = contractFields.map((field) => `{${field}}`).join(' ');
  assert.equal(unknownContractField(wording), undefined);
  assert.equal(unknownContractField(''), undefined);
  assert.equal(unknownContractField('Synthetic terms with no fields.'), undefined);
  assert.equal(unknownContractField('Synthetic {amout}.'), 'amout');
  assert.equal(unknownContractField('Synthetic {business} and {amout}.'), 'amout');
});
