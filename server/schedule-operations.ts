/**
 * The Schedule operation catalog: every shipped Schedule operation, with one place each runs.
 *
 * The definitions use the same shape as the Estimate catalog (`name`, `tool`, `title`, `description`, `access`,
 * `revisioned`, `app`, `appRoutes`, `input`, `run`), so the shared HTTP, CLI and MCP catalog can register them
 * directly. Until that wiring lands, `runScheduleOperation` runs them with the same validation, revision checks,
 * idempotent retries and actor history.
 */
import { createHash } from 'node:crypto';
import { calendarMonth, entriesOn, isMonth } from '../src/schedule/calendar.ts';
import { applyScheduleEdit, needsConfirmation, recalculate, scheduleSummary, taskMoves, type ScheduleEdit } from '../src/schedule/engine.ts';
import { documentProblem, isIsoDate, localToday, ScheduleError, type ScheduleDocument } from '../src/schedule/model.ts';
import { findScheduleTemplate, scheduleTemplates, startFromTemplate } from '../src/schedule/templates.ts';
import type { ScheduleActor, ScheduleApplyResult, ScheduleHistoryEntry, ScheduleStore } from './schedule-store.ts';

// ---------------------------------------------------------------------------------------------------------------
// Results and errors

export type ScheduleOperationErrorCode =
  | 'invalid_input'
  | 'unknown_operation'
  | 'unknown_schedule'
  | 'unknown_revision'
  | 'unknown_template'
  | 'base_revision_required'
  | 'stale_base_revision'
  | 'request_id_reused'
  | 'schedule_exists'
  | 'store_damaged'
  | ScheduleError['code'];

export type ScheduleOperationRefusal = { code: ScheduleOperationErrorCode; message: string; details?: Record<string, unknown> };

export type ScheduleOperationAnswer =
  | { ok: true; operation: string; result: unknown }
  | { ok: false; operation: string; error: ScheduleOperationRefusal };

