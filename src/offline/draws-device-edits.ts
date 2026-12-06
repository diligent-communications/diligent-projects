import { canonicalJson } from '../jobs/revision.ts';
import type { DrawsTransport } from '../draws/draft-sync.ts';
import {
  drawsDifferences, dropEdit, keepDeviceEdits, shownBook, useSavedCopy, type LocalDraws,
} from '../draws/offline-draft.ts';
import type { SyncController } from './sync-controller.ts';
import { deviceRefusal, type DeviceOutcome, type DeviceSave } from './device-edits.ts';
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
const waitMs = 100;
/** A backstop only: the page's liveness ends a wait well before this. */
const maxPolls = 300;
/**
 * A receipt's history lookup may run this long past the later of the command's deadline and its own start. Past the
 * deadline the background owner still holds the draft exclusively while it looks, so the lookup must end before the
 * mailbox reports the choice unknown: that is at least 80 s after the deadline (90 s after a claim, which is never
 * earlier than 10 s before the deadline). The drain's last send starts before the deadline and times out within 60 s,
 * so the lookup ends by 65 s, and never after `lookupWindowMs`, leaving time to deliver the result.
 */
const lookupAfterDeadlineMs = 5_000;
const lookupWindowMs = 75_000;

/** `run`, or a rejection once `by` (a Date.now() time) passes. A late answer is ignored. */
function before<T>(run: Promise<T>, by: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The saved Draws history did not answer in time.')), Math.max(0, by - Date.now()));
  });
  return Promise.race([run, late]).finally(() => clearTimeout(timer));
}
const pause = () => new Promise<void>((resolve) => { setTimeout(resolve, waitMs); });
const ids = (record: LocalDraws) => record.queue.map(({ requestId }) => requestId);
const waiting = (record: LocalDraws, sent: readonly string[]) => record.queue.some(({ requestId }) => sent.includes(requestId));

