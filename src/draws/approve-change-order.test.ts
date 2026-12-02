import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { createDrawBook, drawsStoreFor } from '../../server/draws-operations.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { runScreenCommand, type ScreenState } from './client.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { localBusinessDate, messageForCode, type Actor, type DrawBook } from './model.ts';
import { canRunOnline, enqueue, localFromServer, worksOffline } from './offline-draft.ts';
import {
  approvalActions, approvalCommand, approvalConfirmation, approvalDialogState, approvalFieldErrors,
  approvedBySomeoneElseMessage, openedDraftHeld, orderChangedMessage,
  approvalTransition, changeOrderDraftDirty, classifyApprovalRefusal, closeAgainLine, pendingChangeOrderDraft, unconfirmedMessage,
  type ApprovalDialogState, type ApprovalEvent,
} from './approve-change-order.ts';

const today = '2026-12-01';
const name = 'Synthetic Customer';
const fields = { approvedBy: name, approvedOn: today };
const actor: Actor = { kind: 'person' };
const clock = () => '2026-12-01T20:00:00.000Z';
const day = () => today;

function step(state: ApprovalDialogState, event: ApprovalEvent) {
  return approvalTransition(state, event);
}

const matchingApprove = { type: 'approve' as const, today, matches: true };
const pin = {
  changeOrderId: 'co-1', description: 'Add a side door', amountCents: 100_000,
  attributedLineId: 'ln-foundation', lineLabel: 'Foundation',
};
const draft = { ...pin, status: 'draft' as const, approvedBy: null, approvedOn: null };

test('approval saves optional days and scope in one request and checks them when settling a lost answer', () => {
  const start = approvalDialogState({ ...fields, scheduleImpactDays: '1.5', scope: ' Add a bracket. ' }, 'test-details');
  assert.ok(step(start, { type: 'continue', today }).state.fieldErrors.scheduleImpactDays);
  const edit = step(start, { type: 'edit', field: 'scheduleImpactDays', value: '2' });
  const ready = step(edit.state, { type: 'continue', today });
  const recorded = step(ready.state, matchingApprove);
  assert.ok(recorded.send);
  assert.deepEqual(approvalCommand('co-1', recorded.state.payload!), {
    type: 'approve_change_order', changeOrderId: 'co-1', ...fields, scheduleImpactDays: 2, scope: 'Add a bracket.',
  });
  assert.equal(openedDraftHeld({ ...pin, scheduleImpactDays: 2 }, { ...draft, scheduleImpactDays: 1 }), false);
  const unanswered = step(recorded.state, { type: 'answered', message: messageForCode('server_unreachable') });
  assert.equal(step(unanswered.state, { type: 'settled', approved: { ...fields, scheduleImpactDays: 2, scope: 'Add a bracket.' } }).close, true);
  assert.equal(step(unanswered.state, { type: 'settled', approved: { ...fields, scheduleImpactDays: 1, scope: 'Add a bracket.' } }).state.message,
    approvedBySomeoneElseMessage);
});

