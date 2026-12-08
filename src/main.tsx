import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// The design system first, so each area's own rules come after it. The grid's own stylesheets load before all of
// these, from index.html. The screen bridge follows the original token definitions so the older names use the theme.
import './design/tokens.css';
import './theme/theme.css';
import './design/grid-vars.css';
import './design/projects.css';
import './design/theme-bridge.css';
import './design/ui.css';
import './design/sheet.css';
import './design/paper.css';
import { JobApp } from './ui/JobApp';
import { HostedAuthGate } from './ui/HostedAuthGate';
import { deviceStorage, discardOldLayouts } from './grid/layout';
import { startDeviceEdits } from './offline/device-edits-bridge';
import { startDeviceProfile } from './offline/device-profile';
import { startPairingLinks } from './offline/device-pairing';
import { startAppearance } from './theme/appearance.ts';
import './ui/job.css';
import './billing/billing.css';
import './design/settings.css';
import './theme/appearance.css';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js');
}

const root = document.getElementById('root');
if (!root) throw new Error('missing_root');

// A pairing link's handoff leaves the address before the app or anything else reads it, on opening and on a later
// hash change in an open tab; its listener is added before the app's own.
startPairingLinks(window, localStorage);
const storage = deviceStorage();
startAppearance(window, storage);
discardOldLayouts(storage);
startDeviceProfile();
startDeviceEdits();

createRoot(root).render(
  <StrictMode>
    <HostedAuthGate>
      <JobApp />
    </HostedAuthGate>
  </StrictMode>,
);
