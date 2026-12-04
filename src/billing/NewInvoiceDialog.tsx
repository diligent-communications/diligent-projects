import { useEffect, useId, useRef, useState } from 'react';
import { FormDialog } from '../shell/FormDialog.tsx';
import { invoiceDraftStatus, removeStatusItem, setStatusItem } from '../shell/status.ts';
import { newRequestId, readBilling, type InvoiceView } from './http-transport.ts';
import { limits, type Customer } from './model.ts';
import { keepTabInDialog, NewCustomerFields } from './NewCustomerDialog.tsx';
import { failedReadText, useBillingRead } from './ReadGate.tsx';
import {
  emptyInvoiceFields, invoiceDialogView, invoiceWrite, sendInvoiceRequest, stagedCustomerId, transitionInvoice,
  type InvoiceDialogEvent, type InvoiceDialogState, type InvoiceDraftFields,
} from './new-invoice-state.ts';
import './new-invoice-dialog.css';

const prices = [
  { field: 'quantity', label: 'Qty' },
  { field: 'unitPrice', label: 'Unit price' },
  { field: 'amount', label: 'Amount' },
] as const;

export function NewInvoiceDialog({ initial, jobIds, onClose, onCreated }: {
  initial?: InvoiceDraftFields;
  jobIds: readonly string[];
  onClose: (reopen?: InvoiceDraftFields) => void;
  onCreated: (view: InvoiceView) => void;
}) {
  const [state, setState] = useState<InvoiceDialogState>(() => ({
    draft: initial ?? emptyInvoiceFields, phase: { kind: 'editing' },
  }));
  const current = useRef(state);
  const id = useId();
  const dismissButton = useRef<HTMLButtonElement>(null);
  const primaryButton = useRef<HTMLButtonElement>(null);
  const nextFocus = useRef<string | null>(null);
  const customerList = useBillingRead(() => readBilling<{ customers: Customer[] }>('list_customers'), []);
  const customers = customerList.state.status === 'ready' ? customerList.state.value.customers : [];
  const { draft, phase } = state;
  const view = invoiceDialogView(state);
  const customerStep = phase.kind === 'customer';
  const problemField = view.problem?.field;

  useEffect(() => {
    if (view.stopped) dismissButton.current?.focus();
    else if (view.primary === 'Retry' && !view.pending) primaryButton.current?.focus();
    else if (problemField) document.getElementById(`${id}-${problemField}`)?.focus();
  }, [id, problemField, view.pending, view.primary, view.stopped]);
  useEffect(() => {
    if (!nextFocus.current) return;
    document.getElementById(`${id}-${nextFocus.current}`)?.focus();
    nextFocus.current = null;
  }, [id, state]);
  useEffect(() => {
    const problem = view.message ?? view.problem?.message;
    if (phase.kind === 'unconfirmed') {
      setStatusItem({ key: 'invoice', name: 'Invoice draft', short: 'Save unconfirmed', detail: phase.message, tone: 'attention', state: 'failed' });
    } else if (view.pending || problem) {
      setStatusItem(invoiceDraftStatus({ sending: Number(view.pending), problem: problem ?? null, unsaved: [] }));
    } else removeStatusItem('invoice');
    return () => removeStatusItem('invoice');
  }, [phase.kind, view.pending, view.message, view.problem]);

  function dispatch(event: InvoiceDialogEvent) {
    const previous = current.current;
    const next = transitionInvoice(previous, event);
    current.current = next;
    setState(next);
    if (event.type === 'close' && next !== previous) onClose(previous.phase.kind === 'stopped' ? next.draft : undefined);
    return next;
  }

  async function submit() {
    const previous = current.current;
    const kind = previous.phase.kind;
    if (kind === 'customer') {
      nextFocus.current = 'new-customer';
      if (dispatch({ type: 'submit' }).phase.kind === 'customer') nextFocus.current = null;
      return;
    }
    if (kind !== 'editing' && kind !== 'unconfirmed') return;
    const next = dispatch(kind === 'unconfirmed'
      ? { type: 'retry' } : { type: 'submit', requestId: previous.requestId ?? newRequestId('invoice') });
    const body = invoiceWrite(previous, next);
    if (body === null) return;
    const answer = await sendInvoiceRequest(body);
    if (dispatch({ type: 'answer', answer }).phase.kind === 'done' && answer.ok) onCreated(answer.data);
  }

  function dismiss() {
    if (current.current.phase.kind === 'customer') {
      nextFocus.current = 'new-customer';
      dispatch({ type: 'back' });
    } else dispatch({ type: 'close' });
  }

  function addLine() {
    const lineId = newRequestId('line');
    nextFocus.current = `${lineId}-description`;
    dispatch({ type: 'add-line', lineId });
  }

  function fieldProps(field: string) {
    const fieldId = `${id}-${field}`;
    return {
      id: fieldId, 'aria-invalid': problemField === field || undefined,
      'aria-describedby': problemField === field ? `${fieldId}-error` : undefined,
    } as const;
  }
  function fieldError(field: string) {
    const problem = view.problem;
    return problem?.field === field
      ? <span id={`${id}-${field}-error`} className="field-error" role="alert">{problem.message}</span> : null;
  }

  return <div onKeyDown={keepTabInDialog}>
    <FormDialog title={view.title} className="new-invoice-dialog" pending={view.pending}
      onClose={() => dispatch({ type: 'close' })} onSubmit={() => void submit()}
      actions={<>
        {view.message && <p className="field-error" role="alert">{view.message}</p>}
        {view.stopped && <p>Close and open New invoice again.</p>}
        <div className="new-customer-actions">
          {view.dismiss && <button ref={dismissButton} type="button" className="button" onClick={dismiss} disabled={view.pending}>{view.dismiss}</button>}
          {view.primary && <button ref={primaryButton} type="submit" className="button button-main" disabled={view.pending}>{view.primary}</button>}
        </div>
      </>}>
      {customerStep
        ? <NewCustomerFields id={id} draft={phase.fields} editable problem={phase.problem}
            onField={(field, value) => dispatch({ type: 'customer-field', field, value })} />
        : <fieldset className="new-invoice-fields" disabled={!view.editable}>
            <div className="new-invoice-customer">
              <label htmlFor={`${id}-customerId`}>Customer</label>
              <select {...fieldProps('customerId')} className="input" value={draft.customerId} autoFocus
                onChange={(event) => dispatch({ type: 'field', field: 'customerId', value: event.target.value })}>
                <option value="">No customer</option>
                {draft.customer.name && <option value={stagedCustomerId}>{draft.customer.name.trim()}</option>}
                {draft.customerId && draft.customerId !== stagedCustomerId && !customers.some((customer) => customer.customerId === draft.customerId)
                  && <option value={draft.customerId}>{draft.customerId}</option>}
                {customers.map((customer) => <option key={customer.customerId} value={customer.customerId}>{customer.name}</option>)}
              </select>
              <button id={`${id}-new-customer`} className="link-button" type="button"
                onClick={() => dispatch({ type: 'open-customer' })}>{draft.customer.name ? 'Edit new customer' : 'New customer'}</button>
              {customerList.state.status === 'failed' && <div className="new-invoice-customer-error">
                <span className="field-error" role="alert">{failedReadText(customerList.state, 'the customers')}</span>
                <button className="link-button" type="button" onClick={customerList.reload}>Reload customers</button>
              </div>}
            </div>
            <div className="new-invoice-pair">
              <label className="helper-field">
                Job
                <select {...fieldProps('jobId')} className="input" value={draft.jobId}
                  onChange={(event) => dispatch({ type: 'field', field: 'jobId', value: event.target.value })}>
                  <option value="">None</option>
                  {[...new Set([...jobIds, ...(draft.jobId ? [draft.jobId] : [])])].map((jobId) => <option key={jobId} value={jobId}>{jobId}</option>)}
                </select>
              </label>
              <div className="helper-field">
                <label htmlFor={`${id}-tax`}>Tax rate %</label>
                <input {...fieldProps('tax')} className="input" inputMode="decimal" value={draft.tax}
                  onChange={(event) => dispatch({ type: 'field', field: 'tax', value: event.target.value })} />
                {fieldError('tax')}
              </div>
            </div>
            <div className="helper-field">
              <label htmlFor={`${id}-memo`}>Memo</label>
              <textarea {...fieldProps('memo')} className="input" rows={2} maxLength={limits.memo} value={draft.memo}
                onChange={(event) => dispatch({ type: 'field', field: 'memo', value: event.target.value })} />
              {fieldError('memo')}
            </div>
            {draft.lines.map((line, index) => (
              <div className="new-invoice-line" key={line.lineId} role="group" aria-label={`Line ${index + 1}`}>
                <div className="helper-field">
                  <label htmlFor={`${id}-${line.lineId}-description`}>Description</label>
                  <input {...fieldProps(`${line.lineId}-description`)} className="input" value={line.description} maxLength={limits.lineDescription}
                    onChange={(event) => dispatch({ type: 'line', lineId: line.lineId, field: 'description', value: event.target.value })} />
                  {fieldError(`${line.lineId}-description`)}
                </div>
                <div className="new-invoice-prices">
                  {prices.map(({ field, label }) => <div key={field} className="helper-field">
                    <label htmlFor={`${id}-${line.lineId}-${field}`}>{label}</label>
                    <input {...fieldProps(`${line.lineId}-${field}`)} className="input" inputMode="decimal" value={line[field]}
                      onChange={(event) => dispatch({ type: 'line', lineId: line.lineId, field, value: event.target.value })} />
                    {fieldError(`${line.lineId}-${field}`)}
                  </div>)}
                </div>
                <button type="button" className="link-button new-invoice-remove" aria-label={`Remove line ${index + 1}`}
                  onClick={() => {
                    nextFocus.current = 'add-line';
                    dispatch({ type: 'remove-line', lineId: line.lineId });
                  }}>Remove line</button>
              </div>
            ))}
            <button id={`${id}-add-line`} type="button" className="button new-invoice-add"
              onClick={addLine} disabled={draft.lines.length >= limits.lines}>Add line</button>
          </fieldset>}
    </FormDialog>
  </div>;
}
