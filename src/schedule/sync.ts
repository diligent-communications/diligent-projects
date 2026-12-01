/**
 * Sync for the offline Schedule draft: check-then-retry after an unknown outcome, otherwise send the queued save.
 * The transport (HTTP `schedule.save` and `schedule.read`) is supplied by the host, so this runs the same in the app
 * shell, the dev preview and tests.
 *
 * `syncScheduleOnce` is one step. `createScheduleSyncController` drives the steps for a screen and never retries in a
 * tight loop: after a failed read or save it waits on a real timer with bounded backoff (2s, 4s, 8s, then every 15s).
 * A reconnect, focus or Check now runs at once. The record says "will retry" only while that timer is set.
 */
import { createSyncController, type SyncAccess, type SyncController, type SyncControllerOptions, type SyncStep } from '../offline/sync-controller.ts';
export { retryDelaysMs, type SyncStep, type Timers } from '../offline/sync-controller.ts';

import type { ScheduleDocument } from './model.ts';
import {
  adoptNewerServer,
  applySaveAccepted,
  applySaveConflict,
  applySaveRefused,
  applySaveUnknown,
  markSending,
  nextSave,
  reconcileAfterUnknown,
  recoverStaleSending,
  localFromServer,
  sendingLeaseMs,
  type LocalSchedule,
  type ServerSchedule,
} from './offline-draft.ts';
import type { LoadedSchedule, ScheduleDraftStorage } from './storage.ts';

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

type Access = SyncAccess<LocalSchedule>;

/**
 * Run one step. Every state change goes through `set` before the network is touched, so a reload at any point finds
 * the truth on the device (a record left `sending` is recovered as `uncertain`).
 * `retryScheduled` says whether the caller will run this again on a timer.
 * A failed read sets nothing unless the retry promise itself changes, so a caller that reacts to new records is not
 * handed a fresh object on every failure.
 */
export async function syncScheduleOnce(
  access: Access,
  transport: ScheduleTransport,
  options: { retryScheduled: boolean; newId?: () => string; now?: () => number },
): Promise<SyncStep> {
  const current = access.get();
  if (current.saveState === 'uncertain') {
    let server: ServerSchedule;
    try {
      const read = await transport.read(current.jobId);
      // No schedule on the server yet: a create (baseRevision 0) did not land.
      server = read ?? { revision: 0, document: current.document, history: [] };
    } catch {
      const latest = access.get();
      if (latest.retryScheduled !== options.retryScheduled) access.set({ ...latest, retryScheduled: options.retryScheduled });
      return 'unreachable';
    }
    access.set(reconcileAfterUnknown(access.get(), server, options.newId));
    return 'checked';
  }
  const request = nextSave(current);
  if (!request) return 'idle';
  access.set(markSending(current, options.now?.()));
  let answer: ScheduleSaveAnswer;
  try {
    answer = await transport.save({ jobId: current.jobId, ...request });
  } catch {
    access.set(applySaveUnknown(access.get(), request.requestId, { retryScheduled: options.retryScheduled }));
    return 'unknown';
  }
  const latest = access.get();
  if (answer.kind === 'accepted') access.set(applySaveAccepted(latest, answer, options.newId));
  else if (answer.kind === 'conflict') access.set(applySaveConflict(latest, request.requestId, answer));
  else access.set(applySaveRefused(latest, request.requestId, { code: answer.code, message: answer.message }));
  return 'sent';
}

/** Read the server and take a newer revision when the device copy has no unsent edits. */
export async function refreshIfSynced(access: Access, transport: ScheduleTransport): Promise<'idle' | 'checked' | 'unreachable'> {
  const current = access.get();
  if (current.saveState !== 'synced') return 'idle';
  let server: ServerSchedule | null;
  try {
    server = await transport.read(current.jobId);
  } catch {
    return 'unreachable';
  }
  const latest = access.get();
  const adopted = adoptNewerServer(latest, latest.jobId, server);
  if (adopted && adopted !== latest) access.set(adopted);
  return 'checked';
}

/**
 * What the host knows about the saved schedule when the screen opens.
 * - `read`: the host read the server. `server` is the saved schedule, or null when the job has none.
 * - `unknown`: the host could not read it (offline, unreachable). A null `server` then says nothing about whether
 *   the job has a schedule, so the screen must not offer to start one.
 */
