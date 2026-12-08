const hostedSessionSeenKey = 'projects.hostedSessionSeen';

export type HostedSessionMode = 'local' | 'cloudflare_access' | 'offline';

export type HostedSessionState =
  | { status: 'checking' }
  | { status: 'open'; mode: HostedSessionMode; email?: string }
  | { status: 'signin'; mode: 'cloudflare_access'; error?: string }
  | { status: 'blocked'; reason: string };

export function isHostedSessionSeen(
  storage: Pick<Storage, 'getItem'> | null = typeof localStorage === 'undefined' ? null : localStorage,
): boolean {
  try {
    return storage?.getItem(hostedSessionSeenKey) === '1';
  } catch {
    return false;
  }
}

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
    return { status: 'open', mode: 'cloudflare_access', email: typeof owner?.email === 'string' ? owner.email : undefined };
  }
  return {
    status: 'signin',
    mode: 'cloudflare_access',
    error: typeof body.reason === 'string' ? body.reason : undefined,
  };
}
