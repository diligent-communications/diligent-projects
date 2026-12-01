/**
 * Development preview of the Draw kind of the invoice face, from the synthetic fixture, before the Draws screen
 * shows real Draw invoices (slice D). Open /src/billing/preview.html on the Vite dev server; `?void` shows it void.
 * Not part of the production build.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../ui/estimate.css';
import './billing.css';
import { fixtureDrawFace } from './face-fixture.ts';
import { InvoiceFace, printableFromFrozen } from './InvoiceFace.tsx';

const root = document.getElementById('root');
if (!root) throw new Error('missing_root');

createRoot(root).render(
  <StrictMode>
    <main className="estimate-app">
      <div className="billing-screen">
        <div className="invoice-sheet">
          <InvoiceFace face={printableFromFrozen(fixtureDrawFace())} voided={new URLSearchParams(location.search).has('void')} />
        </div>
      </div>
    </main>
  </StrictMode>,
);
