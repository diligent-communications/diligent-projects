/**
 * Tests only: pair a synthetic page profile the way the projects CLI and a pairing link do, against a running local
 * API. The handoff is minted without an Origin, as a local program asks for it, and spent on the page's own origin.
 */
import { completeDevicePairing, devicePairingKey, readDevicePairing } from './device-pairing.ts';
import type { KeyValueStorage } from './device-storage.ts';

export async function mintPairingHandoff(api: string) {
  const response = await fetch(`${api}/api/device-pairing/handoff`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  if (!response.ok) throw new Error(`handoff answered ${response.status}`);
  return (await response.json() as { handoff: string }).handoff;
}

/** The page's own fetch on `origin`: same-origin Fetch Metadata, as a browser sends it. */
export function pageFetch(api: string, origin = api): typeof fetch {
  return (url, init) => fetch(`${api}${String(url)}`, { ...init, headers: { ...init?.headers as Record<string, string>, origin, 'sec-fetch-site': 'same-origin' } });
}

export async function pairTestProfile(api: string, storage: KeyValueStorage, origin = api) {
  const handoff = await mintPairingHandoff(api);
  if (!await completeDevicePairing(handoff, { origin, storage, fetcher: pageFetch(api, origin) })) throw new Error('pairing failed');
  const pairing = readDevicePairing(storage);
  if (!pairing) throw new Error('pairing was not kept');
  return pairing;
}

/** A synthetic stored pairing for a page whose local API is faked: the fake decides what the grant is worth. */
export function seedTestPairing(storage: KeyValueStorage, profileId = 'p-synthetic-profile') {
  storage.setItem(devicePairingKey, JSON.stringify({
    profileId, grant: 'S'.repeat(43), installationId: 'synthetic-installation', pairedAt: '2026-12-06T00:00:00.000Z',
  }));
  return readDevicePairing(storage)!;
}
