/**
 * Schedule edits. Every change to a schedule goes through `applyScheduleEdit`, which returns a new document and
 * never changes the one it was given. A refused edit throws `ScheduleError` and leaves nothing changed.
 *
 * Rescheduling rule: when a confirmed task's start date changes, directly or because an upstream task moved, the
 * task keeps its assigned contractor and becomes tentative (`confirmed = false`) until the new date is confirmed.
 * Each confirmed task records the start it was confirmed for (`confirmedForStart`) and the contractor who confirmed
 * (`confirmedForContact`), so the rule holds for any document, including one sent whole by a device or an agent,
 * without trusting the sender: a different start, or a different or cleared contractor, makes the task tentative.
 *
 * Finished-task rule: a dated task marked done (`complete`) stays where it is. A job start change, a predecessor or lag
 * change, or an upstream move does not shift it, so it keeps its start, finish and confirmation, and open tasks that
 * follow it schedule from its actual dates. Only an edit to its own start or length moves it. Marking it not done
 * returns it to normal scheduling.
 */
import {
  addWorkdays,
  durationBetween,
  finishFor,
  isIsoDate,
  isScheduleId,
  maxContactLength,
  maxDurationDays,
  maxLagDays,
  maxNameLength,
  nextWorkdayOnOrAfter,
  ScheduleError,
  shortDateLabel,
  taskById,
  type IsoDate,
  type ScheduleDocument,
  type ScheduleMode,
  type ScheduleTask,
} from './model.ts';

export type NewTask = {
  taskId: string;
  phaseId: string;
  name: string;
  durationDays: number;
  predecessorId: string | null;
  lagDays: number;
};

/** One schedule change. Plain JSON, so it can be queued offline, sent to the API, or described to an agent. */
export type ScheduleEdit =
  | { kind: 'setAnchor'; anchorDate: IsoDate | null }
  /** Phone quick edit and spreadsheet Start: pins the task to this firm start. Finish follows from duration. */
  | { kind: 'moveStart'; taskId: string; start: IsoDate }
  | { kind: 'setDuration'; taskId: string; durationDays: number }
  /** Sets the projected finish by changing duration. Start does not move. */
  | { kind: 'setFinish'; taskId: string; finish: IsoDate }
  /**
   * Sets predecessor and lag together. `scheduleMode` is explicit: `dependency` returns a pinned task to following
   * its predecessor; `pinned` keeps the firm start and only records the link.
   */
  | {
      kind: 'link';
      taskId: string;
      /** The task to follow, null to follow the job start, or left out to keep the current predecessor. */
      predecessorId?: string | null;
      lagDays: number;
      scheduleMode: ScheduleMode;
    }
  /** `dependency` releases a pin; `pinned` fixes the task at its current start. */
  | { kind: 'setScheduleMode'; taskId: string; scheduleMode: ScheduleMode }
  | { kind: 'setConfirmed'; taskId: string; confirmed: boolean }
  | { kind: 'assign'; taskId: string; assignedContact: string }
  | { kind: 'setComplete'; taskId: string; complete: boolean }
  | { kind: 'rename'; taskId: string; name: string }
  | { kind: 'addTask'; task: NewTask }
  | { kind: 'removeTask'; taskId: string };

/** A task whose dates changed because of an edit. */
export type TaskMove = {
  taskId: string;
  fromStart: IsoDate | null;
  toStart: IsoDate | null;
  fromFinish: IsoDate | null;
  toFinish: IsoDate | null;
  /** True when this edit turned a confirmed task tentative. */
  madeTentative: boolean;
};

/** The task IDs of a dependency loop, in order, or null when there is none. */
export function findCycle(tasks: readonly Pick<ScheduleTask, 'taskId' | 'predecessorId'>[]): string[] | null {
  const byId = new Map(tasks.map((task) => [task.taskId, task]));
  const settled = new Set<string>();
  for (const task of tasks) {
    const path: string[] = [];
    const onPath = new Map<string, number>();
    let current: string | null = task.taskId;
    while (current && !settled.has(current)) {
      const seen = onPath.get(current);
      if (seen !== undefined) return path.slice(seen);
      onPath.set(current, path.length);
      path.push(current);
      current = byId.get(current)?.predecessorId ?? null;
    }
    for (const id of path) settled.add(id);
  }
  return null;
}

