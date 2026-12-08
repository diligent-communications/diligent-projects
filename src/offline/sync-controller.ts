import { isHostedSyncPaused, subscribeHostedRuntime } from '../ui/hosted-session.ts';

export type Timers = {
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  now: () => number;
};

/** Waits after the 1st, 2nd, 3rd and later consecutive failures. The last one repeats. */
export const retryDelaysMs: readonly number[] = [2_000, 4_000, 8_000, 15_000];

export type SyncController = {
  /** Something may need sending: run now unless a run is going or a backoff timer is already waiting. */
  kick: () => void;
  /**
   * Reconnect, focus or Check now: cancel any wait and run at once. A `sending` left by another tab is taken over
   * once its lease has run out, or at once with `takeOverSending`. A synced copy reads the server for a newer revision.
   */
  checkNow: (options?: { takeOverSending?: boolean }) => Promise<void>;
  /** True while a retry timer is set. */
  retryPending: () => boolean;
  /** True while a run is going: reading, sending or settling a send. Fakes may leave it out. */
  syncing?: () => boolean;
  dispose: () => void;
};

export type SyncAccess<T> = { get: () => T; set: (next: T) => void };
export type SyncStep = 'idle' | 'sent' | 'checked' | 'unknown' | 'unreachable' | 'paused';
export type SyncControllerOptions = {
  timers?: Timers;
  delays?: readonly number[];
  leaseMs?: number;
  maxSteps?: number;
  /** Pause automatic sync (for example while hosted Cloudflare Access sign-in is required or workspace is unverified). */
  isPaused?: () => boolean;
  /** True while the browser reports no network connection, so failed steps pause instead of spinning on timers. */
  isOffline?: () => boolean;
};

type SyncDriver<T> = {
  needsWork: (record: T) => boolean;
  step: (access: SyncAccess<T>, options: { retryScheduled: boolean; now: () => number }) => Promise<SyncStep>;
  isSending: (record: T) => boolean;
  sendingAt: (record: T) => number | null | undefined;
  recoverStaleSending: (record: T, now: number, leaseMs: number) => T;
  refresh: (access: SyncAccess<T>, record: T) => Promise<unknown> | false;
};

const defaultLeaseMs = 30_000;

/** Drive one device record with bounded backoff and recovery of another tab's stale send. */
export function createSyncController<T extends object>(
  access: { get: () => T | null; set: (next: T) => void },
  driver: SyncDriver<T>,
  options: SyncControllerOptions = {},
): SyncController {
  const timers: Timers = options.timers ?? {
    setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
  };
  const delays = options.delays ?? retryDelaysMs;
  const leaseMs = options.leaseMs ?? defaultLeaseMs;
  const maxSteps = options.maxSteps ?? 6;
  const isPaused = options.isPaused ?? isHostedSyncPaused;
  const isOffline = options.isOffline ?? (() => typeof navigator !== 'undefined' && navigator.onLine === false);
  let failures = 0;
  let timer: unknown = null;
  let leaseTimer: unknown = null;
  let running = false;
  let again = false;
  let disposed = false;

  // An answer that arrives after dispose is dropped. The screen that owned this controller is gone, so its record may
  // be stale: writing it would replace newer device edits. The stored record still says `sending`, which the next
  // mount loads as `uncertain` and settles by check-then-retry.
  const recordAccess: SyncAccess<T> = {
    get: () => access.get()!,
    set: (next) => {
      if (!disposed) access.set(next);
    },
  };

  const clearTimer = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };
  const clearLease = () => {
    if (leaseTimer !== null) timers.clearTimeout(leaseTimer);
    leaseTimer = null;
  };

  const needsWork = (record: T | null) => record !== null && driver.needsWork(record);

  const retryIn = (ms: number) => {
    clearTimer();
    timer = timers.setTimeout(() => {
      timer = null;
      void run();
    }, ms);
  };

  /** Another tab's `sending` (this controller is not running): wait out its lease, then treat it as unknown. */
  const watchForeignSending = () => {
    const record = access.get();
    if (disposed || running || !record || !driver.isSending(record) || leaseTimer !== null) return;
    const sendingAt = driver.sendingAt(record);
    const age = typeof sendingAt === 'number' ? timers.now() - sendingAt : leaseMs;
    leaseTimer = timers.setTimeout(() => {
      leaseTimer = null;
      const latest = access.get();
      if (disposed || running || !latest || !driver.isSending(latest)) return;
      const recovered = driver.recoverStaleSending(latest, timers.now(), leaseMs);
      if (recovered === latest) return watchForeignSending();
      access.set(recovered);
      void run();
    }, Math.max(0, leaseMs - age));
  };

  const unsubscribeRuntime = options.isPaused ? null : subscribeHostedRuntime(() => {
    if (isPaused()) clearTimer();
  });

  async function run(): Promise<void> {
    if (disposed || isPaused()) {
      clearTimer();
      return;
    }
    if (running) {
      again = true;
      return;
    }
    running = true;
    clearLease();
    try {
      do {
        again = false;
        for (let step = 0; step < maxSteps; step += 1) {
          if (disposed || isPaused() || !needsWork(access.get())) break;
          const retryScheduled = !disposed && !isPaused() && !isOffline();
          const outcome = await driver.step(recordAccess, { retryScheduled, now: timers.now });
          if (outcome === 'paused' || isPaused()) {
            clearTimer();
            return;
          }
          if (outcome === 'unknown' || outcome === 'unreachable') {
            if (isOffline()) {
              clearTimer();
              return;
            }
            failures += 1;
            if (!disposed) retryIn(delays[Math.min(failures - 1, delays.length - 1)]!);
            return;
          }
          // Only an answer from the save itself resets the backoff. A read that leads to a resend does not, so a
          // save that keeps failing while reads work still waits longer each time.
          if (outcome === 'sent') failures = 0;
          if (outcome === 'idle') {
            if (!again) return;
            break;
          }
        }
      } while (again && !disposed && !isPaused());
      // Still work after the step budget (edits keep arriving): continue on a timer, never in a tight loop.
      if (!disposed && !isPaused() && !isOffline() && needsWork(access.get())) retryIn(delays[0]!);
    } finally {
      running = false;
      watchForeignSending();
    }
  }

  return {
    kick() {
      if (disposed || isPaused() || isOffline()) return;
      watchForeignSending();
      if (timer !== null || !needsWork(access.get())) return;
      void run();
    },
    async checkNow(checkOptions = {}) {
      if (disposed || isPaused()) return;
      clearTimer();
      failures = 0;
      const record = access.get();
      if (record && driver.isSending(record) && !running) {
        const recovered = driver.recoverStaleSending(record, timers.now(), checkOptions.takeOverSending ? 0 : leaseMs);
        if (recovered !== record) {
          clearLease();
          access.set(recovered);
        }
      }
      const latest = access.get();
      const refresh = latest && !running ? driver.refresh(recordAccess, latest) : false;
      if (refresh) {
        await refresh;
        return;
      }
      await run();
    },
    retryPending: () => timer !== null && !isPaused(),
    syncing: () => running,
    dispose() {
      disposed = true;
      clearTimer();
      clearLease();
      unsubscribeRuntime?.();
    },
  };
}
