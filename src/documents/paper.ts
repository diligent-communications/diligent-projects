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
  | { kind: 'waiver'; title: string; citation?: string; copy: readonly PaperText[]; note?: string;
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
  | { kind: 'banner'; heading: string; items: readonly string[] }
  | { kind: 'facts'; rows: readonly { label: string; value?: string | null; ruled?: boolean }[]; labelWidth?: number; rowGap?: number }
  | { kind: 'divider' }
  | { kind: 'subheading'; text: string }
  | { kind: 'copy'; text: string; tone?: 'body' | 'muted' | 'conspicuous'; boxed?: boolean }
  | { kind: 'amount-rows'; rows: readonly { label: string; amount: string; description?: string; emphasis?: 'total' | 'strong'; ruleAbove?: boolean; ruleBelow?: boolean }[] }
  | { kind: 'signatures'; heading?: string; notice?: string; leadIn?: string; lines: readonly { label: string; caption?: string; dateLabel?: string }[] };

export type PaperDocumentBlock =
  | { kind: 'document-heading'; name: string; title: string; details: readonly string[];
      fields: readonly { label: string; text: string }[]; notice?: string }
  | { kind: 'paired-details'; columns: readonly { label: string; lines: readonly PaperText[] }[] }
  | { kind: 'headed-rows'; textHeading: string; valueHeading: string;
      detailColumns?: readonly { heading: string; width: number }[];
      rows: readonly { text: string; value: string; suffix?: string; details?: readonly string[] }[] }
  | { kind: 'aligned-totals'; rows: readonly { label: string; value: string }[];
      total: { label: string; value: string }; note?: string }
  | { kind: 'document-copy'; heading?: string; text: string };

export type PaperSection = { header: PaperHeading; footer: PaperFooter } & (
  | { kind: 'page'; blocks: readonly PaperPageBlock[] }
  | {
      kind: 'flow';
      sectionLabel: string;
      continuationTitle?: string;
      blocks: readonly PaperFlowBlock[];
    }
  | {
      kind: 'document';
      pagination: { prefix: string; separator: string };
      blocks: readonly PaperDocumentBlock[];
    }
  | {
      kind: 'table-pages';
      intro?: { heading: string; body: string };
      columns: readonly FixedTableColumn[];
      groups: readonly { band: string; rows: readonly FixedTableRow[] }[];
      totals: FixedTableRow;
    }
);

export type PaperDescription = {
  layout: PaperLayout;
  page: { size: 'letter'; direction: 'upright' | 'wide' };
  letterhead: BusinessLetterhead & { logo?: PaperLogo };
  title: string;
  subject: string;
  shortName: string;
  number?: string;
  mark?: 'DRAFT' | 'VOID' | 'SAMPLE';
  pageNumbers?: 'continuous';
  blocks: readonly PaperBlock[];
  sections?: readonly PaperSection[];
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
