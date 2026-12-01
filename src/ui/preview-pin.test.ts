/**
 * Loading the app on the Preview tab after an agent's write: the packet shown is the newer saved revision. The page
 * reads the API once on load; the visit pins only after that read has settled.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deriveDraft, freezeTemplate, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { createMemoryStore } from '../jobs/memory-store.ts';
import { pinSavedRevision } from '../jobs/packet.ts';
import { recordAfterApiRefresh } from '../jobs/reconcile.ts';
import type { JobSnapshot, LocalRecord } from '../jobs/revision.ts';
import { refreshFromApi, resetSyncForTests, useJobStorage } from '../jobs/sync.ts';
import { previewPinStep } from './preview-pin.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);
const jobId = 'SYN-PREVIEW-LOAD';

function priced(quantity: number): JobSnapshot {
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

const materials = (record: LocalRecord) => record.pinnedPreview?.packet.lines.find((line) => line.id === 'materials')?.quantity;

test('loading on Preview after an agent write waits for the load refresh, then pins the newer revision', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  // The browser is synced at revision 4 and its Preview already holds revision 4 (the usual state after a visit).
  const synced: LocalRecord = {
    snapshot: priced(10), baseRevision: 4, pending: null, conflict: null, tabNotice: null, saveState: 'synced',
    documentSync: {}, documentLocal: {}, pinnedPreview: null, localRevision: 4, stored: true, browserSaveError: false,
  };
  const stored = pinSavedRevision(synced, template);
  await memory.store.saveRecord(stored, 'sync');
  // An agent has since saved revision 5 with quantity 50.
  globalThis.fetch = async () => new Response(JSON.stringify({ revision: 5, snapshot: priced(50) }), { status: 200, headers: { 'content-type': 'application/json' } });

  // The page shows the stored copy and starts its load refresh. Preview must not settle on the stored pin yet.
  let shown = stored;
  assert.equal(previewPinStep(shown, false, false), 'wait', 'before the load refresh settles the visit neither pins nor accepts the stored pin');

  const refresh = await refreshFromApi(jobId);
  assert.equal(refresh.status, 'refreshed', 'nothing written by Preview displaced the load refresh');
  shown = recordAfterApiRefresh(shown, refresh);
  assert.equal(shown.baseRevision, 5);

  assert.equal(previewPinStep(shown, false, true), 'pin', 'once settled, the newer saved revision is pinned');
  const pinned = pinSavedRevision(shown, template);
  assert.equal(pinned.pinnedPreview?.revision, 5);
  assert.equal(materials(pinned), 50, 'the packet shows the agent quantity');
  assert.equal(previewPinStep(pinned, false, true), 'shown');
});

test('a load refresh that finds nothing newer leaves the stored pin as it is', () => {
  const synced: LocalRecord = {
    snapshot: priced(10), baseRevision: 4, pending: null, conflict: null, tabNotice: null, saveState: 'synced',
    documentSync: {}, documentLocal: {}, pinnedPreview: null, localRevision: 4, stored: true, browserSaveError: false,
  };
  assert.equal(previewPinStep(synced, false, true), 'pin', 'no pin yet: pin the saved revision');
  assert.equal(previewPinStep(pinSavedRevision(synced, template), false, true), 'shown');
  assert.equal(previewPinStep(synced, true, true), 'wait', 'typed input not yet in the draft holds the pin');
});
