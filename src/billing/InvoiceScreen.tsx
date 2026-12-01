/**
 * One invoice. A draft opens in the editor (Edit and Preview tabs, Issue then Confirm, Delete draft then confirm).
 * An issued or void invoice shows its frozen face, read through `billing.reprint_invoice`, with Print, Void, and for
 * a void standalone invoice, Create corrected invoice.
 *
 * Draft edits save as each field is left. They run one at a time, each on the revision the last one returned.
 */
import { useEffect, useMemo, useRef, useState, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { DrawsError, parseMoney, parsePercent } from '../draws/model.ts';
import { BillingHeader, invoiceHref } from './BillingChrome.tsx';
import { CustomerForm } from './CustomersScreen.tsx';
import { amountInputText, dayOf, formatMoney, statusText, taxRateInputText, totalsRows } from './display.ts';
import { newRequestId, readBilling, type BillingWriter, type InvoiceView, type Reprint, type SettingsView, type WriteOutcome } from './http-transport.ts';
import { draftPreviewFace, InvoiceFace, printableFromFrozen } from './InvoiceFace.tsx';
import { billingMessage, limits, type Customer, type InvoiceLine } from './model.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { callDrawsOperation } from '../draws/http-transport.ts';
import { newRequestId as newDrawsRequestId } from '../draws/client.ts';
import { useDocumentTitle } from '../ui/document-title.ts';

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
  return `${named}: leave a field to save it, and add or clear the new line. Nothing unsaved is ever issued.`;
}

export const paymentsNote = 'Payments are checked in the accounting system.';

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
      <ReadGate state={state} onRetry={reload} loading="Loading invoice…">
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

