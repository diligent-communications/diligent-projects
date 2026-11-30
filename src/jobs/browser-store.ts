import type { LocalRecord } from './revision.ts';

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
    request.onerror = () => reject(request.error);
  });
}

function completion<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function loadRecord(jobId: string): Promise<LocalRecord | null> {
  const database = await openDatabase();
  const result = await completion(database.transaction('jobs').objectStore('jobs').get(jobId)) as LocalRecord | undefined;
  if (!result) return null;
  return { ...result, pinnedPreview: result.pinnedPreview ?? null };
}

export async function saveRecord(record: LocalRecord): Promise<void> {
  const database = await openDatabase();
  await completion(database.transaction('jobs', 'readwrite').objectStore('jobs').put(record, record.snapshot.jobId));
}

export async function listJobIds(): Promise<string[]> {
  const database = await openDatabase();
  const keys = await completion(database.transaction('jobs').objectStore('jobs').getAllKeys());
  return keys.map((key) => String(key));
}

export async function saveFile(jobId: string, documentId: string, bytes: ArrayBuffer): Promise<void> {
  const database = await openDatabase();
  await completion(database.transaction('files', 'readwrite').objectStore('files').put(bytes, `${jobId}/${documentId}`));
}

export async function loadFile(jobId: string, documentId: string): Promise<ArrayBuffer | null> {
  const database = await openDatabase();
  const result = await completion<ArrayBuffer | undefined>(database.transaction('files').objectStore('files').get(`${jobId}/${documentId}`));
  return result ?? null;
}
