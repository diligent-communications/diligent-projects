import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { synthesizeConverterPayload } from './contract-converter-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from './contract-paper-fixture.ts';
import { syntheticZeroAllowanceInputs } from './contract-template-fixture.ts';
import { hostedSourceFixture } from './hosted-approved-source-fixture.ts';
import type { AuthVerifyOptions } from '../cloudflare/auth.ts';
import { PAPER_FONT_ASSET_PREFIX } from '../cloudflare/paper-fonts.ts';
import type {
  AssetFetcher, HostedEnv, R2BucketLike, SqlCursorLike, SqlValue, TransactionalStorageLike,
} from '../cloudflare/types.ts';
import { handleHostedFetch, handleWorkspaceApiRequest } from '../cloudflare/workspace-handler.ts';
import { createHostedWorkspaceStore } from '../cloudflare/workspace-store.ts';
import { workspaceBusinessDate } from '../cloudflare/timezone.ts';
import { resolveContractPreviewFields } from '../server/contract-preview-core.ts';
import { originalTemplatePinDigest } from '../src/documents/original-contract-template.ts';
import type { ProposalPaperDocument } from '../src/documents/proposal-paper.ts';

/**
 * A disposable, in-process hosted workspace with invented data only. It runs the same Worker request
 * handler, owner check, operations and Contract verifier the deployed app uses, with an in-memory
 * SQLite database, an in-memory bucket and a converter binding that answers with invented evidence.
 * It reads no real documents or settings and reaches no network.
 */
export const syntheticJobId = 'SYN-INLINE-VIEWER';
const clock = '2027-03-15T19:00:00.000Z';
const timeZone = 'America/Los_Angeles';
const teamDomain = 'https://synthetic-inline-viewer.cloudflareaccess.com';
const audience = 'synthetic-inline-viewer-aud';
const ownerEmail = 'owner@synthetic.example';
const workspaceId = 'synthetic-preview';

const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

function createStorage(): TransactionalStorageLike {
  const db = new DatabaseSync(':memory:');
  return {
    sql: {
      exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: SqlValue[]): SqlCursorLike<T> {
        const rows = db.prepare(query).all(...(bindings as never[])) as T[];
        return {
          toArray: () => rows,
          one() {
            if (rows.length !== 1) throw new Error(`expected 1 row, got ${rows.length}`);
            return rows[0]!;
          },
        };
      },
    },
    transactionSync<T>(closure: () => T): T {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = closure();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function createBucket(): R2BucketLike {
  const objects = new Map<string, { bytes: Uint8Array; etag: string; contentType?: string; customMetadata?: Record<string, string> }>();
  let sequence = 0;
  const body = (key: string, entry: NonNullable<ReturnType<typeof objects.get>>) => ({
    key, size: entry.bytes.byteLength, etag: entry.etag,
    ...(entry.contentType ? { httpMetadata: { contentType: entry.contentType } } : {}),
    ...(entry.customMetadata ? { customMetadata: entry.customMetadata } : {}),
    async arrayBuffer() {
      return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength) as ArrayBuffer;
    },
  });
  return {
    async put(key, value, options) {
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value)
        : value instanceof ArrayBuffer ? new Uint8Array(value.slice(0))
          : new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      if (options?.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      sequence += 1;
      const entry = { bytes, etag: `"etag-${sequence}"`, contentType: options?.httpMetadata?.contentType, customMetadata: options?.customMetadata };
      objects.set(key, entry);
      return { key, size: bytes.byteLength, etag: entry.etag, httpMetadata: options?.httpMetadata, customMetadata: options?.customMetadata };
    },
    async get(key) {
      const entry = objects.get(key);
      return entry ? body(key, entry) : null;
    },
    async head(key) {
      const entry = objects.get(key);
      return entry ? { key, size: entry.bytes.byteLength, etag: entry.etag } : null;
    },
    async delete(key) { objects.delete(key); },
  };
}

const fontAssets: AssetFetcher = {
  async fetch(request) {
    const url = new URL(typeof request === 'string' ? request : request.url);
    if (url.pathname.startsWith(`${PAPER_FONT_ASSET_PREFIX}/`)) {
      const fileName = decodeURIComponent(url.pathname.slice(PAPER_FONT_ASSET_PREFIX.length + 1));
      return new Response(readFileSync(new URL(`../src/documents/fonts/${fileName}`, import.meta.url)), { headers: { 'content-type': 'font/ttf' } });
    }
    return new Response('<!doctype html><title>Synthetic</title>', { headers: { 'content-type': 'text/html' } });
  },
};

async function signOwner() {
  const key = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
  );
  const publicJwk = { ...(await crypto.subtle.exportKey('jwk', key.publicKey)), kid: 'inline-viewer-kid', alg: 'RS256', use: 'sig' };
  const nowMs = Date.UTC(2027, 2, 15, 19, 0, 0);
  const seconds = Math.floor(nowMs / 1000);
  const encode = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'inline-viewer-kid' })}.${encode({
    iss: teamDomain, aud: [audience], email: ownerEmail, sub: 'owner-1', iat: seconds - 60, exp: seconds + 3600,
  })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(unsigned));
  const authOptions: AuthVerifyOptions = {
    nowMs, jwksCache: new Map(),
    fetcher: (async (input) => {
      if (String(input) !== `${teamDomain}/cdn-cgi/access/certs`) throw new Error('Unexpected certificate request.');
      return Response.json({ keys: [publicJwk] });
    }) as typeof fetch,
  };
  return { ownerJwt: `${unsigned}.${base64Url(new Uint8Array(signature))}`, authOptions };
}

