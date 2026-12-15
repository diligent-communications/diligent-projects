import type { JobWarranty, LocalRecord } from './revision.ts';
import {
  classifyHostedResponse,
  classifyHostedResponseWithBody,
  readOptionalJsonBody,
  reportHostedSessionExpired,
  reportHostedSessionForbidden,
  type HostedResponseClassification,
} from '../ui/hosted-session.ts';

export type JobListEntry = {
  jobId: string;
  customerName: string | null;
  siteLabel: string | null;
  stage: 'prospect' | 'accepted' | 'signed' | 'warranty' | null;
  /** Only on a Warranty job: its acceptance and signing standing, which the designation does not change. */
  contractStage?: 'prospect' | 'accepted' | 'signed';
  warranty?: JobWarranty;
};

type JobListRefusal = Exclude<HostedResponseClassification, { kind: 'unexpected_redirect' }>;
export type JobListResult = { jobs: JobListEntry[] } | { refusal: JobListRefusal };

/** Read the catalog without publishing a refusal until the caller resolves overlapping reads. */
export async function requestJobList(fetcher: typeof fetch = fetch): Promise<JobListResult | null> {
  try {
    const response = await fetcher('/api/operations/job.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: {}, actor: { kind: 'person' } }),
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });
    const preBody = classifyHostedResponse(response);
    if (preBody) {
      const body = await readOptionalJsonBody(response);
      const classified = classifyHostedResponseWithBody(response, body) ?? preBody;
      return classified.kind === 'unexpected_redirect' ? null : { refusal: classified };
    }
    if (!response.ok) return null;
    const answer = await response.json();
    return answer?.ok === true && Array.isArray(answer.result?.jobs) ? { jobs: answer.result.jobs } : null;
  } catch {
    return null;
  }
}

export function reportJobListRefusal(refusal: JobListRefusal) {
  if (refusal.kind === 'auth_required') reportHostedSessionExpired(refusal);
  else reportHostedSessionForbidden(refusal);
}

/** Read the Jobs catalog when there are no overlapping requests to order. */
export async function readJobs(fetcher: typeof fetch = fetch): Promise<JobListEntry[] | null> {
  const result = await requestJobList(fetcher);
  if (!result) return null;
  if ('jobs' in result) return result.jobs;
  reportJobListRefusal(result.refusal);
  return null;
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
