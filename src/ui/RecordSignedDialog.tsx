import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { EstimateLockStatus } from '../draws/http-transport';
import { contractorChargeLabel } from '../jobs/packet';
import { FormDialog } from '../shell/FormDialog';
import { prepareRecordSigned, sendRecordSigned, type RecordAcceptance } from './contract-transport';
import { readCurrentSigningPaper } from './preview-read';
import {
  openRecordSigned, recordSignedAnswer, recordSignedRefusal, recordSignedView, requestedRecordWrite, sameShownPaper, transitionRecordSigned,
  type RecordDraft, type RecordSignedEvent, type RecordSignedState, type ShownPaper,
} from './record-signed-state';
import './record-signed-dialog.css';

export function acceptanceLine({ acceptedRevision, amountCents, projectName }: RecordAcceptance) {
  const parts = [`Accepted revision ${acceptedRevision}`];
  if (amountCents != null) parts.push(contractorChargeLabel(amountCents));
  if (projectName?.trim()) parts.push(projectName.trim());
  return parts.join(' · ');
}

type Dispatch = (event: RecordSignedEvent) => RecordSignedState;

/** File preparation can yield. Recheck the same live attempt before entering the transport. */
export async function runRecordSignedWrite(
  event: { type: 'submit' | 'retry' }, read: () => RecordSignedState | null, dispatch: Dispatch, fetcher?: typeof fetch,
) {
  const before = read();
  if (!before) return;
  const started = dispatch(event);
  if (started === before) return;
  const write = requestedRecordWrite(started);
  if (!write) return;

  let request;
  if (write.kind === 'submit') {
    const prepared = await prepareRecordSigned(started.acceptance, started.requestId, started.draft);
    if (read() !== started) return;
    if (!prepared.ok) {
      dispatch({ type: 'preparation-refused', refusal: recordSignedRefusal(prepared.code, prepared.message) });
      return;
    }
    request = prepared.value;
    dispatch({ type: 'dispatched' });
  } else {
    request = write.request;
  }
  const answer = recordSignedAnswer(await sendRecordSigned(request, fetcher));
  dispatch({ type: 'answer', answer, request });
  return { answer, draft: started.draft };
}

export function RecordSignedForm({ state, dispatch, onClose, onWrite }: {
  state: RecordSignedState;
  dispatch: Dispatch;
  onClose: () => void;
  onWrite: (event: { type: 'submit' | 'retry' }) => void;
}) {
  const nameId = useId();
  const dateId = useId();
  const fileId = useId();
  const { draft } = state;
  const { pending, stopped, frozen, field, lines, dismiss, submit, canSubmit, canClear } = recordSignedView(state);
  const error = (name: keyof RecordDraft, id: string) => field?.name === name
    ? <span className="field-error" id={id} role="alert">{field.message}</span> : null;
  return (
    <FormDialog title="Record signed" className="record-signed-dialog" pending={pending} onClose={onClose}
      onSubmit={() => {
        // Enter submits this form. Only the Record signed button records a signing.
      }}
      actions={<>
        {lines.map((line) => <p className="dialog-footer" role="status" key={line}>{line}</p>)}
        <div className="record-signed-actions">
          {dismiss && <button type="button" className="button" disabled={pending} onClick={onClose}>{dismiss}</button>}
          {submit === 'Retry' && <button type="button" className="button button-main" disabled={!canSubmit}
            onClick={() => onWrite({ type: 'retry' })}>Retry</button>}
          {submit === 'Record signed' && <button type="button" className="button button-main" disabled={!canSubmit}
            onClick={() => { if (submit === 'Record signed' && canSubmit) onWrite({ type: 'submit' }); }}>Record signed</button>}
        </div>
      </>}>
      <div className="record-signed-body">
        <p className="record-signed-acceptance" data-acceptance="">{acceptanceLine(state.acceptance)}</p>
        <label className="helper-field">
          Signed by
          <input className="input" value={draft.signedBy} maxLength={200} autoFocus autoComplete="off"
            aria-required="true" readOnly={frozen} disabled={stopped} aria-invalid={field?.name === 'signedBy' || undefined}
            aria-describedby={field?.name === 'signedBy' ? nameId : undefined}
            onChange={(event) => dispatch({ type: 'field', name: 'signedBy', value: event.target.value })} />
          {error('signedBy', nameId)}
        </label>
        <label className="helper-field">
          Signed on
          <input className="input" type="date" value={draft.signedOn} aria-required="true" readOnly={frozen} disabled={stopped}
            aria-invalid={field?.name === 'signedOn' || undefined} aria-describedby={field?.name === 'signedOn' ? dateId : undefined}
            onChange={(event) => dispatch({ type: 'field', name: 'signedOn', value: event.target.value })} />
          {error('signedOn', dateId)}
        </label>
        <label className="helper-field">
          Signed copy
          <input key={draft.file ? `${draft.file.name}:${draft.file.size}` : 'none'} className="input" type="file" disabled={frozen}
            aria-invalid={field?.name === 'file' || undefined} aria-describedby={field?.name === 'file' ? fileId : undefined}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) dispatch({ type: 'file', file });
            }} />
          {draft.file ? <span className="record-signed-file">{draft.file.name}</span> : null}
          {error('file', fileId)}
        </label>
        {draft.file ? <button type="button" className="button record-signed-clear" disabled={!canClear}
          onClick={() => dispatch({ type: 'file' })}>Clear signed copy</button> : null}
      </div>
    </FormDialog>
  );
}

