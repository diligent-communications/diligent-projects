/**
 * Real Web Crypto authentication & authorization for hosted Diligent Projects on Cloudflare Workers.
 *
 * Supports two fail-closed owner authentication modes (either or both may be configured via Worker vars/secrets):
 *   1. Cloudflare Access JWT (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie) verified with RS256
 *      against `${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`, checking signature, `iss`, `aud`, `exp`, `nbf`,
 *      and `OWNER_EMAILS`.
 *   2. Owner password session (`POST /api/auth/session`) verified with PBKDF2-SHA256 (>= 100,000 iterations)
 *      against `OWNER_PASSWORD_HASH` and persisted in an `HttpOnly; SameSite=Lax` HMAC-SHA256 signed session cookie
 *      (`projects_session`) verified with `SESSION_SIGNING_SECRET` and `OWNER_EMAILS`.
 *
 * If neither mode is configured, every API route fails closed with HTTP 503 (`auth_not_configured`).
 */
import type { Actor } from '../src/jobs/revision.ts';
import type { HostedEnv } from './types.ts';

export const SESSION_COOKIE_NAME = 'projects_session';
const ACCESS_COOKIE_NAME = 'CF_Authorization';
const MIN_PBKDF2_ITERATIONS = 100_000;
const MAX_PBKDF2_ITERATIONS = 100_000; // Cloudflare Workers Web Crypto caps PBKDF2 at 100,000 iterations.
const MIN_SECRET_LENGTH = 32;
const DEFAULT_SESSION_TTL_SECONDS = 43_200; // 12 hours
const MAX_SESSION_TTL_SECONDS = 604_800; // 7 days
const CLOCK_SKEW_SECONDS = 30;
const JWKS_TTL_MS = 10 * 60 * 1000;

export type AccessAuthConfig = {
  teamDomain: string;
  aud: string;
};

export type PasswordSessionConfig = {
  passwordHash: string;
  signingSecret: string;
  ttlSeconds: number;
};

export type ParsedAuthConfig = {
  configured: boolean;
  ownerEmails: ReadonlySet<string>;
  access: AccessAuthConfig | null;
  session: PasswordSessionConfig | null;
};

export type AuthOutcome =
  | { status: 'authenticated'; mode: 'cloudflare_access' | 'owner_session'; email: string; actor: Actor }
  | { status: 'unauthenticated'; reason: string }
  | { status: 'forbidden'; reason: string }
  | { status: 'misconfigured'; reason: string };

export type AuthVerifyOptions = {
  nowMs?: number;
  fetcher?: typeof fetch;
  jwksCache?: Map<string, CachedJwks>;
};

export type CachedJwks = {
  fetchedAt: number;
  keys: ReadonlyArray<JsonWebKey & { kid?: string; alg?: string; use?: string }>;
};

const defaultJwksCache = new Map<string, CachedJwks>();
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeTeamDomain(value: string): string | null {
  const trimmed = value.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function parseAuthConfig(env: Pick<HostedEnv, 'OWNER_EMAILS' | 'CF_ACCESS_TEAM_DOMAIN' | 'CF_ACCESS_AUD' | 'OWNER_PASSWORD_HASH' | 'SESSION_SIGNING_SECRET' | 'SESSION_TTL_SECONDS'>): ParsedAuthConfig {
  const ownerEmails = new Set(
    (env.OWNER_EMAILS ?? '')
      .split(',')
      .map(normalizeEmail)
      .filter((email) => email.length > 3 && email.includes('@')),
  );

  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN ? normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN) : null;
  const aud = env.CF_ACCESS_AUD?.trim() ?? '';
  const access: AccessAuthConfig | null = teamDomain && aud.length > 0 ? { teamDomain, aud } : null;

  const passwordHash = env.OWNER_PASSWORD_HASH?.trim() ?? '';
  const signingSecret = env.SESSION_SIGNING_SECRET?.trim() ?? '';
  const parsedTtl = Number.parseInt(env.SESSION_TTL_SECONDS ?? '', 10);
  const ttlSeconds = Number.isSafeInteger(parsedTtl) && parsedTtl >= 300 && parsedTtl <= MAX_SESSION_TTL_SECONDS
    ? parsedTtl
    : DEFAULT_SESSION_TTL_SECONDS;
  const session: PasswordSessionConfig | null =
    parsePasswordHash(passwordHash) !== null && signingSecret.length >= MIN_SECRET_LENGTH
      ? { passwordHash, signingSecret, ttlSeconds }
      : null;

  const configured = ownerEmails.size > 0 && (access !== null || session !== null);
  return { configured, ownerEmails, access, session };
}

