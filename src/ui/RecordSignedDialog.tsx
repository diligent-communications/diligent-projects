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

export const acceptanceChangedCopy = 'The accepted estimate changed. The contract below was refreshed.';

type FieldError = { name: FieldName; message: string };

export type RecordSaveResult =
  | { kind: 'ignored' }
  | { kind: 'saved' }
  | { kind: 'unreachable'; footer: string }
  | { kind: 'unconfirmed'; attempt: RecordAttempt; footer: string }
  | { kind: 'review'; standing: ContractStanding; amountCents: number | null | undefined; footer: string }
  | { kind: 'refresh_unconfirmed'; refusal: string; footer: string }
  | { kind: 'refused'; footer: string; field?: FieldError };

export type RecordDialogState = {
  shown: ContractStanding;
  draft: RecordDraft;
  requestId: string;
  amountCents: number | null | undefined;
  pending: boolean;
  retry: 'none' | 'reread' | 'resend' | 'refresh';
  attempt: RecordAttempt | null;
  /** The write's own refusal, kept when the re-read of a stale write does not answer. */
  refusal: string | null;
  footer: string;
  field: FieldError | null;
};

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
  if (retry === 'resend' || retry === 'refresh') return true;
  if (!paperMatches) return false;
  return signedBy.trim() !== '' && signedOn !== '';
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
      return { ...pending, retry: 'reread', attempt: null, footer: result.footer, field: null };
    case 'unconfirmed':
      return { ...pending, retry: 'resend', attempt: result.attempt, footer: result.footer, field: null };
    case 'review':
      return {
        ...pending, retry: 'none', attempt: null, refusal: null, shown: result.standing, amountCents: result.amountCents,
        footer: result.footer, field: null,
      };
    case 'refresh_unconfirmed':
      return {
        ...pending, retry: 'refresh', attempt: null, shown: state.shown, amountCents: state.amountCents,
        refusal: result.refusal, footer: `${result.refusal} ${result.footer}`.trim(), field: null,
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
      return again.code === 'server_unreachable'
        ? { kind: 'refresh_unconfirmed', refusal: result.message, footer: again.message }
        : { kind: 'refused', footer: again.message };
    }
    const amountCents = await readAcceptanceAmount(again.value.jobId, again.value.data.acceptedRevision, fetcher);
    const footer = canRecord(again.value) ? acceptanceChangedCopy : result.message;
    return { kind: 'review', standing: again.value, amountCents, footer };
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
    return fresh.code === 'server_unreachable'
      ? { kind: 'unreachable', footer: fresh.message }
      : { kind: 'refused', footer: fresh.message };
  }
  if (acceptanceMoved(shown, fresh.value) || !canRecord(fresh.value)) {
    const amountCents = await readAcceptanceAmount(fresh.value.jobId, fresh.value.data.acceptedRevision, fetcher);
    const footer = canRecord(fresh.value) ? acceptanceChangedCopy : messageForCode('contract_already_signed');
    return { kind: 'review', standing: fresh.value, amountCents, footer };
  }
  return finishWrite({ ...draft, requestId, standing: fresh.value }, fetcher);
}

/** Re-read the acceptance after a stale write. This never calls `contract.record_signed`. */
export async function refreshRecordAcceptance(shown: ContractStanding, refusal: string, fetcher?: typeof fetch): Promise<RecordSaveResult> {
  const again = await readContractStanding(shown.jobId, fetcher);
  if (!again.ok) {
    return again.code === 'server_unreachable'
      ? { kind: 'refresh_unconfirmed', refusal, footer: again.message }
      : { kind: 'refused', footer: again.message };
  }
  const amountCents = await readAcceptanceAmount(shown.jobId, again.value.data.acceptedRevision, fetcher);
  const footer = canRecord(again.value) ? acceptanceChangedCopy : messageForCode('contract_already_signed');
  return { kind: 'review', standing: again.value, amountCents, footer };
}

/** What the dialog's Record signed and Retry buttons run. */
export async function recordSignedSave(state: RecordDialogState, paper: ShownPaper | null, fetcher?: typeof fetch): Promise<RecordSaveResult> {
  const matches = recordSignedPaperMatches(state.shown, paper) && canRecord(state.shown);
  if (!recordSignedSaveAllowed(state.pending, state.draft.signedBy, state.draft.signedOn, state.retry, matches)) return { kind: 'ignored' };
  if (state.retry === 'refresh') return refreshRecordAcceptance(state.shown, state.refusal ?? '', fetcher);
  return submitRecordSigned({
    shown: state.shown, draft: state.draft, requestId: state.requestId,
    retry: state.retry === 'resend' ? state.attempt : null, paper, fetcher,
  });
}

function openState(standing: ContractStanding): RecordDialogState {
  return {
    shown: standing, draft: { signedBy: '', signedOn: '' }, requestId: crypto.randomUUID(),
    amountCents: undefined, pending: false, retry: 'none', attempt: null, refusal: null, footer: '', field: null,
  };
}

export function RecordSignedForm({
  shown, amountCents, draft, pending, retry, footer, field, paperMatches = true, onDraft, onClose, onSubmit,
}: {
  shown: ContractStanding;
  amountCents: number | null | undefined;
  draft: RecordDraft;
  pending: boolean;
  retry: RecordDialogState['retry'];
  footer: string;
  field: FieldError | null;
  paperMatches?: boolean;
  onDraft: (patch: Partial<RecordDraft>) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const nameId = useId();
  const dateId = useId();
  const fileId = useId();
  const frozen = pending || retry === 'resend';
  const retrying = retry !== 'none';
  const submitDisabled = !recordSignedSaveAllowed(pending, draft.signedBy, draft.signedOn, retry, paperMatches);
  const error = (name: FieldName, id: string) => field?.name === name
    ? <span className="field-error" id={id} role="alert">{field.message}</span> : null;
  return (
    <FormDialog title="Record signed" className="record-signed-dialog" pending={pending} onClose={onClose} onSubmit={onSubmit}
      actions={<>
        {footer ? <p className="dialog-footer" role="status">{footer}</p> : null}
        <div className="record-signed-actions">
          <button type="button" className="button" disabled={pending} onClick={onClose}>Cancel</button>
          {retrying
            ? <button type="button" className="button button-main" disabled={submitDisabled} onClick={onSubmit}>Retry</button>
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
  onRefreshPaper: () => void;
  onClose: () => void;
  onSaved: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const [state, setState] = useState(() => openState(standing));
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
      if (live) setState((current) => current.shown === shown ? { ...current, amountCents } : current);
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

  async function save() {
    const matches = recordSignedPaperMatches(state.shown, paper) && canRecord(state.shown);
    if (!recordSignedSaveAllowed(working.current || state.pending, state.draft.signedBy, state.draft.signedOn, state.retry, matches)) return;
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
      if (outcome.kind === 'review') onRefreshPaper();
      setState((current) => applyRecordSave(current, outcome));
    } finally {
      working.current = false;
    }
  }

  const paperMatches = recordSignedPaperMatches(state.shown, paper) && canRecord(state.shown);
  return (
    <RecordSignedForm {...state} paperMatches={paperMatches} onClose={dismiss} onSubmit={() => { void save(); }}
      onDraft={(patch) => {
        if (working.current) return;
        setState((current) => editRecordSignedDraft(current, patch));
      }} />
  );
}
