import { useEffect, useState } from 'react';
import type { DrawInvoiceFact } from './client.ts';
import { DrawPacket } from './DrawPacket.tsx';
import { showDocument } from './draws-documents.ts';
import type { DrawsBillingReads } from './http-transport.ts';
import { InvoiceFace, printableFromFrozen } from '../billing/InvoiceFace.tsx';
import { invoiceHref } from '../billing/BillingChrome.tsx';
import { readBilling, readDocuments, type LogoRead, type Reprint, type SettingsView } from '../billing/http-transport.ts';
import { drawPaper, drawPaperFileName, drawPaperIdentity } from '../documents/draw-paper.ts';
import { PaperPreview } from '../documents/PaperPreview.tsx';
import { downloadDrawPaper, readKeptDrawPaper } from '../documents/kept-draw-packet.tsx';
import type { DrawPaperFile, PaperLogo } from '../documents/paper.ts';
import type { PaperEntry } from '../documents/wording.ts';
import { useDocumentTitle } from '../ui/document-title.ts';
import { errorMessage, type Draw, type DrawBook } from './model.ts';
import { buildDraftPacketPreview, reprintPacket } from './packet.ts';

type InvoiceRead = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; value: Reprint };

/**
 * The Invoice tab of an issued Draw: the frozen invoice face read through `billing.reprint_invoice`, with the Draw's
 * supporting packet under it (the face carries its own copy of the packet). Read again when the invoice's status changes.
 */
export function InvoiceTab({ invoiceId, status, readInvoice }: { invoiceId: string; status: DrawInvoiceFact['status'] | null; readInvoice: DrawsBillingReads['readInvoice'] }) {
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
  if (draw.status === 'draft') return <DraftPaperView book={book} draw={draw} />;
  if (draw.issue?.paper) return <KeptPaperView key={`${draw.issue.paper.sha256}:${invoiceStatus}`} jobId={book.jobId} drawId={draw.drawId} invoiceId={draw.issue.invoiceId} />;
  try {
    return <DrawPacket packet={reprintPacket(book, draw.drawId)} />;
  } catch (caught) {
    return <p className="draws-error is-banner alert-strip is-danger" role="alert">{errorMessage(caught)}</p>;
  }
}

function KeptPaperView({ jobId, drawId, invoiceId }: { jobId: string; drawId: string; invoiceId?: string }) {
  const [result, setResult] = useState<{ file: DrawPaperFile; logoUrl: string | null } | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let logoUrl: string | null = null;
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
  }, [jobId, drawId, attempt]);
  if (error) return <p className="draws-error is-banner alert-strip is-danger" role="alert">{error}{' '}
    <button type="button" className="button" onClick={() => { setError(''); setAttempt((count) => count + 1); }}>Retry</button>
  </p>;
  if (!result?.file.preview) return <p className="draws-meta" role="status">Loading packet…</p>;
  return <div className="draws-paper">
    <div className="draws-paper-tools no-print">
      {invoiceId ? <a className="button button-plain" href={invoiceHref(invoiceId)}>Open invoice</a> : <span />}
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
    const waiverName = draw.final ? 'Conditional final waiver' : 'Conditional progress waiver';
    const wording = draw.final ? profile.waivers.final : profile.waivers.progress;
    const waiver = !profile.waivers.enabled || packet.paper?.cover.currentCents === 0 ? 'No waiver'
      : wording?.sample ? `${waiverName} · Sample wording`
        : wording ? waiverName : `${waiverName} · Wording not loaded`;

    async function save() {
      setDownloading(true);
      setError('');
      try {
        const { renderBrowserPaper } = await import('../documents/browser-paper.ts');
        const bytes = await renderBrowserPaper(paper, drawPaperIdentity(paper));
        showDocument(bytes, drawPaperFileName(packet.drawNumber), 'download', 'application/pdf');
      } catch {
        setError('The packet PDF could not be downloaded.');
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
        <PaperPreview paper={paper} logoUrl={profile.logoUrl} />
      </div>
    );
  } catch (caught) {
    return <p className="draws-error is-banner alert-strip is-danger" role="alert">{errorMessage(caught)}</p>;
  }
}
