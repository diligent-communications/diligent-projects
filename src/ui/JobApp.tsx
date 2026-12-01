import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import templateData from '../estimate/template.json';
import { deriveDraft, freezeTemplate, type EstimateDraft, type EstimateTemplate } from '../estimate/model';
import { noPendingEstimateEdits, pendingEditsBlockPreview, prunePendingEdits, type PendingEstimateEdits } from '../estimate/quantity-input';
import { listJobIds, loadFile, loadRecord, saveFile } from '../jobs/browser-store';
import { documentSizeError, isMediaType, maxDetailLength } from '../jobs/limits';
import { reconcileSyncResult, recordAfterApiRefresh, recordAfterOnline, recordAfterOpenSave, recordAfterTabBroadcast, recordForOpenJob } from '../jobs/reconcile';
import { adoptLatestApiCopy, documentRemovalResult, fetchServerDocument, flushJob, persistRecord, recordNeedsSync, refreshFromApi, removeSavedDocument, sha256Bytes } from '../jobs/sync';
import { canPinPreview, detailsReady, pinSavedRevision, previewStatusText } from '../jobs/packet';
import { draftStatusText, keepBrowserCopy, keepTabCopy, recoveryPanel, screenStatusText, shouldLoadBroadcast, showLocalApiRetry, snapshotDifferences, tabNoticeFor, useOtherTab, withLocalSnapshot, type JobDocument, type JobSnapshot, type LocalRecord } from '../jobs/revision';
import { canonicalJson } from '../jobs/revision';
import { EstimateScreen } from './EstimateScreen';
import { ScheduleRoute } from '../schedule/ScheduleRoute';
import { DrawsRoute } from '../draws/DrawsRoute';
import { AcceptEstimateAction } from './AcceptEstimateDialog';
import { readDrawsStanding, readEstimateLock, type DrawsStanding, type EstimateLockStatus } from '../draws/http-transport';
import { EstimateUnlockSettings } from './EstimateUnlockSettings';
import { PacketPreview, type PacketView } from './PacketPreview';
import { jobColumns, jobNarrow, jobRows } from './jobs-list';
import { previewPinStep } from './preview-pin';
import { SheetGrid } from '../grid/SheetGrid';
import { BillingRoute } from '../billing/BillingRoute';
import { useDocumentTitle } from './document-title';
import { AppShell } from '../shell/AppShell';
import { areaTitle } from '../shell/nav';
import { routeFromHash, type Route } from '../shell/routes';
import { estimateStatus, removeStatusItem, setStatusItem } from '../shell/status';


const template = freezeTemplate(templateData as EstimateTemplate);
const jobId = 'SYN-JOB-1';

const routeTitles: Record<Route['name'], string> = {
  home: 'Jobs',
  job: `Job ${jobId}`,
  estimate: `Estimate ${jobId}`,
  preview: `Estimate ${jobId}`,
  schedule: `Schedule ${jobId}`,
  draws: `Draws ${jobId}`,
  billing: 'Billing',
};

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

