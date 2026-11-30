import { useEffect, useRef, useState } from 'react';
import templateData from '../estimate/template.json';
import { deriveDraft, freezeTemplate, type EstimateDraft, type EstimateTemplate } from '../estimate/model';
import { deleteFile, listJobIds, loadFile, loadRecord, saveFile } from '../jobs/browser-store';
import { maxDocumentBytes } from '../jobs/limits';
import { flushJob, persistRecord, sha256Bytes } from '../jobs/sync';
import { pinSavedRevision, previewStatusText } from '../jobs/packet';
import { draftStatusText, keepBrowserCopy, saveStatusText, snapshotDifferences, useOtherCopy, withLocalSnapshot, type JobDocument, type JobSnapshot, type LocalRecord } from '../jobs/revision';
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
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    pinnedPreview: null,
    localRevision: 0,
    stored: false,
    browserSaveError: false,
  };
}

function canPin(record: LocalRecord) {
  return record.stored && !record.browserSaveError && record.saveState === 'synced' && record.baseRevision != null && record.pending == null && record.conflict == null && record.tabNotice == null && record.snapshot.draft != null;
}

function detailsReady(snapshot: JobSnapshot) {
  return snapshot.customerName.trim() !== '' && snapshot.siteLabel.trim() !== '';
}

