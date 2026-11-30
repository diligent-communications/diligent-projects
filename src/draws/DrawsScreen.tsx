import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { issueGate, runScreenCommand, textState, type CommandHandler, type PendingState, type ScreenState } from './client.ts';
import type { DrawCommand } from './commands.ts';
import { DrawHelperPanel, MoneyField } from './DrawHelperPanel.tsx';
import { contingencyLedger, drawHelperRows, drawTotals, issueBlockers, issuedDraws, type DrawHelperRow } from './engine.ts';
import {
  errorMessage,
  formatMoney,
  formatRate,
  maxBillDocumentBytes,
  messageForCode,
  parseMoney,
  parsePercent,
  type Actor,
  type BillDocument,
  type Draw,
  type DrawBook,
} from './model.ts';
import { buildDraftPacketPreview, groupLinesForPacket, reprintPacket, sha256HexBytes, type DrawPacketView, type InvoiceNumberFormatter } from './packet.ts';
import { duplicateOf, lookupBills, suggestMatches, unresolvedBills } from './vendor-bills.ts';
import './draws.css';

type Props = {
  /** Standalone starting book. The screen keeps its own copy and applies commands locally. */
  initialBook?: DrawBook;
  /** Controlled book from the server. When it or `baseRevision` changes, the screen shows it. */
  book?: DrawBook;
  /** Saved revision of the controlled book; sent with every command as its base revision. */
  baseRevision?: number | null;
  actor?: Actor;
  formatInvoiceNumber?: InvoiceNumberFormatter;
  /**
   * Sends each command (with its request id and base revision) to the shared operations. The screen
   * shows only the book the server returns; a refusal leaves it unchanged and is shown in words.
   */
  onCommand?: CommandHandler;
};

/** What `apply` reports: null when the change was saved, otherwise the message to show. */
type Apply = (command: DrawCommand, options?: { documentBytes?: Uint8Array }) => Promise<string | null>;
type ReportPending = (key: string, state: PendingState | null) => void;

const blockerText: Record<string, string> = {
  tax_rate_missing: 'Choose a tax rate (0% is allowed).',
  draw_empty: 'Bill at least one line or Contingency row.',
  line_ceiling_exceeded: 'A line would bill past its approved amount.',
  contingency_overdraw: 'Contingency rows exceed the pool balance.',
  contingency_not_funded: 'Fund Contingency first (Approved Contingency, above).',
  draw_already_issued: 'Already issued.',
  percent_complete_stale: 'A percent-complete amount is out of date. Recalculate it on the highlighted line.',
  pending_edits: 'Finish or fix the highlighted edits first. Values that were not applied are never issued.',
};

function reasonText(code: string): string {
  return blockerText[code] ?? messageForCode(code);
}

function drawName(draw: Draw): string {
  return draw.issue ? `Draw ${draw.issue.drawNumber} · ${draw.issue.invoiceNumber}` : `Draft ${draw.drawId}`;
}

function actorText(actor: Actor | undefined): string {
  if (!actor) return 'someone';
  return actor.label ?? (actor.kind === 'agent' ? 'an agent' : 'a person');
}

