import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { maxDetailLength } from '../jobs/limits';
import { FormDialog } from '../shell/FormDialog';
import {
  classifyHostedResponse,
  classifyHostedResponseWithBody,
  readOptionalJsonBody,
  reportHostedSessionExpired,
  reportHostedSessionForbidden,
} from './hosted-session';
import './new-job-dialog.css';

export const emptyJobDetails = { customerName: '', customerPhone: '', siteLabel: '' };
type JobDetails = typeof emptyJobDetails;
type JobField = keyof JobDetails;
export type JobCreateInput = JobDetails & { jobId: string };

type DialogState =
  | { kind: 'edit'; field?: JobField; message?: string }
  | { kind: 'sending' }
  | { kind: 'retry'; input: JobCreateInput; message: string }
  | { kind: 'stopped'; message: string };

const fields = [
  { field: 'customerName', label: 'Customer name', type: 'text' },
  { field: 'customerPhone', label: 'Phone', type: 'tel' },
  { field: 'siteLabel', label: 'Site address', type: 'text' },
] as const;

export function jobDialogActions(state: DialogState) {
  if (state.kind === 'stopped') return { dismiss: 'Close', submit: null, busy: false };
  if (state.kind === 'retry') return { dismiss: 'Cancel', submit: 'Retry', busy: false };
  if (state.kind === 'sending') return { dismiss: 'Cancel', submit: 'Creating…', busy: true };
  return { dismiss: 'Cancel', submit: 'Create', busy: false };
}

export function jobDialogRequest(state: DialogState, details: JobDetails, jobId: () => string): JobCreateInput | null {
  if (state.kind === 'retry') return state.input;
  if (state.kind === 'edit') return { ...details, jobId: jobId() };
  return null;
}

type CreateResult = DialogState | { kind: 'created'; revision: 1 | null };

export async function sendJobCreate(input: JobCreateInput, fetcher: typeof fetch = fetch): Promise<CreateResult> {
  const noAnswer: DialogState = { kind: 'retry', input, message: 'The local API did not answer.' };
  let response: Response;
  try {
    response = await fetcher('/api/operations/job.create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor: { kind: 'person' }, input }),
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000),
    });
  } catch (error) {
    // A fetch connection failure can use offline create. A timeout can replay.
    return error instanceof TypeError ? { kind: 'created', revision: null } : noAnswer;
  }
  // Vite's local proxy answers with a plain-text 502 when it cannot reach the API.
  if (response.status === 502 && response.headers.get('content-type')?.startsWith('text/plain')) {
    return { kind: 'created', revision: null };
  }
  const preBody = classifyHostedResponse(response);
  if (preBody) {
    const body = await readOptionalJsonBody(response);
    const classified = classifyHostedResponseWithBody(response, body) ?? preBody;
    if (classified.kind === 'auth_required') {
      reportHostedSessionExpired(classified);
      return { kind: 'stopped', message: classified.message };
    }
    if (classified.kind === 'forbidden' || classified.kind === 'auth_misconfigured') {
      reportHostedSessionForbidden(classified);
      return { kind: 'stopped', message: classified.message };
    }
    return { kind: 'stopped', message: classified.message };
  }
  try {
    const answer = await response.json();
    const postBody = classifyHostedResponseWithBody(response, answer);
    if (postBody?.kind === 'auth_misconfigured') {
      reportHostedSessionForbidden(postBody);
      return { kind: 'stopped', message: postBody.message };
    }
    if (answer?.ok === true && answer.result?.revision === 1 && answer.result.jobId === input.jobId) {
      return { kind: 'created', revision: 1 };
    }
    const error = answer?.ok === false ? answer.error : null;
    if (typeof error?.message !== 'string') return noAnswer;
    const field = fields.find(({ field }) => field === error.details?.field)?.field;
    if (error.code === 'invalid_input' && field) return { kind: 'edit', field, message: error.message };
    return { kind: 'stopped', message: error.message };
  } catch {
    return noAnswer;
  }
}

function keepTabInDialog(event: KeyboardEvent) {
  if (event.key !== 'Tab' || !(event.target instanceof Element)) return;
  const controls = event.target.closest('dialog')?.querySelectorAll<HTMLElement>('input:not(:disabled), button:not(:disabled)');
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

export function NewJobDialog({ initialDetails, onCreate, onClose }: {
  initialDetails: JobDetails;
  onCreate: (input: JobCreateInput, revision: 1 | null) => Promise<boolean>;
  onClose: (reopen?: JobDetails) => void;
}) {
  const [details, setDetails] = useState(initialDetails);
  const [state, setState] = useState<DialogState>({ kind: 'edit' });
  const jobId = useRef<string | null>(null);
  const sending = useRef(false);
  const dismissButton = useRef<HTMLButtonElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const id = useId();
  const actions = jobDialogActions(state);

  useEffect(() => {
    if (state.kind === 'stopped') dismissButton.current?.focus();
    if (state.kind === 'retry') submitButton.current?.focus();
    if (state.kind === 'edit' && state.field) document.getElementById(`${id}-${state.field}`)?.focus();
  }, [id, state]);

  function close() {
    if (!sending.current) onClose(state.kind === 'stopped' ? details : undefined);
  }

  async function submit() {
    if (sending.current) return;
    const input = jobDialogRequest(state, details, () => (
      jobId.current ??= `JOB-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`
    ));
    if (!input) return;
    sending.current = true;
    setState({ kind: 'sending' });
    const result = await sendJobCreate(input);
    if (result.kind === 'created') {
      if (await onCreate(input, result.revision)) return;
      setState({ kind: 'retry', input, message: 'This browser could not save the job.' });
    } else {
      setState(result);
    }
    sending.current = false;
  }

  return <div onKeyDown={keepTabInDialog}>
    <FormDialog title="New job" onClose={close} onSubmit={() => void submit()} actions={<>
      <button ref={dismissButton} type="button" className="button" onClick={close} disabled={actions.busy}>{actions.dismiss}</button>
      {actions.submit && <button ref={submitButton} type="submit" className="button button-main" disabled={actions.busy}>{actions.submit}</button>}
    </>}>
      <div className="new-job-fields">
        {fields.map(({ field, label, type }) => {
          const inputId = `${id}-${field}`;
          const error = state.kind === 'edit' && state.field === field ? state.message : undefined;
          return <div className="new-job-field" key={field}>
            <label htmlFor={inputId}>{label}</label>
            <input id={inputId} className="form-input" type={type} value={details[field]}
              maxLength={maxDetailLength} readOnly={state.kind !== 'edit'} disabled={state.kind === 'stopped'}
              aria-invalid={error ? true : undefined} aria-describedby={error ? `${inputId}-error` : undefined}
              onChange={(event) => {
                setDetails({ ...details, [field]: event.target.value });
                if (error) setState({ kind: 'edit' });
              }} />
            {error && <p id={`${inputId}-error`} className="field-error" role="alert">{error}</p>}
          </div>;
        })}
        {state.kind === 'retry' && <p className="field-error" role="alert">{state.message}</p>}
        {state.kind === 'stopped' && <>
          <p className="field-error" role="alert">{state.message}</p>
          <p>Close and open New job again.</p>
        </>}
      </div>
    </FormDialog>
  </div>;
}
