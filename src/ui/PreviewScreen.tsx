import { useEffect, useState } from 'react';
import { readEstimateLock, type EstimateLockStatus } from '../draws/http-transport';
import { previewStatusText } from '../jobs/packet';
import { canonicalJson, type LocalRecord } from '../jobs/revision';
import { ViewHead } from '../shell/AppShell';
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
  const [visit, setVisit] = useState<{ lock: EstimateLockStatus | null } | null>(null);
  const [complete, setComplete] = useState(false);
  const [readFailed, setReadFailed] = useState(false);

  useEffect(() => {
    if (!loadRefreshSettled) return;
    let live = true;
    // Revisiting a job can follow an agent write. Wait for the saved copy and lock before choosing the revision.
    void Promise.all([refreshSavedCopy(), readEstimateLock(jobId)]).then(([, lock]) => {
      if (live) setVisit({ lock });
    });
    return () => { live = false; };
  }, [jobId, loadRefreshSettled, refreshSavedCopy]);

  const lock = visit?.lock;
  const revision = lock?.locked ? lock.acceptedRevision : record.baseRevision;
  useEffect(() => {
    if (complete || revision === null) return;
    const step = previewPinStep(record, unsavedEdit, visit !== null, revision);
    if (step === 'wait') return;
    if (step === 'shown') {
      setComplete(true);
      return;
    }
    let live = true;
    const stillCurrent = () => live && isCurrent(record);
    setReadFailed(false);
    void fetchPreviewPin(record, revision, stillCurrent).then((result) => {
      if (!stillCurrent()) return;
      if (result.kind === 'unavailable') setReadFailed(true);
      if (result.kind === 'ready') {
        setComplete(true);
        onPin(result.record);
      }
    });
    return () => { live = false; };
  }, [complete, record, unsavedEdit, visit, revision, isCurrent, onPin]);

  // An offline visit can show an older pin, but that packet cannot be labeled as the accepted revision.
  const pinned = record.pinnedPreview;
  const packet = pinned?.packet;
  const lockLabel = lock?.locked && (!pinned || pinned.revision === lock.acceptedRevision) ? 'Accepted estimate'
    : lock && !lock.locked ? 'Unlocked working copy' : 'Acceptance status unavailable';
  const laterEdits = !lock?.locked && pinned && canonicalJson(record.snapshot) !== canonicalJson(pinned.snapshot);
  const emptyState = readFailed ? 'Preview needs the local API.'
    : lock?.locked && revision === null ? 'The accepted packet is unavailable.'
      : !visit && record.baseRevision !== null ? 'Loading preview…' : previewStatusText(record);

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
      )} actions={packet ? (
        <>
          <span className="segmented" role="group" aria-label="Preview">
            <button type="button" className="button" aria-pressed={view === 'proposal'} onClick={() => onViewChange('proposal')}>Proposal</button>
            <button type="button" className="button" aria-pressed={view === 'contract'} onClick={() => onViewChange('contract')}>Contract</button>
          </span>
          <button type="button" className="button" onClick={() => window.print()}>Print</button>
        </>
      ) : null} />
      <div className="estimate-app preview-shell">
        {packet ? (
          <PacketPreview packet={packet} view={view} estimateStatus={lockLabel} />
        ) : (
          <p className="page-state" data-preview-status="">{emptyState}</p>
        )}
      </div>
    </>
  );
}
