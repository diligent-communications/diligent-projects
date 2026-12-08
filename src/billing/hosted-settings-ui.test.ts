import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { encode as encodePng } from 'fast-png';
import { Window, type HTMLButtonElement, type HTMLInputElement, type HTMLTextAreaElement } from 'happy-dom';
import { act, createElement } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import type { AuthVerifyOptions } from '../../cloudflare/auth.ts';
import type {
  DurableObjectNamespaceLike,
  HostedEnv,
  R2BucketLike,
  R2ObjectBodyLike,
  R2PutOptionsLike,
  SqlCursorLike,
  SqlValue,
  TransactionalStorageLike,
} from '../../cloudflare/types.ts';
import { handleHostedFetch, handleWorkspaceApiRequest } from '../../cloudflare/workspace-handler.ts';
import { createHostedWorkspaceStore } from '../../cloudflare/workspace-store.ts';
import { settingsModel } from '../settings/sections.ts';
import { createBillingWriter } from './http-transport.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const syntheticPng = Buffer.from(
  encodePng({ width: 6, height: 4, data: new Uint8Array(6 * 4 * 4).fill(180), depth: 8, channels: 4 }),
);
const syntheticJpeg = readFileSync(join(root, 'checks', 'pdf-proof', 'logo.jpg'));

const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
const document = window.document;
const browserGlobals = {
  window,
  document,
  HTMLElement: window.HTMLElement,
  HTMLInputElement: window.HTMLInputElement,
  HTMLTextAreaElement: window.HTMLTextAreaElement,
  HTMLButtonElement: window.HTMLButtonElement,
  File: window.File,
  Event: window.Event,
  InputEvent: window.InputEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
};
let vite: ViteDevServer;
let createRoot: typeof import('react-dom/client').createRoot;
let BillingSettings: typeof import('./SettingsScreen.tsx').BillingSettings;
let AcceptEstimateAction: typeof import('../ui/AcceptEstimateDialog.tsx').AcceptEstimateAction;

before(async () => {
  Object.assign(globalThis, browserGlobals);
  ({ createRoot } = await import('react-dom/client'));
  vite = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ BillingSettings } = await vite.ssrLoadModule('/src/billing/SettingsScreen.tsx'));
  ({ AcceptEstimateAction } = await vite.ssrLoadModule('/src/ui/AcceptEstimateDialog.tsx'));
});

after(async () => {
  await vite?.close();
  await window.close();
  for (const key of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, key);
});