export type ServerReadState = 'read' | 'unknown';

export type ScheduleNotice = { tone: 'info' | 'warning'; text: string } | null;

export type OpenedSchedule = {
  record: LocalSchedule | null;
  loaded: LoadedSchedule;
  /** Whether the job is known to have no saved schedule. False when nothing is on the device and the server is unknown. */
  knownEmpty: boolean;
  /** False when a copy taken from the server could not be kept on this device. */
  persisted: boolean;
  notice: ScheduleNotice;
};

/**
 * Open a job's schedule: the device copy, replaced by a newer saved revision when it has no unsent edits. A copy taken
 * from the server is written to the device at once, so a schedule that was only viewed is still there after an
 * offline reload, at the revision that was shown.
 */
export function openScheduleDraft(
  storage: ScheduleDraftStorage,
  jobId: string,
  server: { revision: number; document: ScheduleDocument } | null,
  serverState: ServerReadState = 'read',
): OpenedSchedule {
  const loaded = storage.load(jobId);
  const stored = loaded.status === 'loaded' ? loaded.record : null;
  const known = serverState === 'read' ? server : null;
  const record = adoptNewerServer(stored, jobId, known);
  const persisted = record && record !== stored ? storage.save(record) : true;
  let notice: ScheduleNotice = null;
  if (stored && record !== stored) {
    notice = { tone: 'info', text: `A newer saved revision (${record!.baseRevision}) was loaded. This device had no unsent edits.` };
  } else if (loaded.status === 'loaded' && loaded.recoveredFromSending) {
    notice = { tone: 'info', text: 'The page closed while a save was being sent. The server will be checked before anything is sent again.' };
  } else if (loaded.status === 'damaged') {
    const shown = record ? 'the saved schedule is shown' : 'nothing else was loaded';
    notice =
      loaded.movedTo === null
        ? { tone: 'warning', text: `A damaged device draft could not be copied aside (storage is full or blocked), so it was left in place, not deleted. This device will not keep a copy of this schedule until it can be set aside; ${shown}.` }
        : { tone: 'warning', text: `The copy kept on this device could not be read. It was set aside, not deleted, and ${shown}.` };
  } else if (!storage.durable) {
    const kept = loaded.status === 'loaded' ? ' The copy already on this device is shown, but new edits cannot be saved to it.' : '';
    notice = { tone: 'warning', text: `This browser is not letting the app save to this device.${kept} Edits will be lost if the page is closed before they are sent.` };
  }
  return { record, loaded, knownEmpty: record === null && serverState === 'read', persisted, notice };
}

/**
 * Nothing on this device and the server was not read: read it now (reconnect, focus, Check again). A schedule found
 * there is taken as the device copy. `found` and `none` settle what the job has; `unreachable` leaves it unknown.
 * `present` means a device copy appeared meanwhile and nothing was changed.
 */
export async function readWhenMissing(
  access: { get: () => LocalSchedule | null; set: (next: LocalSchedule) => void },
  jobId: string,
  transport: ScheduleTransport,
): Promise<'present' | 'found' | 'none' | 'unreachable'> {
  if (access.get()) return 'present';
  let server: ServerSchedule | null;
  try {
    server = await transport.read(jobId);
  } catch {
    return 'unreachable';
  }
  if (access.get()) return 'present';
  if (!server) return 'none';
  access.set(localFromServer(jobId, server));
  return 'found';
}

export type ScheduleSyncController = SyncController;

/** Drive Schedule's sync steps with the shared device controller. */
export function createScheduleSyncController(
  access: { get: () => LocalSchedule | null; set: (next: LocalSchedule) => void },
  transport: ScheduleTransport,
  options: SyncControllerOptions & { newId?: () => string } = {},
): ScheduleSyncController {
  return createSyncController(access, {
    needsWork: (record) => record.saveState === 'local' || record.saveState === 'uncertain',
    step: (recordAccess, stepOptions) => syncScheduleOnce(recordAccess, transport, { ...stepOptions, newId: options.newId }),
    isSending: (record) => record.saveState === 'sending',
    sendingAt: (record) => record.sendingAt,
    recoverStaleSending,
    refresh: (recordAccess, record) => record.saveState === 'synced'
      && refreshIfSynced(recordAccess, transport),
  }, { ...options, leaseMs: options.leaseMs ?? sendingLeaseMs });
}
