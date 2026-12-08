import { drawsStoreFor } from './draws-store.ts';
import { createJobWorkflow } from './job-workflow.ts';

export const jobWorkflow = createJobWorkflow({ drawsFor: drawsStoreFor });
