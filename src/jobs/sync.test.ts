import { wholeUnits } from '../estimate/compatibility-fixture.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deriveDraft, freezeTemplate, readEstimateDraft, setManualCost, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { putProposalRow, setProposalPlans } from '../estimate/proposal.ts';
import { pendingEditsBlockPreview, prunePendingEdits, type PendingEstimateEdits } from '../estimate/quantity-input.ts';
import { recordAfterApiRefresh, recordAfterTabBroadcast, reconcileSyncResult } from './reconcile.ts';
import { canPinPreview, pinSavedRevision } from './packet.ts';
import { createMemoryStore } from './memory-store.ts';
import {
  adoptTabRecord,
  canonicalJson,
  createServerJob,
  draftStatusText,
  keepBrowserCopy,
  keepTabCopy,
  recoveryPanel,
  saveStatusText,
  shouldLoadBroadcast,
  showLocalApiRetry,
  snapshotDifferences,
  submitSnapshot,
  useOtherCopy,
  useOtherTab,
  withLocalSnapshot,
  type JobSnapshot,
  type LocalRecord,
  type ServerJob,
} from './revision.ts';
import { adoptLatestApiCopy, documentRemovalResult, isContentRefusal, liveRecordAfterApiCheck, flushJob, loadApiJob, persistRecord, recordNeedsSync, refreshFromApi, removeSavedDocument, resetSyncForTests, saveSyncRecord, useJobStorage } from './sync.ts';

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

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function waitFor(label: string, predicate: () => boolean) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`timed_out:${label}`);
}

test('an edit typed during flush stays queued until the sent snapshot is acknowledged', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-FLUSH-1';
  const sent = priced(jobId, 11);
  await memory.store.saveRecord(record(sent, {
    pending: { opId: 'op-sent', snapshot: sent, submitted: false },
    saveState: 'local',
  }), 'sync');
  let release: (response: Response) => void = () => undefined;
  const requests: { opId?: string; baseRevision?: number; quantity?: number | null }[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { opId: string; baseRevision: number; snapshot: JobSnapshot };
    requests.push({ opId: body.opId, baseRevision: body.baseRevision, quantity: quantityOf(body.snapshot) });
    if (requests.length === 1) {
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    }
    return jsonResponse(200, {
      status: 'accepted',
      opId: body.opId,
      baseRevision: body.baseRevision,
      revision: body.baseRevision + 1,
      contentHash: 'queued',
      stable: true,
    });
  };

  const flushing = flushJob(jobId);
  await waitFor('submitted', () => memory.records.get(jobId)?.pending?.submitted === true);
  const stale = structuredClone(memory.records.get(jobId)!);
  stale.pending = { ...stale.pending!, submitted: false };
  const typed = withLocalSnapshot(stale, priced(jobId, 12));
  assert.equal(typed.pending?.submitted, false);
  const saved = await persistRecord(typed);
  assert.equal(saved.pending?.submitted, true);
  assert.equal(quantityOf(saved.pending!.snapshot), 11);
  assert.equal(quantityOf(saved.snapshot), 12);
  assert.equal(draftStatusText(saved), 'Draft');
  assert.throws(() => pinSavedRevision(saved, template), /saved_revision_required/);

  release(jsonResponse(200, {
    status: 'accepted',
    opId: 'op-sent',
    baseRevision: 4,
    revision: 5,
    contentHash: 'sent',
    stable: true,
  }));
  const done = await flushing;
  assert.equal(requests[0]?.quantity, 11);
  assert.equal(requests[1]?.quantity, 12);
  assert.equal(requests[1]?.baseRevision, 5);
  assert.equal(done?.baseRevision, 6);
  assert.equal(done?.pending, null);
  assert.equal(quantityOf(done!.snapshot), 12);
  assert.equal(done?.conflict, null);
  assert.match(saveStatusText(done!), /Synced to the local API, revision 6/);
  assert.equal(draftStatusText(done!), 'Saved revision 6');
});

test('typing during the initial create does not conflict with the blank server job', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-CREATE-1';
  const blank = record({
    jobId,
    customerName: '',
    customerPhone: '',
    siteLabel: '',
    templateId: template.id,
    draft: null,
    documents: [],
  }, { baseRevision: null, localRevision: 1, saveState: 'local' });
  await memory.store.saveRecord(blank, 'sync');
  const bodies: JobSnapshot[] = [];
  let releaseCreate: (response: Response) => void = () => undefined;
  let createStarted = false;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { snapshot?: JobSnapshot; baseRevision?: number };
    if (String(url).endsWith('/api/jobs')) {
      bodies.push(body.snapshot!);
      createStarted = true;
      return new Promise<Response>((resolve) => {
        releaseCreate = resolve;
      });
    }
    return jsonResponse(200, {
      status: 'accepted',
      opId: 'op-follow',
      baseRevision: body.baseRevision,
      revision: 2,
      contentHash: 'follow',
      stable: true,
    });
  };
  const flushing = flushJob(jobId);
  await waitFor('create', () => createStarted);
  await persistRecord(withLocalSnapshot(blank, { ...blank.snapshot, customerName: 'Ada' }));
  releaseCreate(jsonResponse(200, { created: true, revision: 1, snapshot: bodies[0] }));
  const done = await flushing;
  assert.equal(bodies[0]?.customerName, '');
  assert.equal(done?.conflict, null);
  assert.equal(done?.snapshot.customerName, 'Ada');
  assert.equal(done?.baseRevision, 2);
  assert.match(saveStatusText(done!), /Synced to the local API, revision 2/);
});

test('an edit during document upload does not put a stale snapshot on the newer base', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-UPLOAD-1';
  const snapshot = priced(jobId, 10);
  snapshot.documents = [{ id: 'doc-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'abc' }];
  await memory.store.saveFile(jobId, 'doc-plan', new TextEncoder().encode('plan').buffer);
  await memory.store.saveRecord(record(snapshot, {
    baseRevision: 5,
    localRevision: 5,
    documentSync: { 'doc-plan': 'browser' },
    documentLocal: { 'doc-plan': true },
  }), 'sync');
  let release: (response: Response) => void = () => undefined;
  let uploadStarted = false;
  globalThis.fetch = () => {
    uploadStarted = true;
    return new Promise<Response>((resolve) => {
      release = resolve;
    });
  };
  const flushing = flushJob(jobId);
  await waitFor('upload', () => uploadStarted);
  const edited = structuredClone(memory.records.get(jobId)!.snapshot);
  edited.draft = setQuantity(edited.draft!, 'materials', 12);
  const stale = record(edited, { baseRevision: 4, localRevision: 4, pending: { opId: 'op-old', snapshot: priced(jobId, 11), submitted: false } });
  const saved = await persistRecord(stale);
  assert.equal(saved.tabNotice == null, false);
  assert.equal(quantityOf(saved.snapshot), 12);
  const kept = await memory.store.loadRecord(jobId);
  assert.equal(kept?.baseRevision, 5);
  assert.equal(quantityOf(kept!.snapshot), 10);
  assert.equal(kept?.conflict, null);
  release(jsonResponse(200, { document: snapshot.documents[0], copy: 'server' }));
  const done = await flushing;
  assert.equal(done?.conflict, null);
  assert.equal(done?.baseRevision, 5);
  assert.equal(quantityOf(done!.snapshot), 10);
  assert.equal(done?.documentSync['doc-plan'], 'server');
});

test('a stale synced write queues the newer edit instead of inventing a conflict', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-STALE-1';
  const newer = priced(jobId, 12);
  const queued = { opId: 'op-newer', snapshot: newer, submitted: false };
  const attempted = record(priced(jobId, 11), {
    localRevision: 5,
    baseRevision: 5,
    pending: null,
    saveState: 'synced',
  });
  await memory.store.saveRecord(record(newer, {
    localRevision: 6, baseRevision: 4, pending: queued, syncError: 'unreachable',
  }), 'sync');
  const saved = await saveSyncRecord(attempted);
  assert.equal(saved.conflict, null);
  assert.equal(saved.baseRevision, 5);
  assert.equal(saved.localRevision, 7);
  assert.equal(quantityOf(saved.snapshot), 12);
  assert.deepEqual(saved.pending, queued);
  assert.doesNotMatch(saveStatusText(saved), /Synced to the local API/);
  assert.equal(saved.syncError, undefined);
  assert.deepEqual(await memory.store.loadRecord(jobId), saved);
});

test('an acknowledgement losing the store write clears the old connection error before the newer edit is sent', async (t) => {
  resetSyncForTests();
  const memory = createMemoryStore();
  const jobId = 'SYN-ACK-EDIT-RACE';
  const sent = priced(jobId, 11);
  await memory.store.saveRecord(record(sent, {
    writerId: 'tab-a', pending: { opId: 'op-sent', snapshot: sent, submitted: true },
    saveState: 'offline', syncError: 'unreachable',
  }), 'sync');

  let staleWrite = false;
  const followUp: { queued?: LocalRecord } = {};
  useJobStorage({
    ...memory.store,
    async saveRecord(next, purpose) {
      if (!staleWrite && next.baseRevision === 5 && next.pending == null && purpose === 'sync') {
        const stored = (await memory.store.loadRecord(jobId))!;
        const edited = await persistRecord(withLocalSnapshot(stored, priced(jobId, 12)));
        assert.equal(edited.stored, true);
        assert.equal(edited.pending?.opId, 'op-sent');
        assert.equal(edited.syncError, 'unreachable');
        const attempt = await memory.store.saveRecord(next, purpose);
        staleWrite = attempt.status === 'stale';
        return attempt;
      }
      const result = await memory.store.saveRecord(next, purpose);
      if (result.status === 'stored' && staleWrite && next.baseRevision === 5 && next.pending?.submitted === false) {
        followUp.queued = result.record;
      }
      return result;
    },
  });

  type RequestBody = { opId: string; baseRevision: number; snapshot: JobSnapshot };
  const requests: RequestBody[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as RequestBody;
    requests.push(body);
    return jsonResponse(200, {
      status: 'accepted', opId: body.opId, baseRevision: body.baseRevision,
      revision: body.baseRevision + 1, contentHash: 'synthetic', stable: true,
    });
  });

  const settled = await flushJob(jobId);
  assert.equal(staleWrite, true);
  const merged = followUp.queued;
  assert.ok(merged?.pending);
  assert.deepEqual([merged.baseRevision, merged.localRevision, merged.saveState, merged.conflict], [5, 6, 'local', null]);
  assert.deepEqual([quantityOf(merged.snapshot), merged.pending.submitted], [12, false]);
  assert.notEqual(merged.pending.opId, 'op-sent');
  assert.deepEqual(requests.map(({ opId, baseRevision, snapshot }) => [opId, baseRevision, quantityOf(snapshot)]), [
    ['op-sent', 4, 11], [merged.pending.opId, 5, 12],
  ]);
  assert.deepEqual([settled?.baseRevision, settled?.pending, settled && quantityOf(settled.snapshot)], [6, null, 12]);
  assert.equal(merged.syncError, undefined);
  assert.equal(merged.syncRefusal, undefined);
});

test('a stale acknowledgement preserves an offline or refused outcome stored with the newer edit', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const refusal = { code: 'estimate_locked', message: 'The estimate is locked.' };
  for (const syncError of ['unreachable', 'rejected'] as const) {
    const jobId = `SYN-STALE-${syncError}`;
    const newer = priced(jobId, 12);
    const queued = { opId: 'op-newer', snapshot: newer, submitted: false };
    const syncRefusal = syncError === 'rejected' ? refusal : undefined;
    await memory.store.saveRecord(record(newer, {
      localRevision: 6, pending: queued, saveState: 'offline', syncError, syncRefusal,
    }), 'sync');
    const saved = await saveSyncRecord(record(priced(jobId, 11), {
      localRevision: 5, baseRevision: 5, saveState: 'synced',
    }));
    assert.deepEqual([saved.baseRevision, saved.localRevision, saved.pending, saved.snapshot], [5, 7, queued, newer]);
    assert.deepEqual([saved.saveState, saved.syncError, saved.syncRefusal], ['offline', syncError, syncRefusal]);
  }
});

