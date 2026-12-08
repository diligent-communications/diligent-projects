/**
 * Hosted Business Settings, private R2 logo custody, versioned Document Wording,
 * real-class acceptance setup gating vs explicit `synthetic-preview` testing exception,
 * v1/v2 accepted Proposal preservation, transient failure resilience, and Draw/Proposal
 * read consistency across SQLite DO + R2 cold restarts.
 *
 * Synthetic data only.
 */
import assert from 'node:assert/strict';
import type { HostedContractConverter } from './hosted-contract-preview.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { synthesizeConverterPayload } from '../checks/contract-converter-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { syntheticZeroAllowanceInputs } from '../checks/contract-template-fixture.ts';
import { resolveContractPreviewFields } from '../server/contract-preview-core.ts';
import type { ProposalPaperDocument } from '../src/documents/proposal-paper.ts';
import { createJobStore } from '../server/job-store.ts';
import { hashBytes } from '../server/job-store-types.ts';
import { httpStatus, runOperation } from '../server/operations.ts';
import type { AuthVerifyOptions } from './auth.ts';
import { isSyntheticPreviewWorkspace } from './hosted-operations.ts';
import { PAPER_FONT_ASSET_PREFIX } from './paper-fonts.ts';
import { workspaceBusinessDate } from './timezone.ts';
import type {
  AssetFetcher,
  HostedEnv,
  R2BucketLike,
  R2ObjectBodyLike,
  R2ObjectLike,
  R2PutOptionsLike,
  SqlCursorLike,
  SqlValue,
  TransactionalStorageLike,
} from './types.ts';
import { handleHostedFetch, handleWorkspaceApiRequest } from './workspace-handler.ts';
import { createHostedWorkspaceStore } from './workspace-store.ts';
import { hostedSourceFixture } from '../checks/hosted-approved-source-fixture.ts';
import { originalTemplatePinDigest } from '../src/documents/original-contract-template.ts';
import type { CustodyPolicy } from './approved-source-custody.ts';

import { encode as encodePng } from 'fast-png';

const syntheticPng = Buffer.from(
  encodePng({ width: 2, height: 1, channels: 4, data: Uint8Array.of(32, 96, 148, 255, 240, 244, 248, 255) }),
);
const syntheticJpeg = readFileSync(new URL('../checks/pdf-proof/logo.jpg', import.meta.url));

const syntheticBusinessA = {
  name: 'Cedarbrook Timberworks LLC',
  address: '842 Synthetic Fir Ave, Bellingham, WA 98225',
  phone: '360-555-0192',
  email: 'estimating@cedarbrook.synthetic.example',
  website: 'https://cedarbrook.synthetic.example',
  signerName: 'Avery Lindholm',
  signerTitle: 'Principal',
  contractorRegistrationNumber: 'SYN-CEDAR-90412',
  contractorRegistrationExpirationDate: '2028-06-30',
  contractorBondOrDepositCents: 3_000_000,
};

function createNodeSqliteStorage(dbPath: string): { storage: TransactionalStorageLike; db: DatabaseSync; close: () => void } {
  const db = new DatabaseSync(dbPath);
  const storage: TransactionalStorageLike = {
    sql: {
      exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: SqlValue[]): SqlCursorLike<T> {
        const stmt = db.prepare(query);
        const rows = stmt.all(...(bindings as never[])) as T[];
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
  return { storage, db, close: () => db.close() };
}

type StoredR2Entry = { bytes: Uint8Array; etag: string; contentType?: string; customMetadata?: Record<string, string> };

function createMemoryR2(hooks?: {
  onPut?: (key: string, bytes: Uint8Array, options?: R2PutOptionsLike) => Promise<R2ObjectLike | null | 'passthrough'>;
  onGet?: (key: string) => Promise<R2ObjectBodyLike | null | 'passthrough'>;
}) {
  const objects = new Map<string, StoredR2Entry>();
  let putCount = 0;
  let getCount = 0;
  let deleteCount = 0;
  let seq = 0;

  const toBody = (key: string, entry: StoredR2Entry): R2ObjectBodyLike => ({
    key,
    size: entry.bytes.byteLength,
    etag: entry.etag,
    ...(entry.contentType ? { httpMetadata: { contentType: entry.contentType } } : {}),
    ...(entry.customMetadata ? { customMetadata: entry.customMetadata } : {}),
    async arrayBuffer() {
      return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength) as ArrayBuffer;
    },
  });

  const bucket: R2BucketLike = {
    async put(key, value, options) {
      putCount += 1;
      const bytes = typeof value === 'string'
        ? new TextEncoder().encode(value)
        : value instanceof ArrayBuffer
          ? new Uint8Array(value.slice(0))
          : new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      if (hooks?.onPut) {
        const intercepted = await hooks.onPut(key, bytes, options);
        if (intercepted !== 'passthrough') return intercepted;
      }
      if (options?.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      seq += 1;
      const entry: StoredR2Entry = {
        bytes,
        etag: `"etag-${seq}"`,
        contentType: options?.httpMetadata?.contentType,
        customMetadata: options?.customMetadata,
      };
      objects.set(key, entry);
      return { key, size: bytes.byteLength, etag: entry.etag, httpMetadata: options?.httpMetadata, customMetadata: options?.customMetadata };
    },
    async get(key) {
      getCount += 1;
      if (hooks?.onGet) {
        const intercepted = await hooks.onGet(key);
        if (intercepted !== 'passthrough') return intercepted;
      }
      const entry = objects.get(key);
      return entry ? toBody(key, entry) : null;
    },
    async head(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return { key, size: entry.bytes.byteLength, etag: entry.etag };
    },
    async delete(key) {
      deleteCount += 1;
      objects.delete(key);
    },
  };

  return {
    bucket,
    objects,
    counts: () => ({ puts: putCount, gets: getCount, deletes: deleteCount }),
    resetCounts: () => { putCount = 0; getCount = 0; deleteCount = 0; },
    seed(key: string, bytes: Uint8Array, contentType = 'application/octet-stream') {
      seq += 1;
      objects.set(key, { bytes: new Uint8Array(bytes), etag: `"seed-${seq}"`, contentType });
    },
  };
}

function createFontAssets(): AssetFetcher {
  return {
    async fetch(request) {
      const url = new URL(typeof request === 'string' ? request : request.url);
      if (url.pathname.startsWith(`${PAPER_FONT_ASSET_PREFIX}/`)) {
        const fileName = decodeURIComponent(url.pathname.slice(PAPER_FONT_ASSET_PREFIX.length + 1));
        const bytes = readFileSync(new URL(`../src/documents/fonts/${fileName}`, import.meta.url));
        return new Response(bytes, { status: 200, headers: { 'content-type': 'font/ttf' } });
      }
      return new Response('<!doctype html><title>Diligent Projects</title>', { status: 200, headers: { 'content-type': 'text/html' } });
    },
  };
}

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function signRs256Jwt(privateKey: CryptoKey, kid: string, payload: Record<string, unknown>): Promise<string> {
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })));
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${header}.${body}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(signingInput));
  return `${signingInput}.${b64url(new Uint8Array(sig))}`;
}

