import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyHostedSessionProbe,
  classifyHostedResponse,
  classifyHostedResponseWithBody,
  consumeHostedReturnHash,
  getHostedRuntimeStatus,
  isCloudflareAccessRedirectUrl,
  isHostedSyncPaused,
  probeHostedSession,
  reenterHostedAccess,
  registerBeforeHostedReentry,
  reportHostedSessionExpired,
  resetHostedSessionForTests,
  safeCurrentOriginReentryUrl,
  saveHostedReturnHash,
  subscribeHostedResume,
} from './hosted-session.ts';

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
    keys: () => [...data.keys()],
  };
}

test('probeHostedSession passes straight through on local loopback 404 and Vite proxy 502', async () => {
  const local = await probeHostedSession(async () => new Response(JSON.stringify({ error: 'unknown_route' }), { status: 404 }), memoryStorage());
  assert.deepEqual(local, { status: 'open', mode: 'local' });

  const proxyDown = await probeHostedSession(
    async () => new Response('Bad Gateway', { status: 502, headers: { 'content-type': 'text/plain' } }),
    memoryStorage(),
  );
  assert.deepEqual(proxyDown, { status: 'open', mode: 'local' });
});

test('probeHostedSession opens authenticated Cloudflare Access sessions and prompts when unauthenticated', async () => {
  const storage = memoryStorage();
  const unauth = await probeHostedSession(
    async () => new Response(JSON.stringify({ authenticated: false, mode: 'cloudflare_access' }), { status: 200 }),
    storage,
  );
  assert.deepEqual(unauth, { status: 'signin', mode: 'cloudflare_access', error: undefined });

  const authed = await probeHostedSession(
    async () => new Response(JSON.stringify({ authenticated: true, mode: 'cloudflare_access', owner: { email: 'owner@synthetic.example' } }), { status: 200 }),
    storage,
  );
  assert.deepEqual(authed, { status: 'open', mode: 'cloudflare_access', email: 'owner@synthetic.example' });

  // Once a hosted session was seen on this device, an offline network error still opens cached offline drafts.
  const offline = await probeHostedSession(async () => { throw new TypeError('Failed to fetch'); }, storage);
  assert.deepEqual(offline, { status: 'open', mode: 'offline' });
});

test('probeHostedSession handles browser opaqueredirect safely without following and classifies raw non-browser 3xx responses when Location is exposed', async () => {
  const storage = memoryStorage();
  storage.setItem('projects.hostedSessionSeen', '1');
  const origin = 'https://projects.synthetic.test';

  // In a real browser (verified in BrowserOS Neo), fetch(..., { redirect: 'manual' }) exposes EVERY 3xx redirect
  // (Access or non-Access) identically as opaqueredirect with status 0 and empty headers (no Location).
  // The browser never follows the redirect, and opaqueredirect pauses sync for strictly same-origin re-entry.
  let seenRedirect: RequestRedirect | undefined;
  const opaque = await probeHostedSession(async (_url, init) => {
    seenRedirect = init?.redirect;
    return {
      status: 0,
      ok: false,
      type: 'opaqueredirect',
      redirected: false,
      url: `${origin}/api/auth/session`,
      headers: new Headers(),
    } as unknown as Response;
  }, storage, origin);
  assert.equal(seenRedirect, 'manual');
  assert.equal(opaque.status, 'signin');
  assert.equal(opaque.mode, 'cloudflare_access');
  assert.equal(opaque.source, 'access_redirect');

  // Non-browser runtimes / synthetic Responses that expose raw 3xx status and Location headers:
  // Access Location requests sign-in, while a non-Access Location is refused as unexpected_redirect without following.
  const accessRedirect = await probeHostedSession(async () => new Response(null, {
    status: 302,
    headers: { location: 'https://synthetic-team.cloudflareaccess.com/cdn-cgi/access/login/projects.synthetic.test' },
  }), storage, origin);
  assert.equal(accessRedirect.status, 'signin');
  assert.equal(accessRedirect.mode, 'cloudflare_access');
  assert.equal(accessRedirect.source, 'access_redirect');

  const evilRedirect = await probeHostedSession(async () => new Response(null, {
    status: 302,
    headers: { location: 'https://evil.example/phish-login' },
  }), storage, origin);
  assert.equal(evilRedirect.status, 'blocked');
  assert.match(evilRedirect.reason, /unexpected redirect/i);
});

