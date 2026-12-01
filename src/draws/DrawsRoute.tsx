/**
 * Draws inside the job shell. `DrawsRoute` shows the job's Draw book through the shared catalog; a job whose estimate
 * is not accepted is still a Prospect and gets a pointer to the Estimate's Accept action instead (the header's
 * Accept estimate, src/ui/AcceptEstimateDialog.tsx).
 */
import { ViewHead } from '../shell/AppShell.tsx';
import { DrawsWorkspace } from './DrawsWorkspace.tsx';
import type { DrawsStanding } from './http-transport.ts';

export function DrawsRoute({ jobId, standing, onReload, drawId = null }: { jobId: string; standing: DrawsStanding | null; onReload: () => void; drawId?: string | null }) {
  if (!standing) return <><ViewHead title="Draws" /><p className="page-state" role="status">Opening Draws…</p></>;
  if (standing.kind === 'unknown') {
    return (
      <>
        <ViewHead title="Draws" />
        <div className="sheet-alert" role="alert">
          <span>{standing.message}</span>
          <button type="button" className="button" onClick={onReload}>Try again</button>
        </div>
      </>
    );
  }
  if (standing.kind === 'prospect') {
    return (
      <>
        <ViewHead title="Draws" />
        <p className="page-state">Accept the estimate to open Draws. <a href={`#/job/${jobId}/estimate`}>Go to the estimate</a></p>
      </>
    );
  }
  return <DrawsWorkspace key={jobId} jobId={jobId} base={standing.state} source={standing.source} initialDrawId={drawId} />;
}
