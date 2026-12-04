import { displayDate } from '../ui/display-date.ts';
/**
 * One invoice. A draft opens in the editor (Edit and Preview tabs, Issue then Confirm, Delete draft then confirm).
 * An issued or void invoice shows its frozen face, read through `billing.reprint_invoice`, with Print, Void, and for
 * a void standalone invoice, Create corrected invoice. The tabs and actions sit in the shell's header line; a
 * confirm step stays in the page.
 *
 * Draft edits save as each field is left. They run one at a time, each on the revision the last one returned.
 */
import { useEffect, useId, useMemo, useRef, useState, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { DrawsError, parsePercent } from '../draws/model.ts';
import { formatQuantity } from '../estimate/model.ts';
import { BillingHeader, invoiceHref } from './BillingChrome.tsx';
import { NewCustomerDialog } from './NewCustomerDialog.tsx';
import type { CustomerFields, CustomerResult, CustomerTarget } from './new-customer-state.ts';
import { amountInputText, fingerprintText, formatMoney, statusText, taxRateInputText, totalsRows } from './display.ts';
import { newRequestId, readBilling, type BillingWriter, type InvoiceView, type Reprint, type SettingsView, type WriteOutcome } from './http-transport.ts';
import { InvoiceFace, printableFromFrozen } from './InvoiceFace.tsx';
import { KeptInvoicePaper, KeptPacketDownload } from '../documents/kept-draw-packet.tsx';
import { billingMessage, limits, type Customer, type InvoiceLine } from './model.ts';
import { readLinePricing } from './line-input.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { callDrawsOperation } from '../draws/http-transport.ts';
import { newRequestId as newDrawsRequestId } from '../draws/client.ts';
import { useDocumentTitle } from '../ui/document-title.ts';
import { CellInput, CellMessage, SheetKeysContext, type SheetKeys } from '../grid/cells.tsx';
import { moveTarget } from '../grid/keys.ts';
import { invoiceDraftStatus, removeStatusItem, setStatusItem } from '../shell/status.ts';

/** The Draws screen with one Draw open: where a Draw invoice links back to. */
export function drawHref(jobId: string, drawId: string) {
  return `#/job/${encodeURIComponent(jobId)}/draws/${encodeURIComponent(drawId)}`;
}

/**
 * What must be finished before a draft can be issued, from the editor's own state: fields with typed text not yet
 * saved (or refused), a failed edit, and text typed in the add-line row but not added. Empty when nothing is pending.
 */
export function unsavedDraftText(unsaved: readonly string[], failed: boolean): string | null {
  const parts = [...new Set(unsaved)];
  if (parts.length === 0 && !failed) return null;
  const named = parts.length > 0 ? `Finish ${parts.join(', ')} first` : 'Fix the edit that was not saved first';
  return `${named}.`;
}

export function InvoiceScreen({ invoiceId, send, jobIds }: { invoiceId: string; send: BillingWriter; jobIds: readonly string[] }) {
  const { state, reload, set } = useBillingRead(() => readBilling<InvoiceView>('get_invoice', { invoiceId }), [invoiceId]);
  // An explicit reload starts the editor fresh: no stale banner, and no refused text left in a field.
  const [generation, setGeneration] = useState(0);
  const reloadFresh = () => {
    setGeneration((value) => value + 1);
    reload();
  };
  return (
    <section className="billing-page" aria-label="Invoice">
      <ReadGate state={state} onRetry={reload} what="this invoice" loading="Loading invoice…">
        {(view) =>
          view.invoice.status === 'draft' ? (
            <DraftEditor key={generation} view={view} send={send} jobIds={jobIds} onView={set} onReload={reloadFresh} />
          ) : (
            <IssuedInvoice view={view} send={send} onView={set} />
          )
        }
      </ReadGate>
    </section>
  );
}

const statusTone: Record<InvoiceView['invoice']['status'], string> = { issued: 'tone-green', void: 'tone-red', draft: 'tone-gray' };

/** The invoice's status as a word on its tone, as the register shows it. */
function StatusChip({ status }: { status: InvoiceView['invoice']['status'] }) {
  return <span className={`status-word ${statusTone[status]}`} data-status={status}>{statusText(status)}</span>;
}

// ---------------------------------------------------------------------------------------------------------------
// Draft

/**
 * A draft field that saves when it is left. It keeps its own text while focused, so a save of another field (which
 * moves the invoice to a new revision) never replaces what is being typed; when not focused it shows the saved value.
 */
function CommitField({
  saved,
  onCommit,
  multiline = false,
  onDirty,
  ...rest
}: { saved: string; onCommit: (text: string) => void; multiline?: boolean; onDirty?: (dirty: boolean) => void } & Omit<InputHTMLAttributes<HTMLInputElement> & TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'defaultValue' | 'onChange' | 'onBlur'>) {
  const [text, setText] = useState(saved);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(saved);
  }, [saved]);
  // Typed text that differs from the saved value (not left yet, still saving, or refused) blocks issue.
  const dirty = text !== saved;
  const onDirtyRef = useRef(onDirty);
  onDirtyRef.current = onDirty;
  useEffect(() => {
    onDirtyRef.current?.(dirty);
  }, [dirty]);
  useEffect(() => () => onDirtyRef.current?.(false), []);
  const common = {
    value: text,
    onFocus: () => {
      focused.current = true;
    },
    onBlur: () => {
      focused.current = false;
      if (text !== saved) onCommit(text);
    },
  };
  if (multiline) return <textarea {...(rest as TextareaHTMLAttributes<HTMLTextAreaElement>)} {...common} onChange={(event) => setText(event.target.value)} />;
  return <input {...(rest as InputHTMLAttributes<HTMLInputElement>)} {...common} onChange={(event) => setText(event.target.value)} />;
}

