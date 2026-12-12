import type { PendingEstimateEdits } from '../estimate/quantity-input.ts';
import { manualCostTextUnapplied } from '../estimate/model.ts';
import { reconcileSyncResult } from '../jobs/reconcile.ts';
import {
  canonicalJson, createAttempts, keepBrowserCopy, keepTabCopy, recoveryPanel, sameJobSnapshot, saveStatusText,
  showLocalApiRetry, snapshotDifferences, tabNoticeFor, useOtherTab, type LocalRecord,
} from '../jobs/revision.ts';
import { adoptLatestApiCopy, flushJob, type ApiCopyResult } from '../jobs/sync.ts';
import { deviceRefusal, type DeviceOffer, type DeviceOutcome, type DeviceSnapshot } from './device-edits.ts';
import { type DeviceAdapter, withDeviceSubjectLock } from './device-edits-bridge.ts';

/**
 * One job's copy as a tab holds it, with the screen's own state setters. The recovery panel and the status footer
 * use the same choices below, so a person and an agent run one function.
 */
export type JobWorkspace = {
  jobId: string;
  writerId: string;
  get: () => LocalRecord | null;
  /** Show this record on the tab now. */
  set: (record: LocalRecord) => void;
  /** Show the record the recipe makes from the tab's latest copy. */
  update: (recipe: (live: LocalRecord | null) => LocalRecord | null) => void;
  commit: (next: LocalRecord, purpose: 'edit' | 'resolution') => Promise<LocalRecord>;
  load: (jobId: string) => Promise<LocalRecord | null>;
  broadcast: (record: LocalRecord) => void;
  checking: () => boolean;
  setChecking: (checking: boolean) => void;
  setError: (text: string) => void;
};

export type UseOtherResult =
  | { kind: 'none' }
  | { kind: 'tab_moved' }
  | { kind: 'tab_adopted'; record: LocalRecord }
  | { kind: 'kept'; record: LocalRecord }
  | { kind: 'api'; result: ApiCopyResult };

/** "Keep this tab's copy" or "Keep this browser's copy". Resolves with the record the resolution save returned. */
export function keepThisCopy(workspace: JobWorkspace): Promise<LocalRecord> | null {
  const current = workspace.get();
  if (!current || workspace.checking()) return null;
  workspace.setError('');
  if (current.tabNotice) {
    const compared = current.tabNotice.localRevision;
    return workspace.commit({ ...keepTabCopy(current), expectedStoredRevision: compared }, 'resolution');
  }
  const compared = current.expectedStoredRevision ?? current.localRevision;
  return workspace.commit({ ...keepBrowserCopy(current), expectedStoredRevision: compared }, 'resolution');
}

/** "Use the other tab" or "Use the API copy". */
export async function useOther(workspace: JobWorkspace): Promise<UseOtherResult> {
  const { jobId, writerId } = workspace;
  const current = workspace.get();
  if (!current || workspace.checking()) return { kind: 'none' };
  const stored = await workspace.load(jobId);
  if (current.tabNotice && (!stored || stored.localRevision !== current.tabNotice.localRevision)) {
    if (stored) workspace.set({ ...current, tabNotice: tabNoticeFor(stored) });
    return { kind: 'tab_moved' };
  }
  if (!current.tabNotice && current.conflict) {
    // Read the API's current copy before using it; an outdated compared copy must not be recorded as synced.
    workspace.setError('');
    workspace.setChecking(true);
    let result: ApiCopyResult;
    try {
      result = await adoptLatestApiCopy({ ...current, writerId });
    } finally {
      workspace.setChecking(false);
    }
    if (result.status === 'busy') return { kind: 'api', result };
    if (result.status === 'edited') {
      // An edit landed during the check: keep it and compare it with the API copy just read.
      const live = workspace.get() ?? result.record;
      const visible = result.record.conflict ? { ...live, conflict: result.record.conflict, saveState: 'conflict' as const } : live;
      workspace.set(visible);
      if (visible.conflict) workspace.setError(`This job changed while the API copy was being checked, so nothing was replaced. Your edit is kept. Compare it with API revision ${visible.conflict.serverRevision} below before you choose.`);
      return { kind: 'api', result };
    }
    if (result.status === 'unavailable') {
      workspace.setError(apiCopyUnavailableText(result.reason));
      return { kind: 'api', result };
    }
    workspace.set(result.record);
    workspace.broadcast(result.record);
    if (result.status === 'refreshed' && result.record.conflict) {
      workspace.setError(`The local API has moved to revision ${result.record.conflict.serverRevision} since these copies were compared. Compare the current API copy below before you choose.`);
    }
    return { kind: 'api', result };
  }
  const next = useOtherTab(current, stored);
  if (current.tabNotice) {
    const adopted = { ...next, writerId };
    workspace.set(adopted);
    return { kind: 'tab_adopted', record: adopted };
  }
  const compared = current.expectedStoredRevision ?? current.localRevision;
  return { kind: 'kept', record: await workspace.commit({ ...next, expectedStoredRevision: compared }, 'resolution') };
}

