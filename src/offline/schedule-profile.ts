/**
 * The shell's Schedule owner for a paired desktop: every Schedule draft this browser profile keeps is offered to the
 * device mailbox even while the person is on another screen, so an agent can read it and settle it with the same
 * choices the Schedule screen offers.
 *
 * - The inventory reads the stored drafts without the load-time repair (no recovery of a send, no move-aside).
 *   A draft that cannot be read is listed as unreadable, with no actions.
 * - One effective owner per draft. A mounted Schedule screen in any tab owns its job: its tab publishes the draft and
 *   this inventory leaves it out. Only one tab of the profile, the elected shell tab, runs this inventory.
 * - A choice runs only while no Schedule screen for the job is open, holds a sync controller only while it runs, and
 *   sends its save before it answers: nothing is queued to surprise the person when they open Schedule later. If a
 *   screen opens in this tab meanwhile, the background stops writing and the screen settles the send from storage.
 */
import { httpScheduleTransport } from '../schedule/http-transport.ts';
import { browserScheduleDraftStorage, scheduleDraftKey, type ScheduleDraftStorage } from '../schedule/storage.ts';
import { createScheduleSyncController, type ScheduleSyncController, type ScheduleTransport } from '../schedule/sync.ts';
import { deviceRefusal, isDevicePageOrigin } from './device-edits.ts';
import {
  openDeviceScreens,
  registerDeviceInventory,
  withoutDeviceScreen,
  type DeviceAdapter,
  type DeviceInventory,
} from './device-edits-bridge.ts';
import { createScheduleDeviceActions } from './schedule-device-edits.ts';

const draftPrefix = scheduleDraftKey('');

/** Job IDs of the Schedule drafts among these storage keys. Set-aside copies and the storage probe are not drafts. */
export function storedScheduleJobs(keys: Iterable<string>) {
  const jobIds: string[] = [];
  for (const key of keys) {
    if (!key.startsWith(draftPrefix)) continue;
    const jobId = key.slice(draftPrefix.length);
    if (jobId && jobId !== 'probe' && !jobId.includes('.unreadable.')) jobIds.push(jobId);
  }
  return jobIds.sort();
}

async function versionOf(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (part) => part.toString(16).padStart(2, '0')).join('');
}

const idle: ScheduleSyncController = { kick() {}, async checkNow() {}, retryPending: () => false, dispose() {} };

class NotOwned extends Error {}

function backgroundSchedule(
  jobId: string,
  options: Pick<ScheduleProfileOptions, 'storage' | 'transport' | 'withoutScreen'>,
  busy: Set<string>,
): DeviceAdapter {
  const { storage, transport } = options;
  let owned: () => boolean = () => false;
  let controller: ScheduleSyncController | null = null;
  const get = () => {
    const stored = storage.peek(jobId);
    return stored === 'unknown' ? null : stored;
  };
  // A write lands only while this background owner still holds the draft. Otherwise the choice ends as unknown and
  // the screen that took over settles it from storage.
  const write = <T>(change: () => T) => {
    if (!owned()) throw new NotOwned();
    return change();
  };
  const actions = createScheduleDeviceActions({
    jobId, storage, transport, get,
    set: (next) => write(() => storage.save(next)),
    clear: () => write(() => storage.remove(jobId)),
    // Nothing on the device is not listed here: only stored drafts are.
    emptyKnown: () => false,
    volatile: () => false,
    // The same choices as a connected Schedule screen. A controller exists only while a choice runs.
    controller: () => controller ?? idle,
    notice: () => {},
  });
  const { subject } = actions.adapter;
  return {
    subject,
    async scan() {
      if (storage.peek(jobId) !== 'unknown') return actions.adapter.scan();
      const value = { jobId, saveState: 'unreadable' };
      return { subject, version: await versionOf(JSON.stringify(value)), value, actions: [] };
    },
    run(command, applied, live) {
      return options.withoutScreen(subject, async (held) => {
        if (!held) return deviceRefusal('device_not_live', 'The Schedule for this job is open on a screen. Read it again to choose there.');
        busy.add(jobId);
        owned = live;
        controller = createScheduleSyncController({ get, set: (next) => write(() => storage.save(next)) }, transport);
        try {
          return await actions.adapter.run(command, applied, live);
        } finally {
          controller.dispose();
          controller = null;
          owned = () => false;
          busy.delete(jobId);
        }
      });
    },
  };
}

export type ScheduleProfileOptions = {
  /** The shared, durable Schedule draft storage of this browser profile. */
  storage: ScheduleDraftStorage;
  /** Every key in that storage, or null when they cannot be listed. */
  keys: () => Iterable<string> | null;
  transport: ScheduleTransport;
  /** Subjects whose screen is open in some tab, or null when that cannot be read. */
  openScreens: () => Promise<ReadonlySet<string> | null>;
  /** Run while no screen of the subject is open; `held` is false when one is. */
  withoutScreen: <T>(subject: string, run: (held: boolean) => Promise<T>) => Promise<T>;
};

/** The inventory of stored Schedule drafts no open screen owns, with one stable adapter per job. */
export function createScheduleProfile(options: ScheduleProfileOptions): DeviceInventory {
  const owners = new Map<string, DeviceAdapter>();
  const busy = new Set<string>();
  return async () => {
    if (!options.storage.durable) return null;
    let keys: string[];
    try {
      const listed = options.keys();
      if (listed === null) return null;
      keys = [...listed];
    } catch {
      return null;
    }
    const open = await options.openScreens();
    if (open === null) return null;
    const jobIds = new Set(storedScheduleJobs(keys).filter((jobId) => !open.has(`schedule/${jobId}`)));
    // A choice in progress keeps its owner until it answers, even if it removed the draft.
    for (const jobId of busy) jobIds.add(jobId);
    for (const jobId of owners.keys()) if (!jobIds.has(jobId)) owners.delete(jobId);
    return [...jobIds].sort().map((jobId) => {
      let owner = owners.get(jobId);
      if (!owner) owners.set(jobId, owner = backgroundSchedule(jobId, options, busy));
      return owner;
    });
  };
}

const shellLock = 'diligent.device-edits.shell';

/**
 * Elect one tab of this profile as the shell owner and run the Schedule inventory there. When that tab closes, the
 * next waiting tab takes over. Pages off the paired loopback origin, or without Web Locks, do nothing.
 */
export function startScheduleProfile() {
  if (!isDevicePageOrigin(location.origin) || !navigator.locks) return;
  const profile = createScheduleProfile({
    storage: browserScheduleDraftStorage(),
    transport: httpScheduleTransport(),
    openScreens: openDeviceScreens,
    withoutScreen: withoutDeviceScreen,
    keys: () => {
      const keys: string[] = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key !== null) keys.push(key);
      }
      return keys;
    },
  });
  let elected = false;
  let resign = () => {};
  const stand = () => {
    const abort = new AbortController();
    const term = new Promise<void>((resolve) => {
      resign = () => {
        abort.abort();
        resolve();
      };
    });
    navigator.locks.request(shellLock, { signal: abort.signal }, async () => {
      elected = true;
      await term;
      elected = false;
    }).catch(() => {});
  };
  registerDeviceInventory(() => elected ? profile() : Promise.resolve([]));
  stand();
  window.addEventListener('pagehide', () => resign());
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) stand();
  });
}
