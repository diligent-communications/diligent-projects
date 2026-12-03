/**
 * The Schedule workflow: every shipped Schedule operation, registered in the shared catalog by `operations.ts`.
 *
 * Every write, whether a single edit from an agent or the app's whole-document sync (`schedule.save`, which the app
 * sends through `POST /api/operations/schedule.save`), ends in `checkScheduleWrite`. That one function holds the rules
 * a saved schedule must keep, so the app cannot save anything an agent could not, and the reverse.
 *
 * Schedules have their own revision sequence in `schedules.json`, beside the job store in the same data directory.
 */
import { calendarMonth, entriesOn, isMonth } from '../src/schedule/calendar.ts';
import { applyScheduleEdit, needsConfirmation, recalculate, scheduleSummary, taskMoves, type ScheduleEdit } from '../src/schedule/engine.ts';
import { documentProblem, ScheduleError, type ScheduleDocument } from '../src/schedule/model.ts';
import { findScheduleTemplate, scheduleTemplates, startFromTemplate } from '../src/schedule/templates.ts';
import {
  OperationFailure,
  baseRevisionField as revisionInput,
  datePattern,
  idPattern,
  invalid,
  jobIdField,
  readJobOrThrow,
  requestIdField,
  requestHash,
  writeFields as catalogWriteFields,
  type FieldSchema,
  type OperationContext,
  type OperationDefinition,
  type Workflow,
} from './catalog.ts';
import type { JobStore } from './job-store.ts';
import { createScheduleStore, type ScheduleApplyResult, type ScheduleHistoryEntry, type ScheduleStore } from './schedule-store.ts';

// ---------------------------------------------------------------------------------------------------------------
// Store

const schedulesByJobStore = new WeakMap<JobStore, ScheduleStore>();