type Problem = { control: string; message: string; kind: 'stale' | 'refused' | 'unconfirmed' | 'local' | 'partial' };

export function DraftEditor({ view, send, jobIds, onView, onReload }: { view: InvoiceView; send: BillingWriter; jobIds: readonly string[]; onView: (view: InvoiceView) => void; onReload: () => void }) {
  const customers = useBillingRead(() => readBilling<{ customers: Customer[] }>('list_customers'), []);
  const settings = useBillingRead(() => readBilling<SettingsView>('get_settings'), []);
  const [tab, setTab] = useState<'edit' | 'preview'>('edit');
  const [problem, setProblem] = useState<Problem | null>(null);
  const [addingCustomer, setAddingCustomer] = useState<CustomerTarget>(null);
  const [openingCustomer, setOpeningCustomer] = useState(false);
  const customerLauncher = useRef<HTMLButtonElement>(null);
  const customerReopen = useRef<CustomerFields | undefined>(undefined);
  const [confirm, setConfirm] = useState<'issue' | 'delete' | null>(null);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(0);
  /** Controls with unsaved text, by key, with the words that name them. */
  const [unsaved, setUnsaved] = useState<Record<string, string>>({});
  const markUnsaved = (key: string, label: string) => (dirty: boolean) =>
    setUnsaved((current) => {
      if (dirty === Object.hasOwn(current, key)) return current;
      const next = { ...current };
      if (dirty) next[key] = label;
      else delete next[key];
      return next;
    });
  useDocumentTitle('Draft invoice', 2);
  const viewRef = useRef(view);
  viewRef.current = view;
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const { invoice, totals, blockers } = view;
  const { draft } = invoice;

  /** Send one draft write after the ones already out, on the latest revision. */
  function edit(control: string, name: string, input: Record<string, unknown>): Promise<WriteOutcome<InvoiceView>> {
    setSending((count) => count + 1);
    const next = queue.current.then(async () => {
      const outcome = await send<InvoiceView>(name, { invoiceId: invoice.invoiceId, baseRevision: viewRef.current.invoice.revision, ...input }).finally(() => setSending((count) => count - 1));
      if (outcome.ok) {
        viewRef.current = outcome.data;
        onView(outcome.data);
        setProblem((current) => (current?.control === control ? null : current));
      } else {
        setProblem({ control, message: outcome.message, kind: outcome.kind });
      }
      return outcome;
    });
    queue.current = next.catch(() => undefined);
    return next;
  }

  const problemAt = (control: string) =>
    problem && problem.control === control && problem.kind !== 'stale' ? (
      <span className="field-error billing-error" role="alert">
        {problem.message}
        {problem.kind === 'unconfirmed' ? <button type="button" className="link-button" onClick={onReload}>Reload</button> : null}
      </span>
    ) : null;

  const customerList = customers.state.status === 'ready' ? customers.state.value.customers : [];

  async function openNewCustomer() {
    setOpeningCustomer(true);
    await queue.current;
    let current = viewRef.current;
    if (customerReopen.current) {
      const latest = await readBilling<InvoiceView>('get_invoice', { invoiceId: current.invoice.invoiceId });
      if (!latest.ok) {
        setProblem({ control: 'customer', message: latest.message, kind: 'refused' });
        setOpeningCustomer(false);
        return;
      }
      current = latest.value;
      onView(current);
    }
    setOpeningCustomer(false);
    if (current.invoice.status === 'draft') {
      setAddingCustomer({ invoiceId: current.invoice.invoiceId, baseRevision: current.invoice.revision });
    }
  }

  function customerCreated(result: CustomerResult) {
    if (!('invoice' in result)) return;
    const { customer: created, ...nextView } = result;
    customers.set({ customers: [...customerList.filter((item) => item.customerId !== created.customerId), created]
      .sort((a, b) => a.name.localeCompare(b.name)) });
    viewRef.current = nextView;
    onView(nextView);
    setProblem((current) => current?.control === 'customer' ? null : current);
  }

  async function issue() {
    setBusy(true);
    await queue.current;
    const outcome = await edit('issue', 'issue_invoice', {});
    setBusy(false);
    if (!outcome.ok) setConfirm(null);
  }

  async function remove() {
    setBusy(true);
    await queue.current;
    const outcome = await send<{ removed: boolean }>('remove_invoice', { invoiceId: invoice.invoiceId, baseRevision: viewRef.current.invoice.revision });
    setBusy(false);
    if (outcome.ok) {
      window.location.hash = '#/billing';
      return;
    }
    setConfirm(null);
    setProblem({ control: 'delete', message: outcome.message, kind: outcome.kind });
  }

  const nextNumberText = settings.state.status === 'ready' ? settings.state.value.nextNumberText : null;
  // An edit that failed (refused, unconfirmed or stale) on any field also blocks issue until it is fixed or reloaded.
  const failedEdit = problem !== null && problem.control !== 'issue' && problem.control !== 'delete';
  const unsavedText = unsavedDraftText(Object.values(unsaved), failedEdit && Object.keys(unsaved).length === 0);
  const issueBlocker = blockers.find((code) => code !== 'tax_rate_missing');
  const issueGuidance = unsavedText ?? (issueBlocker ? billingMessage(issueBlocker) : null);
  const issueGuidanceId = useId();
  const canIssue = blockers.length === 0 && unsavedText === null && !failedEdit;
  if (confirm === 'issue' && !canIssue && !busy) setConfirm(null);

  // The footer's item for this draft, while it is open.
  useEffect(() => {
    setStatusItem(invoiceDraftStatus({ sending, problem: problem && problem.control !== 'issue' && problem.control !== 'delete' ? problem.message : null, unsaved: Object.values(unsaved), revision: invoice.revision }));
  });
  useEffect(() => () => removeStatusItem('invoice'), []);

  return (
    <>
      <BillingHeader
        title="Draft invoice"
        current="invoices"
        meta={
          <>
            <StatusChip status="draft" />
            {view.replacesNumber ? (
              <span>
                Replaces{' '}
                {invoice.replacesInvoiceId ? <a className="link-text" href={invoiceHref(invoice.replacesInvoiceId)}>{view.replacesNumber}</a> : view.replacesNumber}
              </span>
            ) : null}
          </>
        }
        actions={
          <>
            <span className="segmented" role="group" aria-label="Draft">
              <button type="button" className="button" aria-pressed={tab === 'edit'} onClick={() => setTab('edit')}>Edit</button>
              <button type="button" className="button" aria-pressed={tab === 'preview'} onClick={() => setTab('preview')}>Preview</button>
            </span>
            {confirm === null ? (
              <>
                <button type="button" className="button button-main" disabled={!canIssue} aria-describedby={issueGuidance ? issueGuidanceId : undefined} onClick={() => setConfirm('issue')}>Issue invoice…</button>
                <button type="button" className="button button-plain" onClick={() => setConfirm('delete')}>Delete draft…</button>
              </>
            ) : null}
          </>
        }
      />
      {problem?.kind === 'stale' ? (
        <div className="billing-banner alert-strip is-danger" role="alert">
          <span>This invoice was changed elsewhere. Nothing was saved.</span>
          <button type="button" className="button" onClick={onReload}>Reload</button>
        </div>
      ) : null}

      {confirm === 'issue' ? (
        <div className="confirm-panel no-print" role="group" aria-label="Confirm issue">
          <p>Issue as {nextNumberText ?? 'the next number'} for {totals.totalCents === null ? '—' : formatMoney(totals.totalCents)}?</p>
          <button type="button" className="button button-main" onClick={() => void issue()} disabled={busy || !canIssue}>Issue invoice</button>
          <button type="button" className="button button-plain" onClick={() => setConfirm(null)} disabled={busy}>Cancel</button>
        </div>
      ) : confirm === 'delete' ? (
        <div className="confirm-panel no-print" role="group" aria-label="Confirm delete">
          <p>Delete this draft?</p>
          <button type="button" className="button button-danger" onClick={() => void remove()} disabled={busy}>Delete draft</button>
          <button type="button" className="button button-plain" onClick={() => setConfirm(null)} disabled={busy}>Cancel</button>
        </div>
      ) : null}
      {issueGuidance || problemAt('issue') || problemAt('delete') ? (
        <div className="draft-actions no-print">
          {issueGuidance ? (
            <span id={issueGuidanceId} className="billing-muted" data-issue-blocker="" data-unsaved={unsavedText ? '' : undefined}>{issueGuidance}</span>
          ) : null}
          {problemAt('issue')}
          {problemAt('delete')}
        </div>
      ) : null}

      {/* Both tabs stay mounted, so switching to Preview never drops text typed in the editor but not yet saved. */}
      {tab === 'preview' ? (
        <div className="invoice-sheet">
          <InvoicePaperPane invoiceId={invoice.invoiceId} revision={invoice.revision} expectedLayout="invoice" />
        </div>
      ) : null}
      {(
        <div className="draft-editor" style={tab === 'edit' ? undefined : { display: 'none' }} data-tab-hidden={tab === 'edit' ? undefined : ''}>
          <div className="draft-fields">
            <div className="billing-field">
              <div className="invoice-customer-label">
                <label htmlFor="draft-customer">Customer</label>
                <button ref={customerLauncher} type="button" className="link-button" disabled={openingCustomer}
                  onClick={() => void openNewCustomer()}>New customer</button>
              </div>
              <ReadGate state={customers.state} onRetry={customers.reload} what="the customers" loading="Loading customers…">
                {() => (
                  <select
                    id="draft-customer"
                    value={draft.customerId ?? ''}
                    onChange={(event) => {
                      const value = event.target.value;
                      void edit('customer', 'update_invoice', { changes: { customerId: value || null } });
                    }}
                  >
                    <option value="">Choose customer</option>
                    {customerList.map((item) => <option key={item.customerId} value={item.customerId}>{item.name}</option>)}
                  </select>
                )}
              </ReadGate>
              {problemAt('customer')}
            </div>
            <label className="billing-field">
              Job
              <select value={draft.jobId ?? ''} onChange={(event) => void edit('job', 'update_invoice', { changes: { jobId: event.target.value || null } })}>
                <option value="">None</option>
                {[...new Set([...jobIds, ...(draft.jobId ? [draft.jobId] : [])])].map((jobId) => <option key={jobId} value={jobId}>{jobId}</option>)}
              </select>
              {problemAt('job')}
            </label>
          </div>

          <LinesTable view={view} edit={edit} problem={problem} problemAt={problemAt} setProblem={setProblem} markUnsaved={markUnsaved} />

          <div className="draft-lower">
            <div className="draft-fields is-stacked">
              <label className="billing-field is-tax">
                Tax rate %
                <CommitField
                  saved={taxRateInputText(draft.taxRateBps)}
                  onDirty={markUnsaved('tax', 'Tax rate')}
                  inputMode="decimal"
                  onCommit={(value) => {
                    let bps: number | null;
                    try {
                      bps = parsePercent(value);
                    } catch (caught) {
                      if (!(caught instanceof DrawsError)) throw caught;
                      return setProblem({ control: 'tax', message: 'Enter a rate like 8.25, or 0 for no tax.', kind: 'local' });
                    }
                    if (bps === draft.taxRateBps) return setProblem((current) => (current?.control === 'tax' ? null : current));
                    void edit('tax', 'update_invoice', { changes: { taxRateBps: bps } });
                  }}
                />
                {problemAt('tax')}
              </label>
              <label className="billing-field">
                Memo
                <CommitField
                  multiline
                  saved={draft.memo}
                  onDirty={markUnsaved('memo', 'Memo')}
                  maxLength={limits.memo}
                  rows={3}
                  onCommit={(value) => void edit('memo', 'update_invoice', { changes: { memo: value } })}
                />
                {problemAt('memo')}
              </label>
            </div>
            <dl className="invoice-totals is-draft">
              {totalsRows(totals).map((row) => (
                <div key={row.key} className={`${row.key === 'total' ? 'is-total' : ''}${row.missing ? ' is-missing' : ''}`.trim() || undefined} data-total-row={row.key}>
                  {row.key === 'tax' && row.missing ? <dt>Tax rate needed</dt> : <>
                    <dt>{row.label}</dt>
                    <dd className="billing-num">{row.value}</dd>
                  </>}
                </div>
              ))}
            </dl>
          </div>
        </div>
      )}

      {addingCustomer && <NewCustomerDialog target={addingCustomer} initial={customerReopen.current} launcher={customerLauncher}
        onCreated={customerCreated} onClose={(reopen) => {
          customerReopen.current = reopen;
          setAddingCustomer(null);
        }} />}
    </>
  );
}

