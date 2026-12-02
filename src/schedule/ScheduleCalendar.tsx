import { displayDate } from '../ui/display-date.ts';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { calendarWeekday, dayPreview, initialCalendarMonth, monthOf, sameDayInMonth, weekdayCalendarMonth, weekdayEntries, type CalendarEntry } from './calendar';
import { addDays, type IsoDate, type ScheduleDocument } from './model';

const weekdayHeads = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

export function Marker({ entry }: { entry: Pick<CalendarEntry, 'marker' | 'complete'> }) {
  if (entry.marker === 'confirmed') {
    return <span className={`cal-marker is-confirmed${entry.complete ? ' is-complete' : ''}`} aria-label="Confirmed" role="img" />;
  }
  return <span className={`cal-marker is-tentative${entry.complete ? ' is-complete' : ''}`} aria-label="Tentative" role="img">?</span>;
}

/** Read-only month view. Changing months or selecting a day never edits the schedule. */
export function ScheduleCalendar({ schedule, today }: { schedule: ScheduleDocument; today: IsoDate }) {
  const [month, setMonth] = useState(() => initialCalendarMonth(schedule, today));
  const targetToday = calendarWeekday(today);
  const [selected, setSelected] = useState<IsoDate>(() => calendarWeekday(monthOf(today) === month ? today : `${month}-01`));
  const view = useMemo(() => weekdayCalendarMonth(schedule, month, today), [schedule, month, today]);
  const details = useMemo(() => weekdayEntries(schedule, selected), [schedule, selected]);
  const gridRef = useRef<HTMLTableElement>(null);
  const restoreFocus = useRef(false);

  // Keep keyboard focus on the selected day after arrow keys re-render the month.
  useEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    gridRef.current?.querySelector<HTMLButtonElement>(`button[data-date="${selected}"]`)?.focus();
  }, [selected, month]);

  const goMonth = (next: string) => {
    setMonth(next);
    setSelected(calendarWeekday(sameDayInMonth(selected, next)));
  };

  const select = (date: IsoDate, keepFocus: boolean) => {
    restoreFocus.current = keepFocus;
    setSelected(date);
    if (monthOf(date) !== month) setMonth(monthOf(date));
  };

  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    const step = steps[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const candidate = addDays(selected, step);
    const weekday = calendarWeekday(candidate);
    const next = weekday === selected ? addDays(selected, Math.sign(step) * 3) : weekday;
    select(next, true);
  };

  return (
    <section className="schedule-calendar" aria-label="Schedule calendar">
      <div className="cal-toolbar">
        <button type="button" className="button cal-nav" onClick={() => goMonth(view.previousMonth)} aria-label="Previous month">‹</button>
        <p className="cal-title" aria-live="polite">{view.label}</p>
        <button type="button" className="button cal-nav" onClick={() => goMonth(view.nextMonth)} aria-label="Next month">›</button>
        <button type="button" className="button cal-today" onClick={() => { setMonth(monthOf(today)); setSelected(targetToday); }}>Today</button>
      </div>
      <p className="cal-legend">
        <span><Marker entry={{ marker: 'confirmed', complete: false }} /> Confirmed</span>
        <span><Marker entry={{ marker: 'tentative', complete: false }} /> Tentative</span>
      </p>
      <table className="cal-grid" ref={gridRef}>
        <thead>
          <tr>{weekdayHeads.map((head) => <th key={head} scope="col">{head}</th>)}</tr>
        </thead>
        <tbody>
          {view.weeks.map((week) => (
            <tr key={week[0]!.date}>
              {week.map((day) => {
                const isSelected = day.date === selected;
                const { shown, hidden, tentative } = dayPreview(day.entries);
                const count = day.entries.length === 0 ? 'no work' : `${day.entries.length} task${day.entries.length === 1 ? '' : 's'}${tentative > 0 ? `, ${tentative} tentative` : ''}`;
                const label = `${displayDate(day.date, 'header')}${day.isToday ? ', today' : ''}: ${count}`;
                return (
                  <td key={day.date} className={day.inMonth ? undefined : 'is-outside'}>
                    <button
                      type="button"
                      data-date={day.date}
                      className={`cal-day${isSelected ? ' is-selected' : ''}${day.isToday ? ' is-today' : ''}`}
                      aria-pressed={isSelected}
                      aria-label={label}
                      tabIndex={isSelected ? 0 : -1}
                      onClick={() => setSelected(day.date)}
                      onKeyDown={onKey}
                    >
                      <span className="cal-num">{day.dayOfMonth}</span>
                      <span className="cal-entries" aria-hidden="true">
                        {shown.map((entry) => (
                          <span key={`${entry.taskId}:${entry.actualDate}`} className={`cal-entry${entry.complete ? ' is-complete' : ''}`}>
                            <Marker entry={entry} />
                            {entry.actualDate !== day.date && <span className="cal-entry-date">{displayDate(entry.actualDate, 'header')}</span>}
                            <span className="cal-entry-name">{entry.name}</span>
                          </span>
                        ))}
                        {hidden > 0 && <span className="cal-more">+{hidden}<span className="cal-more-word"> more</span></span>}
                      </span>
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <section className="cal-details" aria-label="Selected day">
        <p className="cal-details-head">{displayDate(selected, 'header')}{selected === today ? ' · Today' : ''}</p>
        {details.length === 0 ? (
          <p className="cal-empty">No scheduled work.</p>
        ) : (
          <ul>
            {details.map((entry) => (
              <li key={`${entry.taskId}:${entry.actualDate}`} className={entry.complete ? 'is-complete' : ''}>
                <Marker entry={entry} />
                <span className="cal-detail-text">
                  <strong>{entry.actualDate !== selected && `${displayDate(entry.actualDate, 'header')} · `}{entry.name}</strong>
                  <span>{entry.assignedContact || 'No contractor'} · {entry.marker === 'confirmed' ? 'Confirmed' : 'Tentative'}{entry.complete ? ' · Done' : ''}{entry.starts ? ' · Starts' : ''}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {view.undated.length > 0 && (
        <details className="cal-undated">
          <summary>{view.undated.length} task{view.undated.length === 1 ? ' has' : 's have'} no date yet</summary>
          <ul>{view.undated.map((entry) => <li key={entry.taskId}>{entry.name}</li>)}</ul>
        </details>
      )}
    </section>
  );
}
