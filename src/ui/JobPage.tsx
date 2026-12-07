import type { MouseEvent, ReactNode } from 'react';
import { sheetMoney } from '../draws/DrawHelperPanel';
import type { DrawsStanding } from '../draws/http-transport';
import { operativeContractLabel, ownerContractAmounts, ownerContractLabel, workingDrawAllocationLabel } from '../draws/owner-items.ts';
import type { JobListEntry } from '../jobs/list';
import { maxDetailLength, maxJobNotesLength } from '../jobs/limits';
import type { JobDocument, JobSnapshot, LocalRecord } from '../jobs/revision';
import { detailsReady } from '../jobs/packet';
import { jobHref } from '../shell/routes';
import { displayDate } from './display-date';
import { jobMoney, type JobScheduleFacts } from './job-facts';
import { stageText } from './jobs-list';

export type JobDetail = 'customerName' | 'customerEmail' | 'customerPhone' | 'siteLabel' | 'notes';
export type DocumentPreview = { name: string; text?: string; url?: string; mediaType?: string; missing?: boolean };

export function inlinePreview(mediaType: string): 'text' | 'image' | 'download' {
  if (mediaType === 'image/svg+xml' || mediaType === 'text/html' || mediaType === 'application/xhtml+xml' || mediaType === 'text/xml' || mediaType === 'application/xml') return 'download';
  if (mediaType.startsWith('image/')) return 'image';
  if (mediaType === 'text/plain' || mediaType === 'application/json') return 'text';
  return 'download';
}

function documentPlace(record: LocalRecord, documentId: string) {
  const local = record.documentLocal?.[documentId] === true;
  const state = record.documentSync[documentId];
  if (local && state === 'server') return 'In this browser and the local API';
  if (state === 'server') return 'On the local API';
  if (state === 'missing') return 'Not in this browser';
  return 'In this browser';
}

const money = (cents: number | null | undefined) => cents == null ? 'Unavailable' : sheetMoney(cents);

