import { displayDate } from './display-date.ts';
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { showDocument } from '../draws/draws-documents';
import type { EstimateLockStatus } from '../draws/http-transport';
import { readBillDocumentView } from '../draws/vendor-bills';
import { removeStatusItem, setStatusItem } from '../shell/status';
import { changeContract, readContractStanding, readRecordAcceptance, readSignedCopy, type ContractStanding, type RecordAcceptance } from './contract-transport';
import { RecordSignedDialog, type UnconfirmedSigning } from './RecordSignedDialog';
import type { RecordDraft, ShownPaper } from './record-signed-state';

export function contractBarState(standing: ContractStanding) {
  const { status, signings, acceptedRevision, packetDigest } = standing.data;
  switch (status) {
    case 'not_accepted': return { label: 'Not accepted', action: null };
    case 'not_signed': return { label: 'Not signed', action: 'record' } as const;
    case 'needs_signature': {
      const prior = [...signings].reverse().find((signing) => !signing.void);
      return { label: prior ? `Signed revision ${prior.estimateRevision} · needs a new signature`
        : 'Needs a new signature', action: 'record' } as const;
    }
    case 'signed_copy_pending':
    case 'signed_copy_attached': {
      const signing = signings.find((item) => !item.void && (packetDigest !== null && item.packetDigest !== null
        ? item.packetDigest === packetDigest : item.estimateRevision === acceptedRevision));
      if (!signing) return { label: 'Signing unavailable', action: null };
      const attached = status === 'signed_copy_attached';
      return {
        label: `Signed by ${signing.signedBy} · ${displayDate(signing.signedOn)} · ${attached ? 'signed copy attached' : 'copy pending'}`,
        action: attached ? 'open' as const : 'attach' as const,
        signing,
      };
    }
  }
}

type Confirmation = { kind: 'record' | 'void'; standing: ContractStanding };

export function activeContractConfirmation(confirm: Confirmation | null, current: ContractStanding | null) {
  if (!confirm || !current) return null;
  const opened = confirm.standing;
  if (opened.jobId !== current.jobId || opened.revision !== current.revision ||
      opened.data.acceptedRevision !== current.data.acceptedRevision || opened.data.packetDigest !== current.data.packetDigest) return null;
  const state = contractBarState(current);
  return (confirm.kind === 'record' ? state.action === 'record' : Boolean(state.signing)) ? confirm : null;
}