/** The lines table's rows and columns for the keyboard model: each line, then the add row. */
const lineColumns = ['description', 'quantity', 'unit-price', 'amount'] as const;
type LineColumn = (typeof lineColumns)[number];
const lineLabels: Record<LineColumn, string> = {
  description: 'Description', quantity: 'Qty', 'unit-price': 'Unit price', amount: 'Amount',
};
const addRow = 'add';

/**
 * The draft's lines: a plain small table of flat inputs with the add row at its foot. Enter, Tab and the arrows save
 * and move as on every sheet (src/grid/keys.ts); Enter in the add row adds the line. Typed text is kept here, by line
 * and column, until its save lands, so a save of another field never replaces it.
 */
function LinesTable({
  view,
  edit,
  problem,
  problemAt,
  setProblem,
  markUnsaved,
}: {
  view: InvoiceView;
  edit: (control: string, name: string, input: Record<string, unknown>) => Promise<WriteOutcome<InvoiceView>>;
  problem: Problem | null;
  problemAt: (control: string) => ReactNode;
  setProblem: (problem: Problem | null | ((current: Problem | null) => Problem | null)) => void;
  markUnsaved: (key: string, label: string) => (dirty: boolean) => void;
}) {
  const { invoice } = view;
  const lines = invoice.draft.lines;
  /** Text typed and not saved yet, by `<row>:<column>`; the add row's text lives here too. */
  const [typed, setTyped] = useState<Record<string, string>>({});
  const typedRef = useRef(typed);
  typedRef.current = typed;
  const tableRef = useRef<HTMLTableElement>(null);
  const newLineId = useMemo(() => newRequestId('line'), [invoice.draft.lines.length]);
  const savingRows = useRef(new Map<string, number>());

  function savedText(line: InvoiceLine | undefined, column: LineColumn): string {
    if (!line) return '';
    switch (column) {
      case 'description': return line.description;
      case 'quantity': return formatQuantity(line.quantityThousandths ?? null);
      case 'unit-price': return line.unitPriceCents === undefined ? '' : amountInputText(line.unitPriceCents);
      case 'amount': return amountInputText(line.amountCents);
    }
  }
  const typedAt = (row: string, column: LineColumn) => typed[`${row}:${column}`];
  const setText = (row: string, column: LineColumn, text: string) => {
    setTyped((current) => ({ ...current, [`${row}:${column}`]: text }));
    const control = row === addRow ? 'add-line' : `line:${row}`;
    setProblem((current) => current?.control === control &&
      (current.kind === 'local' || current.kind === 'partial' || current.kind === 'refused') ? null : current);
  };
  /** Drop typed text once it is saved, unless something newer was typed meanwhile. */
  const dropText = (row: string, column: LineColumn, only?: string) =>
    setTyped((current) => {
      const key = `${row}:${column}`;
      if (!(key in current) || (only !== undefined && current[key] !== only)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  const clearLineProblem = (lineId: string) => setProblem((current) => (current?.control === `line:${lineId}` ? null : current));

  // What blocks issue: a line's typed text that differs from its saved value, and anything typed in the add row.
  const lineDirty = (line: InvoiceLine, column: LineColumn) => {
    const text = typedAt(line.lineId, column);
    return text !== undefined && text !== savedText(line, column);
  };
  const dirtyKeys: [string, string][] = [];
  for (const line of lines) {
    if (lineDirty(line, 'description')) dirtyKeys.push([`desc:${line.lineId}`, 'a line description']);
    if (lineDirty(line, 'quantity') || lineDirty(line, 'unit-price')) dirtyKeys.push([`pricing:${line.lineId}`, 'a line quantity or unit price']);
    if (lineDirty(line, 'amount')) dirtyKeys.push([`amount:${line.lineId}`, 'a line amount']);
  }
  if (lineColumns.some((column) => typedAt(addRow, column)?.trim())) dirtyKeys.push(['add-line', 'the new line']);
  const dirtySignature = JSON.stringify(dirtyKeys);
  const reported = useRef(new Map<string, string>());
  useEffect(() => {
    const now = new Map(dirtyKeys);
    for (const [key, label] of reported.current) if (!now.has(key)) markUnsaved(key, label)(false);
    for (const [key, label] of now) if (!reported.current.has(key)) markUnsaved(key, label)(true);
    reported.current = now;
  }, [dirtySignature]);
  useEffect(() => () => {
    for (const [key, label] of reported.current) markUnsaved(key, label)(false);
  }, []);

  function rowPricing(row: string, line: InvoiceLine | undefined, values: Record<string, string>) {
    const quantity = values[`${row}:quantity`] ?? savedText(line, 'quantity');
    const unitPrice = values[`${row}:unit-price`] ?? savedText(line, 'unit-price');
    const amount = values[`${row}:amount`];
    return readLinePricing(quantity, unitPrice, amount ?? '', amount === undefined ? line?.amountCents : undefined);
  }

  function revertLine(lineId: string) {
    for (const column of lineColumns) dropText(lineId, column);
    clearLineProblem(lineId);
  }

  function saveLine(line?: InvoiceLine): boolean | Promise<boolean> {
    const row = line?.lineId ?? addRow;
    const control = line ? `line:${row}` : 'add-line';
    const pending = savingRows.current.get(row) ?? 0;
    if (!line && pending) return false;
    const values = typedRef.current;
    const changed = lineColumns.filter((column) => values[`${row}:${column}`] !== undefined);
    if (line && !changed.length) return true;
    const clearSaved = () => {
      for (const column of changed) dropText(row, column, values[`${row}:${column}`]);
      return true;
    };
    const description = (values[`${row}:description`] ?? savedText(line, 'description')).trim();
    if (!description) {
      setProblem({ control, message: 'Enter a description.', kind: 'local' });
      return false;
    }
    const result = rowPricing(row, line, values);
    if ('message' in result) {
      setProblem({ control, message: result.message, kind: line && result.partial ? 'partial' : 'local' });
      // Tabbing from the first field of an incomplete pair must reach the other field.
      return !!line && !!result.partial;
    }
    const { pricing, amountCents } = result;
    const quantity = 'quantityThousandths' in pricing ? pricing.quantityThousandths : undefined;
    const unitPrice = 'unitPriceCents' in pricing ? pricing.unitPriceCents : undefined;
    if (line && !pending && description === line.description && amountCents === line.amountCents &&
      quantity === line.quantityThousandths && unitPrice === line.unitPriceCents) {
      clearLineProblem(row);
      return clearSaved();
    }
    savingRows.current.set(row, pending + 1);
    return edit(control, 'put_invoice_line', { line: { lineId: line?.lineId ?? newLineId.replace(/^line-/, 'ln-'), description, ...pricing } })
      .then((outcome) => outcome.ok && clearSaved())
      .finally(() => {
        const waiting = savingRows.current.get(row)! - 1;
        if (waiting) savingRows.current.set(row, waiting);
        else savingRows.current.delete(row);
      });
  }

  const addLine = async () => saveLine();
  // Move only among editable cells. The calculated amount is not an input.
  const rowKeys = [...lines.map((line) => line.lineId), addRow];
  const rowKeysRef = useRef(rowKeys);
  rowKeysRef.current = rowKeys;
  const addLineRef = useRef(addLine);
  addLineRef.current = addLine;
  const keys = useMemo<SheetKeys>(() => {
    const box = (row: string, column: string) => tableRef.current?.querySelector<HTMLInputElement>(`[data-line-cell="${CSS.escape(`${row}:${column}`)}"] [data-cell-input]`) ?? null;
    const focusBox = (row: string, column: string) => {
      const input = box(row, column);
      if (!input) return false;
      input.focus();
      input.select();
      return true;
    };
    return {
      move(row, column, move) {
        // Enter in the add row adds the line, then the add row is ready for the next one.
        if (row === addRow && move === 'down') {
          void addLineRef.current().then((added) => added && window.setTimeout(() => focusBox(addRow, 'description')));
          return true;
        }
        const target = moveTarget(rowKeysRef.current, lineColumns, (one, two) => box(one, two) !== null, { row, column }, move);
        return target ? focusBox(target.row, target.column) : false;
      },
      idleEscape() {},
      redrawing() {
        return false;
      },
    };
  }, []);

  const cell = (row: string, column: LineColumn, line: InvoiceLine | undefined, refused: boolean) => {
    const label = column === 'quantity' ? 'Quantity' : lineLabels[column];
    const saved = savedText(line, column);
    const text = typedAt(row, column) ?? saved;
    const input = (
      <CellInput
        row={row}
        column={column}
        label={line ? label : `New line ${label.toLowerCase()}`}
        inputMode={column === 'description' ? 'text' : 'decimal'}
        text={text}
        saved={saved}
        state={text === saved ? 'saved' : refused ? 'refused' : 'pending'}
        onText={(value) => setText(row, column, value)}
        onCommit={() => line ? saveLine(line) : undefined}
        onRevert={() => (row === addRow ? (dropText(addRow, column), setProblem((current) => (current?.control === 'add-line' ? null : current))) : revertLine(row))}
      />
    );
    if (column === 'amount' && typedAt(row, 'amount') === undefined &&
      ((typedAt(row, 'quantity') ?? savedText(line, 'quantity')).trim() ||
        (typedAt(row, 'unit-price') ?? savedText(line, 'unit-price')).trim())) {
      const result = rowPricing(row, line, typed);
      const amount = 'amountCents' in result ? formatMoney(result.amountCents) : '—';
      return <output className="draft-line-extension" aria-label="Calculated amount" title={amount}>{amount}</output>;
    }
    if (column !== 'amount' && column !== 'unit-price') return input;
    return (
      <div className="draft-amount">
        {input}
        {text !== '' && <span className="draft-amount-text" aria-hidden="true">{`$${text}`}</span>}
      </div>
    );
  };

  function lineCell(row: string, column: LineColumn, line: InvoiceLine | undefined, refused: boolean, message?: ReactNode) {
    return (
      <td key={column} className={`col-${column}${column === 'description' ? '' : ' billing-num cell-money'}`} data-line-cell={`${row}:${column}`}>
        <span className="draft-line-label" aria-hidden="true">{lineLabels[column]}</span>
        {cell(row, column, line, refused)}
        {message}
      </td>
    );
  }

  return (
    <SheetKeysContext.Provider value={keys}>
      <div className="billing-table-wrap sheet-grid draft-lines-wrap">
        <table className="billing-table draft-lines" ref={tableRef}>
          <caption>Lines</caption>
          <thead>
            <tr>
              {lineColumns.map((column) => (
                <th key={column} scope="col" className={`col-${column}${column === 'description' ? '' : ' billing-num'}`}>{lineLabels[column]}</th>
              ))}
              <th scope="col" className="col-remove"><span className="billing-sr">Remove</span></th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => {
              const control = `line:${line.lineId}`;
              const mine = problem?.control === control ? problem : null;
              const refused = mine !== null && (mine.kind === 'local' || mine.kind === 'refused');
              return (
                <tr key={line.lineId} className={mine ? 'has-cell-message' : undefined}>
                  {lineCell(line.lineId, 'description', line, refused,
                    refused ? <CellMessage onRevert={() => revertLine(line.lineId)}>{mine.message}</CellMessage> : problemAt(control))}
                  {lineColumns.slice(1).map((column) => lineCell(line.lineId, column, line, refused))}
                  <td className="col-remove">
                    <button type="button" className="button" aria-label={`Remove ${line.description}`} onClick={() => void edit(control, 'remove_invoice_line', { lineId: line.lineId })}>Remove</button>
                  </td>
                </tr>
              );
            })}
            <tr className="add-line-row">
              {lineCell(addRow, 'description', undefined, problem?.control === 'add-line', problemAt('add-line'))}
              {lineColumns.slice(1).map((column) => lineCell(addRow, column, undefined, problem?.control === 'add-line'))}
              <td className="col-remove">
                <button type="button" className="button" onClick={() => void addLine()}>Add line</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </SheetKeysContext.Provider>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Issued and void

function InvoicePaperPane({
  invoiceId,
  revision,
  digest,
  expectedSha256,
  expectedStatus = null,
  expectedLayout,
}: {
  invoiceId: string;
  revision: number;
  digest?: string;
  expectedSha256?: string;
  expectedStatus?: 'issued' | 'void' | null;
  expectedLayout?: 'invoice' | 'draw-invoice';
}) {
  return (
    <KeptInvoicePaper
      invoiceId={invoiceId}
      cacheKey={`${revision}:${expectedStatus ?? 'draft'}:${expectedSha256 ?? ''}`}
      expectedSha256={expectedSha256}
      expectedStatus={expectedStatus}
      expectedLayout={expectedLayout}
      className="draws-paper invoice-paper-pane"
      loadingClassName="page-state"
      errorClassName="sheet-alert billing-read-failed"
      toolsStart={digest ? <span className="billing-muted">Fingerprint {fingerprintText(digest)}</span> : undefined}
    />
  );
}

function IssuedInvoice({ view, send, onView }: { view: InvoiceView; send: BillingWriter; onView: (view: InvoiceView) => void }) {
  const { invoice } = view;
  const reprint = useBillingRead(() => readBilling<Reprint>('reprint_invoice', { invoiceId: invoice.invoiceId }), [invoice.invoiceId, invoice.revision]);
  const [voiding, setVoiding] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ control: 'void' | 'correct' | 'reopen'; message: string; stale: boolean } | null>(null);
  const number = invoice.number ?? view.numberText;
  const voided = invoice.status === 'void';
  const source = invoice.kind === 'draw' ? invoice.source ?? null : null;
  useDocumentTitle(number, 2);

  /** Reopen this void invoice's Draw (draws.reopen_draw on the current book revision), then go to it on the Draws screen. */
  async function reopenDraw() {
    if (!source) return;
    setBusy(true);
    setProblem(null);
    const read = await callDrawsOperation('draws.get_book', { jobId: source.jobId });
    if (!read.ok) {
      setBusy(false);
      return setProblem({ control: 'reopen', message: read.error.message, stale: false });
    }
    const result = read.result as { revision: number; data: { book: { draws: { drawId: string; status: string }[] } } };
    const current = result.data.book.draws.find((item) => item.drawId === source.drawId);
    // Already reopened (from the Draws screen or by an agent): just open it.
    if (current && current.status === 'draft') {
      setBusy(false);
      window.location.hash = drawHref(source.jobId, source.drawId);
      return;
    }
    const answer = await callDrawsOperation('draws.reopen_draw', { jobId: source.jobId, baseRevision: result.revision, requestId: newDrawsRequestId('reopen'), drawId: source.drawId });
    setBusy(false);
    if (!answer.ok) return setProblem({ control: 'reopen', message: answer.error.message, stale: false });
    window.location.hash = drawHref(source.jobId, source.drawId);
  }

  async function voidInvoice() {
    if (!reason.trim()) return;
    setBusy(true);
    setProblem(null);
    const outcome = await send<InvoiceView>('void_invoice', { invoiceId: invoice.invoiceId, baseRevision: invoice.revision, reason: reason.trim() });
    setBusy(false);
    if (outcome.ok) {
      setVoiding(false);
      setReason('');
      onView(outcome.data);
      return;
    }
    setProblem({ control: 'void', message: outcome.message, stale: outcome.kind === 'stale' });
  }

  async function createCorrected() {
    setBusy(true);
    setProblem(null);
    const outcome = await send<InvoiceView>('create_invoice', { replacesInvoiceId: invoice.invoiceId });
    setBusy(false);
    if (outcome.ok) {
      window.location.hash = invoiceHref(outcome.data.invoice.invoiceId);
      return;
    }
    // A corrected draft already exists: open it.
    const existing = outcome.code === 'invoice_already_replaced' ? outcome.details.replacedByInvoiceId : undefined;
    if (typeof existing === 'string') {
      window.location.hash = invoiceHref(existing);
      return;
    }
    setProblem({ control: 'correct', message: outcome.message, stale: outcome.kind === 'stale' });
  }

  async function reloadInvoice() {
    const fresh = await readBilling<InvoiceView>('get_invoice', { invoiceId: invoice.invoiceId });
    if (fresh.ok) {
      setProblem(null);
      setVoiding(false);
      onView(fresh.value);
    }
  }

  const problemAt = (control: 'void' | 'correct' | 'reopen') =>
    problem?.control === control ? (
      <span className="field-error billing-error" role="alert">
        {problem.stale ? 'This invoice was changed elsewhere. Nothing was saved.' : problem.message}
        {problem.stale ? <button type="button" className="link-button" onClick={() => void reloadInvoice()}>Reload</button> : null}
      </span>
    ) : null;

  return (
    <>
      <BillingHeader
        title={number}
        current="invoices"
        meta={
          <>
            <StatusChip status={invoice.status} />
            {voided && invoice.void ? <span data-void-detail="">Voided {displayDate(invoice.void.voidedAt)} · {invoice.void.reason}</span> : null}
            {voided && view.replacedByNumber && invoice.replacedByInvoiceId ? <span>Replaced by <a className="link-text" href={invoiceHref(invoice.replacedByInvoiceId)}>{view.replacedByNumber}</a></span> : null}
            {view.replacesNumber && invoice.replacesInvoiceId ? <span>Replaces <a className="link-text" href={invoiceHref(invoice.replacesInvoiceId)}>{view.replacesNumber}</a></span> : null}
            {source ? <span data-draw-link=""><a className="link-text" href={drawHref(source.jobId, source.drawId)}>Draw {source.drawNumber} · {source.jobId}</a></span> : null}
          </>
        }
        actions={
          <>
            {view.paperView ? null : <button type="button" className="button" onClick={() => window.print()} disabled={reprint.state.status !== 'ready'}>Print</button>}
            {source && invoice.packetPaper ? <KeptPacketDownload selection={{ jobId: source.jobId, drawId: source.drawId, invoiceId: invoice.invoiceId }} /> : null}
            {!voided && !voiding ? <button type="button" className="button" onClick={() => setVoiding(true)}>Void invoice…</button> : null}
            {voided && source && !invoice.replacedByInvoiceId ? (
              <button type="button" className="button button-main" onClick={() => void reopenDraw()} disabled={busy}>Reopen Draw {source.drawNumber}</button>
            ) : null}
            {voided && invoice.kind === 'standalone' && !invoice.replacedByInvoiceId ? (
              <button type="button" className="button button-main" onClick={() => void createCorrected()} disabled={busy}>Create corrected invoice</button>
            ) : null}
          </>
        }
      />
      {voided && invoice.void ? (
        <p className="invoice-void-summary no-print" data-void-summary="">
          Voided {displayDate(invoice.void.voidedAt)} · {invoice.void.reason}
        </p>
      ) : null}
      {problemAt('correct')}
      {problemAt('reopen')}
      {voiding ? (
        <div className="confirm-panel no-print" role="group" aria-label="Confirm void">
          <p>Void {number}? Its number is never reused and this cannot be undone.</p>
          <label className="billing-field is-wide">
            Reason
            <input value={reason} maxLength={limits.voidReason} autoFocus onChange={(event) => setReason(event.target.value)} />
          </label>
          <button type="button" className="button button-danger" disabled={busy || !reason.trim()} onClick={() => void voidInvoice()}>Void invoice</button>
          <button type="button" className="button button-plain" onClick={() => setVoiding(false)} disabled={busy}>Cancel</button>
          {problemAt('void')}
        </div>
      ) : null}
      <div className="invoice-sheet">
        <ReadGate state={reprint.state} onRetry={reprint.reload} what="the invoice face" loading="Loading invoice face…">
          {(value) => view.paperView
            ? (
              <InvoicePaperPane
                invoiceId={invoice.invoiceId}
                revision={invoice.revision}
                digest={value.digest}
                expectedSha256={view.paperSha256}
                expectedStatus={voided ? 'void' : 'issued'}
                expectedLayout={invoice.kind === 'draw' ? 'draw-invoice' : 'invoice'}
              />
            )
            : <InvoiceFace face={printableFromFrozen(value.face)} voided={value.status === 'void'} digest={value.digest} packetKept={value.packetKept} />}
        </ReadGate>
      </div>
    </>
  );
}
