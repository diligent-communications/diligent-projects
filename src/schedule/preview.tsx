/**
 * Development preview of the Schedule screen with synthetic data, device storage and a fake server, before it is
 * wired into the job shell. Open /src/schedule/preview.html on the Vite dev server. Not part of the production build.
 *
 * - `?empty` starts with no schedule, to try Start schedule.
 * - The toolbar can take the fake server offline, make another person save, or reset the preview.
 */
import { StrictMode, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../ui/estimate.css';
import { applyScheduleEdit } from './engine';
import { localToday, type ScheduleDocument } from './model';
import type { ServerSchedule } from './offline-draft';
import { ScheduleWorkspace } from './ScheduleWorkspace';
import { browserScheduleDraftStorage, scheduleDraftKey } from './storage';
import type { ScheduleSaveAnswer, ScheduleTransport } from './sync';
import { scheduleTemplates, startFromTemplate } from './templates';

const jobId = 'SYN-JOB-1';
const empty = new URLSearchParams(location.search).has('empty');

function sample(): ScheduleDocument {
  let schedule = startFromTemplate(scheduleTemplates[0]!, jobId, localToday());
  schedule = applyScheduleEdit(schedule, { kind: 'assign', taskId: 'site-layout', assignedContact: 'Sample Survey Crew' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'site-layout', confirmed: true });
  schedule = applyScheduleEdit(schedule, { kind: 'assign', taskId: 'excavation', assignedContact: 'Sample Excavating Co' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  schedule = applyScheduleEdit(schedule, { kind: 'rename', taskId: 'windows', name: 'Windows, exterior doors and sliding glass doors at the rear covered patio' });
  schedule = applyScheduleEdit(schedule, { kind: 'setComplete', taskId: 'site-layout', complete: true });
  return schedule;
}

/** An in-memory stand-in for `schedule.save` and `schedule.read`. */
function fakeServer(initial: ServerSchedule | null) {
  let saved = initial;
  let offline = false;
  const transport: ScheduleTransport = {
    async save(request): Promise<ScheduleSaveAnswer> {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (offline) throw new Error('offline');
      const revision = saved?.revision ?? 0;
      const seen = saved?.history.find((entry) => entry.requestId === request.requestId);
      if (seen) return { kind: 'accepted', requestId: request.requestId, revision: seen.revision, schedule: saved!.document };
      if (request.baseRevision !== revision) return { kind: 'conflict', serverRevision: revision, serverDocument: saved!.document };
      saved = { revision: revision + 1, document: structuredClone(request.schedule), history: [...(saved?.history ?? []), { requestId: request.requestId, revision: revision + 1 }] };
      return { kind: 'accepted', requestId: request.requestId, revision: saved.revision, schedule: saved.document };
    },
    async read() {
      if (offline) throw new Error('offline');
      return saved ? structuredClone(saved) : null;
    },
  };
  return {
    transport,
    setOffline: (value: boolean) => void (offline = value),
    someoneElseSaves() {
      if (!saved) return;
      const document = applyScheduleEdit(saved.document, { kind: 'setDuration', taskId: 'framing', durationDays: 12 });
      saved = { revision: saved.revision + 1, document, history: [...saved.history, { requestId: `other-${saved.revision + 1}`, revision: saved.revision + 1 }] };
    },
  };
}

function Preview() {
  const initial = useMemo(() => (empty ? null : { revision: 1, document: sample(), history: [{ requestId: 'seed', revision: 1 }] }), []);
  const server = useMemo(() => fakeServer(initial), [initial]);
  const storage = useMemo(() => browserScheduleDraftStorage(), []);
  const [offline, setOffline] = useState(false);
  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, padding: '8px 16px', background: '#f5f5f4', fontSize: 14 }}>
        <strong>Preview server:</strong>
        <label>
          <input type="checkbox" checked={offline} onChange={(event) => { setOffline(event.target.checked); server.setOffline(event.target.checked); if (!event.target.checked) window.dispatchEvent(new Event('online')); }} /> Offline
        </label>
        <button type="button" onClick={() => server.someoneElseSaves()}>Someone else saves (framing 12 days)</button>
        <button type="button" onClick={() => { localStorage.removeItem(scheduleDraftKey(jobId)); location.reload(); }}>Reset preview</button>
      </div>
      <ScheduleWorkspace jobId={jobId} today={localToday()} server={initial} transport={server.transport} storage={storage} />
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Preview />
  </StrictMode>,
);
