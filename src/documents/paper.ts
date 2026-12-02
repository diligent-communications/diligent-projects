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

export type PaperText = { text: string; face: 'plain' | 'bold' | 'italic' };
export type PaperHeading = { title: string; label?: string; detail?: PaperText; compactRule?: boolean };
export type PaperFooter = { left: string; center: string; right?: string };
export type PaperPageBlock =
  | { kind: 'waiver'; title: string; citation?: string; copy: readonly PaperText[]; note?: string; justify?: boolean;
      left: readonly { label: string; value: string }[]; right: readonly { label: string; value: string }[];
      date: string; signer: string; company: string }
  | { kind: 'facing-values'; left: { label: string; value: string; detail?: string }; right: { label: string; value: string; detail: string }; rightSize?: number; advance?: number }
  | { kind: 'metric-boxes'; entries: readonly { label: string; value: string; size?: number }[]; height?: number; advance?: number }
  | { kind: 'progress'; portion: number | null; detail: string }
  | { kind: 'work-list'; heading: string; entries: readonly { name: string; amount: string; detail?: PaperText }[]; note?: string; attachment?: string }
  | { kind: 'titled-copy'; heading: string; title: string; subheading: string; body: string; status: { label: string; value: string } }
  | { kind: 'authorization'; heading: string; body?: string; signatureGap?: number; lines: readonly { label: string; name?: string; date?: string }[] };

export type FixedTableColumn = { heading: string; width: number; kind: 'text' | 'money'; bold?: boolean };
export type FixedTableRow = {
  cells: readonly (string | number | null)[];
  detail?: readonly PaperText[];
  size?: number;
  shaded?: boolean;
};

export type PaperFlowBlock =
  | { kind: 'document-heading'; name: string; title: string; details: readonly string[];
      fields: readonly { label: string; text: string }[]; notice?: string }
  | { kind: 'paired-details'; columns: readonly { label: string; lines: readonly PaperText[] }[] }
  | { kind: 'headed-rows'; textHeading: string; valueHeading: string;
      rows: readonly { text: string; value: string; suffix?: string }[] }
  | { kind: 'aligned-totals'; rows: readonly { label: string; value: string }[];
      total: { label: string; value: string }; note?: string }
  | { kind: 'flow-copy'; heading?: string; text: string };

export type PaperSection = PaperFlowSection | ({ header: PaperHeading; footer: PaperFooter } & (
  | { kind: 'page'; blocks: readonly PaperPageBlock[] }
  | {
      kind: 'table-pages';
      intro?: { heading: string; body: string };
      columns: readonly FixedTableColumn[];
      groups: readonly { band: string; rows: readonly FixedTableRow[] }[];
      totals: FixedTableRow;
    }
));

export type PaperFlowSection = {
  kind: 'flow';
  continuation: { left: string; right: string };
  footer: { title: string; pagination: { prefix: string; separator: string } };
  blocks: readonly PaperFlowBlock[];
};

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
  sections?: readonly PaperSection[];
  // Stored preview descriptions written before the composable section layout.
  invoice?: LegacyPaperInvoice;
};

type LegacyPaperInvoice = {
  number: string | null;
  date: string;
  sellerLines: readonly string[];
  customer?: { name: string; details: readonly string[] };
  project?: { name: string; details: readonly string[] };
  rows: readonly { description: string; amount: string; taxable: boolean }[];
  totals: { subtotal: string; taxLabel: string; tax: string; total: string };
  taxable: boolean;
  memo: string;
  replaces?: string;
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

export type KeptDrawPaper = { sha256: string; previewSha256: string };
export type DrawPaperFile = PaperFile & { preview?: PaperDescription };
