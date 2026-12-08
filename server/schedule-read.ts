import type { Packet } from '../src/jobs/packet.ts';
import { needsConfirmation, scheduleSummary } from '../src/schedule/engine.ts';
import { documentProblem, schedulePhaseTasks, scheduleTaskStatus, type IsoDate, type ScheduleDocument, type ScheduleTask } from '../src/schedule/model.ts';
import { OperationFailure, jobIdField, type OperationDefinition } from './catalog.ts';
import type { JobStore } from './job-store-types.ts';
import type { ScheduleReadHistoryEntry, ScheduleReadPort } from './runtime-ports.ts';

/** Copy only the customer-facing facts in the saved planner order. The Schedule already calculated the dates. */
export function readDatedScheduleFromPort(
  schedules: ScheduleReadPort,
  jobId: string,
  damagedMessage = 'The saved Schedule could not be read. The estimate was not accepted.',
): Packet['datedSchedule'] {
  const saved = schedules.read(jobId);
  if (!saved) return undefined;
  const { document } = saved;
  if (documentProblem(jobId, document)) {
    throw new OperationFailure('store_damaged', damagedMessage, { jobId });
  }
  const datedTasks = document.tasks.filter((task): task is ScheduleTask & { start: IsoDate; finish: IsoDate } =>
    task.start !== null && task.finish !== null);
  const dated = schedulePhaseTasks(document.phases, datedTasks).map(({ phase, tasks }) => ({
    phaseId: phase.phaseId,
    name: phase.name,
    tasks: tasks.map((task) => ({
      taskId: task.taskId,
      name: task.name,
      start: task.start,
      finish: task.finish,
      status: scheduleTaskStatus(task),
    })),
  }));
  return dated.length ? dated : undefined;
}

function historyView(entry: ScheduleReadHistoryEntry | null) {
  if (!entry) return null;
  return { revision: entry.revision, requestId: entry.requestId, actor: entry.actor, operation: entry.operation, at: entry.at };
}

function scheduleView(jobId: string, revision: number, document: ScheduleDocument) {
  return {
    jobId,
    revision,
    schedule: document,
    summary: scheduleSummary(document),
    needsConfirmation: needsConfirmation(document).map((task) => ({
      taskId: task.taskId,
      name: task.name,
      start: task.start,
      assignedContact: task.assignedContact,
    })),
  };
}

/** Shared `schedule.read` operation built over a Schedule read port (local disk or hosted runtime). */
export function createScheduleReadOperation(
  schedulesFor: (store: JobStore) => ScheduleReadPort,
  app = 'Schedule sheet (opening Schedule)',
): OperationDefinition {
  return {
    name: 'schedule.read',
    tool: 'schedule_read',
    title: 'Read a job schedule',
    description: 'Read a job schedule: every task with start, projected finish, duration, predecessor, lag, scheduleMode (pinned or dependency), contractor, confirmed and complete, plus who still needs to confirm and the saved history with person or agent.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'schedule',
    app,
    appRoutes: [],
    input: {
      properties: {
        jobId: jobIdField,
        revision: { type: 'integer', minimum: 1, description: 'Saved revision to read. Defaults to the latest.' },
      },
      required: ['jobId'],
    },
    run(context, input) {
      const jobId = input.jobId as string;
      const schedules = schedulesFor(context.store);
      const latest = schedules.read(jobId);
      if (!latest) throw new OperationFailure('unknown_schedule', `Job ${jobId} has no schedule yet. Start one with schedule.start.`);
      const wanted = typeof input.revision === 'number' ? input.revision : latest.revision;
      const found = schedules.readRevision(jobId, wanted);
      if (!found) throw new OperationFailure('unknown_revision', `The schedule for job ${jobId} has no saved revision ${wanted}.`, { latestRevision: latest.revision });
      return { ...scheduleView(jobId, found.revision, found.document), latestRevision: latest.revision, history: latest.history.map(historyView) };
    },
  };
}