function b64url(input: string | Uint8Array): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function createSqliteStorage(db: DatabaseSync): TransactionalStorageLike {
  let depth = 0;
  let savepointCounter = 0;
  return {
    sql: {
      exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: SqlValue[]): SqlCursorLike<T> {
        const stmt = db.prepare(query);
        const rows = (stmt.columns().length > 0 ? stmt.all(...(bindings as never[])) : (stmt.run(...(bindings as never[])), [])) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`);
            return rows[0]!;
          },
        };
      },
    },
    transactionSync<T>(closure: () => T): T {
      if (depth === 0) {
        depth += 1;
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = closure();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        } finally {
          depth -= 1;
        }
      }
      savepointCounter += 1;
      const sp = `sp_${savepointCounter}`;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const result = closure();
        db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (error) {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
        throw error;
      }
    },
  };
}

function createHostedUiFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hosted-settings-ui-'));
  const db = new DatabaseSync(join(dir, 'workspace.sqlite'));
  const objects = new Map<string, { bytes: Uint8Array; mediaType: string }>();
  let failLogoReads = false;

  const r2: R2BucketLike = {
    async head(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      return { key, size: entry.bytes.byteLength, etag: `etag-${key}`, httpMetadata: { contentType: entry.mediaType } };
    },
    async get(key: string): Promise<R2ObjectBodyLike | null> {
      if (failLogoReads && key.includes('/billing-logos/')) throw new Error('transient_logo_read');
      const entry = objects.get(key);
      if (!entry) return null;
      const copy = new Uint8Array(entry.bytes);
      return {
        key,
        size: copy.byteLength,
        etag: `etag-${key}`,
        httpMetadata: { contentType: entry.mediaType },
        async arrayBuffer() { return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength); },
      };
    },
    async put(key: string, value: ArrayBuffer | ArrayBufferView | string, options?: R2PutOptionsLike) {
      if (options?.onlyIf && 'etagDoesNotMatch' in options.onlyIf && options.onlyIf.etagDoesNotMatch === '*' && objects.has(key)) {
        return null;
      }
      const bytes = typeof value === 'string'
        ? new TextEncoder().encode(value)
        : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      objects.set(key, { bytes: new Uint8Array(bytes), mediaType: options?.httpMetadata?.contentType ?? 'application/octet-stream' });
      return { key, size: bytes.byteLength, etag: `etag-${key}`, httpMetadata: options?.httpMetadata };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
  };

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey;
  const kid = 'ui-kid-1';
  const nowSec = Math.floor(Date.now() / 1000);
  const signingInput = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }))}.${b64url(JSON.stringify({
    email: 'owner@synthetic.example',
    aud: ['ui-aud'],
    iss: 'https://synthetic.cloudflareaccess.com',
    iat: nowSec - 5,
    nbf: nowSec - 5,
    exp: nowSec + 3600,
  }))}`;
  const ownerJwt = `${signingInput}.${b64url(sign('RSA-SHA256', Buffer.from(signingInput), privateKey))}`;
  const authOptions: AuthVerifyOptions = {
    fetcher: async () => new Response(JSON.stringify({ keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    jwksCache: new Map(),
  };

  const assets = {
    async fetch(input: string | Request): Promise<Response> {
      const reqUrl = typeof input === 'string' ? input : input.url;
      const pathname = new URL(reqUrl).pathname;
      if (pathname.startsWith('/_paper-fonts/')) {
        const fontFile = pathname.slice('/_paper-fonts/'.length);
        try {
          const bytes = readFileSync(join(root, 'src', 'documents', 'fonts', fontFile));
          return new Response(bytes, { status: 200, headers: { 'content-type': 'font/ttf' } });
        } catch {
          return new Response('not found', { status: 404 });
        }
      }
      return new Response('not found', { status: 404 });
    },
  };

  const store = createHostedWorkspaceStore(createSqliteStorage(db), 'default');
  const workspaceNs: DurableObjectNamespaceLike = {
    idFromName: (name) => ({ toString: () => name }),
    get: () => ({
      fetch: (request) => handleWorkspaceApiRequest(
        store,
        r2,
        'default',
        typeof request === 'string' ? new Request(request) : request,
        { assets, timeZone: 'America/Los_Angeles' },
      ),
    }),
  };
  const env: HostedEnv = {
    ASSETS: assets,
    PROJECTS_WORKSPACE: workspaceNs,
    PROJECTS_FILES: r2,
    WORKSPACE_ID: 'default',
    WORKSPACE_TIMEZONE: 'America/Los_Angeles',
    OWNER_EMAILS: 'owner@synthetic.example',
    CF_ACCESS_TEAM_DOMAIN: 'https://synthetic.cloudflareaccess.com',
    CF_ACCESS_AUD: 'ui-aud',
  };

  const origin = 'https://projects.synthetic.example';
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function hostedFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const url = typeof input === 'string' ? `${origin}${input.startsWith('/') ? input : `/${input}`}` : String(input);
    const headers = new Headers(init?.headers);
    headers.set('origin', origin);
    headers.set('cf-access-jwt-assertion', ownerJwt);
    return handleHostedFetch(new Request(url, { ...init, headers }), env, authOptions);
  }

  t.mock.method(globalThis, 'fetch', hostedFetch);

  async function callOp(op: string, input: Record<string, unknown>) {
    const res = await hostedFetch(`/api/operations/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input, actor: { kind: 'person' } }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  return { db, store, callOp, setFailLogoReads: (value: boolean) => { failLogoReads = value; } };
}

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
  }
}

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

test('hosted Business Settings, Logo, Documents Wording, and real-class Accept Estimate UI workflow', async (t) => {
  const fx = createHostedUiFixture(t);

  // Seed one synthetic allowance job.
  const imp = await fx.callOp('estimate.import', {
    jobId: 'SYN-UI-1',
    customerName: 'Synthetic UI Customer',
    siteLabel: '220 Alder St, Bellingham, WA 98225',
    estimate: {
      defaultMarkupBps: 1500,
      taxRateBps: 880,
      categories: [{ categoryId: 'cat-1', code: '100', name: 'Remodel' }],
      items: [
        { itemId: 'itm-1', categoryId: 'cat-1', code: '100.1', name: 'Carpentry' },
        { itemId: 'itm-alw', categoryId: 'cat-1', code: '100.2', name: 'Fixtures', allowance: true },
      ],
      lines: [
        { lineId: 'ln-1', itemId: 'itm-1', name: 'Finish carpentry', unit: 'LS', quantityThousandths: 1000, unitCostCents: 120_000, markupBps: null, taxable: true },
        { lineId: 'ln-alw', itemId: 'itm-alw', name: 'Fixture allowance', unit: 'LS', quantityThousandths: 1000, unitCostCents: 35_000, markupBps: 1500, taxable: true, allowance: true },
      ],
    },
  });
  assert.equal(imp.status, 200);
  const estRev = (imp.body.result as { revision: number }).revision;

  const container = document.createElement('div');
  document.body.append(container);
  const rootApp = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => rootApp.unmount());
    container.remove();
  });

  // 1. Unconfigured real-class workspace: AcceptEstimateAction surfaces actionable setup refusal in [role="alert"].
  let acceptedCount = 0;
  await act(async () => rootApp.render(createElement(AcceptEstimateAction, {
    jobId: 'SYN-UI-1',
    blocked: null,
    estimateRevision: estRev,
    lines: [{ lineId: 'ln-1', name: 'Finish carpentry', itemId: 'itm-1' }],
    onAccepted: () => { acceptedCount += 1; },
  })));
  const openBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Accept estimate');
  assert.ok(openBtn);
  await act(async () => openBtn.click());
  const continueBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Continue');
  assert.ok(continueBtn);
  await act(async () => continueBtn.click());
  const confirmBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent === 'Accept estimate').at(-1);
  assert.ok(confirmBtn);
  await act(async () => confirmBtn.click());
  await settle();

  const alertText = container.querySelector('[role="alert"]')?.textContent ?? '';
  assert.match(alertText, /Settings → Business/);
  assert.match(alertText, /Settings → Documents/);
  assert.match(alertText, /Proposal allowance disclosure/);
  assert.equal(acceptedCount, 0);

  // 2. Business Settings screen: edit Business fields, upload PNG logo, replace with JPEG logo, verify transient read failure alert.
  const businessSection = settingsModel('business').current;
  assert.equal(businessSection.id, 'business');
  await act(async () => rootApp.render(createElement(BillingSettings, { section: businessSection, send: createBillingWriter() })));
  await settle();

  const fillAndBlur = async (rowId: string, value: string) => {
    const row = container.querySelector(`[data-setting="${rowId}"]`);
    assert.ok(row, rowId);
    const field = row.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
    assert.ok(field, rowId);
    await act(async () => { field.focus(); setFieldValue(field, value); });
    await act(async () => { field.blur(); field.dispatchEvent(new window.Event('focusout', { bubbles: true })); });
    await settle();
  };

  await fillAndBlur('business-name', 'Cedarbrook Synthetic Builders LLC');
  await fillAndBlur('business-address', '500 Fir Way\nBellingham, WA 98225');
  await fillAndBlur('business-phone', '360-555-0177');
  await fillAndBlur('business-email', 'hello@cedarbrook-synthetic.example');

  // Upload PNG logo via file input.
  const logoInput = container.querySelector<HTMLInputElement>('[data-setting="business-logo"] input[type="file"]');
  assert.ok(logoInput);
  const pngFile = new window.File([syntheticPng], 'brand.png', { type: 'image/png' });
  Object.defineProperty(logoInput, 'files', { value: [pngFile], configurable: true });
  await act(async () => { logoInput.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await settle();
  assert.ok(container.querySelector('img.settings-logo-thumbnail'), 'PNG logo thumbnail should render');

  // Replace with JPEG logo.
  const jpgFile = new window.File([syntheticJpeg], 'brand.jpg', { type: 'image/jpeg' });
  Object.defineProperty(logoInput, 'files', { value: [jpgFile], configurable: true });
  await act(async () => { logoInput.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await settle();
  const afterLogoSettings = await fx.callOp('billing.get_settings', {});
  assert.equal((afterLogoSettings.body.result as { logo: { mediaType: string } }).logo.mediaType, 'image/jpeg');

  // Transient logo read error shows alert + Retry in LogoThumbnail (never "No logo").
  fx.setFailLogoReads(true);
  await act(async () => rootApp.render(createElement(BillingSettings, { key: 'logo-fail-remount', section: businessSection, send: createBillingWriter() })));
  await settle();
  const logoAlert = container.querySelector('[data-setting="business-logo"] [role="alert"]')?.textContent ?? '';
  assert.match(logoAlert, /logo/i);
  assert.ok(container.querySelector('[data-setting="business-logo"]')?.textContent?.includes('Printed at the top of every document.'));
  fx.setFailLogoReads(false);

  // 3. Documents Settings screen: set Signer + Signer's title, edit & save contract.terms + proposal.allowance_disclosure via WordingDialog.
  const docsSection = settingsModel('documents').current;
  assert.equal(docsSection.id, 'documents');
  await act(async () => rootApp.render(createElement(BillingSettings, { key: 'docs-mount', section: docsSection, send: createBillingWriter() })));
  await settle();

  await fillAndBlur('signer-name', 'Alex Synthetic');
  await fillAndBlur('signer-title', 'Managing Member');

  const editWording = async (rowId: string, bodyText: string) => {
    const viewBtn = container.querySelector<HTMLButtonElement>(`[data-setting="${rowId}"] button`);
    assert.ok(viewBtn, rowId);
    await act(async () => viewBtn.click());
    await settle();
    const editBtn = [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) => b.textContent === 'Edit');
    assert.ok(editBtn, `Edit button for ${rowId}`);
    await act(async () => editBtn.click());
    await settle();
    const textarea = container.querySelector<HTMLTextAreaElement>('dialog textarea');
    assert.ok(textarea, `Textarea for ${rowId}`);
    await act(async () => { setFieldValue(textarea, bodyText); });
    const saveBtn = [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) => b.textContent === 'Save');
    assert.ok(saveBtn, `Save button for ${rowId}`);
    await act(async () => saveBtn.click());
    await settle();
  };

  await editWording('contract.terms', 'UI-saved approved terms for {business} and {customer}.');
  await editWording('proposal.allowance_disclosure', 'UI-saved approved allowance disclosure for selections.');

  // Toggle Lien waiver on every Draw switch.
  const waiverSwitch = container.querySelector<HTMLButtonElement>('#setting-waiver-on-every-draw');
  assert.ok(waiverSwitch);
  const beforeChecked = waiverSwitch.getAttribute('aria-checked');
  await act(async () => waiverSwitch.click());
  await settle();
  assert.notEqual(container.querySelector<HTMLButtonElement>('#setting-waiver-on-every-draw')?.getAttribute('aria-checked'), beforeChecked);

  // 4. Retry AcceptEstimateAction now that Business Settings + approved wording are persisted -> SUCCEEDS!
  await act(async () => rootApp.render(createElement(AcceptEstimateAction, {
    key: 'accept-ready',
    jobId: 'SYN-UI-1',
    blocked: null,
    estimateRevision: estRev,
    lines: [{ lineId: 'ln-1', name: 'Finish carpentry', itemId: 'itm-1' }],
    onAccepted: () => { acceptedCount += 1; },
  })));
  const openBtn2 = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Accept estimate');
  assert.ok(openBtn2);
  await act(async () => openBtn2.click());
  const continueBtn2 = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Continue');
  assert.ok(continueBtn2);
  await act(async () => continueBtn2.click());
  const confirmBtn2 = [...container.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent === 'Accept estimate').at(-1);
  assert.ok(confirmBtn2);
  await act(async () => confirmBtn2.click());
  await settle(15);

  const finalAlert = container.querySelector('[role="alert"]')?.textContent ?? '(none)';
  assert.equal(acceptedCount, 1, `AcceptEstimateAction must succeed after Business Settings and wording setup; alert=${finalAlert}`);

  // 5. Corrupt wording row shows alert + Retry in WordingDialog (never "Not loaded.").
  fx.db.prepare('UPDATE wording_state SET papers_json = ? WHERE singleton = 1').run('{corrupt-json');
  await act(async () => rootApp.render(createElement(BillingSettings, { key: 'docs-damaged', section: docsSection, send: createBillingWriter() })));
  await settle();
  const damagedAlert = container.querySelector('[role="alert"]')?.textContent ?? '';
  assert.match(damagedAlert, /damaged|could not be read/i);
});
