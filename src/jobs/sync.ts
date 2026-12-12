import { removeProposalPlan } from '../estimate/proposal.ts';
import {
  classifyHostedResponse,
  classifyHostedResponseWithBody,
  getHostedWorkspaceIdentityForDraft,
  HostedAuthRequiredError,
  HostedForbiddenError,
  readOptionalJsonBody,
  registerBeforeHostedReentry,
  registerHostedOutboxIdentityReader,
  reportHostedSessionExpired,
  reportHostedSessionForbidden,
  verifyHostedDraftWorkspace,
} from '../ui/hosted-session.ts';
import { deleteFile as deleteStoredFile, listJobRecords, loadFile as loadStoredFile, loadRecord as loadStoredRecord, saveFile as saveStoredFile, saveRecord as saveStoredRecord } from './browser-store.ts';
import { nonFiniteNumberPath } from './limits.ts';
import { type SavePurpose } from './record-save.ts';
import { restoresOmittedSavedText, type SavedCustomerFurnished } from './reconcile.ts';
import type { JobStorage } from './memory-store.ts';
import {
  adoptOwnCreate,
  applyAck,
  applyConflict,
  mergeSyncWrite,
  canonicalJson,
  refusesKeep,
  withoutKeep,
  sameJobSnapshot,
  documentFlagsForSnapshot,
  retireMismatchedOp,
  tabNoticeFor,
  useOtherCopy,
  withCreateAttempt,
  withLocalSnapshot,
  type AcceptedAck,
  type ConflictResult,
  type JobDocument,
  type JobSnapshot,
  type LocalRecord,
} from './revision.ts';

const flushChains = new Map<string, Promise<unknown>>();
const editChains = new Map<string, Promise<unknown>>();
const pendingByteDeletes = new Map<string, Set<string>>();
const flushListeners = new Map<string, (record: LocalRecord) => void>();
const requestTimeoutMs = 8000;

/** Await all queued IndexedDB record writes before navigating away for Access re-entry. */
export async function waitForPendingJobPersists(): Promise<boolean> {
  while (editChains.size > 0) {
    await Promise.allSettled([...editChains.values()]);
  }
  return true;
}

registerBeforeHostedReentry(waitForPendingJobPersists, { permanent: true });

registerHostedOutboxIdentityReader(async (origin) => {
  if (!storage.listRecords) return [];
  if (storage === browserStorage && typeof indexedDB === 'undefined') return [];
  try {
    const records = await storage.listRecords();
    return records
      .map((record) => record.hostedWorkspace)
      .filter((ws): ws is NonNullable<LocalRecord['hostedWorkspace']> => Boolean(ws && ws.origin === origin));
  } catch {
    return [];
  }
}, { permanent: true });

class ApiRejected extends Error {
  /** The API's own code and wording when it refused the content of a sync write. */
  refusal?: { code: string; message: string };

  constructor(message: string, refusal?: { code: string; message: string }) {
    super(message);
    this.name = 'ApiRejected';
    this.refusal = refusal;
  }
}

/** The local API no longer has this job, such as after its data folder was wiped. The browser copy re-creates it. */
class LostJob extends ApiRejected {
  constructor() {
    super('unknown_job');
    this.name = 'LostJob';
  }
}

/** Statuses the local API uses to refuse a sync write's content, before anything is saved. */
const contentRejections = new Set([400, 413, 428]);

/** 409 codes that mean the job moved under this write. Every other 409 refuses the content itself, such as details_required. */
const revisionConflictCodes = new Set(['stale_base_revision', 'conflict']);

/** A refusal of what was sent, not of when: nothing was saved, and resending the same snapshot would be refused again. */
export function isContentRefusal(status: number, body: Record<string, unknown>): boolean {
  if (contentRejections.has(status)) return true;
  if (status !== 409 || body.status === 'conflict') return false;
  const code = typeof body.code === 'string' ? body.code : typeof body.error === 'string' ? body.error : null;
  return code !== null && !revisionConflictCodes.has(code);
}

const browserStorage: JobStorage = {
  loadRecord: loadStoredRecord,
  saveRecord: saveStoredRecord,
  listRecords: listJobRecords,
  loadFile: loadStoredFile,
  saveFile: saveStoredFile,
  deleteFile: deleteStoredFile,
};

