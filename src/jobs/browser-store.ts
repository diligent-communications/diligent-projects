import { resolveRecordSave, type SaveOutcome, type SavePurpose } from './record-save.ts';
import { readEstimateSnapshot, type LocalRecord } from './revision.ts';

const databaseName = 'projects-estimate-local';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains('jobs')) database.createObjectStore('jobs');
      if (!database.objectStoreNames.contains('files')) database.createObjectStore('files');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('browser_store_unreadable'));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('browser_store_unreadable'));
  });
}

function committed<T>(transaction: IDBTransaction, request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let value: T;
    let failed = false;
    request.onsuccess = () => {
      value = request.result;
    };
    request.onerror = () => {
      failed = true;
      reject(request.error ?? new Error('browser_store_unreadable'));
    };
    transaction.oncomplete = () => {
      if (!failed) resolve(value);
    };
    transaction.onerror = () => reject(transaction.error ?? new Error('browser_store_unreadable'));
    transaction.onabort = () => {
      if (!failed) reject(transaction.error ?? new Error('browser_store_unreadable'));
    };
  });
}

export function normalizeRecord(result: LocalRecord): LocalRecord {
  return {
    ...result,
    snapshot: readEstimateSnapshot(result.snapshot),
    pinnedPreview: result.pinnedPreview
      ? { ...result.pinnedPreview, snapshot: readEstimateSnapshot(result.pinnedPreview.snapshot) }
      : null,
    tabNotice: result.tabNotice ?? null,
    documentLocal: result.documentLocal ?? {},
    localRevision: result.localRevision ?? 0,
    stored: result.stored ?? true,
    browserSaveError: result.browserSaveError ?? false,
    writerId: result.writerId ?? '',
    expectedStoredRevision: result.expectedStoredRevision ?? result.localRevision ?? 0,
    createOrigin: result.createOrigin ?? null,
    pending: result.pending ? { ...result.pending, submitted: result.pending.submitted === true } : null,
  };
}

export async function loadRecord(jobId: string): Promise<LocalRecord | null> {
  const database = await openDatabase();
  const result = await requestResult(database.transaction('jobs').objectStore('jobs').get(jobId)) as LocalRecord | undefined;
  if (!result) return null;
  return normalizeRecord(result);
}

export type { SaveOutcome } from './record-save.ts';

export function saveRecord(record: LocalRecord, purpose: SavePurpose = 'sync'): Promise<SaveOutcome> {
  return openDatabase().then((database) => new Promise((resolve, reject) => {
    const transaction = database.transaction('jobs', 'readwrite');
    const store = transaction.objectStore('jobs');
    const get = store.get(record.snapshot.jobId);
    let outcome: SaveOutcome | null = null;
    let settled = false;
    const finish = (handler: () => void) => {
      if (settled) return;
      settled = true;
      handler();
    };
    get.onsuccess = () => {
      try {
        const current = get.result as LocalRecord | undefined;
        outcome = resolveRecordSave(current ? normalizeRecord(current) : null, record, purpose);
        if (outcome.status === 'stored') store.put(outcome.record, record.snapshot.jobId);
      } catch (err) {
        finish(() => reject(err));
      }
    };
    get.onerror = () => finish(() => reject(get.error ?? new Error('browser_store_unreadable')));
    transaction.oncomplete = () => finish(() => {
      if (outcome) resolve(outcome);
      else reject(new Error('browser_store_unreadable'));
    });
    transaction.onerror = () => finish(() => reject(transaction.error ?? new Error('browser_store_unreadable')));
    transaction.onabort = () => finish(() => reject(transaction.error ?? new Error('Browser save aborted')));
  }));
}

export async function listJobRecords(): Promise<LocalRecord[]> {
  const database = await openDatabase();
  try {
    const records = await requestResult<LocalRecord[]>(database.transaction('jobs').objectStore('jobs').getAll());
    return records.map(normalizeRecord);
  } finally {
    database.close();
  }
}

export async function saveFile(jobId: string, documentId: string, bytes: ArrayBuffer): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction('files', 'readwrite');
  await committed(transaction, transaction.objectStore('files').put(bytes, `${jobId}/${documentId}`));
}

export async function loadFile(jobId: string, documentId: string): Promise<ArrayBuffer | null> {
  const database = await openDatabase();
  const result = await requestResult<ArrayBuffer | undefined>(database.transaction('files').objectStore('files').get(`${jobId}/${documentId}`));
  return result ?? null;
}

export async function deleteFile(jobId: string, documentId: string): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction('files', 'readwrite');
  await committed(transaction, transaction.objectStore('files').delete(`${jobId}/${documentId}`));
}
