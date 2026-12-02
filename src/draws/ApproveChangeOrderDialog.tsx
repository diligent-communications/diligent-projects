import { useEffect, useId, useRef, useState } from 'react';
import { FormDialog } from '../shell/FormDialog.tsx';
import { formatMoney, messageForCode } from './model.ts';
import {
  approvalActions, approvalCommand, approvalConfirmation, approvalDialogState, approvalTransition, closeAgainLine, openedDraftHeld,
  type ApprovalDialogState, type ApprovalEvent, type ApprovalFields, type LiveChangeOrder, type PinnedChangeOrder,
} from './approve-change-order.ts';
import './approve-change-order.css';

export function ApproveChangeOrderDialog({
  pin, requestId, initialFields, today, live, queueBlocked, onApply, onFields, onClose,
}: {
  pin: PinnedChangeOrder;
  requestId: string;
  initialFields: ApprovalFields;
  today: string;
  live: LiveChangeOrder;
  queueBlocked: boolean;
  onApply: (command: ReturnType<typeof approvalCommand>, requestId: string) => Promise<string | null>;
  onFields: (fields: ApprovalFields) => void;
  onClose: () => void;
}) {
  const [state, setState] = useState(() => approvalDialogState(initialFields, requestId));
  const stateRef = useRef(state);
  const nameRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const nameErrorId = useId();
  const dayErrorId = useId();
  stateRef.current = state;
  const liveRef = useRef(live);
  liveRef.current = live;
  const queueBlockedRef = useRef(queueBlocked);
  queueBlockedRef.current = queueBlocked;

  async function deliver(current: ApprovalDialogState) {
    if (sending.current || !current.payload) return;
    sending.current = true;
    let message: string | null;
    try {
      message = await onApply(approvalCommand(pin.changeOrderId, current.payload), current.requestId);
    } catch {
      message = messageForCode('server_unreachable');
    }
    sending.current = false;
    apply({ type: 'answered', message });
  }

  function apply(event: ApprovalEvent) {
    const previous = stateRef.current;
    const next = approvalTransition(previous, event);
    stateRef.current = next.state;
    setState(next.state);
    if (next.state.fields !== previous.fields) onFields(next.state.fields);
    if (next.send) void deliver(next.state);
    else if (next.close) onClose();
    else if (next.state.step === 'entry' && (event.type === 'continue' || event.type === 'back' || event.type === 'answered')) {
      const errors = next.state.fieldErrors;
      const field = errors.approvedBy ? nameRef : errors.approvedOn ? dateRef : nameRef;
      queueMicrotask(() => field.current?.focus());
    }
  }

  const applyRef = useRef(apply);
  applyRef.current = apply;

  function submitEvent(): ApprovalEvent | null {
    const current = stateRef.current;
    const matches = openedDraftHeld(pin, liveRef.current);
    const queueEmpty = !queueBlockedRef.current;
    const approved = liveRef.current.status === 'approved'
      ? { approvedBy: liveRef.current.approvedBy, approvedOn: liveRef.current.approvedOn }
      : null;
    if (current.step === 'entry') return { type: 'continue', today };
    if (current.step === 'confirm') return { type: 'approve', today, matches, queueEmpty };
    if (current.step === 'unanswered') return { type: 'retry', matches, queueEmpty, approved };
    if (current.step === 'stopped') return { type: 'dismiss' };
    return null;
  }

  const liveKey = JSON.stringify([
    live.changeOrderId, live.status, live.description, live.amountCents, live.lineLabel, live.approvedBy, live.approvedOn,
  ]);
  const step = state.step;
  useEffect(() => {
    if (stateRef.current.step !== 'unanswered') return;
    const current = liveRef.current;
    applyRef.current({
      type: 'settled',
      matches: openedDraftHeld(pin, current),
      approved: current.status === 'approved' ? { approvedBy: current.approvedBy, approvedOn: current.approvedOn } : null,
    });
  }, [liveKey, pin, step]);

  const onFieldsRef = useRef(onFields);
  onFieldsRef.current = onFields;
  useEffect(() => () => onFieldsRef.current(stateRef.current.fields), []);

  function submit() {
    if (stateRef.current.pending) return;
    const event = submitEvent();
    if (event && event.type !== 'dismiss') apply(event);
  }

  function onAction(label: string) {
    if (label === 'Cancel' || label === 'Close') apply({ type: 'dismiss' });
    else if (label === 'Back') apply({ type: 'back' });
    else {
      const event = submitEvent();
      if (event && event.type !== 'dismiss') apply(event);
    }
  }

  const actions = approvalActions(state).map((label) => {
    const main = label === 'Continue' || label === 'Approve change order' || label === 'Retry';
    const plain = label === 'Cancel' || label === 'Back';
    return (
      <button key={label} type="button" className={main ? 'button button-main' : plain ? 'button button-plain' : 'button'} onClick={() => onAction(label)}>
        {label}
      </button>
    );
  });

  return (
    <FormDialog title="Approve change order" onClose={() => apply({ type: 'dismiss' })} onSubmit={submit} actions={actions}>
      <div className="approve-change-order">
        <dl className="helper-rows">
          <div><dt>Description</dt><dd>{pin.description}</dd></div>
          <div><dt>Amount</dt><dd>{formatMoney(pin.amountCents)}</dd></div>
          <div><dt>For</dt><dd>{pin.lineLabel}</dd></div>
          {state.step === 'unanswered' && state.payload ? (
            <>
              <div><dt>Customer who approved</dt><dd>{state.payload.approvedBy}</dd></div>
              <div><dt>Day of approval</dt><dd>{state.payload.approvedOn}</dd></div>
            </>
          ) : null}
        </dl>
        {state.step === 'entry' ? (
          <>
            <label className="helper-field">
              Customer who approved
              <input
                ref={nameRef}
                value={state.fields.approvedBy}
                autoComplete="off"
                autoFocus
                aria-invalid={Boolean(state.fieldErrors.approvedBy)}
                aria-describedby={state.fieldErrors.approvedBy ? nameErrorId : undefined}
                onChange={(event) => apply({ type: 'edit', field: 'approvedBy', value: event.target.value })}
              />
            </label>
            {state.fieldErrors.approvedBy ? <p id={nameErrorId} className="field-error" role="alert">{state.fieldErrors.approvedBy}</p> : null}
            <label className="helper-field">
              Day of approval
              <input
                ref={dateRef}
                type="date"
                max={today}
                value={state.fields.approvedOn}
                aria-invalid={Boolean(state.fieldErrors.approvedOn)}
                aria-describedby={state.fieldErrors.approvedOn ? dayErrorId : undefined}
                onChange={(event) => apply({ type: 'edit', field: 'approvedOn', value: event.target.value })}
              />
            </label>
            {state.fieldErrors.approvedOn ? <p id={dayErrorId} className="field-error" role="alert">{state.fieldErrors.approvedOn}</p> : null}
          </>
        ) : null}
        {state.step === 'confirm' ? <p>{approvalConfirmation(pin.description, pin.amountCents)}</p> : null}
        {state.step === 'confirm' && state.message ? <p className="field-error" role="alert">{state.message}</p> : null}
        {state.step === 'unanswered' && state.message ? <p className="field-error" role="alert">{state.message}</p> : null}
        {state.step === 'stopped' ? (
          <>
            <p className="field-error" role="alert">{state.message}</p>
            <p>{closeAgainLine}</p>
          </>
        ) : null}
      </div>
    </FormDialog>
  );
}
