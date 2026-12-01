/** Billing inside the app shell. Billing needs no open job. */
import { useMemo, type ReactNode } from 'react';
import type { BillingView } from './BillingChrome.tsx';
import { CustomersScreen } from './CustomersScreen.tsx';
import { createBillingWriter } from './http-transport.ts';
import { InvoiceScreen } from './InvoiceScreen.tsx';
import { InvoicesScreen } from './InvoicesScreen.tsx';
import { SettingsScreen } from './SettingsScreen.tsx';
import './billing.css';

export function BillingRoute({ view, jobIds, jobSettings }: { view: BillingView; jobIds: readonly string[]; jobSettings?: ReactNode }) {
  const send = useMemo(() => createBillingWriter(), []);
  return (
    <div className="billing-screen">
      {view.name === 'invoice' ? <InvoiceScreen key={view.invoiceId} invoiceId={view.invoiceId} send={send} jobIds={jobIds} /> : null}
      {view.name === 'invoices' ? <InvoicesScreen send={send} /> : null}
      {view.name === 'customers' ? <CustomersScreen send={send} /> : null}
      {view.name === 'settings' ? <SettingsScreen send={send}>{jobSettings}</SettingsScreen> : null}
    </div>
  );
}
