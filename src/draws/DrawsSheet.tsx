import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { contingencyFormPending, draftKey, liveDraft, textState, type ContingencyForm, type DraftTable, type PendingState } from './client.ts';
import { FieldNote, Money, sheetMoney, StatusWord } from './DrawHelperPanel.tsx';
import { drawColumnKey, editableDrawLineColumns, type DrawSheetRow } from './draws-sheet.ts';
import { lineFinish, lineLimitCell, type DrawColumnAmounts } from './sheet-figures.ts';
import { CellInput, CellMessage } from '../grid/cells.tsx';
import type { SheetRow } from '../grid/SheetGrid.tsx';
import { Icon } from '../shell/icons.tsx';
import { isCarriedClosedLine, isHeldCarriedContingencyRowLocked, isHeldCarriedLineAmountLocked, type DrawHelperRow } from './engine.ts';
import { formatMoney, formatRate, isBillingHeld, maxLineNoteLength, messageForCode, parseDrawAmount, parsePercent, type Draw, type DrawAmountInput, type DrawBook } from './model.ts';
import { type Apply, pctText, type PaneKey, useDraftField } from './draws-screen-shared.ts';
import { useDrawsDeviceChoice } from './useDraft.ts';

export type RowContext = {
  book: DrawBook;
  draw: Draw;
  amounts: DrawColumnAmounts;
  locked: boolean;
  busy: boolean;
  drafts: DraftTable;
  form: ContingencyForm;
  apply: Apply;
  open: (key: PaneKey) => void;
  editForm: (patch: Partial<ContingencyForm>) => void;
  add: () => void;
  discard: () => void;
  requestLineFinish?: (line: DrawHelperRow) => void;
};

export function drawAmountCells(draws: Iterable<string>, value: (drawId: string) => ReactNode, hasNote?: (drawId: string) => boolean) {
  return Object.fromEntries(Array.from(draws, (drawId) => [
    drawColumnKey(drawId),
    <div className="cell cell-money cell-side draw-amount-cell">
      {value(drawId)}
      {hasNote?.(drawId) ? <span className="draw-note-mark" role="img" aria-label="Has a note" title="Has a note" /> : null}
    </div>,
  ]));
}

export function ReadOnlyDrawAmount({ cents }: { cents: number | null }) {
  return cents === 0 ? <span className="draw-zero"><Money cents={0} /></span> : <Money cents={cents} />;
}

/**
 * A sheet row for the grid (what each cell shows, and the cells you can type in), and under a line or the add row
 * that holds a refused or unapplied value, a row of its own for the message and its Revert. The message runs across
 * that row's empty cells, so it never covers a neighbouring cell.
 */
export function sheetRowsFor(row: DrawSheetRow, context: RowContext): SheetRow[] {
  const one = sheetRowFor(row, context);
  const message = messageRowFor(row, context);
  return message ? [one, message] : [one];
}

function messageRowFor(row: DrawSheetRow, context: RowContext): SheetRow | null {
  const { draw, locked } = context;
  if (row.kind === 'add') {
    const { form } = context;
    const message = form.error ?? (contingencyFormPending(form) != null ? 'Not added yet' : null);
    if (!message) return null;
    return {
      key: `${row.key}:message`,
      className: `row-message${form.error ? ' is-refused' : ''}`,
      values: {},
      cells: { item: <div className="cell cell-main"><CellMessage onRevert={context.discard}>{message}</CellMessage></div> },
      fallback: null,
    };
  }
  if (row.kind !== 'line' || locked) return null;
  const line = row.line;
  const amountLocked = isHeldCarriedLineAmountLocked(context.book, draw.drawId, line.lineId);
  const amountDraft = liveDraft(context.drafts, draftKey('amount', draw.drawId, line.lineId), formatMoney(line.actualDrawCents));
  const percentDraft = liveDraft(context.drafts, draftKey('percent', draw.drawId, line.lineId), pctText(line.percentCompleteBps));
  const noteDraft = liveDraft(context.drafts, draftKey('note', draw.drawId, line.lineId), line.note ?? '');
  const stalePercent = !amountLocked && !percentDraft?.state && line.percentCompleteStale;
  const kinds = `${amountDraft?.error ? ' msg-amount' : ''}${percentDraft?.error ? ' msg-percent' : stalePercent ? ' msg-stale' : ''}${noteDraft?.error ? ' msg-note' : ''}`;
  if (!kinds) return null;
  return {
    key: `${row.key}:message`,
    className: `row-message${kinds}`,
    values: {},
    cells: { item: <LineMessageCell row={line} drawId={draw.drawId} busy={context.busy} amountLocked={amountLocked} apply={context.apply} /> },
    fallback: null,
  };
}