let storage: JobStorage = browserStorage;

export function useJobStorage(next?: JobStorage) {
  storage = next ?? browserStorage;
}

export function resetSyncForTests() {
  flushChains.clear();
  editChains.clear();
  pendingByteDeletes.clear();
  apiCopyChecks.clear();
  flushListeners.clear();
  storage = browserStorage;
}

export function jobBroadcastName(jobId: string) {
  return `projects-estimate-${jobId}`;
}

export function broadcastStored(record: LocalRecord) {
  if (!record.stored || record.browserSaveError) return;
  const Channel = globalThis.BroadcastChannel;
  if (typeof Channel !== 'function') return;
  const channel = new Channel(jobBroadcastName(record.snapshot.jobId));
  channel.postMessage({
    localRevision: record.localRevision,
    baseRevision: record.baseRevision,
    writerId: record.writerId ?? '',
  });
  channel.close();
}

function noteFlush(record: LocalRecord) {
  flushListeners.get(record.snapshot.jobId)?.(record);
}

function loadRecord(jobId: string) {
  return storage.loadRecord(jobId);
}

function withHostedWorkspace(record: LocalRecord): LocalRecord {
  if (record.hostedWorkspace) return record;
  const hostedWorkspace = getHostedWorkspaceIdentityForDraft();
  return hostedWorkspace ? { ...record, hostedWorkspace } : record;
}

async function remember(record: LocalRecord, purpose: SavePurpose, acknowledgedOpId?: string): Promise<LocalRecord> {
  const stamped = withHostedWorkspace(record);
  const outcome = await storage.saveRecord(stamped, purpose);
  if (outcome.status === 'stored') {
    if (purpose === 'sync') {
      broadcastStored(outcome.record);
      noteFlush(outcome.record);
    }
    return outcome.record;
  }
  if (purpose === 'resolution') {
    return {
      ...record,
      stored: false,
      browserSaveError: false,
      tabNotice: tabNoticeFor(outcome.stored),
    };
  }
  if (purpose === 'edit') {
    return {
      ...record,
      stored: false,
      browserSaveError: false,
      tabNotice: tabNoticeFor(outcome.stored),
    };
  }
  const merged = mergeSyncWrite(outcome.stored, record, acknowledgedOpId);
  const unchanged = canonicalJson(merged) === canonicalJson(outcome.stored)
    && merged.localRevision === outcome.stored.localRevision
    && merged.baseRevision === outcome.stored.baseRevision
    && merged.pending?.submitted === outcome.stored.pending?.submitted
    && merged.saveState === outcome.stored.saveState;
  if (unchanged) return outcome.stored;
  const retry = await storage.saveRecord(merged, 'sync');
  return retry.status === 'stored' ? retry.record : outcome.stored;
}

function rememberSync(record: LocalRecord, acknowledgedOpId?: string) {
  return remember(record, 'sync', acknowledgedOpId);
}

export function saveSyncRecord(record: LocalRecord) {
  return rememberSync(record);
}

export async function persistRecord(record: LocalRecord, purpose: 'edit' | 'resolution' = 'edit'): Promise<LocalRecord> {
  const jobId = record.snapshot.jobId;
  const previous = editChains.get(jobId) ?? Promise.resolve();
  const run = previous.then(() => remember(record, purpose), () => remember(record, purpose));
  const tail = run.then(() => undefined, () => undefined);
  editChains.set(jobId, tail);
  void tail.finally(() => {
    if (editChains.get(jobId) === tail) editChains.delete(jobId);
  });
  try {
    return await run;
  } catch {
    return { ...record, stored: false, browserSaveError: true };
  }
}

export function recordNeedsSync(record: LocalRecord): boolean {
  if (record.browserSaveError) return false;
  if (record.conflict || record.tabNotice || record.saveState === 'offline' || record.saveState === 'damaged') return false;
  if (record.baseRevision == null || record.pending) return true;
  return record.snapshot.documents.some((document) => documentNeedsBytes(record, document.id));
}

function documentNeedsBytes(record: LocalRecord, documentId: string) {
  const state = record.documentSync[documentId];
  if (state === 'missing') return false;
  if (state === 'browser') return true;
  return record.documentLocal?.[documentId] !== true;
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
  // As the agent client: a number JSON cannot carry would be sent as null, so the write is refused here, unsent.
  if (nonFiniteNumberPath(body, 'body')) throw new ApiRejected('non_finite_number');
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
}