export function createDrawsDeviceActions(options: {
  jobId: string;
  get: () => LocalDraws;
  set: (record: LocalDraws) => void;
  peek: () => LocalDraws | null | 'unknown';
  durable: () => boolean;
  rendered?: () => boolean;
  /** `kick` is the screen's own send-if-due, the same one its record changes trigger. */
  controller: () => (Pick<SyncController, 'checkNow'> & Partial<Pick<SyncController, 'kick' | 'syncing'>>) | null;
  transport: Pick<DrawsTransport, 'read' | 'history'>;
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

  /**
   * Wait while the device still holds any of `sent` and its sync is working on them. Waiting ends once they leave the
   * queue, at a refusal or newer saved copy, when the page stops being live, or when no sync is running: a failed send
   * waits for its retry timer, which this wait does not. The page's own sync does the sending, never this wait.
   */
  async function settle(sent: readonly string[], live: () => boolean) {
    for (let polls = 0; ; polls += 1) {
      const latest = options.get();
      const working = latest.saveState === 'sending' || options.controller()?.syncing?.() === true;
      if (!waiting(latest, sent) || latest.refusal || latest.conflict || !working || !live() || polls >= maxPolls) return latest;
      await pause();
    }
  }

  /**
   * The writes the server committed for `sent`, in revision order, or null when its history could not be read in time.
   * With a command `deadline`, the lookup is bounded (see `lookupAfterDeadlineMs`); an answer after that changes nothing.
   */
  async function committed(sent: readonly string[], deadline?: number): Promise<DeviceSave[] | null> {
    let writes: DeviceSave[];
    try {
      const read = options.transport.history(jobId);
      writes = deadline === undefined ? await read
        : await before(read, Math.min(Math.max(deadline, Date.now()) + lookupAfterDeadlineMs, deadline + lookupWindowMs));
    } catch {
      return null;
    }
    const found = new Map<string, DeviceSave>();
    for (const { requestId, revision } of writes) {
      if (sent.includes(requestId) && !found.has(requestId)) found.set(requestId, { requestId, revision });
    }
    return [...found.values()].sort((a, b) => a.revision - b.revision);
  }

  /** `saves` and `settled` for a receipt, from the committed writes of `sent`. */
  function named(saves: readonly DeviceSave[], first?: string) {
    const settled = saves.find(({ requestId }) => requestId === first);
    return { ...(saves.length > 0 ? { saves: [...saves] } : {}), ...(settled ? { settled } : {}) };
  }

  /**
   * The receipt for a choice whose writes are `sent` (oldest first). `saves` names only those writes, never edits
   * queued without the choice or a later save by someone else. `saved` means every one of them committed and the
   * device holds none of them; its revision stays the confirmed revision the device reached. `first`, when given, is
   * the unanswered request the choice was made to settle: `settled` names it once it is known to have committed.
   * `unsent` answers when every write is still queued and never sent: a screen choice whose writes wait on the
   * screen's own retry is applied on the device, but a choice that drained the queue and could not start is not.
   */
  async function receipt(
    sent: readonly string[], live: () => boolean, deadline: number | undefined, conflict: () => DeviceOutcome, first?: string,
    unsent: DeviceOutcome = appliedOnDevice,
  ): Promise<DeviceOutcome> {
    if (sent.length === 0) return appliedOnDevice;
    const latest = await settle(sent, live);
    const held = latest.queue.filter(({ requestId }) => sent.includes(requestId));
    const neverSent = held.every(({ sentBaseRevision }) => sentBaseRevision === null);
    if (held.length === sent.length && neverSent && !latest.refusal && !latest.conflict) {
      return matchesDevice(latest) ? unsent : unknownAfterApply;
    }
    const refusal = latest.refusal && sent.includes(latest.refusal.requestId) ? latest.refusal : null;
    const saves = await committed(sent, deadline);
    // A refusal is the save's own answer: it holds even when the history that would name earlier writes is unreadable.
    if (refusal) return { ...deviceRefusal(refusal.code, refusal.message), ...named(saves ?? [], first) };
    if (saves === null) return unknownAfterApply;
    const names = named(saves, first);
    if (latest.conflict && held.length > 0) return { ...conflict(), ...names };
    // The draft as it is now must be the one in durable storage. An edit made while history was read is the person's
    // own, persisted by the screen, and is not this choice's write.
    if (!matchesDevice(options.get())) return { ...unknownAfterApply, ...names };
    if (held.length === 0 && saves.length === sent.length) return { status: 'saved', revision: latest.base.revision, ...names };
    return held.length > 0 && neverSent ? { ...unsent, ...names } : { ...unknownAfterApply, ...names };
  }

  /**
   * Run a drain of the choice's writes. If it ends abnormally, for example when the background owner loses the draft
   * at the command's deadline, the choice is unknown, but the writes it already committed are still named.
   */
  async function drain(
    run: Promise<void>, sent: readonly string[], deadline: number | undefined, first?: string,
  ): Promise<DeviceOutcome | null> {
    try {
      await run;
      return null;
    } catch {
      return { ...unknownAfterApply, ...named(await committed(sent, deadline) ?? [], first) };
    }
  }

  async function chooseQueue(
    record: LocalDraws, action: DrawsQueueChoice, applied?: () => void, live: () => boolean = () => true, deadline?: number,
  ): Promise<DeviceOutcome> {
    if (!queueChoices(record).some((choice) => choice.action === action)) return unavailable();
    if (action === 'drop_edit' || action === 'use_saved_copy') {
      const next = action === 'drop_edit' ? dropEdit(record, record.refusal!.requestId) : useSavedCopy(record);
      options.set(next);
      applied?.();
      if (!applied) return appliedOnDevice;
      if (!matchesDevice(next)) return unknownAfterApply;
      if (action === 'use_saved_copy') return appliedOnDevice;
      // Dropping the refused edit sends the edits that waited behind it, as on the screen. Those are this choice's
      // writes; the receipt names the ones that committed.
      const tail = ids(next);
      if (tail.length === 0) return appliedOnDevice;
      const controller = options.controller();
      if (!controller) return unknownAfterApply;
      return await drain(controller.checkNow(), tail, deadline)
        ?? receipt(tail, live, deadline, () => unknownAfterApply, undefined, unknownAfterApply);
    }

    const controller = options.controller();
    if (!controller) return unavailable();
    const pending = action === 'send_my_edits' ? keepDeviceEdits(record) : record;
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
    if (!applied) {
      await check;
      return appliedOnDevice;
    }
    // Check now settles the request whose answer was lost, then sends what waited behind it.
    const head = pending.queue[0];
    const first = action === 'check_now' && head && head.sentBaseRevision !== null ? head.requestId : undefined;
    const sent = ids(pending);
    return await drain(check, sent, deadline, first)
      ?? receipt(sent, live, deadline, () => action === 'check_now' ? appliedOnDevice : changed(), first, unknownAfterApply);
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
      if (queueChoice) return chooseQueue(record, queueChoice.action, applied, live, command.expiresAt);
      const screen = fields.find(({ action }) => action === command.action);
      if (!screen) return unavailable();
      // Use the callback from the current render after any awaited reads.
      const choice = screenChoices.get(choiceKey(screen.choice))!;
      const before = ids(options.get());
      const ok = await choice.run();
      const latest = options.get();
      if (typeof ok === 'string' || ok === false || (choice.kind === 'new_draw_draft' && latest === record)) {
        return deviceRefusal('draws_choice_refused', typeof ok === 'string' ? ok : 'The Draws screen refused this choice. Read the device again.');
      }
      applied();
      if (!matchesDevice(latest)) return unknownAfterApply;
      // The edits this choice queued are its writes. Edits already waiting, and edits made after, are not.
      const added = ids(latest).filter((requestId) => !before.includes(requestId));
      if (added.length > 0) options.controller()?.kick?.();
      return receipt(added, live, command.expiresAt, () => unknownAfterApply);
    },
  };
  return { adapter, register, chooseScreen, chooseHuman };
}