export function JobApp() {
  const [route, setRoute] = useState<Route>(() => routeFromHash(window.location.hash, jobId));
  // The tab title (and the default Save as PDF name) names the screen; a screen showing a document names it more exactly.
  useDocumentTitle(routeTitles[route.name], 0);
  // Whether the estimate is accepted (the job has a Draw book), read from the local API on each screen change. The
  // navigation opens Draws only then.
  const [drawsStanding, setDrawsStanding] = useState<DrawsStanding | null>(null);
  const [drawsReads, setDrawsReads] = useState(0);
  useEffect(() => {
    let live = true;
    void readDrawsStanding(jobId).then((standing) => live && setDrawsStanding(standing));
    return () => {
      live = false;
    };
  }, [route.name, drawsReads]);
  const reloadDraws = () => setDrawsReads((count) => count + 1);
  const [record, setRecord] = useState<LocalRecord | null>(null);
  const [estimateLock, setEstimateLock] = useState<EstimateLockStatus | null>(null);
  const hasEstimate = Boolean(record?.snapshot.draft);
  useEffect(() => {
    if (!hasEstimate) return;
    let current = true;
    let readNumber = 0;
    function refresh() {
      const request = ++readNumber;
      void readEstimateLock(jobId).then((lock) => {
        if (lock && current && request === readNumber) setEstimateLock(lock);
      });
    }
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      current = false;
      window.removeEventListener('focus', refresh);
    };
  }, [hasEstimate, route.name, drawsReads]);
  const [knownJob, setKnownJob] = useState(false);
  const [preview, setPreview] = useState<{ name: string; text?: string; url?: string; mediaType?: string; missing?: boolean } | null>(null);
  const [fileError, setFileError] = useState('');
  const [storeError, setStoreError] = useState('');
  // Typed estimate input not yet in the draft lives here, not in the Estimate screen, so switching screens keeps it and its preview block.
  const [pendingEdits, setPendingEdits] = useState<PendingEstimateEdits>(noPendingEstimateEdits);
  const [recoveryError, setRecoveryError] = useState('');
  const [packetView, setPacketView] = useState<PacketView>('proposal');
  // The page reads the local API once when it loads; Preview pins only after that read has settled.
  const [loadRefreshSettled, setLoadRefreshSettled] = useState(false);
  const [checkingApi, setCheckingApi] = useState(false);
  const checkingApiRef = useRef(false);
  const recordRef = useRef<LocalRecord | null>(null);
  const unsavedEdit = record?.snapshot.draft ? pendingEditsBlockPreview(pendingEdits, template, record.snapshot.draft) : false;
  const unsavedEditRef = useRef(false);
  unsavedEditRef.current = unsavedEdit;
  const commitSerial = useRef(0);
  const tabWriterId = useRef(`tab-${crypto.randomUUID()}`);
  recordRef.current = record;

  // Pending text belongs to one job's estimate: a different job, or a job without an estimate, starts empty.
  const pendingJobKey = record?.snapshot.draft ? record.snapshot.jobId : null;
  useEffect(() => {
    setPendingEdits(noPendingEstimateEdits);
  }, [pendingJobKey]);

  // Whenever the draft changes (this tab, another tab, the API copy), delete text typed against a value it no longer holds.
  const currentDraft = record?.snapshot.draft;
  useEffect(() => {
    if (!currentDraft) return;
    setPendingEdits((current) => prunePendingEdits(current, template, currentDraft));
  }, [currentDraft]);

  useEffect(() => {
    if (!record?.conflict && !record?.tabNotice) setRecoveryError('');
  }, [record?.conflict, record?.tabNotice]);

  useEffect(() => {
    const onHash = () => setRoute(routeFromHash(window.location.hash, jobId));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  /**
   * Load a newer saved revision from the local API, such as one an agent wrote, into a copy with nothing waiting to
   * sync. A copy with unsaved edits keeps them; its next sync shows the newer revision as a conflict.
   */
  function refreshSavedCopy(onSettled?: () => void) {
    // Typed input that is not in the draft yet (a manual cost or quantity) holds the refresh, so it is never dropped.
    if (unsavedEditRef.current) {
      onSettled?.();
      return;
    }
    void refreshFromApi(jobId, { writerId: tabWriterId.current, hold: () => unsavedEditRef.current }).then((refresh) => {
      setRecord((current) => {
        if (!current) return current;
        const visible = recordAfterApiRefresh(current, refresh, unsavedEditRef.current);
        if (visible === current) return current;
        recordRef.current = visible;
        return visible;
      });
    }).catch(() => undefined).finally(() => onSettled?.());
  }

  useEffect(() => {
    void listJobIds().then((ids) => setKnownJob(ids.includes(jobId)));
    void loadRecord(jobId).then((loaded) => {
      if (!loaded) {
        setLoadRefreshSettled(true);
        return;
      }
      const opened = loaded.saveState === 'offline' ? { ...loaded, saveState: 'local' as const } : loaded;
      const visible = { ...opened, writerId: tabWriterId.current };
      recordRef.current = visible;
      setRecord(visible);
      refreshSavedCopy(() => setLoadRefreshSettled(true));
    }).catch(() => {
      setLoadRefreshSettled(true);
      setStoreError('This browser store could not be read. Nothing was replaced.');
    });
    // Returning to the tab checks the local API again.
    const onFocus = () => {
      if (document.visibilityState === 'hidden' || !recordRef.current) return;
      refreshSavedCopy();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, []);

  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => {
      const current = recordRef.current;
      // A typed quantity or manual cost not yet in the draft also warns. A valid quantity is saved on pagehide, but the browser may not finish that save.
      if (!unsavedEditRef.current && (!current || (!current.tabNotice && !current.browserSaveError))) return;
      event.preventDefault();
      event.returnValue = 'Reloading or closing this tab loses the unsaved edit on this tab.';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  // Another tab's announcement held back by typed input on this tab. It is loaded once the text is applied or cleared.
  const heldBroadcast = useRef(false);

  function loadAnnouncedCopy() {
    if (unsavedEditRef.current) {
      heldBroadcast.current = true;
      return;
    }
    heldBroadcast.current = false;
    void loadRecord(jobId).then((stored) => {
      const live = recordRef.current;
      if (!stored || !live) return;
      if (stored.writerId && stored.writerId === tabWriterId.current) return;
      // Text typed while the browser store was being read holds the copy too, so it is never pruned.
      const next = recordAfterTabBroadcast(live, stored, unsavedEditRef.current);
      if (unsavedEditRef.current) heldBroadcast.current = true;
      if (next === live) return;
      recordRef.current = next;
      setRecord(next);
    }).catch(() => {
      setStoreError('This browser store could not be read. Nothing was replaced.');
    });
  }

  useEffect(() => {
    const channel = new BroadcastChannel('projects-estimate-SYN-JOB-1');
    channel.onmessage = (event: MessageEvent<{ localRevision?: number; baseRevision?: number | null; writerId?: string }>) => {
      const revision = event.data?.localRevision;
      const writerId = event.data?.writerId;
      const current = recordRef.current;
      if (!current || typeof revision !== 'number') return;
      if (writerId && writerId === tabWriterId.current) return;
      if (!shouldLoadBroadcast(current, revision, event.data?.baseRevision)) return;
      loadAnnouncedCopy();
    };
    return () => channel.close();
  }, []);

  useEffect(() => {
    if (!unsavedEdit && heldBroadcast.current) loadAnnouncedCopy();
  }, [unsavedEdit]);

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
    const snapshot = recipe(current.snapshot);
    if (snapshot === current.snapshot) return;
    const next = withLocalSnapshot(current, snapshot);
    void commit(next);
  }

  function updateDraft(recipe: (draft: EstimateDraft) => EstimateDraft) {
    updateSnapshot((snapshot) => {
      if (!snapshot.draft) return snapshot;
      const draft = recipe(snapshot.draft);
      return draft === snapshot.draft ? snapshot : { ...snapshot, draft };
    });
  }

  async function attachFile(file: File) {
    const current = recordRef.current;
    if (!current || !detailsReady(current.snapshot)) return;
    const sizeError = documentSizeError(file.size);
    if (sizeError) {
      setFileError(sizeError);
      return;
    }
    setFileError('');
    const bytes = await file.arrayBuffer();
    const readError = documentSizeError(bytes.byteLength);
    if (readError) {
      setFileError(readError);
      return;
    }
    const document: JobDocument = {
      id: `doc-${crypto.randomUUID()}`,
      name: file.name,
      // The local API serves the type back as a Content-Type header, so anything that is not a plain type/subtype is stored as bytes.
      mediaType: isMediaType(file.type) ? file.type : 'application/octet-stream',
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
    const saved = await removeSavedDocument({ ...current, writerId: tabWriterId.current }, document.id);
    const removal = documentRemovalResult(saved, document.id);
    if (removal === 'other_tab') {
      // Show the other tab's copy for comparison; this tab's removal is still on screen until the user chooses.
      recordRef.current = saved;
      setRecord(saved);
      setFileError(`${document.name} was not removed yet because another tab changed this job. Compare the copies and choose one.`);
      return;
    }
    if (removal === 'not_saved') {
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
              writerId: tabWriterId.current,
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
    if (estimateLock?.locked) {
      window.location.hash = `#/job/${jobId}/preview`;
      return;
    }
    if (!current || !canPinPreview(current, unsavedEdit)) return;
    const next = pinSavedRevision(current, template);
    void commit(next);
    window.location.hash = `#/job/${jobId}/preview`;
  }

  // Opening Preview shows the saved revision's packet: once the page's load-time API read has settled, the first time
  // the tab can pin on each visit it pins the current saved revision, as Estimate's Preview does (preview-pin.ts).
  // While the tab stays open, later edits do not change it.
  const previewVisit = useRef<'waiting' | 'pinned'>('waiting');
  useEffect(() => {
    if (route.name !== 'preview') {
      previewVisit.current = 'waiting';
      return;
    }
    const current = recordRef.current;
    if (previewVisit.current === 'pinned' || !current || estimateLock?.locked) return;
    const step = previewPinStep(current, unsavedEdit, loadRefreshSettled);
    if (step === 'wait') return;
    previewVisit.current = 'pinned';
    if (step === 'pin') void commit(pinSavedRevision(current, template));
  });

  function keepThisCopy() {
    const current = recordRef.current;
    if (!current || checkingApiRef.current) return;
    setRecoveryError('');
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
    if (!current || checkingApiRef.current) return;
    const stored = await loadRecord(jobId);
    if (current.tabNotice && (!stored || stored.localRevision !== current.tabNotice.localRevision)) {
      if (stored) {
        const refreshed = {
          ...current,
          tabNotice: tabNoticeFor(stored),
        };
        recordRef.current = refreshed;
        setRecord(refreshed);
      }
      return;
    }
    if (!current.tabNotice && current.conflict) {
      // Read the API's current copy before using it; an outdated compared copy must not be recorded as synced.
      setRecoveryError('');
      checkingApiRef.current = true;
      setCheckingApi(true);
      let result: Awaited<ReturnType<typeof adoptLatestApiCopy>>;
      try {
        result = await adoptLatestApiCopy({ ...current, writerId: tabWriterId.current });
      } finally {
        checkingApiRef.current = false;
        setCheckingApi(false);
      }
      if (result.status === 'busy') return;
      if (result.status === 'edited') {
        // An edit landed during the check: keep it and compare it with the API copy just read.
        const live = recordRef.current ?? result.record;
        const visible = result.record.conflict ? { ...live, conflict: result.record.conflict, saveState: 'conflict' as const } : live;
        recordRef.current = visible;
        setRecord(visible);
        if (visible.conflict) setRecoveryError(`This job changed while the API copy was being checked, so nothing was replaced. Your edit is kept. Compare it with API revision ${visible.conflict.serverRevision} below before you choose.`);
        return;
      }
      if (result.status === 'unavailable') {
        setRecoveryError(result.reason === 'unreachable'
          ? 'The local API could not be reached, so its copy was not used. Both copies are still here. Try again when the local API is running.'
          : 'The local API did not return its current copy, so nothing was replaced. Both copies are still here. Try again.');
        return;
      }
      const visible = result.record;
      recordRef.current = visible;
      setRecord(visible);
      publish(visible);
      if (result.status === 'refreshed' && visible.conflict) {
        setRecoveryError(`The local API has moved to revision ${visible.conflict.serverRevision} since these copies were compared. Compare the current API copy below before you choose.`);
      }
      return;
    }
    const next = useOtherTab(current, stored);
    if (current.tabNotice) {
      const adopted = { ...next, writerId: tabWriterId.current };
      recordRef.current = adopted;
      setRecord(adopted);
      return;
    }
    const compared = current.expectedStoredRevision ?? current.localRevision;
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

  // The job record's save state goes to the status footer, on every screen; it is no longer a line at the top.
  const onEstimateScreen = route.name === 'estimate';
  const amountLocked = estimateLock?.locked === true;
  const lockLabel = amountLocked ? 'Accepted estimate' : estimateLock ? 'Unlocked working copy' : 'Acceptance status unavailable';
  // The job record's item shows on the screens that show that record: the Job page, Estimate and Preview.
  const jobRecordOpen = route.name === 'job' || route.name === 'estimate' || route.name === 'preview';
  useEffect(() => {
    if (!record || !jobRecordOpen) {
      removeStatusItem('estimate');
      return;
    }
    const status = estimateStatus(record, unsavedEdit, onEstimateScreen, retrySync);
    setStatusItem(onEstimateScreen && hasEstimate
      ? { ...status, short: `${lockLabel} · ${status.short}`, detail: `${lockLabel}. ${status.detail}` }
      : status);
  });

  const stage = { hasEstimate: Boolean(record?.snapshot.draft), accepted: drawsStanding?.kind === 'accepted' };
  // Inside a job the header line names the job, with its customer beside it; its parts are the tabs under it.
  const inJob = route.name !== 'home' && route.name !== 'billing';
  const customer = inJob ? record?.snapshot.customerName || null : null;
  const shell = (children: ReactNode, actions?: ReactNode, title: string | null = inJob ? 'Job' : areaTitle(route), meta?: ReactNode) => (
    <AppShell route={route} jobId={jobId} customer={customer} stage={stage} jobCount={knownJob ? 1 : 0} title={title} meta={meta} actions={actions}>
      {children}
    </AppShell>
  );

  if (route.name === 'billing') {
    // Billing is not part of a job: it reads and writes the local API's Billing records directly. Its screens name
    // themselves in the header line.
    return shell(
      <div className="estimate-app billing-shell">
        <BillingRoute view={route.view} jobIds={[jobId]} jobSettings={record?.snapshot.draft && estimateLock && estimateLock.history.length > 0 ? (
          <EstimateUnlockSettings key={jobId} jobId={jobId} lock={estimateLock} onChange={reloadDraws} />
        ) : undefined} />
      </div>,
      undefined,
      null,
    );
  }

  if (route.name === 'home' || !record) {
    // Jobs: the grid of jobs, one row today. New job is the header's action while the job does not exist yet.
    const jobs = knownJob || record ? [{
      jobId,
      customerName: record?.snapshot.customerName ?? null,
      siteLabel: record?.snapshot.siteLabel ?? null,
      stage: drawsStanding?.kind === 'accepted' ? 'accepted' as const : drawsStanding?.kind === 'prospect' ? 'prospect' as const : null,
    }] : [];
    return shell(
      <div className="estimate-app jobs-shell">
        {storeError ? <p className="field-error" role="alert">{storeError}</p> : null}
        {jobs.length > 0 ? (
          <SheetGrid table="jobs" label="Jobs" columns={jobColumns} narrow={jobNarrow} rows={jobRows(jobs, () => void openJob())} rowNoun="jobs" empty="No jobs yet." />
        ) : (
          <p className="page-state">No jobs yet.</p>
        )}
      </div>,
      jobs.length === 0 ? <button type="button" className="button button-main" onClick={() => void openJob()}>New job</button> : undefined,
      'Jobs',
      null,
    );
  }

  if (route.name === 'draws') {
    // Draws keep their own revisions in the Draw book; every change goes straight to the local API's catalog.
    return shell(
      <div className="estimate-app draws-shell">
        <DrawsRoute jobId={jobId} standing={drawsStanding} onReload={reloadDraws} drawId={route.drawId} />
      </div>, undefined, null,
    );
  }

  if (route.name === 'schedule') {
    // The Schedule screen has its own save status and recovery: its draft, revisions and sync are separate from the estimate's.
    return shell(
      <div className="estimate-app schedule-shell">
        <ScheduleRoute jobId={jobId} />
      </div>, undefined, null,
    );
  }

  const ready = detailsReady(record.snapshot);
  const recovery = recoveryPanel(record);
  const differences = recovery ? snapshotDifferences(record.snapshot, recovery.other) : [];
  // Estimate's one header line: its name and the job, with Preview and Accept estimate at the right.
  const onEstimate = route.name === 'estimate' && record.snapshot.draft !== null;
  const lockStatus = <span className="status-word">{lockLabel}</span>;
  const workingDraft = record.snapshot.draft;
  const acceptedDraft = estimateLock?.acceptedDraft;
  const currentNames = new Map(workingDraft?.lines.map((line) => [line.lineId, line.name]));
  const screenDraft = amountLocked ? (acceptedDraft ? {
    ...acceptedDraft,
    lines: acceptedDraft.lines.map((line) => ({ ...line, name: currentNames.get(line.lineId) ?? line.name })),
  } : null) : workingDraft;
  const estimateActions = onEstimate ? (
    <>
      <button type="button" className="button" onClick={pinPreview} disabled={!amountLocked && !canPinPreview(record, unsavedEdit)}>Preview</button>
      {estimateLock && !amountLocked ? (
        <AcceptEstimateAction
          jobId={jobId}
          estimateRevision={record.baseRevision}
          existingContingency={estimateLock.drawRevision !== null ? estimateLock.contingencyCents : undefined}
          blocked={canPinPreview(record, unsavedEdit) ? null : 'Accept uses the estimate saved on the local API. Finish your edits and let it save first.'}
          onAccepted={() => {
            reloadDraws();
            window.location.hash = `#/job/${jobId}/draws`;
          }}
        />
      ) : null}
    </>
  ) : null;
  const onPreview = route.name === 'preview';
  const pinned = record.pinnedPreview;
  const displayedPacket = amountLocked ? estimateLock.packet : pinned?.packet;
  // Preview's header line: the packet's two views and Print. The revision shown is a label beside the job.
  const previewActions = onPreview && displayedPacket ? (
    <>
      <span className="segmented" role="group" aria-label="Preview">
        <button type="button" className="button" aria-pressed={packetView === 'proposal'} onClick={() => setPacketView('proposal')}>Proposal</button>
        <button type="button" className="button" aria-pressed={packetView === 'contract'} onClick={() => setPacketView('contract')}>Contract</button>
      </span>
      <button type="button" className="button" onClick={() => window.print()}>Print</button>
    </>
  ) : null;
  const previewMeta = (
    <>
      {lockStatus}
      {displayedPacket ? (
        <span data-preview-status="" title={previewStatusText(record)}>
          Saved revision {displayedPacket.revision}{!amountLocked && pinned && canonicalJson(record.snapshot) !== canonicalJson(pinned.snapshot) ? ' · later edits not shown' : ''}
        </span>
      ) : null}
    </>
  );
  // The Job page's one action: start the estimate once the customer's name and site are in.
  const jobActions = route.name === 'job' && !record.snapshot.draft ? (
    <button type="button" className="button button-main" onClick={startEstimate} disabled={!ready}>Start estimate</button>
  ) : null;

  const updateDetail = (field: 'customerName' | 'customerPhone' | 'siteLabel') => (event: ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    updateSnapshot((snapshot) => ({ ...snapshot, [field]: value }));
  };

  return shell(
    <>
      {recovery ? (
        <section className="recovery-strip no-print recovery-panel" data-recovery={recovery.mode}>
          <p className="recovery-heading">{recovery.heading}</p>
          {recoveryError ? <p className="recovery-error" data-recovery-error="">{recoveryError}</p> : null}
          <ul className="recovery-differences">
            {differences.map((line) => <li key={line}>{line}</li>)}
          </ul>
          <div className="recovery-actions">
            <button type="button" className="button" onClick={keepThisCopy} disabled={checkingApi}>{recovery.keepLabel}</button>
            <button type="button" className="button" onClick={() => void useOther()} disabled={checkingApi}>{checkingApi ? 'Checking API...' : recovery.otherLabel}</button>
          </div>
        </section>
      ) : null}
      <div className={onEstimate ? 'estimate-app estimate-shell' : onPreview ? 'estimate-app preview-shell' : 'estimate-app'}>
        {onEstimate ? (
          screenDraft ? <EstimateScreen draft={screenDraft} amountLocked={amountLocked} onChange={updateDraft} pending={pendingEdits} onPendingChange={setPendingEdits} />
            : <p className="page-state">The accepted estimate is unavailable.</p>
        ) : onPreview ? (
          displayedPacket ? (
            <PacketPreview packet={displayedPacket} view={packetView} estimateStatus={lockLabel} />
          ) : (
            <p className="page-state" data-preview-status="">{amountLocked ? 'The accepted packet is unavailable.' : previewStatusText(record)}</p>
          )
        ) : (
          <div className="form-page job-page">
            <section aria-labelledby="job-customer">
              <h2 id="job-customer" className="section-head">Customer</h2>
              <div className="form-rows">
                <label className="form-row">
                  <span className="form-label">Name</span>
                  <input className="form-input" aria-label="Customer name" maxLength={maxDetailLength} value={record.snapshot.customerName} onChange={updateDetail('customerName')} />
                </label>
                <label className="form-row">
                  <span className="form-label">Phone</span>
                  <input className="form-input" aria-label="Customer phone" type="tel" maxLength={maxDetailLength} value={record.snapshot.customerPhone} onChange={updateDetail('customerPhone')} />
                </label>
                <label className="form-row">
                  <span className="form-label">Site address</span>
                  <input className="form-input" aria-label="Site address" maxLength={maxDetailLength} value={record.snapshot.siteLabel} onChange={updateDetail('siteLabel')} />
                </label>
              </div>
            </section>
            <section aria-labelledby="job-documents">
              <h2 id="job-documents" className="section-head">Plans and documents</h2>
              <ul className="form-rows document-list">
                {record.snapshot.documents.map((document) => (
                  <li key={document.id} className="form-row document-row">
                    <span className="job-file-name">{document.name}</span>
                    <span className="job-file-place">{documentPlace(record, document.id)}</span>
                    <span className="job-row-actions">
                      <button type="button" className="button" aria-label={`Open ${document.name}`} onClick={() => void reopenDocument(document)}>Open</button>
                      <button type="button" className="button button-plain" aria-label={`Remove ${document.name}`} onClick={() => void removeDocument(document)}>Remove</button>
                    </span>
                  </li>
                ))}
                <li className="form-row document-add">
                  <label className="button" aria-disabled={!ready || undefined}>
                    Add a file
                    <input className="visually-hidden" aria-label="Add a file" type="file" disabled={!ready} onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) void attachFile(file);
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
        )}
      </div>
    </>,
    onEstimate ? estimateActions : onPreview ? previewActions : jobActions,
    onEstimate ? 'Estimate' : onPreview ? 'Preview' : 'Job',
    onPreview ? previewMeta : undefined,
  );
}