async function readApi(response: Response): Promise<Record<string, unknown>> {
  const preBody = classifyHostedResponse(response);
  if (preBody) {
    const body = await readOptionalJsonBody(response);
    const classified = classifyHostedResponseWithBody(response, body) ?? preBody;
    if (classified.kind === 'auth_required') {
      reportHostedSessionExpired(classified);
      throw new HostedAuthRequiredError(classified.message, classified.source);
    }
    if (classified.kind === 'forbidden') {
      reportHostedSessionForbidden(classified);
      throw new HostedForbiddenError(classified.code, classified.message);
    }
    throw new ApiRejected('unexpected_redirect', { code: 'unexpected_redirect', message: classified.message });
  }
  const body = await response.json() as Record<string, unknown>;
  const postBody = classifyHostedResponseWithBody(response, body);
  if (postBody?.kind === 'auth_misconfigured') {
    reportHostedSessionForbidden(postBody);
    throw new HostedForbiddenError(postBody.code, postBody.message);
  }
  if (body.error === 'store_damaged') throw new Error('store_damaged');
  return body;
}

export async function fetchServerDocument(jobId: string, documentId: string): Promise<ArrayBuffer | null> {
  const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/documents/${encodeURIComponent(documentId)}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  const preBody = classifyHostedResponse(response);
  if (preBody) {
    const body = await readOptionalJsonBody(response);
    const classified = classifyHostedResponseWithBody(response, body) ?? preBody;
    if (classified.kind === 'auth_required') {
      reportHostedSessionExpired(classified);
      throw new HostedAuthRequiredError(classified.message, classified.source);
    }
    if (classified.kind === 'forbidden') {
      reportHostedSessionForbidden(classified);
      throw new HostedForbiddenError(classified.code, classified.message);
    }
    throw new ApiRejected('unexpected_redirect', { code: 'unexpected_redirect', message: classified.message });
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('document_failed');
  return response.arrayBuffer();
}

async function uploadDocuments(record: LocalRecord): Promise<LocalRecord> {
  let current = record;
  for (const document of [...current.snapshot.documents]) {
    const latest = await loadRecord(current.snapshot.jobId) ?? current;
    if (latest.tabNotice || latest.conflict) return latest;
    const stillThere = latest.snapshot.documents.find((item) => item.id === document.id);
    if (!stillThere || !documentNeedsBytes(latest, document.id)) {
      current = latest;
      continue;
    }
    let bytes = await storage.loadFile(latest.snapshot.jobId, document.id);
    if (!bytes && latest.documentSync[document.id] !== 'browser') {
      bytes = await fetchServerDocument(latest.snapshot.jobId, document.id);
      if (bytes) await storage.saveFile(latest.snapshot.jobId, document.id, bytes);
    }
    if (!bytes && latest.documentSync[document.id] === 'browser') {
      bytes = await fetchServerDocument(latest.snapshot.jobId, document.id);
      if (bytes) await storage.saveFile(latest.snapshot.jobId, document.id, bytes);
    }
    if (!bytes) {
      const after = await loadRecord(latest.snapshot.jobId) ?? latest;
      current = await rememberSync({
        ...after,
        documentSync: { ...after.documentSync, [document.id]: 'missing' },
      });
      continue;
    }
    if (latest.documentSync[document.id] !== 'browser') {
      const after = await loadRecord(latest.snapshot.jobId) ?? latest;
      current = await rememberSync({
        ...after,
        documentSync: { ...after.documentSync, [document.id]: 'server' },
        documentLocal: { ...after.documentLocal, [document.id]: true },
      });
      continue;
    }
    const response = await apiFetch(`/api/jobs/${encodeURIComponent(latest.snapshot.jobId)}/documents`, {
      document: stillThere,
      bytesBase64: bytesToBase64(bytes),
    });
    const body = await readApi(response);
    if (response.status === 404 && body.error === 'unknown_job') throw new LostJob();
    if (!response.ok) throw new ApiRejected('document_failed');
    const stored = body.document as JobDocument;
    const after = await loadRecord(latest.snapshot.jobId) ?? latest;
    current = await rememberSync({
      ...after,
      documentSync: { ...after.documentSync, [document.id]: 'server' },
      documentLocal: { ...after.documentLocal, [document.id]: true },
      snapshot: {
        ...after.snapshot,
        documents: after.snapshot.documents.map((item) => item.id === document.id ? { ...item, sha256: stored.sha256, byteLength: stored.byteLength } : item),
      },
    });
  }
  return current;
}

/**
 * The create carries no documents: the API stores a document's bytes only for a job that exists, and lists a document
 * only once its bytes are stored. The documents and proposal plan selections follow in the next sync write.
 */
function createSnapshot(snapshot: JobSnapshot): JobSnapshot {
  const copy = structuredClone(snapshot);
  if (copy.draft?.proposal) copy.draft.proposal.planDocumentIds = [];
  return { ...copy, documents: [] };
}

async function createOnServer(current: LocalRecord): Promise<LocalRecord> {
  let latest = await loadRecord(current.snapshot.jobId) ?? current;
  // Record every snapshot actually sent, so a lost response to any attempt is still recognized as this browser's own create.
  // A newer edit can land during that save; record the snapshot that will actually be sent.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const recorded = withCreateAttempt(latest, createSnapshot(latest.snapshot));
    if (recorded === latest) break;
    latest = await rememberSync(recorded);
  }
  const sentSnapshot = createSnapshot(latest.snapshot);
  const response = await apiFetch('/api/jobs', { jobId: latest.snapshot.jobId, snapshot: sentSnapshot });
  const body = await readApi(response);
  // job_exists answers with the saved job, like a repeated create; the copies are compared below either way.
  const existing = response.status === 409 && body.error === 'job_exists';
  if (!response.ok && !existing) throw new ApiRejected(typeof body.error === 'string' ? body.error : 'create_failed');
  const after = await loadRecord(current.snapshot.jobId) ?? latest;
  return rememberSync(adoptOwnCreate(after, sentSnapshot, {
    revision: Number(body.revision),
    snapshot: body.snapshot as JobSnapshot,
  }));
}