test('approval dialog states keep typed values and write nothing from a stopped dialog', () => {
  const table: { name: string; run: (start: ApprovalDialogState) => void }[] = [
    {
      name: 'valid',
      run(start) {
        const typed = step(start, { type: 'edit', field: 'approvedBy', value: `  ${name}  ` });
        assert.equal(typed.send, false);
        assert.deepEqual(approvalActions(typed.state), ['Cancel', 'Continue']);
        const confirm = step(typed.state, { type: 'continue', today });
        assert.equal(confirm.send, false);
        assert.equal(confirm.state.step, 'confirm');
        assert.equal(confirm.state.fields.approvedBy, `  ${name}  `);
        assert.deepEqual(approvalActions(confirm.state), ['Cancel', 'Back', 'Approve change order']);
        const back = step(confirm.state, { type: 'back' });
        assert.equal(back.state.step, 'entry');
        assert.equal(back.state.fields.approvedOn, today);
        const again = step(back.state, { type: 'continue', today });
        const sending = step(again.state, matchingApprove);
        assert.equal(sending.send, true);
        assert.equal(sending.state.pending, true);
        assert.deepEqual(sending.state.payload, { approvedBy: name, approvedOn: today });
        assert.deepEqual(approvalActions(sending.state), []);
        const held = step(sending.state, { type: 'dismiss' });
        assert.equal(held.close, false);
        assert.equal(held.send, false);
        const saved = step(sending.state, { type: 'answered', message: null });
        assert.equal(saved.close, true);
        assert.equal(saved.send, false);
      },
    },
    {
      name: 'field refusal',
      run(start) {
        const refused = step(start, { type: 'answered', message: messageForCode('approval_date_invalid') });
        assert.equal(refused.send, false);
        const ready = step(step(start, { type: 'continue', today }).state, matchingApprove);
        const back = step(ready.state, { type: 'answered', message: messageForCode('approval_date_invalid') });
        assert.equal(back.send, false);
        assert.equal(back.state.step, 'entry');
        assert.equal(back.state.fields.approvedBy, name);
        assert.equal(back.state.fieldErrors.approvedOn, messageForCode('approval_date_invalid'));
        assert.deepEqual(approvalActions(back.state), ['Cancel', 'Continue']);
        const kept = step(back.state, { type: 'edit', field: 'approvedOn', value: '2026-11-30' });
        assert.equal(kept.state.fields.approvedBy, name);
        assert.equal(kept.state.fieldErrors.approvedOn, undefined);
      },
    },
    {
      name: 'stale or exists refusal',
      run(start) {
        for (const message of [messageForCode('store_busy'), messageForCode('stale_base_revision'), messageForCode('change_order_not_draft'), 'These Draws are at saved revision 4, not 3. Nothing was saved.']) {
          const ready = step(step(start, { type: 'continue', today }).state, matchingApprove);
          const stopped = step(ready.state, { type: 'answered', message });
          assert.equal(stopped.send, false);
          assert.equal(stopped.close, false);
          assert.equal(stopped.state.step, 'stopped');
          assert.equal(stopped.state.message, message);
          assert.equal(stopped.state.fields.approvedBy, name);
          assert.deepEqual(approvalActions(stopped.state), ['Close']);
          let writes = ready.send ? 1 : 0;
          for (const event of [
            matchingApprove,
            { type: 'continue', today },
            { type: 'edit', field: 'approvedBy', value: 'Someone else' },
            { type: 'answered', message: null },
            { type: 'answered', message: messageForCode('server_unreachable') },
            { type: 'settled', approved: fields },
          ] as const) {
            const later = step(stopped.state, event);
            if (later.send) writes += 1;
            assert.equal(later.state.step, 'stopped');
            assert.equal(later.state, stopped.state);
            assert.equal(later.close, false);
          }
          assert.equal(writes, 1, message);
          const closed = step(stopped.state, { type: 'dismiss' });
          assert.equal(closed.close, true);
          assert.equal(closed.send, false);
        }
      },
    },
    {
      name: 'unconfirmed offers only Close, then reopen keeps fields with a new request ID',
      run(start) {
        const ready = step(step(start, { type: 'continue', today }).state, matchingApprove);
        const lost = step(ready.state, { type: 'answered', message: messageForCode('server_unreachable') });
        assert.equal(lost.state.step, 'unanswered');
        assert.equal(lost.state.payload?.approvedBy, name);
        assert.equal(lost.state.message, unconfirmedMessage);
        assert.deepEqual(approvalActions(lost.state), ['Close']);
        for (const event of [
          { type: 'edit', field: 'approvedBy', value: 'Someone else' },
          { type: 'continue', today },
          { type: 'back' },
          matchingApprove,
          { type: 'answered', message: null },
        ] as const) {
          assert.deepEqual(step(lost.state, event), { state: lost.state, send: false, close: false });
        }
        const dismiss = step(lost.state, { type: 'dismiss' });
        assert.equal(dismiss.close, true);
        assert.equal(dismiss.send, false);
        const reopened = approvalDialogState(dismiss.state.fields, 'approve-co-again');
        assert.notEqual(reopened.requestId, start.requestId);
        assert.deepEqual(reopened.fields, lost.state.fields);
        assert.equal(reopened.step, 'entry');
        assert.equal(reopened.payload, null);
        assert.deepEqual(approvalActions(reopened), ['Cancel', 'Continue']);
        const sending = step(step(reopened, { type: 'continue', today }).state, matchingApprove);
        assert.equal(sending.send, true);
        assert.equal(sending.state.requestId, 'approve-co-again');
        assert.deepEqual(sending.state.payload, ready.state.payload);
      },
    },
    {
      name: 'order changed stops and sends nothing',
      run(start) {
        const confirm = step(start, { type: 'continue', today });
        const stopped = step(confirm.state, { ...matchingApprove, matches: false });
        assert.equal(stopped.send, false);
        assert.equal(stopped.close, false);
        assert.equal(stopped.state.step, 'stopped');
        assert.equal(stopped.state.message, orderChangedMessage);
        assert.equal(stopped.state.fields.approvedBy, name);
        assert.deepEqual(approvalActions(stopped.state), ['Close']);
        assert.equal(step(stopped.state, matchingApprove).send, false);
      },
    },
    {
      name: 'the same target label on a different line stops and sends nothing',
      run(start) {
        const confirm = step(start, { type: 'continue', today });
        const matches = openedDraftHeld(pin, { ...draft, attributedLineId: 'ln-other-foundation' });
        const stopped = step(confirm.state, { ...matchingApprove, matches });
        assert.equal(matches, false);
        assert.equal(stopped.send, false);
        assert.equal(stopped.state.step, 'stopped');
        assert.equal(stopped.state.message, orderChangedMessage);
        assert.deepEqual(approvalActions(stopped.state), ['Close']);
      },
    },
    {
      name: 'a changed amount stops and the unedited pane can reopen with the held approval fields',
      run(start) {
        const changed = { ...draft, amountCents: 110_000, costCode: null };
        const confirm = step(start, { type: 'continue', today });
        const stopped = step(confirm.state, { ...matchingApprove, matches: openedDraftHeld(pin, changed) });
        assert.equal(stopped.state.step, 'stopped');
        assert.equal(stopped.send, false);
        const closed = step(stopped.state, { type: 'dismiss' });
        assert.equal(closed.close, true);
        assert.equal(closed.send, false);
        assert.equal(pendingChangeOrderDraft(null, changed), null);
        const edited = { description: 'Local edit', amount: '$1,000.00', attributedLineId: pin.attributedLineId, costCode: '' };
        assert.equal(pendingChangeOrderDraft(edited, changed), edited);
        const reopened = approvalDialogState(closed.state.fields, 'approve-co-changed');
        assert.deepEqual(reopened.fields, { approvedBy: name, approvedOn: today });
        const confirming = step(reopened, { type: 'continue', today });
        const submitting = step(confirming.state, { ...matchingApprove, matches: openedDraftHeld(changed, changed) });
        assert.equal(submitting.send, true);
        assert.equal(submitting.state.requestId, 'approve-co-changed');
      },
    },
    {
      name: 'a lost answer then the same approval closes and sends nothing more',
      run(start) {
        const ready = step(step(start, { type: 'continue', today }).state, matchingApprove);
        const lost = step(ready.state, { type: 'answered', message: messageForCode('server_unreachable') });
        const closed = step(lost.state, { type: 'settled', approved: fields });
        assert.equal(closed.close, true);
        assert.equal(closed.send, false);
      },
    },
    {
      name: 'a lost answer then someone else approved stops with only Close',
      run(start) {
        const ready = step(step(start, { type: 'continue', today }).state, matchingApprove);
        const lost = step(ready.state, { type: 'answered', message: messageForCode('server_unreachable') });
        for (const approved of [{ ...fields, approvedBy: 'Someone else' }, { ...fields, approvedOn: '2026-11-30' }]) {
          const stopped = step(lost.state, { type: 'settled', approved });
          assert.equal(stopped.send, false);
          assert.equal(stopped.close, false);
          assert.equal(stopped.state.step, 'stopped');
          assert.equal(stopped.state.message, approvedBySomeoneElseMessage);
          assert.deepEqual(approvalActions(stopped.state), ['Close']);
          assert.equal(step(stopped.state, matchingApprove).send, false);
        }
      },
    },
  ];

  for (const row of table) row.run(approvalDialogState(fields, 'approve-co-1'));
});

