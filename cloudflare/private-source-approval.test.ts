/**
 * One exact private Contract source approval from protected server configuration: strict parsing, independent
 * intake and render authority, exact-tuple admission, replay and fault behavior, historical scope, and the
 * read-only working Contract gate. Invented artifacts and identities only.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { synthesizeConverterPayload } from '../checks/contract-converter-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { syntheticUnrelatedPdf, syntheticZeroAllowanceInputs } from '../checks/contract-template-fixture.ts';
import { hostedSourceFixture } from '../checks/hosted-approved-source-fixture.ts';
import { resolveContractPreviewFields } from '../server/contract-preview-core.ts';
import { hashBytes } from '../server/job-store-types.ts';
import { noticeToCustomerForm } from '../src/documents/notice-form.ts';
import { originalTemplatePinDigest } from '../src/documents/original-contract-template.ts';
import type { ProposalPaperDocument } from '../src/documents/proposal-paper.ts';
import type { CustodyPolicy } from './approved-source-custody.ts';
import type { AuthVerifyOptions } from './auth.ts';
import type { HostedContractConverter } from './hosted-contract-preview.ts';
import {
  intakeOpen, maxPrivateSourceApprovalBytes, noticeDescriptorFingerprint, parsePrivateSourceApproval,
  privateSourceApprovalSchema, renderOpen, resolvePrivateSourceApproval,
} from './private-source-approval.ts';
import type { HostedEnv, R2BucketLike, R2ObjectBodyLike, SqlValue, TransactionalStorageLike } from './types.ts';
import { handleHostedFetch, handleWorkspaceApiRequest } from './workspace-handler.ts';
import { createHostedWorkspaceStore } from './workspace-store.ts';
import { workspaceBusinessDate } from './timezone.ts';

const workspaceId = 'acme-private-real';
const owner = 'owner@synthetic.example';
const secondOwner = 'second@synthetic.example';
const jobId = 'SYN-PRIVATE-JOB';
const loadTemplate = 'documents.load_contract_template';
const loadForm = 'documents.load_form';
const startMs = Date.UTC(2027, 2, 15, 19, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const hour = 3600_000;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function manifest(f: ReturnType<typeof hostedSourceFixture>, change: (value: Record<string, any>) => void = () => {}) {
  const value: Record<string, any> = {
    schema: privateSourceApprovalSchema,
    generation: 1,
    workspace: { id: workspaceId, class: 'real' },
    approval: { id: 'psa-invented-1', reference: 'Invented owner approval note A' },
    agreement: {
      templateId: f.template.templateId, edition: 'Invented 2027-01',
      docxSha256: f.template.pin.templateSha256, pinDigest: originalTemplatePinDigest(f.template.pin),
    },
    notice: {
      publisher: noticeToCustomerForm.publisher, form: noticeToCustomerForm.formNumber, edition: noticeToCustomerForm.revision,
      pdfSha256: sha(f.pdf), descriptor: noticeDescriptorFingerprint(),
    },
    intake: { submitter: owner, operations: [loadTemplate, loadForm], notBefore: iso(startMs - hour), notAfter: iso(startMs + 24 * hour) },
    render: { jobs: [jobId], notBefore: iso(startMs - hour), notAfter: iso(startMs + 72 * hour) },
  };
  change(value);
  return JSON.stringify(value);
}

function sqliteStorage(path: string) {
  const db = new DatabaseSync(path);
  const storage: TransactionalStorageLike = {
    sql: {
      exec(query: string, ...bindings: SqlValue[]) {
        const rows = db.prepare(query).all(...(bindings as never[])) as never[];
        return { toArray: () => rows, one: () => { assert.equal(rows.length, 1); return rows[0]!; } };
      },
    },
    transactionSync(closure) {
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
  return { db, storage };
}

function memoryR2() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string; meta?: Record<string, string> }>();
  const hooks: {
    beforePut?: (key: string) => Promise<void> | void;
    get?: (key: string) => Promise<R2ObjectBodyLike | null | 'passthrough'>;
  } = {};
  let puts = 0;
  const bucket: R2BucketLike = {
    async put(key, value, options) {
      puts += 1;
      await hooks.beforePut?.(key);
      if (options?.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      const bytes = new Uint8Array(value as Uint8Array);
      objects.set(key, { bytes, contentType: options?.httpMetadata?.contentType, meta: options?.customMetadata });
      return { key, size: bytes.byteLength, etag: `"${puts}"` };
    },
    async get(key) {
      const intercepted = await hooks.get?.(key);
      if (intercepted && intercepted !== 'passthrough') return intercepted;
      if (intercepted === null) return null;
      const entry = objects.get(key);
      return entry ? {
        key, size: entry.bytes.byteLength, etag: '"x"', httpMetadata: { contentType: entry.contentType }, customMetadata: entry.meta,
        arrayBuffer: async () => entry.bytes.slice().buffer as ArrayBuffer,
      } : null;
    },
    async head(key) {
      const entry = objects.get(key);
      return entry ? { key, size: entry.bytes.byteLength, etag: '"x"' } : null;
    },
    async delete() {
      assert.fail('custody never deletes objects');
    },
  };
  return { bucket, objects, hooks, puts: () => puts };
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

async function accessFixture() {
  const teamDomain = 'https://synthetic-private.cloudflareaccess.com';
  const aud = 'synthetic-private-aud';
  const key = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
  );
  const jwk = { ...(await crypto.subtle.exportKey('jwk', key.publicKey)), kid: 'private-kid', alg: 'RS256', use: 'sig' };
  async function sign(email: string) {
    const now = Math.floor(startMs / 1000);
    const input = `${b64url(Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'private-kid' })))}.${
      b64url(Buffer.from(JSON.stringify({ iss: teamDomain, aud: [aud], email, sub: email, iat: now - 60, exp: now + 7 * 24 * 3600 })))}`;
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(input));
    return `${input}.${b64url(new Uint8Array(signature))}`;
  }
  return {
    ownerJwt: await sign(owner), secondJwt: await sign(secondOwner), outsiderJwt: await sign('outsider@synthetic.example'),
    authOptions: {
      nowMs: startMs, jwksCache: new Map(),
      fetcher: (async () => Response.json({ keys: [jwk] })) as typeof fetch,
    } satisfies AuthVerifyOptions,
    env: { OWNER_EMAILS: `${owner},${secondOwner}`, CF_ACCESS_TEAM_DOMAIN: teamDomain, CF_ACCESS_AUD: aud },
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function harness(options: { dbPath?: string; r2?: ReturnType<typeof memoryR2>; workspace?: string } = {}) {
  const access = await accessFixture();
  const { db, storage } = sqliteStorage(options.dbPath ?? ':memory:');
  const workspace = options.workspace ?? workspaceId;
  const store = createHostedWorkspaceStore(storage, workspace);
  const r2 = options.r2 ?? memoryR2();
  const state: {
    approval?: string; policy?: CustodyPolicy; converter?: HostedContractConverter; nowMs: number;
  } = { nowMs: startMs };
  const fonts = {
    async fetch(request: Request | string) {
      const { readFileSync } = await import('node:fs');
      const url = new URL(typeof request === 'string' ? request : request.url);
      const name = decodeURIComponent(url.pathname.split('/').at(-1)!);
      return new Response(readFileSync(new URL(`../src/documents/fonts/${name}`, import.meta.url)), { headers: { 'content-type': 'font/ttf' } });
    },
  };
  const stub = {
    fetch: (request: Request | string) => handleWorkspaceApiRequest(store, r2.bucket, workspace, request as Request, {
      now: () => iso(state.nowMs), assets: fonts, timeZone: 'America/Los_Angeles',
      approvedSourcePolicy: state.policy, contractConverter: state.converter,
      privateApproval: () => resolvePrivateSourceApproval(state.approval, workspace),
    }),
  };
  const env: HostedEnv = {
    ASSETS: fonts, PROJECTS_FILES: r2.bucket, WORKSPACE_ID: workspace, WORKSPACE_TIMEZONE: 'America/Los_Angeles',
    PROJECTS_WORKSPACE: { idFromName: (name) => name, get: () => stub, getByName: () => stub },
    ...access.env,
  };
  async function call(operation: string, input: Record<string, unknown> = {}, auth: {
    jwt?: string | null; origin?: string; actor?: { kind: 'person' | 'agent'; label?: string }; headers?: Record<string, string>;
  } = {}) {
    const headers: Record<string, string> = {
      'content-type': 'application/json', origin: auth.origin ?? 'https://projects.synthetic.test', ...auth.headers,
    };
    const jwt = auth.jwt === undefined ? access.ownerJwt : auth.jwt;
    if (jwt) headers['cf-access-jwt-assertion'] = jwt;
    const response = await handleHostedFetch(new Request(`https://projects.synthetic.test/api/operations/${operation}`, {
      method: 'POST', headers, body: JSON.stringify({ input, actor: auth.actor ?? { kind: 'person' } }),
    }), env, access.authOptions);
    const body = await response.json() as { ok?: boolean; result?: any; error?: { code: string } };
    return { status: response.status, body, code: body.error?.code, result: body.result, cache: response.headers.get('cache-control') };
  }
  async function catalog() {
    const response = await handleHostedFetch(new Request('https://projects.synthetic.test/api/operations', {
      headers: { 'cf-access-jwt-assertion': access.ownerJwt },
    }), env, access.authOptions);
    return ((await response.json()) as { operations: { name: string }[] }).operations.map(({ name }) => name);
  }
  const writes = () => ({
    sql: (db.prepare('SELECT total_changes() AS changes').get() as { changes: number }).changes, puts: r2.puts(),
  });
  const versions = () => (db.prepare('SELECT COUNT(*) AS n FROM approved_source_versions').get() as { n: number }).n;
  return { access, db, store, r2, state, call, catalog, writes, versions, close: () => db.close() };
}

const templateInput = (f: ReturnType<typeof hostedSourceFixture>, requestId: string, baseRevision: number, extra = {}) =>
  ({ ...f.template, requestId, baseRevision, ...extra });
const formInput = (f: ReturnType<typeof hostedSourceFixture>, requestId: string, baseRevision: number, extra = {}) =>
  ({ ...f.form, requestId, baseRevision, ...extra });

test('the protected approval value parses strictly and refuses every unbounded, unknown or mismatched field', () => {
  const f = hostedSourceFixture();
  const good = manifest(f);
  const grant = parsePrivateSourceApproval(good);
  assert.ok(grant);
  assert.equal(grant.approvalId, 'psa-invented-1');
  assert.equal(Object.hasOwn(grant, 'reference'), false, 'the opaque approval reference is never carried into runtime state');
  assert.equal(resolvePrivateSourceApproval(undefined, workspaceId).mode, 'off');
  assert.equal(resolvePrivateSourceApproval('', workspaceId).mode, 'off');
  assert.equal(resolvePrivateSourceApproval(good, workspaceId).mode, 'active');
  assert.equal(resolvePrivateSourceApproval(good, 'another-real').mode, 'unavailable', 'other workspace');
  assert.equal(resolvePrivateSourceApproval(manifest(f, (v) => { v.workspace.id = 'synthetic-preview'; }), 'synthetic-preview').mode,
    'unavailable', 'the retained synthetic root never takes a private approval');
  const refused: [string, (value: Record<string, any>) => void][] = [
    ['unknown top-level field', (v) => { v.extra = true; }],
    ['missing agreement', (v) => { delete v.agreement; }],
    ['wrong schema', (v) => { v.schema = 'projects-private-source-approval/v2'; }],
    ['generation 0', (v) => { v.generation = 0; }],
    ['fractional generation', (v) => { v.generation = 1.5; }],
    ['synthetic class', (v) => { v.workspace.class = 'synthetic_preview'; }],
    ['empty reference', (v) => { v.approval.reference = ''; }],
    ['uppercase digest', (v) => { v.agreement.docxSha256 = v.agreement.docxSha256.toUpperCase(); }],
    ['short pin digest', (v) => { v.agreement.pinDigest = 'a'.repeat(63); }],
    ['unknown agreement field', (v) => { v.agreement.title = 'Invented'; }],
    ['other edition', (v) => { v.notice.edition = '01-2030'; }],
    ['other descriptor', (v) => { v.notice.descriptor = 'b'.repeat(64); }],
    ['other publisher', (v) => { v.notice.publisher = 'Invented Agency'; }],
    ['other form', (v) => { v.notice.form = 'F000-000-000'; }],
    ['uppercase submitter', (v) => { v.intake.submitter = 'Owner@synthetic.example'; }],
    ['unknown intake operation', (v) => { v.intake.operations = ['documents.load_wording']; }],
    ['duplicate intake operation', (v) => { v.intake.operations = [loadForm, loadForm]; }],
    ['empty intake operations', (v) => { v.intake.operations = []; }],
    ['intake longer than seven days', (v) => { v.intake.notAfter = iso(startMs + 8 * 24 * hour); }],
    ['inverted window', (v) => { v.render.notAfter = v.render.notBefore; }],
    ['local time', (v) => { v.render.notAfter = '2027-03-16T10:00:00'; }],
    ['too many render jobs', (v) => { v.render.jobs = ['A1', 'A2', 'A3', 'A4', 'A5']; }],
    ['invalid render job', (v) => { v.render.jobs = ['../job']; }],
  ];
  for (const [name, change] of refused) {
    assert.equal(parsePrivateSourceApproval(manifest(f, change)), null, name);
    assert.equal(resolvePrivateSourceApproval(manifest(f, change), workspaceId).mode, 'unavailable', name);
  }
  assert.equal(parsePrivateSourceApproval('{'), null);
  assert.equal(parsePrivateSourceApproval(manifest(f, (v) => { v.approval.reference = 'x'.repeat(257); })), null);
  const padded = manifest(f, (v) => { v.approval.reference = 'x'.repeat(250); });
  assert.ok(new TextEncoder().encode(padded).byteLength < maxPrivateSourceApprovalBytes, 'one exact set fits the per-value limit');

  const active = resolvePrivateSourceApproval(good, workspaceId);
  assert.equal(intakeOpen(active, loadTemplate, owner, startMs), true);
  assert.equal(intakeOpen(active, loadTemplate, ` ${owner.toUpperCase()} `, startMs), true, 'verified identities compare case-insensitively');
  assert.equal(intakeOpen(active, loadTemplate, secondOwner, startMs), false, 'another verified owner is not the submitter');
  assert.equal(intakeOpen(active, 'documents.load_wording', owner, startMs), false);
  assert.equal(intakeOpen(active, loadTemplate, owner, startMs + 24 * hour), false, 'deadline is exclusive');
  assert.equal(intakeOpen(active, loadTemplate, owner, startMs - 2 * hour), false);
  assert.equal(renderOpen(active, startMs, jobId), true);
  assert.equal(renderOpen(active, startMs, 'SYN-OTHER-JOB'), false);
  assert.equal(renderOpen(active, startMs + 72 * hour), false);
  const renderOnly = resolvePrivateSourceApproval(manifest(f, (v) => { delete v.intake; }), workspaceId);
  assert.equal(intakeOpen(renderOnly, loadTemplate, owner, startMs), false);
  assert.equal(renderOpen(renderOnly, startMs, jobId), true);
});

test('an installed but unusable approval fails closed and ignores any synthetic policy, with no writes', async () => {
  const f = hostedSourceFixture();
  const h = await harness();
  try {
    h.state.policy = f.policy;
    h.state.converter = { latest: new Map(), binding: { fetch: async () => assert.fail('never converts') } };
    for (const value of [
      '{not json', manifest(f, (v) => { v.workspace.id = 'another-real'; }),
      manifest(f, (v) => { v.intake.notBefore = iso(startMs - 30 * hour); v.intake.notAfter = iso(startMs - 2 * hour);
        v.render.notBefore = iso(startMs - 30 * hour); v.render.notAfter = iso(startMs - 2 * hour); }),
    ]) {
      h.state.approval = value;
      const before = h.writes();
      const status = await h.call('documents.template_status');
      assert.equal(status.status, 200);
      assert.equal(status.result.templateIntakeAvailable, false);
      assert.equal(status.result.privateApproval.intake, false);
      assert.equal(status.result.privateApproval.render, false);
      assert.deepEqual(status.result.previewTemplates ?? [], []);
      assert.equal((await h.call('documents.form_status')).result.formIntakeAvailable, false);
      for (const [operation, input] of [[loadTemplate, templateInput(f, 'denied-t', 0)], [loadForm, formInput(f, 'denied-f', 0)]] as const) {
        const denied = await h.call(operation, input);
        assert.equal(denied.status, 403, operation);
        assert.equal(denied.code, 'approved_source_authorization_required');
      }
      assert.equal((await h.catalog()).includes('paper.contract'), false);
      assert.equal((await h.call('paper.contract', { jobId, revision: 1, packetDigest: 'a'.repeat(64), preview: true,
        templateId: f.template.templateId, templateVersion: 1 })).status, 501);
      assert.deepEqual(h.writes(), before);
    }
    assert.equal(h.versions(), 0);
  } finally {
    h.close();
  }
});

test('intake admits only the exact approved bytes from the named submitter, with exact receipts and replay rules', async () => {
  const f = hostedSourceFixture();
  const h = await harness();
  try {
    h.state.approval = manifest(f);
    const agent = { kind: 'agent' as const, label: 'Invented CLI' };
    const status = await h.call('documents.template_status');
    assert.deepEqual(status.result, {
      revision: 0, templates: [], templateIntakeAvailable: true,
      privateApproval: { state: 'active', intake: true, render: true, complete: false },
    });
    assert.equal(status.cache, 'no-store');
    const formStatus = await h.call('documents.form_status');
    assert.equal(formStatus.result.formIntakeAvailable, true);
    assert.equal(formStatus.result.forms[0].approvalScope, 'private_approval');
    assert.equal(formStatus.result.forms[0].approved, false);

    // Identity, origin and caller claims.
    const quiet = h.writes();
    assert.equal((await h.call(loadTemplate, templateInput(f, 'x', 0), { jwt: null })).status, 401);
    assert.equal((await h.call(loadTemplate, templateInput(f, 'x', 0), { jwt: h.access.outsiderJwt })).status, 403);
    assert.equal((await h.call(loadTemplate, templateInput(f, 'x', 0), { origin: 'https://elsewhere.example' })).status, 403);
    const second = await h.call(loadTemplate, templateInput(f, 'x', 0), { jwt: h.access.secondJwt });
    assert.equal(second.status, 403, 'a signed owner who is not the named submitter cannot submit');
    assert.equal(second.code, 'approved_source_authorization_required');
    const spoofed = await h.call(loadTemplate, templateInput(f, 'x', 0), {
      jwt: h.access.secondJwt, headers: { 'x-projects-owner-email': owner, 'x-projects-auth-mode': 'cloudflare_access' },
    });
    assert.equal(spoofed.status, 403, 'forwarded identity headers are overwritten by the verified principal');
    for (const claim of [{ approvalId: 'psa-invented-1' }, { approval: { id: 'psa-invented-1' } }, { owner }, { workspaceId }]) {
      const claimed = await h.call(loadTemplate, templateInput(f, 'x', 0, claim));
      assert.equal(claimed.status, 400, JSON.stringify(claim));
      assert.equal(claimed.code, 'invalid_input');
    }

    // Unapproved or malformed bytes.
    const changedPin = await h.call(loadTemplate, { ...f.replacement, requestId: 'changed-pin', baseRevision: 0 });
    assert.equal(changedPin.status, 403, 'a valid pin for the same DOCX that is not the approved pin');
    const swapped = await h.call(loadTemplate, templateInput(f, 'swapped', 0, {
      pin: { ...f.template.pin, templateSha256: 'c'.repeat(64) } }));
    assert.equal(swapped.status, 422);
    const otherDocx = Buffer.from(f.template.docxBase64, 'base64');
    otherDocx[otherDocx.length - 30] ^= 1;
    assert.equal((await h.call(loadTemplate, templateInput(f, 'docx', 0, { docxBase64: otherDocx.toString('base64') }))).status, 422);
    assert.equal((await h.call(loadTemplate, templateInput(f, 'b64', 0, { docxBase64: `${f.template.docxBase64.slice(0, -4)}!!!!` }))).status, 422);
    assert.equal((await h.call(loadTemplate, templateInput(f, 'id', 0, { templateId: 'other-template' }))).status, 422);
    const otherForm = hostedSourceFixture(true);
    const wrongPdf = await h.call(loadForm, { ...otherForm.form, requestId: 'wrong-pdf', baseRevision: 0 });
    assert.equal(wrongPdf.status, 403, 'a well-formed Notice with other bytes is not approved');
    // Even approved bytes must have the code-owned page and widget layout.
    const unrelated = syntheticUnrelatedPdf();
    h.state.approval = manifest(f, (v) => { v.notice.pdfSha256 = sha(unrelated); });
    const layout = await h.call(loadForm, { form: noticeToCustomerForm.formNumber, bytesBase64: Buffer.from(unrelated).toString('base64'),
      requestId: 'layout', baseRevision: 0 });
    assert.equal(layout.status, 422);
    assert.equal(layout.code, 'approved_form_unverified');
    h.state.approval = manifest(f);
    assert.deepEqual(h.writes(), { sql: quiet.sql, puts: quiet.puts });

    // The exact approved set, with an equivalent (reordered) pin.
    const reordered = Object.fromEntries(Object.entries(f.template.pin).reverse());
    const first = await h.call(loadTemplate, templateInput(f, 'private-template', 0, { pin: reordered }), { actor: agent });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.result.revision, 1);
    assert.equal(first.result.template.approvalScope, 'private_approval');
    assert.equal(first.result.template.approved, true);
    const formLoaded = await h.call(loadForm, formInput(f, 'private-form', 1));
    assert.equal(formLoaded.status, 200, JSON.stringify(formLoaded.body));
    assert.equal(formLoaded.result.revision, 2);
    const records = h.store.approvedSources.current('template');
    assert.equal(records[0]!.owner, owner);
    assert.deepEqual(records[0]!.actor, agent);
    assert.deepEqual(records[0]!.approval, { scope: 'private_approval', approvalId: 'psa-invented-1', edition: 'Invented 2027-01' });
    const publicText = JSON.stringify([first.body, formLoaded.body, (await h.call('documents.template_status')).body,
      (await h.call('documents.form_status')).body]);
    for (const secret of [f.template.pin.templateSha256, originalTemplatePinDigest(f.template.pin), sha(f.pdf),
      'Invented owner approval note A', 'psa-invented-1', 'approved-sources/', f.template.pin.fields[0]!.token, 'Invented 2027-01']) {
      assert.ok(!publicText.includes(secret), `status and receipts keep ${secret.slice(0, 12)} private`);
    }
    const complete = (await h.call('documents.template_status')).result;
    assert.deepEqual(complete.privateApproval, { state: 'active', intake: true, render: true, complete: true });
    assert.equal(complete.templates[0].approved, true);

    // Identical reload is a no-op with its own receipt; lost-response replay is exact after a later revision.
    const noop = await h.call(loadForm, formInput(f, 'private-form-again', 2));
    assert.equal(noop.result.loaded, false);
    assert.equal(noop.result.revision, 2);
    const replay = await h.call(loadTemplate, templateInput(f, 'private-template', 0, { pin: reordered }), { actor: agent });
    assert.deepEqual(replay.result, first.result, 'replay after a later revision returns the original receipt');
    assert.equal(h.versions(), 2);
    assert.equal((await h.call(loadTemplate, templateInput(f, 'private-template', 0), { actor: { kind: 'person' } })).code, 'request_id_reused');
    assert.equal((await h.call(loadTemplate, { ...f.replacement, requestId: 'private-template', baseRevision: 0 }, { actor: agent })).code,
      'approved_source_authorization_required', 'unapproved bytes under a used request ID are refused before any receipt');
    assert.equal((await h.call(loadTemplate, templateInput(f, 'private-template', 0), { actor: agent, jwt: h.access.secondJwt })).code,
      'approved_source_authorization_required', 'replay rechecks the submitter before the receipt');

    // Rotation under the same request ID: the approval ID is part of the request.
    h.state.approval = manifest(f, (v) => { v.approval.id = 'psa-invented-2'; v.generation = 2; });
    assert.equal((await h.call(loadTemplate, templateInput(f, 'private-template', 0), { actor: agent })).code, 'request_id_reused');
    const rotated = (await h.call('documents.template_status')).result;
    assert.equal(rotated.templates[0].approved, false, 'versions admitted under the previous approval are history only');
    assert.equal(rotated.privateApproval.complete, false);
    // Intake closed: no replay, no new load.
    h.state.approval = manifest(f, (v) => { delete v.intake; });
    assert.equal((await h.call(loadTemplate, templateInput(f, 'private-template', 0), { actor: agent })).status, 403);
    assert.equal((await h.call('documents.template_status')).result.privateApproval.complete, true,
      'closing intake keeps the admitted set eligible for render');
    assert.equal(h.versions(), 2);
    assert.equal(h.r2.objects.size, 3);
  } finally {
    h.close();
  }
});

test('staging faults, a corrupt collision, a forced SQL refusal, races and a deadline at commit leave no current pointer', async () => {
  const f = hostedSourceFixture();
  const r2 = memoryR2();
  const h = await harness({ r2 });
  try {
    h.state.approval = manifest(f);
    let failPin = true;
    r2.hooks.beforePut = (key) => {
      if (failPin && key.includes('/pin/')) throw new Error('synthetic stage failure');
    };
    const input = templateInput(f, 'faulted', 0);
    const failed = await h.call(loadTemplate, input);
    assert.equal(failed.status, 503);
    assert.equal(h.versions(), 0);
    assert.equal(h.store.approvedSources.receipt('faulted'), undefined);
    assert.equal(r2.objects.size, 1, 'the first staged object is unreachable, not deleted');
    failPin = false;
    h.db.exec("CREATE TRIGGER refuse_receipt BEFORE INSERT ON approved_source_requests BEGIN SELECT RAISE(ABORT, 'refused'); END");
    assert.equal((await h.call(loadTemplate, input)).status, 500);
    assert.equal(h.versions(), 0);
    h.db.exec('DROP TRIGGER refuse_receipt');
    const resumed = await h.call(loadTemplate, input);
    assert.equal(resumed.status, 200, 'an exact retry reuses verified staged bytes');
    assert.equal(r2.objects.size, 2);

    // A different object already at the approved PDF's key is refused, never trusted.
    const pdfKey = `${workspaceId}/approved-sources/pdf/${sha(f.pdf)}`;
    r2.objects.set(pdfKey, { bytes: new Uint8Array([1, 2, 3]), contentType: 'application/pdf', meta: { sha256: sha(f.pdf) } });
    const collided = await h.call(loadForm, formInput(f, 'collision', 1));
    assert.equal(collided.status, 503);
    assert.equal(collided.code, 'approved_source_damaged');
    assert.equal(h.versions(), 1);
    r2.objects.delete(pdfKey);

    // Two concurrent loads on one base revision: exactly one winner.
    const [a, b] = await Promise.all([h.call(loadForm, formInput(f, 'race-a', 1)), h.call(loadForm, formInput(f, 'race-b', 1))]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(h.versions(), 2);

    // The intake deadline passes while R2 is staging: the commit refuses.
    const late = await harness();
    try {
      late.state.approval = manifest(f, (v) => { v.intake.notAfter = iso(startMs + 1000); });
      late.r2.hooks.beforePut = () => { late.state.nowMs = startMs + 2000; };
      const refused = await late.call(loadTemplate, templateInput(f, 'late', 0));
      assert.equal(refused.status, 403);
      assert.equal(late.versions(), 0);
      assert.equal(late.store.approvedSources.receipt('late'), undefined);
      // A new release generation while staging also refuses (an old isolate cannot read it; the recheck is defensive).
      const bumped = await harness();
      try {
        bumped.state.approval = manifest(f);
        bumped.r2.hooks.beforePut = () => { bumped.state.approval = manifest(f, (v) => { v.generation = 2; }); };
        assert.equal((await bumped.call(loadTemplate, templateInput(f, 'bumped', 0))).status, 403);
        assert.equal(bumped.versions(), 0);
      } finally {
        bumped.close();
      }
    } finally {
      late.close();
    }
  } finally {
    h.close();
  }
});

test('a receipt replays only under the exact grant release and approved tuple it was saved under', async () => {
  const f = hostedSourceFixture();
  const otherForm = hostedSourceFixture(true);
  const h = await harness();
  try {
    h.state.approval = manifest(f);
    const agent = { kind: 'agent' as const, label: 'Invented CLI' };
    const template = await h.call(loadTemplate, templateInput(f, 'gen1-template', 0), { actor: agent });
    assert.equal(template.status, 200, JSON.stringify(template.body));
    const form = await h.call(loadForm, formInput(f, 'gen1-form', 1), { actor: agent });
    assert.equal(form.status, 200, JSON.stringify(form.body));

    // Exact lost-response replay under the same release: the original receipt, and no SQL or R2 write.
    const before = h.writes();
    assert.deepEqual((await h.call(loadTemplate, templateInput(f, 'gen1-template', 0), { actor: agent })).result, template.result);
    assert.deepEqual((await h.call(loadForm, formInput(f, 'gen1-form', 1), { actor: agent })).result, form.result);
    assert.deepEqual(h.writes(), before);

    // The same approval ID in a higher generation that approves a different Agreement pin and a different Notice PDF.
    h.state.approval = manifest(f, (v) => {
      v.generation = 2;
      v.agreement.pinDigest = originalTemplatePinDigest(f.replacement.pin);
      v.notice.pdfSha256 = sha(otherForm.pdf);
    });
    const staleTemplate = await h.call(loadTemplate, templateInput(f, 'gen1-template', 0), { actor: agent });
    assert.equal(staleTemplate.status, 403, 'the old Agreement bytes are not approved by the new release');
    assert.equal(staleTemplate.code, 'approved_source_authorization_required');
    assert.equal(staleTemplate.result, undefined);
    const staleForm = await h.call(loadForm, formInput(f, 'gen1-form', 1), { actor: agent });
    assert.equal(staleForm.status, 403, 'the old Notice bytes are not approved by the new release');
    assert.equal(staleForm.result, undefined);
    const status = (await h.call('documents.template_status')).result;
    assert.equal(status.templates[0].approved, false, 'a saved success does not reopen the old bytes');
    assert.equal(status.privateApproval.complete, false);

    // The same approval ID and the same approved tuple in a higher generation: the earlier receipt is stale, not replayed.
    h.state.approval = manifest(f, (v) => { v.generation = 2; });
    const staleRelease = await h.call(loadTemplate, templateInput(f, 'gen1-template', 0), { actor: agent });
    assert.equal(staleRelease.status, 409);
    assert.equal(staleRelease.code, 'request_id_reused');
    // A new request under the new release is an exact no-op on the unchanged approved bytes (approval ID and edition are unchanged).
    const fresh = await h.call(loadTemplate, templateInput(f, 'gen2-template', 2), { actor: agent });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    assert.equal(fresh.result.loaded, false);
    assert.equal(fresh.result.template.approved, true);
    // Its own lost-response replay is exact, with no further write.
    const settled = h.writes();
    assert.deepEqual((await h.call(loadTemplate, templateInput(f, 'gen2-template', 2), { actor: agent })).result, fresh.result);
    assert.deepEqual(h.writes(), settled);

    // A replay from the ordinary (off) path never matches a private receipt, and vice versa.
    h.state.approval = undefined;
    assert.equal((await h.call(loadForm, formInput(f, 'gen1-form', 1), { actor: agent })).code, 'request_id_reused');
    assert.equal(h.versions(), 2);
  } finally {
    h.close();
  }
});

test('a replay reached after an R2 await rechecks the release, submitter window and approved tuple before the receipt', async () => {
  const f = hostedSourceFixture();
  // Two identical requests both pass the synchronous checks and stage. The first commits; the second meets its receipt
  // inside the commit transaction. `change` runs after the first commit, before the second commit.
  async function race(change: (h: Harness) => void) {
    const h = await harness();
    h.state.approval = manifest(f);
    let docxPuts = 0;
    let bothStaging!: () => void;
    const staged = new Promise<void>((resolve) => { bothStaging = resolve; });
    let firstDone!: Promise<unknown>;
    let pinPuts = 0;
    h.r2.hooks.beforePut = async (key) => {
      if (key.includes('/docx/') && ++docxPuts === 2) bothStaging();
      if (key.includes('/pin/')) {
        pinPuts += 1;
        if (pinPuts === 1) await staged;
        else {
          await firstDone;
          change(h);
        }
      }
    };
    const input = templateInput(f, 'raced', 0);
    const a = h.call(loadTemplate, input);
    const b = h.call(loadTemplate, input);
    firstDone = Promise.race([a, b]);
    const [ra, rb] = await Promise.all([a, b]);
    return { h, results: [ra, rb] };
  }

  const exact = await race(() => {});
  try {
    assert.deepEqual(exact.results.map((r) => r.status), [200, 200]);
    assert.deepEqual(exact.results[0]!.result, exact.results[1]!.result, 'the second request is an exact replay of the first');
    assert.equal(exact.h.versions(), 1);
  } finally {
    exact.h.close();
  }

  for (const [label, change] of [
    ['same approval ID, higher generation, changed Agreement tuple', (h: Harness) => {
      h.state.approval = manifest(f, (v) => { v.generation = 2; v.agreement.pinDigest = originalTemplatePinDigest(f.replacement.pin); });
    }],
    ['same approval ID, higher generation, same tuple', (h: Harness) => { h.state.approval = manifest(f, (v) => { v.generation = 2; }); }],
    ['rotation to a new approval ID', (h: Harness) => {
      h.state.approval = manifest(f, (v) => { v.generation = 2; v.approval.id = 'psa-invented-2'; });
    }],
    ['intake window expired', (h: Harness) => { h.state.nowMs = startMs + 25 * hour; }],
    ['submitter changed', (h: Harness) => { h.state.approval = manifest(f, (v) => { v.generation = 2; v.intake.submitter = secondOwner; }); }],
    ['operation removed', (h: Harness) => { h.state.approval = manifest(f, (v) => { v.generation = 2; v.intake.operations = [loadForm]; }); }],
    ['approval removed', (h: Harness) => { h.state.approval = undefined; }],
  ] as const) {
    const run = await race(change);
    try {
      const statuses = run.results.map((r) => r.status).sort();
      assert.deepEqual(statuses, [200, 403], label);
      const refused = run.results.find((r) => r.status === 403)!;
      assert.equal(refused.code, 'approved_source_authorization_required', label);
      assert.equal(refused.result, undefined, label);
      assert.equal(run.h.versions(), 1, label);
      assert.equal(run.h.store.approvedSources.receipt('raced') !== undefined, true, label);
    } finally {
      run.h.close();
    }
  }
});

test('identical storage under an old enabled, a rotated and a known-off configuration: only an enabled release grants authority', async () => {
  const f = hostedSourceFixture();
  const dir = mkdtempSync(join(tmpdir(), 'psa-release-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const r2 = memoryR2();
  const old = manifest(f);
  const rotated = manifest(f, (v) => { v.generation = 2; v.approval.id = 'psa-invented-2'; });
  try {
    const first = await harness({ dbPath, r2 });
    first.state.approval = old;
    assert.equal((await first.call(loadTemplate, templateInput(f, 'old-t', 0))).status, 200);
    assert.equal((await first.call(loadForm, formInput(f, 'old-f', 1))).status, 200);
    first.close();

    const configs: [string, string | undefined][] = [['rotated', rotated], ['off', undefined], ['old enabled', old]];
    const seen: Record<string, unknown> = {};
    for (const [label, value] of configs) {
      const h = await harness({ dbPath, r2 });
      try {
        h.state.approval = value;
        const before = h.writes();
        const status = (await h.call('documents.template_status')).result;
        const replay = await h.call(loadTemplate, templateInput(f, 'old-t', 0));
        seen[label] = { approved: status.templates[0]?.approved, complete: status.privateApproval?.complete ?? null,
          replay: replay.status, intake: status.templateIntakeAvailable };
        assert.deepEqual(h.writes(), before, `${label}: status and replay write nothing`);
      } finally {
        h.close();
      }
    }
    assert.deepEqual(seen, {
      // The rotated release does not approve rows saved under the old approval ID and refuses the old receipt.
      rotated: { approved: false, complete: false, replay: 409, intake: true },
      // Known off: no private authority at all; the private rows are not approved, template intake is closed, and an
      // ordinary request can never match a receipt saved under a private release.
      off: { approved: undefined, complete: null, replay: 409, intake: false },
      // An earlier enabled value on the same storage grants its old authority again. Selecting it is the hazard that
      // the release procedure forbids; nothing in storage can tell an older enabled upload from a current one.
      'old enabled': { approved: true, complete: true, replay: 200, intake: true },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-existing synthetic and agency rows stay history and gain no private approval', async () => {
  const f = hostedSourceFixture();
  const h = await harness();
  try {
    h.state.policy = f.policy;
    assert.equal((await h.call(loadTemplate, templateInput(f, 'synthetic-row', 0))).status, 200);
    assert.equal((await h.call(loadForm, formInput(f, 'synthetic-form', 1))).status, 200);
    h.state.approval = manifest(f);
    const status = (await h.call('documents.template_status')).result;
    assert.equal(status.templates[0].approvalScope, 'synthetic_fixture');
    assert.equal(status.templates[0].approved, false);
    assert.equal(status.privateApproval.complete, false);
    const again = await h.call(loadTemplate, templateInput(f, 'private-row', 2));
    assert.equal(again.result.loaded, true, 'identical bytes admitted under the private approval are a new version');
    assert.equal(again.result.revision, 3);
    assert.equal((await h.call(loadForm, formInput(f, 'private-form-row', 3))).result.loaded, true);
    assert.equal(h.versions(), 4, 'historical versions are retained');
    assert.equal(h.r2.objects.size, 3, 'identical bytes reuse the same private objects');
    // Without the private approval (off), the legacy policy does not accept the private rows either.
    h.state.approval = undefined;
    h.state.policy = undefined;
    const off = (await h.call('documents.template_status')).result;
    assert.equal(off.templates[0].approvalScope, 'private_approval');
    assert.equal(Object.hasOwn(off, 'privateApproval'), false);
  } finally {
    h.close();
  }
});

test('the working Contract needs the private binding, render authority for the job, the complete approved set and current acceptance', async () => {
  const f = hostedSourceFixture();
  const dir = mkdtempSync(join(tmpdir(), 'private-source-'));
  let h: Harness | undefined;
  try {
    h = await harness({ dbPath: join(dir, 'workspace.sqlite') });
    h.state.approval = manifest(f);
    const call = h.call;
    assert.equal((await call('estimate.import', {
      jobId, customerName: 'Invented Alder Household', siteLabel: '9 Invented Way',
      estimate: {
        defaultMarkupBps: 1500, taxRateBps: 0,
        categories: [{ categoryId: 'c1', code: '100', name: 'Invented Work' }],
        items: [{ itemId: 'i1', categoryId: 'c1', code: '100.1', name: 'Invented Item' }],
        lines: [{ lineId: 'l1', itemId: 'i1', name: 'Invented line', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: null, taxable: false }],
      },
    })).status, 200);
    assert.equal((await call('billing.update_settings', { baseRevision: 1, requestId: 'business',
      business: { ...syntheticContractBusiness, phone: '360-555-0100', email: 'office@invented.example' } })).status, 200);
    const { sample, ...defect } = syntheticContractWording.defectNotice;
    assert.equal((await call('documents.load_wording', { baseRevision: 1, requestId: 'wording',
      pack: { schema: 'wording-pack/v1', source: 'Invented notice', sample, papers: { 'contract.defect_notice': defect } } })).status, 200);
    const accepted = await call('estimate.accept', { jobId, estimateRevision: 1, requestId: 'accept' });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    const entry = h.store.draws.read(jobId)!.book.acceptedPackets!.at(-1)!;
    const proposal = (await call('paper.estimate', { jobId, revision: 1, packetDigest: entry.packet.digest, preview: true, readOnly: true })).result as {
      sha256: string; preview: ProposalPaperDocument;
    };
    const options = {
      templateInputs: syntheticZeroAllowanceInputs({ 'client.name': entry.packet.customerName, 'site.location': entry.packet.siteLabel }),
      cancellationNoticeApplies: false,
    };
    const pin = f.template.pin;
    const report = resolveContractPreviewFields(
      { templateId: f.template.templateId, title: pin.title!, pin, pinDigest: originalTemplatePinDigest(pin), docxBytes: Buffer.from(f.template.docxBase64, 'base64') },
      entry, h.store.readRevision(jobId, 1)!.snapshot, proposal.preview, syntheticContractBusiness,
      workspaceBusinessDate(entry.acceptedAt, 'America/Los_Angeles'), options,
    );
    assert.equal(report.customerReady, true, report.issues.join(' '));
    let conversions = 0;
    let onConvert: (() => Promise<void>) | undefined;
    h.state.converter = {
      latest: new Map(),
      binding: {
        async fetch(url, init) {
          conversions += 1;
          const docx = new Uint8Array(await new Request(url, init).arrayBuffer());
          await onConvert?.();
          return Response.json(synthesizeConverterPayload(docx, pin, report).envelope);
        },
      },
    };
    const input = { jobId, revision: 1, packetDigest: entry.packet.digest, preview: true, templateId: f.template.templateId, templateVersion: 1, ...options };

    // Incomplete set: setup refusal before the converter.
    assert.equal((await call(loadTemplate, templateInput(f, 't', 0))).status, 200);
    assert.equal((await h.catalog()).includes('paper.contract'), true);
    assert.deepEqual((await call('documents.template_status')).result.previewTemplates, []);
    const incomplete = await call('paper.contract', { ...input, templateVersion: 1 });
    assert.equal(incomplete.status, 422);
    assert.equal(incomplete.code, 'approved_form_unverified');
    assert.equal(conversions, 0);
    assert.equal((await call(loadForm, formInput(f, 'f', 1))).status, 200);
    const inventory = (await call('documents.template_status')).result;
    assert.equal(inventory.previewTemplates.length, 1);
    assert.deepEqual(Object.keys(inventory.previewTemplates[0]).includes('pinDigest'), false, 'hosted selection carries no digest');
    const templateVersion = inventory.previewTemplates[0].version;
    assert.equal(templateVersion, 1);
    const exact = { ...input, templateVersion };

    // Job outside the render authority: refused before any job or source work.
    const otherJob = await call('paper.contract', { ...exact, jobId: 'SYN-OTHER-JOB' });
    assert.equal(otherJob.status, 403);
    assert.equal(conversions, 0);

    // Approved working render: zero business writes, frozen Proposal, draft marks.
    const before = h.writes();
    const rendered = await call('paper.contract', exact);
    assert.equal(rendered.status, 200, JSON.stringify(rendered.body));
    assert.equal(rendered.cache, 'no-store');
    assert.equal(rendered.result.keepEligible, false);
    assert.equal(rendered.result.kept, false);
    assert.equal(rendered.result.proposalSha256, proposal.sha256);
    const pdf = Buffer.from(rendered.result.paper.bytesBase64, 'base64');
    assert.equal(hashBytes(pdf), rendered.result.paper.sha256);
    assert.ok(pdf.includes('DRAFT WORKING PREVIEW - NOT FOR KEEP OR SIGNING'));
    assert.deepEqual(h.writes(), before);
    assert.equal(conversions, 1);
    const frozen = (await call('paper.estimate', { jobId, revision: 1, packetDigest: entry.packet.digest, preview: true, readOnly: true })).result;
    assert.equal(frozen.sha256, proposal.sha256);
    assert.equal((await call('paper.contract', exact, { jwt: h.access.outsiderJwt })).status, 403);

    // Rotation while the converter is working: the render is stale and writes nothing.
    onConvert = async () => { h!.state.approval = manifest(f, (v) => { v.approval.id = 'psa-invented-2'; v.generation = 2; }); };
    const rotated = await call('paper.contract', exact);
    assert.equal(rotated.status, 409);
    assert.equal(rotated.code, 'rendered_agreement_pdf_stale');
    // Render window closes mid-render.
    h.state.approval = manifest(f);
    onConvert = async () => { h!.state.nowMs = startMs + 73 * hour; };
    assert.equal((await call('paper.contract', exact)).code, 'rendered_agreement_pdf_stale');
    h.state.nowMs = startMs;
    onConvert = undefined;
    assert.deepEqual(h.writes(), before);

    // Rotated approval: old versions are unavailable for new renders but remain readable as history.
    h.state.approval = manifest(f, (v) => { v.approval.id = 'psa-invented-2'; v.generation = 2; });
    assert.equal((await call('paper.contract', exact)).status, 403);
    assert.deepEqual((await call('documents.template_status')).result.previewTemplates, []);
    // Revocation: the value is removed. Discovery and dispatch close; history stays.
    h.state.approval = manifest(f, (v) => { delete v.render; });
    assert.equal((await h.catalog()).includes('paper.contract'), false);
    assert.equal((await call('paper.contract', exact)).status, 501);
    h.state.approval = manifest(f, (v) => { v.render.jobs = ['SYN-OTHER-JOB']; });
    assert.equal((await call('paper.contract', exact)).status, 403);
    assert.equal(h.versions(), 2);

    // Restart over the same SQLite file and R2 bytes: the same approved set renders the same verified working PDF.
    const objects = h.r2;
    h.close();
    h = await harness({ dbPath: join(dir, 'workspace.sqlite'), r2: objects });
    h.state.approval = manifest(f);
    h.state.converter = {
      latest: new Map(),
      binding: { async fetch(url, init) {
        const docx = new Uint8Array(await new Request(url, init).arrayBuffer());
        return Response.json(synthesizeConverterPayload(docx, pin, report).envelope);
      } },
    };
    const reopened = await h.call('paper.contract', exact);
    assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
    assert.equal(reopened.result.paper.sha256, rendered.result.paper.sha256, 'working PDF identity is stable across restart');
  } finally {
    h?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
