import { useEffect, useState, type ReactNode } from 'react';
import type { DrawInvoiceFact } from './client.ts';
import { CarriedOriginalView } from './CarriedOriginal.tsx';
import { DrawPacket } from './DrawPacket.tsx';
import { showDocument } from './draws-documents.ts';
import type { DrawsBillingReads } from './http-transport.ts';
import { InvoiceFace, printableFromFrozen } from '../billing/InvoiceFace.tsx';
import { invoiceHref } from '../billing/BillingChrome.tsx';
import { readBilling, readDocuments, type LogoRead, type ReadOutcome, type Reprint, type SettingsView } from '../billing/http-transport.ts';
import { drawPaper, drawPaperFileName, drawPaperIdentity, drawPaperTextMode, drawPaperUnsupportedTextMessage, frameDrawPaper } from '../documents/draw-paper.ts';
import { FramedPaperPreview, PaperPreview } from '../documents/PaperPreview.tsx';
import { UnsupportedPaperText } from '../documents/paper-text.ts';
import { ProgressWaiverAction } from '../documents/ProgressWaiverDialog.tsx';
import { downloadDrawPaper, KeptInvoicePaper, readKeptDrawPaper } from '../documents/kept-draw-packet.tsx';
import type { DrawPaperFile, PaperLogo } from '../documents/paper.ts';
import type { PaperEntry } from '../documents/wording.ts';
import { useDocumentTitle } from '../ui/document-title.ts';
import { errorMessage, isBillingHeld, type Draw, type DrawBook } from './model.ts';
import { buildDraftPacketPreview, reprintPacket } from './packet.ts';

type InvoiceRead = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; value: Reprint };

export type InvoiceTabProps = {
  jobId?: string;
  drawId?: string;
  invoiceId: string;
  invoiceNumber?: string | null;
  status: DrawInvoiceFact['status'] | null;
  keptComposite?: boolean;
  expectedCompositeSha256?: string;
  packetPaperSha256?: string;
  allowProgressWaiver?: boolean;
  readInvoice: DrawsBillingReads['readInvoice'];
  readPaper?: (invoiceId: string) => Promise<ReadOutcome<DrawPaperFile>>;
  logoUrlFor?: (logo: PaperLogo) => Promise<string>;
  onDownload?: (file: DrawPaperFile, bytes: Uint8Array) => void;
};

/**
 * The Invoice tab of an issued Draw: shows the kept composite PDF from `paper.invoice` when present (with a link to
 * Billing and a switch to the separate Draw packet view/download), or the legacy frozen face from
 * `billing.reprint_invoice` for older issued Draws without a kept composite.
 */
export function InvoiceTab({
  jobId,
  drawId,
  invoiceId,
  invoiceNumber = null,
  status,
  keptComposite = false,
  expectedCompositeSha256,
  packetPaperSha256,
  allowProgressWaiver,
  readInvoice,
  readPaper,
  logoUrlFor,
  onDownload,
}: InvoiceTabProps) {
  const [mode, setMode] = useState<'invoice' | 'packet'>('invoice');
  useEffect(() => {
    setMode('invoice');
  }, [invoiceId, keptComposite]);

  if (keptComposite) {
    return (
      <KeptCompositeInvoiceTab
        jobId={jobId}
        drawId={drawId}
        invoiceId={invoiceId}
        invoiceNumber={invoiceNumber}
        status={status}
        expectedCompositeSha256={expectedCompositeSha256}
        packetPaperSha256={packetPaperSha256}
        allowProgressWaiver={allowProgressWaiver}
        mode={mode}
        onMode={setMode}
        readPaper={readPaper}
        logoUrlFor={logoUrlFor}
        onDownload={onDownload}
      />
    );
  }
  return <LegacyInvoiceTab invoiceId={invoiceId} status={status} readInvoice={readInvoice} />;
}

