/**
 * Accept estimate: a header action on Estimate that opens a dialog for pricing and Contingency, then a confirm
 * step. It sends `estimate.accept`, which builds the Draw book from the estimate saved on the local API. Contingency
 * is entered by hand and may be left empty (not funded yet).
 */
import { useEffect, useRef, useState } from 'react';
import { newRequestId } from '../draws/client.ts';
import { acceptEstimate } from '../draws/http-transport.ts';
import { formatMoney, parseMoney, type DrawBook, type DrawPricing } from '../draws/model.ts';

type EstimateLineChoice = { lineId: string; name: string; itemId?: string };

/** The Contingency text as cents, null for empty, or 'invalid'. */
export function contingencyCents(text: string): number | null | 'invalid' {
  try {
    return parseMoney(text);
  } catch {
    return 'invalid';
  }
}

/**
 * The header's Accept estimate button and its dialog. `blocked` says why the estimate cannot be accepted yet (unsaved
 * edits must reach the local API first); the button is off then, with the reason as its title.
 */
export function AcceptEstimateAction({ jobId, blocked, estimateRevision, lines, groupedItems = [], existingBook, onAccepted }: {
  jobId: string;
  blocked: string | null;
  estimateRevision: number | null;
  lines: readonly EstimateLineChoice[];
  groupedItems?: readonly { itemId: string }[];
  existingBook?: DrawBook;
  onAccepted: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [contingency, setContingency] = useState('');
  const [pricing, setPricing] = useState<DrawPricing>('fixed_price');
  const [selected, setSelected] = useState<string[]>([]);
  const [step, setStep] = useState<'amount' | 'confirm'>('amount');
  const [error, setError] = useState<{ message: string; lineId?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // One request ID per attempt, kept across a retry of the same values so a lost answer cannot accept twice.
  const [requestId, setRequestId] = useState(() => newRequestId('accept'));

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
  }, [open]);

  const cents = existingBook ? existingBook.contingency.fundedCents : contingencyCents(contingency);
  const groupedIds = new Set(groupedItems.map((item) => item.itemId));
  const eligibleLines = lines.filter((line) => line.itemId === undefined || !groupedIds.has(line.itemId));
  const acceptedPricing = existingBook?.pricing ?? (existingBook || groupedIds.size ? 'fixed_price' : pricing);
  const pricingLabel = acceptedPricing === 'cost_plus' ? 'Cost-Plus' : 'Fixed-Price';
  const selectedLines = acceptedPricing === 'fixed_price'
    ? existingBook
      ? existingBook.lines.filter((line) => !line.changeOrderId && line.pricing === 'cost_plus').map((line) => ({ lineId: line.lineId, name: line.label }))
      : eligibleLines.filter((line) => selected.includes(line.lineId))
    : [];
  const costPlusLineIds = selectedLines.map((line) => line.lineId);

  function next() {
    if (cents === 'invalid') {
      setError({ message: 'Enter the Contingency amount in dollars and cents, like 5000.00, or leave it empty.' });
      return;
    }
    setError(null);
    setStep('confirm');
  }

  async function accept() {
    if (busy || blocked !== null || cents === 'invalid' || estimateRevision === null) return;
    setBusy(true);
    setError(null);
    const outcome = await acceptEstimate(jobId, requestId, cents, estimateRevision, existingBook ? undefined : { pricing: acceptedPricing, costPlusLineIds });
    setBusy(false);
    if (outcome.ok) {
      setOpen(false);
      setStep('amount');
      setRequestId(newRequestId('accept'));
      onAccepted();
      return;
    }
    if (outcome.code !== 'server_unreachable') setRequestId(newRequestId('accept'));
    setError(outcome);
  }

  function close() {
    if (busy) return;
    setOpen(false);
    setStep('amount');
    setError(null);
  }

  return (
    <>
      <button type="button" className="button button-main" disabled={blocked !== null} title={blocked ?? undefined} onClick={() => setOpen(true)}>Accept estimate</button>
      <dialog ref={dialog} className="accept-dialog no-print" aria-labelledby="accept-dialog-title" onCancel={(event) => { event.preventDefault(); close(); }}>
        <form method="dialog" onSubmit={(event) => {
          event.preventDefault();
          if (step === 'amount') next();
          else void accept();
        }}>
          <h2 id="accept-dialog-title">Accept estimate</h2>
          {step === 'amount' ? (
            <>
              {existingBook ? <p>Pricing · {pricingLabel}</p> : (
                <label className="helper-field">
                  Pricing
                  <select value={acceptedPricing} onChange={(event) => {
                    setPricing(event.target.value === 'cost_plus' ? 'cost_plus' : 'fixed_price');
                    setRequestId(newRequestId('accept'));
                  }}>
                    <option value="fixed_price">Fixed-Price</option>
                    <option value="cost_plus" disabled={groupedIds.size > 0}>Cost-Plus</option>
                  </select>
                </label>
              )}
              {existingBook ? <p>Contingency {formatMoney(existingBook.contingency.fundedCents) || 'not funded'}</p> : (
                <label className="helper-field">
                  Contingency
                  <input aria-label="Approved Contingency" inputMode="decimal" autoComplete="off" value={contingency} onChange={(event) => {
                    setContingency(event.target.value);
                    setRequestId(newRequestId('accept'));
                  }} placeholder="0.00" />
                </label>
              )}
              {acceptedPricing === 'fixed_price' && (existingBook ? selectedLines.length > 0 : eligibleLines.length > 0) ? (
                <fieldset className="accept-line-choices">
                  <legend>Cost-Plus lines</legend>
                  {(existingBook ? selectedLines : eligibleLines).map((line) => existingBook ? (
                    <p key={line.lineId}>{line.name}</p>
                  ) : (
                    <label key={line.lineId} className="helper-check">
                      <input type="checkbox" checked={costPlusLineIds.includes(line.lineId)} onChange={(event) => {
                        const checked = event.target.checked;
                        setSelected((current) => checked ? [...current, line.lineId] : current.filter((id) => id !== line.lineId));
                        setRequestId(newRequestId('accept'));
                      }} />
                      {line.name}
                    </label>
                  ))}
                </fieldset>
              ) : null}
            </>
          ) : (
            <p data-accept-confirm="">Accept as {pricingLabel} with {cents === null ? 'no Contingency' : `Contingency ${formatMoney(cents === 'invalid' ? null : cents)}`}{selectedLines.length ? ` and ${selectedLines.length} Cost-Plus ${selectedLines.length === 1 ? 'line' : 'lines'}` : ''}?</p>
          )}
          {error ? <p className="field-error" role="alert" data-line-id={error.lineId}>{error.message}</p> : null}
          <div className="dialog-actions">
            {step === 'amount' ? (
              <>
                <button type="button" className="button" onClick={close}>Cancel</button>
                <button type="submit" className="button button-main">Continue</button>
              </>
            ) : (
              <>
                <button type="button" className="button" onClick={() => setStep('amount')} disabled={busy}>Back</button>
                <button type="submit" className="button button-main" disabled={busy}>{busy ? 'Accepting...' : 'Accept estimate'}</button>
              </>
            )}
          </div>
        </form>
      </dialog>
    </>
  );
}
