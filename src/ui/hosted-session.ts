const hostedSessionSeenKey = 'projects.hostedSessionSeen';
const hostedWorkspaceIdentityKey = 'projects.hostedWorkspaceIdentity.v1';
const hostedReturnRouteKey = 'projects.hostedReturnRoute.v1';

export type HostedSessionMode = 'local' | 'cloudflare_access' | 'offline';

export type HostedWorkspaceIdentity = {
  origin: string;
  email: string;
  workspaceId?: string;
};

export type HostedSessionState =
  | { status: 'checking' }
  | { status: 'open'; mode: HostedSessionMode; email?: string; workspaceId?: string }
  | { status: 'signin'; mode: 'cloudflare_access'; error?: string; source?: 'unauthorized' | 'access_redirect' }
  | { status: 'blocked'; reason: string };

export type HostedResponseClassification =
  | { kind: 'auth_required'; source: 'unauthorized' | 'access_redirect'; message: string }
  | { kind: 'forbidden'; code: string; message: string }
  | { kind: 'auth_misconfigured'; code: 'auth_not_configured'; message: string }
  | { kind: 'unexpected_redirect'; message: string };

export type HostedRuntimeStatus =
  | { kind: 'active'; mode: HostedSessionMode; identity: HostedWorkspaceIdentity | null }
  | { kind: 'auth_required'; source: 'unauthorized' | 'access_redirect'; message: string; identity: HostedWorkspaceIdentity | null }
  | { kind: 'forbidden'; code: string; message: string; identity: HostedWorkspaceIdentity | null }
  | { kind: 'workspace_mismatch'; message: string; expected: HostedWorkspaceIdentity; actual: HostedWorkspaceIdentity };

export const hostedAccessExpiredMessage = 'Your Cloudflare Access session ended. Sign in with Cloudflare Access to resume syncing.';
export const hostedAccessRedirectMessage = 'Your Cloudflare Access session ended. Sign in with Cloudflare Access to resume syncing.';
export const hostedForbiddenMessage = 'This account does not have owner access to Projects.';
export const hostedOriginRefusalMessage = 'This request was refused by the origin check. Nothing was saved.';
export const hostedUnexpectedRedirectMessage = 'The server returned an unexpected redirect. Nothing was followed or saved.';

export class HostedAuthRequiredError extends Error {
  readonly source: 'unauthorized' | 'access_redirect';

  constructor(message = hostedAccessExpiredMessage, source: 'unauthorized' | 'access_redirect' = 'unauthorized') {
    super(message);
    this.name = 'HostedAuthRequiredError';
    this.source = source;
  }
}

export class HostedForbiddenError extends Error {
  readonly code: string;

  constructor(code: string, message = hostedForbiddenMessage) {
    super(message);
    this.name = 'HostedForbiddenError';
    this.code = code;
  }
}

export class HostedUnexpectedRedirectError extends Error {
  constructor(message = hostedUnexpectedRedirectMessage) {
    super(message);
    this.name = 'HostedUnexpectedRedirectError';
  }
}

type StorageRead = Pick<Storage, 'getItem'>;
type StorageReadWrite = Pick<Storage, 'getItem' | 'setItem'>;
type SessionStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type LocationLike = Pick<Location, 'origin' | 'pathname' | 'search' | 'hash' | 'reload'>;

function defaultLocalStorage(): StorageReadWrite | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function defaultSessionStorage(): SessionStorageLike | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

