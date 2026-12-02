import { wholeUnits } from '../estimate/compatibility-fixture.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deriveDraft, freezeTemplate, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { reconcileSyncResult, recordAfterOnline, recordAfterOpenSave, recordForOpenJob } from './reconcile.ts';
import { recordNeedsSync } from './sync.ts';
import { saveStatusText, type JobSnapshot, type LocalRecord } from './revision.ts';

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
    pending: { opId: 'op-1', snapshot, submitted: true },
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

test('reconcileSyncResult shows a submit conflict when the local revision did not advance', () => {
  const current = record(priced('SYN-1', 14), { pending: { opId: 'op-1', snapshot: priced('SYN-1', 14), submitted: true } });
  const next = record(priced('SYN-1', 14), {
    conflict: { serverRevision: 6, serverSnapshot: priced('SYN-1', 11) },
    saveState: 'conflict',
  });
  const visible = reconcileSyncResult(current, next);
  assert.equal(visible.conflict?.serverRevision, 6);
  assert.equal(quantityOf(visible.conflict!.serverSnapshot), 11);
  assert.match(saveStatusText(visible), /was not changed/);
});

test('reconcileSyncResult shows a create conflict at the same local revision', () => {
  const current = record(priced('SYN-1', 14), { baseRevision: null, pending: { opId: 'op-1', snapshot: priced('SYN-1', 14), submitted: false }, localRevision: 2 });
  const next = record(priced('SYN-1', 14), {
    baseRevision: null,
    localRevision: 2,
    conflict: { serverRevision: 1, serverSnapshot: priced('SYN-1', 10) },
    saveState: 'conflict',
  });
  const visible = reconcileSyncResult(current, next);
  assert.equal(visible.conflict?.serverRevision, 1);
  assert.equal(visible.saveState, 'conflict');
});

test('reconcileSyncResult keeps an online flush conflict on screen', () => {
  const current = record(priced('SYN-1', 14), { saveState: 'local', localRevision: 4 });
  const next = record(priced('SYN-1', 14), {
    saveState: 'conflict',
    localRevision: 4,
    conflict: { serverRevision: 8, serverSnapshot: priced('SYN-1', 9) },
  });
  const visible = reconcileSyncResult(current, next);
  assert.equal(visible.conflict?.serverRevision, 8);
  assert.equal(quantityOf(visible.snapshot), 14);
});

test('reconcileSyncResult keeps a newer local edit and the conflict found during flush', () => {
  const current = record(priced('SYN-1', 15), { localRevision: 6, pending: { opId: 'op-new', snapshot: priced('SYN-1', 15), submitted: false } });
  const next = record(priced('SYN-1', 14), {
    localRevision: 5,
    conflict: { serverRevision: 7, serverSnapshot: priced('SYN-1', 11) },
    saveState: 'conflict',
    pending: { opId: 'op-1', snapshot: priced('SYN-1', 14), submitted: true },
  });
  const visible = reconcileSyncResult(current, next);
  assert.equal(quantityOf(visible.snapshot), 15);
  assert.equal(visible.conflict?.serverRevision, 7);
  assert.equal(visible.saveState, 'conflict');
  assert.match(saveStatusText(visible), /still on this browser/);
});

test('reconcileSyncResult does not clear a failed browser save or restart sync', () => {
  const failed = record(priced('SYN-1', 15), {
    localRevision: 6,
    stored: false,
    browserSaveError: true,
    pending: { opId: 'op-new', snapshot: priced('SYN-1', 15), submitted: false },
    saveState: 'local',
  });
  const older = record(priced('SYN-1', 10), { localRevision: 4, pending: null, saveState: 'synced', baseRevision: 4 });
  const visible = reconcileSyncResult(failed, older);
  assert.equal(visible.browserSaveError, true);
  assert.equal(quantityOf(visible.snapshot), 15);
  assert.equal(recordNeedsSync(visible), false);
  assert.match(saveStatusText(visible), /could not store the edit/);
  assert.doesNotMatch(saveStatusText(visible), /Saving in this browser/);
});

test('reconcileSyncResult keeps the unsaved tab notice when a flush returns the same revision', () => {
  const current = record(priced('SYN-1', 14), {
    localRevision: 6,
    writerId: 'tab-a',
    stored: false,
    pending: null,
    tabNotice: { localRevision: 6, snapshot: priced('SYN-1', 11) },
  });
  const next = record(priced('SYN-1', 11), {
    localRevision: 6,
    writerId: 'tab-b',
    pending: null,
    saveState: 'synced',
    tabNotice: null,
  });
  const visible = reconcileSyncResult(current, next);
  assert.equal(visible, current);
  assert.equal(quantityOf(visible.snapshot), 14);
  assert.equal(visible.tabNotice?.localRevision, 6);
  assert.equal(quantityOf(visible.tabNotice!.snapshot), 11);
});

