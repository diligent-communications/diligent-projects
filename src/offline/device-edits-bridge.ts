import {
  deviceRefusal,
  isDevicePageOrigin,
  type DeviceCommand,
  type DeviceOutcome,
  type DeviceScan,
  type DeviceSnapshot,
} from './device-edits.ts';
import { forgetDevicePairing, readDevicePairing, watchDevicePairing } from './device-pairing.ts';
import type { KeyValueStorage } from './device-storage.ts';

export type DeviceAdapter = {
  subject: string;
  scan: () => Promise<DeviceSnapshot | null>;
  run: (command: DeviceCommand, applied: () => void, live: () => boolean) => Promise<DeviceOutcome>;
};

type Lock = <T>(subject: string, action: () => Promise<T>) => Promise<T>;
/**
 * Adapters for persisted subjects no mounted screen of this page holds: read again before every scan, so the inventory
 * follows the stored drafts. Null means the inventory could not be read, which makes the whole scan unknown.
 */
export type DeviceInventory = () => Promise<DeviceAdapter[] | null>;

const subjectLocks = 'diligent.device-edits/';
/** Held in shared mode by every mounted screen of a subject, in any tab of this browser profile. */
const screenLocks = 'diligent.device-edits.screen/';
const pollMs = 650;
/**
 * A finish that could not be delivered is sent again, unchanged, at the poll cadence: at most this many more times, and
 * only within this window from when the claim was sent. The server's result window (90 s) starts at its own claim time,
 * which is later, so the page stops well before the result could read as unknown for want of a live page.
 */
const finishRetries = 8;
const finishRetryWindowMs = 20_000;
const adapters = new Map<string, DeviceAdapter>();

const inventories = new Set<DeviceInventory>();

export function registerDeviceAdapter(adapter: DeviceAdapter) {
  adapters.set(adapter.subject, adapter);
  return () => {
    if (adapters.get(adapter.subject) === adapter) adapters.delete(adapter.subject);
  };
}

/** Add a shell-level inventory of persisted subjects. A mounted screen's adapter for the same subject takes precedence. */
export function registerDeviceInventory(inventory: DeviceInventory) {
  inventories.add(inventory);
  return () => void inventories.delete(inventory);
}

async function allInventories(): Promise<DeviceAdapter[] | null> {
  const found = await Promise.all([...inventories].map((inventory) => inventory()));
  return found.some((adapters) => adapters === null) ? null : found.flat() as DeviceAdapter[];
}

/**
 * Mark a subject's screen as open for as long as it is mounted, so the shell's background owner in any tab leaves the
 * subject to that screen. `onHeld` runs once the screen holds the subject: until then a background choice may still be
 * settling it, and the screen must not load, edit or sync the subject. Off the paired loopback origin, or without Web
 * Locks, there is no background owner and `onHeld` runs at once. Returns the release.
 */
export function holdDeviceScreen(subject: string, onHeld: () => void = () => {}) {
  if (typeof navigator === 'undefined' || !navigator.locks || typeof location === 'undefined' || !isDevicePageOrigin(location.origin)) {
    onHeld();
    return () => {};
  }
  const abort = new AbortController();
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  navigator.locks.request(screenLocks + subject, { mode: 'shared', signal: abort.signal }, () => {
    if (!abort.signal.aborted) onHeld();
    return held;
  }).catch(() => {});
  return () => {
    abort.abort();
    release();
  };
}

/** The subjects whose screen is open in some tab of this profile, or null when that cannot be read. */
export async function openDeviceScreens(): Promise<ReadonlySet<string> | null> {
  if (typeof navigator === 'undefined' || !navigator.locks) return null;
  try {
    const { held = [] } = await navigator.locks.query();
    return new Set(held.filter((lock) => lock.mode === 'shared' && lock.name?.startsWith(screenLocks))
      .map((lock) => lock.name!.slice(screenLocks.length)));
  } catch {
    return null;
  }
}

/**
 * Run a background choice only while no screen of the subject is open in any tab, and keep one from being marked open
 * until the choice ends. `held` is false when a screen is open: the choice belongs to that screen.
 */
export function withoutDeviceScreen<T>(subject: string, run: (held: boolean) => Promise<T>): Promise<T> {
  if (typeof navigator === 'undefined' || !navigator.locks) return run(false);
  return navigator.locks.request(screenLocks + subject, { mode: 'exclusive', ifAvailable: true }, (lock) => run(lock !== null));
}

export const withDeviceSubjectLock: Lock = async (subject, run) => {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(subjectLocks + subject, run);
  }
  // The regular Schedule buttons still work on browsers where the bridge cannot run.
  return run();
};

