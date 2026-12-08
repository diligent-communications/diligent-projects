import type { EstimateDraft } from '../estimate/model.ts';
import { withSavedCustomerFurnished, type ProposalRow } from '../estimate/proposal.ts';
import { mergeDocumentSync } from './record-save.ts';
import { adoptTabRecord, carryOntoRefusal, documentFlagsForSnapshot, missedKeepRefusal, sameJobSnapshot, tabNoticeFor, withLocalSnapshot, type JobSnapshot, type LocalRecord } from './revision.ts';

function sameTabProgress(current: LocalRecord, next: LocalRecord) {
  return Boolean(current.writerId)
    && current.writerId === next.writerId
    && !next.tabNotice
    && (next.baseRevision ?? -1) >= (current.baseRevision ?? -1);
}

function noticeAfterProgress(current: LocalRecord, next: LocalRecord) {
  if (!current.tabNotice) return next.tabNotice;
  if (sameTabProgress(current, next)) return null;
  return current.tabNotice;
}

function otherWriterStored(current: LocalRecord, next: LocalRecord) {
  return Boolean(next.writerId)
    && next.writerId !== current.writerId
    && next.tabNotice == null;
}

/** Keep this tab's unsaved edit and recovery notice when a flush returns another copy. */
function retainTabNotice(current: LocalRecord, next: LocalRecord): LocalRecord {
  const notice = current.tabNotice;
  if (!notice) return next;
  if (!otherWriterStored(current, next) || next.localRevision <= notice.localRevision) return current;
  return {
    ...current,
    tabNotice: tabNoticeFor(next),
  };
}

function retryableOfflineWork(record: LocalRecord) {
  if (record.pending != null || record.baseRevision == null) return true;
  return record.snapshot.documents.some((document) => record.documentSync[document.id] === 'browser');
}

/**
 * Online reconnect retries only an offline record that still has unsynced work.
 * A synced record, a damaged store, a conflict, a tab notice, and a failed browser save stay as they are.
 */
export function recordAfterOnline(record: LocalRecord): LocalRecord {
  if (record.browserSaveError || record.tabNotice || record.conflict) return record;
  if (record.saveState !== 'offline') return record;
  if (record.syncError === 'forbidden') return record;
  if (!retryableOfflineWork(record)) return record;
  return { ...record, saveState: 'local', syncError: undefined, syncRefusal: undefined };
}

/** Prefer the in-memory warning copy over an older stored record when the job is opened again. */
export function recordForOpenJob(memory: LocalRecord | null, stored: LocalRecord | null): LocalRecord | null {
  if (memory && stored && memory.snapshot.jobId !== stored.snapshot.jobId) return stored;
  if (memory && (memory.tabNotice || memory.browserSaveError)) return memory;
  return stored;
}

/** Keep a tab notice or failed browser save after the open-job write, including when that write fails. */
export function recordAfterOpenSave(chosen: LocalRecord, saved: LocalRecord): LocalRecord {
  const writerId = chosen.writerId || saved.writerId;
  if (chosen.tabNotice || chosen.browserSaveError) {
    return saved.browserSaveError
      ? { ...chosen, writerId, stored: false, browserSaveError: true }
      : { ...chosen, writerId };
  }
  if (saved.browserSaveError) return { ...chosen, writerId, stored: false, browserSaveError: true };
  return { ...saved, writerId: saved.writerId || chosen.writerId };
}

/**
 * Screen state after a background flush.
 * A newly arrived conflict is always kept. A failed browser save is never replaced by an older stored record.
 * A same-tab acknowledgement is not treated as another tab.
 */
