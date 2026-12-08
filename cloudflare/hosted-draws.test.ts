import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildHistoryBook } from '../src/draws/history-transfer.ts';
import type { DrawBook } from '../src/draws/model.ts';
import { bookFromEstimate, chargeIdFor } from '../server/draws-workflow.ts';
import { createJobStore } from '../server/job-store.ts';
import { hashBytes } from '../server/job-store-types.ts';
import { httpStatus, runOperation } from '../server/operations.ts';
import type { AuthVerifyOptions } from './auth.ts';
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
import { createHostedWorkspaceStore, type HostedWorkspaceStore } from './workspace-store.ts';

function createNodeSqliteStorage(dbPath: string): { storage: TransactionalStorageLike; close: () => void } {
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
  return { storage, close: () => db.close() };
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
    seed(key: string, bytes: Uint8Array) {
      seq += 1;
      objects.set(key, { bytes: new Uint8Array(bytes), etag: `"seed-${seq}"`, contentType: 'application/pdf' });
    },
  };
}

function createFontAssets(): { assets: AssetFetcher; fetches: string[] } {
  const fetches: string[] = [];
  const assets: AssetFetcher = {
    async fetch(request) {
      const url = new URL(typeof request === 'string' ? request : request.url);
      if (url.pathname.startsWith(`${PAPER_FONT_ASSET_PREFIX}/`)) {
        const fileName = decodeURIComponent(url.pathname.slice(PAPER_FONT_ASSET_PREFIX.length + 1));
        fetches.push(fileName);
        const bytes = readFileSync(new URL(`../src/documents/fonts/${fileName}`, import.meta.url));
        return new Response(bytes, { status: 200, headers: { 'content-type': 'font/ttf' } });
      }
      return new Response('<!doctype html><title>Diligent Projects</title>', { status: 200, headers: { 'content-type': 'text/html' } });
    },
  };
  return { assets, fetches };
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
  const teamDomain = 'https://synthetic-draws.cloudflareaccess.com';
  const aud = 'synthetic-draws-aud';
  const key = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pub = { ...(await crypto.subtle.exportKey('jwk', key.publicKey)), kid: 'draws-kid-1', alg: 'RS256', use: 'sig' };
  const fetcher: typeof fetch = async (input) => {
    assert.equal(String(input), `${teamDomain}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [pub] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const nowMs = Date.UTC(2027, 0, 16, 3, 30, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const ownerJwt = await signRs256Jwt(key.privateKey, 'draws-kid-1', {
    iss: teamDomain,
    aud: [aud],
    email: 'owner@synthetic.example',
    sub: 'owner-1',
    iat: nowSec - 60,
    exp: nowSec + 600,
  });
  const nonOwnerJwt = await signRs256Jwt(key.privateKey, 'draws-kid-1', {
    iss: teamDomain,
    aud: [aud],
    email: 'guest@synthetic.example',
    sub: 'guest-1',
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
    r2?: ReturnType<typeof createMemoryR2>;
    assets?: AssetFetcher;
    now?: () => string;
    timeZone?: string;
    workspaceId?: string;
  } = {},
) {
  const workspaceId = options.workspaceId ?? 'synthetic-draws';
  const sqlite = createNodeSqliteStorage(dbPath);
  const store = createHostedWorkspaceStore(sqlite.storage, workspaceId);
  const r2 = options.r2 ?? createMemoryR2();
  const fontAssets = options.assets ? { assets: options.assets, fetches: [] as string[] } : createFontAssets();
  const getNow = options.now ?? (() => '2027-01-16T03:30:00.000Z');
  let activeTimeZone = options.timeZone;

  const env: HostedEnv = {
    ASSETS: fontAssets.assets,
    PROJECTS_WORKSPACE: {
      idFromName: (name) => name,
      get: () => ({
        fetch: (request) =>
          handleWorkspaceApiRequest(store, r2.bucket, workspaceId, request instanceof Request ? request : new Request(request), {
            now: getNow,
            assets: fontAssets.assets,
            timeZone: activeTimeZone,
          }),
      }),
      getByName: () => ({
        fetch: (request) =>
          handleWorkspaceApiRequest(store, r2.bucket, workspaceId, request instanceof Request ? request : new Request(request), {
            now: getNow,
            assets: fontAssets.assets,
            timeZone: activeTimeZone,
          }),
      }),
    },
    PROJECTS_FILES: r2.bucket,
    WORKSPACE_ID: workspaceId,
    ...(activeTimeZone !== undefined ? { WORKSPACE_TIMEZONE: activeTimeZone } : {}),
    ...authOverrides,
  };

  return {
    env,
    store,
    r2,
    fontFetches: fontAssets.fetches,
    setTimeZone: (tz: string | undefined) => {
      activeTimeZone = tz;
      env.WORKSPACE_TIMEZONE = tz;
    },
    close: sqlite.close,
  };
}

async function postOp(
  env: HostedEnv,
  authOptions: AuthVerifyOptions,
  operation: string,
  input: Record<string, unknown>,
  options: { jwt?: string; origin?: string; actor?: { kind: 'person' | 'agent'; label?: string } } = {},
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    origin: options.origin ?? 'https://projects.synthetic.test',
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

async function seedWorkspaceSetup(
  call: (op: string, input: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>,
  prefix = 'setup',
) {
  const settings = await call('billing.update_settings', {
    baseRevision: 1,
    requestId: `${prefix}-biz`,
    business: {
      name: 'Alder & Pine Builders LLC',
      address: '214 Synthetic Harbor Rd, Tacoma, WA 98402',
      phone: '253-555-0148',
      email: 'office@alderpine.synthetic.example',
      signerName: 'Morgan Vance',
      signerTitle: 'Managing Member',
    },
  });
  assert.equal(settings.status, 200, `seed billing.update_settings failed: ${JSON.stringify(settings)}`);

  const wording = await call('documents.load_wording', {
    baseRevision: 1,
    requestId: `${prefix}-terms`,
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic Approved Terms v1',
      sample: false,
      papers: {
        'contract.terms': {
          body: 'Synthetic approved terms for {business} and {customer} at {jobSite}, accepted {acceptedDate} with contingency {contingency}.',
        },
      },
    },
  });
  assert.equal(wording.status, 200, `seed documents.load_wording failed: ${JSON.stringify(wording)}`);
}

async function seedPricedJob(
  call: (op: string, input: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>,
  jobId: string,
  options: { customerName?: string; siteLabel?: string; lineName?: string; startSchedule?: boolean } = {},
) {
  assert.equal((await call('job.create', {
    jobId,
    customerName: options.customerName ?? 'Synthetic Owner LLC',
    siteLabel: options.siteLabel ?? '410 Cedar Lane',
  })).status, 200);

  const started = await call('estimate.start', { jobId, baseRevision: 1, requestId: `${jobId}-start` });
  assert.equal(started.status, 200);
  const draft = ((started.body.result as { snapshot: { draft: { lines: Array<{ lineId: string }> } } }).snapshot).draft;
  const lines = draft.lines;
  assert.ok(lines.length >= 2, 'starter estimate should have at least 2 lines');

  // Remove any extra starter lines beyond the first 2 so we have a compact, deterministic 2-line estimate.
  let rev = 2;
  for (let i = 2; i < lines.length; i += 1) {
    rev += 1;
    assert.equal((await call('estimate.remove_line', {
      jobId,
      baseRevision: rev - 1,
      requestId: `${jobId}-rm-${i}`,
      lineId: lines[i]!.lineId,
    })).status, 200);
  }
  const lineA = lines[0]!.lineId;
  const lineB = lines[1]!.lineId;

  rev += 1;
  assert.equal((await call('estimate.set_tax_rate', {
    jobId,
    baseRevision: rev - 1,
    requestId: `${jobId}-tax`,
    taxRateBps: 950,
  })).status, 200);

  rev += 1;
  assert.equal((await call('estimate.set_quantity', {
    jobId,
    baseRevision: rev - 1,
    requestId: `${jobId}-qty-a`,
    lineId: lineA,
    quantity: 10,
  })).status, 200);

  rev += 1;
  assert.equal((await call('estimate.set_manual_cost', {
    jobId,
    baseRevision: rev - 1,
    requestId: `${jobId}-cost-a`,
    lineId: lineA,
    manualCostCents: 100_000,
  })).status, 200);

  if (options.lineName) {
    rev += 1;
    assert.equal((await call('estimate.rename_line', {
      jobId,
      baseRevision: rev - 1,
      requestId: `${jobId}-rename-a`,
      lineId: lineA,
      name: options.lineName,
    })).status, 200);
  }

  rev += 1;
  assert.equal((await call('estimate.set_quantity', {
    jobId,
    baseRevision: rev - 1,
    requestId: `${jobId}-qty-b`,
    lineId: lineB,
    quantity: 5,
  })).status, 200);

  rev += 1;
  assert.equal((await call('estimate.set_manual_cost', {
    jobId,
    baseRevision: rev - 1,
    requestId: `${jobId}-cost-b`,
    lineId: lineB,
    manualCostCents: 60_000,
  })).status, 200);

  rev += 1;
  assert.equal((await call('estimate.set_taxable', {
    jobId,
    baseRevision: rev - 1,
    requestId: `${jobId}-tax-b`,
    lineIds: [lineB],
    taxable: false,
  })).status, 200);

  // Remove any empty categories/items left after pruning starter lines so every regular item is priced.
  const estRead = await call('job.read', { jobId });
  assert.equal(estRead.status, 200);
  const fullDraft = (estRead.body.result as {
    snapshot: {
      draft: {
        categories: Array<{ categoryId: string }>;
        items: Array<{ itemId: string; categoryId: string }>;
        lines: Array<{ itemId: string }>;
      };
    };
  }).snapshot.draft;
  const usedItems = new Set(fullDraft.lines.map((l) => l.itemId));
  for (const item of fullDraft.items) {
    if (!usedItems.has(item.itemId)) {
      rev += 1;
      assert.equal((await call('estimate.remove_item', {
        jobId,
        baseRevision: rev - 1,
        requestId: `${jobId}-rmi-${item.itemId}`,
        itemId: item.itemId,
      })).status, 200);
    }
  }
  const estRead2 = await call('job.read', { jobId });
  const remainingCats = new Set(
    (estRead2.body.result as { snapshot: { draft: { items: Array<{ categoryId: string }> } } }).snapshot.draft.items.map((i) => i.categoryId),
  );
  for (const cat of fullDraft.categories) {
    if (!remainingCats.has(cat.categoryId)) {
      rev += 1;
      assert.equal((await call('estimate.remove_category', {
        jobId,
        baseRevision: rev - 1,
        requestId: `${jobId}-rmc-${cat.categoryId}`,
        categoryId: cat.categoryId,
      })).status, 200);
    }
  }

  if (options.startSchedule) {
    assert.equal((await call('schedule.start', {
      jobId,
      requestId: `${jobId}-sched-start`,
      anchorDate: '2027-04-05',
    })).status, 200);
  }

  return { revision: rev, lineA, lineB };
}

test('hosted vs local parity: accept Estimate with frozen proposal PDF, create/edit/reopen/print working Draw, read-only adjacent screens, fallback fonts, and cold SQLite reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-draws-parity-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const localDir = join(dir, 'local');
  const access = await createAccessFixture();
  const clock = '2027-01-16T20:00:00.000Z'; // 2027-01-16 12:00 PST (same date in UTC and Pacific for parity)
  const now = () => clock;
  const today = () => workspaceBusinessDate(clock, 'America/Los_Angeles');
  const actor = { kind: 'person' as const };

  const localStore = createJobStore(localDir);
  const harness = createHarness(dbPath, access.env, { now, timeZone: 'America/Los_Angeles' });
  let harnessClosed = false;
  const closeHarness = () => {
    if (!harnessClosed) {
      harnessClosed = true;
      harness.close();
    }
  };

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
    const localAnswer = runOperation(localStore, op, input, actor, now, today);
    const localStatus = httpStatus(localAnswer);
    assert.equal(hosted.status, localStatus, `${op} HTTP status must match local (hosted=${JSON.stringify(hosted.body)}, local=${JSON.stringify(localAnswer)})`);
    // Local disk `estimate.accept` clears its transient `proposalPaperStaged` flag post-commit in `finishJobProposals`,
    // whereas hosted DO SQLite commits `kept_papers` + `draws_books` atomically without a pending stage marker.
    // JSON round-trip matches HTTP serialization (omitting undefined properties identically to the local HTTP listener).
    const rawExpected = op === 'estimate.accept' ? stripTransientStage(localAnswer as Record<string, unknown>) : localAnswer;
    const expected = JSON.parse(JSON.stringify(rawExpected)) as Record<string, unknown>;
    assert.deepEqual(hosted.body, expected, `${op} response body must match local identically`);
    return hosted;
  };

  try {
    await seedWorkspaceSetup(callBoth, 'parity-setup');
    const seeded = await seedPricedJob(callBoth, 'SYN-DRAW-1', { startSchedule: true });

    // 1. Working proposal PDF matches local byte-for-byte (SHA-256 + base64 + preview).
    const workingPaper = await callBoth('paper.estimate', { jobId: 'SYN-DRAW-1', preview: true });
    assert.equal(workingPaper.status, 200);
    const workingResult = workingPaper.body.result as { sha256: string; byteLength: number; bytesBase64: string; accepted: boolean };
    assert.equal(workingResult.accepted, false);
    assert.ok(workingResult.byteLength > 500);
    assert.equal(Buffer.from(workingResult.bytesBase64, 'base64').subarray(0, 5).toString('ascii'), '%PDF-');

    // 2. Accept Estimate with Cost-Plus line + funded Contingency + frozen dated Schedule + frozen proposal PDF.
    const accepted = await callBoth('estimate.accept', {
      jobId: 'SYN-DRAW-1',
      requestId: 'req-accept-1',
      estimateRevision: seeded.revision,
      contingencyCents: 25_000,
      pricing: 'fixed_price',
      costPlus: { lineIds: [seeded.lineB] },
    });
    assert.equal(accepted.status, 200);
    const acceptBook = (accepted.body.result as { book: DrawBook }).book;
    assert.equal(acceptBook.taxRateBps, 950);
    assert.equal(acceptBook.contingency.fundedCents, 25_000);
    assert.equal(acceptBook.acceptedPackets?.length, 1);
    const packetEntry = acceptBook.acceptedPackets![0]!;
    assert.ok(packetEntry.proposalPaper?.sha256);
    assert.ok(packetEntry.packet.datedSchedule && packetEntry.packet.datedSchedule.length > 0);
    assert.equal(acceptBook.lines.find((l) => l.lineId === seeded.lineA)?.pricing, 'fixed_price');
    assert.equal(acceptBook.lines.find((l) => l.lineId === seeded.lineB)?.pricing, 'cost_plus');

    // 3. Lock status + locked edits refused (409) + rename allowed.
    await callBoth('estimate.lock_status', { jobId: 'SYN-DRAW-1' });
    const lockedEdit = await callBoth('estimate.set_quantity', {
      jobId: 'SYN-DRAW-1',
      baseRevision: seeded.revision,
      requestId: 'req-locked-edit',
      lineId: seeded.lineA,
      quantity: 99,
    });
    assert.equal(lockedEdit.status, 409);
    const lockedRename = await callBoth('estimate.rename_line', {
      jobId: 'SYN-DRAW-1',
      baseRevision: seeded.revision,
      requestId: 'req-locked-rename',
      lineId: seeded.lineA,
      name: 'Renamed After Accept',
    });
    assert.equal(lockedRename.status, 200);

    // 4. Kept frozen proposal PDF matches local byte-for-byte across default, revision, packetDigest, and readOnly reads.
    const keptDefault = await callBoth('paper.estimate', { jobId: 'SYN-DRAW-1', preview: true });
    const keptByDigest = await callBoth('paper.estimate', {
      jobId: 'SYN-DRAW-1',
      packetDigest: packetEntry.packet.digest,
      readOnly: true,
      preview: true,
    });
    assert.equal((keptDefault.body.result as { sha256: string }).sha256, packetEntry.proposalPaper!.sha256);
    assert.equal((keptByDigest.body.result as { sha256: string }).sha256, packetEntry.proposalPaper!.sha256);

    // 5. Adjacent settings, wording, and contract screens match local persisted state cleanly.
    await callBoth('billing.get_settings', {});
    await callBoth('documents.wording_status', {});
    const loadedTerms = await callBoth('documents.read_wording', { paper: 'contract.terms' });
    assert.equal(loadedTerms.status, 200);
    const missingWording = await callBoth('documents.read_wording', { paper: 'draw.authorization' });
    assert.equal(missingWording.status, 404);
    await callBoth('contract.read', { jobId: 'SYN-DRAW-1' });

    // 6. Full working Draw lifecycle: create, edit, notes, cost/markup, suggestion, final flag, finish/reopen line, print working PDF, delete scratch draft.
    await callBoth('draws.get_book', { jobId: 'SYN-DRAW-1' });
    await callBoth('draws.history', { jobId: 'SYN-DRAW-1' });

    await callBoth('draws.create_draft', { jobId: 'SYN-DRAW-1', baseRevision: 1, requestId: 'req-d1', drawId: 'draft-1' });
    await callBoth('draws.get_draw', { jobId: 'SYN-DRAW-1', drawId: 'draft-1' });
    await callBoth('draws.set_line_amount', { jobId: 'SYN-DRAW-1', baseRevision: 2, requestId: 'req-amt', drawId: 'draft-1', lineId: seeded.lineA, currentCents: 25_000 });
    await callBoth('draws.apply_percent_complete', { jobId: 'SYN-DRAW-1', baseRevision: 3, requestId: 'req-pct', drawId: 'draft-1', lineId: seeded.lineA, percentCompleteBps: 5000 });
    await callBoth('draws.set_line_note', { jobId: 'SYN-DRAW-1', baseRevision: 4, requestId: 'req-note', drawId: 'draft-1', lineId: seeded.lineA, note: 'Synthetic framing progress note' });
    await callBoth('draws.set_manual_cost', { jobId: 'SYN-DRAW-1', baseRevision: 5, requestId: 'req-mcost', lineId: seeded.lineA, manualCostCents: 30_000 });
    await callBoth('draws.set_cost_override', { jobId: 'SYN-DRAW-1', baseRevision: 6, requestId: 'req-ocost', lineId: seeded.lineA, overrideCostCents: 40_000 });
    await callBoth('draws.set_markup', { jobId: 'SYN-DRAW-1', baseRevision: 7, requestId: 'req-mkp', lineId: seeded.lineA, markupBps: 2000 });
    await callBoth('draws.apply_suggestion', { jobId: 'SYN-DRAW-1', baseRevision: 8, requestId: 'req-sug', drawId: 'draft-1', lineId: seeded.lineA });
    await callBoth('draws.bill_remainder', { jobId: 'SYN-DRAW-1', baseRevision: 9, requestId: 'req-rem', drawId: 'draft-1', lineId: seeded.lineA });
    await callBoth('draws.set_line_amount', { jobId: 'SYN-DRAW-1', baseRevision: 10, requestId: 'req-part', drawId: 'draft-1', lineId: seeded.lineA, currentCents: 40_000 });
    await callBoth('draws.mark_draw_final', { jobId: 'SYN-DRAW-1', baseRevision: 11, requestId: 'req-fin1', drawId: 'draft-1', final: true });
    await callBoth('draws.mark_draw_final', { jobId: 'SYN-DRAW-1', baseRevision: 12, requestId: 'req-fin0', drawId: 'draft-1', final: false });

    // Fixed-price line finish quote -> finish_line -> reopen quote -> reopen_line.
    const finishQuote = await callBoth('draws.line_finish_quote', { jobId: 'SYN-DRAW-1', drawId: 'draft-1', lineId: seeded.lineA });
    const quoteData = (finishQuote.body.result as { data: { confirmedRevision: number; confirmedCents: number; action: string } }).data;
    assert.equal(quoteData.action, 'finish_line');
    assert.ok(quoteData.confirmedCents > 0);
    await callBoth('draws.finish_line', {
      jobId: 'SYN-DRAW-1',
      baseRevision: 13,
      requestId: 'req-finish-line',
      drawId: 'draft-1',
      lineId: seeded.lineA,
      confirmedRevision: quoteData.confirmedRevision,
      confirmedCents: quoteData.confirmedCents,
    });
    const reopenQuote = await callBoth('draws.line_finish_quote', { jobId: 'SYN-DRAW-1', drawId: 'draft-1', lineId: seeded.lineA });
    const reopenData = (reopenQuote.body.result as { data: { confirmedRevision: number; confirmedCents: number; action: string } }).data;
    assert.equal(reopenData.action, 'reopen_line');
    await callBoth('draws.reopen_line', {
      jobId: 'SYN-DRAW-1',
      baseRevision: 14,
      requestId: 'req-reopen-line',
      drawId: 'draft-1',
      lineId: seeded.lineA,
      confirmedRevision: reopenData.confirmedRevision,
      confirmedCents: reopenData.confirmedCents,
    });

    // Cost-Plus mark_line_done.
    await callBoth('draws.mark_line_done', { jobId: 'SYN-DRAW-1', baseRevision: 15, requestId: 'req-cp-done', lineId: seeded.lineB, done: true });

    // Working Draw sheet PDF matches local byte-for-byte!
    const drawPdf = await callBoth('paper.draw', { jobId: 'SYN-DRAW-1', drawId: 'draft-1' });
    assert.equal(drawPdf.status, 200);
    const drawPdfResult = drawPdf.body.result as { sha256: string; byteLength: number; bytesBase64: string };
    assert.ok(drawPdfResult.byteLength > 500);
    assert.equal(Buffer.from(drawPdfResult.bytesBase64, 'base64').subarray(0, 5).toString('ascii'), '%PDF-');

    // Create + delete a second scratch draft.
    await callBoth('draws.create_draft', { jobId: 'SYN-DRAW-1', baseRevision: 16, requestId: 'req-d2', drawId: 'draft-2' });
    await callBoth('draws.remove_draft', { jobId: 'SYN-DRAW-1', baseRevision: 17, requestId: 'req-rm-d2', drawId: 'draft-2' });
    await callBoth('draws.history', { jobId: 'SYN-DRAW-1' });

    // 7. Non-WinAnsi Latin-Extended character triggers lazy fallback font prefetch from ASSETS and matches local bytes identically.
    const unicodeSeed = await seedPricedJob(callBoth, 'SYN-UNI-1', { siteLabel: 'Łódź Synthetic Remodel' });
    const unicodeAccept = await callBoth('estimate.accept', {
      jobId: 'SYN-UNI-1',
      requestId: 'req-uni-accept',
      estimateRevision: unicodeSeed.revision,
    });
    assert.equal(unicodeAccept.status, 200);
    assert.ok(
      harness.fontFetches.some((file) => file.startsWith('ProjectsLatin-')),
      `expected Latin fallback font to be fetched lazily from ASSETS, got ${JSON.stringify(harness.fontFetches)}`,
    );
    await callBoth('paper.estimate', { jobId: 'SYN-UNI-1', preview: true });

    // Unsupported emoji fails cleanly with 422 proposal_text_unsupported before any R2 put or SQLite commit.
    const badUniSeed = await seedPricedJob(callBoth, 'SYN-BAD-UNI', { siteLabel: 'Deck \u{1F600} Emoji' });
    harness.r2.resetCounts();
    const badAccept = await callBoth('estimate.accept', {
      jobId: 'SYN-BAD-UNI',
      requestId: 'req-bad-uni',
      estimateRevision: badUniSeed.revision,
    });
    assert.equal(badAccept.status, 422);
    assert.equal((badAccept.body.error as { code: string }).code, 'proposal_text_unsupported');
    assert.equal(harness.r2.counts().puts, 0, 'unsupported proposal text must not write to R2');

    // 8. Cold SQLite reopen: close DB, open fresh HostedWorkspaceStore on same SQLite + R2, verify full durability.
    closeHarness();
    const reopened = createHarness(dbPath, access.env, { r2: harness.r2, now, timeZone: 'America/Los_Angeles' });
    try {
      const bookAfterRestart = await postOp(reopened.env, access.authOptions, 'draws.get_book', { jobId: 'SYN-DRAW-1' }, { jwt: access.ownerJwt });
      assert.equal(bookAfterRestart.status, 200);
      assert.equal((bookAfterRestart.body.result as { revision: number }).revision, 18);

      const keptAfterRestart = await postOp(reopened.env, access.authOptions, 'paper.estimate', { jobId: 'SYN-DRAW-1', preview: true }, { jwt: access.ownerJwt });
      assert.equal(keptAfterRestart.status, 200);
      assert.equal((keptAfterRestart.body.result as { sha256: string }).sha256, packetEntry.proposalPaper!.sha256);

      const drawPdfAfterRestart = await postOp(reopened.env, access.authOptions, 'paper.draw', { jobId: 'SYN-DRAW-1', drawId: 'draft-1' }, { jwt: access.ownerJwt });
      assert.equal(drawPdfAfterRestart.status, 200);
      assert.equal((drawPdfAfterRestart.body.result as { sha256: string }).sha256, drawPdfResult.sha256);
    } finally {
      reopened.close();
    }
  } finally {
    closeHarness();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('custody and failure matrix: transient R2 failure, missing/tampered blob, duplicate safe reuse, concurrent source/revision mutations, replay, and cross-job isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-draws-custody-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const access = await createAccessFixture();
  const clock = '2027-02-10T18:00:00.000Z';

  let putBehavior: ((key: string, bytes: Uint8Array) => Promise<R2ObjectLike | null | 'passthrough'>) | null = null;
  let getBehavior: ((key: string) => Promise<R2ObjectBodyLike | null | 'passthrough'>) | null = null;
  const r2 = createMemoryR2({
    onPut: async (key, bytes) => (putBehavior ? putBehavior(key, bytes) : 'passthrough'),
    onGet: async (key) => (getBehavior ? getBehavior(key) : 'passthrough'),
  });
  const harness = createHarness(dbPath, access.env, { r2, now: () => clock, timeZone: 'America/Los_Angeles' });
  const call = (op: string, input: Record<string, unknown>) => postOp(harness.env, access.authOptions, op, input, { jwt: access.ownerJwt });

  try {
    await seedWorkspaceSetup(call, 'custody-setup');
    // --- A. Transient R2 put failure -> 503 paper_not_saved, zero SQLite commit, retry succeeds ---
    const jobA = await seedPricedJob(call, 'SYN-CUST-A', { startSchedule: true });
    putBehavior = async () => { throw new Error('transient_r2_put_error'); };
    const failedPut = await call('estimate.accept', { jobId: 'SYN-CUST-A', requestId: 'req-accept-a', estimateRevision: jobA.revision });
    assert.equal(failedPut.status, 503);
    assert.equal((failedPut.body.error as { code: string }).code, 'paper_not_saved');
    assert.equal((await call('draws.get_book', { jobId: 'SYN-CUST-A' })).status, 409, 'no accepted half-write after failed R2 put');
    putBehavior = null;

    // --- B. Missing blob on readback after put -> 503 paper_not_saved, zero SQLite commit ---
    getBehavior = async () => null;
    const failedReadback = await call('estimate.accept', { jobId: 'SYN-CUST-A', requestId: 'req-accept-a', estimateRevision: jobA.revision });
    assert.equal(failedReadback.status, 503);
    assert.equal((failedReadback.body.error as { code: string }).code, 'paper_not_saved');
    assert.equal((await call('draws.get_book', { jobId: 'SYN-CUST-A' })).status, 409, 'no accepted half-write after missing readback');
    getBehavior = null;

    // --- C. Duplicate existing R2 blob with EXACT bytes (from B's surplus put!) -> safely reused & verified ---
    assert.equal(r2.objects.size, 1, 'surplus private blob from failed readback remained in R2 without live delete');
    const [surplusKey, surplusEntry] = [...r2.objects.entries()][0]!;
    const retriedOk = await call('estimate.accept', { jobId: 'SYN-CUST-A', requestId: 'req-accept-a', estimateRevision: jobA.revision });
    assert.equal(retriedOk.status, 200);
    assert.equal(r2.counts().deletes, 0, 'never performs live R2 deletion');
    const acceptedA = (retriedOk.body.result as { book: DrawBook }).book;
    const digestA = acceptedA.acceptedPackets![0]!.packet.digest;
    const shaA = acceptedA.acceptedPackets![0]!.proposalPaper!.sha256;
    assert.equal(surplusKey, `synthetic-draws/papers/${shaA}.pdf`);
    assert.equal(hashBytes(surplusEntry.bytes), shaA);

    // --- D. Replay returns original revision with ZERO fonts, ZERO R2 puts, ZERO R2 gets; reused requestId -> 409 ---
    r2.resetCounts();
    const fontCountBeforeReplay = harness.fontFetches.length;
    const replay = await call('estimate.accept', { jobId: 'SYN-CUST-A', requestId: 'req-accept-a', estimateRevision: jobA.revision });
    assert.equal(replay.status, 200);
    assert.equal((replay.body.result as { replayed: boolean }).replayed, true);
    assert.equal(r2.counts().puts, 0);
    assert.equal(r2.counts().gets, 0);
    assert.equal(harness.fontFetches.length, fontCountBeforeReplay);

    const reused = await call('estimate.accept', { jobId: 'SYN-CUST-A', requestId: 'req-accept-a', estimateRevision: jobA.revision, contingencyCents: 100 });
    assert.equal(reused.status, 409);
    assert.equal((reused.body.error as { code: string }).code, 'request_id_reused');
    assert.equal(r2.counts().puts, 0);

    // --- E. Tampered existing R2 blob at same key (byte substitution attempt) -> refused 503 paper_not_saved, zero commit ---
    const jobB = await seedPricedJob(call, 'SYN-CUST-B', { siteLabel: '412 Tamper Way' });
    // Seed a tampered blob at the exact key that Job B's proposal will write to by intercepting put once.
    putBehavior = async (key) => {
      r2.seed(key, new TextEncoder().encode('%PDF-1.4 TAMPERED BYTES'));
      return null; // Simulate conditional onlyIf returning null because tampered key existed.
    };
    const tamperedAccept = await call('estimate.accept', { jobId: 'SYN-CUST-B', requestId: 'req-accept-b', estimateRevision: jobB.revision });
    assert.equal(tamperedAccept.status, 503);
    assert.equal((tamperedAccept.body.error as { code: string }).code, 'paper_not_saved');
    assert.equal((await call('draws.get_book', { jobId: 'SYN-CUST-B' })).status, 409, 'tampered R2 blob must never commit acceptance');
    putBehavior = null;

    // --- F. Missing or corrupted R2 blob on kept paper.estimate read -> 500 paper_file_damaged ---
    const savedBytesA = new Uint8Array(r2.objects.get(surplusKey)!.bytes);
    r2.objects.set(surplusKey, { bytes: new TextEncoder().encode('%PDF-1.4 CORRUPTED'), etag: '"corrupt"' });
    const corruptRead = await call('paper.estimate', { jobId: 'SYN-CUST-A' });
    assert.equal(corruptRead.status, 500);
    assert.equal((corruptRead.body.error as { code: string }).code, 'paper_file_damaged');

    r2.objects.delete(surplusKey);
    const missingRead = await call('paper.estimate', { jobId: 'SYN-CUST-A' });
    assert.equal(missingRead.status, 500);
    assert.equal((missingRead.body.error as { code: string }).code, 'paper_file_damaged');
    // Restore valid bytes so cross-job checks below work.
    r2.seed(surplusKey, savedBytesA);

    // --- G. Concurrent source mutations between Phase 1 and Phase 3 ---
    // G1: Job revision bumped during Phase 2 R2 put -> Phase 3 refuses 409 estimate_revision_changed with zero commit.
    const jobC = await seedPricedJob(call, 'SYN-CUST-C', { startSchedule: true });
    let injected = false;
    putBehavior = async () => {
      if (!injected) {
        injected = true;
        const bump = await call('job.update_details', {
          jobId: 'SYN-CUST-C',
          baseRevision: jobC.revision,
          requestId: 'req-bump-c',
          customerName: 'Mutated Concurrently LLC',
        });
        assert.equal(bump.status, 200);
      }
      return 'passthrough';
    };
    const concurrentJob = await call('estimate.accept', { jobId: 'SYN-CUST-C', requestId: 'req-accept-c', estimateRevision: jobC.revision });
    assert.equal(concurrentJob.status, 409);
    assert.equal((concurrentJob.body.error as { code: string }).code, 'estimate_revision_changed');
    assert.equal((await call('draws.get_book', { jobId: 'SYN-CUST-C' })).status, 409, 'concurrent job edit must leave zero draws book');
    assert.equal(r2.counts().deletes, 0);
    putBehavior = null;

    // G2: Schedule revision bumped during Phase 2 R2 put -> Phase 3 refuses 409 estimate_revision_changed with zero commit.
    const schedRead = await call('schedule.read', { jobId: 'SYN-CUST-C' });
    const firstTaskId = (schedRead.body.result as { schedule: { tasks: Array<{ taskId: string }> } }).schedule.tasks[0]!.taskId;
    injected = false;
    putBehavior = async () => {
      if (!injected) {
        injected = true;
        const bumpSched = await call('schedule.task.duration', {
          jobId: 'SYN-CUST-C',
          baseRevision: 1,
          requestId: 'req-bump-sched-c',
          taskId: firstTaskId,
          durationDays: 9,
        });
        assert.equal(bumpSched.status, 200);
      }
      return 'passthrough';
    };
    const concurrentSched = await call('estimate.accept', { jobId: 'SYN-CUST-C', requestId: 'req-accept-c2', estimateRevision: jobC.revision + 1 });
    assert.equal(concurrentSched.status, 409);
    assert.equal((concurrentSched.body.error as { code: string }).code, 'estimate_revision_changed');
    assert.equal((await call('draws.get_book', { jobId: 'SYN-CUST-C' })).status, 409, 'concurrent schedule edit must leave zero draws book');
    putBehavior = null;

    // G3: Competing estimate.accept wins during Phase 2 R2 put -> Phase 3 refuses 409 book_exists cleanly.
    const jobD = await seedPricedJob(call, 'SYN-CUST-D', { siteLabel: '414 Competing Way' });
    injected = false;
    const winnerRef: { result: { status: number; body: Record<string, unknown> } | null } = { result: null };
    putBehavior = async () => {
      if (!injected) {
        injected = true;
        winnerRef.result = await call('estimate.accept', { jobId: 'SYN-CUST-D', requestId: 'req-winner-d', estimateRevision: jobD.revision });
      }
      return 'passthrough';
    };
    const loser = await call('estimate.accept', { jobId: 'SYN-CUST-D', requestId: 'req-loser-d', estimateRevision: jobD.revision });
    assert.equal(winnerRef.result?.status, 200, `winner failed: ${JSON.stringify(winnerRef.result)}`);
    assert.equal(loser.status, 409, `expected 409 book_exists, got ${loser.status}: ${JSON.stringify(loser.body)}`);
    assert.equal((loser.body.error as { code: string }).code, 'book_exists');
    putBehavior = null;

    // --- H. Replay drift check on working Draw edits + Cross-job isolation ---
    assert.equal((await call('draws.create_draft', { jobId: 'SYN-CUST-A', baseRevision: 1, requestId: 'req-a-d1', drawId: 'draw-a-1' })).status, 200);
    assert.equal((await call('draws.set_line_amount', { jobId: 'SYN-CUST-A', baseRevision: 2, requestId: 'req-a-amt1', drawId: 'draw-a-1', lineId: jobA.lineA, currentCents: 11_100 })).status, 200);
    assert.equal((await call('draws.set_line_amount', { jobId: 'SYN-CUST-A', baseRevision: 3, requestId: 'req-a-amt2', drawId: 'draw-a-1', lineId: jobA.lineA, currentCents: 22_200 })).status, 200);

    // Replaying req-a-amt1 returns revision 3's book (11_100), not revision 4's (22_200).
    const amtReplay = await call('draws.set_line_amount', { jobId: 'SYN-CUST-A', baseRevision: 2, requestId: 'req-a-amt1', drawId: 'draw-a-1', lineId: jobA.lineA, currentCents: 11_100 });
    assert.equal(amtReplay.status, 200);
    const replayRes = amtReplay.body.result as { replayed: boolean; revision: number; latestRevision: number; bookRevision: number; book: DrawBook };
    assert.equal(replayRes.replayed, true);
    assert.equal(replayRes.revision, 3);
    assert.equal(replayRes.bookRevision, 3);
    assert.equal(replayRes.latestRevision, 4);
    assert.equal(replayRes.book.draws[0]!.entries[0]!.currentCents, 11_100);

    // Wrong-job reads refused: Job A's packetDigest on Job D -> 404 paper_not_kept; Job A's drawId on Job D -> 404 unknown_draw.
    const wrongDigest = await call('paper.estimate', { jobId: 'SYN-CUST-D', packetDigest: digestA });
    assert.equal(wrongDigest.status, 404);
    assert.equal((wrongDigest.body.error as { code: string }).code, 'paper_not_kept');

    const wrongDraw = await call('draws.get_draw', { jobId: 'SYN-CUST-D', drawId: 'draw-a-1' });
    assert.equal(wrongDraw.status, 404);
    assert.equal((wrongDraw.body.error as { code: string }).code, 'unknown_draw');
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workspace IANA timezone (America/Los_Angeles): crosses UTC midnight and spring/fall DST, retains UTC timestamps, never rewrites historical dates, and fails closed on invalid zone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-draws-tz-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const access = await createAccessFixture();

  let currentClock = '2027-01-16T03:30:00.000Z'; // 2027-01-15 19:30 PST (UTC is Jan 16, Pacific is Jan 15)
  const harness = createHarness(dbPath, access.env, { now: () => currentClock, timeZone: 'America/Los_Angeles' });
  const call = (op: string, input: Record<string, unknown>) => postOp(harness.env, access.authOptions, op, input, { jwt: access.ownerJwt });

  try {
    await seedWorkspaceSetup(call, 'tz-setup');
    // 1. PST midnight crossing: 2027-01-16T03:30:00Z -> Pacific date 2027-01-15 ("Jan 15, 2027"), UTC timestamp preserved.
    const jobPst = await seedPricedJob(call, 'SYN-TZ-PST');
    const workingPst = await call('paper.estimate', { jobId: 'SYN-TZ-PST', preview: true });
    assert.equal(workingPst.status, 200);
    assert.equal((workingPst.body.result as { preview: { model: { date: string } } }).preview.model.date, 'Jan 15, 2027');

    const accPst = await call('estimate.accept', { jobId: 'SYN-TZ-PST', requestId: 'req-tz-pst', estimateRevision: jobPst.revision });
    assert.equal(accPst.status, 200);
    const pstBook = (accPst.body.result as { book: DrawBook }).book;
    assert.equal(pstBook.acceptedPackets![0]!.acceptedAt, '2027-01-16T03:30:00.000Z', 'UTC ISO timestamp retained');
    const keptPst = await call('paper.estimate', { jobId: 'SYN-TZ-PST', preview: true });
    const keptPstRes = keptPst.body.result as { sha256: string; preview: { model: { date: string } } };
    assert.equal(keptPstRes.preview.model.date, 'Jan 15, 2027', 'accepted proposal uses Pacific workday');

    // 2. Spring-forward DST (2027-03-14): 06:30Z on Mar 15 = 23:30 PDT on Mar 14; 07:30Z = 00:30 PDT on Mar 15.
    await seedPricedJob(call, 'SYN-TZ-SPR');
    currentClock = '2027-03-15T06:30:00.000Z';
    const beforeSpringMidnight = await call('paper.estimate', { jobId: 'SYN-TZ-SPR', preview: true });
    assert.equal((beforeSpringMidnight.body.result as { preview: { model: { date: string } } }).preview.model.date, 'Mar 14, 2027');

    currentClock = '2027-03-15T07:30:00.000Z';
    const afterSpringMidnight = await call('paper.estimate', { jobId: 'SYN-TZ-SPR', preview: true });
    assert.equal((afterSpringMidnight.body.result as { preview: { model: { date: string } } }).preview.model.date, 'Mar 15, 2027');

    // 3. Fall-back DST (2027-11-07): 07:30Z on Nov 8 = 23:30 PST on Nov 7; 08:30Z = 00:30 PST on Nov 8.
    currentClock = '2027-11-08T07:30:00.000Z';
    const beforeFallMidnight = await call('paper.estimate', { jobId: 'SYN-TZ-SPR', preview: true });
    assert.equal((beforeFallMidnight.body.result as { preview: { model: { date: string } } }).preview.model.date, 'Nov 7, 2027');

    currentClock = '2027-11-08T08:30:00.000Z';
    const afterFallMidnight = await call('paper.estimate', { jobId: 'SYN-TZ-SPR', preview: true });
    assert.equal((afterFallMidnight.body.result as { preview: { model: { date: string } } }).preview.model.date, 'Nov 8, 2027');

    // 4. Switching workspace timezone (America/New_York) changes working dates for new reads but NEVER rewrites historical accepted dates/digests.
    harness.setTimeZone('America/New_York');
    currentClock = '2027-01-16T04:30:00.000Z'; // 23:30 EST on Jan 15 in NY
    const workingNy = await call('paper.estimate', { jobId: 'SYN-TZ-SPR', preview: true });
    assert.equal((workingNy.body.result as { preview: { model: { date: string } } }).preview.model.date, 'Jan 15, 2027');
    currentClock = '2027-01-16T05:30:00.000Z'; // 00:30 EST on Jan 16 in NY
    const workingNyNext = await call('paper.estimate', { jobId: 'SYN-TZ-SPR', preview: true });
    assert.equal((workingNyNext.body.result as { preview: { model: { date: string } } }).preview.model.date, 'Jan 16, 2027');

    const historicalRead = await call('paper.estimate', { jobId: 'SYN-TZ-PST', preview: true });
    assert.equal((historicalRead.body.result as { preview: { model: { date: string } } }).preview.model.date, 'Jan 15, 2027');
    assert.equal((historicalRead.body.result as { sha256: string }).sha256, keptPstRes.sha256);

    // 5. Invalid WORKSPACE_TIMEZONE fails closed with 500 invalid_workspace_timezone.
    harness.setTimeZone('Mars/Olympus_Mons');
    const badTz = await call('job.list', {});
    assert.equal(badTz.status, 500);
    assert.equal((badTz.body.error as { code: string }).code, 'invalid_workspace_timezone');
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('held synthetic fixtures (named carriedDraftId and carriedDraftId: null): held amounts, originals, scratch drafts, and Packet refusal stay intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-draws-held-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const access = await createAccessFixture();
  const clock = '2027-03-01T18:00:00.000Z';
  const harness = createHarness(dbPath, access.env, { now: () => clock, timeZone: 'America/Los_Angeles' });
  const call = (op: string, input: Record<string, unknown>) => postOp(harness.env, access.authOptions, op, input, { jwt: access.ownerJwt });

  const seedHeldFixture = async (store: HostedWorkspaceStore, jobId: string, withNamedDraft: boolean) => {
    const seeded = await seedPricedJob(call, jobId);
    const job = store.readJob(jobId)!;
    const { prices: _prices, ...baseBook } = bookFromEstimate(job, 10_000, 'fixed_price', new Set());
    const originalBytes = new TextEncoder().encode(`%PDF-1.4 synthetic filed original for ${jobId}`);
    const originalSha = hashBytes(originalBytes);
    const r2Key = `synthetic-draws/draws-files/${jobId}/${originalSha}`;
    harness.r2.seed(r2Key, originalBytes);
    store.commitDrawsFileRecord(jobId, originalSha, originalBytes.byteLength, r2Key, clock);

    const lineA = baseBook.lines.find((l) => l.lineId === seeded.lineA)!;
    const lineB = baseBook.lines.find((l) => l.lineId === seeded.lineB)!;

    const historyInput = {
      taxBasis: 'line_amounts_include_tax' as const,
      taxRateBps: baseBook.taxRateBps,
      sourceAcceptedOn: null,
      contingencyFundedCents: 10_000,
      lines: [
        { lineId: lineA.lineId, approvedCents: lineA.approvedCents },
        { lineId: lineB.lineId, approvedCents: lineB.approvedCents },
      ],
      changeOrders: [],
      draws: [
        {
          drawId: 'draw-1',
          drawNumber: 1,
          submittedOn: '2027-01-10',
          original: {
            fileName: `${jobId}-draw-1.pdf`,
            mediaType: 'application/pdf',
            byteLength: originalBytes.byteLength,
            sha256: originalSha,
          },
          entries: [{ lineId: lineA.lineId, currentCents: 10_000 }],
          contingencyRows: [],
          customerChargeCents: 10_000,
          subtotalCents: null,
          taxCents: null,
          taxRateBps: null,
          changeOrderIdsThen: [],
          contingencyFundedThen: 10_000,
          earlierVersions: [],
        },
        {
          drawId: 'draw-2',
          drawNumber: 2,
          submittedOn: '2027-02-10',
          original: { unavailable: true as const, sourceRevision: 'rev-2', evidence: 'Synthetic missing source PDF' },
          entries: [{ lineId: lineB.lineId, currentCents: 5_000 }],
          contingencyRows: [],
          customerChargeCents: 5_000,
          subtotalCents: null,
          taxCents: null,
          taxRateBps: null,
          changeOrderIdsThen: [],
          contingencyFundedThen: 10_000,
          earlierVersions: [],
        },
      ],
      // Held draft pushes lineA past its approved limit so held amount & carriedDraftId are exercised.
      draft: withNamedDraft
        ? {
            drawId: 'draw-4',
            entries: [{ lineId: lineA.lineId, currentCents: lineA.approvedCents + 500 }],
            contingencyRows: [],
          }
        : null,
    };

    const built = buildHistoryBook(historyInput, {
      jobId,
      estimateRevision: job.revision,
      base: baseBook,
      requestId: `seed-held-${jobId}`,
      at: clock,
      actor: { kind: 'person' },
      today: '2027-03-01',
      stored: (sha) => (sha === originalSha ? originalBytes.byteLength : null),
      chargeIdFor: (drawId) => chargeIdFor(jobId, drawId),
    });
    const created = store.draws.create(
      jobId,
      { requestId: `seed-held-${jobId}`, contentHash: `hash-${jobId}`, meta: { actor: { kind: 'person' }, operation: 'draws.import_history', at: clock } },
      () => ({ book: built.book, data: null }),
    );
    assert.equal(created.status, 'accepted');
    return { lineA: lineA.lineId, lineB: lineB.lineId, originalSha, originalBytes };
  };

  try {
    // 1. Named carriedDraftId fixture ('draw-4')
    const named = await seedHeldFixture(harness.store, 'SYN-HELD-NAMED', true);
    const namedBookRes = await call('draws.get_book', { jobId: 'SYN-HELD-NAMED' });
    assert.equal(namedBookRes.status, 200);
    const namedData = (namedBookRes.body.result as { data: { book: DrawBook; heldHistory?: unknown } }).data;
    assert.equal(namedData.book.transfer?.carriedDraftId, 'draw-4');
    assert.ok(namedData.heldHistory);
    const namedDrawRes = await call('draws.get_draw', { jobId: 'SYN-HELD-NAMED', drawId: 'draw-4' });
    assert.equal(namedDrawRes.status, 200);
    assert.deepEqual((namedDrawRes.body.result as { data: { wholeJob: unknown } }).data.wholeJob, {
      approvedCents: null,
      finalCents: null,
      differenceCents: null,
      leftCents: null,
    });

    // Held draw packet refuses 422 carried_billing_held BEFORE fetching fonts.
    const fontCountBefore = harness.fontFetches.length;
    const heldPacket = await call('paper.draw', { jobId: 'SYN-HELD-NAMED', drawId: 'draw-4' });
    assert.equal(heldPacket.status, 422);
    assert.equal((heldPacket.body.error as { code: string }).code, 'carried_billing_held');
    assert.equal(harness.fontFetches.length, fontCountBefore, 'held packet refusal must not fetch fonts');

    // Removing carriedDraftId and re-accepting are refused.
    assert.equal((await call('draws.remove_draft', { jobId: 'SYN-HELD-NAMED', baseRevision: 1, requestId: 'rm-held', drawId: 'draw-4' })).status, 422);
    assert.equal((await call('estimate.accept', { jobId: 'SYN-HELD-NAMED', requestId: 'acc-held' })).status, 422);
    assert.equal((await call('draws.mark_line_done', { jobId: 'SYN-HELD-NAMED', baseRevision: 1, requestId: 'done-held', lineId: named.lineB, done: true })).status, 422);

    // Setting a note on the carried draft works, and a separate scratch draft can be created, edited, refused for Packet, and removed.
    assert.equal((await call('draws.set_line_note', { jobId: 'SYN-HELD-NAMED', baseRevision: 1, requestId: 'note-held', drawId: 'draw-4', lineId: named.lineA, note: 'Held note OK' })).status, 200);
    assert.equal((await call('draws.create_draft', { jobId: 'SYN-HELD-NAMED', baseRevision: 2, requestId: 'scratch-c1', drawId: 'scratch-1' })).status, 200);
    assert.equal((await call('draws.set_line_amount', { jobId: 'SYN-HELD-NAMED', baseRevision: 3, requestId: 'scratch-a1', drawId: 'scratch-1', lineId: named.lineB, currentCents: 1_000 })).status, 200);
    assert.equal((await call('paper.draw', { jobId: 'SYN-HELD-NAMED', drawId: 'scratch-1' })).status, 422);
    assert.equal((await call('draws.remove_draft', { jobId: 'SYN-HELD-NAMED', baseRevision: 4, requestId: 'scratch-rm1', drawId: 'scratch-1' })).status, 200);

    // Filed original read verifies R2 bytes; unavailable original returns 404 history_original_unavailable.
    const origOk = await call('draws.read_history_original', { jobId: 'SYN-HELD-NAMED', drawId: 'draw-1' });
    assert.equal(origOk.status, 200);
    assert.equal((origOk.body.result as { data: { sha256: string; bytesBase64: string } }).data.sha256, named.originalSha);
    assert.equal((origOk.body.result as { data: { bytesBase64: string } }).data.bytesBase64, Buffer.from(named.originalBytes).toString('base64'));

    const origUnavailable = await call('draws.read_history_original', { jobId: 'SYN-HELD-NAMED', drawId: 'draw-2' });
    assert.equal(origUnavailable.status, 404);
    assert.equal((origUnavailable.body.error as { code: string }).code, 'history_original_unavailable');

    // 2. Null carriedDraftId fixture (carriedDraftId: null)
    const nullHeld = await seedHeldFixture(harness.store, 'SYN-HELD-NULL', false);
    const nullBookRes = await call('draws.get_book', { jobId: 'SYN-HELD-NULL' });
    assert.equal(nullBookRes.status, 200);
    assert.equal((nullBookRes.body.result as { data: { book: DrawBook } }).data.book.transfer?.carriedDraftId, null);

    // Scratch draft create, edit, Packet refusal, and delete all work cleanly on carriedDraftId: null books.
    assert.equal((await call('draws.create_draft', { jobId: 'SYN-HELD-NULL', baseRevision: 1, requestId: 'null-sc-c', drawId: 'scratch-null' })).status, 200);
    assert.equal((await call('draws.set_line_amount', { jobId: 'SYN-HELD-NULL', baseRevision: 2, requestId: 'null-sc-a', drawId: 'scratch-null', lineId: nullHeld.lineB, currentCents: 2_000 })).status, 200);
    const nullPacket = await call('paper.draw', { jobId: 'SYN-HELD-NULL', drawId: 'scratch-null' });
    assert.equal(nullPacket.status, 422);
    assert.equal((nullPacket.body.error as { code: string }).code, 'carried_billing_held');
    assert.equal((await call('draws.remove_draft', { jobId: 'SYN-HELD-NULL', baseRevision: 3, requestId: 'null-sc-rm', drawId: 'scratch-null' })).status, 200);

    // Cross-job original read refused: SYN-HELD-NAMED's sha queried under SYN-HELD-NULL -> 404 unknown_document.
    const crossJobOrig = await call('draws.read_history_original', { jobId: 'SYN-HELD-NULL', drawId: 'draw-1', sha256: named.originalSha });
    assert.equal(crossJobOrig.status, 404);

    // Corrupted original in R2 -> 404 history_original_unavailable (reason: 'damaged').
    const namedR2Key = `synthetic-draws/draws-files/SYN-HELD-NAMED/${named.originalSha}`;
    harness.r2.seed(namedR2Key, new TextEncoder().encode('%PDF-1.4 CORRUPTED ORIGINAL'));
    const damagedOrig = await call('draws.read_history_original', { jobId: 'SYN-HELD-NAMED', drawId: 'draw-1' });
    assert.equal(damagedOrig.status, 404);
    assert.equal((damagedOrig.body.error as { code: string; details?: { reason?: string } }).code, 'history_original_unavailable');
    assert.equal((damagedOrig.body.error as { details?: { reason?: string } }).details?.reason, 'damaged');
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deferred routes stay closed (501 operation_not_hosted_yet) and auth/CSRF boundaries are preserved on hosted Draws and Paper routes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-draws-gates-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const access = await createAccessFixture();
  const harness = createHarness(dbPath, access.env);

  try {
    const deferredOps = [
      'draws.keep_history_original',
      'draws.check_history',
      'draws.import_history',
      'draws.issue_draw',
      'draws.finish_invoice',
      'draws.reopen_draw',
      'estimate.unlock',
      'estimate.set_owner_item',
      'draws.owner_item_quote',
      'draws.adjust_owner_item',
      'draws.register_bill',
      'draws.add_change_order',
      'draws.fund_contingency',
      'draws.record_customer_draw',
      'draws.reverse_customer_draw',
      'draws.rename_line',
      'draws.set_tax_rate',
      'billing.create_customer',
      'billing.create_invoice',
      'billing.issue_invoice',
      'contract.keep_paper',
      'contract.record_signed',
      'paper.contract',
      'paper.invoice',
      'paper.letterhead',
      'documents.form_status',
      'documents.load_form',
      'documents.template_status',
      'documents.load_contract_template',
      'documents.remove_contract_template',
      'backup.export',
      'device_edits.list',
    ];
    for (const op of deferredOps) {
      const res = await postOp(harness.env, access.authOptions, op, {}, { jwt: access.ownerJwt });
      assert.equal(res.status, 501, `${op} must remain closed with 501`);
      assert.equal((res.body.error as { code: string }).code, 'operation_not_hosted_yet');
    }

    // Auth & CSRF guards on hosted Draws, Paper, Settings, and Wording routes.
    for (const op of [
      'estimate.accept',
      'draws.create_draft',
      'paper.estimate',
      'paper.draw',
      'draws.read_history_original',
      'billing.update_settings',
      'billing.set_logo',
      'billing.remove_logo',
      'billing.read_logo',
      'documents.load_wording',
      'documents.remove_wording',
      'documents.update_settings',
    ]) {
      const noAuth = await postOp(harness.env, access.authOptions, op, {});
      assert.equal(noAuth.status, 401, `${op} requires Cloudflare Access JWT`);

      const wrongUser = await postOp(harness.env, access.authOptions, op, {}, { jwt: access.nonOwnerJwt });
      assert.equal(wrongUser.status, 403, `${op} rejects non-owner JWT`);

      const foreignOrigin = await postOp(harness.env, access.authOptions, op, {}, { jwt: access.ownerJwt, origin: 'https://evil.example' });
      assert.equal(foreignOrigin.status, 403, `${op} rejects foreign origin (CSRF)`);
      assert.equal(foreignOrigin.body.error, 'foreign_origin');
    }

    // Unconfigured Access fails closed with 503.
    const unconfiguredEnv: HostedEnv = { ...harness.env, CF_ACCESS_TEAM_DOMAIN: undefined, CF_ACCESS_AUD: undefined, OWNER_EMAILS: undefined };
    const noConfig = await postOp(unconfiguredEnv, access.authOptions, 'estimate.accept', {});
    assert.equal(noConfig.status, 503);
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hosted and local paper.draw render Han and Latin Extended working Draw packets identically via ASSETS fallback fonts and refuse unsupported Unicode with 422', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-draws-unicode-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const localDir = join(dir, 'local-store');
  const access = await createAccessFixture();
  const fixedNow = () => '2026-12-08T18:00:00.000Z';
  const fixedToday = () => '2026-12-08';
  const harness = createHarness(dbPath, access.env, { now: fixedNow });
  const localStore = createJobStore(localDir);

  try {
    const callBoth = async (operation: string, input: Record<string, unknown>) => {
      const hosted = await postOp(harness.env, access.authOptions, operation, input, { jwt: access.ownerJwt });
      const local = runOperation(localStore, operation, input, { kind: 'person' }, fixedNow, fixedToday, true);
      assert.equal(hosted.status, httpStatus(local), `${operation} status parity`);
      return { hosted, local };
    };

    await seedWorkspaceSetup(async (op, input) => (await callBoth(op, input)).hosted, 'uni-setup');
    const jobId = 'SYN-UNI-DRAW-1';
    const seeded = await seedPricedJob(
      async (op, input) => (await callBoth(op, input)).hosted,
      jobId,
      {
        customerName: 'Łukasz Dvořák',
        siteLabel: '松木屋頂 88 號 — Řezivo',
        lineName: '松木木材 Řezivo',
      },
    );
    const accepted = await callBoth('estimate.accept', {
      jobId, requestId: 'uni-accept', estimateRevision: seeded.revision, contingencyCents: null,
    });
    assert.equal(accepted.hosted.status, 200);
    assert.equal(accepted.local.ok, true);

    // Record frozen proposal digest before Draw edits to prove Proposal bytes stay untouched.
    const proposalBefore = await callBoth('paper.estimate', { jobId });
    assert.equal(proposalBefore.hosted.status, 200);
    assert.equal(proposalBefore.local.ok, true);
    const proposalShaBefore = (proposalBefore.hosted.body.result as { sha256: string }).sha256;
    assert.equal(proposalShaBefore, (proposalBefore.local as { ok: true; result: { sha256: string } }).result.sha256);

    const createdDraft = await callBoth('draws.create_draft', {
      jobId, baseRevision: 1, requestId: 'uni-draft', drawId: 'draft-uni',
    });
    assert.equal(createdDraft.hosted.status, 200);
    const amt = await callBoth('draws.set_line_amount', {
      jobId, baseRevision: 2, requestId: 'uni-amt', drawId: 'draft-uni', lineId: seeded.lineA, currentCents: 12_345,
    });
    assert.equal(amt.hosted.status, 200);
    const note = await callBoth('draws.set_line_note', {
      jobId, baseRevision: 3, requestId: 'uni-note', drawId: 'draft-uni', lineId: seeded.lineA,
      note: '木材與 Łukasz Dvořák Řezivo 檢查完成',
    });
    assert.equal(note.hosted.status, 200);

    // Render working Draw packet on both hosted Cloudflare Worker and local Node.
    harness.fontFetches.length = 0;
    const drawPdf = await callBoth('paper.draw', { jobId, drawId: 'draft-uni' });
    assert.equal(drawPdf.hosted.status, 200);
    assert.equal(drawPdf.local.ok, true);
    const hostedFile = drawPdf.hosted.body.result as { sha256: string; byteLength: number; bytesBase64: string };
    const localFile = (drawPdf.local as { ok: true; result: { sha256: string; byteLength: number; bytesBase64: string } }).result;
    assert.equal(hostedFile.sha256, localFile.sha256, 'hosted and local working Draw packet PDFs must be byte-identical');
    assert.equal(hostedFile.byteLength, localFile.byteLength);

    // Confirm embedded fallback fonts and ToUnicode mappings for Han + Latin Extended characters.
    const pdfLatin1 = Buffer.from(hostedFile.bytesBase64, 'base64').toString('latin1');
    for (const fontName of ['ProjectsLatin-Regular', 'ProjectsLatin-Bold', 'ProjectsHanCore-Regular', 'ProjectsHanCore-Bold', 'Helvetica']) {
      assert.ok(pdfLatin1.includes(`/BaseFont /${fontName}`), `missing /BaseFont /${fontName}`);
    }
    const toUnicodeCodes = new Set(
      Array.from(pdfLatin1.matchAll(/^<[\da-f]{4}>\s*<([\da-f]{4})>$/gim), (match) => Number.parseInt(match[1]!, 16)),
    );
    for (const ch of '松木屋頂號材與檢查完成ŁŘř') {
      assert.ok(toUnicodeCodes.has(ch.codePointAt(0)!), `ToUnicode missing ${ch}`);
    }
    // Verify fallback fonts were fetched from static ASSETS rather than bundled into the Worker.
    assert.ok(
      harness.fontFetches.some((path) => path.includes('ProjectsHanCore-Regular.ttf'))
      && harness.fontFetches.some((path) => path.includes('ProjectsLatin-Regular.ttf')),
      `expected Han and Latin fallback fonts to be loaded from ASSETS, got ${JSON.stringify(harness.fontFetches)}`,
    );

    // Unsupported Unicode scalar (emoji) in Draw line note fails cleanly with 422 draw_text_unsupported while keeping saved note intact.
    const badNote = await callBoth('draws.set_line_note', {
      jobId, baseRevision: 4, requestId: 'uni-bad-note', drawId: 'draft-uni', lineId: seeded.lineA,
      note: 'Blocked emoji 😀 still saved',
    });
    assert.equal(badNote.hosted.status, 200);
    assert.equal(badNote.local.ok, true);

    const refusedPdf = await callBoth('paper.draw', { jobId, drawId: 'draft-uni' });
    assert.equal(refusedPdf.hosted.status, 422);
    assert.equal((refusedPdf.hosted.body.error as { code: string }).code, 'draw_text_unsupported');
    assert.match((refusedPdf.hosted.body.error as { message: string }).message, /U\+1F600/);
    assert.match((refusedPdf.hosted.body.error as { message: string }).message, /source text is still saved/i);
    assert.equal(refusedPdf.local.ok, false);
    if (!refusedPdf.local.ok) {
      assert.equal(refusedPdf.local.error.code, 'draw_text_unsupported');
      assert.match(refusedPdf.local.error.message, /U\+1F600/);
    }

    // Saved Draw note, cents, and frozen Proposal PDF bytes remain intact.
    const bookAfter = await callBoth('draws.get_book', { jobId });
    assert.equal(bookAfter.hosted.status, 200);
    const drawAfter = (bookAfter.hosted.body.result as { data: { book: { draws: Array<{ drawId: string; entries: Array<{ lineId: string; currentCents: number; note?: string }> }> } } }).data.book.draws[0]!;
    assert.equal(drawAfter.entries.find((e) => e.lineId === seeded.lineA)?.currentCents, 12_345);
    assert.equal(drawAfter.entries.find((e) => e.lineId === seeded.lineA)?.note, 'Blocked emoji 😀 still saved');

    const proposalAfter = await callBoth('paper.estimate', { jobId });
    assert.equal((proposalAfter.hosted.body.result as { sha256: string }).sha256, proposalShaBefore);
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('merged local/hosted allowance disclosure preserves v1/v2 compatibility, frozen hashes, and sample refusal on explicit synthetic-preview workspace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-hosted-allowance-v1v2-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const localDir = join(dir, 'local-store');
  const access = await createAccessFixture();
  const fixedNow = () => '2026-12-08T18:00:00.000Z';
  const fixedToday = () => '2026-12-08';
  const harness = createHarness(dbPath, access.env, { now: fixedNow, workspaceId: 'synthetic-preview' });
  const localStore = createJobStore(localDir);

  try {
    const callBoth = async (operation: string, input: Record<string, unknown>) => {
      const hosted = await postOp(harness.env, access.authOptions, operation, input, { jwt: access.ownerJwt });
      const local = runOperation(localStore, operation, input, { kind: 'person' }, fixedNow, fixedToday, true);
      assert.equal(hosted.status, httpStatus(local), `${operation} status parity`);
      return { hosted, local };
    };

    const seedAllowanceJob = async (
      call: (op: string, input: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>,
      jobId: string,
      withAllowance: boolean,
    ) => {
      const imported = await call('estimate.import', {
        jobId,
        customerName: 'Synthetic Allowance Client',
        siteLabel: '100 Synthetic Oak Way',
        estimate: {
          defaultMarkupBps: 2000,
          taxRateBps: 850,
          categories: [{ categoryId: 'cat-1', code: '100', name: 'General Scope' }],
          items: [
            { itemId: 'itm-base', categoryId: 'cat-1', code: '100.1', name: 'Base Scope' },
            ...(withAllowance ? [{ itemId: 'itm-alw', categoryId: 'cat-1', code: '100.2', name: 'Synthetic Fixture Allowance', allowance: true }] : []),
          ],
          lines: [
            { lineId: 'ln-base', itemId: 'itm-base', name: 'Base work', unit: 'LS', quantityThousandths: 1000, unitCostCents: 200_000, markupBps: null, taxable: true },
            ...(withAllowance ? [{ lineId: 'ln-alw', itemId: 'itm-alw', name: 'Fixture Package', unit: 'LS', quantityThousandths: 1000, unitCostCents: 150_000, markupBps: 1500, taxable: true, allowance: true }] : []),
          ],
        },
      });
      assert.equal(imported.status, 200);
      return { revision: (imported.body.result as { revision: number }).revision };
    };

    // 1. Fresh defaults: working proposal read matches hosted byte-for-byte (v1).
    const jobV1 = 'SYN-ALW-V1';
    const seededV1 = await seedAllowanceJob(async (op, input) => (await callBoth(op, input)).hosted, jobV1, true);
    const workingV1 = await callBoth('paper.estimate', { jobId: jobV1, preview: true });
    assert.equal(workingV1.hosted.status, 200);
    const hostedWorkingV1 = workingV1.hosted.body.result as { sha256: string; preview: { model: { allowances?: { disclosure?: unknown } } } };
    const localWorkingV1 = (workingV1.local as { ok: true; result: typeof hostedWorkingV1 }).result;
    assert.equal(hostedWorkingV1.sha256, localWorkingV1.sha256);
    assert.equal(hostedWorkingV1.preview.model.allowances?.disclosure, undefined);
    assert.equal(localWorkingV1.preview.model.allowances?.disclosure, undefined);

    // 2. Accept v1 job on both local and hosted: identical frozen proposal SHA-256 and v1 disclosure.
    const acceptedV1 = await callBoth('estimate.accept', {
      jobId: jobV1,
      requestId: 'alw-v1-accept',
      estimateRevision: seededV1.revision,
    });
    assert.equal(acceptedV1.hosted.status, 200);
    const keptV1 = await callBoth('paper.estimate', { jobId: jobV1, preview: true });
    assert.equal(keptV1.hosted.status, 200);
    const hostedKeptV1 = keptV1.hosted.body.result as { sha256: string; preview: { model: { allowances?: { disclosure?: unknown } } } };
    const localKeptV1 = (keptV1.local as { ok: true; result: typeof hostedKeptV1 }).result;
    assert.equal(hostedKeptV1.sha256, localKeptV1.sha256);
    assert.equal(hostedKeptV1.preview.model.allowances?.disclosure, undefined);

    // Hosted wording status exposes unloaded proposal.allowance_disclosure matching local fresh defaults.
    const wordingStatus = await postOp(harness.env, access.authOptions, 'documents.wording_status', {}, { jwt: access.ownerJwt });
    assert.equal(wordingStatus.status, 200);
    const allowanceStatus = (wordingStatus.body.result as { papers: Record<string, { loaded: boolean }> }).papers['proposal.allowance_disclosure'];
    assert.equal(allowanceStatus?.loaded, false);

    // 3. Load approved v2 allowance disclosure on BOTH local and hosted: earlier v1 frozen hash stays untouched, new acceptance freezes identical v2 provenance and PDF bytes on both.
    const v2Body = 'Synthetic v2 allowance disclosure for merged local/hosted verification.';
    const loadedV2 = await callBoth('documents.load_wording', {
      baseRevision: 1,
      requestId: 'load-alw-v2',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic Approved Pack V2',
        sample: false,
        papers: { 'proposal.allowance_disclosure': { body: v2Body } },
      },
    });
    assert.equal(loadedV2.hosted.status, 200);
    assert.equal(loadedV2.local.ok, true);
    const wordingRev = (loadedV2.local as { ok: true; result: { revision: number } }).result.revision;

    // Earlier accepted v1 frozen proposal bytes stay identical on both local and hosted.
    const keptV1After = await callBoth('paper.estimate', { jobId: jobV1, preview: true });
    assert.equal((keptV1After.hosted.body.result as { sha256: string }).sha256, hostedKeptV1.sha256);
    assert.equal((keptV1After.local as { ok: true; result: { sha256: string } }).result.sha256, localKeptV1.sha256);

    const jobV2 = 'SYN-ALW-V2';
    const seededV2 = await seedAllowanceJob(async (op, input) => (await callBoth(op, input)).hosted, jobV2, true);
    const workingV2 = await callBoth('paper.estimate', { jobId: jobV2, preview: true });
    assert.equal(workingV2.hosted.status, 200);
    assert.equal(workingV2.local.ok, true);
    const workingV2HostedRes = workingV2.hosted.body.result as { sha256: string; preview: { model: { allowances?: { note: string; disclosure?: { version: number; paper: string } } } } };
    const workingV2LocalRes = (workingV2.local as { ok: true; result: typeof workingV2HostedRes }).result;
    assert.equal(workingV2HostedRes.preview.model.allowances?.disclosure?.version, 2);
    assert.equal(workingV2LocalRes.preview.model.allowances?.disclosure?.version, 2);
    assert.equal(workingV2HostedRes.preview.model.allowances?.note, v2Body);
    assert.equal(workingV2LocalRes.preview.model.allowances?.note, v2Body);
    assert.equal(workingV2HostedRes.sha256, workingV2LocalRes.sha256);

    const acceptedV2 = await callBoth('estimate.accept', {
      jobId: jobV2,
      requestId: 'alw-v2-accept',
      estimateRevision: seededV2.revision,
    });
    assert.equal(acceptedV2.hosted.status, 200);
    assert.equal(acceptedV2.local.ok, true);

    const keptV2 = await callBoth('paper.estimate', { jobId: jobV2, preview: true });
    assert.equal(keptV2.hosted.status, 200);
    assert.equal(keptV2.local.ok, true);
    const hostedV2Res = keptV2.hosted.body.result as { sha256: string; preview: { model: { allowances?: { note: string; disclosure?: { version: number; paper: string; sha256: string; wordingSha256: string } } } } };
    const localV2Res = (keptV2.local as { ok: true; result: typeof hostedV2Res }).result;
    assert.equal(hostedV2Res.preview.model.allowances?.disclosure?.version, 2);
    assert.equal(hostedV2Res.preview.model.allowances?.disclosure?.paper, 'proposal.allowance_disclosure');
    assert.equal(hostedV2Res.preview.model.allowances?.note, v2Body);
    assert.equal(hostedV2Res.sha256, localV2Res.sha256);
    assert.deepEqual(hostedV2Res.preview.model.allowances?.disclosure, localV2Res.preview.model.allowances?.disclosure);

    // 4. Sample allowance disclosure blocks acceptance on BOTH local and hosted for allowance jobs with 422 wording_is_sample while non-allowance jobs accept cleanly.
    const loadedSample = await callBoth('documents.load_wording', {
      baseRevision: wordingRev,
      requestId: 'load-alw-sample',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic Sample Pack',
        sample: true,
        papers: { 'proposal.allowance_disclosure': { body: 'Synthetic sample allowance wording.' } },
      },
    });
    assert.equal(loadedSample.hosted.status, 200);
    assert.equal(loadedSample.local.ok, true);

    const sampleAlw = await seedAllowanceJob(async (op, input) => (await callBoth(op, input)).hosted, 'SYN-ALW-SAMPLE', true);
    const refusedSample = await callBoth('estimate.accept', {
      jobId: 'SYN-ALW-SAMPLE',
      requestId: 'alw-sample-refuse',
      estimateRevision: sampleAlw.revision,
    });
    assert.equal(refusedSample.hosted.status, 422);
    assert.equal((refusedSample.hosted.body.error as { code: string }).code, 'wording_is_sample');
    assert.equal(refusedSample.local.ok, false);
    if (!refusedSample.local.ok) assert.equal(refusedSample.local.error.code, 'wording_is_sample');

    const noAlw = await seedAllowanceJob(async (op, input) => (await callBoth(op, input)).hosted, 'SYN-NO-ALW', false);
    const acceptedNoAlw = await callBoth('estimate.accept', {
      jobId: 'SYN-NO-ALW',
      requestId: 'no-alw-accept',
      estimateRevision: noAlw.revision,
    });
    assert.equal(acceptedNoAlw.hosted.status, 200);
    assert.equal(acceptedNoAlw.local.ok, true);
  } finally {
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