test('probeHostedSession surfaces 403 forbidden and 503 auth_not_configured as blocked', async () => {
  const forbidden = await probeHostedSession(
    async () => new Response(JSON.stringify({ authenticated: false, reason: 'Owner access required.' }), { status: 403 }),
    memoryStorage(),
  );
  assert.deepEqual(forbidden, { status: 'blocked', reason: 'Owner access required.' });

  const misconfigured = await probeHostedSession(
    async () => new Response(JSON.stringify({ authenticated: false, reason: 'Configure OWNER_EMAILS.' }), { status: 503 }),
    memoryStorage(),
  );
  assert.deepEqual(misconfigured, { status: 'blocked', reason: 'Configure OWNER_EMAILS.' });
});

test('classifyHostedResponse separates 401, Access redirects, arbitrary redirects, 403 refusals, and ignores body URLs', () => {
  const origin = 'https://projects.synthetic.test';
  assert.equal(isCloudflareAccessRedirectUrl('https://team.cloudflareaccess.com/cdn-cgi/access/login/app', origin), true);
  assert.equal(isCloudflareAccessRedirectUrl('/cdn-cgi/access/login', origin), true);
  assert.equal(isCloudflareAccessRedirectUrl('https://evil.example/cdn-cgi/access/login', origin), false);
  assert.equal(isCloudflareAccessRedirectUrl('https://team.cloudflareaccess.com/other', origin), false);

  const auth401 = classifyHostedResponseWithBody(
    new Response(null, { status: 401 }),
    { error: 'unauthorized', reason: 'https://evil.example/login', loginUrl: 'https://evil.example/steal' },
    origin,
  );
  assert.equal(auth401?.kind, 'auth_required');
  if (auth401?.kind === 'auth_required') {
    assert.equal(auth401.source, 'unauthorized');
    assert.equal(auth401.message.includes('evil.example'), false, 'body URL must never be echoed or used as login target');
  }

  const csrf403 = classifyHostedResponseWithBody(
    new Response(null, { status: 403 }),
    { error: 'foreign_origin' },
    origin,
  );
  assert.equal(csrf403?.kind, 'forbidden');
  if (csrf403?.kind === 'forbidden') assert.equal(csrf403.code, 'foreign_origin');

  const perm403 = classifyHostedResponseWithBody(
    new Response(null, { status: 403 }),
    { ok: false, error: { code: 'forbidden', message: 'Owner access required.' } },
    origin,
  );
  assert.deepEqual(perm403, { kind: 'forbidden', code: 'forbidden', message: 'Owner access required.' });

  const arbitrary302 = classifyHostedResponse(
    new Response(null, { status: 302, headers: { location: 'https://evil.example/login' } }),
    origin,
  );
  assert.equal(arbitrary302?.kind, 'unexpected_redirect');
});

test('reenterHostedAccess awaits pending persists, saves current-origin return hash, and never navigates cross-origin', async () => {
  resetHostedSessionForTests();
  try {
    const sessionStore = memoryStorage();
    let persisted = false;
    const unregister = registerBeforeHostedReentry(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      persisted = true;
    });
    const loc = {
      origin: 'https://projects.synthetic.test',
      pathname: '/',
      search: '',
      hash: '#/job/SYN-JOB-9/draws',
      reload: () => { throw new Error('should use injected navigate'); },
    };
    let navigatedTo: string | null = null;
    await reenterHostedAccess({
      location: loc,
      sessionStorage: sessionStore,
      navigate: (url) => {
        assert.equal(persisted, true, 'must finish persisting before re-entry navigation');
        navigatedTo = url;
      },
    });
    unregister();
    assert.equal(navigatedTo, 'https://projects.synthetic.test/#/job/SYN-JOB-9/draws');
    assert.equal(safeCurrentOriginReentryUrl(loc), 'https://projects.synthetic.test/#/job/SYN-JOB-9/draws');

    // If Access login drops the #hash fragment on return, consumeHostedReturnHash restores the exact job view.
    assert.equal(
      consumeHostedReturnHash({ origin: 'https://projects.synthetic.test', hash: '' }, sessionStore),
      '#/job/SYN-JOB-9/draws',
    );
    // One-shot: second consume returns null.
    assert.equal(
      consumeHostedReturnHash({ origin: 'https://projects.synthetic.test', hash: '' }, sessionStore),
      null,
    );

    // Cross-origin return hash is ignored.
    saveHostedReturnHash({ origin: 'https://projects.synthetic.test', hash: '#/job/SYN-JOB-9/schedule' }, sessionStore);
    assert.equal(
      consumeHostedReturnHash({ origin: 'https://other.synthetic.test', hash: '' }, sessionStore),
      null,
    );
  } finally {
    resetHostedSessionForTests();
  }
});

