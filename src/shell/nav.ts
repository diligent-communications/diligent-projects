/**
 * What the navigation holds for a route and the job's stage (the owner's option B: a job's parts are tabs).
 *
 * - The sidebar, from 1000 px wide: Jobs, then Invoices and Customers under Billing, and Settings at the foot.
 * - Under 1000 px the same four places are a bar along the top.
 * - An open job shows a way back to Jobs and its name in the header line, then its parts as tabs under it: Job,
 *   Estimate, Preview, Schedule (with its count still to confirm) and Draws. A tab that cannot open yet is muted.
 */
import { settingsHref, settingsModel, type SettingsAvailability } from '../settings/sections.ts';
import { jobHref, type Route } from './routes.ts';

export type NavIcon = 'jobs' | 'job' | 'estimate' | 'preview' | 'schedule' | 'draws' | 'invoices' | 'customers' | 'settings' | 'back' | 'close' | 'more' | 'business' | 'appearance' | 'forward' | 'backup' | 'agents';

export type NavEntry = {
  key: string;
  label: string;
  icon: NavIcon;
  /** Null when the entry cannot open yet: it is shown muted. */
  href: string | null;
  current: boolean;
  count?: number;
};

export type NavSection = { heading: string | null; entries: NavEntry[] };

export type JobStage = {
  /** The job has an estimate draft, so Estimate and Preview open. */
  hasEstimate: boolean;
  /** The estimate was accepted, so the job has a Draw book. */
  accepted: boolean;
  /** Tasks still to confirm, once the schedule has been read in this session. */
  toConfirm?: number | null;
};

export type NavModel = {
  sections: NavSection[];
  foot: NavEntry[];
  back: NavEntry | null;
  /** The open job's tabs, or null outside a job. */
  jobTabs: NavEntry[] | null;
};

export type JobPart = 'job' | 'estimate' | 'preview' | 'schedule' | 'draws';

export function jobPart(route: Route): JobPart | null {
  return route.name === 'job' || route.name === 'estimate' || route.name === 'preview' || route.name === 'schedule' || route.name === 'draws' ? route.name : null;
}

export function jobTabs(route: Route, jobId: string, stage: JobStage): NavEntry[] {
  const part = jobPart(route);
  const toConfirm = stage.toConfirm ?? null;
  return [
    { key: 'job', label: 'Job', icon: 'job', href: jobHref(jobId), current: part === 'job' },
    { key: 'estimate', label: 'Estimate', icon: 'estimate', href: stage.hasEstimate ? jobHref(jobId, 'estimate') : null, current: part === 'estimate' },
    { key: 'preview', label: 'Preview', icon: 'preview', href: stage.hasEstimate ? jobHref(jobId, 'preview') : null, current: part === 'preview' },
    { key: 'schedule', label: 'Schedule', icon: 'schedule', href: jobHref(jobId, 'schedule'), current: part === 'schedule', ...(toConfirm !== null ? { count: toConfirm } : {}) },
    { key: 'draws', label: 'Draws', icon: 'draws', href: stage.accepted ? jobHref(jobId, 'draws') : null, current: part === 'draws' },
  ];
}

export function navModel(route: Route, jobId: string, stage: JobStage, jobCount: number,
  settings?: SettingsAvailability & { backHref?: string }): NavModel {
  const foot: NavEntry[] = [{ key: 'settings', label: 'Settings', icon: 'settings', href: settingsHref(), current: route.name === 'settings' }];
  if (route.name === 'settings') {
    const model = settingsModel(route.section, settings);
    return {
      sections: [{ heading: null, entries: model.sections.map(({ id, label, icon, href, current }) => ({ key: id, label, icon, href, current })) }],
      foot,
      back: { key: 'back-to-app', label: 'Back to app', icon: 'back', href: settings?.backHref ?? '#/', current: false },
      jobTabs: null,
    };
  }
  const billing = route.name === 'billing' ? route.view.name : null;
  const inJob = jobPart(route) !== null;
  return {
    sections: [
      { heading: null, entries: [{ key: 'jobs', label: 'Jobs', icon: 'jobs', href: '#/', current: route.name === 'home' || inJob, count: jobCount }] },
      {
        heading: 'Billing',
        entries: [
          { key: 'invoices', label: 'Invoices', icon: 'invoices', href: '#/billing', current: billing === 'invoices' || billing === 'invoice' },
          { key: 'customers', label: 'Customers', icon: 'customers', href: '#/billing/customers', current: billing === 'customers' },
        ],
      },
    ],
    foot,
    back: null,
    jobTabs: inJob ? jobTabs(route, jobId, stage) : null,
  };
}

/** The header line's name outside a job. Billing screens name themselves. */
export function areaTitle(route: Route): string {
  switch (route.name) {
    case 'home': return 'Jobs';
    case 'billing': return 'Billing';
    case 'settings': return 'Settings';
    default: return 'Job';
  }
}
