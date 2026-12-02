import { drawJobSummary } from '../draws/sheet-figures.ts';
import type { DrawsStanding } from '../draws/http-transport.ts';
import { estimateRows, estimateTotalLabel } from '../estimate/model.ts';
import type { JobListEntry } from '../jobs/list.ts';
import type { JobSnapshot } from '../jobs/revision.ts';
import { needsConfirmation } from '../schedule/engine.ts';
import type { ScheduleDocument } from '../schedule/model.ts';

export function jobMoney(snapshot: JobSnapshot, standing: DrawsStanding | null, stage: JobListEntry['stage']) {
  if (standing?.kind === 'accepted') {
    const summary = drawJobSummary(standing.state.book);
    return { kind: 'contract' as const, summary };
  }
  if (standing?.kind !== 'prospect' && stage !== 'prospect') {
    if (standing !== null || stage !== null) return { kind: 'contract' as const, summary: null };
    return { kind: 'loading' as const };
  }
  if (!snapshot.draft) return { kind: 'no-estimate' as const };
  const { amounts, incompleteCount } = estimateTotalLabel(estimateRows(null, snapshot.draft));
  return { kind: 'estimate' as const, cents: amounts.afterMarkupCents, partial: incompleteCount > 0 };
}

export function jobSchedule(schedule: ScheduleDocument) {
  const open = schedule.tasks.filter((task) => !task.complete);
  const next = open.reduce<(typeof open)[number] | null>((first, task) =>
    task.start && (!first?.start || task.start < first.start) ? task : first, null);
  return { next, allDone: open.length === 0, toConfirm: needsConfirmation(schedule).length };
}

export type JobScheduleFacts = ReturnType<typeof jobSchedule> | null | 'unavailable' | 'loading';
