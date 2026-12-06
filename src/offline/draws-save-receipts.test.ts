import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { operationRequestFor } from '../draws/client.ts';
import type { DrawCommand } from '../draws/commands.ts';
import { createDrawsSyncController, drawsDraftTransport } from '../draws/draft-sync.ts';
import type { Actor } from '../draws/model.ts';
import { enqueue, localFromServer, type LocalDraws } from '../draws/offline-draft.ts';
import { createDrawsDeviceActions } from './draws-device-edits.ts';

const jobId = 'synthetic-receipt-job';
const lineId = 'exterior-doors';
const agent = { kind: 'agent', label: 'Synthetic receipt writer' } as const;
const note = (text: string): DrawCommand => ({ type: 'set_line_note', drawId: '1', lineId, note: text });
const percent = (bps: number): DrawCommand => ({ type: 'apply_percent_complete', drawId: '1', lineId, percentCompleteBps: bps });
const target = {
  drawId: '1', lineId, text: '50', percentCompleteBps: 5000, ceilingCents: null, priorBilledCents: 0, message: 'Out of date.',
};

async function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'draws-save-receipts-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  let sequence = 0;
  const newId = () => `synthetic-request-${++sequence}`;
  function result<T>(name: string, input: Record<string, unknown> = {}): T {
    const answer = runOperation(store, name, { jobId, ...input }, agent);
    if (!answer.ok) assert.fail(`${name}: ${answer.error.code}: ${answer.error.message}`);
    return answer.result as T;
  }
  result('job.create', { customerName: 'Sample Customer', siteLabel: '100 Synthetic Street' });
  const started = result<{ revision: number }>('estimate.start', { baseRevision: 1, requestId: newId() });
  const priced = result<{ revision: number }>('estimate.set_quantity', { baseRevision: started.revision, requestId: newId(), lineId, quantity: 3 });
  result('estimate.set_tax_rate', { baseRevision: priced.revision, requestId: newId(), taxRateBps: 0 });
  const accepted = result<{ revision: number }>('estimate.accept', { requestId: newId(), contingencyCents: 50_000 });
  result('contract.record_signed', { baseRevision: accepted.revision, requestId: newId(), signedBy: 'Sample Customer', signedOn: '2020-01-01' });
  const writeElsewhere = (command: DrawCommand) => {
    const { revision } = result<{ revision: number }>('draws.get_book');
    const { name, input } = operationRequestFor(jobId, { command, requestId: newId(), baseRevision: revision });
    return result<{ revision: number }>(name, input);
  };
  writeElsewhere({ type: 'create_draft', drawId: '1' });

  /** `read` fails the saved-book read; `duringHistory` runs while a history read is in flight. */
  const fault: { write?: 'offline'; history?: 'offline'; read?: 'offline'; duringHistory?: () => void } = {};
  const calls: string[] = [];
  const transport = drawsDraftTransport(async (url, init) => {
    const name = String(url).split('/').at(-1)!;
    calls.push(name);
    const { input, actor } = JSON.parse(String(init?.body)) as { input: Record<string, unknown>; actor: Actor };
    if (name === 'draws.history' && fault.history) throw new Error('the history read dropped');
    if (name === 'draws.history' && fault.duringHistory) {
      const during = fault.duringHistory;
      fault.duringHistory = undefined;
      await new Promise((resolve) => setTimeout(resolve, 20));
      during();
    }
    if (name === 'draws.get_book' && fault.read) throw new Error('the saved book could not be read');
    if (name !== 'draws.get_book' && name !== 'draws.history' && fault.write) throw new Error('the write connection dropped');
    return Response.json(runOperation(store, name, input, actor));
  });
  let local: LocalDraws = localFromServer(jobId, await transport.read(jobId));
  // Durable storage follows each write until `unstored`, after which it keeps the last copy it held.
  let stored: LocalDraws | null = null;
  const access = { get: () => local, set: (record: LocalDraws) => { local = record; } };
  const unstored = () => { stored = JSON.parse(JSON.stringify(local)) as LocalDraws; stored!.queue = stored!.queue.slice(0, -1); };
  const controller = createDrawsSyncController(jobId, access, transport);
  t.after(() => controller.dispose());
  const actions = createDrawsDeviceActions({
    jobId, ...access,
    peek: () => stored ?? JSON.parse(JSON.stringify(local)) as LocalDraws,
    durable: () => true,
    controller: () => controller,
    transport,
    lock: (_subject, run) => run(),
  });
  let queuedIds = 0;
  const queue = (command: DrawCommand) => {
    const queued = enqueue(local, command, () => `synthetic-edit-${++queuedIds}`);
    if (!queued.ok) assert.fail(`${queued.code}: ${queued.message}`);
    access.set(queued.record);
    return queued.record.queue.at(-1)!.requestId;
  };
  /** Choose `action` as the device bridge would, while the page stays live. */
  const choose = async (action: string) => {
    const scan = await actions.adapter.scan();
    assert.ok(scan);
    let applied = false;
    const command = { requestId: 'synthetic-choice', subject: scan.subject, version: scan.version, action, token: 'synthetic', expiresAt: Date.now() + 10_000 };
    const outcome = await actions.adapter.run(command, () => { applied = true; }, () => true);
    return { outcome, applied };
  };
  const history = () => result<{ data: Array<{ requestId: string; revision: number }> }>('draws.history').data
    .map(({ requestId, revision }) => ({ requestId, revision }));
  return { access, actions, choose, queue, fault, calls, history, writeElsewhere, controller, unstored, revision: () => local.base.revision };
}