function requireNoCycle(tasks: readonly ScheduleTask[]) {
  const cycle = findCycle(tasks);
  if (cycle) {
    throw new ScheduleError('dependency_cycle', `That link would make a loop: ${[...cycle, cycle[0]].join(' -> ')}. Nothing was changed.`, { cycle });
  }
}

/**
 * Recalculate every start and finish. A dated finished task keeps its start; only its finish follows its duration.
 * A confirmed task stays confirmed only while its start equals the start it was confirmed for; otherwise it becomes
 * tentative and keeps its assigned contractor. An undated task is never confirmed.
 */
export function recalculate(document: ScheduleDocument): ScheduleDocument {
  requireNoCycle(document.tasks);
  const next = structuredClone(document);
  const byId = new Map(next.tasks.map((task) => [task.taskId, task]));
  const done = new Set<string>();

  const place = (task: ScheduleTask) => {
    if (done.has(task.taskId)) return;
    let start: IsoDate | null;
    if (task.complete && task.start !== null) {
      // Finished work stays put: nothing upstream moves it.
      start = task.start;
    } else if (task.scheduleMode === 'pinned') {
      start = task.pinnedStart;
    } else if (task.predecessorId) {
      const predecessor = byId.get(task.predecessorId);
      if (!predecessor) throw new ScheduleError('unknown_predecessor', `Task ${task.taskId} follows ${task.predecessorId}, which is not in this schedule.`);
      place(predecessor);
      start = predecessor.finish ? nextWorkdayOnOrAfter(addWorkdays(predecessor.finish, 1 + task.lagDays)) : null;
    } else {
      start = next.anchorDate ? nextWorkdayOnOrAfter(addWorkdays(nextWorkdayOnOrAfter(next.anchorDate), task.lagDays)) : null;
    }
    task.start = start;
    task.finish = start ? finishFor(start, task.durationDays) : null;
    done.add(task.taskId);
  };
  for (const task of next.tasks) place(task);

  for (const task of next.tasks) {
    if (task.confirmed && (task.start === null || task.confirmedForStart !== task.start || task.confirmedForContact !== task.assignedContact)) {
      task.confirmed = false;
    }
    if (!task.confirmed) {
      task.confirmedForStart = null;
      task.confirmedForContact = null;
    }
  }
  return next;
}

/** Tasks whose start or finish differ between two versions of the same schedule. */
export function taskMoves(before: ScheduleDocument, after: ScheduleDocument): TaskMove[] {
  const prior = new Map(before.tasks.map((task) => [task.taskId, task]));
  const moves: TaskMove[] = [];
  for (const task of after.tasks) {
    const old = prior.get(task.taskId);
    if (!old || (old.start === task.start && old.finish === task.finish)) continue;
    moves.push({
      taskId: task.taskId,
      fromStart: old.start,
      toStart: task.start,
      fromFinish: old.finish,
      toFinish: task.finish,
      madeTentative: old.confirmed && !task.confirmed,
    });
  }
  return moves;
}

function requireDate(value: unknown, field: string): IsoDate {
  if (!isIsoDate(value)) throw new ScheduleError('invalid_date', `${field} must be a real date written YYYY-MM-DD.`, { field, value });
  return value;
}

function requireDuration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maxDurationDays) {
    throw new ScheduleError('invalid_duration', `Duration must be a whole number of workdays from 1 to ${maxDurationDays}.`, { value });
  }
  return value;
}

function requireLag(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Math.abs(value) > maxLagDays) {
    throw new ScheduleError('invalid_lag', `Lag must be a whole number of workdays from -${maxLagDays} to ${maxLagDays}.`, { value });
  }
  return value;
}

function requireName(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxNameLength) {
    throw new ScheduleError('invalid_name', `Task name must be 1 to ${maxNameLength} characters.`);
  }
  return value.trim();
}

function requireMode(value: unknown): ScheduleMode {
  if (value !== 'pinned' && value !== 'dependency') {
    throw new ScheduleError('invalid_mode', 'scheduleMode must be pinned or dependency.', { value });
  }
  return value;
}

function requireDated(task: ScheduleTask): IsoDate {
  if (!task.start) {
    throw new ScheduleError('task_undated', `Task ${task.taskId} has no start date yet. Set the job start date or give the task a start first.`, { taskId: task.taskId });
  }
  return task.start;
}

