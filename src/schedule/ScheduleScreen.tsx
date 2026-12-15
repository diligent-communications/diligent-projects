import { displayDate } from '../ui/display-date.ts';
/**
 * The Schedule screen: its header line, the sheet on the grid (or the calendar) and the task pane.
 *
 * - The header line: "Schedule", the job, the job start date (it opens the job start in the pane), the projected
 *   finish, then Sheet and Calendar, and Needs confirmation with its count.
 * - The sheet: Confirmed (the primary control), Task, Contractor, Start, Days, Finish, After, Done, under a dark band
 *   per phase. Task, Contractor, Start, Days and Finish are typed in the row with the shared cells and keyboard model.
 *   A refused value stays in its cell, and its message and Revert sit under the task name on its own row.
 * - The task pane (the shared helper pane) follows the focused row on a wide screen: what the task follows and its lag,
 *   Pin and Unpin, and Remove, each with its "this will move" prompt. On a phone a tap on the task opens it from the
 *   foot of the screen with Start first, then every other field of the line.
 * - Rows are not tinted: nearly every row would be. The toggle and its word carry the tone.
 */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { dependencyText, needsConfirmation, predecessorOptionLabel, scheduleSummary, type ScheduleEdit } from './engine';
import { ScheduleError, type IsoDate, type ScheduleDocument, type ScheduleTask } from './model';
import { ScheduleCalendar } from './ScheduleCalendar';
import { cellCommit, reselectAfterEdit, savedCellText, scheduleColumns, scheduleNarrow, schedulePhoneDetails, scheduleSheetRows, taskIdOfKey, taskKey, typedColumns, typedOver, type TypedCell, type TypedColumn } from './schedule-sheet';
import { CellInput, CellMessage, useCellSelection } from '../grid/cells';
import { SheetGrid, useNarrowScreen, type SheetRow } from '../grid/SheetGrid';
import { holdSheetFocus } from '../grid/sheet-focus';
import { ViewHead } from '../shell/AppShell';
import { HelperPane } from '../shell/HelperPane';
import { usePendingSheetEdit } from '../shell/status';
import {
  cancelLink,
  clearAnchorEffect,
  datePending,
  draftLag,
  fieldUnchanged,
  lagPredecessor,
  linkEffect,
  linkPending,
  newTaskId,
  parseDateText,
  parseDuration,
  parseLag,
  parseTaskName,
  pickPredecessor,
  resetNativeInput,
  syncedFieldText,
  unpinEffect,
  type LinkDraft,
  type Parsed,
} from './sheet-input';
import './schedule.css';

type View = 'sheet' | 'calendar';

/** Apply one edit. Returns the refusal message, or null when it was applied. */
type TryEdit = (edit: ScheduleEdit) => string | null;
const FieldRefusal = createContext<((id: string, error: string) => void) | undefined>(undefined);
const TaskPanePending = createContext<(() => () => void) | undefined>(undefined);

function useHelperPending(pending: boolean) {
  usePendingSheetEdit('schedule', pending);
  const track = useContext(TaskPanePending);
  useLayoutEffect(() => {
    if (pending) return track?.();
  }, [pending, track]);
}

/**
 * A field that keeps typed text until Enter or leaving the field, so a half-typed value never edits the schedule.
 * Text that cannot be saved stays in the field, marked invalid, with its own message, until the person fixes it or
 * presses Escape (which puts the saved value back). A later edit elsewhere never hides that message.
 * A date field holding a full, changed date shows a Save button under it (never beside it, so the whole date stays
 * readable), and a phone date picker that closes with the field still focused can be saved in one tap.
 * An empty date field holding a half-typed date (`validity.badInput`) is refused with a message, not read as unchanged.
 * A change to `resetKey` (a Cancel elsewhere) drops typed text even when the saved value is the same.
 */
function CommitField<T>({
  value,
  parse,
  onCommit,
  label,
  type = 'text',
  className,
  min,
  inputMode,
  savedLabel,
  resetKey = 0,
}: {
  value: string;
  resetKey?: number;
  parse: (text: string, state: { badInput: boolean }) => Parsed<T>;
  onCommit: (parsed: T) => string | null;
  label: string;
  type?: 'text' | 'number' | 'date';
  className?: string;
  min?: number;
  inputMode?: 'numeric' | 'text';
  /** How to show the saved value in the error message. */
  savedLabel?: (value: string) => string;
}) {
  const [text, setText] = useState(value);
  const [error, setError] = useState('');
  useHelperPending(text !== value || error !== '');
  const errorId = useId();
  const reportRefusal = useContext(FieldRefusal);
  useEffect(() => {
    if (!error) return;
    reportRefusal?.(errorId, error);
    return () => reportRefusal?.(errorId, '');
  }, [error, errorId, reportRefusal]);
  const input = useRef<HTMLInputElement>(null);
  const selection = useCellSelection();
  const synced = useRef({ value, reset: resetKey });
  useEffect(() => {
    const previous = synced.current;
    const next = { value, reset: resetKey };
    synced.current = next;
    setText((current) => syncedFieldText(current, previous, next));
    if (previous.reset !== next.reset) resetNativeInput(input.current, value);
    setError('');
  }, [value, resetKey]);
  const commit = () => {
    // A half-typed date reads as empty, so an empty field with badInput is not "unchanged".
    const badInput = type === 'date' && input.current?.validity.badInput === true;
    if (fieldUnchanged(text, value, badInput)) {
      setError('');
      return;
    }
    const parsed = parse(text, { badInput });
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    const refusal = onCommit(parsed.value);
    if (refusal) {
      setError(refusal);
      return;
    }
    setError('');
    setText(value);
  };
  const restore = () => {
    // Clear a half-typed date from the element too: React's text may already equal the blank saved value.
    resetNativeInput(input.current, value);
    setText(value);
    setError('');
  };
  const shown = savedLabel ? savedLabel(value) : value || 'blank';
  const pending = type === 'date' && !error && datePending(text, value);
  return (
    <span className={`field${pending ? ' is-pending' : ''}`}>
      <input
        ref={input}
        aria-label={label}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        className={`${className ?? ''}${error ? ' is-invalid' : ''}${pending ? ' is-pending' : ''}`}
        type={type}
        min={min}
        inputMode={inputMode}
        value={text}
        {...(type !== 'date' ? selection : {})}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
          if (event.key === 'Escape') restore();
        }}
      />
      {pending && (
        <button
          type="button"
          className="button field-save"
          aria-label={`Save ${label}`}
          title="Not saved yet"
          // Keep focus in the field so leaving it does not save first; the click saves once.
          onMouseDown={(event) => event.preventDefault()}
          onClick={commit}
        >
          Save
        </button>
      )}
      {error && (
        <span id={errorId} className="field-error" role="alert">
          Not saved: {error} Saved value: {shown}.{' '}
          <button type="button" className="link-button" onClick={restore}>Put it back</button>
        </span>
      )}
    </span>
  );
}