/** One sheet row for the grid: what each cell shows, and the cells you can type in. */
function sheetRowFor(row: DrawSheetRow, context: RowContext): SheetRow {
  const { draw, locked, amounts } = context;
  const selectedColumn = drawColumnKey(draw.drawId);
  const costPlusJob = context.book.pricing === 'cost_plus';
  if (row.kind === 'band') {
    return { key: row.key, className: row.className, values: {}, cells: { item: <div className="cell band-title">{row.name}</div> }, fallback: <strong>{row.name}</strong> };
  }
  if (row.kind === 'total') {
    const { totals } = row;
    const limit = costPlusJob && row.key !== 'whole-job' ? totals.billableCents ?? null : totals.leftCents;
    const selectedAmount = totals.amounts[draw.drawId] ?? 0;
    const detailAt = row.key === 'change-orders-total' ? row.label.indexOf(' (') : -1;
    const hasDetail = detailAt >= 0;
    return {
      key: row.key,
      className: row.className,
      values: {},
      cells: {
        item: (
          <div className={`cell cell-main${hasDetail ? ' draw-order-total' : ''}`} data-lines-total={row.key === 'total' ? selectedAmount : undefined}>
            <span className={hasDetail ? 'draw-order-total-title' : 'row-title'}>{hasDetail ? row.label.slice(0, detailAt) : row.label}</span>
            {hasDetail ? <span className="draw-order-total-detail">{row.label.slice(detailAt + 1)}</span> : null}
            {isBillingHeld(context.book) ? null : <span className="row-narrow">{costPlusJob ? 'Billable' : 'Left'} <Money cents={limit} /></span>}
          </div>
        ),
        approved: <div className="cell cell-money"><Money cents={totals.approvedCents} /></div>,
        prior: totals.priorCents === undefined ? null : <div className="cell cell-money"><Money cents={totals.priorCents} /></div>,
        ...drawAmountCells(amounts.keys(), (drawId) => <ReadOnlyDrawAmount cents={totals.amounts[drawId] ?? 0} />),
        left: <div className="cell cell-money"><Money cents={limit} /></div>,
        final: <div className="cell cell-money"><Money cents={totals.finalCents} /></div>,
        difference: <div className="cell cell-money"><Money cents={totals.differenceCents} /></div>,
      },
      fallback: <><strong>{row.label}</strong><span className="money">{sheetMoney(selectedAmount)}</span></>,
    };
  }
  if (row.kind === 'contingency') {
    const charge = row.row;
    const rowLocked = isHeldCarriedContingencyRowLocked(context.book, draw.drawId, charge.rowId);
    const label = `Contingency · ${charge.description}`;
    const meta = [row.lineLabel ? `For ${row.lineLabel}` : null, charge.costCode ? `Cost code ${charge.costCode}` : null].filter(Boolean).join(' · ');
    return {
      key: row.key,
      className: row.className,
      values: {},
      cells: {
        item: (
          <div className={`cell cell-main${row.indented ? ' cell-indent' : ''}`} data-row-id={charge.rowId} title={meta || undefined}>
            <button type="button" className="row-title row-open" onClick={() => context.open(row.key)}>{label}</button>
            {meta ? <span className="row-narrow">{meta}</span> : null}
          </div>
        ),
        approved: <div className="cell cell-money"><Money cents={null} /></div>,
        ...drawAmountCells(amounts.keys(), (drawId) => <Money cents={drawId === row.drawId ? charge.amountCents : null} />),
        left: <div className="cell cell-money"><Money cents={null} /></div>,
        final: <div className="cell cell-money"><Money cents={charge.amountCents} /></div>,
        difference: <div className="cell cell-money"><Money cents={charge.amountCents} /></div>,
        done: locked || row.drawId !== draw.drawId ? null : (
          <div className="cell">
            <button
              type="button"
              className="button button-plain draws-cell-button"
              aria-label={`Remove ${charge.description}`}
              disabled={context.busy || rowLocked}
              title={rowLocked ? messageForCode('carried_billing_held') : undefined}
              onClick={() => void context.apply({ type: 'remove_contingency_row', drawId: draw.drawId, rowId: charge.rowId })}
            >
              <Icon name="close" />
            </button>
          </div>
        ),
      },
      fallback: <><span>{label}</span><Money cents={row.drawId === draw.drawId ? charge.amountCents : null} /></>,
    };
  }
  if (row.kind === 'add') {
    const { form } = context;
    const typed = contingencyFormPending(form) != null;
    const state = form.error ? 'refused' : typed ? 'pending' : 'saved';
    const onEnter = (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') context.discard();
      else if (!context.busy) context.add();
    };
    // Add sits in the item cell's second line, as on the Change orders row, so a phone can tap it.
    // The wide sheet still shows it in Done. Two elements, so the phone copy is not the wide one.
    const addButton = (place: string) => (
      <button key={place} type="button" className="button button-plain draws-cell-button" disabled={context.busy} onClick={context.add}>Add</button>
    );
    return {
      key: row.key,
      className: row.className,
      values: {},
      cells: {
        item: (
          <div className="cell cell-main">
            <span className="cell-edit" data-cell-state={state}>
              <input aria-label="New Contingency charge" placeholder="New charge" value={form.description} onChange={(event) => context.editForm({ description: event.target.value })} onKeyDown={onEnter} />
            </span>
            <span className="row-narrow">
              {addButton('phone')}
              <button type="button" className="row-open" onClick={() => context.open(row.key)}>Line and cost code</button>
            </span>
          </div>
        ),
        [selectedColumn]: (
          <div className="cell cell-money cell-side">
            <span className="cell-edit" data-cell-state={state}>
              <input aria-label="New Contingency charge amount" inputMode="decimal" placeholder="Amount" value={form.amount} aria-invalid={form.error ? true : undefined} onChange={(event) => context.editForm({ amount: event.target.value })} onKeyDown={onEnter} />
            </span>
          </div>
        ),
        done: <div className="cell">{addButton('wide')}</div>,
      },
      fallback: null,
    };
  }
  if (row.kind !== 'line') throw new Error('Expected a Draw line');
  const line = row.line;
  const costPlusLine = line.pricing === 'cost_plus';
  const amountLocked = isHeldCarriedLineAmountLocked(context.book, draw.drawId, line.lineId);
  const billingLocked = locked || line.releasedCents != null || amountLocked;
  const finishHeld = isBillingHeld(context.book) && (line.transfersOnFinish || isCarriedClosedLine(context.book, line.lineId));
  const { finalCents, differenceCents } = lineFinish(line);
  const selectedAmount = amounts.get(draw.drawId)?.lines.get(line.lineId) ?? 0;
  return {
    key: row.key,
    className: row.className,
    values: {},
    editable: billingLocked ? (locked ? [] : ['note']) : editableDrawLineColumns(draw, costPlusLine || costPlusJob),
    cells: {
      item: <LineItemCell row={line} rowKey={row.key} drawId={draw.drawId} locked={locked} amountLocked={amountLocked} indented={row.indented} apply={context.apply} open={context.open} />,
      approved: <div className="cell cell-money"><Money cents={line.approvedCents} /></div>,
      prior: <div className="cell cell-money"><Money cents={line.priorBilledCents} /></div>,
      ...drawAmountCells(amounts.keys(), (drawId) => !billingLocked && drawId === draw.drawId
        ? <AmountCell key={drawId} row={line} rowKey={row.key} drawId={drawId} apply={context.apply} requestLineFinish={context.requestLineFinish} finishHeld={finishHeld} />
        : (() => {
          const cents = amounts.get(drawId)?.lines.get(line.lineId) ?? 0;
          const issued = cents === 0 ? context.book.draws.find((entry) => entry.drawId === drawId)?.issue : undefined;
          return issued
            ? <span className="visually-hidden">Not billed on Draw {issued.drawNumber}</span>
            : <ReadOnlyDrawAmount cents={cents} />;
        })(),
      (drawId) => drawId === draw.drawId && Boolean(line.note)),
      percent: (
        <div className="cell cell-money">
          {costPlusLine ? 'Cost+' : billingLocked ? (line.percentCompleteBps == null ? <span className="money-missing">—</span> : formatRate(line.percentCompleteBps)) : <PercentCell row={line} rowKey={row.key} drawId={draw.drawId} apply={context.apply} />}
        </div>
      ),
      note: <NoteCell rowKey={row.key} lineId={line.lineId} label={line.label} drawId={draw.drawId} saved={line.note ?? ''} locked={locked} apply={context.apply} />,
      left: <div className="cell cell-money"><Money cents={lineLimitCell(line, costPlusJob)} /></div>,
      final: <div className="cell cell-money"><Money cents={finalCents} /></div>,
      difference: <div className="cell cell-money"><Money cents={differenceCents} /></div>,
      done: (
        <div className="cell draws-done">
          <input
            type="checkbox"
            aria-label={line.transfersOnFinish ? `${line.done ? 'Reopen' : 'Finish'} ${line.label}` : `${line.label} done`}
            title={finishHeld ? messageForCode('carried_billing_held') : (line.transfersOnFinish ? (line.done ? 'Reopen line' : 'Line item finished') : undefined)}
            checked={line.done}
            disabled={locked || context.busy || finishHeld}
            onChange={(event) => {
              if (finishHeld) return;
              if (line.transfersOnFinish && context.requestLineFinish) context.requestLineFinish(line);
              else void context.apply({ type: 'mark_line_done', lineId: line.lineId, done: event.target.checked });
            }}
          />
        </div>
      ),
      suggested: <div className="cell cell-money">{line.done ? <span className="money-missing">Closed</span> : <Money cents={line.suggestedBillCents} />}</div>,
      status: <div className="cell cell-text">{line.status.tone === 'gray' && line.status.label === 'Not calculated'
        ? <span className="visually-hidden">Not figured</span> : <StatusWord row={line} />}</div>,
    },
    fallback: (
      <>
        <span>{line.label}</span>
        <StatusWord row={line} />
        <span className="money">{sheetMoney(selectedAmount)}</span>
      </>
    ),
  };
}

