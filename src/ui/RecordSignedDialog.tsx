/**
 * Record signed: one dialog for the name, the day it was signed and an optional copy.
 * It sends `contract.record_signed` once. Cancel and Escape send nothing. A lost answer retries the same request.
 */
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { callDrawsOperation } from '../draws/http-transport';
import { messageForCode } from '../draws/model';
import { contractorChargeLabel } from '../jobs/packet';
import { FormDialog } from '../shell/FormDialog';
import { changeContract, readContractStanding, type ContractStanding } from './contract-transport';
import './record-signed-dialog.css';

type FieldName = 'signedBy' | 'signedOn' | 'file';

export type RecordDraft = { signedBy: string; signedOn: string; file?: File };

/** The accepted revision and packet digest of the contract paper on screen. Null when that paper is not showing. */
export type ShownPaper = { acceptedRevision: number | null; packetDigest: string | null };

export type RecordAttempt = RecordDraft & { requestId: string; standing: ContractStanding };

export const recordSignedWaitingCopy = 'Waiting for the contract on screen to show this acceptance.';
export const recordSignedApiLostCopy = 'The local API did not answer. Nothing was confirmed as saved.';

type FieldError = { name: FieldName; message: string };

export type RecordSaveResult =
  | { kind: 'ignored' }
  | { kind: 'saved' }
  | { kind: 'unreachable'; footer: string }
  | { kind: 'unconfirmed'; attempt: RecordAttempt; footer: string }
  | { kind: 'review'; standing: ContractStanding; amountCents: number | null | undefined; footer: string; refusal?: string | null; apiLost?: boolean; standingUnread?: boolean; reloadPaper?: boolean }
  | { kind: 'refused'; footer: string; field?: FieldError };

export type RecordDialogState = {
  shown: ContractStanding;
  draft: RecordDraft;
  requestId: string;
  amountCents: number | null | undefined;
  pending: boolean;
  retry: 'none' | 'reread' | 'resend';
  attempt: RecordAttempt | null;
  /** A write's own refusal. It stays until a write succeeds or the dialog closes. */
  refusal: string | null;
  /** A standing or paper read got no answer. Check again stays until a later read answers. */
  apiLost?: boolean;
  /** The standing read failed with an answer. Check again stays until a later read succeeds. */
  standingUnread?: boolean;
  footer: string;
  field: FieldError | null;
};

export type RecordSignedAction =
  | { kind: 'record'; enabled: boolean }
  | { kind: 'retry' }
  | { kind: 'check'; line: string };

export function acceptanceLine(revision: number | null, amountCents: number | null | undefined) {
  const revisionText = `Accepted revision ${revision ?? '—'}`;
  if (amountCents === undefined) return revisionText;
  return `${revisionText} · ${contractorChargeLabel(amountCents)}`;
}

export function recordSignedPaperMatches(standing: ContractStanding, paper: ShownPaper | null) {
  if (!paper) return false;
  return paper.acceptedRevision === standing.data.acceptedRevision && paper.packetDigest === standing.data.packetDigest;
}

export function recordSignedSaveAllowed(
  pending: boolean, signedBy: string, signedOn: string, retry: RecordDialogState['retry'], paperMatches = true,
) {
  if (pending) return false;
  if (retry === 'resend') return true;
  if (!paperMatches) return false;
  return signedBy.trim() !== '' && signedOn !== '';
}

/** Record signed only while the paper is the acceptance this dialog will attest. Any other paper offers Check again. */
export function recordSignedAction(
  state: Pick<RecordDialogState, 'pending' | 'retry' | 'draft' | 'shown' | 'apiLost' | 'standingUnread'>,
  paper?: ShownPaper | null,
): RecordSignedAction {
  if (state.retry === 'resend') return { kind: 'retry' };
  const matches = paper === undefined ? true : recordSignedPaperMatches(state.shown, paper);
  if (state.apiLost || state.standingUnread || !matches) {
    return { kind: 'check', line: state.apiLost ? recordSignedApiLostCopy : recordSignedWaitingCopy };
  }
  return {
    kind: 'record',
    enabled: recordSignedSaveAllowed(state.pending, state.draft.signedBy, state.draft.signedOn, state.retry, true),
  };
}

export function recordSignedDismissAllowed(pending: boolean) {
  return !pending;
}

function canRecord(standing: ContractStanding) {
  return standing.data.status === 'not_signed' || standing.data.status === 'needs_signature';
}

function acceptanceMoved(opened: ContractStanding, fresh: ContractStanding) {
  return opened.jobId !== fresh.jobId || opened.revision !== fresh.revision
    || opened.data.acceptedRevision !== fresh.data.acceptedRevision || opened.data.packetDigest !== fresh.data.packetDigest;
}