function apiCopyUnavailableText(reason: 'unreachable' | 'rejected' | 'auth_required' | 'forbidden') {
  if (reason === 'auth_required') {
    return 'Your Cloudflare Access session ended, so the saved copy was not loaded. Both copies are still here. Sign in with Cloudflare Access and try again.';
  }
  if (reason === 'forbidden') {
    return 'Access was refused while reading the saved copy, so nothing was replaced. Both copies are still here.';
  }
  return reason === 'unreachable'
    ? 'The local API could not be reached, so its copy was not used. Both copies are still here. Try again when the local API is running.'
    : 'The local API did not return its current copy, so nothing was replaced. Both copies are still here. Try again.';
}

/** "Try the local API again" in the status footer: the same flush the screen runs on every change. */
export function retrySync(workspace: JobWorkspace): Promise<LocalRecord | null> {
  const current = workspace.get();
  if (!current) return Promise.resolve(null);
  workspace.set({ ...current, saveState: 'local', syncError: undefined, syncRefusal: undefined });
  const apply = (flushed: LocalRecord) => workspace.update((live) => live ? reconcileSyncResult(live, flushed) : flushed);
  return flushJob(workspace.jobId, apply).then((flushed) => {
    if (flushed) apply(flushed);
    return flushed;
  });
}

export type JobChoice = 'keep_this_tab' | 'use_other_tab' | 'keep_browser_copy' | 'use_api_copy' | 'retry';

/**
 * The cell a mounted Revert link belongs to, with what it holds as shown on the screen. `manual_cost_refusal` is the
 * Revert under a refused Manual cost action, such as Reconnect, when the box holds no unapplied text: it clears only
 * that showing of the message.
 */
export type TypedRevertTarget = {
  field: 'quantity' | 'manual_cost' | 'manual_cost_refusal';
  lineId: string;
  /** The typed text that is not applied; for a refusal, the Manual cost box as shown. */
  text: string;
  /** The applied value the text was typed against: the Qty cell's text, or the manual cost in cents. */
  applied: string | number | null;
  /** The message beside the Revert link. */
  message: string;
  /** For a refusal, which showing of the message this is: the same words shown again are a new showing. */
  shown?: number;
};

/**
 * A Revert link the Estimate screen shows for typed Quantity or Manual cost text. `revert` drops that text only while
 * the cell still holds `expected`, and reports whether it did; newer typing is never discarded.
 */
export type TypedRevertChoice = TypedRevertTarget & {
  /** Queues the drop, or for a refusal the message's removal, only while the link shows `expected` text or message. */
  revert: (expected: string) => boolean;
  /** For a refusal: the line's message as the screen last rendered it, undefined once none, or null once the screen is gone. */
  rendered?: () => { message: string; shown: number } | undefined | null;
};

const revertKey = ({ field, lineId }: Pick<TypedRevertTarget, 'field' | 'lineId'>) => `${field}/${lineId}`;
const revertDetails = ({ field, lineId, text, applied, message, shown }: TypedRevertTarget): TypedRevertTarget =>
  field === 'manual_cost_refusal' ? { field, lineId, text, applied, message, shown } : { field, lineId, text, applied, message };

