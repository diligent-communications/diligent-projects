import { wholeUnits } from '../estimate/compatibility-fixture.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deriveDraft, freezeTemplate, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { createMemoryStore } from './memory-store.ts';
import { pinSavedRevision } from './packet.ts';
import { keepBrowserCopy, useOtherTab, withLocalSnapshot, type JobSnapshot, type LocalRecord } from './revision.ts';
import { persistRecord, resetSyncForTests, useJobStorage } from './sync.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);

function quantityOf(snapshot: JobSnapshot) {
  return wholeUnits(snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths);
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

test('Use the other tab adopts a stored copy whose conflict is already resolved', () => {
  const jobId = 'SYN-OTHER-RESOLVED';
  const storedSnapshot = priced(jobId, 10);
  const stored = record(storedSnapshot, {
    localRevision: 6,
    writerId: 'tab-b',
    conflict: null,
    saveState: 'synced',
    pending: null,
  });
  const live = record(priced(jobId, 12), {
    localRevision: 5,
    writerId: 'tab-a',
    saveState: 'conflict',
    conflict: { serverRevision: 3, serverSnapshot: priced(jobId, 9) },
    tabNotice: { localRevision: 6, snapshot: storedSnapshot },
  });
  const adopted = useOtherTab(live, stored);
  assert.equal(adopted.conflict, null);
  assert.equal(adopted.tabNotice, null);
  assert.equal(adopted.saveState, 'synced');
  assert.equal(quantityOf(adopted.snapshot), 10);
  assert.notEqual(quantityOf(adopted.snapshot), 9);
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

test('a same-tab flush base is adopted, and another tab or a newer stored revision is still rejected', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-STALE-BASE';
  const acknowledged = priced(jobId, 10);
  acknowledged.documents = [{ id: 'doc-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'abc' }];
  await memory.store.saveRecord(record(acknowledged, {
    localRevision: 6,
    baseRevision: 5,
    writerId: 'tab-a',
    expectedStoredRevision: 6,
    documentSync: { 'doc-plan': 'server' },
    documentLocal: { 'doc-plan': true },
  }), 'sync');
  const phone = structuredClone(acknowledged);
  phone.customerPhone = '555-0199';
  const sameTab = record(phone, {
    localRevision: 7,
    baseRevision: 4,
    expectedStoredRevision: 6,
    writerId: 'tab-a',
    pending: { opId: 'op-phone', snapshot: phone, submitted: false },
  });
  const adopted = await persistRecord(sameTab);
  assert.equal(adopted.tabNotice, null);
  assert.equal(adopted.baseRevision, 5);
  assert.equal(adopted.snapshot.customerPhone, '555-0199');
  assert.equal(adopted.documentSync['doc-plan'], 'server');
  assert.equal(adopted.pending?.opId, 'op-phone');
  const stored = await memory.store.loadRecord(jobId);
  assert.equal(stored?.baseRevision, 5);
  assert.equal(stored?.snapshot.customerPhone, '555-0199');
  assert.equal(stored?.tabNotice, null);

  const otherJob = 'SYN-STALE-OTHER';
  await memory.store.saveRecord(record(priced(otherJob, 10), {
    localRevision: 6,
    baseRevision: 5,
    writerId: 'tab-a',
    expectedStoredRevision: 6,
  }), 'sync');
  const otherTab = await persistRecord(record(priced(otherJob, 12), {
    localRevision: 7,
    baseRevision: 4,
    expectedStoredRevision: 6,
    writerId: 'tab-b',
  }));
  assert.ok(otherTab.tabNotice);
  assert.equal(quantityOf((await memory.store.loadRecord(otherJob))!.snapshot), 10);

  const newerJob = 'SYN-STALE-NEWER';
  await memory.store.saveRecord(record(priced(newerJob, 10), {
    localRevision: 8,
    baseRevision: 5,
    writerId: 'tab-a',
    expectedStoredRevision: 8,
  }), 'sync');
  const newerStored = await persistRecord(record(priced(newerJob, 12), {
    localRevision: 9,
    baseRevision: 4,
    expectedStoredRevision: 6,
    writerId: 'tab-a',
  }));
  assert.ok(newerStored.tabNotice);
  assert.equal((await memory.store.loadRecord(newerJob))?.localRevision, 8);
  assert.equal(quantityOf((await memory.store.loadRecord(newerJob))!.snapshot), 10);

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

test('a resolution save is rejected when storage moved after the comparison', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-RESOLVE-MOVED';
  const compared = record(priced(jobId, 10), { localRevision: 4, writerId: 'tab-a', expectedStoredRevision: 4 });
  await memory.store.saveRecord(compared, 'sync');
  const choice = keepBrowserCopy(record(priced(jobId, 12), {
    localRevision: 4,
    expectedStoredRevision: 4,
    writerId: 'tab-b',
    tabNotice: { localRevision: 4, snapshot: priced(jobId, 10) },
  }));
  await memory.store.saveRecord(record(priced(jobId, 14), { localRevision: 6, writerId: 'tab-a', expectedStoredRevision: 6 }), 'sync');
  const rejected = await persistRecord({ ...choice, expectedStoredRevision: 4 }, 'resolution');
  assert.equal(rejected.tabNotice?.localRevision, 6);
  assert.equal(quantityOf(rejected.tabNotice!.snapshot), 14);
  const stored = await memory.store.loadRecord(jobId);
  assert.equal(stored?.localRevision, 6);
  assert.equal(quantityOf(stored!.snapshot), 14);
  assert.equal(quantityOf(rejected.snapshot), 12);
});

test('pinning a preview advances the stored revision so the same counter cannot clear it', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-PIN-REV';
  const saved = record(priced(jobId, 10), {
    localRevision: 4,
    baseRevision: 4,
    saveState: 'synced',
    pending: null,
    writerId: 'tab-a',
    expectedStoredRevision: 4,
  });
  await memory.store.saveRecord(saved, 'sync');
  const pinned = pinSavedRevision(saved, template);
  assert.equal(pinned.localRevision, 5);
  const storedPin = await persistRecord({ ...pinned, writerId: 'tab-a', expectedStoredRevision: 4 });
  assert.equal(storedPin.pinnedPreview?.revision, 4);
  assert.equal(storedPin.localRevision, 5);
  const older = await persistRecord({
    ...saved,
    writerId: 'tab-b',
    expectedStoredRevision: 4,
    localRevision: 4,
    snapshot: { ...saved.snapshot, customerPhone: '555-0111' },
  });
  assert.ok(older.tabNotice);
  const kept = await memory.store.loadRecord(jobId);
  assert.equal(kept?.pinnedPreview?.revision, 4);
  assert.equal(kept?.snapshot.customerPhone, '555-0100');
});

test('a removed document does not get its local-bytes flag back', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-DOC-FLAG';
  const snapshot = priced(jobId, 10);
  snapshot.documents = [{ id: 'doc-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'abc' }];
  await memory.store.saveRecord(record(snapshot, {
    localRevision: 3,
    writerId: 'tab-a',
    expectedStoredRevision: 3,
    documentSync: { 'doc-plan': 'browser' },
    documentLocal: { 'doc-plan': true },
  }), 'sync');
  const removedSnapshot = { ...snapshot, documents: [] };
  const removed = await persistRecord(withLocalSnapshot(record(removedSnapshot, {
    localRevision: 3,
    baseRevision: 4,
    writerId: 'tab-a',
    expectedStoredRevision: 3,
    documentSync: {},
    documentLocal: {},
  }), removedSnapshot));
  assert.equal(removed.documentLocal['doc-plan'], undefined);
  const again = await persistRecord({
    ...removed,
    documentLocal: { 'doc-plan': true },
    writerId: 'tab-a',
  });
  assert.equal(again.documentLocal['doc-plan'], undefined);
  assert.equal((await memory.store.loadRecord(jobId))?.documentLocal['doc-plan'], undefined);
});
