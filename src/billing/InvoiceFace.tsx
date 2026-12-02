/**
 * The printed invoice. One component for both kinds, rendering only a face: the frozen face from
 * `billing.reprint_invoice` for an issued or void invoice, or a draft preview built by `draftPreviewFace` (number
 * "Assigned when issued", total withheld until a tax rate is chosen). Never list or register data.
 *
 * Letter page, print-first. Seller top left; INVOICE, number and date top right; Bill To; the job; lines; totals
 * with the total labeled "This invoice". No amount due, paid or balance. A void invoice has VOID across it.
 */
import { DrawPacket } from '../draws/DrawPacket.tsx';
import type { DrawPacketView } from '../draws/packet.ts';
import { fingerprintText, formatMoney, totalsRows } from './display.ts';
import { drawTaxLabel } from '../draws/model.ts';
import type { BusinessLetterhead, Customer, InvoiceFace as FrozenFace, InvoiceLine } from './model.ts';
import type { InvoiceView } from './http-transport.ts';

/** What the face prints. An issued face has every field; a draft preview may lack the number and the tax. */
export type PrintableFace = {
  number: string | null;
  kind: FrozenFace['kind'];
  issueDate: string | null;
  seller: BusinessLetterhead;
  billTo: { name: string; billingAddress: string } | null;
  job: { jobId: string; siteLabel: string } | null;
  lines: InvoiceLine[];
  memo: string;
  subtotalCents: number;
  taxRateBps: number | null;
  taxCents: number | null;
  totalCents: number | null;
  replacesNumber: string | null;
  /** Draw invoices only: the Draw number and the frozen Draw packet printed after the invoice. */
  drawNumber?: number;
  packet?: DrawPacketView;
  waiver?: FrozenFace['waiver'];
};

export const draftNumberText = 'Assigned when issued';

/** A frozen face, as the face prints it. */
export function printableFromFrozen(face: FrozenFace): PrintableFace {
  return { ...face, billTo: { name: face.billTo.name, billingAddress: face.billTo.billingAddress } };
}

/** The draft preview: the draft as it would print now, from the current customer and settings. */
export function draftPreviewFace(view: InvoiceView, seller: BusinessLetterhead, customer: Customer | null): PrintableFace {
  const { draft } = view.invoice;
  return {
    number: null,
    kind: view.invoice.kind,
    issueDate: null,
    seller,
    billTo: customer ? { name: customer.name, billingAddress: customer.billingAddress } : null,
    job: draft.jobId ? { jobId: draft.jobId, siteLabel: '' } : null,
    lines: draft.lines,
    memo: draft.memo,
    subtotalCents: view.totals.subtotalCents,
    taxRateBps: view.totals.taxRateBps,
    taxCents: view.totals.taxCents,
    totalCents: view.totals.totalCents,
    replacesNumber: view.replacesNumber,
  };
}

function Lines({ text }: { text: string }) {
  const rows = text.split(/\r?\n/).filter((row) => row.trim() !== '');
  return <>{rows.map((row, index) => <span key={index} className="invoice-face-line">{row}</span>)}</>;
}