test('a confirmed create with no follow-up clears stale sync metadata at revision 1', async (t) => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-CREATE-SETTLED';
  const snapshot = { ...priced(jobId, 10), draft: null };
  await memory.store.saveRecord(record(snapshot, {
    baseRevision: null, localRevision: 1, saveState: 'offline', syncError: 'rejected',
    syncRefusal: { code: 'create_failed', message: 'The local API refused the earlier create.' },
  }), 'sync');
  const fetch = t.mock.method(globalThis, 'fetch', async () => jsonResponse(200, { created: true, revision: 1, snapshot }));

  const saved = await flushJob(jobId);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(fetch.mock.calls[0]?.arguments[0], '/api/jobs');
  assert.ok(saved);
  assert.deepEqual([saved.snapshot, saved.baseRevision, saved.pending, saved.saveState], [snapshot, 1, null, 'synced']);
  assert.deepEqual([saved.syncError, saved.syncRefusal], [undefined, undefined]);
  assert.deepEqual(await memory.store.loadRecord(jobId), saved);
});

test('a stale acknowledgement retires only errors belonging to the acknowledged write', async (t) => {
  for (const scenario of ['corrected refusal', 'failed replay', 'failed later operation'] as const) {
    await t.test(scenario, async (t) => {
      resetSyncForTests();
      const memory = createMemoryStore();
      const jobId = 'SYN-ACK-ERROR-RACE';
      const server = { job: { ...createServerJob(priced(jobId, 10)), revision: 4 } };
      const sent = priced(jobId, 11);
      const initial = scenario === 'corrected refusal' ? { ...sent, siteLabel: '' } : sent;
      await memory.store.saveRecord(record(initial, {
        writerId: 'tab-a', pending: { opId: 'op-first', snapshot: initial, submitted: true },
      }), 'sync');

      // Each browser tab owns its flush chain and uses the same browser store.
      const tabB = await import(new URL('./sync.ts?ack-race-tab-b', import.meta.url).href) as typeof import('./sync.ts');
      tabB.resetSyncForTests();
      tabB.useJobStorage(memory.store);
      let interleaving = false;
      let staleWrite = false;
      let correctedRefusal: LocalRecord['syncRefusal'];
      const observed: { merged?: LocalRecord; failed?: LocalRecord } = {};
      useJobStorage({
        ...memory.store,
        async saveRecord(next, purpose) {
          if (!staleWrite && next.baseRevision === 5 && next.pending == null && purpose === 'sync') {
            const before = (await memory.store.loadRecord(jobId))!;
            const edited = await persistRecord(withLocalSnapshot(before, priced(jobId, 12)));
            assert.ok(edited.stored);
            assert.equal(edited.pending?.opId, before.pending?.opId);
            if (scenario === 'corrected refusal') {
              assert.equal(edited.syncError, 'rejected');
              assert.deepEqual(edited.syncRefusal, correctedRefusal);
            } else {
              interleaving = true;
              const failed = await tabB.flushJob(jobId);
              interleaving = false;
              assert.ok(failed?.pending?.submitted);
              assert.equal(failed.saveState, 'offline');
              assert.equal(failed.syncError, 'unreachable');
              assert.equal(failed.baseRevision, scenario === 'failed replay' ? 4 : 5);
              assert.equal(failed.pending.opId === 'op-first', scenario === 'failed replay');
              observed.failed = failed;
            }
            const outcome = await memory.store.saveRecord(next, purpose);
            staleWrite = outcome.status === 'stale';
            return outcome;
          }
          const outcome = await memory.store.saveRecord(next, purpose);
          if (outcome.status === 'stored' && staleWrite && next.baseRevision === 5 && next.pending?.submitted === false) {
            observed.merged = outcome.record;
          }
          return outcome;
        },
      });

      const writes: string[] = [];
      t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
        const request = JSON.parse(String(init.body)) as { opId: string; baseRevision: number; snapshot: JobSnapshot };
        writes.push(request.opId);
        if (request.snapshot.siteLabel === '') {
          return jsonResponse(409, { error: 'details_required', code: 'details_required', reason: 'Enter the site address.' });
        }
        if (interleaving && (scenario === 'failed replay' || request.opId !== 'op-first')) {
          throw new TypeError('Reply unavailable');
        }
        const { job, result } = submitSnapshot(server.job, request, canonicalJson(request.snapshot));
        server.job = job;
        return jsonResponse(result.status === 'conflict' ? 409 : 200, result);
      });

      if (scenario === 'corrected refusal') {
        const refused = await flushJob(jobId);
        assert.equal(refused?.saveState, 'offline');
        correctedRefusal = refused?.syncRefusal;
        assert.equal(correctedRefusal?.code, 'details_required');
        await persistRecord(withLocalSnapshot(refused!, sent));
      }
      const settled = await flushJob(jobId);
      assert.equal(staleWrite, true);
      if (scenario === 'failed later operation') {
        assert.deepEqual(settled, observed.failed);
        assert.deepEqual(writes, ['op-first', 'op-first', observed.failed?.pending?.opId]);
        assert.equal(server.job.revision, 5);
      } else {
        const merged = observed.merged;
        assert.ok(merged?.pending);
        assert.deepEqual([merged.syncError, merged.syncRefusal, merged.saveState], [undefined, undefined, 'local']);
        assert.equal(merged.baseRevision, 5);
        assert.equal(quantityOf(merged.pending.snapshot), 12);
        assert.equal(writes.at(-1), merged.pending.opId);
        assert.deepEqual([settled?.baseRevision, settled?.pending, server.job.revision, quantityOf(server.job.snapshot)], [6, null, 6, 12]);
      }
    });
  }
});

test('Use the API copy and Keep this browser copy both persist', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-COPY-1';
  const mine = priced(jobId, 14);
  const server = priced(jobId, 10);
  const conflicted = record(mine, {
    localRevision: 3,
    baseRevision: 2,
    pending: { opId: 'op-mine', snapshot: mine, submitted: false },
    conflict: { serverRevision: 4, serverSnapshot: server },
    saveState: 'conflict',
  });
  await memory.store.saveRecord(conflicted, 'sync');
  const apiCopy = useOtherCopy(conflicted);
  assert.equal(apiCopy.localRevision, 4);
  const storedApi = await persistRecord(apiCopy);
  const reloaded = await memory.store.loadRecord(jobId);
  assert.equal(reloaded?.conflict, null);
  assert.equal(quantityOf(reloaded!.snapshot), 10);
  assert.equal(reloaded?.baseRevision, 4);
  assert.equal(reloaded?.pending, null);
  assert.match(saveStatusText(storedApi), /Synced to the local API, revision 4/);

  const again = record(mine, {
    localRevision: reloaded!.localRevision,
    baseRevision: 4,
    conflict: { serverRevision: 4, serverSnapshot: server },
    saveState: 'conflict',
    pending: { opId: 'op-mine', snapshot: mine, submitted: false },
  });
  await memory.store.saveRecord(again, 'sync');
  const kept = await persistRecord(keepBrowserCopy(again));
  const keptReloaded = await memory.store.loadRecord(jobId);
  assert.equal(keptReloaded?.conflict, null);
  assert.equal(quantityOf(keptReloaded!.snapshot), 14);
  assert.equal(kept.pending?.submitted, false);
  assert.equal(keptReloaded?.baseRevision, 4);
  assert.doesNotMatch(saveStatusText(kept), /Synced to the local API/);
  const resolved = await memory.store.loadRecord(jobId);
  const resurrected = await saveSyncRecord(record(mine, {
    localRevision: (resolved?.localRevision ?? 1) - 1,
    baseRevision: 4,
    saveState: 'conflict',
    conflict: { serverRevision: 4, serverSnapshot: server },
    pending: { opId: 'op-old', snapshot: mine, submitted: false },
  }));
  assert.equal(resurrected.conflict, null);
  assert.equal(quantityOf(resurrected.snapshot), 14);
  await memory.store.saveRecord(record(server, {
    localRevision: 8,
    conflict: { serverRevision: 4, serverSnapshot: server },
    saveState: 'conflict',
  }), 'sync');
  const repeated = useOtherCopy(record(server, {
    localRevision: 5,
    conflict: { serverRevision: 4, serverSnapshot: server },
    saveState: 'conflict',
  }));
  const cleared = await persistRecord(repeated);
  assert.equal(cleared.conflict, null);
  assert.equal(cleared.saveState, 'synced');
  assert.equal(quantityOf(cleared.snapshot), 10);
  assert.match(saveStatusText(cleared), /Synced to the local API, revision 4/);
  assert.match(saveStatusText({ ...kept, saveState: 'local', baseRevision: 4, pending: null }), /Saved in this browser/);
});

test('an idle tab adopts another tab pending write and does not clear it', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-TAB-1';
  const first = priced(jobId, 10);
  const second = priced(jobId, 12);
  const third = priced(jobId, 13);
  const idle = record(first, { localRevision: 1, stored: true, pending: null });
  const other = record(second, {
    localRevision: 2,
    stored: true,
    pending: { opId: 'op-other', snapshot: second, submitted: false },
  });
  const adopted = adoptTabRecord(idle, other);
  assert.equal(adopted.tabNotice, null);
  assert.equal(adopted.pending?.opId, 'op-other');
  const newer = record(third, {
    localRevision: 3,
    stored: true,
    pending: { opId: 'op-newer', snapshot: third, submitted: false },
  });
  const adoptedAgain = adoptTabRecord(adopted, newer);
  assert.equal(adoptedAgain.tabNotice, null);
  assert.equal(adoptedAgain.pending?.opId, 'op-newer');
  const dirty = record(priced(jobId, 15), { localRevision: 2, stored: false, pending: { opId: 'op-dirty', snapshot: priced(jobId, 15), submitted: false } });
  const notice = adoptTabRecord(dirty, newer);
  assert.ok(notice.tabNotice);
  assert.equal(quantityOf(notice.snapshot), 15);
  await memory.store.saveRecord(newer, 'sync');
  const taken = useOtherTab(notice, await memory.store.loadRecord(jobId));
  assert.equal(taken.pending?.opId, 'op-newer');
  await memory.store.saveRecord(taken, 'sync');
  assert.equal((await memory.store.loadRecord(jobId))?.pending?.opId, 'op-newer');
});

