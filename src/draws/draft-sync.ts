import { operationRequestFor, reloadRequestFor, resultFromOperationAnswer, stateFromReadAnswer, type CommandResult } from './client.ts';
import { callDrawsOperation } from './http-transport.ts';
import { messageForCode } from './model.ts';
import {
  adoptNewerServer, applyAccepted, applyRefused, applyStale, applyUnknown, canRunOnline, markSending, nextSend,
  recoverStaleSending, type DrawsBase, type DrawsSend, type LocalDraws,
} from './offline-draft.ts';
import { createSyncController, type SyncController, type SyncControllerOptions, type SyncStep } from '../offline/sync-controller.ts';
import { HostedAuthRequiredError, HostedForbiddenError, verifyHostedDraftWorkspace, type HostedWorkspaceIdentity } from '../ui/hosted-session.ts';

export type DrawsTransport = {
  send: (request: DrawsSend) => Promise<CommandResult>;
  /** A failed read rejects, leaving the last confirmed copy on the device. */
  read: (jobId: string) => Promise<DrawsBase>;
  /** The job's committed Draws writes as request ID and revision, from the saved history. A failed read rejects. */
  history: (jobId: string) => Promise<DrawsWrite[]>;
};

/** One committed Draws write from the saved history. */
export type DrawsWrite = { requestId: string; revision: number };

type Access = { get: () => LocalDraws; set: (record: LocalDraws) => void };

/**
 * Perform one write or finish reading a competing save. The driver persists `set` synchronously,
 * coordinates tabs and schedules retries. An unknown write is resolved by the server's idempotent
 * replay before anything else is sent, even if the server has moved on since that write.
 */
export async function syncDrawsOnce(
  access: Access,
  transport: DrawsTransport,
  options: { retryScheduled: boolean; now?: () => number; draftWorkspace?: () => HostedWorkspaceIdentity | null },
): Promise<SyncStep> {
  if (!verifyHostedDraftWorkspace(options.draftWorkspace?.())) return 'paused';
  const current = access.get();
  if (current.saveState === 'conflict' && !current.conflict) {
    return readCompetingSave(access, transport, current, options.retryScheduled);
  }
  const request = nextSend(current);
  if (!request) return 'idle';
  const sending = markSending(current, options.now?.());
  access.set(sending);

  let answer: CommandResult;
  try {
    answer = await transport.send(request);
  } catch (error) {
    answer = error instanceof HostedAuthRequiredError
      ? { ok: false, code: 'unauthorized', message: error.message }
      : { ok: false, code: 'server_unreachable' };
  }
  const latest = access.get();
  if (latest.jobId !== request.jobId || latest.saveState !== 'sending'
      || latest.queue[0]?.requestId !== request.requestId || latest.sendingAt !== sending.sendingAt) return 'idle';

  if (answer.ok && answer.requestId === request.requestId && answer.book.jobId === request.jobId
      && typeof answer.revision === 'number' && Number.isSafeInteger(answer.revision) && answer.revision > request.baseRevision) {
    const accepted = applyAccepted(latest, request.requestId, { book: answer.book, revision: answer.revision });
    if ((answer.latestRevision ?? answer.revision) > answer.revision) {
      const next: LocalDraws = canRunOnline(accepted) ? accepted : { ...accepted, saveState: 'conflict' };
      access.set(next);
      return readCompetingSave(access, transport, next, options.retryScheduled);
    }
    access.set(accepted);
    return 'sent';
  }
  // An expired hosted session pauses sync cleanly while preserving the queued edit and its exact requestId.
  if (!answer.ok && answer.code === 'unauthorized') {
    access.set(applyUnknown(latest, request.requestId, false));
    return 'paused';
  }
  // A held draws.json (423 draws_save_busy) committed nothing: it takes the same check-then-retry with this request ID.
  if (answer.ok || answer.code === 'server_unreachable' || answer.code === 'store_damaged' || answer.code === 'draws_save_busy') {
    access.set(applyUnknown(latest, request.requestId, options.retryScheduled));
    return 'unknown';
  }
  if (answer.code === 'stale_base_revision') {
    const waiting = applyStale(latest, request.requestId);
    access.set(waiting);
    return readCompetingSave(access, transport, waiting, options.retryScheduled);
  }
  access.set(applyRefused(latest, request.requestId, { code: answer.code, message: answer.message ?? messageForCode(answer.code) }));
  return 'sent';
}