test('the customer and the day are required, and a future day is refused on its field', () => {
  const empty = approvalFieldErrors({ approvedBy: '   ', approvedOn: '' }, today);
  assert.equal(empty.approvedBy, messageForCode('approval_name_required'));
  assert.equal(empty.approvedOn, messageForCode('approval_date_invalid'));
  const future = approvalFieldErrors({ approvedBy: name, approvedOn: '2026-12-02' }, today);
  assert.equal(future.approvedOn, messageForCode('approval_date_invalid'));
  assert.equal(future.approvedBy, undefined);
  assert.equal(approvalFieldErrors({ approvedBy: name, approvedOn: '2026-02-30' }, today).approvedOn, messageForCode('approval_date_invalid'));
  const start = approvalDialogState({ approvedBy: '', approvedOn: '2026-12-02' }, 'approve-co-1');
  const stayed = step(start, { type: 'continue', today });
  assert.equal(stayed.send, false);
  assert.equal(stayed.state.step, 'entry');
  assert.equal(stayed.state.fieldErrors.approvedBy, 'approvedBy: must be at least 1 characters');
  assert.equal(stayed.state.fieldErrors.approvedOn, messageForCode('approval_date_invalid'));
  assert.equal(classifyApprovalRefusal(messageForCode('approval_date_invalid')).kind, 'field');
});

