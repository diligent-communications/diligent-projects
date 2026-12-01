/**
 * Accept estimate: a header action on Estimate that opens a small dialog for the Contingency amount, then a confirm
 * step. It sends `estimate.accept`, which builds the Draw book from the estimate saved on the local API. Contingency
 * is entered by hand and may be left empty (not funded yet).
 */
import { useEffect, useRef, useState } from 'react';
import { newRequestId } from '../draws/client.ts';
import { acceptEstimate } from '../draws/http-transport.ts';
import { formatMoney, parseMoney } from '../draws/model.ts';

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
export function AcceptEstimateAction({ jobId, blocked, estimateRevision, existingContingency, onAccepted }: {
  jobId: string;
  blocked: string | null;
  estimateRevision: number | null;
  existingContingency?: number | null;
  onAccepted: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [contingency, setContingency] = useState('');
  const [step, setStep] = useState<'amount' | 'confirm'>('amount');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One request ID per attempt, kept across a retry of the same values so a lost answer cannot accept twice.
  const [requestId, setRequestId] = useState(() => newRequestId('accept'));

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
  }, [open]);

  const cents = existingContingency === undefined ? contingencyCents(contingency) : existingContingency;

  function next() {
    if (cents === 'invalid') {
      setError('Enter the Contingency amount in dollars and cents, like 5000.00, or leave it empty.');
      return;
    }
    setError(null);
    setStep('confirm');
  }

  async function accept() {
    if (cents === 'invalid' || estimateRevision === null) return;
    setBusy(true);
    setError(null);
    const outcome = await acceptEstimate(jobId, requestId, cents, estimateRevision);
    setBusy(false);
    if (outcome.ok) {
      setOpen(false);
      onAccepted();
      return;
    }
    if (outcome.code !== 'server_unreachable') setRequestId(newRequestId('accept'));
    setError(outcome.message);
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
            existingContingency !== undefined ? <p>Contingency {formatMoney(existingContingency)}</p> : <label className="helper-field">
              Contingency
              <input aria-label="Approved Contingency" inputMode="decimal" autoComplete="off" value={contingency} onChange={(event) => {
                setContingency(event.target.value);
                setRequestId(newRequestId('accept'));
              }} placeholder="0.00" autoFocus />
            </label>
          ) : (
            <p data-accept-confirm="">Accept with {cents === null ? 'no Contingency' : `Contingency ${formatMoney(cents === 'invalid' ? null : cents)}`}?</p>
          )}
          {error ? <p className="field-error" role="alert">{error}</p> : null}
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
