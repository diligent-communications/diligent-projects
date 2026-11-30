/**
 * Offline Schedule draft on a phone or browser. Edits are kept on the device and sent when service returns.
 *
 * Rules, matching the Job draft:
 * - A local edit is never silently replaced. A stale save (409) keeps the local copy and records the server copy
 *   beside it until the person chooses.
 * - After a save whose outcome is unknown (dropped connection, timeout, 5xx), read the server first. If the write
 *   already landed, converge without sending again. Retry with the same requestId only when the server is still on
 *   the same base revision. Anything else becomes a conflict, never an overwrite.
 * - Edits made while a save is in flight or unresolved are coalesced on the device and sent as one later save.
 * - Status text says "will retry" only when a retry is actually scheduled.
 */
import { applyScheduleEdit, type ScheduleEdit } from './engine.ts';
import { shortDateLabel, type ScheduleDocument } from './model.ts';

export type ScheduleSaveState =
  /** Device copy matches saved revision `baseRevision`. */
  | 'synced'
  /** Device has edits not sent yet. */
  | 'local'
  /** A save request is in flight. */
  | 'sending'
  /** A save was sent and no answer came back. The server must be read before anything is sent again. */
  | 'uncertain'
  /** Someone else saved first. Both copies are kept until the person chooses. */
  | 'conflict'
  /** The server refused the save for a reason other than a stale revision. Nothing is retried automatically. */
  | 'refused';

export type PendingScheduleSave = {
  requestId: string;
  baseRevision: number;
  /** Exactly what was (or will be) sent with this requestId. It never changes once submitted. */
  document: ScheduleDocument;
  submitted: boolean;
};

export type LocalSchedule = {
  jobId: string;
  /** What the person sees and edits. */
  document: ScheduleDocument;
  baseRevision: number;
  pending: PendingScheduleSave | null;
  conflict: { serverRevision: number; serverDocument: ScheduleDocument } | null;
  saveState: ScheduleSaveState;
  /** True only while a retry is actually scheduled (for example, waiting for the browser's online event). */
  retryScheduled: boolean;
  refusal: { code: string; message: string } | null;
};

export type ServerSchedule = {
  revision: number;
  document: ScheduleDocument;
  /** Saved request IDs with the revision each made. */
  history: { requestId: string; revision: number }[];
};

type IdSource = () => string;

const defaultId: IdSource = () => `sched-${crypto.randomUUID()}`;

