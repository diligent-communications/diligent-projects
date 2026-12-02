/** Schedule device format and reload policy. Storage mechanics are shared. */
import {
  createDeviceStorage,
  selectDeviceStorage,
  type DeviceDraftStorage,
  type DeviceStorageOptions,
  type KeyValueStorage,
  type LoadedDeviceDraft,
} from '../offline/device-storage.ts';
import { documentProblem, isScheduleId, type ScheduleDocument } from './model.ts';
import { recoverAfterReload, type LocalSchedule, type ScheduleSaveState } from './offline-draft.ts';

export type { KeyValueStorage };
export type ScheduleDraft = LocalSchedule & { startRequestId?: string };
export type LoadedSchedule = LoadedDeviceDraft<LocalSchedule>;
export type ScheduleDraftStorage = DeviceDraftStorage<LocalSchedule> & {
  /** Read the current shared value without recovering a send or moving broken data. */
  peek: (jobId: string) => LocalSchedule | null | 'unknown';
};

const prefix = 'diligent.schedule.draft.v1:';
const saveStates: readonly ScheduleSaveState[] = ['synced', 'local', 'sending', 'uncertain', 'conflict', 'refused'];

export function scheduleDraftKey(jobId: string) {
  return `${prefix}${jobId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function revisionNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** A stored draft checked field by field, or null when any part of it is not a valid draft for this job. */
export function parseStoredSchedule(jobId: string, value: unknown): ScheduleDraft | null {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.record)) return null;
  const record = value.record;
  if (record.jobId !== jobId) return null;
  if (documentProblem(jobId, record.document) !== null) return null;
  if (!revisionNumber(record.baseRevision)) return null;
  if (typeof record.saveState !== 'string' || !saveStates.includes(record.saveState as ScheduleSaveState)) return null;
  if (typeof record.retryScheduled !== 'boolean') return null;
  const pending = record.pending;
  if (pending !== null) {
    if (!isRecord(pending) || !isScheduleId(pending.requestId) || !revisionNumber(pending.baseRevision)) return null;
    if (typeof pending.submitted !== 'boolean' || typeof pending.sentOnce !== 'boolean') return null;
    if (documentProblem(jobId, pending.document) !== null) return null;
  }
  const startRequestId = record.startRequestId;
  if (startRequestId !== undefined && (!isScheduleId(startRequestId) || !isRecord(pending)
    || pending.requestId !== startRequestId || pending.baseRevision !== 0 || !pending.submitted || record.baseRevision !== 0)) return null;
  const conflict = record.conflict;
  if (conflict !== null) {
    if (!isRecord(conflict) || !revisionNumber(conflict.serverRevision)) return null;
    if (documentProblem(jobId, conflict.serverDocument) !== null) return null;
  }
  const refusal = record.refusal;
  if (refusal !== null && (!isRecord(refusal) || typeof refusal.code !== 'string' || typeof refusal.message !== 'string')) return null;
  if (record.saveState === 'conflict' && conflict === null) return null;
  const sendingAt = record.sendingAt;
  if (sendingAt !== undefined && sendingAt !== null && (typeof sendingAt !== 'number' || !Number.isFinite(sendingAt))) return null;
  if ((record.saveState === 'sending' || record.saveState === 'uncertain') && (pending === null || !(pending as { submitted: boolean }).submitted)) return null;
  return {
    jobId,
    document: record.document as ScheduleDocument,
    baseRevision: record.baseRevision,
    pending: pending as LocalSchedule['pending'],
    conflict: conflict as LocalSchedule['conflict'],
    saveState: record.saveState as ScheduleSaveState,
    retryScheduled: record.retryScheduled,
    refusal: refusal as LocalSchedule['refusal'],
    ...(typeof startRequestId === 'string' ? { startRequestId } : {}),
    ...(typeof sendingAt === 'number' ? { sendingAt } : {}),
  };
}

const deviceDraft = {
  prefix,
  parse: parseStoredSchedule,
  afterReload(record: LocalSchedule, source: 'reload' | 'storage-event') {
    const recoveredFromSending = record.saveState === 'sending';
    const recovered = recoverAfterReload(record);
    return {
      record: source === 'storage-event' && recoveredFromSending ? { ...recovered, saveState: 'sending' as const } : recovered,
      recoveredFromSending,
    };
  },
};

export function createScheduleDraftStorage(
  backing: KeyValueStorage | null,
  options: DeviceStorageOptions & { readOnly?: boolean } = {},
): ScheduleDraftStorage {
  return withPeek(createDeviceStorage(deviceDraft, backing, options), backing);
}

export function deviceScheduleDraftStorage(
  candidate: KeyValueStorage | null,
  options: DeviceStorageOptions = {},
): ScheduleDraftStorage {
  return withPeek(selectDeviceStorage(deviceDraft, candidate, options), candidate);
}

export function browserScheduleDraftStorage(): ScheduleDraftStorage {
  let candidate: KeyValueStorage | null = null;
  try {
    candidate = globalThis.localStorage ?? null;
  } catch {
    // A browser may deny access to device storage.
  }
  const events = typeof window === 'undefined' ? undefined : window as unknown as NonNullable<DeviceStorageOptions['events']>;
  return deviceScheduleDraftStorage(candidate, { events });
}

function withPeek(storage: DeviceDraftStorage<LocalSchedule>, backing: KeyValueStorage | null): ScheduleDraftStorage {
  return {
    ...storage,
    peek(jobId) {
      if (!storage.durable || !backing) return 'unknown';
      try {
        const text = backing.getItem(scheduleDraftKey(jobId));
        return text === null ? null : parseStoredSchedule(jobId, JSON.parse(text)) ?? 'unknown';
      } catch {
        return 'unknown';
      }
    },
  };
}
