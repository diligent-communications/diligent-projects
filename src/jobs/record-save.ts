import { canonicalJson, carryOntoRefusal, documentFlagsForSnapshot, isBlankSnapshot, missedKeepRefusal, sameJobSnapshot, withLocalSnapshot, type DocumentCopy, type JobSnapshot, type LocalRecord } from './revision.ts';

/**
 * `refresh` is a strict compare-and-set for loading the API's newer revision: it is stored only when the stored
 * record is still exactly the one the refresh inspected, and is otherwise dropped, never merged.
 */
export type SavePurpose = 'edit' | 'resolution' | 'sync' | 'refresh';
export type SaveOutcome = { status: 'stored'; record: LocalRecord } | { status: 'stale'; stored: LocalRecord };

function asStored(record: LocalRecord, previous: LocalRecord | null): LocalRecord {
  const hostedWorkspace = previous?.hostedWorkspace ?? record.hostedWorkspace;
  return {
    ...record,
    stored: true,
    browserSaveError: false,
    writerId: record.writerId || previous?.writerId || '',
    expectedStoredRevision: record.localRevision,
    createOrigin: record.createOrigin === undefined ? previous?.createOrigin ?? null : record.createOrigin,
    ...(hostedWorkspace ? { hostedWorkspace } : {}),
  };
}

export function mergeDocumentSync(stored: LocalRecord, incoming: LocalRecord): Record<string, DocumentCopy> {
  const ids = new Set([...Object.keys(stored.documentSync), ...Object.keys(incoming.documentSync)]);
  const merged: Record<string, DocumentCopy> = {};
  for (const id of ids) {
    const left = stored.documentSync[id];
    const right = incoming.documentSync[id];
    if (left === 'server' || right === 'server') merged[id] = 'server';
    else if (left === 'missing' || right === 'missing') merged[id] = 'missing';
    else if (left === 'browser' || right === 'browser') merged[id] = 'browser';
  }
  return merged;
}

function mergeLocalBytes(snapshot: JobSnapshot, stored: LocalRecord, incoming: LocalRecord): Record<string, true> {
  return documentFlagsForSnapshot(snapshot, stored.documentLocal, incoming.documentLocal);
}

export function resolveRecordSave(stored: LocalRecord | null, incoming: LocalRecord, purpose: SavePurpose): SaveOutcome {
  if (!stored) return { status: 'stored', record: asStored(incoming, null) };
  if (purpose === 'resolution') return resolveResolutionSave(stored, incoming);
  if (purpose === 'refresh') return resolveRefreshSave(stored, incoming);
  if (purpose === 'sync') return resolveSyncSave(stored, incoming);
  return resolveEditSave(stored, incoming);
}

function resolveRefreshSave(stored: LocalRecord, incoming: LocalRecord): SaveOutcome {
  const untouched = incoming.expectedStoredRevision != null
    && stored.localRevision === incoming.expectedStoredRevision
    && incoming.localRevision > stored.localRevision
    && stored.pending == null
    && stored.conflict == null
    && stored.tabNotice == null;
  if (!untouched) return { status: 'stale', stored: asStored(stored, null) };
  return { status: 'stored', record: asStored(incoming, stored) };
}

function resolveSyncSave(stored: LocalRecord, incoming: LocalRecord): SaveOutcome {
  const newer = stored.localRevision > incoming.localRevision;
  const sameRevision = stored.localRevision === incoming.localRevision
    && !sameJobSnapshot(stored.snapshot, incoming.snapshot)
    && !isBlankSnapshot(stored.snapshot);
  if (newer || sameRevision || missedKeepRefusal(incoming, stored)) return { status: 'stale', stored: asStored(stored, null) };
  return {
    status: 'stored',
    record: asStored({
      ...incoming,
      createOrigin: incoming.createOrigin === undefined ? stored.createOrigin ?? null : incoming.createOrigin,
    }, stored),
  };
}

function acceptsServerCopy(stored: LocalRecord, incoming: LocalRecord) {
  return Boolean(stored.conflict)
    && !incoming.conflict
    && incoming.pending == null
    && incoming.saveState === 'synced'
    && sameJobSnapshot(incoming.snapshot, stored.conflict?.serverSnapshot);
}

function sameWriter(stored: LocalRecord, incoming: LocalRecord) {
  return Boolean(incoming.writerId) && incoming.writerId === stored.writerId;
}

/**
 * This tab's flush stored an acknowledged base before the screen heard about it.
 * The edit is still this tab's next revision, not another tab's write.
 */
function sameTabFlushAdvance(stored: LocalRecord, incoming: LocalRecord): boolean {
  return sameWriter(stored, incoming)
    && (stored.baseRevision ?? -1) > (incoming.baseRevision ?? -1)
    && stored.localRevision === incoming.expectedStoredRevision;
}