/**
 * The local API lost this job. Create it again from this browser's copy, and mark every document whose bytes are
 * still in this browser for upload again, including ones the API had stored before it lost them. The uploads and
 * the next sync write then restore the documents the create leaves out.
 */
async function recreateLostJob(current: LocalRecord): Promise<LocalRecord> {
  const jobId = current.snapshot.jobId;
  const latest = await loadRecord(jobId) ?? current;
  const documentSync = { ...latest.documentSync };
  const documentLocal = { ...latest.documentLocal };
  let marked = false;
  for (const document of latest.snapshot.documents) {
    if (documentSync[document.id] === 'browser') continue;
    if (!await storage.loadFile(jobId, document.id)) continue;
    documentSync[document.id] = 'browser';
    documentLocal[document.id] = true;
    marked = true;
  }
  const ready = marked ? await rememberSync({ ...latest, documentSync, documentLocal }) : latest;
  return createOnServer(ready);
}

async function uploadOrRecreate(current: LocalRecord): Promise<LocalRecord> {
  try {
    return await uploadDocuments(current);
  } catch (error) {
    if (!(error instanceof LostJob)) throw error;
    const recreated = await recreateLostJob(current);
    if (recreated.conflict || recreated.tabNotice) return recreated;
    // Upload to the re-created job before the sync write that lists the documents.
    return uploadDocuments(recreated);
  }
}

export async function removeSavedDocument(record: LocalRecord, documentId: string): Promise<LocalRecord> {
  const documentSync = { ...record.documentSync };
  const documentLocal = { ...record.documentLocal };
  delete documentSync[documentId];
  delete documentLocal[documentId];
  const next = withLocalSnapshot(record, {
    ...record.snapshot,
    documents: record.snapshot.documents.filter((item) => item.id !== documentId),
    draft: removeProposalPlan(record.snapshot.draft, documentId),
  });
  next.documentSync = documentSync;
  next.documentLocal = documentLocal;
  const saved = await persistRecord(next);
  if (!saved.stored || saved.browserSaveError || saved.snapshot.documents.some((item) => item.id === documentId)) return saved;
  const waiting = pendingByteDeletes.get(record.snapshot.jobId) ?? new Set<string>();
  waiting.add(documentId);
  pendingByteDeletes.set(record.snapshot.jobId, waiting);
  return saved;
}

