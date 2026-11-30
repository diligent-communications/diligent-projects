import { useEffect, useRef, useState } from 'react';
import templateData from '../estimate/template.json';
import { deriveDraft, freezeTemplate, type EstimateDraft, type EstimateTemplate } from '../estimate/model';
import { listJobIds, loadFile, loadRecord, saveFile } from '../jobs/browser-store';
import { flushJob, persistRecord, sha256Bytes } from '../jobs/sync';
import { pinSavedRevision, previewStatusText } from '../jobs/packet';
import { draftStatusText, saveStatusText, withLocalSnapshot, type JobDocument, type JobSnapshot, type LocalRecord } from '../jobs/revision';
import { EstimateScreen } from './EstimateScreen';
import { PacketPreview } from './PacketPreview';

const template = freezeTemplate(templateData as EstimateTemplate);
const jobId = 'SYN-JOB-1';

type Route = { name: 'home' } | { name: 'job' } | { name: 'estimate' } | { name: 'preview' };

function routeFromHash(): Route {
  const parts = window.location.hash.replace(/^#/, '').split('/').filter(Boolean);
  if (parts[0] === 'job' && parts[1] === jobId && parts[2] === 'estimate') return { name: 'estimate' };
  if (parts[0] === 'job' && parts[1] === jobId && parts[2] === 'preview') return { name: 'preview' };
  if (parts[0] === 'job' && parts[1] === jobId) return { name: 'job' };
  return { name: 'home' };
}

function emptyRecord(): LocalRecord {
  return {
    snapshot: {
      jobId,
      customerName: '',
      customerPhone: '',
      siteLabel: '',
      templateId: template.id,
      draft: null,
      documents: [],
    },
    baseRevision: null,
    pending: null,
    conflict: null,
    saveState: 'local',
    documentSync: {},
    pinnedPreview: null,
  };
}

function canPin(record: LocalRecord) {
  return record.saveState === 'synced' && record.baseRevision != null && record.pending == null && record.conflict == null && record.snapshot.draft != null;
}

function detailsReady(snapshot: JobSnapshot) {
  return snapshot.customerName.trim() !== '' && snapshot.siteLabel.trim() !== '';
}

export function JobApp() {
  const [route, setRoute] = useState<Route>(() => routeFromHash());
  const [record, setRecord] = useState<LocalRecord | null>(null);
  const [knownJob, setKnownJob] = useState(false);
  const [preview, setPreview] = useState('');
  const recordRef = useRef<LocalRecord | null>(null);
  recordRef.current = record;

  useEffect(() => {
    const onHash = () => setRoute(routeFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    void listJobIds().then((ids) => setKnownJob(ids.includes(jobId)));
    void loadRecord(jobId).then((loaded) => {
      if (loaded) setRecord(loaded);
    });
  }, []);

  useEffect(() => {
    if (!record) return;
    const needsNetwork = record.baseRevision == null
      || record.pending != null
      || record.snapshot.documents.some((document) => record.documentSync[document.id] !== 'server');
    if (!needsNetwork || record.saveState === 'offline' || record.saveState === 'conflict') return undefined;
    const timer = window.setTimeout(() => {
      void flushJob(jobId).then((next) => {
        if (!next) return;
        setRecord((current) => current && JSON.stringify(current.snapshot) !== JSON.stringify(next.snapshot) ? current : next);
        setKnownJob(true);
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [record]);

  useEffect(() => {
    const retry = () => {
      const current = recordRef.current;
      if (!current) return;
      setRecord({ ...current, saveState: current.conflict ? 'conflict' : 'local' });
    };
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, []);

  async function openJob() {
    const existing = await loadRecord(jobId);
    const next = existing ?? emptyRecord();
    await persistRecord(next);
    setRecord(next);
    setKnownJob(true);
    window.location.hash = `#/job/${jobId}`;
  }

  function updateSnapshot(recipe: (snapshot: JobSnapshot) => JobSnapshot) {
    const current = recordRef.current;
    if (!current) return;
    const next = withLocalSnapshot(current, recipe(current.snapshot));
    recordRef.current = next;
    setRecord(next);
    void persistRecord(next);
  }

  function updateDraft(recipe: (draft: EstimateDraft) => EstimateDraft) {
    updateSnapshot((snapshot) => {
      if (!snapshot.draft) return snapshot;
      return { ...snapshot, draft: recipe(snapshot.draft) };
    });
  }

  async function attachFile(file: File) {
    const current = recordRef.current;
    if (!current || !detailsReady(current.snapshot)) return;
    const bytes = await file.arrayBuffer();
    const document: JobDocument = {
      id: `doc-${crypto.randomUUID()}`,
      name: file.name,
      mediaType: file.type || 'application/octet-stream',
      byteLength: bytes.byteLength,
      sha256: await sha256Bytes(bytes),
    };
    await saveFile(jobId, document.id, bytes);
    const latest = recordRef.current ?? current;
    const next = withLocalSnapshot(latest, {
      ...latest.snapshot,
      documents: [...latest.snapshot.documents, document],
    });
    next.documentSync = { ...latest.documentSync, [document.id]: 'browser' };
    recordRef.current = next;
    setRecord(next);
    await persistRecord(next);
    setPreview('');
  }

  async function reopenDocument(document: JobDocument) {
    const bytes = await loadFile(jobId, document.id);
    if (!bytes) {
      setPreview(`${document.name} is not in this browser.`);
      return;
    }
    const text = new TextDecoder().decode(bytes);
    setPreview(text);
  }

  function retrySync() {
    const current = recordRef.current;
    if (!current) return;
    const next = { ...current, saveState: 'local' as const };
    recordRef.current = next;
    setRecord(next);
  }

  function pinPreview() {
    const current = recordRef.current;
    if (!current || !canPin(current)) return;
    const next = pinSavedRevision(current, template);
    recordRef.current = next;
    setRecord(next);
    void persistRecord(next);
    window.location.hash = `#/job/${jobId}/preview`;
  }

  function startEstimate() {
    const current = recordRef.current;
    if (!current || !detailsReady(current.snapshot)) return;
    if (!current.snapshot.draft) {
      updateSnapshot((snapshot) => ({ ...snapshot, draft: deriveDraft(template, jobId) }));
    }
    window.location.hash = `#/job/${jobId}/estimate`;
  }

  if (route.name === 'home' || !record) {
    return (
      <main className="estimate-app">
        <header className="estimate-header">
          <p className="eyebrow">Jobs</p>
          <h1>Synthetic job</h1>
        </header>
        <div className="job-actions">
          <button type="button" onClick={() => void openJob()}>{knownJob ? 'Open job' : 'New job'}</button>
        </div>
      </main>
    );
  }

  const ready = detailsReady(record.snapshot);
  const serverQuantity = record.conflict?.serverSnapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity;

  return (
    <main className="estimate-app">
      <header className="estimate-header">
        <nav className="job-nav" aria-label="Job">
          <a href={`#/job/${jobId}`} aria-current={route.name === 'job' ? 'page' : undefined}>Job</a>
          {record.snapshot.draft ? <a href={`#/job/${jobId}/estimate`} aria-current={route.name === 'estimate' ? 'page' : undefined}>Estimate</a> : <span>Estimate</span>}
          {record.snapshot.draft ? <a href={`#/job/${jobId}/preview`} aria-current={route.name === 'preview' ? 'page' : undefined}>Preview</a> : <span>Preview</span>}
        </nav>
        <p className="save-status" data-draft-status="" role="status">{draftStatusText(record)}</p>
        <p className="save-status" data-save-state={record.saveState} role="status">{saveStatusText(record)}</p>
        <div className="job-actions packet-actions">
          {record.snapshot.draft ? <button type="button" onClick={pinPreview} disabled={!canPin(record)}>Preview this saved revision</button> : null}
          {record.saveState === 'offline' || record.saveState === 'conflict' ? <button type="button" onClick={retrySync}>Try the local API again</button> : null}
        </div>
      </header>
      {route.name === 'estimate' && record.snapshot.draft ? (
        <EstimateScreen draft={record.snapshot.draft} onChange={updateDraft} />
      ) : route.name === 'preview' ? (
        record.pinnedPreview ? (
          <PacketPreview packet={record.pinnedPreview.packet} status={previewStatusText(record)} />
        ) : (
          <section className="job-form">
            <h1>Preview</h1>
            <p data-preview-status="">{previewStatusText(record)}</p>
          </section>
        )
      ) : (
        <section className="job-form">
          <h1>{jobId}</h1>
          <label>
            Customer name
            <input aria-label="Customer name" value={record.snapshot.customerName} onChange={(event) => updateSnapshot((snapshot) => ({ ...snapshot, customerName: event.target.value }))} />
          </label>
          <label>
            Phone
            <input aria-label="Customer phone" value={record.snapshot.customerPhone} onChange={(event) => updateSnapshot((snapshot) => ({ ...snapshot, customerPhone: event.target.value }))} />
          </label>
          <label>
            Site address
            <input aria-label="Site address" value={record.snapshot.siteLabel} onChange={(event) => updateSnapshot((snapshot) => ({ ...snapshot, siteLabel: event.target.value }))} />
          </label>
          <label>
            Plan or supporting document
            <input aria-label="Plan or supporting document" type="file" disabled={!ready} onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void attachFile(file);
              event.target.value = '';
            }} />
          </label>
          <ul className="document-list">
            {record.snapshot.documents.map((document) => (
              <li key={document.id}>
                <span>{document.name}</span>
                <span>{record.documentSync[document.id] === 'server' ? 'In this browser and the local API' : 'In this browser'}</span>
                <button type="button" onClick={() => void reopenDocument(document)}>Reopen {document.name}</button>
              </li>
            ))}
          </ul>
          {preview ? <pre className="document-preview" data-document-preview="">{preview}</pre> : null}
          {record.conflict ? (
            <p className="field-error">Local materials quantity {record.snapshot.draft?.lines.find((line) => line.lineId === 'materials')?.quantity ?? 'unknown'}. Local API materials quantity {serverQuantity ?? 'unknown'}.</p>
          ) : null}
          <div className="job-actions">
            <button type="button" onClick={startEstimate} disabled={!ready}>{record.snapshot.draft ? 'Open estimate' : 'Start estimate'}</button>
          </div>
        </section>
      )}
    </main>
  );
}
