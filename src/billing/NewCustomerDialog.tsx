import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { FormDialog } from '../shell/FormDialog.tsx';
import { newRequestId } from './http-transport.ts';
import { limits } from './model.ts';
import {
  customerView, customerWrite, emptyCustomerFields, sendCustomerRequest, transitionCustomer,
  type CustomerEvent, type CustomerFields, type CustomerResult, type CustomerState, type CustomerTarget,
} from './new-customer-state.ts';
import './new-customer-dialog.css';

const fields = [
  { field: 'name', label: 'Name', maxLength: limits.customerName, inputMode: 'text' },
  { field: 'phone', label: 'Phone', maxLength: limits.phone, inputMode: 'tel' },
  { field: 'email', label: 'Email', maxLength: limits.email, inputMode: 'email' },
  { field: 'billingAddress', label: 'Billing address', maxLength: limits.billingAddress, inputMode: 'text' },
] as const;

export function keepTabInDialog(event: KeyboardEvent) {
  if (event.key !== 'Tab' || !(event.target instanceof Element)) return;
  const controls = [...(event.target.closest('dialog')?.querySelectorAll<HTMLElement>(
    ':is(input, select, textarea, button):not(:disabled)',
  ) ?? [])];
  if (window.matchMedia('(max-width: 600px)').matches) {
    const primary = controls.findIndex((control) => control.matches('.dialog-actions button[type="submit"]'));
    if (primary > 0 && controls[primary - 1]?.closest('.dialog-actions')) {
      const [button] = controls.splice(primary, 1);
      controls.splice(primary - 1, 0, button!);
    }
  }
  if (!controls?.length) {
    event.preventDefault();
    return;
  }
  const first = controls[0]!;
  const last = controls[controls.length - 1]!;
  if (event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

export function NewCustomerFields({ id, draft, problem, editable, stopped, onField }: {
  id: string;
  draft: CustomerFields;
  problem?: { field?: keyof CustomerFields; message: string };
  editable: boolean;
  stopped?: boolean;
  onField: (field: keyof CustomerFields, value: string) => void;
}) {
  return <div className="new-customer-fields">
    {fields.map(({ field, label, maxLength, inputMode }) => {
      const fieldId = `${id}-${field}`;
      const error = problem?.field === field ? problem.message : undefined;
      const props = {
        id: fieldId, value: draft[field], maxLength, inputMode,
        className: 'input',
        disabled: stopped, readOnly: !editable,
        'aria-invalid': error ? true : undefined,
        'aria-describedby': error ? `${fieldId}-error` : undefined,
        onChange: (event: { target: { value: string } }) => onField(field, event.target.value),
      };
      return <label className="helper-field" key={field}>
        {label}
        {field === 'billingAddress' ? <textarea {...props} rows={3} />
          : <input {...props} autoFocus={field === 'name'} aria-required={field === 'name' || undefined} />}
        {error && <span className="field-error" role="alert" id={`${fieldId}-error`}>{error}</span>}
      </label>;
    })}
  </div>;
}

export function NewCustomerDialog({ target, initial, launcher, onClose, onCreated }: {
  target: CustomerTarget;
  initial?: CustomerFields;
  launcher: RefObject<HTMLButtonElement | null>;
  onClose: (reopen?: CustomerFields) => void;
  onCreated: (result: CustomerResult) => void;
}) {
  const [state, setState] = useState<CustomerState>(() => ({
    target, draft: initial ?? emptyCustomerFields, phase: { kind: 'editing' },
  }));
  const current = useRef(state);
  const id = useId();
  const dismissButton = useRef<HTMLButtonElement>(null);
  const primaryButton = useRef<HTMLButtonElement>(null);
  const { pending, problem, stopped, editable, dismiss, primary, message } = customerView(state);

  useEffect(() => {
    if (stopped) dismissButton.current?.focus();
    else if (primary === 'Retry' && !pending) primaryButton.current?.focus();
    else if (problem?.field) document.getElementById(`${id}-${problem.field}`)?.focus();
  }, [id, pending, primary, problem, stopped]);

  function dispatch(event: CustomerEvent) {
    const next = transitionCustomer(current.current, event);
    current.current = next;
    setState(next);
    return next;
  }

  function close() {
    const previous = current.current;
    const next = dispatch({ type: 'close' });
    if (next === previous) return;
    onClose(previous.phase.kind === 'stopped' && previous.target ? next.draft : undefined);
    const button = launcher.current;
    queueMicrotask(() => button?.focus());
  }

  async function write() {
    const previous = current.current;
    const kind = previous.phase.kind;
    if (kind !== 'editing' && kind !== 'unconfirmed') return;
    const next = dispatch(kind === 'unconfirmed'
      ? { type: 'retry' } : { type: 'submit', requestId: previous.requestId ?? newRequestId('customer') });
    const request = customerWrite(previous, next);
    if (!request) return;
    const answer = await sendCustomerRequest(request);
    if (dispatch({ type: 'answer', answer }).phase.kind !== 'done' || !answer.ok) return;
    onCreated(answer.data);
    close();
  }

  return <div onKeyDown={keepTabInDialog}>
    <FormDialog title="New customer" className="new-customer-dialog" pending={pending}
      onClose={close} onSubmit={() => void write()}
      actions={<>
        {message && <p className="field-error" role="alert">{message}</p>}
        {stopped && <p>Close and open New customer again.</p>}
        <div className="new-customer-actions">
          {dismiss && <button ref={dismissButton} type="button" className="button" disabled={pending} onClick={close}>{dismiss}</button>}
          {primary && <button ref={primaryButton} type="submit" className="button button-main" disabled={pending}>{primary}</button>}
        </div>
      </>}>
      <NewCustomerFields id={id} draft={state.draft} problem={problem} editable={editable} stopped={stopped}
        onField={(field, value) => dispatch({ type: 'field', field, value })} />
    </FormDialog>
  </div>;
}