class OperationFailure extends Error {
  readonly code: ScheduleOperationErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ScheduleOperationErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** HTTP status for each refusal. The CLI and MCP report the same code. */
export function scheduleHttpStatus(answer: ScheduleOperationAnswer): number {
  if (answer.ok) return 200;
  switch (answer.error.code) {
    case 'unknown_operation':
    case 'unknown_schedule':
    case 'unknown_revision':
    case 'unknown_template':
      return 404;
    case 'base_revision_required':
      return 428;
    case 'stale_base_revision':
    case 'request_id_reused':
    case 'schedule_exists':
    case 'dependency_cycle':
    case 'task_exists':
    case 'task_has_successors':
    case 'task_undated':
      return 409;
    case 'store_damaged':
      return 503;
    default:
      return 400;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Input schemas: the same JSON Schema subset as the Estimate catalog.

export type FieldSchema =
  | { type: 'string'; description: string; pattern?: string; minLength?: number; maxLength?: number; enum?: string[]; nullable?: boolean }
  | { type: 'integer'; description: string; minimum?: number; nullable?: boolean }
  | { type: 'object'; description: string };

export type InputSchema = { properties: Record<string, FieldSchema>; required: string[] };

const idPattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$';
const datePattern = '^\\d{4}-\\d{2}-\\d{2}$';

const jobIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Job record ID, such as SYN-JOB-1.' };
const taskIdField: FieldSchema = { type: 'string', pattern: idPattern, description: 'Schedule task ID, such as framing. Task IDs never change.' };
const baseRevisionField: Extract<FieldSchema, { type: 'integer' }> = {
  type: 'integer',
  minimum: 1,
  description: 'Saved schedule revision this change is based on. A write against an older revision is refused with stale_base_revision and changes nothing.',
};
const requestIdField: FieldSchema = {
  type: 'string',
  pattern: idPattern,
  description: 'Idempotency key. Sending the same request again with the same requestId returns the original saved result; reusing it for a different request is refused with request_id_reused.',
};
const dateField = (description: string): Extract<FieldSchema, { type: 'string' }> => ({ type: 'string', pattern: datePattern, description });

function writeFields(extra: Record<string, FieldSchema>): Record<string, FieldSchema> {
  return { jobId: jobIdField, baseRevision: baseRevisionField, requestId: requestIdField, ...extra };
}

const writeRequired = ['jobId', 'baseRevision', 'requestId'];

export function jsonSchema(input: InputSchema): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(input.properties)) {
    if (field.type === 'integer' || field.type === 'string') {
      const { nullable, ...rest } = field;
      properties[name] = nullable ? { ...rest, type: [field.type, 'null'] } : rest;
    } else {
      properties[name] = field;
    }
  }
  return { type: 'object', properties, required: input.required, additionalProperties: false };
}

function invalid(field: string, reason: string): never {
  throw new OperationFailure('invalid_input', `${field}: ${reason}`, { field, reason });
}

function validateInput(definition: ScheduleOperationDefinition, raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('input', 'must be an object');
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(definition.input.properties, key)) invalid(key, 'is not an input of this operation');
  }
  for (const name of definition.input.required) {
    if (input[name] !== undefined) continue;
    if (name === 'baseRevision') {
      throw new OperationFailure('base_revision_required', 'baseRevision is required. Read the schedule first and send the revision your change is based on.', { field: name });
    }
    invalid(name, 'is required');
  }
  for (const [name, field] of Object.entries(definition.input.properties)) {
    const value = input[name];
    if (value === undefined) continue;
    if (field.type === 'string') {
      if (value === null) {
        if (!field.nullable) invalid(name, 'must be a string');
        continue;
      }
      if (typeof value !== 'string') invalid(name, 'must be a string');
      if (field.minLength != null && value.length < field.minLength) invalid(name, `must be at least ${field.minLength} characters`);
      if (field.maxLength != null && value.length > field.maxLength) invalid(name, `must be at most ${field.maxLength} characters`);
      if (field.pattern && !new RegExp(field.pattern).test(value)) invalid(name, 'has characters this field does not allow');
      if (field.enum && !field.enum.includes(value)) invalid(name, `must be one of ${field.enum.join(', ')}`);
      if (field.pattern === datePattern && !isIsoDate(value)) invalid(name, 'must be a real date written YYYY-MM-DD');
    } else if (field.type === 'integer') {
      if (value === null) {
        if (!field.nullable) invalid(name, 'must be a whole number');
        continue;
      }
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(name, 'must be a whole number');
      if (field.minimum != null && value < field.minimum) invalid(name, `must be at least ${field.minimum}`);
    } else if (!value || typeof value !== 'object' || Array.isArray(value)) {
      invalid(name, 'must be an object');
    }
  }
  return input;
}

// ---------------------------------------------------------------------------------------------------------------
// The catalog

export type ScheduleOperationContext = { store: ScheduleStore; actor: ScheduleActor; now: () => string; today: () => string };

export type ScheduleOperationDefinition = {
  /** Operation name. It is also the CLI command and the HTTP route `POST /api/operations/<name>`. */
  name: string;
  /** MCP tool name (MCP tool names avoid dots). */
  tool: string;
  title: string;
  description: string;
  access: 'read' | 'write';
  /** True when the write takes baseRevision and requestId. */
  revisioned: boolean;
  /** Where a person does the same thing in the app. */
  app: string;
  appRoutes: string[];
  input: InputSchema;
  run: (context: ScheduleOperationContext, input: Record<string, unknown>) => unknown;
};

