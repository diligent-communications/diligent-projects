/**
 * Device storage for the offline Schedule draft, so edits survive a reload, a crash or a closed tab.
 *
 * - Each job's record is one JSON entry in `localStorage` (`diligent.schedule.draft.v1:<jobId>`).
 * - A record that was `sending` when the page closed comes back `uncertain`, so the server is read before anything
 *   is sent again (check-then-retry).
 * - A stored entry that cannot be read is moved aside, never silently replaced, and reported.
 * - When the browser gives no usable storage (private mode, blocked site data, quota), the draft falls back to memory
 *   and says so: `durable` is false and the screen tells the person edits will not survive a reload.
 * - Other tabs of the same app see each other's writes through the browser `storage` event.
 */
import { documentProblem, isScheduleId, type ScheduleDocument } from './model.ts';
import { recoverAfterReload, type LocalSchedule, type ScheduleSaveState } from './offline-draft.ts';

/** The part of the Web Storage API this module uses. Tests pass a Map-backed stand-in. */
export type KeyValueStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type LoadedSchedule =
  | { status: 'none' }
  | { status: 'loaded'; record: LocalSchedule; recoveredFromSending: boolean }
  /** The stored entry could not be read. It was kept under `movedTo` and nothing was loaded. */
  | { status: 'damaged'; movedTo: string | null };

export type ScheduleDraftStorage = {
  /** False when edits live only in memory and will not survive a reload. */
  durable: boolean;
  load: (jobId: string) => LoadedSchedule;
  /** Returns false when the write failed (for example, storage is full). The in-memory record is still current. */
  save: (record: LocalSchedule) => boolean;
  remove: (jobId: string) => void;
  /** Called when another tab changes this job's draft. Returns an unsubscribe function. */
  subscribe: (jobId: string, listener: (loaded: LoadedSchedule) => void) => () => void;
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
export function parseStoredSchedule(jobId: string, value: unknown): LocalSchedule | null {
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
    ...(typeof sendingAt === 'number' ? { sendingAt } : {}),
  };
}

function memoryStorage(): KeyValueStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

type StorageEvents = {
  addEventListener: (type: 'storage', listener: (event: { key: string | null; newValue: string | null }) => void) => void;
  removeEventListener: (type: 'storage', listener: (event: { key: string | null; newValue: string | null }) => void) => void;
};

/**
 * Draft storage over any key-value store. Pass null for memory only. `now` names the key a damaged entry moves to.
 */
export function createScheduleDraftStorage(
  backing: KeyValueStorage | null,
  options: { events?: StorageEvents; now?: () => string } = {},
): ScheduleDraftStorage {
  const durable = backing !== null;
  const store = backing ?? memoryStorage();
  const now = options.now ?? (() => new Date().toISOString());

  function decode(jobId: string, text: string | null): LoadedSchedule | 'damaged' {
    if (text === null) return { status: 'none' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return 'damaged';
    }
    const record = parseStoredSchedule(jobId, parsed);
    if (!record) return 'damaged';
    return { status: 'loaded', record: recoverAfterReload(record), recoveredFromSending: record.saveState === 'sending' };
  }

  return {
    durable,
    load(jobId) {
      const key = scheduleDraftKey(jobId);
      let text: string | null;
      try {
        text = store.getItem(key);
      } catch {
        return { status: 'none' };
      }
      const decoded = decode(jobId, text);
      if (decoded !== 'damaged') return decoded;
      // Keep the unreadable entry beside the job's key rather than overwrite it.
      const movedTo = `${key}.unreadable.${now()}`;
      try {
        store.setItem(movedTo, text ?? '');
        store.removeItem(key);
        return { status: 'damaged', movedTo };
      } catch {
        return { status: 'damaged', movedTo: null };
      }
    },
    save(record) {
      try {
        store.setItem(scheduleDraftKey(record.jobId), JSON.stringify({ version: 1, record }));
        return true;
      } catch {
        return false;
      }
    },
    remove(jobId) {
      try {
        store.removeItem(scheduleDraftKey(jobId));
      } catch {
        // Nothing else to do: the entry stays and is read again next time.
      }
    },
    subscribe(jobId, listener) {
      const events = options.events;
      if (!events) return () => {};
      const key = scheduleDraftKey(jobId);
      const handle = (event: { key: string | null; newValue: string | null }) => {
        if (event.key !== key) return;
        const decoded = decode(jobId, event.newValue);
        // Another tab's in-flight save is its own; do not treat it as an unknown outcome here.
        if (decoded === 'damaged') return;
        listener(decoded.status === 'loaded' ? { ...decoded, record: { ...decoded.record, saveState: decoded.recoveredFromSending ? 'sending' : decoded.record.saveState } } : decoded);
      };
      events.addEventListener('storage', handle);
      return () => events.removeEventListener('storage', handle);
    },
  };
}

/** `localStorage` when this browser allows writing to it, otherwise memory only. */
export function browserScheduleDraftStorage(): ScheduleDraftStorage {
  let backing: KeyValueStorage | null = null;
  try {
    const candidate = globalThis.localStorage;
    const probe = `${prefix}probe`;
    candidate.setItem(probe, '1');
    candidate.removeItem(probe);
    backing = candidate;
  } catch {
    backing = null;
  }
  const events = typeof window === 'undefined' ? undefined : (window as unknown as StorageEvents);
  return createScheduleDraftStorage(backing, { events });
}