test('reconcileSyncResult refreshes the compared tab copy when a newer other-tab flush arrives', () => {
  const current = record(priced('SYN-1', 14), {
    localRevision: 6,
    writerId: 'tab-a',
    stored: false,
    pending: null,
    tabNotice: { localRevision: 6, snapshot: priced('SYN-1', 11) },
  });
  const next = record(priced('SYN-1', 9), {
    localRevision: 8,
    writerId: 'tab-b',
    pending: null,
    saveState: 'synced',
    tabNotice: null,
  });
  const visible = reconcileSyncResult(current, next);
  assert.equal(quantityOf(visible.snapshot), 14);
  assert.equal(visible.snapshot, current.snapshot);
  assert.equal(visible.tabNotice?.localRevision, 8);
  assert.equal(quantityOf(visible.tabNotice!.snapshot), 9);
  assert.match(saveStatusText(visible), /Another tab has a newer copy/);
});

test('going online leaves a synced job and a damaged store alone and retries an offline edit', () => {
  const synced = record(priced('SYN-1', 10), { saveState: 'synced', pending: null, localRevision: 4 });
  assert.equal(recordAfterOnline(synced), synced);
  assert.equal(synced.saveState, 'synced');

  const damaged = record(priced('SYN-1', 10), {
    saveState: 'damaged',
    pending: { opId: 'op-damage', snapshot: priced('SYN-1', 10), submitted: true },
  });
  assert.equal(recordAfterOnline(damaged), damaged);
  assert.match(saveStatusText(damaged), /could not be read/);

  const offline = record(priced('SYN-1', 14), {
    saveState: 'offline',
    pending: { opId: 'op-offline', snapshot: priced('SYN-1', 14), submitted: true },
  });
  const retry = recordAfterOnline(offline);
  assert.equal(retry.saveState, 'local');
  assert.equal(quantityOf(retry.snapshot), 14);
  assert.equal(retry.pending?.opId, 'op-offline');
  assert.equal(retry.conflict, null);
  assert.equal(retry.tabNotice, null);
  assert.equal(retry.browserSaveError, false);

  const upload = record(priced('SYN-1', 10), {
    saveState: 'offline',
    pending: null,
    snapshot: {
      ...priced('SYN-1', 10),
      documents: [{ id: 'doc-plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'abc' }],
    },
    documentSync: { 'doc-plan': 'browser' },
  });
  assert.equal(recordAfterOnline(upload).saveState, 'local');
  assert.equal(recordAfterOnline(upload).documentSync['doc-plan'], 'browser');

  const noticed = record(priced('SYN-1', 14), {
    saveState: 'offline',
    tabNotice: { localRevision: 8, snapshot: priced('SYN-1', 11) },
    browserSaveError: true,
    stored: false,
  });
  assert.equal(recordAfterOnline(noticed), noticed);
});

test('opening a job keeps an in-memory tab notice and a failed browser save', () => {
  const stored = record(priced('SYN-1', 11), { localRevision: 6, pending: null, saveState: 'synced', writerId: 'tab-b' });
  const unsaved = record(priced('SYN-1', 14), {
    localRevision: 7,
    writerId: 'tab-a',
    stored: false,
    pending: null,
    tabNotice: { localRevision: 6, snapshot: priced('SYN-1', 11) },
  });
  const chosen = recordForOpenJob(unsaved, stored);
  assert.equal(chosen, unsaved);
  const kept = recordAfterOpenSave(unsaved, stored);
  assert.equal(quantityOf(kept.snapshot), 14);
  assert.equal(kept.tabNotice?.localRevision, 6);
  assert.equal(quantityOf(kept.tabNotice!.snapshot), 11);

  const failedMemory = record(priced('SYN-1', 15), {
    localRevision: 7,
    writerId: 'tab-a',
    stored: false,
    browserSaveError: true,
    pending: { opId: 'op-fail', snapshot: priced('SYN-1', 15), submitted: false },
  });
  assert.equal(recordForOpenJob(failedMemory, stored), failedMemory);
  const failedSave = record(priced('SYN-1', 11), { ...stored, stored: false, browserSaveError: true });
  const visible = recordAfterOpenSave(failedMemory, failedSave);
  assert.equal(visible.browserSaveError, true);
  assert.equal(visible.stored, false);
  assert.equal(quantityOf(visible.snapshot), 15);
  assert.match(saveStatusText(visible), /could not store the edit/);

  const clean = recordForOpenJob(null, stored);
  assert.equal(clean, stored);
  const opened = recordAfterOpenSave(stored, stored);
  assert.equal(opened.saveState, 'synced');
  assert.equal(opened.browserSaveError, false);
});