export type DocumentRemoval = 'removed' | 'other_tab' | 'not_saved';

/** Why a removal did or did not take effect. Another tab's newer copy is a recovery choice, not a browser save failure. */
export function documentRemovalResult(saved: LocalRecord, documentId: string): DocumentRemoval {
  if (saved.tabNotice) return 'other_tab';
  if (!saved.stored || saved.browserSaveError || saved.snapshot.documents.some((item) => item.id === documentId)) return 'not_saved';
  return 'removed';
}

export type ApiCopyResult =
  | { status: 'adopted'; record: LocalRecord }
  | { status: 'refreshed'; record: LocalRecord }
  | { status: 'edited'; record: LocalRecord }
  | { status: 'busy'; record: LocalRecord }
  | { status: 'unavailable'; reason: 'unreachable' | 'rejected' | 'auth_required' | 'forbidden'; record: LocalRecord };

const apiCopyChecks = new Set<string>();

/**
 * After the API answers, the stored record may be newer than the one captured before the request: an edit landed
 * while the check was in flight. Keep that live record and compare it against the copy just read; nothing is written,
 * so the edit is not reported as another tab's copy. Returns null when the stored record has not moved.
 */
export function liveRecordAfterApiCheck(
  captured: LocalRecord,
  stored: LocalRecord | null,
  server: { revision: number; snapshot: JobSnapshot },
): LocalRecord | null {
  const compared = captured.expectedStoredRevision ?? captured.localRevision;
  if (!stored || stored.localRevision <= compared) return null;
  if (!stored.conflict) return stored;
  return {
    ...stored,
    conflict: { serverRevision: server.revision, serverSnapshot: structuredClone(server.snapshot) },
    saveState: 'conflict',
  };
}

async function readServerJob(jobId: string): Promise<{ revision: number; snapshot: JobSnapshot } | 'unreachable' | 'rejected' | 'missing' | 'auth_required' | 'forbidden'> {
  let response: Response;
  try {
    response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return 'unreachable';
  }
  const preBody = classifyHostedResponse(response);
  if (preBody) {
    const body = await readOptionalJsonBody(response);
    const classified = classifyHostedResponseWithBody(response, body) ?? preBody;
    if (classified.kind === 'auth_required') {
      reportHostedSessionExpired(classified);
      return 'auth_required';
    }
    if (classified.kind === 'forbidden') {
      reportHostedSessionForbidden(classified);
      return 'forbidden';
    }
    return 'rejected';
  }
  if (response.status === 404) return 'missing';
  if (!response.ok) {
    const body = await readOptionalJsonBody(response);
    const postBody = classifyHostedResponseWithBody(response, body);
    if (postBody?.kind === 'auth_misconfigured') {
      reportHostedSessionForbidden(postBody);
      return 'forbidden';
    }
    return 'rejected';
  }
  try {
    const body = await response.json() as Record<string, unknown>;
    if (typeof body.revision !== 'number' || !body.snapshot || typeof body.snapshot !== 'object') return 'rejected';
    const snapshot = body.snapshot as JobSnapshot;
    return snapshot.jobId === jobId ? { revision: body.revision, snapshot } : 'rejected';
  } catch {
    return 'rejected';
  }
}

/** The Customer to furnish rows saved on the API's latest revision, read without changing this browser's copy. */
export async function readSavedCustomerFurnished(jobId: string): Promise<SavedCustomerFurnished | 'unavailable'> {
  const server = await readServerJob(jobId);
  if (typeof server === 'string') return 'unavailable';
  return { revision: server.revision, rows: server.snapshot.draft?.proposal?.customerFurnished ?? [] };
}

/** Open an API-only job as a synced browser copy, without replacing another tab's record if it just opened the job. */
export async function loadApiJob(jobId: string, writerId: string): Promise<LocalRecord | null | 'unreachable' | 'rejected' | 'auth_required' | 'forbidden'> {
  const server = await readServerJob(jobId);
  if (server === 'missing') return null;
  if (typeof server === 'string') return server;
  const record: LocalRecord = {
    snapshot: server.snapshot,
    baseRevision: server.revision,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: Object.fromEntries(server.snapshot.documents.map(({ id }) => [id, 'server'] as const)),
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 0,
    stored: false,
    browserSaveError: false,
    writerId,
  };
  try {
    const outcome = await storage.saveRecord(withHostedWorkspace(record), 'refresh');
    return outcome.status === 'stored' ? outcome.record : outcome.stored;
  } catch {
    return { ...record, browserSaveError: true };
  }
}

