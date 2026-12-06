/**
 * Read-only month calendar projection. Browsing months and selecting days never changes the schedule: every
 * function here takes a document and returns a new view of it.
 */
import { addDays, dayNumber, dayOfWeek, fromDayNumber, isIsoDate, isWorkday, type IsoDate, type ScheduleDocument, type ScheduleTask } from './model.ts';

/** Solid colored dot for confirmed work, question mark for tentative work. */
export type CalendarMarker = 'confirmed' | 'tentative';

export type CalendarEntry = {
  taskId: string;
  name: string;
  phaseName: string;
  assignedContact: string;
  marker: CalendarMarker;
  complete: boolean;
  /** True on the task's start date. */
  starts: boolean;
};

export type CalendarDay = {
  date: IsoDate;
  dayOfMonth: number;
  inMonth: boolean;
  isToday: boolean;
  isWeekend: boolean;
  entries: CalendarEntry[];
};

export type CalendarMonth = {
  /** `YYYY-MM`. */
  month: string;
  label: string;
  previousMonth: string;
  nextMonth: string;
  /** Monday-to-Sunday rows covering the whole month, with neighboring-month days filling the first and last rows. */
  weeks: CalendarDay[][];
  /** Tasks with no date yet. They have no calendar day, so the view lists them separately. */
  undated: CalendarEntry[];
};

const monthPattern = /^(\d{4})-(\d{2})$/;
const monthLabels = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function isMonth(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = monthPattern.exec(value);
  return Boolean(match) && Number(match![2]) >= 1 && Number(match![2]) <= 12;
}

export function monthOf(date: IsoDate): string {
  return date.slice(0, 7);
}

export function shiftMonth(month: string, delta: number): string {
  const match = monthPattern.exec(month);
  if (!match) throw new Error('invalid_month');
  const index = Number(match[1]) * 12 + (Number(match[2]) - 1) + delta;
  const year = Math.floor(index / 12);
  return `${String(year).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
}

function daysInMonth(month: string): number {
  const first = dayNumber(`${month}-01`)!;
  const next = dayNumber(`${shiftMonth(month, 1)}-01`)!;
  return next - first;
}

/** Keep the same day of month when moving to another month, clamped to that month's length (Mar 31 -> Apr 30). */
export function sameDayInMonth(date: IsoDate, month: string): IsoDate {
  const day = Math.min(Number(date.slice(8, 10)), daysInMonth(month));
  return `${month}-${String(day).padStart(2, '0')}`;
}

/** Days the task appears on: each workday from start to finish, plus an explicit weekend start. */
export function taskOnDate(task: ScheduleTask, date: IsoDate): boolean {
  if (!task.start || !task.finish) return false;
  if (date < task.start || date > task.finish) return false;
  return date === task.start || isWorkday(date);
}

function entryFor(document: ScheduleDocument, task: ScheduleTask, date: IsoDate | null): CalendarEntry {
  return {
    taskId: task.taskId,
    name: task.name,
    phaseName: document.phases.find((phase) => phase.phaseId === task.phaseId)?.name ?? '',
    assignedContact: task.assignedContact,
    marker: task.confirmed ? 'confirmed' : 'tentative',
    complete: task.complete,
    starts: date !== null && task.start === date,
  };
}

export function entriesOn(document: ScheduleDocument, date: IsoDate): CalendarEntry[] {
  return document.tasks.filter((task) => taskOnDate(task, date)).map((task) => entryFor(document, task, date));
}

export function calendarMonth(document: ScheduleDocument, month: string, today: IsoDate): CalendarMonth {
  if (!isMonth(month)) throw new Error('invalid_month');
  const first = `${month}-01`;
  const last = `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;
  // Monday-first rows: back up to Monday, run forward to Sunday.
  const lead = (dayOfWeek(first) + 6) % 7;
  const trail = (7 - dayOfWeek(last)) % 7;
  const startDay = dayNumber(addDays(first, -lead))!;
  const endDay = dayNumber(addDays(last, trail))!;
  const weeks: CalendarDay[][] = [];
  for (let day = startDay; day <= endDay; day += 1) {
    const date = fromDayNumber(day);
    if ((day - startDay) % 7 === 0) weeks.push([]);
    weeks[weeks.length - 1]!.push({
      date,
      dayOfMonth: Number(date.slice(8, 10)),
      inMonth: date.startsWith(month),
      isToday: isIsoDate(today) && date === today,
      isWeekend: !isWorkday(date),
      entries: entriesOn(document, date),
    });
  }
  const [year, monthNumber] = month.split('-').map(Number) as [number, number];
  return {
    month,
    label: `${monthLabels[monthNumber - 1]} ${year}`,
    previousMonth: shiftMonth(month, -1),
    nextMonth: shiftMonth(month, 1),
    weeks,
    undated: document.tasks.filter((task) => task.start === null).map((task) => entryFor(document, task, null)),
  };
}

