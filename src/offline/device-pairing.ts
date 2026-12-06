/**
 * Explicit local pairing of this browser profile with the agent bridge. Only a single-use handoff from the projects
 * CLI on this computer, opened on the local API's own origin, enrolls a profile. The grant it yields is kept in this
 * profile's storage for this origin and sent with every bridge callback. Width, touch, user agent and ordinary visits
 * play no part: an unpaired profile edits and saves as before, and nothing of it reaches agents.
 */
import { isDevicePageOrigin } from './device-edits.ts';
import type { KeyValueStorage } from './device-storage.ts';

export type DevicePairing = { profileId: string; grant: string; installationId: string; pairedAt: string };

/** What the Settings row shows for this tab: the stored pairing, and the latest pairing or unpairing outcome. */
export type DevicePairingNotice =
  | { kind: 'paired' }
  | { kind: 'unpaired' }
  | { kind: 'failed'; message: string };

export const devicePairingKey = 'diligent.device-edits.pairing.v1';
const pairingKey = devicePairingKey;
/** Fired on window in this tab whenever the stored pairing changes; other tabs see the storage event. */
export const devicePairingEvent = 'diligent:device-pairing';
const handoffPattern = /^[A-Za-z0-9_-]{43}$/;
/** Where a pairing link lands once its handoff is taken out of the address. */
export const pairedHref = '#/settings/agents';

let notice: DevicePairingNotice | null = null;

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200;
}

export function readDevicePairing(storage: KeyValueStorage): DevicePairing | null {
  try {
    const value = JSON.parse(storage.getItem(pairingKey) ?? 'null') as Record<string, unknown> | null;
    if (!value || !text(value.profileId) || !text(value.installationId) || !text(value.pairedAt)
      || typeof value.grant !== 'string' || !handoffPattern.test(value.grant)) return null;
    return { profileId: value.profileId, grant: value.grant, installationId: value.installationId, pairedAt: value.pairedAt };
  } catch {
    return null;
  }
}

function announce(next: DevicePairingNotice | null) {
  notice = next;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(devicePairingEvent));
}

/** Forget this profile's grant here. Agents lose nothing they could still use: the server side is revoked first. */
export function forgetDevicePairing(storage: KeyValueStorage, next: DevicePairingNotice | null = { kind: 'unpaired' }) {
  try {
    storage.removeItem(pairingKey);
  } catch {
    // Storage that cannot be written leaves a grant the server already refuses.
  }
  announce(next);
}

export function devicePairingNotice() {
  return notice;
}

/**
 * Take a pairing handoff out of the address before anything else reads it: `#pair=<handoff>` is replaced at once, in
 * place, by the Settings row that reports the outcome. Returns the handoff, '' for a malformed one, or null when the
 * address carries none.
 */
export function takePairingHandoff(location: Pick<Location, 'hash' | 'pathname' | 'search'>, history: Pick<History, 'replaceState' | 'state'>) {
  if (!location.hash.startsWith('#pair=')) return null;
  const handoff = location.hash.slice('#pair='.length);
  history.replaceState(history.state, '', `${location.pathname}${location.search}${pairedHref}`);
  return handoffPattern.test(handoff) ? handoff : '';
}

type Answer = { error?: unknown; code?: unknown; reason?: unknown };

async function refusal(response: Response) {
  const body = await response.json().catch(() => null) as Answer | null;
  return typeof body?.reason === 'string' ? body.reason : `The local API answered ${response.status}.`;
}

/** Exchange a handoff for this profile's grant on this origin, and keep it. */
export async function completeDevicePairing(handoff: string, options: { origin: string; storage: KeyValueStorage; fetcher?: typeof fetch }) {
  const fail = (message: string) => {
    announce({ kind: 'failed', message });
    return false;
  };
  if (!isDevicePageOrigin(options.origin)) return fail('Pairing works only on this computer\'s Projects address.');
  if (!handoff) return fail('This pairing link is not valid. Run the pair command again on this computer.');
  // The enrollment this profile already holds goes with the exchange, so the local API ends it in the same step: pairing
  // again never leaves an earlier grant, its sessions or its unsent mirrors live where Turn off cannot reach them.
  const held = readDevicePairing(options.storage);
  const predecessor = held ? { profileId: held.profileId, grant: held.grant, installationId: held.installationId } : undefined;
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)('/api/device-page/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handoff, ...(predecessor ? { predecessor } : {}) }),
      cache: 'no-store',
    });
  } catch {
    return fail('The local API did not answer, so this browser was not paired. Run the pair command again.');
  }
  if (!response.ok) return fail(await refusal(response));
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  const pairing = { profileId: body?.profileId, grant: body?.grant, installationId: body?.installationId, pairedAt: body?.pairedAt };
  try {
    options.storage.setItem(pairingKey, JSON.stringify(pairing));
  } catch {
    return fail('This browser could not keep the pairing in its storage, so it was not paired.');
  }
  if (!readDevicePairing(options.storage)) {
    forgetDevicePairing(options.storage, null);
    return fail('The local API answered without a usable pairing.');
  }
  announce({ kind: 'paired' });
  return true;
}

/** Turn this profile's agent access off on the local API, then forget the grant here. */
export async function unpairDevice(options: { storage: KeyValueStorage; fetcher?: typeof fetch }) {
  const pairing = readDevicePairing(options.storage);
  if (!pairing) {
    announce({ kind: 'unpaired' });
    return true;
  }
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)('/api/device-page/unpair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: pairing.profileId, sessionId: crypto.randomUUID(), grant: pairing.grant, installationId: pairing.installationId }),
      cache: 'no-store',
    });
  } catch {
    announce({ kind: 'failed', message: 'The local API did not answer, so agent access is still on. Try again when it is running.' });
    return false;
  }
  const code = response.ok ? null : (await response.clone().json().catch(() => null) as Answer | null)?.code;
  if (!response.ok && code !== 'device_not_paired' && code !== 'device_pairing_revoked') {
    announce({ kind: 'failed', message: await refusal(response) });
    return false;
  }
  forgetDevicePairing(options.storage);
  return true;
}

type PairingTarget = Pick<Window, 'addEventListener' | 'removeEventListener'> & {
  location: Pick<Location, 'hash' | 'pathname' | 'search' | 'origin'>;
  history: Pick<History, 'replaceState' | 'state'>;
};

/**
 * Take a pairing link's handoff when the page opens on one, and again whenever the address changes to one in an open
 * tab (a hash change does not reload the page), then exchange it. Start this before the app's own address listener so
 * the handoff leaves the address before anything else reads it. Returns the stop and the latest exchange.
 */
export function startPairingLinks(target: PairingTarget, storage: KeyValueStorage, fetcher?: typeof fetch) {
  let latest: Promise<boolean> | null = null;
  const take = () => {
    const handoff = takePairingHandoff(target.location, target.history);
    if (handoff !== null) latest = completeDevicePairing(handoff, { origin: target.location.origin, storage, fetcher });
  };
  take();
  target.addEventListener('hashchange', take);
  return { stop: () => target.removeEventListener('hashchange', take), settled: () => latest };
}

/** Watch the stored pairing, in this tab and others of the profile. Returns the stop. */
export function watchDevicePairing(onChange: () => void) {
  const storageChanged = (event: StorageEvent) => {
    if (event.key === null || event.key === pairingKey) onChange();
  };
  window.addEventListener(devicePairingEvent, onChange);
  window.addEventListener('storage', storageChanged);
  return () => {
    window.removeEventListener(devicePairingEvent, onChange);
    window.removeEventListener('storage', storageChanged);
  };
}