function KeptCompositeInvoiceTab({
  jobId,
  drawId,
  invoiceId,
  invoiceNumber,
  status,
  expectedCompositeSha256,
  packetPaperSha256,
  allowProgressWaiver,
  mode,
  onMode,
  readPaper,
  logoUrlFor,
  onDownload,
}: {
  jobId?: string;
  drawId?: string;
  invoiceId: string;
  invoiceNumber: string | null;
  status: DrawInvoiceFact['status'] | null;
  expectedCompositeSha256?: string;
  packetPaperSha256?: string;
  allowProgressWaiver?: boolean;
  mode: 'invoice' | 'packet';
  onMode: (next: 'invoice' | 'packet') => void;
  readPaper?: (invoiceId: string) => Promise<ReadOutcome<DrawPaperFile>>;
  logoUrlFor?: (logo: PaperLogo) => Promise<string>;
  onDownload?: (file: DrawPaperFile, bytes: Uint8Array) => void;
}) {
  useDocumentTitle(invoiceNumber, 2);
  const canViewPacket = Boolean(jobId && drawId && packetPaperSha256);
  const billingLink = (
    <a className="button button-plain" href={invoiceHref(invoiceId)}>
      {invoiceNumber ? `Open ${invoiceNumber} in Billing` : 'Open invoice in Billing'}
    </a>
  );
  if (mode === 'packet' && canViewPacket) {
    return (
      <KeptPaperView
        key={`${packetPaperSha256}:${status ?? ''}`}
        jobId={jobId!}
        drawId={drawId!}
        invoiceId={invoiceId}
        toolsStart={
          <span className="draws-paper-links">
            <button type="button" className="button button-plain" onClick={() => onMode('invoice')}>Back to invoice</button>
            {billingLink}
          </span>
        }
      />
    );
  }
  const expectedStatus = status === 'void' ? 'void' : status === 'issued' ? 'issued' : null;
  return (
    <KeptInvoicePaper
      invoiceId={invoiceId}
      cacheKey={`${jobId ?? ''}:${drawId ?? ''}:${invoiceId}:${status ?? ''}`}
      expectedSha256={expectedStatus === 'issued' ? expectedCompositeSha256 : undefined}
      unexpectedSha256={expectedStatus === 'void' ? expectedCompositeSha256 : undefined}
      expectedStatus={expectedStatus}
      expectedLayout="draw-invoice"
      className="draws-paper"
      loadingClassName="draws-meta"
      errorClassName="draws-error is-banner alert-strip is-danger"
      readPaper={readPaper}
      logoUrlFor={logoUrlFor}
      onDownload={onDownload}
      toolsStart={
        <span className="draws-paper-links">
          {billingLink}
          {canViewPacket ? (
            <button type="button" className="button button-plain" onClick={() => onMode('packet')}>View Draw packet</button>
          ) : null}
          {allowProgressWaiver && status === 'issued' && jobId && drawId ?
            <ProgressWaiverAction invoiceId={invoiceId} jobId={jobId} drawId={drawId} /> : null}
        </span>
      }
    />
  );
}

function LegacyInvoiceTab({ invoiceId, status, readInvoice }: { invoiceId: string; status: DrawInvoiceFact['status'] | null; readInvoice: DrawsBillingReads['readInvoice'] }) {
  const [read, setRead] = useState<InvoiceRead>({ status: 'loading' });
  const [reads, setReads] = useState(0);
  useEffect(() => {
    let live = true;
    setRead({ status: 'loading' });
    void readInvoice(invoiceId).then((answer) => {
      if (!live) return;
      setRead(answer.ok ? { status: 'ready', value: answer.value } : { status: 'failed', message: answer.message });
    });
    return () => {
      live = false;
    };
  }, [invoiceId, status, reads, readInvoice]);
  useDocumentTitle(read.status === 'ready' ? read.value.number : null, 2);
  if (read.status === 'loading') return <p className="draws-meta" role="status">Loading invoice…</p>;
  if (read.status === 'failed') {
    return (
      <p className="draws-error is-banner alert-strip is-danger" role="alert">
        {read.message}{' '}
        <button type="button" className="button" onClick={() => setReads((count) => count + 1)}>
          Retry
        </button>
      </p>
    );
  }
  const reprint = read.value;
  return (
    <div className="draws-invoice">
      <div className="draws-invoice-tools no-print">
        <button type="button" className="button" onClick={() => window.print()}>
          Print
        </button>
        <a className="button button-plain" href={invoiceHref(reprint.invoiceId)}>
          Open {reprint.number} in Billing
        </a>
      </div>
      <InvoiceFace face={printableFromFrozen(reprint.face)} voided={reprint.status === 'void'} digest={reprint.digest} packetKept={reprint.packetKept} />
    </div>
  );
}