test('a fresh browser fetches server document bytes and does not flush again', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-DOC-1';
  const snapshot = priced(jobId, 10);
  snapshot.documents = [{ id: 'doc-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'abc' }];
  await memory.store.saveRecord(record(snapshot, {
    baseRevision: 3,
    pending: null,
    saveState: 'synced',
    documentSync: {},
  }), 'sync');
  let gets = 0;
  globalThis.fetch = async () => {
    gets += 1;
    return new Response('plan', { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  const done = await flushJob(jobId);
  assert.equal(gets, 1);
  assert.equal(done?.documentSync['doc-plan'], 'server');
  assert.equal(done?.documentLocal['doc-plan'], true);
  assert.equal(recordNeedsSync(done!), false);
  const bytes = await memory.store.loadFile(jobId, 'doc-plan');
  assert.equal(new TextDecoder().decode(bytes!), 'plan');
  await flushJob(jobId);
  assert.equal(gets, 1);
});

test('a missing server document is marked once and does not flush forever', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-DOC-2';
  const snapshot = priced(jobId, 10);
  snapshot.documents = [{ id: 'doc-gone', name: 'missing.txt', mediaType: 'text/plain', byteLength: 1, sha256: 'abc' }];
  await memory.store.saveRecord(record(snapshot, { baseRevision: 3, pending: null, saveState: 'synced' }), 'sync');
  let gets = 0;
  globalThis.fetch = async () => {
    gets += 1;
    return new Response('missing', { status: 404 });
  };
  const done = await flushJob(jobId);
  assert.equal(done?.documentSync['doc-gone'], 'missing');
  assert.equal(recordNeedsSync(done!), false);
  await flushJob(jobId);
  assert.equal(gets, 1);
});

test('document bytes stay when the snapshot save fails', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-REMOVE-1';
  const snapshot = priced(jobId, 10);
  snapshot.documents = [{ id: 'doc-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'abc' }];
  const withSpecification = putProposalRow(snapshot.draft!, 'specifications', 'finish', 'Use the listed finish.');
  snapshot.draft = setProposalPlans(withSpecification, ['doc-plan'], new Set(['doc-plan']));
  const current = record(snapshot, {
    documentSync: { 'doc-plan': 'browser' },
    documentLocal: { 'doc-plan': true },
  });
  await memory.store.saveRecord(current, 'sync');
  await memory.store.saveFile(jobId, 'doc-plan', new TextEncoder().encode('plan').buffer);
  memory.setFailSaves(true);
  const failed = await removeSavedDocument(current, 'doc-plan');
  assert.equal(failed.browserSaveError, true);
  assert.ok(await memory.store.loadFile(jobId, 'doc-plan'));
  memory.setFailSaves(false);
  const removed = await removeSavedDocument(current, 'doc-plan');
  assert.equal(removed.snapshot.documents.some((item) => item.id === 'doc-plan'), false);
  assert.deepEqual(removed.snapshot.draft?.proposal?.planDocumentIds, []);
  assert.ok(await memory.store.loadFile(jobId, 'doc-plan'));
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { opId?: string; baseRevision?: number; snapshot: JobSnapshot };
    assert.deepEqual(body.snapshot.documents, []);
    assert.deepEqual(body.snapshot.draft?.proposal, withSpecification.proposal);
    return jsonResponse(200, {
      status: 'accepted',
      opId: body.opId,
      baseRevision: body.baseRevision,
      revision: Number(body.baseRevision) + 1,
      contentHash: 'removed',
      stable: true,
    });
  };
  const synced = await flushJob(jobId);
  assert.equal(synced?.saveState, 'synced');
  assert.equal(synced?.snapshot.documents.some((item) => item.id === 'doc-plan'), false);
  assert.deepEqual(synced?.snapshot.draft?.proposal, withSpecification.proposal);
  assert.equal(await memory.store.loadFile(jobId, 'doc-plan'), null);
});

test('document bytes stay when removal conflicts before the server accepts it', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-REMOVE-CONFLICT';
  const snapshot = priced(jobId, 10);
  snapshot.documents = [{ id: 'doc-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'abc' }];
  const current = record(snapshot, {
    documentSync: { 'doc-plan': 'browser' },
    documentLocal: { 'doc-plan': true },
    baseRevision: 4,
    localRevision: 4,
    saveState: 'synced',
  });
  await memory.store.saveRecord(current, 'sync');
  await memory.store.saveFile(jobId, 'doc-plan', new TextEncoder().encode('plan').buffer);
  const removed = await removeSavedDocument(current, 'doc-plan');
  assert.ok(await memory.store.loadFile(jobId, 'doc-plan'));
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { opId?: string; baseRevision?: number; snapshot?: JobSnapshot };
    return jsonResponse(409, {
      status: 'conflict',
      reason: 'stale_base_revision',
      granularity: 'whole-draft',
      productionChoice: false,
      opId: body.opId,
      baseRevision: body.baseRevision,
      serverRevision: 6,
      prior: snapshot,
      attempted: body.snapshot,
    });
  };
  const conflicted = await flushJob(jobId);
  assert.ok(conflicted?.conflict);
  assert.ok(await memory.store.loadFile(jobId, 'doc-plan'));
});

test('a phone edit during a same-tab document flush is saved without another-tab notice', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-FLUSH-PHONE';
  const snapshot = priced(jobId, 10);
  const synced = record(snapshot, {
    baseRevision: 4,
    localRevision: 4,
    pending: null,
    saveState: 'synced',
    writerId: 'tab-a',
    expectedStoredRevision: 4,
  });
  await memory.store.saveRecord(synced, 'sync');
  const withDocument = structuredClone(snapshot);
  withDocument.documents = [{ id: 'doc-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'abc' }];
  await memory.store.saveFile(jobId, 'doc-plan', new TextEncoder().encode('plan').buffer);
  const attached = withLocalSnapshot({ ...synced, writerId: 'tab-a' }, withDocument);
  attached.documentSync = { 'doc-plan': 'browser' };
  attached.documentLocal = { 'doc-plan': true };
  await persistRecord(attached);
  let releaseUpload: (response: Response) => void = () => undefined;
  let uploadStarted = false;
  const progress: number[] = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { opId?: string; baseRevision?: number; snapshot?: JobSnapshot };
    if (String(url).includes('/draft')) {
      return jsonResponse(200, {
        status: 'accepted',
        opId: body.opId,
        baseRevision: body.baseRevision,
        revision: Number(body.baseRevision) + 1,
        contentHash: 'draft',
        stable: true,
      });
    }
    uploadStarted = true;
    return new Promise<Response>((resolve) => {
      releaseUpload = resolve;
    });
  };
  const flushing = flushJob(jobId, (record) => {
    if (record.baseRevision != null) progress.push(record.baseRevision);
  });
  // The file is uploaded before the sync write that lists it, so the edit lands while the job is still at revision 4.
  await waitFor('upload', () => uploadStarted);
  assert.equal(progress.includes(5), false);
  const mid = await memory.store.loadRecord(jobId);
  assert.equal(mid?.baseRevision, 4);
  assert.equal(mid?.writerId, 'tab-a');
  const phone = structuredClone(mid!.snapshot);
  phone.customerPhone = '555-0199';
  const typed = withLocalSnapshot({
    ...mid!,
    writerId: 'tab-a',
    expectedStoredRevision: mid!.localRevision,
  }, phone);
  const saved = await persistRecord(typed);
  assert.equal(saved.tabNotice, null);
  assert.equal(saved.baseRevision, 4);
  assert.equal(saved.snapshot.customerPhone, '555-0199');
  const other = await persistRecord(record({ ...phone, customerPhone: '555-0102' }, {
    localRevision: mid!.localRevision + 1,
    baseRevision: 4,
    expectedStoredRevision: mid!.localRevision,
    writerId: 'tab-b',
  }));
  assert.ok(other.tabNotice);
  assert.equal((await memory.store.loadRecord(jobId))?.snapshot.customerPhone, '555-0199');
  releaseUpload(jsonResponse(200, { document: withDocument.documents[0], copy: 'server' }));
  // One sync write then carries both the document and the phone edit.
  const done = await flushing;
  assert.equal(progress.includes(5), true);
  assert.equal(done?.tabNotice, null);
  assert.equal(done?.conflict, null);
  assert.equal(done?.pending, null);
  assert.equal(done?.snapshot.customerPhone, '555-0199');
  assert.equal(done?.baseRevision, 5);
  assert.equal(done?.documentSync['doc-plan'], 'server');
});

test('conflict text shows currency and explains a link change when the amounts match', () => {
  const jobId = 'SYN-DIFF-1';
  const manual = setManualCost(priced(jobId, 10).draft!, 'materials', 23000);
  const calculated = deriveDraft(template, jobId);
  const left = priced(jobId, 10);
  left.draft = manual;
  const right = priced(jobId, 10);
  right.draft = calculated;
  const lines = snapshotDifferences(left, right);
  assert.match(lines.join('\n'), /\$230\.00/);
  assert.match(lines.join('\n'), /manual cost/);
  assert.match(lines.join('\n'), /calculated cost/);
  assert.equal(lines.some((line) => line.includes('23000')), false);
});

test('Keep this browser copy clears a submitted conflict, survives reload, and submits cleanly', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-KEEP-409';
  const mine = priced(jobId, 14);
  const serverCopy = priced(jobId, 11);
  await memory.store.saveRecord(record(mine, {
    localRevision: 3,
    baseRevision: 2,
    pending: { opId: 'op-mine', snapshot: mine, submitted: false },
    saveState: 'local',
  }), 'sync');
  let phase: 'conflict' | 'accept' = 'conflict';
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { opId: string; baseRevision: number; snapshot: JobSnapshot };
    if (phase === 'conflict') {
      return jsonResponse(409, {
        status: 'conflict',
        reason: 'stale_base_revision',
        granularity: 'whole-draft',
        productionChoice: false,
        opId: body.opId,
        baseRevision: body.baseRevision,
        serverRevision: 4,
        prior: serverCopy,
        attempted: body.snapshot,
      });
    }
    return jsonResponse(200, {
      status: 'accepted',
      opId: body.opId,
      baseRevision: body.baseRevision,
      revision: body.baseRevision + 1,
      contentHash: 'kept',
      stable: true,
    });
  };
  const conflicted = await flushJob(jobId);
  assert.equal(conflicted?.conflict?.serverRevision, 4);
  assert.equal(conflicted?.pending?.submitted, true);
  assert.equal(quantityOf(conflicted!.snapshot), 14);
  const kept = await persistRecord(keepBrowserCopy(conflicted!), 'resolution');
  const reloaded = await memory.store.loadRecord(jobId);
  assert.equal(reloaded?.conflict, null);
  assert.equal(reloaded?.pending?.submitted, false);
  assert.equal(reloaded?.baseRevision, 4);
  assert.equal(quantityOf(reloaded!.snapshot), 14);
  assert.equal(kept.conflict, null);
  phase = 'accept';
  const done = await flushJob(jobId);
  assert.equal(done?.conflict, null);
  assert.equal(done?.pending, null);
  assert.equal(done?.baseRevision, 5);
  assert.equal(quantityOf(done!.snapshot), 14);
  assert.match(saveStatusText(done!), /Synced to the local API, revision 5/);
});

test('a lost create response keeps the later edit without a self-conflict', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-LOST-CREATE';
  const original = priced(jobId, 10);
  original.customerName = 'Synthetic Customer';
  await memory.store.saveRecord(record(original, { baseRevision: null, localRevision: 1, saveState: 'local' }), 'sync');
  let creates = 0;
  let origin: JobSnapshot | null = null;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { snapshot?: JobSnapshot; opId?: string; baseRevision?: number };
    if (String(url).endsWith('/api/jobs')) {
      creates += 1;
      if (creates === 1) {
        origin = body.snapshot ?? null;
        throw new Error('response_lost');
      }
      return jsonResponse(200, { created: false, revision: 1, snapshot: origin });
    }
    return jsonResponse(200, {
      status: 'accepted',
      opId: body.opId,
      baseRevision: body.baseRevision,
      revision: 2,
      contentHash: 'follow',
      stable: true,
    });
  };
  const lost = await flushJob(jobId);
  assert.equal(lost?.saveState, 'offline');
  assert.equal(lost?.conflict, null);
  const edited = withLocalSnapshot(lost!, { ...lost!.snapshot, customerName: 'Ada' });
  await persistRecord(edited);
  const done = await flushJob(jobId);
  assert.equal(creates, 2);
  assert.equal(done?.conflict, null);
  assert.equal(done?.snapshot.customerName, 'Ada');
  assert.equal(done?.baseRevision, 2);
  assert.equal(done?.pending, null);
  assert.match(saveStatusText(done!), /Synced to the local API, revision 2/);
});

