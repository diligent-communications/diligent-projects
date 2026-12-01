import { liveContractSigning } from '../src/draws/contract.ts';
import { recordedContractAcceptance } from '../src/draws/engine.ts';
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
    description: 'List every saved job with its customer, site and stage: Prospect, Accepted or Signed.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Jobs: the list of job rows',
    appRoutes: [],
    input: { properties: {}, required: [] },
    run({ store }) {
      const draws = drawsStoreFor(store);
      const accepted = new Set(draws.jobIds());
      const jobs = store.listJobs().map((job): JobListEntry => {
        if (!accepted.has(job.jobId)) return { ...job, stage: 'prospect' };
        const book = draws.read(job.jobId)?.book;
        const signed = book && liveContractSigning(book, recordedContractAcceptance(book));
        return { ...job, stage: signed ? 'signed' : 'accepted' };
      });
      return { jobs };
    },
  }],
};
