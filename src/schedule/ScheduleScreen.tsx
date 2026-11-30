import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { dependencyText, needsConfirmation, predecessorOptionLabel, scheduleSummary, type ScheduleEdit } from './engine';
import { ScheduleError, shortDateLabel, type IsoDate, type ScheduleDocument, type ScheduleTask } from './model';
import { ScheduleCalendar } from './ScheduleCalendar';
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
  startScheduleAnchor,
  syncedFieldText,
  unpinEffect,
  type LinkDraft,
  type Parsed,
} from './sheet-input';
import { defaultScheduleTemplateId, scheduleTemplates } from './templates';
import './schedule.css';

type View = 'sheet' | 'calendar';

/** Apply one edit. Returns the refusal message, or null when it was applied. */
type TryEdit = (edit: ScheduleEdit) => string | null;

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
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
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
          className="field-save"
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
          <button type="button" className="text-button" onClick={restore}>Put it back</button>
        </span>
      )}
    </span>
  );
}

const dateLabel = (value: string) => (value ? shortDateLabel(value) : 'no date');

function ConfirmToggle({ task, onEdit }: { task: ScheduleTask; onEdit: (edit: ScheduleEdit) => void }) {
  const undated = task.start === null;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={task.confirmed}
      aria-label={`${task.name}: ${task.confirmed ? 'confirmed' : 'tentative'}`}
      title={undated ? 'Give the task a date before confirming it' : task.confirmed ? 'Mark tentative' : `Mark confirmed for ${shortDateLabel(task.start)}`}
      disabled={undated}
      className={`confirm-toggle${task.confirmed ? ' is-on' : ''}`}
      onClick={() => onEdit({ kind: 'setConfirmed', taskId: task.taskId, confirmed: !task.confirmed })}
    >
      <span className="confirm-track" aria-hidden="true"><span className="confirm-thumb" /></span>
      <span className="confirm-text">
        {task.confirmed ? <span className="cal-marker is-confirmed" aria-hidden="true" /> : <span className="cal-marker is-tentative" aria-hidden="true">?</span>}
        {task.confirmed ? 'Confirmed' : 'Tentative'}
      </span>
    </button>
  );
}

function Cell({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <td className={className}>
      <span className="cell-label" aria-hidden="true">{label}</span>
      {children}
    </td>
  );
}