test('reenterHostedAccess holds navigation when a pending persist exceeds the grace period so edits are never lost', async () => {
  resetHostedSessionForTests();
  try {
    const sessionStore = memoryStorage();
    reportHostedSessionExpired({ source: 'unauthorized' });

    let releaseWrite!: () => void;
    let writeFinished = false;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; }).then(() => {
      writeFinished = true;
    });
    const unregister = registerBeforeHostedReentry(() => writeGate);

    const loc = {
      origin: 'https://projects.synthetic.test',
      pathname: '/',
      search: '',
      hash: '#/job/SYN-SLOW-IDB/estimate',
      reload: () => { throw new Error('must not reload while persist is still pending'); },
    };
    let navigatedTo: string | null = null;

    // Hold the pending write past the re-entry grace timeout -> navigation MUST be held (false).
    const firstAttempt = await reenterHostedAccess({
      location: loc,
      sessionStorage: sessionStore,
      persistTimeoutMs: 40,
      navigate: (url) => { navigatedTo = url; },
    });
    assert.equal(firstAttempt, false, 'reenterHostedAccess must refuse to navigate when pending write exceeds grace period');
    assert.equal(navigatedTo, null, 'must not navigate away before pending IndexedDB write finishes');
    assert.equal(writeFinished, false);
    const heldStatus = getHostedRuntimeStatus();
    assert.equal(heldStatus.kind, 'auth_required');
    if (heldStatus.kind === 'auth_required') {
      assert.match(heldStatus.message, /still saving/i);
    }

    // Release the slow write; once finished, re-entry navigates safely on the same origin without losing the edit.
    releaseWrite();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(writeFinished, true);

    const secondAttempt = await reenterHostedAccess({
      location: loc,
      sessionStorage: sessionStore,
      persistTimeoutMs: 40,
      navigate: (url) => { navigatedTo = url; },
    });
    unregister();
    assert.equal(secondAttempt, true);
    assert.equal(navigatedTo, 'https://projects.synthetic.test/#/job/SYN-SLOW-IDB/estimate');
  } finally {
    resetHostedSessionForTests();
  }
});

test('workspace identity guard resumes only on the same authenticated owner workspace and pauses without purging on mismatch', () => {
  resetHostedSessionForTests();
  try {
    const storage = memoryStorage();
    const origin = 'https://projects.synthetic.test';
    let resumes = 0;
    const unsub = subscribeHostedResume(() => { resumes += 1; });

    // Initial verified session records owner + workspace identity.
    const opened = applyHostedSessionProbe(
      { status: 'open', mode: 'cloudflare_access', email: 'owner@synthetic.example', workspaceId: 'ws-alpha' },
      origin,
      storage,
    );
    assert.equal(opened.kind, 'active');
    assert.equal(isHostedSyncPaused(), false);
    assert.equal(resumes, 0);

    // Expiry pauses sync.
    reportHostedSessionExpired({ source: 'unauthorized' });
    assert.equal(getHostedRuntimeStatus().kind, 'auth_required');
    assert.equal(isHostedSyncPaused(), true);

    // Returning with a different owner or different workspaceId pauses with workspace_mismatch, never resumes, never purges storage.
    storage.setItem('diligent.schedule.draft.v1:SYN-1', '{"preserved":true}');
    const mismatchOwner = applyHostedSessionProbe(
      { status: 'open', mode: 'cloudflare_access', email: 'other@synthetic.example', workspaceId: 'ws-alpha' },
      origin,
      storage,
    );
    assert.equal(mismatchOwner.kind, 'workspace_mismatch');
    assert.equal(isHostedSyncPaused(), true);
    assert.equal(resumes, 0);
    assert.equal(storage.getItem('diligent.schedule.draft.v1:SYN-1'), '{"preserved":true}');

    const mismatchWs = applyHostedSessionProbe(
      { status: 'open', mode: 'cloudflare_access', email: 'owner@synthetic.example', workspaceId: 'ws-beta' },
      origin,
      storage,
    );
    assert.equal(mismatchWs.kind, 'workspace_mismatch');
    assert.equal(isHostedSyncPaused(), true);
    assert.equal(resumes, 0);

    // Returning with the exact same owner + workspaceId verifies and fires resume cleanly.
    const verified = applyHostedSessionProbe(
      { status: 'open', mode: 'cloudflare_access', email: 'owner@synthetic.example', workspaceId: 'ws-alpha' },
      origin,
      storage,
    );
    assert.equal(verified.kind, 'active');
    assert.equal(isHostedSyncPaused(), false);
    assert.equal(resumes, 1);
    unsub();
  } finally {
    resetHostedSessionForTests();
  }
});
