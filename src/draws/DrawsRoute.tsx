/**
 * Draws inside the job shell. `DrawsRoute` shows the job's Draw book through the shared catalog; a job whose estimate
 * is not accepted is still a Prospect and gets a pointer to the Estimate's Accept action instead.
 * `AcceptEstimatePanel` is that action: it sends `estimate.accept`, which builds the Draw book from the saved estimate.
 */
import { useMemo, useState } from 'react';
import { newRequestId } from './client.ts';
import { DrawsScreen } from './DrawsScreen.tsx';
import { parseMoney } from './model.ts';
import { acceptEstimate, drawsBillingReads, drawsScreenHooks, type DrawsStanding } from './http-transport.ts';

export function DrawsRoute({ jobId, standing, onReload, drawId = null }: { jobId: string; standing: DrawsStanding | null; onReload: () => void; drawId?: string | null }) {
  const hooks = useMemo(() => drawsScreenHooks(jobId), [jobId]);
  const billing = useMemo(() => drawsBillingReads(jobId), [jobId]);
  if (!standing) return <p className="save-status" role="status">Opening Draws...</p>;
  if (standing.kind === 'unknown') {
    return (
      <section className="job-form">
        <h1>Draws</h1>
        <p className="field-error" role="alert">{standing.message}</p>
        <div className="job-actions"><button type="button" onClick={onReload}>Try again</button></div>
      </section>
    );
  }
  if (standing.kind === 'prospect') {
    return (
      <section className="job-form">
        <h1>Draws</h1>
        <p>This job is still a Prospect. Accept its estimate to open the Draw book.</p>
        <p><a href={`#/job/${jobId}/estimate`}>Go to the estimate</a></p>
      </section>
    );
  }
  return (
    <DrawsScreen
      book={standing.state.book}
      baseRevision={standing.state.revision}
      invoices={standing.state.invoices}
      billing={billing}
      initialDrawId={drawId}
      actor={{ kind: 'person' }}
      onCommand={hooks.onCommand}
      onReload={hooks.onReload}
      onReadBillDocument={hooks.onReadBillDocument}
    />
  );
}

/**
 * Accept the estimate. The server accepts the saved estimate, so unsaved edits must reach the local API first;
 * `blocked` says why the button is off. Contingency is entered by hand and may be left empty (not funded yet).
 */
export function AcceptEstimatePanel({ jobId, blocked, onAccepted }: { jobId: string; blocked: string | null; onAccepted: () => void }) {
  const [contingency, setContingency] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One request ID per attempt, kept across a retry of the same values so a lost answer cannot accept twice.
  const [requestId, setRequestId] = useState(() => newRequestId('accept'));

  async function accept() {
    const text = contingency.trim();
    const cents = text === '' ? null : parseMoney(text);
    if (text !== '' && cents === null) {
      setError('Enter the Contingency amount in dollars and cents, like 5000.00, or leave it empty.');
      return;
    }
    setBusy(true);
    setError(null);
    const outcome = await acceptEstimate(jobId, requestId, cents);
    setBusy(false);
    if (outcome.ok) {
      onAccepted();
      return;
    }
    if (outcome.code !== 'server_unreachable') setRequestId(newRequestId('accept'));
    setError(outcome.message);
  }

  return (
    <section className="job-form no-print accept-estimate" aria-label="Accept estimate">
      <h2>Accept estimate</h2>
      <p>Accepting opens the Draw book. Each estimate line's amount becomes its billing limit across every Draw.</p>
      <label>
        Approved Contingency (optional)
        <input aria-label="Approved Contingency" inputMode="decimal" value={contingency} onChange={(event) => setContingency(event.target.value)} placeholder="0.00" />
      </label>
      {blocked ? <p className="save-status" role="status">{blocked}</p> : null}
      {error ? <p className="field-error" role="alert">{error}</p> : null}
      <div className="job-actions">
        <button type="button" onClick={() => void accept()} disabled={busy || blocked !== null}>{busy ? 'Accepting...' : 'Accept estimate'}</button>
      </div>
    </section>
  );
}