/** Recalculate on the open screen: queues the percent edit, as the field commit does. */
function recalculate(fx: Awaited<ReturnType<typeof setup>>, ids: string[]) {
  return fx.actions.register({
    kind: 'recalculate_percent', label: 'Recalculate 50%', target,
    run: () => { ids.push(fx.queue(percent(5000))); },
  });
}

test('Recalculate names only its own write, not an edit already queued or a later save by someone else', async (t) => {
  const fx = await setup(t);
  const before = fx.revision();
  const waitingId = fx.queue(note('queued before the choice'));
  const ids: string[] = [];
  recalculate(fx, ids);
  const [field] = (await fx.actions.adapter.scan())!.actions.filter(({ action }) => action.startsWith('recalculate_percent_'));
  const { outcome, applied } = await fx.choose(field!.action);
  assert.equal(applied, true);
  // The screen's kick sent both, in order; the receipt names the Recalculate write alone.
  assert.deepEqual(fx.history().slice(-2), [
    { requestId: waitingId, revision: before + 1 }, { requestId: ids[0]!, revision: before + 2 },
  ]);
  assert.deepEqual(outcome, { status: 'saved', revision: before + 2, saves: [{ requestId: ids[0]!, revision: before + 2 }] });

  // Another writer saves next. The device adopts it, and the next Recalculate names only its own write.
  const elsewhere = fx.writeElsewhere(note('saved elsewhere')).revision;
  await fx.controller.checkNow();
  assert.deepEqual([fx.access.get().saveState, fx.revision()], ['synced', elsewhere]);
  const [again] = (await fx.actions.adapter.scan())!.actions.filter(({ action }) => action.startsWith('recalculate_percent_'));
  const second = await fx.choose(again!.action);
  assert.deepEqual(second.outcome, { status: 'saved', revision: elsewhere + 1, saves: [{ requestId: ids[1]!, revision: elsewhere + 1 }] });
  assert.equal(fx.history().filter(({ revision }) => revision > before).length, 4);
});

test('a Recalculate held behind a waiting retry is applied on the device and names no save, without reading history', async (t) => {
  const fx = await setup(t);
  fx.fault.write = 'offline';
  const heldId = fx.queue(note('sent without an answer'));
  fx.controller.kick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fx.access.get().saveState, 'uncertain');
  assert.equal(fx.controller.retryPending(), true);
  const ids: string[] = [];
  recalculate(fx, ids);
  const [field] = (await fx.actions.adapter.scan())!.actions.filter(({ action }) => action.startsWith('recalculate_percent_'));
  fx.calls.length = 0;
  const { outcome, applied } = await fx.choose(field!.action);
  assert.equal(applied, true);
  assert.deepEqual(outcome, { status: 'applied_on_device' });
  assert.deepEqual(fx.access.get().queue.map(({ requestId }) => requestId), [heldId, ids[0]]);
  assert.ok(!fx.calls.includes('draws.history'), 'no write was sent, so nothing is looked up');
});

test('a Recalculate whose send gets no answer is unknown, and a history that cannot be read never reads as saved', async (t) => {
  const fx = await setup(t);
  const ids: string[] = [];
  recalculate(fx, ids);
  const [field] = (await fx.actions.adapter.scan())!.actions.filter(({ action }) => action.startsWith('recalculate_percent_'));
  fx.fault.write = 'offline';
  fx.fault.history = 'offline';
  const offline = await fx.choose(field!.action);
  assert.deepEqual(offline.outcome, { status: 'outcome_unknown', appliedOnDevice: true });
  assert.equal(fx.access.get().saveState, 'uncertain');

  // Connected again: the write commits, but without the history the receipt cannot name it, so it is not saved.
  fx.fault.write = undefined;
  await fx.controller.checkNow();
  const before = fx.revision();
  const [next] = (await fx.actions.adapter.scan())!.actions.filter(({ action }) => action.startsWith('recalculate_percent_'));
  const committed = await fx.choose(next!.action);
  assert.equal(fx.history().at(-1)?.requestId, ids[1]);
  assert.equal(fx.revision(), before + 1);
  assert.deepEqual(committed.outcome, { status: 'outcome_unknown', appliedOnDevice: true });
});