const dateLabel = (value: string) => (value ? displayDate(value) : 'no date');

/** The row's primary control: a large switch whose colour and word carry the tone (green confirmed, yellow tentative). */
function ConfirmToggle({ task, onConfirm }: { task: ScheduleTask; onConfirm: (source: HTMLButtonElement) => void }) {
  const undated = task.start === null;
  const tone = undated ? 'tone-gray' : task.confirmed ? 'tone-green' : 'tone-yellow';
  return (
    <button
      type="button"
      role="switch"
      aria-checked={task.confirmed}
      aria-label={`${task.name}: ${task.confirmed ? 'confirmed' : 'tentative'}`}
      title={undated ? 'Give the task a date before confirming it' : task.confirmed ? 'Mark tentative' : `Mark confirmed for ${displayDate(task.start)}`}
      disabled={undated}
      className={`confirm-toggle ${tone}${task.confirmed ? ' is-on' : ''}`}
      onKeyDown={(event) => {
        if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
      }}
      onClick={(event) => { if (event.detail <= 1) onConfirm(event.currentTarget); }}
    >
      <span className="confirm-track" aria-hidden="true"><span className="confirm-thumb" /></span>
      <span className="confirm-text">{undated ? 'No date' : task.confirmed ? 'Confirmed' : 'Tentative'}</span>
    </button>
  );
}

/** Pin keeps the current start as a firm date. Unpin says what will move before it does anything. */
function PinControl({ schedule, task, onEdit }: { schedule: ScheduleDocument; task: ScheduleTask; onEdit: (edit: ScheduleEdit) => void }) {
  const [asking, setAsking] = useState<string | null>(null);
  useHelperPending(asking !== null);
  if (task.scheduleMode === 'pinned') {
    const release = () => onEdit({ kind: 'setScheduleMode', taskId: task.taskId, scheduleMode: 'dependency' });
    return (
      <span className="pin-control">
        <span className="pin-state">Pinned to {displayDate(task.pinnedStart)}</span>
        {asking ? (
          <span className="inline-confirm" role="group" aria-label={`Unpin ${task.name}?`}>
            <span>{unpinEffect(schedule, task.taskId)?.text ?? asking}</span>
            <button type="button" className="button" onClick={() => { setAsking(null); release(); }}>Unpin</button>
            <button type="button" className="button button-plain" onClick={() => setAsking(null)}>Keep pin</button>
          </span>
        ) : (
          <button
            type="button"
            className="button"
            aria-label={`Unpin ${task.name} so it follows ${task.predecessorId ? 'its predecessor' : 'the job start'} again`}
            onClick={() => {
              const effect = unpinEffect(schedule, task.taskId);
              if (effect) setAsking(effect.text);
              else release();
            }}
          >
            Unpin
          </button>
        )}
      </span>
    );
  }
  return (
    <span className="pin-control">
      <span className="dep-text">{dependencyText(schedule, task)}</span>
      <button
        type="button"
        className="button"
        disabled={task.start === null}
        title={task.start === null ? 'Give the task a date before pinning it' : undefined}
        aria-label={`Pin ${task.name} to ${displayDate(task.start)}`}
        onClick={() => onEdit({ kind: 'setScheduleMode', taskId: task.taskId, scheduleMode: 'pinned' })}
      >
        Pin
      </button>
    </span>
  );
}

function RemoveControl({ task, onEdit }: { task: ScheduleTask; onEdit: (edit: ScheduleEdit) => void }) {
  const [asking, setAsking] = useState(false);
  useHelperPending(asking);
  if (!asking) {
    return (
      <button type="button" className="button" aria-label={`Remove ${task.name}`} onClick={() => setAsking(true)}>
        Remove
      </button>
    );
  }
  return (
    <span className="inline-confirm" role="group" aria-label={`Remove ${task.name}?`}>
      <span>Remove this task?</span>
      <button type="button" className="button button-danger" onClick={() => { setAsking(false); onEdit({ kind: 'removeTask', taskId: task.taskId }); }}>Remove</button>
      <button type="button" className="button" onClick={() => setAsking(false)}>Cancel</button>
    </span>
  );
}

