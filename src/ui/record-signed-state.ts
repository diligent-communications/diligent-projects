import type { RecordAcceptance, RecordSignedRequest } from './contract-transport.ts';

export type RecordDraft = { signedBy: string; signedOn: string; file?: File };
export type ShownPaper = Pick<RecordAcceptance, 'acceptedRevision' | 'packetDigest' | 'contractPaperSha256'>;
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
  checkingPaper: boolean;
  closed: boolean;
};

export type RecordSignedEvent =
  | { type: 'field'; name: 'signedBy' | 'signedOn'; value: string }
  | { type: 'file'; file?: File }
  | { type: 'paper'; paper: ShownPaper | null }
  | { type: 'checking-paper' }
  | { type: 'submit' }
  | { type: 'dispatched' }
  | { type: 'preparation-refused'; refusal: WriteRefusal }
  | { type: 'answer'; answer: WriteAnswer; request: RecordSignedRequest }
  | { type: 'retry' }
  | { type: 'close' };

const stopCodes = new Set([
  'stale_base_revision', 'estimate_revision_changed', 'estimate_not_accepted', 'estimate_unlocked',
  'contract_already_signed', 'carried_billing_held', 'request_id_reused', 'paper_file_damaged',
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
  acceptance: RecordAcceptance, paper: ShownPaper | null, requestId: string, draft?: RecordDraft | null,
): RecordSignedState {
  return transitionRecordSigned({
    acceptance, draft: draft ?? { signedBy: '', signedOn: '' }, requestId, phase: { kind: 'editing' }, checkingPaper: false, closed: false,
  }, { type: 'paper', paper });
}

export function sameShownPaper(first: ShownPaper, second: ShownPaper | null) {
  return second !== null
    && first.acceptedRevision === second.acceptedRevision
    && first.packetDigest === second.packetDigest
    && (first.contractPaperSha256 ?? null) === (second.contractPaperSha256 ?? null);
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
    case 'checking-paper':
      if (state.checkingPaper) return state;
      // Preparation can be interrupted without any write. Keep processing an answer to a POST already sent.
      return { ...state, checkingPaper: true, phase: phase.kind === 'submitting' && !phase.sent ? { kind: 'editing' } : phase };
    case 'paper': {
      if (sameShownPaper(state.acceptance, event.paper)) return state.checkingPaper ? { ...state, checkingPaper: false } : state;
      const mayHaveLanded = phase.kind === 'unconfirmed' || (phase.kind === 'submitting' && phase.sent);
      return { ...state, phase: { kind: 'stopped', mayHaveLanded } };
    }
    case 'submit':
      return !state.checkingPaper && phase.kind === 'editing' && validDraft(state.draft)
        ? { ...state, phase: { kind: 'submitting', sent: false } } : state;
    case 'dispatched':
      return phase.kind === 'submitting' && !phase.sent ? { ...state, phase: { ...phase, sent: true } } : state;
    case 'preparation-refused':
      return phase.kind === 'submitting' && !phase.sent ? { ...state, phase: afterRefusal(event.refusal) } : state;
    case 'retry':
      return !state.checkingPaper && phase.kind === 'unconfirmed' && !phase.retrying ? { ...state, phase: { ...phase, retrying: true } } : state;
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
  if (state.closed) return null;
  if (phase.kind === 'submitting' && !phase.sent) return { kind: 'submit' } as const;
  if (phase.kind === 'unconfirmed' && phase.retrying) return { kind: 'retry', request: phase.request } as const;
  return null;
}

export const recordSignedStoppedCopy = 'The accepted estimate changed. Close this and open Record signed again.';
export const recordSignedMayHaveLandedCopy = 'The earlier attempt may have been recorded. The contract bar will show it.';

export function recordSignedView({ phase, draft, checkingPaper, closed }: RecordSignedState) {
  const pending = phase.kind === 'submitting' || (phase.kind === 'unconfirmed' && phase.retrying);
  const stopped = phase.kind === 'stopped';
  const lines = 'notice' in phase && phase.notice ? [phase.notice] : [];
  if (stopped) {
    lines.push(recordSignedStoppedCopy);
    if (phase.mayHaveLanded) lines.push(recordSignedMayHaveLandedCopy);
  }
  if (checkingPaper && !pending && (phase.kind === 'editing' || phase.kind === 'unconfirmed')) {
    lines.push('Waiting to verify the accepted paper.');
  }
  return {
    pending, stopped, frozen: closed || phase.kind !== 'editing',
    field: phase.kind === 'editing' ? phase.field : undefined,
    lines,
    dismiss: closed || phase.kind === 'done' ? null : stopped || phase.kind === 'unconfirmed' ? 'Close' : 'Cancel',
    submit: closed ? null : phase.kind === 'unconfirmed' ? 'Retry'
      : phase.kind === 'editing' || phase.kind === 'submitting' ? 'Record signed' : null,
    canSubmit: !closed && !checkingPaper && (phase.kind === 'editing' ? validDraft(draft) : phase.kind === 'unconfirmed' && !pending),
    canClear: !closed && phase.kind === 'editing' && Boolean(draft.file),
  };
}