/** Pin keeps the current start as a firm date. Unpin says what will move before it does anything. */
function PinControl({ schedule, task, onEdit }: { schedule: ScheduleDocument; task: ScheduleTask; onEdit: (edit: ScheduleEdit) => void }) {
  const [asking, setAsking] = useState<string | null>(null);
  if (task.scheduleMode === 'pinned') {
    const release = () => onEdit({ kind: 'setScheduleMode', taskId: task.taskId, scheduleMode: 'dependency' });
    return (
      <span className="pin-control">
        <span className="pin-state">Pinned to {shortDateLabel(task.pinnedStart)}</span>
        {asking ? (
          <span className="inline-confirm" role="group" aria-label={`Unpin ${task.name}?`}>
            <span>{asking}</span>
            <button type="button" className="pin-button" onClick={() => { setAsking(null); release(); }}>Unpin</button>
            <button type="button" className="pin-button is-quiet" onClick={() => setAsking(null)}>Keep pin</button>
          </span>
        ) : (
          <button
            type="button"
            className="pin-button"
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
        className="pin-button"
        disabled={task.start === null}
        title={task.start === null ? 'Give the task a date before pinning it' : undefined}
        aria-label={`Pin ${task.name} to ${shortDateLabel(task.start)}`}
        onClick={() => onEdit({ kind: 'setScheduleMode', taskId: task.taskId, scheduleMode: 'pinned' })}
      >
        Pin
      </button>
    </span>
  );
}

function RemoveControl({ task, onEdit }: { task: ScheduleTask; onEdit: (edit: ScheduleEdit) => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" className="row-button" aria-label={`Remove ${task.name}`} onClick={() => setAsking(true)}>
        Remove
      </button>
    );
  }
  return (
    <span className="inline-confirm" role="group" aria-label={`Remove ${task.name}?`}>
      <span>Remove this task?</span>
      <button type="button" className="row-button is-danger" onClick={() => { setAsking(false); onEdit({ kind: 'removeTask', taskId: task.taskId }); }}>Remove</button>
      <button type="button" className="row-button" onClick={() => setAsking(false)}>Cancel</button>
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
  return (
    <span className="after-fields" ref={wrap}>
      <select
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
      </select>
      <CommitField
        label={`${task.name} lag in workdays`}
        type="number"
        inputMode="numeric"
        className="lag-input"
        value={String(lag)}
        resetKey={draft.reset ?? 0}
        parse={parseLag}
        // The predecessor showing in the picker, applied or not, so the new lag never lands on the old one.
        onCommit={(lagDays) => request(lagPredecessor(draft), lagDays)}
      />
      {pending && !prompt && (
        <span className="link-pending" role="group" aria-label={`Apply the change to what ${task.name} follows?`}>
          <button type="button" className="row-button is-primary" onClick={commitChoice}>Apply</button>
          <button
            type="button"
            className="row-button"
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
          <span>{prompt.text}</span>
          <button
            type="button"
            className="row-button is-primary"
            onClick={() => {
              const refusal = rowEdit(prompt.edit);
              setPrompt(null);
              setError(refusal ?? '');
              if (refusal) setChoice(saved);
            }}
          >
            Apply
          </button>
          <button type="button" className="row-button" onClick={cancel}>{task.scheduleMode === 'pinned' ? 'Keep pin' : 'Cancel'}</button>
        </span>
      )}
      {error && <span id={errorId} className="field-error" role="alert">Not saved: {error}</span>}
    </span>
  );
}

function TaskRow({ schedule, task, tryEdit }: { schedule: ScheduleDocument; task: ScheduleTask; tryEdit: TryEdit }) {
  const options = schedule.tasks.filter((candidate) => candidate.taskId !== task.taskId);
  // A refused button on this row shows on this row, next to its controls, not far above the sheet.
  const [rowError, setRowError] = useState('');
  const rowEdit: TryEdit = (change) => {
    const refusal = tryEdit(change);
    setRowError(refusal ?? '');
    return refusal;
  };
  const onEdit = (change: ScheduleEdit) => void rowEdit(change);
  return (
    <tr className={`task-row${task.complete ? ' is-complete' : ''}${task.confirmed ? ' is-confirmed' : ''}`}>
      <td className="col-confirm"><ConfirmToggle task={task} onEdit={onEdit} /></td>
      <th scope="row" className="col-task">
        <CommitField
          label={`${task.name} name`}
          className="task-name-input"
          value={task.name}
          parse={parseTaskName}
          onCommit={(name) => tryEdit({ kind: 'rename', taskId: task.taskId, name })}
        />
        <span className="task-meta">
          <PinControl schedule={schedule} task={task} onEdit={onEdit} />
          <RemoveControl task={task} onEdit={onEdit} />
        </span>
        {rowError && (
          <span className="field-error row-error" role="alert">
            Not saved: {rowError}{' '}
            <button type="button" className="text-button" onClick={() => setRowError('')}>Dismiss</button>
          </span>
        )}
      </th>
      <Cell label="Contractor" className="col-contact">
        <CommitField
          label={`${task.name} contractor`}
          className="contact-input"
          value={task.assignedContact}
          parse={(text) => ({ ok: true, value: text })}
          onCommit={(text) => tryEdit({ kind: 'assign', taskId: task.taskId, assignedContact: text })}
        />
      </Cell>
      <Cell label="Start" className="col-start">
        <CommitField
          label={`${task.name} start`}
          type="date"
          className="date-input"
          value={task.start ?? ''}
          savedLabel={dateLabel}
          parse={(text, state) => parseDateText(text, 'Start', state.badInput)}
          onCommit={(start) => tryEdit({ kind: 'moveStart', taskId: task.taskId, start })}
        />
      </Cell>
      <Cell label="Days" className="col-days">
        <CommitField
          label={`${task.name} duration in workdays`}
          type="number"
          inputMode="numeric"
          min={1}
          className="days-input"
          value={String(task.durationDays)}
          parse={parseDuration}
          onCommit={(durationDays) => tryEdit({ kind: 'setDuration', taskId: task.taskId, durationDays })}
        />
      </Cell>
      <Cell label="Finish" className="col-finish">
        <CommitField
          label={`${task.name} projected finish`}
          type="date"
          className="date-input"
          value={task.finish ?? ''}
          savedLabel={dateLabel}
          parse={(text, state) => parseDateText(text, 'Finish', state.badInput)}
          onCommit={(finish) => tryEdit({ kind: 'setFinish', taskId: task.taskId, finish })}
        />
      </Cell>
      <Cell label="After" className="col-after">
        <LinkControl schedule={schedule} task={task} options={options} rowEdit={rowEdit} />
      </Cell>
      <Cell label="Done" className="col-done">
        <label className="done-target">
          <input
            type="checkbox"
            className="done-check"
            aria-label={`${task.name} done`}
            checked={task.complete}
            onChange={(event) => onEdit({ kind: 'setComplete', taskId: task.taskId, complete: event.target.checked })}
          />
        </label>
      </Cell>
    </tr>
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
      <button type="button" className="row-button add-task-open" onClick={() => setOpen(true)}>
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
        <button type="submit" className="row-button is-primary">Add task</button>
        <button type="button" className="row-button" onClick={() => { setOpen(false); setError(''); }}>Cancel</button>
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
    </form>
  );
}

/** Job start: commits a full date on Enter or leaving the field. Clearing is a separate, explicit action. */
function JobStart({ schedule, tryEdit }: { schedule: ScheduleDocument; tryEdit: TryEdit }) {
  const [asking, setAsking] = useState(false);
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
          <button type="button" className="row-button" onClick={() => setAsking(true)}>Clear</button>
        )}
      </span>
      {asking && (
        <span className="inline-confirm" role="group" aria-label="Clear job start?">
          <span>
            Clear the job start? {affected} task{affected === 1 ? '' : 's'} that follow it will have no date until it is set again.
            {effect && effect.othersTentative.length > 0 && ` Confirmed now and turning tentative: ${effect.othersTentative.join(', ')}.`}
          </span>
          <button type="button" className="row-button is-danger" onClick={() => { setAsking(false); tryEdit({ kind: 'setAnchor', anchorDate: null }); }}>Clear job start</button>
          <button type="button" className="row-button" onClick={() => setAsking(false)}>Cancel</button>
        </span>
      )}
    </div>
  );
}

