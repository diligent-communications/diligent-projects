import { canonicalJson, isBlankSnapshot, withLocalSnapshot, type DocumentCopy, type LocalRecord } from './revision.ts';

export type SavePurpose = 'edit' | 'sync';
export type SaveOutcome = { status: 'stored'; record: LocalRecord } | { status: 'stale'; stored: LocalRecord };

function asStored(record: LocalRecord): LocalRecord {
  return { ...record, stored: true, browserSaveError: false };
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

function mergeLocalBytes(stored: LocalRecord, incoming: LocalRecord): Record<string, true> {
  return { ...stored.documentLocal, ...incoming.documentLocal };
}

export function resolveRecordSave(stored: LocalRecord | null, incoming: LocalRecord, purpose: SavePurpose): SaveOutcome {
  if (!stored) return { status: 'stored', record: asStored(incoming) };
  if (purpose === 'sync') return resolveSyncSave(stored, incoming);
  return resolveEditSave(stored, incoming);
}

function resolveSyncSave(stored: LocalRecord, incoming: LocalRecord): SaveOutcome {
  const newer = stored.localRevision > incoming.localRevision;
  const sameRevision = stored.localRevision === incoming.localRevision
    && canonicalJson(stored.snapshot) !== canonicalJson(incoming.snapshot)
    && !isBlankSnapshot(stored.snapshot);
  if (newer || sameRevision) return { status: 'stale', stored: asStored(stored) };
  return { status: 'stored', record: asStored(incoming) };
}

function acceptsServerCopy(stored: LocalRecord, incoming: LocalRecord) {
  return Boolean(stored.conflict)
    && !incoming.conflict
    && incoming.pending == null
    && incoming.saveState === 'synced'
    && canonicalJson(incoming.snapshot) === canonicalJson(stored.conflict?.serverSnapshot);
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
        documentSync: mergeDocumentSync(stored, incoming),
        documentLocal: mergeLocalBytes(stored, incoming),
      }),
    };
  }
  const dropsInflight = stored.pending?.submitted === true && (
    !incoming.pending?.submitted
    || incoming.pending.opId !== stored.pending.opId
    || canonicalJson(incoming.pending.snapshot) !== canonicalJson(stored.pending.snapshot)
  );
  const baseIsAhead = (stored.baseRevision ?? -1) > (incoming.baseRevision ?? -1);
  const revisionIsAhead = stored.localRevision > incoming.localRevision;
  if (dropsInflight || baseIsAhead || revisionIsAhead) {
    if (canonicalJson(stored.snapshot) === canonicalJson(incoming.snapshot) && !dropsInflight) {
      return { status: 'stored', record: asStored(stored) };
    }
    const merged = withLocalSnapshot(stored, incoming.snapshot);
    merged.documentSync = mergeDocumentSync(stored, incoming);
    merged.documentLocal = mergeLocalBytes(stored, incoming);
    return { status: 'stored', record: asStored(merged) };
  }
  const sameRevision = stored.localRevision === incoming.localRevision
    && canonicalJson(stored.snapshot) !== canonicalJson(incoming.snapshot)
    && !isBlankSnapshot(stored.snapshot);
  if (sameRevision) return { status: 'stale', stored: asStored(stored) };
  return {
    status: 'stored',
    record: asStored({
      ...incoming,
      baseRevision: (incoming.baseRevision ?? -1) >= (stored.baseRevision ?? -1) ? incoming.baseRevision : stored.baseRevision,
      documentSync: mergeDocumentSync(stored, incoming),
      documentLocal: mergeLocalBytes(stored, incoming),
    }),
  };
}
