/**
 * Development preview of the Schedule screen with synthetic data and the offline draft, before it is wired into the
 * job shell. Open /src/schedule/preview.html on the Vite dev server. Not part of the production build.
 */
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../ui/estimate.css';
import { applyScheduleEdit } from './engine';
import { localToday } from './model';
import { editLocal, localFromServer, scheduleSaveText } from './offline-draft';
import { ScheduleScreen } from './ScheduleScreen';
import { scheduleTemplates, startFromTemplate } from './templates';

function sample() {
  let schedule = startFromTemplate(scheduleTemplates[0]!, 'SYN-JOB-1', localToday());
  schedule = applyScheduleEdit(schedule, { kind: 'assign', taskId: 'site-layout', assignedContact: 'Sample Survey Crew' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'site-layout', confirmed: true });
  schedule = applyScheduleEdit(schedule, { kind: 'assign', taskId: 'excavation', assignedContact: 'Sample Excavating Co' });
  schedule = applyScheduleEdit(schedule, { kind: 'setConfirmed', taskId: 'excavation', confirmed: true });
  schedule = applyScheduleEdit(schedule, { kind: 'rename', taskId: 'windows', name: 'Windows, exterior doors and sliding glass doors at the rear covered patio' });
  schedule = applyScheduleEdit(schedule, { kind: 'setComplete', taskId: 'site-layout', complete: true });
  return localFromServer('SYN-JOB-1', { revision: 1, document: schedule });
}

function Preview() {
  const [record, setRecord] = useState(sample);
  return (
    <ScheduleScreen
      schedule={record.document}
      today={localToday()}
      saveText={scheduleSaveText(record)}
      onEdit={(edit) => setRecord(editLocal(record, edit))}
    />
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Preview />
  </StrictMode>,
);