/**
 * "Use the API copy": read the API's current copy first. Adopt it as synced only when it is still the revision the
 * user compared. A newer API revision replaces the compared copy so the user compares again; no answer changes nothing.
 * The caller stamps its writer id; the save is a resolution, so another tab's newer write still wins.
 */
export async function adoptLatestApiCopy(current: LocalRecord): Promise<ApiCopyResult> {
  const conflict = current.conflict;
  if (!conflict) return { status: 'unavailable', reason: 'rejected', record: current };
  const jobId = current.snapshot.jobId;
  // One check at a time: a repeat click while the API is being read changes nothing.
  if (apiCopyChecks.has(jobId)) return { status: 'busy', record: current };
  apiCopyChecks.add(jobId);
  try {
    return await checkApiCopy(current, conflict);
  } finally {
    apiCopyChecks.delete(jobId);
  }
}

async function checkApiCopy(current: LocalRecord, conflict: NonNullable<LocalRecord['conflict']>): Promise<ApiCopyResult> {
  const server = await readServerJob(current.snapshot.jobId);
  if (typeof server === 'string') return { status: 'unavailable', reason: server === 'missing' ? 'rejected' : server, record: current };
  const live = liveRecordAfterApiCheck(current, await loadRecord(current.snapshot.jobId).catch(() => null), server);
  if (live) return { status: 'edited', record: live };
  const compared = current.expectedStoredRevision ?? current.localRevision;
  if (server.revision !== conflict.serverRevision || !sameJobSnapshot(server.snapshot, conflict.serverSnapshot)) {
    const refreshed: LocalRecord = {
      ...current,
      conflict: { serverRevision: server.revision, serverSnapshot: structuredClone(server.snapshot) },
      saveState: 'conflict',
      syncError: undefined,
      stored: false,
      browserSaveError: false,
      localRevision: current.localRevision + 1,
      expectedStoredRevision: compared,
    };
    return { status: 'refreshed', record: await persistRecord(refreshed, 'resolution') };
  }
  const adopted: LocalRecord = { ...useOtherCopy(current), syncError: undefined, expectedStoredRevision: compared };
  return { status: 'adopted', record: await persistRecord(adopted, 'resolution') };
}

async function releaseConfirmedDocumentBytes(record: LocalRecord) {
  if (record.pending || record.conflict || record.tabNotice || record.saveState !== 'synced') return;
  const waiting = pendingByteDeletes.get(record.snapshot.jobId);
  if (!waiting) return;
  for (const documentId of [...waiting]) {
    if (record.snapshot.documents.some((item) => item.id === documentId)) continue;
    if (record.documentLocal[documentId] === true) continue;
    await storage.deleteFile(record.snapshot.jobId, documentId);
    waiting.delete(documentId);
  }
}

export function flushJob(jobId: string, onRecord?: (record: LocalRecord) => void): Promise<LocalRecord | null> {
  const previous = flushChains.get(jobId) ?? Promise.resolve();
  const flush = async () => {
    if (onRecord) flushListeners.set(jobId, onRecord);
    try {
      return await flushBody(jobId);
    } finally {
      if (onRecord) flushListeners.delete(jobId);
    }
  };
  const run = previous.then(flush, flush);
  flushChains.set(jobId, run.then(() => undefined, () => undefined));
  return run;
}