type LineCellProps = { row: DrawHelperRow; rowKey: string; drawId: string; apply: Apply };

type AmountChoice = DrawAmountInput | { kind: 'remainder' };
const percentChoices = [50, 60, 70, 80, 100];

function amountText(amount: AmountChoice) {
  if (amount.kind === 'amount') return formatMoney(amount.cents);
  if (amount.kind === 'percent') return formatRate(amount.bps);
  return amount.kind;
}

/** A line's This Draw and percent fields. Typed text lives in the screen's draft table, so it outlasts the row. */
function useLineFields({ row, drawId, apply }: Omit<LineCellProps, 'rowKey'>) {
  const amountKey = draftKey('amount', drawId, row.lineId);
  const percentKey = draftKey('percent', drawId, row.lineId);
  const amount = useDraftField(amountKey, formatMoney(row.actualDrawCents), (text) =>
    textState(text, formatMoney(row.actualDrawCents), (typed) => amountText(parseDrawAmount(typed))),
  );
  const percent = useDraftField(percentKey, pctText(row.percentCompleteBps), (text) =>
    text.trim() === '' ? null : textState(text, row.percentCompleteBps, (typed) => parsePercent(typed)),
  );
  // A refused amount stays in the box with its reason and blocks issue; it is never swapped for the old
  // value, and anything typed while a write is out stays pending.
  const commitAmount = (choice?: AmountChoice) =>
    amount.commit<AmountChoice>({
      parse: (typed) => choice ?? parseDrawAmount(typed),
      saved: { kind: 'amount', cents: row.actualDrawCents },
      toText: amountText,
      normalize: true,
      send: (value) => {
        const lineId = row.lineId;
        const options = { fieldKey: amountKey };
        switch (value.kind) {
          case 'amount': return apply({ type: 'set_line_amount', drawId, lineId, currentCents: value.cents }, options);
          case 'percent': return apply({ type: 'apply_percent_complete', drawId, lineId, percentCompleteBps: value.bps }, options);
          case 'remainder': return apply({ type: 'bill_remainder', drawId, lineId }, options);
        }
      },
    });
  const commitPercent = (force = false, send = apply) =>
    percent.commit({
      parse: (typed) => parsePercent(typed),
      saved: row.percentCompleteBps,
      toText: pctText,
      skip: (bps) => bps == null,
      force,
      send: (bps) => send({ type: 'apply_percent_complete', drawId, lineId: row.lineId, percentCompleteBps: bps ?? 0 }, { fieldKey: percentKey }),
    });
  return { amount, percent, commitAmount, commitPercent };
}

