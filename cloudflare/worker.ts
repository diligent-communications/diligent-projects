/**
 * Cloudflare Worker entrypoint + SQLite-backed ProjectsWorkspaceDO Durable Object.
 *
 * Serves the built Diligent Projects SPA from Workers Static Assets (`ASSETS`), enforces real
 * Cloudflare Access / Owner Session authentication on `/api/*`, and persists all jobs, revisions,
 * idempotent operation journals, and document custody metadata in one SQLite Durable Object per
 * workspace alongside private original-file bytes in R2 (`PROJECTS_FILES`).
 */
import { DurableObject } from 'cloudflare:workers';
import type { HostedEnv, TransactionalStorageLike } from './types.ts';
import { handleHostedFetch, handleWorkspaceApiRequest } from './workspace-handler.ts';
import { createHostedWorkspaceStore, type HostedWorkspaceStore } from './workspace-store.ts';
import type { CustodyPolicy } from './approved-source-custody.ts';
import { resolvePrivateSourceApproval } from './private-source-approval.ts';

type DurableObjectStateLike = {
  storage: TransactionalStorageLike;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
};

export class ProjectsWorkspaceDO extends DurableObject<HostedEnv> {
  /** Only a separate synthetic test entrypoint supplies a fixture registry. */
  protected approvedSourcePolicy?: CustodyPolicy;
  protected contractConverterTimeoutMs?: number;
  private readonly latestContractRequests = new Map<string, symbol>();
  private readonly store: HostedWorkspaceStore;
  private readonly workspaceId: string;

  constructor(ctx: DurableObjectStateLike, env: HostedEnv) {
    super(ctx as never, env);
    this.workspaceId = (env.WORKSPACE_ID ?? 'default').trim() || 'default';
    this.store = createHostedWorkspaceStore(ctx.storage, this.workspaceId);
  }

  async fetch(request: Request): Promise<Response> {
    return handleWorkspaceApiRequest(this.store, this.env.PROJECTS_FILES, this.workspaceId, request, {
      assets: this.env.ASSETS,
      timeZone: this.env.WORKSPACE_TIMEZONE,
      approvedSourcePolicy: this.approvedSourcePolicy,
      // Read from this isolate's protected configuration only. A new value takes effect with a new deployment.
      privateApproval: () => resolvePrivateSourceApproval(this.env.PRIVATE_SOURCE_APPROVAL, this.workspaceId),
      contractConverter: typeof this.env.CONTRACT_CONVERTER?.fetch === 'function' ? {
        binding: this.env.CONTRACT_CONVERTER, latest: this.latestContractRequests, timeoutMs: this.contractConverterTimeoutMs,
      } : undefined,
    });
  }
}

export default {
  async fetch(request: Request, env: HostedEnv): Promise<Response> {
    return handleHostedFetch(request, env);
  },
};
