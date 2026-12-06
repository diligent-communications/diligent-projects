import { useEffect, useState } from 'react';
import { ContractPaperPreview, downloadContractPdf } from '../documents/ContractPaperPreview';
import { downloadProposalPdf, ProposalPaperPreview } from '../documents/ProposalPaperPreview';
import { readEstimateLock, type EstimateLockStatus } from '../draws/http-transport';
import { jobHref, type AcceptedPaperSelection } from '../shell/routes';
import { ViewHead } from '../shell/AppShell';
import { AcceptanceSelect } from './AcceptanceSelect';
import {
  findAcceptance, historicalFileName, historicalMessage, isCurrentAcceptance, readHistoricalPaper, shortDigest,
  type HistoricalPaperState,
} from './historical-paper';
import type { PacketView } from './PacketPreview';
import type { ContractPaperPreviewFile, EstimatePaperPreviewFile } from './preview-read';

type Loaded<T> = { key: string; value: T };

/**
 * An address that names an earlier acceptance but is incomplete or malformed. It shows that in place, with the way back to
 * the plain Preview, and reads no paper at all, so the current paper is never offered as its result.
 */
export function HistoricalLinkUnavailable({ jobId }: { jobId: string }) {
  return (
    <>
      <ViewHead title="Preview" meta={<span className="status-word">Earlier acceptance</span>} actions={(
        <>
          <a className="button" href={jobHref(jobId, 'preview')} data-historical-back="">Back to Preview</a>
          <button type="button" className="button" disabled>Download PDF</button>
        </>
      )} />
      <div className="estimate-app preview-shell">
        <p className="alert-strip is-danger" role="alert" data-preview-error="" data-historical-error="">{historicalMessage.invalidLink()}</p>
      </div>
    </>
  );
}

/**
 * Preview of one earlier acceptance's kept proposal and contract. Read-only: it reads the frozen papers the host kept for
 * exactly this revision and packet digest, shows what it could not verify in place, and has no Keep, Record signed or
 * Print. The normal Preview, which shows the newest acceptance, is one choice away and is where Back returns.
 */
export function HistoricalPapers({ jobId, selection, view, onViewChange }: {
  jobId: string;
  selection: AcceptedPaperSelection;
  view: PacketView;
  onViewChange: (view: PacketView) => void;
}) {
  const [lockRead, setLockRead] = useState<Loaded<EstimateLockStatus | null> | null>(null);
  const [paperRead, setPaperRead] = useState<Loaded<HistoricalPaperState> | null>(null);
  const selectionKey = `${jobId}:${selection.revision}:${selection.packetDigest}`;
  const paperKey = `${selectionKey}:${view}`;

  useEffect(() => {
    let live = true;
    void readEstimateLock(jobId).then((lock) => { if (live) setLockRead({ key: selectionKey, value: lock }); });
    return () => { live = false; };
  }, [jobId, selectionKey]);

  useEffect(() => {
    let live = true;
    void readHistoricalPaper(jobId, view, selection).then((state) => { if (live) setPaperRead({ key: paperKey, value: state }); });
    return () => { live = false; };
  }, [jobId, view, selection, paperKey]);

  const lock = lockRead?.key === selectionKey ? lockRead.value : null;
  const lockChecked = lockRead?.key === selectionKey;
  const acceptance = findAcceptance(lock, selection);
  const state = paperRead?.key === paperKey ? paperRead.value : null;
  const current = isCurrentAcceptance(lock, selection);
  const unknown = lockChecked && lock !== null && !acceptance;
  const shown = unknown ? null : state;
  const ready = shown?.kind === 'ready' ? shown.file : null;
  const message = unknown ? historicalMessage.unknown()
    : shown && shown.kind !== 'ready' ? shown.message
      : lockChecked && !lock ? historicalMessage.unavailable() : null;

  function download() {
    if (!ready) return;
    const file = { ...ready, fileName: historicalFileName(ready.fileName, selection) };
    if (view === 'proposal') downloadProposalPdf(file);
    else downloadContractPdf(file);
  }

  return (
    <>
      <ViewHead title="Preview" meta={(
        <>
          <span className="status-word">{current ? 'Current acceptance' : 'Earlier acceptance'}</span>
          <span data-preview-status="" data-historical-acceptance="">
            Revision {selection.revision} · packet {shortDigest(selection.packetDigest)}
          </span>
        </>
      )} actions={(
        <>
          <AcceptanceSelect jobId={jobId} lock={lock} selected={selection} />
          <span className="segmented" role="group" aria-label="Preview">
            <button type="button" className="button" aria-pressed={view === 'proposal'} onClick={() => onViewChange('proposal')}>Proposal</button>
            <button type="button" className="button" aria-pressed={view === 'contract'} onClick={() => onViewChange('contract')}>Contract</button>
          </span>
          <button type="button" className="button" disabled={!ready} onClick={download}>Download PDF</button>
        </>
      )} />
      <div className="estimate-app preview-shell">
        {message ? (
          <p className="alert-strip is-danger" role="alert" data-preview-error="" data-historical-error="">{message}</p>
        ) : ready ? (
          <div className="draws-paper">
            {view === 'proposal' ? (
              <div data-proposal-preview="" data-preview-revision={String(ready.revision)} data-kept-proposal-sha256={ready.sha256}
                data-packet-digest={selection.packetDigest}>
                <ProposalPaperPreview paper={(ready as EstimatePaperPreviewFile).preview} />
              </div>
            ) : (
              <div data-contract-preview="" data-contract-kept="true" data-preview-revision={String(ready.revision)}
                data-kept-contract-sha256={ready.sha256} data-kept-proposal-sha256={(ready as ContractPaperPreviewFile).proposalSha256}
                data-packet-digest={selection.packetDigest}>
                <ContractPaperPreview paper={(ready as ContractPaperPreviewFile).preview} />
              </div>
            )}
          </div>
        ) : (
          <p className="page-state" role="status" data-preview-status="">Loading revision {selection.revision}…</p>
        )}
      </div>
    </>
  );
}
