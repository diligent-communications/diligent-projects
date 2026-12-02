import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { createDrawBook, drawsStoreFor } from '../../server/draws-operations.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation } from '../../server/operations.ts';
import { resultFromOperationAnswer, runScreenCommand, type ScreenState } from './client.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { messageForCode, type Actor, type DrawBook } from './model.ts';
import {
  approvalActions, approvalCommand, approvalConfirmation, approvalDialogState, approvalFieldErrors, approvalPinDrift,
  approvalTransition, changeOrderDraftDirty, classifyApprovalRefusal, closeAgainLine,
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
        const sending = step(again.state, { type: 'approve', today });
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
        const ready = step(step(start, { type: 'continue', today }).state, { type: 'approve', today });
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
        for (const message of [messageForCode('stale_base_revision'), messageForCode('change_order_not_draft'), 'These Draws are at saved revision 4, not 3. Nothing was saved.']) {
          const ready = step(step(start, { type: 'continue', today }).state, { type: 'approve', today });
          const stopped = step(ready.state, { type: 'answered', message });
          assert.equal(stopped.send, false);
          assert.equal(stopped.close, false);
          assert.equal(stopped.state.step, 'stopped');
          assert.equal(stopped.state.message, message);
          assert.equal(stopped.state.fields.approvedBy, name);
          assert.deepEqual(approvalActions(stopped.state), ['Close']);
          let writes = ready.send ? 1 : 0;
          for (const event of [
            { type: 'approve', today },
            { type: 'retry' },
            { type: 'continue', today },
            { type: 'edit', field: 'approvedBy', value: 'Someone else' },
          ] as const) {
            const later = step(stopped.state, event);
            if (later.send) writes += 1;
            assert.equal(later.state.step, 'stopped');
          }
          assert.equal(writes, 1, message);
          const closed = step(stopped.state, { type: 'dismiss' });
          assert.equal(closed.close, true);
          assert.equal(closed.send, false);
        }
      },
    },
    {
      name: 'no answer, Retry, Close and reopen',
      run(start) {
        const ready = step(step(start, { type: 'continue', today }).state, { type: 'approve', today });
        const lost = step(ready.state, { type: 'answered', message: messageForCode('server_unreachable') });
        assert.equal(lost.state.step, 'unanswered');
        assert.equal(lost.state.payload?.approvedBy, name);
        assert.deepEqual(approvalActions(lost.state), ['Cancel', 'Retry']);
        const retry = step(lost.state, { type: 'retry' });
        assert.equal(retry.send, true);
        assert.equal(retry.state.requestId, start.requestId);
        assert.deepEqual(retry.state.payload, ready.state.payload);
        assert.deepEqual(approvalActions(retry.state), []);
        const dismiss = step(lost.state, { type: 'dismiss' });
        assert.equal(dismiss.close, true);
        assert.equal(dismiss.send, false);
        const reopened = approvalDialogState(lost.state.fields, 'approve-co-again');
        assert.notEqual(reopened.requestId, start.requestId);
        assert.deepEqual(reopened.fields, lost.state.fields);
        assert.equal(reopened.step, 'entry');
        assert.equal(reopened.payload, null);
        assert.deepEqual(approvalActions(reopened), ['Cancel', 'Continue']);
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
  assert.equal(stayed.state.fieldErrors.approvedBy, messageForCode('approval_name_required'));
  assert.equal(stayed.state.fieldErrors.approvedOn, messageForCode('approval_date_invalid'));
  assert.equal(classifyApprovalRefusal(messageForCode('approval_date_invalid')).kind, 'field');
});

test('unsaved pane edits hold Approve back', () => {
  const order = { description: 'Add a side door', amountCents: 100_000, attributedLineId: 'ln-foundation', costCode: 'SYN-DOOR' };
  const saved = { description: order.description, amount: '$1,000.00', attributedLineId: 'ln-foundation', costCode: 'SYN-DOOR' };
  assert.equal(changeOrderDraftDirty(saved, order), false);
  assert.equal(changeOrderDraftDirty({ ...saved, description: 'Add two doors' }, order), true);
  const pane = readFileSync(new URL('./ChangeOrderPane.tsx', import.meta.url), 'utf8');
  assert.match(pane, /disabled=\{busy \|\| edited\}[^>]*>Approve…<\/button>/);
  assert.match(pane, /if \(busy \|\| edited \|\| pin \|\| order\.status !== 'draft'\) return;/);
  assert.doesNotMatch(pane, /Customer name/);
  assert.doesNotMatch(pane, /Approval date/);
  assert.match(pane, /ApproveChangeOrderDialog/);
});

