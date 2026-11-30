/**
 * How the CLI and the MCP server reach the Projects local API. Both send each catalog operation to
 * `POST /api/operations/<name>`, so the API process stays the only writer of the job store.
 */
import type { OperationAnswer } from '../server/operations.ts';
import type { Actor } from '../src/jobs/revision.ts';

export const defaultApi = 'http://127.0.0.1:5199';
const requestTimeoutMs = 30_000;

/** The local API answers only on this PC's loopback address, so only such an address is accepted. */
export function apiAddress(value: string | undefined): string | null {
  const candidate = (value ?? defaultApi).trim().replace(/\/+$/, '');
  return /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(candidate) ? candidate : null;
}

export function actorFrom(kind: string | undefined, label: string | undefined): Actor | null {
  const actorKind = kind ?? 'agent';
  if (actorKind !== 'agent' && actorKind !== 'person') return null;
  const trimmed = label?.trim();
  if (trimmed && trimmed.length > 120) return null;
  return trimmed ? { kind: actorKind, label: trimmed } : { kind: actorKind };
}

export async function callOperation(api: string, name: string, input: Record<string, unknown>, actor: Actor): Promise<OperationAnswer> {
  let response: Response;
  try {
    response = await fetch(`${api}/api/operations/${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input, actor }),
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return {
      ok: false,
      operation: name,
      error: { code: 'api_unreachable', message: `The Projects local API did not answer at ${api}. Start it with "npm run api".` },
    };
  }
  try {
    const body = await response.json() as OperationAnswer;
    if (body && typeof body === 'object' && typeof body.ok === 'boolean') return body;
  } catch {
    // Fall through to the generic answer below.
  }
  return {
    ok: false,
    operation: name,
    error: { code: 'api_unreachable', message: `The Projects local API at ${api} answered ${response.status} without an operation result.` },
  };
}
