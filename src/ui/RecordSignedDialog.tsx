/**
 * Record signed: one dialog for the name, the day it was signed and an optional copy.
 * It attests the acceptance it opened on. It does not adopt another one.
 * Cancel and Escape write nothing. A lost answer retries the same request while that paper is still showing.
 */
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { callDrawsOperation } from '../draws/http-transport';
import { contractorChargeLabel } from '../jobs/packet';
import { FormDialog } from '../shell/FormDialog';
import { changeContract, type ContractStanding } from './contract-transport';
import './record-signed-dialog.css';

type FieldName = 'signedBy' | 'signedOn' | 'file';

export type RecordDraft = { signedBy: string; signedOn: string; file?: File };

/** The accepted revision and packet digest of the contract paper on screen. Null when that paper is not showing. */
export type ShownPaper = { acceptedRevision: number | null; packetDigest: string | null };

export type RecordAttempt = RecordDraft & { requestId: string; standing: ContractStanding };

export type RecordPhase = 'editing' | 'stopped' | 'unconfirmed' | 'saved';

export const recordSignedStoppedCopy = 'The accepted estimate changed. Close this and open Record signed again.';
export const recordSignedMayHaveLandedCopy = 'The earlier attempt may have been recorded. The contract bar will show it.';
export const recordSignedApiLostCopy = 'The local API did not answer. Nothing was confirmed as saved.';

type FieldError = { name: FieldName; message: string };

export type RecordSaveResult =
  | { kind: 'ignored' }
  | { kind: 'saved' }
  | { kind: 'unconfirmed'; attempt: RecordAttempt; footer: string }
  | { kind: 'stopped'; message: string }
  | { kind: 'refused'; footer: string; field?: FieldError };

export type RecordDialogState = {
  shown: ContractStanding;
  draft: RecordDraft;
  requestId: string;
  /** From the opening read only. Undefined means that read gave no amount. */
  amountCents: number | null | undefined;
  pending: boolean;
  /** Kept so a lost write can be described to the existing retry test. Unconfirmed is `phase`. */
  retry?: 'none' | 'resend';
  attempt: RecordAttempt | null;
  phase?: RecordPhase;
  /** A server message for this state. It is not replaced by a later read. */
  notice?: string | null;
  /** An unconfirmed write's paper changed before the answer was known. */
  mayHaveLanded?: boolean;
  field: FieldError | null;
  footer?: string;
  /** Unused. Older fixtures still pass it. */
  refusal?: string | null;
};

export type RecordSignedAction =
  | { kind: 'record'; enabled: boolean }
  | { kind: 'retry' }
  | { kind: 'close' };

const stopCodes = new Set(['stale_base_revision', 'estimate_revision_changed', 'contract_already_signed', 'request_id_reused']);

export function acceptanceLine(revision: number | null, amountCents: number | null | undefined) {
  const revisionText = `Accepted revision ${revision ?? '—'}`;
  if (amountCents === undefined) return revisionText;
  return `${revisionText} · ${contractorChargeLabel(amountCents)}`;
}

export function recordSignedPaperMatches(standing: ContractStanding, paper: ShownPaper | null) {
  if (!paper) return false;
  return paper.acceptedRevision === standing.data.acceptedRevision && paper.packetDigest === standing.data.packetDigest;
}

export function recordPhase(state: Pick<RecordDialogState, 'phase' | 'retry'>): RecordPhase {
  if (state.phase) return state.phase;
  if (state.retry === 'resend') return 'unconfirmed';
  return 'editing';
}

export function recordSignedSaveAllowed(
  pending: boolean, signedBy: string, signedOn: string, retry: 'none' | 'resend' | undefined, paperMatches = true,
) {
  if (pending) return false;
  if (retry === 'resend') return paperMatches;
  if (!paperMatches) return false;
  return signedBy.trim() !== '' && signedOn !== '';
}

