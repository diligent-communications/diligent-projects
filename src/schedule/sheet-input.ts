/**
 * What the Schedule sheet does with typed text. Pure functions, so the rules are tested without a browser.
 *
 * - Fields commit only on Enter or when leaving the field, never on each keystroke. A browser date input reports
 *   in-between dates while a person types (month first, then day, then year), so committing on change would move
 *   the task through each of them.
 * - Text that is blank, partial or not a number is refused with a message on that field. It never becomes 0, null
 *   or a cleared date, and the saved value is not touched.
 */
import { applyScheduleEdit } from './engine.ts';
import { isIsoDate, maxNameLength, ScheduleError, shortDateLabel, type IsoDate, type ScheduleDocument } from './model.ts';

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/** A complete date from a picker or typing: a real date with a four-digit year in a plausible range. */
export function pickedDate(text: string): text is IsoDate {
  return isIsoDate(text) && text >= '1990-01-01' && text <= '2199-12-31';
}

export function parseDateText(text: string, field: string): Parsed<IsoDate> {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, message: `${field} needs a full date: month, day and 4-digit year.` };
  if (!pickedDate(trimmed)) return { ok: false, message: `${field} is not a full date. Finish typing the month, day and 4-digit year.` };
  return { ok: true, value: trimmed };
}

const wholePattern = /^-?\d+$/;

export function parseDuration(text: string): Parsed<number> {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false, message: 'Days must be a whole number of workdays, 1 or more.' };
  const value = Number(trimmed);
  if (value < 1) return { ok: false, message: 'Days must be 1 or more.' };
  return { ok: true, value };
}

/** Blank or non-numeric lag is refused: it never becomes 0 and never releases a pin. */
export function parseLag(text: string): Parsed<number> {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, message: 'Lag is blank. Enter a whole number of workdays (0 for none). Nothing was changed.' };
  if (!wholePattern.test(trimmed)) return { ok: false, message: 'Lag must be a whole number of workdays, such as 2 or -1. Nothing was changed.' };
  return { ok: true, value: Number(trimmed) };
}

export function parseTaskName(text: string): Parsed<string> {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, message: 'A task needs a name.' };
  if (trimmed.length > maxNameLength) return { ok: false, message: `Task names are up to ${maxNameLength} characters.` };
  return { ok: true, value: trimmed };
}

/** A new task ID from its name: readable, valid, and not already used in this schedule. */
export function newTaskId(document: ScheduleDocument, name: string, random: () => string = () => Math.random().toString(36).slice(2, 6)): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
  const used = new Set(document.tasks.map((task) => task.taskId));
  if (!used.has(slug)) return slug;
  for (;;) {
    const candidate = `${slug}-${random().replace(/[^a-z0-9]/g, '') || '0'}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** What releasing a pin would do, so the sheet can say it before the person agrees. Null when nothing moves. */
export function unpinEffect(document: ScheduleDocument, taskId: string): { toStart: IsoDate | null; losesConfirmation: boolean; text: string } | null {
  const before = document.tasks.find((task) => task.taskId === taskId);
  if (!before) return null;
  let after: ScheduleDocument;
  try {
    after = applyScheduleEdit(document, { kind: 'setScheduleMode', taskId, scheduleMode: 'dependency' });
  } catch (error) {
    if (error instanceof ScheduleError) return null;
    throw error;
  }
  const moved = after.tasks.find((task) => task.taskId === taskId)!;
  if (moved.start === before.start) return null;
  const losesConfirmation = before.confirmed;
  const text = `Unpinning moves ${before.name} from ${shortDateLabel(before.start)} to ${shortDateLabel(moved.start)}${losesConfirmation ? ' and makes it tentative' : ''}.`;
  return { toStart: moved.start, losesConfirmation, text };
}
