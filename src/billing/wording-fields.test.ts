/** Waiver wording and contract wording share one fill-in check. Each keeps its own fields and refusal code. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { contractFields, unknownContractField } from './contract-wording.ts';
import { unknownWaiverField, waiverFields } from './waiver.ts';
import { unknownWordingField } from './wording-fields.ts';

test('waiver wording and contract wording use the same fill-in check', () => {
  const text = 'Synthetic {business} and {amout}.';
  const waiver = unknownWordingField(text, waiverFields, 'waiver_text_invalid');
  const contract = unknownWordingField(text, contractFields, 'contract_text_invalid');
  assert.deepEqual(waiver, { code: 'waiver_text_invalid', field: 'amout' });
  assert.deepEqual(contract, { code: 'contract_text_invalid', field: 'amout' });
  assert.equal(unknownWaiverField(text), waiver?.field);
  assert.equal(unknownContractField(text), contract?.field);
  assert.equal(unknownWordingField(waiverFields.map((field) => `{${field}}`).join(' '), waiverFields, 'waiver_text_invalid'), undefined);
  assert.equal(unknownWordingField(contractFields.map((field) => `{${field}}`).join(' '), contractFields, 'contract_text_invalid'), undefined);
  assert.equal(unknownWaiverField('{invoiceNumber}'), undefined);
  assert.equal(unknownContractField('{invoiceNumber}'), 'invoiceNumber');
  assert.equal(unknownWaiverField('{contractAmount}'), 'contractAmount');
  assert.equal(unknownContractField('{contractAmount}'), undefined);
});
