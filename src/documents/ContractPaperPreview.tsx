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
