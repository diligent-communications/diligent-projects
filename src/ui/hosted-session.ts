const hostedSessionSeenKey = 'projects.hostedSessionSeen';

export type HostedSessionState =
  | { status: 'checking' }
  | { status: 'open'; mode: 'local' | 'cloudflare_access' | 'owner_session' | 'offline'; email?: string }
  | { status: 'signin'; mode: 'cloudflare_access' | 'owner_session'; loginEnabled: boolean; error?: string }
  | { status: 'blocked'; reason: string };

export async function probeHostedSession(
  fetcher: typeof fetch = fetch,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = typeof localStorage === 'undefined' ? null : localStorage,
): Promise<HostedSessionState> {
  let response: Response;
  try {
    response = await fetcher('/api/auth/session', {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // Offline or local API unreachable: open the app so cached offline drafts remain recoverable.
    return { status: 'open', mode: storage?.getItem(hostedSessionSeenKey) === '1' ? 'offline' : 'local' };
  }

  // The local loopback Node API has no /api/auth/session route and returns 404.
  if (response.status === 404) return { status: 'open', mode: 'local' };
  // Vite local proxy 502 while local API is stopped: keep offline/local behavior unchanged.
  if (response.status === 502 && response.headers.get('content-type')?.startsWith('text/plain')) {
    return { status: 'open', mode: 'local' };
  }

  let body: Record<string, unknown>;
  try {
    body = await response.json() as Record<string, unknown>;
  } catch {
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
      reason: typeof body.reason === 'string' ? body.reason : 'This account does not have owner access to Projects.',
    };
  }
  if (response.ok && body.authenticated === true) {
    try {
      storage?.setItem(hostedSessionSeenKey, '1');
    } catch {
      // Ignore storage quota errors.
    }
    const owner = body.owner && typeof body.owner === 'object' ? (body.owner as Record<string, unknown>) : null;
    const mode = body.mode === 'cloudflare_access' ? 'cloudflare_access' : 'owner_session';
    return { status: 'open', mode, email: typeof owner?.email === 'string' ? owner.email : undefined };
  }
  const mode = body.mode === 'cloudflare_access' ? 'cloudflare_access' : 'owner_session';
  const loginEnabled = body.loginEnabled !== false;
  return {
    status: 'signin',
    mode,
    loginEnabled,
    error: typeof body.reason === 'string' ? body.reason : undefined,
  };
}

export async function submitHostedLogin(
  email: string,
  password: string,
  fetcher: typeof fetch = fetch,
  storage: Pick<Storage, 'setItem'> | null = typeof localStorage === 'undefined' ? null : localStorage,
): Promise<{ ok: true; email?: string } | { ok: false; message: string }> {
  let response: Response;
  try {
    response = await fetcher('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, message: 'Could not reach the server. Check your connection and try again.' };
  }
  let body: Record<string, unknown> = {};
  try {
    body = await response.json() as Record<string, unknown>;
  } catch {
    // Use fallback error message below.
  }
  if (response.ok && body.authenticated === true) {
    try {
      storage?.setItem(hostedSessionSeenKey, '1');
    } catch {
      // Ignore storage quota errors.
    }
    const owner = body.owner && typeof body.owner === 'object' ? (body.owner as Record<string, unknown>) : null;
    return { ok: true, email: typeof owner?.email === 'string' ? owner.email : undefined };
  }
  return {
    ok: false,
    message: typeof body.reason === 'string' ? body.reason : 'Sign-in was refused. Check your email and passphrase.',
  };
}
