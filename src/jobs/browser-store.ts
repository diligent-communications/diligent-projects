import { canonicalJson, isBlankSnapshot, type LocalRecord } from './revision.ts';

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
    pinnedPreview: result.pinnedPreview ?? null,
    tabNotice: result.tabNotice ?? null,
    localRevision: result.localRevision ?? 0,
    stored: result.stored ?? true,
    browserSaveError: result.browserSaveError ?? false,
    pending: result.pending ? { ...result.pending, submitted: result.pending.submitted === true } : null,
  };
}

export async function loadRecord(jobId: string): Promise<LocalRecord | null> {
  const database = await openDatabase();
  const result = await requestResult(database.transaction('jobs').objectStore('jobs').get(jobId)) as LocalRecord | undefined;
  if (!result) return null;
  return normalizeRecord(result);
}

export type SaveOutcome = { status: 'stored'; record: LocalRecord } | { status: 'stale'; stored: LocalRecord };

export function saveRecord(record: LocalRecord): Promise<SaveOutcome> {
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
      const current = get.result as LocalRecord | undefined;
      if (current) {
        const stored = normalizeRecord(current);
        const newer = stored.localRevision > record.localRevision;
        const sameRevision = stored.localRevision === record.localRevision
          && canonicalJson(stored.snapshot) !== canonicalJson(record.snapshot)
          && !isBlankSnapshot(stored.snapshot);
        if (newer || sameRevision) {
          outcome = { status: 'stale', stored };
          return;
        }
      }
      const next = { ...record, stored: true, browserSaveError: false };
      store.put(next, record.snapshot.jobId);
      outcome = { status: 'stored', record: next };
    };
    get.onerror = () => finish(() => reject(get.error ?? new Error('browser_store_unreadable')));
    transaction.oncomplete = () => finish(() => {
      if (outcome) resolve(outcome);
      else reject(new Error('browser_store_unreadable'));
    });
    transaction.onerror = () => finish(() => reject(transaction.error ?? new Error('browser_store_unreadable')));
  }));
}

export async function listJobIds(): Promise<string[]> {
  const database = await openDatabase();
  const keys = await requestResult(database.transaction('jobs').objectStore('jobs').getAllKeys());
  return keys.map((key) => String(key));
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