/**
 * After and lag. A person changing what a task follows wants it to follow that, so the change always returns the
 * task to dependency-driven scheduling and releases a pin. Picking a predecessor does not apply it: it applies on
 * Enter, leaving the picker or Apply, so arrowing through the list never moves anything. When the change would move
 * a pinned task or turn a confirmed task tentative, it says so first, as Unpin does.
 */
function LinkControl({ schedule, task, options, rowEdit }: { schedule: ScheduleDocument; task: ScheduleTask; options: ScheduleTask[]; rowEdit: TryEdit }) {
  const saved = task.predecessorId ?? '';
  const [draft, setDraft] = useState<LinkDraft<{ text: string; edit: ScheduleEdit }>>({ choice: saved, prompt: null });
  const { choice, prompt } = draft;
  const setChoice = (next: string) => setDraft((current) => ({ choice: next, prompt: null, reset: current.reset }));
  const setPrompt = (next: { text: string; edit: ScheduleEdit } | null) => setDraft((current) => ({ ...current, prompt: next }));
  // A typed lag waiting on a prompt stays in the lag field and carries across a new predecessor pick.
  const lag = draftLag(draft, task.lagDays);
  const pending = linkPending(draft, saved, task.lagDays);
  const [error, setError] = useState('');
  useHelperPending(pending || prompt !== null || error !== '');
  const wrap = useRef<HTMLSpanElement>(null);
  const errorId = useId();
  useEffect(() => {
    setDraft((current) => ({ choice: saved, prompt: null, reset: current.reset }));
  }, [saved, task.lagDays, task.scheduleMode]);

  /** Returns a refusal for the control that asked, or null when applied or waiting for the person to agree. */
  const request = (predecessorId: string | null, lagDays: number): string | null => {
    let effect: ReturnType<typeof linkEffect>;
    try {
      effect = linkEffect(schedule, task.taskId, predecessorId, lagDays);
    } catch (failure) {
      if (failure instanceof ScheduleError) return failure.message;
      throw failure;
    }
    if (effect.prompt) {
      const prompt = { text: effect.prompt, edit: effect.edit };
      setDraft((current) => ({ ...current, prompt, lag: lagDays === task.lagDays ? null : lagDays }));
      return null;
    }
    return rowEdit(effect.edit);
  };
  const commitChoice = () => {
    if (!pending || prompt) return;
    const refusal = request(choice || null, lag);
    setError(refusal ?? '');
    if (refusal) setChoice(saved);
  };
  const cancel = () => {
    // Also drops a lag typed but not committed, so leaving the lag field later cannot apply it.
    setDraft((current) => cancelLink(current, saved));
    setError('');
  };
  const chosen = options.find((option) => option.taskId === choice);
  let promptText = prompt?.text;
  if (prompt) {
    // A confirmation may change what applying the waiting link will do.
    try {
      promptText = linkEffect(schedule, task.taskId, lagPredecessor(draft), lag).prompt ?? promptText;
    } catch (failure) {
      if (!(failure instanceof ScheduleError)) throw failure;
    }
  }
  return (
    <span className="after-fields" ref={wrap}>
      <span className="helper-field"><span>Follows</span><select
        aria-label={`${task.name} follows`}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        title={chosen ? predecessorOptionLabel(chosen) : choice || 'Job start'}
        value={choice}
        // A new pick drops any open prompt, so Apply never applies an earlier choice.
        onChange={(event) => setDraft((current) => pickPredecessor(current, event.target.value))}
        onBlur={(event) => {
          if (wrap.current?.contains(event.relatedTarget as Node | null)) return;
          commitChoice();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commitChoice();
          }
          if (event.key === 'Escape') cancel();
        }}
      >
        <option value="">Job start</option>
        {options.map((option) => <option key={option.taskId} value={option.taskId}>{predecessorOptionLabel(option)}</option>)}
      </select></span>
      <span className="helper-field"><span>Lag in workdays</span><CommitField
        label={`${task.name} lag in workdays`}
        type="number"
        inputMode="numeric"
        className="lag-input"
        value={String(lag)}
        resetKey={draft.reset ?? 0}
        parse={parseLag}
        // The predecessor showing in the picker, applied or not, so the new lag never lands on the old one.
        onCommit={(lagDays) => request(lagPredecessor(draft), lagDays)}
      /></span>
      {pending && !prompt && (
        <span className="link-pending" role="group" aria-label={`Apply the change to what ${task.name} follows?`}>
          <button type="button" className="button button-main" onClick={commitChoice}>Apply</button>
          <button
            type="button"
            className="button"
            // Keep focus in the picker so leaving it does not apply the change first; the click cancels it.
            onMouseDown={(event) => event.preventDefault()}
            onClick={cancel}
          >
            Cancel
          </button>
        </span>
      )}
      {prompt && (
        <span className="inline-confirm link-confirm" role="group" aria-label={`Change what ${task.name} follows?`}>
          <span>{promptText}</span>
          <button
            type="button"
            className="button button-main"
            onClick={() => {
              const refusal = rowEdit(prompt.edit);
              setPrompt(null);
              setError(refusal ?? '');
              if (refusal) setChoice(saved);
            }}
          >
            Apply
          </button>
          <button type="button" className="button" onClick={cancel}>{task.scheduleMode === 'pinned' ? 'Keep pin' : 'Cancel'}</button>
        </span>
      )}
      {error && <span id={errorId} className="field-error" role="alert">Not saved: {error}</span>}
    </span>
  );
}