function Fact({ label, href, onClick, disabled, children }: {
  label: string;
  href: string;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return <a className="job-fact" href={href} onClick={onClick} aria-disabled={disabled || undefined}>
    <span>{label}</span><strong>{children}</strong>
  </a>;
}

function JobFacts({ snapshot, standing, stage, contractStage, schedule, onStart }: {
  snapshot: JobSnapshot;
  standing: DrawsStanding | null;
  stage: JobListEntry['stage'];
  contractStage?: JobListEntry['contractStage'];
  schedule: JobScheduleFacts;
  onStart: () => void;
}) {
  const { jobId } = snapshot;
  const estimateHref = jobHref(jobId, 'estimate');
  const drawsHref = jobHref(jobId, 'draws');
  const figures = jobMoney(snapshot, standing, stage === 'warranty' ? contractStage ?? null : stage);
  const contract = figures.kind === 'contract';
  const summary = contract ? figures.summary : null;
  const book = standing?.kind === 'accepted' ? standing.state.book : null;
  const ownerAmounts = book?.ownerItemAdjustments?.length ? ownerContractAmounts(book) : null;
  const status = typeof schedule === 'object' ? schedule : null;
  const next = status?.next;
  const held = Boolean(summary && 'billingHeld' in summary);
  return <nav className="job-facts no-print" aria-label="Job facts">
    <Fact label="Stage" href={contract ? drawsHref : estimateHref}>{held && stage === 'accepted' ? 'Historic estimate · held' : stageText(stage) ?? 'Unavailable'}</Fact>
    {contract ? <>
      {ownerAmounts && <>
        <Fact label={ownerContractLabel(ownerAmounts.basis)} href={jobHref(jobId, 'preview')}>{money(ownerAmounts.signedCents)}</Fact>
        <Fact label={operativeContractLabel} href={drawsHref}>{money(ownerAmounts.operativeCents)}</Fact>
      </>}
      {summary && 'billingHeld' in summary ? <>
        <Fact label="Billing" href={drawsHref}>Held</Fact>
        <Fact label="Billed to date" href={drawsHref}>{money(summary.billedCents)}</Fact>
      </> : <>
        <Fact label={ownerAmounts ? workingDrawAllocationLabel : 'Contract'} href={drawsHref}>{money(summary?.contractCents)}</Fact>
        <Fact label="Billed" href={drawsHref}>{money(summary?.billedCents)}
          {summary?.contractCents != null && summary.contractCents > 0 ? ` (${Math.round(summary.billedCents / summary.contractCents * 100)}%)` : ''}
        </Fact>
        <Fact label="Left" href={drawsHref}>{money(summary?.leftCents)}</Fact>
      </>}
    </> : <Fact label="Estimate" href={estimateHref} disabled={figures.kind === 'no-estimate' && !detailsReady(snapshot)}
      onClick={figures.kind === 'no-estimate' ? (event) => {
        event.preventDefault();
        onStart();
      } : undefined}>
      {figures.kind === 'no-estimate' ? 'No estimate yet'
        : figures.kind === 'estimate' ? <>{money(figures.cents)}{figures.partial ? ' partial' : ''}</>
          : 'Loading…'}
    </Fact>}
    <Fact label="Next task" href={jobHref(jobId, 'schedule')}>
      {next ? [next.name, displayDate(next.start, 'header'), next.assignedContact || 'Unassigned',
        next.confirmed ? 'Confirmed' : 'Tentative'].join(' · ')
        : schedule === null ? 'No schedule yet' : schedule === 'loading' ? 'Loading…'
          : schedule === 'unavailable' ? 'Unavailable' : status?.allDone ? 'All tasks done' : 'No dated tasks'}
      {status && <span className="job-confirm-count"> · {status.toConfirm} to confirm</span>}
    </Fact>
  </nav>;
}

export function JobPage({ record, standing, stage, contractStage, schedule, onStart, onDetail, onOpen, onRemove, onAttach, preview, fileError }: {
  record: LocalRecord;
  standing: DrawsStanding | null;
  stage: JobListEntry['stage'];
  contractStage?: JobListEntry['contractStage'];
  schedule: JobScheduleFacts;
  onStart: () => void;
  onDetail: (field: JobDetail, value: string) => void;
  onOpen: (document: JobDocument) => Promise<void>;
  onRemove: (document: JobDocument) => Promise<void>;
  onAttach: (file: File) => Promise<void>;
  preview: DocumentPreview | null;
  fileError: string;
}) {
  const { snapshot } = record;
  const ready = detailsReady(snapshot);
  return (
    <div className="form-page job-page">
      <JobFacts snapshot={snapshot} standing={standing} stage={stage} contractStage={contractStage} schedule={schedule} onStart={onStart} />
      <section className="job-customer" aria-labelledby="job-customer">
        <h2 id="job-customer" className="section-head">Customer</h2>
        <div className="form-rows">
          {([
            ['customerName', 'Name', 'Customer name', 'text'],
            ['customerEmail', 'Email', 'Customer email', 'email'],
            ['customerPhone', 'Phone', 'Customer phone', 'tel'],
            ['siteLabel', 'Site address', 'Site address', 'text'],
          ] as const).map(([field, label, accessibleName, type]) => (
            <label className="form-row" key={field}>
              <span className="form-label">{label}</span>
              <input className="form-input" type={type} aria-label={accessibleName} maxLength={maxDetailLength}
                value={snapshot[field] ?? ''} onChange={(event) => onDetail(field, event.target.value)} />
            </label>
          ))}
        </div>
      </section>
      <section className="job-private-notes no-print" aria-labelledby="job-notes">
        <h2 id="job-notes" className="section-head">Private notes</h2>
        <textarea className="form-input" aria-labelledby="job-notes" maxLength={maxJobNotesLength} rows={2}
          value={snapshot.notes ?? ''} onChange={(event) => onDetail('notes', event.target.value)} />
      </section>
      <section className="job-documents" aria-labelledby="job-documents">
        <h2 id="job-documents" className="section-head">Plans and documents</h2>
        <ul className="form-rows document-list">
          {snapshot.documents.map((document) => (
            <li key={document.id} className="form-row document-row">
              <span className="job-file-name">{document.name}</span>
              <span className="job-file-place">{documentPlace(record, document.id)}</span>
              <span className="job-row-actions">
                <button type="button" className="button" aria-label={`Open ${document.name}`} onClick={() => void onOpen(document)}>Open</button>
                <button type="button" className="button button-plain" aria-label={`Remove ${document.name}`} onClick={() => void onRemove(document)}>Remove</button>
              </span>
            </li>
          ))}
          <li className="form-row document-add">
            <label className="button" aria-disabled={!ready || undefined}>
              Add a file
              <input className="visually-hidden" aria-label="Add a file" type="file" disabled={!ready} onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void onAttach(file);
                event.target.value = '';
              }} />
            </label>
          </li>
        </ul>
        {fileError ? <p className="field-error" role="alert">{fileError}</p> : null}
        {preview?.missing ? <p className="field-error" role="alert">{preview.name} is not in this browser.</p> : null}
        {preview?.text != null ? <pre className="document-preview" data-document-preview="">{preview.text}</pre> : null}
        {preview?.url && inlinePreview(preview.mediaType ?? '') === 'image' ? <img className="document-preview-image" src={preview.url} alt={preview.name} /> : null}
        {preview?.url && inlinePreview(preview.mediaType ?? '') === 'download' ? <a href={preview.url} download={preview.name}>Download {preview.name}</a> : null}
      </section>
    </div>
  );
}