/** Close a line only after its current amount has been accepted. */
export async function finishDrawLine(commitAmount: () => Promise<boolean>, lineId: string, apply: Apply) {
  if (await commitAmount()) await apply({ type: 'mark_line_done', lineId, done: true });
}

function cellState(field: { error: string | null; state: PendingState | null }, flagged = false): 'saved' | 'pending' | 'refused' {
  return field.error ? 'refused' : field.state != null || flagged ? 'pending' : 'saved';
}

function AmountCell({ row, rowKey, drawId, apply, requestLineFinish, finishHeld = false }: LineCellProps & { requestLineFinish?: RowContext['requestLineFinish']; finishHeld?: boolean }) {
  const { amount, commitAmount } = useLineFields({ row, drawId, apply });
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const [expanded, setExpanded] = useState(false);

  function openMenu() {
    const popup = menu.current;
    if (!popup || popup.matches(':popover-open') || !root.current) return;
    const box = root.current.getBoundingClientRect();
    popup.showPopover();
    const left = Math.max(4, Math.min(box.right - popup.offsetWidth, window.innerWidth - popup.offsetWidth - 4));
    const top = box.bottom + popup.offsetHeight + 4 <= window.innerHeight ? box.bottom : Math.max(4, box.top - popup.offsetHeight);
    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;
    popup.querySelector('button')?.focus({ preventScroll: true });
  }

  function closeMenu() {
    const popup = menu.current;
    root.current?.querySelector('input')?.focus({ preventScroll: true });
    if (popup?.matches(':popover-open')) popup.hidePopover();
  }

  function choose(choice: AmountChoice) {
    closeMenu();
    void commitAmount(choice);
  }

  function finish() {
    closeMenu();
    if (row.transfersOnFinish && requestLineFinish) requestLineFinish(row);
    else void finishDrawLine(commitAmount, row.lineId, apply);
  }

  function menuKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
      return;
    }
    const items = [...event.currentTarget.querySelectorAll('button')];
    const index = items.findIndex((item) => item === event.target);
    const next = event.key === 'ArrowDown' ? (index + 1) % items.length
      : event.key === 'ArrowUp' ? (index + items.length - 1) % items.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : null;
    if (next !== null) {
      event.preventDefault();
      event.stopPropagation();
      items[next]?.focus({ preventScroll: true });
    }
  }

  return (
    <div
      className="draw-amount-editor"
      ref={root}
      onBlurCapture={(event) => {
        if (event.target instanceof HTMLInputElement && root.current?.contains(event.relatedTarget)) event.stopPropagation();
      }}
      onKeyDownCapture={(event) => {
        if (!row.done && event.altKey && event.key === 'ArrowDown') {
          event.preventDefault();
          event.stopPropagation();
          openMenu();
        }
      }}
    >
      <CellInput
        row={rowKey}
        column={drawColumnKey(drawId)}
        label={`This Draw for ${row.label}`}
        text={amount.text}
        saved={formatMoney(row.actualDrawCents)}
        state={cellState(amount)}
        onText={amount.type}
        onCommit={() => commitAmount()}
        onRevert={amount.discard}
      />
      {row.done ? null : <>
        <button type="button" className="button button-plain draw-amount-menu-button" aria-label={`Amount choices for ${row.label}`}
          aria-haspopup="menu" aria-controls={menuId} aria-expanded={expanded} tabIndex={-1}
          onClick={() => menu.current?.matches(':popover-open') ? closeMenu() : openMenu()}>
          <span aria-hidden="true">▾</span>
        </button>
        <div id={menuId} role="menu" aria-label={`Amount choices for ${row.label}`} className="draw-amount-menu" ref={menu}
          popover="auto" onToggle={(event) => setExpanded(event.newState === 'open')} onKeyDown={menuKeys}>
          <button type="button" role="menuitem" className="button button-plain" onClick={() => choose({ kind: 'remainder' })}>Remainder</button>
          {row.pricing === 'cost_plus' ? null : percentChoices.map((percent) => (
            <button type="button" role="menuitem" className="button button-plain" key={percent}
              onClick={() => choose({ kind: 'percent', bps: percent * 100 })}>{percent}%</button>
          ))}
          {!finishHeld && <button type="button" role="menuitem" className="button button-plain" onClick={finish}>{row.transfersOnFinish && requestLineFinish ? 'Line item finished' : 'Line finished'}</button>}
        </div>
      </>}
    </div>
  );
}