/** What the dialog offers for this state and the paper on screen. Stopped never writes. */
export function recordSignedAction(
  state: Pick<RecordDialogState, 'pending' | 'retry' | 'draft' | 'shown' | 'phase' | 'mayHaveLanded'>,
  paper?: ShownPaper | null,
): RecordSignedAction {
  const phase = recordPhase(state);
  const matches = paper === undefined ? true : recordSignedPaperMatches(state.shown, paper);
  if (phase === 'saved') return { kind: 'close' };
  if (phase === 'stopped' || !matches) return { kind: 'close' };
  if (phase === 'unconfirmed') return { kind: 'retry' };
  return {
    kind: 'record',
    enabled: recordSignedSaveAllowed(state.pending, state.draft.signedBy, state.draft.signedOn, 'none', true),
  };
}

export function recordSignedLines(
  state: Pick<RecordDialogState, 'phase' | 'retry' | 'shown' | 'notice' | 'mayHaveLanded' | 'draft' | 'pending'>,
  paper?: ShownPaper | null,
): string[] {
  const phase = recordPhase(state);
  if (phase === 'saved') return [];
  const action = recordSignedAction(state, paper);
  const paperMoved = paper !== undefined && !recordSignedPaperMatches(state.shown, paper);
  if (action.kind === 'close' && (phase !== 'editing' || paperMoved)) {
    const landed = state.mayHaveLanded === true || (phase === 'unconfirmed' && paperMoved);
    const lines = [];
    if (state.notice && !landed) lines.push(state.notice);
    lines.push(recordSignedStoppedCopy);
    if (landed) lines.push(recordSignedMayHaveLandedCopy);
    return lines;
  }
  if (state.notice) return [state.notice];
  return [];
}

export function recordSignedDismissAllowed(pending: boolean) {
  return !pending;
}

function fieldFor(code: string): FieldName | null {
  if (code === 'signed_date_invalid') return 'signedOn';
  if (code === 'signer_name_required') return 'signedBy';
  if (code.startsWith('document_')) return 'file';
  return null;
}

/**
 * The accepted packet's charge, in cents, from the one opening read.
 * Undefined when that read gave no amount or the packet is a different acceptance.
 * Null when the packet has no charge. A later call must not replace an amount already shown.
 */
export async function readAcceptanceAmount(
  jobId: string, acceptedRevision: number | null, packetDigest?: string | null, fetcher?: typeof fetch,
) {
  const answer = await callDrawsOperation('estimate.lock_status', { jobId }, fetcher);
  if (!answer.ok) return undefined;
  const packet = (answer.result as { packet?: { revision?: number; digest?: string | null; contractorChargeCents?: number | null } | null } | null)?.packet;
  if (!packet || (acceptedRevision !== null && packet.revision !== acceptedRevision)) return undefined;
  if (packetDigest != null && packet.digest !== packetDigest) return undefined;
  return packet.contractorChargeCents ?? null;
}

/** Keep the opening amount. A later read never replaces it, and a missing amount stays missing. */
export function keepOpenedAmount(state: RecordDialogState, amountCents: number | null | undefined): RecordDialogState {
  if (state.amountCents !== undefined || amountCents === undefined) return state;
  return { ...state, amountCents };
}

export function applyRecordPaper(state: RecordDialogState, paper?: ShownPaper | null): RecordDialogState {
  if (paper === undefined) return state;
  const phase = recordPhase(state);
  if (phase === 'saved' || phase === 'stopped') return { ...state, phase };
  if (recordSignedPaperMatches(state.shown, paper)) return { ...state, phase };
  return {
    ...state,
    phase: 'stopped',
    pending: false,
    retry: 'none',
    notice: phase === 'unconfirmed' ? null : state.notice,
    mayHaveLanded: phase === 'unconfirmed' || state.mayHaveLanded === true,
  };
}

export function applyRecordSave(state: RecordDialogState, result: RecordSaveResult): RecordDialogState {
  const pending = { ...state, pending: false, phase: recordPhase(state) };
  switch (result.kind) {
    case 'ignored':
      return pending;
    case 'saved':
      return { ...pending, phase: 'saved', retry: 'none' };
    case 'unconfirmed':
      return { ...pending, phase: 'unconfirmed', retry: 'resend', attempt: result.attempt, notice: result.footer, field: null };
    case 'stopped':
      return { ...pending, phase: 'stopped', retry: 'none', attempt: null, notice: result.message, field: null };
    case 'refused':
      return {
        ...pending, phase: 'editing', retry: 'none', attempt: null,
        notice: result.field ? null : result.footer, footer: result.field ? '' : result.footer, field: result.field ?? null,
      };
  }
}

