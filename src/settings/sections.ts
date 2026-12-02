import { exclusionsId, paperIds } from '../documents/wording.ts';

export type SettingsSectionId = 'business' | 'invoices' | 'documents' | 'estimates' | 'appearance';

const sections = [
  {
    id: 'business', label: 'Business', icon: 'business',
    description: 'What prints at the top of your documents.',
    groups: [{ id: 'printed', title: 'Printed on documents', rows: ['business-name', 'business-address', 'business-phone', 'business-email'] }],
  },
  {
    id: 'invoices', label: 'Invoices', icon: 'invoices',
    description: 'How invoices are numbered.',
    groups: [{ id: 'numbering', title: 'Invoice numbers', rows: ['prefix', 'nextNumber', 'next-invoice'] }],
  },
  {
    id: 'documents', label: 'Documents', icon: 'preview',
    description: 'The wording and the names printed on waivers and contracts.',
    groups: [
      { id: 'wording', title: 'Wording', rows: [...paperIds, exclusionsId, 'load-wording'] },
      { id: 'waivers', title: 'Lien waivers', rows: ['waiver-on-every-draw', 'signer-name', 'signer-title'] },
      { id: 'contract', title: 'Contract', rows: ['contract-signer-name', 'contract-signer-title'] },
    ],
  },
  {
    id: 'estimates', label: 'Estimates', icon: 'estimate',
    description: 'Unlocking an accepted estimate.',
    groups: [{ id: 'unlocking', title: 'Unlocking', rows: ['unlock'] }],
  },
  {
    id: 'appearance', label: 'Appearance', icon: 'appearance',
    description: 'Light or dark.',
    groups: [{ id: 'mode', title: 'Mode', rows: ['theme-mode'] }],
  },
] as const;

export type SettingsSection = typeof sections[number];
export type SettingsRowId = SettingsSection['groups'][number]['rows'][number];
export type SettingsAvailability = { estimates?: boolean; appearance?: boolean };

export const settingsHref = (section?: SettingsSectionId) => section ? `#/settings/${section}` : '#/settings';

export function settingsModel(section: string | null, availability: SettingsAvailability = {}) {
  const available = sections.filter(({ id }) =>
    (id !== 'estimates' || availability.estimates) && (id !== 'appearance' || availability.appearance));
  const current = available.find(({ id }) => id === section) ?? sections[0];
  return {
    current,
    sections: available.map((entry) => ({ ...entry, href: settingsHref(entry.id), current: entry.id === current.id })),
  };
}
