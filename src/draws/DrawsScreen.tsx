import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  billBytesMatch,
  contingencyFormAfterAdd,
  contingencyFormPending,
  createJobWriter,
  draftKey,
  drawIssuedWithoutInvoice,
  emptyContingencyForm,
  identityAfterOutcome,
  identityForSubmit,
  issueGate,
  newRequestId,
  newerState,
  offersReload,
  ownValue,
  pendingForDraw,
  resolveDrawId,
  resolveLineId,
  textState,
  withDraft,
  withOwnValue,
  withoutDrawDrafts,
  type BillDocumentBytes,
  type CommandHandler,
  type CommandOutcome,
  type CommandRequest,
  type ContingencyForm,
  type DrawInvoiceFact,
  type JobWriter,
  type DraftTable,
  type FieldDraft,
  type PendingState,
  type ScreenState,
} from './client.ts';
import type { DrawCommand } from './commands.ts';
import { DrawHelperPanel, FieldNote, MoneyField } from './DrawHelperPanel.tsx';
import { DrawPacket } from './DrawPacket.tsx';
import type { BillToChoice, DrawsBillingReads } from './http-transport.ts';
import { InvoiceFace, printableFromFrozen } from '../billing/InvoiceFace.tsx';
import { invoiceHref } from '../billing/BillingChrome.tsx';
import type { Reprint } from '../billing/http-transport.ts';
import { useDocumentTitle } from '../ui/document-title.ts';
import { contingencyLedger, drawHelperRows, drawTotals, issueBlockers, issuedDraws, type DrawHelperRow } from './engine.ts';
import {
  errorMessage,
  formatMoney,
  formatRate,
  localBusinessDate,
  maxBillDocumentBytes,
  maxCostCodeLength,
  messageForCode,
  parseMoney,
  parsePercent,
  type Actor,
  type BillDocument,
  type Draw,
  type DrawBook,
  type VendorBill,
} from './model.ts';
import {
  buildDraftPacketPreview,
  groupLinesForPacket,
  reprintPacket,
  sha256HexBytes,
  type DrawPacketView,
} from './packet.ts';
import { DraftContext, useDraftField, type DraftStore } from './useDraft.ts';
import { billDocumentBlobType, billDocumentOpenMode, billFileAccept, duplicateOf, lookupBills, readBillDocumentView, suggestMatches, unresolvedBills } from './vendor-bills.ts';
import './draws.css';

type Props = {
  /** Standalone starting book. The screen keeps its own copy and applies commands locally. */
  initialBook?: DrawBook;
  /** Controlled book from the server. When it or `baseRevision` changes, the screen shows it (never an older one). */
  book?: DrawBook;
  /** Saved revision of the controlled book; sent with every command as its base revision. */
  baseRevision?: number | null;
  actor?: Actor;
  /**
   * Sends each command (with its request id and base revision) to the shared operations. The screen
   * shows only the book the server returns; a refusal leaves it unchanged and is shown in words.
   */
  onCommand?: CommandHandler;
  /**
   * Reads the current book and revision again (for example with `draws.get_book`). Used by "Reload"
   * after a stale revision, and after a replayed answer when the server has moved on.
   */
  onReload?: () => Promise<ScreenState | null> | ScreenState | null;
  /**
   * Reads a stored bill file's bytes (for example with `draws.read_bill_document`, see
   * `readBillDocumentRequestFor` and `billDocumentFromReadAnswer`, passing `expectedSha256` on), so a
   * bill file can be opened or downloaded when the screen runs against the server. The screen shows
   * the bytes only when they hash to the bill record's SHA-256. Active types (SVG, HTML, XML) only download.
   */
  onReadBillDocument?: (billId: string, expectedSha256: string | null) => Promise<BillDocumentBytes | null>;
  /** Invoice facts for each issued Draw, from the same `draws.get_book` read as `book`. */
  invoices?: Record<string, DrawInvoiceFact>;
  /** Billing reads for the Bill to choice and the Invoice tab. Without them (standalone) issue has no Bill to and the tab shows the packet. */
  billing?: DrawsBillingReads;
  /** The Draw to open first (a link from its invoice); otherwise the newest Draw. */
  initialDrawId?: string | null;
};

type ReadBillDocument = Props['onReadBillDocument'];

type ApplyOptions = { documentBytes?: Uint8Array; requestId?: string };
/** What `apply` reports: null when the change was saved, otherwise the message to show. */
type Apply = (command: DrawCommand, options?: ApplyOptions) => Promise<string | null>;
type Run = (command: DrawCommand, options?: ApplyOptions) => Promise<CommandOutcome>;

const blockerText: Record<string, string> = {
  tax_rate_missing: 'Choose a tax rate (0% is allowed).',
  draw_empty: 'Bill at least one line or Contingency row.',
  line_ceiling_exceeded: 'A line would bill past its approved amount.',
  contingency_overdraw: 'Contingency rows exceed the pool balance.',
  contingency_not_funded: 'Fund Contingency first (Approved Contingency, above).',
  draw_already_issued: 'Already issued.',
  percent_complete_stale: 'A percent-complete amount is out of date. Recalculate it on the highlighted line.',
  pending_edits: 'Finish, fix or revert the highlighted edits first, including the Approved Contingency amount and a Contingency row not yet added. Values that were not applied are never issued.',
};

function reasonText(code: string): string {
  return ownValue(blockerText, code) ?? messageForCode(code);
}

/** Contingency forms are kept per job and Draw, so a Draw id reused on another job starts clean. */
function formKey(jobId: string, drawId: string): string {
  return JSON.stringify([jobId, drawId]);
}

/**
 * "Draw 2 · INV-0007" for an issued Draw (its invoice number read from Billing; a Draw issued before Draw invoices
 * carries its old preview number), "Draft, reopened Draw 2" for a reopened draft, otherwise "Draft <id>".
 */
export function drawName(draw: Draw, invoices?: Record<string, DrawInvoiceFact>): string {
  if (!draw.issue) {
    const reopened = draw.priorIssues?.at(-1);
    return reopened ? `Draft, reopened Draw ${reopened.drawNumber}` : `Draft ${draw.drawId}`;
  }
  const number = ownValue(invoices, draw.drawId)?.number ?? draw.issue.invoiceNumber;
  return number ? `Draw ${draw.issue.drawNumber} · ${number}` : `Draw ${draw.issue.drawNumber}`;
}

/** An issue whose Draw was saved but whose invoice was not: the exact request to send again to finish it. */
type UnfinishedIssue = { drawId: string; drawNumber: number | null; request: CommandRequest; message: string };

function actorText(actor: Actor | undefined): string {
  if (!actor) return 'someone';
  return actor.label ?? (actor.kind === 'agent' ? 'an agent' : 'a person');
}