export function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) return part.slice(eq + 1).trim();
  }
  return null;
}

type ParsedPasswordHash = {
  iterations: number;
  salt: Uint8Array<ArrayBuffer>;
  derived: Uint8Array<ArrayBuffer>;
};

export function parsePasswordHash(stored: string): ParsedPasswordHash | null {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return null;
  const iterations = Number.parseInt(parts[1]!, 10);
  if (!Number.isSafeInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
    return null;
  }
  const salt = decodeBase64Url(parts[2]!);
  const derived = decodeBase64Url(parts[3]!);
  if (!salt || salt.length < 16 || !derived || derived.length !== 32) return null;
  return { iterations, salt, derived };
}

/** Generate a PBKDF2-SHA256 password hash compatible with Cloudflare Workers Web Crypto. */
export async function hashPassword(password: string, salt?: Uint8Array<ArrayBuffer>, iterations = MIN_PBKDF2_ITERATIONS): Promise<string> {
  if (!Number.isSafeInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new Error('invalid_pbkdf2_iterations');
  }
  const actualSalt = salt ?? crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const keyMaterial = await crypto.subtle.importKey('raw', textEncoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: actualSalt, iterations, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  return `pbkdf2_sha256$${iterations}$${encodeBase64Url(actualSalt)}$${encodeBase64Url(new Uint8Array(bits))}`;
}

/** Constant-time byte comparison via HMAC-SHA256 under a random ephemeral key. */
async function timingSafeEqualBytes(a: Uint8Array<ArrayBuffer>, b: Uint8Array<ArrayBuffer>): Promise<boolean> {
  if (a.length !== b.length) return false;
  const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const [macA, macB] = await Promise.all([
    crypto.subtle.sign('HMAC', key, a),
    crypto.subtle.sign('HMAC', key, b),
  ]);
  const viewA = new Uint8Array(macA);
  const viewB = new Uint8Array(macB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i += 1) diff |= viewA[i]! ^ viewB[i]!;
  return diff === 0;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parsed = parsePasswordHash(storedHash);
  if (!parsed) return false;
  const keyMaterial = await crypto.subtle.importKey('raw', textEncoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: parsed.salt, iterations: parsed.iterations, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  return timingSafeEqualBytes(new Uint8Array(bits), parsed.derived);
}

async function importHmacKey(secret: string, usages: ('sign' | 'verify')[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages,
  );
}

export type SessionPayload = {
  sub: string;
  email: string;
  iat: number;
  exp: number;
  jti: string;
};

export async function signSessionToken(email: string, config: PasswordSessionConfig, nowMs = Date.now()): Promise<string> {
  const iat = Math.floor(nowMs / 1000);
  const payload: SessionPayload = {
    sub: normalizeEmail(email),
    email: normalizeEmail(email),
    iat,
    exp: iat + config.ttlSeconds,
    jti: crypto.randomUUID(),
  };
  const encodedPayload = encodeBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const signingInput = `v1.${encodedPayload}`;
  const key = await importHmacKey(config.signingSecret, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(signingInput));
  return `${signingInput}.${encodeBase64Url(new Uint8Array(sig))}`;
}

export async function verifySessionToken(token: string, config: PasswordSessionConfig, nowMs = Date.now()): Promise<SessionPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const sigBytes = decodeBase64Url(parts[2]!);
  const payloadBytes = decodeBase64Url(parts[1]!);
  if (!sigBytes || !payloadBytes) return null;
  const signingInput = `${parts[0]}.${parts[1]}`;
  const key = await importHmacKey(config.signingSecret, ['verify']);
  const ok = await crypto.subtle.verify('HMAC', key, sigBytes, textEncoder.encode(signingInput));
  if (!ok) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(payloadBytes));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.email !== 'string' || typeof record.sub !== 'string' || typeof record.jti !== 'string') return null;
  if (typeof record.iat !== 'number' || typeof record.exp !== 'number') return null;
  const nowSec = Math.floor(nowMs / 1000);
  if (record.exp <= nowSec || record.iat > nowSec + CLOCK_SKEW_SECONDS) return null;
  return { sub: record.sub, email: normalizeEmail(record.email), iat: record.iat, exp: record.exp, jti: record.jti };
}

