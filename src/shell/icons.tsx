/**
 * The navigation's icons: 16 px outlines with a 1.5 px stroke, drawn in the page. Jobs, Settings and Back are the
 * Communications shapes; the rest are drawn in the same hand.
 */
import type { NavIcon } from './nav.ts';

const paths: Record<NavIcon, string[]> = {
  jobs: ['M2.5 4.5h11M2.5 8h11M2.5 11.5h7'],
  job: ['M2.5 7.25 8 2.75l5.5 4.5', 'M4 6.25v6.75h8V6.25', 'M6.75 13v-3.5h2.5V13'],
  estimate: ['M4 2.5h8a.5.5 0 0 1 .5.5v10a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5Z', 'M5.75 5.25h4.5M5.75 8h1M9.25 8h1M5.75 10.75h1M9.25 10.75h1'],
  preview: ['M4 2.5h5.5l3 3v7.5a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5Z', 'M9.5 2.5v3h3', 'M5.75 8.5h4.5M5.75 11h3'],
  schedule: ['M3 4h10v9.5H3z', 'M3 7h10M5.75 2.5v3M10.25 2.5v3'],
  draws: ['M3 13.5h10', 'M4.5 13.5v-4M8 13.5V6.5M11.5 13.5v-9'],
  invoices: ['M4 2.5h8v11l-1.5-1-1.25 1-1.25-1-1.25 1-1.25-1-1.5 1Z', 'M6 5.5h4M6 8h4'],
  customers: ['M8 7.25a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Z', 'M3.5 13.5c.5-2.5 2.25-3.75 4.5-3.75s4 1.25 4.5 3.75'],
  settings: ['M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6', 'M10 6a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM6 13a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z'],
  back: ['M9.5 3.5 5 8l4.5 4.5'],
  forward: ['M6.5 3.5 11 8l-4.5 4.5'],
  business: ['M2.5 13.5h11M4 13.5v-11h5v11M9 6.5h3v7M6.5 5h.01M6.5 7.5h.01M6.5 10h.01'],
  appearance: ['M8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM8 2v1M8 13v1M2 8h1M13 8h1M3.75 3.75l.7.7m7.1 7.1.7.7m0-8.5-.7.7m-7.1 7.1-.7.7'],
  backup: ['M3 6h10v7H3zM2.5 3h11v3h-11zM6.25 8.75h3.5'],
  agents: ['M6.5 9.5l3-3', 'M7.25 4.75l1-1a2.47 2.47 0 0 1 3.5 3.5l-1 1', 'M8.75 11.25l-1 1a2.47 2.47 0 0 1-3.5-3.5l1-1'],
  close: ['M4 4l8 8M12 4l-8 8'],
  more: ['M3.25 8h1M7.5 8h1M11.75 8h1'],
};

export function Icon({ name }: { name: NavIcon }) {
  return (
    <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
      {paths[name].map((d) => <path key={d} d={d} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />)}
    </svg>
  );
}
