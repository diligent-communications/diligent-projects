import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { dependencyText, needsConfirmation, predecessorOptionLabel, scheduleSummary, type ScheduleEdit } from './engine';
import { isIsoDate, ScheduleError, shortDateLabel, type IsoDate, type ScheduleDocument, type ScheduleTask } from './model';
import { ScheduleCalendar } from './ScheduleCalendar';
import './schedule.css';

type View = 'sheet' | 'calendar';

/**
 * A field that keeps typed text until Enter or leaving the field, so a half-typed value never edits the schedule.
 * Escape puts the saved value back.
 */
function CommitField({
  value,
  onCommit,
  label,
  type = 'text',
  className,
  min,
  inputMode,
  commitWhen,
}: {
  value: string;
  onCommit: (text: string) => void;
  label: string;
  type?: 'text' | 'number' | 'date';
  className?: string;
  min?: number;
  inputMode?: 'numeric' | 'text';
  /** Commit while typing when this returns true (used for complete dates from a picker). */
  commitWhen?: (text: string) => boolean;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = (next: string) => {
    if (next !== value) onCommit(next);
  };
  return (
    <input
      aria-label={label}
      className={className}
      type={type}
      min={min}
      inputMode={inputMode}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        if (commitWhen?.(event.target.value)) commit(event.target.value);
      }}
      onBlur={() => commit(text)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commit(text);
        if (event.key === 'Escape') setText(value);
      }}
    />
  );
}

/** A picker's date is complete once the year is in a plausible range; partial typed years (0002, 0020) are not. */
function pickedDate(text: string) {
  return isIsoDate(text) && text >= '1990-01-01' && text <= '2199-12-31';
}

