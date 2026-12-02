/**
 * The Schedule sheet on the grid: its columns, the phone's two-line shape, the rows (a dark band per phase, then its
 * tasks), and what a typed cell does. Pure, so it is tested without a browser.
 *
 * - Task, Contractor, Start, Days and Finish are typed in the row and commit like every other cell: on Enter, Tab, an
 *   arrow or leaving the cell. Text that commits nothing (the saved value again) changes nothing; a refused value
 *   stays in its cell with its own message.
 * - Dates are typed as month/day/4-digit year (12/7/2026) or as 2026-12-07. A half-typed date is refused, never read
 *   as a cleared date.
 * - Typing the start a task already has changes nothing: a moved Start pins the task, so the same date must not.
 */
import { displayDate } from '../ui/display-date.ts';
import { dependencyText, type ScheduleEdit } from './engine.ts';
import { schedulePhaseTasks, scheduleTaskStatus, type IsoDate, type ScheduleDocument, type ScheduleTask } from './model.ts';
import { parseDuration, parseTaskName, pickedDate, type Parsed } from './sheet-input.ts';
import type { SheetColumn } from '../grid/layout.ts';

/**
 * Confirmed, Task, Contractor, Start, Days, Finish, After, Done. A banded sheet keeps the document's order, so
 * nothing sorts. The widths add up to 750 px, so all eight fit beside the helper pane at a 1280 px window (766 px of
 * room, 751 px with a page scroll bar). Task keeps the 166 px it had before the shell. Confirmed holds the toggle and
 * its word. Start and Finish hold 12/31/2026 in their box.
 */
export const scheduleColumns: SheetColumn[] = [
  { key: 'confirm', title: 'Confirmed', type: 'action', width: 120, sortable: false, pin: 'left' },
  { key: 'task', title: 'Task', type: 'text', width: 280, minWidth: 280, sortable: false, pin: 'left', grow: true },
  { key: 'contact', title: 'Contractor', type: 'text', width: 220, minWidth: 220, sortable: false, grow: true },
  { key: 'start', title: 'Start', type: 'date', width: 88, sortable: false },
  { key: 'days', title: 'Days', type: 'number', width: 46, sortable: false },
  { key: 'finish', title: 'Finish', type: 'date', width: 88, sortable: false },
  { key: 'after', title: 'After', type: 'text', width: 90, minWidth: 70, maxWidth: 240, shrink: 1, sortable: false, grow: true },
  { key: 'done', title: 'Done', type: 'action', width: 48, sortable: false },
];

/** On a phone: the task on two lines (the task, then the contractor and start date), and the confirm toggle on the right. */
export const scheduleNarrow = { main: 'task', side: 'confirm', sideWidth: 64 };

const statusLabels = { done: 'Done', confirmed: 'Confirmed', tentative: 'Tentative' };

export function schedulePhoneDetails(task: ScheduleTask) {
  return [task.assignedContact, displayDate(task.start), statusLabels[scheduleTaskStatus(task)]]
    .filter((part): part is string => Boolean(part));
}

/** The cells typed in the row, in the order Tab takes them. */
export const typedColumns = ['task', 'contact', 'start', 'days', 'finish'] as const;
export type TypedColumn = (typeof typedColumns)[number];

export type ScheduleSheetRow =
  | { kind: 'band'; key: string; className: 'row-band-category'; name: string }
  | { kind: 'task'; key: string; className: string; task: ScheduleTask; after: string };

export const taskKey = (taskId: string) => `task:${taskId}`;

export function taskIdOfKey(key: string): string | null {
  return key.startsWith('task:') ? key.slice('task:'.length) : null;
}

/** What After shows in the row: the task it follows and its lag, or the firm date it is pinned to. */
export function afterText(schedule: ScheduleDocument, task: ScheduleTask): string {
  return task.scheduleMode === 'pinned' ? `Pinned ${displayDate(task.pinnedStart)}` : dependencyText(schedule, task);
}

/**
 * The rows: each phase as a dark band, then its tasks in the document's order. A phase with no task to show is left
 * out. A finished task's row carries `is-done`, so it reads as done; no row is tinted (nearly every row would be).
 */
export function scheduleSheetRows(schedule: ScheduleDocument, show: (task: ScheduleTask) => boolean = () => true): ScheduleSheetRow[] {
  const rows: ScheduleSheetRow[] = [];
  for (const { phase, tasks } of schedulePhaseTasks(schedule.phases, schedule.tasks.filter(show))) {
    rows.push({ kind: 'band', key: `band:${phase.phaseId}`, className: 'row-band-category', name: phase.name });
    for (const task of tasks) {
      rows.push({ kind: 'task', key: taskKey(task.taskId), className: task.complete ? 'schedule-task is-done' : 'schedule-task', task, after: afterText(schedule, task) });
    }
  }
  return rows;
}