export function ContractBar({ jobId, refreshKey, locked, acceptedRevision, signingLock, paper, verifiedPaper, draft, setDraft }: {
  jobId: string; refreshKey: number; locked: boolean | null; acceptedRevision: number | null;
  paper: ShownPaper | null;
  verifiedPaper: ShownPaper | null;
  signingLock: EstimateLockStatus | null;
  draft: RecordDraft | null;
  setDraft: Dispatch<SetStateAction<RecordDraft | null>>;
}) {
  const [read, setRead] = useState<{ key: number; standing: ContractStanding | null } | null>(null);
  const [reload, setReload] = useState(0);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [recording, setRecording] = useState<RecordAcceptance | null>(null);
  const unconfirmed = useRef<UnconfirmedSigning | undefined>(undefined);
  const opener = useRef<HTMLButtonElement>(null);
  const alive = useRef(false);
  const working = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; removeStatusItem('contract'); };
  }, []);

  useEffect(() => {
    let live = true;
    void readContractStanding(jobId).then((result) => {
      if (!live) return;
      const standing = result.ok ? result.value : null;
      setRead({ key: refreshKey, standing });
      setConfirm((opened) => activeContractConfirmation(opened, standing));
      const attempt = unconfirmed.current;
      if (attempt && standing?.data.signings.some((signing) => signing.requestId === attempt.requestId)) {
        unconfirmed.current = undefined;
        setDraft((held) => held === attempt.draft ? null : held);
      }
    });
    return () => { live = false; };
  }, [jobId, refreshKey, reload, setDraft]);

  useEffect(() => {
    if (problem) {
      setStatusItem({ key: 'contract', name: 'Contract', short: 'Check status', detail: problem, tone: 'attention', state: 'attention' });
    } else {
      removeStatusItem('contract');
    }
  }, [problem]);

  const saved = read?.standing;
  const current = locked && saved?.jobId === jobId && saved.data.acceptedRevision === acceptedRevision ? saved : null;
  const state = current ? contractBarState(current) : null;
  const form = activeContractConfirmation(confirm, current);

  function openVoid() {
    if (!current) return;
    setReason('');
    setProblem('');
    setConfirm({ kind: 'void', standing: current });
  }

  async function openRecord() {
    if (state?.action !== 'record' || recording || working.current) return;
    working.current = true;
    setBusy(true);
    setProblem('');
    const result = await readRecordAcceptance(jobId);
    if (!alive.current) return;
    working.current = false;
    setBusy(false);
    if (result.ok) setRecording(result.value);
    else setProblem(result.message);
  }

  function refreshStanding() {
    setRead(null);
    setReload((count) => count + 1);
  }

  async function save(change: Parameters<typeof changeContract>[1], target: ContractStanding | undefined) {
    if (!target || working.current) return;
    working.current = true;
    setBusy(true);
    setProblem('');
    const result = await changeContract(target, change);
    if (!alive.current) return;
    working.current = false;
    setBusy(false);
    setConfirm(null);
    if (!result.ok) setProblem(result.message);
    refreshStanding();
  }

  async function openCopy() {
    if (!current || !state?.signing || working.current) return;
    const signing = state.signing;
    working.current = true;
    setBusy(true);
    setProblem('');
    const result = await readSignedCopy(current.jobId, signing);
    if (!alive.current) return;
    working.current = false;
    setBusy(false);
    if (!result.ok) {
      setProblem(result.message);
      return;
    }
    const { fileName, mode, blobType } = readBillDocumentView(signing.document, result.value);
    showDocument(result.value.bytes, fileName, mode, blobType);
  }

  const label = locked === false ? 'Not accepted' : state?.label ?? (read?.key !== refreshKey ? 'Checking contract…' : 'Contract status unavailable');
  return (
    <section className="contract-bar no-print" aria-label="Contract signing">
      <div className="contract-bar-row">
        <span className="status-word" role="status">{label}</span>
        <div className="contract-bar-actions">
          {state?.action === 'record' && <button ref={opener} type="button" className="button" disabled={busy || !!form} onClick={() => void openRecord()}>Record signed</button>}
          {state?.action === 'attach' && <label className="button contract-file-action">
            Attach signed copy
            <input type="file" aria-label="Attach signed copy" disabled={busy || !!form} onChange={(event) => {
              const chosen = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (chosen) void save({ kind: 'attach', file: chosen }, current ?? undefined);
            }} />
          </label>}
          {state?.action === 'open' && <button type="button" className="button" disabled={busy || !!form} onClick={() => void openCopy()}>Open</button>}
          {state?.signing && <button type="button" className="button" disabled={busy || !!form} onClick={openVoid}>Void signing…</button>}
        </div>
      </div>
      {form?.kind === 'void' && (
        <div className="confirm-panel" role="group" aria-label="Void signing">
          <label>Reason<input className="input" value={reason} maxLength={300} onChange={(event) => setReason(event.target.value)} /></label>
          <button type="button" className="button" disabled={busy || !reason.trim()} onClick={() => void save({ kind: 'void', reason }, form.standing)}>
            Void signing
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => setConfirm(null)}>Cancel</button>
        </div>
      )}
      {recording && <RecordSignedDialog acceptance={recording} lock={signingLock} paper={paper} verifiedPaper={verifiedPaper} initialDraft={draft} returnFocusRef={opener} onDraftChange={setDraft} onClose={(attempt) => {
        if (attempt) unconfirmed.current = attempt;
        setRecording(null);
        refreshStanding();
      }} onRecorded={(signed, closed) => {
        setDraft((held) => held === signed ? null : held);
        if (closed && alive.current) refreshStanding();
      }} />}
    </section>
  );
}
