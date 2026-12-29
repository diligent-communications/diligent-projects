import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import templateData from '../estimate/template.json';
import { deriveDraft, freezeTemplate, readEstimateDraft, type EstimateDraft, type EstimateTemplate } from '../estimate/model';
import { noPendingEstimateEdits, pendingEditsBlockPreview, prunePendingEdits, type PendingEstimateEdits } from '../estimate/quantity-input';
import { listJobRecords, loadFile, loadRecord, saveFile } from '../jobs/browser-store';
import { reportJobListRefusal, requestJobList, visibleJobs, type JobListEntry, type JobListResult } from '../jobs/list';
import { documentSizeError, isMediaType } from '../jobs/limits';
import { customerFurnishedMovedText, editCustomerFurnished, reconcileSyncResult, recordAfterApiRefresh, recordAfterOnline, recordAfterOpenSave, recordAfterTabBroadcast, recordForOpenJob } from '../jobs/reconcile';
import { broadcastStored, documentRemovalResult, fetchServerDocument, flushJob, jobBroadcastName, loadApiJob, persistRecord, readSavedCustomerFurnished, recordNeedsSync, refreshFromApi, removeSavedDocument, sha256Bytes } from '../jobs/sync';
import { isDevicePageOrigin } from '../offline/device-edits';
import { registerDeviceAdapter } from '../offline/device-edits-bridge';
import { TypedRevertChoices } from './TypedRevertMessage';
import { createJobDeviceActions, keepThisCopy as keepJobCopy, retrySync as retryJobSync, storedJobAdapter, useOther as useOtherJobCopy, type JobWorkspace as JobWorkspaceHandle } from '../offline/job-device-edits';
import { canPinPreview, detailsReady } from '../jobs/packet';
import { recoveryPanel, shouldLoadBroadcast, snapshotDifferences, withLocalSnapshot, type JobDocument, type JobSnapshot, type LocalRecord } from '../jobs/revision';
import { EstimateHeaderFacts, EstimateScreen } from './EstimateScreen';
import { httpScheduleTransport } from '../schedule/http-transport';
import { jobSchedule, type JobScheduleFacts } from './job-facts';
import { JobPage, inlinePreview, type DocumentPreview } from './JobPage';
import { ScheduleRoute } from '../schedule/ScheduleRoute';
import { DrawsRoute } from '../draws/DrawsRoute';
import { AcceptEstimateAction } from './AcceptEstimateDialog';
import { callDrawsOperation, readDrawsStanding, type DrawsStanding } from '../draws/http-transport';
import { EstimateUnlockSettings } from './EstimateUnlockSettings';
import { useEstimateLock } from './estimate-lock-read';
import type { PacketView } from './PacketPreview';
import { HistoricalLinkUnavailable, HistoricalPapers } from './HistoricalPapers';
import { PreviewScreen } from './PreviewScreen';
import { jobColumns, jobNarrow, jobRows, jobsInStage, stageChoices, type StageChoice } from './jobs-list';
import { NewJobDialog, emptyJobDetails, type JobCreateInput } from './NewJobDialog';
import { SheetChoice, SheetChoices, SheetCount } from '../grid/SheetBar';
import { SheetGrid, SheetJobContext, useNarrowScreen } from '../grid/SheetGrid';
import { BillingRoute } from '../billing/BillingRoute';
import { SettingsPage } from '../settings/SettingsPage';
import type { ThemeNavigationGuard } from '../shell/routes.ts';
import { useDocumentTitle } from './document-title';
import { AppShell } from '../shell/AppShell';
import { areaTitle } from '../shell/nav';
import { jobHref, routeFromHash, type JobRoute, type Route } from '../shell/routes';
import { estimateStatus, removeStatusItem, setStatusItem } from '../shell/status';
import { isHostedOffline, isHostedSyncPaused, subscribeHostedResume } from './hosted-session';
import { useHostedAwaitingConnection, useHostedRuntimeStatus, useHostedSessionActions } from './HostedAuthGate';


export function estimateLockFooterLabel(estimateLock: { locked: boolean; billingHeld?: boolean } | null | undefined): string {
  if (estimateLock?.locked === true) {
    return estimateLock.billingHeld ? 'Historic estimate · billing held' : 'Accepted estimate';
  }
  if (estimateLock) {
    return estimateLock.billingHeld ? 'Unlocked working copy · billing held' : 'Unlocked working copy';
  }
  return 'Acceptance status unavailable';
}

const template = freezeTemplate(templateData as EstimateTemplate);

const routeTitles: Record<Route['name'], string> = {
  home: 'Jobs',
  job: 'Job',
  estimate: 'Estimate',
  preview: 'Estimate',
  schedule: 'Schedule',
  draws: 'Draws',
  billing: 'Billing',
  settings: 'Settings',
};

function emptyRecord(jobId: string, writerId: string): LocalRecord {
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
    writerId,
  };
}

