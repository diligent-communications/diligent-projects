/**
 * Narrow runtime types for the Cloudflare Workers + SQLite Durable Object + R2 + Static Assets slice.
 * Kept portable so tests run natively on Node 24 (`node:sqlite`) as well as on Cloudflare `workerd`.
 */

export type SqlValue = string | number | ArrayBuffer | null;

export interface SqlCursorLike<T extends Record<string, unknown> = Record<string, unknown>> {
  toArray(): T[];
  one(): T;
}

export interface SqlStorageLike {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: SqlValue[]): SqlCursorLike<T>;
}

export interface TransactionalStorageLike {
  sql: SqlStorageLike;
  transactionSync<T>(closure: () => T): T;
}

export interface R2ObjectLike {
  key: string;
  size: number;
  etag: string;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2PutOptionsLike {
  onlyIf?: { etagDoesNotMatch?: string; etagMatches?: string };
  httpMetadata?: { contentType?: string; contentDisposition?: string };
  customMetadata?: Record<string, string>;
  sha256?: string;
}

export interface R2BucketLike {
  put(key: string, value: ArrayBuffer | ArrayBufferView | string, options?: R2PutOptionsLike): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  delete(key: string): Promise<void>;
}

export interface AssetFetcher {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface WorkspaceStubLike {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): WorkspaceStubLike;
  getByName?(name: string): WorkspaceStubLike;
}

export interface HostedEnv {
  ASSETS: AssetFetcher;
  PROJECTS_WORKSPACE: DurableObjectNamespaceLike;
  PROJECTS_FILES: R2BucketLike;
  /** Explicit private Worker service binding. Omitted from deployed configuration. */
  CONTRACT_CONVERTER?: AssetFetcher;
  /**
   * Protected (secret) value holding one exact private Contract source approval for this workspace.
   * Omitted by default. See `cloudflare/private-source-approval.ts` and docs/CLOUDFLARE_HOSTING.md.
   */
  PRIVATE_SOURCE_APPROVAL?: string;
  WORKSPACE_ID?: string;
  /** IANA business timezone for workspace calendar dates (default: America/Los_Angeles). */
  WORKSPACE_TIMEZONE?: string;
  /** Comma-separated allowlisted owner email addresses (case-insensitive). */
  OWNER_EMAILS?: string;
  /** Cloudflare Access team domain, e.g. https://<team>.cloudflareaccess.com */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** Cloudflare Access Application Audience (AUD) tag. */
  CF_ACCESS_AUD?: string;
}
