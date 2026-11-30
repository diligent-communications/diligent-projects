import { useMemo, useState } from 'react';
import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { DrawHelperPanel, MoneyField } from './DrawHelperPanel.tsx';
import { contingencyLedger, drawHelperRows, drawTotals, issueBlockers, issuedDraws, type DrawHelperRow } from './engine.ts';
import {
  errorMessage,
  formatMoney,
  formatRate,
  parseMoney,
  parsePercent,
  type Actor,
  type Draw,
  type DrawBook,
  type DrawPacketSnapshot,
} from './model.ts';
import { groupLinesForPacket, reprintPacket, type InvoiceNumberFormatter } from './packet.ts';
import { lookupBills, suggestMatches, unresolvedBills } from './vendor-bills.ts';
import './draws.css';

type Props = {
  initialBook: DrawBook;
  actor?: Actor;
  formatInvoiceNumber?: InvoiceNumberFormatter;
  /** Called with each accepted command and the resulting book, for saving through the shared operations. */
  onCommand?: (command: DrawCommand, book: DrawBook) => void;
};

const blockerText: Record<string, string> = {
  tax_rate_missing: 'Choose a tax rate (0% is allowed).',
  draw_empty: 'Bill at least one line or Contingency row.',
  line_ceiling_exceeded: 'A line would bill past its approved amount.',
  contingency_overdraw: 'Contingency rows exceed the pool balance.',
  contingency_not_funded: 'Fund Contingency first.',
  draw_already_issued: 'Already issued.',
};

function drawName(draw: Draw): string {
  return draw.issue ? `Draw ${draw.issue.drawNumber} · ${draw.issue.invoiceNumber}` : `Draft ${draw.drawId}`;
}

