import { useEffect, useState, type ReactNode } from 'react';
import { readInvoicePaper, type ReadOutcome } from '../billing/http-transport.ts';
import { failedReadText } from '../billing/ReadGate.tsx';
import { showDocument } from '../draws/draws-documents.ts';
import { callDrawsOperation } from '../draws/http-transport.ts';
import { sha256HexBytes } from '../draws/packet.ts';
import { drawInvoiceTextMode } from './draw-invoice-paper.ts';
import { invoiceTextMode } from './invoice-paper.ts';
import type { DrawPaperFile, PaperLogo } from './paper.ts';
import { PaperPreview } from './PaperPreview.tsx';

export type DrawPacketSelection = { jobId: string; drawId: string; invoiceId?: string };

export type VerifiedPaperFile = {
  file: DrawPaperFile;
  bytes: Uint8Array;
};

export type PaperVerifyOptions = {
  expectedSha256?: string;
  unexpectedSha256?: string;
  expectedLayout?: 'invoice' | 'draw-invoice' | 'draw-packet' | 'unconditional-progress-waiver';
  expectedStatus?: 'issued' | 'void' | null;
  requirePreview?: boolean;
};

function decodeBase64Bytes(bytesBase64: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(bytesBase64), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Verify kept PDF bytes, byteLength, SHA-256, layout, preview presence and issued/void mark parity before displaying or saving. */
export function verifyPaperFile(
  file: DrawPaperFile,
  options: PaperVerifyOptions = {},
): { ok: true; value: VerifiedPaperFile } | { ok: false; code: string; message: string } {
  if (!file || typeof file.bytesBase64 !== 'string' || typeof file.sha256 !== 'string' || typeof file.byteLength !== 'number') {
    return { ok: false, code: 'paper_file_unverified', message: 'The kept PDF response was incomplete and could not be verified.' };
  }
  if (file.mediaType !== 'application/pdf') {
    return { ok: false, code: 'paper_file_unverified', message: 'The kept file is not a verified PDF.' };
  }
  if (options.requirePreview && !file.preview) {
    return { ok: false, code: 'paper_preview_missing', message: 'The kept PDF preview could not be read.' };
  }
  if (options.expectedLayout && (file.layout?.name !== options.expectedLayout || (file.preview && file.preview.layout.name !== options.expectedLayout))) {
    return { ok: false, code: 'paper_layout_mismatch', message: 'The kept PDF did not match the expected document layout.' };
  }
  const bytes = decodeBase64Bytes(file.bytesBase64);
  if (!bytes) {
    return { ok: false, code: 'paper_file_unverified', message: 'The kept PDF bytes could not be decoded.' };
  }
  if (bytes.byteLength !== file.byteLength) {
    return { ok: false, code: 'paper_file_unverified', message: 'The kept PDF length did not match its recorded size.' };
  }
  const actualSha = sha256HexBytes(bytes);
  if (actualSha !== file.sha256) {
    return { ok: false, code: 'paper_file_unverified', message: 'The kept PDF bytes did not match their SHA-256 digest.' };
  }
  if (options.expectedSha256 && actualSha !== options.expectedSha256) {
    return { ok: false, code: 'paper_file_unverified', message: 'The kept PDF did not match the saved invoice record.' };
  }
  if (options.unexpectedSha256 && actualSha === options.unexpectedSha256) {
    return { ok: false, code: 'paper_status_mismatch', message: 'The kept PDF did not match the current void status.' };
  }
  if ((options.expectedStatus === 'issued' || options.expectedStatus === 'void') && file.preview) {
    const markedVoid = file.preview.mark === 'VOID';
    if ((options.expectedStatus === 'void') !== markedVoid) {
      return {
        ok: false,
        code: 'paper_status_mismatch',
        message: options.expectedStatus === 'void'
          ? 'The kept void PDF is not ready yet. Retry to load the void copy.'
          : 'The kept PDF did not match the current invoice status.',
      };
    }
  }
  return { ok: true, value: { file, bytes } };
}

export async function readKeptDrawPaper(selection: DrawPacketSelection, preview = false): Promise<DrawPaperFile> {
  const result = await callDrawsOperation('paper.draw', { ...selection, ...(preview ? { preview } : {}) });
  if (!result.ok) throw new Error(result.error.message);
  const verified = verifyPaperFile(result.result as DrawPaperFile, { expectedLayout: 'draw-packet', requirePreview: preview });
  if (!verified.ok) throw new Error(verified.message);
  return verified.value.file;
}

export function downloadDrawPaper(file: DrawPaperFile, verifiedBytes?: Uint8Array) {
  if (verifiedBytes) {
    showDocument(verifiedBytes, file.fileName, 'download', file.mediaType);
    return;
  }
  const verified = verifyPaperFile(file);
  if (!verified.ok) throw new Error(verified.message);
  showDocument(verified.value.bytes, file.fileName, 'download', file.mediaType);
}

export function KeptPacketDownload({ selection }: { selection: DrawPacketSelection }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  async function save() {
    setBusy(true);
    setProblem('');
    try {
      downloadDrawPaper(await readKeptDrawPaper(selection));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The packet PDF could not be downloaded.');
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="button" disabled={busy} onClick={() => void save()}>Download Draw packet</button>
    {problem ? <span role="alert" className="field-error">{problem}</span> : null}
  </>;
}

type KeptInvoicePaperState =
  | { status: 'loading' }
  | { status: 'failed'; code: string; message: string }
  | { status: 'ready'; file: DrawPaperFile; bytes: Uint8Array; logoUrl: string | null };

async function makeGrayscaleLogoUrl(logo: PaperLogo): Promise<string> {
  const bytes = Uint8Array.from((await import('./paper-logo.ts')).grayscaleLogo(logo));
  return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
}

export type KeptInvoicePaperProps = {
  invoiceId: string;
  cacheKey: string | number;
  expectedSha256?: string;
  unexpectedSha256?: string;
  expectedStatus?: 'issued' | 'void' | null;
  expectedLayout?: 'invoice' | 'draw-invoice';
  toolsStart?: ReactNode;
  className?: string;
  loadingClassName?: string;
  errorClassName?: string;
  readPaper?: (invoiceId: string) => Promise<ReadOutcome<DrawPaperFile>>;
  logoUrlFor?: (logo: PaperLogo) => Promise<string>;
  onDownload?: (file: DrawPaperFile, bytes: Uint8Array) => void;
};

/**
 * Shared verified preview and download surface for kept issued/void invoice PDFs (standalone and Draw composites).
 * Protects against stale responses when invoice identity, revision, Draw or status changes, and refuses unverified
 * bytes or read failures with a named retryable error rather than silently falling back to live rendering.
 */
export function KeptInvoicePaper({
  invoiceId,
  cacheKey,
  expectedSha256,
  unexpectedSha256,
  expectedStatus = null,
  expectedLayout,
  toolsStart,
  className = 'draws-paper',
  loadingClassName = 'page-state',
  errorClassName = 'sheet-alert billing-read-failed',
  readPaper = readInvoicePaper,
  logoUrlFor = makeGrayscaleLogoUrl,
  onDownload = downloadDrawPaper,
}: KeptInvoicePaperProps) {
  const [state, setState] = useState<KeptInvoicePaperState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    let logoUrl: string | null = null;
    setState({ status: 'loading' });
    void (async () => {
      const outcome = await readPaper(invoiceId);
      if (!active) return;
      if (!outcome.ok) {
        setState({ status: 'failed', code: outcome.code, message: failedReadText(outcome, 'the invoice PDF') });
        return;
      }
      const verified = verifyPaperFile(outcome.value, {
        expectedSha256,
        unexpectedSha256,
        expectedLayout,
        expectedStatus,
        requirePreview: true,
      });
      if (!verified.ok) {
        setState({ status: 'failed', code: verified.code, message: verified.message });
        return;
      }
      const logo = verified.value.file.preview!.letterhead.logo;
      if (logo) {
        try {
          const url = await logoUrlFor(logo);
          if (!active) {
            if (url.startsWith('blob:')) URL.revokeObjectURL(url);
            return;
          }
          logoUrl = url;
        } catch {
          if (active) setState({ status: 'failed', code: 'logo_decode_failed', message: 'The kept invoice logo could not be displayed.' });
          return;
        }
      }
      setState({ status: 'ready', file: verified.value.file, bytes: verified.value.bytes, logoUrl });
    })();
    return () => {
      active = false;
      if (logoUrl && logoUrl.startsWith('blob:')) URL.revokeObjectURL(logoUrl);
    };
  }, [invoiceId, cacheKey, expectedSha256, unexpectedSha256, expectedStatus, expectedLayout, attempt, readPaper, logoUrlFor]);

  if (state.status === 'loading') {
    return (
      <div className={className}>
        {toolsStart ? <div className="draws-paper-tools no-print">{toolsStart}<span /></div> : null}
        <p className={loadingClassName} role="status" data-read-state="loading">Loading invoice…</p>
      </div>
    );
  }
  if (state.status === 'failed') {
    return (
      <div className={className}>
        {toolsStart ? <div className="draws-paper-tools no-print">{toolsStart}<span /></div> : null}
        <div className={errorClassName} role="alert" data-read-state="failed" data-error-code={state.code}>
          <span>{state.message}</span>
          <button type="button" className="button" onClick={() => setAttempt((count) => count + 1)}>Retry</button>
        </div>
      </div>
    );
  }
  const preview = state.file.preview!;
  const textMode = invoiceTextMode(preview) ?? drawInvoiceTextMode(preview);
  return (
    <div className={className}>
      <div className="draws-paper-tools no-print">
        {toolsStart ?? <span />}
        <button type="button" className="button" onClick={() => onDownload(state.file, state.bytes)}>
          Download PDF
        </button>
      </div>
      <PaperPreview paper={preview} logoUrl={state.logoUrl} textMode={textMode} />
    </div>
  );
}
