import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { deriveDraft, freezeTemplate, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { readFileSync } from 'node:fs';
import {
  canonicalJson,
  createServerJob,
  saveStatusText,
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
    pending: { opId: 'op-qty-14', snapshot: snapshot('SYN-JOB-1', 14) },
    conflict: null,
    saveState: 'local',
    documentSync: {},
    pinnedPreview: null,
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