async function readCompetingSave(access: Access, transport: DrawsTransport, expected: LocalDraws, retryScheduled: boolean): Promise<SyncStep> {
  let server: DrawsBase | null;
  let paused = false;
  try {
    server = await transport.read(expected.jobId);
  } catch (error) {
    server = null;
    if (error instanceof HostedAuthRequiredError || error instanceof HostedForbiddenError) paused = true;
  }
  const latest = access.get();
  if (latest.jobId !== expected.jobId || latest.base.revision !== expected.base.revision || latest.saveState !== expected.saveState
      || latest.queue[0]?.requestId !== expected.queue[0]?.requestId || latest.conflict !== null) return 'idle';
  if (paused) {
    if (latest.saveState === 'conflict' && latest.retryScheduled) access.set({ ...latest, retryScheduled: false });
    return 'paused';
  }
  if (!server || server.book.jobId !== latest.jobId || server.revision <= latest.base.revision) {
    if (latest.saveState === 'conflict' && latest.retryScheduled !== retryScheduled) access.set({ ...latest, retryScheduled });
    return 'unreachable';
  }
  access.set(adoptNewerServer(latest, server));
  return 'checked';
}

export function drawsDraftTransport(fetcher?: typeof fetch): DrawsTransport {
  return {
    async send(request) {
      const { name, input } = operationRequestFor(request.jobId, request);
      return resultFromOperationAnswer(await callDrawsOperation(name, input, fetcher));
    },
    async read(jobId) {
      const { name, input } = reloadRequestFor(jobId);
      const answer = await callDrawsOperation(name, input, fetcher);
      if (!answer.ok) {
        if (answer.error.code === 'unauthorized') throw new HostedAuthRequiredError(answer.error.message);
        if (answer.error.code === 'forbidden' || answer.error.code === 'foreign_origin' || answer.error.code === 'auth_not_configured') {
          throw new HostedForbiddenError(answer.error.code, answer.error.message);
        }
      }
      const state = stateFromReadAnswer(answer);
      if (!state || state.revision === null || !Number.isSafeInteger(state.revision)) throw new Error('The saved Draw book could not be read.');
      return { book: state.book, revision: state.revision, invoices: state.invoices ?? {}, ownerItemDays: state.ownerItemDays };
    },
    async history(jobId) {
      const answer = await callDrawsOperation('draws.history', { jobId }, fetcher);
      const data = answer.ok ? (answer.result as { data?: unknown } | null)?.data : undefined;
      if (!Array.isArray(data)) throw new Error('The saved Draws history could not be read.');
      return data.flatMap((entry: unknown) => {
        const { requestId, revision } = (entry ?? {}) as { requestId?: unknown; revision?: unknown };
        return typeof requestId === 'string' && typeof revision === 'number' && Number.isSafeInteger(revision) ? [{ requestId, revision }] : [];
      });
    },
  };
}

/**
 * The Draws sync controller for one job's device record: the open Draws screen and the shell's background owner drive
 * the same record with it. An unreadable API before any write leaves the edits Not sent. Once a write starts, only its
 * idempotent replay can settle an unknown answer. It probes once for each drain, before that drain's first write.
 */
export function createDrawsSyncController(
  jobId: string,
  access: { get: () => LocalDraws; set: (record: LocalDraws) => void },
  transport: DrawsTransport,
  options?: SyncControllerOptions & { draftWorkspace?: () => HostedWorkspaceIdentity | null },
): SyncController {
  let checkedRevision: number | null = null;
  let live = true;
  const sync = createSyncController(access, {
    needsWork: (current) => current.saveState === 'local' || current.saveState === 'uncertain'
      || (current.saveState === 'conflict' && !current.conflict),
    async step(steps, stepOptions) {
      if (!verifyHostedDraftWorkspace(options?.draftWorkspace?.())) return 'paused';
      const before = steps.get();
      if (before.saveState === 'local' && checkedRevision !== before.base.revision) {
        let saved;
        try {
          saved = await transport.read(jobId);
        } catch (error) {
          if (error instanceof HostedAuthRequiredError || error instanceof HostedForbiddenError) return 'paused';
          return 'unreachable';
        }
        const current = steps.get();
        if (!live || current.saveState !== 'local' || current.base.revision !== before.base.revision) return 'idle';
        const next = adoptNewerServer(current, saved);
        if (next !== current) {
          steps.set(next);
          if (next.saveState !== 'local') return 'checked';
        }
      }
      const outcome = await syncDrawsOnce(steps, transport, { ...stepOptions, draftWorkspace: options?.draftWorkspace });
      const latest = steps.get();
      checkedRevision = outcome === 'sent' && latest.saveState === 'local' ? latest.base.revision : null;
      return outcome;
    },
    isSending: (current) => current.saveState === 'sending',
    sendingAt: (current) => current.sendingAt,
    recoverStaleSending,
    refresh: (steps, current) => current.saveState === 'synced' && transport.read(jobId).then(
      (saved) => steps.set(adoptNewerServer(steps.get(), saved)),
      () => {},
    ),
  }, options);
  return {
    ...sync,
    dispose() {
      live = false;
      sync.dispose();
    },
  };
}
