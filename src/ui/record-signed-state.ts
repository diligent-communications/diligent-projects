import type { RecordAcceptance, RecordSignedRequest } from './contract-transport.ts';

export type RecordDraft = { signedBy: string; signedOn: string; file?: File };
export type ShownPaper = Pick<RecordAcceptance, 'acceptedRevision' | 'packetDigest'>;
export type RecordSignedPaper = ShownPaper | 'unverified' | null;
type FieldName = keyof RecordDraft;
type FieldError = { name: FieldName; message: string };

type WriteRefusal =
  | { kind: 'stopped'; message: string }
  | { kind: 'refused'; message: string; field?: FieldError };

export type WriteAnswer =
  | WriteRefusal
  | { kind: 'signed' }
  | { kind: 'no-answer'; message: string };

type Phase =
  | { kind: 'editing'; field?: FieldError; notice?: string }
  | { kind: 'submitting'; sent: boolean }
  | { kind: 'unconfirmed'; request: RecordSignedRequest; retrying: boolean; notice: string }
  | { kind: 'stopped'; notice?: string; mayHaveLanded: boolean }
  | { kind: 'done' };

export type RecordSignedState = {
  acceptance: RecordAcceptance;
  draft: RecordDraft;
  requestId: string;
  phase: Phase;
  paperUnverified?: boolean;
  closed: boolean;
};

export type RecordSignedEvent =
  | { type: 'field'; name: 'signedBy' | 'signedOn'; value: string }
  | { type: 'file'; file?: File }
  | { type: 'paper'; paper: RecordSignedPaper }
  | { type: 'submit' }
  | { type: 'dispatched' }
  | { type: 'preparation-refused'; refusal: WriteRefusal }
  | { type: 'answer'; answer: WriteAnswer; request: RecordSignedRequest }
  | { type: 'retry' }
  | { type: 'close' };

const stopCodes = new Set([
  'stale_base_revision', 'estimate_revision_changed', 'estimate_not_accepted', 'estimate_unlocked',
  'contract_already_signed', 'request_id_reused',
]);

export function recordSignedAnswer(result: { ok: true } | { ok: false; code: string; message: string }): WriteAnswer {
  if (result.ok) return { kind: 'signed' };
  const { code, message } = result;
  if (code === 'server_unreachable') return { kind: 'no-answer', message };
  return recordSignedRefusal(code, message);
}

export function recordSignedRefusal(code: string, message: string): WriteRefusal {
  if (stopCodes.has(code)) return { kind: 'stopped', message };
  const name = code === 'signed_date_invalid' ? 'signedOn' : code === 'signer_name_required' ? 'signedBy'
    : code.startsWith('document_') ? 'file' : null;
  return { kind: 'refused', message, field: name ? { name, message } : undefined };
}

export function openRecordSigned(
  acceptance: RecordAcceptance, paper: RecordSignedPaper, requestId: string, draft?: RecordDraft | null,
): RecordSignedState {
  return transitionRecordSigned({
    acceptance, draft: draft ?? { signedBy: '', signedOn: '' }, requestId, phase: { kind: 'editing' }, closed: false,
  }, { type: 'paper', paper });
}

function validDraft(draft: RecordDraft) {
  return draft.signedBy.trim() !== '' && draft.signedOn !== '';
}

function afterRefusal(refusal: WriteRefusal): Phase {
  if (refusal.kind === 'stopped') return { kind: 'stopped', notice: refusal.message, mayHaveLanded: false };
  return { kind: 'editing', field: refusal.field, notice: refusal.field ? undefined : refusal.message };
}