export function buildSessionCookie(token: string, ttlSeconds: number, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${ttlSeconds}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSessionCookie(secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

async function loadJwks(teamDomain: string, forceRefresh: boolean, options?: AuthVerifyOptions): Promise<ReadonlyArray<JsonWebKey & { kid?: string; alg?: string; use?: string }>> {
  const cache = options?.jwksCache ?? defaultJwksCache;
  const nowMs = options?.nowMs ?? Date.now();
  const cached = cache.get(teamDomain);
  if (!forceRefresh && cached && nowMs - cached.fetchedAt < JWKS_TTL_MS) {
    return cached.keys;
  }
  const fetcher = options?.fetcher ?? fetch;
  const response = await fetcher(`${teamDomain}/cdn-cgi/access/certs`, {
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error('jwks_fetch_failed');
  const body = await response.json() as { keys?: unknown };
  if (!body || !Array.isArray(body.keys)) throw new Error('jwks_invalid');
  const keys = body.keys.filter((key): key is JsonWebKey & { kid?: string; alg?: string; use?: string } => Boolean(key) && typeof key === 'object');
  cache.set(teamDomain, { fetchedAt: nowMs, keys });
  return keys;
}

export async function verifyCloudflareAccessJwt(
  token: string,
  access: AccessAuthConfig,
  ownerEmails: ReadonlySet<string>,
  options?: AuthVerifyOptions,
): Promise<AuthOutcome> {
  const parts = token.split('.');
  if (parts.length !== 3) return { status: 'unauthenticated', reason: 'Malformed Cloudflare Access token.' };
  const headerBytes = decodeBase64Url(parts[0]!);
  const payloadBytes = decodeBase64Url(parts[1]!);
  const signatureBytes = decodeBase64Url(parts[2]!);
  if (!headerBytes || !payloadBytes || !signatureBytes) {
    return { status: 'unauthenticated', reason: 'Malformed Cloudflare Access token encoding.' };
  }
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(textDecoder.decode(headerBytes)) as Record<string, unknown>;
    payload = JSON.parse(textDecoder.decode(payloadBytes)) as Record<string, unknown>;
  } catch {
    return { status: 'unauthenticated', reason: 'Unreadable Cloudflare Access token payload.' };
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return { status: 'unauthenticated', reason: 'Unsupported Cloudflare Access token algorithm or missing key ID.' };
  }

  let keys: ReadonlyArray<JsonWebKey & { kid?: string; alg?: string; use?: string }>;
  try {
    keys = await loadJwks(access.teamDomain, false, options);
  } catch {
    return { status: 'unauthenticated', reason: 'Could not load Cloudflare Access signing keys.' };
  }
  let jwk = keys.find((key) => key.kid === header.kid);
  if (!jwk) {
    // Key rotation: refresh once when the token's kid is not in the cached key set.
    try {
      keys = await loadJwks(access.teamDomain, true, options);
      jwk = keys.find((key) => key.kid === header.kid);
    } catch {
      return { status: 'unauthenticated', reason: 'Could not refresh Cloudflare Access signing keys.' };
    }
  }
  if (!jwk || jwk.kty !== 'RSA') {
    return { status: 'unauthenticated', reason: 'Cloudflare Access signing key not found.' };
  }

  let publicKey: CryptoKey;
  try {
    publicKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
  } catch {
    return { status: 'unauthenticated', reason: 'Cloudflare Access signing key could not be imported.' };
  }

  const signingInput = textEncoder.encode(`${parts[0]}.${parts[1]}`);
  const validSig = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, signatureBytes, signingInput);
  if (!validSig) {
    return { status: 'unauthenticated', reason: 'Invalid Cloudflare Access token signature.' };
  }

  if (payload.iss !== access.teamDomain) {
    return { status: 'unauthenticated', reason: 'Cloudflare Access token issuer mismatch.' };
  }
  const audClaim = payload.aud;
  const audOk = typeof audClaim === 'string'
    ? audClaim === access.aud
    : Array.isArray(audClaim) && audClaim.includes(access.aud);
  if (!audOk) {
    return { status: 'unauthenticated', reason: 'Cloudflare Access token audience mismatch.' };
  }

  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec - CLOCK_SKEW_SECONDS) {
    return { status: 'unauthenticated', reason: 'Cloudflare Access token has expired.' };
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > nowSec + CLOCK_SKEW_SECONDS)) {
    return { status: 'unauthenticated', reason: 'Cloudflare Access token is not yet valid.' };
  }

  const email = typeof payload.email === 'string' ? normalizeEmail(payload.email) : '';
  if (!email) {
    return { status: 'forbidden', reason: 'Signed-in identity does not include an email address.' };
  }
  if (!ownerEmails.has(email)) {
    return { status: 'forbidden', reason: 'This account does not have owner access to Projects.' };
  }
  return { status: 'authenticated', mode: 'cloudflare_access', email, actor: { kind: 'person' } };
}

