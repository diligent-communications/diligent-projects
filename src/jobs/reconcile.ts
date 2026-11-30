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
  if (next.localRevision >= current.localRevision) return next;
  const kept = withLocalSnapshot(next, current.snapshot);
  kept.documentSync = mergeDocumentSync(next, current);
  kept.documentLocal = documentFlagsForSnapshot(kept.snapshot, next.documentLocal, current.documentLocal);
  kept.writerId = current.writerId || kept.writerId;
  kept.tabNotice = noticeAfterProgress(current, next);
  return kept;
}