/**
 * The task pane: on a phone, Start first (the quick date edit: Finish follows from the current duration) and then every
 * other field of the line; at every width, what the task follows and its lag, Pin and Unpin, and Remove, each with
 * its "this will move" prompt. A refusal shows here, beside the control that caused it.
 */
function TaskPane({ schedule, task, tryEdit, phone, paneRef }: { schedule: ScheduleDocument; task: ScheduleTask; tryEdit: TryEdit; phone: boolean; paneRef: Ref<HTMLDivElement> }) {
  const options = schedule.tasks.filter((candidate) => candidate.taskId !== task.taskId);
  const [paneError, setPaneError] = useState('');
  const paneEdit: TryEdit = (change) => {
    const refusal = tryEdit(change);
    setPaneError(refusal ?? '');
    return refusal;
  };
  const onEdit = (change: ScheduleEdit) => void paneEdit(change);
  return (
    <div ref={paneRef} className="schedule-pane" data-task-pane={task.taskId}>
      {phone ? (
        <div className="pane-fields">
          <span className="helper-field pane-start">
            <span>Start</span>
            <CommitField
              label={`${task.name} start`}
              type="date"
              className="date-input"
              value={task.start ?? ''}
              savedLabel={dateLabel}
              parse={(text, state) => parseDateText(text, 'Start', state.badInput)}
              onCommit={(start) => tryEdit({ kind: 'moveStart', taskId: task.taskId, start })}
            />
          </span>
          <span className="helper-field">
            <span>Task</span>
            <CommitField label={`${task.name} name`} value={task.name} parse={parseTaskName} onCommit={(name) => tryEdit({ kind: 'rename', taskId: task.taskId, name })} />
          </span>
          <span className="helper-field">
            <span>Contractor</span>
            <CommitField
              label={`${task.name} contractor`}
              value={task.assignedContact}
              parse={(text) => ({ ok: true, value: text.trim() })}
              onCommit={(text) => tryEdit({ kind: 'assign', taskId: task.taskId, assignedContact: text })}
            />
          </span>
          <span className="helper-field">
            <span>Days</span>
            <CommitField
              label={`${task.name} duration in workdays`}
              type="number"
              inputMode="numeric"
              min={1}
              value={String(task.durationDays)}
              parse={parseDuration}
              onCommit={(durationDays) => tryEdit({ kind: 'setDuration', taskId: task.taskId, durationDays })}
            />
          </span>
          <span className="helper-field">
            <span>Finish</span>
            <CommitField
              label={`${task.name} projected finish`}
              type="date"
              className="date-input"
              value={task.finish ?? ''}
              savedLabel={dateLabel}
              parse={(text, state) => parseDateText(text, 'Finish', state.badInput)}
              onCommit={(finish) => tryEdit({ kind: 'setFinish', taskId: task.taskId, finish })}
            />
          </span>
          <label className="pane-done">
            <input
              type="checkbox"
              className="done-check"
              aria-label={`${task.name} done`}
              checked={task.complete}
              onChange={(event) => onEdit({ kind: 'setComplete', taskId: task.taskId, complete: event.target.checked })}
            />
            <span>Done</span>
          </label>
        </div>
      ) : null}
      <LinkControl schedule={schedule} task={task} options={options} rowEdit={paneEdit} />
      <h3>Date</h3>
      <PinControl schedule={schedule} task={task} onEdit={onEdit} />
      <div className="helper-actions pane-remove">
        <RemoveControl task={task} onEdit={onEdit} />
      </div>
      {paneError && (
        <p className="field-error" role="alert">
          Not saved: {paneError}{' '}
          <button type="button" className="link-button" onClick={() => setPaneError('')}>Dismiss</button>
        </p>
      )}
    </div>
  );
}

function AddTask({ schedule, tryEdit }: { schedule: ScheduleDocument; tryEdit: TryEdit }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [phaseId, setPhaseId] = useState(schedule.phases[schedule.phases.length - 1]?.phaseId ?? '');
  const [days, setDays] = useState('1');
  const [after, setAfter] = useState('');
  const [error, setError] = useState('');
  if (schedule.phases.length === 0) return null;
  if (!open) {
    return (
      <button type="button" className="button add-task-open" onClick={() => setOpen(true)}>
        + Add task
      </button>
    );
  }
  const submit = () => {
    const parsedName = parseTaskName(name);
    if (!parsedName.ok) return setError(parsedName.message);
    const parsedDays = parseDuration(days);
    if (!parsedDays.ok) return setError(parsedDays.message);
    const refusal = tryEdit({
      kind: 'addTask',
      task: { taskId: newTaskId(schedule, parsedName.value), phaseId, name: parsedName.value, durationDays: parsedDays.value, predecessorId: after || null, lagDays: 0 },
    });
    if (refusal) return setError(refusal);
    setName('');
    setDays('1');
    setError('');
    setOpen(false);
  };
  return (
    <form
      className="add-task"
      aria-label="Add task"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label>
        <span>Task name</span>
        <input value={name} maxLength={160} onChange={(event) => setName(event.target.value)} />
      </label>
      <label>
        <span>Phase</span>
        <select value={phaseId} onChange={(event) => setPhaseId(event.target.value)}>
          {schedule.phases.map((phase) => <option key={phase.phaseId} value={phase.phaseId}>{phase.name}</option>)}
        </select>
      </label>
      <label>
        <span>Days</span>
        <input type="number" inputMode="numeric" min={1} value={days} onChange={(event) => setDays(event.target.value)} />
      </label>
      <label>
        <span>After</span>
        <select value={after} onChange={(event) => setAfter(event.target.value)}>
          <option value="">Job start</option>
          {schedule.tasks.map((task) => <option key={task.taskId} value={task.taskId}>{predecessorOptionLabel(task)}</option>)}
        </select>
      </label>
      <div className="add-task-actions">
        <button type="submit" className="button button-main">Add task</button>
        <button type="button" className="button" onClick={() => { setOpen(false); setError(''); }}>Cancel</button>
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
    </form>
  );
}