export type UnconfirmedSigning = { requestId: string; draft: RecordDraft };

export function RecordSignedDialog({ acceptance, lock, paper, verifiedPaper, initialDraft, onDraftChange, onClose, onRecorded, returnFocusRef }: {
  acceptance: RecordAcceptance;
  lock: EstimateLockStatus | null;
  paper: ShownPaper | null;
  verifiedPaper: ShownPaper | null;
  initialDraft: RecordDraft | null;
  onDraftChange: (draft: RecordDraft) => void;
  onClose: (attempt?: UnconfirmedSigning) => void;
  onRecorded: (draft: RecordDraft, closed: boolean) => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const [state, setState] = useState(() => transitionRecordSigned(
    openRecordSigned(acceptance, acceptance, crypto.randomUUID(), initialDraft), { type: 'checking-paper' },
  ));
  const [verified, setVerified] = useState<{ lock: EstimateLockStatus; paper: ShownPaper } | null>(null);
  // The rendered snapshot may lag an event. POST decisions use the synchronously reduced state.
  const current = useRef(state);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    const held = dispatch({ type: 'checking-paper' });
    if (!lock || held.closed || held.phase.kind === 'stopped' || held.phase.kind === 'done') return;
    if (lock.locked === false) {
      dispatch({ type: 'paper', paper: null });
      return;
    }
    if (lock.acceptedRevision == null) return;
    const expectedContractSha = acceptance.contractPaperSha256 ?? null;
    const lockedPaper: ShownPaper = {
      acceptedRevision: lock.acceptedRevision,
      packetDigest: lock.packet?.digest ?? null,
      ...(expectedContractSha || lock.contractPaper?.sha256 ? { contractPaperSha256: lock.contractPaper?.sha256 ?? null } : {}),
    };
    let live = true;
    void readCurrentSigningPaper(acceptance.jobId, expectedContractSha).then((result) => {
      if (!live || !result) return;
      if (result.kind === 'working' || !sameShownPaper(lockedPaper, result.paper)) {
        // The current paper moved between the lock and Preview reads.
        dispatch({ type: 'paper', paper: null });
      } else if (!sameShownPaper(acceptance, result.paper)) {
        // Both reads verified a different accepted paper from the one opened for signing.
        dispatch({ type: 'paper', paper: result.paper });
      } else {
        setVerified({ lock, paper: result.paper });
      }
    });
    return () => { live = false; };
  }, [lock, acceptance]);

  useLayoutEffect(() => {
    if (verifiedPaper && !sameShownPaper(acceptance, verifiedPaper)) {
      dispatch({ type: 'paper', paper: verifiedPaper });
    } else if (lock && verified?.lock === lock && sameShownPaper(verified.paper, paper)) {
      dispatch({ type: 'paper', paper });
    } else {
      dispatch({ type: 'checking-paper' });
    }
  });

  function dispatch(event: RecordSignedEvent) {
    const previous = current.current;
    if (!mounted.current) return previous;
    const next = transitionRecordSigned(previous, event);
    if (next !== previous) {
      current.current = next;
      setState(next);
      if (next.draft !== previous.draft) onDraftChange(next.draft);
    }
    return next;
  }

  function close() {
    const previous = current.current;
    const next = dispatch({ type: 'close' });
    if (next === previous) return;
    const { phase, requestId, draft } = next;
    const uncertain = phase.kind === 'unconfirmed' || (phase.kind === 'stopped' && phase.mayHaveLanded);
    onClose(uncertain ? { requestId, draft } : undefined);
    const node = returnFocusRef.current;
    queueMicrotask(() => node?.focus());
  }

  async function write(event: { type: 'submit' | 'retry' }) {
    const result = await runRecordSignedWrite(event, () => mounted.current ? current.current : null, dispatch);
    if (result?.answer.kind !== 'signed') return;
    onRecorded(result.draft, current.current.closed || !mounted.current);
    if (current.current.phase.kind === 'done') close();
  }

  return <RecordSignedForm state={state} dispatch={dispatch} onClose={close} onWrite={(event) => { void write(event); }} />;
}