export function editRecordSignedDraft(state: RecordDialogState, patch: Partial<RecordDraft>): RecordDialogState {
  const phase = recordPhase(state);
  if (state.pending || phase === 'unconfirmed' || phase === 'saved') return state;
  const edited = 'signedBy' in patch ? 'signedBy' : 'signedOn' in patch ? 'signedOn' : 'file' in patch ? 'file' : null;
  return {
    ...state,
    phase,
    draft: { ...state.draft, ...patch },
    field: edited && state.field?.name === edited ? null : state.field,
  };
}

/** The draft the bar keeps after Close. A successful signing drops it, and so does leaving the job. */
export function heldRecordSignedDraft(draft: RecordDraft, saved: boolean, jobChanged = false): RecordDraft | null {
  if (saved || jobChanged) return null;
  return { signedBy: draft.signedBy, signedOn: draft.signedOn, file: draft.file };
}

async function finishWrite(attempt: RecordAttempt, fetcher?: typeof fetch): Promise<RecordSaveResult> {
  const result = await changeContract(attempt.standing, {
    kind: 'record', signedBy: attempt.signedBy, signedOn: attempt.signedOn, file: attempt.file, requestId: attempt.requestId,
  }, fetcher);
  if (result.ok) return { kind: 'saved' };
  if (result.code === 'server_unreachable') return { kind: 'unconfirmed', attempt, footer: result.message };
  if (stopCodes.has(result.code)) return { kind: 'stopped', message: result.message };
  const name = fieldFor(result.code);
  return { kind: 'refused', footer: name ? '' : result.message, field: name ? { name, message: result.message } : undefined };
}

/** One write of the acceptance the dialog opened on. Stopped and a mismatched paper send nothing. */
export async function submitRecordSigned(options: {
  shown: ContractStanding;
  draft: RecordDraft;
  requestId: string;
  retry?: RecordAttempt | null;
  paper?: ShownPaper | null;
  phase?: RecordPhase;
  fetcher?: typeof fetch;
}): Promise<RecordSaveResult> {
  const { shown, draft, requestId, retry, fetcher } = options;
  const phase = options.phase ?? 'editing';
  const matches = options.paper === undefined ? true : recordSignedPaperMatches(shown, options.paper);
  if (phase === 'stopped' || phase === 'saved' || !matches) return { kind: 'ignored' };
  if (retry) return finishWrite(retry, fetcher);
  if (phase === 'unconfirmed') return { kind: 'ignored' };
  if (!draft.signedBy.trim() || !draft.signedOn) return { kind: 'ignored' };
  return finishWrite({ ...draft, requestId, standing: shown }, fetcher);
}

/** What Record signed and Retry run. Stopped never reaches a write. */
export async function recordSignedSave(
  state: RecordDialogState, paper: ShownPaper | null | undefined, fetcher?: typeof fetch,
): Promise<RecordSaveResult> {
  const action = recordSignedAction(state, paper);
  if (action.kind === 'close') return { kind: 'ignored' };
  if (action.kind === 'record' && !action.enabled) return { kind: 'ignored' };
  return submitRecordSigned({
    shown: state.shown, draft: state.draft, requestId: state.requestId,
    retry: action.kind === 'retry' ? state.attempt : null,
    paper, phase: recordPhase(applyRecordPaper(state, paper)), fetcher,
  });
}

export function openRecordSignedState(
  standing: ContractStanding, requestId: string = crypto.randomUUID(), draft?: RecordDraft,
): RecordDialogState {
  return {
    shown: standing, draft: draft ?? { signedBy: '', signedOn: '' }, requestId,
    amountCents: undefined, pending: false, retry: 'none', attempt: null,
    phase: 'editing', notice: null, mayHaveLanded: false, field: null,
  };
}

/** A new dialog on the acceptance it is opened on, with the held name, date and file, and a new request id. */
export function reopenRecordSignedState(standing: ContractStanding, held: RecordDraft | null, requestId: string): RecordDialogState {
  return openRecordSignedState(standing, requestId, held ?? undefined);
}

