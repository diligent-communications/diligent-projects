import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settingsHref, settingsModel } from './sections.ts';

test('sections keep their order and hrefs, and unavailable sections fall back to Business', () => {
  const available = settingsModel('appearance', { estimates: true, appearance: true });
  assert.deepEqual(available.sections.map(({ id }) => id), ['business', 'invoices', 'documents', 'estimates', 'appearance']);
  assert.deepEqual(available.sections.map(({ href }) => href), [
    '#/settings/business', '#/settings/invoices', '#/settings/documents', '#/settings/estimates', '#/settings/appearance',
  ]);
  assert.equal(available.current.id, 'appearance');
  assert.equal(settingsHref(), '#/settings');
  for (const id of [null, 'unknown', 'appearance', 'estimates']) {
    const model = settingsModel(id);
    assert.deepEqual(model.sections.map((section) => section.id), ['business', 'invoices', 'documents']);
    assert.deepEqual(model.sections.filter((section) => section.current).map((section) => section.id), ['business']);
    assert.equal(model.current.id, 'business');
  }
});

test('each row on main belongs to exactly one Settings group', () => {
  const { sections } = settingsModel(null, { estimates: true });
  assert.deepEqual(sections.map(({ groups }) => groups.map(({ rows }) => rows)), [
    [['business-name', 'business-address', 'business-phone', 'business-email', 'business-website', 'business-logo', 'letterhead']],
    [['prefix', 'nextNumber', 'next-invoice']],
    [
      ['waiver.conditional_progress', 'waiver.conditional_final', 'waiver.unconditional_progress', 'contract.terms', 'proposal.exclusions', 'load-wording'],
      ['waiver-on-every-draw'],
      ['signer-name', 'signer-title'],
    ],
    [['unlock']],
  ]);
});
