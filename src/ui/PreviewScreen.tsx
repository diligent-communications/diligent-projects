import { useEffect, useRef, useState } from 'react';
import { sampleWordingNotice } from '../billing/wording-fields.ts';
import { readEstimateLock, type EstimateLockStatus } from '../draws/http-transport';
import { previewStatusText } from '../jobs/packet';
import { sameJobSnapshot, type JobSnapshot, type LocalRecord } from '../jobs/revision';
import { ViewHead } from '../shell/AppShell';
import { ContractBar } from './ContractBar';
import { PacketPreview, type PacketView } from './PacketPreview';
import { canFetchPreviewPin, fetchPreviewPin, previewPacketDigest, previewPaperPin, type FetchedPin } from './preview-pin';
import type { RecordDraft } from './record-signed-state';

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

type PreviewVisit = {
  snapshot: JobSnapshot;
  baseRevision: number | null;
  focus: number;
  lock: EstimateLockStatus | null;
  key: number;
};

export function PreviewScreen({
  record, unsavedEdit, loadRefreshSettled, refreshSavedCopy, isCurrent, onPin, view, onViewChange,
}: PreviewProps) {
  const jobId = record.snapshot.jobId;
  const [visit, setVisit] = useState<PreviewVisit | null>(null);
  const [attempt, setAttempt] = useState<{ visit: PreviewVisit; read: FetchedPin } | null>(null);
  const [focus, setFocus] = useState(0);
  const focusVersion = useRef(0);
  const [recordDraft, setRecordDraft] = useState<RecordDraft | null>(null);
  const { baseRevision, snapshot } = record;

  useEffect(() => { setRecordDraft(null); }, [jobId]);

  useEffect(() => {
    const onFocus = () => setFocus(++focusVersion.current);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  useEffect(() => {
    if (!loadRefreshSettled) return;
    let live = true;
    // Refresh the saved copy and lock together before choosing a revision.
    void Promise.all([refreshSavedCopy(), readEstimateLock(jobId)]).then(([, lock]) => {
      if (live) setVisit((previous) => ({ snapshot, baseRevision, focus, lock, key: (previous?.key ?? 0) + 1 }));
    });
    return () => { live = false; };
  }, [jobId, baseRevision, snapshot, focus, loadRefreshSettled, refreshSavedCopy]);

  const currentVisit = loadRefreshSettled && visit?.snapshot === snapshot && visit.baseRevision === baseRevision && visit.focus === focus
    ? visit : null;
  const lock = currentVisit?.lock;
  const revision = lock?.locked ? lock.acceptedRevision : baseRevision;
  const read = attempt?.visit === currentVisit ? attempt?.read : undefined;
  const canRead = canFetchPreviewPin(record, unsavedEdit, currentVisit !== null, revision);
  useEffect(() => {
    if (!currentVisit || !lock || read || revision === null || !canRead) return;
    let live = true;
    const stillCurrent = () => live && currentVisit.focus === focusVersion.current && isCurrent(record);
    // Both online modes read the current paper. An explicit revision would still return history after an unlock.
    const expected = { accepted: lock.locked, digest: lock.locked ? previewPacketDigest(lock.packet) : null };
    void fetchPreviewPin(record, revision, stillCurrent, undefined, expected).then((result) => {
      if (!stillCurrent() || result.kind === 'moved') return;
      setAttempt({ visit: currentVisit, read: result });
      if (result.kind === 'ready') onPin(result.record);
    });
    return () => { live = false; };
  }, [record, currentVisit, lock, revision, read, canRead, isCurrent, onPin]);

  const pinned = previewPaperPin(record, read, lock === null);
  const packet = pinned?.packet;
  const lockLabel = read?.kind === 'changed' ? 'Acceptance changed'
    : lock?.locked ? 'Accepted estimate'
      : lock ? lock.acceptedRevision === null ? 'Not accepted' : 'Unlocked working copy'
        : lock === null ? 'Acceptance status unavailable' : 'Checking acceptance…';
  const laterEdits = !lock?.locked && pinned && !sameJobSnapshot(record.snapshot, pinned.snapshot);
  const digest = previewPacketDigest(packet);
  const sampleContract = view === 'contract' && !digest && packet?.contract?.wording.startsWith(`${sampleWordingNotice}\n`);
  const paperStatus = view === 'contract' && lock?.locked && digest ? `Accepted estimate · ${digest}`
    : view === 'contract' && lock?.locked === false ? 'Not accepted' : lockLabel;
  const emptyState = read?.kind === 'changed' ? 'Acceptance changed. Reopen Preview.'
    : read?.kind === 'unavailable' || (lock === null && baseRevision !== null) ? 'Preview needs the local API.'
      : lock?.locked && revision === null ? 'The accepted packet is unavailable.'
        : revision !== null && (!currentVisit || canRead)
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
          <button type="button" className="button" disabled={!packet || sampleContract} onClick={() => { if (packet && !sampleContract) window.print(); }}>Print</button>
        </>
      )} />
      {view === 'contract' && <ContractBar key={jobId} jobId={jobId} refreshKey={currentVisit?.key ?? 0}
        locked={lock?.locked ?? null} acceptedRevision={lock?.acceptedRevision ?? null}
        paper={packet && lock?.locked ? { acceptedRevision: packet.revision, packetDigest: digest } : null}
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