function requestHash(operation: string, input: Record<string, unknown>, actor: ScheduleActor) {
  const { requestId: _ignored, ...rest } = input;
  return createHash('sha256').update(canonical({ operation, input: rest, actor })).digest('hex');
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function scheduleFailure(error: unknown): never {
  if (error instanceof ScheduleError) throw new OperationFailure(error.code, error.message, error.details);
  throw error;
}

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

function editWrite(context: ScheduleOperationContext, operation: string, input: Record<string, unknown>, edit: ScheduleEdit) {
  const jobId = input.jobId as string;
  const applied = context.store.apply(
    jobId,
    {
      requestId: input.requestId as string,
      baseRevision: input.baseRevision as number,
      contentHash: requestHash(operation, input, context.actor),
      meta: { actor: context.actor, operation, at: context.now() },
    },
    (current) => {
      try {
        return applyScheduleEdit(current, edit);
      } catch (error) {
        return scheduleFailure(error);
      }
    },
  );
  return writeAnswer(context.store, jobId, applied, input);
}

const appSheet = 'Schedule sheet';

function taskWrite(
  name: string,
  title: string,
  description: string,
  app: string,
  extra: Record<string, FieldSchema>,
  required: string[],
  toEdit: (input: Record<string, unknown>) => ScheduleEdit,
): ScheduleOperationDefinition {
  return {
    name,
    tool: name.replaceAll('.', '_'),
    title,
    description,
    access: 'write',
    revisioned: true,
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

export const scheduleOperations: readonly ScheduleOperationDefinition[] = [
  {
    name: 'schedule.templates',
    tool: 'schedule_templates',
    title: 'List schedule templates',
    description: 'List reusable schedule templates with their phases, tasks, durations and dependencies. Starting a schedule copies a template; the template never changes.',
    access: 'read',
    revisioned: false,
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
      const latest = readOrThrow(context.store, jobId);
      const wanted = typeof input.revision === 'number' ? input.revision : latest.revision;
      const found = context.store.readRevision(jobId, wanted);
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
    app: 'Schedule calendar',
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
      const found = readOrThrow(context.store, input.jobId as string);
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
      const applied = context.store.create(
        jobId,
        { requestId: input.requestId as string, contentHash: requestHash('schedule.start', input, context.actor), meta: { actor: context.actor, operation: 'schedule.start', at: context.now() } },
        () => {
          try {
            return startFromTemplate(template, jobId, typeof input.anchorDate === 'string' ? input.anchorDate : null);
          } catch (error) {
            return scheduleFailure(error);
          }
        },
      );
      return writeAnswer(context.store, jobId, applied, input);
    },
  },
  {
    name: 'schedule.anchor.set',
    tool: 'schedule_anchor_set',
    title: 'Set the job start date',
    description: 'Set the job start date that tasks without a predecessor start from. Dependency-driven tasks move with it; pinned tasks keep their firm dates. A confirmed task whose start moves keeps its contractor and becomes tentative.',
    access: 'write',
    revisioned: true,
    app: 'Schedule: Job start date',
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
    'Move a task to a firm start date (the phone Start quick edit). This pins the task: scheduleMode becomes pinned. Projected finish is recalculated from the current duration over workdays; later tasks that follow it move too. Any confirmed task whose start moves keeps its contractor and becomes tentative.',
    'Schedule sheet Start, phone Start quick edit',
    { start: dateField('New start date, YYYY-MM-DD.') },
    ['start'],
    (input) => ({ kind: 'moveStart', taskId: input.taskId as string, start: input.start as string }),
  ),
  taskWrite(
    'schedule.task.duration',
    'Set a task duration',
    'Set a task duration in workdays. Start stays; projected finish and later dependent tasks move.',
    'Schedule sheet Days',
    { durationDays: { type: 'integer', minimum: 1, description: 'Duration in workdays, 1 to 999.' } },
    ['durationDays'],
    (input) => ({ kind: 'setDuration', taskId: input.taskId as string, durationDays: input.durationDays as number }),
  ),
  taskWrite(
    'schedule.task.finish',
    'Set a task projected finish',
    'Set a task projected finish date. Start stays; the duration becomes the workdays from start to this finish.',
    'Schedule sheet Finish',
    { finish: dateField('Projected finish, YYYY-MM-DD, on or after the start.') },
    ['finish'],
    (input) => ({ kind: 'setFinish', taskId: input.taskId as string, finish: input.finish as string }),
  ),
  taskWrite(
    'schedule.task.link',
    'Set a task predecessor and lag',
    'Set what a task follows and the lag in workdays (negative overlaps). predecessorTaskId: a task ID to follow it, null to follow the job start date, or leave it out to keep the current predecessor (for example when changing only lagDays). scheduleMode is required so a firm date is never released by accident: dependency makes the task follow this link, pinned keeps its firm start. A link that would make a loop is refused with dependency_cycle and nothing changes.',
    'Schedule sheet After and lag',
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
    'Schedule sheet Pin and Unpin buttons',
    { scheduleMode: scheduleModeField },
    ['scheduleMode'],
    (input) => ({ kind: 'setScheduleMode', taskId: input.taskId as string, scheduleMode: input.scheduleMode as 'pinned' | 'dependency' }),
  ),
  taskWrite(
    'schedule.task.confirmation',
    'Confirm a task or mark it tentative',
    'Record whether the assigned contractor confirmed the task date. confirmed shows a solid dot on the calendar, tentative a question mark. A task with no date cannot be confirmed.',
    'Schedule sheet Confirmed toggle',
    { status: { type: 'string', enum: ['confirmed', 'tentative'], description: 'confirmed or tentative.' } },
    ['status'],
    (input) => ({ kind: 'setConfirmed', taskId: input.taskId as string, confirmed: input.status === 'confirmed' }),
  ),
  taskWrite(
    'schedule.task.assign',
    'Assign a contractor',
    'Set the contractor or trade for a task. An empty value clears it. Confirmation belongs to the assigned contractor, so assigning a different contractor or clearing it makes a confirmed task tentative; setting the same contractor again changes nothing.',
    'Schedule sheet Contractor',
    { assignedContact: { type: 'string', maxLength: 120, description: 'Contractor or trade name, up to 120 characters.' } },
    ['assignedContact'],
    (input) => ({ kind: 'assign', taskId: input.taskId as string, assignedContact: input.assignedContact as string }),
  ),
  taskWrite(
    'schedule.task.completion',
    'Mark a task done or open',
    'Mark a task done or open again. Dates and confirmation are unchanged.',
    'Schedule sheet Done',
    { status: { type: 'string', enum: ['complete', 'open'], description: 'complete or open.' } },
    ['status'],
    (input) => ({ kind: 'setComplete', taskId: input.taskId as string, complete: input.status === 'complete' }),
  ),
  taskWrite(
    'schedule.task.rename',
    'Rename a task',
    'Rename a task. Its ID, dates and links stay.',
    'Schedule sheet task name',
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
    app: 'Schedule sheet Add task',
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
    'Schedule sheet Remove',
    {},
    [],
    (input) => ({ kind: 'removeTask', taskId: input.taskId as string }),
  ),
  {
    name: 'schedule.save',
    tool: 'schedule_save',
    title: 'Save a whole schedule',
    description:
      'Save a whole schedule document, as the app does when it syncs device edits. The server checks every invariant (exact fields only, non-empty task names, no confirmed undated task), refuses loops, and recalculates dates. A task stays confirmed only when its recalculated start equals its confirmedForStart (the start the contractor confirmed) and its assignedContact equals its confirmedForContact (the contractor who confirmed); any other confirmed task becomes tentative, so changing or clearing a contractor needs a new confirmation. moves[] lists the tasks whose start or finish changed against the saved revision, with madeTentative when that move cost a confirmation; read the returned schedule for the final confirmation of each task. baseRevision 0 creates the schedule from this document (refused with stale_base_revision when one already exists).',
    access: 'write',
    revisioned: true,
    app: 'Schedule sync from this device',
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
      const sent = input.schedule as ScheduleDocument;
      const build = () => {
        try {
          return recalculate(sent);
        } catch (error) {
          return scheduleFailure(error);
        }
      };
      const request = {
        requestId: input.requestId as string,
        contentHash: requestHash('schedule.save', input, context.actor),
        meta: { actor: context.actor, operation: 'schedule.save', at: context.now() },
      };
      if (input.baseRevision === 0) {
        const created = context.store.create(jobId, request, build);
        if (created.status === 'rejected' && created.reason === 'schedule_exists') {
          const current = readOrThrow(context.store, jobId);
          throw new OperationFailure(
            'stale_base_revision',
            `Job ${jobId} already has a saved schedule at revision ${current.revision}. Nothing was saved. Read it and choose which copy to keep.`,
            { baseRevision: 0, serverRevision: current.revision },
          );
        }
        return writeAnswer(context.store, jobId, created, input);
      }
      const applied = context.store.apply(jobId, { ...request, baseRevision: input.baseRevision as number }, build);
      return writeAnswer(context.store, jobId, applied, input);
    },
  },
];

export function findScheduleOperation(name: string): ScheduleOperationDefinition | undefined {
  return scheduleOperations.find((operation) => operation.name === name || operation.tool === name);
}

/** The catalog without handlers, in the same shape as the Estimate catalog view. */
export function scheduleCatalogView() {
  return scheduleOperations.map((operation) => ({
    name: operation.name,
    title: operation.title,
    description: operation.description,
    access: operation.access,
    revisioned: operation.revisioned,
    idempotent: true,
    app: operation.app,
    http: [`POST /api/operations/${operation.name}`, ...operation.appRoutes],
    cli: `projects ${operation.name}`,
    mcpTool: operation.tool,
    inputSchema: jsonSchema(operation.input),
  }));
}

/** The actor shape shared with the Estimate catalog: `{ kind: 'person' | 'agent', label?: string }`, label up to 120 characters. */
export function validScheduleActor(value: unknown): ScheduleActor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const actor = value as Record<string, unknown>;
  if (actor.kind !== 'person' && actor.kind !== 'agent') return null;
  if (Object.keys(actor).some((key) => key !== 'kind' && key !== 'label')) return null;
  if (actor.label === undefined) return { kind: actor.kind };
  if (typeof actor.label !== 'string' || actor.label.length > 120) return null;
  return actor.label.trim() === '' ? { kind: actor.kind } : { kind: actor.kind, label: actor.label };
}

