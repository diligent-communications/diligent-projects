/**
 * The app's Schedule transport: `schedule.save` and `schedule.read` through the shared operation catalog
 * (`POST /api/operations/<name>`), recorded as a person. The app's sync runs the same catalog operation, with the
 * same rules, revision checks and idempotent retries, as an agent's `projects schedule.save`.
 *
 * A lost or unreadable answer rejects, so the sync treats the outcome as unknown and reads the server first.
 */
import type { ScheduleDocument } from './model.ts';
import type { ServerSchedule } from './offline-draft.ts';
import { isScheduleSaveBusy, type ScheduleSaveAnswer, type ScheduleTransport } from './sync.ts';
import {
  classifyHostedResponse,
  classifyHostedResponseWithBody,
  HostedAuthRequiredError,
  HostedForbiddenError,
  readOptionalJsonBody,
  reportHostedSessionExpired,
  reportHostedSessionForbidden,
} from '../ui/hosted-session.ts';

const requestTimeoutMs = 30_000;

type Answer =
  | { ok: true; operation: string; result: Record<string, unknown> }
  | { ok: false; operation: string; error: { code: string; message: string } };

class UnknownOutcome extends Error {}

async function callOperation(name: string, input: Record<string, unknown>, fetcher: typeof fetch): Promise<{ status: number; answer: Answer }> {
  const response = await fetcher(`/api/operations/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input, actor: { kind: 'person' } }),
    redirect: 'manual',
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  const preBody = classifyHostedResponse(response);
  if (preBody) {
    const body = await readOptionalJsonBody(response);
    const classified = classifyHostedResponseWithBody(response, body) ?? preBody;
    if (classified.kind === 'auth_required') {
      reportHostedSessionExpired(classified);
      throw new HostedAuthRequiredError(classified.message, classified.source);
    }
    if (classified.kind === 'forbidden') {
      reportHostedSessionForbidden(classified);
      return { status: response.status, answer: { ok: false, operation: name, error: { code: classified.code, message: classified.message } } };
    }
    return { status: response.status, answer: { ok: false, operation: name, error: { code: 'unexpected_redirect', message: classified.message } } };
  }
  let answer: Answer;
  try {
    answer = await response.json() as Answer;
  } catch {
    throw new UnknownOutcome(`schedule ${name} answered ${response.status} without an operation result`);
  }
  if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') throw new UnknownOutcome(`schedule ${name} answered without an operation result`);
  const postBody = classifyHostedResponseWithBody(response, answer as unknown as Record<string, unknown>);
  if (postBody?.kind === 'auth_misconfigured') {
    reportHostedSessionForbidden(postBody);
    return { status: response.status, answer: { ok: false, operation: name, error: { code: 'auth_not_configured', message: postBody.message } } };
  }
  return { status: response.status, answer };
}

export function httpScheduleTransport(fetcher: typeof fetch = (...args) => fetch(...args)): ScheduleTransport {
  async function read(jobId: string): Promise<ServerSchedule | null> {
    const { answer } = await callOperation('schedule.read', { jobId }, fetcher);
    if (answer.ok) {
      const result = answer.result as { revision: number; schedule: ScheduleDocument; history: Array<{ requestId: string; revision: number }> };
      return { revision: result.revision, document: result.schedule, history: result.history.map((entry) => ({ requestId: entry.requestId, revision: entry.revision })) };
    }
    if (answer.error.code === 'unknown_schedule') return null;
    if (answer.error.code === 'forbidden' || answer.error.code === 'foreign_origin' || answer.error.code === 'auth_not_configured') {
      throw new HostedForbiddenError(answer.error.code, answer.error.message);
    }
    throw new UnknownOutcome(`${answer.error.code}: ${answer.error.message}`);
  }

  return {
    read,
    async save(request): Promise<ScheduleSaveAnswer> {
      const { status, answer } = await callOperation(
        'schedule.save',
        { jobId: request.jobId, baseRevision: request.baseRevision, requestId: request.requestId, schedule: request.schedule },
        fetcher,
      );
      if (answer.ok) {
        const result = answer.result as { requestId: string; revision: number; schedule: ScheduleDocument };
        return { kind: 'accepted', requestId: result.requestId, revision: result.revision, schedule: result.schedule };
      }
      if (answer.error.code === 'stale_base_revision') {
        // The conflict panel compares both copies, so it needs the saved one. A failed read leaves the outcome unknown.
        const saved = await read(request.jobId);
        if (!saved) throw new UnknownOutcome('schedule.save was stale but no saved schedule could be read');
        return { kind: 'conflict', serverRevision: saved.revision, serverDocument: saved.document };
      }
      // Explicit unhosted or auth-misconfigured refusals committed nothing and will not succeed on automatic retry.
      if ((status === 501 && answer.error.code === 'operation_not_hosted_yet')
        || (status === 503 && answer.error.code === 'auth_not_configured')) {
        return { kind: 'refused', code: answer.error.code, message: answer.error.message };
      }
      // A store or server failure says nothing about whether the save landed. A held schedule file (423
      // schedule_save_busy) is a retryable refusal that committed nothing; it takes the existing check-then-retry
      // reconciliation, so the same requestId and frozen body are sent again after the server has been read.
      if (status >= 500 || isScheduleSaveBusy(status, answer)) throw new UnknownOutcome(`${answer.error.code}: ${answer.error.message}`);
      return { kind: 'refused', code: answer.error.code, message: answer.error.message };
    },
  };
}