function PercentCell({ row, rowKey, drawId, apply }: LineCellProps) {
  const { percent, commitPercent } = useLineFields({ row, drawId, apply });
  return (
    <CellInput
      row={rowKey}
      column="percent"
      label={`Percent complete for ${row.label}`}
      inputMode="decimal"
      text={percent.text}
      saved={pctText(row.percentCompleteBps)}
      state={cellState(percent, row.percentCompleteStale)}
      onText={percent.type}
      onCommit={() => commitPercent()}
      onRevert={percent.discard}
    />
  );
}

export type NoteProps = { drawId: string; lineId: string; saved: string; locked: boolean; apply: Apply };

export function drawNoteProps(draw: Draw, lineId: string, locked: boolean, apply: Apply): NoteProps {
  return { drawId: draw.drawId, lineId, locked, apply, saved: draw.entries.find((entry) => entry.lineId === lineId)?.note ?? '' };
}

function useNoteField({ drawId, lineId, saved, apply }: Omit<NoteProps, 'locked'>) {
  const key = draftKey('note', drawId, lineId);
  const note = useDraftField(key, saved, (text) => text === saved ? null : 'dirty');
  const commit = () => note.commit({
    parse: (text) => text,
    saved,
    toText: (text) => text,
    send: (text) => apply({ type: 'set_line_note', drawId, lineId, note: text }, { fieldKey: key }),
  });
  return { note, commit };
}

