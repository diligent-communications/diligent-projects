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
import { adoptOrConflict, readEstimateSnapshot, sameJobSnapshot, snapshotDifferences, type JobSnapshot, type LocalRecord } from '../jobs/revision.ts';
import { refreshFromApi, resetSyncForTests, useJobStorage } from '../jobs/sync.ts';
import { canFetchPreviewPin, fetchPreviewPin, previewPaperPin } from './preview-pin.ts';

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

function packetAnswer(packet: Packet, result = { jobId: packet.jobId, revision: packet.revision, accepted: false }) {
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
  assert.equal(canFetchPreviewPin(shown, false, false), false, 'the visit waits for the load refresh');
  assert.equal(previewPaperPin(shown, undefined, false), null, 'the stored pin stays hidden until mode is known');

  const refresh = await refreshFromApi(jobId);
  assert.equal(refresh.status, 'refreshed', 'nothing written by Preview displaced the load refresh');
  shown = recordAfterApiRefresh(shown, refresh);
  assert.equal(shown.baseRevision, 5);

  assert.equal(canFetchPreviewPin(shown, false, true), true, 'the visit can read the newer saved revision');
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
  assert.equal(previewPaperPin(shown, result, false)?.packet, pinned.pinnedPreview?.packet);
});

test('a stored paper can be refreshed once the saved copy settles without pending edits', () => {
  const synced = saved(4, 10);
  assert.equal(canFetchPreviewPin(synced, false, true), true);
  assert.equal(canFetchPreviewPin(pinSavedRevision(synced, template), false, true), true);
  assert.equal(canFetchPreviewPin(synced, true, true), false, 'typed input not yet in the draft holds the pin');
});

test('browser recovery and pinned preview treat flat and structured copies of one saved estimate as equal', () => {
  const now = saved(4, 10);
  const flat = { ...now.snapshot, draft: legacyEstimateForTest(now.snapshot.draft!) };
  const original = pinSavedRevision({ ...now, snapshot: flat }, template);
  const structured = readEstimateSnapshot(flat);
  const open = { ...original, snapshot: structured };
  assert.equal(sameJobSnapshot(open.snapshot, open.pinnedPreview!.snapshot), true);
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
  assert.equal(previewPaperPin(draft, undefined, false), null, 'a draft pin cannot stand in for an online read');
  const answer = () => packetAnswer(frozen, { jobId, revision, accepted: true });
  const matchingLock = { accepted: true, digest };
  const result = await fetchPreviewPin(draft, revision, () => true, async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)).input, { jobId });
    return answer();
  }, matchingLock);
  assert.equal(result.kind, 'ready');
  assert.equal(previewPaperPin(draft, result, false)?.packet.digest, digest);
  assert.deepEqual(await fetchPreviewPin(draft, revision, () => true, async () => answer(),
    { accepted: true, digest: 'b'.repeat(64) }), { kind: 'changed' });
  assert.equal(previewPaperPin(result.record, undefined, false), null, 'unlock requires a fresh working response');
  assert.equal(previewPaperPin(draft, undefined, true), draft.pinnedPreview, 'an unavailable lock read can show the last pin');

  const unlocked = await fetchPreviewPin(result.record, revision, () => true, async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)).input, { jobId }, 'explicitly asking for this revision would return its historical accepted packet');
    return packetAnswer(working);
  }, { accepted: false, digest: null });
  assert.equal(unlocked.kind, 'ready');
  assert.equal(previewPaperPin(result.record, unlocked, false)?.accepted, false);
});

test('digestless same-revision relock and unlock races cannot replace or display the last paper', async () => {
  const record = pinSavedRevision(saved(4, 10), template);
  const historical = record.pinnedPreview!.packet;
  const dated: Packet = { ...historical, datedSchedule: [{ phaseId: 'site', name: 'Synthetic phase',
    tasks: [{ taskId: 'site-layout', name: 'Synthetic layout', status: 'tentative', start: '2040-06-04', finish: '2040-06-04' }],
  }] };
  for (const expected of [{ accepted: false, digest: null }, { accepted: true, digest: null }]) {
    let reply!: (response: Response) => void;
    const waiting = new Promise<Response>((resolve) => { reply = resolve; });
    const pending = fetchPreviewPin(record, 4, () => true, async (_url, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)).input, { jobId });
      return waiting;
    }, expected);
    assert.equal(previewPaperPin(record, undefined, false), null, 'pending online read hides even an older unclassified pin');
    reply(packetAnswer(expected.accepted ? dated : historical, { jobId, revision: 4, accepted: !expected.accepted }));
    const changed = await pending;
    assert.deepEqual(changed, { kind: 'changed' });
    assert.equal(previewPaperPin(record, changed, false), null);
    assert.equal(record.pinnedPreview?.accepted, undefined);
    assert.deepEqual(record.pinnedPreview?.packet, historical);
    const failed = await fetchPreviewPin(record, 4, () => true, async () => new Response('{}', { status: 503 }), expected);
    assert.equal(previewPaperPin(record, failed, false), null);
    const recovered = await fetchPreviewPin(record, 4, () => true, async () =>
      packetAnswer(expected.accepted ? historical : dated, { jobId, revision: 4, accepted: expected.accepted }), expected);
    assert.equal(recovered.kind, 'ready');
    assert.equal(previewPaperPin(record, recovered, false)?.accepted, expected.accepted);
    assert.equal(previewPaperPin(record, recovered, false)?.packet.datedSchedule !== undefined, !expected.accepted);
  }
});

