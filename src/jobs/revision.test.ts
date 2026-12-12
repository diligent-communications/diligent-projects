import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { deriveDraft, freezeTemplate, putLine, readEstimateDraft, renameEstimateCategory, renameEstimateItem, renameEstimateLine, setManualCost, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { readFileSync } from 'node:fs';
import {
  adoptOrConflict,
  adoptTabRecord,
  applyAck,
  canonicalJson,
  createServerJob,
  keepBrowserCopy,
  keepTabCopy,
  recoveryPanel,
  retireMismatchedOp,
  saveStatusText,
  screenStatusText,
  shouldLoadBroadcast,
  showLocalApiRetry,
  snapshotDifferences,
  submitSnapshot,
  withLocalSnapshot,
  type JobSnapshot,
  type LocalRecord,
  unsavedEditElsewhereText,
  unsavedEditText,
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

test('estimate conflict text names an item change, a category rename and a line rename', () => {
  const before = snapshot('SYN-RECOVERY', 10);
  const draft = readEstimateDraft(before.draft!);
  const item = draft.items.find(({ itemId }) => itemId === 'framing')!;
  const category = draft.categories.find(({ categoryId }) => categoryId === item.categoryId)!;
  const line = draft.lines.find(({ itemId }) => itemId === item.itemId)!;
  assert.deepEqual(snapshotDifferences(before, { ...before, draft: renameEstimateItem(draft, item.itemId, 'Revised item') }),
    [`Item: this tab has "${item.code} — ${item.name}", the other copy has "${item.code} — Revised item".`]);
  assert.deepEqual(snapshotDifferences(before, { ...before, draft: renameEstimateCategory(draft, category.categoryId, 'Revised category') }),
    [`Category: this tab has "${category.code} — ${category.name}", the other copy has "${category.code} — Revised category".`]);
  assert.deepEqual(snapshotDifferences(before, { ...before, draft: renameEstimateLine(draft, line.lineId, 'Revised line') }),
    [`Line: this tab has "${item.code} — ${line.name}", the other copy has "${item.code} — Revised line".`]);
});

test('estimate conflict text names an exact line markup with every decimal place it has', () => {
  const before = snapshot('SYN-RECOVERY', 10);
  const draft = readEstimateDraft(before.draft!);
  const line = draft.lines.find(({ itemId }) => itemId === 'framing')!;
  const name = `${draft.items.find(({ itemId }) => itemId === 'framing')!.code} — ${line.name}`;
  const exact = { ...before, draft: putLine(draft, { lineId: line.lineId, markupMicroPercent: 12_345_678 }) };
  const whole = `${(line.markupBps ?? draft.defaultMarkupBps) / 100}%`;
  assert.deepEqual(snapshotDifferences(before, exact), [`${name} markup: this tab has "${line.markupBps === null ? 'follows the default' : whole}", the other copy has "12.345678%".`]);
  assert.deepEqual(snapshotDifferences(exact, { ...before, draft: putLine(draft, { lineId: line.lineId, markupMicroPercent: 12_345_679 }) }),
    [`${name} markup: this tab has "12.345678%", the other copy has "12.345679%".`]);
  assert.deepEqual(snapshotDifferences(before, { ...before, draft: putLine(draft, { lineId: line.lineId, markupBps: 1234 }) }),
    [`${name} markup: this tab has "${line.markupBps === null ? 'follows the default' : whole}", the other copy has "12.34%".`]);
});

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
  assert.equal(server.snapshot.draft?.lines[0]?.quantityThousandths, 12000);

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
  assert.equal(stale.job.snapshot.draft?.lines[0]?.quantityThousandths, 11000);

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
  assert.equal(kept.snapshot.draft?.lines[0]?.quantityThousandths, 14000);
  assert.match(saveStatusText(kept), /still on this browser/);
  assert.match(saveStatusText({ ...local, baseRevision: null, pending: local.pending, saveState: 'offline', conflict: null }), /unreachable/);
  const changed = withLocalSnapshot({ ...local, pending: null, saveState: 'synced' }, snapshot('SYN-JOB-1', 15));
  assert.equal(changed.pending?.snapshot.draft?.lines[0]?.quantityThousandths, 15000);
  assert.equal(template.categories[0]?.items[0]?.lines[0]?.quantityThousandths, 10000);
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
  assert.equal(conflicted.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 14000);
  assert.equal(conflicted.conflict?.serverRevision, 4);
  assert.equal(conflicted.conflict?.serverSnapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 10000);
  const kept = keepBrowserCopy(conflicted);
  assert.equal(kept.conflict, null);
  assert.equal(kept.baseRevision, 4);
  assert.equal(kept.pending?.submitted, false);
  assert.equal(kept.pending?.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 14000);
  assert.match(snapshotDifferences(conflicted.snapshot, serverSnapshot).join('\n'), /quantity/);
});

