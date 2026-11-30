import { mergeDocumentSync } from './record-save.ts';
import { canonicalJson, documentFlagsForSnapshot, withLocalSnapshot, type LocalRecord } from './revision.ts';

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
    tabNotice: {
      localRevision: next.localRevision,
      snapshot: structuredClone(next.snapshot),
    },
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
  if (!retryableOfflineWork(record)) return record;
  return { ...record, saveState: 'local' };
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
    && canonicalJson(current.snapshot) !== canonicalJson(next.snapshot);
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
