/**
 * Jobs: the list of jobs on the grid. One row today, the app's one synthetic job. Pure, so the rows can be tested
 * without a browser.
 */
import type { SheetColumn, SheetRow } from '../grid/SheetGrid.tsx';
import { jobHref } from '../shell/routes.ts';

export type JobListEntry = {
  jobId: string;
  /** Null while the job's record has not been read in this browser. */
  customerName: string | null;
  siteLabel: string | null;
  /** Prospect until the estimate is accepted; null when the local API could not say. */
  stage: 'prospect' | 'accepted' | null;
};

/** Job, customer, site, stage. On a phone it is two columns: the job on two lines, and its stage. */
export const jobColumns: SheetColumn[] = [
  { key: 'job', title: 'Job', type: 'text', width: 160 },
  { key: 'customer', title: 'Customer', type: 'text', width: 240 },
  { key: 'site', title: 'Site', type: 'text', width: 320, grow: true },
  { key: 'stage', title: 'Stage', type: 'text', width: 128 },
];

export const jobNarrow = { main: 'job', side: 'stage', sideWidth: 112 };

const stageWords = { prospect: 'Prospect', accepted: 'Accepted' } as const;

export function stageText(stage: JobListEntry['stage']): string | null {
  return stage === null ? null : stageWords[stage];
}

/** One grid row per job. Missing details are a muted dash, never an empty cell that reads as blank on purpose. */
export function jobRows(jobs: readonly JobListEntry[], onOpen: (jobId: string) => void): SheetRow[] {
  return jobs.map((job) => {
    const customer = job.customerName?.trim() || null;
    const site = job.siteLabel?.trim() || null;
    const stage = stageText(job.stage);
    const dash = <span className="money-missing">—</span>;
    const open = (event: { preventDefault(): void }) => {
      event.preventDefault();
      onOpen(job.jobId);
    };
    return {
      key: job.jobId,
      className: 'jobs-list-row',
      values: { job: job.jobId, customer, site, stage },
      cells: {
        job: (
          <div className="cell cell-main">
            <a className="row-title" href={jobHref(job.jobId)} onClick={open}>{job.jobId}{customer ? <span className="row-narrow-inline"> · {customer}</span> : null}</a>
            {site ? <span className="row-narrow">{site}</span> : null}
          </div>
        ),
        customer: <div className="cell cell-text">{customer ? <span>{customer}</span> : dash}</div>,
        site: <div className="cell cell-text">{site ? <span>{site}</span> : dash}</div>,
        stage: <div className="cell cell-text cell-side">{stage ? <span>{stage}</span> : dash}</div>,
      },
      fallback: (
        <>
          <a href={jobHref(job.jobId)} onClick={open}>{job.jobId}</a>
          <span>{customer ?? '—'}</span>
          <span>{site ?? '—'}</span>
          <span>{stage ?? '—'}</span>
        </>
      ),
    };
  });
}
