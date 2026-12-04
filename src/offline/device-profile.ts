/**
 * The paired desktop profile's shell owner: one tab of this browser profile, the elected shell tab, offers the stored
 * Schedule and Draws drafts whose screen is not open, so an agent can settle them while the person works elsewhere.
 * When that tab closes, the next waiting tab takes over. Pages off the paired loopback origin, or without Web Locks,
 * do nothing.
 */
import { browserDrawsDraftStorage, peekDrawsDraft } from '../draws/draft-storage.ts';
import { drawsDraftTransport } from '../draws/draft-sync.ts';
import { httpScheduleTransport } from '../schedule/http-transport.ts';
import { browserScheduleDraftStorage } from '../schedule/storage.ts';
import { isDevicePageOrigin } from './device-edits.ts';
import { openDeviceScreens, registerDeviceInventory, withoutDeviceScreen } from './device-edits-bridge.ts';
import { createDrawsProfile } from './draws-profile.ts';
import { createScheduleProfile } from './schedule-profile.ts';

const shellLock = 'diligent.device-edits.shell';

function storageKeys() {
  const keys: string[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key !== null) keys.push(key);
  }
  return keys;
}

export function startDeviceProfile() {
  if (!isDevicePageOrigin(location.origin) || !navigator.locks) return;
  const screens = { openScreens: openDeviceScreens, withoutScreen: withoutDeviceScreen, keys: storageKeys };
  const schedule = createScheduleProfile({ ...screens, storage: browserScheduleDraftStorage(), transport: httpScheduleTransport() });
  const drawsStorage = browserDrawsDraftStorage();
  const draws = createDrawsProfile({
    ...screens,
    peek: (jobId) => peekDrawsDraft(jobId),
    save: (record) => drawsStorage.save(record),
    durable: drawsStorage.durable,
    transport: drawsDraftTransport(),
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
  registerDeviceInventory(() => elected ? schedule() : Promise.resolve([]));
  registerDeviceInventory(() => elected ? draws() : Promise.resolve([]));
  stand();
  window.addEventListener('pagehide', () => resign());
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) stand();
  });
}