let localCounter = 0;
function localId(prefix: string): string {
  localCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${localCounter}`;
}

export function DrawsScreen({ initialBook, actor = { kind: 'person', id: 'local-person' }, formatInvoiceNumber, onCommand }: Props) {
  const [book, setBook] = useState(initialBook);
  const [drawId, setDrawId] = useState<string | null>(initialBook.draws.at(-1)?.drawId ?? null);
  const [selectedLineId, setSelectedLineId] = useState<string | null>(initialBook.lines[0]?.lineId ?? null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'sheet' | 'packet'>('sheet');

  const draw = book.draws.find((item) => item.drawId === drawId) ?? null;
  const locked = draw?.status === 'issued';
  // Sheet and Draw Helper share one order: categories grouped in Draw-screen order, keyed by stable line id.
  const rows = useMemo(
    () => (draw ? groupLinesForPacket(book, drawHelperRows(book, draw.drawId)).flatMap((group) => group.lines) : []),
    [book, draw],
  );
  const ledger = contingencyLedger(book);

  function apply(command: DrawCommand): boolean {
    try {
      const next = applyDrawCommand(book, command, {
        actor,
        requestId: localId('req'),
        now: new Date().toISOString(),
        chargeId: `chg-local-${book.jobId}-${'drawId' in command ? command.drawId : 'none'}`,
        formatInvoiceNumber,
      });
      setBook(next);
      setError(null);
      onCommand?.(command, next);
      return true;
    } catch (caught) {
      setError(errorMessage(caught));
      return false;
    }
  }

  function newDraft() {
    const preferred = `draft-${book.draws.length + 1}`;
    const id = book.draws.some((item) => item.drawId === preferred) ? localId('draft') : preferred;
    if (apply({ type: 'create_draft', drawId: id })) {
      setDrawId(id);
      setView('sheet');
    }
  }

  return (
    <section className="draws-screen" aria-labelledby="draws-title">
      <header className="draws-header">
        <div className="draws-title">
          <p className="draws-eyebrow">Draws</p>
          <h1 id="draws-title">{book.jobLabel}</h1>
          <p className="draws-meta">{book.customerLabel}</p>
        </div>
        <ContingencyBalance ledger={ledger} />
      </header>

      <nav className="draws-toolbar" aria-label="Draws">
        <label className="draws-field is-inline">
          <span>Draw</span>
          <select value={drawId ?? ''} onChange={(event) => setDrawId(event.target.value || null)}>
            {book.draws.length === 0 ? <option value="">No Draws yet</option> : null}
            {book.draws.map((item) => (
              <option key={item.drawId} value={item.drawId}>
                {drawName(item)}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="draws-button" onClick={newDraft}>
          New draft Draw
        </button>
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
              />
              <ContingencySection key={`c-${draw.drawId}`} book={book} draw={draw} locked={locked} remainingCents={ledger.remainingCents} apply={apply} />
              <DrawSummary book={book} draw={draw} locked={locked} apply={apply} onIssued={() => setView('packet')} />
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
            />
          </div>
          <VendorBillPanel book={book} apply={apply} />
        </>
      )}
    </section>
  );
}

function ContingencyBalance({ ledger }: { ledger: ReturnType<typeof contingencyLedger> }) {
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
}: {
  book: DrawBook;
  draw: Draw;
  rows: DrawHelperRow[];
  locked: boolean;
  selectedLineId: string | null;
  onSelect: (lineId: string) => void;
  apply: (command: DrawCommand) => boolean;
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
              />
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

function SheetRow({
  row,
  drawId,
  locked,
  selected,
  onSelect,
  apply,
}: {
  row: DrawHelperRow;
  drawId: string;
  locked: boolean;
  selected: boolean;
  onSelect: (lineId: string) => void;
  apply: (command: DrawCommand) => boolean;
}) {
  const [amountText, setAmountText] = useState((row.actualDrawCents / 100).toFixed(2));
  const [pctText, setPctText] = useState(row.percentCompleteBps == null ? '' : String(row.percentCompleteBps / 100));
  const [shown, setShown] = useState(row.actualDrawCents);
  if (shown !== row.actualDrawCents) {
    setShown(row.actualDrawCents);
    setAmountText((row.actualDrawCents / 100).toFixed(2));
    setPctText(row.percentCompleteBps == null ? '' : String(row.percentCompleteBps / 100));
  }
  function commitAmount() {
    try {
      const cents = parseMoney(amountText) ?? 0;
      if (cents === row.actualDrawCents) return;
      if (!apply({ type: 'set_line_amount', drawId, lineId: row.lineId, currentCents: cents })) setAmountText((row.actualDrawCents / 100).toFixed(2));
    } catch {
      apply({ type: 'set_line_amount', drawId, lineId: row.lineId, currentCents: Number.NaN });
    }
  }
  function commitPercent() {
    try {
      const bps = parsePercent(pctText);
      if (bps == null || bps === row.percentCompleteBps) return;
      apply({ type: 'apply_percent_complete', drawId, lineId: row.lineId, percentCompleteBps: bps });
    } catch {
      apply({ type: 'apply_percent_complete', drawId, lineId: row.lineId, percentCompleteBps: Number.NaN });
    }
  }
  return (
    <tr className={`draws-line-row${selected ? ' is-selected' : ''}`} data-line-id={row.lineId} onFocus={() => onSelect(row.lineId)} onClick={() => onSelect(row.lineId)}>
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
          <input
            aria-label={`This Draw for ${row.label}`}
            inputMode="decimal"
            value={amountText}
            onChange={(event) => setAmountText(event.target.value)}
            onBlur={commitAmount}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitAmount();
            }}
          />
        )}
      </td>
      <td className="num col-pct" data-label="% complete">
        {locked ? (
          row.percentCompleteBps == null ? '—' : formatRate(row.percentCompleteBps)
        ) : (
          <input
            aria-label={`Percent complete for ${row.label}`}
            inputMode="decimal"
            placeholder="—"
            value={pctText}
            onChange={(event) => setPctText(event.target.value)}
            onBlur={commitPercent}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitPercent();
            }}
          />
        )}
      </td>
      <td className="num" data-label="Remaining">{formatMoney(row.unusedAllowanceCents)}</td>
      <td className="col-done" data-label="Done">
        <label className="done-toggle">
          <input
            type="checkbox"
            checked={row.done}
            disabled={locked}
            onChange={(event) => apply({ type: 'mark_line_done', lineId: row.lineId, done: event.target.checked })}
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
  apply: (command: DrawCommand) => boolean;
}) {
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [lineId, setLineId] = useState('');
  const [costCode, setCostCode] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  function add() {
    try {
      const cents = parseMoney(amount);
      if (cents == null) throw new Error('Enter the Contingency amount.');
      const ok = apply({
        type: 'add_contingency_row',
        drawId: draw.drawId,
        row: { rowId: localId('cont'), description, amountCents: cents, attributedLineId: lineId || null, costCode: costCode || null },
      });
      if (ok) {
        setDescription('');
        setAmount('');
        setLineId('');
        setCostCode('');
      }
      setFormError(null);
    } catch (caught) {
      setFormError(errorMessage(caught));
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
                <button type="button" className="draws-button is-quiet" onClick={() => apply({ type: 'remove_contingency_row', drawId: draw.drawId, rowId: row.rowId })}>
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
            add();
          }}
        >
          <label className="draws-field is-wide">
            <span>Description</span>
            <input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="What the charge is for" />
          </label>
          <label className="draws-field">
            <span>Amount</span>
            <input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder={`Up to ${formatMoney(remainingCents)}`} />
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

function DrawSummary({ book, draw, locked, apply, onIssued }: { book: DrawBook; draw: Draw; locked: boolean; apply: (command: DrawCommand) => boolean; onIssued: () => void }) {
  const totals = drawTotals(book, draw.drawId);
  const blockers = issueBlockers(book, draw.drawId);
  const [taxText, setTaxText] = useState(draw.taxRateBps == null ? '' : String(draw.taxRateBps / 100));
  function commitTax() {
    try {
      const bps = parsePercent(taxText);
      if (bps === draw.taxRateBps) return;
      apply({ type: 'set_tax_rate', drawId: draw.drawId, taxRateBps: bps });
    } catch {
      apply({ type: 'set_tax_rate', drawId: draw.drawId, taxRateBps: Number.NaN });
    }
  }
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
                  onChange={(event) => setTaxText(event.target.value)}
                  onBlur={commitTax}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') commitTax();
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
      {locked ? (
        <p className="draws-meta">
          Issued {draw.issue?.issuedAt.slice(0, 10)} as {draw.issue?.invoiceNumber} by {draw.issue?.actor.kind === 'agent' ? 'an agent' : 'a person'}. Charge {draw.issue?.chargeId}.
        </p>
      ) : (
        <div className="issue-row">
          {blockers.length > 0 ? (
            <ul className="issue-blockers" aria-label="Before this Draw can be issued">
              {blockers.map((code) => (
                <li key={code}>{blockerText[code] ?? code}</li>
              ))}
            </ul>
          ) : (
            <p className="draws-meta">Ready to issue. Issuing freezes this packet and its invoice number.</p>
          )}
          <button
            type="button"
            className="draws-button is-primary"
            disabled={blockers.length > 0}
            onClick={() => {
              if (apply({ type: 'issue_draw', drawId: draw.drawId })) onIssued();
            }}
          >
            Issue Draw
          </button>
        </div>
      )}
    </section>
  );
}

function VendorBillPanel({ book, apply }: { book: DrawBook; apply: (command: DrawCommand) => boolean }) {
  const unresolved = unresolvedBills(book);
  const [query, setQuery] = useState('');
  const [upload, setUpload] = useState({ vendorLabel: '', billNumber: '', description: '', amount: '', costCode: '' });
  const [uploadError, setUploadError] = useState<string | null>(null);
  const found = query.trim() ? lookupBills(book, query) : [];
  function registerUpload() {
    try {
      const cents = parseMoney(upload.amount);
      if (cents == null) throw new Error('Enter the bill amount.');
      const ok = apply({
        type: 'register_bill',
        source: 'manual_upload',
        bill: { billId: localId('bill'), vendorLabel: upload.vendorLabel, billNumber: upload.billNumber, description: upload.description, amountCents: cents, costCode: upload.costCode || null },
      });
      if (ok) setUpload({ vendorLabel: '', billNumber: '', description: '', amount: '', costCode: '' });
      setUploadError(null);
    } catch (caught) {
      setUploadError(errorMessage(caught));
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
                          <button type="button" className="draws-button" onClick={() => apply({ type: 'attach_bill', billId: bill.billId, lineId: suggestion.lineId })}>
                            Accept
                          </button>
                          <button type="button" className="draws-button is-quiet" onClick={() => apply({ type: 'reject_bill_match', billId: bill.billId, lineId: suggestion.lineId })}>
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
                  {line ? (
                    <button type="button" className="draws-button is-quiet" onClick={() => apply({ type: 'detach_bill', billId: bill.billId })}>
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
              registerUpload();
            }}
          >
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

function AttachSelect({ book, billId, apply }: { book: DrawBook; billId: string; apply: (command: DrawCommand) => boolean }) {
  return (
    <label className="draws-field is-inline">
      <span>Attach to</span>
      <select
        value=""
        onChange={(event) => {
          if (event.target.value) apply({ type: 'attach_bill', billId, lineId: event.target.value });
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
  let packet: DrawPacketSnapshot | null = null;
  let problem: string | null = null;
  if (draw.status === 'issued') {
    try {
      packet = reprintPacket(book, draw.drawId);
    } catch (caught) {
      problem = errorMessage(caught);
    }
  }
  if (problem) return <p className="draws-error is-banner" role="alert">{problem}</p>;
  if (!packet) {
    const totals = drawTotals(book, draw.drawId);
    return (
      <div className="packet-draft">
        <p className="draws-meta">
          This is a draft. Issuing assigns Draw {issuedDraws(book).length + 1}, its invoice number, and freezes every customer-visible amount below.
        </p>
        <p className="draws-meta">
          Before tax {formatMoney(totals.subtotalCents)} · Tax {formatRate(draw.taxRateBps)} · Customer charge{' '}
          {totals.customerChargeCents == null ? 'not ready' : formatMoney(totals.customerChargeCents)}
        </p>
      </div>
    );
  }
  return <DrawPacket packet={packet} />;
}

export function DrawPacket({ packet }: { packet: DrawPacketSnapshot }) {
  return (
    <article className="draw-packet" data-digest={packet.digest}>
      <header className="draw-packet-head">
        <div>
          <p className="draws-eyebrow">Progress Draw {packet.drawNumber}</p>
          <h2>Invoice {packet.invoiceNumber}</h2>
          <p className="draws-meta">
            {packet.customerLabel} · {packet.jobLabel}
          </p>
        </div>
        <p className="draws-meta">Issued {packet.issuedAt.slice(0, 10)}</p>
      </header>
      <div className="draws-table-wrap">
        <table className="draws-table packet-lines">
          <caption>Draw {packet.drawNumber} lines</caption>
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
        </table>
      </div>
      {packet.contingency.rows.length > 0 ? (
        <section className="packet-contingency">
          <h3>{packet.contingency.label}</h3>
          <ul className="contingency-rows">
            {packet.contingency.rows.map((row) => (
              <li key={row.rowId}>
                <span className="contingency-desc">{row.description}</span>
                <span className="draws-meta">{row.attributedLabel ? `For ${row.attributedLabel}` : ''}</span>
                <span className="num">{formatMoney(row.amountCents)}</span>
              </li>
            ))}
          </ul>
          <p className="draws-meta">
            {packet.contingency.label} funded {formatMoney(packet.contingency.fundedCents)}, remaining after this Draw {formatMoney(packet.contingency.remainingAfterCents)}.
          </p>
        </section>
      ) : null}
      <dl className="draw-totals">
        <div>
          <dt>Before tax</dt>
          <dd>{formatMoney(packet.totals.subtotalCents)}</dd>
        </div>
        <div>
          <dt>Tax {formatRate(packet.taxRateBps)}</dt>
          <dd>{formatMoney(packet.totals.taxCents)}</dd>
        </div>
        <div className="is-total">
          <dt>Amount due this Draw</dt>
          <dd>{formatMoney(packet.totals.customerChargeCents)}</dd>
        </div>
        <div>
          <dt>Contract balance before tax</dt>
          <dd data-balance-cents={packet.totals.balanceBeforeTaxCents}>{formatMoney(packet.totals.balanceBeforeTaxCents)}</dd>
        </div>
      </dl>
      <p className="packet-digest">Packet fingerprint {packet.digest.slice(0, 16)}</p>
    </article>
  );
}