test('Revert queues nothing and answers applied on the device with no save and no lookup', async (t) => {
  const fx = await setup(t);
  let reverted = false;
  fx.actions.register({ kind: 'revert_percent', label: 'Revert', target, run: () => { reverted = true; } });
  const [field] = (await fx.actions.adapter.scan())!.actions.filter(({ action }) => action.startsWith('revert_percent_'));
  const before = fx.history().length;
  fx.calls.length = 0;
  const { outcome, applied } = await fx.choose(field!.action);
  assert.deepEqual([outcome, applied, reverted], [{ status: 'applied_on_device' }, true, true]);
  assert.equal(fx.history().length, before);
  assert.ok(!fx.calls.includes('draws.history'));
});

test('an unrelated edit made while history is read neither unsettles a confirmed write nor is named', async (t) => {
  const fx = await setup(t);
  const before = fx.revision();
  const ids: string[] = [];
  recalculate(fx, ids);
  const [field] = (await fx.actions.adapter.scan())!.actions.filter(({ action }) => action.startsWith('recalculate_percent_'));
  // The history reply is slow; meanwhile the person edits a note, which the screen persists at once.
  let unrelatedId = '';
  fx.fault.duringHistory = () => { unrelatedId = fx.queue(note('edited while the receipt was read')); };
  const { outcome } = await fx.choose(field!.action);
  assert.ok(unrelatedId);
  assert.deepEqual(fx.access.get().queue.map(({ requestId }) => requestId), [unrelatedId]);
  assert.deepEqual(outcome, { status: 'saved', revision: before + 1, saves: [{ requestId: ids[0]!, revision: before + 1 }] });
});

test('a draft the page could not keep is still unknown after a confirmed write', async (t) => {
  const fx = await setup(t);
  const ids: string[] = [];
  recalculate(fx, ids);
  const [field] = (await fx.actions.adapter.scan())!.actions.filter(({ action }) => action.startsWith('recalculate_percent_'));
  // The in-memory draft moves on while history is read, but durable storage never holds it.
  fx.fault.duringHistory = () => { fx.queue(note('never stored')); fx.unstored(); };
  const { outcome } = await fx.choose(field!.action);
  assert.equal(outcome.status, 'outcome_unknown');
});

/** Remove the device's draw elsewhere, so its queued edits come back as a conflict and then a refusal. */
async function refusedByRemoval(fx: Awaited<ReturnType<typeof setup>>, edits: number) {
  const queued = [fx.queue(note('first edit')), fx.queue(percent(2500))].slice(0, edits);
  fx.writeElsewhere({ type: 'remove_draft', drawId: '1' });
  await fx.controller.checkNow();
  assert.equal(fx.access.get().saveState, 'conflict');
  return queued;
}

test('a refusal and its cause hold when the history read after it fails', async (t) => {
  const fx = await setup(t);
  await refusedByRemoval(fx, 1);
  fx.fault.history = 'offline';
  const { outcome, applied } = await fx.choose('send_my_edits');
  assert.equal(applied, true);
  // Send my edits queues the device's edits again under new request IDs; the first is refused.
  assert.equal(fx.access.get().refusal?.requestId, fx.access.get().queue[0]?.requestId);
  assert.deepEqual(outcome, { status: 'refused', cause: { code: 'unknown_draw', message: fx.access.get().refusal!.message } });
});

test('Check now whose saved-book read fails before any send keeps its queue and is not reported applied', async (t) => {
  const fx = await setup(t);
  const queued = [fx.queue(note('first')), fx.queue(percent(2500))];
  fx.fault.read = 'offline';
  fx.calls.length = 0;
  const { outcome, applied } = await fx.choose('check_now');
  assert.equal(applied, true);
  assert.deepEqual(outcome, { status: 'outcome_unknown', appliedOnDevice: true });
  assert.deepEqual(fx.access.get().queue.map(({ requestId }) => requestId), queued);
  assert.ok(!fx.calls.some((name) => name !== 'draws.get_book'), 'nothing was sent');
});

test('Drop this edit whose drain cannot start keeps the edits behind it and is not reported applied', async (t) => {
  const fx = await setup(t);
  await refusedByRemoval(fx, 2);
  const kept = await fx.choose('send_my_edits');
  assert.equal(kept.outcome.status, 'refused');
  const [refusedId, behindId] = fx.access.get().queue.map(({ requestId }) => requestId);
  assert.deepEqual([fx.access.get().refusal?.requestId, fx.access.get().queue.length], [refusedId, 2]);
  fx.fault.read = 'offline';
  fx.calls.length = 0;
  const { outcome, applied } = await fx.choose('drop_edit');
  assert.equal(applied, true);
  assert.deepEqual(outcome, { status: 'outcome_unknown', appliedOnDevice: true });
  assert.deepEqual(fx.access.get().queue.map(({ requestId }) => requestId), [behindId]);
  assert.ok(!fx.calls.some((name) => name !== 'draws.get_book'), 'nothing was sent');
});
