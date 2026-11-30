import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import { maxDocumentBytes } from '../src/jobs/limits.ts';
import { confinedPath, createJobStore, isStorageId } from './job-store.ts';

function snapshot(customerName: string): JobSnapshot {
  return {
    jobId: 'SYN-JOB-1',
    customerName,
    customerPhone: '',
    siteLabel: '100 Synthetic Street',
    templateId: 'rough-bid-starter',
    draft: null,
    documents: [],
  };
}

test('the local store replays one write and keeps bytes beside the job', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-job-store-'));
  try {
    const store = createJobStore(directory);
    const created = store.createJob('SYN-JOB-1', snapshot('Synthetic Customer'));
    assert.equal(created.created, true);
    assert.equal(created.revision, 1);
    const again = store.createJob('SYN-JOB-1', snapshot('Changed'));
    assert.equal(again.created, false);
    assert.equal(again.snapshot.customerName, 'Synthetic Customer');
    const edited = snapshot('Synthetic Customer');
    const accepted = store.submit('SYN-JOB-1', { opId: 'op-1', baseRevision: 1, snapshot: edited });
    assert.equal(accepted.status, 'accepted');
    const replay = store.submit('SYN-JOB-1', { opId: 'op-1', baseRevision: 1, snapshot: edited });
    assert.deepEqual(replay, accepted);
    assert.equal(store.readJob('SYN-JOB-1')?.revision, 2);
    const stored = store.putDocument('SYN-JOB-1', {
      id: 'plan-1',
      name: 'synthetic-plan.txt',
      mediaType: 'text/plain',
      byteLength: 0,
      sha256: '',
    }, Buffer.from('synthetic plan\n'));
    const opened = store.readDocument('SYN-JOB-1', 'plan-1');
    assert.equal(opened?.bytes.toString('utf8'), 'synthetic plan\n');
    assert.equal(opened?.document.sha256, stored.sha256);
    assert.equal(store.readJob('SYN-JOB-1')?.history.length, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a damaged jobs file is left in place and an unsafe id is rejected before a write', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-job-store-'));
  try {
    writeFileSync(join(directory, 'jobs.json'), '{');
    const store = createJobStore(directory);
    assert.throws(() => store.createJob('SYN-JOB-1', snapshot('Synthetic Customer')), /store_damaged/);
    assert.equal(readFileSync(join(directory, 'jobs.json'), 'utf8'), '{');
    assert.equal(isStorageId('../outside'), false);
    assert.equal(isStorageId('a/b'), false);
    assert.throws(() => confinedPath(directory, ['..', 'outside']), /invalid_id/);
    assert.throws(() => store.putDocument('SYN-JOB-1', {
      id: 'a/b',
      name: 'synthetic-plan.txt',
      mediaType: 'text/plain',
      byteLength: 1,
      sha256: 'abc',
    }, Buffer.from('x')), /invalid_id/);
    assert.equal(existsSync(join(directory, 'documents')), false);
    assert.throws(() => store.putDocument('SYN-JOB-1', {
      id: 'plan-1',
      name: 'synthetic-plan.txt',
      mediaType: 'text/plain',
      byteLength: 1,
      sha256: 'abc',
    }, Buffer.alloc(maxDocumentBytes + 1)), /document_too_large/);
    assert.equal(existsSync(join(directory, 'documents')), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