/** The schedule store beside a job store, in the same data directory. Opened once per job store. */
export function scheduleStoreFor(store: JobStore): ScheduleStore {
  let found = schedulesByJobStore.get(store);
  if (!found) {
    found = createScheduleStore(store.directory);
    schedulesByJobStore.set(store, found);
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// Refusals

/** Schedule refusal codes and their HTTP status. Engine codes not listed here (invalid_date and so on) are 400. */
const scheduleRefusals: Record<string, number> = {
  unknown_schedule: 404,
  schedule_exists: 409,
  dependency_cycle: 409,
  task_exists: 409,
  task_has_successors: 409,
  task_undated: 409,
  schedule_save_busy: 423,
};

/**
 * The refusal for a schedule save that Windows still held after the schedule store's bounded retry. Only the error the
 * store marks `scheduleSaveHeld` (a sharing-class failure of the final schedules.json replacement) becomes
 * `schedule_save_busy`, HTTP 423: nothing was committed and no receipt was recorded, so the same request can be sent
 * again. The rename error stays on the server as the cause; the answer names no local path. Any other error is
 * returned unchanged.
 */
function scheduleSaveRefusal(error: unknown, jobId: string): unknown {
  if ((error as { scheduleSaveHeld?: unknown } | null)?.scheduleSaveHeld !== true) return error;
  return Object.assign(new OperationFailure(
    'schedule_save_busy',
    `The schedule change was not committed because Windows is still using the schedule file. Nothing was saved to the schedule for job ${jobId}. Send the same request again shortly.`,
    { jobId },
  ), { cause: error });
}

/** Run one schedule store write, answering a held schedules.json replacement with `schedule_save_busy`. */
function heldSave(jobId: string, write: () => ScheduleApplyResult): ScheduleApplyResult {
  try {
    return write();
  } catch (error) {
    throw scheduleSaveRefusal(error, jobId);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Input fields

const taskIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Schedule task ID, such as framing. Task IDs never change.' };
const baseRevisionField = revisionInput('Saved schedule revision this change is based on. A write against an older revision is refused with stale_base_revision and changes nothing.');
const dateField = (description: string): Extract<FieldSchema, { type: 'string' }> => ({ type: 'string', pattern: datePattern, format: 'date', description });

function writeFields(extra: Record<string, FieldSchema>): Record<string, FieldSchema> {
  return catalogWriteFields(baseRevisionField, extra);
}

const writeRequired = ['jobId', 'baseRevision', 'requestId'];

// ---------------------------------------------------------------------------------------------------------------
// The one write rule

function scheduleFailure(error: unknown): never {
  if (error instanceof ScheduleError) throw new OperationFailure(error.code, error.message, error.details);
  throw error;
}

function sameJson(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The rules every saved schedule keeps, for every write: an agent's single edit, `schedule.start`, and the app's
 * whole-document sync. Returns the document to save, with every date recalculated and the confirmation rule applied
 * (a task stays confirmed only for the start and contractor that were confirmed).
 *
 * - Exact fields only, valid IDs and links, non-empty names, durations and lags in range, no confirmed undated task.
 * - No loops.
 * - The template and its phases do not change once the schedule exists, and a new schedule's phases are its
 *   template's. No operation edits phases, so no sync may either.
 * - A new schedule belongs to a job that exists.
 */
export function checkScheduleWrite(store: JobStore, jobId: string, previous: ScheduleDocument | null, next: unknown): ScheduleDocument {
  const problem = documentProblem(jobId, next);
  if (problem) invalid('schedule', problem);
  const document = next as ScheduleDocument;
  if (previous) {
    if (document.templateId !== previous.templateId || document.templateName !== previous.templateName || !sameJson(document.phases, previous.phases)) {
      invalid('schedule', 'the template and phases of a saved schedule cannot change');
    }
  } else {
    readJobOrThrow(store, jobId);
    const template = findScheduleTemplate(document.templateId);
    if (!template) throw new OperationFailure('unknown_template', `No schedule template has the ID ${document.templateId}.`);
    const templatePhases = template.phases.map((phase) => ({ phaseId: phase.phaseId, name: phase.name }));
    if (document.templateName !== template.name || !sameJson(document.phases, templatePhases)) {
      invalid('schedule', 'a new schedule must keep its template\'s name and phases');
    }
  }
  try {
    return recalculate(document);
  } catch (error) {
    return scheduleFailure(error);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Answers

function readOrThrow(store: ScheduleStore, jobId: string) {
  const found = store.read(jobId);
  if (!found) throw new OperationFailure('unknown_schedule', `Job ${jobId} has no schedule yet. Start one with schedule.start.`);
  return found;
}

function historyView(entry: ScheduleHistoryEntry | null) {
  if (!entry) return null;
  return { revision: entry.revision, requestId: entry.requestId, actor: entry.actor, operation: entry.operation, at: entry.at };
}

function scheduleView(jobId: string, revision: number, document: ScheduleDocument) {
  return {
    jobId,
    revision,
    schedule: document,
    summary: scheduleSummary(document),
    needsConfirmation: needsConfirmation(document).map((task) => ({ taskId: task.taskId, name: task.name, start: task.start, assignedContact: task.assignedContact })),
  };
}

function writeAnswer(store: ScheduleStore, jobId: string, applied: ScheduleApplyResult, input: Record<string, unknown>) {
  if (applied.status === 'rejected') {
    if (applied.reason === 'unknown_schedule') throw new OperationFailure('unknown_schedule', `Job ${jobId} has no schedule yet. Start one with schedule.start.`);
    if (applied.reason === 'schedule_exists') throw new OperationFailure('schedule_exists', `Job ${jobId} already has a schedule. Read it and edit it instead.`);
    throw new OperationFailure('request_id_reused', 'This requestId was already used for a different request. Nothing was saved. Use a new requestId for a new change.', {
      requestId: input.requestId,
    });
  }
  if (applied.status === 'conflict') {
    throw new OperationFailure(
      'stale_base_revision',
      `The schedule for job ${jobId} is at saved revision ${applied.serverRevision}, not ${String(input.baseRevision)}. Nothing was saved. Read the schedule and apply the change to the current revision.`,
      { baseRevision: input.baseRevision, serverRevision: applied.serverRevision },
    );
  }
  const latest = store.read(jobId);
  return {
    status: 'accepted',
    replayed: applied.replayed,
    requestId: applied.ack.requestId,
    baseRevision: applied.ack.baseRevision,
    latestRevision: latest?.revision ?? applied.ack.revision,
    history: historyView(applied.entry),
    /** Tasks whose dates this write changed, and whether a confirmed task became tentative. */
    moves: applied.previous ? taskMoves(applied.previous, applied.document) : [],
    ...scheduleView(jobId, applied.ack.revision, applied.document),
  };
}

function editWrite(context: OperationContext, operation: string, input: Record<string, unknown>, edit: ScheduleEdit) {
  const jobId = input.jobId as string;
  const schedules = scheduleStoreFor(context.store);
  const applied = heldSave(jobId, () => schedules.apply(
    jobId,
    {
      requestId: input.requestId as string,
      baseRevision: input.baseRevision as number,
      contentHash: requestHash(operation, input, context.actor),
      meta: { actor: context.actor, operation, at: context.now() },
    },
    (current) => {
      let edited: ScheduleDocument;
      try {
        edited = applyScheduleEdit(current, edit);
      } catch (error) {
        return scheduleFailure(error);
      }
      return checkScheduleWrite(context.store, jobId, current, edited);
    },
  ));
  return writeAnswer(schedules, jobId, applied, input);
}

const appSheet = 'Schedule sheet (opening Schedule)';

function taskWrite(
  name: string,
  title: string,
  description: string,
  app: string,
  extra: Record<string, FieldSchema>,
  required: string[],
  toEdit: (input: Record<string, unknown>) => ScheduleEdit,
): OperationDefinition {
  return {
    name,
    tool: name.replaceAll('.', '_'),
    title,
    description,
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: name === 'schedule.task.remove',
    subject: 'schedule',
    app,
    appRoutes: [],
    input: { properties: writeFields({ taskId: taskIdField, ...extra }), required: [...writeRequired, 'taskId', ...required] },
    run: (context, input) => editWrite(context, name, input, toEdit(input)),
  };
}

const scheduleModeField: FieldSchema = {
  type: 'string',
  enum: ['dependency', 'pinned'],
  description: 'dependency: the task follows its predecessor and lag (a pinned task is released). pinned: the task keeps its firm start date and the link is only recorded.',
};

export const scheduleOperations: readonly OperationDefinition[] = [
  {
    name: 'schedule.templates',
    tool: 'schedule_templates',
    title: 'List schedule templates',
    description: 'List reusable schedule templates with their phases, tasks, durations and dependencies. Starting a schedule copies a template; the template never changes.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'schedule',
    app: 'Schedule: Start schedule',
    appRoutes: [],
    input: { properties: {}, required: [] },
    run: () => scheduleTemplates,
  },
  {
    name: 'schedule.read',
    tool: 'schedule_read',
    title: 'Read a job schedule',
    description: 'Read a job schedule: every task with start, projected finish, duration, predecessor, lag, scheduleMode (pinned or dependency), contractor, confirmed and complete, plus who still needs to confirm and the saved history with person or agent.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'schedule',
    app: appSheet,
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
      const schedules = scheduleStoreFor(context.store);
      const latest = readOrThrow(schedules, jobId);
      const wanted = typeof input.revision === 'number' ? input.revision : latest.revision;
      const found = schedules.readRevision(jobId, wanted);
      if (!found) throw new OperationFailure('unknown_revision', `The schedule for job ${jobId} has no saved revision ${wanted}.`, { latestRevision: latest.revision });
      return { ...scheduleView(jobId, found.revision, found.document), latestRevision: latest.revision, history: latest.history.map(historyView) };
    },
  },
  {
    name: 'schedule.calendar',
    tool: 'schedule_calendar',
    title: 'Read the schedule calendar',
    description: 'Read one month of the schedule as Monday-to-Sunday weeks. Each day lists its tasks with marker confirmed (solid dot) or tentative (question mark). Tasks with no date are listed under undated. Reading never changes the schedule.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'schedule',
    app: 'Schedule: Calendar (browsing never writes)',
    appRoutes: [],
    input: {
      properties: {
        jobId: jobIdField,
        month: { type: 'string', pattern: '^\\d{4}-\\d{2}$', description: 'Month to show, YYYY-MM. Defaults to the current month.' },
        date: dateField('A day to describe in detail, YYYY-MM-DD.'),
      },
      required: ['jobId'],
    },
    run(context, input) {
      const found = readOrThrow(scheduleStoreFor(context.store), input.jobId as string);
      const today = context.today();
      const month = typeof input.month === 'string' ? input.month : today.slice(0, 7);
      if (!isMonth(month)) invalid('month', 'must be a month written YYYY-MM');
      const view = calendarMonth(found.document, month, today);
      const date = typeof input.date === 'string' ? input.date : null;
      return { jobId: found.jobId, revision: found.revision, today, ...view, day: date ? { date, entries: entriesOn(found.document, date) } : null };
    },
  },
  {
    name: 'schedule.start',
    tool: 'schedule_start',
    title: 'Start a schedule from a template',
    description: 'Create the schedule for a job by copying a template. Tasks start tentative, unassigned and dependency-driven from the job start date. Refused with schedule_exists when the job already has a schedule; repeating the same requestId returns the first result.',
    access: 'write',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'schedule',
    app: 'Schedule: Start schedule',
    appRoutes: [],
    input: {
      properties: {
        jobId: jobIdField,
        requestId: requestIdField,
        templateId: { type: 'string', pattern: idPattern, description: 'Template ID. Defaults to house-build-starter.' },
        anchorDate: dateField('Job start date, YYYY-MM-DD. Leave it out to start with undated tasks.'),
      },
      required: ['jobId', 'requestId'],
    },
    run(context, input) {
      const jobId = input.jobId as string;
      const templateId = typeof input.templateId === 'string' ? input.templateId : 'house-build-starter';
      const template = findScheduleTemplate(templateId);
      if (!template) throw new OperationFailure('unknown_template', `No schedule template has the ID ${templateId}.`);
      readJobOrThrow(context.store, jobId);
      const schedules = scheduleStoreFor(context.store);
      const applied = heldSave(jobId, () => schedules.create(
        jobId,
        { requestId: input.requestId as string, contentHash: requestHash('schedule.start', input, context.actor), meta: { actor: context.actor, operation: 'schedule.start', at: context.now() } },
        () => {
          let started: ScheduleDocument;
          try {
            started = startFromTemplate(template, jobId, typeof input.anchorDate === 'string' ? input.anchorDate : null);
          } catch (error) {
            return scheduleFailure(error);
          }
          return checkScheduleWrite(context.store, jobId, null, started);
        },
      ));
      return writeAnswer(schedules, jobId, applied, input);
    },
  },
  {
    name: 'schedule.anchor.set',
    tool: 'schedule_anchor_set',
    title: 'Set the job start date',
    description: 'Set the job start date that tasks without a predecessor start from. Dependency-driven tasks move with it; pinned tasks keep their firm dates, and a task marked done keeps its dates and confirmation. A confirmed task whose start moves keeps its contractor and becomes tentative.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'schedule',
    app: 'Schedule: Start in the header line, then Job start date or Clear job start',
    appRoutes: [],
    input: {
      properties: writeFields({
        anchorDate: { ...dateField('Job start date, YYYY-MM-DD, or null to clear it. Clearing leaves tasks that follow the job start undated and tentative.'), nullable: true },
      }),
      required: [...writeRequired, 'anchorDate'],
    },
    run: (context, input) => editWrite(context, 'schedule.anchor.set', input, { kind: 'setAnchor', anchorDate: input.anchorDate as string | null }),
  },
  taskWrite(
    'schedule.task.start',
    'Move a task start',
    'Move a task to a firm start date (the phone Start quick edit). This pins the task: scheduleMode becomes pinned. Projected finish is recalculated from the current duration over workdays; later open tasks that follow it move too; a task marked done stays where it is. Any confirmed task whose start moves keeps its contractor and becomes tentative.',
    'Schedule sheet: Start; task pane: Start',
    { start: dateField('New start date, YYYY-MM-DD.') },
    ['start'],
    (input) => ({ kind: 'moveStart', taskId: input.taskId as string, start: input.start as string }),
  ),
  taskWrite(
    'schedule.task.duration',
    'Set a task duration',
    'Set a task duration in workdays. Start stays; projected finish and later open dependent tasks move (a task marked done stays where it is).',
    'Schedule sheet: Days; task pane: Days',
    { durationDays: { type: 'integer', minimum: 1, description: 'Duration in workdays, 1 to 999.' } },
    ['durationDays'],
    (input) => ({ kind: 'setDuration', taskId: input.taskId as string, durationDays: input.durationDays as number }),
  ),
  taskWrite(
    'schedule.task.finish',
    'Set a task projected finish',
    'Set a task projected finish date. Start stays; the duration becomes the workdays from start to this finish.',
    'Schedule sheet: Finish; task pane: Finish',
    { finish: dateField('Projected finish, YYYY-MM-DD, on or after the start.') },
    ['finish'],
    (input) => ({ kind: 'setFinish', taskId: input.taskId as string, finish: input.finish as string }),
  ),
  taskWrite(
    'schedule.task.link',
    'Set a task predecessor and lag',
    'Set what a task follows and the lag in workdays (negative overlaps). predecessorTaskId: a task ID to follow it, null to follow the job start date, or leave it out to keep the current predecessor (for example when changing only lagDays). scheduleMode is required so a firm date is never released by accident: dependency makes the task follow this link, pinned keeps its firm start. A link that would make a loop is refused with dependency_cycle and nothing changes.',
    'Task pane: Follows and Lag in workdays',
    {
      predecessorTaskId: {
        type: 'string',
        pattern: idPattern,
        nullable: true,
        description: 'Task this one follows, null to follow the job start date, or leave it out to keep the current predecessor.',
      },
      lagDays: { type: 'integer', minimum: -250, description: 'Workdays after the predecessor finishes, -250 to 250. 0 starts the next workday.' },
      scheduleMode: scheduleModeField,
    },
    ['lagDays', 'scheduleMode'],
    (input) => ({
      kind: 'link',
      taskId: input.taskId as string,
      // Omitted keeps the current predecessor; an explicit null unlinks.
      ...(input.predecessorTaskId === undefined ? {} : { predecessorId: input.predecessorTaskId as string | null }),
      lagDays: input.lagDays as number,
      scheduleMode: input.scheduleMode as 'pinned' | 'dependency',
    }),
  ),
  taskWrite(
    'schedule.task.mode',
    'Pin or release a task',
    'pinned fixes the task at its current start date; dependency releases a pin so the task follows its predecessor and lag again.',
    'Task pane: Pin and Unpin',
    { scheduleMode: scheduleModeField },
    ['scheduleMode'],
    (input) => ({ kind: 'setScheduleMode', taskId: input.taskId as string, scheduleMode: input.scheduleMode as 'pinned' | 'dependency' }),
  ),
  taskWrite(
    'schedule.task.confirmation',
    'Confirm a task or mark it tentative',
    'Record whether the assigned contractor confirmed the task date. confirmed shows a solid dot on the calendar, tentative a question mark. A task with no date cannot be confirmed.',
    'Schedule sheet: Confirmed toggle',
    { status: { type: 'string', enum: ['confirmed', 'tentative'], description: 'confirmed or tentative.' } },
    ['status'],
    (input) => ({ kind: 'setConfirmed', taskId: input.taskId as string, confirmed: input.status === 'confirmed' }),
  ),
  taskWrite(
    'schedule.task.assign',
    'Assign a contractor',
    'Set the contractor or trade for a task. An empty value clears it. Confirmation belongs to the assigned contractor, so assigning a different contractor or clearing it makes a confirmed task tentative; setting the same contractor again changes nothing.',
    'Schedule sheet: Contractor; task pane: Contractor',
    { assignedContact: { type: 'string', maxLength: 120, description: 'Contractor or trade name, up to 120 characters.' } },
    ['assignedContact'],
    (input) => ({ kind: 'assign', taskId: input.taskId as string, assignedContact: input.assignedContact as string }),
  ),
  taskWrite(
    'schedule.task.completion',
    'Mark a task done or open',
    'Mark a task done or open again. Marking it done keeps its dates and confirmation, and it stays where it is when earlier dates move. Marking it open again returns it to normal scheduling, which can move it and the tasks after it; a confirmed task whose start moves becomes tentative.',
    'Schedule sheet: Done; task pane: Done',
    { status: { type: 'string', enum: ['complete', 'open'], description: 'complete or open.' } },
    ['status'],
    (input) => ({ kind: 'setComplete', taskId: input.taskId as string, complete: input.status === 'complete' }),
  ),
  taskWrite(
    'schedule.task.rename',
    'Rename a task',
    'Rename a task. Its ID, dates and links stay.',
    'Schedule sheet: Task; task pane: Task',
    { name: { type: 'string', minLength: 1, maxLength: 160, description: 'Task name.' } },
    ['name'],
    (input) => ({ kind: 'rename', taskId: input.taskId as string, name: input.name as string }),
  ),
  {
    name: 'schedule.task.add',
    tool: 'schedule_task_add',
    title: 'Add a task',
    description: 'Add a dependency-driven task to a phase. It starts tentative and unassigned.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'schedule',
    app: 'Schedule sheet: + Add task',
    appRoutes: [],
    input: {
      properties: writeFields({
        taskId: taskIdField,
        phaseId: { type: 'string', pattern: idPattern, description: 'Phase to add it to.' },
        name: { type: 'string', minLength: 1, maxLength: 160, description: 'Task name.' },
        durationDays: { type: 'integer', minimum: 1, description: 'Duration in workdays.' },
        predecessorTaskId: { type: 'string', pattern: idPattern, description: 'Task this one follows. Leave it out to follow the job start date.' },
        lagDays: { type: 'integer', minimum: -250, description: 'Workdays after the predecessor finishes. Defaults to 0.' },
      }),
      required: [...writeRequired, 'taskId', 'phaseId', 'name', 'durationDays'],
    },
    run: (context, input) => editWrite(context, 'schedule.task.add', input, {
      kind: 'addTask',
      task: {
        taskId: input.taskId as string,
        phaseId: input.phaseId as string,
        name: input.name as string,
        durationDays: input.durationDays as number,
        predecessorId: typeof input.predecessorTaskId === 'string' ? input.predecessorTaskId : null,
        lagDays: typeof input.lagDays === 'number' ? input.lagDays : 0,
      },
    }),
  },
  taskWrite(
    'schedule.task.remove',
    'Remove a task',
    'Remove a task. Refused with task_has_successors while other tasks follow it.',
    'Task pane: Remove',
    {},
    [],
    (input) => ({ kind: 'removeTask', taskId: input.taskId as string }),
  ),
  {
    name: 'schedule.save',
    tool: 'schedule_save',
    title: 'Save a whole schedule',
    description:
      'Save a whole schedule document, as the app does when it syncs device edits. The server checks the same rules as every single-task edit (exact fields only, non-empty task names, no confirmed undated task, the template and phases unchanged), refuses loops, and recalculates dates; a task marked done keeps its start. A task stays confirmed only when its recalculated start equals its confirmedForStart (the start the contractor confirmed) and its assignedContact equals its confirmedForContact (the contractor who confirmed); any other confirmed task becomes tentative, so changing or clearing a contractor needs a new confirmation. moves[] lists the tasks whose start or finish changed against the saved revision, with madeTentative when that move cost a confirmation; read the returned schedule for the final confirmation of each task. baseRevision 0 creates the schedule from this document (refused with stale_base_revision when one already exists).',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: true,
    subject: 'schedule',
    app: 'Schedule sync from this device (every sheet edit, Keep my copy)',
    appRoutes: [],
    input: {
      properties: writeFields({
        baseRevision: { ...baseRevisionField, minimum: 0, description: `${baseRevisionField.description} Use 0 to create a schedule from this document.` },
        schedule: { type: 'object', description: 'The full schedule document.' },
      }),
      required: [...writeRequired, 'schedule'],
    },
    run(context, input) {
      const jobId = input.jobId as string;
      const problem = documentProblem(jobId, input.schedule);
      if (problem) invalid('schedule', problem);
      const schedules = scheduleStoreFor(context.store);
      const request = {
        requestId: input.requestId as string,
        contentHash: requestHash('schedule.save', input, context.actor),
        meta: { actor: context.actor, operation: 'schedule.save', at: context.now() },
      };
      if (input.baseRevision === 0) {
        const created = heldSave(jobId, () => schedules.create(jobId, request, () => checkScheduleWrite(context.store, jobId, null, input.schedule)));
        if (created.status === 'rejected' && created.reason === 'schedule_exists') {
          const current = readOrThrow(schedules, jobId);
          throw new OperationFailure(
            'stale_base_revision',
            `Job ${jobId} already has a saved schedule at revision ${current.revision}. Nothing was saved. Read it and choose which copy to keep.`,
            { baseRevision: 0, serverRevision: current.revision },
          );
        }
        return writeAnswer(schedules, jobId, created, input);
      }
      const applied = heldSave(jobId, () => schedules.apply(jobId, { ...request, baseRevision: input.baseRevision as number }, (current) => checkScheduleWrite(context.store, jobId, current, input.schedule)));
      return writeAnswer(schedules, jobId, applied, input);
    },
  },
];

export const scheduleWorkflow: Workflow = { name: 'schedule', operations: scheduleOperations, refusals: scheduleRefusals };
