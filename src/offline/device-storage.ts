import { getHostedWorkspaceIdentityForDraft, type HostedWorkspaceIdentity } from '../ui/hosted-session.ts';

/** The part of the Web Storage API this module uses. Tests pass a Map-backed stand-in. */
export type KeyValueStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type LoadedDeviceDraft<T> =
  | { status: 'none' }
  | { status: 'loaded'; record: T; recoveredFromSending: boolean }
  /**
   * The stored entry could not be read and nothing was loaded. It was kept under `movedTo`, or, when `movedTo` is null,
   * it could not be copied aside and was left in place: `save` then refuses to write over it until it can be moved.
   */
  | { status: 'damaged'; movedTo: string | null };

export type DeviceDraftStorage<T> = {
  /** False when edits live only in memory and will not survive a reload. */
  durable: boolean;
  load: (jobId: string) => LoadedDeviceDraft<T>;
  /** Returns false when the write failed (for example, storage is full). The in-memory record is still current. */
  save: (record: T) => boolean;
  remove: (jobId: string) => void;
  /** Called when another tab changes this job's draft. Returns an unsubscribe function. */
  subscribe: (jobId: string, listener: (loaded: LoadedDeviceDraft<T>) => void) => () => void;
  /** Returns the hosted workspace identity stamped on this job's stored draft envelope, if any. */
  workspaceOf?: (jobId: string) => HostedWorkspaceIdentity | null;
};

type DeviceDraft<T> = {
  prefix: string;
  /** Validate the stored v1 envelope and its record for this job. */
  parse: (jobId: string, value: unknown) => T | null;
  /** A live storage event must not recover another tab's in-flight send as a reload would. */
  afterReload: (record: T, source: 'reload' | 'storage-event') => { record: T; recoveredFromSending: boolean };
};

export type DeviceStorageOptions = { events?: StorageEvents; now?: () => string };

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
export function createDeviceStorage<T extends { jobId: string }>(
  draft: DeviceDraft<T>,
  backing: KeyValueStorage | null,
  options: DeviceStorageOptions & { readOnly?: boolean } = {},
): DeviceDraftStorage<T> {
  const keyFor = (jobId: string) => draft.prefix + jobId;
  const durable = backing !== null && !options.readOnly;
  const store = backing === null ? memoryStorage() : options.readOnly ? readThroughMemory(backing) : backing;
  const now = options.now ?? (() => new Date().toISOString());
  /** Keys holding an unreadable entry that could not be copied aside. Writing there would destroy it. */
  const held = new Set<string>();
  /** Hosted workspace identity stamped on each stored draft key so subsequent saves never overwrite it. */
  const workspaces = new Map<string, HostedWorkspaceIdentity>();

  function parseEnvelopeWorkspace(value: unknown): HostedWorkspaceIdentity | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const ws = (value as { workspace?: unknown }).workspace;
    if (!ws || typeof ws !== 'object' || Array.isArray(ws)) return null;
    const candidate = ws as Partial<HostedWorkspaceIdentity>;
    if (typeof candidate.origin !== 'string' || !candidate.origin || typeof candidate.email !== 'string' || !candidate.email.trim()) return null;
    const workspaceId = typeof candidate.workspaceId === 'string' && candidate.workspaceId.trim() ? candidate.workspaceId.trim() : undefined;
    return {
      origin: candidate.origin,
      email: candidate.email.trim().toLowerCase(),
      ...(workspaceId ? { workspaceId } : {}),
    };
  }

  function readStoredWorkspace(key: string): HostedWorkspaceIdentity | null {
    const cached = workspaces.get(key);
    if (cached) return cached;
    try {
      const text = store.getItem(key);
      if (!text) return null;
      const parsed = parseEnvelopeWorkspace(JSON.parse(text));
      if (parsed) workspaces.set(key, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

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

  function decode(jobId: string, text: string | null, source: 'reload' | 'storage-event'): LoadedDeviceDraft<T> | 'damaged' {
    if (text === null) return { status: 'none' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return 'damaged';
    }
    const record = draft.parse(jobId, parsed);
    if (!record) return 'damaged';
    const workspace = parseEnvelopeWorkspace(parsed);
    if (workspace) workspaces.set(keyFor(jobId), workspace);
    return { status: 'loaded', ...draft.afterReload(record, source) };
  }

  return {
    durable,
    load(jobId) {
      const key = keyFor(jobId);
      let text: string | null;
      try {
        text = store.getItem(key);
      } catch {
        return { status: 'none' };
      }
      const decoded = decode(jobId, text, 'reload');
      if (decoded !== 'damaged') return decoded;
      // Keep the unreadable entry beside the job's key rather than overwrite it.
      const movedTo = moveAside(key, text ?? '');
      if (movedTo === null) held.add(key);
      return { status: 'damaged', movedTo };
    },
    save(record) {
      const key = keyFor(record.jobId);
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
        const workspace = readStoredWorkspace(key) ?? getHostedWorkspaceIdentityForDraft();
        if (workspace) workspaces.set(key, workspace);
        store.setItem(key, JSON.stringify(workspace ? { version: 1, record, workspace } : { version: 1, record }));
        return true;
      } catch {
        return false;
      }
    },
    remove(jobId) {
      // An unreadable entry that could not be set aside is kept, not deleted.
      if (held.has(keyFor(jobId))) return;
      workspaces.delete(keyFor(jobId));
      try {
        store.removeItem(keyFor(jobId));
      } catch {
        // Nothing else to do: the entry stays and is read again next time.
      }
    },
    workspaceOf(jobId) {
      return readStoredWorkspace(keyFor(jobId));
    },
    subscribe(jobId, listener) {
      const events = options.events;
      if (!events) return () => {};
      const key = keyFor(jobId);
      const handle = (event: { key: string | null; newValue: string | null }) => {
        if (event.key !== key) return;
        const decoded = decode(jobId, event.newValue, 'storage-event');
        // Another tab's in-flight save is its own; do not treat it as an unknown outcome here.
        if (decoded === 'damaged') return;
        listener(decoded);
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
export function selectDeviceStorage<T extends { jobId: string }>(
  draft: DeviceDraft<T>,
  candidate: KeyValueStorage | null,
  options: DeviceStorageOptions = {},
): DeviceDraftStorage<T> {
  if (candidate === null) return createDeviceStorage(draft, null, options);
  const probe = `${draft.prefix}probe`;
  try {
    candidate.setItem(probe, '1');
    candidate.removeItem(probe);
    return createDeviceStorage(draft, candidate, options);
  } catch {
    // Not writable; check whether it can still be read.
  }
  try {
    candidate.getItem(probe);
  } catch {
    return createDeviceStorage(draft, null, options);
  }
  return createDeviceStorage(draft, candidate, { ...options, readOnly: true });
}

/** `localStorage` when this browser allows it (read-only when it cannot be written), otherwise memory only. */
export function browserDeviceStorage<T extends { jobId: string }>(draft: DeviceDraft<T>): DeviceDraftStorage<T> {
  let candidate: KeyValueStorage | null = null;
  try {
    candidate = globalThis.localStorage ?? null;
  } catch {
    candidate = null;
  }
  const events = typeof window === 'undefined' ? undefined : (window as unknown as StorageEvents);
  return selectDeviceStorage(draft, candidate, { events });
}