/** A date as the sheet's box shows it: 12/7/2026. Blank for no date. */
export function sheetDateText(date: IsoDate | null): string {
  return displayDate(date);
}

/** A typed date: month/day/4-digit year, or year-month-day. Anything else, blank or half-typed, is refused. */
export function parseSheetDate(text: string, field: string): Parsed<IsoDate> {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, message: `${field} needs a full date: month, day and 4-digit year.` };
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(trimmed);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  const date = us ? `${us[3]}-${us[1]!.padStart(2, '0')}-${us[2]!.padStart(2, '0')}` : iso ? trimmed : null;
  if (date === null || !pickedDate(date)) return { ok: false, message: `${field} is not a full date. Type month/day/4-digit year, such as 12/7/2026.` };
  return { ok: true, value: date };
}

/** The text a typed cell shows for its saved value. */
export function savedCellText(task: ScheduleTask, column: TypedColumn): string {
  switch (column) {
    case 'task':
      return task.name;
    case 'contact':
      return task.assignedContact;
    case 'start':
      return sheetDateText(task.start);
    case 'days':
      return String(task.durationDays);
    case 'finish':
      return sheetDateText(task.finish);
  }
}

/**
 * What committing a typed cell does: nothing (the saved value again), one edit, or a refusal with its message. The
 * engine may still refuse the edit; the screen shows that message on the row the same way.
 */
export function cellCommit(task: ScheduleTask, column: TypedColumn, text: string): { kind: 'none' } | { kind: 'edit'; edit: ScheduleEdit } | { kind: 'refused'; message: string } {
  const taskId = task.taskId;
  if (column === 'task') {
    const parsed = parseTaskName(text);
    if (!parsed.ok) return { kind: 'refused', message: parsed.message };
    return parsed.value === task.name ? { kind: 'none' } : { kind: 'edit', edit: { kind: 'rename', taskId, name: parsed.value } };
  }
  if (column === 'contact') {
    const contact = text.trim();
    return contact === task.assignedContact ? { kind: 'none' } : { kind: 'edit', edit: { kind: 'assign', taskId, assignedContact: contact } };
  }
  if (column === 'days') {
    const parsed = parseDuration(text);
    if (!parsed.ok) return { kind: 'refused', message: parsed.message };
    return parsed.value === task.durationDays ? { kind: 'none' } : { kind: 'edit', edit: { kind: 'setDuration', taskId, durationDays: parsed.value } };
  }
  // A date left blank falls back to the saved or calculated date, as Escape does: nothing to save.
  if (text.trim() === '') return { kind: 'none' };
  const parsed = parseSheetDate(text, column === 'start' ? 'Start' : 'Finish');
  if (!parsed.ok) return { kind: 'refused', message: parsed.message };
  if (column === 'start') return parsed.value === task.start ? { kind: 'none' } : { kind: 'edit', edit: { kind: 'moveStart', taskId, start: parsed.value } };
  return parsed.value === task.finish ? { kind: 'none' } : { kind: 'edit', edit: { kind: 'setFinish', taskId, finish: parsed.value } };
}

/** Typed text in a cell, the saved text it was typed over, and why it was refused when it was. */
export type TypedCell = { text: string; error: string; saved: string };

/**
 * The typed text a cell shows: only while the saved value under it is the one it was typed over. Once the task's
 * value changes (another edit, a newer revision, the job start), the cell shows the task's current value again.
 */
export function typedOver(entry: TypedCell | undefined, saved: string): TypedCell | undefined {
  return entry && entry.saved === saved ? entry : undefined;
}

/**
 * After an edit, the cell the keyboard moved into gets its whole text selected again, so typing replaces it as in
 * every other cell. The edit's redraw may have rewritten that cell's value (a date the edit moved), and a value
 * written into a focused box drops its selection. Nothing happens when focus stayed in the cell that was committed,
 * or is not in a Schedule cell. Returns whether it selected.
 */
export function reselectAfterEdit(
  active: { matches(selector: string): boolean; select(): void } | null,
  committedFrom: unknown,
): boolean {
  if (!active || active === committedFrom || !active.matches('.sheet-grid[data-sheet="schedule"] [data-cell-input]')) return false;
  active.select();
  return true;
}
