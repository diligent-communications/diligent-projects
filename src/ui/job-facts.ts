import { drawJobSummary } from '../draws/sheet-figures.ts';
import type { DrawsStanding } from '../draws/http-transport.ts';
import { estimatePendingTotal, estimateRows, readEstimateDraft } from '../estimate/model.ts';
import type { JobListEntry } from '../jobs/list.ts';
import type { JobSnapshot } from '../jobs/revision.ts';
import { needsConfirmation } from '../schedule/engine.ts';
import type { ScheduleDocument } from '../schedule/model.ts';

/** The stage here is the acceptance and signing standing. A Warranty designation is not one and says nothing about money. */
export function jobMoney(snapshot: JobSnapshot, standing: DrawsStanding | null, stage: Exclude<JobListEntry['stage'], 'warranty'>) {
  if (standing?.kind === 'accepted') {
    const summary = drawJobSummary(standing.state.book);
    return { kind: 'contract' as const, summary };
  }
  if (standing?.kind !== 'prospect' && stage !== 'prospect') {
    if (standing !== null || stage !== null) return { kind: 'contract' as const, summary: null };
    return { kind: 'loading' as const };
  }
  if (!snapshot.draft) return { kind: 'no-estimate' as const };
  const draft = readEstimateDraft(snapshot.draft);
  const { amounts, incompleteCount } = estimatePendingTotal(estimateRows(null, draft), draft);
  return { kind: 'estimate' as const, cents: amounts.totalCents, partial: incompleteCount > 0 };
}

export function jobSchedule(schedule: ScheduleDocument) {
  const open = schedule.tasks.filter((task) => !task.complete);
  const next = open.reduce<(typeof open)[number] | null>((first, task) =>
    task.start && (!first?.start || task.start < first.start) ? task : first, null);
  return { next, allDone: open.length === 0, toConfirm: needsConfirmation(schedule).length };
}

export type JobScheduleFacts = ReturnType<typeof jobSchedule> | null | 'unavailable' | 'loading';
