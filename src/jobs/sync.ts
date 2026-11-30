import { loadFile, loadRecord, saveRecord, type SaveOutcome } from './browser-store.ts';
import {
  adoptOrConflict,
  applyAck,
  applyConflict,
  canonicalJson,
  retireMismatchedOp,
  type AcceptedAck,
  type ConflictResult,
  type JobDocument,
  type JobSnapshot,
  type LocalRecord,
} from './revision.ts';

const flushChains = new Map<string, Promise<unknown>>();
const requestTimeoutMs = 8000;

async function remember(record: LocalRecord, purpose: 'edit' | 'sync'): Promise<LocalRecord> {
  const outcome: SaveOutcome = await saveRecord(record);
  if (outcome.status === 'stored') return outcome.record;
  if (purpose === 'edit') {
    return {
      ...record,
      stored: false,
      browserSaveError: false,
      tabNotice: { localRevision: outcome.stored.localRevision, snapshot: outcome.stored.snapshot },
    };
  }
  const stored = outcome.stored;
  if (record.saveState === 'synced' && record.pending == null && record.baseRevision != null) {
    const conflicted: LocalRecord = {
      ...stored,
      conflict: { serverRevision: record.baseRevision, serverSnapshot: record.snapshot },
      saveState: 'conflict',
    };
    const saved = await saveRecord(conflicted);
    return saved.status === 'stored' ? saved.record : conflicted;
  }
  return stored;
}

function rememberSync(record: LocalRecord) {
  return remember(record, 'sync');
}

export async function persistRecord(record: LocalRecord): Promise<LocalRecord> {
  try {
    return await remember(record, 'edit');
  } catch {
    return { ...record, stored: false, browserSaveError: true };
  }
}

function bytesToBase64(bytes: ArrayBuffer) {
  const view = new Uint8Array(bytes);
  let binary = '';
  const step = 0x8000;
  for (let index = 0; index < view.length; index += step) {
    binary += String.fromCharCode(...view.subarray(index, index + step));
  }
  return btoa(binary);
}

async function apiFetch(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
}

async function readApi(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json() as Record<string, unknown>;
  if (body.error === 'store_damaged') throw new Error('store_damaged');
  return body;
}

async function uploadDocuments(record: LocalRecord): Promise<LocalRecord> {
  let current = record;
  for (const document of [...current.snapshot.documents]) {
    const latest = await loadRecord(current.snapshot.jobId) ?? current;
    if (latest.tabNotice) return latest;
    const stillThere = latest.snapshot.documents.find((item) => item.id === document.id);
    if (!stillThere || latest.documentSync[document.id] === 'server') {
      current = latest;
      continue;
    }
    const bytes = await loadFile(latest.snapshot.jobId, document.id);
    if (!bytes) continue;
    const response = await apiFetch(`/api/jobs/${encodeURIComponent(latest.snapshot.jobId)}/documents`, {
      document: stillThere,
      bytesBase64: bytesToBase64(bytes),
    });
    const body = await readApi(response);
    if (!response.ok) throw new Error('document_failed');
    const stored = body.document as JobDocument;
    const after = await loadRecord(latest.snapshot.jobId) ?? latest;
    current = await rememberSync({
      ...after,
      documentSync: { ...after.documentSync, [document.id]: 'server' },
      snapshot: {
        ...after.snapshot,
        documents: after.snapshot.documents.map((item) => item.id === document.id ? { ...item, sha256: stored.sha256, byteLength: stored.byteLength } : item),
      },
    });
  }
  return current;
}

async function createOnServer(current: LocalRecord): Promise<LocalRecord> {
  const response = await apiFetch('/api/jobs', { jobId: current.snapshot.jobId, snapshot: current.snapshot });
  const body = await readApi(response);
  if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : 'create_failed');
  const latest = await loadRecord(current.snapshot.jobId) ?? current;
  return rememberSync(adoptOrConflict(latest, {
    revision: Number(body.revision),
    snapshot: body.snapshot as JobSnapshot,
  }));
}

export function flushJob(jobId: string): Promise<LocalRecord | null> {
  const previous = flushChains.get(jobId) ?? Promise.resolve();
  const run = previous.then(() => flushBody(jobId), () => flushBody(jobId));
  flushChains.set(jobId, run.then(() => undefined, () => undefined));
  return run;
}

async function flushBody(jobId: string): Promise<LocalRecord | null> {
  let current = await loadRecord(jobId);
  if (!current || current.conflict || current.tabNotice || current.saveState === 'damaged') return current;
  try {
    if (current.baseRevision == null) {
      current = await createOnServer(current);
      if (current.conflict || current.tabNotice) return current;
    }
    current = await loadRecord(jobId) ?? current;
    if (current.pending && current.baseRevision != null && !current.conflict) {
      const frozen = current.pending.submitted ? current : {
        ...current,
        pending: { ...current.pending, submitted: true },
      };
      current = await rememberSync(frozen);
      if (current.tabNotice || !current.pending) return current;
      const pending = current.pending;
      const response = await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}/draft`, {
        opId: pending.opId,
        baseRevision: current.baseRevision,
        snapshot: pending.snapshot,
      });
      const result = await readApi(response);
      current = await loadRecord(jobId) ?? current;
      if (result.status === 'accepted' && typeof result.opId === 'string' && typeof result.revision === 'number') {
        const ack = result as unknown as AcceptedAck;
        const pendingStill = current.pending?.opId === pending.opId ? current : { ...current, pending };
        current = await rememberSync(applyAck(pendingStill, ack));
      } else if (result.status === 'conflict' && typeof result.serverRevision === 'number' && result.prior) {
        current = await rememberSync(applyConflict(current, result as unknown as ConflictResult));
      } else if (result.reason === 'op_id_content_mismatch') {
        current = await rememberSync(retireMismatchedOp(current.pending?.opId === pending.opId ? current : { ...current, pending }));
      } else if (result.reason === 'unknown_job') {
        current = await createOnServer(await loadRecord(jobId) ?? current);
      } else {
        throw new Error(typeof result.reason === 'string' ? result.reason : 'sync_failed');
      }
    }
    current = await loadRecord(jobId);
    if (!current || current.conflict || current.tabNotice) return current;
    current = await uploadDocuments(current);
    if (!current.pending && !current.conflict && !current.tabNotice && current.baseRevision != null) {
      current = await rememberSync({ ...current, saveState: 'synced' });
    }
    return current;
  } catch (error) {
    const latest = await loadRecord(jobId);
    if (!latest) return null;
    const damaged = error instanceof Error && error.message === 'store_damaged';
    const next = { ...latest, saveState: damaged ? 'damaged' as const : 'offline' as const };
    try {
      return await rememberSync(next);
    } catch {
      return { ...next, stored: false, browserSaveError: true };
    }
  }
}

export async function sha256Bytes(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}