export function transitionRecordSigned(state: RecordSignedState, event: RecordSignedEvent): RecordSignedState {
  const { phase } = state;
  if (state.closed) return state;
  if (event.type === 'close') return recordSignedView(state).pending ? state : { ...state, closed: true };
  if (phase.kind === 'stopped' || phase.kind === 'done') return state;

  switch (event.type) {
    case 'field':
    case 'file': {
      if (phase.kind !== 'editing') return state;
      const name = event.type === 'field' ? event.name : 'file';
      const value = event.type === 'field' ? event.value : event.file;
      return {
        ...state, draft: { ...state.draft, [name]: value },
        phase: phase.field?.name === name ? { ...phase, field: undefined } : phase,
      };
    }
    case 'paper': {
      if (event.paper === 'unverified') {
        if (state.paperUnverified) return state;
        // A preparation that has not sent anything can be restarted once the paper is verified again.
        const heldPhase = phase.kind === 'submitting' && !phase.sent ? { kind: 'editing' as const } : phase;
        return { ...state, phase: heldPhase, paperUnverified: true };
      }
      const { acceptedRevision, packetDigest } = state.acceptance;
      if (event.paper?.acceptedRevision === acceptedRevision && event.paper.packetDigest === packetDigest) {
        return state.paperUnverified ? { ...state, paperUnverified: false } : state;
      }
      const mayHaveLanded = phase.kind === 'unconfirmed' || (phase.kind === 'submitting' && phase.sent);
      return { ...state, phase: { kind: 'stopped', mayHaveLanded } };
    }
    case 'submit':
      return !state.paperUnverified && phase.kind === 'editing' && validDraft(state.draft)
        ? { ...state, phase: { kind: 'submitting', sent: false } } : state;
    case 'dispatched':
      return phase.kind === 'submitting' && !phase.sent ? { ...state, phase: { ...phase, sent: true } } : state;
    case 'preparation-refused':
      return phase.kind === 'submitting' && !phase.sent ? { ...state, phase: afterRefusal(event.refusal) } : state;
    case 'retry':
      return !state.paperUnverified && phase.kind === 'unconfirmed' && !phase.retrying
        ? { ...state, phase: { ...phase, retrying: true } } : state;
    case 'answer': {
      if (!(phase.kind === 'submitting' && phase.sent) && !(phase.kind === 'unconfirmed' && phase.retrying)) return state;
      const { answer, request } = event;
      if (answer.kind === 'signed') return { ...state, phase: { kind: 'done' } };
      if (answer.kind === 'no-answer') {
        return { ...state, phase: { kind: 'unconfirmed', request, retrying: false, notice: answer.message } };
      }
      return { ...state, phase: afterRefusal(answer) };
    }
  }
}

/** The next write can enter the transport only from these two states. */
export function requestedRecordWrite(state: RecordSignedState) {
  const { phase } = state;
  if (state.closed || state.paperUnverified) return null;
  if (phase.kind === 'submitting' && !phase.sent) return { kind: 'submit' } as const;
  if (phase.kind === 'unconfirmed' && phase.retrying) return { kind: 'retry', request: phase.request } as const;
  return null;
}

export const recordSignedStoppedCopy = 'The accepted estimate changed. Close this and open Record signed again.';
export const recordSignedMayHaveLandedCopy = 'The earlier attempt may have been recorded. The contract bar will show it.';

export function recordSignedView({ phase, draft, closed, paperUnverified }: RecordSignedState) {
  const pending = phase.kind === 'submitting' || (phase.kind === 'unconfirmed' && phase.retrying);
  const stopped = phase.kind === 'stopped';
  const lines = 'notice' in phase && phase.notice ? [phase.notice] : [];
  if (stopped) {
    lines.push(recordSignedStoppedCopy);
    if (phase.mayHaveLanded) lines.push(recordSignedMayHaveLandedCopy);
  }
  if (paperUnverified && !closed && !pending && !stopped && phase.kind !== 'done') {
    lines.push('Waiting to verify the accepted paper.');
  }
  return {
    pending, stopped, frozen: closed || phase.kind !== 'editing',
    field: phase.kind === 'editing' ? phase.field : undefined,
    lines,
    dismiss: closed || phase.kind === 'done' ? null : stopped || phase.kind === 'unconfirmed' ? 'Close' : 'Cancel',
    submit: closed ? null : phase.kind === 'unconfirmed' ? 'Retry'
      : phase.kind === 'editing' || phase.kind === 'submitting' ? 'Record signed' : null,
    canSubmit: !closed && !paperUnverified && (phase.kind === 'editing' ? validDraft(draft) : phase.kind === 'unconfirmed' && !pending),
    canClear: !closed && phase.kind === 'editing' && Boolean(draft.file),
  };
}
