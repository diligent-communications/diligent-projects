import assert from 'node:assert/strict';
import test from 'node:test';
import { readJobs, visibleJobs, type JobListEntry } from './list.ts';
import type { LocalRecord } from './revision.ts';

function deviceJob(jobId: string, customerName: string): LocalRecord {
  return {
    snapshot: { jobId, customerName, customerPhone: '', siteLabel: '2 Synthetic Lane', templateId: 'sample', draft: null, documents: [] },
    baseRevision: null,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'offline',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 0,
    stored: true,
    browserSaveError: false,
  };
}

test('Jobs shows its device drafts when the list operation is unreachable and merges them with the saved jobs', async () => {
  const local = deviceJob('SYN-DEVICE', 'Sample Device Customer');
  const saved: JobListEntry = { jobId: 'SYN-SAVED', customerName: 'Sample API Customer', siteLabel: '1 Synthetic Lane', stage: 'accepted' };
  const unavailable = await readJobs(async () => { throw new Error('unreachable'); });
  assert.equal(unavailable, null);
  const device = { jobId: local.snapshot.jobId, customerName: 'Sample Device Customer', siteLabel: '2 Synthetic Lane', stage: 'prospect' };
  assert.deepEqual(visibleJobs(unavailable ?? [], [local]), [device]);
  assert.deepEqual(visibleJobs([saved], [deviceJob(saved.jobId, 'Sample Older Copy'), local]), [saved, device]);
});