test("keeping this browser's copy without an estimate keeps the estimate the API copy already started", () => {
  const local: LocalRecord = {
    snapshot: { ...snapshot('SYN-JOB-1', 1), customerName: 'Browser Customer', draft: null },
    baseRevision: 2,
    pending: { opId: 'op-browser', snapshot: { ...snapshot('SYN-JOB-1', 1), customerName: 'Browser Customer', draft: null }, submitted: true },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 5,
    stored: true,
    browserSaveError: false,
  };
  const serverSnapshot = snapshot('SYN-JOB-1', 12);
  const conflicted = adoptOrConflict(local, { revision: 3, snapshot: serverSnapshot });
  assert.equal(conflicted.saveState, 'conflict');
  const kept = keepBrowserCopy(conflicted);
  assert.equal(kept.conflict, null);
  assert.equal(kept.baseRevision, 3);
  assert.equal(kept.saveState, 'local');
  assert.equal(kept.pending?.submitted, false);
  assert.notEqual(kept.pending?.opId, 'op-browser');
  // This browser's details are kept, and the server's estimate is carried with them so the API accepts the write.
  assert.equal(kept.snapshot.customerName, 'Browser Customer');
  assert.equal(kept.pending?.snapshot.customerName, 'Browser Customer');
  assert.deepEqual(kept.snapshot.draft, serverSnapshot.draft);
  assert.deepEqual(kept.pending?.snapshot.draft, serverSnapshot.draft);
  assert.notEqual(kept.snapshot.draft, conflicted.conflict?.serverSnapshot.draft, 'a copy, not the object held by the conflict');

  // A browser copy that has its own estimate keeps it.
  const ownDraft = keepBrowserCopy(adoptOrConflict({ ...local, snapshot: snapshot('SYN-JOB-1', 7) }, { revision: 3, snapshot: serverSnapshot }));
  assert.equal(ownDraft.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 7000);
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
    syncError: 'rejected',
    syncRefusal: { code: 'invalid_snapshot', message: 'The local API refused the earlier save.' },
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
  assert.equal(edited.pending?.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 10000);
  assert.equal(edited.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 12000);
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
  assert.deepEqual([acked.saveState, acked.syncError, acked.syncRefusal], ['local', undefined, undefined]);
  assert.notEqual(acked.pending?.opId, 'op-sent');
  assert.equal(acked.pending?.submitted, false);
  assert.equal(acked.pending?.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 12000);
  const retired = retireMismatchedOp(record);
  assert.notEqual(retired.pending?.opId, 'op-sent');
  assert.equal(retired.pending?.submitted, false);
  assert.equal(retired.pending?.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 10000);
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

function localRecord(snapshot: JobSnapshot, patch: Partial<LocalRecord> = {}): LocalRecord {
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

test('an unsaved estimate edit tells the user to apply it on Estimate and to return to Estimate elsewhere', () => {
  const saved = localRecord(snapshot('SYN-ROUTE', 10));
  const onEstimate = screenStatusText(saved, true, true);
  assert.equal(onEstimate, unsavedEditText);
  assert.match(onEstimate, /on Estimate/);
  assert.match(onEstimate, /Press Enter/);
  const elsewhere = screenStatusText(saved, true, false);
  assert.equal(elsewhere, unsavedEditElsewhereText);
  assert.match(elsewhere, /Return to Estimate to apply or clear it/);
  assert.doesNotMatch(elsewhere, /on this screen|Press Enter/);
  const offline = localRecord(snapshot('SYN-ROUTE', 10), { saveState: 'offline', syncError: 'unreachable', pending: null, baseRevision: null });
  assert.doesNotMatch(screenStatusText(offline, true, false), /on this screen|Press Enter/);
  assert.equal(screenStatusText(saved, false, false), saveStatusText(saved));
});

test('recovery shows one matching step when a tab notice and an API conflict overlap', () => {
  const mine = snapshot('SYN-RECOVERY', 12);
  const otherTab = snapshot('SYN-RECOVERY', 10);
  const server = snapshot('SYN-RECOVERY', 8);
  const both = localRecord(mine, {
    tabNotice: { localRevision: 6, snapshot: otherTab },
    conflict: { serverRevision: 9, serverSnapshot: server },
    saveState: 'conflict',
    stored: false,
  });
  const tabOnly = recoveryPanel(both);
  assert.equal(tabOnly?.mode, 'tab');
  assert.equal(tabOnly?.other, both.tabNotice?.snapshot);
  assert.equal(tabOnly?.keepLabel, "Keep this tab's copy");
  assert.equal(tabOnly?.otherLabel, 'Use the other tab');
  assert.notEqual(tabOnly?.other, server);
  assert.match(tabOnly?.heading ?? '', /Reloading or closing this tab loses the unsaved edit/);

  const cleared = { ...both, tabNotice: null };
  const apiOnly = recoveryPanel(cleared);
  assert.equal(apiOnly?.mode, 'api');
  assert.equal(apiOnly?.other, server);
  assert.equal(apiOnly?.keepLabel, "Keep this browser's copy");
  assert.equal(apiOnly?.otherLabel, 'Use the API copy');
  assert.equal(recoveryPanel(localRecord(mine)), null);
  assert.equal(showLocalApiRetry(cleared), false);
  assert.equal(showLocalApiRetry(localRecord(mine, { saveState: 'offline', conflict: null })), true);
  assert.equal(showLocalApiRetry(localRecord(mine, { saveState: 'damaged', conflict: null })), true);
  assert.equal(showLocalApiRetry(localRecord(mine, { saveState: 'damaged', conflict: { serverRevision: 3, serverSnapshot: mine } })), false);
  const rejected = localRecord(mine, { saveState: 'offline', syncError: 'rejected', conflict: null });
  assert.match(saveStatusText(rejected), /rejected the save/);
  assert.equal(saveStatusText(rejected).includes('unreachable'), false);
  assert.match(saveStatusText(localRecord(mine, { saveState: 'offline', syncError: 'unreachable', conflict: null })), /unreachable/);
  assert.match(saveStatusText(both), /loses the unsaved edit on this tab/);
  assert.match(saveStatusText(localRecord(mine, { browserSaveError: true, stored: false })), /loses the unsaved edit on this tab/);
});

test("keeping this tab's copy without an estimate keeps the estimate the other tab already saved", () => {
  const otherTab = { ...snapshot('SYN-TAB-KEEP', 12), draft: setManualCost(setQuantity(deriveDraft(template, 'SYN-TAB-KEEP'), 'materials', 12), 'exterior-doors', 4321) };
  const mine = { ...snapshot('SYN-TAB-KEEP', 1), customerName: 'This Tab Customer', draft: null };
  const record = localRecord(mine, {
    baseRevision: 1,
    pending: { opId: 'op-tab', snapshot: mine, submitted: false },
    tabNotice: { localRevision: 6, baseRevision: 2, snapshot: otherTab },
    stored: false,
  });
  const kept = keepTabCopy(record);
  assert.equal(kept.tabNotice, null);
  assert.equal(kept.baseRevision, 2);
  assert.equal(kept.saveState, 'local');
  // This tab's details are kept, and the other tab's estimate is carried with them, so the sync never removes it.
  assert.equal(kept.snapshot.customerName, 'This Tab Customer');
  assert.equal(kept.pending?.snapshot.customerName, 'This Tab Customer');
  assert.deepEqual(kept.snapshot.draft, otherTab.draft);
  assert.deepEqual(kept.pending?.snapshot.draft, otherTab.draft);
  assert.equal(kept.pending?.snapshot, kept.snapshot);
  assert.notEqual(kept.snapshot.draft, otherTab.draft, 'a copy, not the object held by the tab notice');

  // A tab copy that has its own estimate keeps it.
  const own = keepTabCopy({ ...record, snapshot: snapshot('SYN-TAB-KEEP', 7) });
  assert.equal(own.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 7000);
  assert.equal(own.pending?.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 7000);
});

test('a broadcast still reaches a stale tab whose local counter moved ahead', () => {
  const typed = localRecord(snapshot('SYN-BROADCAST', 15), {
    localRevision: 10,
    expectedStoredRevision: 4,
    stored: false,
    writerId: 'tab-b',
    tabNotice: { localRevision: 5, snapshot: snapshot('SYN-BROADCAST', 11) },
  });
  assert.equal(shouldLoadBroadcast(typed, 6), true);
  assert.equal(6 <= typed.localRevision, true);
  assert.equal(shouldLoadBroadcast(typed, 5), false);
  const stored = localRecord(snapshot('SYN-BROADCAST', 13), { localRevision: 6, writerId: 'tab-a', stored: true });
  const next = adoptTabRecord(typed, stored);
  assert.equal(next.tabNotice?.localRevision, 6);
  assert.equal(next.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 15000);
  assert.equal(next.tabNotice?.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 13000);
});

test('an idle tab takes a broadcast that only advanced the synced base revision', () => {
  const edited = snapshot('SYN-BASE-BROADCAST', 21);
  const idle = localRecord(edited, {
    localRevision: 5,
    baseRevision: 4,
    stored: true,
    saveState: 'local',
    writerId: 'tab-a',
    pending: { opId: 'op-a', snapshot: edited, submitted: true },
  });
  assert.equal(shouldLoadBroadcast(idle, 5), false);
  assert.equal(shouldLoadBroadcast(idle, 5, 4), false);
  assert.equal(shouldLoadBroadcast(idle, 5, 5), true);
  const acked = localRecord(edited, { localRevision: 5, baseRevision: 5, stored: true, saveState: 'synced', pending: null, writerId: 'tab-a' });
  const next = adoptTabRecord(idle, acked);
  assert.equal(next.baseRevision, 5);
  assert.equal(next.pending, null);
  assert.equal(next.saveState, 'synced');
  assert.equal(adoptTabRecord(next, acked), next);

  const noticed = localRecord(snapshot('SYN-BASE-BROADCAST', 33), {
    localRevision: 6,
    expectedStoredRevision: 4,
    stored: false,
    writerId: 'tab-b',
    tabNotice: { localRevision: 5, baseRevision: 4, snapshot: edited },
  });
  assert.equal(shouldLoadBroadcast(noticed, 5, 5), true);
  const refreshed = adoptTabRecord(noticed, acked);
  assert.equal(refreshed.tabNotice?.localRevision, 5);
  assert.equal(refreshed.tabNotice?.baseRevision, 5);
  assert.equal(refreshed.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 33000);
});

test('the first write to a job saved before revisions were kept keeps its prior latest snapshot readable', () => {
  const before = snapshot('SYN-LEGACY', 10);
  const legacy = { ...createServerJob(before), revision: 3 };
  delete legacy.snapshots;
  const after = snapshot('SYN-LEGACY', 11);
  const { job, result } = submitSnapshot(legacy, { opId: 'op-legacy', baseRevision: 3, snapshot: after }, 'hash');
  assert.equal(result.status, 'accepted');
  assert.deepEqual(job.snapshots?.[3], before);
  assert.deepEqual(job.snapshots?.[4], after);
  assert.equal(job.snapshots?.[1], undefined);
});