test('a failed browser save does not flush or clear the warning', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-SAVE-FAIL';
  const stored = priced(jobId, 10);
  const unsaved = priced(jobId, 12);
  await memory.store.saveRecord(record(stored, { localRevision: 2, baseRevision: 2, pending: null, saveState: 'synced' }), 'sync');
  memory.setFailSaves(true);
  const failed = await persistRecord(withLocalSnapshot(record(unsaved, { localRevision: 2, baseRevision: 2, writerId: 'tab-a', expectedStoredRevision: 2 }), unsaved));
  assert.equal(failed.browserSaveError, true);
  assert.equal(quantityOf(failed.snapshot), 12);
  assert.equal(recordNeedsSync(failed), false);
  assert.match(saveStatusText(failed), /could not store the edit/);
  let flushes = 0;
  let visible = failed;
  for (let step = 0; step < 4; step += 1) {
    if (!recordNeedsSync(visible)) break;
    flushes += 1;
    visible = failed;
  }
  assert.equal(flushes, 0);
  assert.equal(visible.browserSaveError, true);
  const untouched = await memory.store.loadRecord(jobId);
  assert.equal(quantityOf(untouched!.snapshot), 10);
  memory.setFailSaves(false);
});

test('an API rejection is not reported as unreachable', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-REJECT-1';
  const snapshot = priced(jobId, 10);
  await memory.store.saveRecord(record(snapshot, {
    pending: { opId: 'op-reject', snapshot, submitted: false },
    saveState: 'local',
  }), 'sync');
  globalThis.fetch = async () => jsonResponse(400, { error: 'invalid_id' });
  const rejected = await flushJob(jobId);
  assert.equal(rejected?.saveState, 'offline');
  assert.equal(rejected?.syncError, 'rejected');
  assert.match(saveStatusText(rejected!), /rejected the save/);
  assert.equal(saveStatusText(rejected!).includes('unreachable'), false);
  assert.equal(showLocalApiRetry(rejected!), true);
});

test('a failed fetch stays unreachable', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-UNREACHABLE-1';
  const snapshot = priced(jobId, 10);
  await memory.store.saveRecord(record(snapshot, {
    pending: { opId: 'op-down', snapshot, submitted: false },
    saveState: 'local',
  }), 'sync');
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  const offline = await flushJob(jobId);
  assert.equal(offline?.saveState, 'offline');
  assert.equal(offline?.syncError, 'unreachable');
  assert.match(saveStatusText(offline!), /unreachable/);
  assert.equal(saveStatusText(offline!).includes('rejected'), false);
});

test('a damaged API store retries on the next flush without another edit', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-DAMAGED-1';
  const snapshot = priced(jobId, 10);
  await memory.store.saveRecord(record(snapshot, {
    pending: { opId: 'op-damaged', snapshot, submitted: false },
    saveState: 'local',
  }), 'sync');
  let damaged = true;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { opId: string; baseRevision: number };
    if (damaged) return jsonResponse(503, { error: 'store_damaged' });
    return jsonResponse(200, {
      status: 'accepted',
      opId: body.opId,
      baseRevision: body.baseRevision,
      revision: body.baseRevision + 1,
      contentHash: 'repaired',
      stable: true,
    });
  };
  const failed = await flushJob(jobId);
  assert.equal(failed?.saveState, 'damaged');
  assert.equal(failed?.syncError, undefined);
  assert.equal(recordNeedsSync(failed!), false);
  assert.equal(showLocalApiRetry(failed!), true);
  assert.match(saveStatusText(failed!), /could not be read/);
  damaged = false;
  const retried = await flushJob(jobId);
  assert.equal(retried?.saveState, 'synced');
  assert.equal(retried?.pending, null);
  assert.equal(retried?.baseRevision, 5);
  assert.match(saveStatusText(retried!), /Synced to the local API, revision 5/);
});

test('removing a document stores the acting tab writer id', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-REMOVE-WRITER';
  const snapshot = priced(jobId, 10);
  snapshot.documents = [{ id: 'doc-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'abc' }];
  await memory.store.saveRecord(record(snapshot, {
    baseRevision: 4,
    localRevision: 4,
    pending: null,
    saveState: 'synced',
    writerId: 'tab-b',
    expectedStoredRevision: 4,
    documentSync: { 'doc-plan': 'server' },
    documentLocal: { 'doc-plan': true },
  }), 'sync');
  const acting = record(snapshot, {
    baseRevision: 4,
    localRevision: 4,
    pending: null,
    saveState: 'synced',
    writerId: 'tab-a',
    expectedStoredRevision: 4,
    documentSync: { 'doc-plan': 'server' },
    documentLocal: { 'doc-plan': true },
  });
  const saved = await removeSavedDocument(acting, 'doc-plan');
  assert.equal(saved.writerId, 'tab-a');
  assert.equal(saved.snapshot.documents.some((item) => item.id === 'doc-plan'), false);
  assert.equal((await memory.store.loadRecord(jobId))?.writerId, 'tab-a');
});

function fakeDraftApi(server: { job: ServerJob }, sentBases: number[]) {
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { opId: string; baseRevision: number; snapshot: JobSnapshot };
    sentBases.push(body.baseRevision);
    const { job, result } = submitSnapshot(server.job, body, canonicalJson(body.snapshot));
    server.job = job;
    return jsonResponse(result.status === 'conflict' ? 409 : 200, result);
  };
}

async function twoTabCollision(jobId: string) {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const start = priced(jobId, 10);
  const server = { job: { ...createServerJob(start), revision: 4 } };
  const sentBases: number[] = [];
  fakeDraftApi(server, sentBases);
  await memory.store.saveRecord(record(start, { saveState: 'synced', baseRevision: 4, localRevision: 4, writerId: 'tab-a' }), 'sync');
  const tabA = { ...(await memory.store.loadRecord(jobId))!, writerId: 'tab-a' };
  const tabB = { ...(await memory.store.loadRecord(jobId))!, writerId: 'tab-b' };

  await persistRecord(withLocalSnapshot(tabA, priced(jobId, 21)));
  const syncedA = await flushJob(jobId);
  assert.equal(syncedA?.saveState, 'synced');
  assert.equal(syncedA?.baseRevision, 5);
  assert.equal(server.job.revision, 5);

  const collided = await persistRecord(withLocalSnapshot(tabB, priced(jobId, 33)));
  assert.ok(collided.tabNotice);
  assert.equal(collided.baseRevision, 4);
  assert.equal(collided.tabNotice.baseRevision, 5);
  assert.equal(recoveryPanel(collided)?.keepLabel, "Keep this tab's copy");
  sentBases.length = 0;
  return { memory, server, sentBases, collided };
}

async function keepThisTab(collided: LocalRecord) {
  const compared = collided.tabNotice!.localRevision;
  return persistRecord({ ...keepTabCopy(collided), expectedStoredRevision: compared }, 'resolution');
}

test("Keep this tab's copy after the other tab synced saves in one step without a second conflict", async () => {
  const jobId = 'SYN-KEEP-TAB-1';
  const { server, sentBases, collided } = await twoTabCollision(jobId);
  const kept = await keepThisTab(collided);
  assert.equal(kept.stored, true);
  assert.equal(kept.tabNotice, null);
  assert.equal(kept.baseRevision, 5);

  const settled = await flushJob(jobId);
  assert.deepEqual(sentBases, [5]);
  assert.equal(settled?.conflict, null);
  assert.equal(settled?.saveState, 'synced');
  assert.equal(settled?.baseRevision, 6);
  assert.equal(recoveryPanel(settled!), null);
  assert.match(saveStatusText(settled!), /Synced to the local API, revision 6/);
  assert.equal(server.job.revision, 6);
  assert.equal(quantityOf(server.job.snapshot), 33);
});

test("Keep this tab's copy still raises an API conflict when the API moved past the compared revision", async () => {
  const jobId = 'SYN-KEEP-TAB-2';
  const { server, sentBases, collided } = await twoTabCollision(jobId);
  const elsewhere = priced(jobId, 44);
  server.job = submitSnapshot(server.job, { opId: 'op-elsewhere', baseRevision: 5, snapshot: elsewhere }, canonicalJson(elsewhere)).job;
  assert.equal(server.job.revision, 6);

  await keepThisTab(collided);
  const settled = await flushJob(jobId);
  assert.deepEqual(sentBases, [5]);
  assert.equal(settled?.saveState, 'conflict');
  assert.equal(settled?.conflict?.serverRevision, 6);
  assert.equal(quantityOf(settled!.conflict!.serverSnapshot), 44);
  assert.equal(quantityOf(settled!.snapshot), 33);
  assert.equal(recoveryPanel(settled!)?.mode, 'api');
  assert.equal(server.job.revision, 6);
  assert.equal(quantityOf(server.job.snapshot), 44);
});

async function apiCopyConflict(jobId: string) {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const mine = priced(jobId, 14);
  const compared = priced(jobId, 10);
  const conflicted = record(mine, {
    localRevision: 3,
    baseRevision: 1,
    pending: { opId: 'op-mine', snapshot: mine, submitted: true },
    conflict: { serverRevision: 2, serverSnapshot: compared },
    saveState: 'conflict',
    writerId: 'tab-a',
  });
  await memory.store.saveRecord(conflicted, 'sync');
  const live = { ...(await memory.store.loadRecord(jobId))!, writerId: 'tab-a' };
  return { memory, live };
}

function serveJob(revision: number, snapshot: JobSnapshot, urls: string[]) {
  globalThis.fetch = async (url, init) => {
    urls.push(`${init?.method ?? 'GET'} ${String(url)}`);
    return jsonResponse(200, { revision, snapshot, operations: {}, history: [] });
  };
}

test('Use the API copy adopts the compared copy only after the API confirms the same revision', async () => {
  const jobId = 'SYN-API-SAME';
  const { memory, live } = await apiCopyConflict(jobId);
  const urls: string[] = [];
  serveJob(2, priced(jobId, 10), urls);
  const result = await adoptLatestApiCopy(live);
  assert.deepEqual(urls, [`GET /api/jobs/${jobId}`]);
  assert.equal(result.status, 'adopted');
  const reloaded = await memory.store.loadRecord(jobId);
  assert.equal(reloaded?.conflict, null);
  assert.equal(reloaded?.pending, null);
  assert.equal(reloaded?.baseRevision, 2);
  assert.equal(reloaded?.saveState, 'synced');
  assert.equal(quantityOf(reloaded!.snapshot), 10);
  assert.match(saveStatusText(result.record), /Synced to the local API, revision 2/);
  assert.equal(canPinPreview(result.record, false), true);
});

test('Use the API copy shows the newer API revision instead of installing the outdated compared copy', async () => {
  const jobId = 'SYN-API-MOVED';
  const { memory, live } = await apiCopyConflict(jobId);
  const urls: string[] = [];
  serveJob(4, priced(jobId, 40), urls);
  const result = await adoptLatestApiCopy(live);
  assert.equal(result.status, 'refreshed');
  const reloaded = await memory.store.loadRecord(jobId);
  assert.equal(reloaded?.saveState, 'conflict');
  assert.equal(reloaded?.conflict?.serverRevision, 4);
  assert.equal(quantityOf(reloaded!.conflict!.serverSnapshot), 40);
  assert.equal(quantityOf(reloaded!.snapshot), 14, 'this browser keeps its own copy');
  assert.equal(reloaded?.baseRevision, 1);
  assert.doesNotMatch(saveStatusText(result.record), /Synced to the local API/);
  assert.match(saveStatusText(result.record), /revision 4/);
  assert.equal(canPinPreview(result.record, false), false);
  assert.equal(recoveryPanel(result.record)?.otherLabel, 'Use the API copy');
  assert.match(snapshotDifferences(result.record.snapshot, recoveryPanel(result.record)!.other).join(' '), /this tab has 14, the other copy has 40/);

  const again = await adoptLatestApiCopy({ ...reloaded!, writerId: 'tab-a' });
  assert.equal(again.status, 'adopted');
  const settled = await memory.store.loadRecord(jobId);
  assert.equal(settled?.baseRevision, 4);
  assert.equal(settled?.saveState, 'synced');
  assert.equal(quantityOf(settled!.snapshot), 40);
});

