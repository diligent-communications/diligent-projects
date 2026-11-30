/**
 * What the Schedule sheet does with typed text. Pure functions, so the rules are tested without a browser.
 *
 * - Fields commit only on Enter or when leaving the field, never on each keystroke. A browser date input reports
 *   in-between dates while a person types (month first, then day, then year), so committing on change would move
 *   the task through each of them.
 * - Text that is blank, partial or not a number is refused with a message on that field. It never becomes 0, null
 *   or a cleared date, and the saved value is not touched.
 */
import { applyScheduleEdit, predecessorOptionLabel, taskMoves, type ScheduleEdit } from './engine.ts';
import { isIsoDate, maxNameLength, ScheduleError, shortDateLabel, type IsoDate, type ScheduleDocument, type ScheduleTask } from './model.ts';

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/** A complete date from a picker or typing: a real date with a four-digit year in a plausible range. */
export function pickedDate(text: string): text is IsoDate {
  return isIsoDate(text) && text >= '1990-01-01' && text <= '2199-12-31';
}

/**
 * A date field's text. `badInput` is the native input's `validity.badInput`: a half-typed date reads as empty text, so
 * with it set an empty value is a partial date, not a blank one.
 */
export function parseDateText(text: string, field: string, badInput = false): Parsed<IsoDate> {
  const trimmed = text.trim();
  if (badInput && trimmed === '') return { ok: false, message: `${field} is not a full date. Finish typing the month, day and 4-digit year.` };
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

type Effect = { toStart: IsoDate | null; losesConfirmation: boolean; othersTentative: string[]; text: string };

/** The edit applied to a copy, or null when the engine refuses it. Only `ScheduleError` counts as a refusal. */
function trial(document: ScheduleDocument, edit: ScheduleEdit): ScheduleDocument | null {
  try {
    return applyScheduleEdit(document, edit);
  } catch (error) {
    if (error instanceof ScheduleError) return null;
    throw error;
  }
}

/** Names of tasks other than `taskId` that were confirmed before and are tentative after. */
function othersMadeTentative(before: ScheduleDocument, after: ScheduleDocument, taskId: string): string[] {
  return taskMoves(before, after).filter((move) => move.madeTentative && move.taskId !== taskId).map((move) => after.tasks.find((task) => task.taskId === move.taskId)!.name);
}

function listText(names: string[]): string {
  if (names.length <= 4) return names.join(', ');
  return `${names.slice(0, 4).join(', ')} and ${names.length - 4} more`;
}

function describe(lead: string, before: ScheduleTask, moved: ScheduleTask, others: string[]): string {
  const losesConfirmation = before.confirmed && !moved.confirmed;
  let text = lead;
  if (moved.start !== before.start) text += ` moves ${before.name} from ${shortDateLabel(before.start)} to ${shortDateLabel(moved.start)}${losesConfirmation ? ' and makes it tentative' : ''}.`;
  else text += ` keeps ${before.name} on ${shortDateLabel(before.start)}.`;
  if (others.length > 0) text += ` ${others.length === 1 ? 'This task follows it and turns' : 'These tasks follow it and turn'} tentative: ${listText(others)}.`;
  return text;
}

/**
 * What releasing a pin would do, so the sheet can say it before the person agrees: the task's own move and every
 * downstream task that loses its confirmation. Null when nothing moves.
 */
export function unpinEffect(document: ScheduleDocument, taskId: string): Effect | null {
  const before = document.tasks.find((task) => task.taskId === taskId);
  if (!before) return null;
  const after = trial(document, { kind: 'setScheduleMode', taskId, scheduleMode: 'dependency' });
  if (!after) return null;
  const moved = after.tasks.find((task) => task.taskId === taskId)!;
  if (moved.start === before.start) return null;
  const others = othersMadeTentative(document, after, taskId);
  return { toStart: moved.start, losesConfirmation: before.confirmed, othersTentative: others, text: describe('Unpinning', before, moved, others) };
}

/**
 * A predecessor or lag change from the sheet. A person changing what a task follows wants it to follow that, so the
 * edit always returns the task to dependency-driven scheduling (a pin is released). `prompt` says what will happen
 * first whenever the change releases a pin (even when the date happens to stay the same, since the task will then move
 * with upstream changes) or turns any confirmed task tentative; otherwise it is null and the edit can be applied at
 * once. Throws `ScheduleError` when the engine refuses the change (a loop).
 */
export function linkEffect(document: ScheduleDocument, taskId: string, predecessorId: string | null, lagDays: number): { edit: ScheduleEdit; prompt: string | null } {
  const before = document.tasks.find((task) => task.taskId === taskId);
  const edit: ScheduleEdit = { kind: 'link', taskId, predecessorId, lagDays, scheduleMode: 'dependency' };
  if (!before) return { edit, prompt: null };
  const after = applyScheduleEdit(document, edit);
  const moved = after.tasks.find((task) => task.taskId === taskId)!;
  const others = othersMadeTentative(document, after, taskId);
  const releasesPin = before.scheduleMode === 'pinned';
  const losesConfirmation = before.confirmed && !moved.confirmed;
  if (!releasesPin && !losesConfirmation && others.length === 0) return { edit, prompt: null };
  const predecessor = predecessorId === null ? null : document.tasks.find((task) => task.taskId === predecessorId);
  const target = `${predecessor ? predecessorOptionLabel(predecessor) : 'Job start'}${lagDays === 0 ? '' : ` ${lagDays > 0 ? '+' : ''}${lagDays}d`}`;
  const lead = `Following ${target}${before.scheduleMode === 'pinned' ? ` releases the pin on ${shortDateLabel(before.pinnedStart)} and` : ''}`;
  const release = releasesPin ? ` It will no longer hold a firm date: it moves whenever ${predecessor ? predecessor.name : 'the job start'} moves.` : '';
  return { edit, prompt: `${describe(lead, before, moved, others)}${release}` };
}

/** Tasks that lose their date when the job start is cleared (pinned tasks and tasks behind them keep theirs). */
export function clearAnchorEffect(document: ScheduleDocument): { undated: number; othersTentative: string[] } {
  const after = trial(document, { kind: 'setAnchor', anchorDate: null });
  if (!after) return { undated: 0, othersTentative: [] };
  const undated = after.tasks.filter((task, index) => task.start === null && document.tasks[index]?.start != null).length;
  const othersTentative = taskMoves(document, after).filter((move) => move.madeTentative).map((move) => after.tasks.find((task) => task.taskId === move.taskId)!.name);
  return { undated, othersTentative };
}

/**
 * A date field holds a change that is ready to save but not saved yet: a full date that differs from the saved one.
 * The field then shows a Save button beside it, so a phone date picker that closes with the field still focused can
 * be committed in one tap. Partial typing is never ready (see `pickedDate`), and nothing commits on its own.
 */
export function datePending(text: string, saved: string): boolean {
  return text !== saved && pickedDate(text.trim());
}

/**
 * The After picker while a predecessor or lag change waits to be applied. `choice` is the picked task ID ('' for Job
 * start). `lag` is a typed lag waiting on a prompt (null or absent when the saved lag applies): it stays in the lag
 * field while the prompt is open. Picking again drops any open prompt, so Apply can only ever apply what the picker
 * shows now, but keeps the typed lag, so it is applied with the new predecessor instead of silently reverting.
 */
/** `reset` counts Cancels, so the lag field drops typed text even when the saved lag it shows did not change. */
export type LinkDraft<P> = { choice: string; prompt: P | null; lag?: number | null; reset?: number };

export function pickPredecessor<P>(draft: LinkDraft<P>, choice: string): LinkDraft<P> {
  if (choice === draft.choice) return draft;
  return { choice, prompt: null, lag: draft.lag ?? null, ...(draft.reset === undefined ? {} : { reset: draft.reset }) };
}

/** Cancel a pending link change: the saved predecessor and lag come back, and the lag field drops any typed text. */
export function cancelLink<P>(draft: LinkDraft<P>, savedChoice: string): LinkDraft<P> {
  return { choice: savedChoice, prompt: null, lag: null, reset: (draft.reset ?? 0) + 1 };
}

/**
 * The text a committing field shows after its saved value or reset count changes: the saved value when either
 * changed, otherwise the text the person typed.
 */
export function syncedFieldText(
  text: string,
  previous: { value: string; reset: number },
  next: { value: string; reset: number },
): string {
  return previous.value !== next.value || previous.reset !== next.reset ? next.value : text;
}

/** Whether leaving a field has nothing to save: the text matches the saved value and no half-typed date is held. */
export function fieldUnchanged(text: string, value: string, badInput: boolean): boolean {
  return text === value && !badInput;
}

/**
 * Put the saved value back into the input element itself. A blank date field holding a half-typed date already
 * reads as '' to React, so setting the text alone would leave the partial date showing.
 */
export function resetNativeInput(element: { value: string } | null, value: string): void {
  if (element) element.value = value;
}

/** The lag a link change uses and the lag field shows: a typed one still waiting, otherwise the saved lag. */
export function draftLag(draft: { lag?: number | null }, savedLag: number): number {
  return draft.lag ?? savedLag;
}

/** Whether the picker or a typed lag holds a change that is not applied yet. */
export function linkPending(draft: { choice: string; lag?: number | null }, savedChoice: string, savedLag: number): boolean {
  return draft.choice !== savedChoice || draftLag(draft, savedLag) !== savedLag;
}

/** The predecessor a lag edit uses: the one showing in the picker, applied or not, so a lag never lands on a stale one. */
export function lagPredecessor(draft: { choice: string }): string | null {
  return draft.choice === '' ? null : draft.choice;
}

/**
 * The optional job start on Start schedule. A native date input reports an empty value for a half-typed date, with
 * `badInput` set, so an empty value is "no date" only when the input is not holding a half-typed one.
 */
export function startScheduleAnchor(text: string, badInput: boolean): Parsed<IsoDate | null> {
  if (badInput) return { ok: false, message: 'Job start is not a full date. Finish the month, day and 4-digit year, or clear it to start without a date.' };
  if (text.trim() === '') return { ok: true, value: null };
  return parseDateText(text, 'Job start');
}
