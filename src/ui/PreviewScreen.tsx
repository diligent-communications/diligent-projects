import { useEffect, useState } from 'react';
import { readEstimateLock, type EstimateLockStatus } from '../draws/http-transport';
import { previewStatusText } from '../jobs/packet';
import { canonicalJson, type LocalRecord } from '../jobs/revision';
import { ViewHead } from '../shell/AppShell';
import { ContractBar } from './ContractBar';
import { contractPacketDigest } from './ContractPaper';
import { PacketPreview, type PacketView } from './PacketPreview';
import { fetchPreviewPin, previewPinStep } from './preview-pin';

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
  const [visit, setVisit] = useState<{ jobId: string; lock: EstimateLockStatus | null; key: number } | null>(null);
  const [attempt, setAttempt] = useState<{ key: number; revision: number; failed: boolean } | null>(null);
  const [focus, setFocus] = useState(0);
  const { baseRevision, snapshot } = record;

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
      if (live) setVisit((previous) => ({ jobId, lock, key: (previous?.key ?? 0) + 1 }));
    });
    return () => { live = false; };
  }, [jobId, baseRevision, snapshot, focus, loadRefreshSettled, refreshSavedCopy]);

  const currentVisit = visit?.jobId === jobId ? visit : null;
  const lock = currentVisit?.lock;
  const revision = lock?.locked ? lock.acceptedRevision : baseRevision;
  const pinned = record.pinnedPreview;
  const pinDigest = contractPacketDigest(pinned?.packet);
  const lockDigest = contractPacketDigest(lock?.packet);
  const wrongPacket = !!lock && (lock.locked ? pinned?.revision !== revision || (!!lockDigest && pinDigest !== lockDigest)
    : pinDigest !== null);
  const checked = attempt?.key === currentVisit?.key && attempt?.revision === revision;
  useEffect(() => {
    if (!currentVisit || checked || revision === null) return;
    const step = previewPinStep(record, unsavedEdit, true, revision);
    if (step === 'wait' || (step === 'shown' && !wrongPacket)) return;
    let live = true;
    const stillCurrent = () => live && isCurrent(record);
    void fetchPreviewPin(record, revision, stillCurrent).then((result) => {
      if (!stillCurrent() || result.kind === 'moved') return;
      const packet = result.kind === 'ready' ? result.record.pinnedPreview?.packet : null;
      const digest = contractPacketDigest(packet);
      const failed = !packet || (lockDigest !== null && digest !== lockDigest) || (lock?.locked === false && digest !== null);
      setAttempt({ key: currentVisit.key, revision, failed });
      if (!failed && result.kind === 'ready') onPin(result.record);
    });
    return () => { live = false; };
  }, [record, unsavedEdit, currentVisit, revision, checked, wrongPacket, lockDigest, lock, isCurrent, onPin]);

  const readFailed = checked && attempt?.failed;
  const packet = wrongPacket || (readFailed && pinned?.revision !== revision) ? null : pinned?.packet;
  const lockLabel = lock?.locked ? 'Accepted estimate'
    : lock ? lock.acceptedRevision === null ? 'Not accepted' : 'Unlocked working copy' : 'Acceptance status unavailable';
  const laterEdits = !lock?.locked && pinned && canonicalJson(record.snapshot) !== canonicalJson(pinned.snapshot);
  const digest = contractPacketDigest(packet);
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
            </span>
          ) : null}
        </>
      )} actions={(
        <>
          <span className="segmented" role="group" aria-label="Preview">
            <button type="button" className="button" aria-pressed={view === 'proposal'} onClick={() => onViewChange('proposal')}>Proposal</button>
            <button type="button" className="button" aria-pressed={view === 'contract'} onClick={() => onViewChange('contract')}>Contract</button>
          </span>
          <button type="button" className="button" disabled={!packet} onClick={() => window.print()}>Print</button>
        </>
      )} />
      {view === 'contract' && <ContractBar key={jobId} jobId={jobId} refreshKey={currentVisit?.key ?? 0}
        locked={lock?.locked ?? null} acceptedRevision={lock?.acceptedRevision ?? null} />}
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
