import assert from 'node:assert/strict';
import test from 'node:test';
import { startScheduleActions, startScheduleState, startScheduleSubmission, type StartScheduleOutcome, type StartScheduleState } from './start-schedule-form.ts';
import { defaultScheduleTemplateId, findScheduleTemplate, startFromTemplate } from './templates.ts';
import type { ScheduleStartRequest } from './sync.ts';

test('Start schedule dialog events keep the same inputs, guard sending and stopped states, and reopen with a fresh ID', () => {
  const fields = { template: defaultScheduleTemplateId, anchor: '2028-02-29' };
  const job = 'SYN-C3-FORM';
  const editing: StartScheduleState = { kind: 'editing' };
  let id = 0;
  const requests: unknown[] = [];
  const submit = (state: StartScheduleState, values = fields) => {
    const request = startScheduleSubmission(state, job, values.template, values.anchor, () => `start-${++id}`);
    if (request) requests.push(request);
    return request;
  };
  assert.deepEqual(startScheduleActions.editing, ['Cancel', 'Create']);
  assert.equal(id, 0);
  const request = submit(editing)!;
  const schedule = startFromTemplate(findScheduleTemplate(fields.template)!, job, fields.anchor);
  const cases: { outcome: StartScheduleOutcome; state: string; actions: string[] }[] = [
    { outcome: { kind: 'accepted', schedule, requestId: request.requestId, revision: 1 }, state: 'created', actions: [] },
    { outcome: { kind: 'queued' }, state: 'created', actions: [] },
    { outcome: { kind: 'refused', code: 'invalid_date', field: 'anchorDate', message: 'Invalid day' }, state: 'editing', actions: ['Cancel', 'Create'] },
    { outcome: { kind: 'refused', code: 'schedule_exists', message: 'Already exists' }, state: 'stopped', actions: ['Close'] },
    { outcome: { kind: 'refused', code: 'stale_base_revision', message: 'Changed' }, state: 'stopped', actions: ['Close'] },
    { outcome: { kind: 'refused', code: 'operation_not_hosted_yet', message: 'Not enabled' }, state: 'stopped', actions: ['Close'] },
    { outcome: { kind: 'refused', code: 'unauthorized', message: 'Sign in required' }, state: 'editing', actions: ['Cancel', 'Create'] },
    { outcome: { kind: 'no_answer' }, state: 'retry', actions: ['Cancel', 'Retry'] },
  ];
  for (const row of cases) {
    const next = startScheduleState(request, row.outcome);
    assert.equal(next.kind, row.state);
    assert.deepEqual(startScheduleActions[next.kind], row.actions);
    const count = requests.length;
    if (next.kind === 'retry') assert.equal(submit(next, { ...fields, anchor: '2028-03-01' }), request);
    if (next.kind === 'editing') {
      assert.deepEqual(
        next,
        row.outcome.kind === 'refused'
          ? { kind: 'editing', field: row.outcome.field, message: row.outcome.message }
          : next,
      );
    }
    if (next.kind === 'stopped') {
      assert.equal(submit(next), null);
      assert.equal(requests.length, count);
      const reopened: ScheduleStartRequest = submit(editing)!;
      assert.notEqual(reopened.requestId, request.requestId);
      assert.deepEqual({ ...reopened, requestId: request.requestId }, request);
    }
    assert.deepEqual(fields, { template: defaultScheduleTemplateId, anchor: '2028-02-29' });
  }
  assert.equal(submit({ kind: 'sending' }), null);
});
