import { liveContractSigning } from '../src/draws/contract.ts';
import { recordedContractAcceptance } from '../src/draws/engine.ts';
import type { JobListEntry } from '../src/jobs/list.ts';
import type { Workflow } from './catalog.ts';
import type { JobStore } from './job-store-types.ts';
import type { DrawsReadPort } from './runtime-ports.ts';

export type JobWorkflowPorts = {
  drawsFor: (store: JobStore) => DrawsReadPort;
};

/** Build the shared Jobs workflow over a Draw-book read port (local disk or hosted runtime). */
export function createJobWorkflow(ports: JobWorkflowPorts): Workflow {
  return {
    name: 'jobs',
    refusals: {},
    operations: [{
      name: 'job.list',
      tool: 'job_list',
      title: 'List jobs',
      description: 'List every saved job with its customer, site and stage: Prospect, Accepted, Signed or Warranty. A Warranty job also gives contractStage, its Prospect, Accepted or Signed standing, and warranty with its start date or null.',
      access: 'read',
      revisioned: false,
      idempotent: true,
      destructive: false,
      subject: 'job',
      app: 'Jobs: the list of job rows',
      appRoutes: [],
      input: { properties: {}, required: [] },
      run({ store }) {
        const draws = ports.drawsFor(store);
        const accepted = new Set(draws.jobIds());
        const jobs = store.listJobs().map(({ warranty, ...job }): JobListEntry => {
          // Acceptance and signing are read from the Draw book, their one record. Warranty is a designation on the job
          // that takes the listed stage and leaves that standing as it is.
          let contractStage: 'prospect' | 'accepted' | 'signed' = 'prospect';
          if (accepted.has(job.jobId)) {
            const book = draws.read(job.jobId)?.book;
            contractStage = book && liveContractSigning(book, recordedContractAcceptance(book)) ? 'signed' : 'accepted';
          }
          return warranty ? { ...job, stage: 'warranty', contractStage, warranty } : { ...job, stage: contractStage };
        });
        return { jobs };
      },
    }],
  };
}
