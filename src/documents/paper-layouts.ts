import type { Business } from '../billing/model.ts';
import { sha256HexBytes } from '../draws/packet.ts';
import type { PaperDescription, PaperIdentity, PaperLayout, PaperLogo } from './paper.ts';

export const paperLayouts = {
  letterheadCheck: { name: 'letterhead-check', version: 1 },
} as const satisfies Record<string, PaperLayout>;

export const letterheadFileName = 'letterhead-check.pdf';

export function letterheadCheck(business: Business, logo?: PaperLogo): PaperDescription {
  const { name, address, phone, email, website, signerName, signerTitle } = business;
  return {
    layout: paperLayouts.letterheadCheck,
    page: { size: 'letter', direction: 'upright' },
    letterhead: { name, address, phone, email, website, ...(logo ? {
      logo: { mediaType: logo.mediaType, width: logo.width, height: logo.height, bytesBase64: logo.bytesBase64 },
    } : {}) },
    title: 'Letterhead check',
    subject: 'Sample document',
    shortName: 'Letterhead check',
    mark: 'SAMPLE',
    blocks: [
      { kind: 'heading', text: 'Sample items' },
      {
        kind: 'table',
        columns: [
          { heading: 'Description', weight: 3, kind: 'text' },
          { heading: 'Unit price', weight: 1, kind: 'money' },
          { heading: 'Amount', weight: 1, kind: 'money' },
        ],
        rows: [
          { cells: ['Sample materials', 1250, 2500] },
          { cells: ['Sample labor', 3500, 3500] },
          { cells: ['Sample supplies', 575, 1150] },
        ],
      },
      {
        kind: 'paragraph',
        parts: [
          'Prepared for ', { name: 'recipient', value: 'Example Customer', blankWidth: 84 },
          ' on ', { name: 'date', value: null, blankWidth: 72 }, '.',
        ],
      },
      { kind: 'signature', role: 'Contractor signature', line: 'contractor', signer: { signerName, signerTitle } },
    ],
  };
}

/** The check is a read of the current profile. It has no issue date or changing identity. */
export function letterheadIdentity(paper: PaperDescription): PaperIdentity {
  return {
    creationDate: '2000-01-01T00:00:00Z',
    id: sha256HexBytes(new TextEncoder().encode(JSON.stringify(paper))).slice(0, 32).toUpperCase(),
  };
}
