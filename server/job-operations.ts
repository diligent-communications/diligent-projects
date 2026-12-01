import type { JobListEntry } from '../src/jobs/list.ts';
import type { Workflow } from './catalog.ts';
import { drawsStoreFor } from './draws-store.ts';

export const jobWorkflow: Workflow = {
  name: 'jobs',
  refusals: {},
  operations: [{
    name: 'job.list',
    tool: 'job_list',
    title: 'List jobs',
    description: 'List every saved job with its customer, site and stage. An estimate with a Draw book is accepted.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Jobs: the list of job rows',
    appRoutes: [],
    input: { properties: {}, required: [] },
    run({ store }) {
      const accepted = new Set(drawsStoreFor(store).jobIds());
      const jobs: JobListEntry[] = store.listJobs().map((job) => ({
        ...job,
        stage: accepted.has(job.jobId) ? 'accepted' : 'prospect',
      }));
      return { jobs };
    },
  }],
};
