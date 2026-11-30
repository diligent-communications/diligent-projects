/**
 * One sync pass for the offline Schedule draft: check-then-retry after an unknown outcome, otherwise send the queued
 * save. The transport (HTTP `schedule.save` and `schedule.read`) is supplied by the host, so this runs the same in the
 * app shell, the dev preview and tests.
 */
import type { ScheduleDocument } from './model.ts';
import {
  applySaveAccepted,
  applySaveConflict,
  applySaveRefused,
  applySaveUnknown,
  markSending,
  nextSave,
  reconcileAfterUnknown,
  type LocalSchedule,
  type ServerSchedule,
} from './offline-draft.ts';

export type ScheduleSaveRequest = { jobId: string; requestId: string; baseRevision: number; schedule: ScheduleDocument };

export type ScheduleSaveAnswer =
  | { kind: 'accepted'; requestId: string; revision: number; schedule: ScheduleDocument }
  /** 409 stale revision. Nothing was written. */
  | { kind: 'conflict'; serverRevision: number; serverDocument: ScheduleDocument }
  /** Any other refusal. Nothing was written. */
  | { kind: 'refused'; code: string; message: string };

export type ScheduleTransport = {
  /** Resolve with the server's answer. Reject when the outcome is unknown (network drop, timeout, 5xx). */
  save: (request: ScheduleSaveRequest) => Promise<ScheduleSaveAnswer>;
  /** The saved schedule with its request history, or null when the job has none. Reject when the read fails. */
  read: (jobId: string) => Promise<ServerSchedule | null>;
};

type Access = { get: () => LocalSchedule; set: (next: LocalSchedule) => void };

/**
 * Run one step. Every state change goes through `set` before the network is touched, so a reload at any point finds
 * the truth on the device (a record left `sending` is recovered as `uncertain`).
 * `retryScheduled` says whether the caller will run this again when service returns.
 */
export async function syncScheduleOnce(access: Access, transport: ScheduleTransport, options: { retryScheduled: boolean; newId?: () => string }): Promise<'idle' | 'sent' | 'checked' | 'unknown'> {
  const current = access.get();
  if (current.saveState === 'uncertain') {
    let server: ServerSchedule | 'unreadable';
    try {
      const read = await transport.read(current.jobId);
      // No schedule on the server yet: a create (baseRevision 0) did not land.
      server = read ?? { revision: 0, document: current.document, history: [] };
    } catch {
      server = 'unreadable';
    }
    const latest = access.get();
    access.set(server === 'unreadable' ? { ...latest, retryScheduled: options.retryScheduled } : reconcileAfterUnknown(latest, server, options.newId));
    return 'checked';
  }
  const request = nextSave(current);
  if (!request) return 'idle';
  access.set(markSending(current));
  let answer: ScheduleSaveAnswer;
  try {
    answer = await transport.save({ jobId: current.jobId, ...request });
  } catch {
    access.set(applySaveUnknown(access.get(), { retryScheduled: options.retryScheduled }));
    return 'unknown';
  }
  const latest = access.get();
  if (answer.kind === 'accepted') access.set(applySaveAccepted(latest, answer, options.newId));
  else if (answer.kind === 'conflict') access.set(applySaveConflict(latest, answer));
  else access.set(applySaveRefused(latest, { code: answer.code, message: answer.message }));
  return 'sent';
}
