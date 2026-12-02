import { useId, useRef, useState } from 'react';
import { FormDialog } from '../shell/FormDialog.tsx';
import { newRequestId, type JobWriter } from './client.ts';
import { readChosenFile, type ChosenFile } from './draws-documents.ts';
import { formatMoney, messageForCode, type DrawBook } from './model.ts';
import { billFileAccept, preflightBill } from './vendor-bills.ts';
import {
  billFields, holdVendorBill, vendorBillActions, vendorBillCommand, vendorBillState, vendorBillTransition,
  type HeldVendorBill, type VendorBillEvent,
} from './vendor-bill-dialog.ts';
import './vendor-bill-dialog.css';

export function VendorBillDialog({ book, busy, held, run, onSaved, onClose }: {
  book: DrawBook;
  busy: boolean;
  held: HeldVendorBill | null;
  run: JobWriter['run'];
  onSaved: (file: ChosenFile | null) => void;
  onClose: (result: 'cancel' | 'closed' | 'saved', draft: HeldVendorBill | null) => void;
}) {
  const [state, setState] = useState(() => vendorBillState(held));
  const current = useRef(state);
  const fileInput = useRef<HTMLInputElement>(null);
  const errorId = useId();

  function dispatch(event: VendorBillEvent) {
    const next = vendorBillTransition(current.current, event);
    current.current = next.state;
    setState(next.state);
    if (next.send !== undefined) void deliver(next.send);
    if (next.close) onClose(next.close, next.close === 'closed' ? holdVendorBill(next.state) : null);
  }

  async function deliver(amountCents: number) {
    const sent = current.current;
    const billId = sent.billId ?? newRequestId('bill');
    const request = sent.request ?? { requestId: newRequestId('register-bill') };
    dispatch({ type: 'sending', billId, request });
    try {
      const outcome = await run(vendorBillCommand(sent, billId, amountCents), {
        requestId: request.requestId,
        retryBaseRevision: request.baseRevision,
        documentBytes: sent.file?.bytes,
      });
      if (outcome.ok) onSaved(sent.file);
      dispatch({ type: 'answered', code: outcome.code, baseRevision: outcome.baseRevision,
        message: outcome.ok ? null : outcome.error ?? messageForCode(outcome.code ?? 'command_invalid') });
    } catch {
      dispatch({ type: 'answered', message: messageForCode('server_unreachable') });
    }
  }

  async function chooseFile(file: File | undefined) {
    dispatch({ type: 'reading-file' });
    let result: Awaited<ReturnType<typeof readChosenFile>>;
    try {
      result = await readChosenFile(file);
    } catch {
      result = messageForCode('document_invalid');
    }
    dispatch({ type: 'file-read', result });
  }

  const pending = state.step === 'sending';
  const { sha256, duplicate } = preflightBill(book, state.fields.vendorLabel, state.fields.billNumber, state.file?.document.sha256 ?? null);
  const createDisabled = busy || state.readingFile || (!state.file && state.fieldError?.field === 'file');
  const submit = () => {
    if (!createDisabled) dispatch({ type: 'create', book });
  };

  return (
    <FormDialog title="Add a bill by hand" className="vendor-bill-dialog" pending={pending}
      onClose={() => dispatch({ type: 'cancel' })} onSubmit={submit}
      actions={vendorBillActions(state).map((action) => action === 'Create' ? (
        <button key={action} type="submit" className="button button-main" disabled={createDisabled}>{action}</button>
      ) : (
        <button key={action} type="button" className={action === 'Cancel' ? 'button button-plain' : 'button'}
          autoFocus={action === 'Close'} onClick={() => dispatch({ type: action === 'Cancel' ? 'cancel' : 'close' })}>{action}</button>
      ))}>
      {state.step !== 'stopped' ? (
        <fieldset className="vendor-bill-fields" disabled={pending}>
          {billFields.map(([field, label]) => {
            const error = state.fieldError?.field === field ? state.fieldError.message : null;
            return (
              <label className="draws-field" key={field}>
                <span>{label}</span>
                <input value={state.fields[field]} autoFocus={field === 'vendorLabel'} aria-required={field !== 'description' && field !== 'costCode'}
                  aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}
                  inputMode={field === 'amount' ? 'decimal' : undefined}
                  onChange={(event) => dispatch({ type: 'edit', field, value: event.target.value })} />
                {error ? <span className="draws-error" id={errorId} role="alert">{error}</span> : null}
              </label>
            );
          })}
          <label className="draws-field">
            <span>Bill file (optional)</span>
            <input ref={fileInput} type="file" accept={billFileAccept} disabled={state.readingFile}
              aria-invalid={state.fieldError?.field === 'file'} aria-describedby={state.fieldError?.field === 'file' ? errorId : undefined}
              onChange={(event) => void chooseFile(event.target.files?.[0])} />
            {state.fieldError?.field === 'file' ? <span className="draws-error" id={errorId} role="alert">{state.fieldError.message}</span> : null}
          </label>
          {state.file && sha256 ? <div className="vendor-bill-file">
            <small>{state.file.document.fileName} · {Math.max(1, Math.round(state.file.document.byteLength / 1024))} KB · fingerprint {sha256.slice(0, 12)}</small>
            <button type="button" className="button button-plain" disabled={state.readingFile} onClick={() => {
              if (fileInput.current) fileInput.current.value = '';
              dispatch({ type: 'file-read', result: null });
            }}>Remove file</button>
          </div> : null}
          {duplicate ? <p className="draws-error" role="status">
            Already in the invoice lookup as {duplicate.vendorLabel} · {duplicate.billNumber} ({formatMoney(duplicate.amountCents)}). Attach that copy instead.
          </p> : null}
        </fieldset>
      ) : null}
      {state.message ? <p className="draws-error" role="alert">{state.message}</p> : null}
    </FormDialog>
  );
}
