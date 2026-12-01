/**
 * The Schedule screen inside the job shell: reads the saved schedule once through the shared catalog, then hands
 * the device draft, sync and recovery to `ScheduleWorkspace`. An unreachable API opens the device copy with
 * `serverState="unknown"`, so the screen never offers to start a schedule it could not check for.
 */
import { useEffect, useMemo, useState } from 'react';
import { httpScheduleTransport } from './http-transport';
import { localToday, type ScheduleDocument } from './model';
import { ScheduleWorkspace } from './ScheduleWorkspace';
import { ViewHead } from '../shell/AppShell';
import type { ServerReadState } from './sync';
import './schedule.css';

type Opened = { server: { revision: number; document: ScheduleDocument } | null; state: ServerReadState };

export function ScheduleRoute({ jobId }: { jobId: string }) {
  const transport = useMemo(() => httpScheduleTransport(), []);
  const [opened, setOpened] = useState<Opened | null>(null);

  useEffect(() => {
    let live = true;
    transport.read(jobId).then(
      (saved) => live && setOpened({ server: saved ? { revision: saved.revision, document: saved.document } : null, state: 'read' }),
      () => live && setOpened({ server: null, state: 'unknown' }),
    );
    return () => {
      live = false;
    };
  }, [jobId, transport]);

  if (!opened) {
    return (
      <>
        <ViewHead title="Schedule" meta={<span>{jobId}</span>} />
        <p className="save-status" role="status">Opening the schedule...</p>
      </>
    );
  }
  return <ScheduleWorkspace key={jobId} jobId={jobId} today={localToday()} server={opened.server} serverState={opened.state} transport={transport} />;
}
