/**
 * The app's Draws transport: every Draws read and write goes through the shared operation catalog
 * (`POST /api/operations/<name>`), recorded as a person, so the screen hits the same rules, revision checks and
 * idempotent retries as an agent's `projects draws.<command>` or MCP `draws_<command>`.
 *
 * A lost or unreadable answer is `server_unreachable`: the screen keeps the change unconfirmed and offers a reload.
 */
import { billDocumentFromReadAnswer, operationRequestFor, readBillDocumentRequestFor, reloadRequestFor, resultFromOperationAnswer, stateFromReadAnswer, type BillDocumentBytes, type CommandHandler, type ScreenState } from './client.ts';
import type { DrawBook } from './model.ts';
import { sha256HexBytes } from './packet.ts';

const requestTimeoutMs = 60_000;

export type DrawsAnswer =
  | { ok: true; operation: string; result: unknown }
  | { ok: false; operation: string; error: { code: string; message: string; details?: Record<string, unknown> } };

export async function callDrawsOperation(name: string, input: Record<string, unknown>, fetcher: typeof fetch = (...args) => fetch(...args)): Promise<DrawsAnswer> {
  try {
    const response = await fetcher(`/api/operations/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input, actor: { kind: 'person' } }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const answer = (await response.json()) as DrawsAnswer;
    if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') throw new Error('no operation answer');
    return answer;
  } catch {
    return { ok: false, operation: name, error: { code: 'server_unreachable', message: 'The local API did not answer. Nothing was confirmed as saved.' } };
  }
}

/** Where the job stands for Draws: accepted (with its book), still a Prospect, or not known because the API did not answer. */
export type DrawsStanding = { kind: 'accepted'; state: ScreenState } | { kind: 'prospect' } | { kind: 'unknown'; message: string };

export async function readDrawsStanding(jobId: string, fetcher?: typeof fetch): Promise<DrawsStanding> {
  const request = reloadRequestFor(jobId);
  const answer = await callDrawsOperation(request.name, request.input, fetcher);
  if (answer.ok) {
    const state = stateFromReadAnswer(answer);
    return state ? { kind: 'accepted', state } : { kind: 'unknown', message: 'The Draw book could not be read.' };
  }
  // The job exists but its estimate is not accepted, or the API has never seen the job: either way there are no Draws.
  if (answer.error.code === 'estimate_not_accepted' || answer.error.code === 'unknown_job') return { kind: 'prospect' };
  return { kind: 'unknown', message: answer.error.message };
}

/** Accept the estimate on the server copy of the job and open its Draw book. */
export async function acceptEstimate(jobId: string, requestId: string, contingencyCents: number | null, fetcher?: typeof fetch): Promise<{ ok: true; book: DrawBook; revision: number } | { ok: false; code: string; message: string }> {
  const answer = await callDrawsOperation('estimate.accept', { jobId, requestId, contingencyCents }, fetcher);
  if (!answer.ok) return { ok: false, code: answer.error.code, message: answer.error.message };
  const result = answer.result as { book: DrawBook; revision: number };
  return { ok: true, book: result.book, revision: result.revision };
}

/** The Draws screen's server hooks: commands, reload and bill files, all through the catalog. */
export function drawsScreenHooks(jobId: string, fetcher?: typeof fetch) {
  const onCommand: CommandHandler = async (request) => {
    const { name, input } = operationRequestFor(jobId, request);
    return resultFromOperationAnswer(await callDrawsOperation(name, input, fetcher));
  };
  const onReload = async (): Promise<ScreenState | null> => {
    const request = reloadRequestFor(jobId);
    return stateFromReadAnswer(await callDrawsOperation(request.name, request.input, fetcher));
  };
  const onReadBillDocument = async (billId: string, expectedSha256: string | null): Promise<BillDocumentBytes | null> => {
    const request = readBillDocumentRequestFor(jobId, billId);
    return billDocumentFromReadAnswer(await callDrawsOperation(request.name, request.input, fetcher), sha256HexBytes, expectedSha256);
  };
  return { onCommand, onReload, onReadBillDocument };
}