/** Apply one edit and recalculate. Returns a new document; the input is never changed. */
export function applyScheduleEdit(document: ScheduleDocument, edit: ScheduleEdit): ScheduleDocument {
  const draft = structuredClone(document);
  switch (edit.kind) {
    case 'setAnchor':
      draft.anchorDate = edit.anchorDate === null ? null : requireDate(edit.anchorDate, 'anchorDate');
      break;
    case 'moveStart': {
      const task = taskById(draft, edit.taskId);
      task.scheduleMode = 'pinned';
      task.pinnedStart = requireDate(edit.start, 'start');
      // A finished task keeps its stored start through recalculation, so its own move sets that start directly.
      if (task.complete) task.start = task.pinnedStart;
      break;
    }
    case 'setDuration':
      taskById(draft, edit.taskId).durationDays = requireDuration(edit.durationDays);
      break;
    case 'setFinish': {
      const task = taskById(draft, edit.taskId);
      const start = requireDated(task);
      const finish = requireDate(edit.finish, 'finish');
      const durationDays = requireDuration(durationBetween(start, finish));
      const reachable = finishFor(start, durationDays);
      if (reachable !== finish) {
        throw new ScheduleError(
          'finish_not_workday',
          `${shortDateLabel(finish)} is a weekend. A finish must be a workday (Monday to Friday), such as ${shortDateLabel(reachable)}. Nothing was changed.`,
          { finish, nearestWorkdayFinish: reachable },
        );
      }
      task.durationDays = durationDays;
      break;
    }
    case 'link': {
      const task = taskById(draft, edit.taskId);
      const mode = requireMode(edit.scheduleMode);
      const predecessorId = edit.predecessorId === undefined ? task.predecessorId : edit.predecessorId;
      if (predecessorId !== null) {
        if (typeof predecessorId !== 'string') throw new ScheduleError('unknown_predecessor', 'The predecessor must be a task ID or null.');
        if (predecessorId === task.taskId) throw new ScheduleError('self_predecessor', 'A task cannot follow itself.', { taskId: task.taskId });
        if (!draft.tasks.some((candidate) => candidate.taskId === predecessorId)) {
          throw new ScheduleError('unknown_predecessor', `This schedule has no task ${predecessorId}.`, { predecessorId });
        }
      }
      task.predecessorId = predecessorId;
      task.lagDays = requireLag(edit.lagDays);
      if (mode === 'dependency') {
        task.scheduleMode = 'dependency';
        task.pinnedStart = null;
      } else if (task.scheduleMode !== 'pinned') {
        task.pinnedStart = requireDated(task);
        task.scheduleMode = 'pinned';
      }
      break;
    }
    case 'setScheduleMode': {
      const task = taskById(draft, edit.taskId);
      const mode = requireMode(edit.scheduleMode);
      if (mode === 'dependency') {
        task.scheduleMode = 'dependency';
        task.pinnedStart = null;
      } else if (task.scheduleMode !== 'pinned') {
        task.pinnedStart = requireDated(task);
        task.scheduleMode = 'pinned';
      }
      break;
    }
    case 'setConfirmed': {
      const task = taskById(draft, edit.taskId);
      if (edit.confirmed) requireDated(task);
      task.confirmed = edit.confirmed === true;
      // Confirmation is for this exact start. Any later move makes the task tentative again.
      task.confirmedForStart = task.confirmed ? task.start : null;
      task.confirmedForContact = task.confirmed ? task.assignedContact : null;
      break;
    }
    case 'assign': {
      const task = taskById(draft, edit.taskId);
      if (typeof edit.assignedContact !== 'string' || edit.assignedContact.length > maxContactLength) {
        throw new ScheduleError('invalid_contact', `Contractor must be text up to ${maxContactLength} characters.`);
      }
      const assignedContact = edit.assignedContact.trim();
      // Confirmation is the assigned contractor confirming the date. A different contractor, or none, has not.
      if (assignedContact !== task.assignedContact) {
        task.confirmed = false;
        task.confirmedForStart = null;
        task.confirmedForContact = null;
      }
      task.assignedContact = assignedContact;
      break;
    }
    case 'setComplete':
      taskById(draft, edit.taskId).complete = edit.complete === true;
      break;
    case 'rename':
      taskById(draft, edit.taskId).name = requireName(edit.name);
      break;
    case 'addTask': {
      const input = edit.task;
      if (!isScheduleId(input.taskId)) throw new ScheduleError('invalid_task_id', 'Task IDs use letters, numbers, dot, dash and underscore.');
      if (draft.tasks.some((task) => task.taskId === input.taskId)) {
        throw new ScheduleError('task_exists', `This schedule already has a task ${input.taskId}.`, { taskId: input.taskId });
      }
      if (!draft.phases.some((phase) => phase.phaseId === input.phaseId)) {
        throw new ScheduleError('unknown_phase', `This schedule has no phase ${input.phaseId}.`, { phaseId: input.phaseId });
      }
      if (input.predecessorId !== null && !draft.tasks.some((task) => task.taskId === input.predecessorId)) {
        throw new ScheduleError('unknown_predecessor', `This schedule has no task ${input.predecessorId}.`, { predecessorId: input.predecessorId });
      }
      const task: ScheduleTask = {
        taskId: input.taskId,
        phaseId: input.phaseId,
        name: requireName(input.name),
        durationDays: requireDuration(input.durationDays),
        predecessorId: input.predecessorId,
        lagDays: requireLag(input.lagDays),
        scheduleMode: 'dependency',
        pinnedStart: null,
        start: null,
        finish: null,
        assignedContact: '',
        confirmed: false,
        confirmedForStart: null,
        confirmedForContact: null,
        complete: false,
      };
      // Keep phase order: a new task goes after the last task of its phase.
      let at = -1;
      draft.tasks.forEach((existing, index) => {
        if (existing.phaseId === input.phaseId) at = index;
      });
      if (at === -1) {
        const phaseOrder = draft.phases.map((phase) => phase.phaseId);
        const wanted = phaseOrder.indexOf(input.phaseId);
        at = draft.tasks.findIndex((existing) => phaseOrder.indexOf(existing.phaseId) > wanted) - 1;
        if (at < -1) at = draft.tasks.length - 1;
      }
      draft.tasks.splice(at + 1, 0, task);
      break;
    }
    case 'removeTask': {
      taskById(draft, edit.taskId);
      const successors = draft.tasks.filter((task) => task.predecessorId === edit.taskId).map((task) => task.taskId);
      if (successors.length > 0) {
        throw new ScheduleError('task_has_successors', `Other tasks follow ${edit.taskId}: ${successors.join(', ')}. Link them elsewhere first.`, { successors });
      }
      draft.tasks = draft.tasks.filter((task) => task.taskId !== edit.taskId);
      break;
    }
    default:
      throw new ScheduleError('invalid_edit', 'That is not a schedule edit.');
  }
  return recalculate(draft);
}