test('a changed book or an order already approved stops the dialog', () => {
  const pin = {
    changeOrderId: 'co-1', description: 'Add a side door', amountCents: 100_000, lineLabel: 'Foundation', documentSha256: 'abc',
  };
  assert.equal(approvalPinDrift(pin, { ...pin, status: 'draft' }), null);
  assert.equal(approvalPinDrift(pin, { ...pin, status: 'approved' }), messageForCode('change_order_not_draft'));
  assert.equal(approvalPinDrift(pin, { ...pin, status: 'draft', amountCents: 100_001 }), messageForCode('stale_base_revision'));
  const start = approvalDialogState(fields, 'approve-co-1');
  const drifted = step(start, { type: 'drift', message: messageForCode('stale_base_revision') });
  assert.equal(drifted.send, false);
  assert.equal(drifted.state.step, 'stopped');
  assert.equal(step(drifted.state, { type: 'approve', today }).send, false);
  assert.equal(closeAgainLine, 'Close this and open it again.');
  assert.equal(approvalConfirmation(pin.description, pin.amountCents), 'Approve Add a side door for $1,000.00?');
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

test('a lost answer and Retry give one approval, one number, one billable line, and keep the attachment', async (t) => {
  const { run, record } = freshBook(t);
  const added = run('draws.add_change_order', {
    baseRevision: record().revision, requestId: 'add-co',
    changeOrder: { changeOrderId: 'co-1', description: 'Add a side door', amountCents: 100_000, attributedLineId: 'ln-foundation', costCode: 'SYN-DOOR' },
  });
  assert.equal(added.ok, true);
  const attached = run('draws.attach_change_order_document', {
    baseRevision: record().revision, requestId: 'attach-co', changeOrderId: 'co-1',
    documentBase64: Buffer.from('Synthetic signed copy').toString('base64'),
    document: { fileName: 'signed-synthetic.txt', mediaType: 'text/plain' },
  });
  assert.equal(attached.ok, true);
  const opened = record();
  let screen: ScreenState = { book: opened.book, revision: opened.revision };
  const dialog = step(step(approvalDialogState(fields, 'approve-co-1'), { type: 'continue', today }).state, { type: 'approve', today });
  assert.equal(dialog.send, true);
  const command = approvalCommand('co-1', dialog.state.payload!);
  let lose = true;
  const send = () => runScreenCommand(screen, command, {
    actor, requestId: dialog.state.requestId, now: clock,
    onCommand: async (request) => {
      const answer = run('draws.approve_change_order', {
        baseRevision: request.baseRevision, requestId: request.requestId,
        changeOrderId: command.changeOrderId, approvedBy: command.approvedBy, approvedOn: command.approvedOn,
      });
      if (lose) throw new Error('lost answer');
      return resultFromOperationAnswer(answer);
    },
  });
  const lost = await send();
  assert.equal(lost.ok, false);
  assert.equal(lost.code, 'server_unreachable');
  assert.equal(screen.revision, opened.revision);
  const unanswered = step(dialog.state, { type: 'answered', message: messageForCode('server_unreachable') });
  const retry = step(unanswered.state, { type: 'retry' });
  assert.equal(retry.send, true);
  assert.equal(retry.state.requestId, 'approve-co-1');
  assert.deepEqual(retry.state.payload, dialog.state.payload);
  const savedRevision = record().revision;
  lose = false;
  const answered = await send();
  assert.equal(answered.ok, true);
  assert.equal(record().revision, savedRevision);
  const order = ordersOf(answered.state.book)[0];
  const lines = answered.state.book.lines.filter((line) => line.changeOrderId === 'co-1');
  assert.equal(order?.number, 1);
  assert.equal(order?.document?.fileName, 'signed-synthetic.txt');
  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.approvedCents, 100_000);
  assert.equal(ordersOf(record().book).length, 1);

  const stale = run('draws.approve_change_order', {
    baseRevision: opened.revision, requestId: 'approve-co-stale',
    changeOrderId: 'co-1', approvedBy: name, approvedOn: today,
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(classifyApprovalRefusal(messageForCode(stale.error.code)).kind, 'stopped');
  assert.equal(record().revision, savedRevision);

  screen = { book: record().book, revision: record().revision };
  let serverCalls = 0;
  const second = await runScreenCommand(screen, command, {
    actor, requestId: 'approve-co-2', now: clock,
    onCommand: async () => {
      serverCalls += 1;
      return { ok: false, code: 'change_order_not_draft' };
    },
  });
  assert.equal(serverCalls, 0);
  assert.equal(second.ok, false);
  assert.equal(second.code, 'change_order_not_draft');
  const stopped = step(approvalDialogState(fields, 'approve-co-2'), { type: 'answered', message: second.error ?? '' });
  assert.equal(stopped.state.step, 'entry');
  const fromConfirm = step(step(step(approvalDialogState(fields, 'approve-co-2'), { type: 'continue', today }).state, { type: 'approve', today }).state, {
    type: 'answered', message: messageForCode('change_order_not_draft'),
  });
  assert.equal(fromConfirm.state.step, 'stopped');
  assert.equal(step(fromConfirm.state, { type: 'approve', today }).send, false);
  assert.equal(ordersOf(record().book).filter((item) => item.number != null).length, 1);
  assert.equal(record().book.lines.filter((line) => line.changeOrderId).length, 1);
});