function ConfirmToggle({ task, onEdit }: { task: ScheduleTask; onEdit: (edit: ScheduleEdit) => void }) {
  const undated = task.start === null;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={task.confirmed}
      aria-label={`${task.name}: ${task.confirmed ? 'confirmed' : 'tentative'}`}
      title={undated ? 'Give the task a date before confirming it' : task.confirmed ? 'Mark tentative' : 'Mark confirmed'}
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

function TaskRow({ schedule, task, onEdit }: { schedule: ScheduleDocument; task: ScheduleTask; onEdit: (edit: ScheduleEdit) => void }) {
  const options = schedule.tasks.filter((candidate) => candidate.taskId !== task.taskId);
  const link = (predecessorId: string | null, lagDays: number) => onEdit({ kind: 'link', taskId: task.taskId, predecessorId, lagDays, scheduleMode: 'dependency' });
  return (
    <tr className={`task-row${task.complete ? ' is-complete' : ''}${task.confirmed ? ' is-confirmed' : ''}`}>
      <td className="col-confirm"><ConfirmToggle task={task} onEdit={onEdit} /></td>
      <th scope="row" className="col-task">
        <span className="task-name">{task.name}</span>
        <span className="task-meta">
          {task.scheduleMode === 'pinned' ? (
            <button
              type="button"
              className="pin-badge"
              title="Start is a firm date. Select to follow the predecessor again."
              onClick={() => onEdit({ kind: 'setScheduleMode', taskId: task.taskId, scheduleMode: 'dependency' })}
            >
              Pinned · follow {task.predecessorId ? 'predecessor' : 'job start'}
            </button>
          ) : (
            <span className="dep-text">{dependencyText(schedule, task)}</span>
          )}
        </span>
      </th>
      <Cell label="Contractor" className="col-contact">
        <CommitField
          label={`${task.name} contractor`}
          className="contact-input"
          value={task.assignedContact}
          onCommit={(text) => onEdit({ kind: 'assign', taskId: task.taskId, assignedContact: text })}
        />
      </Cell>
      <Cell label="Start" className="col-start">
        <CommitField
          label={`${task.name} start`}
          type="date"
          className="date-input"
          value={task.start ?? ''}
          commitWhen={pickedDate}
          onCommit={(text) => {
            if (isIsoDate(text)) onEdit({ kind: 'moveStart', taskId: task.taskId, start: text });
          }}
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
          onCommit={(text) => onEdit({ kind: 'setDuration', taskId: task.taskId, durationDays: Number(text) })}
        />
      </Cell>
      <Cell label="Finish" className="col-finish">
        <CommitField
          label={`${task.name} projected finish`}
          type="date"
          className="date-input"
          value={task.finish ?? ''}
          commitWhen={pickedDate}
          onCommit={(text) => {
            if (isIsoDate(text)) onEdit({ kind: 'setFinish', taskId: task.taskId, finish: text });
          }}
        />
      </Cell>
      <Cell label="After" className="col-after">
        <span className="after-fields">
          <select
            aria-label={`${task.name} follows`}
            value={task.predecessorId ?? ''}
            onChange={(event) => link(event.target.value || null, task.lagDays)}
          >
            <option value="">Job start</option>
            {options.map((option) => <option key={option.taskId} value={option.taskId}>{predecessorOptionLabel(option)}</option>)}
          </select>
          <CommitField
            label={`${task.name} lag in workdays`}
            type="number"
            inputMode="numeric"
            className="lag-input"
            value={String(task.lagDays)}
            onCommit={(text) => link(task.predecessorId, Number(text))}
          />
        </span>
      </Cell>
      <Cell label="Done" className="col-done">
        <input
          type="checkbox"
          className="done-check"
          aria-label={`${task.name} done`}
          checked={task.complete}
          onChange={(event) => onEdit({ kind: 'setComplete', taskId: task.taskId, complete: event.target.checked })}
        />
      </Cell>
    </tr>
  );
}

export function ScheduleScreen({
  schedule,
  onEdit,
  today,
  saveText,
}: {
  schedule: ScheduleDocument;
  /** Apply one edit. It may throw `ScheduleError`; the screen shows the message and nothing changes. */
  onEdit: (edit: ScheduleEdit) => void;
  today: IsoDate;
  saveText?: string;
}) {
  const [view, setView] = useState<View>('sheet');
  const [error, setError] = useState('');
  const summary = scheduleSummary(schedule);
  const toConfirm = needsConfirmation(schedule).length;

  const edit = (change: ScheduleEdit) => {
    try {
      onEdit(change);
      setError('');
    } catch (failure) {
      if (failure instanceof ScheduleError) setError(failure.message);
      else throw failure;
    }
  };

  return (
    <main className="schedule-app">
      <header className="schedule-header">
        <div>
          <p className="eyebrow">{schedule.templateName}</p>
          <h1>Schedule</h1>
        </div>
        <label className="anchor-field">
          <span>Job start</span>
          <CommitField
            label="Job start date"
            type="date"
            className="date-input"
            value={schedule.anchorDate ?? ''}
            commitWhen={pickedDate}
            onCommit={(text) => edit({ kind: 'setAnchor', anchorDate: isIsoDate(text) ? text : null })}
          />
        </label>
      </header>
      <div className="schedule-bar">
        <p className="schedule-stats">
          <strong>{toConfirm}</strong> to confirm · {summary.confirmed} confirmed · Finish {shortDateLabel(summary.projectedFinish)}
        </p>
        <div className="view-switch" role="group" aria-label="View">
          <button type="button" aria-pressed={view === 'sheet'} onClick={() => setView('sheet')}>Sheet</button>
          <button type="button" aria-pressed={view === 'calendar'} onClick={() => setView('calendar')}>Calendar</button>
        </div>
      </div>
      {saveText && <p className="schedule-save" role="status">{saveText}</p>}
      {error && <p className="schedule-error" role="alert">{error}</p>}
      {view === 'sheet' ? (
        <div className="schedule-table-wrap">
          <table className="schedule-table">
            <caption>Schedule tasks by phase</caption>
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
                const tasks = schedule.tasks.filter((task) => task.phaseId === phase.phaseId);
                if (tasks.length === 0) return null;
                return (
                  <Fragment key={phase.phaseId}>
                    <tr className="phase-row"><th colSpan={8} scope="rowgroup">{phase.name}</th></tr>
                    {tasks.map((task) => <TaskRow key={task.taskId} schedule={schedule} task={task} onEdit={edit} />)}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          {schedule.tasks.length === 0 && <p className="cal-empty">This schedule has no tasks.</p>}
        </div>
      ) : (
        <ScheduleCalendar schedule={schedule} today={today} />
      )}
    </main>
  );
}
