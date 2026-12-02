/**
 * Schedule domain types and date-only workday math.
 *
 * Dates are ISO `YYYY-MM-DD` strings. All arithmetic runs on whole UTC day numbers, so no time zone or daylight
 * saving change can shift a date. Workdays are Monday to Friday.
 */

export type IsoDate = string;

/**
 * How a task's start is decided.
 * - `dependency`: start follows the predecessor's finish plus lag, or the job anchor date when there is no predecessor.
 * - `pinned`: start is the firm date in `pinnedStart`; the predecessor and lag are kept but do not move it.
 */
export type ScheduleMode = 'pinned' | 'dependency';

export type ScheduleTask = {
  /** Stable ID. It never changes when the task is renamed or moved. */
  taskId: string;
  phaseId: string;
  name: string;
  /** Workdays, 1 or more. */
  durationDays: number;
  predecessorId: string | null;
  /** Workdays after the predecessor's finish (or after the anchor date). Zero, positive or negative. */
  lagDays: number;
  scheduleMode: ScheduleMode;
  /** The firm start date. Set only when `scheduleMode` is `pinned`. */
  pinnedStart: IsoDate | null;
  /** Calculated start, or null when the task has no date yet (no anchor date upstream). */
  start: IsoDate | null;
  /** Calculated projected finish, or null with `start`. */
  finish: IsoDate | null;
  /** Contractor or trade doing the work. Empty when nobody is assigned. Kept when the task moves. */
  assignedContact: string;
  /** True when the assigned contractor confirmed the current date. A move to a new start date makes it false. */
  confirmed: boolean;
  /**
   * The exact start date that was confirmed, or null while tentative. A task stays confirmed only while its start
   * equals this date, so any move (by any edit, device sync or agent save) makes it tentative until it is confirmed
   * again for the new date.
   */
  confirmedForStart: IsoDate | null;
  /**
   * The contractor who confirmed, or null while tentative. A task stays confirmed only while its assigned contractor is
   * still this one, so reassigning or clearing the contractor (by any edit, device sync or agent save) makes it
   * tentative until the new contractor confirms.
   */
  confirmedForContact: string | null;
  complete: boolean;
};

export type SchedulePhase = { phaseId: string; name: string };

export type ScheduleDocument = {
  jobId: string;
  templateId: string;
  templateName: string;
  /** Job anchor date that tasks without a predecessor start from. Null until the job has a start date. */
  anchorDate: IsoDate | null;
  phases: SchedulePhase[];
  tasks: ScheduleTask[];
};

/** Keep the saved phase and task order, omitting phases with no included tasks. */
export function schedulePhaseTasks<T extends ScheduleTask>(phases: readonly SchedulePhase[], tasks: readonly T[]) {
  return phases.flatMap((phase) => {
    const phaseTasks = tasks.filter((task) => task.phaseId === phase.phaseId);
    return phaseTasks.length > 0 ? [{ phase, tasks: phaseTasks }] : [];
  });
}

export function scheduleTaskStatus(task: ScheduleTask): 'done' | 'confirmed' | 'tentative' {
  return task.complete ? 'done' : task.confirmed ? 'confirmed' : 'tentative';
}

export type ScheduleErrorCode =
  | 'invalid_date'
  | 'invalid_duration'
  | 'invalid_lag'
  | 'invalid_name'
  | 'invalid_contact'
  | 'unknown_task'
  | 'unknown_phase'
  | 'unknown_predecessor'
  | 'task_exists'
  | 'task_has_successors'
  | 'dependency_cycle'
  | 'task_undated'
  | 'finish_before_start'
  | 'finish_not_workday'
  | 'self_predecessor'
  | 'invalid_mode'
  | 'invalid_task_id'
  | 'invalid_edit';

