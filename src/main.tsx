import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { JobApp } from './ui/JobApp';
import './ui/estimate.css';
import './billing/billing.css';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js');
}

const root = document.getElementById('root');
if (!root) throw new Error('missing_root');

createRoot(root).render(
  <StrictMode>
    <JobApp />
  </StrictMode>,
);