test('unsaved pane edits hold Approve back', () => {
  const order = { description: 'Add a side door', amountCents: 100_000, attributedLineId: 'ln-foundation', costCode: 'SYN-DOOR' };
  const saved = { description: order.description, amount: '$1,000.00', attributedLineId: 'ln-foundation', costCode: 'SYN-DOOR' };
  assert.equal(changeOrderDraftDirty(saved, order), false);
  assert.equal(changeOrderDraftDirty({ ...saved, description: 'Add two doors' }, order), true);
  const pane = readFileSync(new URL('./ChangeOrderPane.tsx', import.meta.url), 'utf8');
  assert.match(pane, /disabled=\{busy \|\| edited \|\| order.taxable === undefined\}[^>]*>Approve…<\/button>/);
  assert.match(pane, /if \(busy \|\| edited \|\| pin \|\| order\.status !== 'draft' \|\| order\.taxable === undefined\) return;/);
  assert.doesNotMatch(pane, /Customer name/);
  assert.doesNotMatch(pane, /Approval date/);
  assert.match(pane, /ApproveChangeOrderDialog/);
});

test('submit compares the opened order, not the rest of the book', () => {
  assert.equal(openedDraftHeld(pin, draft), true);
  assert.equal(openedDraftHeld(pin, { ...draft, amountCents: 100_001 }), false);
  assert.equal(openedDraftHeld({ ...pin, taxable: true }, { ...draft, taxable: false }), false);
  assert.equal(openedDraftHeld(pin, { ...draft, status: 'approved', approvedBy: name, approvedOn: today }), false);
  const dialog = readFileSync(new URL('./ApproveChangeOrderDialog.tsx', import.meta.url), 'utf8');
  assert.match(dialog, /approvalActions\(state\)\.map/);
  assert.match(dialog, /\{label\}/);
  assert.doesNotMatch(dialog, />Continue</);
  assert.doesNotMatch(dialog, /\bRetry\b/);
  assert.doesNotMatch(dialog, />Close</);
  assert.equal(closeAgainLine, 'Close this and open it again.');
  assert.equal(approvalConfirmation(pin.description, pin.amountCents), 'Approve Add a side door for $1,000.00?');
});

