import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deriveDraft, readEstimateDraft, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import type { JobSnapshot } from '../jobs/revision.ts';
import type { ScheduleDocument, ScheduleTask } from '../schedule/model.ts';
import { displayDate } from './display-date.ts';
import { jobMoney, jobSchedule } from './job-facts.ts';

const template: EstimateTemplate = JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8'));
const job: JobSnapshot = {
  jobId: 'SYN-JOB-FACTS', customerName: 'Synthetic Customer', customerPhone: '',
  siteLabel: 'Synthetic Site', templateId: template.id, draft: null, documents: [],
};

test('Job money distinguishes a new estimate, partial prices and an unreadable Draw book', () => {
  assert.deepEqual(jobMoney(job, { kind: 'prospect' }, 'prospect'), { kind: 'no-estimate' });
  const draft = readEstimateDraft(setQuantity(deriveDraft(template, job.jobId), 'exterior-doors', 1));
  draft.taxRateBps = 825;
  draft.lines = draft.lines.map((line) => {
    if (line.lineId === 'materials') return { ...line, unitCostCents: null };
    return line.lineId === 'exterior-doors' ? { ...line, taxable: true } : line;
  });
  assert.deepEqual(jobMoney({ ...job, draft }, { kind: 'prospect' }, 'prospect'), {
    kind: 'estimate', cents: 53_584, partial: true,
  });
  assert.deepEqual(jobMoney(job, { kind: 'unknown', message: 'synthetic refusal' }, 'accepted'), {
    kind: 'contract', summary: null,
  });
});

test('Job picks the earliest dated open task and counts the same tasks still to confirm', () => {
  const task = (taskId: string, start: string, complete = false): ScheduleTask => ({
    taskId, name: taskId, start, complete, phaseId: 'sample', durationDays: 1, predecessorId: null,
    lagDays: 0, scheduleMode: 'pinned', pinnedStart: start, finish: start, assignedContact: 'Sample Trade',
    confirmed: false, confirmedForStart: null, confirmedForContact: null,
  });
  const schedule: ScheduleDocument = {
    jobId: job.jobId, anchorDate: null, templateId: 'sample', templateName: 'Sample',
    phases: [{ phaseId: 'sample', name: 'Sample' }],
    tasks: [task('Later', '2026-10-06'), task('Done', '2026-10-01', true), task('First open', '2026-10-05')],
  };
  const { next, toConfirm } = jobSchedule(schedule);
  assert.equal(next?.name, 'First open');
  assert.equal(displayDate(next?.start, 'header'), 'Mon Oct 5');
  assert.equal(next?.assignedContact, 'Sample Trade');
  assert.equal(next?.confirmed, false);
  assert.equal(toConfirm, 2);
  assert.deepEqual(jobSchedule({ ...schedule, tasks: [schedule.tasks[1]!] }), { next: null, allDone: true, toConfirm: 0 });
});