/** Job start: commits a full date on Enter or leaving the field. Clearing is a separate, explicit action. */
function JobStart({ schedule, tryEdit }: { schedule: ScheduleDocument; tryEdit: TryEdit }) {
  const [asking, setAsking] = useState(false);
  usePendingSheetEdit('schedule', asking);
  // Only tasks that actually lose their date: pinned tasks and the tasks behind them keep theirs.
  const effect = asking ? clearAnchorEffect(schedule) : null;
  const affected = effect?.undated ?? 0;
  return (
    <div className="anchor-field">
      <span>Job start</span>
      <span className="anchor-row">
        <CommitField
          label="Job start date"
          type="date"
          className="date-input"
          value={schedule.anchorDate ?? ''}
          savedLabel={dateLabel}
          parse={(text, state) => parseDateText(text, 'Job start', state.badInput)}
          onCommit={(anchorDate) => tryEdit({ kind: 'setAnchor', anchorDate })}
        />
        {schedule.anchorDate !== null && !asking && (
          <button type="button" className="button" onClick={() => setAsking(true)}>Clear</button>
        )}
      </span>
      {asking && (
        <span className="inline-confirm" role="group" aria-label="Clear job start?">
          <span>
            Clear the job start? {affected} task{affected === 1 ? '' : 's'} that follow it will have no date until it is set again.
            {effect && effect.othersTentative.length > 0 && ` Confirmed now and turning tentative: ${effect.othersTentative.join(', ')}.`}
          </span>
          <button type="button" className="button button-danger" onClick={() => { setAsking(false); tryEdit({ kind: 'setAnchor', anchorDate: null }); }}>Clear job start</button>
          <button type="button" className="button" onClick={() => setAsking(false)}>Cancel</button>
        </span>
      )}
    </div>
  );
}

/** Shown when nothing is on this device and the saved schedule could not be read: never offers to start one. */
function ScheduleUnavailable({ checking, onCheckAgain }: { checking: boolean; onCheckAgain?: () => void }) {
  return (
    <div className="sheet-alert schedule-unavailable" role="alert" aria-label="Schedule not available offline">
      <span>The saved schedule could not be reached, and this device has no copy of it.</span>
      {onCheckAgain ? (
        <button type="button" className="button" disabled={checking} onClick={onCheckAgain}>
          {checking ? 'Checking…' : 'Check again'}
        </button>
      ) : null}
    </div>
  );
}

const cellLabels: Record<TypedColumn, string> = {
  task: 'name',
  contact: 'contractor',
  start: 'start',
  days: 'duration in workdays',
  finish: 'projected finish',
};

/** Typed text not yet in the schedule, per task and column, and why it was refused when it was. */
type Typed = Record<string, TypedCell>;
const typedId = (taskId: string, column: TypedColumn) => `${taskId}\u0000${column}`;