test('approval still requires the unchanged workspace writer and cannot join the device queue', () => {
  const book = syntheticDrawBook();
  const synced = localFromServer(book.jobId, { book, revision: 1, invoices: {} });
  const queued = enqueue(synced, { type: 'create_draft', drawId: 'synthetic-draft' }, () => 'synthetic-request');
  assert.ok(queued.ok);
  assert.equal(canRunOnline(queued.record), false);
  const approval = approvalCommand(pin.changeOrderId, fields);
  assert.equal(worksOffline(approval), false);
  assert.deepEqual(enqueue(queued.record, approval), {
    ok: false, record: queued.record, code: 'online_only', message: 'This action needs a connection and no unsent Draws edits.',
  });
  const dialog = readFileSync(new URL('./ApproveChangeOrderDialog.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(dialog, /queueBlocked|queueEmpty/);
});

function freshBook(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'approve-co-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const jobs = createJobStore(directory);
  const store = drawsStoreFor(jobs);
  createDrawBook({ store, actor, now: clock }, 'draws.create_book', {
    jobId: 'job-synthetic-1', requestId: 'create-book', book: syntheticDrawBook(),
  });
  const run = (name: string, input: Record<string, unknown>) => runOperation(jobs, name, { jobId: 'job-synthetic-1', ...input }, actor, clock, day);
  const record = () => {
    const saved = store.read('job-synthetic-1');
    assert.ok(saved);
    return saved;
  };
  return { run, record };
}

function ordersOf(book: DrawBook) {
  return book.changeOrders ?? [];
}

test('a recorded approval with a lost answer keeps its number, billable line and attachment', async (t) => {
  const { run, record } = freshBook(t);
  const added = run('draws.add_change_order', {
    baseRevision: record().revision, requestId: 'add-co',
    changeOrder: { taxable: true, changeOrderId: 'co-1', description: 'Add a side door', amountCents: 100_000, attributedLineId: 'ln-foundation', costCode: 'SYN-DOOR' },
  });
  assert.equal(added.ok, true);
  const attached = run('draws.attach_change_order_document', {
    baseRevision: record().revision, requestId: 'attach-co', changeOrderId: 'co-1',
    documentBase64: Buffer.from('Synthetic signed copy').toString('base64'),
    document: { fileName: 'signed-synthetic.txt', mediaType: 'text/plain' },
  });
  assert.equal(attached.ok, true);
  const opened = record();
  const screen: ScreenState = { book: opened.book, revision: opened.revision };
  const dialog = step(step(approvalDialogState(fields, 'approve-co-1'), { type: 'continue', today }).state, matchingApprove);
  assert.equal(dialog.send, true);
  const command = approvalCommand('co-1', dialog.state.payload!);
  let sent = 0;
  let saved = false;
  const lost = await runScreenCommand(screen, command, {
    actor, requestId: dialog.state.requestId, now: clock,
    onCommand: async (request) => {
      sent += 1;
      saved = run('draws.approve_change_order', {
        baseRevision: request.baseRevision, requestId: request.requestId,
        changeOrderId: command.changeOrderId, approvedBy: command.approvedBy, approvedOn: command.approvedOn,
      }).ok;
      throw new Error('lost answer');
    },
  });
  assert.equal(sent, 1);
  assert.equal(saved, true);
  assert.equal(lost.ok, false);
  assert.equal(lost.code, 'server_unreachable');
  assert.equal(screen.revision, opened.revision);
  const unanswered = step(dialog.state, { type: 'answered', message: messageForCode('server_unreachable') });
  assert.deepEqual(approvalActions(unanswered.state), ['Close']);
  const refreshed = record();
  const savedRevision = refreshed.revision;
  assert.equal(savedRevision, opened.revision + 1);
  const order = ordersOf(refreshed.book)[0];
  const lines = refreshed.book.lines.filter((line) => line.changeOrderId === 'co-1');
  assert.ok(order?.approval);
  assert.equal(order.approval.requestId, dialog.state.requestId);
  const settled = step(unanswered.state, { type: 'settled', approved: order.approval });
  assert.equal(settled.close, true);
  assert.equal(settled.send, false);
  assert.equal(order?.number, 1);
  assert.equal(order?.document?.fileName, 'signed-synthetic.txt');
  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.approvedCents, 100_000);
  assert.equal(ordersOf(record().book).length, 1);

  const dismissed = step(unanswered.state, { type: 'dismiss' });
  assert.equal(dismissed.close, true);
  assert.equal(dismissed.send, false);
  const reopened = approvalDialogState(dismissed.state.fields, 'approve-co-2');
  const fromConfirm = step(step(reopened, { type: 'continue', today }).state, matchingApprove);
  assert.equal(fromConfirm.send, true);
  assert.notEqual(fromConfirm.state.requestId, dialog.state.requestId);
  const alreadyApproved = run('draws.approve_change_order', {
    baseRevision: savedRevision, requestId: fromConfirm.state.requestId, changeOrderId: 'co-1', ...fromConfirm.state.payload!,
  });
  assert.equal(alreadyApproved.ok, false);
  if (alreadyApproved.ok) assert.fail('A second approval was accepted.');
  assert.equal(alreadyApproved.error.code, 'change_order_not_draft');
  const stopped = step(fromConfirm.state, { type: 'answered', message: alreadyApproved.error.message });
  assert.equal(stopped.state.step, 'stopped');
  assert.equal(stopped.state.message, alreadyApproved.error.message);
  assert.deepEqual(approvalActions(stopped.state), ['Close']);
  assert.equal(step(stopped.state, matchingApprove).send, false);

  const stale = run('draws.approve_change_order', {
    baseRevision: opened.revision, requestId: 'approve-co-stale',
    changeOrderId: 'co-1', approvedBy: name, approvedOn: today,
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(classifyApprovalRefusal(messageForCode(stale.error.code)).kind, 'stopped');
  assert.equal(record().revision, savedRevision);

  let serverCalls = 0;
  const second = await runScreenCommand(refreshed, command, {
    actor, requestId: 'approve-co-2', now: clock,
    onCommand: async () => {
      serverCalls += 1;
      return { ok: false, code: 'change_order_not_draft' };
    },
  });
  assert.equal(serverCalls, 0);
  assert.equal(second.ok, false);
  assert.equal(second.code, 'change_order_not_draft');
  const unsolicited = step(reopened, { type: 'answered', message: second.error ?? '' });
  assert.equal(unsolicited.state.step, 'entry');
  assert.equal(ordersOf(record().book).filter((item) => item.number != null).length, 1);
  assert.equal(record().book.lines.filter((line) => line.changeOrderId).length, 1);
});

test('the dialog and the catalog operation answer the same name and day', (t) => {
  const { run, record } = freshBook(t);
  const catalogToday = localBusinessDate(clock());
  const tomorrow = new Date(`${catalogToday}T00:00:00.000Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const tomorrowText = tomorrow.toISOString().slice(0, 10);
  const add = (id: string) => {
    const added = run('draws.add_change_order', {
      baseRevision: record().revision, requestId: `add-${id}`,
      changeOrder: { taxable: true, changeOrderId: id, description: 'Add a side door', amountCents: 100_000, attributedLineId: 'ln-foundation', costCode: 'SYN-DOOR' },
    });
    assert.equal(added.ok, true);
  };
  let request = 0;
  const answers = (id: string, approvedBy: string, approvedOn: string) => {
    const errors = approvalFieldErrors({ approvedBy, approvedOn }, catalogToday);
    const dialog = errors.approvedBy || errors.approvedOn
      ? { ok: false as const, message: errors.approvedBy ?? errors.approvedOn }
      : { ok: true as const, approvedBy: step(step(approvalDialogState({ approvedBy, approvedOn }, id), { type: 'continue', today: catalogToday }).state, { ...matchingApprove, today: catalogToday }).state.payload?.approvedBy };
    const catalog = run('draws.approve_change_order', {
      baseRevision: record().revision, requestId: `approve-${id}-${request++}`,
      changeOrderId: id, approvedBy, approvedOn,
    });
    const operation = catalog.ok
      ? { ok: true as const, approvedBy: ordersOf(record().book).find((order) => order.changeOrderId === id)?.approval?.approvedBy }
      : { ok: false as const, message: catalog.error.message };
    assert.deepEqual(dialog, operation);
  };
  add('co-long');
  answers('co-long', '', catalogToday);
  answers('co-long', '   ', catalogToday);
  answers('co-long', 'S'.repeat(201), catalogToday);
  answers('co-long', ` ${'S'.repeat(200)} `, catalogToday);
  answers('co-long', name, tomorrowText);
  add('co-spaces');
  answers('co-spaces', `  ${name}  `, catalogToday);
  add('co-200');
  answers('co-200', 'S'.repeat(200), catalogToday);
  add('co-today');
  answers('co-today', name, catalogToday);
});
