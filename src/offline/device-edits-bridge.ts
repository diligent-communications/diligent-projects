import {
  deviceRefusal,
  isDevicePageOrigin,
  type DeviceCommand,
  type DeviceOutcome,
  type DeviceScan,
  type DeviceSnapshot,
} from './device-edits.ts';
import type { KeyValueStorage } from './device-storage.ts';

export type DeviceAdapter = {
  subject: string;
  scan: () => Promise<DeviceSnapshot | null>;
  run: (command: DeviceCommand, applied: () => void, live: () => boolean) => Promise<DeviceOutcome>;
};

type Lock = <T>(subject: string, action: () => Promise<T>) => Promise<T>;

const profileKey = 'diligent.device-edits.profile.v1';
const subjectLocks = 'diligent.device-edits/';
const pollMs = 650;
const adapters = new Map<string, DeviceAdapter>();

export function registerDeviceAdapter(adapter: DeviceAdapter) {
  adapters.set(adapter.subject, adapter);
  return () => {
    if (adapters.get(adapter.subject) === adapter) adapters.delete(adapter.subject);
  };
}

export const withDeviceSubjectLock: Lock = async (subject, run) => {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(subjectLocks + subject, run);
  }
  // The regular Schedule buttons still work on browsers where the bridge cannot run.
  return run();
};

export function createDeviceBridgeClient(options: {
  origin: string;
  storage: KeyValueStorage;
  fetcher?: typeof fetch;
  adapters: ReadonlyMap<string, DeviceAdapter>;
  lock: Lock;
}) {
  if (!isDevicePageOrigin(options.origin)) return null;
  let profileId: string;
  try {
    profileId = options.storage.getItem(profileKey) || crypto.randomUUID();
    options.storage.setItem(profileKey, profileId);
  } catch {
    return null;
  }
  const session = { profileId, sessionId: crypto.randomUUID() };
  const fetcher = options.fetcher ?? fetch;
  let open = true;
  let scanning = false;
  let handling: Promise<void> | null = null;

  async function post<T>(route: string, body: object, keepalive = false): Promise<T> {
    const response = await fetcher(`/api/device-page/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...session, ...body }),
      keepalive,
      signal: keepalive ? undefined : AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error(`Device page ${route} returned ${response.status}`);
    return await response.json() as T;
  }

  async function dispatch(command: DeviceCommand) {
    const subject = command.subject.slice(profileId.length + 1);
    await options.lock(subject, async () => {
      const live = () => open && Date.now() < command.expiresAt;
      if (!live()) return;
      const { claimed } = await post<{ claimed: boolean }>('claim', { requestId: command.requestId });
      if (!claimed) return;
      const adapter = options.adapters.get(subject);
      const owned = () => live() && adapter !== undefined && options.adapters.get(subject) === adapter;
      let applied = false;
      let checkpoint: Promise<unknown> | undefined;
      const markApplied = () => {
        applied = true;
        checkpoint ??= post('applied', { requestId: command.requestId }).catch(() => {});
      };
      let outcome: DeviceOutcome;
      try {
        if (!owned() || !adapter) {
          outcome = deviceRefusal('device_not_live', 'The Schedule workspace is no longer open in this session.');
        } else {
          outcome = await adapter.run(command, markApplied, owned);
        }
      } catch {
        outcome = { status: 'outcome_unknown', appliedOnDevice: applied };
      }
      await checkpoint;
      await post('finish', { requestId: command.requestId, outcome });
    });
  }

  return {
    async tick() {
      if (!open || scanning) return;
      scanning = true;
      try {
        let scan: DeviceScan = { status: 'unknown' };
        try {
          const mounted = [...options.adapters.values()];
          const subjects = await Promise.all(mounted.map((adapter) => adapter.scan()));
          if (mounted.length > 0 && subjects.every((subject) => subject !== null)
            && mounted.every((adapter) => options.adapters.get(adapter.subject) === adapter)) {
            scan = { status: 'ready', subjects };
          }
        } catch {
          // A failed scan never advertises an empty list.
        }
        if (!open) return;
        const { command } = await post<{ command: DeviceCommand | null }>('exchange', { scan });
        if (command && !handling && open) {
          handling = dispatch(command).catch(() => {}).finally(() => { handling = null; });
        }
      } catch {
        // With the local API unreachable, the lease expires and Schedule keeps using its own device storage.
      } finally {
        scanning = false;
      }
    },
    settled: () => handling,
    async close() {
      open = false;
      await post('close', {}, true).catch(() => {});
    },
  };
}

/** Start one bridge per page. The app's existing offline features work without this bridge. */
export function startDeviceEdits() {
  if (!isDevicePageOrigin(location.origin) || !navigator.locks) return;
  let client: ReturnType<typeof createDeviceBridgeClient> = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pageOpen = true;
  const start = async () => {
    await navigator.locks.request(subjectLocks + 'profile', () => {
      if (!pageOpen) return;
      client = createDeviceBridgeClient({ origin: location.origin, storage: localStorage, adapters, lock: withDeviceSubjectLock });
    });
    if (!pageOpen || !client) return;
    void client.tick();
    timer = setInterval(() => void client?.tick(), pollMs);
  };
  void start().catch(() => {});
  window.addEventListener('pagehide', () => {
    pageOpen = false;
    clearInterval(timer);
    void client?.close();
    client = null;
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    pageOpen = true;
    void start().catch(() => {});
  });
}
