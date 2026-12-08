import {
  contractPacketTextMode,
  frameContractPacket,
  type ContractPacketDocument,
} from './contract-packet.ts';
import { FramedPaperPreview } from './PaperPreview.tsx';
import type { PaperFile } from './paper.ts';
import type { PaperTextMode } from './paper-text.ts';
import { downloadProposalPdf, useProposalLogoUrl } from './ProposalPaperPreview.tsx';

/** Save the exact verified contract PDF bytes returned by `paper.contract`. */
export function downloadContractPdf(file: Pick<PaperFile, 'bytesBase64' | 'fileName' | 'mediaType'>) {
  downloadProposalPdf(file);
}

/** Save a binary contract file (such as the lossless filled DOCX) returned by `paper.contract`. */
export function downloadContractDocument(file: { bytesBase64: string; fileName: string; mediaType: string }) {
  const bytes = Uint8Array.from(atob(file.bytesBase64), (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: file.mediaType }));
  const link = document.createElement('a');
  link.href = url;
  link.download = file.fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Render the composed construction agreement, statutory notices, and appended proposal pages through the shared vector framing. */
export function ContractPaperPreview({
  paper,
  logoUrl,
  textMode,
}: {
  paper: ContractPacketDocument;
  logoUrl?: string | null;
  textMode?: PaperTextMode;
}) {
  const resolvedLogoUrl = useProposalLogoUrl(logoUrl === undefined ? paper.letterhead.logo : undefined);
  const resolvedTextMode = textMode ?? contractPacketTextMode(paper);
  const framed = frameContractPacket(paper, resolvedTextMode);
  return (
    <FramedPaperPreview
      title={paper.title}
      framed={framed}
      logoUrl={logoUrl === undefined ? resolvedLogoUrl : logoUrl}
      textMode={resolvedTextMode}
    />
  );
}
