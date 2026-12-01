/**
 * Draws inside the job shell. `DrawsRoute` shows the job's Draw book through the shared catalog; a job whose estimate
 * is not accepted is still a Prospect and gets a pointer to the Estimate's Accept action instead (the header's
 * Accept estimate, src/ui/AcceptEstimateDialog.tsx).
 */
import { useMemo } from 'react';
import { DrawsScreen } from './DrawsScreen.tsx';
import { drawsBillingReads, drawsScreenHooks, type DrawsStanding } from './http-transport.ts';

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
