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
 * - A requestId is bound to exactly one body. Once a body has been sent, any different body gets a new requestId.
 * - A refused save never dead-ends the device: the next edit (or Send again) starts a fresh save.
 * - Status text says "will retry" only when a retry is actually scheduled.
 * - A brand-new schedule started on the device has baseRevision 0 and is created by its first save.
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
  /** Exactly what was (or will be) sent with this requestId. It never changes once it has been sent. */
  document: ScheduleDocument;
  /** True while the request is in flight or its outcome is unknown. */
  submitted: boolean;
  /**
   * True once this requestId has left the device at least once. The server may hold it with this exact body, so the
   * body is frozen: a resend uses the same body, and a different body needs a new requestId.
   */
  sentOnce: boolean;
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

function freshPending(baseRevision: number, document: ScheduleDocument, newId: IdSource): PendingScheduleSave {
  return { requestId: newId(), baseRevision, document: structuredClone(document), submitted: false, sentOnce: false };
}

export function withLocalDocument(record: LocalSchedule, document: ScheduleDocument, newId: IdSource = defaultId): LocalSchedule {
  // A refused save is finished: nothing was written. A new edit starts a fresh save with a new requestId.
  if (record.saveState === 'refused') {
    return { ...record, document, pending: freshPending(record.baseRevision, document, newId), saveState: 'local', retryScheduled: false, refusal: null };
  }
  // In flight or unknown: the sent body is frozen; later edits wait on the device and go in the next save.
  if (record.pending?.submitted) return { ...record, document };
  // During a conflict the person must choose first. Both copies stay as they are; the device copy keeps the edit.
  if (record.saveState === 'conflict') return { ...record, document };
  let pending: PendingScheduleSave;
  if (!record.pending) pending = freshPending(record.baseRevision, document, newId);
  else if (!record.pending.sentOnce) pending = { ...record.pending, document: structuredClone(document) };
  // This requestId already left the device with another body. Never send it again with a different one.
  else if (same(record.pending.document, document)) pending = record.pending;
  else pending = freshPending(record.pending.baseRevision, document, newId);
  return { ...record, document, pending, saveState: 'local' };
}

/** A schedule just started on this device from a template. Its first save creates it on the server. */
export function localFromNewSchedule(jobId: string, document: ScheduleDocument, newId: IdSource = defaultId): LocalSchedule {
  return {
    jobId,
    document: structuredClone(document),
    baseRevision: 0,
    pending: freshPending(0, document, newId),
    conflict: null,
    saveState: 'local',
    retryScheduled: false,
    refusal: null,
  };
}

/** After a refusal, send the device copy again as a new save (new requestId) without making another edit first. */
export function retryAfterRefusal(record: LocalSchedule, newId: IdSource = defaultId): LocalSchedule {
  if (record.saveState !== 'refused') return record;
  return { ...record, pending: freshPending(record.baseRevision, record.document, newId), saveState: 'local', retryScheduled: false, refusal: null };
}

/**
 * A record read back from device storage after a reload or crash. A save that was `sending` when the page closed
 * has an unknown outcome: it becomes `uncertain`, so the server is checked before anything is sent again.
 */
export function recoverAfterReload(record: LocalSchedule): LocalSchedule {
  if (record.saveState === 'sending') return { ...record, saveState: 'uncertain', retryScheduled: false };
  return { ...record, retryScheduled: false };
}

/** The save to send now, or null when there is nothing to send or the server must be checked first. */
export function nextSave(record: LocalSchedule): { requestId: string; baseRevision: number; schedule: ScheduleDocument } | null {
  if (!record.pending || record.conflict) return null;
  if (record.saveState !== 'local') return null;
  return { requestId: record.pending.requestId, baseRevision: record.pending.baseRevision, schedule: structuredClone(record.pending.document) };
}

export function markSending(record: LocalSchedule): LocalSchedule {
  if (!record.pending) return record;
  return { ...record, pending: { ...record.pending, submitted: true, sentOnce: true }, saveState: 'sending', retryScheduled: false };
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
    pending: freshPending(ack.revision, record.document, newId),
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
    pending: freshPending(base, record.document, newId),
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
    if (task.confirmed !== other.confirmed) parts.push(task.confirmed ? 'confirmed here, tentative in saved copy' : 'tentative here, confirmed in saved copy');
    if (task.scheduleMode !== other.scheduleMode) parts.push(task.scheduleMode === 'pinned' ? 'pinned here' : 'pinned in saved copy');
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
      return `The server refused this save: ${record.refusal?.message ?? 'no reason given'} Your edits are still on this device. Fix the problem or send again.`;
  }
}
