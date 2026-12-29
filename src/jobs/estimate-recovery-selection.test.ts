import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveDraft, setManualCost, setQuantity } from '../estimate/model.ts';
import { starterTemplate } from '../estimate/templates.ts';
import {
  keepBrowserCopy, keepTabCopy, tabNoticeFor, useOtherCopy, useOtherTab, type JobSnapshot, type LocalRecord,
} from './revision.ts';

const jobId = 'SYN-RECOVERY';
const doorId = 'exterior-doors';
const starter = deriveDraft(starterTemplate, jobId);

function snapshot(draft: JobSnapshot['draft'], notes: string): JobSnapshot {
  return {
    jobId, customerName: 'Synthetic Customer', customerPhone: '555-0100', siteLabel: '100 Synthetic Street',
    templateId: draft?.templateId ?? starterTemplate.id, draft, notes, documents: [],
  };
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function localRecord(snapshot: JobSnapshot, revision: number): LocalRecord {
  return {
    snapshot,
    baseRevision: revision,
    localRevision: revision,
    pending: { opId: `SYN-RECOVERY-${revision}`, snapshot, submitted: false },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    stored: false,
    browserSaveError: false,
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
  };
}

function select(surface: 'API' | 'other tab', current: JobSnapshot, compared: JobSnapshot) {
  const comparedRevision = 4;
  const stored = freeze({ ...localRecord(compared, comparedRevision), stored: true });
  const local = localRecord(current, 2);
  const live = freeze<LocalRecord>(surface === 'API'
    ? { ...local, saveState: 'conflict', conflict: { serverRevision: comparedRevision, serverSnapshot: compared } }
    : { ...local, tabNotice: tabNoticeFor(stored) });
  const before = structuredClone([live, stored]);

  const kept = surface === 'API' ? keepBrowserCopy(live) : keepTabCopy(live);
  const used = surface === 'API' ? useOtherCopy(live) : useOtherTab(live, stored);

  assert.deepEqual([live, stored], before);
  assert.deepEqual(kept.pending?.snapshot, kept.snapshot);
  assert.deepEqual(used.pending, surface === 'API' ? null : stored.pending);
  return { kept: kept.snapshot, used: used.snapshot };
}

function doorAmounts(snapshot: JobSnapshot) {
  const door = snapshot.draft?.lines.find(({ lineId }) => lineId === doorId);
  return [door?.quantityThousandths, door?.manualCostCents];
}

for (const surface of ['API', 'other tab'] as const) {
  test(`${surface}: Keep and Use retain zero or unset values from the chosen Estimate`, () => {
    const unset = snapshot(starter, 'SYN unset edit');
    const zero = snapshot(setManualCost(setQuantity(starter, doorId, 0), doorId, 0), 'SYN zero edit');
    const forward = select(surface, zero, unset);
    assert.deepEqual(forward.kept, zero);
    assert.deepEqual(doorAmounts(forward.kept), [0, 0]);
    assert.deepEqual(forward.used, unset);
    assert.deepEqual(doorAmounts(forward.used), [null, null]);

    const reverse = select(surface, unset, zero);
    assert.deepEqual(reverse.kept, unset);
    assert.deepEqual(reverse.used, zero);
  });
}