export type HostedContractBrowserFixture = Awaited<ReturnType<typeof createHostedContractBrowserFixture>>;

export async function createHostedContractBrowserFixture() {
  const { ownerJwt, authOptions } = await signOwner();
  const sources = hostedSourceFixture();
  const storage = createStorage();
  const store = createHostedWorkspaceStore(storage, workspaceId);
  const bucket = createBucket();
  // The converter binding answers each request with invented evidence for the inputs that request carries.
  let pendingInputs: Record<string, string> = {};
  let frozenProposal: ProposalPaperDocument | undefined;
  const contractConverter = {
    latest: new Map<string, symbol>(),
    binding: {
      async fetch(url: string | URL | Request, init?: RequestInit) {
        const docx = new Uint8Array(await new Request(url, init).arrayBuffer());
        const entry = store.draws.read(syntheticJobId)!.book.acceptedPackets!.at(-1)!;
        const snapshot = store.readRevision(syntheticJobId, entry.estimateRevision)!.snapshot;
        const report = resolveContractPreviewFields(
          { templateId: sources.replacement.templateId, title: sources.replacement.pin.title ?? sources.replacement.templateId,
            pin: sources.replacement.pin, pinDigest: originalTemplatePinDigest(sources.replacement.pin),
            docxBytes: Buffer.from(sources.replacement.docxBase64, 'base64') },
          entry, snapshot, frozenProposal!, syntheticContractBusiness,
          workspaceBusinessDate(entry.acceptedAt, timeZone), { templateInputs: pendingInputs, cancellationNoticeApplies: false },
          workspaceBusinessDate(clock, timeZone),
        );
        return Response.json(synthesizeConverterPayload(docx, sources.replacement.pin, report).envelope);
      },
    },
  };
  const handlerOptions = { now: () => clock, assets: fontAssets, timeZone, approvedSourcePolicy: sources.policy, contractConverter };
  const env: HostedEnv = {
    ASSETS: fontAssets,
    PROJECTS_WORKSPACE: {
      idFromName: (name) => name,
      get: () => ({ fetch: (request) => handleWorkspaceApiRequest(store, bucket, workspaceId, request instanceof Request ? request : new Request(request), handlerOptions) }),
      getByName: () => ({ fetch: (request) => handleWorkspaceApiRequest(store, bucket, workspaceId, request instanceof Request ? request : new Request(request), handlerOptions) }),
    },
    PROJECTS_FILES: bucket,
    WORKSPACE_ID: workspaceId,
    WORKSPACE_TIMEZONE: timeZone,
    OWNER_EMAILS: ownerEmail,
    CF_ACCESS_TEAM_DOMAIN: teamDomain,
    CF_ACCESS_AUD: audience,
  };

  /** Run an operation through the real request handler as the signed owner. */
  async function postOperation(operation: string, input: Record<string, unknown>) {
    const answer = await fetchApi(new Request(`https://synthetic.test/api/operations/${operation}`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://synthetic.test' },
      body: JSON.stringify({ input, actor: { kind: 'person' } }),
    }));
    if (answer.status !== 200) throw new Error(`${operation} failed: ${answer.status} ${await answer.clone().text()}`);
    return await answer.json() as { result: unknown };
  }

  /** Forward a browser request into the Worker as the signed owner. The browser holds no credential. */
  async function fetchApi(request: Request) {
    const url = new URL(request.url);
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();
    if (url.pathname === '/api/operations/paper.contract' && body) {
      const parsed = JSON.parse(Buffer.from(body).toString('utf8')) as { input?: { templateInputs?: Record<string, string> } };
      pendingInputs = parsed.input?.templateInputs ?? {};
    }
    const headers = new Headers(request.headers);
    headers.set('cf-access-jwt-assertion', ownerJwt);
    return await handleHostedFetch(new Request(request.url, { method: request.method, headers, body }), env, authOptions);
  }

  // Seed an invented accepted Estimate, approved sources, business settings and wording through the normal operations.
  await postOperation('documents.load_contract_template', { ...sources.template, requestId: 'inline-source-1', baseRevision: 0 });
  await postOperation('documents.load_contract_template', { ...sources.replacement, requestId: 'inline-source-2', baseRevision: 1 });
  await postOperation('documents.load_form', { ...sources.form, requestId: 'inline-form', baseRevision: 2 });
  const imported = await postOperation('estimate.import', {
    jobId: syntheticJobId, customerName: 'Synthetic Maple Family', siteLabel: '740 Synthetic Birch Ln',
    estimate: {
      defaultMarkupBps: 1800, taxRateBps: 875,
      categories: [{ categoryId: 'cat-main', code: '100', name: 'Site & Framing' }],
      items: [{ itemId: 'itm-main', categoryId: 'cat-main', code: '100.1', name: 'Main Carpentry' }],
      lines: [{ lineId: 'ln-main', itemId: 'itm-main', name: 'Framing package', unit: 'LS', quantityThousandths: 1000, unitCostCents: 180_000, markupBps: null, taxable: true }],
    },
  });
  await postOperation('billing.update_settings', { baseRevision: 1, requestId: 'inline-business', business: syntheticContractBusiness });
  const { sample, ...defect } = syntheticContractWording.defectNotice;
  await postOperation('documents.load_wording', {
    baseRevision: 1, requestId: 'inline-wording',
    pack: { schema: 'wording-pack/v1', source: 'Invented notice', sample, papers: { 'contract.defect_notice': defect } },
  });
  await postOperation('estimate.accept', {
    jobId: syntheticJobId, estimateRevision: (imported.result as { revision: number }).revision, requestId: 'inline-accept',
  });
  const entry = store.draws.read(syntheticJobId)!.book.acceptedPackets!.at(-1)!;
  const proposal = await postOperation('paper.estimate', {
    jobId: syntheticJobId, revision: entry.estimateRevision, packetDigest: entry.packet.digest, preview: true, readOnly: true,
  });
  frozenProposal = (proposal.result as { preview: ProposalPaperDocument }).preview;

  const explicitInputs = syntheticZeroAllowanceInputs();
  return {
    fetchApi,
    templateId: sources.replacement.templateId,
    /** Values the browser check types into the explicit fields of the approved template. */
    explicitInputs,
    jobId: syntheticJobId,
    /** The working preview request the Preview screen makes once those entries are in. */
    previewRequest: {
      jobId: syntheticJobId, revision: entry.estimateRevision, packetDigest: entry.packet.digest, preview: true,
      templateId: sources.replacement.templateId, templateVersion: 2, templateInputs: explicitInputs, cancellationNoticeApplies: false,
    },
  };
}