export function reconcileSyncResult(current: LocalRecord, next: LocalRecord): LocalRecord {
  if (!current.tabNotice && current.writerId === next.writerId && missedKeepRefusal(current, next)) {
    const joined = carryOntoRefusal(current, next);
    return {
      ...joined,
      documentSync: mergeDocumentSync(next, current),
      documentLocal: documentFlagsForSnapshot(joined.snapshot, next.documentLocal, current.documentLocal),
      stored: current.browserSaveError ? false : joined.stored,
      browserSaveError: current.browserSaveError,
    };
  }
  if (current.browserSaveError) {
    const conflict = current.conflict ?? next.conflict;
    return {
      ...current,
      conflict,
      saveState: conflict ? 'conflict' : current.saveState,
      browserSaveError: true,
      stored: false,
    };
  }
  const conflictArrived = next.conflict != null && current.conflict == null;
  const newerLocalEdit = current.localRevision > next.localRevision
    && !sameJobSnapshot(current.snapshot, next.snapshot);
  if (conflictArrived && newerLocalEdit) {
    return {
      ...next,
      snapshot: structuredClone(current.snapshot),
      pending: current.pending,
      localRevision: current.localRevision,
      expectedStoredRevision: current.expectedStoredRevision ?? current.localRevision,
      writerId: current.writerId || next.writerId,
      conflict: next.conflict,
      saveState: 'conflict',
      tabNotice: noticeAfterProgress(current, next),
      documentSync: mergeDocumentSync(next, current),
      documentLocal: documentFlagsForSnapshot(current.snapshot, next.documentLocal, current.documentLocal),
      browserSaveError: false,
    };
  }
  if (conflictArrived) return next;
  if (next.localRevision >= current.localRevision) {
    if (current.tabNotice) return retainTabNotice(current, next);
    return next;
  }
  const kept = withLocalSnapshot(next, current.snapshot);
  kept.documentSync = mergeDocumentSync(next, current);
  kept.documentLocal = documentFlagsForSnapshot(kept.snapshot, next.documentLocal, current.documentLocal);
  kept.writerId = current.writerId || kept.writerId;
  kept.tabNotice = noticeAfterProgress(current, next);
  return kept;
}

/**
 * A legacy acknowledgment could leave out item specifications, allowance flags or Customer to furnish rows that the API
 * kept at the same revision. True only when a clean synced copy differs from the saved revision by those omissions alone.
 */
export function restoresOmittedSavedText(cached: LocalRecord, saved: JobSnapshot): boolean {
  if (!cached.stored || cached.saveState !== 'synced' || cached.browserSaveError || cached.pending || cached.conflict || cached.tabNotice) return false;
  if (cached.snapshot.documents.some(({ id }) => cached.documentSync[id] === 'browser')) return false;
  let draft = cached.snapshot.draft;
  if (!draft || !saved.draft) return false;
  let restoresText = false;
  if (draft.items && saved.draft.items) {
    const savedItems = new Map(saved.draft.items.map((item) => [item.itemId, item]));
    const items = draft.items.map((item) => {
      const savedItem = savedItems.get(item.itemId);
      if (!savedItem) return item;
      let restored = item;
      if (!Object.hasOwn(item, 'specification') && savedItem.specification !== undefined) {
        if (typeof savedItem.specification === 'string') restoresText = true;
        restored = { ...restored, specification: savedItem.specification };
      }
      if (!Object.hasOwn(item, 'allowance') && savedItem.allowance !== undefined) {
        if (savedItem.allowance) restoresText = true;
        restored = { ...restored, allowance: savedItem.allowance };
      }
      return restored;
    });
    draft = { ...draft, items };
  }
  const furnished = saved.draft.proposal?.customerFurnished;
  if (draft.proposal && furnished && !Object.hasOwn(draft.proposal, 'customerFurnished')) {
    if (furnished.length) restoresText = true;
    draft = { ...draft, proposal: { ...draft.proposal, customerFurnished: furnished } };
  }
  // Compare the rest of the snapshot too. An equal revision is only safe to adopt for these omissions.
  return restoresText && sameJobSnapshot({ ...cached.snapshot, draft }, saved);
}

/**
 * A synced copy whose proposal has no Customer to furnish list may have been acknowledged by an older bundle, while the
 * API kept saved rows at that revision. The list is unknown until the saved rows are read.
 */
export function customerFurnishedUnknown(record: LocalRecord): boolean {
  const proposal = record.snapshot.draft?.proposal;
  return record.baseRevision != null && proposal != null && !Object.hasOwn(proposal, 'customerFurnished');
}

export type SavedCustomerFurnished = { revision: number; rows: ProposalRow[] };