function fieldFor(code: string): FieldName | null {
  if (code === 'signed_date_invalid') return 'signedOn';
  if (code === 'signer_name_required') return 'signedBy';
  if (code.startsWith('document_')) return 'file';
  return null;
}

const reviewCodes = new Set(['stale_base_revision', 'estimate_revision_changed', 'contract_already_signed', 'request_id_reused']);

/** The accepted packet's charge, in cents. Missing stays missing: null when the packet has no charge, undefined when it could not be read. */
export async function readAcceptanceAmount(jobId: string, acceptedRevision: number | null, fetcher?: typeof fetch) {
  const answer = await callDrawsOperation('estimate.lock_status', { jobId }, fetcher);
  if (!answer.ok) return undefined;
  const packet = (answer.result as { packet?: { revision?: number; contractorChargeCents?: number | null } | null } | null)?.packet;
  if (!packet || (acceptedRevision !== null && packet.revision !== acceptedRevision)) return undefined;
  return packet.contractorChargeCents ?? null;
}

export function applyRecordSave(state: RecordDialogState, result: RecordSaveResult): RecordDialogState {
  const pending = { ...state, pending: false };
  switch (result.kind) {
    case 'ignored':
      return { ...pending, footer: state.footer === 'Saving…' ? '' : state.footer };
    case 'saved':
      return pending;
    case 'unreachable':
      return { ...pending, retry: 'none', attempt: null, apiLost: true, footer: result.footer, field: null };
    case 'unconfirmed':
      return { ...pending, retry: 'resend', attempt: result.attempt, footer: result.footer, field: null };
    case 'review':
      return {
        ...pending, retry: 'none', attempt: null, shown: result.standing,
        amountCents: result.amountCents === undefined ? state.amountCents : result.amountCents,
        refusal: result.refusal === undefined ? state.refusal : result.refusal,
        apiLost: result.apiLost ?? false,
        standingUnread: result.standingUnread ?? false,
        footer: result.footer, field: null,
      };
    case 'refused':
      return { ...pending, retry: 'none', attempt: null, footer: result.footer, field: result.field ?? null };
  }
}

export function editRecordSignedDraft(state: RecordDialogState, patch: Partial<RecordDraft>): RecordDialogState {
  if (state.pending || state.retry === 'resend') return state;
  const edited = 'signedBy' in patch ? 'signedBy' : 'signedOn' in patch ? 'signedOn' : 'file' in patch ? 'file' : null;
  return {
    ...state,
    draft: { ...state.draft, ...patch },
    field: edited && state.field?.name === edited ? null : state.field,
  };
}

async function finishWrite(attempt: RecordAttempt, fetcher?: typeof fetch): Promise<RecordSaveResult> {
  const result = await changeContract(attempt.standing, {
    kind: 'record', signedBy: attempt.signedBy, signedOn: attempt.signedOn, file: attempt.file, requestId: attempt.requestId,
  }, fetcher);
  if (result.ok) return { kind: 'saved' };
  if (result.code === 'server_unreachable') return { kind: 'unconfirmed', attempt, footer: result.message };
  if (reviewCodes.has(result.code)) {
    const again = await readContractStanding(attempt.standing.jobId, fetcher);
    if (!again.ok) {
      const lost = again.code === 'server_unreachable';
      return {
        kind: 'review', standing: attempt.standing, amountCents: undefined, footer: '', refusal: result.message,
        apiLost: lost, standingUnread: !lost, reloadPaper: false,
      };
    }
    const amountCents = await readAcceptanceAmount(again.value.jobId, again.value.data.acceptedRevision, fetcher);
    const kept = canRecord(again.value) ? '' : result.message;
    return {
      kind: 'review', standing: again.value, amountCents, footer: kept, refusal: result.message, apiLost: false, reloadPaper: true,
    };
  }
  const name = fieldFor(result.code);
  return { kind: 'refused', footer: name ? '' : result.message, field: name ? { name, message: result.message } : undefined };
}

/** The dialog's save. One write, or no write when the acceptance moved, the form is incomplete, or the API did not answer. */
export async function submitRecordSigned(options: {
  shown: ContractStanding;
  draft: RecordDraft;
  requestId: string;
  retry?: RecordAttempt | null;
  paper?: ShownPaper | null;
  fetcher?: typeof fetch;
}): Promise<RecordSaveResult> {
  const { shown, draft, requestId, retry, fetcher } = options;
  if (retry) return finishWrite(retry, fetcher);
  if ('paper' in options && !recordSignedPaperMatches(shown, options.paper ?? null)) return { kind: 'ignored' };
  if (!draft.signedBy.trim() || !draft.signedOn) return { kind: 'ignored' };
  const fresh = await readContractStanding(shown.jobId, fetcher);
  if (!fresh.ok) {
    const lost = fresh.code === 'server_unreachable';
    return {
      kind: 'review', standing: shown, amountCents: undefined, footer: '',
      apiLost: lost, standingUnread: !lost, reloadPaper: false,
    };
  }
  if (acceptanceMoved(shown, fresh.value) || !canRecord(fresh.value)) {
    const amountCents = await readAcceptanceAmount(fresh.value.jobId, fresh.value.data.acceptedRevision, fetcher);
    const footer = canRecord(fresh.value) ? '' : messageForCode('contract_already_signed');
    return {
      kind: 'review', standing: fresh.value, amountCents, footer,
      refusal: canRecord(fresh.value) ? null : footer, apiLost: false, reloadPaper: true,
    };
  }
  return finishWrite({ ...draft, requestId, standing: fresh.value }, fetcher);
}