export class ScheduleError extends Error {
  readonly code: ScheduleErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ScheduleErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const maxDurationDays = 999;
export const maxLagDays = 250;
export const maxNameLength = 160;
export const maxContactLength = 120;

// ---------------------------------------------------------------------------------------------------------------
// Date-only math

const isoPattern = /^(\d{4})-(\d{2})-(\d{2})$/;
const dayMs = 86_400_000;

/** Whole days since 1970-01-01, or null when the text is not a real calendar date. */
export function dayNumber(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = isoPattern.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return Math.round(date.getTime() / dayMs);
}

export function isIsoDate(value: unknown): value is IsoDate {
  return dayNumber(value) !== null;
}

function requireDay(value: IsoDate): number {
  const day = dayNumber(value);
  if (day === null) throw new ScheduleError('invalid_date', `${String(value)} is not a date. Use YYYY-MM-DD.`, { value });
  return day;
}

export function fromDayNumber(day: number): IsoDate {
  return new Date(day * dayMs).toISOString().slice(0, 10);
}

/** 0 = Sunday ... 6 = Saturday. */
export function dayOfWeek(date: IsoDate): number {
  return (((requireDay(date) + 4) % 7) + 7) % 7;
}

export function isWorkday(date: IsoDate): boolean {
  const weekday = dayOfWeek(date);
  return weekday !== 0 && weekday !== 6;
}

export function addDays(date: IsoDate, days: number): IsoDate {
  return fromDayNumber(requireDay(date) + days);
}

export function nextWorkdayOnOrAfter(date: IsoDate): IsoDate {
  let current = date;
  while (!isWorkday(current)) current = addDays(current, 1);
  return current;
}

/** Step `count` workdays forward (or backward when negative). Zero returns the same date, even on a weekend. */
export function addWorkdays(date: IsoDate, count: number): IsoDate {
  let current = date;
  const step = count < 0 ? -1 : 1;
  let remaining = Math.abs(count);
  while (remaining > 0) {
    current = addDays(current, step);
    if (isWorkday(current)) remaining -= 1;
  }
  return current;
}

/** Projected finish: the start counts as day 1 (even an explicit weekend start), then each later workday counts. */
export function finishFor(start: IsoDate, durationDays: number): IsoDate {
  return addWorkdays(start, durationDays - 1);
}

/** The duration that makes `finishFor(start, duration) === finish`. Finish must not be before start. */
export function durationBetween(start: IsoDate, finish: IsoDate): number {
  const from = requireDay(start);
  const to = requireDay(finish);
  if (to < from) throw new ScheduleError('finish_before_start', `Finish ${finish} is before start ${start}.`, { start, finish });
  let count = 1;
  for (let day = from + 1; day <= to; day += 1) {
    if (isWorkday(fromDayNumber(day))) count += 1;
  }
  return count;
}

export function compareDates(a: IsoDate, b: IsoDate): number {
  return requireDay(a) - requireDay(b);
}

/** Today on this device's own calendar, not UTC, so a late-evening view never jumps to tomorrow. */
export function localToday(now: Date = new Date()): IsoDate {
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Fri Mar 6" style label for tables and phone rows. */
export function shortDateLabel(date: IsoDate | null): string {
  if (!date) return 'No date';
  const day = dayNumber(date);
  if (day === null) return 'No date';
  const parsed = new Date(day * dayMs);
  return `${weekdayNames[parsed.getUTCDay()]} ${monthNames[parsed.getUTCMonth()]} ${parsed.getUTCDate()}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Document checks

export function taskById(document: ScheduleDocument, taskId: string): ScheduleTask {
  const task = document.tasks.find((candidate) => candidate.taskId === taskId);
  if (!task) throw new ScheduleError('unknown_task', `This schedule has no task ${taskId}.`, { taskId });
  return task;
}

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export function isScheduleId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function wholeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

const documentKeys = ['jobId', 'templateId', 'templateName', 'anchorDate', 'phases', 'tasks'] as const;
const phaseKeys = ['phaseId', 'name'] as const;
export const taskKeys = [
  'taskId',
  'phaseId',
  'name',
  'durationDays',
  'predecessorId',
  'lagDays',
  'scheduleMode',
  'pinnedStart',
  'start',
  'finish',
  'assignedContact',
  'confirmed',
  'confirmedForStart',
  'confirmedForContact',
  'complete',
] as const;

/** The first key that is missing or not allowed, or null when the object has exactly these keys. */
function keyProblem(value: Record<string, unknown>, keys: readonly string[], where: string): string | null {
  for (const key of Object.keys(value)) if (!keys.includes(key)) return `${where} has an unknown field ${key}`;
  for (const key of keys) if (!Object.hasOwn(value, key)) return `${where} is missing ${key}`;
  return null;
}

/** The first problem with a saved or received schedule document, or null when it holds every schedule invariant. */
export function documentProblem(jobId: string, value: unknown): string | null {
  if (!isRecord(value)) return 'schedule must be an object';
  const documentKeysProblem = keyProblem(value, documentKeys, 'schedule');
  if (documentKeysProblem) return documentKeysProblem;
  if (value.jobId !== jobId) return 'schedule.jobId must match the job';
  if (typeof value.templateId !== 'string' || typeof value.templateName !== 'string') return 'schedule needs its template';
  if (value.anchorDate !== null && !isIsoDate(value.anchorDate)) return 'schedule.anchorDate must be YYYY-MM-DD or null';
  if (!Array.isArray(value.phases)) return 'schedule.phases must be a list';
  if (!Array.isArray(value.tasks)) return 'schedule.tasks must be a list';
  const phaseIds = new Set<string>();
  for (const phase of value.phases) {
    if (!isRecord(phase) || !isScheduleId(phase.phaseId)) return 'each phase needs a valid phaseId';
    const phaseKeysProblem = keyProblem(phase, phaseKeys, `phase ${phase.phaseId}`);
    if (phaseKeysProblem) return phaseKeysProblem;
    if (phaseIds.has(phase.phaseId)) return `phase ${phase.phaseId} is listed twice`;
    if (typeof phase.name !== 'string') return `phase ${phase.phaseId} needs a name`;
    phaseIds.add(phase.phaseId);
  }
  const taskIds = new Set<string>();
  for (const task of value.tasks) {
    if (!isRecord(task) || !isScheduleId(task.taskId)) return 'each task needs a valid taskId';
    if (taskIds.has(task.taskId)) return `task ${task.taskId} is listed twice`;
    const taskKeysProblem = keyProblem(task, taskKeys, `task ${task.taskId}`);
    if (taskKeysProblem) return taskKeysProblem;
    taskIds.add(task.taskId);
  }
  for (const task of value.tasks as Record<string, unknown>[]) {
    const id = task.taskId as string;
    if (typeof task.phaseId !== 'string' || !phaseIds.has(task.phaseId)) return `task ${id} phase is not in this schedule`;
    if (typeof task.name !== 'string' || task.name.trim() === '' || task.name.length > maxNameLength) return `task ${id} name must be 1 to ${maxNameLength} characters`;
    if (!wholeNumber(task.durationDays) || task.durationDays < 1 || task.durationDays > maxDurationDays) return `task ${id} durationDays must be 1 to ${maxDurationDays}`;
    if (!wholeNumber(task.lagDays) || Math.abs(task.lagDays) > maxLagDays) return `task ${id} lagDays must be a whole number from -${maxLagDays} to ${maxLagDays}`;
    if (task.predecessorId !== null && (typeof task.predecessorId !== 'string' || !taskIds.has(task.predecessorId))) return `task ${id} predecessor is not in this schedule`;
    if (task.predecessorId === id) return `task ${id} cannot follow itself`;
    if (task.scheduleMode !== 'pinned' && task.scheduleMode !== 'dependency') return `task ${id} scheduleMode must be pinned or dependency`;
    if (task.scheduleMode === 'pinned' && !isIsoDate(task.pinnedStart)) return `task ${id} is pinned without a pinnedStart date`;
    if (task.scheduleMode === 'dependency' && task.pinnedStart !== null) return `task ${id} has a pinnedStart but follows its dependency`;
    if (task.start !== null && !isIsoDate(task.start)) return `task ${id} start must be YYYY-MM-DD or null`;
    if (task.finish !== null && !isIsoDate(task.finish)) return `task ${id} finish must be YYYY-MM-DD or null`;
    if (typeof task.assignedContact !== 'string' || task.assignedContact.length > maxContactLength) return `task ${id} assignedContact must be text up to ${maxContactLength} characters`;
    if (typeof task.confirmed !== 'boolean' || typeof task.complete !== 'boolean') return `task ${id} confirmed and complete must be true or false`;
    if (task.confirmedForStart !== null && !isIsoDate(task.confirmedForStart)) return `task ${id} confirmedForStart must be YYYY-MM-DD or null`;
    if (task.confirmedForContact !== null && (typeof task.confirmedForContact !== 'string' || task.confirmedForContact.length > maxContactLength)) {
      return `task ${id} confirmedForContact must be text up to ${maxContactLength} characters or null`;
    }
    if (task.confirmed && task.start === null) return `task ${id} has no date, so it cannot be confirmed`;
  }
  return null;
}
