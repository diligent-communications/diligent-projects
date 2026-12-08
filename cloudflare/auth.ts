/**
 * Fail-closed Cloudflare Access authentication & owner allowlist authorization for hosted Diligent Projects.
 *
 * Cloudflare Access is the sole remote sign-in mode for this slice:
 *   - Verifies `Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie with Web Crypto RS256 against
 *     `${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`, checking signature, `kid` (with rotation refresh),
 *     `iss`, `aud`, `exp`, `nbf`, and the explicit `OWNER_EMAILS` allowlist.
 *   - If `OWNER_EMAILS`, `CF_ACCESS_TEAM_DOMAIN`, or `CF_ACCESS_AUD` is missing or invalid, every API route
 *     fails closed with HTTP 503 (`auth_not_configured`).
 */
import type { Actor } from '../src/jobs/revision.ts';
import type { HostedEnv } from './types.ts';

const ACCESS_COOKIE_NAME = 'CF_Authorization';
const CLOCK_SKEW_SECONDS = 30;
const JWKS_TTL_MS = 10 * 60 * 1000;

export type AccessAuthConfig = {
  teamDomain: string;
  aud: string;
};

export type ParsedAuthConfig = {
  configured: boolean;
  ownerEmails: ReadonlySet<string>;
  access: AccessAuthConfig | null;
};

export type AuthOutcome =
  | { status: 'authenticated'; mode: 'cloudflare_access'; email: string; actor: Actor }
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

export function parseAuthConfig(
  env: Pick<HostedEnv, 'OWNER_EMAILS' | 'CF_ACCESS_TEAM_DOMAIN' | 'CF_ACCESS_AUD'>,
): ParsedAuthConfig {
  const ownerEmails = new Set(
    (env.OWNER_EMAILS ?? '')
      .split(',')
      .map(normalizeEmail)
      .filter((email) => email.length > 3 && email.includes('@')),
  );

  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN ? normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN) : null;
  const aud = env.CF_ACCESS_AUD?.trim() ?? '';
  const access: AccessAuthConfig | null = teamDomain && aud.length > 0 ? { teamDomain, aud } : null;

  const configured = ownerEmails.size > 0 && access !== null;
  return { configured, ownerEmails, access };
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

async function loadJwks(
  teamDomain: string,
  forceRefresh: boolean,
  options?: AuthVerifyOptions,
): Promise<ReadonlyArray<JsonWebKey & { kid?: string; alg?: string; use?: string }>> {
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
  const keys = body.keys.filter(
    (key): key is JsonWebKey & { kid?: string; alg?: string; use?: string } => Boolean(key) && typeof key === 'object',
  );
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
  if (!config.configured || !config.access) {
    return {
      status: 'misconfigured',
      reason: 'Hosted authentication is not configured. Set OWNER_EMAILS, CF_ACCESS_TEAM_DOMAIN, and CF_ACCESS_AUD.',
    };
  }

  const accessToken = request.headers.get('cf-access-jwt-assertion')
    ?? parseCookie(request.headers.get('cookie'), ACCESS_COOKIE_NAME);
  if (accessToken) {
    return verifyCloudflareAccessJwt(accessToken, config.access, config.ownerEmails, options);
  }

  return { status: 'unauthenticated', reason: 'Cloudflare Access sign-in is required.' };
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