/** Shown when nothing is on this device and the saved schedule could not be read: never offers to start one. */
function ScheduleUnavailable({ checking, onCheckAgain }: { checking: boolean; onCheckAgain?: () => void }) {
  return (
    <section className="start-schedule schedule-unavailable" aria-label="Schedule not available offline">
      <h2>Schedule not available</h2>
      <p>
        The saved schedule for this job could not be reached, and this device has no copy of it. It may already have a
        schedule, so starting one here is not offered until it can be checked.
      </p>
      {onCheckAgain ? (
        <button type="button" className="row-button is-primary" disabled={checking} onClick={onCheckAgain}>
          {checking ? 'Checking…' : 'Check again'}
        </button>
      ) : (
        <p className="start-note">Open this job when connected to see its schedule.</p>
      )}
    </section>
  );
}

/** Shown when the job has no schedule yet: choose a template and, optionally, the job start date. */
function StartSchedule({ onStart }: { onStart?: (templateId: string, anchorDate: IsoDate | null) => void }) {
  const [templateId, setTemplateId] = useState(defaultScheduleTemplateId);
  const [anchor, setAnchor] = useState('');
  const [error, setError] = useState('');
  const anchorInput = useRef<HTMLInputElement>(null);
  const template = scheduleTemplates.find((candidate) => candidate.id === templateId);
  const taskCount = template?.phases.reduce((count, phase) => count + phase.tasks.length, 0) ?? 0;
  return (
    <form
      className="start-schedule"
      aria-label="Start schedule"
      onSubmit={(event) => {
        event.preventDefault();
        if (!onStart) return setError('Starting a schedule is not available here.');
        // A half-typed date reads as empty; badInput tells it apart from no date, so it is never dropped silently.
        const parsed = startScheduleAnchor(anchor, anchorInput.current?.validity.badInput === true);
        if (!parsed.ok) {
          anchorInput.current?.focus();
          return setError(parsed.message);
        }
        setError('');
        onStart(templateId, parsed.value);
      }}
    >
      <h2>Start a schedule</h2>
      <p>This job has no schedule yet. Start from a template; you can change every task afterwards. The template itself does not change.</p>
      <label>
        <span>Template</span>
        <select value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
          {scheduleTemplates.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
        </select>
      </label>
      {template && <p className="start-note">{template.phases.length} phases, {taskCount} tasks. Every task starts tentative and unassigned.</p>}
      <label>
        <span>Job start (optional)</span>
        <input
          ref={anchorInput}
          type="date"
          aria-label="Job start date for the new schedule"
          aria-invalid={error ? true : undefined}
          value={anchor}
          onChange={(event) => {
            setAnchor(event.target.value);
            setError('');
          }}
        />
      </label>
      <button type="submit" className="row-button is-primary">Start schedule</button>
      {error && <p className="field-error" role="alert">{error}</p>}
    </form>
  );
}

export function ScheduleScreen({
  schedule,
  onEdit,
  onStart,
  today,
  saveText,
  syncPanel,
  missing = 'none',
  checking = false,
  onCheckAgain,
}: {
  /** Null when there is no schedule to show; `missing` says whether the job has none or it could not be read. */
  schedule: ScheduleDocument | null;
  /** With no schedule: `none` offers Start schedule; `unknown` (server unreachable) offers Check again instead. */
  missing?: 'none' | 'unknown';
  checking?: boolean;
  onCheckAgain?: () => void;
  /** Apply one edit. It may throw `ScheduleError`; the screen shows the message and nothing changes. */
  onEdit: (edit: ScheduleEdit) => void;
  /** Start a schedule from a template. */
  onStart?: (templateId: string, anchorDate: IsoDate | null) => void;
  today: IsoDate;
  saveText?: string;
  /** Sync and conflict recovery controls, shown under the save status. */
  syncPanel?: ReactNode;
}) {
  const [view, setView] = useState<View>('sheet');
  const [onlyToConfirm, setOnlyToConfirm] = useState(false);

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

  if (!schedule) {
    return (
      <main className="schedule-app">
        <header className="schedule-header"><div><h1>Schedule</h1></div></header>
        {saveText && <p className="schedule-save" role="status">{saveText}</p>}
        {syncPanel}
        {missing === 'unknown' ? <ScheduleUnavailable checking={checking} onCheckAgain={onCheckAgain} /> : <StartSchedule onStart={onStart} />}
      </main>
    );
  }

  const summary = scheduleSummary(schedule);
  const pendingConfirmation = needsConfirmation(schedule);
  const toConfirm = pendingConfirmation.length;
  const pendingIds = new Set(pendingConfirmation.map((task) => task.taskId));
  const visible = (task: ScheduleTask) => !onlyToConfirm || pendingIds.has(task.taskId);
  return (
    <main className="schedule-app">
      <header className="schedule-header">
        <div>
          <p className="eyebrow">{schedule.templateName}</p>
          <h1>Schedule</h1>
        </div>
        <JobStart schedule={schedule} tryEdit={tryEdit} />
      </header>
      <div className="schedule-bar">
        <p className="schedule-stats">
          <strong>{toConfirm}</strong> to confirm · {summary.confirmed} confirmed · Finish {shortDateLabel(summary.projectedFinish)}
        </p>
        <button
          type="button"
          className="filter-toggle"
          aria-pressed={onlyToConfirm}
          onClick={() => {
            setOnlyToConfirm(!onlyToConfirm);
            setView('sheet');
          }}
        >
          {onlyToConfirm ? 'Show all tasks' : `Needs confirmation (${toConfirm})`}
        </button>
        <div className="view-switch" role="group" aria-label="View">
          <button type="button" aria-pressed={view === 'sheet'} onClick={() => setView('sheet')}>Sheet</button>
          <button type="button" aria-pressed={view === 'calendar'} onClick={() => setView('calendar')}>Calendar</button>
        </div>
      </div>
      {saveText && <p className="schedule-save" role="status">{saveText}</p>}
      {syncPanel}
      {view === 'sheet' ? (
        <div className="schedule-table-wrap">
          <table className="schedule-table">
            <caption>{onlyToConfirm ? 'Tasks that still need the contractor to confirm' : 'Schedule tasks by phase'}</caption>
            <colgroup>
              <col className="w-confirm" /><col className="w-task" /><col className="w-contact" /><col className="w-date" />
              <col className="w-days" /><col className="w-date" /><col className="w-after" /><col className="w-done" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Confirmed</th>
                <th scope="col">Task</th>
                <th scope="col">Contractor</th>
                <th scope="col">Start</th>
                <th scope="col" className="num">Days</th>
                <th scope="col">Finish</th>
                <th scope="col">After</th>
                <th scope="col">Done</th>
              </tr>
            </thead>
            <tbody>
              {schedule.phases.map((phase) => {
                const tasks = schedule.tasks.filter((task) => task.phaseId === phase.phaseId && visible(task));
                if (tasks.length === 0) return null;
                return (
                  <Fragment key={phase.phaseId}>
                    <tr className="phase-row"><th colSpan={8} scope="rowgroup">{phase.name}</th></tr>
                    {tasks.map((task) => <TaskRow key={task.taskId} schedule={schedule} task={task} tryEdit={tryEdit} />)}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          {schedule.tasks.length === 0 && <p className="cal-empty">This schedule has no tasks.</p>}
          {onlyToConfirm && schedule.tasks.length > 0 && toConfirm === 0 && <p className="cal-empty sheet-note">Every dated open task is confirmed.</p>}
          <div className="sheet-footer"><AddTask schedule={schedule} tryEdit={tryEdit} /></div>
        </div>
      ) : (
        <ScheduleCalendar schedule={schedule} today={today} />
      )}
    </main>
  );
}
