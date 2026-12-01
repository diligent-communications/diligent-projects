/**
 * The app's routes. Every address stays as it was: `#/`, `#/job/<jobId>` and its parts, and `#/billing/...`.
 * Pure, so the shell's navigation can be tested without a browser.
 */

export type BillingView = { name: 'invoices' } | { name: 'invoice'; invoiceId: string } | { name: 'customers' } | { name: 'settings' };

export type Route =
  | { name: 'home' }
  | { name: 'job' }
  | { name: 'estimate' }
  | { name: 'preview' }
  | { name: 'schedule' }
  | { name: 'draws'; drawId: string | null }
  | { name: 'billing'; view: BillingView };

/** The Billing view for hash parts after "billing", or null when the hash is not a Billing route. */
export function billingViewFromParts(parts: readonly string[]): BillingView | null {
  if (parts[0] !== 'billing') return null;
  if (parts[1] === 'invoice' && parts[2]) return { name: 'invoice', invoiceId: decodeURIComponent(parts[2]) };
  if (parts[1] === 'customers') return { name: 'customers' };
  if (parts[1] === 'settings') return { name: 'settings' };
  return { name: 'invoices' };
}

/** The route a hash names for the one open job. An unknown address is Jobs. */
export function routeFromHash(hash: string, jobId: string): Route {
  const parts = hash.replace(/^#/, '').split('/').filter(Boolean);
  const billing = billingViewFromParts(parts);
  if (billing) return { name: 'billing', view: billing };
  if (parts[0] !== 'job' || parts[1] !== jobId) return { name: 'home' };
  if (parts[2] === 'estimate') return { name: 'estimate' };
  if (parts[2] === 'preview') return { name: 'preview' };
  if (parts[2] === 'schedule') return { name: 'schedule' };
  if (parts[2] === 'draws') return { name: 'draws', drawId: parts[3] ? decodeURIComponent(parts[3]) : null };
  return { name: 'job' };
}

export const jobHref = (jobId: string, part?: 'estimate' | 'preview' | 'schedule' | 'draws') => `#/job/${jobId}${part ? `/${part}` : ''}`;

export function invoiceHref(invoiceId: string) {
  return `#/billing/invoice/${encodeURIComponent(invoiceId)}`;
}