async function createAccessFixture() {
  const teamDomain = 'https://synthetic-settings.cloudflareaccess.com';
  const aud = 'synthetic-settings-aud';
  const key = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pub = { ...(await crypto.subtle.exportKey('jwk', key.publicKey)), kid: 'settings-kid-1', alg: 'RS256', use: 'sig' };
  const fetcher: typeof fetch = async (input) => {
    assert.equal(String(input), `${teamDomain}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [pub] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const nowMs = Date.UTC(2027, 2, 15, 19, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const ownerJwt = await signRs256Jwt(key.privateKey, 'settings-kid-1', {
    iss: teamDomain,
    aud: [aud],
    email: 'owner@synthetic.example',
    sub: 'owner-1',
    iat: nowSec - 60,
    exp: nowSec + 600,
  });
  const nonOwnerJwt = await signRs256Jwt(key.privateKey, 'settings-kid-1', {
    iss: teamDomain,
    aud: [aud],
    email: 'other@synthetic.example',
    sub: 'other-1',
    iat: nowSec - 60,
    exp: nowSec + 600,
  });
  return {
    ownerJwt,
    nonOwnerJwt,
    authOptions: { nowMs, fetcher, jwksCache: new Map() } satisfies AuthVerifyOptions,
    env: {
      OWNER_EMAILS: 'owner@synthetic.example',
      CF_ACCESS_TEAM_DOMAIN: teamDomain,
      CF_ACCESS_AUD: aud,
    } satisfies Partial<HostedEnv>,
  };
}

function createHarness(
  dbPath: string,
  authOverrides: Partial<HostedEnv>,
  options: {
    workspaceId?: string;
    r2?: ReturnType<typeof createMemoryR2>;
    now?: () => string;
    timeZone?: string;
    approvedSourcePolicy?: CustodyPolicy;
    contractConverter?: HostedContractConverter;
  } = {},
) {
  const workspaceId = (options.workspaceId ?? 'default').trim() || 'default';
  const sqlite = createNodeSqliteStorage(dbPath);
  const store = createHostedWorkspaceStore(sqlite.storage, workspaceId);
  const r2 = options.r2 ?? createMemoryR2();
  const assets = createFontAssets();
  const getNow = options.now ?? (() => '2027-03-15T19:00:00.000Z');
  const timeZone = options.timeZone ?? 'America/Los_Angeles';

  const env: HostedEnv = {
    ASSETS: assets,
    PROJECTS_WORKSPACE: {
      idFromName: (name) => name,
      get: () => ({
        fetch: (request) =>
          handleWorkspaceApiRequest(store, r2.bucket, workspaceId, request instanceof Request ? request : new Request(request), {
            now: getNow,
            assets,
            timeZone,
            approvedSourcePolicy: options.approvedSourcePolicy,
            contractConverter: options.contractConverter,
          }),
      }),
      getByName: () => ({
        fetch: (request) =>
          handleWorkspaceApiRequest(store, r2.bucket, workspaceId, request instanceof Request ? request : new Request(request), {
            now: getNow,
            assets,
            timeZone,
            approvedSourcePolicy: options.approvedSourcePolicy,
            contractConverter: options.contractConverter,
          }),
      }),
    },
    PROJECTS_FILES: r2.bucket,
    WORKSPACE_ID: options.workspaceId,
    WORKSPACE_TIMEZONE: timeZone,
    ...authOverrides,
  };

  return { env, store, db: sqlite.db, r2, close: sqlite.close };
}

async function postOp(
  env: HostedEnv,
  authOptions: AuthVerifyOptions,
  operation: string,
  input: Record<string, unknown>,
  options: {
    jwt?: string;
    origin?: string;
    extraHeaders?: Record<string, string>;
    actor?: { kind: 'person' | 'agent'; label?: string };
  } = {},
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    origin: options.origin ?? 'https://projects.synthetic.test',
    ...options.extraHeaders,
  };
  if (options.jwt) headers['cf-access-jwt-assertion'] = options.jwt;
  const response = await handleHostedFetch(
    new Request(`https://projects.synthetic.test/api/operations/${operation}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input, actor: options.actor ?? { kind: 'person' } }),
    }),
    env,
    authOptions,
  );
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function importJob(
  call: (op: string, input: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>,
  jobId: string,
  options: { withAllowance?: boolean } = {},
) {
  const withAllowance = options.withAllowance ?? false;
  const res = await call('estimate.import', {
    jobId,
    customerName: 'Synthetic Maple Family',
    siteLabel: '740 Synthetic Birch Ln',
    estimate: {
      defaultMarkupBps: 1800,
      taxRateBps: 875,
      categories: [{ categoryId: 'cat-main', code: '100', name: 'Site & Framing' }],
      items: [
        { itemId: 'itm-main', categoryId: 'cat-main', code: '100.1', name: 'Main Carpentry' },
        ...(withAllowance ? [{ itemId: 'itm-alw', categoryId: 'cat-main', code: '100.2', name: 'Cabinets & Hardware', allowance: true }] : []),
      ],
      lines: [
        { lineId: 'ln-main', itemId: 'itm-main', name: 'Framing package', unit: 'LS', quantityThousandths: 1000, unitCostCents: 180_000, markupBps: null, taxable: true },
        ...(withAllowance ? [{ lineId: 'ln-alw', itemId: 'itm-alw', name: 'Cabinetry allowance', unit: 'LS', quantityThousandths: 1000, unitCostCents: 120_000, markupBps: 1500, taxable: true, allowance: true }] : []),
      ],
    },
  });
  assert.equal(res.status, 200, `estimate.import failed: ${JSON.stringify(res)}`);
  return (res.body.result as { revision: number }).revision;
}

test('hosted vs local parity: Business Settings, Logo lifecycle, Document Wording, history, replay, wrong revision, and Draw/Proposal read consistency', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-settings-parity-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const localDir = join(dir, 'local');
  const access = await createAccessFixture();
  const clock = '2027-03-15T19:00:00.000Z';
  const now = () => clock;
  const today = () => workspaceBusinessDate(clock, 'America/Los_Angeles');
  const actor = { kind: 'person' as const };
  const localStore = createJobStore(localDir);
  let harness = createHarness(dbPath, access.env, { workspaceId: 'default', now });

  const stripTransientStage = (answer: Record<string, unknown>) => {
    const clone = structuredClone(answer);
    const result = clone.result as { book?: { acceptedPackets?: Array<{ proposalPaperStaged?: true }> } } | undefined;
    if (result?.book?.acceptedPackets) {
      for (const entry of result.book.acceptedPackets) delete entry.proposalPaperStaged;
    }
    return clone;
  };

  const callBoth = async (op: string, input: Record<string, unknown>) => {
    const hosted = await postOp(harness.env, access.authOptions, op, input, { jwt: access.ownerJwt, actor });
    const localAnswer = runOperation(localStore, op, input, actor, now, today, true);
    assert.equal(hosted.status, httpStatus(localAnswer), `${op} status mismatch: hosted=${JSON.stringify(hosted.body)} local=${JSON.stringify(localAnswer)}`);
    const rawExpected = op === 'estimate.accept' ? stripTransientStage(localAnswer as Record<string, unknown>) : localAnswer;
    const expected = JSON.parse(JSON.stringify(rawExpected)) as Record<string, unknown>;
    assert.deepEqual(hosted.body, expected, `${op} payload mismatch`);
    return hosted;
  };

  try {
    // 1. Fresh defaults + unset logo refusal match local identically.
    await callBoth('billing.get_settings', {});
    const noLogo = await callBoth('billing.read_logo', {});
    assert.equal(noLogo.status, 404);
    assert.equal((noLogo.body.error as { code: string }).code, 'logo_not_set');
    await callBoth('documents.wording_status', {});
    const unloadedWording = await callBoth('documents.read_wording', { paper: 'contract.terms' });
    assert.equal(unloadedWording.status, 404);
    assert.equal((unloadedWording.body.error as { code: string }).code, 'wording_not_loaded');

    // 2. Business Settings updates, validation refusals, stale revision, replay, and request_id_reused match local.
    const signerMatchesBusiness = await callBoth('billing.update_settings', {
      baseRevision: 1,
      requestId: 'bad-signer',
      business: { name: 'Cedarbrook LLC', signerName: 'cedarbrook llc' },
    });
    assert.equal(signerMatchesBusiness.status, 422);
    assert.equal((signerMatchesBusiness.body.error as { code: string }).code, 'signer_must_be_person');

    const badPrefix = await callBoth('billing.update_settings', { baseRevision: 1, requestId: 'bad-prefix', prefix: 'INV_' });
    assert.equal(badPrefix.status, 422);
    assert.equal((badPrefix.body.error as { code: string }).code, 'prefix_invalid');

    const movedWording = await callBoth('billing.update_settings', { baseRevision: 1, requestId: 'moved-w', contract: { text: 'Nope' } });
    assert.equal(movedWording.status, 422);
    assert.equal((movedWording.body.error as { code: string }).code, 'wording_moved');

    const movedSigner = await callBoth('billing.update_settings', { baseRevision: 1, requestId: 'moved-s', waivers: { signerName: 'Nope' } });
    assert.equal(movedSigner.status, 422);
    assert.equal((movedSigner.body.error as { code: string }).code, 'signer_moved');

    const missingBase = await callBoth('billing.update_settings', { requestId: 'no-base', business: { name: 'X' } });
    assert.equal(missingBase.status, 428);

    const savedBiz = await callBoth('billing.update_settings', {
      baseRevision: 1,
      requestId: 'save-biz-1',
      prefix: 'CB-',
      nextNumber: 120,
      business: syntheticBusinessA,
    });
    assert.equal(savedBiz.status, 200);
    assert.equal((savedBiz.body.result as { revision: number }).revision, 2);

    // Exact replay + reused requestId + stale revision + lower nextNumber refusal.
    const replayBiz = await callBoth('billing.update_settings', {
      baseRevision: 1,
      requestId: 'save-biz-1',
      prefix: 'CB-',
      nextNumber: 120,
      business: syntheticBusinessA,
    });
    assert.equal((replayBiz.body.result as { replayed: boolean }).replayed, true);
    assert.equal((await callBoth('billing.update_settings', { baseRevision: 1, requestId: 'save-biz-1', prefix: 'OTHER-' })).status, 409);
    assert.equal((await callBoth('billing.update_settings', { baseRevision: 1, requestId: 'stale-biz', prefix: 'OTHER-' })).status, 409);
    assert.equal((await callBoth('billing.update_settings', { baseRevision: 2, requestId: 'low-num', nextNumber: 119 })).status, 422);

    // Clear optional WA notice field with null.
    const clearedNotice = await callBoth('billing.update_settings', {
      baseRevision: 2,
      requestId: 'clear-bond',
      business: { contractorBondOrDepositCents: null },
    });
    assert.equal(clearedNotice.status, 200);
    assert.equal((clearedNotice.body.result as { revision: number }).revision, 3);

    // 3. Logo lifecycle: invalid -> PNG upload -> read -> JPEG replace -> remove (earlier blobs retained in R2).
    const badLogo = await callBoth('billing.set_logo', {
      baseRevision: 3,
      requestId: 'bad-logo',
      document: { fileName: 'wrong.png', mediaType: 'image/png' },
      documentBase64: syntheticJpeg.toString('base64'),
    });
    assert.equal(badLogo.status, 422);
    assert.equal((badLogo.body.error as { code: string }).code, 'logo_invalid');
    assert.equal(harness.r2.counts().puts, 0, 'invalid logo must not write to R2');

    const staleLogo = await callBoth('billing.set_logo', {
      baseRevision: 2,
      requestId: 'stale-logo',
      document: { fileName: 'brand.png', mediaType: 'image/png' },
      documentBase64: syntheticPng.toString('base64'),
    });
    assert.equal(staleLogo.status, 409);
    assert.equal(harness.r2.counts().puts, 0, 'stale logo revision must not write to R2');

    const setPng = await callBoth('billing.set_logo', {
      baseRevision: 3,
      requestId: 'logo-png-1',
      document: { fileName: 'cedarbrook.png', mediaType: 'image/png' },
      documentBase64: syntheticPng.toString('base64'),
    });
    assert.equal(setPng.status, 200);
    assert.equal((setPng.body.result as { revision: number }).revision, 4);
    const pngSha = hashBytes(syntheticPng);
    assert.ok(harness.r2.objects.has(`default/billing-logos/${pngSha}`));
    await callBoth('billing.read_logo', {});

    // Replay of set_logo triggers ZERO R2 puts.
    harness.r2.resetCounts();
    const replayPng = await callBoth('billing.set_logo', {
      baseRevision: 3,
      requestId: 'logo-png-1',
      document: { fileName: 'cedarbrook.png', mediaType: 'image/png' },
      documentBase64: syntheticPng.toString('base64'),
    });
    assert.equal((replayPng.body.result as { replayed: boolean }).replayed, true);
    assert.equal(harness.r2.counts().puts, 0);

    // Replace PNG with JPEG; both blobs remain in private R2 and billing_logos.
    const setJpeg = await callBoth('billing.set_logo', {
      baseRevision: 4,
      requestId: 'logo-jpg-1',
      document: { fileName: 'cedarbrook.jpg', mediaType: 'image/jpeg' },
      documentBase64: syntheticJpeg.toString('base64'),
    });
    assert.equal(setJpeg.status, 200);
    const jpegSha = hashBytes(syntheticJpeg);
    assert.ok(harness.r2.objects.has(`default/billing-logos/${pngSha}`), 'earlier PNG blob retained');
    assert.ok(harness.r2.objects.has(`default/billing-logos/${jpegSha}`), 'replacement JPEG blob stored');
    assert.equal(harness.r2.counts().deletes, 0);
    await callBoth('billing.read_logo', {});

    // 4. Document wording lifecycle: load papers + exclusions, auto-enable waivers, update switch, edit, remove, history.
    const badWordingField = await callBoth('documents.load_wording', {
      baseRevision: 1,
      requestId: 'bad-w-field',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic Invalid Pack',
        papers: { 'contract.terms': { body: 'Unknown {notARealField} token.' } },
      },
    });
    assert.equal(badWordingField.status, 422);
    assert.equal((badWordingField.body.error as { code: string }).code, 'contract_text_invalid');

    const loadPack1 = await callBoth('documents.load_wording', {
      baseRevision: 1,
      requestId: 'wording-load-1',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic Legal Pack Rev 1',
        sample: false,
        papers: {
          'contract.terms': { body: 'Synthetic approved terms for {business} and {customer} at {jobSite} ({acceptedDate}, {contingency}).' },
          'proposal.allowance_disclosure': { body: 'Synthetic approved allowance disclosure v1: selections reconciled at cost plus agreed markup and tax.' },
          'draw.authorization': { body: 'Synthetic draw authorization: owner certifies progress billed.' },
          'change_order.authorization': { body: 'Synthetic change order authorization: owner approves scope adjustment.' },
          'waiver.conditional_progress': { title: 'Conditional Progress Waiver', body: 'Upon receipt of {amount} for {jobSite}.' },
        },
        lists: { 'proposal.exclusions': ['Landscaping', 'Hazardous material abatement'] },
      },
    });
    assert.equal(loadPack1.status, 200);
    assert.equal((loadPack1.body.result as { revision: number; data: { waiverEnabled: boolean } }).revision, 2);
    assert.equal((loadPack1.body.result as { data: { waiverEnabled: boolean } }).data.waiverEnabled, true);

    // Replay + stale revision + request_id_reused on wording writes.
    const replayWording = await callBoth('documents.load_wording', {
      baseRevision: 1,
      requestId: 'wording-load-1',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic Legal Pack Rev 1',
        sample: false,
        papers: {
          'contract.terms': { body: 'Synthetic approved terms for {business} and {customer} at {jobSite} ({acceptedDate}, {contingency}).' },
          'proposal.allowance_disclosure': { body: 'Synthetic approved allowance disclosure v1: selections reconciled at cost plus agreed markup and tax.' },
          'draw.authorization': { body: 'Synthetic draw authorization: owner certifies progress billed.' },
          'change_order.authorization': { body: 'Synthetic change order authorization: owner approves scope adjustment.' },
          'waiver.conditional_progress': { title: 'Conditional Progress Waiver', body: 'Upon receipt of {amount} for {jobSite}.' },
        },
        lists: { 'proposal.exclusions': ['Landscaping', 'Hazardous material abatement'] },
      },
    });
    assert.equal((replayWording.body.result as { replayed: boolean }).replayed, true);
    assert.equal((await callBoth('documents.update_settings', { baseRevision: 1, requestId: 'stale-w', waiverOnEveryDraw: false })).status, 409);
    assert.equal((await callBoth('documents.update_settings', { baseRevision: 2, requestId: 'wording-load-1', waiverOnEveryDraw: false })).status, 409);

    const toggleOff = await callBoth('documents.update_settings', {
      baseRevision: 2,
      requestId: 'waiver-off',
      waiverOnEveryDraw: false,
    });
    assert.equal(toggleOff.status, 200);
    assert.equal((toggleOff.body.result as { revision: number }).revision, 3);

    // billing.get_settings reflects live wording & signer identically on hosted and local.
    await callBoth('billing.get_settings', {});
    await callBoth('documents.wording_status', {});
    await callBoth('documents.read_wording', { paper: 'contract.terms' });
    await callBoth('documents.read_wording', { paper: 'proposal.allowance_disclosure' });
    await callBoth('documents.read_wording', { paper: 'proposal.exclusions' });

    // 5. Proposal & Draw screen reads reflect the exact same persisted Business Settings, Logo, and Wording.
    const rev1 = await importJob(callBoth, 'SYN-PARITY-SET-1', { withAllowance: true });
    const previewRes = await callBoth('preview.read', { jobId: 'SYN-PARITY-SET-1' });
    const previewPacket = (previewRes.body.result as { packet: { business: { name: string }; contract: { wording: string; signerName: string } } }).packet;
    assert.equal(previewPacket.business.name, syntheticBusinessA.name);
    assert.equal(previewPacket.contract.signerName, syntheticBusinessA.signerName);
    assert.match(previewPacket.contract.wording, /Synthetic approved terms/);

    const workingProp = await callBoth('paper.estimate', { jobId: 'SYN-PARITY-SET-1', preview: true });
    assert.equal(workingProp.status, 200);
    const workingPropRes = workingProp.body.result as {
      sha256: string;
      preview: {
        letterhead: { name: string; logo?: { mediaType: string } };
        model: { allowances?: { note: string; disclosure?: { version: number; paper: string } } };
      };
    };
    assert.equal(workingPropRes.preview.letterhead.name, syntheticBusinessA.name);
    assert.equal(workingPropRes.preview.letterhead.logo?.mediaType, 'image/jpeg');
    assert.equal(workingPropRes.preview.model.allowances?.disclosure?.version, 2);
    assert.match(workingPropRes.preview.model.allowances?.note ?? '', /Synthetic approved allowance disclosure v1/);

    // Accept on real-class 'default' workspace now succeeds because all required Business Settings + wording are loaded!
    const accepted = await callBoth('estimate.accept', {
      jobId: 'SYN-PARITY-SET-1',
      requestId: 'accept-parity-1',
      estimateRevision: rev1,
    });
    assert.equal(accepted.status, 200);

    await callBoth('draws.create_draft', { jobId: 'SYN-PARITY-SET-1', baseRevision: 1, requestId: 'draft-1', drawId: 'draft-1' });
    await callBoth('draws.set_line_amount', { jobId: 'SYN-PARITY-SET-1', baseRevision: 2, requestId: 'amt-1', drawId: 'draft-1', lineId: 'ln-main', currentCents: 25_000 });
    const drawPaper = await callBoth('paper.draw', { jobId: 'SYN-PARITY-SET-1', drawId: 'draft-1' });
    assert.equal(drawPaper.status, 200);

    // 6. Edit wording, remove wording, remove logo -> wording history retains previous entries, and cold restart preserves everything!
    const editAllowance = await callBoth('documents.load_wording', {
      baseRevision: 3,
      requestId: 'wording-edit-alw',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Edited in Settings',
        sample: false,
        papers: { 'proposal.allowance_disclosure': { body: 'Synthetic approved allowance disclosure v2 edited.' } },
      },
    });
    assert.equal(editAllowance.status, 200);
    const removeExclusions = await callBoth('documents.remove_wording', {
      baseRevision: 4,
      requestId: 'wording-rm-excl',
      paper: 'proposal.exclusions',
    });
    assert.equal(removeExclusions.status, 200);
    const removeLogo = await callBoth('billing.remove_logo', { baseRevision: 5, requestId: 'logo-rm-1' });
    assert.equal(removeLogo.status, 200);
    assert.equal((await callBoth('billing.read_logo', {})).status, 404);

    // Inspect DO SQLite wording history before & after cold restart.
    const historyBeforeRestart = harness.store.readWordingHistory();
    assert.equal(historyBeforeRestart.length, 4);
    assert.ok(historyBeforeRestart[2]!.previous['proposal.allowance_disclosure'], 'edit history preserves prior allowance disclosure');
    assert.ok(historyBeforeRestart[3]!.previous['proposal.exclusions'], 'remove history preserves prior exclusions list');

    const r2Snapshot = harness.r2;
    harness.close();
    harness = createHarness(dbPath, access.env, { workspaceId: 'default', r2: r2Snapshot, now });
    assert.deepEqual(harness.store.readWordingHistory(), historyBeforeRestart);
    await callBoth('billing.get_settings', {});
    await callBoth('documents.wording_status', {});
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real-class hosted acceptance fails closed with actionable setup requirement across every non-preview workspace ID, with no client bypass', async () => {
  const access = await createAccessFixture();
  const clock = '2027-03-16T18:00:00.000Z';

  // Direct server-side workspace identity guard is strict exact match (no whitespace/case/prefix match).
  assert.equal(isSyntheticPreviewWorkspace('synthetic-preview'), true);
  assert.equal(isSyntheticPreviewWorkspace(' synthetic-preview '), false);
  assert.equal(isSyntheticPreviewWorkspace('SYNTHETIC-PREVIEW'), false);
  assert.equal(isSyntheticPreviewWorkspace('synthetic-preview-2'), false);
  assert.equal(isSyntheticPreviewWorkspace('default'), false);
  assert.equal(isSyntheticPreviewWorkspace(''), false);

  // Verify fail-closed across every non-preview workspace identity (including near-miss spellings).
  for (const candidateWorkspaceId of [undefined, '', 'default', 'production', 'synthetic-draws', 'synthetic-preview-2', 'SYNTHETIC-PREVIEW', 'preview']) {
    const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-gate-id-'));
    const dbPath = join(dir, 'workspace.sqlite');
    const harness = createHarness(dbPath, access.env, { workspaceId: candidateWorkspaceId, now: () => clock });
    const call = (op: string, input: Record<string, unknown>, extraHeaders?: Record<string, string>) =>
      postOp(harness.env, access.authOptions, op, input, { jwt: access.ownerJwt, extraHeaders });

    try {
      const rev = await importJob(call, 'SYN-GATE-1', { withAllowance: true });
      // Attempt acceptance with bogus client bypass headers / fields -> must still fail closed!
      const refused = await call(
        'estimate.accept',
        { jobId: 'SYN-GATE-1', requestId: 'gate-try-1', estimateRevision: rev, syntheticPreview: true, bypassSetup: true },
        { 'x-workspace-id': 'synthetic-preview', 'x-synthetic-preview': 'true' },
      );
      assert.equal(refused.status, 409, `workspaceId=${String(candidateWorkspaceId)} must fail closed with 409`);
      const err = refused.body.error as {
        code: string;
        message: string;
        details: { missingBusinessFields: string[]; missingWording: string[] };
      };
      assert.equal(err.code, 'acceptance_setup_required');
      assert.deepEqual(err.details.missingBusinessFields, ['name', 'address', 'phone', 'email', 'signerName', 'signerTitle']);
      assert.deepEqual(err.details.missingWording, ['proposal.allowance_disclosure']);
      assert.match(err.message, /Settings → Business/);
      assert.match(err.message, /Settings → Documents/);
      assert.equal(harness.r2.counts().puts, 0, 'blocked acceptance must write zero R2 blobs');
      assert.equal((await call('draws.get_book', { jobId: 'SYN-GATE-1' })).status, 409, 'blocked acceptance must commit no Draw book');
    } finally {
      harness.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Verify exact required vs optional fields and allowance vs non-allowance wording rules on 'default'.
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-gate-fields-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const harness = createHarness(dbPath, access.env, { workspaceId: 'default', now: () => clock });
  const call = (op: string, input: Record<string, unknown>) =>
    postOp(harness.env, access.authOptions, op, input, { jwt: access.ownerJwt });

  try {
    const revNoAlw = await importJob(call, 'SYN-NO-ALW-REAL', { withAllowance: false });
    const revWithAlw = await importJob(call, 'SYN-WITH-ALW-REAL', { withAllowance: true });

    // Partial business profile (missing signerTitle) still fails closed without requiring contract.terms.
    assert.equal((await call('billing.update_settings', {
      baseRevision: 1,
      requestId: 'partial-biz',
      business: {
        name: 'Cedarbrook Timberworks LLC',
        address: '842 Synthetic Fir Ave',
        phone: '360-555-0192',
        email: 'office@cedarbrook.synthetic.example',
        signerName: 'Avery Lindholm',
      },
    })).status, 200);

    const missingSignerTitle = await call('estimate.accept', { jobId: 'SYN-NO-ALW-REAL', requestId: 'acc-part-1', estimateRevision: revNoAlw });
    assert.equal(missingSignerTitle.status, 409);
    assert.deepEqual((missingSignerTitle.body.error as { details: { missingBusinessFields: string[]; missingWording: string[] } }).details.missingBusinessFields, ['signerTitle']);
    assert.deepEqual((missingSignerTitle.body.error as { details: { missingBusinessFields: string[]; missingWording: string[] } }).details.missingWording, []);

    // Complete required signerTitle (leaving optional website, logo, contract.terms, and WA notice fields empty).
    assert.equal((await call('billing.update_settings', {
      baseRevision: 2,
      requestId: 'finish-biz',
      business: { signerTitle: 'Principal' },
    })).status, 200);

    // Sample contract.terms refuses with 422 wording_is_sample.
    assert.equal((await call('documents.load_wording', {
      baseRevision: 1,
      requestId: 'sample-terms',
      pack: { schema: 'wording-pack/v1', source: 'Synthetic Sample', sample: true, papers: { 'contract.terms': { body: 'Sample terms.' } } },
    })).status, 200);
    const sampleTermsRefused = await call('estimate.accept', { jobId: 'SYN-NO-ALW-REAL', requestId: 'acc-sample-terms', estimateRevision: revNoAlw });
    assert.equal(sampleTermsRefused.status, 422);
    assert.equal((sampleTermsRefused.body.error as { code: string }).code, 'wording_is_sample');

    // Removing sample contract.terms leaves contract.terms empty and unblocks non-allowance job acceptance.
    assert.equal((await call('documents.remove_wording', {
      baseRevision: 2,
      requestId: 'remove-sample-terms',
      paper: 'contract.terms',
    })).status, 200);
    const nonAlwAccepted = await call('estimate.accept', { jobId: 'SYN-NO-ALW-REAL', requestId: 'acc-no-alw-ok', estimateRevision: revNoAlw });
    assert.equal(nonAlwAccepted.status, 200);

    // Allowance job STILL fails closed until approved proposal.allowance_disclosure is loaded!
    const alwMissing = await call('estimate.accept', { jobId: 'SYN-WITH-ALW-REAL', requestId: 'acc-alw-missing', estimateRevision: revWithAlw });
    assert.equal(alwMissing.status, 409);
    assert.equal((alwMissing.body.error as { code: string }).code, 'acceptance_setup_required');
    assert.deepEqual((alwMissing.body.error as { details: { missingBusinessFields: string[]; missingWording: string[] } }).details.missingBusinessFields, []);
    assert.deepEqual((alwMissing.body.error as { details: { missingBusinessFields: string[]; missingWording: string[] } }).details.missingWording, ['proposal.allowance_disclosure']);

    // Sample proposal.allowance_disclosure refuses with 422 wording_is_sample.
    assert.equal((await call('documents.load_wording', {
      baseRevision: 3,
      requestId: 'sample-alw',
      pack: { schema: 'wording-pack/v1', source: 'Synthetic Sample', sample: true, papers: { 'proposal.allowance_disclosure': { body: 'Sample allowance text.' } } },
    })).status, 200);
    const alwSample = await call('estimate.accept', { jobId: 'SYN-WITH-ALW-REAL', requestId: 'acc-alw-sample', estimateRevision: revWithAlw });
    assert.equal(alwSample.status, 422);
    assert.equal((alwSample.body.error as { code: string }).code, 'wording_is_sample');

    // Approved proposal.allowance_disclosure unblocks allowance job even while contract.terms remains empty.
    assert.equal((await call('documents.load_wording', {
      baseRevision: 4,
      requestId: 'approved-alw',
      pack: { schema: 'wording-pack/v1', source: 'Synthetic Approved Allowance', sample: false, papers: { 'proposal.allowance_disclosure': { body: 'Approved allowance disclosure text.' } } },
    })).status, 200);
    const alwOk = await call('estimate.accept', { jobId: 'SYN-WITH-ALW-REAL', requestId: 'acc-alw-ok', estimateRevision: revWithAlw });
    assert.equal(alwOk.status, 200);
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real-class hosted acceptance succeeds when contract.terms is empty, preserves sample/identity/allowance refusals with zero custody writes, and keeps accepted Proposal bytes and pricing consistent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-empty-contract-terms-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const access = await createAccessFixture();
  const clock = '2027-03-17T19:00:00.000Z';
  const harness = createHarness(dbPath, access.env, { workspaceId: 'default', now: () => clock });
  const call = (op: string, input: Record<string, unknown>) =>
    postOp(harness.env, access.authOptions, op, input, { jwt: access.ownerJwt });

  const keptPaperCount = () => (harness.db.prepare('SELECT COUNT(*) AS count FROM kept_papers').get() as { count: number }).count;
  const drawBookCount = () => (harness.db.prepare('SELECT COUNT(*) AS count FROM draws_books').get() as { count: number }).count;

  try {
    const revNoAlw = await importJob(call, 'SYN-EMPTY-TERMS-NO-ALW', { withAllowance: false });
    const revWithAlw = await importJob(call, 'SYN-EMPTY-TERMS-ALW', { withAllowance: true });

    // 1. Placeholder/empty and whitespace-only business identity refuse 409 without touching R2 or SQLite custody.
    assert.equal((await call('billing.update_settings', {
      baseRevision: 1,
      requestId: 'placeholder-identity',
      business: {
        name: '   ',
        address: '842 Synthetic Fir Ave',
        phone: '360-555-0192',
        email: 'estimating@cedarbrook.synthetic.example',
        signerName: 'Avery Lindholm',
        signerTitle: '',
      },
    })).status, 200);
    const refusedPlaceholder = await call('estimate.accept', {
      jobId: 'SYN-EMPTY-TERMS-NO-ALW',
      requestId: 'refuse-placeholder',
      estimateRevision: revNoAlw,
    });
    assert.equal(refusedPlaceholder.status, 409);
    const placeholderErr = refusedPlaceholder.body.error as {
      code: string;
      details: { missingBusinessFields: string[]; missingWording: string[] };
    };
    assert.equal(placeholderErr.code, 'acceptance_setup_required');
    assert.deepEqual(placeholderErr.details.missingBusinessFields, ['name', 'signerTitle']);
    assert.deepEqual(placeholderErr.details.missingWording, []);
    assert.equal(harness.r2.counts().puts, 0, 'placeholder identity refusal must write zero R2 objects');
    assert.equal(keptPaperCount(), 0, 'placeholder identity refusal must write zero kept_papers rows');
    assert.equal(drawBookCount(), 0, 'placeholder identity refusal must commit zero draw books');

    // 2. Save a valid business profile while keeping contract.terms completely unloaded.
    assert.equal((await call('billing.update_settings', {
      baseRevision: 2,
      requestId: 'valid-biz-profile',
      business: {
        name: syntheticBusinessA.name,
        address: syntheticBusinessA.address,
        phone: syntheticBusinessA.phone,
        email: syntheticBusinessA.email,
        signerName: syntheticBusinessA.signerName,
        signerTitle: syntheticBusinessA.signerTitle,
      },
    })).status, 200);
    const wordingBefore = await call('documents.wording_status', {});
    assert.equal(wordingBefore.status, 200);
    assert.equal(
      ((wordingBefore.body.result as { papers: Record<string, { loaded: boolean }> }).papers['contract.terms'])?.loaded,
      false,
      'contract.terms must start unloaded',
    );

    // 3. Loaded sample contract.terms still refuses 422 wording_is_sample with zero custody writes.
    assert.equal((await call('documents.load_wording', {
      baseRevision: 1,
      requestId: 'load-sample-contract-terms',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic Sample Terms',
        sample: true,
        papers: { 'contract.terms': { body: 'Sample terms not approved for customers.' } },
      },
    })).status, 200);
    const refusedSampleTerms = await call('estimate.accept', {
      jobId: 'SYN-EMPTY-TERMS-NO-ALW',
      requestId: 'refuse-sample-terms',
      estimateRevision: revNoAlw,
    });
    assert.equal(refusedSampleTerms.status, 422);
    assert.equal((refusedSampleTerms.body.error as { code: string; details: { paper: string } }).code, 'wording_is_sample');
    assert.equal((refusedSampleTerms.body.error as { code: string; details: { paper: string } }).details.paper, 'contract.terms');
    assert.equal(harness.r2.counts().puts, 0, 'sample contract.terms refusal must write zero R2 objects');
    assert.equal(keptPaperCount(), 0, 'sample contract.terms refusal must write zero kept_papers rows');
    assert.equal(drawBookCount(), 0, 'sample contract.terms refusal must commit zero draw books');

    // Remove sample contract.terms so contract.terms is empty again.
    assert.equal((await call('documents.remove_wording', {
      baseRevision: 2,
      requestId: 'clear-sample-contract-terms',
      paper: 'contract.terms',
    })).status, 200);

    // 4. Allowance job still refuses 409 acceptance_setup_required when proposal.allowance_disclosure is missing, with zero custody writes.
    const refusedMissingAllowance = await call('estimate.accept', {
      jobId: 'SYN-EMPTY-TERMS-ALW',
      requestId: 'refuse-missing-allowance',
      estimateRevision: revWithAlw,
    });
    assert.equal(refusedMissingAllowance.status, 409);
    const missingAlwErr = refusedMissingAllowance.body.error as {
      code: string;
      details: { missingBusinessFields: string[]; missingWording: string[] };
    };
    assert.equal(missingAlwErr.code, 'acceptance_setup_required');
    assert.deepEqual(missingAlwErr.details.missingBusinessFields, []);
    assert.deepEqual(missingAlwErr.details.missingWording, ['proposal.allowance_disclosure']);
    assert.equal(harness.r2.counts().puts, 0, 'missing allowance disclosure refusal must write zero R2 objects');
    assert.equal(keptPaperCount(), 0, 'missing allowance disclosure refusal must write zero kept_papers rows');
    assert.equal(drawBookCount(), 0, 'missing allowance disclosure refusal must commit zero draw books');

    // 5. Non-allowance job accepts on real-class workspace with contract.terms empty.
    const acceptNoAlw = await call('estimate.accept', {
      jobId: 'SYN-EMPTY-TERMS-NO-ALW',
      requestId: 'accept-no-alw-empty-terms',
      estimateRevision: revNoAlw,
    });
    assert.equal(acceptNoAlw.status, 200);
    assert.equal(harness.r2.counts().puts, 1);
    assert.equal(keptPaperCount(), 1);
    assert.equal(drawBookCount(), 1);

    const noAlwBook = await call('draws.get_book', { jobId: 'SYN-EMPTY-TERMS-NO-ALW' });
    assert.equal(noAlwBook.status, 200);
    const noAlwData = (noAlwBook.body.result as {
      data: { book: { lines: Array<{ approvedCents: number }> }; summary: { contractCents: number } };
    }).data;
    const expectedNoAlwTotal = noAlwData.book.lines.reduce((sum, line) => sum + line.approvedCents, 0);
    assert.equal(noAlwData.summary.contractCents, expectedNoAlwTotal);

    const noAlwPaperBefore = await call('paper.estimate', { jobId: 'SYN-EMPTY-TERMS-NO-ALW', preview: true });
    assert.equal(noAlwPaperBefore.status, 200);
    const noAlwPaperResult = noAlwPaperBefore.body.result as {
      sha256: string;
      bytesBase64: string;
      preview: {
        preliminary: boolean;
        letterhead: { name: string };
        model: { total: { contractorChargeCents: number | null }; allowances: unknown };
      };
    };
    const noAlwBytes = Buffer.from(noAlwPaperResult.bytesBase64, 'base64');
    assert.equal(noAlwBytes.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal(hashBytes(noAlwBytes), noAlwPaperResult.sha256);
    assert.equal(noAlwPaperResult.preview.preliminary, false);
    assert.equal(noAlwPaperResult.preview.letterhead.name, syntheticBusinessA.name);
    assert.equal(noAlwPaperResult.preview.model.total.contractorChargeCents, expectedNoAlwTotal);
    assert.equal(noAlwPaperResult.preview.model.allowances, null);

    // Contract Keep, signing, and Draw issuance remain held on hosted while contract.read and lock_status reflect accepted state.
    const contractStanding = await call('contract.read', { jobId: 'SYN-EMPTY-TERMS-NO-ALW' });
    assert.equal(contractStanding.status, 200);
    assert.equal((contractStanding.body.result as { data: { status: string; acceptedRevision: number } }).data.status, 'not_signed');
    assert.equal((contractStanding.body.result as { data: { status: string; acceptedRevision: number } }).data.acceptedRevision, revNoAlw);
    const lockStanding = await call('estimate.lock_status', { jobId: 'SYN-EMPTY-TERMS-NO-ALW' });
    assert.equal(lockStanding.status, 200);
    assert.equal((lockStanding.body.result as { locked: boolean; contractPaper: unknown; proposalPaper: { sha256: string } | null }).locked, true);
    assert.equal((lockStanding.body.result as { locked: boolean; contractPaper: unknown }).contractPaper, null);
    assert.equal(
      (lockStanding.body.result as { proposalPaper: { sha256: string } | null }).proposalPaper?.sha256,
      noAlwPaperResult.sha256,
    );
    assert.equal((await call('contract.keep_paper', { jobId: 'SYN-EMPTY-TERMS-NO-ALW' })).status, 501);
    assert.equal((await call('contract.record_signed', { jobId: 'SYN-EMPTY-TERMS-NO-ALW' })).status, 501);
    assert.equal((await call('draws.issue_draw', { jobId: 'SYN-EMPTY-TERMS-NO-ALW' })).status, 501);

    // 6. Load approved proposal.allowance_disclosure while contract.terms stays empty -> allowance job accepts.
    assert.equal((await call('documents.load_wording', {
      baseRevision: 3,
      requestId: 'load-approved-allowance-only',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic Approved Proposal Pack',
        sample: false,
        papers: {
          'proposal.allowance_disclosure': {
            body: 'Synthetic approved allowance disclosure while contract terms remain unloaded.',
          },
        },
      },
    })).status, 200);

    const acceptAlw = await call('estimate.accept', {
      jobId: 'SYN-EMPTY-TERMS-ALW',
      requestId: 'accept-alw-empty-terms',
      estimateRevision: revWithAlw,
    });
    assert.equal(acceptAlw.status, 200);
    assert.equal(harness.r2.counts().puts, 2);
    assert.equal(keptPaperCount(), 2);
    assert.equal(drawBookCount(), 2);

    const alwBook = await call('draws.get_book', { jobId: 'SYN-EMPTY-TERMS-ALW' });
    assert.equal(alwBook.status, 200);
    const alwData = (alwBook.body.result as {
      data: { book: { lines: Array<{ approvedCents: number }> }; summary: { contractCents: number } };
    }).data;
    const expectedAlwTotal = alwData.book.lines.reduce((sum, line) => sum + line.approvedCents, 0);
    assert.equal(alwData.summary.contractCents, expectedAlwTotal);

    const alwPaperBefore = await call('paper.estimate', { jobId: 'SYN-EMPTY-TERMS-ALW', preview: true });
    assert.equal(alwPaperBefore.status, 200);
    const alwPaperResult = alwPaperBefore.body.result as {
      sha256: string;
      bytesBase64: string;
      preview: {
        preliminary: boolean;
        letterhead: { name: string };
        model: {
          total: { contractorChargeCents: number | null };
          allowances: {
            note: string;
            rows: Array<{ budgetCents: number | null }>;
            disclosure?: { version: number; paper: string; source: string };
          } | null;
        };
      };
    };
    const alwBytes = Buffer.from(alwPaperResult.bytesBase64, 'base64');
    assert.equal(alwBytes.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal(hashBytes(alwBytes), alwPaperResult.sha256);
    assert.equal(alwPaperResult.preview.preliminary, false);
    assert.equal(alwPaperResult.preview.letterhead.name, syntheticBusinessA.name);
    assert.equal(alwPaperResult.preview.model.total.contractorChargeCents, expectedAlwTotal);
    assert.equal(alwPaperResult.preview.model.allowances?.rows.length, 1);
    assert.ok((alwPaperResult.preview.model.allowances?.rows[0]?.budgetCents ?? 0) > 0);
    assert.equal(alwPaperResult.preview.model.allowances?.disclosure?.version, 2);
    assert.equal(alwPaperResult.preview.model.allowances?.disclosure?.paper, 'proposal.allowance_disclosure');
    assert.equal(alwPaperResult.preview.model.allowances?.disclosure?.source, 'Synthetic Approved Proposal Pack');
    assert.equal(
      alwPaperResult.preview.model.allowances?.note,
      'Synthetic approved allowance disclosure while contract terms remain unloaded.',
    );

    // 7. Completing Contract setup later (loading approved contract.terms) leaves both frozen accepted Proposals byte-for-byte identical.
    assert.equal((await call('documents.load_wording', {
      baseRevision: 4,
      requestId: 'complete-contract-terms-later',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic Approved Contract Terms Added Later',
        sample: false,
        papers: { 'contract.terms': { body: 'Approved contract terms added after acceptance for {business}.' } },
      },
    })).status, 200);

    const noAlwPaperAfter = await call('paper.estimate', { jobId: 'SYN-EMPTY-TERMS-NO-ALW', preview: true });
    assert.equal(noAlwPaperAfter.status, 200);
    assert.deepEqual(noAlwPaperAfter.body.result, noAlwPaperResult);

    const alwPaperAfter = await call('paper.estimate', { jobId: 'SYN-EMPTY-TERMS-ALW', preview: true });
    assert.equal(alwPaperAfter.status, 200);
    assert.deepEqual(alwPaperAfter.body.result, alwPaperResult);
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('captured v1 and v2 accepted Proposals read back unchanged after wording load, edit, removal, logo replacement/removal, and cold restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-v1v2-preserve-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const access = await createAccessFixture();
  const clock = '2027-03-18T20:00:00.000Z';
  const r2 = createMemoryR2();
  let harness = createHarness(dbPath, access.env, { workspaceId: 'synthetic-preview', r2, now: () => clock });
  const call = (op: string, input: Record<string, unknown>) =>
    postOp(harness.env, access.authOptions, op, input, { jwt: access.ownerJwt });

  try {
    // 1. Capture v1 accepted Proposal (before loading proposal.allowance_disclosure, with PNG logo).
    assert.equal((await call('billing.update_settings', {
      baseRevision: 1,
      requestId: 'v1-biz',
      business: syntheticBusinessA,
    })).status, 200);
    assert.equal((await call('billing.set_logo', {
      baseRevision: 2,
      requestId: 'v1-logo',
      document: { fileName: 'v1.png', mediaType: 'image/png' },
      documentBase64: syntheticPng.toString('base64'),
    })).status, 200);

    const revV1 = await importJob(call, 'SYN-PRESERVE-V1', { withAllowance: true });
    assert.equal((await call('estimate.accept', { jobId: 'SYN-PRESERVE-V1', requestId: 'acc-v1', estimateRevision: revV1 })).status, 200);
    const v1Initial = await call('paper.estimate', { jobId: 'SYN-PRESERVE-V1', preview: true });
    assert.equal(v1Initial.status, 200);
    const v1Before = v1Initial.body.result as { sha256: string; bytesBase64: string; preview: { model: { allowances?: { disclosure?: unknown; note: string } } } };
    assert.equal(v1Before.preview.model.allowances?.disclosure, undefined, 'v1 proposal has no v2 disclosure metadata');

    // 2. Load approved v2 allowance disclosure + contract terms, replace logo with JPEG, and capture v2 accepted Proposal.
    assert.equal((await call('documents.load_wording', {
      baseRevision: 1,
      requestId: 'load-v2',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic Approved V2 Pack',
        sample: false,
        papers: {
          'contract.terms': { body: 'Approved terms v2 for {business}.' },
          'proposal.allowance_disclosure': { body: 'Synthetic v2 immutable allowance disclosure wording.' },
        },
      },
    })).status, 200);
    assert.equal((await call('billing.set_logo', {
      baseRevision: 3,
      requestId: 'v2-logo',
      document: { fileName: 'v2.jpg', mediaType: 'image/jpeg' },
      documentBase64: syntheticJpeg.toString('base64'),
    })).status, 200);

    const revV2 = await importJob(call, 'SYN-PRESERVE-V2', { withAllowance: true });
    assert.equal((await call('estimate.accept', { jobId: 'SYN-PRESERVE-V2', requestId: 'acc-v2', estimateRevision: revV2 })).status, 200);
    const v2Initial = await call('paper.estimate', { jobId: 'SYN-PRESERVE-V2', preview: true });
    assert.equal(v2Initial.status, 200);
    const v2Before = v2Initial.body.result as {
      sha256: string;
      bytesBase64: string;
      preview: {
        model: {
          allowances?: {
            note: string;
            disclosure?: { version: number; paper: string; sha256: string; wordingSha256: string; source: string; loadedAt: string };
          };
        };
      };
    };
    assert.equal(v2Before.preview.model.allowances?.disclosure?.version, 2);
    assert.equal(v2Before.preview.model.allowances?.disclosure?.source, 'Synthetic Approved V2 Pack');
    assert.equal(v2Before.preview.model.allowances?.note, 'Synthetic v2 immutable allowance disclosure wording.');
    assert.notEqual(v2Before.sha256, v1Before.sha256);

    // 3. Edit wording, edit business profile, remove logo, remove wording, and cold restart.
    assert.equal((await call('documents.load_wording', {
      baseRevision: 2,
      requestId: 'edit-v2',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Edited Later',
        sample: false,
        papers: { 'proposal.allowance_disclosure': { body: 'Completely different later wording.' } },
      },
    })).status, 200);
    assert.equal((await call('documents.remove_wording', {
      baseRevision: 3,
      requestId: 'rm-alw',
      paper: 'proposal.allowance_disclosure',
    })).status, 200);
    assert.equal((await call('documents.remove_wording', {
      baseRevision: 4,
      requestId: 'rm-terms',
      paper: 'contract.terms',
    })).status, 200);
    assert.equal((await call('billing.update_settings', {
      baseRevision: 4,
      requestId: 'edit-biz-later',
      business: { name: 'Renamed Later LLC' },
    })).status, 200);
    assert.equal((await call('billing.remove_logo', {
      baseRevision: 5,
      requestId: 'rm-logo-later',
    })).status, 200);

    // Cold restart on the same SQLite file + R2 store (even switching to real-class 'default' workspace!).
    harness.close();
    harness = createHarness(dbPath, access.env, { workspaceId: 'default', r2, now: () => clock });

    const v1After = await call('paper.estimate', { jobId: 'SYN-PRESERVE-V1', preview: true });
    assert.equal(v1After.status, 200);
    assert.deepEqual(v1After.body.result, v1Before, 'captured v1 accepted Proposal must read back byte-for-byte unchanged');

    const v2After = await call('paper.estimate', { jobId: 'SYN-PRESERVE-V2', preview: true });
    assert.equal(v2After.status, 200);
    assert.deepEqual(v2After.body.result, v2Before, 'captured v2 accepted Proposal must read back byte-for-byte unchanged');
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2 logo custody retry, conditional PUT/digest refusal, transient read resilience, and concurrent settings/wording mutation safety', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-logo-custody-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const access = await createAccessFixture();
  const clock = '2027-03-19T18:00:00.000Z';

  let putBehavior: ((key: string, bytes: Uint8Array) => Promise<R2ObjectLike | null | 'passthrough'>) | null = null;
  let getBehavior: ((key: string) => Promise<R2ObjectBodyLike | null | 'passthrough'>) | null = null;
  const r2 = createMemoryR2({
    onPut: async (key, bytes) => (putBehavior ? putBehavior(key, bytes) : 'passthrough'),
    onGet: async (key) => (getBehavior ? getBehavior(key) : 'passthrough'),
  });
  const harness = createHarness(dbPath, access.env, { workspaceId: 'default', r2, now: () => clock });
  const call = (op: string, input: Record<string, unknown>) =>
    postOp(harness.env, access.authOptions, op, input, { jwt: access.ownerJwt });

  try {
    assert.equal((await call('billing.update_settings', {
      baseRevision: 1,
      requestId: 'cust-biz',
      business: syntheticBusinessA,
    })).status, 200);
    assert.equal((await call('documents.load_wording', {
      baseRevision: 1,
      requestId: 'cust-terms',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic Approved Terms',
        sample: false,
        papers: { 'contract.terms': { body: 'Approved terms for {business}.' } },
      },
    })).status, 200);

    // 1. Transient R2 put error on attempt 1 recovers cleanly on attempt 2 (one revision, verified).
    let putFails = 1;
    putBehavior = async () => {
      if (putFails-- > 0) throw new Error('transient_r2_logo_put');
      return 'passthrough';
    };
    const setTransientOk = await call('billing.set_logo', {
      baseRevision: 2,
      requestId: 'logo-retry-ok',
      document: { fileName: 'retry.png', mediaType: 'image/png' },
      documentBase64: syntheticPng.toString('base64'),
    });
    assert.equal(setTransientOk.status, 200);
    assert.equal((setTransientOk.body.result as { revision: number }).revision, 3);
    putBehavior = null;

    // 2. Persistent R2 put error refuses 423 logo_save_busy without committing; previous PNG logo stays intact; retry succeeds after recovery.
    putBehavior = async () => { throw new Error('persistent_r2_logo_put'); };
    const setPersistentFail = await call('billing.set_logo', {
      baseRevision: 3,
      requestId: 'logo-jpg-persist',
      document: { fileName: 'replace.jpg', mediaType: 'image/jpeg' },
      documentBase64: syntheticJpeg.toString('base64'),
    });
    assert.equal(setPersistentFail.status, 423);
    assert.equal((setPersistentFail.body.error as { code: string }).code, 'logo_save_busy');
    assert.equal(((await call('billing.get_settings', {})).body.result as { revision: number }).revision, 3);
    putBehavior = null;

    // 3. Tampered existing R2 blob at the JPEG key (conditional PUT returns null) refuses 503 logo_digest_mismatch and never commits.
    const jpegKey = `default/billing-logos/${hashBytes(syntheticJpeg)}`;
    r2.seed(jpegKey, new TextEncoder().encode('TAMPERED-NOT-JPEG'), 'image/jpeg');
    const tamperedLogo = await call('billing.set_logo', {
      baseRevision: 3,
      requestId: 'logo-jpg-tampered',
      document: { fileName: 'replace.jpg', mediaType: 'image/jpeg' },
      documentBase64: syntheticJpeg.toString('base64'),
    });
    assert.equal(tamperedLogo.status, 503);
    assert.equal((tamperedLogo.body.error as { code: string }).code, 'logo_digest_mismatch');
    assert.equal(((await call('billing.get_settings', {})).body.result as { revision: number }).revision, 3);
    assert.equal(r2.counts().deletes, 0);

    // 4. Transient R2 read error on billing.read_logo recovers on retry; persistent read error returns 503 logo_unavailable (NEVER 404 logo_not_set!).
    let getFails = 1;
    getBehavior = async () => {
      if (getFails-- > 0) throw new Error('transient_r2_logo_get');
      return 'passthrough';
    };
    const readRecovered = await call('billing.read_logo', {});
    assert.equal(readRecovered.status, 200);

    getBehavior = async () => { throw new Error('persistent_r2_logo_get'); };
    const readUnavailable = await call('billing.read_logo', {});
    assert.equal(readUnavailable.status, 503);
    assert.equal((readUnavailable.body.error as { code: string }).code, 'logo_unavailable');

    // Transient logo read failure ALSO blocks working paper.estimate and estimate.accept with 503 logo_unavailable (never silently drops logo!).
    const rev = await importJob(call, 'SYN-LOGO-READ-FAIL', { withAllowance: false });
    const workingFail = await call('paper.estimate', { jobId: 'SYN-LOGO-READ-FAIL', preview: true });
    assert.equal(workingFail.status, 503);
    assert.equal((workingFail.body.error as { code: string }).code, 'logo_unavailable');

    const acceptFail = await call('estimate.accept', { jobId: 'SYN-LOGO-READ-FAIL', requestId: 'acc-logo-unavail', estimateRevision: rev });
    assert.equal(acceptFail.status, 503);
    assert.equal((acceptFail.body.error as { code: string }).code, 'logo_unavailable');
    assert.equal((await call('draws.get_book', { jobId: 'SYN-LOGO-READ-FAIL' })).status, 409, 'no acceptance committed while logo read failed');
    getBehavior = null;

    // 5. Concurrent Business Settings mutation during estimate.accept Phase 2 -> Phase 3 refuses 409 estimate_revision_changed and rolls back cleanly!
    let injected = false;
    putBehavior = async () => {
      if (!injected) {
        injected = true;
        const bump = await call('billing.update_settings', {
          baseRevision: 3,
          requestId: 'concurrent-biz-bump',
          business: { phone: '360-555-0199' },
        });
        assert.equal(bump.status, 200);
      }
      return 'passthrough';
    };
    const concurrentSettings = await call('estimate.accept', { jobId: 'SYN-LOGO-READ-FAIL', requestId: 'acc-conc-biz', estimateRevision: rev });
    assert.equal(concurrentSettings.status, 409);
    assert.equal((concurrentSettings.body.error as { code: string }).code, 'estimate_revision_changed');
    assert.equal((await call('draws.get_book', { jobId: 'SYN-LOGO-READ-FAIL' })).status, 409);
    putBehavior = null;

    // 6. Concurrent Wording mutation during estimate.accept Phase 2 -> Phase 3 refuses 409 estimate_revision_changed and rolls back cleanly!
    injected = false;
    putBehavior = async () => {
      if (!injected) {
        injected = true;
        const bumpW = await call('documents.load_wording', {
          baseRevision: 2,
          requestId: 'concurrent-wording-bump',
          pack: {
            schema: 'wording-pack/v1',
            source: 'Concurrent Update',
            sample: false,
            papers: { 'contract.terms': { body: 'Updated approved terms for {business}.' } },
          },
        });
        assert.equal(bumpW.status, 200);
      }
      return 'passthrough';
    };
    const concurrentWording = await call('estimate.accept', { jobId: 'SYN-LOGO-READ-FAIL', requestId: 'acc-conc-wording', estimateRevision: rev });
    assert.equal(concurrentWording.status, 409);
    assert.equal((concurrentWording.body.error as { code: string }).code, 'estimate_revision_changed');
    assert.equal((await call('draws.get_book', { jobId: 'SYN-LOGO-READ-FAIL' })).status, 409);
    putBehavior = null;

    // 7. Accept cleanly, create a draft draw, and verify transient R2 logo read failure blocks working paper.draw (503 logo_unavailable),
    // while accepted proposal paper.estimate still reads from kept_papers without touching the current logo!
    const cleanAccept = await call('estimate.accept', { jobId: 'SYN-LOGO-READ-FAIL', requestId: 'acc-clean-ok', estimateRevision: rev });
    assert.equal(cleanAccept.status, 200);
    const draftDraw = await call('draws.create_draft', {
      jobId: 'SYN-LOGO-READ-FAIL',
      baseRevision: 1,
      requestId: 'draw-logo-read-fail',
      drawId: 'draw-logo-1',
    });
    assert.equal(draftDraw.status, 200);
    assert.equal((await call('draws.set_line_amount', {
      jobId: 'SYN-LOGO-READ-FAIL',
      baseRevision: 2,
      requestId: 'draw-logo-amt-1',
      drawId: 'draw-logo-1',
      lineId: 'ln-main',
      currentCents: 10_000,
    })).status, 200);
    getBehavior = async (key) => {
      if (key.includes('/billing-logos/')) throw new Error('persistent_r2_logo_get_draw');
      return 'passthrough';
    };
    const workingDrawFail = await call('paper.draw', { jobId: 'SYN-LOGO-READ-FAIL', drawId: 'draw-logo-1', preview: true });
    assert.equal(workingDrawFail.status, 503);
    assert.equal((workingDrawFail.body.error as { code: string }).code, 'logo_unavailable');
    const keptProposalStillReads = await call('paper.estimate', { jobId: 'SYN-LOGO-READ-FAIL', preview: true });
    assert.equal(keptProposalStillReads.status, 200);
    getBehavior = null;

    // 8. Corrupt SQLite wording_state / billing_settings row returns 503 store_damaged (NEVER mistaken for missing config / 404 / 409).
    harness.db.prepare('UPDATE wording_state SET papers_json = ? WHERE singleton = 1').run('{not-valid-json');
    const damagedWording = await call('documents.wording_status', {});
    assert.equal(damagedWording.status, 503);
    assert.equal((damagedWording.body.error as { code: string }).code, 'store_damaged');
    const damagedAccept = await call('estimate.accept', { jobId: 'SYN-LOGO-READ-FAIL', requestId: 'acc-damaged', estimateRevision: rev });
    assert.equal(damagedAccept.status, 503);
    assert.equal((damagedAccept.body.error as { code: string }).code, 'store_damaged');

    harness.db.prepare('UPDATE billing_settings SET settings_json = ? WHERE singleton = 1').run('{not-valid-json');
    const damagedSettings = await call('billing.get_settings', {});
    assert.equal(damagedSettings.status, 503);
    assert.equal((damagedSettings.body.error as { code: string }).code, 'store_damaged');
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hosted approved sources require independent registry and review, and retain exact private version receipts', async (t) => {
  const access = await createAccessFixture();
  const f = hostedSourceFixture();
  const real = createHarness(':memory:', access.env);
  const fixtureOptions: { approvedSourcePolicy: CustodyPolicy; workspaceId: string; contractConverter?: HostedContractConverter } = {
    approvedSourcePolicy: f.policy, workspaceId: 'synthetic-preview',
  };
  const synthetic = createHarness(':memory:', access.env, fixtureOptions);
  const actor = { kind: 'agent' as const, label: 'Fixture CLI' };
  const auth = { jwt: access.ownerJwt, actor, extraHeaders: { 'x-projects-owner-email': 'spoof@synthetic.example' } };
  const call = (operation: string, input: Record<string, unknown> = {}) => postOp(synthetic.env, access.authOptions, operation, input, auth);
  const loadTemplate = 'documents.load_contract_template';
  const loadForm = 'documents.load_form';
  const initial = { ...f.template, requestId: 'source-first', baseRevision: 0 };
  try {
    const unavailable = await postOp(real.env, access.authOptions, 'documents.template_status', {}, auth);
    assert.equal(unavailable.status, 200);
    assert.deepEqual(unavailable.body.result, { revision: 0, templates: [], templateIntakeAvailable: false });
    assert.equal((await postOp(real.env, access.authOptions, loadForm, { ...f.form, requestId: 'form-1', baseRevision: 0 }, auth)).status, 422);
    assert.equal((await postOp(real.env, access.authOptions, loadTemplate, initial, auth)).status, 403);
    const unavailableWithInvalidBytes = await postOp(real.env, access.authOptions, loadTemplate, {
      ...initial, docxBase64: 'invalid*base64',
    }, auth);
    assert.equal(unavailableWithInvalidBytes.status, 403);
    assert.equal((unavailableWithInvalidBytes.body.error as { code: string }).code, 'approved_source_authorization_required');
    assert.equal((await postOp(synthetic.env, access.authOptions, loadTemplate, initial, { actor })).status, 401);
    assert.deepEqual(real.r2.counts(), { puts: 0, gets: 0, deletes: 0 });
    assert.deepEqual((await call('documents.template_status')).body.result, { revision: 0, templates: [], templateIntakeAvailable: true });
    assert.equal((await call(loadTemplate, { ...initial, baseRevision: undefined })).status, 428);
    const first = await call(loadTemplate, initial);
    assert.equal(first.status, 200);
    assert.equal((first.body.result as { revision: number }).revision, 1);
    const info = JSON.stringify(first.body.result);
    for (const privateValue of [f.template.templateId, f.template.pin.title!, f.template.pin.templateSha256, f.template.pin.fields[0]!.token]) {
      assert.ok(!info.includes(privateValue));
    }
    const current = synthetic.store.approvedSources.current('template')[0]!;
    assert.equal(current.owner, 'owner@synthetic.example');
    assert.deepEqual(current.actor, actor);
    const replace = await call(loadTemplate, { ...f.replacement, requestId: 'source-second', baseRevision: 1 });
    assert.equal(replace.status, 200);
    const noop = await call(loadTemplate, { ...f.replacement, requestId: 'source-second-noop', baseRevision: 2 });
    assert.equal((noop.body.result as { loaded: boolean }).loaded, false);
    assert.equal((noop.body.result as { revision: number }).revision, 2);
    assert.equal(synthetic.r2.objects.size, 3, 'one shared DOCX and two separately retained pins');
    const writes = synthetic.r2.counts().puts;
    assert.deepEqual((await call(loadTemplate, initial)).body.result, first.body.result);
    const changedReplay = await call(loadTemplate, { ...initial, ...f.replacement });
    assert.equal((changedReplay.body.error as { code: string }).code, 'request_id_reused');
    assert.equal((await call(loadForm, { ...f.form, requestId: 'stale-form', baseRevision: 0 })).status, 409);
    assert.equal(synthetic.r2.counts().puts, writes);
    const loadedForm = await call(loadForm, { ...f.form, requestId: 'form-1', baseRevision: 2 });
    assert.equal(loadedForm.status, 200);
    assert.equal((loadedForm.body.result as { revision: number }).revision, 3);
    assert.equal((await call('documents.form_status')).body.ok, true);
    assert.equal(synthetic.store.approvedSources.revision(), 3);
    assert.equal(synthetic.r2.counts().deletes, 0);

    await t.test('a signed owner gets a draft with zero writes, and an in-flight render refuses stale settings', async () => {
      const jobId = 'SYN-WORKING-CONTRACT';
      const revision = await importJob(call, jobId);
      assert.equal((await call('billing.update_settings', {
        baseRevision: 1, requestId: 'contract-business', business: syntheticContractBusiness,
      })).status, 200);
      const { sample, ...defect } = syntheticContractWording.defectNotice;
      assert.equal((await call('documents.load_wording', {
        baseRevision: 1, requestId: 'contract-wording',
        pack: { schema: 'wording-pack/v1', source: 'Invented notice', sample, papers: { 'contract.defect_notice': defect } },
      })).status, 200);
      assert.equal((await call('estimate.accept', { jobId, estimateRevision: revision, requestId: 'contract-accept' })).status, 200);

      const entry = synthetic.store.draws.read(jobId)!.book.acceptedPackets!.at(-1)!;
      const packetDigest = entry.packet.digest;
      const proposal = await call('paper.estimate', { jobId, revision, packetDigest, preview: true, readOnly: true });
      assert.equal(proposal.status, 200);
      const frozen = proposal.body.result as { sha256: string; preview: ProposalPaperDocument };
      const pin = f.replacement.pin;
      const templateId = f.replacement.templateId;
      const options = {
        templateInputs: syntheticZeroAllowanceInputs({ 'client.name': entry.packet.customerName, 'site.location': entry.packet.siteLabel }),
        cancellationNoticeApplies: false,
      };
      const snapshot = synthetic.store.readRevision(jobId, revision)!.snapshot;
      const date = workspaceBusinessDate(entry.acceptedAt, 'America/Los_Angeles');
      const report = resolveContractPreviewFields(
        { templateId, title: pin.title ?? templateId, pin, pinDigest: originalTemplatePinDigest(pin),
          docxBytes: Buffer.from(f.replacement.docxBase64, 'base64') },
        entry, snapshot, frozen.preview, syntheticContractBusiness, date, options,
      );
      assert.equal(report.customerReady, true, report.issues.join(' '));

      let markEntered!: () => void;
      let resume!: () => void;
      const entered = new Promise<void>((resolve) => { markEntered = resolve; });
      const paused = new Promise<void>((resolve) => { resume = resolve; });
      let pause = false;
      fixtureOptions.contractConverter = {
        latest: new Map(),
        binding: {
          async fetch(url, init) {
            const request = new Request(url, init);
            assert.equal(request.url, 'http://contract-converter.internal/v1/convert-and-extract');
            assert.equal(request.method, 'POST');
            assert.equal(request.headers.has('cf-access-jwt-assertion'), false);
            const docx = new Uint8Array(await request.arrayBuffer());
            if (pause) {
              markEntered();
              await paused;
            }
            return Response.json(synthesizeConverterPayload(docx, pin, report).envelope);
          },
        },
      };
      const input = { jobId, revision, packetDigest, preview: true, templateId, templateVersion: 2, ...options };
      const writeCounts = () => {
        const { puts, deletes } = synthetic.r2.counts();
        return { sql: synthetic.db.prepare('SELECT total_changes() AS changes').get()!.changes, puts, deletes };
      };
      try {
        const before = writeCounts();
        const reply = await call('paper.contract', input);
        assert.equal(reply.status, 200, JSON.stringify(reply.body));
        const rendered = reply.body.result as {
          workingOnly: boolean; keepEligible: boolean; kept: boolean; proposalSha256: string;
          readiness: { draft: boolean };
          paper: { fileName: string; bytesBase64: string; byteLength: number; sha256: string };
        };
        assert.equal(rendered.workingOnly, true);
        assert.equal(rendered.keepEligible, false);
        assert.equal(rendered.kept, false);
        assert.equal(rendered.readiness.draft, true);
        assert.equal(rendered.proposalSha256, frozen.sha256);
        const pdf = Buffer.from(rendered.paper.bytesBase64, 'base64');
        assert.equal(hashBytes(pdf), rendered.paper.sha256);
        assert.equal(pdf.length, rendered.paper.byteLength);
        assert.match(rendered.paper.fileName, /-draft[.]pdf$/);
        assert.ok(pdf.includes('DRAFT WORKING PREVIEW - NOT FOR KEEP OR SIGNING'));
        assert.deepEqual(writeCounts(), before);

        pause = true;
        const pending = call('paper.contract', input);
        await Promise.race([
          entered,
          pending.then((result) => assert.fail('Preview ended before conversion: ' + JSON.stringify(result.body))),
        ]);
        try {
          assert.equal((await call('billing.update_settings', {
            baseRevision: 2, requestId: 'contract-business-change',
            business: { contractorRegistrationNumber: 'SYN-REVISED-2027' },
          })).status, 200);
        } finally {
          resume();
        }
        const afterEdit = writeCounts();
        const stale = await pending;
        assert.equal(stale.status, 409, JSON.stringify(stale.body));
        assert.equal((stale.body.error as { code: string }).code, 'rendered_agreement_pdf_stale');
        assert.equal(stale.body.result, undefined);
        assert.deepEqual(writeCounts(), afterEdit);
      } finally {
        fixtureOptions.contractConverter = undefined;
      }
    });

    fixtureOptions.approvedSourcePolicy = { ...f.policy, templates: [] };
    const closedIntake = (await call('documents.template_status')).body.result as {
      templates: unknown[]; templateIntakeAvailable: boolean;
    };
    assert.equal(closedIntake.templateIntakeAvailable, false);
    assert.equal(closedIntake.templates.length, 1, 'selected custody survives an unavailable intake');
    assert.deepEqual((await call(loadTemplate, initial)).body.result, first.body.result, 'the original receipt remains recoverable');
    assert.equal((await call(loadTemplate, { ...initial, requestId: 'new-after-close', baseRevision: 3 })).status, 403);
  } finally {
    real.close();
    synthetic.close();
  }
});

test('a non-empty hosted registry refuses a valid unregistered pin for the same DOCX', async () => {
  const access = await createAccessFixture();
  const fixture = hostedSourceFixture();
  const [registered] = fixture.policy.templates;
  assert.ok(registered);
  assert.equal(registered.templateId, fixture.replacement.templateId);
  assert.equal(registered.sha256, fixture.replacement.pin.templateSha256);
  assert.notEqual(registered.pinDigest, originalTemplatePinDigest(fixture.replacement.pin));

  const harness = createHarness(':memory:', access.env, {
    approvedSourcePolicy: { ...fixture.policy, templates: [registered] },
  });
  const call = (operation: string, input: Record<string, unknown> = {}) =>
    postOp(harness.env, access.authOptions, operation, input, { jwt: access.ownerJwt });
  const load = 'documents.load_contract_template';
  try {
    const first = await call(load, { ...fixture.template, requestId: 'registered-original', baseRevision: 0 });
    assert.equal(first.status, 200);
    const before = await call('documents.template_status');
    assert.equal(before.status, 200);
    assert.equal((before.body.result as { templateIntakeAvailable: boolean }).templateIntakeAvailable, true);
    const custody = harness.store.approvedSources;
    assert.equal(custody.revision(), 1);
    const selection = custody.current('template');
    assert.equal(selection.length, 1);
    const puts = harness.r2.counts().puts;

    const requestId = 'unregistered-pin';
    const denied = await call(load, { ...fixture.replacement, requestId, baseRevision: 1 });
    assert.equal(denied.status, 403);
    assert.equal((denied.body.error as { code: string }).code, 'approved_source_authorization_required');
    assert.equal(harness.r2.counts().puts, puts);
    assert.equal(custody.receipt(requestId), undefined);
    assert.equal(custody.revision(), 1);
    assert.deepEqual(custody.current('template'), selection);
  } finally {
    harness.close();
  }
});

test('hosted approved source failures leave no SQL selection or receipt, and an exact retry resumes staged bytes', async () => {
  const access = await createAccessFixture();
  const f = hostedSourceFixture();
  let unavailable = true;
  let readUnavailable = false;
  const r2 = createMemoryR2({
    async onPut(key) {
      if (unavailable && key.includes('/pin/')) throw new Error('synthetic storage failure');
      return 'passthrough';
    },
    async onGet() {
      if (readUnavailable) throw new Error('synthetic read failure');
      return 'passthrough';
    },
  });
  const harness = createHarness(':memory:', access.env, { r2, approvedSourcePolicy: f.policy });
  const input = { ...f.template, requestId: 'retry-fixture', baseRevision: 0 };
  const auth = { jwt: access.ownerJwt };
  const keys = () => [...r2.objects.keys()];
  const load = () => postOp(harness.env, access.authOptions, 'documents.load_contract_template', input, auth);
  try {
    const failed = await load();
    assert.equal(failed.status, 503);
    assert.equal((failed.body.error as { code: string }).code, 'approved_source_unavailable');
    assert.equal(harness.store.approvedSources.revision(), 0);
    assert.equal(harness.store.approvedSources.receipt(input.requestId), undefined);
    assert.deepEqual(keys(), ['default/approved-sources/docx/' + f.template.pin.templateSha256]);
    unavailable = false;
    harness.db.exec("CREATE TRIGGER test_abort_receipt BEFORE INSERT ON approved_source_requests BEGIN SELECT RAISE(ABORT, 'test'); END");
    assert.equal((await load()).status, 500);
    assert.equal(harness.store.approvedSources.revision(), 0);
    assert.deepEqual(harness.store.approvedSources.current('template'), []);
    harness.db.exec('DROP TRIGGER test_abort_receipt');
    assert.equal((await load()).status, 200);
    assert.equal(harness.store.approvedSources.revision(), 1);
    assert.equal(keys().length, 2);
    readUnavailable = true;
    const status = () => postOp(harness.env, access.authOptions, 'documents.template_status', {}, auth);
    const unreadable = await status();
    assert.equal((unreadable.body.result as { templates: { state: string }[] }).templates[0]?.state, 'unreadable');
    readUnavailable = false;
    const original = r2.objects.get(keys()[0]!)!;
    original.bytes[0] = 0;
    const damaged = await status();
    assert.equal((damaged.body.result as { templates: { state: string }[] }).templates[0]?.state, 'unverified');
  } finally {
    harness.close();
  }
});


test('hosted working Contract capability requires a bound converter and its inventory is owner-only', async () => {
  const access = await createAccessFixture();
  const fixture = hostedSourceFixture();
  const options: { approvedSourcePolicy: CustodyPolicy; contractConverter?: HostedContractConverter } = {
    approvedSourcePolicy: fixture.policy,
  };
  const h = createHarness(':memory:', access.env, options);
  try {
    const call = (operation: string, input: Record<string, unknown> = {}, jwt = access.ownerJwt) =>
      postOp(h.env, access.authOptions, operation, input, { jwt });
    const catalog = async () => {
      const response = await handleHostedFetch(new Request('https://projects.synthetic.test/api/operations', {
        headers: { 'cf-access-jwt-assertion': access.ownerJwt },
      }), h.env, access.authOptions);
      assert.equal(response.status, 200);
      const body = await response.json() as { operations: { name: string }[] };
      return body.operations.map((operation) => operation.name);
    };
    const initial = await call('documents.load_contract_template', { ...fixture.template, requestId: 'template', baseRevision: 0 });
    assert.equal(initial.status, 200);
    assert.equal((await catalog()).includes('paper.contract'), false);
    assert.equal((await call('paper.contract')).status, 501);
    assert.equal(Object.hasOwn((await call('documents.template_status')).body.result as object, 'previewTemplates'), false);
    options.contractConverter = {
      binding: { async fetch() { assert.fail('Refusals and inventory must never call the converter.'); } },
      latest: new Map(),
    };
    assert.equal((await catalog()).includes('paper.contract'), true);
    assert.equal((await call('paper.contract', {}, access.nonOwnerJwt)).status, 403);
    const inventory = (await call('documents.template_status')).body.result as { previewTemplates: { templateId: string; version: number }[] };
    assert.equal(inventory.previewTemplates[0]?.templateId, fixture.template.templateId);
    assert.equal(inventory.previewTemplates[0]?.version, 1);
    assert.ok(!JSON.stringify(inventory).includes(fixture.template.pin.fields[0]!.token));
    const exact = { jobId: 'SYN-NOT-FOUND', revision: 1, packetDigest: 'a'.repeat(64), preview: true,
      templateId: fixture.template.templateId, templateVersion: 1 };
    assert.equal((await call('paper.contract', { ...exact, preview: false })).status, 501);
    assert.equal((await call('paper.contract', { ...exact, renderedAgreementPdfBase64: 'cGRm' })).status, 400);
    assert.equal((await call('paper.contract', exact)).status, 404);
    assert.equal((await call('contract.keep_paper', { jobId: exact.jobId })).status, 501);
    assert.equal((await call('contract.record_signed', { jobId: exact.jobId })).status, 501);
    assert.equal((await call('draws.issue_draw', { jobId: exact.jobId })).status, 501);
    assert.equal(h.store.approvedSources.revision(), 1);
  } finally {
    h.close();
  }
});
