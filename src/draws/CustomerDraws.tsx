import { useEffect, useRef, useState } from 'react';
import { FormDialog } from '../shell/FormDialog.tsx';
import { displayDate } from '../ui/display-date.ts';
import { newRequestId } from './client.ts';
import { customerDrawsActive, customerDrawSources, maxCustomerDrawDescriptionLength, validateCustomerDrawPurchase, type CustomerDrawCommand, type RecordCustomerDraw } from './customer-draws.ts';
import type { Apply } from './draws-screen-shared.ts';
import { customerDrawUsage } from './engine.ts';
import {
  allCustomerDrawCapabilities,
  customerDrawBothUnavailableMessage,
  customerDrawRecordUnavailableMessage,
  customerDrawReverseUnavailableMessage,
  type CustomerDrawCapabilities,
} from './host-capabilities.ts';
import { DrawsError, errorMessage, formatMoney, isBillingHeld, localBusinessDate, parseMoney, type DrawBook } from './model.ts';

type PurchaseForm = {
  customerDrawId: string;
  sourceLineId: string | null;
  amount: string;
  description: string;
  date: string;
};

type Review = { command: CustomerDrawCommand; sourceLabel: string; description: string; date: string; requestId: string };

export function CustomerDraws({ book, revision, owner, blocked, busy, apply, visible, queuedPurchase, capabilities = allCustomerDrawCapabilities }: {
  book: DrawBook; revision: number; owner: boolean; blocked?: string; busy: boolean; apply: Apply; visible: boolean;
  queuedPurchase?: RecordCustomerDraw;
  capabilities?: CustomerDrawCapabilities;
}) {
  const [form, setForm] = useState<PurchaseForm | null>(() => queuedPurchase ? {
    customerDrawId: queuedPurchase.customerDrawId, sourceLineId: queuedPurchase.sourceLineId,
    amount: formatMoney(queuedPurchase.amountCents), description: queuedPurchase.description, date: queuedPurchase.date,
  } : null);
  const [editing, setEditing] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [submittedId, setSubmittedId] = useState<string | null>(queuedPurchase?.customerDrawId ?? null);
  const [error, setError] = useState<string | null>(null);
  const selector = useRef<HTMLSelectElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusBack = useRef<HTMLElement | null>(null);
  const held = isBillingHeld(book);
  const { canRecord, canReverse } = capabilities;
  const entries = book.customerDraws ?? [];
  const hasReversibleEntry = entries.some((entry) => !entry.reversal);
  const sources = customerDrawSources(book);
  const source = sources.find(({ sourceLineId }) => sourceLineId === form?.sourceLineId);
  const stale = review != null && review.command.confirmedRevision !== revision;
  const purchaseSaved = submittedId !== null && entries.some((entry) => entry.customerDrawId === submittedId);

  useEffect(() => {
    if (purchaseSaved) {
      setSubmittedId(null);
      setForm(null);
    }
  }, [purchaseSaved]);

  useEffect(() => {
    if (!canRecord && editing) setEditing(false);
  }, [canRecord, editing]);

  useEffect(() => {
    if (!review) return;
    if ((review.command.type === 'record_customer_draw' && !canRecord)
      || (review.command.type === 'reverse_customer_draw' && !canReverse)) {
      setReview(null);
    }
  }, [canRecord, canReverse, review]);

  const dialogOpen = editing || review !== null;
  useEffect(() => {
    if (dialogOpen || blocked || busy || focusBack.current === null) return;
    const previous = focusBack.current;
    focusBack.current = null;
    if (document.activeElement !== document.body && document.activeElement !== previous) return;
    if (previous.isConnected && !previous.matches(':disabled')) previous.focus();
    else (selector.current ?? heading.current)?.focus();
  }, [blocked, busy, dialogOpen]);

  if (!visible || (!customerDrawsActive(book) && entries.length === 0)) return null;

  function close() {
    setReview(null);
    setEditing(false);
    setError(null);
  }

  function cancelPurchase() {
    setForm(null);
    setSubmittedId(null);
    close();
  }

  function edit(values: Partial<PurchaseForm>) {
    if (form) setForm({ ...form, ...values });
    setError(null);
  }

  function reviewPurchase() {
    if (!form || blocked || !owner) return;
    if (!canRecord) {
      setError(customerDrawRecordUnavailableMessage);
      return;
    }
    try {
      const amountCents = parseMoney(form.amount);
      validateCustomerDrawPurchase(amountCents, form.description, form.date);
      if (!source) throw new DrawsError('customer_draw_source_ineligible');
      if (amountCents > source.availableCents) throw new DrawsError('customer_draw_limit');
      setError(null);
      setReview({
        command: { type: 'record_customer_draw', customerDrawId: form.customerDrawId, sourceLineId: form.sourceLineId,
          amountCents, description: form.description.trim(), date: form.date, confirmedAvailableCents: source.availableCents, confirmedRevision: revision },
        sourceLabel: source.label, description: form.description.trim(), date: form.date, requestId: newRequestId('customer-draw-save'),
      });
      setEditing(false);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  async function confirm() {
    if (!review || stale || blocked || busy || !owner) return;
    if (review.command.type === 'record_customer_draw' && !canRecord) {
      setError(customerDrawRecordUnavailableMessage);
      return;
    }
    if (review.command.type === 'reverse_customer_draw' && !canReverse) {
      setError(customerDrawReverseUnavailableMessage);
      return;
    }
    const message = await apply(review.command, { requestId: review.requestId });
    if (message) {
      setError(message);
      return;
    }
    if (review.command.type === 'record_customer_draw') setSubmittedId(review.command.customerDrawId);
    close();
  }

  const isRecord = review?.command.type === 'record_customer_draw';
  const reviewAmount = review?.command.type === 'record_customer_draw' ? review.command.amountCents : review?.command.confirmedCents;

  const recordUnavailable = owner && sources.length > 0 && !canRecord;
  const reverseUnavailable = owner && !held && hasReversibleEntry && !canReverse;
  const unavailableNote = recordUnavailable && reverseUnavailable
    ? customerDrawBothUnavailableMessage
    : recordUnavailable
      ? customerDrawRecordUnavailableMessage
      : reverseUnavailable
        ? customerDrawReverseUnavailableMessage
        : null;

  return <section className="customer-draws no-print" aria-label="Customer draws">
    <div className="customer-draws-toolbar">
      <h2 ref={heading} tabIndex={-1}>Customer draws</h2>
      <span>Used <strong>{formatMoney(customerDrawUsage(book))}</strong></span>
      {owner && canRecord && sources.length > 0 && <select ref={selector} className="button" aria-label="Add customer draw from"
        value="" disabled={busy || Boolean(blocked)} title={blocked} onChange={(event) => {
          const selected = sources.find(({ sourceLineId }) => (sourceLineId ?? '') === event.currentTarget.value.slice(1));
          if (!selected) return;
          focusBack.current = event.currentTarget;
          setForm({ customerDrawId: newRequestId('customer-draw'), sourceLineId: selected.sourceLineId, amount: '', description: '', date: localBusinessDate(new Date()) });
          setSubmittedId(null);
          setError(null);
          setEditing(true);
        }}>
        <option value="" disabled>Add customer draw from…</option>
        {sources.map((item) => <option key={item.sourceLineId ?? ''} value={`:${item.sourceLineId ?? ''}`}>{item.label} · {formatMoney(item.availableCents)} available</option>)}
      </select>}
      {owner && canRecord && !held && form && !purchaseSaved && !dialogOpen && !blocked && <button type="button" className="button" onClick={(event) => {
        focusBack.current = event.currentTarget;
        setEditing(true);
      }}>Continue customer draw</button>}
      {unavailableNote && <span className="draws-meta" data-customer-draws-unavailable="">{unavailableNote}</span>}
    </div>
    {entries.length > 0 && <ul className="customer-draws-entries" aria-label="Customer draw history">
      {entries.map((entry) => <li key={entry.customerDrawId}>
        <strong>{formatMoney(entry.amountCents)}</strong> <span>{entry.sourceLabel}</span> <span>{entry.description}</span>
        <time dateTime={entry.date}>{displayDate(entry.date)}</time>
        {entry.reversal ? <span>Reversed {displayDate(entry.reversal.at)}</span> : owner && !held && canReverse && <button type="button"
          className="button" disabled={busy || Boolean(blocked)} title={blocked} aria-label={`Reverse ${entry.description}`} onClick={(event) => {
            focusBack.current = event.currentTarget;
            setError(null);
            setReview({ command: { type: 'reverse_customer_draw', customerDrawId: entry.customerDrawId,
              confirmedRevision: revision, confirmedCents: entry.amountCents }, sourceLabel: entry.sourceLabel,
            description: entry.description, date: entry.date, requestId: newRequestId('customer-draw-reverse') });
          }}>Reverse</button>}
      </li>)}
    </ul>}
    {editing && form && <FormDialog title="Add customer draw" onClose={cancelPurchase} onSubmit={reviewPurchase} actions={<>
      <button type="button" className="button" onClick={cancelPurchase}>Cancel</button>
      <button type="submit" className="button button-main" disabled={Boolean(blocked)}>Review</button>
    </>}>
      <label>Source <select value={`:${form.sourceLineId ?? ''}`} onChange={(event) => {
        const selected = sources.find((item) => `:${item.sourceLineId ?? ''}` === event.currentTarget.value);
        if (selected) edit({ sourceLineId: selected.sourceLineId });
      }}>
        {!source && <option value={`:${form.sourceLineId ?? ''}`} disabled>Source unavailable</option>}
        {sources.map((item) => <option key={item.sourceLineId ?? ''} value={`:${item.sourceLineId ?? ''}`}>{item.label}</option>)}
      </select></label>
      {source && <p>{formatMoney(source.availableCents)} available after saved Draws and customer draws</p>}
      <label>Amount <input autoFocus inputMode="decimal" value={form.amount} onChange={(event) => edit({ amount: event.currentTarget.value })} /></label>
      <label>Description <input maxLength={maxCustomerDrawDescriptionLength} value={form.description} onChange={(event) => edit({ description: event.currentTarget.value })} /></label>
      <label>Date <input type="date" value={form.date} onInput={(event) => edit({ date: event.currentTarget.value })} /></label>
      {(error || blocked) && <p role="alert">{error ?? blocked}</p>}
    </FormDialog>}
    {review && <FormDialog title={isRecord ? 'Confirm customer draw' : 'Reverse customer draw'} pending={busy} onClose={close} onSubmit={() => void confirm()} actions={<>
      <button type="button" className="button" autoFocus disabled={busy} onClick={() => {
        close();
        if (isRecord) setEditing(true);
      }}>{isRecord ? 'Back' : 'Cancel'}</button>
      <button type="submit" className="button button-main" disabled={busy || stale || Boolean(blocked)}>{isRecord ? 'Record customer draw' : 'Reverse customer draw'}</button>
    </>}>
      <p><strong>{formatMoney(reviewAmount ?? 0)}</strong> {isRecord ? 'from' : 'back to'} {review.sourceLabel}</p>
      <p>{review.description} · {displayDate(review.date)}</p>
      {review.command.type === 'record_customer_draw' && <p>{formatMoney(review.command.confirmedAvailableCents)} available before this purchase</p>}
      {(error || stale || blocked) && <p role="alert">{error ?? (stale ? 'Draws changed. Review the saved balance before confirming again.' : blocked)}</p>}
    </FormDialog>}
  </section>;
}
