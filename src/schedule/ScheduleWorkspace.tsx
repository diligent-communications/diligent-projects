/**
 * The Schedule screen with its offline draft: device storage across reloads, sync through a host transport, and
 * conflict recovery that shows what differs and lets the person choose which copy to keep.
 *
 * - A device copy with no unsent edits (`synced`) takes any newer saved revision: on load, when the host passes a
 *   newer `server`, and on reconnect, focus or Check now. Unsent edits are never replaced.
 * - Sync runs through `createScheduleSyncController`: real backoff timers after a failure, never a tight loop.
 * - A copy taken from the server is written to the device at once, so a schedule that was only viewed opens offline.
 * - When the host could not read the server (`serverState="unknown"`) and the device has nothing, the screen says so
 *   and offers Check again instead of Start schedule; reconnect and focus read the server too.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ScheduleEdit } from './engine';
import type { IsoDate, ScheduleDocument } from './model';
import {
  adoptNewerServer,
  editLocal,
  localFromServer,
  scheduleDifferences,
  scheduleSaveText,
  type LocalSchedule,
} from './offline-draft';
import { ScheduleScreen } from './ScheduleScreen';
import { clearTabCountMotion, hasPendingSheetEdit, removeStatusItem, scheduleStatus, setStatusItem, setTabCount } from '../shell/status';
import { needsConfirmation } from './engine';
import { browserScheduleDraftStorage, type ScheduleDraftStorage } from './storage';
import {
  createScheduleSyncController,
  openScheduleDraft,
  queueScheduleStart,
  readWhenMissing,
  sendScheduleStart,
  type ScheduleNotice,
  type ScheduleSyncController,
  type ScheduleStartRequest,
  type ScheduleTransport,
  type ServerReadState,
} from './sync';
import { defaultScheduleTemplateId } from './templates';
import { StartScheduleDialog, type StartScheduleFields } from './StartScheduleDialog';
import type { StartScheduleOutcome } from './start-schedule-form';
import { registerDeviceAdapter, withDeviceSubjectLock } from '../offline/device-edits-bridge';
import { createScheduleDeviceActions } from '../offline/schedule-device-edits';
import { HostedAuthRequiredError, isHostedSyncPaused, subscribeHostedResume } from '../ui/hosted-session';
import { useHostedRuntimeStatus, useHostedSessionActions } from '../ui/HostedAuthGate';

type Notice = ScheduleNotice;

function ConflictPanel({ record, onKeep, onUseServer }: { record: LocalSchedule; onKeep: () => void; onUseServer: () => void }) {
  const [confirm, setConfirm] = useState<'keep' | 'drop' | null>(null);
  if (!record.conflict) return null;
  const lines = scheduleDifferences(record.document, record.conflict.serverDocument);
  const revision = record.conflict.serverRevision;
  return (
    <section className="sync-panel is-conflict" aria-label="Choose which schedule to keep">
      <p className="sync-title">
        Revision {revision} was saved elsewhere while this device had unsent edits.
        {lines.length === 0 ? ' The two copies have the same tasks and dates.' : ' This device first, then the saved copy:'}
      </p>
      {lines.length > 0 && (
        <ul className="sync-differences">
          {lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      <div className="sync-actions">
        {confirm === 'keep' ? (
          <span className="inline-confirm" role="group" aria-label="Keep this device's copy?">
            <span>This replaces revision {revision} whole with this device&apos;s copy, including every value listed above. A change made only in revision {revision} is undone.</span>
            <button type="button" className="button button-main" onClick={() => { setConfirm(null); onKeep(); }}>Keep my copy</button>
            <button type="button" className="button" onClick={() => setConfirm(null)}>Cancel</button>
          </span>
        ) : confirm === 'drop' ? (
          <span className="inline-confirm" role="group" aria-label="Use the saved copy?">
            <span>This drops the edits on this device.</span>
            <button type="button" className="button button-danger" onClick={() => { setConfirm(null); onUseServer(); }}>Use saved copy</button>
            <button type="button" className="button" onClick={() => setConfirm(null)}>Cancel</button>
          </span>
        ) : (
          <>
            <button type="button" className="button button-main" onClick={() => setConfirm('keep')}>Keep my copy</button>
            <button type="button" className="button" onClick={() => setConfirm('drop')}>Use saved copy</button>
          </>
        )}
      </div>
    </section>
  );
}

function RefusedPanel({ onSendAgain, onUseSaved }: { onSendAgain: () => void; onUseSaved?: () => void }) {
  const [asking, setAsking] = useState(false);
  return (
    <section className="sync-panel is-refused" aria-label="Save refused">
      <p className="sync-title">The last save was refused.</p>
      <div className="sync-actions">
        <button type="button" className="button button-main" onClick={onSendAgain}>Send again</button>
        {onUseSaved && (asking ? (
          <span className="inline-confirm" role="group" aria-label="Use the saved copy?">
            <span>This drops the edits on this device and shows what is saved.</span>
            <button type="button" className="button button-danger" onClick={() => { setAsking(false); onUseSaved(); }}>Use saved copy</button>
            <button type="button" className="button" onClick={() => setAsking(false)}>Cancel</button>
          </span>
        ) : (
          <button type="button" className="button" onClick={() => setAsking(true)}>Use saved copy</button>
        ))}
      </div>
    </section>
  );
}

export function ScheduleWorkspace({
  jobId,
  today,
  server,
  serverState = 'read',
  transport,
  storage: givenStorage,
}: {
  jobId: string;
  today: IsoDate;
  /** The saved schedule when the host read it, or null when the job has none. A newer one replaces a synced copy. */
  server: { revision: number; document: ScheduleDocument } | null;
  /** `unknown` when the host could not read the server: a null `server` then does not mean the job has no schedule. */
  serverState?: ServerReadState;
  /** How to reach `schedule.save` and `schedule.read`. Without it, edits stay on this device. */
  transport?: ScheduleTransport;
  storage?: ScheduleDraftStorage;
}) {
  const hostedRuntime = useHostedRuntimeStatus();
  const hostedActions = useHostedSessionActions();
  const storage = useMemo(() => givenStorage ?? browserScheduleDraftStorage(), [givenStorage]);
  // Read the device copy once. Loading can move an unreadable entry aside, so it must not run twice.
  // A copy taken from the server is written to the device here, so it survives an offline reload.
  const [initial] = useState(() => openScheduleDraft(storage, jobId, server, serverState));
  const [notice, setNotice] = useState<Notice>(initial.notice);
  const [record, setRecordState] = useState<LocalSchedule | null>(initial.record);
  const recordRef = useRef(record);
  const confirmation = useRef<{ document: ScheduleDocument; taskId: string; requestId?: string } | null>(null);
  const [countChange, setCountChange] = useState<{ from: number; to: number } | null>(null);
  const [saved, setSaved] = useState<{ requestId: string; revision: number } | null>(null);
  const [persistFailed, setPersistFailed] = useState(!initial.persisted);
  const persistFailedRef = useRef(persistFailed);
  // Whether the job is known to have no schedule. Until then Start schedule is not offered.
  const [knownEmpty, setKnownEmpty] = useState(initial.knownEmpty);
  const knownEmptyRef = useRef(knownEmpty);
  knownEmptyRef.current = knownEmpty;
  const [checking, setChecking] = useState(false);
  const [startButton, setStartButton] = useState<HTMLButtonElement | null>(null);
  const startButtonRef = useRef<HTMLButtonElement | null>(null);
  const [startFields, setStartFields] = useState<StartScheduleFields>({ templateId: defaultScheduleTemplateId, anchor: '' });

  const setRecord = useCallback(
    (next: LocalSchedule, alreadyPersisted = false) => {
      if (next.saveState === 'conflict' || next.saveState === 'refused') confirmation.current = null;
      recordRef.current = next;
      setRecordState(next);
      persistFailedRef.current = !alreadyPersisted && !storage.save(next);
      setPersistFailed(persistFailedRef.current);
    },
    [storage],
  );

  // The host passed a newer saved revision (an agent or another device saved). Unsent edits are kept.
  useEffect(() => {
    if (serverState !== 'read') return;
    const current = recordRef.current;
    const next = adoptNewerServer(current, jobId, server);
    if (next && next !== current) {
      setRecord(next);
      if (current) setNotice({ tone: 'info', text: `Updated to saved revision ${next.baseRevision}.` });
    }
    if (!next) setKnownEmpty(true);
  }, [server, serverState, jobId, setRecord]);

  // Another tab of this app changed the same job's draft.
  useEffect(
    () =>
      storage.subscribe(jobId, (loaded) => {
        const current = storage.peek(jobId);
        if (current === 'unknown') return;
        confirmation.current = null;
        setCountChange(null);
        setSaved(null);
        recordRef.current = current;
        setRecordState(current);
        if (loaded.status === 'none' && !current) setKnownEmpty(true);
        persistFailedRef.current = false;
        setPersistFailed(false);
        setNotice({ tone: 'info', text: 'Updated from another tab.' });
      }),
    [storage, jobId],
  );

  const controller = useRef<ScheduleSyncController | null>(null);
  const checkMissing = useRef<((explicit?: boolean) => Promise<void>) | null>(null);
  useEffect(() => {
    if (!transport) return;
    const sync = createScheduleSyncController(
      { get: () => recordRef.current, set: setRecord },
      transport,
      {
        draftWorkspace: () => storage.workspaceOf?.(jobId) ?? null,
        onFirstSend: ({ jobId: sentJob, requestId, document }) => {
          const action = confirmation.current;
          if (sentJob === jobId && action?.document === document) action.requestId = requestId;
        },
        onSaved: ({ jobId: savedJob, requestId, revision }) => {
          const action = confirmation.current;
          if (savedJob !== jobId || action?.requestId !== requestId) return;
          confirmation.current = null;
          const expected = action.document.tasks.find((task) => task.taskId === action.taskId);
          const actual = recordRef.current?.document.tasks.find((task) => task.taskId === action.taskId);
          if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches
            && !hasPendingSheetEdit('schedule') && expected && actual?.confirmed === expected.confirmed
            && actual?.confirmedForStart === expected.confirmedForStart
            && actual?.confirmedForContact === expected.confirmedForContact) setSaved({ requestId, revision });
        },
      },
    );
    controller.current = sync;
    let live = true;
    let reading = false;
    // Nothing on this device and the server state unknown: read it, so a schedule saved elsewhere comes back.
    const missing = async (explicit = false) => {
      if (reading || recordRef.current || startButtonRef.current) return;
      if (isHostedSyncPaused()) {
        if (!explicit) return;
        await hostedActions.recheck();
        if (!live || isHostedSyncPaused()) return;
      }
      reading = true;
      setChecking(true);
      const outcome = await readWhenMissing(
        { get: () => recordRef.current, set: (next) => { if (live) setRecord(next); } },
        jobId,
        transport,
      );
      reading = false;
      if (!live) return;
      setChecking(false);
      if (outcome === 'none') setKnownEmpty(true);
      if (outcome === 'auth_required' && explicit) {
        setNotice({ tone: 'warning', text: 'Your Cloudflare Access session ended. Sign in with Cloudflare Access to check for a saved schedule.' });
      } else if (outcome === 'forbidden' && explicit) {
        setNotice({ tone: 'warning', text: 'Access to this schedule was refused. Nothing was changed.' });
      } else if (outcome === 'unreachable' && explicit) {
        setNotice({ tone: 'warning', text: 'The saved schedule could not be reached. Nothing was changed.' });
      }
      if (outcome === 'found') setNotice(null);
    };
    checkMissing.current = missing;
    sync.kick();
    if (!recordRef.current && !initial.knownEmpty && !isHostedSyncPaused()) void missing();
    const check = () => {
      if (isHostedSyncPaused()) return;
      void (recordRef.current ? sync.checkNow() : missing());
    };
    const visible = () => {
      if (document.visibilityState === 'visible') check();
    };
    const unsubResume = subscribeHostedResume(() => {
      if (!live) return;
      void (recordRef.current ? sync.checkNow() : missing());
    });
    window.addEventListener('online', check);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', visible);
    return () => {
      live = false;
      sync.dispose();
      unsubResume();
      if (controller.current === sync) controller.current = null;
      if (checkMissing.current === missing) checkMissing.current = null;
      window.removeEventListener('online', check);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [transport, setRecord, jobId, hostedActions, storage]);

  // A new record may have something to send. The controller ignores this while it is running or waiting to retry.
  useEffect(() => {
    controller.current?.kick();
  }, [record]);

  const onEdit = (edit: ScheduleEdit) => {
    const current = recordRef.current;
    if (!current) return;
    if (edit.kind === 'setConfirmed') {
      const task = current.document.tasks.find((task) => task.taskId === edit.taskId);
      // A second activation can arrive before the switch renders the first one.
      if (!task || task.confirmed === edit.confirmed) return;
    }
    confirmation.current = null;
    setSaved(null);
    // Throws ScheduleError for a refused edit; the screen shows it and nothing changes.
    const next = editLocal(current, edit);
    if (edit.kind === 'setConfirmed') {
      const from = needsConfirmation(current.document).length;
      const to = needsConfirmation(next.document).length;
      if (from !== to) setCountChange({ from, to });
      else setCountChange(null);
      confirmation.current = { document: next.document, taskId: edit.taskId };
    } else {
      setCountChange(null);
    }
    setRecord(next);
  };

  const openStart = (button: HTMLButtonElement) => {
    startButtonRef.current = button;
    setStartButton(button);
  };
  const closeStart = (stopped: boolean) => {
    const button = startButtonRef.current;
    startButtonRef.current = null;
    setStartButton(null);
    if (stopped) setKnownEmpty(false);
    requestAnimationFrame(() => {
      button?.focus();
      if (stopped) void checkMissing.current?.();
    });
  };
  const onStart = async (request: ScheduleStartRequest): Promise<StartScheduleOutcome> => {
    const existsHere = { kind: 'refused', code: 'schedule_exists', message: 'This job already has a schedule on this device.' } as const;
    if (recordRef.current) return existsHere;
    let answer;
    try {
      answer = await sendScheduleStart(request);
    } catch (error) {
      if (error instanceof HostedAuthRequiredError) {
        return { kind: 'refused', code: 'unauthorized', message: error.message };
      }
      // A reachable API can replay the exact request from the dialog. An unreachable API
      // hands the create to the device draft so sheet edits can continue offline.
      if (transport) {
        try {
          await transport.read(request.jobId);
          return { kind: 'no_answer' };
        } catch (readError) {
          if (readError instanceof HostedAuthRequiredError) {
            return { kind: 'refused', code: 'unauthorized', message: readError.message };
          }
          // No readable server copy. Use the known-empty device path below.
        }
      }
      if (recordRef.current) return existsHere;
      if (active.current && knownEmptyRef.current && storage.durable) {
        const draft = queueScheduleStart(request);
        if (storage.save(draft)) {
          setRecord(draft, true);
          return { kind: 'queued' };
        }
      }
      return { kind: 'no_answer' };
    }
    if (answer.kind === 'accepted' && active.current && !recordRef.current) {
      setRecord(localFromServer(request.jobId, { revision: answer.revision, document: answer.schedule }));
    }
    return answer;
  };

  const choices = useMemo(() => createScheduleDeviceActions({
    jobId, storage, transport,
    get: () => recordRef.current,
    set: setRecord,
    clear: () => {
      // Refused initial create with no saved Schedule: only this job's draft is dropped.
      storage.remove(jobId);
      recordRef.current = null;
      setRecordState(null);
      setKnownEmpty(true);
    },
    emptyKnown: () => knownEmptyRef.current,
    volatile: () => persistFailedRef.current,
    controller: () => controller.current,
    notice: (tone, text) => setNotice({ tone, text }),
  }), [jobId, storage, transport, setRecord]);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    const unregister = registerDeviceAdapter(choices.adapter);
    return () => {
      active.current = false;
      unregister();
    };
  }, [choices]);
  const choose = (action: Parameters<typeof choices.choose>[1]) => {
    if (action !== 'check_now') {
      confirmation.current = null;
      setSaved(null);
      setCountChange(null);
    }
    void withDeviceSubjectLock(choices.adapter.subject, () => choices.choose(record, action, () => active.current));
  };

  const hostedAuthNeeded = hostedRuntime.kind === 'auth_required';
  const hostedAuthAction = hostedAuthNeeded
    ? { label: 'Sign in with Cloudflare Access', run: () => void hostedActions.reenter() }
    : undefined;

  const saveText = record
    ? hostedAuthNeeded && (record.saveState === 'local' || record.saveState === 'uncertain')
      ? 'Your Cloudflare Access session ended. Your edits are kept on this device and paused until you sign in.'
      : transport || record.saveState === 'synced'
        ? scheduleSaveText(record)
        : record.saveState === 'local'
          ? 'On this device. It will be sent when this screen is connected to the job.'
          : scheduleSaveText({ ...record, retryScheduled: false })
    : undefined;

  // The save state is the status footer's Schedule item, not a line on the page. It stays after the screen closes,
  // with no action: sync runs only while this screen is open.
  const checkNow = transport ? () => {
    if (isHostedSyncPaused()) {
      void hostedActions.recheck().then(() => {
        if (!isHostedSyncPaused()) choose('check_now');
      });
      return;
    }
    choose('check_now');
  } : undefined;
  const [cellRefusal, setCellRefusal] = useState('');
  const tabKey = `schedule:${jobId}`;
  const count = record ? needsConfirmation(record.document).length : null;
  const directCount = countChange?.to === count ? countChange : null;
  useLayoutEffect(() => {
    setTabCount(tabKey, count, directCount?.from);
    if (countChange && !directCount) setCountChange(null);
  }, [tabKey, count, countChange, directCount]);
  useLayoutEffect(() => () => clearTabCountMotion(tabKey), [tabKey]);
  useLayoutEffect(() => {
    if (!saved) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const retire = () => setSaved((current) => current === saved ? null : current);
    if (reduced.matches) {
      retire();
      return;
    }
    const onPreference = (event: MediaQueryListEvent) => { if (event.matches) retire(); };
    reduced.addEventListener('change', onPreference);
    const timeout = window.setTimeout(retire, 220);
    return () => {
      reduced.removeEventListener('change', onPreference);
      window.clearTimeout(timeout);
    };
  }, [saved]);
  useEffect(() => {
    const receiptId = saved?.revision === record?.baseRevision ? saved?.requestId : undefined;
    if (record && saveText) setStatusItem(scheduleStatus(record, saveText, checkNow, cellRefusal, hostedAuthAction, receiptId));
    else removeStatusItem('schedule');
  });
  // Leaving Schedule takes its item away: the footer shows only the records on the screen.
  useEffect(() => () => removeStatusItem('schedule'), []);

  const panel = (
    <>
      {notice && <p className={`sync-notice alert-strip${notice.tone === 'warning' ? ' is-attention' : ''}`} role="status">{notice.text}</p>}
      {persistFailed && <p className="sync-notice alert-strip is-attention" role="alert">This device could not keep a copy of the latest edit (storage is full or blocked). Keep this page open until it is sent.</p>}
      {record?.conflict && (
        <ConflictPanel record={record} onKeep={() => choose('keep_device_copy')} onUseServer={() => choose('use_saved_copy')} />
      )}
      {record?.saveState === 'refused' && (
        <RefusedPanel onSendAgain={() => choose('send_again')} onUseSaved={transport ? () => choose('use_saved_after_refusal') : undefined} />
      )}
      {(record?.saveState === 'uncertain' || record?.saveState === 'sending') && transport && (
        <div className="sync-actions">
          {hostedAuthNeeded && (
            <button type="button" className="button button-main" onClick={() => void hostedActions.reenter()}>
              Sign in with Cloudflare Access
            </button>
          )}
          <button type="button" className="button" onClick={checkNow}>Check now</button>
        </div>
      )}
    </>
  );

  return (<>
    <div className="visually-hidden" aria-live="polite" aria-atomic="true" data-schedule-count-live="">
      {directCount && <span key={directCount.to}>{directCount.to} {directCount.to === 1 ? 'task needs' : 'tasks need'} confirmation</span>}
    </div>
    <ScheduleScreen
      jobId={jobId}
      schedule={record?.document ?? null}
      today={today}
      saveText={saveText}
      syncPanel={panel}
      onEdit={onEdit}
      onRefusal={setCellRefusal}
      onStart={openStart}
      missing={record || knownEmpty ? 'none' : 'unknown'}
      checking={checking}
      onCheckAgain={transport ? () => void checkMissing.current?.(true) : undefined}
    />
    {startButton && <StartScheduleDialog jobId={jobId} fields={startFields} onFields={setStartFields} start={onStart} onClose={closeStart} />}
  </>);
}