export async function authenticateRequest(
  request: Request,
  config: ParsedAuthConfig,
  options?: AuthVerifyOptions,
): Promise<AuthOutcome> {
  if (!config.configured) {
    return {
      status: 'misconfigured',
      reason: 'Hosted authentication is not configured. Set OWNER_EMAILS and either Cloudflare Access (CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD) or owner session secrets (OWNER_PASSWORD_HASH + SESSION_SIGNING_SECRET).',
    };
  }

  // 1. Check Cloudflare Access JWT if Access is configured and a token is presented.
  if (config.access) {
    const accessToken = request.headers.get('cf-access-jwt-assertion')
      ?? parseCookie(request.headers.get('cookie'), ACCESS_COOKIE_NAME);
    if (accessToken) {
      return verifyCloudflareAccessJwt(accessToken, config.access, config.ownerEmails, options);
    }
  }

  // 2. Check signed HttpOnly owner session cookie if owner session auth is configured.
  if (config.session) {
    const sessionToken = parseCookie(request.headers.get('cookie'), SESSION_COOKIE_NAME);
    if (sessionToken) {
      const payload = await verifySessionToken(sessionToken, config.session, options?.nowMs);
      if (!payload) {
        return { status: 'unauthenticated', reason: 'Your session is invalid or has expired. Sign in again.' };
      }
      if (!config.ownerEmails.has(payload.email)) {
        return { status: 'forbidden', reason: 'This account no longer has owner access to Projects.' };
      }
      return { status: 'authenticated', mode: 'owner_session', email: payload.email, actor: { kind: 'person' } };
    }
  }

  return { status: 'unauthenticated', reason: 'Owner sign-in is required.' };
}

export async function authenticatePasswordLogin(
  emailInput: string,
  password: string,
  config: ParsedAuthConfig,
  nowMs = Date.now(),
): Promise<{ ok: true; email: string; token: string; ttlSeconds: number } | { ok: false; status: 401 | 503; code: string; message: string }> {
  if (!config.configured || !config.session) {
    return { ok: false, status: 503, code: 'auth_not_configured', message: 'Password sign-in is not enabled on this host.' };
  }
  const email = normalizeEmail(emailInput);
  // Always run PBKDF2 verification before checking the allowlist so timing does not leak owner emails.
  const passwordValid = await verifyPassword(password, config.session.passwordHash);
  if (!passwordValid || !config.ownerEmails.has(email)) {
    return { ok: false, status: 401, code: 'invalid_credentials', message: 'Invalid email or passphrase.' };
  }
  const token = await signSessionToken(email, config.session, nowMs);
  return { ok: true, email, token, ttlSeconds: config.session.ttlSeconds };
}

/**
 * Hosted origin & content-type guard replacing the loopback-only host check.
 * Rejects cross-origin state-changing requests and non-JSON POST payloads.
 */
export function hostedOriginRejection(request: Request): string | null {
  const method = request.method.toUpperCase();
  const mutating = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  if (!mutating) return null;

  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return 'foreign_origin';

  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return 'foreign_origin';

  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.startsWith('application/json')) return 'unsupported_content_type';
  }
  return null;
}