export function RecordSignedForm({
  shown, amountCents, draft, pending, retry, phase, notice = null, mayHaveLanded = false, field, paper, onDraft, onClose, onSubmit,
}: {
  shown: ContractStanding;
  amountCents: number | null | undefined;
  draft: RecordDraft;
  pending: boolean;
  retry?: RecordDialogState['retry'];
  phase?: RecordPhase;
  notice?: string | null;
  mayHaveLanded?: boolean;
  field: FieldError | null;
  footer?: string;
  /** Omitted means the tests are not describing a paper. Null means no paper is on screen. */
  paper?: ShownPaper | null;
  onDraft: (patch: Partial<RecordDraft>) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const nameId = useId();
  const dateId = useId();
  const fileId = useId();
  const view = { shown, draft, pending, retry, phase, notice, mayHaveLanded };
  const action = recordSignedAction(view, paper);
  const lines = recordSignedLines(view, paper);
  const frozen = pending || action.kind === 'retry';
  const error = (name: FieldName, id: string) => field?.name === name
    ? <span className="field-error" id={id} role="alert">{field.message}</span> : null;
  return (
    <FormDialog title="Record signed" className="record-signed-dialog" pending={pending} onClose={onClose}
      onSubmit={() => { if (action.kind === 'record' && action.enabled) onSubmit(); }}
      actions={<>
        {lines.map((line) => <p className="dialog-footer" role="status" key={line}>{line}</p>)}
        <div className="record-signed-actions">
          {action.kind === 'record'
            ? <button type="button" className="button" disabled={pending} onClick={onClose}>Cancel</button>
            : <button type="button" className="button" disabled={pending} onClick={onClose}>Close</button>}
          {action.kind === 'retry'
            ? <button type="button" className="button button-main" disabled={pending} onClick={onSubmit}>Retry</button>
            : null}
          {action.kind === 'record'
            ? <button type="submit" className="button button-main" disabled={!action.enabled}>Record signed</button>
            : null}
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

export function RecordSignedDialog({ standing, paper, initialDraft, onClose, onSaved, returnFocusRef }: {
  standing: ContractStanding;
  paper: ShownPaper | null;
  initialDraft?: RecordDraft | null;
  onClose: (draft: RecordDraft) => void;
  onSaved: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const [state, setState] = useState(() => openRecordSignedState(standing, crypto.randomUUID(), initialDraft ?? undefined));
  const working = useRef(false);
  const alive = useRef(true);
  const paperNow = useRef(paper);
  paperNow.current = paper;
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    let live = true;
    const opened = standing;
    void readAcceptanceAmount(opened.jobId, opened.data.acceptedRevision, opened.data.packetDigest).then((amountCents) => {
      if (!live) return;
      setState((current) => keepOpenedAmount(current, amountCents));
    });
    return () => { live = false; };
  }, [standing]);
  useEffect(() => {
    setState((current) => applyRecordPaper(current, paper));
  }, [paper]);

  function leave(saved: boolean) {
    if (saved) onSaved();
    else onClose(state.draft);
    const node = returnFocusRef.current;
    queueMicrotask(() => node?.focus());
  }

  function dismiss() {
    if (!recordSignedDismissAllowed(working.current || state.pending)) return;
    leave(false);
  }

  async function save() {
    const current = applyRecordPaper(state, paper);
    const action = recordSignedAction(current, paper);
    if (working.current || action.kind === 'close' || (action.kind === 'record' && !action.enabled)) return;
    const snapshot = current;
    working.current = true;
    setState((value) => ({ ...value, pending: true }));
    try {
      const outcome = await recordSignedSave(snapshot, paper);
      if (!alive.current) return;
      if (outcome.kind === 'saved') {
        leave(true);
        return;
      }
      setState(applyRecordPaper(applyRecordSave({ ...snapshot, pending: true }, outcome), paperNow.current));
    } finally {
      working.current = false;
    }
  }

  const shown = applyRecordPaper(state, paper);
  return (
    <RecordSignedForm {...shown} paper={paper} onClose={dismiss} onSubmit={() => { void save(); }}
      onDraft={(patch) => {
        if (working.current) return;
        setState((current) => editRecordSignedDraft(current, patch));
      }} />
  );
}