test('Use the API copy changes nothing when the API cannot be reached or does not answer', async () => {
  const jobId = 'SYN-API-DOWN';
  const { memory, live } = await apiCopyConflict(jobId);
  const before = await memory.store.loadRecord(jobId);
  globalThis.fetch = async () => {
    throw new TypeError('fetch failed');
  };
  const down = await adoptLatestApiCopy(live);
  assert.equal(down.status, 'unavailable');
  assert.equal(down.status === 'unavailable' ? down.reason : '', 'unreachable');
  assert.equal(down.record.conflict?.serverRevision, 2);
  assert.notEqual(down.record.saveState, 'synced');
  assert.equal(canPinPreview(down.record, false), false);
  assert.throws(() => pinSavedRevision(down.record, template));
  assert.deepEqual(await memory.store.loadRecord(jobId), before);

  globalThis.fetch = async () => jsonResponse(404, { error: 'unknown_job' });
  const missing = await adoptLatestApiCopy(live);
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.status === 'unavailable' ? missing.reason : '', 'rejected');
  assert.equal(canPinPreview(missing.record, false), false);
  assert.deepEqual(await memory.store.loadRecord(jobId), before);
});

test("a lost create response from a later attempt is still recognized as this browser's own create", async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-LOST-CREATE-2';
  const snapshotA = { ...priced(jobId, 10), customerName: 'Synthetic A' };
  await memory.store.saveRecord(record(snapshotA, { baseRevision: null, localRevision: 1, saveState: 'local' }), 'sync');
  let serverCopy: JobSnapshot | null = null;
  const creates: string[] = [];
  const submitted: JobSnapshot[] = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { snapshot: JobSnapshot; opId?: string; baseRevision?: number };
    if (String(url).endsWith('/api/jobs')) {
      creates.push(body.snapshot.customerName);
      if (creates.length === 1) throw new TypeError('fetch failed');
      if (creates.length === 2) {
        serverCopy = body.snapshot;
        throw new TypeError('response lost');
      }
      return jsonResponse(200, { created: false, revision: 1, snapshot: serverCopy });
    }
    submitted.push(body.snapshot);
    return jsonResponse(200, {
      status: 'accepted',
      opId: body.opId,
      baseRevision: body.baseRevision,
      revision: 2,
      contentHash: 'c',
      stable: true,
    });
  };
  const first = await flushJob(jobId);
  assert.equal(first?.saveState, 'offline');
  await persistRecord(withLocalSnapshot(first!, { ...first!.snapshot, customerName: 'Synthetic B' }));
  const second = await flushJob(jobId);
  assert.equal(second?.saveState, 'offline');
  assert.equal(second?.conflict, null);
  await persistRecord(withLocalSnapshot(second!, { ...second!.snapshot, customerName: 'Synthetic C' }));
  const done = await flushJob(jobId);
  assert.deepEqual(creates, ['Synthetic A', 'Synthetic B', 'Synthetic C']);
  assert.equal(done?.conflict, null);
  assert.equal(done?.snapshot.customerName, 'Synthetic C');
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]?.customerName, 'Synthetic C');
  assert.equal(done?.baseRevision, 2);
  assert.equal(done?.pending, null);
  assert.equal(done?.createOrigin, null);
});

test("a document removal over another tab's newer copy shows the other-tab recovery, not a browser save failure", async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-REMOVE-STALE';
  const snapshot = priced(jobId, 10);
  snapshot.documents = [{ id: 'doc-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'abc' }];
  const shared = {
    pending: null,
    saveState: 'synced' as const,
    documentSync: { 'doc-plan': 'server' as const },
    documentLocal: { 'doc-plan': true as const },
  };
  const otherTab = priced(jobId, 25);
  otherTab.documents = snapshot.documents;
  await memory.store.saveRecord(record(otherTab, { ...shared, baseRevision: 5, localRevision: 6, writerId: 'tab-b', expectedStoredRevision: 6 }), 'sync');
  const acting = record(snapshot, { ...shared, baseRevision: 4, localRevision: 4, writerId: 'tab-a', expectedStoredRevision: 4 });
  const saved = await removeSavedDocument(acting, 'doc-plan');
  assert.equal(documentRemovalResult(saved, 'doc-plan'), 'other_tab');
  assert.ok(saved.tabNotice);
  assert.equal(recoveryPanel(saved)?.mode, 'tab');
  assert.equal(quantityOf(recoveryPanel(saved)!.other), 25);
  assert.equal(saved.snapshot.documents.length, 0, 'this tab still shows its removal until the user chooses');
  assert.doesNotMatch(saveStatusText(saved), /could not store/);
  const stored = await memory.store.loadRecord(jobId);
  assert.equal(quantityOf(stored!.snapshot), 25);
  assert.equal(stored?.snapshot.documents.length, 1);

  memory.setFailSaves(true);
  const failed = await removeSavedDocument(acting, 'doc-plan');
  memory.setFailSaves(false);
  assert.equal(documentRemovalResult(failed, 'doc-plan'), 'not_saved');
});

test('a lost create recovered at a later server revision is a conflict, not a rebase', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-LOST-CREATE-REV3';
  const original = priced(jobId, 10);
  await memory.store.saveRecord(record(original, { baseRevision: null, localRevision: 1, saveState: 'local' }), 'sync');
  let creates = 0;
  let origin: JobSnapshot | null = null;
  const writes: string[] = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { snapshot?: JobSnapshot };
    if (String(url).endsWith('/api/jobs')) {
      creates += 1;
      if (creates === 1) {
        origin = body.snapshot ?? null;
        throw new TypeError('response lost');
      }
      // Another browser changed 10 to 12 (revision 2) and back to 10 (revision 3).
      return jsonResponse(200, { created: false, revision: 3, snapshot: origin });
    }
    writes.push(String(url));
    return jsonResponse(500, { error: 'unexpected_write' });
  };
  const lost = await flushJob(jobId);
  assert.equal(lost?.saveState, 'offline');
  await persistRecord(withLocalSnapshot(lost!, priced(jobId, 15)));
  const done = await flushJob(jobId);
  assert.equal(creates, 2);
  assert.deepEqual(writes, [], 'nothing is submitted over revision 3');
  assert.equal(done?.saveState, 'conflict');
  assert.equal(done?.conflict?.serverRevision, 3);
  assert.equal(quantityOf(done!.conflict!.serverSnapshot), 10);
  assert.equal(quantityOf(done!.snapshot), 15, 'this browser keeps its own copy');
  assert.notEqual(done?.baseRevision, 3);
});

test('Use the API copy ignores a repeat click while the API is being read', async () => {
  const jobId = 'SYN-API-TWICE';
  const { memory, live } = await apiCopyConflict(jobId);
  const urls: string[] = [];
  let release: () => void = () => undefined;
  globalThis.fetch = async (url, init) => {
    urls.push(`${init?.method ?? 'GET'} ${String(url)}`);
    await new Promise<void>((resolve) => { release = resolve; });
    return jsonResponse(200, { revision: 2, snapshot: priced(jobId, 10), operations: {}, history: [] });
  };
  const first = adoptLatestApiCopy(live);
  const second = await adoptLatestApiCopy(live);
  assert.equal(second.status, 'busy');
  assert.equal(second.record, live);
  await waitFor('get', () => urls.length === 1);
  release();
  const done = await first;
  assert.equal(done.status, 'adopted');
  assert.deepEqual(urls, [`GET /api/jobs/${jobId}`]);
  const reloaded = await memory.store.loadRecord(jobId);
  assert.equal(reloaded?.tabNotice ?? null, null, 'no other tab is reported');
  assert.equal(reloaded?.saveState, 'synced');
  serveJob(2, priced(jobId, 10), urls);
  assert.notEqual((await adoptLatestApiCopy({ ...reloaded!, conflict: live.conflict })).status, 'busy', 'the guard clears after the check');
});

test('an edit made while Use the API copy is checking is kept and compared again, not shown as another tab', async () => {
  const jobId = 'SYN-API-EDIT';
  const { memory, live } = await apiCopyConflict(jobId);
  let release: () => void = () => undefined;
  let requested = false;
  globalThis.fetch = async () => {
    requested = true;
    await new Promise<void>((resolve) => { release = resolve; });
    return jsonResponse(200, { revision: 3, snapshot: priced(jobId, 30), operations: {}, history: [] });
  };
  const pending = adoptLatestApiCopy(live);
  await waitFor('get', () => requested);
  const edited = await persistRecord(withLocalSnapshot(live, priced(jobId, 21)));
  assert.equal(edited.stored, true);
  release();
  const result = await pending;
  assert.equal(result.status, 'edited');
  assert.equal(result.record.tabNotice ?? null, null);
  assert.equal(quantityOf(result.record.snapshot), 21);
  assert.equal(result.record.saveState, 'conflict');
  assert.equal(result.record.conflict?.serverRevision, 3);
  assert.equal(quantityOf(result.record.conflict!.serverSnapshot), 30);
  const stored = await memory.store.loadRecord(jobId);
  assert.equal(quantityOf(stored!.snapshot), 21, 'the edit stays stored');
  assert.equal(stored?.tabNotice ?? null, null);
  assert.notEqual(stored?.saveState, 'synced');
});

test('the live-record check after the API answers only steps in when the stored record moved', () => {
  const jobId = 'SYN-API-LIVE';
  const captured = record(priced(jobId, 14), { localRevision: 3, conflict: { serverRevision: 2, serverSnapshot: priced(jobId, 10) }, saveState: 'conflict' });
  const server = { revision: 3, snapshot: priced(jobId, 30) };
  assert.equal(liveRecordAfterApiCheck(captured, null, server), null);
  assert.equal(liveRecordAfterApiCheck(captured, captured, server), null);
  const moved = withLocalSnapshot(captured, priced(jobId, 21));
  const kept = liveRecordAfterApiCheck(captured, moved, server);
  assert.equal(quantityOf(kept!.snapshot), 21);
  assert.equal(kept?.conflict?.serverRevision, 3);
  const resolved = { ...moved, conflict: null, saveState: 'synced' as const };
  assert.equal(liveRecordAfterApiCheck(captured, resolved, server), resolved);
});

test('a create answered with job_exists compares the saved job instead of failing the sync', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-CREATE-EXISTS';
  const mine = priced(jobId, 10);
  await memory.store.saveRecord(record(mine, { baseRevision: null, localRevision: 1, saveState: 'local' }), 'sync');
  const theirs = priced(jobId, 12);
  const sent: JobSnapshot[] = [];
  globalThis.fetch = async (_url, init) => {
    sent.push((JSON.parse(String(init?.body)) as { snapshot: JobSnapshot }).snapshot);
    return jsonResponse(409, { error: 'job_exists', created: false, revision: 3, snapshot: theirs });
  };
  const done = await flushJob(jobId);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]?.documents, []);
  assert.equal(done?.conflict?.serverRevision, 3);
  assert.equal(quantityOf(done!.conflict!.serverSnapshot), 12);
  assert.equal(quantityOf(done!.snapshot), 10);
  assert.equal(done?.syncError, undefined);
});

/** A fake local API: GET reads the server job, POST is the app's sync write. */
function fakeJobApi(server: { job: ServerJob }) {
  globalThis.fetch = async (_url, init) => {
    if (!init?.method || init.method === 'GET') return jsonResponse(200, { revision: server.job.revision, snapshot: server.job.snapshot });
    const body = JSON.parse(String(init.body)) as { opId: string; baseRevision: number; snapshot: JobSnapshot };
    const { job, result } = submitSnapshot(server.job, body, canonicalJson(body.snapshot));
    server.job = job;
    return jsonResponse(result.status === 'conflict' ? 409 : 200, result);
  };
}

