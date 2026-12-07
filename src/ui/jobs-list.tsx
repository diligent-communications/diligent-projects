/**
 * Jobs: the shared grid's columns and rows.
 */
import type { SheetColumn, SheetRow } from '../grid/SheetGrid.tsx';
import { jobHref } from '../shell/routes.ts';
import type { JobListEntry } from '../jobs/list.ts';

/** Job, customer, site, stage. On a phone it is two columns: the job on two lines, and its stage. */
export const jobColumns: SheetColumn[] = [
  { key: 'job', title: 'Job', type: 'text', width: 160 },
  { key: 'customer', title: 'Customer', type: 'text', width: 280, minWidth: 280, maxWidth: 420, shrink: 1, fitText: true },
  { key: 'site', title: 'Site', type: 'text', width: 100, grow: true },
  { key: 'stage', title: 'Stage', type: 'text', width: 128 },
];

// "Accepted" and "Warranty", the longest stages, plus the cell's horizontal padding.
export const jobNarrow = { main: 'job', side: 'stage', sideWidth: 76 };

const stageWords = { prospect: 'Prospect', accepted: 'Accepted', signed: 'Signed', warranty: 'Warranty' } as const;

export function stageText(stage: JobListEntry['stage']): string | null {
  return stage === null ? null : stageWords[stage];
}

export type StageChoice = 'All' | (typeof stageWords)[keyof typeof stageWords];
export const stageChoices: readonly StageChoice[] = ['All', ...Object.values(stageWords)];

/** The jobs the Stage choice shows, by the stage each row reads. */
export function jobsInStage(jobs: readonly JobListEntry[], choice: StageChoice): readonly JobListEntry[] {
  return choice === 'All' ? jobs : jobs.filter((job) => stageText(job.stage) === choice);
}

/** One grid row per job. Missing details are a muted dash, never an empty cell that reads as blank on purpose. */
export function jobRows(jobs: readonly JobListEntry[]): SheetRow[] {
  return jobs.map((job) => {
    const customer = job.customerName?.trim() || null;
    const site = job.siteLabel?.trim() || null;
    const stage = stageText(job.stage);
    const dash = <span className="money-missing">—</span>;
    return {
      key: job.jobId,
      className: 'jobs-list-row',
      values: { job: job.jobId, customer, site, stage },
      cells: {
        job: (
          <div className="cell cell-main">
            <a className="row-title" href={jobHref(job.jobId)}>
              {job.jobId}
              {customer || site ? <span className="row-narrow job-row-detail">
                {customer && <span>{customer}</span>}
                {site && <span className="job-row-site" aria-hidden={customer ? true : undefined}>{site}</span>}
              </span> : null}
            </a>
          </div>
        ),
        customer: <div className="cell cell-text">{customer ? <span>{customer}</span> : dash}</div>,
        site: <div className="cell cell-text">{site ? <span>{site}</span> : dash}</div>,
        stage: <div className="cell cell-text cell-side">{stage ? <span>{stage}</span> : dash}</div>,
      },
      fallback: (
        <>
          <a href={jobHref(job.jobId)}>{job.jobId}</a>
          <span>{customer ?? '—'}</span>
          <span>{site ?? '—'}</span>
          <span>{stage ?? '—'}</span>
        </>
      ),
    };
  });
}
