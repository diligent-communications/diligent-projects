import { useEffect, useState } from 'react';
import { sampleWordingNotice } from '../billing/wording-fields.ts';
import { readEstimateLock, type EstimateLockStatus } from '../draws/http-transport';
import { previewStatusText, type Packet } from '../jobs/packet';
import { sameJobSnapshot, type LocalRecord } from '../jobs/revision';
import { ViewHead } from '../shell/AppShell';
import { ContractBar } from './ContractBar';
import { PacketPreview, type PacketView } from './PacketPreview';
import { fetchPreviewPin, previewPacketDigest, previewPacketMatches, previewPinStep } from './preview-pin';
import type { RecordDraft, ShownPaper } from './record-signed-state';

type PreviewProps = {
  record: LocalRecord;
  unsavedEdit: boolean;
  loadRefreshSettled: boolean;
  refreshSavedCopy: () => Promise<void>;
  isCurrent: (record: LocalRecord) => boolean;
  onPin: (record: LocalRecord) => void;
  view: PacketView;
  onViewChange: (view: PacketView) => void;
};

export function PreviewScreen({
  record, unsavedEdit, loadRefreshSettled, refreshSavedCopy, isCurrent, onPin, view, onViewChange,
}: PreviewProps) {
  const jobId = record.snapshot.jobId;
  const [visit, setVisit] = useState<{
    jobId: string; lock: EstimateLockStatus | null; key: number; focus: number; snapshot: LocalRecord['snapshot']; baseRevision: number | null;
  } | null>(null);
  const [attempt, setAttempt] = useState<{
    key: number; revision: number; failed: boolean; verifiedPaper: ShownPaper | null; workingPacket: Packet | null;
  } | null>(null);
  const [focus, setFocus] = useState(0);
  const [recordDraft, setRecordDraft] = useState<RecordDraft | null>(null);
  const { baseRevision, snapshot } = record;

  useEffect(() => { setRecordDraft(null); }, [jobId]);

  useEffect(() => {
    const onFocus = () => setFocus((count) => count + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  useEffect(() => {
    if (!loadRefreshSettled) return;
    let live = true;
    // Refresh the saved copy and lock together before choosing a revision.
    void Promise.all([refreshSavedCopy(), readEstimateLock(jobId)]).then(([, lock]) => {
      if (live) setVisit((previous) => ({ jobId, lock, key: (previous?.key ?? 0) + 1, focus, snapshot, baseRevision }));
    });
    return () => { live = false; };
  }, [jobId, baseRevision, snapshot, focus, loadRefreshSettled, refreshSavedCopy]);

  const currentVisit = visit?.jobId === jobId ? visit : null;
  const lock = currentVisit?.lock;
  const visitSettled = loadRefreshSettled && currentVisit?.focus === focus && currentVisit.snapshot === snapshot &&
    currentVisit.baseRevision === baseRevision;
  const signingLock = visitSettled ? lock ?? null : null;
  const revision = lock?.locked ? lock.acceptedRevision : baseRevision;
  const pinned = record.pinnedPreview;
  const working = lock?.locked === false;
  const workingVisitReady = !working || visitSettled;
  const expectedDigest = working ? null : previewPacketDigest(lock?.packet) ?? undefined;
  const wrongPacket = (!!lock?.locked && pinned?.revision !== revision) || !previewPacketMatches(pinned?.packet, expectedDigest);
  const checked = attempt?.key === currentVisit?.key && attempt?.revision === revision;
  useEffect(() => {
    if (!currentVisit || checked || revision === null || !workingVisitReady) return;
    const step = previewPinStep(record, unsavedEdit, true, revision, expectedDigest);
    // Working wording can change without a new estimate revision. Refresh it on each online visit.
    if (step !== 'pin' && !(working && step === 'shown')) return;
    let live = true;
    const stillCurrent = () => live && isCurrent(record);
    void fetchPreviewPin(record, revision, stillCurrent, undefined, working).then((result) => {
      if (!stillCurrent() || result.kind === 'moved') return;
      const packet = result.kind === 'ready' ? result.record.pinnedPreview?.packet : null;
      const failed = !packet || !previewPacketMatches(packet, expectedDigest);
      const packetDigest = previewPacketDigest(packet);
      const verifiedPaper = !failed && result.kind === 'ready' && result.currentAcceptance && lock?.locked &&
        packetDigest === previewPacketDigest(lock.packet) ? { acceptedRevision: revision, packetDigest } : null;
      setAttempt({ key: currentVisit.key, revision, failed, verifiedPaper, workingPacket: working && !failed ? packet : null });
      if (!failed && result.kind === 'ready') onPin(result.record);
    });
    return () => { live = false; };
  }, [record, unsavedEdit, currentVisit, revision, checked, expectedDigest, working, workingVisitReady, lock, isCurrent, onPin]);

  const readFailed = checked && attempt?.failed;
  const packet = wrongPacket || (readFailed && pinned?.revision !== revision) ? null : pinned?.packet;
  const lockLabel = lock?.locked ? 'Accepted estimate'
    : lock ? lock.acceptedRevision === null ? 'Not accepted' : 'Unlocked working copy' : 'Acceptance status unavailable';
  const laterEdits = !lock?.locked && pinned && !sameJobSnapshot(record.snapshot, pinned.snapshot);
  const digest = previewPacketDigest(packet);
  const sampleContract = view === 'contract' && !digest && packet?.contract?.wording.startsWith(`${sampleWordingNotice}\n`);
  const workingProposal = view === 'proposal' && (working || (!lock?.locked && !digest));
  const verifiedWorkingPacket = working && visitSettled && checked && attempt.workingPacket === packet && !unsavedEdit;
  const canPrint = !!packet && !sampleContract && (!workingProposal || verifiedWorkingPacket);
  const paperStatus = view === 'contract' && digest ? `Accepted estimate · ${digest}`
    : view === 'contract' && lock?.locked === false ? 'Not accepted' : lockLabel;
  const emptyState = readFailed || (currentVisit && !lock && baseRevision !== null) ? 'Preview needs the local API.'
    : lock?.locked && revision === null ? 'The accepted packet is unavailable.'
      : revision !== null && (wrongPacket || !currentVisit || previewPinStep(record, unsavedEdit, true, revision) === 'pin')
        ? `Loading preview of revision ${revision}…` : previewStatusText(record);

  return (
    <>
      <ViewHead title="Preview" meta={(
        <>
          <span className="status-word">{lockLabel}</span>
          {packet ? (
            <span data-preview-status="" title={previewStatusText(record)}>
              Saved revision {packet.revision}{laterEdits ? ' · later edits not shown' : ''}
              {workingProposal && !verifiedWorkingPacket ? ' · last verified display' : ''}
            </span>
          ) : null}
        </>
      )} actions={(
        <>
          <span className="segmented" role="group" aria-label="Preview">
            <button type="button" className="button" aria-pressed={view === 'proposal'} onClick={() => onViewChange('proposal')}>Proposal</button>
            <button type="button" className="button" aria-pressed={view === 'contract'} onClick={() => onViewChange('contract')}>Contract</button>
          </span>
          <button type="button" className="button" disabled={!canPrint} onClick={() => {
            if (canPrint && (!workingProposal || isCurrent(record))) window.print();
          }}>Print</button>
        </>
      )} />
      {view === 'contract' && <ContractBar key={jobId} jobId={jobId} refreshKey={currentVisit?.key ?? 0}
        locked={lock?.locked ?? null} acceptedRevision={lock?.acceptedRevision ?? null}
        signingLock={signingLock}
        paper={packet && !working ? { acceptedRevision: packet.revision, packetDigest: digest } : null}
        verifiedPaper={signingLock && checked ? attempt.verifiedPaper : null}
        draft={recordDraft} setDraft={setRecordDraft} />}
      <div className="estimate-app preview-shell">
        {packet ? (
          <PacketPreview packet={packet} view={view} estimateStatus={paperStatus} />
        ) : (
          <p className="page-state" data-preview-status="">{emptyState}</p>
        )}
      </div>
    </>
  );
}
