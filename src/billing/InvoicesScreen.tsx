import { displayDate } from '../ui/display-date.ts';
/** Invoices: the register on the grid, with status chips, one search box and New invoice above it. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { BillingHeader, invoiceHref } from './BillingChrome.tsx';
import { forText, formatMoney, statusText } from './display.ts';
import { readBilling, type InvoiceRow } from './http-transport.ts';
import { matchesInvoiceQuery } from './invoice-search.ts';
import { NewInvoiceDialog } from './NewInvoiceDialog.tsx';
import type { InvoiceDraftFields } from './new-invoice-state.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { useDocumentTitle } from '../ui/document-title.ts';
import { SheetGrid, type SheetColumn, type SheetRow } from '../grid/SheetGrid.tsx';

type Filter = 'all' | 'draft' | 'issued' | 'void';

const filters: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'draft', label: 'Drafts' },
  { key: 'issued', label: 'Issued' },
  { key: 'void', label: 'Void' },
];

/** Rows matching a chip and the search text (number or customer). */
export function filterRows(rows: readonly InvoiceRow[], filter: Filter, query: string): InvoiceRow[] {
  return rows.filter((row) => (filter === 'all' || row.status === filter) && matchesInvoiceQuery(row, query));
}

export function InvoicesScreen({ jobIds }: { jobIds: readonly string[] }) {
  useDocumentTitle('Invoices', 1);
  const { state, reload } = useBillingRead(() => readBilling<{ invoices: InvoiceRow[] }>('list_invoices'), []);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const launcher = useRef<HTMLButtonElement>(null);
  const reopen = useRef<InvoiceDraftFields>(undefined);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (showCreate || !restoreFocus.current) return;
    restoreFocus.current = false;
    launcher.current?.focus();
  }, [showCreate]);

  return (
    <section className="billing-page" aria-label="Invoices">
      <BillingHeader
        title="Invoices"
        current="invoices"
        actions={<button ref={launcher} type="button" className="button button-main" onClick={() => setShowCreate(true)}>New invoice</button>}
      />
      {showCreate && <NewInvoiceDialog jobIds={jobIds} initial={reopen.current}
        onClose={(draft) => {
          reopen.current = draft;
          restoreFocus.current = true;
          setShowCreate(false);
        }}
        onCreated={({ invoice }) => {
          setShowCreate(false);
          window.location.hash = invoiceHref(invoice.invoiceId);
        }} />}
      <div className="billing-toolbar">
        <div className="segmented" role="group" aria-label="Status">
          {filters.map((item) => (
            <button key={item.key} type="button" className="button" aria-pressed={filter === item.key} onClick={() => setFilter(item.key)}>{item.label}</button>
          ))}
        </div>
        <input className="billing-search" type="search" aria-label="Search invoices" placeholder="Search number or customer" value={query} onChange={(event) => setQuery(event.target.value)} />
      </div>
      <ReadGate
        state={state}
        onRetry={reload}
        what="the invoices"
        loading="Loading invoices…"
        isEmpty={(value) => value.invoices.length === 0}
        empty={<p>No invoices yet.</p>}
      >
        {(value) => <InvoiceTable rows={value.invoices} filter={filter} query={query} />}
      </ReadGate>
    </section>
  );
}

/** The register's columns. On a phone it is two columns: the invoice on two lines, and its total and status. */
export const registerColumns: SheetColumn[] = [
  { key: 'number', title: 'Number', type: 'text', width: 130 },
  { key: 'date', title: 'Date', type: 'text', width: 112 },
  { key: 'customer', title: 'Customer', type: 'text', width: 280, minWidth: 280, maxWidth: 420, shrink: 1, fitText: true },
  { key: 'for', title: 'For', type: 'text', width: 100, grow: true },
  { key: 'total', title: 'Total', type: 'cents', width: 128, minWidth: 128 },
  { key: 'status', title: 'Status', type: 'text', width: 224 },
];

const registerNarrow = { main: 'number', side: 'total', sideWidth: 124 };

const tone: Record<InvoiceRow['status'], string> = { issued: 'tone-green', void: 'tone-red', draft: 'tone-gray' };

/** One grid row per invoice: what it sorts by, and what each cell shows on a wide screen and on a phone. */
export function registerRows(rows: readonly InvoiceRow[]): SheetRow[] {
  return rows.map((row) => {
    const number = row.number ?? 'Draft';
    const customer = row.customerName ?? 'No customer';
    const total = row.totalCents === null ? null : formatMoney(row.totalCents);
    const status = <span className={`status-word ${tone[row.status]}`}>{statusText(row.status)}</span>;
    const second = [displayDate(row.issueDate), forText(row)].filter(Boolean).join(' · ');
    return {
      key: row.invoiceId,
      className: `register-row is-${row.status}`,
      values: { number: row.number ?? '', date: row.issueDate ?? '', customer: row.customerName ?? '', for: forText(row), total: row.totalCents, status: statusText(row.status) },
      cells: {
        number: (
          <div className="cell cell-main">
            <a className="row-title" href={invoiceHref(row.invoiceId)}>{number}<span className="row-narrow-inline"> · {customer}</span></a>
            {second ? <span className="row-narrow">{second}</span> : null}
          </div>
        ),
        date: <div className="cell cell-text"><span>{displayDate(row.issueDate)}</span></div>,
        customer: <div className="cell cell-text"><span className={row.customerName ? undefined : 'muted'}>{customer}</span></div>,
        for: <div className="cell cell-text"><span>{forText(row)}</span></div>,
        total: (
          <div className="cell cell-money cell-side">
            {total === null ? <span className="money-missing">—</span> : <span>{total}</span>}
            <span className="row-narrow">{status}</span>
          </div>
        ),
        status: (
          <div className="cell cell-text">
            {status}
            {row.status === 'void' && row.replacedByNumber ? <span className="muted">replaced by {row.replacedByNumber}</span> : null}
          </div>
        ),
      },
      fallback: (
        <>
          <a href={invoiceHref(row.invoiceId)}>{number}</a>
          <span>{customer}</span>
          <span className="money">{total ?? '—'}</span>
          {status}
        </>
      ),
    };
  });
}

function InvoiceTable({ rows, filter, query }: { rows: InvoiceRow[]; filter: Filter; query: string }) {
  const shown = useMemo(() => registerRows(filterRows(rows, filter, query)), [rows, filter, query]);
  if (shown.length === 0) return <div className="page-state is-empty" data-read-state="empty"><p>No invoices match.</p></div>;
  return <SheetGrid table="invoices" label="Invoices" columns={registerColumns} narrow={registerNarrow} rows={shown} rowNoun="invoices" empty="No invoices match." />;
}