export function JobApp() {
  const [route, setRoute] = useState(() => routeFromHash(window.location.hash));
  const activeJob = 'jobId' in route ? route.jobId : null;
  // Settings uses the job the person came from, and returns to the exact screen.
  const [settingsJobId, setSettingsJobId] = useState(activeJob);
  const settingsBackHref = useRef<string>(window.history.state?.projectsSettingsBack ?? '#/');
  const themeNavigationGuard = useRef<ThemeNavigationGuard | null>(null);
  const [settingsLockReads, setSettingsLockReads] = useState(0);
  const [writerId] = useState(() => `tab-${crypto.randomUUID()}`);
  const [sessions, setSessions] = useState(() => new Map<string, LocalRecord | null>(activeJob ? [[activeJob, null]] : []));
  const [savedJobs, setSavedJobs] = useState<JobListEntry[] | null>(null);
  // Like the other sheets' Show, the Stage choice lasts for the visit.
  const [stageChoice, setStageChoice] = useState<StageChoice>('All');
  const narrow = useNarrowScreen();
  const [listChecked, setListChecked] = useState(false);
  const [deviceRecords, setDeviceRecords] = useState<LocalRecord[]>([]);
  const [openRecords, setOpenRecords] = useState(new Map<string, LocalRecord>());
  const previousOpenRecords = useRef(openRecords);
  const refreshAfterFirstSave = useRef<(() => void) | null>(null);
  const reportRecord = useCallback((record: LocalRecord) => {
    setOpenRecords((current) => new Map(current).set(record.snapshot.jobId, record));
  }, []);

  // The tab title (and the default Save as PDF name) names the screen; a screen showing a document names it more exactly.
  useDocumentTitle(activeJob ? `${routeTitles[route.name]} ${activeJob}` : routeTitles[route.name], 0);

  useEffect(() => {
    function showRoute(next: Route, previousHref: string) {
      if (next.name === 'settings') {
        const backHref = window.history.state?.projectsSettingsBack
          ?? (routeFromHash(previousHref).name === 'settings' ? settingsBackHref.current : previousHref);
        settingsBackHref.current = backHref;
        window.history.replaceState({ ...window.history.state, projectsSettingsBack: backHref }, '');
      }
      if ('jobId' in next) {
        setSessions((current) => current.has(next.jobId) ? current : new Map(current).set(next.jobId, null));
        setSettingsJobId(next.jobId);
      } else if (next.name === 'home') {
        setSettingsJobId(null);
      }
      setRoute(next);
    }
    let shownHref = window.location.hash || '#/';
    const onHash = () => {
      const nextHref = window.location.hash || '#/';
      if (nextHref === shownHref) return;
      const leave = () => {
        showRoute(routeFromHash(nextHref), shownHref);
        shownHref = nextHref;
      };
      const stay = () => window.history.replaceState(window.history.state, '', shownHref);
      if (themeNavigationGuard.current) themeNavigationGuard.current(leave, stay);
      else leave();
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    let live = true;
    let reading = false;
    let savedRead = 0;
    let lastPublishedRead = 0;
    const pendingReads = new Set<number>();
    let unpublished: { request: number; result: JobListResult } | null = null;
    let firstSaveReadPending = false;
    const readSavedJobs = async () => {
      if (document.visibilityState === 'hidden' || isHostedSyncPaused() || isHostedOffline()) return;
      firstSaveReadPending = false;
      const request = ++savedRead;
      pendingReads.add(request);
      const result = await requestJobList();
      pendingReads.delete(request);
      if (!live) return;
      if (result && request > lastPublishedRead && request > (unpublished?.request ?? 0)) {
        unpublished = { request, result };
      }
      // Let a newer in-flight read settle before publishing rows or pausing the session.
      // A timeout or other inconclusive response leaves the latest definitive result eligible.
      const latest = unpublished;
      if (latest && ![...pendingReads].some((pending) => pending > latest.request)) {
        unpublished = null;
        lastPublishedRead = latest.request;
        if ('jobs' in latest.result) setSavedJobs(latest.result.jobs);
        else reportJobListRefusal(latest.result.refusal);
        setListChecked(true);
      } else if (request === savedRead) {
        setListChecked(true);
      }
    };
    refreshAfterFirstSave.current = () => {
      // Supersede pre-save reads even when visibility or the session delays the new read.
      lastPublishedRead = ++savedRead;
      unpublished = null;
      firstSaveReadPending = true;
      void readSavedJobs();
    };
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      if (reading) {
        if (firstSaveReadPending) void readSavedJobs();
        return;
      }
      reading = true;
      void Promise.allSettled([readSavedJobs(), listJobRecords().then((records) => {
        if (!live) return;
        setDeviceRecords(records);
        const pending = records.filter((record) => recordNeedsSync(recordAfterOnline(record)));
        setSessions((current) => {
          const newSessions = pending.filter(({ snapshot }) => !current.has(snapshot.jobId));
          if (!newSessions.length) return current;
          return new Map([...current, ...newSessions.map(({ snapshot }) => [snapshot.jobId, null] as const)]);
        });
      })]).finally(() => { reading = false; });
    };
    refresh();
    // Agents can create a job while Jobs is open. Refresh the visible list without a browser action.
    const timer = route.name === 'home' ? window.setInterval(refresh, 3000) : undefined;
    const unsubResume = subscribeHostedResume(refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      live = false;
      refreshAfterFirstSave.current = null;
      window.clearInterval(timer);
      unsubResume();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [route.name]);

  useEffect(() => {
    const previous = previousOpenRecords.current;
    previousOpenRecords.current = openRecords;
    // The first confirmed base can give the open job a saved Stage before the Jobs route is visited again.
    for (const [jobId, record] of openRecords) {
      if (previous.get(jobId)?.baseRevision === null && record.baseRevision !== null && !record.conflict && !record.tabNotice) {
        refreshAfterFirstSave.current?.();
        break;
      }
    }
  }, [openRecords]);

  const [newJobOpen, setNewJobOpen] = useState(false);
  const newJobButton = useRef<HTMLButtonElement>(null);
  const reopenDetails = useRef(emptyJobDetails);

  async function newJob({ jobId, ...details }: JobCreateInput, revision: 1 | null) {
    const initial = emptyRecord(jobId, writerId);
    initial.snapshot = { ...initial.snapshot, ...details };
    initial.baseRevision = revision;
    initial.saveState = revision === null ? 'local' : 'synced';
    const record = recordAfterOpenSave(initial, await persistRecord(initial));
    if (revision === null && (!record.stored || record.browserSaveError || record.tabNotice)) return false;
    broadcastStored(record);
    reportRecord(record);
    setSessions((current) => new Map(current).set(jobId, record));
    reopenDetails.current = emptyJobDetails;
    setNewJobOpen(false);
    window.location.hash = jobHref(jobId);
    return true;
  }

  const local = new Map(deviceRecords.map((record) => [record.snapshot.jobId, record]));
  for (const [jobId, record] of openRecords) local.set(jobId, record);
  // Jobs this browser stores that no workspace on this tab holds open: an agent reads their stored copy.
  const storedOnly = deviceRecords.map((record) => record.snapshot.jobId).filter((jobId) => !openRecords.has(jobId)).sort().join(' ');
  useEffect(() => {
    if (!storedOnly || !isDevicePageOrigin(location.origin) || !navigator.locks) return undefined;
    const unregister = storedOnly.split(' ').map((jobId) => registerDeviceAdapter(storedJobAdapter(jobId, loadRecord)));
    return () => unregister.forEach((remove) => remove());
  }, [storedOnly]);
  const jobs = visibleJobs(savedJobs ?? [], local.values());
  const allJobs = jobs.length;
  const shownJobs = jobsInStage(jobs, stageChoice);
  const rootStage = { hasEstimate: false, accepted: false };
  const settingsOpen = route.name === 'settings';
  const settingsJob = settingsJobId ? local.get(settingsJobId) : undefined;
  const settingsLock = useEstimateLock(settingsJobId, settingsOpen ? 'settings' : undefined, settingsJob, settingsLockReads);

  return (
    <>
      {[...sessions].map(([jobId, initialRecord]) => (
        <SheetJobContext.Provider key={jobId} value={jobId}>
          <JobWorkspace
            jobId={jobId}
            route={'jobId' in route && route.jobId === jobId ? route : null}
            jobCount={allJobs}
            jobStage={jobs.find((job) => job.jobId === jobId)?.stage ?? null}
            jobContractStage={jobs.find((job) => job.jobId === jobId)?.contractStage}
            initialRecord={initialRecord}
            writerId={writerId}
            reportRecord={reportRecord}
          />
        </SheetJobContext.Provider>
      ))}
      {route.name === 'billing' ? (
        <AppShell route={route} jobId="" stage={rootStage} jobCount={allJobs} title={null}>
          <div className="estimate-app billing-shell">
            <BillingRoute view={route.view} jobIds={(savedJobs ?? []).map((job) => job.jobId)} />
          </div>
        </AppShell>
      ) : null}
      {route.name === 'settings' ? (
        <SettingsPage route={route} backHref={settingsBackHref.current} jobCount={allJobs} themeNavigationGuard={themeNavigationGuard} estimateSettings={
          settingsJobId && settingsLock && settingsLock.history.length > 0 ? (
            <EstimateUnlockSettings key={settingsJobId} jobId={settingsJobId} lock={settingsLock} onChange={() => setSettingsLockReads((count) => count + 1)} />
          ) : undefined
        } />
      ) : null}
      {route.name === 'home' ? (
        <AppShell route={route} jobId="" stage={rootStage} jobCount={allJobs} title={areaTitle(route)}
          actions={<button ref={newJobButton} type="button" className="button button-main" onClick={() => setNewJobOpen(true)}>New job</button>}>
          {newJobOpen ? <NewJobDialog initialDetails={reopenDetails.current} onCreate={newJob} onClose={(details) => {
            reopenDetails.current = details ?? emptyJobDetails;
            setNewJobOpen(false);
            requestAnimationFrame(() => newJobButton.current?.focus());
          }} /> : null}
          <div className="estimate-app jobs-shell">
            {jobs.length > 0 ? (
              <SheetGrid table="jobs" label="Jobs" columns={jobColumns} narrow={jobNarrow} rows={jobRows(shownJobs)} rowNoun="jobs"
                empty={stageChoice === 'All' ? 'No jobs yet.' : `No ${stageChoice} jobs.`}
                toolbarActions={<>
                  <SheetChoices narrow={narrow}>
                    <SheetChoice label="Stage" value={stageChoice} options={stageChoices} onChange={setStageChoice} />
                  </SheetChoices>
                  <SheetCount shown={shownJobs.length} total={allJobs} noun="jobs" />
                </>} />
            ) : (
              <p className="page-state">{savedJobs ? 'No jobs yet.' : listChecked ? 'Jobs unavailable.' : 'Loading jobs…'}</p>
            )}
            {[...local.values()].filter((record) => record.baseRevision === null).map((record) => (
              <UnsentJobStatus key={record.snapshot.jobId} record={record} />
            ))}
          </div>
        </AppShell>
      ) : null}
    </>
  );
}

function UnsentJobStatus({ record }: { record: LocalRecord }) {
  const key = `job-list:${record.snapshot.jobId}`;
  const awaitingConnection = useHostedAwaitingConnection();
  useEffect(() => {
    setStatusItem({ ...estimateStatus(record, false, false, undefined, false, undefined, awaitingConnection), key, name: record.snapshot.jobId });
  }, [key, record, awaitingConnection]);
  useEffect(() => () => removeStatusItem(key), [key]);
  return null;
}

/** Keep a visited job's draft and recovery state in its own workspace when another job or area is on screen. */
function JobWorkspace({ jobId, route, jobCount, jobStage, jobContractStage, initialRecord, writerId, reportRecord }: {
  jobId: string;
  route: JobRoute | null;
  jobCount: number;
  jobStage: JobListEntry['stage'];
  jobContractStage: JobListEntry['contractStage'];
  initialRecord: LocalRecord | null;
  writerId: string;
  reportRecord: (record: LocalRecord) => void;
}) {
  // Whether the estimate is accepted (the job has a Draw book), read from the local API on each screen change. The
  // navigation opens Draws only then.
  const hostedRuntime = useHostedRuntimeStatus();
  const hostedActions = useHostedSessionActions();
  const hostedPaused = isHostedSyncPaused(hostedRuntime);
  const awaitingConnection = useHostedAwaitingConnection();
  const [drawsStanding, setDrawsStanding] = useState<DrawsStanding | null>(null);
  const [drawsReads, setDrawsReads] = useState(0);
  const screen = route?.name;
  useEffect(() => {
    if (!screen) return;
    let live = true;
    void readDrawsStanding(jobId).then((standing) => live && setDrawsStanding(standing));
    return () => {
      live = false;
    };
  }, [jobId, screen, drawsReads]);
  const [schedule, setSchedule] = useState<JobScheduleFacts>('loading');
  useEffect(() => {
    if (screen !== 'job') return;
    if (isHostedSyncPaused()) {
      setSchedule('unavailable');
      return;
    }
    let live = true;
    setSchedule('loading');
    void httpScheduleTransport().read(jobId).then(
      (saved) => { if (live) setSchedule(saved ? jobSchedule(saved.document) : null); },
      () => { if (live) setSchedule('unavailable'); },
    );
    return () => { live = false; };
  }, [jobId, screen, drawsReads]);
  const reloadDraws = useCallback(() => setDrawsReads((count) => count + 1), []);
  const [record, setRecord] = useState(initialRecord);
  const estimateLock = useEstimateLock(jobId, screen === 'preview' ? undefined : screen, record, drawsReads);
  const hasEstimate = Boolean(record?.snapshot.draft);
  const [preview, setPreview] = useState<DocumentPreview | null>(null);
  const [fileError, setFileError] = useState('');
  const [storeError, setStoreError] = useState('');
  // Typed estimate input not yet in the draft lives here, not in the Estimate screen, so switching screens keeps it and its preview block.
  const [pendingEdits, setPendingEdits] = useState<PendingEstimateEdits>(noPendingEstimateEdits);
  const [recoveryError, setRecoveryError] = useState('');
  const [packetView, setPacketView] = useState<PacketView>('proposal');
  // The page reads the local API once when it loads; Preview pins only after that read has settled.
  const [loadRefreshSettled, setLoadRefreshSettled] = useState(Boolean(initialRecord));
  const [checkingApi, setCheckingApi] = useState(false);
  const [onlineResumeTick, setOnlineResumeTick] = useState(0);
  const checkingApiRef = useRef(false);
  const recordRef = useRef<LocalRecord | null>(null);
  const unsavedEdit = record?.snapshot.draft ? pendingEditsBlockPreview(pendingEdits, template, record.snapshot.draft) : false;
  const unsavedEditRef = useRef(false);
  unsavedEditRef.current = unsavedEdit;
  const commitSerial = useRef(0);
  recordRef.current = record;
  useEffect(() => {
    if (record) reportRecord(record);
  }, [record, reportRecord]);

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

  /**
   * Load a newer saved revision from the local API, such as one an agent wrote, into a copy with nothing waiting to
   * sync. A copy with unsaved edits keeps them; its next sync shows the newer revision as a conflict.
   */
  const refreshSavedCopy = useCallback(async () => {
    // Typed input that is not in the draft yet (a manual cost or quantity) holds the refresh, so it is never dropped.
    if (unsavedEditRef.current || isHostedSyncPaused()) return;
    await refreshFromApi(jobId, { writerId, hold: () => unsavedEditRef.current }).then((refresh) => {
      setRecord((current) => {
        if (!current) return current;
        const visible = recordAfterApiRefresh(current, refresh, unsavedEditRef.current);
        if (visible === current) return current;
        recordRef.current = visible;
        return visible;
      });
    }).catch(() => undefined);
  }, [jobId, writerId]);

  useEffect(() => {
    let live = true;
    let opening = false;
    async function openCopy() {
      if (opening || recordRef.current) return;
      opening = true;
      try {
        const stored = await loadRecord(jobId);
        if (!live) return;
        const loaded = stored ?? (isHostedSyncPaused() ? 'auth_required' as const : await loadApiJob(jobId, writerId));
        if (!live) return;
        if (typeof loaded === 'string') {
          setStoreError(
            loaded === 'auth_required'
              ? 'Your Cloudflare Access session ended. Sign in with Cloudflare Access to load this job.'
              : loaded === 'forbidden'
                ? 'Access to this job was refused.'
                : loaded === 'unreachable'
                  ? 'Could not reach the server to check for this job.'
                  : 'The server could not load this job.',
          );
          setLoadRefreshSettled(true);
          return;
        }
        const chosen = recordForOpenJob(recordRef.current, loaded);
        if (chosen) {
          const opened = !isHostedSyncPaused() && chosen.saveState === 'offline' && chosen.syncError !== 'forbidden'
            ? { ...chosen, saveState: 'local' as const, syncError: undefined, syncRefusal: undefined }
            : chosen;
          const visible = { ...opened, writerId };
          recordRef.current = visible;
          setRecord(visible);
          if (stored && !isHostedSyncPaused()) {
            void refreshSavedCopy().finally(() => live && setLoadRefreshSettled(true));
            return;
          }
        }
        setStoreError('');
        setLoadRefreshSettled(true);
      } catch {
        if (live) {
          setLoadRefreshSettled(true);
          setStoreError('This browser store could not be read. Nothing was replaced.');
        }
      } finally {
        opening = false;
      }
    }
    if (!recordRef.current) void openCopy();
    // Returning to the tab checks the local API again.
    const onFocus = () => {
      if (document.visibilityState === 'hidden' || isHostedSyncPaused()) return;
      if (recordRef.current) void refreshSavedCopy();
      else void openCopy();
    };
    const onResume = () => {
      reloadDraws();
      if (recordRef.current) void refreshSavedCopy();
      else void openCopy();
    };
    const unsubResume = subscribeHostedResume(onResume);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      live = false;
      unsubResume();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [jobId, writerId, refreshSavedCopy, reloadDraws]);

  const active = route !== null && screen !== 'preview';
  useEffect(() => {
    if (active && recordRef.current) void refreshSavedCopy();
  }, [active, refreshSavedCopy]);

  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => {
      const current = recordRef.current;
      // A typed quantity or manual cost not yet in the draft also warns. An edit still saving to IndexedDB (!stored) also warns.
      if (!unsavedEditRef.current && (!current || (current.stored && !current.tabNotice && !current.browserSaveError))) return;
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
      if (stored.writerId && stored.writerId === writerId) return;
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
    const channel = new BroadcastChannel(jobBroadcastName(jobId));
    channel.onmessage = (event: MessageEvent<{ localRevision?: number; baseRevision?: number | null; writerId?: string }>) => {
      const revision = event.data?.localRevision;
      const sender = event.data?.writerId;
      const current = recordRef.current;
      if (!current || typeof revision !== 'number') return;
      if (sender && sender === writerId) return;
      if (!shouldLoadBroadcast(current, revision, event.data?.baseRevision)) return;
      loadAnnouncedCopy();
    };
    return () => channel.close();
  }, [jobId, writerId]);

  useEffect(() => {
    if (!unsavedEdit && heldBroadcast.current) loadAnnouncedCopy();
  }, [unsavedEdit]);

  useEffect(() => {
    if (!record || !recordNeedsSync(record) || hostedPaused || isHostedOffline(hostedRuntime)) return undefined;
    const applyFlush = (next: LocalRecord) => {
      setRecord((current) => {
        if (!current) return next;
        const visible = reconcileSyncResult(current, next);
        recordRef.current = visible;
        return visible;
      });
    };
    const timer = window.setTimeout(() => {
      if (isHostedSyncPaused() || isHostedOffline()) return;
      void flushJob(jobId, applyFlush).then((next) => {
        if (!next) return;
        applyFlush(next);
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [jobId, record, hostedPaused, hostedRuntime, onlineResumeTick]);

  useEffect(() => {
    const resumePending = () => {
      if (isHostedSyncPaused() || isHostedOffline()) return;
      const current = recordRef.current;
      if (!current) return;
      const next = recordAfterOnline(current);
      if (next !== current) {
        recordRef.current = next;
        setRecord(next);
      } else if (recordNeedsSync(current)) {
        setOnlineResumeTick((count) => count + 1);
      }
    };
    const unsubResume = subscribeHostedResume(resumePending);
    window.addEventListener('online', resumePending);
    return () => {
      unsubResume();
      window.removeEventListener('online', resumePending);
    };
  }, []);

  const commit = useCallback(async (next: LocalRecord, purpose: 'edit' | 'resolution' = 'edit') => {
    const serial = ++commitSerial.current;
    const stamped = { ...next, writerId };
    recordRef.current = stamped;
    setRecord(stamped);
    const saved = await persistRecord(stamped, purpose);
    if (serial !== commitSerial.current) return saved;
    const visible = saved.browserSaveError ? { ...stamped, stored: false, browserSaveError: true } : saved;
    recordRef.current = visible;
    setRecord(visible);
    broadcastStored(visible);
    return visible;
  }, [writerId]);
  const isCurrentPreviewRecord = useCallback((candidate: LocalRecord) => (
    recordRef.current === candidate && !unsavedEditRef.current
  ), []);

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

  const ownerItemRetry = useRef<{ key: string; input: Record<string, unknown> } | null>(null);
  async function updateOwnerItem(target: { lineId?: string; itemId?: string; ownerSupplied: boolean }) {
    const current = recordRef.current;
    if (!current || !canPinPreview(current, false)) return 'Let this estimate save before changing who supplies the item.';
    const key = JSON.stringify(target);
    const earlier = ownerItemRetry.current;
    if (earlier && earlier.key !== key) return 'Retry the previous owner item change to confirm its result first.';
    const input = earlier?.input ?? { ...target, jobId, baseRevision: current.baseRevision, requestId: crypto.randomUUID() };
    ownerItemRetry.current = { key, input };
    const outcome = await callDrawsOperation('estimate.set_owner_item', input);
    if (!outcome.ok) {
      if (!['server_unreachable', 'job_save_busy'].includes(outcome.error.code)) ownerItemRetry.current = null;
      return outcome.error.message;
    }
    ownerItemRetry.current = null;
    const refreshed = await refreshFromApi(jobId, { hold: () => recordRef.current !== current });
    if (recordRef.current !== current || refreshed.status === 'skipped') return 'Owner item saved. Finish your other edits to refresh this estimate.';
    if (refreshed.status === 'unavailable') return 'Owner item saved. Reopen the estimate to see the latest sheet.';
    const visible = recordAfterApiRefresh(current, refreshed);
    if (visible !== current) {
      recordRef.current = visible;
      setRecord(visible);
      broadcastStored(visible);
    }
    return null;
  }

  /** A Customer to furnish edit lands on the rows saved at this copy's revision, read first when the copy lacks them. */
  function updateCustomerFurnished(recipe: (draft: EstimateDraft) => EstimateDraft) {
    const jobId = recordRef.current?.snapshot.jobId;
    if (!jobId) return Promise.resolve(customerFurnishedMovedText);
    return editCustomerFurnished(() => recordRef.current, () => readSavedCustomerFurnished(jobId), recipe, (draft) => updateDraft(() => draft));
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
    const saved = await removeSavedDocument({ ...current, writerId }, document.id);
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
    broadcastStored(saved);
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
              writerId,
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

  const workspace = useMemo<JobWorkspaceHandle>(() => ({
    jobId, writerId,
    get: () => recordRef.current,
    set: (next) => {
      recordRef.current = next;
      setRecord(next);
    },
    update: (recipe) => setRecord((live) => {
      const visible = recipe(live);
      if (visible !== live) recordRef.current = visible;
      return visible;
    }),
    commit, load: loadRecord, broadcast: broadcastStored,
    checking: () => checkingApiRef.current,
    setChecking: (checking) => {
      checkingApiRef.current = checking;
      setCheckingApi(checking);
    },
    setError: setRecoveryError,
  }), [jobId, writerId, commit]);
  const screenOpenRef = useRef(false);
  const pendingEditsRef = useRef(pendingEdits);
  pendingEditsRef.current = pendingEdits;
  const deviceChoices = useMemo(() => createJobDeviceActions({
    workspace,
    screenOpen: () => screenOpenRef.current,
    pending: () => pendingEditsRef.current,
  }), [workspace]);
  const recordLoaded = record !== null;
  const devicePage = isDevicePageOrigin(window.location.origin) && typeof navigator !== 'undefined' && Boolean(navigator.locks);
  useEffect(() => {
    if (!recordLoaded || !devicePage) return undefined;
    return registerDeviceAdapter(deviceChoices.adapter);
  }, [deviceChoices, recordLoaded, devicePage]);

  /** A click acts only on the copy it was made on; a choice settled meanwhile, by an agent or another tab, wins. */
  function chooseOnScreen(run: (workspace: JobWorkspaceHandle) => unknown) {
    const seen = recordRef.current;
    void deviceChoices.chooseHuman(async () => {
      if (recordRef.current === seen) await run(workspace);
    });
  }
  const retrySync = () => {
    if (isHostedSyncPaused()) {
      void hostedActions.recheck().then(() => {
        if (!isHostedSyncPaused()) chooseOnScreen(retryJobSync);
      });
      return;
    }
    chooseOnScreen(retryJobSync);
  };
  const keepThisCopy = () => chooseOnScreen(keepJobCopy);
  const useOther = () => chooseOnScreen(useOtherJobCopy);

  function startEstimate() {
    const current = recordRef.current;
    if (!current || !detailsReady(current.snapshot)) return;
    if (!current.snapshot.draft) {
      updateSnapshot((snapshot) => ({ ...snapshot, draft: deriveDraft(template, jobId) }));
    }
    window.location.hash = jobHref(jobId, 'estimate');
  }

  // The job record's save state goes to the status footer, on every screen; it is no longer a line at the top.
  const onEstimateScreen = screen === 'estimate';
  const jobPage = screen === 'job';
  const amountLocked = estimateLock?.locked === true;
  const lockLabel = estimateLockFooterLabel(estimateLock);
  // The job record's item shows on the screens that show that record: the Job page, Estimate and Preview.
  const jobRecordOpen = screen === 'job' || screen === 'estimate' || screen === 'preview';
  screenOpenRef.current = jobRecordOpen;
  useEffect(() => {
    if (!record || !jobRecordOpen) return;
    const hostedAuthAction = hostedRuntime.kind === 'auth_required'
      ? { label: 'Sign in with Cloudflare Access', run: () => void hostedActions.reenter() }
      : undefined;
    const status = estimateStatus(record, !jobPage && unsavedEdit, onEstimateScreen, retrySync, jobPage, hostedAuthAction, awaitingConnection);
    setStatusItem(onEstimateScreen && hasEstimate
      ? { ...status, short: `${lockLabel} · ${status.short}`, detail: `${lockLabel}. ${status.detail}` }
      : status);
  });
  useEffect(() => {
    if (jobRecordOpen) return () => removeStatusItem('estimate');
  }, [jobRecordOpen]);

  if (!route) return null;
  const stage = {
    hasEstimate: Boolean(record?.snapshot.draft),
    accepted: drawsStanding?.kind === 'accepted',
    toConfirm: jobPage && typeof schedule === 'object' ? schedule?.toConfirm : null,
  };
  // Inside a job the header line names the job, with its customer beside it; its parts are the tabs under it.
  const customer = record?.snapshot.customerName || null;
  const shell = (children: ReactNode, actions?: ReactNode, title: string | null = 'Job', meta?: ReactNode) => (
    <AppShell route={route} jobId={jobId} customer={customer} stage={stage} jobCount={jobCount} title={title} actions={actions} meta={meta} showJobTabs={record !== null}>
      {children}
    </AppShell>
  );

  if (!record) {
    return shell(
      <div className="estimate-app">
        {storeError ? <p className="field-error" role="alert">{storeError}</p> : null}
        {!storeError && <p className="page-state">{loadRefreshSettled ? 'This job was not found on this device or the server.' : 'Loading job…'}</p>}
        {loadRefreshSettled && <a className="button" href="#/">Back to Jobs</a>}
      </div>,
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
  const workingNames = workingDraft && readEstimateDraft(workingDraft);
  const acceptedDraft = estimateLock?.acceptedDraft && readEstimateDraft(estimateLock.acceptedDraft);
  const categoryNames = new Map(workingNames?.categories.map(({ categoryId, name }) => [categoryId, name]));
  const itemNames = new Map(workingNames?.items.map(({ itemId, name }) => [itemId, name]));
  const lineNames = new Map(workingNames?.lines.map(({ lineId, name }) => [lineId, name]));
  const screenDraft = amountLocked ? (acceptedDraft ? {
    ...acceptedDraft,
    categories: acceptedDraft.categories.map((category) => ({ ...category, name: categoryNames.get(category.categoryId) ?? category.name })),
    items: acceptedDraft.items.map((item) => ({ ...item, name: itemNames.get(item.itemId) ?? item.name })),
    lines: acceptedDraft.lines.map((line) => ({ ...line, name: lineNames.get(line.lineId) ?? line.name })),
  } : null) : workingDraft;
  const estimateActions = onEstimate ? (
    <>
      <button type="button" className="button" data-head-primary={estimateLock && !amountLocked ? undefined : 'phone'}
        onClick={() => { window.location.hash = jobHref(jobId, 'preview'); }} disabled={!amountLocked && !canPinPreview(record, unsavedEdit)}>Preview</button>
      {estimateLock && !amountLocked ? (
        <AcceptEstimateAction
          jobId={jobId}
          estimateRevision={record.baseRevision}
          lines={workingDraft?.lines.filter((line) => !line.ownerSupplied) ?? []}
          groupedItems={workingNames?.items.filter((item) => item.grouped)}
          hasOwnerItems={workingDraft?.lines.some((line) => line.ownerSupplied)}
          existingBook={drawsStanding?.kind === 'accepted' ? drawsStanding.state.book : undefined}
          blocked={estimateLock.billingHeld
            ? 'Billing on this job is held until a contract and funding basis is approved.'
            : estimateLock.drawRevision !== null && drawsStanding?.kind !== 'accepted'
              ? 'The saved Draw book is unavailable.'
              : canPinPreview(record, unsavedEdit) ? null : 'Accept uses the estimate saved on the local API. Finish your edits and let it save first.'}
          onAccepted={() => {
            reloadDraws();
            const current = routeFromHash(window.location.hash);
            if (current.name === 'estimate' && current.jobId === jobId) window.location.hash = jobHref(jobId, 'draws');
          }}
        />
      ) : null}
    </>
  ) : null;
  const onPreview = route.name === 'preview';
  // The Job page's one action: start the estimate once the customer's name and site are in.
  const jobActions = (route.name === 'job' || route.name === 'estimate') && !record.snapshot.draft ? (
    <button type="button" className="button button-main" onClick={startEstimate} disabled={!ready}>Start estimate</button>
  ) : null;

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
            <button type="button" className="button" onClick={useOther} disabled={checkingApi}>{checkingApi ? 'Checking API...' : recovery.otherLabel}</button>
          </div>
        </section>
      ) : null}
      {route.name === 'preview' && route.unavailableAccepted ? (
        <HistoricalLinkUnavailable jobId={jobId} />
      ) : route.name === 'preview' && route.accepted ? (
        <HistoricalPapers jobId={jobId} selection={route.accepted} view={packetView} onViewChange={setPacketView} />
      ) : onPreview ? (
        <PreviewScreen record={record} unsavedEdit={unsavedEdit} loadRefreshSettled={loadRefreshSettled}
          refreshSavedCopy={refreshSavedCopy} isCurrent={isCurrentPreviewRecord} onPin={commit}
          view={packetView} onViewChange={setPacketView} />
      ) :<div className={onEstimate ? 'estimate-app estimate-shell' : 'estimate-app'}>
        {onEstimate ? (
          screenDraft ? <TypedRevertChoices.Provider value={devicePage ? deviceChoices.registerRevert : null}><EstimateScreen draft={screenDraft} amountLocked={amountLocked} drawBook={drawsStanding?.kind === 'accepted' ? drawsStanding.state.book : undefined} onChange={updateDraft} pending={pendingEdits} onPendingChange={setPendingEdits} documents={record.snapshot.documents} onCustomerFurnishedEdit={updateCustomerFurnished}
            acceptedProjectCostCents={estimateLock?.acceptedProjectCostCents}
            onOwnerItem={estimateLock?.canSetOwnerItems ? updateOwnerItem : undefined}
            onOwnerAdjusted={estimateLock?.canAdjustOwnerItems && drawsStanding?.kind === 'accepted' && drawsStanding.source === 'server' ? reloadDraws : undefined} /></TypedRevertChoices.Provider>
            : <p className="page-state">The accepted estimate is unavailable.</p>
        ) : (
          <JobPage record={record} standing={drawsStanding} stage={jobStage} contractStage={jobContractStage} schedule={schedule}
            onStart={startEstimate}
            onDetail={(field, value) => updateSnapshot((snapshot) => ({ ...snapshot, [field]: value }))}
            onOpen={reopenDocument} onRemove={removeDocument} onAttach={attachFile} preview={preview} fileError={fileError} />
        )}
      </div>}
    </>,
    onEstimate ? estimateActions : jobActions,
    onPreview ? null : onEstimate ? 'Estimate' : 'Job',
    onEstimate && screenDraft ? <EstimateHeaderFacts draft={screenDraft} locked={amountLocked} billingHeld={Boolean(estimateLock?.billingHeld)} previouslyAccepted={Boolean(estimateLock?.history.length)} onChange={updateDraft} />
      : undefined,
  );
}
