/**
 * Billing chrome shared by the screens: the slim app bar every screen carries, the Billing route parser and the
 * Billing screens' header.
 *
 * Routes: #/billing (invoices), #/billing/invoice/<invoiceId>, #/billing/customers, #/billing/settings.
 */
import type { ReactNode } from 'react';

export type BillingView = { name: 'invoices' } | { name: 'invoice'; invoiceId: string } | { name: 'customers' } | { name: 'settings' };

/** The Billing view for hash parts after "billing", or null when the hash is not a Billing route. */
export function billingViewFromParts(parts: readonly string[]): BillingView | null {
  if (parts[0] !== 'billing') return null;
  if (parts[1] === 'invoice' && parts[2]) return { name: 'invoice', invoiceId: decodeURIComponent(parts[2]) };
  if (parts[1] === 'customers') return { name: 'customers' };
  if (parts[1] === 'settings') return { name: 'settings' };
  return { name: 'invoices' };
}

export function invoiceHref(invoiceId: string) {
  return `#/billing/invoice/${encodeURIComponent(invoiceId)}`;
}

/** Jobs · Billing. On a job screen it sits above the job navigation. */
export function AppBar({ current }: { current: 'jobs' | 'billing' }) {
  return (
    <nav className="app-bar" aria-label="App">
      <a href="#/" aria-current={current === 'jobs' ? 'page' : undefined}>Jobs</a>
      <a href="#/billing" aria-current={current === 'billing' ? 'page' : undefined}>Billing</a>
    </nav>
  );
}

/** The heading row of a Billing screen: title on the left, Invoices · Customers · Settings and actions on the right. */
export function BillingHeader({ title, current, meta, actions }: { title: ReactNode; current: BillingView['name']; meta?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="billing-header no-print">
      <div className="billing-title">
        <h1>{title}</h1>
        {meta ? <div className="billing-meta">{meta}</div> : null}
      </div>
      <div className="billing-header-side">
        <nav className="billing-nav" aria-label="Billing">
          <a href="#/billing" aria-current={current === 'invoices' ? 'page' : undefined}>Invoices</a>
          <a href="#/billing/customers" aria-current={current === 'customers' ? 'page' : undefined}>Customers</a>
          <a href="#/billing/settings" aria-current={current === 'settings' ? 'page' : undefined}>Settings</a>
        </nav>
        {actions ? <div className="billing-actions">{actions}</div> : null}
      </div>
    </header>
  );
}
