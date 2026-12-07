import { exclusionsId, paperIds } from '../documents/wording.ts';
import { themePresets } from '../theme/presets.js';

export type SettingsSectionId = 'business' | 'invoices' | 'documents' | 'estimates' | 'appearance' | 'backup' | 'agents';

const sections = [
  {
    id: 'business', label: 'Business', icon: 'business',
    description: 'Your letterhead and contractor registration details.',
    groups: [
      { id: 'printed', title: 'Printed on documents', rows: ['business-name', 'business-address', 'business-phone', 'business-email', 'business-website', 'business-logo', 'letterhead'] },
      { id: 'customer-notice', title: 'Washington Notice to Customer', rows: ['contractor-registration-number', 'contractor-registration-expiration', 'contractor-bond-or-deposit'] },
    ],
  },
  {
    id: 'invoices', label: 'Invoices', icon: 'invoices',
    description: 'How invoices are numbered.',
    groups: [{ id: 'numbering', title: 'Invoice numbers', rows: ['prefix', 'nextNumber', 'next-invoice'] }],
  },
  {
    id: 'documents', label: 'Documents', icon: 'preview',
    description: 'The wording and signer for your documents.',
    groups: [
      { id: 'wording', title: 'Wording', rows: [...paperIds, exclusionsId, 'load-wording'] },
      { id: 'waivers', title: 'Lien waivers', rows: ['waiver-on-every-draw'] },
      { id: 'signer', title: 'Business signer', rows: ['signer-name', 'signer-title'] },
    ],
  },
  {
    id: 'estimates', label: 'Estimates', icon: 'estimate',
    description: 'Unlocking an accepted estimate.',
    groups: [{ id: 'unlocking', title: 'Unlocking', rows: ['unlock'] }],
  },
  {
    id: 'appearance', label: 'Appearance', icon: 'appearance',
    description: 'Light or dark, and the colours.',
    groups: [
      { id: 'mode', title: 'Mode', rows: ['theme-mode'] },
      { id: 'theme', title: 'Theme', rows: themePresets.map(({ id }) => `theme-${id}` as const) },
      { id: 'your-themes', title: 'Your themes', rows: [] },
    ],
  },
  {
    id: 'backup', label: 'Backup', icon: 'backup',
    description: 'Download a copy of your Projects data.',
    groups: [{ id: 'backup', title: 'Backup', rows: ['download-backup'] }],
  },
  {
    id: 'agents', label: 'Agent access', icon: 'agents',
    description: 'Let agents on this computer see unsent edits in this browser.',
    groups: [{ id: 'pairing', title: 'This browser', rows: ['agent-pairing'] }],
  },
] as const;

export type SettingsSection = typeof sections[number];
export type SettingsRowId = SettingsSection['groups'][number]['rows'][number];
export type SettingsAvailability = { estimates?: boolean };

export const settingsHref = (section?: SettingsSectionId) => section ? `#/settings/${section}` : '#/settings';

export function settingsModel(section: string | null, availability: SettingsAvailability = {}) {
  const available = sections.filter(({ id }) => id !== 'estimates' || availability.estimates);
  const current = available.find(({ id }) => id === section) ?? sections[0];
  return {
    current,
    sections: available.map((entry) => ({ ...entry, href: settingsHref(entry.id), current: entry.id === current.id })),
  };
}
