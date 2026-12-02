import type { ScheduleStartAnswer, ScheduleStartRequest } from './sync.ts';
import type { IsoDate } from './model.ts';

export type StartScheduleOutcome = ScheduleStartAnswer | { kind: 'queued' } | { kind: 'no_answer' };
export type StartScheduleState =
  | { kind: 'editing'; field?: 'templateId' | 'anchorDate'; message?: string }
  | { kind: 'sending' }
  | { kind: 'retry'; request: ScheduleStartRequest; message: string }
  | { kind: 'stopped'; message: string };

export const startScheduleActions = {
  editing: ['Cancel', 'Create'],
  sending: ['Cancel', 'Creating…'],
  retry: ['Cancel', 'Retry'],
  stopped: ['Close'],
  created: [],
} as const;

export function startScheduleSubmission(state: StartScheduleState, jobId: string, templateId: string, anchorDate: IsoDate | null, getId: () => string): ScheduleStartRequest | null {
  if (state.kind === 'retry') return state.request;
  if (state.kind !== 'editing') return null;
  return { jobId, templateId, requestId: getId(), ...(anchorDate === null ? {} : { anchorDate }) };
}

export function startScheduleState(request: ScheduleStartRequest, outcome: StartScheduleOutcome): StartScheduleState | { kind: 'created' } {
  if (outcome.kind === 'accepted' || outcome.kind === 'queued') return { kind: 'created' };
  if (outcome.kind === 'no_answer') return { kind: 'retry', request, message: 'The local API did not answer.' };
  if (outcome.code === 'store_busy') return { kind: 'retry', request, message: outcome.message };
  if (['schedule_exists', 'stale_base_revision', 'unknown_job', 'request_id_reused'].includes(outcome.code)) {
    return { kind: 'stopped', message: outcome.message };
  }
  return { kind: 'editing', field: outcome.field, message: outcome.message };
}
