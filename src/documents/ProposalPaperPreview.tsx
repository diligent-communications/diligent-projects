import { useEffect, useState } from 'react';
import { FramedPaperPreview } from './PaperPreview.tsx';
import type { PaperFile, PaperLogo } from './paper.ts';
import type { PaperTextMode } from './paper-text.ts';
import { frameProposalPaper, proposalTextMode, type ProposalPaperDocument } from './proposal-paper.ts';

export type EstimatePaperFile = PaperFile & {
  preview?: ProposalPaperDocument;
  revision?: number;
  accepted?: boolean;
  currentAcceptance?: boolean;
};

/** Convert the proposal's business logo into the same grayscale PNG rendered into the PDF. */
export function useProposalLogoUrl(logo: PaperLogo | undefined): string | null {
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const key = logo ? `${logo.mediaType}:${logo.width}x${logo.height}:${logo.bytesBase64}` : '';

  useEffect(() => {
    if (!logo) {
      setLogoUrl(null);
      return;
    }
    let active = true;
    let url: string | null = null;
    void import('./paper-logo.ts').then(({ grayscaleLogo }) => {
      if (!active) return;
      const bytes = Uint8Array.from(grayscaleLogo(logo));
      url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      setLogoUrl(url);
    }).catch(() => {
      if (active) setLogoUrl(null);
    });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [key]);

  return logoUrl;
}

/** Save the exact PDF bytes returned by `paper.estimate`. */
export function downloadProposalPdf(file: Pick<PaperFile, 'bytesBase64' | 'fileName' | 'mediaType'>) {
  const bytes = Uint8Array.from(atob(file.bytesBase64), (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: file.mediaType }));
  const link = window.document.createElement('a');
  link.href = url;
  link.download = file.fileName;
  link.rel = 'noopener';
  window.document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Render the Condensed proposal pages through the shared vector framing used for PDF output. */
export function ProposalPaperPreview({
  paper,
  logoUrl,
  textMode,
}: {
  paper: ProposalPaperDocument;
  logoUrl?: string | null;
  textMode?: PaperTextMode;
}) {
  const resolvedLogoUrl = useProposalLogoUrl(logoUrl === undefined ? paper.letterhead.logo : undefined);
  const resolvedTextMode = textMode ?? proposalTextMode(paper);
  const framed = frameProposalPaper(paper, resolvedTextMode);
  return (
    <FramedPaperPreview
      title={paper.title}
      framed={framed}
      logoUrl={logoUrl === undefined ? resolvedLogoUrl : logoUrl}
      textMode={resolvedTextMode}
    />
  );
}
