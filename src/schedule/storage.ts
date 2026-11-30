/**
 * Device storage for the offline Schedule draft, so edits survive a reload, a crash or a closed tab.
 *
 * - Each job's record is one JSON entry in `localStorage` (`diligent.schedule.draft.v1:<jobId>`).
 * - A record that was `sending` when the page closed comes back `uncertain`, so the server is read before anything
 *   is sent again (check-then-retry).
 * - A stored entry that cannot be read is moved aside, never silently replaced, and reported. When it cannot be moved
 *   aside (storage full or blocked), it stays where it is and this device keeps no copy of the job's draft until a
 *   later save manages to move it: a save never writes over it.
 * - When the browser gives no usable storage (private mode, blocked site data, quota), the draft falls back to memory
 *   and says so: `durable` is false and the screen tells the person edits will not survive a reload.
 * - When storage can be read but not written (full, or read-only), a draft already on the device is still read and
 *   shown; new edits are kept in memory over it, the stored entry is left untouched, and `durable` is false.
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
  /**
   * The stored entry could not be read and nothing was loaded. It was kept under `movedTo`, or, when `movedTo` is null,
   * it could not be copied aside and was left in place: `save` then refuses to write over it until it can be moved.
   */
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

/**
 * Reads come from memory first, then from `backing`; writes and removals stay in memory, so the stored entries are
 * read but never changed.
 */
function readThroughMemory(backing: KeyValueStorage): KeyValueStorage {
  const values = new Map<string, string | null>();
  return {
    getItem: (key) => (values.has(key) ? values.get(key)! : backing.getItem(key)),
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.set(key, null),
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
  options: { events?: StorageEvents; now?: () => string; readOnly?: boolean } = {},
): ScheduleDraftStorage {
  const durable = backing !== null && !options.readOnly;
  const store = backing === null ? memoryStorage() : options.readOnly ? readThroughMemory(backing) : backing;
  const now = options.now ?? (() => new Date().toISOString());
  /** Keys holding an unreadable entry that could not be copied aside. Writing there would destroy it. */
  const held = new Set<string>();

  /** Copy an unreadable entry beside its key and remove it. Returns where it went, or null when that failed. */
  function moveAside(key: string, text: string): string | null {
    const movedTo = `${key}.unreadable.${now()}`;
    try {
      store.setItem(movedTo, text);
    } catch {
      return null;
    }
    try {
      store.removeItem(key);
    } catch {
      // The copy is safe; the original is still at the key and is replaced by the next save.
    }
    held.delete(key);
    return movedTo;
  }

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
      const movedTo = moveAside(key, text ?? '');
      if (movedTo === null) held.add(key);
      return { status: 'damaged', movedTo };
    },
    save(record) {
      const key = scheduleDraftKey(record.jobId);
      if (held.has(key)) {
        // Try once more to set the unreadable entry aside; never write over it.
        let text: string | null;
        try {
          text = store.getItem(key);
        } catch {
          return false;
        }
        if (text !== null && moveAside(key, text) === null) return false;
        held.delete(key);
      }
      try {
        store.setItem(key, JSON.stringify({ version: 1, record }));
        return true;
      } catch {
        return false;
      }
    },
    remove(jobId) {
      // An unreadable entry that could not be set aside is kept, not deleted.
      if (held.has(scheduleDraftKey(jobId))) return;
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

/**
 * Draft storage over a browser `Storage`. Writable: used directly. Readable but not writable (full, read-only): its
 * existing entries are still read, new edits stay in memory and `durable` is false. Neither, or absent: memory only.
 */
export function deviceScheduleDraftStorage(
  candidate: KeyValueStorage | null,
  options: { events?: StorageEvents; now?: () => string } = {},
): ScheduleDraftStorage {
  if (candidate === null) return createScheduleDraftStorage(null, options);
  const probe = `${prefix}probe`;
  try {
    candidate.setItem(probe, '1');
    candidate.removeItem(probe);
    return createScheduleDraftStorage(candidate, options);
  } catch {
    // Not writable; check whether it can still be read.
  }
  try {
    candidate.getItem(probe);
  } catch {
    return createScheduleDraftStorage(null, options);
  }
  return createScheduleDraftStorage(candidate, { ...options, readOnly: true });
}

/** `localStorage` when this browser allows it (read-only when it cannot be written), otherwise memory only. */
export function browserScheduleDraftStorage(): ScheduleDraftStorage {
  let candidate: KeyValueStorage | null = null;
  try {
    candidate = globalThis.localStorage ?? null;
  } catch {
    candidate = null;
  }
  const events = typeof window === 'undefined' ? undefined : (window as unknown as StorageEvents);
  return deviceScheduleDraftStorage(candidate, { events });
}
