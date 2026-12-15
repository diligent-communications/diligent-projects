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
import {
  classifyHostedResponse,
  classifyHostedResponseWithBody,
  HostedAuthRequiredError,
  HostedForbiddenError,
  readOptionalJsonBody,
  reportHostedSessionExpired,
  reportHostedSessionForbidden,
  verifyHostedDraftWorkspace,
  type HostedWorkspaceIdentity,
} from '../ui/hosted-session.ts';

import { documentProblem, type IsoDate, type ScheduleDocument } from './model.ts';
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
  localFromNewSchedule,
  sendingLeaseMs,
  type LocalSchedule,
  type ServerSchedule,
} from './offline-draft.ts';
import type { LoadedSchedule, ScheduleDraft, ScheduleDraftStorage } from './storage.ts';
import { findScheduleTemplate, startFromTemplate } from './templates.ts';

export type ScheduleSaveRequest = { jobId: string; requestId: string; baseRevision: number; schedule: ScheduleDocument };
export type ScheduleStartRequest = { jobId: string; requestId: string; templateId: string; anchorDate?: IsoDate };
export type ScheduleStartAnswer =
  | Extract<ScheduleSaveAnswer, { kind: 'accepted' }>
  | (Extract<ScheduleSaveAnswer, { kind: 'refused' }> & { field?: 'templateId' | 'anchorDate' });

/**
 * The server's retryable refusal for a schedules.json replacement Windows still held (HTTP 423 schedule_save_busy).
 * The server confirms nothing was committed. The app answers it with the existing reconciliation: read the server,
 * then send the same requestId and frozen body again. Any other 423 keeps its ordinary refusal handling.
 */
export function isScheduleSaveBusy(status: number, answer: unknown): boolean {
  const refusal = answer as { ok?: unknown; error?: { code?: unknown } } | null;
  return status === 423 && refusal?.ok === false && refusal.error?.code === 'schedule_save_busy';
}