/** The choices the recovery panel and the status footer show for this copy right now. */
export function jobOffers(record: LocalRecord, screenOpen: boolean, checking: boolean): Array<DeviceOffer & { action: JobChoice }> {
  if (!screenOpen) return [];
  const offers: Array<DeviceOffer & { action: JobChoice }> = [];
  const panel = recoveryPanel(record);
  // The panel's buttons are disabled while the API copy is checked.
  if (panel && !checking) {
    offers.push(panel.mode === 'tab'
      ? { action: 'keep_this_tab', label: panel.keepLabel }
      : { action: 'keep_browser_copy', label: panel.keepLabel });
    offers.push(panel.mode === 'tab'
      ? { action: 'use_other_tab', label: panel.otherLabel }
      : { action: 'use_api_copy', label: panel.otherLabel });
  }
  if (showLocalApiRetry(record)) offers.push({ action: 'retry', label: 'Try the local API again' });
  return offers;
}

function uploadState(record: LocalRecord, documentId: string) {
  const state = record.documentSync[documentId];
  return state === 'browser' ? 'waiting' : state === 'missing' ? 'missing' : 'uploaded';
}

/** What a tab or this browser's storage holds for one job. File bytes are never included. */
function recordValue(record: LocalRecord) {
  const panel = recoveryPanel(record);
  return {
    jobId: record.snapshot.jobId,
    saveState: record.saveState,
    status: saveStatusText(record),
    baseRevision: record.baseRevision,
    localRevision: record.localRevision,
    pending: record.pending && { opId: record.pending.opId, submitted: record.pending.submitted },
    createAttempts: createAttempts(record).length,
    syncError: record.saveState === 'synced' && record.syncError === 'unreachable' ? null : record.syncError ?? null,
    refusal: record.saveState === 'offline' && (record.syncError === 'rejected' || record.syncError === 'forbidden') ? record.syncRefusal ?? null : null,
    device: record.snapshot,
    documents: record.snapshot.documents.map((document) => ({
      ...document, upload: uploadState(record, document.id), bytesHere: record.documentLocal[document.id] === true,
    })),
    comparison: panel && {
      kind: panel.mode,
      revision: panel.mode === 'api' ? record.conflict!.serverRevision : record.tabNotice!.baseRevision ?? null,
      other: panel.other,
      differences: snapshotDifferences(record.snapshot, panel.other),
    },
  };
}

/** Text typed into the estimate that is not in the draft. It is shown beside the snapshot, never merged into it. */
export function typedText(pending: PendingEstimateEdits) {
  return [
    ...Object.entries(pending.quantityFields).map(([lineId, field]) => ({ field: 'quantity', lineId, text: field.text, error: field.error || null })),
    ...Object.entries(pending.manualCostFields)
      .filter(([, field]) => manualCostTextUnapplied(field.text, field.baseline))
      .map(([lineId, field]) => ({ field: 'manual_cost', lineId, text: field.text, appliedCents: field.baseline })),
    ...Object.entries(pending.sheetFields ?? {}).map(([key, field]) => ({ field: 'cell', key, text: field.text, error: field.error ?? null })),
  ];
}