/** The screen folds Saturday into Friday and Sunday into Monday. The agent's seven-day view stays intact. */
export function calendarWeekday(date: IsoDate): IsoDate {
  const weekday = dayOfWeek(date);
  return weekday === 6 ? addDays(date, -1) : weekday === 0 ? addDays(date, 1) : date;
}

export function weekdayEntries(document: ScheduleDocument, date: IsoDate) {
  const weekday = dayOfWeek(date);
  const weekend = weekday === 1 ? addDays(date, -1) : weekday === 5 ? addDays(date, 1) : null;
  // Sunday comes first so a task that continues into Monday keeps its actual start date in the cell.
  const visible = new Set<string>();
  const entries = (weekend && weekday === 1 ? [weekend, date] : weekend ? [date, weekend] : [date])
    .flatMap((actualDate) => entriesOn(document, actualDate).map((entry) => ({ ...entry, actualDate })));
  return entries.filter(({ taskId }) => {
    if (visible.has(taskId)) return false;
    visible.add(taskId);
    return true;
  });
}

/** Marks only the actual local day as today, so a Saturday or Sunday marks no weekday cell. */
export function weekdayCalendarMonth(document: ScheduleDocument, month: string, today: IsoDate) {
  const view = calendarMonth(document, month, today);
  const lastSunday = view.weeks.at(-1)![6]!;
  const extraWeek = lastSunday.inMonth
    ? calendarMonth(document, view.nextMonth, today).weeks.slice(0, 1)
    : [];
  return {
    ...view,
    weeks: [...view.weeks, ...extraWeek].map((week) => week.slice(0, 5).map((day) => ({
      ...day,
      entries: weekdayEntries(document, day.date),
    }))),
  };
}

/**
 * The markers a calendar day cell has room for. Tentative work is never hidden: when the first `limit` entries are
 * all confirmed and the day has tentative work, the last slot shows the first tentative entry instead. `hidden` is
 * the count behind "+N", and `tentative` the day's tentative count, for the cell's label.
 */
export function dayPreview<Entry extends CalendarEntry>(entries: readonly Entry[], limit = 3): { shown: Entry[]; hidden: number; tentative: number } {
  const tentative = entries.filter((entry) => entry.marker === 'tentative').length;
  let shown = entries.slice(0, Math.max(0, limit));
  if (tentative > 0 && shown.length > 0 && !shown.some((entry) => entry.marker === 'tentative')) {
    const firstTentative = entries.find((entry) => entry.marker === 'tentative')!;
    shown = [...shown.slice(0, -1), firstTentative];
  }
  return { shown, hidden: entries.length - shown.length, tentative };
}

/** Month to open the calendar on: the month of today when the schedule has work then, else the first scheduled month. */
export function initialCalendarMonth(document: ScheduleDocument, today: IsoDate): string {
  const starts = document.tasks.map((task) => task.start).filter((start): start is IsoDate => start !== null).sort();
  const finishes = document.tasks.map((task) => task.finish).filter((finish): finish is IsoDate => finish !== null).sort();
  const first = starts[0];
  const lastFinish = finishes[finishes.length - 1];
  if (!first || !lastFinish) return monthOf(today);
  if (today >= first && today <= lastFinish) return monthOf(today);
  return monthOf(first);
}
