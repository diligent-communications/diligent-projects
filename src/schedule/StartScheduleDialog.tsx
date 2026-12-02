import { useEffect, useId, useRef, useState } from 'react';
import { FormDialog } from '../shell/FormDialog';
import { scheduleTemplates } from './templates';
import { startScheduleAnchor } from './sheet-input';
import { startScheduleActions, startScheduleState, startScheduleSubmission, type StartScheduleOutcome, type StartScheduleState } from './start-schedule-form';
import type { IsoDate } from './model';
import type { ScheduleStartRequest } from './sync';
import './start-schedule-dialog.css';

export type StartScheduleFields = { templateId: string; anchor: string };

export function StartScheduleDialog({ jobId, fields, onFields, start, onClose }: {
  jobId: string;
  fields: StartScheduleFields;
  onFields: (fields: StartScheduleFields) => void;
  start: (request: ScheduleStartRequest) => Promise<StartScheduleOutcome>;
  onClose: (stopped: boolean) => void;
}) {
  const [state, setState] = useState<StartScheduleState>({ kind: 'editing' });
  const current = useRef(state);
  const id = useRef<string>(undefined);
  const target = useRef(jobId);
  const body = useRef<HTMLDivElement>(null);
  const template = useRef<HTMLSelectElement>(null);
  const date = useRef<HTMLInputElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const messageId = useId();
  const update = (next: StartScheduleState) => {
    current.current = next;
    setState(next);
  };
  const close = () => {
    if (current.current.kind !== 'sending') onClose(current.current.kind === 'stopped');
  };
  useEffect(() => {
    template.current?.focus();
    const dialog = body.current?.closest('dialog');
    const keepFocus = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !dialog) return;
      const controls = [...dialog.querySelectorAll<HTMLElement>('select:enabled, input:enabled, button:enabled')];
      const first = controls[0];
      const last = controls.at(-1);
      if (!first || !dialog.contains(document.activeElement) || document.activeElement === dialog
        || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    dialog?.addEventListener('keydown', keepFocus);
    return () => dialog?.removeEventListener('keydown', keepFocus);
  }, []);
  useEffect(() => {
    if (state.kind === 'stopped' || state.kind === 'retry') action.current?.focus();
    if (state.kind === 'editing' && state.field) (state.field === 'templateId' ? template : date).current?.focus();
  }, [state]);

  const submit = async () => {
    const mode = current.current;
    if (mode.kind !== 'editing' && mode.kind !== 'retry') return;
    let anchor: IsoDate | null = null;
    if (mode.kind === 'editing') {
      const parsed = startScheduleAnchor(fields.anchor, date.current?.validity.badInput === true);
      if (!parsed.ok) return update({ kind: 'editing', field: 'anchorDate', message: parsed.message });
      anchor = parsed.value;
    }
    const request = startScheduleSubmission(mode, target.current, fields.templateId, anchor, () => id.current ??= `sched-${crypto.randomUUID()}`);
    if (!request) return;
    update({ kind: 'sending' });
    const next = startScheduleState(request, await start(request));
    if (next.kind === 'created') onClose(false);
    else update(next);
  };
  const edit = (next: StartScheduleFields) => {
    onFields(next);
    if (current.current.kind === 'editing') update({ kind: 'editing' });
  };
  const field = state.kind === 'editing' ? state.field : undefined;
  const message = 'message' in state && state.message ? <span id={messageId} className="field-error" role="alert">{state.message}</span> : null;
  const actions = startScheduleActions[state.kind];

  return (
    <FormDialog title="Start schedule" onClose={close} onSubmit={() => void submit()} actions={actions.map((label) =>
      label === 'Cancel' || label === 'Close'
        ? <button key={label} ref={label === 'Close' ? action : undefined} type="button" className="button" onClick={close} disabled={state.kind === 'sending'}>{label}</button>
        : <button key={label} ref={action} type="submit" className="button button-main" disabled={state.kind === 'sending'}>{label}</button>
    )}>
      <div className="schedule-start-fields" ref={body}>
        {state.kind !== 'stopped' && <>
          <label>
            <span>Template</span>
            <select ref={template} value={fields.templateId} disabled={state.kind !== 'editing'}
              aria-invalid={field === 'templateId' || undefined} aria-describedby={field === 'templateId' ? messageId : undefined}
              onChange={(event) => edit({ ...fields, templateId: event.target.value })}>
              {scheduleTemplates.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
            </select>
            {field === 'templateId' && message}
          </label>
          <label>
            <span>Job start date (optional)</span>
            <input ref={date} type="date" value={fields.anchor} disabled={state.kind !== 'editing'}
              aria-invalid={field === 'anchorDate' || undefined} aria-describedby={field === 'anchorDate' ? messageId : undefined}
              onChange={(event) => edit({ ...fields, anchor: event.target.value })} />
            {field === 'anchorDate' && message}
          </label>
        </>}
        {!field && message}
        {state.kind === 'stopped' && <span>Close and open Start schedule again.</span>}
      </div>
    </FormDialog>
  );
}