let localCounter = 0;
function localId(prefix: string): string {
  localCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${localCounter}`;
}

export function DrawsScreen({ initialBook, book: controlledBook, baseRevision = null, actor = { kind: 'person' }, formatInvoiceNumber, onCommand }: Props) {
  const startBook = controlledBook ?? initialBook;
  if (!startBook) throw new Error('DrawsScreen needs a book or an initialBook.');
  const [state, setState] = useState<ScreenState>({ book: startBook, revision: controlledBook ? baseRevision : null });
  const [synced, setSynced] = useState({ book: controlledBook, revision: baseRevision });
  if (controlledBook && (synced.book !== controlledBook || synced.revision !== baseRevision)) {
    setSynced({ book: controlledBook, revision: baseRevision });
    setState({ book: controlledBook, revision: baseRevision });
  }
  const book = state.book;
  const [drawId, setDrawId] = useState<string | null>(startBook.draws.at(-1)?.drawId ?? null);
  const [selectedLineId, setSelectedLineId] = useState<string | null>(startBook.lines[0]?.lineId ?? null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'sheet' | 'packet'>('sheet');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Record<string, PendingState>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Bill file bytes kept by SHA-256 when the screen runs standalone (the synthetic bill store). */
  const documents = useRef(new Map<string, { bytes: Uint8Array; document: BillDocument }>());
  const stateRef = useRef(state);
  stateRef.current = state;

  const draw = book.draws.find((item) => item.drawId === drawId) ?? null;
  const locked = draw?.status === 'issued';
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
  const draftPending = draw ? Object.fromEntries(Object.entries(pending).filter(([key]) => key.includes(`:${draw.drawId}:`))) : {};

  const reportPending: ReportPending = useCallback((key, value) => {
    setPending((current) => {
      if ((current[key] ?? null) === value) return current;
      const next = { ...current };
      if (value == null) delete next[key];
      else next[key] = value;
      return next;
    });
  }, []);

  const apply: Apply = async (command, options = {}) => {
    setBusy(true);
    try {
      const outcome = await runScreenCommand(stateRef.current, command, {
        actor,
        formatInvoiceNumber,
        onCommand,
        documentBytes: options.documentBytes,
      });
      stateRef.current = outcome.state;
      setState(outcome.state);
      setError(outcome.error);
      return outcome.ok ? null : (outcome.error ?? messageForCode(outcome.code ?? 'command_invalid'));
    } finally {
      setBusy(false);
    }
  };

  async function newDraft() {
    const preferred = `draft-${book.draws.length + 1}`;
    const id = book.draws.some((item) => item.drawId === preferred) ? localId('draft') : preferred;
    if ((await apply({ type: 'create_draft', drawId: id })) == null) {
      setDrawId(id);
      setView('sheet');
    }
  }

  async function deleteDraft() {
    if (!draw || locked) return;
    const removed = draw.drawId;
    if ((await apply({ type: 'remove_draft', drawId: removed })) == null) {
      setConfirmDelete(false);
      setDrawId(stateRef.current.book.draws.filter((item) => item.drawId !== removed).at(-1)?.drawId ?? null);
      setView('sheet');
    }
  }

  return (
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
            }}
          >
            {book.draws.length === 0 ? <option value="">No Draws yet</option> : null}
            {book.draws.map((item) => (
              <option key={item.drawId} value={item.drawId}>
                {drawName(item)}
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
                Delete {drawName(draw)}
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
            <button type="button" className="draws-button is-quiet" onClick={() => setConfirmDelete(true)}>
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
              {locked ? 'Issued packet' : 'Packet preview'}
            </button>
          </div>
        ) : null}
      </nav>

      {error ? (
        <p className="draws-error is-banner" role="alert">
          {error}
        </p>
      ) : null}
      {computed.problem ? (
        <p className="draws-error is-banner" role="alert">
          {computed.problem}
        </p>
      ) : null}

      {!draw ? (
        <p className="draws-empty">Start a draft Draw to bill fixed-price lines and Contingency.</p>
      ) : view === 'packet' ? (
        <PacketView book={book} draw={draw} />
      ) : (
        <>
          <div className="draws-workspace">
            <div className="draws-main">
              <DrawSheet
                key={draw.drawId}
                book={book}
                draw={draw}
                rows={rows}
                locked={locked}
                selectedLineId={selectedLineId}
                onSelect={setSelectedLineId}
                apply={apply}
                reportPending={reportPending}
              />
              <ContingencySection key={`c-${draw.drawId}`} book={book} draw={draw} locked={locked} remainingCents={ledger.remainingCents} apply={apply} />
              <DrawSummary
                key={`s-${draw.drawId}`}
                book={book}
                draw={draw}
                locked={locked}
                busy={busy}
                pending={draftPending}
                apply={apply}
                reportPending={reportPending}
                onIssued={() => setView('packet')}
              />
            </div>
            <DrawHelperPanel
              key={`h-${draw.drawId}`}
              rows={rows}
              selectedLineId={selectedLineId}
              locked={locked}
              taxRateBps={draw.taxRateBps}
              onSelect={setSelectedLineId}
              onUseSuggestion={(lineId, cents) => apply({ type: 'set_line_amount', drawId: draw.drawId, lineId, currentCents: cents })}
              onOverride={(lineId, cents) => apply({ type: 'set_cost_override', lineId, overrideCostCents: cents })}
              onManualCost={(lineId, cents) => apply({ type: 'set_manual_cost', lineId, manualCostCents: cents })}
              onMarkup={(lineId, bps) => apply({ type: 'set_markup', lineId, markupBps: bps })}
            />
          </div>
          <VendorBillPanel book={book} apply={apply} documents={documents.current} standalone={!onCommand} />
        </>
      )}
    </section>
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
      <MoneyField
        key={`fund-${ledger.fundedCents}`}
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
  rows,
  locked,
  selectedLineId,
  onSelect,
  apply,
  reportPending,
}: {
  book: DrawBook;
  draw: Draw;
  rows: DrawHelperRow[];
  locked: boolean;
  selectedLineId: string | null;
  onSelect: (lineId: string) => void;
  apply: Apply;
  reportPending: ReportPending;
}) {
  const groups = groupLinesForPacket(book, rows);
  return (
    <div className="draws-table-wrap">
      <table className="draws-table">
        <caption>Fixed-price lines on {drawName(draw)}</caption>
        <thead>
          <tr>
            <th scope="col" className="col-item">Item</th>
            <th scope="col" className="num">Approved</th>
            <th scope="col" className="num">Prior</th>
            <th scope="col" className="num col-entry">This Draw</th>
            <th scope="col" className="num col-pct">% complete</th>
            <th scope="col" className="num">Remaining</th>
            <th scope="col" className="col-done">Done</th>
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
                selected={row.lineId === selectedLineId}
                onSelect={onSelect}
                apply={apply}
                reportPending={reportPending}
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

/** Report a field's pending state while it is mounted; clear it when it unmounts or settles. */
function usePendingReport(reportPending: ReportPending, key: string, value: PendingState | null) {
  useEffect(() => {
    reportPending(key, value);
    return () => reportPending(key, null);
  }, [reportPending, key, value]);
}

function SheetRow({
  row,
  drawId,
  locked,
  selected,
  onSelect,
  apply,
  reportPending,
}: {
  row: DrawHelperRow;
  drawId: string;
  locked: boolean;
  selected: boolean;
  onSelect: (lineId: string) => void;
  apply: Apply;
  reportPending: ReportPending;
}) {
  const [amountText, setAmountText] = useState(centsText(row.actualDrawCents));
  const [percentText, setPercentText] = useState(pctText(row.percentCompleteBps));
  const [amountError, setAmountError] = useState<string | null>(null);
  const [percentError, setPercentError] = useState<string | null>(null);
  const [shown, setShown] = useState({ cents: row.actualDrawCents, bps: row.percentCompleteBps });
  if (shown.cents !== row.actualDrawCents || shown.bps !== row.percentCompleteBps) {
    setShown({ cents: row.actualDrawCents, bps: row.percentCompleteBps });
    setAmountText(centsText(row.actualDrawCents));
    setPercentText(pctText(row.percentCompleteBps));
    setAmountError(null);
    setPercentError(null);
  }
  const amountState: PendingState | null = locked ? null : amountError ? 'invalid' : textState(amountText, row.actualDrawCents, (text) => parseMoney(text) ?? 0);
  const percentState: PendingState | null = locked
    ? null
    : percentError
      ? 'invalid'
      : percentText.trim() === ''
        ? null
        : textState(percentText, row.percentCompleteBps, (text) => parsePercent(text));
  usePendingReport(reportPending, `amount:${drawId}:${row.lineId}`, amountState);
  usePendingReport(reportPending, `percent:${drawId}:${row.lineId}`, percentState);

  async function commitAmount() {
    let cents: number;
    try {
      cents = parseMoney(amountText) ?? 0;
    } catch (caught) {
      setAmountError(errorMessage(caught));
      return;
    }
    if (cents === row.actualDrawCents) {
      setAmountError(null);
      return;
    }
    // A refused amount stays in the box with its reason and blocks issue; it is never swapped for the old value.
    setAmountError(await apply({ type: 'set_line_amount', drawId, lineId: row.lineId, currentCents: cents }));
  }
  async function commitPercent(force = false) {
    let bps: number | null;
    try {
      bps = parsePercent(percentText);
    } catch (caught) {
      setPercentError(errorMessage(caught));
      return;
    }
    if (bps == null || (!force && bps === row.percentCompleteBps)) {
      setPercentError(null);
      return;
    }
    setPercentError(await apply({ type: 'apply_percent_complete', drawId, lineId: row.lineId, percentCompleteBps: bps }));
  }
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
        </span>
      </th>
      <td className="num" data-label="Approved">{formatMoney(row.approvedCents)}</td>
      <td className="num" data-label="Prior">{formatMoney(row.priorBilledCents)}</td>
      <td className="num col-entry" data-label="This Draw">
        {locked ? (
          formatMoney(row.actualDrawCents)
        ) : (
          <>
            <input
              aria-label={`This Draw for ${row.label}`}
              inputMode="decimal"
              value={amountText}
              aria-invalid={amountError ? true : undefined}
              onChange={(event) => {
                setAmountText(event.target.value);
                setAmountError(null);
              }}
              onBlur={() => void commitAmount()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void commitAmount();
              }}
            />
            {amountError ? (
              <small className="draws-error" role="alert">
                {amountError}
              </small>
            ) : amountState === 'dirty' ? (
              <small className="draws-pending">Not applied yet</small>
            ) : null}
          </>
        )}
      </td>
      <td className="num col-pct" data-label="% complete">
        {locked ? (
          row.percentCompleteBps == null ? '—' : formatRate(row.percentCompleteBps)
        ) : (
          <>
            <input
              aria-label={`Percent complete for ${row.label}`}
              inputMode="decimal"
              placeholder="—"
              value={percentText}
              aria-invalid={percentError || row.percentCompleteStale ? true : undefined}
              onChange={(event) => {
                setPercentText(event.target.value);
                setPercentError(null);
              }}
              onBlur={() => void commitPercent()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void commitPercent();
              }}
            />
            {percentError ? (
              <small className="draws-error" role="alert">
                {percentError}
              </small>
            ) : row.percentCompleteStale ? (
              <small className="draws-error">
                Out of date after a later Draw.{' '}
                <button type="button" className="draws-link" onClick={() => void commitPercent(true)}>
                  Recalculate {formatRate(row.percentCompleteBps)}
                </button>
              </small>
            ) : null}
          </>
        )}
      </td>
      <td className="num" data-label="Remaining">{formatMoney(row.unusedAllowanceCents)}</td>
      <td className="col-done" data-label="Done">
        <label className="done-toggle">
          <input
            type="checkbox"
            checked={row.done}
            disabled={locked}
            onChange={(event) => void apply({ type: 'mark_line_done', lineId: row.lineId, done: event.target.checked })}
          />
          <span>{row.done ? 'Done' : 'Open'}</span>
        </label>
      </td>
    </tr>
  );
}

function ContingencySection({
  book,
  draw,
  locked,
  remainingCents,
  apply,
}: {
  book: DrawBook;
  draw: Draw;
  locked: boolean;
  remainingCents: number | null;
  apply: Apply;
}) {
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [lineId, setLineId] = useState('');
  const [costCode, setCostCode] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  async function add() {
    let cents: number | null;
    try {
      cents = parseMoney(amount);
    } catch (caught) {
      setFormError(errorMessage(caught));
      return;
    }
    if (cents == null) {
      setFormError(messageForCode('money_required'));
      return;
    }
    const problem = await apply({
      type: 'add_contingency_row',
      drawId: draw.drawId,
      row: { rowId: localId('cont'), description, amountCents: cents, attributedLineId: lineId || null, costCode: costCode || null },
    });
    setFormError(problem);
    if (problem == null) {
      setDescription('');
      setAmount('');
      setLineId('');
      setCostCode('');
    }
  }
  return (
    <section className="contingency-section" aria-labelledby={`cont-${draw.drawId}`}>
      <h2 id={`cont-${draw.drawId}`}>{book.contingency.label} rows</h2>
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
              <span className="num">{formatMoney(row.amountCents)}</span>
              {!locked ? (
                <button type="button" className="draws-button is-quiet" onClick={() => void apply({ type: 'remove_contingency_row', drawId: draw.drawId, rowId: row.rowId })}>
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
            <input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="What the charge is for" />
          </label>
          <label className="draws-field">
            <span>Amount</span>
            <input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder={remainingCents == null ? 'Fund Contingency first' : `Up to ${formatMoney(remainingCents)}`} />
          </label>
          <label className="draws-field">
            <span>Related line (optional)</span>
            <select value={lineId} onChange={(event) => setLineId(event.target.value)}>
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
            <input value={costCode} onChange={(event) => setCostCode(event.target.value)} />
          </label>
          <button type="submit" className="draws-button">
            Add Contingency row
          </button>
          {formError ? (
            <p className="draws-error" role="alert">
              {formError}
            </p>
          ) : null}
        </form>
      ) : null}
    </section>
  );
}

function DrawSummary({
  book,
  draw,
  locked,
  busy,
  pending,
  apply,
  reportPending,
  onIssued,
}: {
  book: DrawBook;
  draw: Draw;
  locked: boolean;
  busy: boolean;
  pending: Record<string, PendingState>;
  apply: Apply;
  reportPending: ReportPending;
  onIssued: () => void;
}) {
  const totals = drawTotals(book, draw.drawId);
  const blockers = issueBlockers(book, draw.drawId);
  const [taxText, setTaxText] = useState(pctText(draw.taxRateBps));
  const [taxError, setTaxError] = useState<string | null>(null);
  const [shownTax, setShownTax] = useState(draw.taxRateBps);
  const [confirming, setConfirming] = useState(false);
  const [issueError, setIssueError] = useState<string | null>(null);
  if (shownTax !== draw.taxRateBps) {
    setShownTax(draw.taxRateBps);
    setTaxText(pctText(draw.taxRateBps));
    setTaxError(null);
  }
  const taxState: PendingState | null = locked ? null : taxError ? 'invalid' : textState(taxText, draw.taxRateBps, (text) => parsePercent(text));
  usePendingReport(reportPending, `tax:${draw.drawId}:`, taxState);
  const gate = issueGate(blockers, pending);
  if (confirming && (!gate.canIssue || locked)) setConfirming(false);

  async function commitTax() {
    let bps: number | null;
    try {
      bps = parsePercent(taxText);
    } catch {
      setTaxError(messageForCode('tax_rate_out_of_range'));
      return;
    }
    if (bps === draw.taxRateBps) {
      setTaxError(null);
      return;
    }
    setTaxError(await apply({ type: 'set_tax_rate', drawId: draw.drawId, taxRateBps: bps }));
  }

  async function issue() {
    // Re-check at the moment of confirming: any pending or refused edit stops the issue.
    if (!issueGate(issueBlockers(book, draw.drawId), pending).canIssue) {
      setConfirming(false);
      return;
    }
    const problem = await apply({ type: 'issue_draw', drawId: draw.drawId });
    setIssueError(problem);
    setConfirming(false);
    if (problem == null) onIssued();
  }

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
                  value={taxText}
                  placeholder="Not chosen"
                  aria-invalid={taxError ? true : undefined}
                  onChange={(event) => {
                    setTaxText(event.target.value);
                    setTaxError(null);
                  }}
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
      {taxError ? (
        <p className="draws-error" role="alert">
          {taxError}
        </p>
      ) : taxState === 'dirty' ? (
        <p className="draws-pending">Tax rate not applied yet. Press Enter or leave the field to apply it.</p>
      ) : null}
      {locked ? (
        <p className="draws-meta">
          Issued {draw.issue?.issuedAt.slice(0, 10)} as {draw.issue?.invoiceNumber} by {actorText(draw.issue?.actor)}. Charge {draw.issue?.chargeId}.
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
            <p className="draws-meta">Ready to issue. Check the packet preview first: issuing freezes the packet and its invoice number, and cannot be undone.</p>
          )}
          {confirming ? (
            <div className="issue-confirm" role="group" aria-label="Confirm issue">
              <p>
                Issue this as Draw {nextNumber} for {formatMoney(totals.customerChargeCents)} ({formatMoney(totals.subtotalCents)} before tax, tax {formatRate(draw.taxRateBps)})?
                This cannot be undone.
              </p>
              <button type="button" className="draws-button is-primary" disabled={busy || !gate.canIssue} onClick={() => void issue()}>
                Confirm issue
              </button>
              <button type="button" className="draws-button is-quiet" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button type="button" className="draws-button is-primary" disabled={busy || !gate.canIssue} onClick={() => setConfirming(true)}>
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

function VendorBillPanel({
  book,
  apply,
  documents,
  standalone,
}: {
  book: DrawBook;
  apply: Apply;
  documents: Map<string, { bytes: Uint8Array; document: BillDocument }>;
  standalone: boolean;
}) {
  const unresolved = unresolvedBills(book);
  const [query, setQuery] = useState('');
  const emptyUpload = { vendorLabel: '', billNumber: '', description: '', amount: '', costCode: '' };
  const [upload, setUpload] = useState(emptyUpload);
  const [file, setFile] = useState<ChosenFile | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const found = query.trim() ? lookupBills(book, query) : [];
  const possibleDuplicate =
    upload.vendorLabel.trim() && upload.billNumber.trim()
      ? duplicateOf(book, { billId: '', vendorLabel: upload.vendorLabel, billNumber: upload.billNumber, documentSha256: file?.document.sha256 ?? null })
      : null;

  async function chooseFile(chosen: File | undefined) {
    setFile(null);
    setUploadError(null);
    if (!chosen) return;
    if (chosen.size <= 0) {
      setUploadError(messageForCode('document_empty'));
      return;
    }
    if (chosen.size > maxBillDocumentBytes) {
      setUploadError(messageForCode('document_too_large'));
      return;
    }
    const bytes = new Uint8Array(await chosen.arrayBuffer());
    const sha256 = sha256HexBytes(bytes);
    setFile({ bytes, document: { fileName: chosen.name || 'bill', mediaType: chosen.type || 'application/octet-stream', byteLength: bytes.byteLength, sha256 } });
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
    const problem = await apply(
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
    setUploadError(problem);
    if (problem == null) {
      if (file && standalone) documents.set(file.document.sha256, { bytes: file.bytes, document: file.document });
      setUpload(emptyUpload);
      setFile(null);
      setFileKey((key) => key + 1);
    }
  }

  function openDocument(sha256: string) {
    const stored = documents.get(sha256);
    if (!stored) return;
    const url = URL.createObjectURL(new Blob([stored.bytes.slice().buffer], { type: stored.document.mediaType }));
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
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
                    <span className="num">{formatMoney(bill.amountCents)}</span>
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
                          <button type="button" className="draws-button" onClick={() => void apply({ type: 'attach_bill', billId: bill.billId, lineId: suggestion.lineId })}>
                            Accept
                          </button>
                          <button type="button" className="draws-button is-quiet" onClick={() => void apply({ type: 'reject_bill_match', billId: bill.billId, lineId: suggestion.lineId })}>
                            Reject
                          </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                  <AttachSelect book={book} billId={bill.billId} apply={apply} />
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
                    <span className="num">{formatMoney(bill.amountCents)}</span>
                  </p>
                  <p className="draws-meta">
                    {bill.source === 'manual_upload' ? 'Uploaded by hand' : 'From bill feed'} · {line ? `Counted on ${line.label}` : 'Unresolved'}
                  </p>
                  {bill.document ? (
                    <p className="draws-meta">
                      File {bill.document.fileName} ({Math.max(1, Math.round(bill.document.byteLength / 1024))} KB)
                      {documents.has(bill.document.sha256) ? (
                        <>
                          {' '}
                          <button type="button" className="draws-link" onClick={() => openDocument(bill.document?.sha256 ?? '')}>
                            Open
                          </button>
                        </>
                      ) : null}
                    </p>
                  ) : null}
                  {line ? (
                    <button type="button" className="draws-button is-quiet" onClick={() => void apply({ type: 'detach_bill', billId: bill.billId })}>
                      Return to unresolved
                    </button>
                  ) : (
                    <AttachSelect book={book} billId={bill.billId} apply={apply} />
                  )}
                </li>
              );
            })}
          </ul>
        </section>
        <section aria-label="Add a vendor bill">
          <h2>Add a bill by hand</h2>
          <form
            className="upload-form"
            onSubmit={(event) => {
              event.preventDefault();
              void registerUpload();
            }}
          >
            <label className="draws-field">
              <span>Bill file (PDF or image, up to 8 MB)</span>
              <input key={fileKey} type="file" accept="application/pdf,image/*" onChange={(event) => void chooseFile(event.target.files?.[0])} />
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
            <button type="submit" className="draws-button">
              Add to invoice lookup
            </button>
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

function AttachSelect({ book, billId, apply }: { book: DrawBook; billId: string; apply: Apply }) {
  return (
    <label className="draws-field is-inline">
      <span>Attach to</span>
      <select
        value=""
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

/** The customer packet. Every figure comes from the packet builder, so the page adds up: lines, Contingency and contract. */
export function DrawPacket({ packet, preview = false }: { packet: DrawPacketView; preview?: boolean }) {
  const { totals, contingency } = packet;
  return (
    <article className={`draw-packet${preview ? ' is-preview' : ''}`} data-digest={packet.digest ?? undefined}>
      {preview ? (
        <p className="packet-preview-badge" role="note">
          Draft preview — not yet issued. Nothing here is final until the Draw is issued.
        </p>
      ) : null}
      <header className="draw-packet-head">
        <div>
          <p className="draws-eyebrow">Progress Draw {packet.drawNumber}</p>
          <h2>Invoice {packet.invoiceNumber}</h2>
          <p className="draws-meta">
            {packet.customerLabel} · {packet.jobLabel}
          </p>
        </div>
        <p className="draws-meta">{packet.issuedAt ? `Issued ${packet.issuedAt.slice(0, 10)}` : 'Not issued'}</p>
      </header>

      <section className="packet-contract" aria-label="Contract summary">
        <h3>Contract summary</h3>
        <dl className="draw-totals">
          <div>
            <dt>Fixed-price contract</dt>
            <dd>{formatMoney(totals.fixedPrice.approvedCents)}</dd>
          </div>
          <div>
            <dt>{contingency.label} approved</dt>
            <dd>{formatMoney(contingency.fundedCents)}</dd>
          </div>
          <div className="is-total">
            <dt>Contract total</dt>
            <dd data-contract-cents={totals.contractCents}>{formatMoney(totals.contractCents)}</dd>
          </div>
          <div>
            <dt>Billed on earlier Draws (before tax)</dt>
            <dd>{formatMoney(totals.priorBilledBeforeTaxCents)}</dd>
          </div>
          <div>
            <dt>This Draw (before tax)</dt>
            <dd>{formatMoney(totals.subtotalCents)}</dd>
          </div>
          <div>
            <dt>Billed to date (before tax)</dt>
            <dd>{formatMoney(totals.billedToDateBeforeTaxCents)}</dd>
          </div>
          <div className="is-total">
            <dt>Contract balance before tax</dt>
            <dd data-balance-cents={totals.balanceBeforeTaxCents}>{formatMoney(totals.balanceBeforeTaxCents)}</dd>
          </div>
        </dl>
      </section>

      <div className="draws-table-wrap">
        <table className="draws-table packet-lines">
          <caption>Draw {packet.drawNumber} fixed-price lines</caption>
          <thead>
            <tr>
              <th scope="col" className="col-item">Item</th>
              <th scope="col" className="num">Approved</th>
              <th scope="col" className="num">Prior</th>
              <th scope="col" className="num">This Draw</th>
              <th scope="col" className="num">Remaining</th>
            </tr>
          </thead>
          {packet.groups.map((group) => (
            <tbody key={group.categoryId}>
              <tr className="draws-category-row">
                <th scope="colgroup" colSpan={5}>
                  {group.heading}
                </th>
              </tr>
              {group.lines.map((line) => (
                <tr key={line.lineId} className="draws-line-row" data-line-id={line.lineId}>
                  <th scope="row" className="col-item" data-label="Item">
                    {line.label}
                  </th>
                  <td className="num" data-label="Approved">{formatMoney(line.approvedCents)}</td>
                  <td className="num" data-label="Prior">{formatMoney(line.priorCents)}</td>
                  <td className="num" data-label="This Draw">{formatMoney(line.currentCents)}</td>
                  <td className="num" data-label="Remaining">{formatMoney(line.remainingCents)}</td>
                </tr>
              ))}
            </tbody>
          ))}
          <tfoot>
            <tr className="draws-line-row is-total">
              <th scope="row" className="col-item" data-label="Item">
                Fixed-price total
              </th>
              <td className="num" data-label="Approved">{formatMoney(totals.fixedPrice.approvedCents)}</td>
              <td className="num" data-label="Prior">{formatMoney(totals.fixedPrice.priorCents)}</td>
              <td className="num" data-label="This Draw">{formatMoney(totals.fixedPrice.currentCents)}</td>
              <td className="num" data-label="Remaining">{formatMoney(totals.fixedPrice.remainingCents)}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      <section className="packet-contingency" aria-label={contingency.label}>
        <h3>{contingency.label}</h3>
        {contingency.rows.length === 0 ? (
          <p className="draws-meta">No {contingency.label} charges on this Draw.</p>
        ) : (
          <ul className="contingency-rows">
            {contingency.rows.map((row) => (
              <li key={row.rowId}>
                <span className="contingency-desc">{row.description}</span>
                <span className="draws-meta">
                  {row.attributedLabel ? `For ${row.attributedLabel}` : ''}
                  {row.costCode ? `${row.attributedLabel ? ' · ' : ''}Cost code ${row.costCode}` : ''}
                </span>
                <span className="num">{formatMoney(row.amountCents)}</span>
              </li>
            ))}
          </ul>
        )}
        <dl className="draw-totals">
          <div>
            <dt>Approved</dt>
            <dd>{formatMoney(contingency.fundedCents)}</dd>
          </div>
          <div>
            <dt>Billed on earlier Draws</dt>
            <dd>{formatMoney(contingency.priorIssuedCents)}</dd>
          </div>
          <div>
            <dt>This Draw</dt>
            <dd>{formatMoney(contingency.currentCents)}</dd>
          </div>
          <div className="is-total">
            <dt>Remaining after this Draw</dt>
            <dd>{formatMoney(contingency.remainingAfterCents)}</dd>
          </div>
        </dl>
      </section>

      <dl className="draw-totals packet-due">
        <div>
          <dt>Fixed-price lines this Draw</dt>
          <dd>{formatMoney(totals.fixedPriceCurrentCents)}</dd>
        </div>
        <div>
          <dt>{contingency.label} this Draw</dt>
          <dd>{formatMoney(totals.contingencyCurrentCents)}</dd>
        </div>
        <div>
          <dt>Before tax</dt>
          <dd>{formatMoney(totals.subtotalCents)}</dd>
        </div>
        <div>
          <dt>Tax {formatRate(packet.taxRateBps)}</dt>
          <dd>{totals.taxCents == null ? 'Choose tax rate' : formatMoney(totals.taxCents)}</dd>
        </div>
        <div className="is-total">
          <dt>Amount due this Draw</dt>
          <dd>{totals.customerChargeCents == null ? 'Not ready' : formatMoney(totals.customerChargeCents)}</dd>
        </div>
      </dl>
      {packet.digest ? <p className="packet-digest">Packet fingerprint {packet.digest.slice(0, 16)}</p> : null}
    </article>
  );
}
