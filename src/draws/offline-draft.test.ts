import assert from 'node:assert/strict';
import test from 'node:test';
import { drawCommandTypes, type DrawCommand } from './commands.ts';
import { createDraft, entryCents, findDraw } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import {
  canRunOnline, drawsSaveText, enqueue, localFromServer, markSending, nextSend, recoverAfterReload,
  shownBook, worksOffline, type LocalDraws,
} from './offline-draft.ts';

function record() {
  const book = createDraft(syntheticDrawBook(), '1');
  return localFromServer(book.jobId, { book, revision: 3, invoices: {} });
}

function add(local: LocalDraws, command: DrawCommand, id: string) {
  const result = enqueue(local, command, () => id);
  if (!result.ok) assert.fail(result.message);
  return result.record;
}

function amount(currentCents: number): DrawCommand {
  return { type: 'set_line_amount', drawId: '1', lineId: 'ln-foundation', currentCents };
}

test('derive the shown book from its saved revision and reload without storing a second book', () => {
  const saved = record();
  saved.base.book.lines.find((line) => line.lineId === 'ln-walls')!.pricing = 'cost_plus';
  let local = add(saved, amount(123_45), 'amount');
  local = add(local, { type: 'set_line_note', drawId: '1', lineId: 'ln-walls', note: 'Synthetic note' }, 'tax');
  local = add(local, { type: 'set_manual_cost', lineId: 'ln-foundation', manualCostCents: 0 }, 'cost');
  local = add(local, { type: 'set_cost_override', lineId: 'ln-foundation', overrideCostCents: null }, 'override');
  local = add(local, { type: 'set_markup', lineId: 'ln-foundation', markupBps: 1250 }, 'markup');
  local = add(local, { type: 'mark_line_done', lineId: 'ln-walls', done: true }, 'done');
  local = add(local, { type: 'mark_draw_final', drawId: '1', final: true }, 'final');
  const shown = shownBook(local);
  assert.equal(entryCents(findDraw(saved.base.book, '1'), 'ln-foundation'), 0);
  assert.equal(entryCents(findDraw(shown, '1'), 'ln-foundation'), 123_45);
  assert.equal(findDraw(shown, '1').entries.find((entry) => entry.lineId === 'ln-walls')?.note, 'Synthetic note');
  assert.equal(findDraw(shown, '1').final, true);
  const line = shown.lines.find((item) => item.lineId === 'ln-foundation');
  assert.deepEqual([line?.manualCostCents, line?.overrideCostCents, line?.markupBps], [0, null, 1250]);
  assert.equal(shown.lines.find((item) => item.lineId === 'ln-walls')?.done, true);
  const reloaded = recoverAfterReload(JSON.parse(JSON.stringify(local)) as LocalDraws);
  assert.deepEqual(reloaded, local);
  assert.deepEqual(shownBook(reloaded), shown);
  assert.equal('book' in reloaded, false);
  assert.equal(drawsSaveText(reloaded), '7 changes are on this device and not sent yet.');

  const request = nextSend(local);
  const interrupted = recoverAfterReload(JSON.parse(JSON.stringify(markSending(local, 100))) as LocalDraws);
  assert.equal(interrupted.saveState, 'uncertain');
  assert.match(drawsSaveText(interrupted), /not confirmed/);
  assert.deepEqual(nextSend(interrupted), request);
  assert.deepEqual(shownBook(interrupted), shown);
});

test('only the named kinds can queue and a separate online operation waits until the queue is empty', () => {
  assert.deepEqual(drawCommandTypes.filter((type) => worksOffline({ type } as DrawCommand)).sort(), [
    'add_contingency_row', 'apply_percent_complete', 'apply_suggestion', 'bill_remainder', 'create_draft', 'finish_line', 'mark_draw_final', 'mark_line_done',
    'record_customer_draw', 'remove_contingency_row', 'remove_draft', 'reopen_line', 'reverse_customer_draw', 'set_cost_override', 'set_line_amount', 'set_line_note', 'set_manual_cost', 'set_markup', 'set_tax_rate',
  ]);
  const clean = record();
  assert.equal(canRunOnline(clean), true);
  const local = add(clean, amount(100), 'amount');
  assert.equal(canRunOnline(local), false);
  for (const type of drawCommandTypes.filter((kind) => !worksOffline({ type: kind } as DrawCommand))) {
    const result = enqueue(local, { type } as DrawCommand);
    assert.ok(!result.ok);
    assert.equal(result.code, 'online_only');
    assert.equal(result.record, local);
  }
});

test('a confirmed finish is kept for exact retry without moving money in the device copy', () => {
  const saved = record();
  const command = { type: 'finish_line', drawId: '1', lineId: 'ln-foundation', confirmedCents: 1_000_000, confirmedRevision: 3 } as const;
  const withPending = add(saved, amount(100), 'pending');
  const refused = enqueue(withPending, command, () => assert.fail('an unsaved basis cannot queue a finish'));
  assert.equal(refused.ok, false);
  assert.equal(refused.record, withPending);
  assert.equal(entryCents(findDraw(shownBook(withPending), '1'), 'ln-foundation'), 100);

  const confirmed = add(saved, command, 'confirmed');
  const furtherEdit = add(confirmed, { type: 'set_line_note', drawId: '1', lineId: 'ln-walls', note: 'New edit' }, 'pending');
  const recovered = recoverAfterReload(JSON.parse(JSON.stringify(markSending(furtherEdit, 100))) as LocalDraws);
  assert.equal(shownBook(recovered).lineFinishMovements, undefined);
  assert.equal(findDraw(shownBook(recovered), '1').entries.find(({ lineId }) => lineId === 'ln-walls')?.note, 'New edit');
  assert.deepEqual(nextSend(recovered), {
    jobId: saved.jobId, baseRevision: 3, requestId: 'confirmed', command,
  });
});

test('only adjacent unsent edits to the same cell coalesce and a refused edit never queues', () => {
  let local = add(record(), amount(300), 'first');
  local = add(local, amount(301), 'last');
  assert.deepEqual(local.queue.map((edit) => edit.requestId), ['last']);
  const frozenRequest = nextSend(local);
  local = add(markSending(local, 100), amount(302), 'separate');
  local = add(local, { type: 'set_line_note', drawId: '1', lineId: 'ln-walls', note: 'Separate edit' }, 'tax');
  local = add(local, amount(303), 'new');
  assert.deepEqual(local.queue.map((edit) => edit.requestId), ['last', 'separate', 'tax', 'new']);
  assert.deepEqual(nextSend(recoverAfterReload(local)), frozenRequest);

  const rejected = enqueue(local, amount(1_000_001), () => assert.fail('a refusal needs no request ID'));
  assert.ok(!rejected.ok);
  assert.equal(rejected.code, 'line_ceiling_exceeded');
  assert.equal(rejected.record, local);
});