function otherTabMoved(stored: LocalRecord, incoming: LocalRecord): boolean {
  if (incoming.writerId && stored.writerId && stored.writerId !== incoming.writerId) return true;
  return incoming.expectedStoredRevision != null && stored.localRevision > incoming.expectedStoredRevision;
}

/** A normal edit may write only when it is based on the stored snapshot, or this same tab is continuing its own chain. */
function rejectsStaleEdit(stored: LocalRecord, incoming: LocalRecord): boolean {
  if (incoming.tabNotice) return true;
  const flushAdvance = sameTabFlushAdvance(stored, incoming);
  const expected = incoming.expectedStoredRevision;
  if (expected != null && expected !== stored.localRevision) {
    const continuation = sameWriter(stored, incoming)
      && expected < stored.localRevision
      && incoming.localRevision > stored.localRevision
      && (incoming.baseRevision ?? -1) >= (stored.baseRevision ?? -1);
    if (!continuation && !flushAdvance) return true;
  }
  if (stored.localRevision > incoming.localRevision) return true;
  const baseIsAhead = (stored.baseRevision ?? -1) > (incoming.baseRevision ?? -1);
  if (baseIsAhead && !sameJobSnapshot(stored.snapshot, incoming.snapshot)) {
    if (!flushAdvance || otherTabMoved(stored, incoming)) return true;
  }
  const sameRevision = stored.localRevision === incoming.localRevision
    && !sameJobSnapshot(stored.snapshot, incoming.snapshot)
    && !isBlankSnapshot(stored.snapshot);
  return sameRevision;
}

function resolveResolutionSave(stored: LocalRecord, incoming: LocalRecord): SaveOutcome {
  if (incoming.expectedStoredRevision != null && incoming.expectedStoredRevision !== stored.localRevision) {
    return { status: 'stale', stored: asStored(stored, null) };
  }
  return {
    status: 'stored',
    record: asStored({
      ...incoming,
      tabNotice: null,
      documentSync: mergeDocumentSync(stored, incoming),
      documentLocal: mergeLocalBytes(incoming.snapshot, stored, incoming),
      createOrigin: incoming.createOrigin === undefined ? stored.createOrigin ?? null : incoming.createOrigin,
    }, stored),
  };
}

function resolveEditSave(stored: LocalRecord, incoming: LocalRecord): SaveOutcome {
  if (acceptsServerCopy(stored, incoming)) {
    return {
      status: 'stored',
      record: asStored({
        ...stored,
        snapshot: structuredClone(incoming.snapshot),
        baseRevision: incoming.baseRevision,
        pending: null,
        conflict: null,
        tabNotice: null,
        saveState: 'synced',
        localRevision: Math.max(stored.localRevision, incoming.localRevision),
        writerId: incoming.writerId || stored.writerId,
        documentSync: mergeDocumentSync(stored, incoming),
        documentLocal: mergeLocalBytes(incoming.snapshot, stored, incoming),
        createOrigin: null,
      }, stored),
    };
  }
  // This tab's flush stored a refused Keep before the screen heard about it: the screen's edit joins the restored copy.
  if (!incoming.tabNotice && sameWriter(stored, incoming) && missedKeepRefusal(incoming, stored)) {
    const joined = carryOntoRefusal(incoming, stored);
    return {
      status: 'stored',
      record: asStored({
        ...joined,
        documentSync: mergeDocumentSync(stored, incoming),
        documentLocal: mergeLocalBytes(joined.snapshot, stored, incoming),
      }, stored),
    };
  }
  if (rejectsStaleEdit(stored, incoming)) return { status: 'stale', stored: asStored(stored, null) };
  const dropsInflight = stored.pending?.submitted === true && (
    !incoming.pending?.submitted
    || incoming.pending.opId !== stored.pending.opId
    || canonicalJson(incoming.pending.snapshot) !== canonicalJson(stored.pending.snapshot)
  );
  if (dropsInflight) {
    const merged = withLocalSnapshot(stored, incoming.snapshot);
    merged.documentSync = mergeDocumentSync(stored, incoming);
    merged.documentLocal = mergeLocalBytes(merged.snapshot, stored, incoming);
    merged.writerId = incoming.writerId || stored.writerId;
    merged.createOrigin = incoming.createOrigin === undefined ? stored.createOrigin ?? null : incoming.createOrigin;
    merged.expectedStoredRevision = merged.localRevision;
    return { status: 'stored', record: asStored(merged, stored) };
  }
  const snapshot = incoming.snapshot;
  return {
    status: 'stored',
    record: asStored({
      ...incoming,
      baseRevision: (incoming.baseRevision ?? -1) >= (stored.baseRevision ?? -1) ? incoming.baseRevision : stored.baseRevision,
      documentSync: mergeDocumentSync(stored, incoming),
      documentLocal: mergeLocalBytes(snapshot, stored, incoming),
      createOrigin: incoming.createOrigin === undefined ? stored.createOrigin ?? null : incoming.createOrigin,
    }, stored),
  };
}