export function PacketView({ book, draw, invoiceStatus }: { book: DrawBook; draw: Draw; invoiceStatus?: DrawInvoiceFact['status'] }) {
  if (draw.status === 'draft') {
    // A held job prepares no packet: its computed limits are not a contract total or a balance to put on paper.
    if (isBillingHeld(book)) {
      return <p className="draws-meta" role="note">Billing on this job is held until a contract and funding basis is approved, so no packet is prepared for this draft.</p>;
    }
    return <DraftPaperView book={book} draw={draw} />;
  }
  if (draw.issue?.original) return <CarriedOriginalView key={draw.drawId} jobId={book.jobId} draw={draw} />;
  if (draw.issue?.paper) return <KeptPaperView key={`${draw.issue.paper.sha256}:${invoiceStatus}`} jobId={book.jobId} drawId={draw.drawId} invoiceId={draw.issue.invoiceId} />;
  try {
    return <DrawPacket packet={reprintPacket(book, draw.drawId)} />;
  } catch (caught) {
    return <p className="draws-error is-banner alert-strip is-danger" role="alert">{errorMessage(caught)}</p>;
  }
}

function KeptPaperView({ jobId, drawId, invoiceId, toolsStart }: { jobId: string; drawId: string; invoiceId?: string; toolsStart?: ReactNode }) {
  const [result, setResult] = useState<{ file: DrawPaperFile; logoUrl: string | null } | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let logoUrl: string | null = null;
    setResult(null);
    setError('');
    void (async () => {
      const file = await readKeptDrawPaper({ jobId, drawId }, true);
      if (!file.preview) throw new Error('The kept packet preview could not be read.');
      const logo = file.preview.letterhead.logo;
      const bytes = logo ? Uint8Array.from((await import('../documents/paper-logo.ts')).grayscaleLogo(logo)) : null;
      if (!active) return;
      if (bytes) logoUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      setResult({ file, logoUrl });
    })().catch((failure: Error) => { if (active) setError(failure.message); });
    return () => {
      active = false;
      if (logoUrl) URL.revokeObjectURL(logoUrl);
    };
  }, [jobId, drawId, invoiceId, attempt]);
  if (error) return (
    <div className="draws-paper">
      {toolsStart ? <div className="draws-paper-tools no-print">{toolsStart}<span /></div> : null}
      <p className="draws-error is-banner alert-strip is-danger" role="alert">{error}{' '}
        <button type="button" className="button" onClick={() => { setError(''); setAttempt((count) => count + 1); }}>Retry</button>
      </p>
    </div>
  );
  if (!result?.file.preview) return (
    <div className="draws-paper">
      {toolsStart ? <div className="draws-paper-tools no-print">{toolsStart}<span /></div> : null}
      <p className="draws-meta" role="status">Loading packet…</p>
    </div>
  );
  return <div className="draws-paper">
    <div className="draws-paper-tools no-print">
      {toolsStart ?? (invoiceId ? <a className="button button-plain" href={invoiceHref(invoiceId)}>Open invoice</a> : <span />)}
      <button type="button" className="button" onClick={() => downloadDrawPaper(result.file)}>Download PDF</button>
    </div>
    <PaperPreview paper={result.file.preview} logoUrl={result.logoUrl} />
  </div>;
}

