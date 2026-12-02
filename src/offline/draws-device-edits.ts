import { canonicalJson } from '../jobs/revision.ts';
import type { DrawsTransport } from '../draws/draft-sync.ts';
import {
  drawsDifferences, dropEdit, keepDeviceEdits, shownBook, useSavedCopy, type LocalDraws,
} from '../draws/offline-draft.ts';
import type { SyncController } from './sync-controller.ts';
import { deviceRefusal, type DeviceOutcome } from './device-edits.ts';
import { type DeviceAdapter, withDeviceSubjectLock } from './device-edits-bridge.ts';

export type DrawsQueueChoice = 'check_now' | 'send_my_edits' | 'use_saved_copy' | 'drop_edit';
type PercentTarget = {
  drawId: string;
  lineId: string;
  text: string;
  percentCompleteBps: number | null;
  ceilingCents: number | null;
  priorBilledCents: number;
  message: string;
};
export type DrawsScreenChoice = (
  | { kind: 'new_draw_draft'; target?: undefined }
  | { kind: 'recalculate_percent' | 'revert_percent'; target: PercentTarget }
) & {
  label: string;
  run: () => void | Promise<void | boolean | string>;
};

function queueChoices(record: LocalDraws): { action: DrawsQueueChoice; label: string }[] {
  if (record.conflict) return [
    { action: 'send_my_edits', label: 'Send my edits' },
    { action: 'use_saved_copy', label: 'Use saved copy' },
  ];
  if (record.refusal) return [
    ...(record.refusal.code === 'store_busy' ? [{ action: 'check_now' as const, label: 'Check now' }] : []),
    { action: 'drop_edit', label: 'Drop this edit' },
    { action: 'use_saved_copy', label: 'Use saved copy' },
  ];
  if (record.saveState !== 'synced') return [{ action: 'check_now', label: 'Check now' }];
  return [];
}

function choiceKey(choice: DrawsScreenChoice) {
  return JSON.stringify([choice.target?.drawId, choice.target?.lineId]);
}

function choiceDetails(choice: DrawsScreenChoice) {
  const { kind, label, target } = choice;
  return { kind, label, target: target ?? null };
}

const changed = () => deviceRefusal('device_state_changed', 'The Draws draft, cell or saved comparison changed. Read it again before choosing.');
const unavailable = () => deviceRefusal('action_unavailable', 'This choice is no longer offered in Draws.');
const notLive = () => deviceRefusal('device_not_live', 'The Draws workspace is no longer live in this session.');
const appliedOnDevice = { status: 'applied_on_device' } as const;
const unknownAfterApply = { status: 'outcome_unknown', appliedOnDevice: true } as const;
const checkOptions = { takeOverSending: true };