export const customerFurnishedUnreadText = 'The saved Customer to furnish list could not be read, so nothing changed. Your text is kept. Try again when the local API is reachable.';
export const customerFurnishedMovedText = 'This copy is not on the latest saved revision, so nothing changed. Your text is kept. Try again once it has saved or refreshed.';

/**
 * Apply a Customer to furnish edit. A known list is edited at once. An unknown list is first read from the API, and the
 * edit is applied on top of the rows saved at this copy's revision, so it never replaces rows it has not seen. When the
 * rows cannot be read, or the copy moved to another revision meanwhile, nothing changes and the refusal is returned.
 */
export async function editCustomerFurnished(
  latest: () => LocalRecord | null,
  readSaved: () => Promise<SavedCustomerFurnished | 'unavailable'>,
  edit: (draft: EstimateDraft) => EstimateDraft,
  apply: (draft: EstimateDraft) => void | Promise<void>,
): Promise<string | null> {
  const before = latest();
  if (!before?.snapshot.draft) return customerFurnishedMovedText;
  if (!customerFurnishedUnknown(before)) {
    await apply(edit(before.snapshot.draft));
    return null;
  }
  const saved = await readSaved();
  const current = latest();
  if (!current?.snapshot.draft) return customerFurnishedMovedText;
  // A refresh may have read the saved rows back while the API was read.
  if (!customerFurnishedUnknown(current)) {
    await apply(edit(current.snapshot.draft));
    return null;
  }
  if (saved === 'unavailable') return customerFurnishedUnreadText;
  if (saved.revision !== current.baseRevision) return customerFurnishedMovedText;
  await apply(edit(withSavedCustomerFurnished(current.snapshot.draft, saved.rows)));
  return null;
}

/**
 * The screen after a refresh from the local API. A refreshed record is reconciled like a flush result. A refresh that
 * found the stored record already current may follow another tab's refresh, whose broadcast this tab may have missed:
 * a clean screen still showing an older base adopts the stored record, so it never shows an older revision as synced.
 * While typed input is held on screen, nothing replaces the draft, not even a refresh already stored. A screen with
 * edits newer than the refreshed record keeps them on the base they were made on.
 */
export function recordAfterApiRefresh(
  shown: LocalRecord,
  refresh: { status: 'refreshed' | 'current' | 'skipped' | 'unavailable'; record: LocalRecord | null },
  holdingTypedInput = false,
): LocalRecord {
  const stored = refresh.record;
  if (!stored || refresh.status === 'unavailable' || stored.snapshot.jobId !== shown.snapshot.jobId) return shown;
  // Typed input held on screen keeps the screen, so its text is not pruned; the stored refresh is shown once it is
  // applied or cleared, as with a refresh that finds the stored record already current.
  if (holdingTypedInput) return shown;
  if (stored.baseRevision === shown.baseRevision) {
    return stored.localRevision > shown.localRevision && restoresOmittedSavedText(shown, stored.snapshot)
      ? adoptTabRecord(shown, stored) : shown;
  }
  if (refresh.status === 'refreshed') {
    // A screen further ahead than the refreshed record holds edits typed while the refresh was saved, made on the
    // older base. They are never moved onto the newer revision, as a flush result's newer local edit would be: their
    // queued saves are refused as stale and keep the recovery notice, and so is any further edit made on this screen.
    if (shown.localRevision > stored.localRevision) return shown;
    return reconcileSyncResult(shown, stored);
  }
  const clean = shown.stored && !shown.browserSaveError && shown.tabNotice == null && shown.conflict == null && shown.pending == null;
  if (!clean) return shown;
  if ((stored.baseRevision ?? -1) <= (shown.baseRevision ?? -1)) return shown;
  if (stored.localRevision < shown.localRevision) return shown;
  return adoptTabRecord(shown, stored);
}

/**
 * The screen after another tab announces a newer browser copy. Typed input not yet in the draft holds it, exactly as
 * it holds a refresh from the local API: adopting the copy would replace the draft and prune the typed text. The tab
 * takes the newer copy once the text is applied or cleared.
 */
export function recordAfterTabBroadcast(live: LocalRecord, stored: LocalRecord, holdingTypedInput: boolean): LocalRecord {
  if (holdingTypedInput) return live;
  return adoptTabRecord(live, stored);
}
