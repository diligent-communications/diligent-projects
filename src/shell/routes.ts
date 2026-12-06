/**
 * The app's routes: Jobs and its parts, Billing, and Settings (including its old Billing address).
 * Pure, so the shell's navigation can be tested without a browser.
 */

export type BillingView = { name: 'invoices' } | { name: 'invoice'; invoiceId: string } | { name: 'customers' };
export type SettingsRoute = { name: 'settings'; section: string | null; themeId?: string };
export type ThemeNavigationGuard = (leave: () => void, stay: () => void) => void;

/** One earlier acceptance of the estimate, named by its revision and exact packet digest. */
export type AcceptedPaperSelection = { revision: number; packetDigest: string };

export type JobRoute = { jobId: string } & (
  | { name: 'job' | 'estimate' | 'schedule' }
  | { name: 'preview'; accepted?: AcceptedPaperSelection; unavailableAccepted?: true }
  | { name: 'draws'; drawId: string | null }
);

export type Route = JobRoute | SettingsRoute | { name: 'home' } | { name: 'billing'; view: BillingView };

function decodePart(part: string | undefined) {
  if (!part) return null;
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/** The Billing view for hash parts after "billing", or null when the hash is not a Billing route. */
export function billingViewFromParts(parts: readonly string[]): BillingView | null {
  if (parts[0] !== 'billing' || parts[1] === 'settings') return null;
  const invoiceId = parts[1] === 'invoice' ? decodePart(parts[2]) : null;
  if (invoiceId) return { name: 'invoice', invoiceId };
  if (parts[1] === 'customers') return { name: 'customers' };
  return { name: 'invoices' };
}

/** `preview/accepted/<revision>/<packetDigest>`: both parts are required. A partial or malformed one is not a selection (see routeFromHash). */
function acceptedSelectionFromParts(parts: readonly string[]): AcceptedPaperSelection | null {
  if (parts[3] !== 'accepted' || parts.length !== 6) return null;
  const revision = Number(parts[4]);
  const packetDigest = parts[5] ?? '';
  return Number.isSafeInteger(revision) && revision >= 1 && String(revision) === parts[4] && /^[a-f0-9]{64}$/.test(packetDigest)
    ? { revision, packetDigest } : null;
}

/** The hash identifies the job on every job screen. */
export function routeFromHash(hash: string): Route {
  const parts = hash.replace(/^#/, '').split('/').filter(Boolean);
  if (parts[0] === 'settings') {
    const section = parts[1] ? decodePart(parts[1]) ?? parts[1] : null;
    const themeId = section === 'appearance' && parts[2] === 'theme' && parts.length === 4 ? decodePart(parts[3]) : null;
    return themeId ? { name: 'settings', section, themeId } : { name: 'settings', section };
  }
  if (parts[0] === 'billing' && parts[1] === 'settings') return { name: 'settings', section: null };
  const billing = billingViewFromParts(parts);
  if (billing) return { name: 'billing', view: billing };
  const jobId = parts[0] === 'job' ? decodePart(parts[1]) : null;
  if (!jobId) return { name: 'home' };
  const part = parts[2];
  if (part === 'preview') {
    // Only the plain Preview address opens the current preview. Any further segment is an attempt at an earlier acceptance:
    // an exact one opens that acceptance, and anything else (a partial or malformed selector, a mistyped or encoded marker)
    // is unavailable and is never answered with the current paper.
    if (parts.length === 3) return { name: 'preview', jobId };
    const accepted = acceptedSelectionFromParts(parts);
    return accepted ? { name: 'preview', jobId, accepted } : { name: 'preview', jobId, unavailableAccepted: true };
  }
  if (part === 'estimate' || part === 'schedule') return { name: part, jobId };
  if (part === 'draws') return { name: 'draws', jobId, drawId: decodePart(parts[3]) };
  return { name: 'job', jobId };
}

export const jobHref = (jobId: string, part?: 'estimate' | 'preview' | 'schedule' | 'draws') => `#/job/${encodeURIComponent(jobId)}${part ? `/${part}` : ''}`;
export const acceptedPaperHref = (jobId: string, selection: AcceptedPaperSelection) =>
  `${jobHref(jobId, 'preview')}/accepted/${selection.revision}/${selection.packetDigest}`;
export const themeEditorHref = (id: string) => `#/settings/appearance/theme/${encodeURIComponent(id)}`;

export function invoiceHref(invoiceId: string) {
  return `#/billing/invoice/${encodeURIComponent(invoiceId)}`;
}