export function createDrawsDeviceActions(options: {
  jobId: string;
  get: () => LocalDraws;
  set: (record: LocalDraws) => void;
  peek: () => LocalDraws | null | 'unknown';
  durable: () => boolean;
  rendered?: () => boolean;
  controller: () => Pick<SyncController, 'checkNow'> | null;
  transport: Pick<DrawsTransport, 'read'>;
  lock?: typeof withDeviceSubjectLock;
}) {
  const { jobId } = options;
  const subject = `draws/${jobId}`;
  const lock = options.lock ?? withDeviceSubjectLock;
  const screenChoices = new Map<string, DrawsScreenChoice>();

  function register(choice: DrawsScreenChoice) {
    const key = choiceKey(choice);
    screenChoices.set(key, choice);
    return () => {
      if (screenChoices.get(key) === choice) screenChoices.delete(key);
    };
  }

  function chooseScreen(choice: DrawsScreenChoice) {
    return lock(subject, async () => {
      const current = screenChoices.get(choiceKey(choice));
      if (current && canonicalJson(choiceDetails(choice)) === canonicalJson(choiceDetails(current))) {
        await current.run();
      }
    });
  }

  function matchesDevice(record: LocalDraws) {
    if (!options.durable()) return false;
    // Round-trip the page's copy through its persisted representation (e.g. optional undefined fields).
    return canonicalJson(options.peek()) === canonicalJson(JSON.parse(JSON.stringify(record)));
  }

  function observe() {
    const record = options.get();
    if (options.rendered?.() === false || !matchesDevice(record)) return null;
    const fields = [...screenChoices.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, choice], index) => ({
      action: choice.target ? `${choice.kind}_${index + 1}` : choice.kind,
      label: choice.label,
      choice,
    }));
    const queues = queueChoices(record);
    const versionInput = canonicalJson({
      record: JSON.parse(JSON.stringify(record)),
      fields: fields.map(({ action, choice }) => ({ action, ...choiceDetails(choice) })),
      queues,
    });
    return { record, fields, queues, versionInput };
  }

  async function versionOf(value: string) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function chooseQueue(record: LocalDraws, action: DrawsQueueChoice, applied?: () => void): Promise<DeviceOutcome> {
    if (!queueChoices(record).some((choice) => choice.action === action)) return unavailable();
    if (action === 'drop_edit' || action === 'use_saved_copy') {
      const next = action === 'drop_edit' ? dropEdit(record, record.refusal!.requestId) : useSavedCopy(record);
      options.set(next);
      applied?.();
      return applied && !matchesDevice(next) ? unknownAfterApply : appliedOnDevice;
    }

    const controller = options.controller();
    if (!controller) return unavailable();
    const pending: LocalDraws = action === 'send_my_edits' ? keepDeviceEdits(record)
      : record.refusal?.code === 'store_busy' ? { ...record, saveState: 'local', refusal: null }
      : record;
    if (pending !== record) {
      options.set(pending);
      if (applied && !matchesDevice(pending)) {
        applied();
        return unknownAfterApply;
      }
      // The human button replaces the queue and the normal controller kick sends it.
      if (!applied) return appliedOnDevice;
    }
    const check = controller.checkNow(checkOptions);
    applied?.();
    await check;
    if (!applied) return appliedOnDevice;
    const latest = options.get();
    if (latest.refusal && pending.queue.some(({ requestId }) => requestId === latest.refusal?.requestId)) {
      return deviceRefusal(latest.refusal.code, latest.refusal.message);
    }
    if (latest.conflict) return action === 'check_now' ? appliedOnDevice : changed();
    if (latest.base.revision > pending.base.revision && latest.queue.length === 0 && matchesDevice(latest)) {
      return { status: 'saved', revision: latest.base.revision };
    }
    return unknownAfterApply;
  }

  function chooseHuman(record: LocalDraws, action: DrawsQueueChoice, live: () => boolean) {
    return lock(subject, async () => {
      if (live() && options.get() === record) await chooseQueue(record, action);
    });
  }

  const adapter: DeviceAdapter = {
    subject,
    async scan() {
      const observed = observe();
      if (!observed) return null;
      const version = await versionOf(observed.versionInput);
      if (observe()?.versionInput !== observed.versionInput) return null;
      const { record, fields, queues } = observed;
      const { conflict, refusal, base, queue } = record;
      const book = shownBook(record);
      return {
        subject, version,
        actions: [...queues, ...fields.map(({ action, label }) => ({ action, label }))],
        value: {
          jobId, baseRevision: base.revision, saveState: record.saveState, queue,
          device: book, saved: base.book,
          refusal: refusal && { ...refusal, laterEdits: queue.length - 1 },
          comparison: conflict && {
            revision: conflict.serverRevision, saved: conflict.serverBook,
            differences: drawsDifferences(book, conflict.serverBook),
          },
          cells: fields.flatMap(({ action, choice }) => choice.target ? [{ action, ...choice.target }] : []),
        },
      };
    },
    async run(command, applied, live) {
      if (!live()) return notLive();
      const observed = observe();
      if (!observed || await versionOf(observed.versionInput) !== command.version) return changed();
      const confirm = () => !live() ? notLive() : observe()?.versionInput !== observed.versionInput ? changed() : null;
      const { record, fields, queues } = observed;
      const queueChoice = queues.find(({ action }) => action === command.action);
      if (record.conflict) {
        const { serverRevision, serverBook, serverInvoices } = record.conflict;
        try {
          const saved = await options.transport.read(jobId);
          if (saved.revision !== serverRevision || canonicalJson(saved.book) !== canonicalJson(serverBook)
            || canonicalJson(saved.invoices) !== canonicalJson(serverInvoices)) return changed();
        } catch {
          return deviceRefusal('device_not_live', 'The saved Draws comparison could not be checked.');
        }
      }
      const invalid = confirm();
      if (invalid) return invalid;
      if (queueChoice) return chooseQueue(record, queueChoice.action, applied);
      const screen = fields.find(({ action }) => action === command.action);
      if (!screen) return unavailable();
      // Use the callback from the current render after any awaited reads.
      const choice = screenChoices.get(choiceKey(screen.choice))!;
      const ok = await choice.run();
      const latest = options.get();
      if (typeof ok === 'string' || ok === false || (choice.kind === 'new_draw_draft' && latest === record)) {
        return deviceRefusal('draws_choice_refused', typeof ok === 'string' ? ok : 'The Draws screen refused this choice. Read the device again.');
      }
      applied();
      return matchesDevice(latest) ? appliedOnDevice : unknownAfterApply;
    },
  };
  return { adapter, register, chooseScreen, chooseHuman };
}