function defaultOrigin(): string | null {
  try {
    return typeof location === 'undefined' || !location.origin || location.origin === 'null' ? null : location.origin;
  } catch {
    return null;
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isHostedSessionSeen(storage: StorageRead | null = defaultLocalStorage()): boolean {
  try {
    return storage?.getItem(hostedSessionSeenKey) === '1';
  } catch {
    return false;
  }
}

/**
 * Recognizes a Cloudflare Access redirect target for classification ONLY.
 * The client never follows this URL and never reads a login URL from any response body.
 */
export function isCloudflareAccessRedirectUrl(locationHeader: string | null, currentOrigin: string | null = defaultOrigin()): boolean {
  if (!locationHeader) return false;
  const trimmed = locationHeader.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = currentOrigin ? new URL(trimmed, currentOrigin) : new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase().endsWith('.cloudflareaccess.com')) {
    return parsed.pathname.startsWith('/cdn-cgi/access/');
  }
  if (currentOrigin && parsed.origin === currentOrigin && parsed.pathname.startsWith('/cdn-cgi/access/')) {
    return true;
  }
  return false;
}

function safeBodyMessage(body: Record<string, unknown> | null | undefined): string | null {
  if (!body || typeof body !== 'object') return null;
  const nested = body.error && typeof body.error === 'object' ? (body.error as Record<string, unknown>) : null;
  const candidate = typeof nested?.message === 'string'
    ? nested.message
    : typeof body.reason === 'string'
      ? body.reason
      : null;
  if (!candidate) return null;
  const cleaned = candidate.trim();
  if (!cleaned || cleaned.length > 240) return null;
  // Never treat a URL inside a response body as a message or login target.
  if (/https?:\/\//i.test(cleaned)) return null;
  return cleaned;
}

function safeBodyCode(body: Record<string, unknown> | null | undefined): string | null {
  if (!body || typeof body !== 'object') return null;
  const nested = body.error && typeof body.error === 'object' ? (body.error as Record<string, unknown>) : null;
  if (typeof nested?.code === 'string' && nested.code.trim()) return nested.code.trim();
  if (typeof body.code === 'string' && body.code.trim()) return body.code.trim();
  if (typeof body.error === 'string' && body.error.trim()) return body.error.trim();
  return null;
}

/**
 * Classifies status/redirect-level hosted auth, Access redirect, unexpected redirect, and 403 refusals
 * BEFORE parsing a response body. Requires `redirect: 'manual'` on API fetches so browsers resolve
 * Access redirects as `opaqueredirect` instead of throwing a CORS `TypeError` that looks like offline.
 */
export function classifyHostedResponse(
  response: Pick<Response, 'status' | 'type' | 'redirected' | 'url' | 'headers'>,
  currentOrigin: string | null = defaultOrigin(),
): HostedResponseClassification | null {
  if (response.type === 'opaqueredirect') {
    return { kind: 'auth_required', source: 'access_redirect', message: hostedAccessRedirectMessage };
  }
  if (response.status >= 300 && response.status < 400) {
    const locationHeader = response.headers.get('location');
    if (isCloudflareAccessRedirectUrl(locationHeader, currentOrigin)) {
      return { kind: 'auth_required', source: 'access_redirect', message: hostedAccessRedirectMessage };
    }
    return { kind: 'unexpected_redirect', message: hostedUnexpectedRedirectMessage };
  }
  if (response.redirected) {
    if (isCloudflareAccessRedirectUrl(response.url, currentOrigin)) {
      return { kind: 'auth_required', source: 'access_redirect', message: hostedAccessRedirectMessage };
    }
    if (response.url) {
      try {
        const parsed = new URL(response.url, currentOrigin ?? undefined);
        if ((currentOrigin && parsed.origin !== currentOrigin) || !parsed.pathname.startsWith('/api/')) {
          return { kind: 'unexpected_redirect', message: hostedUnexpectedRedirectMessage };
        }
      } catch {
        return { kind: 'unexpected_redirect', message: hostedUnexpectedRedirectMessage };
      }
    }
  }
  if (response.status === 401) {
    return { kind: 'auth_required', source: 'unauthorized', message: hostedAccessExpiredMessage };
  }
  if (response.status === 403) {
    return { kind: 'forbidden', code: 'forbidden', message: hostedForbiddenMessage };
  }
  return null;
}

/** Refines a classified hosted response with safe code/message fields from an already-parsed JSON body. */
export function classifyHostedResponseWithBody(
  response: Pick<Response, 'status' | 'type' | 'redirected' | 'url' | 'headers'>,
  body?: Record<string, unknown> | null,
  currentOrigin: string | null = defaultOrigin(),
): HostedResponseClassification | null {
  const base = classifyHostedResponse(response, currentOrigin);
  if (base) {
    if (base.kind === 'auth_required' && base.source === 'unauthorized') {
      const message = safeBodyMessage(body);
      return message ? { ...base, message } : base;
    }
    if (base.kind === 'forbidden') {
      const code = safeBodyCode(body) ?? 'forbidden';
      const message = code === 'foreign_origin'
        ? hostedOriginRefusalMessage
        : safeBodyMessage(body) ?? hostedForbiddenMessage;
      return { kind: 'forbidden', code, message };
    }
    return base;
  }
  if (response.status === 503 && safeBodyCode(body) === 'auth_not_configured') {
    return {
      kind: 'auth_misconfigured',
      code: 'auth_not_configured',
      message: safeBodyMessage(body) ?? 'Hosted sign-in is not configured on this server.',
    };
  }
  return null;
}

/** Safely reads a JSON object body when available without throwing on non-JSON or opaque responses. */
export async function readOptionalJsonBody(response: Response): Promise<Record<string, unknown> | null> {
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) return null;
  try {
    const parsed = await response.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function sanitizeReturnHash(hash: string | null | undefined): string {
  if (!hash || !hash.startsWith('#/')) return '#/';
  if (hash.length > 512 || /[\r\n]/.test(hash)) return '#/';
  return hash;
}

export function saveHostedReturnHash(
  loc: Pick<Location, 'origin' | 'hash'> | null = typeof location === 'undefined' ? null : location,
  storage: SessionStorageLike | null = defaultSessionStorage(),
): void {
  if (!loc || !storage || !loc.origin || loc.origin === 'null') return;
  const hash = sanitizeReturnHash(loc.hash);
  try {
    if (hash === '#/') storage.removeItem(hostedReturnRouteKey);
    else storage.setItem(hostedReturnRouteKey, JSON.stringify({ origin: loc.origin, hash }));
  } catch {
    // Ignore sessionStorage restrictions.
  }
}

export function consumeHostedReturnHash(
  loc: Pick<Location, 'origin' | 'hash'> | null = typeof location === 'undefined' ? null : location,
  storage: SessionStorageLike | null = defaultSessionStorage(),
): string | null {
  if (!loc || !storage || !loc.origin || loc.origin === 'null') return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(hostedReturnRouteKey);
    storage.removeItem(hostedReturnRouteKey);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { origin?: unknown; hash?: unknown };
    if (parsed.origin !== loc.origin || typeof parsed.hash !== 'string') return null;
    const saved = sanitizeReturnHash(parsed.hash);
    if (saved === '#/') return null;
    const current = sanitizeReturnHash(loc.hash);
    return current === '#/' ? saved : null;
  } catch {
    return null;
  }
}

/** Always targets the current app origin; never follows an API redirect or response-body URL. */
export function safeCurrentOriginReentryUrl(loc: Pick<Location, 'origin' | 'pathname' | 'search' | 'hash'>): string {
  const path = loc.pathname && loc.pathname.startsWith('/') ? loc.pathname : '/';
  const search = loc.search ?? '';
  const hash = sanitizeReturnHash(loc.hash);
  return `${loc.origin}${path}${search}${hash}`;
}

export function readHostedWorkspaceIdentity(
  origin: string | null = defaultOrigin(),
  storage: StorageRead | null = defaultLocalStorage(),
): HostedWorkspaceIdentity | null {
  if (!origin || !storage) return null;
  try {
    const raw = storage.getItem(hostedWorkspaceIdentityKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<HostedWorkspaceIdentity>;
    if (parsed.origin !== origin || typeof parsed.email !== 'string' || !parsed.email.trim()) return null;
    const workspaceId = typeof parsed.workspaceId === 'string' && parsed.workspaceId.trim() ? parsed.workspaceId.trim() : undefined;
    return {
      origin,
      email: normalizeEmail(parsed.email),
      ...(workspaceId ? { workspaceId } : {}),
    };
  } catch {
    return null;
  }
}

export function writeHostedWorkspaceIdentity(
  identity: HostedWorkspaceIdentity,
  storage: StorageReadWrite | null = defaultLocalStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(hostedWorkspaceIdentityKey, JSON.stringify({
      origin: identity.origin,
      email: normalizeEmail(identity.email),
      ...(identity.workspaceId ? { workspaceId: identity.workspaceId } : {}),
    }));
  } catch {
    // Ignore storage quota errors.
  }
}

export function sameHostedWorkspace(expected: HostedWorkspaceIdentity, actual: HostedWorkspaceIdentity): boolean {
  if (expected.origin !== actual.origin) return false;
  if (normalizeEmail(expected.email) !== normalizeEmail(actual.email)) return false;
  if (expected.workspaceId && actual.workspaceId && expected.workspaceId !== actual.workspaceId) return false;
  return true;
}

export function reconcileHostedWorkspaceIdentity(
  origin: string | null,
  email: string | undefined,
  workspaceId: string | undefined,
  storage: StorageReadWrite | null = defaultLocalStorage(),
): { ok: true; identity: HostedWorkspaceIdentity | null } | { ok: false; expected: HostedWorkspaceIdentity; actual: HostedWorkspaceIdentity } {
  if (!origin || !email?.trim()) return { ok: true, identity: readHostedWorkspaceIdentity(origin, storage) };
  const actual: HostedWorkspaceIdentity = {
    origin,
    email: normalizeEmail(email),
    ...(workspaceId?.trim() ? { workspaceId: workspaceId.trim() } : {}),
  };
  const existing = readHostedWorkspaceIdentity(origin, storage);
  if (!existing) {
    writeHostedWorkspaceIdentity(actual, storage);
    return { ok: true, identity: actual };
  }
  if (!sameHostedWorkspace(existing, actual)) {
    return { ok: false, expected: existing, actual };
  }
  const merged: HostedWorkspaceIdentity = {
    origin,
    email: actual.email,
    ...(actual.workspaceId ?? existing.workspaceId ? { workspaceId: actual.workspaceId ?? existing.workspaceId } : {}),
  };
  if (merged.workspaceId !== existing.workspaceId) writeHostedWorkspaceIdentity(merged, storage);
  return { ok: true, identity: merged };
}

export async function probeHostedSession(
  fetcher: typeof fetch = fetch,
  storage: StorageReadWrite | null = defaultLocalStorage(),
  currentOrigin: string | null = defaultOrigin(),
): Promise<HostedSessionState> {
  let response: Response;
  try {
    response = await fetcher('/api/auth/session', {
      method: 'GET',
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // Offline or local API unreachable: open the app so cached offline drafts remain recoverable.
    return { status: 'open', mode: isHostedSessionSeen(storage) ? 'offline' : 'local' };
  }

  // The local loopback Node API has no /api/auth/session route and returns 404.
  if (response.status === 404) return { status: 'open', mode: 'local' };
  // Vite local proxy 502 while local API is stopped: keep offline/local behavior unchanged.
  if (response.status === 502 && response.headers.get('content-type')?.startsWith('text/plain')) {
    return { status: 'open', mode: 'local' };
  }

  const preBody = classifyHostedResponse(response, currentOrigin);
  if (preBody?.kind === 'auth_required' && preBody.source === 'access_redirect') {
    return { status: 'signin', mode: 'cloudflare_access', error: preBody.message, source: 'access_redirect' };
  }
  if (preBody?.kind === 'unexpected_redirect') {
    return { status: 'blocked', reason: preBody.message };
  }

  let body: Record<string, unknown>;
  try {
    body = await response.json() as Record<string, unknown>;
  } catch {
    if (preBody?.kind === 'auth_required') {
      return { status: 'signin', mode: 'cloudflare_access', error: preBody.message, source: 'unauthorized' };
    }
    return { status: 'blocked', reason: 'The host answered without a readable session status.' };
  }

  if (response.status === 503) {
    return {
      status: 'blocked',
      reason: typeof body.reason === 'string' ? body.reason : 'Hosted sign-in is not configured on this server.',
    };
  }
  if (response.status === 403) {
    return {
      status: 'blocked',
      reason: body.error === 'foreign_origin'
        ? hostedOriginRefusalMessage
        : typeof body.reason === 'string' ? body.reason : hostedForbiddenMessage,
    };
  }
  if (response.ok && body.authenticated === true) {
    try {
      storage?.setItem(hostedSessionSeenKey, '1');
    } catch {
      // Ignore storage quota errors.
    }
    const owner = body.owner && typeof body.owner === 'object' ? (body.owner as Record<string, unknown>) : null;
    const email = typeof owner?.email === 'string' ? owner.email : undefined;
    const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : undefined;
    return {
      status: 'open',
      mode: 'cloudflare_access',
      email,
      ...(workspaceId ? { workspaceId } : {}),
    };
  }
  return {
    status: 'signin',
    mode: 'cloudflare_access',
    error: typeof body.reason === 'string' ? body.reason : undefined,
  };
}

// ------------------------------------------------------------------ shared runtime pause/resume store

let runtimeStatus: HostedRuntimeStatus = { kind: 'active', mode: 'local', identity: null };
const runtimeListeners = new Set<() => void>();
const resumeListeners = new Set<() => void>();
const beforeReentryHooks = new Set<() => Promise<unknown>>();
let inFlightCheck: Promise<HostedSessionState> | null = null;
let lastResumeNoticeAt = 0;

function publishRuntime(next: HostedRuntimeStatus, notifyResume = false) {
  const unchanged = runtimeStatus.kind === next.kind
    && (runtimeStatus.kind === 'active' && next.kind === 'active'
      ? runtimeStatus.mode === next.mode && JSON.stringify(runtimeStatus.identity) === JSON.stringify(next.identity)
      : JSON.stringify(runtimeStatus) === JSON.stringify(next));
  if (unchanged && !notifyResume) return;
  runtimeStatus = next;
  for (const listener of runtimeListeners) listener();
  if (notifyResume) {
    lastResumeNoticeAt = Date.now();
    for (const listener of resumeListeners) listener();
  }
}

export function getHostedRuntimeStatus(): HostedRuntimeStatus {
  return runtimeStatus;
}

export function subscribeHostedRuntime(listener: () => void): () => void {
  runtimeListeners.add(listener);
  return () => runtimeListeners.delete(listener);
}

/** Fired once when a paused hosted session (expired, offline, or refused) verifies active on the same workspace. */
export function subscribeHostedResume(listener: () => void): () => void {
  resumeListeners.add(listener);
  return () => resumeListeners.delete(listener);
}

/** Registers a bounded persist hook (such as awaiting pending IndexedDB writes) before Access re-entry navigates. */
export function registerBeforeHostedReentry(hook: () => Promise<unknown>): () => void {
  beforeReentryHooks.add(hook);
  return () => beforeReentryHooks.delete(hook);
}

/** True when draft sync must pause (expired Access session, forbidden/refused, workspace mismatch, or unverified offline hosted start). */
export function isHostedSyncPaused(status: HostedRuntimeStatus = runtimeStatus): boolean {
  if (status.kind !== 'active') return true;
  return status.mode === 'offline';
}

export function isHostedAuthRequired(status: HostedRuntimeStatus = runtimeStatus): boolean {
  return status.kind === 'auth_required';
}

export function isHostedSessionActive(status: HostedRuntimeStatus = runtimeStatus): boolean {
  return status.kind === 'active' && status.mode === 'cloudflare_access';
}

export function reportHostedSessionExpired(
  detail: { source: 'unauthorized' | 'access_redirect'; message?: string } = { source: 'unauthorized' },
): void {
  const identity = 'identity' in runtimeStatus ? runtimeStatus.identity : runtimeStatus.expected;
  publishRuntime({
    kind: 'auth_required',
    source: detail.source,
    message: detail.message ?? (detail.source === 'access_redirect' ? hostedAccessRedirectMessage : hostedAccessExpiredMessage),
    identity,
  });
}

export function reportHostedSessionForbidden(
  detail: { code: string; message?: string },
  storage: StorageRead | null = defaultLocalStorage(),
): void {
  // On local loopback, a command-level 403 (such as an owner-only check) belongs to that control, not a hosted session block.
  const hosted = runtimeStatus.kind !== 'active' || runtimeStatus.mode !== 'local' || isHostedSessionSeen(storage);
  if (!hosted) return;
  const identity = 'identity' in runtimeStatus ? runtimeStatus.identity : runtimeStatus.expected;
  publishRuntime({
    kind: 'forbidden',
    code: detail.code,
    message: detail.message ?? hostedForbiddenMessage,
    identity,
  });
}

export function applyHostedSessionProbe(
  result: HostedSessionState,
  origin: string | null = defaultOrigin(),
  storage: StorageReadWrite | null = defaultLocalStorage(),
): HostedRuntimeStatus {
  const wasPaused = isHostedSyncPaused(runtimeStatus);
  if (result.status === 'checking') return runtimeStatus;

  if (result.status === 'open' && result.mode === 'local') {
    publishRuntime({ kind: 'active', mode: 'local', identity: null });
    return runtimeStatus;
  }

  if (result.status === 'open' && result.mode === 'offline') {
    const identity = readHostedWorkspaceIdentity(origin, storage);
    publishRuntime({ kind: 'active', mode: 'offline', identity });
    return runtimeStatus;
  }

  if (result.status === 'open' && result.mode === 'cloudflare_access') {
    const check = reconcileHostedWorkspaceIdentity(origin, result.email, result.workspaceId, storage);
    if (!check.ok) {
      publishRuntime({
        kind: 'workspace_mismatch',
        message: 'Signed in to a different owner workspace than the drafts stored on this device. Pending device drafts are paused and were not sent.',
        expected: check.expected,
        actual: check.actual,
      });
      return runtimeStatus;
    }
    publishRuntime({ kind: 'active', mode: 'cloudflare_access', identity: check.identity }, wasPaused);
    return runtimeStatus;
  }

  if (result.status === 'signin') {
    const identity = readHostedWorkspaceIdentity(origin, storage);
    publishRuntime({
      kind: 'auth_required',
      source: result.source ?? 'unauthorized',
      message: result.error ?? hostedAccessExpiredMessage,
      identity,
    });
    return runtimeStatus;
  }

  if (result.status === 'blocked') {
    const identity = readHostedWorkspaceIdentity(origin, storage);
    publishRuntime({
      kind: 'forbidden',
      code: 'forbidden',
      message: result.reason,
      identity,
    });
  }
  return runtimeStatus;
}

/** Single-flight session verification against `/api/auth/session`; resumes pending draft sync if verified on the same workspace. */
export async function recheckHostedSession(
  fetcher: typeof fetch = fetch,
  storage: StorageReadWrite | null = defaultLocalStorage(),
  origin: string | null = defaultOrigin(),
): Promise<HostedSessionState> {
  if (inFlightCheck) return inFlightCheck;
  const run = probeHostedSession(fetcher, storage, origin).then((result) => {
    applyHostedSessionProbe(result, origin, storage);
    return result;
  }).finally(() => {
    if (inFlightCheck === run) inFlightCheck = null;
  });
  inFlightCheck = run;
  return run;
}

/**
 * Persists pending local device writes, stores the current same-origin job hash in sessionStorage,
 * and reloads strictly on the current origin so Cloudflare Access handles sign-in safely.
 */
export async function reenterHostedAccess(options: {
  location?: LocationLike | null;
  sessionStorage?: SessionStorageLike | null;
  navigate?: (url: string) => void;
  persistTimeoutMs?: number;
} = {}): Promise<void> {
  const loc = options.location === undefined ? (typeof location === 'undefined' ? null : location) : options.location;
  const store = options.sessionStorage === undefined ? defaultSessionStorage() : options.sessionStorage;
  const timeoutMs = options.persistTimeoutMs ?? 2_000;

  // Flush any pending device persistence (such as IndexedDB writes) before navigating away.
  if (beforeReentryHooks.size > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...beforeReentryHooks].map((hook) => hook())),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  saveHostedReturnHash(loc, store);
  if (!loc) return;
  if (options.navigate) {
    options.navigate(safeCurrentOriginReentryUrl(loc));
    return;
  }
  loc.reload();
}

export function resetHostedSessionForTests(): void {
  runtimeStatus = { kind: 'active', mode: 'local', identity: null };
  runtimeListeners.clear();
  resumeListeners.clear();
  beforeReentryHooks.clear();
  inFlightCheck = null;
  lastResumeNoticeAt = 0;
}

export function lastHostedResumeTimestamp(): number {
  return lastResumeNoticeAt;
}
