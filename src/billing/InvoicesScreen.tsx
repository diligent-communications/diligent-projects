/** Invoices: the register as one dense table, with status chips, one search box and New invoice. */
import { useMemo, useState } from 'react';
import { BillingHeader, invoiceHref } from './BillingChrome.tsx';
import { formatMoney, statusText } from './display.ts';
import { readBilling, type BillingWriter, type InvoiceRow, type InvoiceView } from './http-transport.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';

type Filter = 'all' | 'draft' | 'issued' | 'void';

const filters: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'draft', label: 'Drafts' },
  { key: 'issued', label: 'Issued' },
  { key: 'void', label: 'Void' },
];

/** Rows matching a chip and the search text (number or customer). */
export function filterRows(rows: readonly InvoiceRow[], filter: Filter, query: string): InvoiceRow[] {
  const text = query.trim().toLowerCase();
  return rows.filter((row) => (filter === 'all' || row.status === filter) && (!text || (row.number ?? '').toLowerCase().includes(text) || (row.customerName ?? '').toLowerCase().includes(text)));
}

/** What the For column says: the Draw and job for a Draw invoice, the job reference for a standalone one. */
function forText(row: InvoiceRow): string {
  return row.jobId ?? '';
}

export function InvoicesScreen({ send }: { send: BillingWriter }) {
  const { state, reload } = useBillingRead(() => readBilling<{ invoices: InvoiceRow[] }>('list_invoices'), []);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  async function newInvoice() {
    setCreating(true);
    setCreateError(null);
    const outcome = await send<InvoiceView>('create_invoice', {});
    setCreating(false);
    if (!outcome.ok) {
      setCreateError(outcome.message);
      return;
    }
    window.location.hash = invoiceHref(outcome.data.invoice.invoiceId);
  }

  return (
    <section className="billing-page" aria-label="Invoices">
      <BillingHeader
        title="Invoices"
        current="invoices"
        actions={<button type="button" className="billing-button is-primary" onClick={() => void newInvoice()} disabled={creating}>New invoice</button>}
      />
      {createError ? <p className="billing-error" role="alert">{createError}</p> : null}
      <div className="billing-toolbar">
        <div className="billing-chips" role="group" aria-label="Status">
          {filters.map((item) => (
            <button key={item.key} type="button" className="billing-chip" aria-pressed={filter === item.key} onClick={() => setFilter(item.key)}>{item.label}</button>
          ))}
        </div>
        <input className="billing-search" type="search" aria-label="Search invoices" placeholder="Search number or customer" value={query} onChange={(event) => setQuery(event.target.value)} />
      </div>
      <ReadGate
        state={state}
        onRetry={reload}
        loading="Loading invoices…"
        isEmpty={(value) => value.invoices.length === 0}
        empty={<p>No invoices yet.</p>}
      >
        {(value) => <InvoiceTable rows={value.invoices} filter={filter} query={query} />}
      </ReadGate>
    </section>
  );
}

function InvoiceTable({ rows, filter, query }: { rows: InvoiceRow[]; filter: Filter; query: string }) {
  const shown = useMemo(() => filterRows(rows, filter, query), [rows, filter, query]);
  if (shown.length === 0) return <div className="billing-state is-empty" data-read-state="empty"><p>No invoices match.</p></div>;
  return (
    <div className="billing-table-wrap">
      <table className="billing-table invoice-register">
        <caption>Invoices</caption>
        <thead>
          <tr>
            <th scope="col" className="col-number">Number</th>
            <th scope="col" className="col-date">Date</th>
            <th scope="col" className="col-customer">Customer</th>
            <th scope="col" className="col-for">For</th>
            <th scope="col" className="col-total billing-num">Total</th>
            <th scope="col" className="col-status">Status</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((row) => (
            <tr key={row.invoiceId} className={`register-row is-${row.status}`}>
              <td className="col-number"><a href={invoiceHref(row.invoiceId)}>{row.number ?? 'Draft'}</a></td>
              <td className="col-date">{row.issueDate ?? ''}</td>
              <td className="col-customer">{row.customerName ?? <span className="billing-muted">No customer</span>}</td>
              <td className="col-for">{forText(row)}</td>
              <td className="col-total billing-num">{row.totalCents === null ? '—' : formatMoney(row.totalCents)}</td>
              <td className="col-status">
                <span className={`billing-status is-${row.status}`}>{statusText(row.status)}</span>
                {row.status === 'void' && row.replacedByNumber ? <span className="billing-replaced">replaced by {row.replacedByNumber}</span> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
