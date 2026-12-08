import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settingsHref, settingsModel } from './sections.ts';

test('Appearance is always available, section order and hrefs hold, and unavailable sections fall back to Business', () => {
  const available = settingsModel('appearance', { estimates: true });
  assert.deepEqual(available.sections.map(({ id }) => id), ['business', 'invoices', 'documents', 'estimates', 'appearance', 'backup', 'agents']);
  assert.deepEqual(available.sections.map(({ href }) => href), [
    '#/settings/business', '#/settings/invoices', '#/settings/documents', '#/settings/estimates', '#/settings/appearance', '#/settings/backup',
    '#/settings/agents',
  ]);
  assert.equal(available.current.id, 'appearance');
  assert.equal(settingsHref(), '#/settings');
  assert.equal(settingsModel('appearance').current.id, 'appearance');
  for (const id of [null, 'unknown', 'estimates']) {
    const model = settingsModel(id);
    assert.deepEqual(model.sections.map((section) => section.id), ['business', 'invoices', 'documents', 'appearance', 'backup', 'agents']);
    assert.deepEqual(model.sections.filter((section) => section.current).map((section) => section.id), ['business']);
    assert.equal(model.current.id, 'business');
  }
});

test('each row on main belongs to exactly one Settings group', () => {
  const { sections } = settingsModel(null, { estimates: true });
  assert.deepEqual(sections.map(({ groups }) => groups.map(({ rows }) => rows)), [
    [
      ['business-name', 'business-address', 'business-phone', 'business-email', 'business-website', 'business-logo', 'letterhead'],
      ['contractor-registration-number', 'contractor-registration-expiration', 'contractor-bond-or-deposit'],
    ],
    [['prefix', 'nextNumber', 'next-invoice']],
    [
      ['waiver.conditional_progress', 'waiver.conditional_final', 'waiver.unconditional_progress', 'contract.terms', 'contract.defect_notice', 'contract.customer_notice', 'draw.authorization', 'change_order.authorization', 'proposal.allowance_disclosure', 'proposal.exclusions', 'load-wording'],
      ['waiver-on-every-draw'],
      ['signer-name', 'signer-title'],
    ],
    [['unlock']],
    [['theme-mode'], ['theme-github', 'theme-github-high-contrast', 'theme-neutral', 'theme-modern',
      'theme-catppuccin', 'theme-tokyo-night', 'theme-one', 'theme-gruvbox'], []],
    [['download-backup']],
    [['agent-pairing']],
  ]);
});