export function NoteCell(props: NoteProps & { rowKey: string; label: string }) {
  const { note, commit } = useNoteField(props);
  return (
    <div className="cell cell-text draw-line-note">
      {props.locked ? <span title={props.saved}>{props.saved}</span> : (
        <CellInput row={props.rowKey} column="note" label={`Note for ${props.label}`}
          text={note.text} saved={props.saved} state={cellState(note)}
          onText={(text) => note.type(text.slice(0, maxLineNoteLength))} onCommit={commit} onRevert={note.discard} />
      )}
    </div>
  );
}

export function PanelNote(props: NoteProps) {
  const { note, commit } = useNoteField(props);
  return (
    <label className="helper-field">
      Note
      <input maxLength={maxLineNoteLength} value={props.locked ? props.saved : note.text} readOnly={props.locked}
        aria-invalid={!props.locked && note.error ? true : undefined}
        onChange={(event) => note.type(event.target.value)} onBlur={() => { if (!props.locked) void commit(); }}
        onKeyDown={(event) => {
          if (props.locked) return;
          if (event.key === 'Enter') { event.preventDefault(); void commit(); }
          if (event.key === 'Escape' && note.state) { event.stopPropagation(); note.discard(); }
        }} />
      {props.locked ? null : <FieldNote field={note} />}
    </label>
  );
}

