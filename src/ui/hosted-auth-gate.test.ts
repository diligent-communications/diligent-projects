import assert from 'node:assert/strict';
import test from 'node:test';
import { probeHostedSession, submitHostedLogin } from './hosted-session.ts';

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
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

test('probeHostedSession opens authenticated hosted sessions and prompts for unauthenticated hosted sessions', async () => {
  const storage = memoryStorage();
  const unauth = await probeHostedSession(
    async () => new Response(JSON.stringify({ authenticated: false, mode: 'owner_session', loginEnabled: true }), { status: 200 }),
    storage,
  );
  assert.equal(unauth.status, 'signin');
  if (unauth.status === 'signin') {
    assert.equal(unauth.loginEnabled, true);
    assert.equal(unauth.mode, 'owner_session');
  }

  const authed = await probeHostedSession(
    async () => new Response(JSON.stringify({ authenticated: true, mode: 'cloudflare_access', owner: { email: 'owner@synthetic.example' } }), { status: 200 }),
    storage,
  );
  assert.deepEqual(authed, { status: 'open', mode: 'cloudflare_access', email: 'owner@synthetic.example' });

  // Once a hosted session was seen on this device, an offline network error still opens cached offline drafts.
  const offline = await probeHostedSession(async () => { throw new TypeError('Failed to fetch'); }, storage);
  assert.deepEqual(offline, { status: 'open', mode: 'offline' });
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

test('submitHostedLogin handles success and refusal cleanly', async () => {
  const storage = memoryStorage();
  const ok = await submitHostedLogin(
    'owner@synthetic.example',
    'synthetic-passphrase',
    async () => new Response(JSON.stringify({ authenticated: true, owner: { email: 'owner@synthetic.example' } }), { status: 200 }),
    storage,
  );
  assert.deepEqual(ok, { ok: true, email: 'owner@synthetic.example' });

  const denied = await submitHostedLogin(
    'owner@synthetic.example',
    'wrong',
    async () => new Response(JSON.stringify({ authenticated: false, reason: 'Invalid email or passphrase.' }), { status: 401 }),
    storage,
  );
  assert.deepEqual(denied, { ok: false, message: 'Invalid email or passphrase.' });
});
