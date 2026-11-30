import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deriveDraft, freezeTemplate, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { createMemoryStore } from './memory-store.ts';
import { keepBrowserCopy, useOtherTab, withLocalSnapshot, type JobSnapshot, type LocalRecord } from './revision.ts';
import { persistRecord, resetSyncForTests, useJobStorage } from './sync.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);

function quantityOf(snapshot: JobSnapshot) {
  return snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity;
}

function priced(jobId: string, quantity: number): JobSnapshot {
  return {
    jobId,
    customerName: 'Synthetic Customer',
    customerPhone: '555-0100',
    siteLabel: '100 Synthetic Street',
    templateId: template.id,
    draft: setQuantity(deriveDraft(template, jobId), 'materials', quantity),
    documents: [],
  };
}

function record(snapshot: JobSnapshot, patch: Partial<LocalRecord> = {}): LocalRecord {
  return {
    snapshot,
    baseRevision: 4,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 4,
    stored: true,
    browserSaveError: false,
    ...patch,
  };
}

test('a tab two revisions behind cannot overwrite the stored job, including the next keystroke', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-STALE-A';
  const stored = record(priced(jobId, 10), { localRevision: 5, writerId: 'tab-a', expectedStoredRevision: 5 });
  await memory.store.saveRecord(stored, 'sync');
  const behind = record(priced(jobId, 12), { localRevision: 3, expectedStoredRevision: 3, writerId: 'tab-b' });
  const first = await persistRecord(withLocalSnapshot(behind, priced(jobId, 12)));
  assert.equal(first.tabNotice?.localRevision, 5);
  assert.equal(quantityOf(first.snapshot), 12);
  assert.equal(quantityOf((await memory.store.loadRecord(jobId))!.snapshot), 10);
  const second = await persistRecord(withLocalSnapshot(first, priced(jobId, 13)));
  assert.ok(second.tabNotice);
  assert.equal(quantityOf(second.snapshot), 13);
  const kept = await memory.store.loadRecord(jobId);
  assert.equal(kept?.localRevision, 5);
  assert.equal(quantityOf(kept!.snapshot), 10);
  assert.equal(kept?.writerId, 'tab-a');
});

test('an equal-revision stale tab keeps its notice, and Use the other tab restores the stored copy', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-STALE-B';
  await memory.store.saveRecord(record(priced(jobId, 10), {
    localRevision: 4,
    writerId: 'tab-a',
    expectedStoredRevision: 4,
    pending: { opId: 'op-a', snapshot: priced(jobId, 10), submitted: false },
  }), 'sync');
  const other = record(priced(jobId, 12), { localRevision: 4, expectedStoredRevision: 4, writerId: 'tab-b' });
  const stale = await persistRecord(other);
  assert.ok(stale.tabNotice);
  assert.equal(quantityOf(stale.tabNotice!.snapshot), 10);
  assert.equal(quantityOf((await memory.store.loadRecord(jobId))!.snapshot), 10);
  const typed = await persistRecord(withLocalSnapshot(stale, priced(jobId, 13)));
  assert.ok(typed.tabNotice);
  assert.equal(quantityOf(typed.snapshot), 13);
  const stored = await memory.store.loadRecord(jobId);
  assert.equal(quantityOf(stored!.snapshot), 10);
  assert.equal(stored?.pending?.opId, 'op-a');
  const adopted = useOtherTab(typed, stored);
  assert.equal(adopted.tabNotice, null);
  assert.equal(quantityOf(adopted.snapshot), 10);
  assert.equal(adopted.pending?.opId, 'op-a');
  assert.notEqual(quantityOf(adopted.snapshot), quantityOf(typed.snapshot));
});

test('a second keystroke sent before the stale result returns does not overwrite the other tab', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-STALE-C';
  await memory.store.saveRecord(record(priced(jobId, 10), { localRevision: 4, writerId: 'tab-a', expectedStoredRevision: 4 }), 'sync');
  const basis = record(priced(jobId, 10), { localRevision: 3, expectedStoredRevision: 3, writerId: 'tab-b' });
  const firstEdit = withLocalSnapshot(basis, priced(jobId, 12));
  const secondEdit = withLocalSnapshot(firstEdit, priced(jobId, 13));
  assert.equal(secondEdit.tabNotice, null);
  const first = persistRecord(firstEdit);
  const second = persistRecord(secondEdit);
  const [left, right] = await Promise.all([first, second]);
  assert.ok(left.tabNotice);
  assert.ok(right.tabNotice);
  const stored = await memory.store.loadRecord(jobId);
  assert.equal(stored?.localRevision, 4);
  assert.equal(quantityOf(stored!.snapshot), 10);
  assert.equal(stored?.writerId, 'tab-a');
});

test('a stale base does not copy this tab onto a newer base, while the same tab can keep typing', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-STALE-BASE';
  await memory.store.saveRecord(record(priced(jobId, 10), {
    localRevision: 6,
    baseRevision: 5,
    writerId: 'tab-a',
    expectedStoredRevision: 6,
  }), 'sync');
  const staleBase = record(priced(jobId, 12), {
    localRevision: 7,
    baseRevision: 4,
    expectedStoredRevision: 6,
    writerId: 'tab-a',
  });
  const rejected = await persistRecord(staleBase);
  assert.ok(rejected.tabNotice);
  assert.equal(quantityOf(rejected.snapshot), 12);
  const stored = await memory.store.loadRecord(jobId);
  assert.equal(stored?.baseRevision, 5);
  assert.equal(quantityOf(stored!.snapshot), 10);

  const mine = record(priced('SYN-STALE-TYPE', 10), { localRevision: 4, baseRevision: 4, writerId: 'tab-a', expectedStoredRevision: 4 });
  await memory.store.saveRecord(mine, 'sync');
  const typed = withLocalSnapshot({ ...mine, writerId: 'tab-a' }, priced('SYN-STALE-TYPE', 11));
  const again = withLocalSnapshot(typed, priced('SYN-STALE-TYPE', 12));
  await persistRecord(typed);
  const saved = await persistRecord(again);
  assert.equal(saved.tabNotice, null);
  assert.equal(quantityOf(saved.snapshot), 12);
  assert.equal(quantityOf((await memory.store.loadRecord('SYN-STALE-TYPE'))!.snapshot), 12);
});

test('an explicit Keep this tab copy replaces the stored snapshot', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-STALE-KEEP';
  await memory.store.saveRecord(record(priced(jobId, 10), { localRevision: 4, writerId: 'tab-a' }), 'sync');
  const stale = await persistRecord(record(priced(jobId, 12), { localRevision: 4, expectedStoredRevision: 4, writerId: 'tab-b' }));
  assert.ok(stale.tabNotice);
  const kept = await persistRecord(keepBrowserCopy(stale), 'resolution');
  const stored = await memory.store.loadRecord(jobId);
  assert.equal(stored?.tabNotice, null);
  assert.equal(stored?.conflict, null);
  assert.equal(quantityOf(stored!.snapshot), 12);
  assert.equal(kept.pending?.submitted, false);
});