export function NoteMessage(props: NoteProps) {
  const { note } = useNoteField(props);
  return note.error ? <CellMessage onRevert={note.discard}>{note.error}</CellMessage> : null;
}

/** The Item cell: the name (a tap opens the line in the pane), and on a phone the status word with any mark. */
function LineItemCell({ row, rowKey, drawId, locked, amountLocked = false, indented, apply, open }: LineCellProps & { locked: boolean; amountLocked?: boolean; indented?: boolean; open: (key: PaneKey) => void }) {
  const { amount, percent } = useLineFields({ row, drawId, apply });
  const { note } = useNoteField({ drawId, lineId: row.lineId, saved: row.note ?? '', apply });
  const amountState = locked ? null : amount.state;
  const flag = locked ? 'saved' : amount.error || percent.error || note.error ? 'refused'
    : amountState != null || percent.state != null || note.state != null || (!amountLocked && row.percentCompleteStale) ? 'pending' : 'saved';
  const allocation = row.releasedCents == null ? null
    : `Bid ${formatMoney(row.acceptedCents)} · Released ${formatMoney(row.releasedCents)}`;
  return (
    <div className={`cell cell-main${indented ? ' cell-indent' : ''}${row.releasedCents == null ? '' : ' draws-finished-item'}`} data-line-id={row.lineId}>
      <button type="button" className="row-title row-open" onClick={() => open(rowKey)}>{row.group && row.costCode ? `${row.costCode} — ` : ''}{row.label}</button>
      {allocation && <span className="draws-line-allocation" title={allocation}>{allocation}</span>}
      <span className="row-narrow">
        {flag === 'saved' ? <StatusWord row={row} /> : <span className="cell-flag" data-cell-state={flag}><StatusWord row={row} /></span>}
        {row.done ? ' · Closed' : ''}
      </span>
    </div>
  );
}