function StatusChip({ status }: { status: InvoiceView['invoice']['status'] }) {
  return <span className={`billing-status is-${status}`}>{statusText(status)}</span>;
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

type Problem = { control: string; message: string; kind: 'stale' | 'refused' | 'unconfirmed' | 'local' };

const newCustomerOption = '__new__';

function DraftEditor({ view, send, jobIds, onView, onReload }: { view: InvoiceView; send: BillingWriter; jobIds: readonly string[]; onView: (view: InvoiceView) => void; onReload: () => void }) {
  const customers = useBillingRead(() => readBilling<{ customers: Customer[] }>('list_customers'), []);
  const settings = useBillingRead(() => readBilling<SettingsView>('get_settings'), []);
  const [tab, setTab] = useState<'edit' | 'preview'>('edit');
  const [problem, setProblem] = useState<Problem | null>(null);
  const [addingCustomer, setAddingCustomer] = useState(false);
  const [confirm, setConfirm] = useState<'issue' | 'delete' | null>(null);
  const [busy, setBusy] = useState(false);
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
    const next = queue.current.then(async () => {
      const outcome = await send<InvoiceView>(name, { invoiceId: invoice.invoiceId, baseRevision: viewRef.current.invoice.revision, ...input });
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
      <span className="billing-error" role="alert">
        {problem.message}
        {problem.kind === 'unconfirmed' ? <button type="button" className="billing-link" onClick={onReload}>Reload</button> : null}
      </span>
    ) : null;

  const customerList = customers.state.status === 'ready' ? customers.state.value.customers : [];
  const customer = customerList.find((item) => item.customerId === draft.customerId) ?? null;

  async function addCustomer(fields: Pick<Customer, 'name' | 'billingAddress' | 'phone' | 'email'>) {
    const outcome = await send<{ customer: Customer }>('create_customer', { ...fields });
    if (!outcome.ok) return outcome;
    const created = outcome.data.customer;
    customers.set({ customers: [...customerList, created].sort((a, b) => a.name.localeCompare(b.name)) });
    setAddingCustomer(false);
    await edit('customer', 'update_invoice', { changes: { customerId: created.customerId } });
    return outcome;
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
  const canIssue = blockers.length === 0 && unsavedText === null && !failedEdit;
  if (confirm === 'issue' && !canIssue && !busy) setConfirm(null);

  return (
    <>
      <BillingHeader
        title="Draft invoice"
        current="invoices"
        meta={
          <>
            <StatusChip status="draft" />
            {view.replacesNumber ? <span>Replaces {view.replacesNumber}</span> : null}
          </>
        }
        actions={
          <div className="billing-tabs" role="tablist" aria-label="Draft">
            <button type="button" role="tab" className="billing-tab" aria-selected={tab === 'edit'} onClick={() => setTab('edit')}>Edit</button>
            <button type="button" role="tab" className="billing-tab" aria-selected={tab === 'preview'} onClick={() => setTab('preview')}>Preview</button>
          </div>
        }
      />
      {problem?.kind === 'stale' ? (
        <div className="billing-banner" role="alert">
          <span>This invoice was changed elsewhere. Nothing was saved.</span>
          <button type="button" className="billing-button" onClick={onReload}>Reload</button>
        </div>
      ) : null}

      {/* Both tabs stay mounted, so switching to Preview never drops text typed in the editor but not yet saved. */}
      {tab === 'preview' ? (
        <div className="invoice-sheet">
          <ReadGate state={settings.state} onRetry={settings.reload} loading="Loading preview…">
            {(value) => <InvoiceFace face={draftPreviewFace(view, value.business, customer)} />}
          </ReadGate>
        </div>
      ) : null}
      {(
        <div className="draft-editor" style={tab === 'edit' ? undefined : { display: 'none' }} data-tab-hidden={tab === 'edit' ? undefined : ''}>
          <div className="draft-fields">
            <div className="billing-field">
              <label htmlFor="draft-customer">Customer</label>
              <ReadGate state={customers.state} onRetry={customers.reload} loading="Loading customers…">
                {() => (
                  <select
                    id="draft-customer"
                    value={addingCustomer ? newCustomerOption : draft.customerId ?? ''}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (value === newCustomerOption) return setAddingCustomer(true);
                      setAddingCustomer(false);
                      void edit('customer', 'update_invoice', { changes: { customerId: value || null } });
                    }}
                  >
                    <option value="">Choose customer</option>
                    {customerList.map((item) => <option key={item.customerId} value={item.customerId}>{item.name}</option>)}
                    <option value={newCustomerOption}>New customer…</option>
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
          {addingCustomer ? (
            <div className="billing-panel">
              <CustomerForm saveLabel="Add customer" onSave={addCustomer} onCancel={() => setAddingCustomer(false)} />
            </div>
          ) : null}

          <LinesTable view={view} edit={edit} problemAt={problemAt} setProblem={setProblem} markUnsaved={markUnsaved} />

          <div className="draft-lower">
            <div className="draft-fields is-stacked">
              <label className="billing-field is-tax">
                Tax rate %
                <CommitField
                  saved={taxRateInputText(draft.taxRateBps)}
                  onDirty={markUnsaved('tax', 'Tax rate')}
                  inputMode="decimal"
                  placeholder="8.25"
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
                  <dt>{row.label}</dt>
                  <dd className="billing-num">{row.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      )}

      <div className="draft-actions no-print">
        {confirm === 'issue' ? (
          <div className="billing-confirm" role="group" aria-label="Confirm issue">
            <p>Issue as {nextNumberText ?? 'the next number'} for {totals.totalCents === null ? '—' : formatMoney(totals.totalCents)}? It cannot be edited after.</p>
            <button type="button" className="billing-button is-primary" onClick={() => void issue()} disabled={busy || !canIssue}>Confirm</button>
            <button type="button" className="billing-button is-quiet" onClick={() => setConfirm(null)} disabled={busy}>Cancel</button>
          </div>
        ) : confirm === 'delete' ? (
          <div className="billing-confirm" role="group" aria-label="Confirm delete">
            <p>Delete this draft?</p>
            <button type="button" className="billing-button is-danger" onClick={() => void remove()} disabled={busy}>Delete draft</button>
            <button type="button" className="billing-button is-quiet" onClick={() => setConfirm(null)} disabled={busy}>Cancel</button>
          </div>
        ) : (
          <>
            <button type="button" className="billing-button is-primary" disabled={!canIssue} onClick={() => setConfirm('issue')}>Issue invoice…</button>
            {unsavedText ? (
              <span className="billing-muted" data-issue-blocker="" data-unsaved="">{unsavedText}</span>
            ) : blockers.length > 0 ? (
              <span className="billing-muted" data-issue-blocker="">{billingMessage(blockers[0]!)}</span>
            ) : null}
            <button type="button" className="billing-button is-quiet draft-delete" onClick={() => setConfirm('delete')}>Delete draft…</button>
          </>
        )}
        {problemAt('issue')}
        {problemAt('delete')}
      </div>
    </>
  );
}

function LinesTable({
  view,
  edit,
  problemAt,
  setProblem,
  markUnsaved,
}: {
  view: InvoiceView;
  edit: (control: string, name: string, input: Record<string, unknown>) => Promise<WriteOutcome<InvoiceView>>;
  problemAt: (control: string) => ReactNode;
  setProblem: (problem: Problem | null) => void;
  markUnsaved: (key: string, label: string) => (dirty: boolean) => void;
}) {
  const { invoice } = view;
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const addRowTyped = description.trim() !== '' || amount.trim() !== '';
  const reportAddRow = markUnsaved('add-line', 'the new line (Add line, or clear it)');
  useEffect(() => reportAddRow(addRowTyped), [addRowTyped]);
  const newLineId = useMemo(() => newRequestId('line'), [invoice.draft.lines.length]);

  function amountCents(text: string, control: string): number | null | undefined {
    try {
      const cents = parseMoney(text);
      if (cents === null || cents < 1) {
        setProblem({ control, message: 'Enter an amount like 1250.00.', kind: 'local' });
        return undefined;
      }
      return cents;
    } catch {
      setProblem({ control, message: 'Enter an amount like 1250.00.', kind: 'local' });
      return undefined;
    }
  }

  function saveLine(line: InvoiceLine, field: 'description' | 'amount', text: string) {
    const control = `line:${line.lineId}`;
    if (field === 'description') {
      const value = text.trim();
      if (value === line.description) return;
      if (!value) return setProblem({ control, message: 'Enter a description.', kind: 'local' });
      void edit(control, 'put_invoice_line', { line: { ...line, description: value } });
      return;
    }
    const cents = amountCents(text, control);
    if (cents === undefined || cents === line.amountCents) return;
    void edit(control, 'put_invoice_line', { line: { ...line, amountCents: cents } });
  }

  async function addLine() {
    const value = description.trim();
    if (!value) return setProblem({ control: 'add-line', message: 'Enter a description.', kind: 'local' });
    const cents = amountCents(amount, 'add-line');
    if (cents == null) return;
    const outcome = await edit('add-line', 'put_invoice_line', { line: { lineId: newLineId.replace(/^line-/, 'ln-'), description: value, amountCents: cents } });
    if (outcome.ok) {
      setDescription('');
      setAmount('');
    }
  }

  return (
    <div className="billing-table-wrap">
      <table className="billing-table draft-lines">
        <caption>Lines</caption>
        <thead>
          <tr>
            <th scope="col" className="col-description">Description</th>
            <th scope="col" className="col-amount billing-num">Amount</th>
            <th scope="col" className="col-remove"><span className="billing-sr">Remove</span></th>
          </tr>
        </thead>
        <tbody>
          {invoice.draft.lines.map((line) => (
            <tr key={line.lineId}>
              <td className="col-description">
                <CommitField aria-label="Description" saved={line.description} maxLength={limits.lineDescription} onDirty={markUnsaved(`desc:${line.lineId}`, 'a line description')} onCommit={(value) => saveLine(line, 'description', value)} />
                {problemAt(`line:${line.lineId}`)}
              </td>
              <td className="col-amount billing-num">
                <CommitField aria-label="Amount" saved={amountInputText(line.amountCents)} inputMode="decimal" onDirty={markUnsaved(`amount:${line.lineId}`, 'a line amount')} onCommit={(value) => saveLine(line, 'amount', value)} />
              </td>
              <td className="col-remove">
                <button type="button" className="billing-button is-quiet" aria-label={`Remove ${line.description}`} onClick={() => void edit(`line:${line.lineId}`, 'remove_invoice_line', { lineId: line.lineId })}>Remove</button>
              </td>
            </tr>
          ))}
          <tr className="add-line-row">
            <td className="col-description">
              <input
                aria-label="New line description"
                placeholder="Description"
                value={description}
                maxLength={limits.lineDescription}
                onChange={(event) => setDescription(event.target.value)}
                onKeyDown={(event) => event.key === 'Enter' && void addLine()}
              />
              {problemAt('add-line')}
            </td>
            <td className="col-amount billing-num">
              <input
                aria-label="New line amount"
                placeholder="0.00"
                inputMode="decimal"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                onKeyDown={(event) => event.key === 'Enter' && void addLine()}
              />
            </td>
            <td className="col-remove">
              <button type="button" className="billing-button" onClick={() => void addLine()}>Add line</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Issued and void

function IssuedInvoice({ view, send, onView }: { view: InvoiceView; send: BillingWriter; onView: (view: InvoiceView) => void }) {
  const { invoice } = view;
  const reprint = useBillingRead(() => readBilling<Reprint>('reprint_invoice', { invoiceId: invoice.invoiceId }), [invoice.invoiceId, invoice.revision]);
  const [voiding, setVoiding] = useState<'reason' | 'confirm' | null>(null);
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
    setBusy(true);
    setProblem(null);
    const outcome = await send<InvoiceView>('void_invoice', { invoiceId: invoice.invoiceId, baseRevision: invoice.revision, reason: reason.trim() });
    setBusy(false);
    if (outcome.ok) {
      setVoiding(null);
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
      setVoiding(null);
      onView(fresh.value);
    }
  }

  const problemAt = (control: 'void' | 'correct' | 'reopen') =>
    problem?.control === control ? (
      <span className="billing-error" role="alert">
        {problem.stale ? 'This invoice was changed elsewhere. Nothing was saved.' : problem.message}
        {problem.stale ? <button type="button" className="billing-link" onClick={() => void reloadInvoice()}>Reload</button> : null}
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
            {voided && invoice.void ? <span data-void-detail="">Voided {dayOf(invoice.void.voidedAt)} · {invoice.void.reason}</span> : null}
            {voided && view.replacedByNumber && invoice.replacedByInvoiceId ? <span>Replaced by <a href={invoiceHref(invoice.replacedByInvoiceId)}>{view.replacedByNumber}</a></span> : null}
            {source ? <span data-draw-link=""><a href={drawHref(source.jobId, source.drawId)}>Draw {source.drawNumber} · {source.jobId}</a></span> : null}
            {!voided ? <span className="billing-quiet" data-payments-note="">{paymentsNote}</span> : null}
          </>
        }
        actions={
          <>
            <button type="button" className="billing-button" onClick={() => window.print()} disabled={reprint.state.status !== 'ready'}>Print</button>
            {!voided && voiding === null ? <button type="button" className="billing-button is-danger" onClick={() => setVoiding('reason')}>Void invoice…</button> : null}
            {voided && source && !invoice.replacedByInvoiceId ? (
              <button type="button" className="billing-button is-primary" onClick={() => void reopenDraw()} disabled={busy}>Reopen Draw {source.drawNumber}</button>
            ) : null}
            {voided && invoice.kind === 'standalone' && !invoice.replacedByInvoiceId ? (
              <button type="button" className="billing-button is-primary" onClick={() => void createCorrected()} disabled={busy}>Create corrected invoice</button>
            ) : null}
          </>
        }
      />
      {problemAt('correct')}
      {problemAt('reopen')}
      {voiding === 'reason' ? (
        <form
          className="billing-confirm is-void no-print"
          onSubmit={(event) => {
            event.preventDefault();
            if (reason.trim()) setVoiding('confirm');
          }}
        >
          <label className="billing-field is-wide">
            Reason
            <input value={reason} maxLength={limits.voidReason} autoFocus onChange={(event) => setReason(event.target.value)} />
          </label>
          <button type="submit" className="billing-button is-danger" disabled={!reason.trim()}>Continue</button>
          <button type="button" className="billing-button is-quiet" onClick={() => setVoiding(null)}>Cancel</button>
        </form>
      ) : voiding === 'confirm' ? (
        <div className="billing-confirm is-void no-print" role="group" aria-label="Confirm void">
          <p>Void {number}? Its number is never reused and this cannot be undone.</p>
          <button type="button" className="billing-button is-danger" onClick={() => void voidInvoice()} disabled={busy}>Void invoice</button>
          <button type="button" className="billing-button is-quiet" onClick={() => setVoiding('reason')} disabled={busy}>Back</button>
          {problemAt('void')}
        </div>
      ) : null}
      <div className="invoice-sheet">
        <ReadGate state={reprint.state} onRetry={reprint.reload} loading="Loading invoice face…">
          {(value) => <InvoiceFace face={printableFromFrozen(value.face)} voided={value.status === 'void'} digest={value.digest} />}
        </ReadGate>
      </div>
    </>
  );
}
