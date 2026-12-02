import type { BusinessLetterhead, BusinessSigner, LogoMediaType } from '../billing/model.ts';

export type PaperLayout = { readonly name: string; readonly version: number };
export type PaperLogo = { mediaType: LogoMediaType; width: number; height: number; bytesBase64: string };

export type ParagraphPart = string | { name: string; value: string | null; blankWidth: number };
export type TableColumn = { heading: string; weight: number; kind: 'text' | 'money' };
export type TableRow = { cells: readonly (string | number | null)[] } | { band: string };
export type PaperBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; parts: readonly ParagraphPart[] }
  | { kind: 'table'; columns: readonly TableColumn[]; rows: readonly TableRow[] }
  | { kind: 'box'; parts: readonly ParagraphPart[] }
  | { kind: 'signature'; role: string; line: 'contractor' | 'claimant' | 'other'; signer?: BusinessSigner };

export type PaperDescription = {
  layout: PaperLayout;
  page: { size: 'letter'; direction: 'upright' | 'wide' };
  letterhead: BusinessLetterhead & { logo?: PaperLogo };
  title: string;
  subject: string;
  shortName: string;
  number?: string;
  mark?: 'DRAFT' | 'VOID' | 'SAMPLE';
  blocks: readonly PaperBlock[];
};

export type PaperIdentity = { creationDate: string; id: string };

export type PaperFile = {
  fileName: string;
  mediaType: 'application/pdf';
  byteLength: number;
  sha256: string;
  bytesBase64: string;
  layout: PaperLayout;
};