/** Check again writes nothing. It re-reads the standing and asks Preview to reload the paper. */
export async function checkRecordSignedAgain(
  state: RecordDialogState, reloadPaper: () => Promise<boolean>, fetcher?: typeof fetch,
): Promise<RecordDialogState> {
  const again = await readContractStanding(state.shown.jobId, fetcher);
  let next: RecordDialogState = { ...state, pending: false, retry: 'none', attempt: null };
  let standingLost = false;
  let standingUnread = false;
  if (!again.ok) {
    standingLost = again.code === 'server_unreachable';
    standingUnread = !standingLost;
  } else {
    const amountCents = await readAcceptanceAmount(state.shown.jobId, again.value.data.acceptedRevision, fetcher);
    next = { ...next, shown: again.value, amountCents: amountCents === undefined ? state.amountCents : amountCents };
  }
  let paperAnswered = false;
  try { paperAnswered = await reloadPaper(); } catch { paperAnswered = false; }
  return {
    ...next, apiLost: standingLost || !paperAnswered, standingUnread,
    draft: state.draft, field: state.field, refusal: state.refusal,
  };
}

/** What Record signed and Retry run. Check again is `checkRecordSignedAgain` and never reaches this. */
export async function recordSignedSave(state: RecordDialogState, paper: ShownPaper | null | undefined, fetcher?: typeof fetch): Promise<RecordSaveResult> {
  const action = recordSignedAction(state, paper);
  if (action.kind !== 'record' && action.kind !== 'retry') return { kind: 'ignored' };
  if (action.kind === 'record' && !action.enabled) return { kind: 'ignored' };
  return submitRecordSigned({
    shown: state.shown, draft: state.draft, requestId: state.requestId,
    retry: state.retry === 'resend' ? state.attempt : null, paper, fetcher,
  });
}

export function openRecordSignedState(standing: ContractStanding, requestId: string = crypto.randomUUID()): RecordDialogState {
  return {
    shown: standing, draft: { signedBy: '', signedOn: '' }, requestId,
    amountCents: undefined, pending: false, retry: 'none', attempt: null, refusal: null, apiLost: false, standingUnread: false, footer: '', field: null,
  };
}