export function InvoiceFace({ face, voided = false, digest = null, packetKept = false }: { face: PrintableFace; voided?: boolean; digest?: string | null; packetKept?: boolean }) {
  const preview = face.number === null;
  const inclusive = face.kind === 'draw' && face.packet?.amountsIncludeTax === true;
  const hasTaxableLine = face.lines.some((line) => line.taxable);
  const rows = totalsRows(inclusive && !hasTaxableLine ? { ...face, taxRateBps: 0 } : face);
  const taxableCents = face.kind === 'draw' ? face.packet?.totals.taxableCents : undefined;
  const drawNumber = face.kind === 'draw' ? face.drawNumber ?? null : null;
  const drawLabel = face.packet?.final ? 'Final Draw' : 'Progress Draw';
  return (
    <article className={`invoice-face${voided ? ' is-void' : ''}${preview ? ' is-preview' : ''}`} aria-label={`Invoice ${face.number ?? 'draft'}`} data-kind={face.kind}>
      {voided ? <div className="invoice-void-mark" data-void-mark="">VOID</div> : null}
      <header className="invoice-face-head">
        <div className="invoice-seller">
          {face.seller.name ? <strong className="invoice-seller-name">{face.seller.name}</strong> : null}
          <Lines text={face.seller.address} />
          {face.seller.phone ? <span className="invoice-face-line">{face.seller.phone}</span> : null}
          {face.seller.email ? <span className="invoice-face-line">{face.seller.email}</span> : null}
          {face.seller.website?.trim() ? <span className="invoice-face-line">{face.seller.website}</span> : null}
        </div>
        <div className="invoice-ident">
          <h2>INVOICE</h2>
          <dl>
            <div>
              <dt>Number</dt>
              <dd className={preview ? 'is-pending' : undefined} data-invoice-number="">{face.number ?? draftNumberText}</dd>
            </div>
            <div>
              <dt>Date</dt>
              <dd>{face.issueDate ?? '—'}</dd>
            </div>
          </dl>
        </div>
      </header>

      <section className="invoice-parties">
        <div className="invoice-party">
          <h3>Bill to</h3>
          {face.billTo ? (
            <>
              <strong className="invoice-face-line">{face.billTo.name}</strong>
              <Lines text={face.billTo.billingAddress} />
            </>
          ) : <span className="invoice-face-line is-pending">Choose a customer</span>}
        </div>
        {face.job ? (
          <div className="invoice-party">
            <h3>{face.kind === 'draw' ? 'Job site' : 'Job'}</h3>
            {face.job.siteLabel ? <span className="invoice-face-line">{face.job.siteLabel}</span> : null}
            <span className="invoice-face-line">{face.job.jobId}</span>
            {drawNumber !== null ? <span className="invoice-face-line">{drawLabel} {drawNumber}</span> : null}
          </div>
        ) : null}
      </section>

      <table className="invoice-lines">
        <thead>
          <tr>
            <th scope="col">Description</th>
            <th scope="col" className="billing-num">Amount</th>
          </tr>
        </thead>
        <tbody>
          {face.lines.length === 0 ? (
            <tr><td colSpan={2} className="is-pending">No lines yet</td></tr>
          ) : face.lines.map((line) => (
            <tr key={line.lineId}>
              <td>{line.description}{inclusive && line.taxable ? <> <abbr className="invoice-tax-mark" title="Taxable">T</abbr></> : null}</td>
              <td className="billing-num">{formatMoney(line.amountCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {face.memo.trim() ? <p className="invoice-memo">{face.memo}</p> : null}

      <dl className="invoice-totals">
        {rows.filter((row) => !inclusive || row.key !== 'tax' || hasTaxableLine).map((row) => (
          <div key={row.key} className={`${row.key === 'total' ? 'is-total' : ''}${row.missing ? ' is-missing' : ''}`.trim() || undefined} data-total-row={row.key}>
            <dt>{row.key === 'tax' && taxableCents != null
              ? drawTaxLabel(face.taxRateBps, taxableCents, inclusive ? 'Sales tax' : 'Tax')
              : row.label}</dt>
            <dd className="billing-num">{row.value}</dd>
          </div>
        ))}
      </dl>
      {inclusive && <p className="invoice-tax-note">T = taxable line. Line amounts are before tax.</p>}

      {face.replacesNumber || digest ? (
        <footer className="invoice-face-foot">
          {face.replacesNumber ? <span>Replaces {face.replacesNumber} (void)</span> : null}
          {digest ? <span>Fingerprint {fingerprintText(digest)}</span> : null}
        </footer>
      ) : null}

      {face.packet && !packetKept ? (
        <section className="invoice-packet" aria-label={`${drawLabel} ${face.packet.drawNumber}, supporting packet`}>
          <div className="draws-screen invoice-packet-body">
            <DrawPacket packet={face.packet} supporting />
          </div>
        </section>
      ) : null}
      {face.waiver && !packetKept ? (
        <section className="invoice-waiver" aria-label={face.waiver.title}>
          {voided ? <div className="invoice-void-mark invoice-waiver-void" data-waiver-void-mark="">VOID</div> : null}
          <h2>{face.waiver.title}</h2>
          <p className="invoice-waiver-body">{face.waiver.body}</p>
          <dl className="invoice-waiver-terms">
            <div><dt>Amount</dt><dd>{formatMoney(face.waiver.amountCents)}</dd></div>
            <div><dt>Through date</dt><dd>{face.waiver.throughDate}</dd></div>
          </dl>
          <div className="invoice-waiver-signer">
            {face.waiver.claimant ? <strong>{face.waiver.claimant}</strong> : null}
            {face.waiver.signerName ? <span>{face.waiver.signerName}</span> : null}
            {face.waiver.signerTitle ? <span>{face.waiver.signerTitle}</span> : null}
          </div>
          <div className="invoice-waiver-signature"><span>Signature</span><span>Date</span></div>
        </section>
      ) : null}
    </article>
  );
}
