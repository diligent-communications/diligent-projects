import { useEffect, useRef, useState } from 'react';
import templateData from '../estimate/template.json';
import { deriveDraft, freezeTemplate, type EstimateDraft, type EstimateTemplate } from '../estimate/model';
import { listJobIds, loadFile, loadRecord, saveFile } from '../jobs/browser-store';
import { maxDocumentBytes } from '../jobs/limits';
import { reconcileSyncResult, recordAfterOnline, recordAfterOpenSave, recordForOpenJob } from '../jobs/reconcile';
import { fetchServerDocument, flushJob, persistRecord, recordNeedsSync, removeSavedDocument, sha256Bytes } from '../jobs/sync';
import { pinSavedRevision, previewStatusText } from '../jobs/packet';
import { adoptTabRecord, draftStatusText, keepBrowserCopy, keepTabCopy, recoveryPanel, saveStatusText, shouldLoadBroadcast, showLocalApiRetry, snapshotDifferences, useOtherTab, withLocalSnapshot, type JobDocument, type JobSnapshot, type LocalRecord } from '../jobs/revision';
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
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 0,
    stored: false,
    browserSaveError: false,
  };
}

function inlinePreview(mediaType: string): 'text' | 'image' | 'download' {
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

function canPin(record: LocalRecord, quantityBlocked: boolean) {
  return !quantityBlocked && record.stored && !record.browserSaveError && record.saveState === 'synced' && record.baseRevision != null && record.pending == null && record.conflict == null && record.tabNotice == null && record.snapshot.draft != null;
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
  const [quantityBlocksPreview, setQuantityBlocksPreview] = useState(false);
  const recordRef = useRef<LocalRecord | null>(null);
  const commitSerial = useRef(0);
  const tabWriterId = useRef(`tab-${crypto.randomUUID()}`);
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
      const opened = loaded.saveState === 'offline' ? { ...loaded, saveState: 'local' as const } : loaded;
      setRecord({ ...opened, writerId: tabWriterId.current });
    }).catch(() => {
      setStoreError('This browser store could not be read. Nothing was replaced.');
    });
  }, []);

  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => {
      const current = recordRef.current;
      if (!current || (!current.tabNotice && !current.browserSaveError)) return;
      event.preventDefault();
      event.returnValue = 'Reloading or closing this tab loses the unsaved edit on this tab.';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  useEffect(() => {
    const channel = new BroadcastChannel('projects-estimate-SYN-JOB-1');
    channel.onmessage = (event: MessageEvent<{ localRevision?: number; writerId?: string }>) => {
      const revision = event.data?.localRevision;
      const writerId = event.data?.writerId;
      const current = recordRef.current;
      if (!current || typeof revision !== 'number') return;
      if (writerId && writerId === tabWriterId.current) return;
      if (!shouldLoadBroadcast(current, revision)) return;
      void loadRecord(jobId).then((stored) => {
        const live = recordRef.current;
        if (!stored || !live) return;
        if (stored.writerId && stored.writerId === tabWriterId.current) return;
        const next = adoptTabRecord(live, stored);
        if (next === live) return;
        recordRef.current = next;
        setRecord(next);
      }).catch(() => {
        setStoreError('This browser store could not be read. Nothing was replaced.');
      });
    };
    return () => channel.close();
  }, []);

  useEffect(() => {
    if (!record || !recordNeedsSync(record)) return undefined;
    const applyFlush = (next: LocalRecord) => {
      setRecord((current) => {
        if (!current) return next;
        const visible = reconcileSyncResult(current, next);
        recordRef.current = visible;
        return visible;
      });
      setKnownJob(true);
    };
    const timer = window.setTimeout(() => {
      void flushJob(jobId, applyFlush).then((next) => {
        if (!next) return;
        applyFlush(next);
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [record]);

  useEffect(() => {
    const retry = () => {
      const current = recordRef.current;
      if (!current) return;
      const next = recordAfterOnline(current);
      if (next === current) return;
      recordRef.current = next;
      setRecord(next);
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

  async function commit(next: LocalRecord, purpose: 'edit' | 'resolution' = 'edit') {
    const serial = ++commitSerial.current;
    const stamped = { ...next, writerId: tabWriterId.current };
    recordRef.current = stamped;
    setRecord(stamped);
    const saved = await persistRecord(stamped, purpose);
    if (serial !== commitSerial.current) return saved;
    const visible = saved.browserSaveError ? { ...stamped, stored: false, browserSaveError: true } : saved;
    recordRef.current = visible;
    setRecord(visible);
    publish(visible);
    return visible;
  }

  async function openJob() {
    try {
      const stored = await loadRecord(jobId);
      const chosen = recordForOpenJob(recordRef.current, stored) ?? emptyRecord();
      const stamped = { ...chosen, writerId: tabWriterId.current, ...(stored ? {} : { stored: false }) };
      const saved = await persistRecord(stamped);
      const visible = recordAfterOpenSave(stamped, saved);
      recordRef.current = visible;
      setRecord(visible);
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
    try {
      await saveFile(jobId, document.id, bytes);
    } catch {
      setFileError('This browser could not store that file. It was not added.');
      return;
    }
    const latest = recordRef.current ?? current;
    const next = withLocalSnapshot(latest, {
      ...latest.snapshot,
      documents: [...latest.snapshot.documents, document],
    });
    next.documentSync = { ...latest.documentSync, [document.id]: 'browser' };
    next.documentLocal = { ...latest.documentLocal, [document.id]: true };
    await commit(next);
    setPreview(null);
  }

  async function removeDocument(document: JobDocument) {
    const current = recordRef.current;
    if (!current) return;
    if (!window.confirm(`Remove ${document.name} from this job?`)) return;
    const saved = await removeSavedDocument(current, document.id);
    if (!saved.stored || saved.browserSaveError || saved.snapshot.documents.some((item) => item.id === document.id)) {
      setFileError(`${document.name} is still on this job because the browser could not save the change.`);
      return;
    }
    recordRef.current = saved;
    setRecord(saved);
    publish(saved);
    if (preview?.url) URL.revokeObjectURL(preview.url);
    setPreview(null);
    setFileError('');
  }

  async function reopenDocument(document: JobDocument) {
    if (preview?.url) URL.revokeObjectURL(preview.url);
    try {
      let bytes = await loadFile(jobId, document.id);
      if (!bytes) {
        bytes = await fetchServerDocument(jobId, document.id);
        if (bytes) {
          await saveFile(jobId, document.id, bytes);
          const current = recordRef.current;
          if (current) {
            const next = {
              ...current,
              documentLocal: { ...current.documentLocal, [document.id]: true as const },
              documentSync: {
                ...current.documentSync,
                [document.id]: current.documentSync[document.id] === 'browser' ? 'browser' as const : 'server' as const,
              },
            };
            recordRef.current = next;
            setRecord(next);
            void persistRecord(next);
          }
        }
      }
      if (!bytes) {
        setPreview({ name: document.name, missing: true });
        return;
      }
      const mediaType = document.mediaType || 'application/octet-stream';
      const mode = inlinePreview(mediaType);
      if (mode === 'text') {
        setPreview({ name: document.name, mediaType, text: new TextDecoder().decode(bytes) });
        return;
      }
      const url = URL.createObjectURL(new Blob([bytes], { type: mediaType }));
      setPreview({ name: document.name, mediaType, url });
    } catch {
      setFileError(`${document.name} could not be opened from this browser or the local API.`);
    }
  }

  function retrySync() {
    const current = recordRef.current;
    if (!current) return;
    const next = { ...current, saveState: 'local' as const, syncError: undefined };
    recordRef.current = next;
    setRecord(next);
    void flushJob(jobId, (flushed) => {
      setRecord((live) => {
        if (!live) return flushed;
        const visible = reconcileSyncResult(live, flushed);
        recordRef.current = visible;
        return visible;
      });
      setKnownJob(true);
    }).then((flushed) => {
      if (!flushed) return;
      setRecord((live) => {
        if (!live) return flushed;
        const visible = reconcileSyncResult(live, flushed);
        recordRef.current = visible;
        return visible;
      });
    });
  }

  function pinPreview() {
    const current = recordRef.current;
    if (!current || !canPin(current, quantityBlocksPreview)) return;
    const next = pinSavedRevision(current, template);
    void commit(next);
    window.location.hash = `#/job/${jobId}/preview`;
  }

  function keepThisCopy() {
    const current = recordRef.current;
    if (!current) return;
    if (current.tabNotice) {
      const compared = current.tabNotice.localRevision;
      void commit({ ...keepTabCopy(current), expectedStoredRevision: compared }, 'resolution');
      return;
    }
    const compared = current.expectedStoredRevision ?? current.localRevision;
    void commit({ ...keepBrowserCopy(current), expectedStoredRevision: compared }, 'resolution');
  }

  async function useOther() {
    const current = recordRef.current;
    if (!current) return;
    if (current.tabNotice) {
      const stored = await loadRecord(jobId);
      if (!stored || stored.localRevision !== current.tabNotice.localRevision) {
        if (stored) {
          const refreshed = {
            ...current,
            tabNotice: { localRevision: stored.localRevision, snapshot: structuredClone(stored.snapshot) },
          };
          recordRef.current = refreshed;
          setRecord(refreshed);
        }
        return;
      }
      const adopted: LocalRecord = {
        ...stored,
        writerId: tabWriterId.current,
        conflict: current.conflict ?? stored.conflict,
        saveState: (current.conflict ?? stored.conflict) ? 'conflict' : stored.saveState,
        tabNotice: null,
        browserSaveError: false,
        expectedStoredRevision: stored.localRevision,
      };
      recordRef.current = adopted;
      setRecord(adopted);
      return;
    }
    const stored = await loadRecord(jobId);
    const compared = current.expectedStoredRevision ?? current.localRevision;
    const next = useOtherTab(current, stored);
    await commit({ ...next, expectedStoredRevision: compared }, 'resolution');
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
  const recovery = recoveryPanel(record);
  const differences = recovery ? snapshotDifferences(record.snapshot, recovery.other) : [];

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
          {record.snapshot.draft ? <button type="button" onClick={pinPreview} disabled={!canPin(record, quantityBlocksPreview)}>Preview this saved revision</button> : null}
          {showLocalApiRetry(record) ? <button type="button" onClick={retrySync}>Try the local API again</button> : null}
        </div>
      </header>
      {recovery ? (
        <section className="job-form no-print recovery-panel" data-recovery={recovery.mode}>
          <p className="field-error">{recovery.heading}</p>
          <ul>
            {differences.map((line) => <li key={line}>{line}</li>)}
          </ul>
          <div className="job-actions">
            <button type="button" onClick={keepThisCopy}>{recovery.keepLabel}</button>
            <button type="button" onClick={() => void useOther()}>{recovery.otherLabel}</button>
          </div>
        </section>
      ) : null}
      {route.name === 'estimate' && record.snapshot.draft ? (
        <EstimateScreen draft={record.snapshot.draft} onChange={updateDraft} onQuantityPreviewBlock={setQuantityBlocksPreview} />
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
                <span>{documentPlace(record, document.id)}</span>
                <button type="button" onClick={() => void reopenDocument(document)}>Reopen {document.name}</button>
                <button type="button" onClick={() => void removeDocument(document)}>Remove {document.name}</button>
              </li>
            ))}
          </ul>
          {fileError ? <p className="field-error" role="alert">{fileError}</p> : null}
          {preview?.missing ? <p className="field-error" role="alert">{preview.name} is not in this browser.</p> : null}
          {preview?.text != null ? <pre className="document-preview" data-document-preview="">{preview.text}</pre> : null}
          {preview?.url && inlinePreview(preview.mediaType ?? '') === 'image' ? <img src={preview.url} alt={preview.name} /> : null}
          {preview?.url && inlinePreview(preview.mediaType ?? '') === 'download' ? <a href={preview.url} download={preview.name}>Download {preview.name}</a> : null}
          <div className="job-actions">
            <button type="button" onClick={startEstimate} disabled={!ready}>{record.snapshot.draft ? 'Open estimate' : 'Start estimate'}</button>
          </div>
        </section>
      )}
    </main>
  );
}
