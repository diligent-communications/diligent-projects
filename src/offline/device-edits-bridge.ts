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
/**
 * A finish that could not be delivered is sent again, unchanged, at the poll cadence: at most this many more times, and
 * only within this window from when the claim was sent. The server's result window (90 s) starts at its own claim time,
 * which is later, so the page stops well before the result could read as unknown for want of a live page.
 */
const finishRetries = 8;
const finishRetryWindowMs = 20_000;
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
  /** Waits between finish deliveries; tests replace it. */
  wait?: (ms: number) => Promise<void>;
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

  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  function send(route: string, body: string, keepalive = false) {
    return fetcher(`/api/device-page/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive,
      signal: keepalive ? undefined : AbortSignal.timeout(3_000),
    });
  }

  async function post<T>(route: string, body: object, keepalive = false): Promise<T> {
    const response = await send(route, JSON.stringify({ ...session, ...body }), keepalive);
    if (!response.ok) throw new Error(`Device page ${route} returned ${response.status}`);
    return await response.json() as T;
  }

  /**
   * Deliver the already computed outcome. The same serialized body (this session, request ID and outcome) is sent
   * again only after a held mailbox (423 device_mailbox_busy), a network failure or timeout, or a server error, while
   * this page is open and within the finish budget. The server records a finish once and answers a repeat with a
   * no-op, so a finish whose answer was lost is harmless to send again. Any other answer is final. Nothing is claimed,
   * run or computed again; if the outcome cannot be delivered, the server's own window makes it unknown.
   */
  async function deliverFinish(body: string, claimSentAt: number) {
    for (let attempt = 0; ; attempt += 1) {
      let retry: boolean;
      try {
        const response = await send('finish', body);
        if (response.ok) return;
        if (response.status === 423) {
          // Reading the body is still transport: an interruption or timeout here is retried like a failed request.
          // Only a body that arrived and is not the mailbox refusal is final.
          const text = await response.text();
          let refusal: { code?: unknown } | null = null;
          try {
            refusal = JSON.parse(text) as { code?: unknown } | null;
          } catch {
            refusal = null;
          }
          retry = refusal?.code === 'device_mailbox_busy';
        } else {
          retry = response.status >= 500;
        }
      } catch {
        retry = true;
      }
      if (!retry || attempt >= finishRetries || !open || Date.now() >= claimSentAt + finishRetryWindowMs) return;
      await wait(pollMs);
      if (!open || Date.now() >= claimSentAt + finishRetryWindowMs) return;
    }
  }

  async function dispatch(command: DeviceCommand) {
    const subject = command.subject.slice(profileId.length + 1);
    await options.lock(subject, async () => {
      const live = () => open && Date.now() < command.expiresAt;
      if (!live()) return;
      const claimSentAt = Date.now();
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
      // The first delivery is always attempted, even if the page is closing; later ones only while it is open.
      await deliverFinish(JSON.stringify({ ...session, requestId: command.requestId, outcome }), claimSentAt);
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