async function flushBody(jobId: string): Promise<LocalRecord | null> {
  let current = await loadRecord(jobId);
  if (!current || current.conflict || current.tabNotice) return current;
  if (!verifyHostedDraftWorkspace(current.hostedWorkspace)) return current;
  if (current.saveState === 'damaged') current = { ...current, saveState: 'local', syncError: undefined };
  try {
    if (current.baseRevision == null) {
      current = await createOnServer(current);
      if (current.conflict || current.tabNotice) return current;
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      current = await loadRecord(jobId) ?? current;
      if (!current.pending || current.baseRevision == null || current.conflict || current.tabNotice) break;
      // The API lists a document only once its bytes are stored, so upload before the write that lists it.
      current = await uploadOrRecreate(current);
      if (current.conflict || current.tabNotice) return current;
      current = await loadRecord(jobId) ?? current;
      if (!current.pending || current.baseRevision == null) continue;
      current = await submitPending(current);
      if (current.conflict || current.tabNotice || current.saveState === 'offline' || current.saveState === 'damaged') return current;
    }
    current = await loadRecord(jobId);
    if (!current || current.conflict || current.tabNotice) return current;
    current = await uploadOrRecreate(current);
    current = await loadRecord(jobId) ?? current;
    if (!current.pending && !current.conflict && !current.tabNotice && current.baseRevision != null && !recordNeedsSync(current)) {
      current = await rememberSync({ ...current, saveState: 'synced' });
    }
    await releaseConfirmedDocumentBytes(current);
    return current;
  } catch (error) {
    const latest = await loadRecord(jobId);
    if (!latest) return null;
    const damaged = error instanceof Error && error.message === 'store_damaged';
    const syncError: LocalRecord['syncError'] = damaged
      ? undefined
      : error instanceof HostedAuthRequiredError
        ? 'auth_required'
        : error instanceof HostedForbiddenError
          ? 'forbidden'
          : error instanceof ApiRejected
            ? 'rejected'
            : 'unreachable';
    const syncRefusal = error instanceof HostedForbiddenError
      ? { code: error.code, message: error.message }
      : error instanceof ApiRejected
        ? error.refusal
        : undefined;
    const next = {
      ...latest,
      saveState: damaged ? 'damaged' as const : 'offline' as const,
      syncError,
      syncRefusal,
    };
    try {
      return await rememberSync(next);
    } catch {
      return { ...next, stored: false, browserSaveError: true };
    }
  }
}