export function ScheduleScreen({
  jobId = '',
  schedule,
  onEdit,
  onStart,
  today,
  syncPanel,
  missing = 'none',
  checking = false,
  onCheckAgain,
  onRefusal,
}: {
  /** The job, named in the header line. */
  jobId?: string;
  /** Null when there is no schedule to show; `missing` says whether the job has none or it could not be read. */
  schedule: ScheduleDocument | null;
  /** With no schedule: `none` offers Start schedule; `unknown` (server unreachable) offers Check again instead. */
  missing?: 'none' | 'unknown';
  checking?: boolean;
  onCheckAgain?: () => void;
  onRefusal?: (error: string) => void;
  /** Apply one edit. It may throw `ScheduleError`; the screen shows the message and nothing changes. */
  onEdit: (edit: ScheduleEdit) => void;
  /** Open the Start schedule dialog for this known-empty job. */
  onStart?: (button: HTMLButtonElement) => void;
  today: IsoDate;
  /** Kept for hosts that still pass it; the save state is the status footer's item. */
  saveText?: string;
  /** Sync and conflict recovery choices: the alert strip under the header line. */
  syncPanel?: ReactNode;
}) {
  const narrow = useNarrowScreen();
  const [view, setView] = useState<View>('sheet');
  const [onlyToConfirm, setOnlyToConfirm] = useState(false);
  // The task whose row has focus (a wide screen's pane follows it), and on a phone the task opened by a tap.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [openedId, setOpenedId] = useState<string | null>(null);
  const [retainedPaneId, setRetainedPaneId] = useState<string | null>(null);
  const [pendingHelperEdits, setPendingHelperEdits] = useState(0);
  const taskPaneRef = useRef<HTMLDivElement>(null);
  const automaticFocus = useRef<HTMLElement | null>(null);
  const trackTaskPanePending = useCallback(() => {
    setPendingHelperEdits((pending) => pending + 1);
    return () => setPendingHelperEdits((pending) => pending - 1);
  }, []);
  useLayoutEffect(() => {
    if (pendingHelperEdits || !retainedPaneId) return;
    const pane = taskPaneRef.current;
    const helper = pane?.closest('.helper-pane') ?? pane;
    if (!helper || !helper.contains(helper.ownerDocument.activeElement)) {
      setRetainedPaneId(null);
      return;
    }
    // A picker can clear the last pending change while it still has focus.
    const doc = helper.ownerDocument;
    const release = (event: FocusEvent) => {
      if (event.target instanceof Node && !helper.contains(event.target)) setRetainedPaneId(null);
    };
    doc.addEventListener('focusin', release);
    return () => doc.removeEventListener('focusin', release);
  }, [pendingHelperEdits, retainedPaneId]);
  // Escape or Close shut the pane on this task; it opens again when another task takes focus.
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  // The job start, opened in the pane from the header line.
  const [jobPane, setJobPane] = useState(false);
  const [typed, setTyped] = useState<Typed>({});
  // Refusals of the row's own buttons (Confirmed, Done), shown on that row.
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const filterRef = useRef<HTMLButtonElement>(null);
  const disappearingSwitch = useRef<{ source: HTMLButtonElement; focus: ReturnType<typeof holdSheetFocus>; retainsPane: boolean } | null>(null);
  useLayoutEffect(() => () => disappearingSwitch.current?.focus.cancel(), [view, onlyToConfirm, jobId]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const reportFieldRefusal = useCallback((id: string, error: string) => {
    setFieldErrors((current) => {
      if (error) return { ...current, [id]: error };
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);
  const refusal = Object.values(typed).find((field) => field.error)?.error
    || Object.values(rowErrors).find(Boolean) || Object.values(fieldErrors).find(Boolean) || '';
  useEffect(() => { onRefusal?.(refusal); }, [onRefusal, refusal]);
  // The cell an edit was committed from. After the redraw, the cell the keyboard moved into gets its whole text selected
  // again: the redraw may have rewritten its value (a moved date), which drops the selection.
  const editedFrom = useRef<Element | null | undefined>(undefined);
  useLayoutEffect(() => {
    if (editedFrom.current === undefined) return;
    reselectAfterEdit(document.activeElement as HTMLInputElement | null, editedFrom.current);
    editedFrom.current = undefined;
  });

  /** The refusal comes back to the field or row that caused it. */
  const tryEdit: TryEdit = (change) => {
    try {
      onEdit(change);
      return null;
    } catch (failure) {
      if (failure instanceof ScheduleError) return failure.message;
      throw failure;
    }
  };

  const head = (meta: ReactNode, actions?: ReactNode) => <ViewHead title="Schedule" meta={meta} actions={actions} />;

  if (!schedule) {
    return (
      <div className="schedule-app">
        {head(null)}
        {syncPanel}
        {missing === 'unknown' ? <ScheduleUnavailable checking={checking} onCheckAgain={onCheckAgain} /> : onStart && (
          <div className="start-schedule">
            <button type="button" className="button button-main" onClick={(event) => onStart(event.currentTarget)}>Start schedule</button>
          </div>
        )}
      </div>
    );
  }

  const summary = scheduleSummary(schedule);
  const pendingConfirmation = needsConfirmation(schedule);
  const toConfirm = pendingConfirmation.length;
  const pendingIds = new Set(pendingConfirmation.map((task) => task.taskId));
  const visible = (task: ScheduleTask) => !onlyToConfirm || pendingIds.has(task.taskId);

  const dropTyped = (id: string) => setTyped((current) => {
    if (!(id in current)) return current;
    const next = { ...current };
    delete next[id];
    return next;
  });
  const rowEdit = (taskId: string, change: ScheduleEdit) => {
    const refusal = tryEdit(change);
    setRowErrors((current) => {
      const next = { ...current };
      if (refusal) next[taskId] = refusal;
      else delete next[taskId];
      return next;
    });
    return refusal;
  };
  const confirmTask = (task: ScheduleTask, source: HTMLButtonElement) => {
    if (source.disabled) return;
    const removesRow = onlyToConfirm && pendingIds.has(task.taskId);
    if (removesRow) {
      const doc = source.ownerDocument;
      if (doc.activeElement === doc.body) source.focus({ preventScroll: true });
      const grid = source.closest('.sheet-grid');
      if (grid instanceof HTMLElement && doc.activeElement === source) {
        const switches = [...grid.querySelectorAll<HTMLButtonElement>('.confirm-toggle:not(:disabled)')];
        const index = switches.indexOf(source);
        const neighbors = [...switches.slice(index + 1), ...switches.slice(0, index).reverse()];
        const retainsPane = pendingHelperEdits > 0 && paneTask?.taskId === task.taskId;
        if (retainsPane) setRetainedPaneId(task.taskId);
        disappearingSwitch.current?.focus.cancel();
        disappearingSwitch.current = {
          source,
          focus: holdSheetFocus(grid, source, () => restoreConfirmationFocus(neighbors)),
          retainsPane,
        };
      }
    }
    if (rowEdit(task.taskId, { kind: 'setConfirmed', taskId: task.taskId, confirmed: !task.confirmed })) {
      if (disappearingSwitch.current?.retainsPane) setRetainedPaneId(null);
      disappearingSwitch.current?.focus.cancel();
      disappearingSwitch.current = null;
    }
  };
  const focusAfterConfirmation = (target: HTMLElement) => {
    automaticFocus.current = target;
    target.focus({ preventScroll: true });
  };
  const restoreConfirmationFocus = (neighbors: HTMLButtonElement[]) => {
    const neighbor = neighbors.find((button) => button.isConnected && !button.disabled && !button.matches('.is-on'));
    if (neighbor) {
      focusAfterConfirmation(neighbor);
      return;
    }
    const filter = filterRef.current;
    if (!filter) return;
    if (filter.getClientRects().length) {
      focusAfterConfirmation(filter);
      return;
    }
    // On phone the filter lives in the header's existing More menu.
    const more = filter.closest('.view-head')?.querySelector<HTMLButtonElement>('.view-more');
    if (!more) return;
    focusAfterConfirmation(more);
    more.click();
    requestAnimationFrame(() => {
      if (filter.isConnected && filter.ownerDocument.activeElement === more) focusAfterConfirmation(filter);
    });
  };
  const commitCell = (taskId: string, column: TypedColumn, text: string) => {
    const id = typedId(taskId, column);
    const task = schedule.tasks.find((one) => one.taskId === taskId);
    if (!task) return dropTyped(id);
    const result = cellCommit(task, column, text);
    if (result.kind === 'none') return dropTyped(id);
    if (result.kind === 'edit') editedFrom.current = document.activeElement;
    const refusal = result.kind === 'refused' ? result.message : tryEdit(result.edit);
    if (refusal) setTyped((current) => ({ ...current, [id]: { text, error: refusal, saved: savedCellText(task, column) } }));
    else dropTyped(id);
    return !refusal;
  };
  const openTask = (taskId: string) => {
    setRetainedPaneId(null);
    setJobPane(false);
    setFocusedId(taskId);
    setOpenedId(taskId);
    setDismissedId(null);
  };

  const cell = (rowKey: string, task: ScheduleTask, column: TypedColumn) => {
    const id = typedId(task.taskId, column);
    const saved = savedCellText(task, column);
    const field = typedOver(typed[id], saved);
    const text = field?.text ?? saved;
    return (
      <CellInput
        row={rowKey}
        column={column}
        label={`${task.name} ${cellLabels[column]}`}
        inputMode={column === 'days' ? 'numeric' : 'text'}
        text={text}
        saved={saved}
        state={field?.error ? 'refused' : text !== saved ? 'pending' : 'saved'}
        onText={(next) => setTyped((current) => ({ ...current, [id]: { text: next, error: '', saved } }))}
        onCommit={(next) => commitCell(task.taskId, column, next)}
        onRevert={() => dropTyped(id)}
      />
    );
  };

  const sheet = scheduleSheetRows(schedule, visible);
  const sheetRows: SheetRow[] = sheet.map((row) => {
    if (row.kind === 'band') {
      // The band's words sit in the first column: Confirmed on a wide screen, the task on a phone.
      const band = <div className="cell band-title">{row.name}</div>;
      return { key: row.key, className: row.className, values: {}, cells: narrow ? { task: band } : { confirm: band }, fallback: <strong>{row.name}</strong> };
    }
    const task = row.task;
    const messages = typedColumns
      .map((column) => ({ column, error: typedOver(typed[typedId(task.taskId, column)], savedCellText(task, column))?.error ?? '' }))
      .filter((one) => one.error !== '');
    const rowError = rowErrors[task.taskId] ?? '';
    const hasMessage = messages.length > 0 || rowError !== '';
    const phoneDetails = schedulePhoneDetails(task);
    return {
      key: row.key,
      // A row showing a refused value's line is taller; the class makes the grid lay the row out again.
      className: hasMessage ? `${row.className} has-cell-message` : row.className,
      values: {},
      editable: narrow ? [] : typedColumns,
      cells: {
        confirm: <div className="cell cell-side cell-confirm"><ConfirmToggle task={task} onConfirm={(source) => confirmTask(task, source)} /></div>,
        task: (
          <div className="cell cell-main" data-task-id={task.taskId}>
            {narrow ? (
              <>
                <button type="button" className="row-title row-open" onClick={() => openTask(task.taskId)}>{task.name}</button>
                <span className="row-narrow schedule-row-detail">
                  {phoneDetails.map((part, index) => <span key={index}>{index > 0 && <span aria-hidden="true">· </span>}{part}</span>)}
                </span>
              </>
            ) : cell(row.key, task, 'task')}
            {messages.map((one) => (
              <CellMessage key={one.column} onRevert={() => dropTyped(typedId(task.taskId, one.column))}>{one.error}</CellMessage>
            ))}
            {rowError ? <CellMessage onRevert={() => setRowErrors((current) => ({ ...current, [task.taskId]: '' }))}>{rowError}</CellMessage> : null}
          </div>
        ),
        contact: <div className="cell">{cell(row.key, task, 'contact')}</div>,
        start: <div className="cell cell-date">{cell(row.key, task, 'start')}</div>,
        days: <div className="cell cell-money">{cell(row.key, task, 'days')}</div>,
        finish: <div className="cell cell-date">{cell(row.key, task, 'finish')}</div>,
        after: (
          <div className="cell cell-text">
            <button type="button" className="after-open" title={row.after} aria-label={`${task.name}: ${row.after}. Change in the task pane`} onClick={() => openTask(task.taskId)}>
              {row.after}
            </button>
          </div>
        ),
        done: (
          <div className="cell cell-done">
            <input
              type="checkbox"
              className="done-check"
              aria-label={`${task.name} done`}
              checked={task.complete}
              onChange={(event) => rowEdit(task.taskId, { kind: 'setComplete', taskId: task.taskId, complete: event.target.checked })}
            />
          </div>
        ),
      },
      fallback: (
        <>
          <span>{task.name}</span>
          <span>{phoneDetails.join(' · ')}</span>
        </>
      ),
    };
  });

  // The pane follows the focused task on a wide screen; on a phone it opens when a task is tapped.
  const paneId = retainedPaneId ?? (narrow ? openedId : focusedId);
  const paneTask = view === 'sheet' && paneId && paneId !== dismissedId ? schedule.tasks.find((task) => task.taskId === paneId) ?? null : null;
  const closePane = () => {
    if (jobPane) return setJobPane(false);
    setRetainedPaneId(null);
    setDismissedId(paneTask?.taskId ?? null);
    setOpenedId(null);
    // Back to the task's row, so the keyboard carries on in the sheet.
    const box = paneTask && !narrow ? document.querySelector<HTMLInputElement>(`.cell-slot[data-row="${taskKey(paneTask.taskId)}"][data-column="task"] [data-cell-input]`) : null;
    if (box?.isConnected) box.focus();
  };

  return (
    <div className="schedule-app">
      {head(
        <>
          <button type="button" className="button button-plain head-start" aria-label={`Job start: ${schedule.anchorDate ? displayDate(schedule.anchorDate, 'header') : 'no date'}. Change`} onClick={() => { setRetainedPaneId(null); setJobPane(true); }}>
            {schedule.anchorDate ? `Start ${displayDate(schedule.anchorDate, 'header')}` : 'No start date'}
          </button>
          {summary.projectedFinish ? <span>Finish {displayDate(summary.projectedFinish, 'header')}</span> : null}
        </>,
        <>
          <span className="segmented" data-head-primary="" role="group" aria-label="View">
            <button type="button" className="button" aria-pressed={view === 'sheet'} onClick={() => setView('sheet')}>Sheet</button>
            <button type="button" className="button" aria-pressed={view === 'calendar'} onClick={() => setView('calendar')}>Calendar</button>
          </span>
          <button
            ref={filterRef}
            type="button"
            className="button filter-toggle"
            aria-pressed={onlyToConfirm}
            onClick={() => {
              setOnlyToConfirm(!onlyToConfirm);
              setView('sheet');
            }}
          >
            Needs confirmation <span className="count">{toConfirm}</span>
          </button>
        </>,
      )}
      {syncPanel}
      {view === 'sheet' ? (
        <>
          <SheetGrid
            table="schedule"
            label={onlyToConfirm ? 'Tasks that still need the contractor to confirm' : 'Schedule tasks by phase'}
            columns={scheduleColumns}
            narrow={scheduleNarrow}
            rows={sheetRows}
            rowNoun="tasks"
            empty={onlyToConfirm ? 'Every dated open task is confirmed.' : 'This schedule has no tasks.'}
            onRowsRendered={() => {
              const action = disappearingSwitch.current;
              if (!action || action.source.isConnected) return;
              disappearingSwitch.current = null;
              if (action.retainsPane && !action.focus.box) setRetainedPaneId(null);
              action.focus.restore();
            }}
            onFocusRow={(key) => {
              const taskId = key ? taskIdOfKey(key) : null;
              if (key && !taskId) return;
              const active = document.activeElement;
              const filter = filterRef.current;
              // Dismissing the menu can move its focused filter back to the trigger automatically.
              const more = filter?.closest('.view-head')?.querySelector<HTMLButtonElement>('.view-more');
              if (more && active === more && automaticFocus.current === filter) automaticFocus.current = more;
              if (active !== automaticFocus.current && !(active === document.body && disappearingSwitch.current?.focus.box)) {
                automaticFocus.current = null;
                setRetainedPaneId(null);
              }
              if (taskId) setJobPane(false);
              if (taskId !== focusedId) setDismissedId(null);
              setFocusedId(taskId);
              if (taskId === null) setOpenedId(null);
            }}
            onEscape={(key) => setDismissedId(taskIdOfKey(key))}
          />
          <div className="sheet-footer"><AddTask schedule={schedule} tryEdit={tryEdit} /></div>
        </>
      ) : (
        <ScheduleCalendar schedule={schedule} today={today} />
      )}
      <HelperPane open={jobPane || paneTask !== null} title={jobPane ? 'Job start' : paneTask?.name ?? ''} onClose={closePane}
        rowKey={paneTask ? taskKey(paneTask.taskId) : undefined} firstFigure="start">
        <FieldRefusal.Provider value={reportFieldRefusal}>
          {jobPane ? (
            <div className="schedule-pane"><JobStart schedule={schedule} tryEdit={tryEdit} /></div>
          ) : paneTask ? (
            <TaskPanePending.Provider value={trackTaskPanePending}>
              <TaskPane key={paneTask.taskId} schedule={schedule} task={paneTask} tryEdit={tryEdit} phone={narrow} paneRef={taskPaneRef} />
            </TaskPanePending.Provider>
          ) : null}
        </FieldRefusal.Provider>
      </HelperPane>
    </div>
  );
}