let localCounter = 0;
function localId(prefix: string): string {
  localCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${localCounter}`;
}

const emptyFormView: ContingencyForm = { description: '', amount: '', lineId: '', costCode: '', error: null, identity: { rowId: '', requestId: '', payloadKey: null, uncertain: false } };

/**
 * The Draws screen for one job. It is mounted per job ID, so switching jobs starts a fresh screen: no
 * open confirmation, typed value, chosen file, refusal or queued write carries over to another job.
 */
export function DrawsScreen(props: Props) {
  const startBook = props.book ?? props.initialBook;
  if (!startBook) throw new Error('DrawsScreen needs a book or an initialBook.');
  return <DrawsScreenForJob key={startBook.jobId} {...props} />;
}

function DrawsScreenForJob({ initialBook, book: controlledBook, baseRevision = null, actor = { kind: 'person' }, onCommand, onReload, onReadBillDocument, invoices: controlledInvoices, billing, initialDrawId = null }: Props) {
  const startBook = controlledBook ?? initialBook;
  if (!startBook) throw new Error('DrawsScreen needs a book or an initialBook.');
  const [state, setState] = useState<ScreenState>({ book: startBook, revision: controlledBook ? baseRevision : null, invoices: controlledInvoices });
  const [synced, setSynced] = useState({ book: controlledBook, revision: baseRevision, invoices: controlledInvoices });
  if (controlledBook && (synced.book !== controlledBook || synced.revision !== baseRevision || synced.invoices !== controlledInvoices)) {
    setSynced({ book: controlledBook, revision: baseRevision, invoices: controlledInvoices });
    // A pushed book older than the one already shown (an answer the screen has already moved past) is ignored.
    const next = newerState(state, { book: controlledBook, revision: baseRevision, invoices: controlledInvoices });
    if (next !== state) setState(next);
  }
  const book = state.book;
  const invoices = state.invoices;
  const jobId = book.jobId;
  // The chosen Draw and line, resolved against the book shown: a Draw that arrives later (for example
  // one an agent created) is selected, and a Draw or line that is gone falls back to the newest one.
  const [chosenDrawId, setDrawId] = useState<string | null>(initialDrawId ?? startBook.draws.at(-1)?.drawId ?? null);
  const [linkedDrawId, setLinkedDrawId] = useState(initialDrawId);
  if (initialDrawId !== linkedDrawId) {
    // A link to another Draw of this job (from its invoice) while the screen is open.
    setLinkedDrawId(initialDrawId);
    if (initialDrawId) setDrawId(initialDrawId);
  }
  const drawId = resolveDrawId(book, chosenDrawId);
  const [chosenLineId, setSelectedLineId] = useState<string | null>(startBook.lines[0]?.lineId ?? null);
  const selectedLineId = resolveLineId(book, chosenLineId);
  const [error, setError] = useState<string | null>(null);
  // `stale`: a stale revision. `refresh`: the screen's own check refused a change, and its copy may be out of date.
  const [reloadOffer, setReloadOffer] = useState<'stale' | 'refresh' | null>(null);
  const [view, setView] = useState<'sheet' | 'packet'>('sheet');
  const [inFlight, setInFlight] = useState(0);
  const busy = inFlight > 0;
  // Typed field text for this job. The screen is mounted per job, so it never carries over to another job.
  const [drafts, setDrafts] = useState<DraftTable>({});
  const [contingencyForms, setContingencyForms] = useState<Record<string, ContingencyForm>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [unfinished, setUnfinished] = useState<UnfinishedIssue | null>(null);
  const [confirmReopen, setConfirmReopen] = useState(false);
  /** Bill file bytes kept by SHA-256 when the screen runs standalone (the synthetic bill store). */
  const documents = useRef(new Map<string, { bytes: Uint8Array; document: BillDocument }>());
  const stateRef = useRef(state);
  stateRef.current = state;
  const formsRef = useRef(contingencyForms);
  formsRef.current = contingencyForms;
  // Read when a write starts, so a write always uses the newest handler and actor for this job.
  const runOptions = useRef({ actor, onCommand });
  runOptions.current = { actor, onCommand };
  const reloadRef = useRef(onReload);
  reloadRef.current = onReload;
  const serverMode = onCommand != null;
  const writerRef = useRef<JobWriter | null>(null);
  // One writer per mounted job screen; it reads everything else through refs. Closing it on unmount (a job
  // switch) stops queued writes and drops late answers; a remount (React's development double mount) gets a fresh one.
  useEffect(() => {
    const writer = createJobWriter({
      jobId,
      getState: () => stateRef.current,
      show,
      onOutcome: (outcome) => {
        // An issue whose Draw was saved but whose invoice was not has its own banner (below), never "Nothing was saved".
        setError(drawIssuedWithoutInvoice(outcome) ? null : outcome.error);
        setReloadOffer(offersReload(outcome, runOptions.current.onCommand != null));
        if (outcome.needsReload) void reloadNow();
      },
      options: () => runOptions.current,
      onInFlight: setInFlight,
    });
    writerRef.current = writer;
    return () => {
      writer.close();
      if (writerRef.current === writer) writerRef.current = null;
    };
  }, [jobId]);

  const updateJobDrafts = useCallback((update: (table: DraftTable) => DraftTable) => setDrafts((table) => update(table)), []);
  const setDraft = useCallback((key: string, draft: FieldDraft | null) => updateJobDrafts((table) => withDraft(table, key, draft)), [updateJobDrafts]);
  const updateDraft = useCallback(
    (key: string, update: (current: FieldDraft | null) => FieldDraft | null) => updateJobDrafts((table) => withDraft(table, key, update(ownValue(table, key) ?? null))),
    [updateJobDrafts],
  );
  const draftStore = useMemo<DraftStore>(() => ({ drafts, setDraft, updateDraft }), [drafts, setDraft, updateDraft]);

  const draw = book.draws.find((item) => item.drawId === drawId) ?? null;
  const locked = draw?.status === 'issued';
  const invoiceFact = draw ? ownValue(invoices, draw.drawId) : undefined;
  const drawLabel = draw ? drawName(draw, invoices) : '';
  useDocumentTitle(`Draws · ${book.jobLabel}`, 1);
  // Sheet and Draw Helper share one order: categories grouped in Draw-screen order, keyed by stable line id.
  const computed = useMemo(() => {
    try {
      return { rows: draw ? groupLinesForPacket(book, drawHelperRows(book, draw.drawId)).flatMap((group) => group.lines) : [], problem: null };
    } catch (caught) {
      return { rows: [] as DrawHelperRow[], problem: errorMessage(caught) };
    }
  }, [book, draw]);
  const rows = computed.rows;
  const ledger = contingencyLedger(book);
  // Every unapplied or refused edit for this Draw, kept by the screen whether or not its field is showing.
  const draftPending: Record<string, PendingState> = {};
  if (draw && !locked) {
    Object.assign(draftPending, pendingForDraw(drafts, draw.drawId));
    const formState = contingencyFormPending(ownValue(contingencyForms, formKey(jobId, draw.drawId)));
    if (formState) draftPending[draftKey('contingency', draw.drawId)] = formState;
  }

  function show(next: ScreenState) {
    stateRef.current = next;
    setState(next);
  }

  async function reloadNow() {
    const writer = writerRef.current;
    const load = reloadRef.current;
    if (!load || !writer) return;
    const result = await writer.reload(load);
    if (result === 'failed') setError(messageForCode('server_unreachable'));
    if (result === 'loaded') {
      setReloadOffer(null);
      setError(null);
    }
  }

  /**
   * One write at a time for this job: each starts from the newest saved state and revision, a repeat of
   * a write still running is not sent again, an answer never puts back an older book, and nothing is
   * sent or shown once this job's screen is gone.
   */
  const run: Run = (command, options = {}) => {
    const writer = writerRef.current;
    if (!writer) return Promise.resolve({ state: stateRef.current, ok: false, code: 'job_left', error: null, requestId: '', confirmed: false, needsReload: false });
    return writer.run(command, options);
  };

  const apply: Apply = async (command, options) => {
    const outcome = await run(command, options);
    return outcome.ok ? null : (outcome.error ?? messageForCode(outcome.code ?? 'command_invalid'));
  };

  const setContingencyForm = useCallback(
    (id: string, update: ((form: ContingencyForm) => ContingencyForm) | null) => {
      const key = formKey(jobId, id);
      setContingencyForms((forms) => withOwnValue(forms, key, update == null ? undefined : update(ownValue(forms, key) ?? emptyContingencyForm())));
    },
    [jobId],
  );
  const contingencyFormFor = useCallback((id: string) => ownValue(formsRef.current, formKey(jobId, id)), [jobId]);

  async function newDraft() {
    const preferred = `draft-${book.draws.length + 1}`;
    const id = book.draws.some((item) => item.drawId === preferred) ? localId('draft') : preferred;
    if ((await apply({ type: 'create_draft', drawId: id })) == null) {
      setDrawId(id);
      setView('sheet');
    }
  }

  /** After Issue: an issued Draw whose invoice was not saved is reloaded and offered a retry of the same request. */
  function afterIssue(outcome: CommandOutcome, request: CommandRequest, issuingDrawId: string) {
    if (outcome.ok) {
      setUnfinished(null);
      setView('packet');
      // The issue answer carries the book, not the register: read the book again for the invoice number.
      void reloadNow();
      return;
    }
    if (drawIssuedWithoutInvoice(outcome)) {
      const drawNumber = typeof outcome.details?.drawNumber === 'number' ? outcome.details.drawNumber : null;
      setUnfinished({ drawId: issuingDrawId, drawNumber, request, message: outcome.error ?? '' });
      void reloadNow();
    }
  }

  /** Finish an unfinished Draw invoice: the same command, request ID and base revision, so the same invoice is finished. */
  async function finishInvoice() {
    if (!unfinished) return;
    const handler = runOptions.current.onCommand;
    if (!handler) return;
    setInFlight((count) => count + 1);
    let result: Awaited<ReturnType<CommandHandler>> | null;
    try {
      result = await handler(unfinished.request, stateRef.current.book);
    } catch {
      result = null;
    }
    setInFlight((count) => count - 1);
    if (result && result.ok) {
      setUnfinished(null);
      setView('packet');
      void reloadNow();
      return;
    }
    const message = result && !result.ok ? (result.message ?? messageForCode(result.code)) : messageForCode('server_unreachable');
    setUnfinished((current) => (current ? { ...current, message } : current));
  }

  async function reopenDraw() {
    if (!draw || !locked) return;
    const outcome = await run({ type: 'reopen_draw', drawId: draw.drawId });
    setConfirmReopen(false);
    if (outcome.ok) {
      setView('sheet');
      void reloadNow();
    }
  }

  async function deleteDraft() {
    if (!draw || locked) return;
    const removed = draw.drawId;
    if ((await apply({ type: 'remove_draft', drawId: removed })) == null) {
      setConfirmDelete(false);
      setContingencyForm(removed, null);
      // A new draft may reuse this id: none of this Draw's typed or refused values may come back on it.
      updateJobDrafts((table) => withoutDrawDrafts(table, removed));
      setDrawId(stateRef.current.book.draws.filter((item) => item.drawId !== removed).at(-1)?.drawId ?? null);
      setView('sheet');
    }
  }

  return (
    <DraftContext.Provider value={draftStore}>
      <section className="draws-screen" aria-labelledby="draws-title" aria-busy={busy || undefined}>
        <header className="draws-header">
          <div className="draws-title">
            <p className="draws-eyebrow">Draws</p>
            <h1 id="draws-title">{book.jobLabel}</h1>
            <p className="draws-meta">{book.customerLabel}</p>
          </div>
          <ContingencyBalance ledger={ledger} apply={apply} />
        </header>

        <nav className="draws-toolbar" aria-label="Draws">
          <label className="draws-field is-inline">
            <span>Draw</span>
            <select
              value={drawId ?? ''}
              onChange={(event) => {
                setDrawId(event.target.value || null);
                setConfirmDelete(false);
                setConfirmReopen(false);
              }}
            >
              {book.draws.length === 0 ? <option value="">No Draws yet</option> : null}
              {book.draws.map((item) => (
                <option key={item.drawId} value={item.drawId}>
                  {drawName(item, invoices)}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="draws-button" disabled={busy} onClick={() => void newDraft()}>
            New draft Draw
          </button>
          {draw && !locked ? (
            confirmDelete ? (
              <span className="confirm-inline" role="group" aria-label="Delete draft">
                <span>
                  Delete {drawLabel}
                  {draw.contingencyRows.length > 0 ? ` and release its ${formatMoney(draw.contingencyRows.reduce((sum, row) => sum + row.amountCents, 0))} Contingency hold` : ''}?
                </span>
                <button type="button" className="draws-button is-danger" disabled={busy} onClick={() => void deleteDraft()}>
                  Delete draft
                </button>
                <button type="button" className="draws-button is-quiet" onClick={() => setConfirmDelete(false)}>
                  Keep it
                </button>
              </span>
            ) : (
              <button type="button" className="draws-button is-quiet" disabled={busy} onClick={() => setConfirmDelete(true)}>
                Delete draft…
              </button>
            )
          ) : null}
          {draw ? (
            <div className="draws-tabs" role="tablist" aria-label="Draw view">
              <button type="button" role="tab" aria-selected={view === 'sheet'} className="draws-tab" onClick={() => setView('sheet')}>
                Sheet
              </button>
              <button type="button" role="tab" aria-selected={view === 'packet'} className="draws-tab" onClick={() => setView('packet')}>
                {locked ? 'Invoice' : 'Packet preview'}
              </button>
            </div>
          ) : null}
        </nav>

        {error ? (
          <p className="draws-error is-banner" role="alert">
            {error}
            {reloadOffer && onReload && serverMode ? (
              <>
                {' '}
                <button type="button" className="draws-button" disabled={busy} onClick={() => void reloadNow()}>
                  {reloadOffer === 'stale' ? 'Reload' : 'Refresh from server'}
                </button>
              </>
            ) : null}
          </p>
        ) : null}
        {unfinished && unfinished.drawId === draw?.drawId ? (
          <div className="draws-error is-banner draws-invoice-banner" role="alert" data-invoice-unfinished="">
            <span>
              Draw {unfinished.drawNumber ?? ''} is issued. Its invoice is not finished: {unfinished.message}
            </span>
            <button type="button" className="draws-button is-primary" disabled={busy} onClick={() => void finishInvoice()}>
              Finish the invoice
            </button>
          </div>
        ) : draw && locked && invoiceFact?.status === 'missing' ? (
          <p className="draws-error is-banner" role="alert" data-invoice-unfinished="">
            {drawLabel} is issued. Its invoice is not finished. The local API finishes it when it next starts.
          </p>
        ) : null}
        {draw && locked && invoiceFact?.status === 'void' ? (
          <div className="draws-pending is-banner draws-invoice-banner" role="status" data-invoice-void="">
            {confirmReopen ? (
              <>
                <span>
                  Reopen Draw {draw.issue?.drawNumber} as a draft? Its amounts stay for editing, and invoice {invoiceFact.number} stays on record as void.
                </span>
                <button type="button" className="draws-button is-primary" disabled={busy} onClick={() => void reopenDraw()}>
                  Reopen Draw
                </button>
                <button type="button" className="draws-button is-quiet" onClick={() => setConfirmReopen(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <span>
                  Invoice <a href={invoiceHref(invoiceFact.invoiceId)}>{invoiceFact.number}</a> is void. Reopen Draw {draw.issue?.drawNumber} to fix it and invoice it again.
                </span>
                <button type="button" className="draws-button is-primary" disabled={busy || !serverMode} onClick={() => setConfirmReopen(true)}>
                  Reopen Draw…
                </button>
              </>
            )}
          </div>
        ) : null}
        {computed.problem ? (
          <p className="draws-error is-banner" role="alert">
            {computed.problem}
          </p>
        ) : null}
        {draw && !locked && view === 'packet' && Object.keys(draftPending).length > 0 ? (
          <p className="draws-pending is-banner" role="status">
            This preview shows saved values only. Edits that were not applied or were refused are still waiting on the Sheet.
          </p>
        ) : null}

        {!draw ? (
          <p className="draws-empty">Start a draft Draw to bill fixed-price lines and Contingency.</p>
        ) : view === 'packet' ? (
          locked && billing && draw.issue?.invoiceId ? (
            <InvoiceTab key={draw.issue.invoiceId} invoiceId={draw.issue.invoiceId} status={invoiceFact?.status ?? null} readInvoice={billing.readInvoice} />
          ) : (
            <PacketView book={book} draw={draw} />
          )
        ) : (
          <>
            <div className="draws-workspace">
              <div className="draws-main">
                <DrawSheet
                  key={draw.drawId}
                  book={book}
                  draw={draw}
                  label={drawLabel}
                  rows={rows}
                  locked={locked}
                  busy={busy}
                  selectedLineId={selectedLineId}
                  onSelect={setSelectedLineId}
                  apply={apply}
                />
                <ContingencySection
                  key={`c-${draw.drawId}`}
                  book={book}
                  draw={draw}
                  locked={locked}
                  busy={busy}
                  remainingCents={ledger.remainingCents}
                  form={ownValue(contingencyForms, formKey(jobId, draw.drawId)) ?? emptyFormView}
                  formOf={contingencyFormFor}
                  setForm={setContingencyForm}
                  run={run}
                  apply={apply}
                />
                <DrawSummary
                  key={`s-${draw.drawId}`}
                  book={book}
                  draw={draw}
                  locked={locked}
                  busy={busy}
                  pending={draftPending}
                  apply={apply}
                  run={run}
                  readBillTo={billing?.readBillTo}
                  onIssue={(outcome, request) => afterIssue(outcome, request, draw.drawId)}
                />
              </div>
              <DrawHelperPanel
                key={`h-${draw.drawId}`}
                rows={rows}
                selectedLineId={selectedLineId}
                locked={locked}
                busy={busy}
                taxRateBps={draw.taxRateBps}
                onSelect={setSelectedLineId}
                onUseSuggestion={(lineId, cents) => apply({ type: 'set_line_amount', drawId: draw.drawId, lineId, currentCents: cents })}
                onOverride={(lineId, cents) => apply({ type: 'set_cost_override', lineId, overrideCostCents: cents })}
                onManualCost={(lineId, cents) => apply({ type: 'set_manual_cost', lineId, manualCostCents: cents })}
                onMarkup={(lineId, bps) => apply({ type: 'set_markup', lineId, markupBps: bps })}
              />
            </div>
          </>
        )}
        {/* Vendor bills can be added, looked up and matched at any time, even before the first draft Draw. */}
        {!draw || view === 'sheet' ? (
          <VendorBillPanel book={book} apply={apply} busy={busy} documents={documents.current} standalone={!onCommand} readDocument={onReadBillDocument} />
        ) : null}
      </section>
    </DraftContext.Provider>
  );
}

function ContingencyBalance({ ledger, apply }: { ledger: ReturnType<typeof contingencyLedger>; apply: Apply }) {
  return (
    <section className="contingency-balance" aria-label={`${ledger.label} balance`}>
      <p className="draws-eyebrow">{ledger.label}</p>
      <p className="contingency-remaining" data-remaining-cents={ledger.remainingCents ?? 'unfunded'}>
        {ledger.fundedCents == null ? 'Not funded' : `${formatMoney(ledger.remainingCents)} left`}
      </p>
      <dl className="contingency-figures">
        <div>
          <dt>Funded</dt>
          <dd>{formatMoney(ledger.fundedCents)}</dd>
        </div>
        <div>
          <dt>Issued</dt>
          <dd>{formatMoney(ledger.issuedCents)}</dd>
        </div>
        <div>
          <dt>Held by drafts</dt>
          <dd>{formatMoney(ledger.reservedDraftCents)}</dd>
        </div>
      </dl>
      {/* Scope `*`: the pool is on every Draw's packet, so an unapplied or refused amount blocks every issue. */}
      <MoneyField
        draftKey={draftKey('fund', '*')}
        label={`Approved ${ledger.label}`}
        hint="The approved pool. It cannot go below what is issued or held by drafts."
        value={ledger.fundedCents}
        current={ledger.fundedCents}
        onCommit={(cents) => apply({ type: 'fund_contingency', fundedCents: cents })}
      />
    </section>
  );
}

function DrawSheet({
  book,
  draw,
  label,
  rows,
  locked,
  busy,
  selectedLineId,
  onSelect,
  apply,
}: {
  book: DrawBook;
  draw: Draw;
  label: string;
  rows: DrawHelperRow[];
  locked: boolean;
  busy: boolean;
  selectedLineId: string | null;
  onSelect: (lineId: string) => void;
  apply: Apply;
}) {
  const groups = groupLinesForPacket(book, rows);
  return (
    <div className="draws-table-wrap">
      <table className="draws-table">
        <caption>Fixed-price lines on {label}</caption>
        <thead>
          <tr>
            <th scope="col" className="col-item">Item</th>
            <th scope="col" className="draws-num">Approved</th>
            <th scope="col" className="draws-num">Prior</th>
            <th scope="col" className="draws-num col-entry">This Draw</th>
            <th scope="col" className="draws-num col-pct">% complete</th>
            <th scope="col" className="draws-num">Remaining</th>
            <th scope="col" className="col-done">Finished</th>
          </tr>
        </thead>
        {groups.map((group) => (
          <tbody key={group.categoryId}>
            <tr className="draws-category-row">
              <th scope="colgroup" colSpan={7}>
                {group.heading}
              </th>
            </tr>
            {group.lines.map((row) => (
              <SheetRow
                key={row.lineId}
                row={row}
                drawId={draw.drawId}
                locked={locked}
                busy={busy}
                selected={row.lineId === selectedLineId}
                onSelect={onSelect}
                apply={apply}
              />
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

const centsText = (cents: number) => (cents / 100).toFixed(2);
const pctText = (bps: number | null) => (bps == null ? '' : String(bps / 100));

function SheetRow({
  row,
  drawId,
  locked,
  busy,
  selected,
  onSelect,
  apply,
}: {
  row: DrawHelperRow;
  drawId: string;
  locked: boolean;
  busy: boolean;
  selected: boolean;
  onSelect: (lineId: string) => void;
  apply: Apply;
}) {
  // Typed text lives in the screen's draft table, so it outlasts this row (packet preview, Draw switch).
  const amount = useDraftField(draftKey('amount', drawId, row.lineId), centsText(row.actualDrawCents), (text) =>
    textState(text, row.actualDrawCents, (typed) => parseMoney(typed) ?? 0),
  );
  const percent = useDraftField(draftKey('percent', drawId, row.lineId), pctText(row.percentCompleteBps), (text) =>
    text.trim() === '' ? null : textState(text, row.percentCompleteBps, (typed) => parsePercent(typed)),
  );

  // A refused amount stays in the box with its reason and blocks issue; it is never swapped for the old
  // value, and anything typed while a write is out stays pending.
  const commitAmount = () =>
    amount.commit({
      parse: (typed) => parseMoney(typed) ?? 0,
      saved: row.actualDrawCents,
      toText: centsText,
      send: (cents) => apply({ type: 'set_line_amount', drawId, lineId: row.lineId, currentCents: cents }),
    });
  const commitPercent = (force = false) =>
    percent.commit({
      parse: (typed) => parsePercent(typed),
      saved: row.percentCompleteBps,
      toText: pctText,
      skip: (bps) => bps == null,
      force,
      send: (bps) => apply({ type: 'apply_percent_complete', drawId, lineId: row.lineId, percentCompleteBps: bps ?? 0 }),
    });
  const amountState = locked ? null : amount.state;
  const percentState = locked ? null : percent.state;
  const invalidAmount = amountState != null;
  const invalidPercent = percentState != null || row.percentCompleteStale;
  return (
    <tr
      className={`draws-line-row${selected ? ' is-selected' : ''}${invalidAmount || invalidPercent ? ' has-pending' : ''}`}
      data-line-id={row.lineId}
      onFocus={() => onSelect(row.lineId)}
      onClick={() => onSelect(row.lineId)}
    >
      <th scope="row" className="col-item" data-label="Item">
        <span className="draws-item-cell">
          <span className="draws-line-label">{row.label}</span>
          <span className={`status-badge tone-${row.status.tone}`}>{row.status.label}</span>
          {row.done ? <span className="closed-badge" title="Finished: closed to billing until reopened">Closed</span> : null}
        </span>
      </th>
      <td className="draws-num" data-label="Approved">{formatMoney(row.approvedCents)}</td>
      <td className="draws-num" data-label="Prior">{formatMoney(row.priorBilledCents)}</td>
      <td className="draws-num col-entry" data-label="This Draw">
        {locked ? (
          formatMoney(row.actualDrawCents)
        ) : (
          <>
            <input
              aria-label={`This Draw for ${row.label}`}
              inputMode="decimal"
              value={amount.text}
              aria-invalid={amount.error ? true : undefined}
              onChange={(event) => amount.type(event.target.value)}
              onBlur={() => void commitAmount()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void commitAmount();
              }}
            />
            <FieldNote field={amount} />
            {row.done && !amount.error ? <small className="draws-meta">Finished. Reopen to bill more.</small> : null}
          </>
        )}
      </td>
      <td className="draws-num col-pct" data-label="% complete">
        {locked ? (
          row.percentCompleteBps == null ? '—' : formatRate(row.percentCompleteBps)
        ) : (
          <>
            <input
              aria-label={`Percent complete for ${row.label}`}
              inputMode="decimal"
              placeholder="—"
              value={percent.text}
              aria-invalid={percent.error || row.percentCompleteStale ? true : undefined}
              onChange={(event) => percent.type(event.target.value)}
              onBlur={() => void commitPercent()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void commitPercent();
              }}
            />
            {percent.error || percent.state === 'dirty' ? (
              <FieldNote field={percent} />
            ) : row.percentCompleteStale ? (
              <small className="draws-error">
                Out of date after a later Draw.{' '}
                <button type="button" className="draws-link" disabled={busy} onClick={() => void commitPercent(true)}>
                  Recalculate {formatRate(row.percentCompleteBps)}
                </button>
              </small>
            ) : null}
          </>
        )}
      </td>
      <td className="draws-num" data-label="Remaining">{formatMoney(row.unusedAllowanceCents)}</td>
      <td className="col-done" data-label="Finished">
        <label className="done-toggle">
          <input
            type="checkbox"
            checked={row.done}
            disabled={locked || busy}
            onChange={(event) => void apply({ type: 'mark_line_done', lineId: row.lineId, done: event.target.checked })}
          />
          <span>{row.done ? 'Finished' : 'Open'}</span>
        </label>
      </td>
    </tr>
  );
}

function ContingencySection({
  book,
  draw,
  locked,
  busy,
  remainingCents,
  form,
  formOf,
  setForm,
  run,
  apply,
}: {
  book: DrawBook;
  draw: Draw;
  locked: boolean;
  busy: boolean;
  remainingCents: number | null;
  form: ContingencyForm;
  formOf: (drawId: string) => ContingencyForm | undefined;
  setForm: (drawId: string, update: ((form: ContingencyForm) => ContingencyForm) | null) => void;
  run: Run;
  apply: Apply;
}) {
  const drawId = draw.drawId;
  // Typing clears a refusal message; the identity is kept so a retry still cannot charge twice.
  const edit = (patch: Partial<ContingencyForm>) => setForm(drawId, (current) => ({ ...current, ...patch, error: null }));

  async function add() {
    const current = formOf(drawId) ?? emptyContingencyForm();
    let cents: number | null;
    try {
      cents = parseMoney(current.amount);
    } catch (caught) {
      setForm(drawId, (latest) => ({ ...latest, error: errorMessage(caught) }));
      return;
    }
    if (cents == null) {
      setForm(drawId, (latest) => ({ ...latest, error: messageForCode('money_required') }));
      return;
    }
    const content = { description: current.description, amountCents: cents, attributedLineId: current.lineId || null, costCode: current.costCode || null };
    // Same request and row id for the same charge until it is known to be saved, so a retry can never charge twice.
    const identity = identityForSubmit(current.identity, JSON.stringify(content));
    setForm(drawId, (latest) => ({ ...latest, identity }));
    const outcome = await run({ type: 'add_contingency_row', drawId, row: { rowId: identity.rowId, ...content } }, { requestId: identity.requestId });
    const after = identityAfterOutcome(identity, outcome);
    // Anything typed while the add was out is kept; only the content that was sent is cleared or marked refused.
    const sent = { description: current.description, amount: current.amount, lineId: current.lineId, costCode: current.costCode };
    const refusal = outcome.ok ? null : (outcome.error ?? messageForCode(outcome.code ?? 'command_invalid'));
    setForm(drawId, (latest) => contingencyFormAfterAdd(latest, sent, after, refusal));
  }
  const typed = contingencyFormPending(form) != null;
  return (
    <section className="contingency-section" aria-labelledby={`cont-${drawId}`}>
      <h2 id={`cont-${drawId}`}>{book.contingency.label} rows</h2>
      <p className="draws-meta">Overages and new costs charge the pool. The fixed-price line they relate to keeps its approved amount and allowance.</p>
      {draw.contingencyRows.length === 0 ? <p className="draws-meta">No Contingency charges on this Draw.</p> : null}
      <ul className="contingency-rows">
        {draw.contingencyRows.map((row) => {
          const line = book.lines.find((item) => item.lineId === row.attributedLineId);
          return (
            <li key={row.rowId} data-row-id={row.rowId}>
              <span className="contingency-desc">{row.description}</span>
              <span className="draws-meta">
                {line ? `For ${line.label}` : 'No line reference'}
                {row.costCode ? ` · Cost code ${row.costCode}` : ''}
              </span>
              <span className="draws-num">{formatMoney(row.amountCents)}</span>
              {!locked ? (
                <button type="button" className="draws-button is-quiet" disabled={busy} onClick={() => void apply({ type: 'remove_contingency_row', drawId, rowId: row.rowId })}>
                  Remove
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {!locked ? (
        <form
          className="contingency-form"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <label className="draws-field is-wide">
            <span>Description</span>
            <input value={form.description} onChange={(event) => edit({ description: event.target.value })} placeholder="What the charge is for" />
          </label>
          <label className="draws-field">
            <span>Amount</span>
            <input
              inputMode="decimal"
              value={form.amount}
              aria-invalid={form.error ? true : undefined}
              onChange={(event) => edit({ amount: event.target.value })}
              placeholder={remainingCents == null ? 'Fund Contingency first' : `Up to ${formatMoney(remainingCents)}`}
            />
          </label>
          <label className="draws-field">
            <span>Related line (optional)</span>
            <select value={form.lineId} onChange={(event) => edit({ lineId: event.target.value })}>
              <option value="">None</option>
              {book.lines.map((line) => (
                <option key={line.lineId} value={line.lineId}>
                  {line.label}
                  {line.costCode ? ` (${line.costCode})` : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="draws-field">
            <span>Cost code (optional)</span>
            <input value={form.costCode} maxLength={maxCostCodeLength} onChange={(event) => edit({ costCode: event.target.value })} />
          </label>
          <button type="submit" className="draws-button" disabled={busy}>
            Add Contingency row
          </button>
          {typed ? (
            <button type="button" className="draws-button is-quiet" disabled={busy} onClick={() => setForm(drawId, null)}>
              Discard
            </button>
          ) : null}
          {form.error ? (
            <p className="draws-error" role="alert">
              {form.error}
            </p>
          ) : typed ? (
            <p className="draws-pending">This charge is not on the Draw yet. Add it, or discard it, before issuing.</p>
          ) : null}
        </form>
      ) : null}
    </section>
  );
}

type BillToRead = { status: 'idle' | 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; value: BillToChoice };

function DrawSummary({
  book,
  draw,
  locked,
  busy,
  pending,
  apply,
  run,
  readBillTo,
  onIssue,
}: {
  book: DrawBook;
  draw: Draw;
  locked: boolean;
  busy: boolean;
  pending: Record<string, PendingState>;
  apply: Apply;
  run: Run;
  /** Billing's customers and the job's previous Bill to. Standalone screens have none and issue without a Bill to. */
  readBillTo?: DrawsBillingReads['readBillTo'];
  onIssue: (outcome: CommandOutcome, request: CommandRequest) => void;
}) {
  const totals = drawTotals(book, draw.drawId);
  const blockers = issueBlockers(book, draw.drawId);
  const tax = useDraftField(draftKey('tax', draw.drawId), pctText(draw.taxRateBps), (text) => textState(text, draw.taxRateBps, (typed) => parsePercent(typed)));
  const [confirming, setConfirming] = useState(false);
  const [issueError, setIssueError] = useState<string | null>(null);
  const [billTo, setBillTo] = useState<BillToRead>({ status: 'idle' });
  /** The chosen Bill to customer ID; '' bills the job's customer label with no address. */
  const [billToId, setBillToId] = useState<string>('');
  const gate = issueGate(blockers, pending);
  if (confirming && (!gate.canIssue || locked)) setConfirming(false);

  async function loadBillTo() {
    if (!readBillTo) return;
    setBillTo({ status: 'loading' });
    const read = await readBillTo();
    if (!read.ok) return setBillTo({ status: 'failed', message: read.message });
    setBillTo({ status: 'ready', value: read.value });
    setBillToId(read.value.defaultCustomerId ?? '');
  }

  function openConfirm() {
    setIssueError(null);
    setConfirming(true);
    void loadBillTo();
  }

  const commitTax = () =>
    tax.commit({
      parse: (typed) => {
        try {
          return parsePercent(typed);
        } catch {
          throw new Error(messageForCode('tax_rate_out_of_range'));
        }
      },
      saved: draw.taxRateBps,
      toText: pctText,
      send: (bps) => apply({ type: 'set_tax_rate', drawId: draw.drawId, taxRateBps: bps }),
    });

  async function issue() {
    // Re-check at the moment of confirming: any pending or refused edit stops the issue.
    if (!issueGate(issueBlockers(book, draw.drawId), pending).canIssue) {
      setConfirming(false);
      return;
    }
    // The packet prints the issuer's own calendar day, frozen with it, never the UTC day of the issue time.
    const base: DrawCommand = { type: 'issue_draw', drawId: draw.drawId, issueDate: localBusinessDate(new Date()) };
    const command: DrawCommand = billToId ? { ...base, billToCustomerId: billToId } : base;
    const requestId = newRequestId('issue');
    const outcome = await run(command, { requestId });
    setConfirming(false);
    setIssueError(outcome.ok || drawIssuedWithoutInvoice(outcome) ? null : (outcome.error ?? messageForCode(outcome.code ?? 'command_invalid')));
    // A retry must send exactly this request: the same command, request ID and base revision.
    onIssue(outcome, { command, requestId: outcome.requestId || requestId, baseRevision: outcome.baseRevision ?? null });
  }

  const billToReady = !readBillTo || billTo.status === 'ready';

  const nextNumber = issuedDraws(book).length + 1;
  return (
    <section className="draw-summary" aria-label="Draw totals">
      <dl className="draw-totals">
        <div>
          <dt>Fixed-price lines</dt>
          <dd>{formatMoney(totals.fixedPriceCents)}</dd>
        </div>
        <div>
          <dt>{book.contingency.label}</dt>
          <dd>{formatMoney(totals.contingencyCents)}</dd>
        </div>
        <div>
          <dt>Before tax</dt>
          <dd>{formatMoney(totals.subtotalCents)}</dd>
        </div>
        <div>
          <dt>
            {locked ? (
              `Tax ${formatRate(draw.taxRateBps)}`
            ) : (
              <label className="tax-field">
                Tax rate %
                <input
                  inputMode="decimal"
                  value={tax.text}
                  placeholder="Not chosen"
                  aria-invalid={tax.error ? true : undefined}
                  onChange={(event) => tax.type(event.target.value)}
                  onBlur={() => void commitTax()}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void commitTax();
                  }}
                />
              </label>
            )}
          </dt>
          <dd>{totals.taxCents == null ? 'Choose tax rate' : formatMoney(totals.taxCents)}</dd>
        </div>
        <div className="is-total">
          <dt>Customer charge</dt>
          <dd>{totals.customerChargeCents == null ? 'Not ready' : formatMoney(totals.customerChargeCents)}</dd>
        </div>
      </dl>
      {!locked && (tax.error || tax.state === 'dirty') ? <FieldNote field={tax} /> : null}
      {locked ? (
        <p className="draws-meta">
          Issued {draw.issue?.snapshot.issueDate} as Draw {draw.issue?.drawNumber}{draw.issue?.invoiceNumber ? ` (${draw.issue.invoiceNumber})` : ''} by {actorText(draw.issue?.actor)}. Charge {draw.issue?.chargeId}.
        </p>
      ) : (
        <div className="issue-row">
          {gate.reasons.length > 0 ? (
            <ul className="issue-blockers" aria-label="Before this Draw can be issued">
              {gate.reasons.map((code) => (
                <li key={code}>{reasonText(code)}</li>
              ))}
            </ul>
          ) : (
            <p className="draws-meta">Ready to issue. Check the packet preview first: issuing freezes the packet and invoices it under the next number.</p>
          )}
          {confirming ? (
            <div className="issue-confirm" role="group" aria-label="Confirm issue">
              <p>
                Issue this as Draw {nextNumber} and invoice it for {formatMoney(totals.customerChargeCents)} ({formatMoney(totals.subtotalCents)} before tax, tax {formatRate(draw.taxRateBps)})?
                The invoice takes the next number and cannot be edited after; a wrong one is voided.
              </p>
              {readBillTo ? (
                <label className="draws-field bill-to-field">
                  <span>Bill to</span>
                  {billTo.status === 'ready' ? (
                    <select value={billToId} onChange={(event) => setBillToId(event.target.value)}>
                      <option value="">{book.customerLabel || 'Job customer'} (job customer, no address)</option>
                      {billTo.value.customers.map((customer) => (
                        <option key={customer.customerId} value={customer.customerId}>
                          {customer.name}
                        </option>
                      ))}
                    </select>
                  ) : billTo.status === 'failed' ? (
                    <span className="draws-error" role="alert">
                      {billTo.message}{' '}
                      <button type="button" className="draws-button" onClick={() => void loadBillTo()}>
                        Retry
                      </button>
                    </span>
                  ) : (
                    <span className="draws-meta" role="status">Loading customers…</span>
                  )}
                </label>
              ) : null}
              <button type="button" className="draws-button is-primary" disabled={busy || !gate.canIssue || !billToReady} onClick={() => void issue()}>
                Confirm issue
              </button>
              <button type="button" className="draws-button is-quiet" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button type="button" className="draws-button is-primary" disabled={busy || !gate.canIssue} onClick={openConfirm}>
              Issue Draw…
            </button>
          )}
          {issueError ? (
            <p className="draws-error" role="alert">
              {issueError}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}

type ChosenFile = { document: BillDocument; bytes: Uint8Array };
type DocumentStore = Map<string, { bytes: Uint8Array; document: BillDocument }>;

/** Read a chosen file with the same size limits the server applies. Returns the file or the message to show. */
async function readChosenFile(chosen: File | undefined): Promise<ChosenFile | string | null> {
  if (!chosen) return null;
  if (chosen.size <= 0) return messageForCode('document_empty');
  if (chosen.size > maxBillDocumentBytes) return messageForCode('document_too_large');
  const bytes = new Uint8Array(await chosen.arrayBuffer());
  const sha256 = sha256HexBytes(bytes);
  return { bytes, document: { fileName: chosen.name || 'bill', mediaType: chosen.type || 'application/octet-stream', byteLength: bytes.byteLength, sha256 } };
}

/**
 * Show a stored bill file. A PDF or plain image opens in a tab; anything that could run script in the
 * app's origin (SVG, HTML, XML, or an unknown type) is only downloaded, as bytes with no active type.
 */
function showDocument(bytes: Uint8Array, fileName: string, mode: 'open' | 'download', blobType: string) {
  const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: mode === 'open' ? blobType : 'application/octet-stream' }));
  if (mode === 'open') {
    window.open(url, '_blank', 'noopener');
  } else {
    const link = window.document.createElement('a');
    link.href = url;
    link.download = fileName || 'bill';
    link.rel = 'noopener';
    window.document.body.appendChild(link);
    link.click();
    link.remove();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function VendorBillPanel({
  book,
  apply,
  busy,
  documents,
  standalone,
  readDocument,
}: {
  book: DrawBook;
  apply: Apply;
  busy: boolean;
  documents: DocumentStore;
  standalone: boolean;
  readDocument: ReadBillDocument;
}) {
  const unresolved = unresolvedBills(book);
  const [query, setQuery] = useState('');
  const emptyUpload = { vendorLabel: '', billNumber: '', description: '', amount: '', costCode: '' };
  const [upload, setUpload] = useState(emptyUpload);
  const [file, setFile] = useState<ChosenFile | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // While its own add is out the form is locked, so nothing typed meanwhile can be cleared by the answer.
  const [uploading, setUploading] = useState(false);
  const found = query.trim() ? lookupBills(book, query) : [];
  const possibleDuplicate =
    upload.vendorLabel.trim() && upload.billNumber.trim()
      ? duplicateOf(book, { billId: '', vendorLabel: upload.vendorLabel, billNumber: upload.billNumber, documentSha256: file?.document.sha256 ?? null })
      : null;

  async function chooseFile(chosen: File | undefined) {
    setFile(null);
    setUploadError(null);
    const read = await readChosenFile(chosen);
    if (typeof read === 'string') setUploadError(read);
    else setFile(read);
  }

  async function registerUpload() {
    let cents: number | null;
    try {
      cents = parseMoney(upload.amount);
    } catch (caught) {
      setUploadError(errorMessage(caught));
      return;
    }
    if (cents == null) {
      setUploadError(messageForCode('bill_field_required'));
      return;
    }
    setUploading(true);
    let problem: string | null;
    try {
      problem = await apply(
        {
          type: 'register_bill',
          source: 'manual_upload',
          bill: {
            billId: localId('bill'),
            vendorLabel: upload.vendorLabel,
            billNumber: upload.billNumber,
            description: upload.description,
            amountCents: cents,
            costCode: upload.costCode || null,
            documentSha256: file?.document.sha256 ?? null,
            document: file?.document ?? null,
          },
        },
        { documentBytes: file?.bytes },
      );
    } finally {
      setUploading(false);
    }
    setUploadError(problem);
    if (problem == null) {
      if (file && standalone) documents.set(file.document.sha256, { bytes: file.bytes, document: file.document });
      setUpload(emptyUpload);
      setFile(null);
      setFileKey((key) => key + 1);
    }
  }

  return (
    <details className="vendor-panel" open={unresolved.bills.length > 0}>
      <summary>
        Vendor bills · {unresolved.bills.length} unresolved ({formatMoney(unresolved.totalCents)})
      </summary>
      <div className="vendor-body">
        <section aria-label="Unresolved vendor bills">
          <h2>Review matches</h2>
          {unresolved.bills.length === 0 ? <p className="draws-meta">Every vendor bill is counted on a line.</p> : null}
          <ul className="bill-list">
            {unresolved.bills.map((bill) => {
              const suggestions = suggestMatches(book, bill.billId);
              return (
                <li key={bill.billId} className="bill-card" data-bill-id={bill.billId}>
                  <p className="bill-head">
                    <span>
                      {bill.vendorLabel} · {bill.billNumber}
                    </span>
                    <span className="draws-num">{formatMoney(bill.amountCents)}</span>
                  </p>
                  <p className="draws-meta">{bill.description || 'No description'}</p>
                  {suggestions.length === 0 ? <p className="draws-meta">No suggested line. Attach it by hand below.</p> : null}
                  <ul className="suggestions">
                    {suggestions.map((suggestion) => (
                      <li key={suggestion.lineId}>
                        <span>
                          {suggestion.label} <small className="draws-meta">({suggestion.reasons.join('; ')})</small>
                        </span>
                        <span className="suggestion-actions">
                          <button type="button" className="draws-button" disabled={busy} onClick={() => void apply({ type: 'attach_bill', billId: bill.billId, lineId: suggestion.lineId })}>
                            Accept
                          </button>
                          <button
                            type="button"
                            className="draws-button is-quiet"
                            disabled={busy}
                            onClick={() => void apply({ type: 'reject_bill_match', billId: bill.billId, lineId: suggestion.lineId })}
                          >
                            Reject
                          </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                  <AttachSelect book={book} billId={bill.billId} apply={apply} busy={busy} />
                  <BillTools bill={bill} apply={apply} busy={busy} documents={documents} standalone={standalone} readDocument={readDocument} />
                </li>
              );
            })}
          </ul>
        </section>
        <section aria-label="Invoice lookup">
          <h2>Invoice lookup</h2>
          <label className="draws-field">
            <span>Search vendor, number, description or cost code</span>
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <ul className="bill-list">
            {found.map((bill) => {
              const line = book.lines.find((item) => item.lineId === bill.attachedLineId);
              return (
                <li key={bill.billId} className="bill-card">
                  <p className="bill-head">
                    <span>
                      {bill.vendorLabel} · {bill.billNumber}
                    </span>
                    <span className="draws-num">{formatMoney(bill.amountCents)}</span>
                  </p>
                  <p className="draws-meta">
                    {bill.source === 'manual_upload' ? 'Uploaded by hand' : 'From bill feed'} · {line ? `Counted on ${line.label}` : 'Unresolved'}
                  </p>
                  {line ? (
                    <button type="button" className="draws-button is-quiet" disabled={busy} onClick={() => void apply({ type: 'detach_bill', billId: bill.billId })}>
                      Return to unresolved
                    </button>
                  ) : (
                    <AttachSelect book={book} billId={bill.billId} apply={apply} busy={busy} />
                  )}
                  <BillTools bill={bill} apply={apply} busy={busy} documents={documents} standalone={standalone} readDocument={readDocument} />
                </li>
              );
            })}
          </ul>
        </section>
        <section aria-label="Add a vendor bill">
          <h2>Add a bill by hand</h2>
          <form
            className="upload-form"
            aria-busy={uploading || undefined}
            onSubmit={(event) => {
              event.preventDefault();
              void registerUpload();
            }}
          >
            <fieldset className="draws-fieldset" disabled={uploading}>
              <label className="draws-field">
                <span>Bill file (PDF, PNG, JPEG or WebP, up to 8 MB)</span>
                <input key={fileKey} type="file" accept={billFileAccept} onChange={(event) => void chooseFile(event.target.files?.[0])} />
                {file ? (
                  <small>
                    {file.document.fileName} · {Math.max(1, Math.round(file.document.byteLength / 1024))} KB · fingerprint {file.document.sha256.slice(0, 12)}
                  </small>
                ) : null}
              </label>
              {(
                [
                  ['vendorLabel', 'Vendor'],
                  ['billNumber', 'Bill number'],
                  ['description', 'Description'],
                  ['amount', 'Amount'],
                  ['costCode', 'Cost code (optional)'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="draws-field">
                  <span>{label}</span>
                  <input value={upload[key]} inputMode={key === 'amount' ? 'decimal' : undefined} onChange={(event) => setUpload({ ...upload, [key]: event.target.value })} />
                </label>
              ))}
              {possibleDuplicate ? (
                <p className="draws-error" role="status">
                  Already in the invoice lookup as {possibleDuplicate.vendorLabel} · {possibleDuplicate.billNumber} ({formatMoney(possibleDuplicate.amountCents)}). Attach that copy instead.
                </p>
              ) : null}
              <button type="submit" className="draws-button" disabled={busy || uploading}>
                Add to invoice lookup
              </button>
            </fieldset>
            {uploadError ? (
              <p className="draws-error" role="alert">
                {uploadError}
              </p>
            ) : null}
          </form>
        </section>
      </div>
    </details>
  );
}

/** A bill's file (open, download or attach one) and, while it is unattached, Edit and Remove. */
function BillTools({
  bill,
  apply,
  busy,
  documents,
  standalone,
  readDocument,
}: {
  bill: VendorBill;
  apply: Apply;
  busy: boolean;
  documents: DocumentStore;
  standalone: boolean;
  readDocument: ReadBillDocument;
}) {
  const [mode, setMode] = useState<'none' | 'edit' | 'remove'>('none');
  const fromBill = () => ({
    vendorLabel: bill.vendorLabel,
    billNumber: bill.billNumber,
    description: bill.description,
    amount: (bill.amountCents / 100).toFixed(2),
    costCode: bill.costCode ?? '',
  });
  const [fields, setFields] = useState(fromBill);
  const [problem, setProblem] = useState<string | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const unattached = bill.attachedLineId == null;
  const stored = bill.document ? documents.get(bill.document.sha256) : undefined;
  const [saving, setSaving] = useState(false);
  const [opening, setOpening] = useState(false);
  // Standalone the bytes are in memory; against the server they are read back when asked for.
  const canOpen = stored != null || (readDocument != null && bill.documentSha256 != null);
  const openMode = stored ? billDocumentOpenMode(stored.document) : bill.document ? billDocumentOpenMode(bill.document) : 'download';

  async function openFile() {
    if (stored) {
      showDocument(stored.bytes, stored.document.fileName, billDocumentOpenMode(stored.document), billDocumentBlobType(stored.document));
      return;
    }
    if (!readDocument) return;
    setOpening(true);
    setProblem(null);
    let read: BillDocumentBytes | null;
    try {
      read = await readDocument(bill.billId, bill.documentSha256);
    } catch {
      read = null;
    } finally {
      setOpening(false);
    }
    // Only the file this bill record points at is shown: the bytes must hash to the bill's own SHA-256.
    if (!read || !billBytesMatch(read, bill.documentSha256, sha256HexBytes)) {
      setProblem(messageForCode('unknown_document'));
      return;
    }
    const view = readBillDocumentView(bill.document, read);
    showDocument(read.bytes, view.fileName, view.mode, view.blobType);
  }

  async function save() {
    let cents: number | null;
    try {
      cents = parseMoney(fields.amount);
    } catch (caught) {
      setProblem(errorMessage(caught));
      return;
    }
    if (cents == null) {
      setProblem(messageForCode('bill_field_required'));
      return;
    }
    const changes = {
      vendorLabel: fields.vendorLabel,
      billNumber: fields.billNumber,
      description: fields.description,
      amountCents: cents,
      costCode: fields.costCode.trim() ? fields.costCode : null,
    };
    // The correction form is locked while its save is out, so the answer never closes over newer edits.
    setSaving(true);
    let refused: string | null;
    try {
      refused = await apply({ type: 'update_bill', billId: bill.billId, changes });
    } finally {
      setSaving(false);
    }
    setProblem(refused);
    if (refused == null) setMode('none');
  }

  async function attachFile(chosen: File | undefined) {
    setProblem(null);
    const read = await readChosenFile(chosen);
    setFileKey((key) => key + 1);
    if (read == null) return;
    if (typeof read === 'string') {
      setProblem(read);
      return;
    }
    const refused = await apply({ type: 'attach_bill_document', billId: bill.billId, document: read.document }, { documentBytes: read.bytes });
    setProblem(refused);
    if (refused == null && standalone) documents.set(read.document.sha256, { bytes: read.bytes, document: read.document });
  }

  return (
    <div className="bill-tools">
      {bill.document ? (
        <p className="draws-meta">
          File {bill.document.fileName} ({Math.max(1, Math.round(bill.document.byteLength / 1024))} KB)
          {canOpen ? (
            <>
              {' '}
              <button type="button" className="draws-link" disabled={opening} onClick={() => void openFile()}>
                {opening ? 'Reading…' : openMode === 'open' ? 'Open' : 'Download'}
              </button>
            </>
          ) : null}
        </p>
      ) : (
        <label className="draws-field is-inline">
          <span>Attach file</span>
          <input key={fileKey} type="file" accept={billFileAccept} disabled={busy} onChange={(event) => void attachFile(event.target.files?.[0])} />
        </label>
      )}
      {unattached && mode === 'none' ? (
        <span className="suggestion-actions">
          <button
            type="button"
            className="draws-button is-quiet"
            disabled={busy}
            onClick={() => {
              setFields(fromBill());
              setProblem(null);
              setMode('edit');
            }}
          >
            Edit
          </button>
          <button type="button" className="draws-button is-quiet" disabled={busy} onClick={() => setMode('remove')}>
            Remove…
          </button>
        </span>
      ) : null}
      {unattached && mode === 'remove' ? (
        <span className="confirm-inline" role="group" aria-label="Remove bill">
          <span>Remove {bill.vendorLabel} · {bill.billNumber} from the invoice lookup?</span>
          <button
            type="button"
            className="draws-button is-danger"
            disabled={busy}
            onClick={() =>
              void apply({ type: 'remove_bill', billId: bill.billId }).then((refused) => {
                setProblem(refused);
                if (refused == null) setMode('none');
              })
            }
          >
            Remove bill
          </button>
          <button type="button" className="draws-button is-quiet" onClick={() => setMode('none')}>
            Keep it
          </button>
        </span>
      ) : null}
      {unattached && mode === 'edit' ? (
        <form
          className="upload-form"
          aria-label="Correct bill"
          aria-busy={saving || undefined}
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <fieldset className="draws-fieldset" disabled={saving}>
            {(
              [
                ['vendorLabel', 'Vendor'],
                ['billNumber', 'Bill number'],
                ['description', 'Description'],
                ['amount', 'Amount'],
                ['costCode', 'Cost code (optional)'],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="draws-field">
                <span>{label}</span>
                <input value={fields[key]} inputMode={key === 'amount' ? 'decimal' : undefined} onChange={(event) => setFields({ ...fields, [key]: event.target.value })} />
              </label>
            ))}
            <button type="submit" className="draws-button" disabled={busy || saving}>
              Save bill
            </button>
            <button type="button" className="draws-button is-quiet" onClick={() => setMode('none')}>
              Cancel
            </button>
          </fieldset>
        </form>
      ) : null}
      {problem ? (
        <p className="draws-error" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

function AttachSelect({ book, billId, apply, busy }: { book: DrawBook; billId: string; apply: Apply; busy: boolean }) {
  return (
    <label className="draws-field is-inline">
      <span>Attach to</span>
      <select
        value=""
        disabled={busy}
        onChange={(event) => {
          if (event.target.value) void apply({ type: 'attach_bill', billId, lineId: event.target.value });
        }}
      >
        <option value="">Choose a line…</option>
        {book.lines.map((line) => (
          <option key={line.lineId} value={line.lineId}>
            {line.label}
            {line.costCode ? ` (${line.costCode})` : ''}
          </option>
        ))}
      </select>
    </label>
  );
}

type InvoiceRead = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; value: Reprint };

/**
 * The Invoice tab of an issued Draw: the frozen invoice face read through `billing.reprint_invoice`, with the Draw's
 * supporting packet under it (the face carries its own copy of the packet). Read again when the invoice's status changes.
 */
function InvoiceTab({ invoiceId, status, readInvoice }: { invoiceId: string; status: DrawInvoiceFact['status'] | null; readInvoice: DrawsBillingReads['readInvoice'] }) {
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
      <p className="draws-error is-banner" role="alert">
        {read.message}{' '}
        <button type="button" className="draws-button" onClick={() => setReads((count) => count + 1)}>
          Retry
        </button>
      </p>
    );
  }
  const reprint = read.value;
  return (
    <div className="draws-invoice">
      <div className="draws-invoice-tools no-print">
        <button type="button" className="draws-button" onClick={() => window.print()}>
          Print
        </button>
        <a className="draws-button is-quiet" href={invoiceHref(reprint.invoiceId)}>
          Open {reprint.number} in Billing
        </a>
      </div>
      <InvoiceFace face={printableFromFrozen(reprint.face)} voided={reprint.status === 'void'} digest={reprint.digest} />
    </div>
  );
}

function PacketView({ book, draw }: { book: DrawBook; draw: Draw }) {
  let packet: DrawPacketView | null = null;
  let problem: string | null = null;
  try {
    packet = draw.status === 'issued' ? reprintPacket(book, draw.drawId) : buildDraftPacketPreview(book, draw.drawId);
  } catch (caught) {
    problem = errorMessage(caught);
  }
  if (problem || !packet) return <p className="draws-error is-banner" role="alert">{problem}</p>;
  return <DrawPacket packet={packet} preview={draw.status !== 'issued'} />;
}
