/**
 * Reusable Schedule templates. Starting a schedule copies a template; the template itself never changes.
 * The starter below is synthetic sample data, not a real job.
 */
import { recalculate } from './engine.ts';
import { isIsoDate, ScheduleError, type IsoDate, type ScheduleDocument } from './model.ts';

export type ScheduleTemplateTask = {
  taskId: string;
  name: string;
  durationDays: number;
  predecessorId: string | null;
  lagDays: number;
};

export type ScheduleTemplate = {
  id: string;
  name: string;
  phases: { phaseId: string; name: string; tasks: ScheduleTemplateTask[] }[];
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function freezeScheduleTemplate(template: ScheduleTemplate): ScheduleTemplate {
  return deepFreeze(structuredClone(template));
}

const starter: ScheduleTemplate = {
  id: 'house-build-starter',
  name: 'House build starter',
  phases: [
    {
      phaseId: 'site',
      name: 'Site and foundation',
      tasks: [
        { taskId: 'site-layout', name: 'Site layout and stakes', durationDays: 1, predecessorId: null, lagDays: 0 },
        { taskId: 'excavation', name: 'Excavation', durationDays: 2, predecessorId: 'site-layout', lagDays: 0 },
        { taskId: 'footings', name: 'Footings and inspection', durationDays: 2, predecessorId: 'excavation', lagDays: 0 },
        { taskId: 'foundation', name: 'Foundation walls', durationDays: 3, predecessorId: 'footings', lagDays: 0 },
        { taskId: 'slab', name: 'Slab pour', durationDays: 1, predecessorId: 'foundation', lagDays: 2 },
      ],
    },
    {
      phaseId: 'framing',
      name: 'Framing and dry-in',
      tasks: [
        { taskId: 'framing', name: 'Framing', durationDays: 8, predecessorId: 'slab', lagDays: 3 },
        { taskId: 'roofing', name: 'Roofing', durationDays: 3, predecessorId: 'framing', lagDays: 0 },
        { taskId: 'windows', name: 'Windows and exterior doors', durationDays: 2, predecessorId: 'framing', lagDays: -1 },
      ],
    },
    {
      phaseId: 'rough',
      name: 'Rough-ins',
      tasks: [
        { taskId: 'plumbing-rough', name: 'Plumbing rough-in', durationDays: 3, predecessorId: 'roofing', lagDays: 0 },
        { taskId: 'electrical-rough', name: 'Electrical rough-in', durationDays: 3, predecessorId: 'plumbing-rough', lagDays: -2 },
        { taskId: 'hvac-rough', name: 'HVAC rough-in', durationDays: 2, predecessorId: 'electrical-rough', lagDays: 0 },
        { taskId: 'rough-inspection', name: 'Rough inspection', durationDays: 1, predecessorId: 'hvac-rough', lagDays: 0 },
      ],
    },
    {
      phaseId: 'finish',
      name: 'Interior and finish',
      tasks: [
        { taskId: 'insulation', name: 'Insulation', durationDays: 2, predecessorId: 'rough-inspection', lagDays: 0 },
        { taskId: 'drywall', name: 'Drywall hang and finish', durationDays: 6, predecessorId: 'insulation', lagDays: 0 },
        { taskId: 'paint', name: 'Interior paint', durationDays: 4, predecessorId: 'drywall', lagDays: 0 },
        { taskId: 'flooring', name: 'Flooring', durationDays: 3, predecessorId: 'paint', lagDays: 0 },
        { taskId: 'trim', name: 'Cabinets and trim', durationDays: 4, predecessorId: 'paint', lagDays: 1 },
        { taskId: 'final-inspection', name: 'Final inspection', durationDays: 1, predecessorId: 'trim', lagDays: 1 },
      ],
    },
  ],
};

export const scheduleTemplates: readonly ScheduleTemplate[] = Object.freeze([freezeScheduleTemplate(starter)]);

export const defaultScheduleTemplateId = starter.id;

export function findScheduleTemplate(templateId: string): ScheduleTemplate | undefined {
  return scheduleTemplates.find((template) => template.id === templateId);
}

/** A new schedule for one job, copied from a template. Every task starts tentative, unassigned and dependency-driven. */
export function startFromTemplate(template: ScheduleTemplate, jobId: string, anchorDate: IsoDate | null): ScheduleDocument {
  if (anchorDate !== null && !isIsoDate(anchorDate)) {
    throw new ScheduleError('invalid_date', 'The job start date must be a real date written YYYY-MM-DD.', { value: anchorDate });
  }
  const document: ScheduleDocument = {
    jobId,
    templateId: template.id,
    templateName: template.name,
    anchorDate,
    phases: template.phases.map((phase) => ({ phaseId: phase.phaseId, name: phase.name })),
    tasks: template.phases.flatMap((phase) => phase.tasks.map((task) => ({
      taskId: task.taskId,
      phaseId: phase.phaseId,
      name: task.name,
      durationDays: task.durationDays,
      predecessorId: task.predecessorId,
      lagDays: task.lagDays,
      scheduleMode: 'dependency' as const,
      pinnedStart: null,
      start: null,
      finish: null,
      assignedContact: '',
      confirmed: false,
      confirmedForStart: null,
      confirmedForContact: null,
      complete: false,
    }))),
  };
  return recalculate(document);
}