/** Tasks a person still needs to confirm: dated, open, and not confirmed. */
export function needsConfirmation(document: ScheduleDocument): ScheduleTask[] {
  return document.tasks.filter((task) => task.start !== null && !task.complete && !task.confirmed);
}

export function scheduleSummary(document: ScheduleDocument) {
  let confirmed = 0;
  let tentative = 0;
  let undated = 0;
  let complete = 0;
  let unassigned = 0;
  let pinned = 0;
  for (const task of document.tasks) {
    if (task.complete) complete += 1;
    if (task.start === null) undated += 1;
    else if (task.confirmed) confirmed += 1;
    else tentative += 1;
    if (task.assignedContact === '') unassigned += 1;
    if (task.scheduleMode === 'pinned') pinned += 1;
  }
  const finishes = document.tasks.map((task) => task.finish).filter((finish): finish is IsoDate => finish !== null).sort();
  return {
    taskCount: document.tasks.length,
    confirmed,
    tentative,
    undated,
    complete,
    unassigned,
    pinned,
    projectedFinish: finishes[finishes.length - 1] ?? null,
  };
}

/** Text for a predecessor picker. Long names stay readable: up to 80 characters before an ellipsis. */
export const predecessorLabelLimit = 80;

export function predecessorOptionLabel(task: Pick<ScheduleTask, 'taskId' | 'name'>): string {
  const name = task.name.trim() || task.taskId;
  return name.length > predecessorLabelLimit ? `${name.slice(0, predecessorLabelLimit - 1)}…` : name;
}

/** "After Framing +2" style text for a task's dependency. */
export function dependencyText(document: ScheduleDocument, task: ScheduleTask): string {
  if (!task.predecessorId) {
    const lag = task.lagDays === 0 ? '' : ` ${task.lagDays > 0 ? '+' : ''}${task.lagDays}`;
    return `Job start${lag}`;
  }
  const predecessor = document.tasks.find((candidate) => candidate.taskId === task.predecessorId);
  const name = predecessor ? predecessorOptionLabel(predecessor) : task.predecessorId;
  const lag = task.lagDays === 0 ? '' : ` ${task.lagDays > 0 ? '+' : ''}${task.lagDays}d`;
  return `After ${name}${lag}`;
}
