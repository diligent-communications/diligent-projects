/**
 * How the CLI and the MCP server reach the Projects local API. Both send each catalog operation to
 * `POST /api/operations/<name>`, so the API process stays the only writer of the job store.
 */
import type { OperationAnswer } from '../server/operations.ts';
import { nonFiniteNumberPath } from '../src/jobs/limits.ts';
import type { Actor } from '../src/jobs/revision.ts';

export const defaultApi = 'http://127.0.0.1:5199';
const requestTimeoutMs = 30_000;

/** The local API answers only on this PC's loopback address, so only such an address is accepted. */
export function apiAddress(value: string | undefined): string | null {
  const candidate = (value ?? defaultApi).trim().replace(/\/+$/, '');
  return /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(candidate) ? candidate : null;
}

/** The CLI and MCP server always record their writes as an agent. Only the label is the caller's to choose. */
export function agentActor(label: string | undefined): Actor | null {
  const trimmed = label?.trim();
  if (trimmed && trimmed.length > 120) return null;
  return trimmed ? { kind: 'agent', label: trimmed } : { kind: 'agent' };
}

export async function callOperation(api: string, name: string, input: Record<string, unknown>, actor: Actor): Promise<OperationAnswer> {
  // When the answer is lost, the write may still have been saved. The requestId lets the caller check, then retry safely.
  const details = typeof input.requestId === 'string' ? { requestId: input.requestId } : undefined;
  // CLI flags, CLI --input and MCP arguments all arrive here. A number such as 1e400 parses as Infinity, which
  // JSON.stringify would send as null, and a nullable quantity would then be saved as unknown. Refuse it unsent.
  const nonFinite = nonFiniteNumberPath(input);
  if (nonFinite) {
    return {
      ok: false,
      operation: name,
      error: { code: 'invalid_input', message: `${nonFinite} is not a finite number, so it cannot be sent. Nothing was sent or saved.` },
    };
  }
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
      error: {
        code: 'api_unreachable',
        message: `The Projects local API did not answer at ${api}. Start it with "npm run api".${details ? ' The write may have been saved: read the job, then send it again with the same requestId.' : ''}`,
        ...(details ? { details } : {}),
      },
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
    error: {
      code: 'api_unreachable',
      message: `The Projects local API at ${api} answered ${response.status} without an operation result.`,
      ...(details ? { details } : {}),
    },
  };
}