async function readPaperProfile() {
  const [profile, wording, orderWording] = await Promise.all([
    readBilling<SettingsView>('get_settings'),
    readDocuments<PaperEntry>('read_wording', { paper: 'draw.authorization' }),
    readDocuments<PaperEntry>('read_wording', { paper: 'change_order.authorization' }),
  ]);
  if (!profile.ok) throw new Error(profile.message);
  if (!wording.ok && wording.code !== 'wording_not_loaded') throw new Error(wording.message);
  if (!orderWording.ok && orderWording.code !== 'wording_not_loaded') throw new Error(orderWording.message);
  const { business, waivers, logo: expected } = profile.value;
  const authorization = wording.ok ? { body: wording.value.slots.body, sample: wording.value.sample } : undefined;
  const changeOrderAuthorization = orderWording.ok ? { body: orderWording.value.slots.body, sample: orderWording.value.sample } : undefined;
  let logo: PaperLogo | undefined;
  let logoBytes: Uint8Array<ArrayBuffer> | undefined;
  if (expected) {
    const result = await readBilling<LogoRead>('read_logo');
    if (!result.ok) throw new Error(result.message);
    if (expected.sha256 !== result.value.document.sha256) throw new Error('The logo changed. Reload the preview.');
    const { width, height, mediaType } = expected;
    logo = { width, height, mediaType, bytesBase64: result.value.bytesBase64 };
    const { grayscaleLogo } = await import('../documents/paper-logo.ts');
    logoBytes = Uint8Array.from(grayscaleLogo(logo));
  }
  return { business, waivers, authorization, changeOrderAuthorization, logo, logoBytes };
}

function DraftPaperView({ book, draw }: { book: DrawBook; draw: Draw }) {
  const [profile, setProfile] = useState<(Awaited<ReturnType<typeof readPaperProfile>> & { logoUrl: string | null }) | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  useEffect(() => {
    let active = true;
    let logoUrl: string | null = null;
    void readPaperProfile().then((result) => {
      if (!active) return;
      if (result.logoBytes) logoUrl = URL.createObjectURL(new Blob([result.logoBytes], { type: 'image/png' }));
      setProfile({ ...result, logoUrl });
    }).catch((failure: Error) => { if (active) setError(failure.message); });
    return () => {
      active = false;
      if (logoUrl) URL.revokeObjectURL(logoUrl);
    };
  }, [attempt]);

  if (!profile) return error ? (
    <p className="draws-error is-banner alert-strip is-danger" role="alert">
      {error}{' '}
      <button type="button" className="button" onClick={() => { setError(''); setAttempt((count) => count + 1); }}>Retry</button>
    </p>
  ) : <p className="draws-meta" role="status">Loading packet…</p>;

  try {
    const packet = buildDraftPacketPreview(book, draw.drawId, profile.authorization, profile.changeOrderAuthorization);
    const paper = drawPaper(packet, profile.business, profile.logo);
    const textMode = drawPaperTextMode(paper);
    const framed = frameDrawPaper(paper, textMode);
    const waiverName = draw.final ? 'Conditional final waiver' : 'Conditional progress waiver';
    const wording = draw.final ? profile.waivers.final : profile.waivers.progress;
    const waiver = !profile.waivers.enabled || packet.paper?.cover.currentCents === 0 ? 'No waiver'
      : wording?.sample ? `${waiverName} · Sample wording`
        : wording ? waiverName : `${waiverName} · Wording not loaded`;

    async function save() {
      setDownloading(true);
      setError('');
      try {
        const { renderBrowserDrawPaper } = await import('../documents/browser-paper.ts');
        const bytes = await renderBrowserDrawPaper(paper, drawPaperIdentity(paper), textMode);
        showDocument(bytes, drawPaperFileName(packet.drawNumber), 'download', 'application/pdf');
      } catch (caught) {
        setError(
          caught instanceof UnsupportedPaperText
            ? drawPaperUnsupportedTextMessage(caught)
            : caught instanceof Error && caught.message
              ? caught.message
              : 'The packet PDF could not be downloaded.',
        );
      } finally {
        setDownloading(false);
      }
    }

    return (
      <div className="draws-paper">
        <div className="draws-paper-tools no-print">
          <span className="draws-meta">{waiver}</span>
          <button type="button" className="button" onClick={save} disabled={downloading}>{downloading ? 'Making PDF…' : 'Download PDF'}</button>
        </div>
        {error ? <p className="draws-error is-banner alert-strip is-danger" role="alert">{error}</p> : null}
        <FramedPaperPreview title={paper.title} framed={framed} logoUrl={profile.logoUrl} textMode={textMode} />
      </div>
    );
  } catch (caught) {
    const message = caught instanceof UnsupportedPaperText ? drawPaperUnsupportedTextMessage(caught) : errorMessage(caught);
    return <p className="draws-error is-banner alert-strip is-danger" role="alert">{message}</p>;
  }
}
