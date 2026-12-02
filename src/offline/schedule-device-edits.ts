import { canonicalJson } from '../jobs/revision.ts';
import {
  keepDeviceCopy,
  retryAfterRefusal,
  scheduleDifferences,
  useServerAfterRefusal,
  useServerCopy,
  type LocalSchedule,
} from '../schedule/offline-draft.ts';
import { parseStoredSchedule, type ScheduleDraftStorage } from '../schedule/storage.ts';
import type { ScheduleSyncController, ScheduleTransport } from '../schedule/sync.ts';
import { deviceRefusal, type DeviceOffer, type DeviceOutcome } from './device-edits.ts';
import type { DeviceAdapter } from './device-edits-bridge.ts';

type Choice = 'keep_device_copy' | 'use_saved_copy' | 'send_again' | 'use_saved_after_refusal' | 'check_now';

function offers(record: LocalSchedule | null, connected: boolean): Array<DeviceOffer & { action: Choice }> {
  if (record?.conflict) return [
    { action: 'keep_device_copy', label: 'Keep my copy' },
    { action: 'use_saved_copy', label: 'Use saved copy' },
  ];
  if (record?.saveState === 'refused') return [
    { action: 'send_again', label: 'Send again' },
    ...(connected ? [{ action: 'use_saved_after_refusal' as const, label: 'Use saved copy' }] : []),
  ];
  if (connected && (record?.saveState === 'uncertain' || record?.saveState === 'sending')) {
    return [{ action: 'check_now', label: 'Check now' }];
  }
  return [];
}

/** Compare the same normalized record whether it came from the page or from storage. */
function draftValue(record: LocalSchedule | null) {
  return canonicalJson(record && parseStoredSchedule(record.jobId, { version: 1, record }));
}

async function versionOf(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (part) => part.toString(16).padStart(2, '0')).join('');
}

const changed = () => deviceRefusal('device_state_changed', 'The Schedule draft or its saved comparison changed. Read it again before choosing.');
const unavailable = () => deviceRefusal('action_unavailable', 'This choice is no longer offered for the Schedule draft.');
const notLive = () => deviceRefusal('device_not_live', 'The Schedule workspace is no longer live in this session.');
const checkOptions = { takeOverSending: true };

export function createScheduleDeviceActions(options: {
  jobId: string;
  storage: ScheduleDraftStorage;
  transport?: ScheduleTransport;
  get: () => LocalSchedule | null;
  set: (record: LocalSchedule) => void;
  clear: () => void;
  emptyKnown: () => boolean;
  volatile: () => boolean;
  controller: () => ScheduleSyncController | null;
  notice: (tone: 'warning' | 'info', text: string) => void;
}) {
  const { jobId, storage, transport } = options;
  const subject = `schedule/${jobId}`;
  const connected = () => Boolean(transport && options.controller());
  const matches = (record: LocalSchedule | null, agent: boolean) => {
    const expected = draftValue(record);
    if (draftValue(options.get()) !== expected) return false;
    if (!agent && (!storage.durable || options.volatile())) return true;
    const stored = storage.peek(jobId);
    return stored !== 'unknown' && draftValue(stored) === expected;
  };

  async function choose(record: LocalSchedule | null, action: string, live: () => boolean, applied?: () => void): Promise<DeviceOutcome> {
    if (!live()) return notLive();
    if (!matches(record, Boolean(applied))) return changed();
    if (!record || !offers(record, connected()).some((offer) => offer.action === action)) return unavailable();
    const confirm = () => !live() ? notLive() : !matches(record, Boolean(applied)) ? changed() : null;
    const appliedCopy = (): DeviceOutcome => {
      applied?.();
      return applied && !matches(options.get(), true)
        ? { status: 'outcome_unknown', appliedOnDevice: true }
        : { status: 'applied_on_device' };
    };

    if (applied && record.conflict && transport) {
      // The saved side must still be the exact comparison the agent chose, even if the UI hasn't checked it yet.
      let saved;
      try {
        saved = await transport.read(jobId);
      } catch {
        return deviceRefusal('device_not_live', 'The saved comparison could not be checked.');
      }
      const invalid = confirm();
      if (invalid) return invalid;
      if (saved?.revision !== record.conflict.serverRevision
        || canonicalJson(saved.document) !== canonicalJson(record.conflict.serverDocument)) return changed();
    }

    if (action === 'use_saved_after_refusal') {
      if (!transport) return unavailable();
      let saved;
      try {
        saved = await transport.read(jobId);
      } catch {
        const message = 'The saved copy could not be read. Nothing was changed. Try again when connected.';
        if (live()) options.notice('warning', message);
        return deviceRefusal('device_not_live', message);
      }
      const invalid = confirm();
      if (invalid) return invalid;
      const next = useServerAfterRefusal(record, saved);
      if (next) options.set(next);
      else options.clear();
      options.notice('info', next ? `Showing saved revision ${next.baseRevision}. This device's edits were dropped.`
        : 'Nothing is saved for this job yet. This device\'s schedule was dropped.');
      return appliedCopy();
    }

    if (action === 'use_saved_copy') {
      options.set(useServerCopy(record));
      return appliedCopy();
    }

    let requestId = record.pending?.requestId;
    if (action === 'keep_device_copy' || action === 'send_again') {
      const next = action === 'keep_device_copy' ? keepDeviceCopy(record) : retryAfterRefusal(record);
      requestId = next.pending?.requestId;
      options.set(next);
      applied?.();
    }
    const check = options.controller()?.checkNow(checkOptions);
    if (action === 'check_now') applied?.();
    await check;
    if (!applied) return { status: 'applied_on_device' };
    const latest = options.get();
    if (latest?.pending?.requestId === requestId && latest?.refusal) {
      return { status: 'refused', cause: latest.refusal };
    }
    if (latest?.conflict) return changed();
    if (transport && requestId) {
      try {
        const saved = await transport.read(jobId);
        const landed = saved?.history.find((entry) => entry.requestId === requestId);
        if (landed) return { status: 'saved', revision: landed.revision };
      } catch {
        // A missing receipt cannot confirm a save.
      }
    }
    return check ? { status: 'outcome_unknown', appliedOnDevice: true } : { status: 'applied_on_device' };
  }

  const adapter: DeviceAdapter = {
    subject,
    async scan() {
      const record = options.get();
      if ((!record && !options.emptyKnown()) || !matches(record, true)) return null;
      const actions = offers(record, connected());
      const version = await versionOf(draftValue(record));
      if (!matches(record, true)) return null;
      if (!record) return { subject, version, actions, value: { jobId, saveState: 'empty' } };
      const comparison = record.conflict;
      return {
        subject, version, actions,
        value: {
          jobId, saveState: record.saveState, baseRevision: record.baseRevision, device: record.document,
          pending: record.pending, refusal: record.refusal,
          comparison: comparison && {
            revision: comparison.serverRevision, saved: comparison.serverDocument,
            differences: scheduleDifferences(record.document, comparison.serverDocument),
          },
        },
      };
    },
    async run(command, applied, live) {
      const record = options.get();
      if (await versionOf(draftValue(record)) !== command.version) return changed();
      return choose(record, command.action, live, applied);
    },
  };
  return { adapter, choose };
}
