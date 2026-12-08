import { resolveRecordSave, type SaveOutcome, type SavePurpose } from './record-save.ts';
import type { LocalRecord } from './revision.ts';

export type JobStorage = {
  loadRecord(jobId: string): Promise<LocalRecord | null>;
  saveRecord(record: LocalRecord, purpose?: SavePurpose): Promise<SaveOutcome>;
  listRecords?(): Promise<LocalRecord[]>;
  loadFile(jobId: string, documentId: string): Promise<ArrayBuffer | null>;
  saveFile(jobId: string, documentId: string, bytes: ArrayBuffer): Promise<void>;
  deleteFile(jobId: string, documentId: string): Promise<void>;
};

export function createMemoryStore() {
  const records = new Map<string, LocalRecord>();
  const files = new Map<string, ArrayBuffer>();
  let failSaves = false;
  const store: JobStorage = {
    async loadRecord(jobId) {
      const record = records.get(jobId);
      return record ? structuredClone(record) : null;
    },
    async saveRecord(record, purpose = 'sync') {
      if (failSaves) throw new Error('browser_store_unreadable');
      const outcome = resolveRecordSave(records.get(record.snapshot.jobId) ?? null, record, purpose);
      if (outcome.status === 'stored') records.set(record.snapshot.jobId, outcome.record);
      return structuredClone(outcome);
    },
    async listRecords() {
      return [...records.values()].map((entry) => structuredClone(entry));
    },
    async loadFile(jobId, documentId) {
      return files.get(`${jobId}/${documentId}`) ?? null;
    },
    async saveFile(jobId, documentId, bytes) {
      files.set(`${jobId}/${documentId}`, bytes);
    },
    async deleteFile(jobId, documentId) {
      files.delete(`${jobId}/${documentId}`);
    },
  };
  return {
    store,
    records,
    files,
    setFailSaves(next: boolean) {
      failSaves = next;
    },
  };
}