function agentWroteRevision5(jobId: string, start: JobSnapshot) {
  const server = { job: { ...createServerJob(start), revision: 4 } };
  server.job = submitSnapshot(server.job, { opId: 'agent-write', baseRevision: 4, snapshot: priced(jobId, 50) }, 'agent-hash').job;
  assert.equal(server.job.revision, 5);
  return server;
}

test('an edit that commits inside the refresh window is kept, and its sync meets the agent write as a conflict', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  const jobId = 'SYN-REFRESH-RACE';
  const start = priced(jobId, 10);
  // The browser is synced at API revision 4; an agent has since saved revision 5.
  const server = agentWroteRevision5(jobId, start);
  fakeJobApi(server);
  await memory.store.saveRecord(record(start, { saveState: 'synced', baseRevision: 4, localRevision: 4 }), 'sync');

  // The person's edit commits after the refresh has inspected the stored record, just before the refresh saves.
  let editedInWindow = false;
  useJobStorage({
    ...memory.store,
    async saveRecord(next, purpose) {
      if (next.baseRevision === 5 && next.pending == null && !editedInWindow) {
        editedInWindow = true;
        const stored = await memory.store.loadRecord(jobId);
        const edited = await persistRecord(withLocalSnapshot(stored!, priced(jobId, 21)));
        assert.equal(edited.stored, true);
      }
      return memory.store.saveRecord(next, purpose);
    },
  });

  const refreshed = await refreshFromApi(jobId);
  assert.equal(editedInWindow, true);
  assert.equal(refreshed.status, 'skipped', 'the refresh is dropped, not merged over the edit');
  const kept = await memory.store.loadRecord(jobId);
  assert.equal(quantityOf(kept!.snapshot), 21);
  assert.equal(kept?.baseRevision, 4, 'the edit stays on the base it was made on');
  assert.ok(kept?.pending);

  // The next sync does not silently revert the agent's write: it is a conflict showing both copies.
  const synced = await flushJob(jobId);
  assert.equal(server.job.revision, 5);
  assert.equal(quantityOf(server.job.snapshot), 50);
  assert.equal(synced?.conflict?.serverRevision, 5);
  assert.equal(quantityOf(synced!.conflict!.serverSnapshot), 50);
  assert.equal(quantityOf(synced!.snapshot), 21);
});

test('edits typed while a refresh is saved are never moved onto the newer API revision, even with a further edit', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  const jobId = 'SYN-REFRESH-AHEAD';
  const start = priced(jobId, 10);
  // The browser is synced at API revision 4; an agent has since saved revision 5.
  const server = agentWroteRevision5(jobId, start);
  fakeJobApi(server);
  await memory.store.saveRecord(record(start, { saveState: 'synced', baseRevision: 4, localRevision: 4, writerId: 'tab-a' }), 'sync');

  // As the Job screen: each edit is shown at once and its browser save is queued. Here two edits are typed while the
  // refresh is being saved, so their saves run only after the refresh's store transaction.
  let screen = (await memory.store.loadRecord(jobId))!;
  let refreshStored: () => void = () => undefined;
  const refreshSaved = new Promise<void>((resolve) => {
    refreshStored = resolve;
  });
  const edits: Array<Promise<LocalRecord>> = [];
  const edit = (quantity: number) => {
    screen = withLocalSnapshot(screen, priced(jobId, quantity));
    edits.push(persistRecord(screen));
  };
  useJobStorage({
    ...memory.store,
    async saveRecord(next, purpose) {
      if (purpose === 'refresh') {
        edit(21);
        edit(22);
        const outcome = await memory.store.saveRecord(next, purpose);
        refreshStored();
        return outcome;
      }
      if (purpose === 'edit') await refreshSaved;
      return memory.store.saveRecord(next, purpose);
    },
  });

  const refreshed = await refreshFromApi(jobId);
  assert.equal(refreshed.status, 'refreshed');
  assert.equal(screen.localRevision, 6, 'the screen is two local edits ahead of the stored record it read');
  // The refresh result lands while those edits' saves are still queued.
  screen = recordAfterApiRefresh(screen, refreshed, false);
  assert.equal(quantityOf(screen.snapshot), 22, 'the on-screen edit is kept');
  assert.equal(screen.baseRevision, 4, 'the on-screen edit stays on the base it was made on');
  // A further edit before the queued saves resolve.
  edit(23);
  const results = await Promise.all(edits);
  for (const result of results) assert.ok(result.tabNotice, 'every edit made on the older copy is refused as stale and keeps the recovery notice');

  // Nothing made on the older copy reaches the API: the agent's revision 5 is not overwritten.
  const synced = await flushJob(jobId);
  assert.equal(server.job.revision, 5);
  assert.equal(quantityOf(server.job.snapshot), 50);
  assert.equal(synced?.baseRevision, 5);
  assert.equal(quantityOf(synced!.snapshot), 50);
});

test('typed input held on screen when a refresh result lands keeps the screen, so the text is not pruned', () => {
  const jobId = 'SYN-REFRESH-TYPED';
  const shown = record(priced(jobId, 10), { saveState: 'synced', baseRevision: 4, localRevision: 4 });
  const stored = record(priced(jobId, 50), { saveState: 'synced', baseRevision: 5, localRevision: 5 });
  assert.equal(recordAfterApiRefresh(shown, { status: 'refreshed', record: stored }, true), shown);
  assert.equal(recordAfterApiRefresh(shown, { status: 'refreshed', record: stored }, false).baseRevision, 5);
});

test('a refresh with no edit in the window still loads the newer API revision', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-REFRESH-CLEAN';
  const start = priced(jobId, 10);
  fakeJobApi(agentWroteRevision5(jobId, start));
  await memory.store.saveRecord(record(start, { saveState: 'synced', baseRevision: 4, localRevision: 4 }), 'sync');
  const refreshed = await refreshFromApi(jobId);
  assert.equal(refreshed.status, 'refreshed');
  assert.equal(refreshed.record?.baseRevision, 5);
  assert.equal(quantityOf((await memory.store.loadRecord(jobId))!.snapshot), 50);
});

test('a 409 details_required refusal releases the frozen copy, so restoring the field syncs cleanly', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-DETAILS-409';
  const start = priced(jobId, 10);
  const server = { job: { ...createServerJob(start), revision: 4 } };
  // The site address was cleared to retype it, and that copy was frozen as sent.
  const blank = { ...start, siteLabel: '' };
  await memory.store.saveRecord(record(blank, {
    pending: { opId: 'op-blank', snapshot: blank, submitted: true },
    saveState: 'local',
    localRevision: 5,
  }), 'sync');
  const sent: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { opId: string; baseRevision: number; snapshot: JobSnapshot };
    sent.push(body.opId);
    if (body.snapshot.siteLabel === '') {
      return jsonResponse(409, { error: 'details_required', code: 'details_required', reason: 'Add the customer name and site address before you attach documents.' });
    }
    const { job, result } = submitSnapshot(server.job, body, canonicalJson(body.snapshot));
    server.job = job;
    return jsonResponse(result.status === 'conflict' ? 409 : 200, result);
  };
  const refused = await flushJob(jobId);
  assert.equal(refused?.saveState, 'offline');
  assert.equal(refused?.syncError, 'rejected');
  assert.equal(refused?.conflict, null);
  assert.equal(refused?.pending?.submitted, false, 'the refused copy is no longer frozen');
  assert.notEqual(refused?.pending?.opId, 'op-blank');
  assert.equal(server.job.revision, 4);

  // The person restores the address; that edit replaces the refused copy and syncs under the new op ID.
  const stored = await memory.store.loadRecord(jobId);
  await persistRecord(withLocalSnapshot(stored!, { ...stored!.snapshot, siteLabel: '100 Synthetic Street' }));
  const fixed = await flushJob(jobId);
  assert.equal(fixed?.saveState, 'synced');
  assert.equal(fixed?.baseRevision, 5);
  assert.equal(server.job.snapshot.siteLabel, '100 Synthetic Street');
  assert.deepEqual(sent.filter((opId) => opId === 'op-blank'), ['op-blank'], 'the refused copy is not resent');
});

test('a sync write holding a number JSON cannot carry is refused unsent, never saved as null', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-NON-FINITE';
  const start = priced(jobId, 10);
  const draft = readEstimateDraft(start.draft!);
  const broken = { ...start, draft: { ...draft, lines: draft.lines.map((line) => line.lineId === 'materials' ? { ...line, quantityThousandths: Infinity } : line) } };
  await memory.store.saveRecord(record(broken, {
    pending: { opId: 'op-non-finite', snapshot: broken, submitted: false },
    saveState: 'local',
    localRevision: 5,
  }), 'sync');
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return jsonResponse(500, {});
  };
  const refused = await flushJob(jobId);
  assert.equal(requests, 0, 'nothing is sent');
  assert.equal(refused?.saveState, 'offline');
  assert.equal(refused?.syncError, 'rejected');
  assert.equal(quantityOf(refused!.snapshot), Infinity, 'the browser copy is kept as it is');
});

test('only revision conflicts stay on the conflict path; other 409 refusals are content refusals', () => {
  assert.equal(isContentRefusal(409, { error: 'details_required', code: 'details_required' }), true);
  assert.equal(isContentRefusal(409, { error: 'document_id_exists', code: 'document_id_exists' }), true);
  assert.equal(isContentRefusal(409, { error: 'stale_base_revision', code: 'stale_base_revision' }), false);
  assert.equal(isContentRefusal(409, { status: 'conflict', reason: 'stale_base_revision' }), false);
  assert.equal(isContentRefusal(409, { status: 'rejected', reason: 'op_id_content_mismatch' }), false);
  assert.equal(isContentRefusal(400, { error: 'invalid_snapshot' }), true);
  assert.equal(isContentRefusal(413, { error: 'payload_too_large' }), true);
  assert.equal(isContentRefusal(503, { error: 'store_damaged' }), false);
});

/** Collects every message sent on a BroadcastChannel, as the other tabs would hear them. */
function captureBroadcasts() {
  const heard: Array<{ name: string; data: { localRevision?: number; baseRevision?: number | null; writerId?: string } }> = [];
  const previous = globalThis.BroadcastChannel;
  class FakeChannel {
    name: string;
    constructor(name: string) {
      this.name = name;
    }
    postMessage(data: { localRevision?: number; baseRevision?: number | null; writerId?: string }) {
      heard.push({ name: this.name, data: structuredClone(data) });
    }
    close() {}
  }
  globalThis.BroadcastChannel = FakeChannel as unknown as typeof BroadcastChannel;
  return { heard, restore: () => { globalThis.BroadcastChannel = previous; } };
}

test('overlapping saves, recovery and broadcasts stay with the job that started them', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const first = 'SYN-FLUSH-A';
  const second = 'SYN-FLUSH-B';
  for (const [jobId, quantity] of [[first, 17], [second, 29]] as const) {
    const snapshot = priced(jobId, quantity);
    await memory.store.saveRecord(record(snapshot, {
      pending: { opId: `op-${jobId}`, snapshot, submitted: false },
    }), 'sync');
  }

  const realFetch = globalThis.fetch;
  const answer = new Map<string, (response: Response) => void>();
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { snapshot: JobSnapshot };
    return new Promise<Response>((resolve) => answer.set(body.snapshot.jobId, resolve));
  };
  const channels = captureBroadcasts();
  const progressA: LocalRecord[] = [];
  const progressB: LocalRecord[] = [];
  try {
    const a = flushJob(first, (copy) => progressA.push(copy));
    await waitFor('first request', () => answer.has(first));
    const b = flushJob(second, (copy) => progressB.push(copy));
    await waitFor('both requests', () => answer.has(second));
    answer.get(first)!(jsonResponse(409, {
      status: 'conflict', opId: `op-${first}`, baseRevision: 4, serverRevision: 5, prior: priced(first, 101),
    }));
    const conflict = await a;
    answer.get(second)!(jsonResponse(200, {
      status: 'accepted', opId: `op-${second}`, baseRevision: 4, revision: 5, contentHash: 'sample-write', stable: true,
    }));
    const synced = await b;
    assert.equal(quantityOf(conflict!.snapshot), 17);
    assert.equal(quantityOf(conflict!.conflict!.serverSnapshot), 101);
    assert.equal(conflict!.conflict!.serverSnapshot.jobId, first);
    assert.equal(quantityOf(synced!.snapshot), 29);
    assert.equal(synced!.baseRevision, 5);
    assert.equal(synced!.conflict, null);
    assert.deepEqual([...new Set(progressA.map((copy) => copy.snapshot.jobId))], [first]);
    assert.deepEqual([...new Set(progressB.map((copy) => copy.snapshot.jobId))], [second]);
    assert.ok(progressA.some((copy) => copy.conflict !== null));
    assert.ok(progressB.some((copy) => copy.baseRevision === 5));
    assert.deepEqual([...new Set(channels.heard.map(({ name }) => name))], [`projects-estimate-${first}`, `projects-estimate-${second}`]);
  } finally {
    globalThis.fetch = realFetch;
    channels.restore();
  }
});