/** A line's refused amount or percent, or its out-of-date percent, with Revert or Recalculate, on its own row. */
function LineMessageCell({ row, drawId, busy, amountLocked = false, apply }: { row: DrawHelperRow; drawId: string; busy: boolean; amountLocked?: boolean; apply: Apply }) {
  const { amount, percent, commitPercent } = useLineFields({ row, drawId, apply });
  const stale = !amountLocked && !percent.error && percent.state == null && row.percentCompleteStale;
  const recalculateLabel = `Recalculate ${formatRate(row.percentCompleteBps)}`;
  const staleMessage = 'Out of date after a later Draw.';
  const target = {
    drawId, lineId: row.lineId, text: percent.text, percentCompleteBps: row.percentCompleteBps,
    ceilingCents: row.ceilingCents, priorBilledCents: row.priorBilledCents, message: percent.error ?? staleMessage,
  };
  const recalculate = async () => {
    let refusal: string | null = null;
    const accepted = await commitPercent(true, async (...args) => {
      refusal = await apply(...args);
      return refusal;
    });
    return refusal ?? accepted;
  };
  const choosePercent = useDrawsDeviceChoice(percent.error
    ? { kind: 'revert_percent', label: 'Revert', target, run: percent.discard }
    : stale && !busy ? { kind: 'recalculate_percent', label: recalculateLabel, target, run: recalculate }
      : null);
  return (
    <div className="cell cell-main" data-message-for={row.lineId}>
      {amount.error ? <CellMessage onRevert={amount.discard}>{amount.error}</CellMessage> : null}
      {percent.error ? <CellMessage onRevert={choosePercent}>{percent.error}</CellMessage> : null}
      <NoteMessage drawId={drawId} lineId={row.lineId} saved={row.note ?? ''} locked={false} apply={apply} />
      {stale ? (
        <span className="cell-message" role="alert">
          <span className="cell-message-text">{staleMessage}</span>
          <button type="button" className="cell-message-revert" disabled={busy} onClick={choosePercent}>
            {recalculateLabel}
          </button>
        </span>
      ) : null}
    </div>
  );
}

/** On a phone the pane carries the rest of the line: Approved, Prior, percent complete, Left and Done. */
export function LineFields({ row, drawId, locked, busy, apply, costPlusJob, requestLineFinish, finishHeld = false, amountLocked = false }: { row: DrawHelperRow; drawId: string; locked: boolean; busy: boolean; apply: Apply; costPlusJob: boolean; requestLineFinish: RowContext['requestLineFinish']; finishHeld?: boolean; amountLocked?: boolean }) {
  const { percent, commitPercent } = useLineFields({ row, drawId, apply });
  return (
    <>
      <h3>Line</h3>
      <dl className="helper-rows">
        <div>
          <dt>{costPlusJob ? 'Estimate' : 'Approved'}</dt>
          <dd><Money cents={row.approvedCents} /></dd>
        </div>
        <div>
          <dt>Prior</dt>
          <dd><Money cents={row.priorBilledCents} /></dd>
        </div>
        <div>
          <dt>{costPlusJob ? 'Billable' : 'Left'}</dt>
          <dd><Money cents={lineLimitCell(row, costPlusJob)} /></dd>
        </div>
        {!costPlusJob && row.pricing === 'cost_plus' ? <div><dt>%</dt><dd>Cost+</dd></div> : null}
      </dl>
      <div className="helper-fields">
        {locked || row.releasedCents != null || amountLocked || costPlusJob || row.pricing === 'cost_plus' ? null : (
          <label className="helper-field">
            % complete
            <input
              inputMode="decimal"
              value={percent.text}
              aria-invalid={percent.error ? true : undefined}
              onChange={(event) => percent.type(event.target.value)}
              onBlur={() => void commitPercent()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void commitPercent();
              }}
            />
            <FieldNote field={percent} />
          </label>
        )}
        {row.transfersOnFinish && requestLineFinish ? (
          !locked && !finishHeld && <button type="button" className="button" disabled={busy} onClick={() => requestLineFinish(row)}>{row.done ? 'Reopen line' : 'Line item finished'}</button>
        ) : <label className="helper-check">
          <input type="checkbox" checked={row.done} disabled={locked || busy || finishHeld} title={finishHeld ? messageForCode('carried_billing_held') : undefined} onChange={(event) => void apply({ type: 'mark_line_done', lineId: row.lineId, done: event.target.checked })} />
          Done
        </label>}
      </div>
    </>
  );
}