export async function sendScheduleStart(request: ScheduleStartRequest, fetcher: typeof fetch = fetch): Promise<ScheduleStartAnswer> {
  const response = await fetcher('/api/operations/schedule.start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: request, actor: { kind: 'person' } }),
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
  const preBody = classifyHostedResponse(response);
  if (preBody) {
    const body = await readOptionalJsonBody(response);
    const classified = classifyHostedResponseWithBody(response, body) ?? preBody;
    if (classified.kind === 'auth_required') {
      reportHostedSessionExpired(classified);
      throw new HostedAuthRequiredError(classified.message, classified.source);
    }
    if (classified.kind === 'forbidden') {
      reportHostedSessionForbidden(classified);
      return { kind: 'refused', code: classified.code, message: classified.message };
    }
    return { kind: 'refused', code: 'unexpected_redirect', message: classified.message };
  }
  const answer = await response.json();
  const postBody = classifyHostedResponseWithBody(response, answer);
  if (postBody?.kind === 'auth_misconfigured') {
    reportHostedSessionForbidden(postBody);
    return { kind: 'refused', code: 'auth_not_configured', message: postBody.message };
  }
  // An explicit 501 unhosted refusal committed nothing and should surface directly instead of retrying.
  const explicitUnhosted = response.status === 501 && answer?.ok === false
    && answer?.operation === 'schedule.start' && answer?.error?.code === 'operation_not_hosted_yet';
  // A held schedule file (423 schedule_save_busy) is a retryable refusal that committed nothing. It takes the existing
  // unconfirmed-start reconciliation: the dialog and the queued start read the server first, then send the same request.
  if ((!explicitUnhosted && response.status >= 500) || isScheduleSaveBusy(response.status, answer) || answer?.operation !== 'schedule.start') {
    throw new Error('The server did not confirm the start.');
  }
  if (answer.ok === true && answer.result?.requestId === request.requestId && Number.isSafeInteger(answer.result.revision)
    && answer.result.revision > 0 && documentProblem(request.jobId, answer.result.schedule) === null) {
    return { kind: 'accepted', requestId: answer.result.requestId, revision: answer.result.revision, schedule: answer.result.schedule };
  }
  if (answer.ok === false && typeof answer.error?.code === 'string' && typeof answer.error.message === 'string') {
    const { code, message, details } = answer.error;
    const field = code === 'unknown_template' || details?.field === 'templateId' ? 'templateId'
      : code === 'invalid_date' || details?.field === 'anchorDate' ? 'anchorDate' : undefined;
    return { kind: 'refused', code, message, field };
  }
  throw new Error('The server did not confirm the start.');
}

/** An unanswered start stays ahead of all sheet edits, including after reload. */
export function queueScheduleStart(request: ScheduleStartRequest): ScheduleDraft {
  const template = findScheduleTemplate(request.templateId);
  if (!template) throw new Error('Unknown schedule template.');
  const document = startFromTemplate(template, request.jobId, request.anchorDate ?? null);
  const draft = localFromNewSchedule(request.jobId, document, () => request.requestId);
  // Freeze the queued template copy. editLocal then keeps later edits only in the working document.
  return { ...draft, pending: { ...draft.pending!, submitted: true, sentOnce: true }, startRequestId: request.requestId, saveState: 'uncertain' };
}

export type ScheduleSaveAnswer =
  | { kind: 'accepted'; requestId: string; revision: number; schedule: ScheduleDocument }
  /** 409 stale revision. Nothing was written. */
  | { kind: 'conflict'; serverRevision: number; serverDocument: ScheduleDocument }
  /** Any other refusal. Nothing was written. */
  | { kind: 'refused'; code: string; message: string };

export type ScheduleTransport = {
  /** Resolve with the server's answer. Reject when the outcome is unknown (network drop, timeout, 5xx) or retryable (423 schedule_save_busy). */
  save: (request: ScheduleSaveRequest) => Promise<ScheduleSaveAnswer>;
  /** The saved schedule with its request history, or null when the job has none. Reject when the read fails. */
  read: (jobId: string) => Promise<ServerSchedule | null>;
};

type Access = SyncAccess<LocalSchedule>;

type ScheduleSaveIdentity = { jobId: string; requestId: string };
type ScheduleSaveObservers = {
  onFirstSend?: (attempt: ScheduleSaveIdentity & { document: ScheduleDocument }) => void;
  onSaved?: (receipt: ScheduleSaveIdentity & { revision: number }) => void;
};

function settleSave(
  access: Access,
  before: LocalSchedule,
  after: LocalSchedule,
  jobId: string,
  receipt: { requestId: string; revision: number } | undefined,
  onSaved: ScheduleSaveObservers['onSaved'],
) {
  access.set(after);
  if (onSaved && receipt && before !== after && before.pending?.requestId === receipt.requestId
    && receipt.revision === before.pending.baseRevision + 1 && after.baseRevision === receipt.revision
    && after.saveState === 'synced' && before.jobId === jobId && after.document.jobId === jobId && access.get() === after) {
    onSaved({ jobId, requestId: receipt.requestId, revision: receipt.revision });
  }
}

async function syncQueuedStart(
  access: Access,
  current: ScheduleDraft,
  transport: ScheduleTransport,
  options: { retryScheduled: boolean; newId?: () => string; now?: () => number },
  start: typeof sendScheduleStart,
): Promise<SyncStep> {
  const { requestId, document } = current.pending!;
  if (current.saveState === 'uncertain') {
    try {
      await transport.read(current.jobId);
    } catch (error) {
      const latest = access.get();
      if (error instanceof HostedAuthRequiredError || error instanceof HostedForbiddenError) {
        if (latest?.pending?.requestId === requestId && latest.retryScheduled) {
          access.set({ ...latest, retryScheduled: false });
        }
        return 'paused';
      }
      if (latest?.pending?.requestId === requestId && latest.retryScheduled !== options.retryScheduled) {
        access.set({ ...latest, retryScheduled: options.retryScheduled });
      }
      return 'unreachable';
    }
    if (access.get()?.pending?.requestId !== requestId) return 'checked';
  }
  access.set(markSending(access.get(), options.now?.()));
  try {
    // Replay the exact create. Its response identifies the start's revision even if later writes followed.
    const answer = await start({
      jobId: current.jobId, requestId, templateId: document.templateId,
      ...(document.anchorDate === null ? {} : { anchorDate: document.anchorDate }),
    });
    const saved = answer.kind === 'refused' && answer.code === 'schedule_exists' ? await transport.read(current.jobId) : null;
    if (answer.kind === 'refused' && answer.code === 'schedule_exists' && !saved) throw new Error('The saved schedule could not be read.');
    const latest: ScheduleDraft | null = access.get();
    if (latest?.startRequestId !== requestId || latest.pending?.requestId !== requestId) return 'sent';
    const { startRequestId: _, ...record } = latest;
    if (answer.kind === 'accepted') access.set(applySaveAccepted(record, answer, options.newId));
    else if (saved) access.set(applySaveConflict(record, requestId, { serverRevision: saved.revision, serverDocument: saved.document }));
    else access.set(applySaveRefused(record, requestId, answer));
    return 'sent';
  } catch (error) {
    const latest = access.get();
    if (error instanceof HostedAuthRequiredError) {
      if (latest) access.set(applySaveUnknown(latest, requestId, { retryScheduled: false }));
      return 'paused';
    }
    if (latest) access.set(applySaveUnknown(latest, requestId, options));
    return 'unknown';
  }
}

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
  options: ScheduleSaveObservers & { retryScheduled: boolean; newId?: () => string; now?: () => number; start?: typeof sendScheduleStart; draftWorkspace?: () => HostedWorkspaceIdentity | null },
): Promise<SyncStep> {
  if (!verifyHostedDraftWorkspace(options.draftWorkspace?.())) return 'paused';
  const current: ScheduleDraft = access.get();
  if (current.startRequestId && current.pending?.requestId === current.startRequestId
    && (current.saveState === 'local' || current.saveState === 'uncertain')) {
    return syncQueuedStart(access, current, transport, options, options.start ?? sendScheduleStart);
  }
  if (current.saveState === 'uncertain') {
    let server: ServerSchedule;
    try {
      const read = await transport.read(current.jobId);
      // No schedule on the server yet: a create (baseRevision 0) did not land.
      server = read ?? { revision: 0, document: current.document, history: [] };
    } catch (error) {
      const latest = access.get();
      if (error instanceof HostedAuthRequiredError || error instanceof HostedForbiddenError) {
        if (latest.retryScheduled) access.set({ ...latest, retryScheduled: false });
        return 'paused';
      }
      if (latest.retryScheduled !== options.retryScheduled) access.set({ ...latest, retryScheduled: options.retryScheduled });
      return 'unreachable';
    }
    const latest = access.get();
    const receipt = options.onSaved && server.history.find((entry) => entry.requestId === current.pending?.requestId);
    settleSave(access, latest, reconcileAfterUnknown(latest, server, options.newId), current.jobId, receipt, options.onSaved);
    return 'checked';
  }
  const request = nextSave(current);
  if (!request) return 'idle';
  access.set(markSending(current, options.now?.()));
  // A replay uses the original operation, even if later edits produce the same document values.
  if (!current.pending?.sentOnce) options.onFirstSend?.({ jobId: current.jobId, requestId: request.requestId, document: current.document });
  let answer: ScheduleSaveAnswer;
  try {
    answer = await transport.save({ jobId: current.jobId, ...request });
  } catch (error) {
    if (error instanceof HostedAuthRequiredError) {
      access.set(applySaveUnknown(access.get(), request.requestId, { retryScheduled: false }));
      return 'paused';
    }
    access.set(applySaveUnknown(access.get(), request.requestId, { retryScheduled: options.retryScheduled }));
    return 'unknown';
  }
  const latest = access.get();
  if (answer.kind === 'accepted') settleSave(access, latest, applySaveAccepted(latest, answer, options.newId), current.jobId, answer, options.onSaved);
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
): Promise<'present' | 'found' | 'none' | 'unreachable' | 'auth_required' | 'forbidden'> {
  if (access.get()) return 'present';
  let server: ServerSchedule | null;
  try {
    server = await transport.read(jobId);
  } catch (error) {
    if (error instanceof HostedAuthRequiredError) return 'auth_required';
    if (error instanceof HostedForbiddenError) return 'forbidden';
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
  options: SyncControllerOptions & ScheduleSaveObservers & { newId?: () => string; draftWorkspace?: () => HostedWorkspaceIdentity | null } = {},
): ScheduleSyncController {
  return createSyncController(access, {
    needsWork: (record) => record.saveState === 'local' || record.saveState === 'uncertain',
    step: (recordAccess, stepOptions) => syncScheduleOnce(recordAccess, transport, {
      ...stepOptions,
      newId: options.newId,
      draftWorkspace: options.draftWorkspace,
      onFirstSend: options.onFirstSend,
      onSaved: options.onSaved,
    }),
    isSending: (record) => record.saveState === 'sending',
    sendingAt: (record) => record.sendingAt,
    recoverStaleSending,
    refresh: (recordAccess, record) => record.saveState === 'synced'
      && refreshIfSynced(recordAccess, transport),
  }, { ...options, leaseMs: options.leaseMs ?? sendingLeaseMs });
}