test('a fresh browser opens only the requested API job and leaves an existing device copy in place', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-API-ONLY';
  const snapshot = { ...priced(jobId, 7), documents: [{ id: 'doc-plan', name: 'sample.txt', mediaType: 'text/plain', byteLength: 1, sha256: 'a'.repeat(64) }] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse(200, { revision: 5, snapshot });
  try {
    assert.equal(await loadApiJob('SYN-DIFFERENT', 'tab-A'), 'rejected', 'a different job response cannot populate this address');
    const opened = await loadApiJob(jobId, 'tab-A');
    assert.ok(opened && typeof opened !== 'string');
    assert.deepEqual(opened?.snapshot, snapshot);
    assert.equal(opened?.baseRevision, 5);
    assert.deepEqual(opened?.documentSync, { 'doc-plan': 'server' });
    const pending = await persistRecord(withLocalSnapshot(opened!, { ...snapshot, customerName: 'Sample Local Edit' }));
    assert.deepEqual(await loadApiJob(jobId, 'tab-B'), pending, 'opening the same job in a second tab never replaces the queued edit');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('with two tabs, a refresh in one tab after an agent write reaches the tab that made the last edit', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-TWO-TAB';
  const start = priced(jobId, 10);
  // Tab A made the last edit, synced at revision 4. An agent has since saved revision 5.
  const server = agentWroteRevision5(jobId, start);
  fakeJobApi(server);
  await memory.store.saveRecord(record(start, { saveState: 'synced', baseRevision: 4, localRevision: 4, writerId: 'tab-A' }), 'sync');
  const tabA = (await memory.store.loadRecord(jobId))!;
  assert.equal(tabA.writerId, 'tab-A');
  const channels = captureBroadcasts();
  try {
    // The person focuses tab B, which loads the agent's revision and tells the other tabs as itself.
    const fromB = await refreshFromApi(jobId, { writerId: 'tab-B' });
    assert.equal(fromB.status, 'refreshed');
    assert.equal(fromB.record?.writerId, 'tab-B');
    assert.equal((await memory.store.loadRecord(jobId))?.writerId, 'tab-B');
    const message = channels.heard.at(-1)!;
    assert.equal(message.data.writerId, 'tab-B', 'tab A must not mistake the broadcast for its own');
    assert.notEqual(message.data.writerId, tabA.writerId);
    assert.equal(shouldLoadBroadcast(tabA, message.data.localRevision!, message.data.baseRevision), true);
    assert.equal(adoptTabRecord(tabA, (await memory.store.loadRecord(jobId))!).baseRevision, 5);

    // Even when tab A missed that broadcast, focusing it finds the stored copy already current and adopts it,
    // instead of showing revision 4 as synced.
    const fromA = await refreshFromApi(jobId, { writerId: 'tab-A' });
    assert.equal(fromA.status, 'current');
    const shownA = recordAfterApiRefresh(tabA, fromA);
    assert.equal(shownA.baseRevision, 5);
    assert.equal(quantityOf(shownA.snapshot), 50);
    assert.match(saveStatusText(shownA), /revision 5/);

    // Tab A's next edit is based on the agent's revision: no other-tab notice, and the agent's write is not reverted.
    const edited = await persistRecord({ ...withLocalSnapshot(shownA, priced(jobId, 51)), writerId: 'tab-A' });
    assert.equal(edited.tabNotice, null);
    const synced = await flushJob(jobId);
    assert.equal(synced?.conflict, null);
    assert.equal(synced?.baseRevision, 6);
    assert.equal(quantityOf(server.job.snapshot), 51);
  } finally {
    channels.restore();
  }
});

test('a refresh result never moves a tab with unsynced work or one already showing the newer copy', () => {
  const jobId = 'SYN-REFRESH-SHOWN';
  const stored = record(priced(jobId, 50), { saveState: 'synced', baseRevision: 5, localRevision: 5 });
  const older = record(priced(jobId, 10), { saveState: 'synced', baseRevision: 4, localRevision: 4 });
  assert.equal(recordAfterApiRefresh(older, { status: 'current', record: stored }).baseRevision, 5);
  assert.equal(recordAfterApiRefresh(older, { status: 'unavailable', record: stored }), older);
  const pending = { ...older, pending: { opId: 'op-mine', snapshot: priced(jobId, 11), submitted: false } };
  assert.equal(recordAfterApiRefresh(pending, { status: 'current', record: stored }), pending);
  const unsaved = { ...older, stored: false };
  assert.equal(recordAfterApiRefresh(unsaved, { status: 'current', record: stored }), unsaved);
  assert.equal(recordAfterApiRefresh(older, { status: 'current', record: stored }, true), older, 'typed input holds the screen');
  const same = record(priced(jobId, 50), { saveState: 'synced', baseRevision: 5, localRevision: 5 });
  assert.equal(recordAfterApiRefresh(same, { status: 'current', record: stored }), same);
});

test('typed input that is not in the draft holds the automatic refresh, so the text is never dropped', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-REFRESH-TYPED';
  const start = priced(jobId, 10);
  // An agent sets the manual cost of the same line the person is typing a manual cost for.
  const server = { job: { ...createServerJob(start), revision: 4 } };
  const agentDraft = setManualCost(start.draft!, 'materials', 5000);
  server.job = submitSnapshot(server.job, { opId: 'agent-cost', baseRevision: 4, snapshot: { ...start, draft: agentDraft } }, 'agent-hash').job;
  fakeJobApi(server);
  await memory.store.saveRecord(record(start, { saveState: 'synced', baseRevision: 4, localRevision: 4, writerId: 'tab-A' }), 'sync');
  const shown = (await memory.store.loadRecord(jobId))!;

  // Typed, not applied.
  const typed: PendingEstimateEdits = { quantityFields: {}, manualCostFields: { materials: { text: '12.34', baseline: null } } };
  const holding = () => pendingEditsBlockPreview(typed, template, shown.snapshot.draft!);
  assert.equal(holding(), true);
  const held = await refreshFromApi(jobId, { writerId: 'tab-A', hold: holding });
  assert.equal(held.status, 'skipped');
  assert.equal((await memory.store.loadRecord(jobId))?.baseRevision, 4, 'nothing is stored over the typed text');
  const visible = recordAfterApiRefresh(shown, held, holding());
  assert.equal(visible, shown);
  assert.equal(prunePendingEdits(typed, template, visible.snapshot.draft!), typed, 'the typed text stays');

  // Text typed while the API is being read also holds the refresh before anything is stored.
  let checks = 0;
  const typedDuringRead = await refreshFromApi(jobId, { writerId: 'tab-A', hold: () => (checks += 1) > 1 });
  assert.equal(checks, 2);
  assert.equal(typedDuringRead.status, 'skipped');
  assert.equal((await memory.store.loadRecord(jobId))?.baseRevision, 4);

  // Once the text is applied or cleared, the next refresh loads the agent's revision.
  const loaded = await refreshFromApi(jobId, { writerId: 'tab-A', hold: () => false });
  assert.equal(loaded.status, 'refreshed');
  assert.equal(loaded.record?.baseRevision, 5);
});

/** A fake local API that has lost every job, as after its data folder was wiped, and then stores what it is sent. */
function wipedJobApi() {
  const jobs = new Map<string, ServerJob>();
  const documents = new Map<string, string>();
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const jobId = decodeURIComponent(path.split('/')[3] ?? '');
    if (method === 'POST' && path === '/api/jobs') {
      calls.push('create');
      const snapshot = body.snapshot as JobSnapshot;
      jobs.set(String(body.jobId), createServerJob(snapshot));
      return jsonResponse(200, { created: true, revision: 1, snapshot });
    }
    if (method === 'POST' && path.endsWith('/documents')) {
      const document = body.document as { id: string };
      calls.push(`upload:${document.id}`);
      if (!jobs.has(jobId)) return jsonResponse(404, { error: 'unknown_job' });
      documents.set(`${jobId}/${document.id}`, String(body.bytesBase64));
      return jsonResponse(200, { document, copy: 'server' });
    }
    if (method === 'POST' && path.endsWith('/draft')) {
      calls.push('draft');
      const job = jobs.get(jobId);
      if (!job) return jsonResponse(404, { status: 'rejected', reason: 'unknown_job', opId: body.opId });
      const snapshot = body.snapshot as JobSnapshot;
      const unstored = snapshot.documents.find((document) => !documents.has(`${jobId}/${document.id}`));
      if (unstored) return jsonResponse(400, { error: 'invalid_snapshot', reason: `document ${unstored.id} must match a file already stored on the local API` });
      const { job: next, result } = submitSnapshot(job, body as { opId: string; baseRevision: number; snapshot: JobSnapshot }, canonicalJson(snapshot));
      jobs.set(jobId, next);
      return jsonResponse(result.status === 'conflict' ? 409 : 200, result);
    }
    return jsonResponse(404, { error: 'unknown_job' });
  };
  return { jobs, documents, calls };
}

async function browserJobWithDocuments(memory: ReturnType<typeof createMemoryStore>, jobId: string, newDocument: boolean) {
  const kept = { id: 'doc-kept', name: 'kept-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'a'.repeat(64) };
  const added = { id: 'doc-added', name: 'added-plan.txt', mediaType: 'text/plain', byteLength: 5, sha256: 'b'.repeat(64) };
  const synced = { ...priced(jobId, 10), documents: [kept] };
  const edited = newDocument ? { ...synced, documents: [kept, added] } : { ...synced, customerPhone: '555-0199' };
  await memory.store.saveFile(jobId, kept.id, new TextEncoder().encode('kept').buffer);
  if (newDocument) await memory.store.saveFile(jobId, added.id, new TextEncoder().encode('added').buffer);
  await memory.store.saveRecord(record(edited, {
    baseRevision: 3,
    localRevision: 6,
    pending: { opId: 'op-local', snapshot: edited, submitted: false },
    // The API stored doc-kept before it lost its data; doc-added has never left this browser.
    documentSync: newDocument ? { [kept.id]: 'server', [added.id]: 'browser' } : { [kept.id]: 'server' },
    documentLocal: newDocument ? { [kept.id]: true, [added.id]: true } : { [kept.id]: true },
  }), 'sync');
}

test('a browser job whose new document upload finds the job gone creates it again with every document', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-LOST-UPLOAD';
  await browserJobWithDocuments(memory, jobId, true);
  const api = wipedJobApi();
  const done = await flushJob(jobId);
  assert.equal(done?.syncError, undefined);
  assert.equal(done?.saveState, 'synced');
  assert.equal(done?.pending, null);
  assert.equal(api.calls[0], 'upload:doc-added', 'the new document upload finds the job gone');
  assert.ok(api.calls.includes('create'));
  const job = api.jobs.get(jobId)!;
  assert.deepEqual(job.snapshot.documents.map((document) => document.id), ['doc-kept', 'doc-added']);
  assert.equal(api.documents.has(`${jobId}/doc-kept`), true, 'a document the API had before it lost its data is uploaded again');
  assert.equal(api.documents.has(`${jobId}/doc-added`), true);
  assert.equal(done?.documentSync['doc-kept'], 'server');
  assert.equal(done?.documentSync['doc-added'], 'server');
});

