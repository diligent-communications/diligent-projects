import { useEffect, useState } from 'react';
import type { DrawInvoiceFact } from './client.ts';
import { DrawPacket } from './DrawPacket.tsx';
import type { BillToChoice, DrawsBillingReads } from './http-transport.ts';
import { draftNumberText, InvoiceFace, printableFromFrozen } from '../billing/InvoiceFace.tsx';
import { invoiceHref } from '../billing/BillingChrome.tsx';
import { buildDrawFace } from '../billing/engine.ts';
import { buildDrawWaiver } from '../billing/waiver.ts';
import type { Reprint, SettingsView } from '../billing/http-transport.ts';
import { useDocumentTitle } from '../ui/document-title.ts';
import { errorMessage, formatMoney, localBusinessDate, messageForCode, type Draw, type DrawBook } from './model.ts';
import { buildDraftPacketPreview, buildPacketSnapshot, reprintPacket, type DrawPacketView } from './packet.ts';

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
      <InvoiceFace face={printableFromFrozen(reprint.face)} voided={reprint.status === 'void'} digest={reprint.digest} />
    </div>
  );
}

export function PacketView({ book, draw, billing, billToId }: { book: DrawBook; draw: Draw; billing?: DrawsBillingReads; billToId?: string }) {
  let packet: DrawPacketView | null = null;
  let problem: string | null = null;
  try {
    packet = draw.status === 'issued' ? reprintPacket(book, draw.drawId) : buildDraftPacketPreview(book, draw.drawId);
  } catch (caught) {
    problem = errorMessage(caught);
  }
  if (problem || !packet) return <p className="draws-error is-banner alert-strip is-danger" role="alert">{problem}</p>;
  const preview = draw.status === 'draft';
  return <>
    <DrawPacket packet={packet} preview={preview} />
    {preview && billing && book.amountsIncludeTax && packet.totals.taxCents != null ? (
      <DraftWaiver book={book} draw={draw} drawNumber={packet.drawNumber} billing={billing} billToId={billToId} />
    ) : null}
  </>;
}

type DraftWaiverRead = { ok: true; settings: SettingsView; billTo: BillToChoice } | { ok: false; message: string };

function DraftWaiver({ book, draw, drawNumber, billing, billToId }: { book: DrawBook; draw: Draw; drawNumber: number; billing: DrawsBillingReads; billToId?: string }) {
  const [read, setRead] = useState<DraftWaiverRead | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void Promise.all([billing.readSettings(), billing.readBillTo()]).then(([settings, billTo]) => {
      if (!live) return;
      if (!settings.ok) setRead(settings);
      else if (!billTo.ok) setRead(billTo);
      else setRead({ ok: true, settings: settings.value, billTo: billTo.value });
    });
    return () => { live = false; };
  }, [billing, attempt]);

  if (!read) return <p className="draws-meta" role="status">Loading waiver…</p>;
  if (!read.ok) return (
    <p className="draws-error" role="alert">
      {read.message}{' '}
      <button type="button" className="button" onClick={() => { setRead(null); setAttempt((count) => count + 1); }}>Retry</button>
    </p>
  );
  const { settings, billTo } = read;
  if (!settings.waivers.enabled) return null;
  if (!(draw.final ? settings.waivers.finalText : settings.waivers.progressText).trim()) {
    return draw.final ? <p className="draws-error" role="status">{messageForCode('waiver_text_missing')}</p> : null;
  }
  const customer = billTo.customers.find((item) => item.customerId === (billToId ?? billTo.defaultCustomerId));
  const issueDate = localBusinessDate(new Date());
  const packet = buildPacketSnapshot(book, draw.drawId, { drawNumber, chargeId: '', issuedAt: '', issueDate });
  const face = buildDrawFace({
    packet, number: draftNumberText, seller: settings.business, replacesNumber: null,
    billTo: { customerId: customer?.customerId ?? null, name: customer?.name ?? book.customerLabel, billingAddress: customer?.billingAddress ?? '' },
  });
  const waiver = buildDrawWaiver(face, settings.waivers, settings.business);
  if (!waiver) return null;
  return (
    <section className="draw-packet invoice-waiver draws-draft-waiver" aria-label={waiver.title}>
      <h2>{waiver.title}</h2>
      <p className="invoice-waiver-body">{waiver.body}</p>
      <dl className="invoice-waiver-terms">
        <div><dt>Invoice number</dt><dd>{draftNumberText}</dd></div>
        <div><dt>Amount</dt><dd>{formatMoney(waiver.amountCents)}</dd></div>
        <div><dt>Through date</dt><dd>{waiver.throughDate}</dd></div>
      </dl>
      <div className="invoice-waiver-signer">
        {waiver.claimant ? <strong>{waiver.claimant}</strong> : null}
        {waiver.signerName ? <span>{waiver.signerName}</span> : null}
        {waiver.signerTitle ? <span>{waiver.signerTitle}</span> : null}
      </div>
      <div className="invoice-waiver-signature"><span>Signature</span><span>Date</span></div>
    </section>
  );
}