/** Run one Schedule operation. HTTP, CLI and MCP all end here once wired. */
export function runScheduleOperation(
  store: ScheduleStore,
  name: string,
  rawInput: unknown,
  actor: ScheduleActor,
  clock: { now?: () => string; today?: () => string } = {},
): ScheduleOperationAnswer {
  const definition = findScheduleOperation(name);
  if (!definition) {
    return { ok: false, operation: name, error: { code: 'unknown_operation', message: `There is no schedule operation named ${name}.` } };
  }
  const checkedActor = validScheduleActor(actor);
  if (!checkedActor) {
    return { ok: false, operation: definition.name, error: { code: 'invalid_input', message: 'actor must be { kind: "person" | "agent", label?: text up to 120 characters }.', details: { field: 'actor' } } };
  }
  try {
    const input = validateInput(definition, rawInput ?? {});
    const context: ScheduleOperationContext = {
      store,
      actor: checkedActor,
      now: clock.now ?? (() => new Date().toISOString()),
      today: clock.today ?? (() => localToday()),
    };
    return { ok: true, operation: definition.name, result: definition.run(context, input) };
  } catch (error) {
    if (error instanceof OperationFailure) {
      const refusal: ScheduleOperationRefusal = { code: error.code, message: error.message };
      if (error.details) refusal.details = error.details;
      return { ok: false, operation: definition.name, error: refusal };
    }
    if (error instanceof ScheduleError) {
      const refusal: ScheduleOperationRefusal = { code: error.code, message: error.message };
      if (error.details) refusal.details = error.details;
      return { ok: false, operation: definition.name, error: refusal };
    }
    if (error instanceof Error && error.message === 'store_damaged') {
      return { ok: false, operation: definition.name, error: { code: 'store_damaged', message: 'The local schedule store could not be read. It was not replaced.' } };
    }
    if (error instanceof Error && error.message === 'invalid_id') {
      return { ok: false, operation: definition.name, error: { code: 'invalid_input', message: 'An ID has characters IDs do not allow.' } };
    }
    throw error;
  }
}
