/**
 * Loading the app on the Preview tab after an agent's write: the packet shown is the newer saved revision. The page
 * reads the API once on load; the visit pins only after that read has settled.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { legacyEstimateForTest } from '../estimate/compatibility-fixture.ts';
import { deriveDraft, freezeTemplate, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { normalizeRecord } from '../jobs/browser-store.ts';
import { createMemoryStore } from '../jobs/memory-store.ts';
import { buildPacket, pinSavedRevision, previewStatusText, type Packet } from '../jobs/packet.ts';
import { recordAfterApiRefresh } from '../jobs/reconcile.ts';
import { adoptOrConflict, readEstimateSnapshot, snapshotDifferences, type JobSnapshot, type LocalRecord } from '../jobs/revision.ts';
import { refreshFromApi, resetSyncForTests, useJobStorage } from '../jobs/sync.ts';
import { fetchPreviewPin, previewPinMatches, previewPinStep } from './preview-pin.ts';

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

function saved(revision: number, quantity: number): LocalRecord {
  return {
    snapshot: priced(quantity), baseRevision: revision, pending: null, conflict: null, tabNotice: null, saveState: 'synced',
    documentSync: {}, documentLocal: {}, pinnedPreview: null, localRevision: revision, stored: true, browserSaveError: false,
  };
}

function packetAnswer(packet: Packet, result = { jobId: packet.jobId, revision: packet.revision }) {
  return Response.json({ ok: true, operation: 'preview.read', result: { ...result, packet } });
}

test('loading on Preview after an agent write waits for the load refresh, then pins the newer revision', async () => {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  // The browser is synced at revision 4 and its Preview already holds revision 4 (the usual state after a visit).
  const synced = saved(4, 10);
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
  const apiPacket = { ...buildPacket(priced(50), 5, template), contract: {
    wording: 'Synthetic wording returned by the local API.', signerName: '', signerTitle: '', terms: null,
  } };
  const result = await fetchPreviewPin(shown, 5, () => true, async (url, init) => {
    assert.equal(url, '/api/operations/preview.read');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), { input: { jobId, revision: 5 }, actor: { kind: 'person' } });
    return packetAnswer(apiPacket);
  });
  assert.equal(result.kind, 'ready');
  const pinned = result.record;
  assert.equal(pinned.pinnedPreview?.revision, 5);
  assert.equal(materials(pinned), 50, 'the packet shows the agent quantity');
  assert.deepEqual(pinned.pinnedPreview?.packet, apiPacket, 'the pin carries the API packet, including its wording and amounts');
  assert.deepEqual(pinned.pinnedPreview?.snapshot, shown.snapshot);
  assert.equal(previewPinStep(pinned, false, true), 'shown');
});

test('a dated working Preview pin cannot stand in for a pre-freeze acceptance at the same revision', async () => {
  const synced = saved(4, 10);
  const historical = buildPacket(synced.snapshot, 4, template);
  const dated = { ...historical, datedSchedule: [{
    phaseId: 'site', name: 'Synthetic phase', tasks: [{
      taskId: 'layout', name: 'Synthetic layout', status: 'tentative' as const, start: '2040-06-04', finish: '2040-06-04',
    }],
  }] };
  const cached = await fetchPreviewPin(synced, 4, () => true, async () => packetAnswer(dated), true);
  assert.equal(cached.kind, 'ready');
  assert.equal(previewPinStep(cached.record, false, true, 4, undefined, true), 'pin');
  const frozen = await fetchPreviewPin(cached.record, 4, () => true, async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)).input, { jobId, revision: 4 });
    return packetAnswer(historical);
  });
  assert.equal(frozen.kind, 'ready');
  assert.equal(previewPinMatches(cached.record.pinnedPreview, undefined, true), false, 'relock hides the working paper while the history read is pending');
  assert.equal(previewPinMatches(frozen.record.pinnedPreview, undefined, true), true);
  assert.equal(previewPinStep(frozen.record, false, true, 4, undefined, true), 'shown');
  assert.equal(previewPinStep(cached.record, false, true, 4), 'shown', 'offline keeps the existing pin');
});

test('unlocking at the same revision waits for working paper even when the accepted pin has no digest', async () => {
  const record = saved(4, 10);
  const historical = buildPacket(record.snapshot, 4, template);
  const accepted = await fetchPreviewPin(record, 4, () => true, async () => packetAnswer(historical));
  assert.equal(accepted.kind, 'ready');
  const afterReload = normalizeRecord(accepted.record);
  const unclassified = pinSavedRevision(record, template).pinnedPreview;
  assert.equal(previewPinMatches(afterReload.pinnedPreview, undefined, true), true);
  assert.equal(previewPinMatches(unclassified, undefined, true), false);
  assert.equal(previewPinMatches(unclassified, null), false);
  assert.equal(previewPinMatches(unclassified, undefined), true, 'the offline view can still show an older pin');
  assert.equal(previewPinStep(afterReload, false, true, 4, null), 'pin');

  let reply!: (response: Response) => void;
  const waiting = new Promise<Response>((resolve) => { reply = resolve; });
  const read = fetchPreviewPin(afterReload, 4, () => true, async () => waiting, true);
  assert.equal(previewPinMatches(afterReload.pinnedPreview, null), false, 'pending read does not expose accepted paper to Preview or Print');
  reply(new Response('{}', { status: 503 }));
  assert.deepEqual(await read, { kind: 'unavailable' });
  assert.equal(previewPinMatches(afterReload.pinnedPreview, null), false, 'failed read still cannot expose accepted paper');

  const working = await fetchPreviewPin(afterReload, 4, () => true, async () => packetAnswer(historical), true);
  assert.equal(working.kind, 'ready');
  assert.equal(previewPinMatches(normalizeRecord(working.record).pinnedPreview, null), true, 'a successful working read can show even the same packet bytes');
  assert.equal(previewPinMatches(working.record.pinnedPreview, undefined, true), false, 'relocking requires the historical paper even without dated tasks');
});

test('a load refresh that finds nothing newer leaves the stored pin as it is', () => {
  const synced = saved(4, 10);
  assert.equal(previewPinStep(synced, false, true), 'pin', 'no pin yet: pin the saved revision');
  assert.equal(previewPinStep(pinSavedRevision(synced, template), false, true), 'shown');
  assert.equal(previewPinStep(synced, true, true), 'wait', 'typed input not yet in the draft holds the pin');
});

test('browser recovery and pinned preview treat flat and structured copies of one saved estimate as equal', () => {
  const now = saved(4, 10);
  const flat = { ...now.snapshot, draft: legacyEstimateForTest(now.snapshot.draft!) };
  const original = pinSavedRevision({ ...now, snapshot: flat }, template);
  const structured = readEstimateSnapshot(flat);
  const open = { ...original, snapshot: structured };
  assert.equal(previewPinStep(open, false, true), 'shown');
  assert.deepEqual(snapshotDifferences(flat, structured), []);
  assert.equal(adoptOrConflict(original, { revision: 4, snapshot: structured }).conflict, null);

  const pending = { submitted: true, opId: 'op-retry-flat', snapshot: flat };
  const read = normalizeRecord({ ...original, pending });
  assert.deepEqual(read.snapshot, structured);
  assert.deepEqual(read.pending, pending, 'the submitted request payload stays byte-compatible on retry');
  assert.deepEqual(read.pinnedPreview?.packet, original.pinnedPreview?.packet);
  assert.equal(previewStatusText(read), 'Preview of saved revision 4.');
  assert.equal(original.snapshot, flat);
});

test('a same-revision pin follows the frozen digest on acceptance and the working packet on unlock', async () => {
  const revision = 4;
  const draft = pinSavedRevision(saved(revision, 10), template);
  const working = draft.pinnedPreview!.packet;
  const digest = 'a'.repeat(64);
  const frozen = { ...working, digest };
  assert.equal(previewPinStep(draft, false, true, revision, digest), 'pin', 'a draft pin cannot stand in for the accepted packet');
  const result = await fetchPreviewPin(draft, revision, () => true, async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)).input, { jobId, revision });
    return packetAnswer(frozen);
  });
  assert.equal(result.kind, 'ready');
  assert.equal(previewPinStep(result.record, false, true, revision, digest), 'shown');
  assert.equal(previewPinStep(result.record, false, true, revision, 'b'.repeat(64)), 'pin', 'a different digest must be replaced');
  assert.equal(previewPinStep(result.record, false, true, revision, null), 'pin', 'unlocking at the same revision needs working paper');
  assert.equal(previewPinStep(draft, false, true, revision), 'shown', 'without a lock read the last pin remains available');

  const unlocked = await fetchPreviewPin(result.record, revision, () => true, async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)).input, { jobId }, 'explicitly asking for this revision would return its historical accepted packet');
    return packetAnswer(working);
  }, true);
  assert.equal(unlocked.kind, 'ready');
  assert.equal(previewPinStep(unlocked.record, false, true, revision, null), 'shown');
});

test('a pin from before the packet was versioned refreshes online and remains available offline', async () => {
  const current = pinSavedRevision(saved(4, 10), template);
  const pin = current.pinnedPreview!;
  const { schema: _schema, ...oldPacket } = pin.packet;
  const old = { ...current, pinnedPreview: { ...pin, packet: oldPacket as Packet } };

  assert.equal(previewPinStep(old, false, false), 'wait');
  assert.equal(previewPinStep(old, true, true), 'wait');
  assert.equal(previewPinStep(old, false, true), 'pin');
  assert.deepEqual(await fetchPreviewPin(old, 4, () => true, async () => { throw new TypeError('transport unavailable'); }), { kind: 'unavailable' });
  assert.deepEqual(old.pinnedPreview.packet, oldPacket);
  assert.equal(materials(old), 10);

  const result = await fetchPreviewPin(old, 4, () => true, async () => packetAnswer(pin.packet));
  assert.equal(result.kind, 'ready');
  assert.deepEqual(result.record.pinnedPreview, { ...pin, source: 'revision' });
  assert.equal(previewPinStep(result.record, false, true), 'shown');
});

test('a fetched packet is dropped if the record moves before its read completes', async () => {
  const start = pinSavedRevision(saved(4, 10), template);
  const old = { ...saved(5, 50), pinnedPreview: start.pinnedPreview };
  let current = old;
  let reply!: (response: Response) => void;
  const waiting = new Promise<Response>((resolve) => { reply = resolve; });
  const result = fetchPreviewPin(old, 5, () => current === old, async () => waiting);
  current = { ...saved(6, 60), pinnedPreview: start.pinnedPreview };
  reply(packetAnswer(buildPacket(old.snapshot, 5, template)));

  assert.deepEqual(await result, { kind: 'moved' });
  assert.equal(current.pinnedPreview?.revision, 4);
  assert.equal(materials(current), 10);
  assert.equal(previewPinStep(current, false, true), 'pin', 'an eligible newer record can start its own read');
});

test('without the API the last pin survives and a saved record without a pin stays empty', async () => {
  const last = pinSavedRevision(saved(4, 10), template);
  const current = saved(5, 50);
  const offline = async () => { throw new TypeError('transport unavailable'); };

  const withPin = { ...current, pinnedPreview: last.pinnedPreview };
  assert.deepEqual(await fetchPreviewPin(withPin, 5, () => true, offline), { kind: 'unavailable' });
  assert.deepEqual(withPin.pinnedPreview, last.pinnedPreview);
  assert.equal(materials(withPin), 10);
  assert.deepEqual(await fetchPreviewPin(current, 5, () => true, offline), { kind: 'unavailable' });
  assert.equal(current.pinnedPreview, null);
});

test('an accepted revision behind the current job pins its own saved snapshot and amounts', async () => {
  const working = saved(5, 50);
  const accepted = priced(10);
  const packet = buildPacket(accepted, 4, template);
  const called: unknown[] = [];

  assert.equal(previewPinStep(working, false, true, 4), 'pin');
  const result = await fetchPreviewPin(working, 4, () => true, async (url, init) => {
    called.push([url, JSON.parse(String(init?.body)).input]);
    return url === '/api/operations/preview.read'
      ? packetAnswer(packet)
      : Response.json({ ok: true, operation: 'revision.read', result: { jobId, revision: 4, snapshot: accepted } });
  });
  assert.deepEqual(called, [
    ['/api/operations/preview.read', { jobId, revision: 4 }],
    ['/api/operations/revision.read', { jobId, revision: 4 }],
  ]);
  assert.equal(result.kind, 'ready');
  assert.equal(result.record.baseRevision, 5, 'pinning an older accepted packet does not replace the working revision');
  assert.deepEqual(result.record.snapshot, working.snapshot);
  assert.deepEqual(result.record.pinnedPreview, { revision: 4, packet, snapshot: accepted, source: 'revision' });
  assert.equal(previewPinStep(result.record, false, true, 4), 'shown');
  assert.equal(previewPinStep(result.record, false, true), 'pin', 'unlock can pin the working revision again');
});

test('the API packet must identify the requested job and saved revision', async () => {
  const current = saved(5, 50);
  const packet = buildPacket(current.snapshot, 5, template);
  for (const wrong of [{ ...packet, jobId: 'SYN-WRONG-JOB' }, { ...packet, revision: 6 }]) {
    const result = await fetchPreviewPin(current, 5, () => true, async () => packetAnswer(wrong, { jobId, revision: 5 }));
    assert.deepEqual(result, { kind: 'unavailable' });
  }
});
