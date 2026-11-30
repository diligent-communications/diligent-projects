import { loadFile, loadRecord, saveRecord } from './browser-store.ts';
import {
  canonicalJson,
  type JobDocument,
  type LocalRecord,
} from './revision.ts';

let chain: Promise<unknown> = Promise.resolve();

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = chain.then(work, work);
  chain = run.then(() => undefined, () => undefined);
  return run;
}

export function persistRecord(record: LocalRecord): Promise<void> {
  return enqueue(async () => {
    await saveRecord(record);
  });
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

async function uploadDocuments(record: LocalRecord): Promise<LocalRecord> {
  let current = record;
  for (const document of current.snapshot.documents) {
    if (current.documentSync[document.id] === 'server') continue;
    const bytes = await loadFile(current.snapshot.jobId, document.id);
    if (!bytes) continue;
    const response = await fetch(`/api/jobs/${encodeURIComponent(current.snapshot.jobId)}/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ document, bytesBase64: bytesToBase64(bytes) }),
    });
    if (!response.ok) throw new Error('document_failed');
    const body = await response.json() as { document: JobDocument };
    current = await loadRecord(current.snapshot.jobId) ?? current;
    current = {
      ...current,
      documentSync: { ...current.documentSync, [document.id]: 'server' },
      snapshot: {
        ...current.snapshot,
        documents: current.snapshot.documents.map((item) => item.id === document.id ? { ...item, sha256: body.document.sha256, byteLength: body.document.byteLength } : item),
      },
    };
    await saveRecord(current);
  }
  return current;
}

export function flushJob(jobId: string): Promise<LocalRecord | null> {
  return enqueue(() => flushBody(jobId));
}

async function flushBody(jobId: string): Promise<LocalRecord | null> {
  let current = await loadRecord(jobId);
  if (!current) return null;
  try {
    if (current.baseRevision == null) {
      const sent = current.snapshot;
      const response = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId, snapshot: sent }),
      });
      if (!response.ok) throw new Error('create_failed');
      const body = await response.json() as { created: boolean; revision: number; snapshot: LocalRecord['snapshot'] };
      current = await loadRecord(jobId);
      if (!current) return null;
      const unchanged = canonicalJson(current.snapshot) === canonicalJson(sent);
      current = {
        ...current,
        baseRevision: body.revision,
        pending: unchanged && (body.created || canonicalJson(body.snapshot) === canonicalJson(sent)) ? null : current.pending,
        conflict: unchanged ? null : current.conflict,
        saveState: unchanged && !current.pending ? 'synced' : current.saveState,
      };
      if (unchanged && current.pending == null) current = { ...current, saveState: current.conflict ? 'conflict' : 'synced' };
      await saveRecord(current);
    }
    current = await loadRecord(jobId);
    if (!current) return null;
    if (current.pending && current.baseRevision != null) {
      const pending = current.pending;
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/draft`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ opId: pending.opId, baseRevision: current.baseRevision, snapshot: pending.snapshot }),
      });
      const result = await response.json() as { status?: string; revision?: number; opId?: string; serverRevision?: number; prior?: LocalRecord['snapshot']; reason?: string };
      current = await loadRecord(jobId);
      if (!current) return null;
      if (result.status === 'accepted' && result.opId && result.revision != null) {
        const stillSame = current.pending?.opId === result.opId && canonicalJson(current.snapshot) === canonicalJson(pending.snapshot);
        current = stillSame
          ? { ...current, baseRevision: result.revision, pending: null, conflict: null, saveState: 'synced' }
          : {
            ...current,
            baseRevision: result.revision,
            pending: { opId: `op-${crypto.randomUUID()}`, snapshot: current.snapshot },
            conflict: null,
            saveState: 'local',
          };
      } else if (result.status === 'conflict' && result.serverRevision != null && result.prior) {
        current = {
          ...current,
          conflict: { serverRevision: result.serverRevision, serverSnapshot: result.prior },
          saveState: 'conflict',
        };
      } else {
        throw new Error(result.reason || 'sync_failed');
      }
      await saveRecord(current);
    }
    current = await loadRecord(jobId);
    if (!current) return null;
    current = await uploadDocuments(current);
    if (!current.pending && !current.conflict) current = { ...current, saveState: 'synced' };
    await saveRecord(current);
    return current;
  } catch {
    const latest = await loadRecord(jobId);
    if (!latest) return null;
    const offline = { ...latest, saveState: 'offline' as const };
    await saveRecord(offline);
    return offline;
  }
}

export async function sha256Bytes(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}