test('a browser job whose sync write finds the job gone uploads its stored documents again before the write', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-LOST-DRAFT';
  await browserJobWithDocuments(memory, jobId, false);
  const api = wipedJobApi();
  const done = await flushJob(jobId);
  assert.equal(done?.syncError, undefined);
  assert.equal(done?.saveState, 'synced');
  assert.equal(api.calls[0], 'draft');
  const job = api.jobs.get(jobId)!;
  assert.equal(job.snapshot.customerPhone, '555-0199');
  assert.deepEqual(job.snapshot.documents.map((document) => document.id), ['doc-kept']);
  assert.equal(api.documents.has(`${jobId}/doc-kept`), true);
  // Nothing is left to sync, so no later write is refused for a missing file.
  assert.equal(recordNeedsSync(done!), false);
});

test('with two tabs, another tab\'s refresh of an agent write never drops this tab\'s unapplied typed input', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const jobId = 'SYN-REFRESH-TWO-TABS';
  const start = priced(jobId, 10);
  // An agent sets the manual cost of the line tab B is typing a manual cost for.
  const server = { job: { ...createServerJob(start), revision: 4 } };
  const agentDraft = setManualCost(start.draft!, 'materials', 5000);
  server.job = submitSnapshot(server.job, { opId: 'agent-cost', baseRevision: 4, snapshot: { ...start, draft: agentDraft } }, 'agent-hash').job;
  fakeJobApi(server);
  await memory.store.saveRecord(record(start, { saveState: 'synced', baseRevision: 4, localRevision: 4, writerId: 'tab-A' }), 'sync');
  const tabB = { ...(await memory.store.loadRecord(jobId))!, writerId: 'tab-B' };

  // Tab B: a manual cost typed, not applied.
  const typed: PendingEstimateEdits = { quantityFields: {}, manualCostFields: { materials: { text: '12.34', baseline: null } } };
  const holding = () => pendingEditsBlockPreview(typed, template, tabB.snapshot.draft!);
  assert.equal(holding(), true);

  // Tab A is focused, has no typed input, refreshes the agent's revision into the browser store and announces it.
  const refreshed = await refreshFromApi(jobId, { writerId: 'tab-A', hold: () => false });
  assert.equal(refreshed.status, 'refreshed');
  const announced = (await memory.store.loadRecord(jobId))!;
  assert.equal(announced.baseRevision, 5);
  assert.equal(shouldLoadBroadcast(tabB, announced.localRevision, announced.baseRevision), true);

  // Adopting it outright would replace B's draft, and the prune would delete the typed text with no notice.
  const adopted = adoptTabRecord(tabB, announced);
  assert.notEqual(adopted, tabB);
  assert.notDeepEqual(prunePendingEdits(typed, template, adopted.snapshot.draft!), typed);

  // Tab B holds the announcement while the text is unapplied: its screen and typed text stay as they are.
  const held = recordAfterTabBroadcast(tabB, announced, holding());
  assert.equal(held, tabB);
  assert.equal(prunePendingEdits(typed, template, held.snapshot.draft!), typed, 'the typed text stays');

  // Once the text is applied or cleared, tab B takes the agent's revision.
  const later = recordAfterTabBroadcast(tabB, announced, false);
  assert.equal(later.baseRevision, 5);
  assert.equal(later.snapshot.draft!.lines.find((line) => line.lineId === 'materials')?.manualCostCents, 5000);
});

/** A browser copy showing the API comparison, over a fake API whose job another writer keeps moving. */
async function keptAgainstMovingApi(jobId: string, browser: JobSnapshot, compared: JobSnapshot, patch: Partial<LocalRecord> = {}) {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const conflicted = record(browser, {
    baseRevision: 2,
    pending: { opId: 'op-before-choice', snapshot: browser, submitted: true },
    conflict: { serverRevision: 3, serverSnapshot: compared },
    saveState: 'conflict',
    writerId: 'tab-a',
    ...patch,
  });
  await memory.store.saveRecord(conflicted, 'sync');
  const before = (await memory.store.loadRecord(jobId))!;
  const moved = { ...compared, siteLabel: '400 Example Road' };
  const sent: Array<{ opId: string; baseRevision: number }> = [];
  let held: (() => Promise<void>) | null = null;
  let uploads = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/documents')) {
      uploads += 1;
      const { document } = JSON.parse(String(init?.body)) as { document: unknown };
      return jsonResponse(200, { document });
    }
    const body = JSON.parse(String(init?.body)) as { opId: string; baseRevision: number; snapshot: JobSnapshot };
    sent.push({ opId: body.opId, baseRevision: body.baseRevision });
    const run = held;
    held = null;
    await run?.();
    return jsonResponse(409, {
      status: 'conflict', reason: 'stale_base_revision', granularity: 'whole-draft', productionChoice: false,
      opId: body.opId, baseRevision: body.baseRevision, serverRevision: 4, prior: moved, attempted: body.snapshot,
    });
  };
  const choose = () => persistRecord(keepBrowserCopy(before), 'resolution');
  return { memory, before, moved, sent, choose, uploads: () => uploads, hold: (run: () => Promise<void>) => { held = run; } };
}

const choiceFacts = ({ snapshot, baseRevision, pending }: LocalRecord) => ({ snapshot, baseRevision, pending });

test('a stale answer to a Keep puts the copy back as it was, including an estimate the choice had carried in', async () => {
  const jobId = 'SYN-KEEP-CARRIED';
  const browser = { ...priced(jobId, 10), draft: null, customerPhone: '555-0142' };
  const fx = await keptAgainstMovingApi(jobId, browser, priced(jobId, 12));
  const kept = await fx.choose();
  assert.equal(quantityOf(kept.snapshot), 12, 'the kept copy carries the compared estimate');
  const seen: LocalRecord[] = [];
  const done = (await flushJob(jobId, (next) => seen.push(next)))!;
  assert.deepEqual(choiceFacts(done), choiceFacts(fx.before));
  assert.deepEqual([done.conflict?.serverRevision, done.conflict?.serverSnapshot.siteLabel, done.saveState], [4, '400 Example Road', 'conflict']);
  assert.deepEqual(choiceFacts((await fx.memory.store.loadRecord(jobId))!), choiceFacts(fx.before));
  assert.deepEqual(choiceFacts(reconcileSyncResult(kept, seen.at(-1)!)), choiceFacts(fx.before), 'the screen hears the same');
  assert.deepEqual(fx.sent, [{ opId: kept.pending!.opId, baseRevision: 3 }]);
  await flushJob(jobId);
  assert.equal(fx.sent.length, 1, 'nothing is sent again without a new choice');
});

test('work typed while a Keep was on its way stays when the Keep is refused, on the base and pending write from before it', async () => {
  const jobId = 'SYN-KEEP-TYPED';
  const fx = await keptAgainstMovingApi(jobId, priced(jobId, 14), priced(jobId, 10));
  const kept = await fx.choose();
  let screen = kept;
  fx.hold(async () => {
    const live = (await fx.memory.store.loadRecord(jobId))!;
    screen = await persistRecord(withLocalSnapshot(live, priced(jobId, 21)));
  });
  const done = (await flushJob(jobId))!;
  for (const copy of [done, reconcileSyncResult(screen, done)]) {
    assert.deepEqual([quantityOf(copy.snapshot), copy.baseRevision, copy.pending?.opId, copy.conflict?.serverRevision, copy.tabNotice],
      [21, 2, 'op-before-choice', 4, null]);
  }
});

test('a value typed and then typed back while a Keep was on its way is the one that stays', async () => {
  const jobId = 'SYN-KEEP-TYPED-BACK';
  const fx = await keptAgainstMovingApi(jobId, priced(jobId, 14), priced(jobId, 10));
  const kept = await fx.choose();
  const first = await persistRecord(withLocalSnapshot(kept, priced(jobId, 21)));
  const done = (await flushJob(jobId))!;
  const back = withLocalSnapshot(first, priced(jobId, 14));
  assert.equal(quantityOf(reconcileSyncResult(back, done).snapshot), 14);
  assert.equal(quantityOf((await persistRecord(back)).snapshot), 14);
});

test('an edit from a screen that has not heard the refusal joins the restored copy, not a second tab warning', async () => {
  const jobId = 'SYN-KEEP-UNHEARD';
  const fx = await keptAgainstMovingApi(jobId, priced(jobId, 14), priced(jobId, 10));
  const kept = await fx.choose();
  const done = (await flushJob(jobId))!;
  // The screen still shows the kept copy: its edit is saved, and the flush result reaches it afterwards.
  const typed = withLocalSnapshot(kept, priced(jobId, 22));
  assert.deepEqual([quantityOf(reconcileSyncResult(typed, done).snapshot), reconcileSyncResult(typed, done).baseRevision], [22, 2]);
  const saved = await persistRecord(typed);
  assert.deepEqual([quantityOf(saved.snapshot), saved.baseRevision, saved.pending?.opId, saved.conflict?.serverRevision, saved.tabNotice, saved.stored],
    [22, 2, 'op-before-choice', 4, null, true]);
});

test('a second tab still holding the unanswered Keep cannot write it back over the refusal', async () => {
  const jobId = 'SYN-KEEP-SECOND-TAB';
  const fx = await keptAgainstMovingApi(jobId, priced(jobId, 14), priced(jobId, 10));
  const kept = await fx.choose();
  await flushJob(jobId);
  // The other tab loaded the kept copy before the refusal and now marks its own send of it.
  await saveSyncRecord({ ...kept, pending: { ...kept.pending!, submitted: true } });
  assert.deepEqual(choiceFacts((await fx.memory.store.loadRecord(jobId))!), choiceFacts(fx.before));
  // That tab's send was already under way from the copy it had read: it stops at the refusal and posts nothing.
  const load = fx.memory.store.loadRecord;
  let stale = 3;
  fx.memory.store.loadRecord = async (id) => stale-- > 0 ? structuredClone(kept) : load(id);
  await flushJob(jobId);
  fx.memory.store.loadRecord = load;
  assert.deepEqual([fx.sent.length, choiceFacts((await load(jobId))!)], [1, choiceFacts(fx.before)]);
  // A different tab's own edit on the kept copy is still the two-tab choice, never merged.
  const other = await persistRecord(withLocalSnapshot({ ...kept, writerId: 'tab-b' }, priced(jobId, 30)));
  assert.equal(quantityOf(other.snapshot), 30);
  assert.ok(other.tabNotice);
});

test('a refused Keep leaves a waiting file attached, with its bytes in this browser', async () => {
  const jobId = 'SYN-KEEP-FILE';
  const document = { id: 'doc-waiting', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'ab'.repeat(32) };
  const fx = await keptAgainstMovingApi(jobId, { ...priced(jobId, 14), documents: [document] }, priced(jobId, 10), {
    documentSync: { [document.id]: 'browser' }, documentLocal: { [document.id]: true },
  });
  await fx.memory.store.saveFile(jobId, document.id, new TextEncoder().encode('plan').buffer);
  await fx.choose();
  const done = (await flushJob(jobId))!;
  assert.deepEqual(choiceFacts(done), choiceFacts(fx.before));
  assert.equal(done.documentLocal[document.id], true);
  assert.ok(await fx.memory.store.loadFile(jobId, document.id));
  assert.equal(fx.uploads(), 1);
});
