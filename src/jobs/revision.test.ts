import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { deriveDraft, freezeTemplate, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { readFileSync } from 'node:fs';
import {
  adoptOrConflict,
  applyAck,
  canonicalJson,
  createServerJob,
  keepBrowserCopy,
  retireMismatchedOp,
  saveStatusText,
  snapshotDifferences,
  submitSnapshot,
  withLocalSnapshot,
  type JobSnapshot,
  type LocalRecord,
} from './revision.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);

function hash(snapshot: JobSnapshot) {
  return createHash('sha256').update(canonicalJson(snapshot)).digest('hex');
}

function snapshot(jobId: string, quantity: number): JobSnapshot {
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

test('one accepted edit replays the same revision and a stale write keeps the local draft', () => {
  const first = snapshot('SYN-JOB-1', 10);
  let server = createServerJob(first);
  const edited = snapshot('SYN-JOB-1', 12);
  const accepted = submitSnapshot(server, { opId: 'op-qty-12', baseRevision: 1, snapshot: edited }, hash(edited));
  assert.equal(accepted.result.status, 'accepted');
  if (accepted.result.status !== 'accepted') return;
  assert.equal(accepted.result.revision, 2);
  assert.equal(accepted.result.stable, true);
  server = accepted.job;
  assert.equal(server.history.length, 1);
  assert.equal(server.snapshot.draft?.lines[0]?.quantity, 12);

  const replay = submitSnapshot(server, { opId: 'op-qty-12', baseRevision: 1, snapshot: edited }, hash(edited));
  assert.deepEqual(replay.result, accepted.result);
  assert.equal(replay.job.revision, 2);
  assert.equal(replay.job.history.length, 1);

  const other = snapshot('SYN-JOB-1', 11);
  const serverAdvanced = submitSnapshot(server, { opId: 'op-qty-11', baseRevision: 2, snapshot: other }, hash(other));
  assert.equal(serverAdvanced.result.status, 'accepted');
  const stale = submitSnapshot(
    serverAdvanced.job,
    { opId: 'op-qty-14', baseRevision: 2, snapshot: snapshot('SYN-JOB-1', 14) },
    hash(snapshot('SYN-JOB-1', 14)),
  );
  assert.equal(stale.result.status, 'conflict');
  assert.equal(stale.job.revision, serverAdvanced.job.revision);
  assert.equal(canonicalJson(stale.job.snapshot), canonicalJson(serverAdvanced.job.snapshot));
  assert.equal(stale.job.snapshot.draft?.lines[0]?.quantity, 11);

  const local: LocalRecord = {
    snapshot: snapshot('SYN-JOB-1', 14),
    baseRevision: 2,
    pending: { opId: 'op-qty-14', snapshot: snapshot('SYN-JOB-1', 14), submitted: false },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 2,
    stored: true,
    browserSaveError: false,
  };
  assert.equal(stale.result.status, 'conflict');
  if (stale.result.status !== 'conflict') return;
  const kept = {
    ...local,
    conflict: { serverRevision: stale.result.serverRevision, serverSnapshot: stale.result.prior },
    saveState: 'conflict' as const,
  };
  assert.equal(kept.snapshot.draft?.lines[0]?.quantity, 14);
  assert.match(saveStatusText(kept), /still on this browser/);
  assert.match(saveStatusText({ ...local, baseRevision: null, pending: local.pending, saveState: 'offline', conflict: null }), /unreachable/);
  const changed = withLocalSnapshot({ ...local, pending: null, saveState: 'synced' }, snapshot('SYN-JOB-1', 15));
  assert.equal(changed.pending?.snapshot.draft?.lines[0]?.quantity, 15);
  assert.equal(template.categories[0]?.lines[0]?.quantity, 10);
});

test('a blank browser adopts the server job and independent work becomes a conflict', () => {
  const blank: LocalRecord = {
    snapshot: {
      jobId: 'SYN-JOB-1',
      customerName: '',
      customerPhone: '',
      siteLabel: '',
      templateId: template.id,
      draft: null,
      documents: [],
    },
    baseRevision: null,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 0,
    stored: true,
    browserSaveError: false,
  };
  const serverSnapshot = snapshot('SYN-JOB-1', 10);
  const adopted = adoptOrConflict(blank, { revision: 4, snapshot: serverSnapshot });
  assert.equal(adopted.saveState, 'synced');
  assert.equal(adopted.baseRevision, 4);
  assert.equal(adopted.pending, null);
  assert.equal(adopted.snapshot.customerName, 'Synthetic Customer');
  assert.equal(adopted.conflict, null);

  const independent: LocalRecord = {
    ...blank,
    snapshot: snapshot('SYN-JOB-1', 14),
    pending: { opId: 'op-local-14', snapshot: snapshot('SYN-JOB-1', 14), submitted: false },
    localRevision: 3,
  };
  const conflicted = adoptOrConflict(independent, { revision: 4, snapshot: serverSnapshot });
  assert.equal(conflicted.saveState, 'conflict');
  assert.equal(conflicted.baseRevision, null);
  assert.equal(conflicted.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity, 14);
  assert.equal(conflicted.conflict?.serverRevision, 4);
  assert.equal(conflicted.conflict?.serverSnapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity, 10);
  const kept = keepBrowserCopy(conflicted);
  assert.equal(kept.conflict, null);
  assert.equal(kept.baseRevision, 4);
  assert.equal(kept.pending?.submitted, false);
  assert.equal(kept.pending?.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity, 14);
  assert.match(snapshotDifferences(conflicted.snapshot, serverSnapshot).join('\n'), /quantity/);
});

test('a submitted operation keeps its content and a newer edit becomes the next operation', () => {
  const sentSnapshot = snapshot('SYN-JOB-1', 10);
  const record: LocalRecord = {
    snapshot: sentSnapshot,
    baseRevision: 4,
    pending: { opId: 'op-sent', snapshot: sentSnapshot, submitted: true },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 4,
    stored: true,
    browserSaveError: false,
  };
  const edited = withLocalSnapshot(record, snapshot('SYN-JOB-1', 12));
  assert.equal(edited.pending?.opId, 'op-sent');
  assert.equal(edited.pending?.submitted, true);
  assert.equal(edited.pending?.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity, 10);
  assert.equal(edited.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity, 12);
  assert.equal(edited.stored, false);
  assert.match(saveStatusText(edited), /Saving in this browser/);
  assert.match(saveStatusText({ ...edited, stored: true }), /Saved in this browser/);
  const acked = applyAck(edited, {
    status: 'accepted',
    opId: 'op-sent',
    baseRevision: 4,
    revision: 5,
    contentHash: 'abc',
    stable: true,
  });
  assert.equal(acked.baseRevision, 5);
  assert.notEqual(acked.pending?.opId, 'op-sent');
  assert.equal(acked.pending?.submitted, false);
  assert.equal(acked.pending?.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity, 12);
  const retired = retireMismatchedOp(record);
  assert.notEqual(retired.pending?.opId, 'op-sent');
  assert.equal(retired.pending?.submitted, false);
  assert.equal(retired.pending?.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity, 10);
  const accepted = submitSnapshot(
    createServerJob(sentSnapshot),
    { opId: 'op-sent', baseRevision: 1, snapshot: sentSnapshot },
    hash(sentSnapshot),
  );
  const mismatch = submitSnapshot(
    accepted.job,
    { opId: 'op-sent', baseRevision: 1, snapshot: snapshot('SYN-JOB-1', 12) },
    hash(snapshot('SYN-JOB-1', 12)),
  );
  assert.equal(mismatch.result.status, 'rejected');
  if (mismatch.result.status === 'rejected') assert.equal(mismatch.result.reason, 'op_id_content_mismatch');
});