export function RecordSignedForm({
  shown, amountCents, draft, pending, retry, footer, field, refusal = null, apiLost = false, standingUnread = false, paper, onDraft, onClose, onSubmit, onCheck,
}: {
  shown: ContractStanding;
  amountCents: number | null | undefined;
  draft: RecordDraft;
  pending: boolean;
  retry: RecordDialogState['retry'];
  footer: string;
  field: FieldError | null;
  refusal?: string | null;
  apiLost?: boolean;
  standingUnread?: boolean;
  /** Omitted means the tests are not describing a paper. Null means no paper is on screen. */
  paper?: ShownPaper | null;
  onDraft: (patch: Partial<RecordDraft>) => void;
  onClose: () => void;
  onSubmit: () => void;
  onCheck?: () => void;
}) {
  const nameId = useId();
  const dateId = useId();
  const fileId = useId();
  const frozen = pending || retry === 'resend';
  const action = recordSignedAction({ pending, retry, draft, shown, apiLost, standingUnread }, paper);
  const submitDisabled = action.kind === 'record' ? !action.enabled : pending;
  const error = (name: FieldName, id: string) => field?.name === name
    ? <span className="field-error" id={id} role="alert">{field.message}</span> : null;
  return (
    <FormDialog title="Record signed" className="record-signed-dialog" pending={pending} onClose={onClose} onSubmit={onSubmit}
      actions={<>
        {refusal ? <p className="dialog-footer" role="status">{refusal}</p> : null}
        {action.kind === 'check' ? <p className="dialog-footer" role="status">{action.line}</p> : null}
        {action.kind !== 'check' && footer && footer !== refusal ? <p className="dialog-footer" role="status">{footer}</p> : null}
        <div className="record-signed-actions">
          <button type="button" className="button" disabled={pending} onClick={onClose}>Cancel</button>
          {action.kind === 'retry'
            ? <button type="button" className="button button-main" disabled={submitDisabled} onClick={onSubmit}>Retry</button>
            : action.kind === 'check'
              ? <button type="button" className="button button-main" disabled={pending} onClick={onCheck ?? onSubmit}>Check again</button>
              : <button type="submit" className="button button-main" disabled={submitDisabled}>Record signed</button>}
        </div>
      </>}>
      <div className="record-signed-body">
        <p className="record-signed-acceptance" data-acceptance="">{acceptanceLine(shown.data.acceptedRevision, amountCents)}</p>
        <label className="helper-field">
          Signed by
          <input className="input" value={draft.signedBy} maxLength={200} autoFocus autoComplete="off"
            aria-required="true" readOnly={frozen} aria-invalid={field?.name === 'signedBy' || undefined}
            aria-describedby={field?.name === 'signedBy' ? nameId : undefined}
            onChange={(event) => onDraft({ signedBy: event.target.value })} />
          {error('signedBy', nameId)}
        </label>
        <label className="helper-field">
          Signed on
          <input className="input" type="date" value={draft.signedOn} aria-required="true" readOnly={frozen}
            aria-invalid={field?.name === 'signedOn' || undefined} aria-describedby={field?.name === 'signedOn' ? dateId : undefined}
            onChange={(event) => onDraft({ signedOn: event.target.value })} />
          {error('signedOn', dateId)}
        </label>
        <label className="helper-field">
          Signed copy
          <input key={draft.file ? `${draft.file.name}:${draft.file.size}` : 'none'} className="input" type="file" disabled={frozen}
            aria-invalid={field?.name === 'file' || undefined} aria-describedby={field?.name === 'file' ? fileId : undefined}
            onChange={(event) => {
              const chosen = event.target.files?.[0];
              if (chosen) onDraft({ file: chosen });
            }} />
          {draft.file ? <span className="record-signed-file">{draft.file.name}</span> : null}
          {error('file', fileId)}
        </label>
        {draft.file ? <button type="button" className="button record-signed-clear" disabled={frozen}
          onClick={() => onDraft({ file: undefined })}>Clear signed copy</button> : null}
      </div>
    </FormDialog>
  );
}

export function RecordSignedDialog({ standing, paper, onRefreshPaper, onClose, onSaved, returnFocusRef }: {
  standing: ContractStanding;
  paper: ShownPaper | null;
  onRefreshPaper: () => Promise<boolean>;
  onClose: () => void;
  onSaved: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const [state, setState] = useState(() => openRecordSignedState(standing));
  const working = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    let live = true;
    const shown = state.shown;
    void readAcceptanceAmount(shown.jobId, shown.data.acceptedRevision).then((amountCents) => {
      if (!live || amountCents === undefined) return;
      setState((current) => current.shown === shown ? { ...current, amountCents } : current);
    });
    return () => { live = false; };
  }, [state.shown]);

  function leave(saved: boolean) {
    if (saved) onSaved();
    else onClose();
    const node = returnFocusRef.current;
    queueMicrotask(() => node?.focus());
  }

  function dismiss() {
    if (!recordSignedDismissAllowed(working.current || state.pending)) return;
    leave(false);
  }

  async function reloadPaper() {
    try { return await onRefreshPaper(); } catch { return false; }
  }

  async function check() {
    if (working.current || state.pending || state.retry === 'resend') return;
    const snapshot = state;
    working.current = true;
    setState((current) => ({ ...current, pending: true }));
    try {
      const next = await checkRecordSignedAgain(snapshot, reloadPaper);
      if (alive.current) setState(next);
    } finally {
      working.current = false;
    }
  }

  async function save() {
    const action = recordSignedAction(state, paper);
    if (working.current || action.kind === 'check' || (action.kind === 'record' && !action.enabled)) return;
    const snapshot = state;
    working.current = true;
    setState((current) => ({ ...current, pending: true, footer: 'Saving…' }));
    try {
      const outcome = await recordSignedSave(snapshot, paper);
      if (!alive.current) return;
      if (outcome.kind === 'saved') {
        leave(true);
        return;
      }
      let next = applyRecordSave({ ...snapshot, pending: true }, outcome);
      if (outcome.kind === 'review' && outcome.reloadPaper) {
        const answered = await reloadPaper();
        if (!answered) next = { ...next, apiLost: true };
      }
      setState(next);
    } finally {
      working.current = false;
    }
  }

  return (
    <RecordSignedForm {...state} paper={paper} onClose={dismiss} onSubmit={() => { void save(); }} onCheck={() => { void check(); }}
      onDraft={(patch) => {
        if (working.current) return;
        setState((current) => editRecordSignedDraft(current, patch));
      }} />
  );
}
