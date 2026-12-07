import type { JobWarranty, LocalRecord } from './revision.ts';

export type JobListEntry = {
  jobId: string;
  customerName: string | null;
  siteLabel: string | null;
  stage: 'prospect' | 'accepted' | 'signed' | 'warranty' | null;
  /** Only on a Warranty job: its acceptance and signing standing, which the designation does not change. */
  contractStage?: 'prospect' | 'accepted' | 'signed';
  warranty?: JobWarranty;
};

/** The Jobs grid and the agent tools read the same catalog operation. Null leaves the last good list in place. */
export async function readJobs(fetcher: typeof fetch = fetch): Promise<JobListEntry[] | null> {
  try {
    const response = await fetcher('/api/operations/job.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: {}, actor: { kind: 'person' } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const answer = await response.json();
    return answer?.ok === true && Array.isArray(answer.result?.jobs) ? answer.result.jobs : null;
  } catch {
    return null;
  }
}

/** The API supplies saved facts. A device record still has a row when its job isn't in that list. */
export function visibleJobs(saved: readonly JobListEntry[], local: Iterable<LocalRecord>): JobListEntry[] {
  const jobs = new Map(saved.map((job) => [job.jobId, job]));
  for (const { snapshot, baseRevision } of local) {
    const { jobId, customerName, siteLabel } = snapshot;
    if (!jobs.has(jobId)) jobs.set(jobId, { jobId, customerName, siteLabel, stage: baseRevision === null ? 'prospect' : null });
  }
  return [...jobs.values()];
}