test('a pin from before the packet was versioned refreshes online and remains available offline', async () => {
  const current = pinSavedRevision(saved(4, 10), template);
  const pin = current.pinnedPreview!;
  const { schema: _schema, ...oldPacket } = pin.packet;
  const old = { ...current, pinnedPreview: { ...pin, packet: oldPacket as Packet } };

  assert.equal(canFetchPreviewPin(old, false, false), false);
  assert.equal(canFetchPreviewPin(old, true, true), false);
  assert.equal(canFetchPreviewPin(old, false, true), true);
  assert.deepEqual(await fetchPreviewPin(old, 4, () => true, async () => { throw new TypeError('transport unavailable'); }), { kind: 'unavailable' });
  assert.deepEqual(old.pinnedPreview.packet, oldPacket);
  assert.equal(materials(old), 10);

  const result = await fetchPreviewPin(old, 4, () => true, async () => packetAnswer(pin.packet));
  assert.equal(result.kind, 'ready');
  assert.deepEqual(result.record.pinnedPreview, { ...pin, accepted: false });
  assert.equal(previewPaperPin(old, result, false)?.packet.schema, 'estimate-packet/v2');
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
  assert.equal(canFetchPreviewPin(current, false, true), true, 'an eligible newer record can start its own read');
});

test('same-revision working dates still replace an otherwise identical pin', async () => {
  const record = saved(4, 10);
  const packet = buildPacket(record.snapshot, 4, template);
  const dated = (start: string): Packet => ({ ...packet, datedSchedule: [{
    phaseId: 'site', name: 'Synthetic phase', tasks: [{ taskId: 'task', name: 'Synthetic layout', status: 'tentative', start, finish: start }],
  }] });
  const fetchPin = (source: LocalRecord, input: Packet, accepted = false) => fetchPreviewPin(
    source, 4, () => true, async () => packetAnswer(input, { jobId, revision: 4, accepted }), { accepted, digest: null },
  );
  const first = await fetchPin(record, dated('2040-06-04'));
  assert.equal(first.kind, 'ready');
  const repeated = await fetchPin(first.record, dated('2040-06-04'));
  assert.equal(repeated.kind, 'ready');
  assert.equal(repeated.record, first.record);
  const changed = await fetchPin(first.record, dated('2040-06-05'));
  assert.equal(changed.kind, 'ready');
  assert.equal(changed.record.localRevision, first.record.localRevision + 1);
  assert.equal(changed.record.pinnedPreview?.packet.datedSchedule?.[0]?.tasks[0]?.start, '2040-06-05');
  const relocked = await fetchPin(changed.record, dated('2040-06-05'), true);
  assert.equal(relocked.kind, 'ready');
  assert.equal(relocked.record.localRevision, changed.record.localRevision + 1, 'mode is part of identity even without a digest');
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

  assert.equal(canFetchPreviewPin(working, false, true, 4), true);
  const result = await fetchPreviewPin(working, 4, () => true, async (url, init) => {
    called.push([url, JSON.parse(String(init?.body)).input]);
    return url === '/api/operations/preview.read'
      ? packetAnswer(packet, { jobId, revision: 4, accepted: true })
      : Response.json({ ok: true, operation: 'revision.read', result: { jobId, revision: 4, snapshot: accepted } });
  });
  assert.deepEqual(called, [
    ['/api/operations/preview.read', { jobId, revision: 4 }],
    ['/api/operations/revision.read', { jobId, revision: 4 }],
  ]);
  assert.equal(result.kind, 'ready');
  assert.equal(result.record.baseRevision, 5, 'pinning an older accepted packet does not replace the working revision');
  assert.deepEqual(result.record.snapshot, working.snapshot);
  assert.deepEqual(result.record.pinnedPreview, { revision: 4, packet, snapshot: accepted, accepted: true });
  assert.equal(previewPaperPin(working, result, false)?.revision, 4);
  assert.equal(canFetchPreviewPin(result.record, false, true), true, 'unlock can pin the working revision again');
});

test('the API packet must identify the requested job and saved revision', async () => {
  const current = saved(5, 50);
  const packet = buildPacket(current.snapshot, 5, template);
  for (const wrong of [{ ...packet, jobId: 'SYN-WRONG-JOB' }, { ...packet, revision: 6 }]) {
    const result = await fetchPreviewPin(current, 5, () => true, async () => packetAnswer(wrong, { jobId, revision: 5, accepted: false }));
    assert.deepEqual(result, { kind: 'unavailable' });
  }
});