async function versionOf(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The lock a tab holds while a person or an agent settles one job, shared by every tab of this browser. */
export function jobLockSubject(jobId: string) {
  return `job/${jobId}`;
}

/** A job this tab does not hold open: its row from this browser's storage, read on every scan, with no actions. */
export function storedJobAdapter(jobId: string, load: (jobId: string) => Promise<LocalRecord | null>): DeviceAdapter {
  const subject = jobLockSubject(jobId);
  return {
    subject,
    async scan() {
      const stored = await load(jobId).catch(() => undefined);
      if (stored === undefined) return null;
      const value = { source: 'stored', jobId, ...(stored ? { ...recordValue(stored), writer: stored.writerId ?? null } : { saveState: 'absent' }) };
      return { subject, version: await versionOf(canonicalJson(value)), value, actions: [] };
    },
    async run() {
      return deviceRefusal('action_unavailable', 'This job is not open in this tab.');
    },
  };
}

const changed = () => deviceRefusal('device_state_changed', 'The job, its stored copy or its comparison changed. Read it again before choosing.');
const unavailable = () => deviceRefusal('action_unavailable', 'This choice is no longer offered for this job.');
const notLive = () => deviceRefusal('device_not_live', 'The job is no longer open on this tab.');
const appliedOnDevice = { status: 'applied_on_device' } as const;
const unknownAfterApply = { status: 'outcome_unknown', appliedOnDevice: true } as const;
/** A queued change the page has not been seen to make: it may still run, so nothing is claimed. */
const unknownNotConfirmed = { status: 'outcome_unknown', appliedOnDevice: false } as const;
/** How long a typed Revert waits for the page to render its queued drop before its outcome is unknown. */
const revertSettleMs = 2000;

/** The "Keep this browser's copy" write still waiting for the API's answer, with the revision it was compared against. */
function unansweredKeep(record: LocalRecord | null) {
  const { keep, pending, baseRevision } = record ?? {};
  return keep && !keep.refused && pending?.opId === keep.opId && baseRevision != null ? { opId: keep.opId, compared: baseRevision } : null;
}

/**
 * The outcome of the write that carries "Keep this browser's copy". The choice is reported as applied only once the API
 * has accepted that write or refused its content. A stale answer applies nothing. With no answer to the write it is
 * unknown, never refused, since the API may have saved it.
 */
function afterKeep(sent: { opId: string; compared: number }, flushed: LocalRecord | null, applied: () => void): DeviceOutcome {
  if (!flushed || flushed.browserSaveError || !flushed.stored) return unknownNotConfirmed;
  if (flushed.keep?.refused && flushed.keep.opId === sent.opId) return changed();
  // The base only moves past the compared revision once the API holds the kept copy, even if a later write then stopped.
  if ((flushed.baseRevision ?? -1) > sent.compared) {
    applied();
    const caughtUp = flushed.saveState === 'synced' && !flushed.pending;
    return { status: 'saved', revision: caughtUp ? flushed.baseRevision! : sent.compared + 1 };
  }
  if (flushed.conflict || flushed.tabNotice) return changed();
  if (unansweredKeep(flushed)?.opId === sent.opId) {
    return flushed.saveState === 'damaged' ? afterFlush(flushed) : unknownNotConfirmed;
  }
  applied();
  return afterFlush(flushed);
}

/** The outcome of a choice that queued a save: the confirmed revision, the save's refusal, or unknown. */
function afterFlush(flushed: LocalRecord | null): DeviceOutcome {
  if (!flushed || flushed.browserSaveError || !flushed.stored) return unknownAfterApply;
  if (flushed.tabNotice || flushed.conflict) return changed();
  if (flushed.saveState === 'damaged') return deviceRefusal('store_damaged', saveStatusText(flushed));
  if (flushed.saveState === 'offline') {
    if (flushed.syncError === 'auth_required') {
      return deviceRefusal('unauthorized', saveStatusText(flushed));
    }
    if (flushed.syncError === 'forbidden') {
      return deviceRefusal(flushed.syncRefusal?.code ?? 'forbidden', flushed.syncRefusal?.message ?? saveStatusText(flushed));
    }
    if (flushed.syncError === 'rejected') {
      return deviceRefusal(flushed.syncRefusal?.code ?? 'job_save_refused', flushed.syncRefusal?.message ?? saveStatusText(flushed));
    }
    return deviceRefusal('api_unreachable', saveStatusText(flushed));
  }
  if (flushed.saveState === 'synced' && !flushed.pending && flushed.baseRevision != null) {
    return { status: 'saved', revision: flushed.baseRevision };
  }
  return unknownAfterApply;
}

/**
 * The live adapter for one job open on this tab. Its subject carries the tab's writer ID, so a choice reaches the
 * tab that shows it and no other.
 */
export function createJobDeviceActions(options: {
  workspace: JobWorkspace;
  /** True while this tab shows the job's Job, Estimate or Preview screen, where the choices are offered. */
  screenOpen: () => boolean;
  /** The Job page's typed text as it last rendered. */
  pending: () => PendingEstimateEdits;
  flush?: typeof flushJob;
  lock?: typeof withDeviceSubjectLock;
}) {
  const { workspace } = options;
  const { jobId, writerId } = workspace;
  const subject = `job.${writerId}/${jobId}`;
  const lock = options.lock ?? withDeviceSubjectLock;
  const flush = options.flush ?? flushJob;
  // Each mounted Revert link for this job, by cell. The sheet row and the pane can show the same cell's link at once.
  const mountedReverts = new Map<string, TypedRevertChoice[]>();

  /** Called by a mounted Revert link; the returned function is called when the link goes away. */
  function registerRevert(choice: TypedRevertChoice) {
    const key = revertKey(choice);
    mountedReverts.set(key, [...mountedReverts.get(key) ?? [], choice]);
    return () => {
      const left = (mountedReverts.get(key) ?? []).filter((item) => item !== choice);
      if (left.length) mountedReverts.set(key, left);
      else mountedReverts.delete(key);
    };
  }

  /** The Revert links the screen shows now, one per cell, each with its action name. Empty off the job's screens. */
  function typedReverts() {
    if (!options.screenOpen()) return [];
    const shown = [...mountedReverts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, choices]) => choices.at(-1)!);
    const counts = { quantity: 0, manual_cost: 0, manual_cost_refusal: 0 };
    return shown.map((choice) => ({
      action: `revert_${choice.field}_${++counts[choice.field]}`,
      target: revertDetails(choice),
      choice,
    }));
  }

  async function observe() {
    const record = workspace.get();
    if (!record) return null;
    const stored = await workspace.load(jobId);
    const reverts = typedReverts();
    const actions: DeviceOffer[] = [
      ...jobOffers(record, options.screenOpen(), workspace.checking()),
      ...reverts.map(({ action }) => ({ action, label: 'Revert' })),
    ];
    const durable = record.stored && !record.browserSaveError;
    const value = {
      source: 'live', tab: writerId, ...recordValue(record),
      durable,
      storedCopy: stored && { localRevision: stored.localRevision, baseRevision: stored.baseRevision, saveState: stored.saveState, writer: stored.writerId ?? null },
      notStored: stored && !sameJobSnapshot(stored.snapshot, record.snapshot) ? snapshotDifferences(record.snapshot, stored.snapshot) : [],
      typedText: typedText(options.pending()),
      reverts: reverts.map(({ action, target }) => ({ action, ...target })),
    };
    const input = canonicalJson({ value, actions });
    return { record, actions, value, input, version: await versionOf(input) };
  }

  /** The cell's typed text as the Job page last rendered it, even text equal to the applied value; undefined once it holds none. */
  function renderedText({ field, lineId }: TypedRevertTarget) {
    const pending = options.pending();
    return (field === 'quantity' ? pending.quantityFields[lineId] : pending.manualCostFields[lineId])?.text;
  }

  /**
   * What the page renders for the read target after its link answered: still `kept`, `dropped` by the queued change,
   * a `newer` value or message in its place, or `lost` with the screen that held it.
   */
  function renderedTarget(choice: TypedRevertChoice, observed: TypedRevertTarget): 'kept' | 'dropped' | 'newer' | 'lost' {
    if (observed.field === 'manual_cost_refusal') {
      const entry = choice.rendered ? choice.rendered() : null;
      if (entry === null) return 'lost';
      return !entry ? 'dropped' : entry.shown === observed.shown && entry.message === observed.message ? 'kept' : 'newer';
    }
    const text = renderedText(observed);
    return text === observed.text ? 'kept' : text === undefined ? 'dropped' : 'newer';
  }

  /**
   * Revert one cell's typed text exactly as the screen's link does, for the cell, text and applied value that were
   * read. The link must still be mounted with the same target now, after every awaited read.
   *
   * The link only queues the screen's guarded drop, and React applies queued updates in the order they were made. So
   * the outcome is the cell the page renders once the drop has been decided:
   * - other text: a newer value came first, or a person typed after it, so the person's text stands;
   * - no text, on the draft that was read: only this drop removes it there, since a person's own Revert or Enter made
   *   after the link answered is ordered after it, and applying a value changes the draft;
   * - no text on a changed draft: the page may have pruned or applied it, so this drop is not claimed;
   * - the drop not rendered within the wait: it may still run, so nothing is claimed.
   *
   * A refusal's Revert works the same way on the screen's message for that line: it removes only the showing that was
   * read, never typed text, and a newer message, even in the same words, is refused. A screen that unmounts takes the
   * message with it, so that outcome is unknown too.
   */
  async function revertTyped(action: string, observed: TypedRevertTarget, draft: LocalRecord['snapshot']['draft'], applied: () => void): Promise<DeviceOutcome> {
    const current = typedReverts().find((item) => item.action === action);
    if (!current || canonicalJson(current.target) !== canonicalJson(observed)) return changed();
    const { choice } = current;
    if (!choice.revert(observed.field === 'manual_cost_refusal' ? observed.message : observed.text)) return changed();
    const deadline = Date.now() + revertSettleMs;
    let shown = renderedTarget(choice, observed);
    // While the cell still shows what was read the guarded change has not rendered: it removes exactly that.
    while (shown === 'kept') {
      // The change is still queued and may yet run.
      if (Date.now() > deadline) return unknownNotConfirmed;
      await new Promise((resolve) => setTimeout(resolve, 0));
      shown = renderedTarget(choice, observed);
    }
    if (shown === 'newer') return changed();
    if (shown === 'lost') return unknownNotConfirmed;
    if (workspace.get()?.snapshot.draft !== draft) return unknownNotConfirmed;
    applied();
    return appliedOnDevice;
  }

  async function choose(action: JobChoice, applied: () => void): Promise<DeviceOutcome> {
    switch (action) {
      case 'keep_this_tab':
      case 'keep_browser_copy': {
        const kept = await keepThisCopy(workspace);
        if (!kept) return unavailable();
        if (kept.tabNotice) return changed();
        const unsaved = kept.browserSaveError || !kept.stored;
        // Keeping the tab's copy is a choice between two copies in this browser, so storing it applies it. Keeping the
        // browser's copy over the API's is settled by the API's answer to its write.
        const sent = action === 'keep_browser_copy' && !unsaved ? unansweredKeep(kept) : null;
        if (!sent) {
          applied();
          if (unsaved) return unknownAfterApply;
          if (kept.conflict) return appliedOnDevice;
        }
        const flushed = await flush(jobId, (record) => workspace.update((live) => live ? reconcileSyncResult(live, record) : record));
        return sent ? afterKeep(sent, flushed, applied) : afterFlush(flushed);
      }
      case 'use_other_tab': {
        const result = await useOther(workspace);
        if (result.kind === 'tab_moved') return changed();
        if (result.kind !== 'tab_adopted') return unavailable();
        applied();
        return appliedOnDevice;
      }
      case 'use_api_copy': {
        const result = await useOther(workspace);
        if (result.kind !== 'api') return unavailable();
        const { status } = result.result;
        if (status === 'busy') return unavailable();
        if (status === 'unavailable') return deviceRefusal('api_copy_unavailable', apiCopyUnavailableText(result.result.reason));
        if (status !== 'adopted') return changed();
        applied();
        const { record } = result.result;
        return record.stored && !record.browserSaveError ? appliedOnDevice : unknownAfterApply;
      }
      case 'retry': {
        // A retry that resends an unanswered Keep is answered as that Keep.
        const sent = unansweredKeep(workspace.get());
        if (sent) return afterKeep(sent, await retrySync(workspace), applied);
        applied();
        return afterFlush(await retrySync(workspace));
      }
    }
  }

  const adapter: DeviceAdapter = {
    subject,
    async scan(): Promise<DeviceSnapshot | null> {
      const observed = await observe().catch(() => null);
      if (!observed) return null;
      const { value, actions, version } = observed;
      return { subject, version, value, actions };
    },
    async run(command, applied, live) {
      return lock(jobLockSubject(jobId), async () => {
        if (!live()) return notLive();
        const observed = await observe().catch(() => null);
        if (!observed || observed.version !== command.version) return changed();
        if (!live()) return notLive();
        const offer = observed.actions.find(({ action }) => action === command.action);
        if (!offer) return unavailable();
        const typed = observed.value.reverts.find(({ action }) => action === offer.action);
        if (typed) {
          const { action, ...target } = typed;
          return revertTyped(action, target, observed.record.snapshot.draft, applied);
        }
        return choose(offer.action as JobChoice, applied);
      });
    },
  };

  /** A person's click on the panel or the footer takes the same lock, so it never interleaves with an agent's choice. */
  function chooseHuman<T>(run: () => Promise<T> | T) {
    return lock(jobLockSubject(jobId), async () => run());
  }

  return { adapter, chooseHuman, registerRevert };
}