async function submitPending(current: LocalRecord): Promise<LocalRecord> {
  if (!current.pending || current.baseRevision == null) return current;
  const jobId = current.snapshot.jobId;
  const frozen = current.pending.submitted ? current : {
    ...current,
    pending: { ...current.pending, submitted: true },
  };
  current = await rememberSync(frozen);
  if (current.conflict || current.tabNotice || !current.pending || current.baseRevision == null) return current;
  const sentSnapshot = structuredClone(current.pending.snapshot);
  const sentOp = current.pending.opId;
  const response = await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}/draft`, {
    opId: sentOp,
    baseRevision: current.baseRevision,
    snapshot: sentSnapshot,
  });
  const result = await readApi(response);
  const latest = await loadRecord(jobId) ?? current;
  if (result.status === 'accepted' && typeof result.opId === 'string' && typeof result.revision === 'number') {
    return rememberSync(applyAck(latest, result as unknown as AcceptedAck, sentSnapshot), result.opId);
  }
  if (result.status === 'conflict' && typeof result.serverRevision === 'number' && result.prior) {
    return rememberConflict(latest, result as unknown as ConflictResult);
  }
  if (result.reason === 'op_id_content_mismatch') {
    const base = latest.pending?.opId === sentOp ? latest : { ...latest, pending: { opId: sentOp, snapshot: sentSnapshot, submitted: true } };
    return rememberSync(retireMismatchedOp(base));
  }
  if (result.reason === 'unknown_job') return recreateLostJob(latest);
  const reason = typeof result.reason === 'string' ? result.reason : typeof result.error === 'string' ? result.error : 'sync_failed';
  if (isContentRefusal(response.status, result)) {
    // The API refused this content and saved nothing. Do not resend the frozen copy forever: queue this browser's
    // current copy under a new op ID, so the next edit (or Retry) replaces what was refused.
    const live = await loadRecord(jobId) ?? latest;
    await rememberSync({
      ...withoutKeep(live),
      pending: live.pending ? { opId: `op-${crypto.randomUUID()}`, snapshot: structuredClone(live.snapshot), submitted: false } : null,
      saveState: 'offline',
      syncError: 'rejected',
    });
    const code = typeof result.code === 'string' ? result.code : reason;
    throw new ApiRejected(reason, { code, message: typeof result.reason === 'string' ? result.reason : reason });
  }
  throw new ApiRejected(reason);
}

/**
 * A refused Keep moves the copy back to an earlier base and pending write, which a sync write may not do. It is stored
 * as a resolution of exactly the record it was worked out from, and worked out again if that record moved meanwhile.
 */
async function rememberConflict(latest: LocalRecord, result: ConflictResult): Promise<LocalRecord> {
  let current = latest;
  for (let attempt = 0; attempt < 8 && refusesKeep(current, result); attempt += 1) {
    const outcome = await storage.saveRecord({
      ...applyConflict(current, result),
      localRevision: current.localRevision + 1,
      expectedStoredRevision: current.localRevision,
    }, 'resolution');
    if (outcome.status === 'stored') {
      broadcastStored(outcome.record);
      noteFlush(outcome.record);
      return outcome.record;
    }
    current = outcome.stored;
  }
  // Still unstored after those attempts: the write stays queued, and sending it again meets the same refusal.
  return refusesKeep(current, result) ? current : rememberSync(applyConflict(current, result));
}

export type ApiRefresh = { status: 'refreshed' | 'current' | 'skipped' | 'unavailable'; record: LocalRecord | null };

export type RefreshOptions = {
  /** The refreshing tab's writer ID. The refreshed record and its broadcast carry it, so other tabs load it. */
  writerId?: string;
  /** True while the screen holds typed input that is not in the draft yet. The refresh then changes nothing. */
  hold?: () => boolean;
};

/**
 * Load the API's newer revision into a synced copy, or restore text omitted by a legacy acknowledgment.
 * Only a copy with nothing waiting to
 * sync is replaced. A copy with unsaved edits keeps them; its next sync meets the newer revision as a conflict.
 * Typed input not yet in the draft also holds the refresh, so the text is never dropped behind the person's back.
 * Runs in the job's flush queue, so it never races a sync write.
 */
export function refreshFromApi(jobId: string, options: RefreshOptions = {}): Promise<ApiRefresh> {
  const previous = flushChains.get(jobId) ?? Promise.resolve();
  const run = previous.then(() => refreshBody(jobId, options), () => refreshBody(jobId, options));
  flushChains.set(jobId, run.then(() => undefined, () => undefined));
  return run;
}

function refreshable(record: LocalRecord) {
  return record.baseRevision != null
    && record.pending == null
    && record.conflict == null
    && record.tabNotice == null
    && !record.browserSaveError
    && record.saveState !== 'damaged';
}

async function refreshBody(jobId: string, options: RefreshOptions): Promise<ApiRefresh> {
  const held = () => options.hold?.() === true;
  const current = await loadRecord(jobId);
  if (!current || !refreshable(current) || held()) return { status: 'skipped', record: current };
  const server = await readServerJob(jobId);
  if (typeof server === 'string') return { status: 'unavailable', record: current };
  const baseRevision = current.baseRevision!;
  if (server.revision < baseRevision || (server.revision === baseRevision
    && !restoresOmittedSavedText(current, server.snapshot))) return { status: 'current', record: current };
  const latest = await loadRecord(jobId);
  // An edit landed, or input was typed, while the API was read: keep it; its sync meets the newer revision.
  if (!latest || latest.localRevision !== current.localRevision || !refreshable(latest) || held()) return { status: 'skipped', record: latest };
  const snapshot = structuredClone(server.snapshot);
  const refreshed: LocalRecord = {
    ...latest,
    snapshot,
    baseRevision: server.revision,
    pending: null,
    conflict: null,
    saveState: 'synced',
    syncError: undefined,
    localRevision: latest.localRevision + 1,
    // Compare-and-set against the record inspected above: an edit that commits before this save wins, and the
    // refresh is dropped. It is never merged, so an unsynced edit is never moved onto the newer base.
    expectedStoredRevision: latest.localRevision,
    documentSync: Object.fromEntries(snapshot.documents.map(({ id }) => [id, 'server'] as const)),
    documentLocal: documentFlagsForSnapshot(snapshot, latest.documentLocal),
    // The refreshing tab wrote this record. Keeping the previous writer would make that tab ignore the broadcast.
    writerId: options.writerId || latest.writerId,
  };
  const outcome = await storage.saveRecord(refreshed, 'refresh');
  if (outcome.status !== 'stored') return { status: 'skipped', record: outcome.stored };
  broadcastStored(outcome.record);
  noteFlush(outcome.record);
  return { status: 'refreshed', record: outcome.record };
}

export async function sha256Bytes(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}
