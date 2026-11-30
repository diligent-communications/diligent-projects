import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deriveDraft, freezeTemplate, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { reconcileSyncResult } from './reconcile.ts';
import { recordNeedsSync } from './sync.ts';
import { saveStatusText, type JobSnapshot, type LocalRecord } from './revision.ts';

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
