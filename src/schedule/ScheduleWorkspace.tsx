/**
 * The Schedule screen with its offline draft: device storage across reloads, sync through a host transport, and
 * conflict recovery that shows what differs and lets the person choose which copy to keep.
 *
 * - A device copy with no unsent edits (`synced`) takes any newer saved revision: on load, when the host passes a
 *   newer `server`, and on reconnect, focus or Check now. Unsent edits are never replaced.
 * - Sync runs through `createScheduleSyncController`: real backoff timers after a failure, never a tight loop.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ScheduleEdit } from './engine';
import type { IsoDate, ScheduleDocument } from './model';
import {
  adoptNewerServer,
  editLocal,
  keepDeviceCopy,
  localFromNewSchedule,
  retryAfterRefusal,
  scheduleDifferences,
  scheduleSaveText,
  useServerAfterRefusal,
  useServerCopy,
  type LocalSchedule,
} from './offline-draft';
import { ScheduleScreen } from './ScheduleScreen';
import { browserScheduleDraftStorage, type ScheduleDraftStorage } from './storage';
import { createScheduleSyncController, type ScheduleSyncController, type ScheduleTransport } from './sync';
import { findScheduleTemplate, startFromTemplate } from './templates';

type Notice = { tone: 'info' | 'warning'; text: string } | null;

function ConflictPanel({ record, onKeep, onUseServer }: { record: LocalSchedule; onKeep: () => void; onUseServer: () => void }) {
  const [confirm, setConfirm] = useState<'keep' | 'drop' | null>(null);
  if (!record.conflict) return null;
  const lines = scheduleDifferences(record.document, record.conflict.serverDocument);
  const revision = record.conflict.serverRevision;
  return (
    <section className="sync-panel is-conflict" aria-label="Choose which schedule to keep">
      <h2>Two versions of this schedule</h2>
      <p>
        Someone else saved revision {revision} while this device had unsent edits. Nothing has been overwritten.
        {lines.length === 0 ? ' The two copies have the same tasks and dates.' : ' What differs (this device first, then the saved copy):'}
      </p>
      {lines.length > 0 && (
        <ul className="sync-differences">
          {lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      <div className="sync-actions">
        {confirm === 'keep' ? (
          <span className="inline-confirm" role="group" aria-label="Keep this device's copy?">
            <span>This replaces revision {revision} with this device&apos;s copy, including every value listed above.</span>
            <button type="button" className="row-button is-primary" onClick={() => { setConfirm(null); onKeep(); }}>Keep my copy</button>
            <button type="button" className="row-button" onClick={() => setConfirm(null)}>Cancel</button>
          </span>
        ) : confirm === 'drop' ? (
          <span className="inline-confirm" role="group" aria-label="Use the saved copy?">
            <span>This drops the edits on this device.</span>
            <button type="button" className="row-button is-danger" onClick={() => { setConfirm(null); onUseServer(); }}>Use saved copy</button>
            <button type="button" className="row-button" onClick={() => setConfirm(null)}>Cancel</button>
          </span>
        ) : (
          <>
            <button type="button" className="row-button is-primary" onClick={() => setConfirm('keep')}>Keep my copy</button>
            <button type="button" className="row-button" onClick={() => setConfirm('drop')}>Use saved copy</button>
          </>
        )}
      </div>
      <p className="sync-help">
        Keep my copy sends this device&apos;s schedule as the next revision. It replaces the saved copy whole, so any change
        made only in revision {revision} (such as a task someone else marked tentative or confirmed) is undone. Use saved copy
        replaces this device&apos;s schedule with revision {revision} and drops the edits made here.
      </p>
    </section>
  );
}

function RefusedPanel({ onSendAgain, onUseSaved }: { onSendAgain: () => void; onUseSaved?: () => void }) {
  const [asking, setAsking] = useState(false);
  return (
    <section className="sync-panel" aria-label="Save refused">
      <div className="sync-actions">
        <button type="button" className="row-button is-primary" onClick={onSendAgain}>Send again</button>
        {onUseSaved && (asking ? (
          <span className="inline-confirm" role="group" aria-label="Use the saved copy?">
            <span>This drops the edits on this device and shows what is saved.</span>
            <button type="button" className="row-button is-danger" onClick={() => { setAsking(false); onUseSaved(); }}>Use saved copy</button>
            <button type="button" className="row-button" onClick={() => setAsking(false)}>Cancel</button>
          </span>
        ) : (
          <button type="button" className="row-button" onClick={() => setAsking(true)}>Use saved copy</button>
        ))}
      </div>
      <p className="sync-help">Send again tries this device&apos;s copy once more. If the server keeps refusing it, Use saved copy takes the saved schedule instead.</p>
    </section>
  );
}

export function ScheduleWorkspace({
  jobId,
  today,
  server,
  transport,
  storage: givenStorage,
}: {
  jobId: string;
  today: IsoDate;
  /** The saved schedule when the host read it, or null when the job has none. A newer one replaces a synced copy. */
  server: { revision: number; document: ScheduleDocument } | null;
  /** How to reach `schedule.save` and `schedule.read`. Without it, edits stay on this device. */
  transport?: ScheduleTransport;
  storage?: ScheduleDraftStorage;
}) {
  const storage = useMemo(() => givenStorage ?? browserScheduleDraftStorage(), [givenStorage]);
  // Read the device copy once. Loading can move an unreadable entry aside, so it must not run twice.
  const [initial] = useState(() => {
    const loaded = storage.load(jobId);
    const stored = loaded.status === 'loaded' ? loaded.record : null;
    const record = adoptNewerServer(stored, jobId, server);
    let notice: Notice = null;
    if (stored && record !== stored) {
      notice = { tone: 'info', text: `A newer saved revision (${record!.baseRevision}) was loaded. This device had no unsent edits.` };
    } else if (loaded.status === 'loaded' && loaded.recoveredFromSending) {
      notice = { tone: 'info', text: 'The page closed while a save was being sent. The server will be checked before anything is sent again.' };
    } else if (loaded.status === 'damaged') {
      notice = { tone: 'warning', text: 'The copy kept on this device could not be read. It was set aside, not deleted, and the saved schedule is shown.' };
    } else if (!storage.durable) {
      notice = { tone: 'warning', text: 'This browser is not letting the app keep a copy on this device. Edits will be lost if the page is closed before they are sent.' };
    }
    return { record, notice };
  });
  const [notice, setNotice] = useState<Notice>(initial.notice);
  const [record, setRecordState] = useState<LocalSchedule | null>(initial.record);
  const recordRef = useRef(record);
  const [persistFailed, setPersistFailed] = useState(false);

  const setRecord = useCallback(
    (next: LocalSchedule) => {
      recordRef.current = next;
      setRecordState(next);
      setPersistFailed(!storage.save(next));
    },
    [storage],
  );

  // The host passed a newer saved revision (an agent or another device saved). Unsent edits are kept.
  useEffect(() => {
    const current = recordRef.current;
    const next = adoptNewerServer(current, jobId, server);
    if (next && next !== current) {
      setRecord(next);
      if (current) setNotice({ tone: 'info', text: `Updated to saved revision ${next.baseRevision}.` });
    }
  }, [server, jobId, setRecord]);

  // Another tab of this app changed the same job's draft.
  useEffect(
    () =>
      storage.subscribe(jobId, (loaded) => {
        if (loaded.status !== 'loaded') return;
        recordRef.current = loaded.record;
        setRecordState(loaded.record);
        setNotice({ tone: 'info', text: 'Updated from another tab.' });
      }),
    [storage, jobId],
  );

  const controller = useRef<ScheduleSyncController | null>(null);
  useEffect(() => {
    if (!transport) return;
    const sync = createScheduleSyncController({ get: () => recordRef.current, set: setRecord }, transport);
    controller.current = sync;
    sync.kick();
    const check = () => void sync.checkNow();
    const visible = () => {
      if (document.visibilityState === 'visible') check();
    };
    window.addEventListener('online', check);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', visible);
    return () => {
      sync.dispose();
      if (controller.current === sync) controller.current = null;
      window.removeEventListener('online', check);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [transport, setRecord]);

  // A new record may have something to send. The controller ignores this while it is running or waiting to retry.
  useEffect(() => {
    controller.current?.kick();
  }, [record]);

  const onEdit = (edit: ScheduleEdit) => {
    if (!recordRef.current) return;
    // Throws ScheduleError for a refused edit; the screen shows it and nothing changes.
    setRecord(editLocal(recordRef.current, edit));
  };

  const onStart = (templateId: string, anchorDate: IsoDate | null) => {
    const template = findScheduleTemplate(templateId);
    if (!template) return;
    setRecord(localFromNewSchedule(jobId, startFromTemplate(template, jobId, anchorDate)));
  };

  const useSavedAfterRefusal = async () => {
    if (!transport || !recordRef.current) return;
    let saved;
    try {
      saved = await transport.read(jobId);
    } catch {
      setNotice({ tone: 'warning', text: 'The saved copy could not be read. Nothing was changed. Try again when connected.' });
      return;
    }
    const current = recordRef.current;
    if (!current) return;
    const next = useServerAfterRefusal(current, saved);
    if (next === current) return;
    if (next) setRecord(next);
    else {
      // The refused save would have created the schedule: there is nothing saved, so the job has no schedule.
      storage.remove(jobId);
      recordRef.current = null;
      setRecordState(null);
    }
    setNotice({ tone: 'info', text: next ? `Showing saved revision ${next.baseRevision}. This device's edits were dropped.` : 'Nothing is saved for this job yet. This device\'s schedule was dropped.' });
  };

  const saveText = record
    ? transport || record.saveState === 'synced'
      ? scheduleSaveText(record)
      : record.saveState === 'local'
        ? 'On this device. It will be sent when this screen is connected to the job.'
        : scheduleSaveText({ ...record, retryScheduled: false })
    : undefined;

  const panel = (
    <>
      {notice && <p className={`sync-notice is-${notice.tone}`} role="status">{notice.text}</p>}
      {persistFailed && <p className="sync-notice is-warning" role="alert">This device could not keep a copy of the latest edit (storage is full or blocked). Keep this page open until it is sent.</p>}
      {record?.conflict && (
        <ConflictPanel record={record} onKeep={() => setRecord(keepDeviceCopy(recordRef.current!))} onUseServer={() => setRecord(useServerCopy(recordRef.current!))} />
      )}
      {record?.saveState === 'refused' && (
        <RefusedPanel onSendAgain={() => setRecord(retryAfterRefusal(recordRef.current!))} onUseSaved={transport ? () => void useSavedAfterRefusal() : undefined} />
      )}
      {(record?.saveState === 'uncertain' || record?.saveState === 'sending') && transport && (
        <div className="sync-actions">
          <button type="button" className="row-button" onClick={() => void controller.current?.checkNow({ takeOverSending: true })}>Check now</button>
        </div>
      )}
    </>
  );

  return <ScheduleScreen schedule={record?.document ?? null} today={today} saveText={saveText} syncPanel={panel} onEdit={onEdit} onStart={onStart} />;
}