export function JobApp() {
  const [route, setRoute] = useState<Route>(() => routeFromHash());
  const [record, setRecord] = useState<LocalRecord | null>(null);
  const [knownJob, setKnownJob] = useState(false);
  const [preview, setPreview] = useState<{ name: string; text?: string; url?: string; mediaType?: string; missing?: boolean } | null>(null);
  const [fileError, setFileError] = useState('');
  const [storeError, setStoreError] = useState('');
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
      if (!loaded) return;
      setRecord(loaded.saveState === 'offline' ? { ...loaded, saveState: 'local' } : loaded);
    }).catch(() => {
      setStoreError('This browser store could not be read. Nothing was replaced.');
    });
  }, []);

  useEffect(() => {
    const channel = new BroadcastChannel('projects-estimate-SYN-JOB-1');
    channel.onmessage = (event: MessageEvent<{ localRevision?: number }>) => {
      const revision = event.data?.localRevision;
      const current = recordRef.current;
      if (!current || typeof revision !== 'number' || revision <= current.localRevision) return;
      void loadRecord(jobId).then((stored) => {
        const live = recordRef.current;
        if (!stored || !live || stored.localRevision <= live.localRevision) return;
        if (live.stored && !live.pending && !live.browserSaveError) {
          recordRef.current = stored;
          setRecord(stored);
          return;
        }
        const next = { ...live, tabNotice: { localRevision: stored.localRevision, snapshot: stored.snapshot } };
        recordRef.current = next;
        setRecord(next);
      }).catch(() => {
        setStoreError('This browser store could not be read. Nothing was replaced.');
      });
    };
    return () => channel.close();
  }, []);

  useEffect(() => {
    if (!record) return;
    const needsNetwork = record.baseRevision == null
      || record.pending != null
      || record.snapshot.documents.some((document) => record.documentSync[document.id] !== 'server');
    if (!needsNetwork || record.saveState === 'offline' || record.saveState === 'conflict' || record.saveState === 'damaged' || record.tabNotice) return undefined;
    const timer = window.setTimeout(() => {
      void flushJob(jobId).then((next) => {
        if (!next) return;
        setRecord((current) => {
          if (!current || next.localRevision >= current.localRevision) {
            recordRef.current = next;
            return next;
          }
          if (next.conflict) {
            const merged = { ...current, conflict: next.conflict, saveState: 'conflict' as const };
            recordRef.current = merged;
            return merged;
          }
          return current;
        });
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

  function publish(saved: LocalRecord) {
    if (!saved.stored || saved.browserSaveError) return;
    const channel = new BroadcastChannel('projects-estimate-SYN-JOB-1');
    channel.postMessage({ localRevision: saved.localRevision });
    channel.close();
  }

  async function commit(next: LocalRecord) {
    recordRef.current = next;
    setRecord(next);
    const saved = await persistRecord(next);
    const current = recordRef.current;
    if (!current || current.localRevision !== next.localRevision) {
      if (saved.tabNotice && current && current.localRevision === next.localRevision) {
        recordRef.current = { ...current, tabNotice: saved.tabNotice, stored: saved.stored, browserSaveError: saved.browserSaveError };
        setRecord(recordRef.current);
      }
      return saved;
    }
    const visible = saved.tabNotice
      ? { ...current, tabNotice: saved.tabNotice, stored: saved.stored, browserSaveError: saved.browserSaveError }
      : { ...current, stored: saved.stored, browserSaveError: saved.browserSaveError };
    recordRef.current = visible;
    setRecord(visible);
    publish(saved);
    return visible;
  }

  async function openJob() {
    try {
      const existing = await loadRecord(jobId);
      const next = existing ?? emptyRecord();
      const saved = await persistRecord(existing ? next : { ...next, stored: false });
      recordRef.current = saved.browserSaveError ? next : saved;
      setRecord(recordRef.current);
      setKnownJob(true);
      setStoreError('');
      window.location.hash = `#/job/${jobId}`;
    } catch {
      setStoreError('This browser store could not be read. Nothing was replaced.');
    }
  }

  function updateSnapshot(recipe: (snapshot: JobSnapshot) => JobSnapshot) {
    const current = recordRef.current;
    if (!current) return;
    const next = withLocalSnapshot(current, recipe(current.snapshot));
    void commit(next);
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
    if (file.size > maxDocumentBytes) {
      setFileError('This file is over 8 MB. It was not added.');
      return;
    }
    setFileError('');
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
    await commit({ ...next, documentSync: { ...latest.documentSync, [document.id]: 'browser' } });
    setPreview(null);
  }

  async function removeDocument(document: JobDocument) {
    const current = recordRef.current;
    if (!current) return;
    await deleteFile(jobId, document.id);
    const latest = recordRef.current ?? current;
    const sync = { ...latest.documentSync };
    delete sync[document.id];
    const next = withLocalSnapshot(latest, {
      ...latest.snapshot,
      documents: latest.snapshot.documents.filter((item) => item.id !== document.id),
    });
    next.documentSync = sync;
    await commit(next);
    if (preview?.url) URL.revokeObjectURL(preview.url);
    setPreview(null);
  }

  async function reopenDocument(document: JobDocument) {
    const bytes = await loadFile(jobId, document.id);
    if (preview?.url) URL.revokeObjectURL(preview.url);
    if (!bytes) {
      setPreview({ name: document.name, missing: true });
      return;
    }
    const mediaType = document.mediaType || 'application/octet-stream';
    const text = mediaType.startsWith('text/') || mediaType === 'application/json';
    if (text) {
      setPreview({ name: document.name, mediaType, text: new TextDecoder().decode(bytes) });
      return;
    }
    const url = URL.createObjectURL(new Blob([bytes], { type: mediaType }));
    setPreview({ name: document.name, mediaType, url });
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
    void commit(next);
    window.location.hash = `#/job/${jobId}/preview`;
  }

  function keepThisCopy() {
    const current = recordRef.current;
    if (!current) return;
    void commit(keepBrowserCopy(current));
  }

  function useOther() {
    const current = recordRef.current;
    if (!current) return;
    void commit(useOtherCopy(current));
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
        {storeError ? <p className="field-error" role="alert">{storeError}</p> : null}
      </main>
    );
  }

  const ready = detailsReady(record.snapshot);
  const otherSnapshot = record.tabNotice?.snapshot ?? record.conflict?.serverSnapshot;
  const differences = otherSnapshot ? snapshotDifferences(record.snapshot, otherSnapshot) : [];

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
      {otherSnapshot ? (
        <section className="job-form" data-recovery="">
          <p className="field-error">{record.tabNotice ? 'Another tab has a newer copy. Your edit is still on this tab.' : 'This browser and the local API differ. Neither copy was replaced.'}</p>
          <ul>
            {differences.map((line) => <li key={line}>{line}</li>)}
          </ul>
          <div className="job-actions">
            <button type="button" onClick={keepThisCopy}>Keep this browser's copy</button>
            <button type="button" onClick={useOther}>{record.tabNotice && !record.conflict ? 'Use the other tab' : 'Use the API copy'}</button>
          </div>
        </section>
      ) : null}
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
                <button type="button" onClick={() => void removeDocument(document)}>Remove {document.name}</button>
              </li>
            ))}
          </ul>
          {fileError ? <p className="field-error" role="alert">{fileError}</p> : null}
          {preview?.missing ? <p className="field-error" role="alert">{preview.name} is not in this browser.</p> : null}
          {preview?.text != null ? <pre className="document-preview" data-document-preview="">{preview.text}</pre> : null}
          {preview?.url && preview.mediaType?.startsWith('image/') ? <img src={preview.url} alt={preview.name} /> : null}
          {preview?.url && !preview.mediaType?.startsWith('image/') ? <iframe title={preview.name} src={preview.url} /> : null}
          <div className="job-actions">
            <button type="button" onClick={startEstimate} disabled={!ready}>{record.snapshot.draft ? 'Open estimate' : 'Start estimate'}</button>
          </div>
        </section>
      )}
    </main>
  );
}
