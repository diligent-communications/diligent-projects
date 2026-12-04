/**
 * The shell's Draws owner for a paired desktop: every Draws draft this browser profile keeps is offered to the device
 * mailbox even while the person is on another screen, so an agent can read its queue and settle it with the queue
 * choices the Draws screen offers (Check now, Send my edits, Drop this edit, Use saved copy).
 *
 * - The inventory reads the stored drafts without the load-time repair (no recovery of a send, no move-aside).
 *   A draft that cannot be read is listed as unreadable, with no actions.
 * - New draft and the percent field choices stay with the open Draws screen: they run the screen's own functions.
 * - One effective owner per draft. A Draws screen open in any tab owns its job, and this inventory leaves it out.
 *   Only one tab of the profile, the elected shell tab, runs this inventory.
 * - A choice runs only while no Draws screen for the job is open, holds a sync controller only while it runs, and
 *   sends what it leaves to send before it answers: nothing is queued to surprise the person when they open Draws.
 */
import type { DrawsTransport } from '../draws/draft-sync.ts';
import { createDrawsSyncController } from '../draws/draft-sync.ts';
import type { LocalDraws } from '../draws/offline-draft.ts';
import type { SyncController } from './sync-controller.ts';
import { deviceRefusal } from './device-edits.ts';
import type { DeviceAdapter, DeviceInventory } from './device-edits-bridge.ts';
import { createDrawsDeviceActions } from './draws-device-edits.ts';

export const drawsDraftPrefix = 'diligent.draws.draft.v1:';

/** Job IDs of the Draws drafts among these storage keys. Set-aside copies and the storage probe are not drafts. */
export function storedDrawsJobs(keys: Iterable<string>) {
  const jobIds: string[] = [];
  for (const key of keys) {
    if (!key.startsWith(drawsDraftPrefix)) continue;
    const jobId = key.slice(drawsDraftPrefix.length);
    if (jobId && jobId !== 'probe' && !jobId.includes('.unreadable.')) jobIds.push(jobId);
  }
  return jobIds.sort();
}

async function versionOf(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (part) => part.toString(16).padStart(2, '0')).join('');
}

class NotOwned extends Error {}

/** Edits are still waiting to be sent, or one was sent without an answer. */
const unsettled = (record: LocalDraws) => record.saveState === 'local' || record.saveState === 'uncertain' || record.saveState === 'sending';

export type DrawsProfileOptions = {
  /** Reads one stored draft as it is, without repair: null when absent, 'unknown' when it cannot be read. */
  peek: (jobId: string) => LocalDraws | null | 'unknown';
  /** Writes one draft to the profile's durable storage; false when it could not be written. */
  save: (record: LocalDraws) => boolean;
  /** Whether that storage is durable. */
  durable: boolean;
  /** Every key in that storage, or null when they cannot be listed. */
  keys: () => Iterable<string> | null;
  transport: DrawsTransport;
  /** Subjects whose screen is open in some tab, or null when that cannot be read. */
  openScreens: () => Promise<ReadonlySet<string> | null>;
  /** Run while no screen of the subject is open; `held` is false when one is. */
  withoutScreen: <T>(subject: string, run: (held: boolean) => Promise<T>) => Promise<T>;
};

function backgroundDraws(jobId: string, options: DrawsProfileOptions, busy: Set<string>): DeviceAdapter {
  let owned: () => boolean = () => false;
  let controller: SyncController | null = null;
  const stored = () => {
    const record = options.peek(jobId);
    return record === null || record === 'unknown' ? null : record;
  };
  // A write lands only while this background owner still holds the draft. Otherwise the choice ends as unknown and
  // the screen that takes over settles it from storage.
  const set = (next: LocalDraws) => {
    if (!owned()) throw new NotOwned();
    if (!options.save(next)) throw new NotOwned();
  };
  const actions = createDrawsDeviceActions({
    jobId,
    // Only called after `stored()` found a readable draft for this scan or choice.
    get: () => stored()!,
    set,
    peek: () => options.peek(jobId),
    durable: () => options.durable,
    // The same queue choices as an open Draws screen. A controller exists only while a choice runs.
    controller: () => controller,
    transport: options.transport,
    // The bridge already holds the subject lock while a choice runs.
    lock: (_subject, run) => run(),
  });
  const { subject } = actions.adapter;
  return {
    subject,
    async scan() {
      if (stored()) return actions.adapter.scan();
      if (options.peek(jobId) === null) return null;
      const value = { jobId, saveState: 'unreadable' };
      return { subject, version: await versionOf(JSON.stringify(value)), value, actions: [] };
    },
    run(command, applied, live) {
      return options.withoutScreen(subject, async (held) => {
        if (!held) return deviceRefusal('device_not_live', 'Draws for this job is open on a screen. Read it again to choose there.');
        if (!stored()) return deviceRefusal('device_state_changed', 'The Draws draft changed. Read it again before choosing.');
        busy.add(jobId);
        owned = live;
        // One drain may send every edit this draft holds: no screen is open to add more, and the timer the controller
        // sets past its usual six-step budget would be cleared when this choice ends, leaving sendable edits behind.
        // Two more steps cover the read before the first send and the comparison it may adopt. The drain still stops
        // at the first refusal, conflict, unanswered request, lost ownership or the command's deadline.
        const maxSteps = stored()!.queue.length + 2;
        controller = createDrawsSyncController(jobId, { get: () => stored()!, set }, options.transport, { maxSteps });
        try {
          const outcome = await actions.adapter.run(command, applied, live);
          // Drop this edit sends the edits waiting behind it, as on the screen. Send them before answering.
          const left = stored();
          if (outcome.status === 'applied_on_device' && left && unsettled(left)) {
            await controller.checkNow();
            // The drop is applied, but if any edit behind it is still unanswered, the choice's outcome is not known.
            const after = stored();
            if (!after || unsettled(after)) return { status: 'outcome_unknown', appliedOnDevice: true } as const;
          }
          return outcome;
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

/** The inventory of stored Draws drafts no open screen owns, with one stable adapter per job. */
export function createDrawsProfile(options: DrawsProfileOptions): DeviceInventory {
  const owners = new Map<string, DeviceAdapter>();
  const busy = new Set<string>();
  return async () => {
    if (!options.durable) return null;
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
    const jobIds = new Set(storedDrawsJobs(keys).filter((jobId) => !open.has(`draws/${jobId}`)));
    // A choice in progress keeps its owner until it answers.
    for (const jobId of busy) jobIds.add(jobId);
    for (const jobId of owners.keys()) if (!jobIds.has(jobId)) owners.delete(jobId);
    return [...jobIds].sort().map((jobId) => {
      let owner = owners.get(jobId);
      if (!owner) owners.set(jobId, owner = backgroundDraws(jobId, options, busy));
      return owner;
    });
  };
}
