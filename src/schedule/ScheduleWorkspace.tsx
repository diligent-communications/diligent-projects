/**
 * The Schedule screen with its offline draft: device storage across reloads, sync through a host transport, and
 * conflict recovery that shows what differs and lets the person choose which copy to keep.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ScheduleEdit } from './engine';
import type { IsoDate, ScheduleDocument } from './model';
import {
  editLocal,
  keepDeviceCopy,
  localFromNewSchedule,
  localFromServer,
  retryAfterRefusal,
  scheduleDifferences,
  scheduleSaveText,
  useServerCopy,
  type LocalSchedule,
} from './offline-draft';
import { ScheduleScreen } from './ScheduleScreen';
import { browserScheduleDraftStorage, type ScheduleDraftStorage } from './storage';
import { syncScheduleOnce, type ScheduleTransport } from './sync';
import { findScheduleTemplate, startFromTemplate } from './templates';

type Notice = { tone: 'info' | 'warning'; text: string } | null;

function ConflictPanel({ record, onKeep, onUseServer }: { record: LocalSchedule; onKeep: () => void; onUseServer: () => void }) {
  const [confirmDrop, setConfirmDrop] = useState(false);
  if (!record.conflict) return null;
  const lines = scheduleDifferences(record.document, record.conflict.serverDocument);
  return (
    <section className="sync-panel is-conflict" aria-label="Choose which schedule to keep">
      <h2>Two versions of this schedule</h2>
      <p>
        Someone else saved revision {record.conflict.serverRevision} while this device had unsent edits. Nothing has been overwritten.
        {lines.length === 0 ? ' The two copies have the same tasks and dates.' : ' What differs:'}
      </p>
      {lines.length > 0 && (
        <ul className="sync-differences">
          {lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      <div className="sync-actions">
        <button type="button" className="row-button is-primary" onClick={onKeep}>Keep my copy</button>
        {confirmDrop ? (
          <span className="inline-confirm" role="group" aria-label="Use the saved copy?">
            <span>This drops the edits on this device.</span>
            <button type="button" className="row-button is-danger" onClick={() => { setConfirmDrop(false); onUseServer(); }}>Use saved copy</button>
            <button type="button" className="row-button" onClick={() => setConfirmDrop(false)}>Cancel</button>
          </span>
        ) : (
          <button type="button" className="row-button" onClick={() => setConfirmDrop(true)}>Use saved copy</button>
        )}
      </div>
      <p className="sync-help">Keep my copy sends this device&apos;s schedule as the next revision. Use saved copy replaces this device&apos;s schedule with revision {record.conflict.serverRevision}.</p>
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
  /** The saved schedule when the host already read it, or null when the job has none. */
  server: { revision: number; document: ScheduleDocument } | null;
  /** How to reach `schedule.save` and `schedule.read`. Without it, edits stay on this device. */
  transport?: ScheduleTransport;
  storage?: ScheduleDraftStorage;
}) {
  const storage = useMemo(() => givenStorage ?? browserScheduleDraftStorage(), [givenStorage]);
  // Read the device copy once. Loading can move an unreadable entry aside, so it must not run twice.
  const [initial] = useState(() => {
    const loaded = storage.load(jobId);
    const record = loaded.status === 'loaded' ? loaded.record : server ? localFromServer(jobId, server) : null;
    let notice: Notice = null;
    if (loaded.status === 'loaded' && loaded.recoveredFromSending) {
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

  const syncing = useRef(false);
  const sync = useCallback(async () => {
    if (!transport || syncing.current || !recordRef.current) return;
    syncing.current = true;
    try {
      // Keep going while there is something to send or check, one step at a time.
      for (let step = 0; step < 4; step += 1) {
        const outcome = await syncScheduleOnce(
          { get: () => recordRef.current!, set: setRecord },
          transport,
          { retryScheduled: true },
        );
        if (outcome === 'idle' || outcome === 'unknown') break;
        if (outcome === 'checked' && recordRef.current?.saveState === 'uncertain') break;
      }
    } finally {
      syncing.current = false;
    }
  }, [transport, setRecord]);

  // Send whenever there is a queued save, and check again when the browser comes back online.
  useEffect(() => {
    if (record && (record.saveState === 'local' || record.saveState === 'uncertain')) void sync();
  }, [record, sync]);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const online = () => void sync();
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, [sync]);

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
        <section className="sync-panel" aria-label="Save refused">
          <div className="sync-actions">
            <button type="button" className="row-button is-primary" onClick={() => setRecord(retryAfterRefusal(recordRef.current!))}>Send again</button>
          </div>
        </section>
      )}
      {record?.saveState === 'uncertain' && transport && (
        <div className="sync-actions">
          <button type="button" className="row-button" onClick={() => void sync()}>Check now</button>
        </div>
      )}
    </>
  );

  return <ScheduleScreen schedule={record?.document ?? null} today={today} saveText={saveText} syncPanel={panel} onEdit={onEdit} onStart={onStart} />;
}