function same(a: ScheduleDocument, b: ScheduleDocument) {
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function localFromServer(jobId: string, server: { revision: number; document: ScheduleDocument }): LocalSchedule {
  return {
    jobId,
    document: structuredClone(server.document),
    baseRevision: server.revision,
    pending: null,
    conflict: null,
    saveState: 'synced',
    retryScheduled: false,
    refusal: null,
  };
}

/** Apply an edit on the device. Throws `ScheduleError` for a refused edit and leaves the record unchanged. */
export function editLocal(record: LocalSchedule, edit: ScheduleEdit, newId: IdSource = defaultId): LocalSchedule {
  const document = applyScheduleEdit(record.document, edit);
  return withLocalDocument(record, document, newId);
}

export function withLocalDocument(record: LocalSchedule, document: ScheduleDocument, newId: IdSource = defaultId): LocalSchedule {
  // A submitted request is frozen; later edits wait on the device and go in the next save.
  if (record.pending?.submitted) return { ...record, document };
  const pending: PendingScheduleSave = record.pending
    ? { ...record.pending, document: structuredClone(document) }
    : { requestId: newId(), baseRevision: record.baseRevision, document: structuredClone(document), submitted: false };
  const keep = record.saveState === 'conflict' || record.saveState === 'refused';
  return { ...record, document, pending, saveState: keep ? record.saveState : 'local' };
}

/** The save to send now, or null when there is nothing to send or the server must be checked first. */
export function nextSave(record: LocalSchedule): { requestId: string; baseRevision: number; schedule: ScheduleDocument } | null {
  if (!record.pending || record.conflict) return null;
  if (record.saveState === 'uncertain' || record.saveState === 'refused' || record.saveState === 'sending') return null;
  return { requestId: record.pending.requestId, baseRevision: record.pending.baseRevision, schedule: structuredClone(record.pending.document) };
}

export function markSending(record: LocalSchedule): LocalSchedule {
  if (!record.pending) return record;
  return { ...record, pending: { ...record.pending, submitted: true }, saveState: 'sending', retryScheduled: false };
}

export function applySaveAccepted(
  record: LocalSchedule,
  ack: { requestId: string; revision: number; schedule: ScheduleDocument },
  newId: IdSource = defaultId,
): LocalSchedule {
  if (!record.pending || record.pending.requestId !== ack.requestId) return record;
  const unchangedSinceSend = same(record.document, record.pending.document);
  if (unchangedSinceSend) {
    return { ...record, document: structuredClone(ack.schedule), baseRevision: ack.revision, pending: null, conflict: null, saveState: 'synced', retryScheduled: false, refusal: null };
  }
  // Edits made while the save was in flight become the next save, based on the revision just written.
  return {
    ...record,
    baseRevision: ack.revision,
    pending: { requestId: newId(), baseRevision: ack.revision, document: structuredClone(record.document), submitted: false },
    conflict: null,
    saveState: 'local',
    retryScheduled: false,
    refusal: null,
  };
}

/** 409 stale revision: nothing was written. Keep the device copy and show the server copy beside it. */
export function applySaveConflict(record: LocalSchedule, server: { serverRevision: number; serverDocument: ScheduleDocument }): LocalSchedule {
  return {
    ...record,
    pending: record.pending ? { ...record.pending, submitted: false } : null,
    conflict: { serverRevision: server.serverRevision, serverDocument: structuredClone(server.serverDocument) },
    saveState: 'conflict',
    retryScheduled: false,
  };
}

/** Any other refusal (bad input, reused requestId). Nothing was written and nothing is retried automatically. */
export function applySaveRefused(record: LocalSchedule, refusal: { code: string; message: string }): LocalSchedule {
  return { ...record, saveState: 'refused', retryScheduled: false, refusal };
}

/** No answer: the save may or may not have landed. */
export function applySaveUnknown(record: LocalSchedule, options: { retryScheduled: boolean }): LocalSchedule {
  return { ...record, saveState: 'uncertain', retryScheduled: options.retryScheduled };
}

/**
 * Check-then-retry after an unknown outcome. Pass the server's current schedule, or `'unreadable'` when the read
 * itself failed or was ambiguous (then nothing changes and nothing is resent).
 */
export function reconcileAfterUnknown(record: LocalSchedule, server: ServerSchedule | 'unreadable', newId: IdSource = defaultId): LocalSchedule {
  if (record.saveState !== 'uncertain' || !record.pending) return record;
  if (server === 'unreadable') return record;
  const pending = record.pending;
  const landed = server.history.find((entry) => entry.requestId === pending.requestId);
  if (landed) {
    const accepted = applySaveAccepted(record, { requestId: pending.requestId, revision: landed.revision, schedule: pending.document }, newId);
    // The write landed and later writes followed. With no device edits on top, take the latest copy as-is.
    if (accepted.saveState === 'synced' && server.revision > landed.revision) {
      return { ...accepted, document: structuredClone(server.document), baseRevision: server.revision };
    }
    if (landed.revision === server.revision && accepted.saveState === 'synced') {
      return { ...accepted, document: structuredClone(server.document) };
    }
    return accepted;
  }
  if (server.revision === pending.baseRevision) {
    // Not written and nothing else changed: resend the same request, same requestId and same body.
    return { ...record, pending: { ...pending, submitted: false }, saveState: 'local', retryScheduled: false };
  }
  return applySaveConflict(record, { serverRevision: server.revision, serverDocument: server.document });
}

/** Keep the device copy: send it as a new save on top of the server's revision. */
export function keepDeviceCopy(record: LocalSchedule, newId: IdSource = defaultId): LocalSchedule {
  if (!record.conflict) return record;
  const base = record.conflict.serverRevision;
  return {
    ...record,
    baseRevision: base,
    pending: { requestId: newId(), baseRevision: base, document: structuredClone(record.document), submitted: false },
    conflict: null,
    saveState: 'local',
    retryScheduled: false,
    refusal: null,
  };
}

/** Use the server copy and drop the device edits. Only on the person's choice. */
export function useServerCopy(record: LocalSchedule): LocalSchedule {
  if (!record.conflict) return record;
  return {
    ...record,
    document: structuredClone(record.conflict.serverDocument),
    baseRevision: record.conflict.serverRevision,
    pending: null,
    conflict: null,
    saveState: 'synced',
    retryScheduled: false,
    refusal: null,
  };
}

/** Plain-language differences between the device copy and the server copy, one line per changed task. */
export function scheduleDifferences(device: ScheduleDocument, server: ScheduleDocument): string[] {
  const lines: string[] = [];
  if (device.anchorDate !== server.anchorDate) lines.push(`Job start: this device ${shortDateLabel(device.anchorDate)}, saved ${shortDateLabel(server.anchorDate)}`);
  const saved = new Map(server.tasks.map((task) => [task.taskId, task]));
  for (const task of device.tasks) {
    const other = saved.get(task.taskId);
    if (!other) {
      lines.push(`${task.name}: only on this device`);
      continue;
    }
    const parts: string[] = [];
    if (task.start !== other.start) parts.push(`start ${shortDateLabel(task.start)} vs ${shortDateLabel(other.start)}`);
    if (task.durationDays !== other.durationDays) parts.push(`${task.durationDays} vs ${other.durationDays} days`);
    if (task.confirmed !== other.confirmed) parts.push(task.confirmed ? 'confirmed here, tentative saved' : 'tentative here, confirmed saved');
    if (task.assignedContact !== other.assignedContact) parts.push(`contractor "${task.assignedContact || 'none'}" vs "${other.assignedContact || 'none'}"`);
    if (task.complete !== other.complete) parts.push(task.complete ? 'done here' : 'done in saved copy');
    if (task.name !== other.name) parts.push(`renamed "${other.name}"`);
    if (task.predecessorId !== other.predecessorId || task.lagDays !== other.lagDays || task.scheduleMode !== other.scheduleMode) parts.push('dependency differs');
    if (parts.length) lines.push(`${task.name}: ${parts.join('; ')}`);
  }
  const deviceIds = new Set(device.tasks.map((task) => task.taskId));
  for (const task of server.tasks) if (!deviceIds.has(task.taskId)) lines.push(`${task.name}: only in the saved copy`);
  return lines;
}

export function scheduleSaveText(record: LocalSchedule): string {
  switch (record.saveState) {
    case 'synced':
      return `Saved, revision ${record.baseRevision}.`;
    case 'local':
      return 'On this device. Not sent yet.';
    case 'sending':
      return 'Sending…';
    case 'uncertain':
      return record.retryScheduled
        ? 'The last save was not confirmed. Your edits are on this device. It will check the server and retry when service returns.'
        : 'The last save was not confirmed. Your edits are on this device. Reconnect to check whether it saved.';
    case 'conflict':
      return `Someone else saved revision ${record.conflict?.serverRevision ?? '?'}. Your edits are still on this device and were not sent. Choose which copy to keep.`;
    case 'refused':
      return `The server refused this save: ${record.refusal?.message ?? 'no reason given'} Your edits are still on this device.`;
  }
}
