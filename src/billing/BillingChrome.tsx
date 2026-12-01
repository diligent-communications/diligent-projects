/**
 * Billing chrome shared by the screens: the Billing route parser and the Billing screens' header line. Invoices,
 * Customers and Settings are reached from the app's navigation.
 *
 * Routes: #/billing (invoices), #/billing/invoice/<invoiceId>, #/billing/customers, #/billing/settings.
 */
import type { ReactNode } from 'react';
import { ViewHead } from '../shell/AppShell.tsx';
import type { BillingView } from '../shell/routes.ts';

export { billingViewFromParts, invoiceHref, type BillingView } from '../shell/routes.ts';

/** The header line of a Billing screen: its name, a line of facts and its actions. */
export function BillingHeader({ title, meta, actions }: { title: ReactNode; current: BillingView['name']; meta?: ReactNode; actions?: ReactNode }) {
  return <ViewHead title={title} meta={meta} actions={actions} />;
}
