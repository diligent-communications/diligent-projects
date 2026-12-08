/**
 * Hosted workspace IANA business timezone handling.
 *
 * Keeps stored timestamps in UTC ISO-8601 while deriving YYYY-MM-DD business dates
 * (proposal dates, acceptance wording dates, working draw dates, owner-item host days)
 * in the workspace's configured IANA timezone so hosted Workers (which run in UTC) match
 * the business's local workday across midnight and DST transitions.
 */
import { localBusinessDate } from '../src/draws/model.ts';
import { OperationFailure } from '../server/catalog.ts';

export const DEFAULT_WORKSPACE_TIMEZONE = 'America/Los_Angeles';

const validatedZones = new Map<string, string>();

/**
 * Validate and normalize an IANA timezone name (defaulting to `America/Los_Angeles` when unset/blank).
 * Fails closed with `invalid_workspace_timezone` if configured to an unknown or non-IANA value.
 */
export function resolveWorkspaceTimeZone(raw?: string | null): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const candidate = trimmed || DEFAULT_WORKSPACE_TIMEZONE;
  const cached = validatedZones.get(candidate);
  if (cached) return cached;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: candidate }).resolvedOptions().timeZone;
    if (!resolved) throw new Error('empty_timezone');
    validatedZones.set(candidate, resolved);
    return resolved;
  } catch {
    throw new OperationFailure(
      'invalid_workspace_timezone',
      `Configured WORKSPACE_TIMEZONE (${candidate}) is not a valid IANA timezone.`,
      { timeZone: candidate },
    );
  }
}

/** Return the YYYY-MM-DD calendar date for a UTC instant in the validated workspace timezone. */
export function workspaceBusinessDate(at: string, timeZone?: string | null): string {
  const zone = resolveWorkspaceTimeZone(timeZone);
  return localBusinessDate(at, zone);
}
