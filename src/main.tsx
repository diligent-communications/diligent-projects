import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// The design system first, so each area's own rules come after it: the copied tokens and grid variables, Projects'
// additions, the shared parts, sheets and paper. The grid's own stylesheets load before all of these, from index.html.
import './design/tokens.css';
import './design/grid-vars.css';
import './design/projects.css';
import './design/ui.css';
import './design/sheet.css';
import './design/paper.css';
import { JobApp } from './ui/JobApp';
import { deviceStorage, discardOldLayouts } from './grid/layout';
import { startDeviceEdits } from './offline/device-edits-bridge';
import './ui/job.css';
import './billing/billing.css';
import './design/settings.css';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js');
}

const root = document.getElementById('root');
if (!root) throw new Error('missing_root');

discardOldLayouts(deviceStorage());
startDeviceEdits();

createRoot(root).render(
  <StrictMode>
    <JobApp />
  </StrictMode>,
);