/**
 * The bridge for one tab of a paired profile, or null when this profile is not paired here or the page is not on the
 * local API's origin. Each tab has its own fresh session, and every callback carries the profile's grant: when the
 * local API answers that the pairing ended, the client stops and, for a revoked pairing, forgets the grant.
 */
export function createDeviceBridgeClient(options: {
  origin: string;
  storage: KeyValueStorage;
  fetcher?: typeof fetch;
  adapters: ReadonlyMap<string, DeviceAdapter>;
  /** Persisted subjects outside the mounted screens. Without it the page offers only its mounted adapters. */
  inventory?: DeviceInventory;
  lock: Lock;
  /** Waits between finish deliveries; tests replace it. */
  wait?: (ms: number) => Promise<void>;
}) {
  if (!isDevicePageOrigin(options.origin)) return null;
  const pairing = readDevicePairing(options.storage);
  if (!pairing) return null;
  const { profileId } = pairing;
  const session = { profileId, sessionId: crypto.randomUUID(), grant: pairing.grant, installationId: pairing.installationId };
  const fetcher = options.fetcher ?? fetch;
  let open = true;
  let scanning = false;
  let handling: Promise<void> | null = null;
  /** The inventory's adapters from the latest scan, for subjects no mounted screen holds. */
  let background = new Map<string, DeviceAdapter>();
  /** One effective owner per subject: the mounted screen, else the shell's background adapter. */
  const owner = (subject: string) => options.adapters.get(subject) ?? background.get(subject);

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

  /** The local API no longer accepts this pairing: stop, and forget a grant it revoked. */
  async function ended(response: Response) {
    if (response.status !== 403) return;
    const code = (await response.clone().json().catch(() => null) as { code?: unknown } | null)?.code;
    if (code !== 'device_not_paired' && code !== 'device_pairing_revoked') return;
    open = false;
    if (code === 'device_pairing_revoked' && readDevicePairing(options.storage)?.grant === pairing!.grant) forgetDevicePairing(options.storage);
  }

  async function post<T>(route: string, body: object, keepalive = false): Promise<T> {
    const response = await send(route, JSON.stringify({ ...session, ...body }), keepalive);
    if (!response.ok) {
      await ended(response);
      throw new Error(`Device page ${route} returned ${response.status}`);
    }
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
        await ended(response);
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
      const adapter = owner(subject);
      const owned = () => live() && adapter !== undefined && owner(subject) === adapter;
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
          const stored = options.inventory ? await options.inventory() : [];
          if (stored !== null) background = new Map(stored.filter((adapter) => !options.adapters.has(adapter.subject)).map((adapter) => [adapter.subject, adapter]));
          const mounted = [...options.adapters.values(), ...background.values()];
          const subjects = await Promise.all(mounted.map((adapter) => adapter.scan()));
          if (stored !== null && mounted.length > 0 && subjects.every((subject) => subject !== null)
            && mounted.every((adapter) => owner(adapter.subject) === adapter)) {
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
    /** False once closed, or once the local API ended this profile's pairing. */
    get open() { return open; },
    async close() {
      open = false;
      await post('close', {}, true).catch(() => {});
    },
  };
}

/**
 * Start one bridge per page while this profile is paired. An unpaired profile starts none, so nothing of it is
 * published; pairing or unpairing in any tab starts or stops it here. The app's offline features work without it.
 */
export function startDeviceEdits() {
  if (!isDevicePageOrigin(location.origin) || !navigator.locks) return;
  let client: ReturnType<typeof createDeviceBridgeClient> = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pageOpen = true;
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    void client?.close();
    client = null;
  };
  const start = async () => {
    await navigator.locks.request(subjectLocks + 'profile', () => {
      if (!pageOpen || client) return;
      client = createDeviceBridgeClient({ origin: location.origin, storage: localStorage, adapters, inventory: allInventories, lock: withDeviceSubjectLock });
    });
    if (!pageOpen || !client || timer !== undefined) return;
    const running = client;
    void running.tick();
    timer = setInterval(() => {
      if (!running.open) {
        // The pairing ended: this tab publishes nothing more until the profile is paired again.
        if (client === running) stop();
        return;
      }
      void running.tick();
    }, pollMs);
  };
  void start().catch(() => {});
  watchDevicePairing(() => {
    // A new pairing starts a fresh session with its own grant; an ended one stops here at once.
    stop();
    if (pageOpen) void start().catch(() => {});
  });
  window.addEventListener('pagehide', () => {
    pageOpen = false;
    stop();
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    pageOpen = true;
    void start().catch(() => {});
  });
}
