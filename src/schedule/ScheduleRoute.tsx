/**
 * The Schedule screen inside the job shell: reads the saved schedule once through the shared catalog, then hands
 * the device draft, sync and recovery to `ScheduleWorkspace`. An unreachable API opens the device copy with
 * `serverState="unknown"`, so the screen never offers to start a schedule it could not check for.
 *
 * On a paired desktop the screen first takes the job's Schedule from the shell's background owner: while a background
 * choice for this job is still settling in any tab, the screen stays on its opening line and does not load, edit, sync
 * or save the draft. It opens on the draft that choice left. Other jobs open at once.
 */
import { useEffect, useMemo, useState } from 'react';
import { holdDeviceScreen } from '../offline/device-edits-bridge';
import { httpScheduleTransport } from './http-transport';
import { localToday, type ScheduleDocument } from './model';
import { ScheduleWorkspace } from './ScheduleWorkspace';
import { ViewHead } from '../shell/AppShell';
import { isHostedSyncPaused } from '../ui/hosted-session';
import type { ServerReadState } from './sync';
import './schedule.css';

type Opened = { server: { revision: number; document: ScheduleDocument } | null; state: ServerReadState };

export function ScheduleRoute({ jobId }: { jobId: string }) {
  const transport = useMemo(() => httpScheduleTransport(), []);
  const [opened, setOpened] = useState<Opened | null>(null);
  // The job whose Schedule this screen holds. One writer at a time: nothing below runs before it holds this job.
  const [owned, setOwned] = useState<string | null>(null);
  useEffect(() => holdDeviceScreen(`schedule/${jobId}`, () => setOwned(jobId)), [jobId]);
  const holds = owned === jobId;

  useEffect(() => {
    if (!holds) return undefined;
    if (isHostedSyncPaused()) {
      setOpened({ server: null, state: 'unknown' });
      return undefined;
    }
    let live = true;
    setOpened(null);
    transport.read(jobId).then(
      (saved) => live && setOpened({ server: saved ? { revision: saved.revision, document: saved.document } : null, state: 'read' }),
      () => live && setOpened({ server: null, state: 'unknown' }),
    );
    return () => {
      live = false;
    };
  }, [holds, jobId, transport]);

  if (!holds || !opened) {
    return (
      <>
        <ViewHead title="Schedule" />
        <p className="page-state" role="status">Opening the schedule…</p>
      </>
    );
  }
  return <ScheduleWorkspace key={jobId} jobId={jobId} today={localToday()} server={opened.server} serverState={opened.state} transport={transport} />;
}
