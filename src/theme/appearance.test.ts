import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { settingsModel } from '../settings/sections.ts';
import { createAppearance, type AppearanceState } from './appearance.ts';
import { themePresets } from './presets.js';
import { applyMode, applyValues, readTheme, resolvePalette, themeForm, themeKey, themeModes, writeTheme, type ThemeChoice } from './theme.js';

function page(raw: string | null = null, dark = false, search = '', blocked = false) {
  const values = new Map<string, string>();
  const attributes = new Map<string, string>();
  const storage = {
    getItem(key: string) {
      assert.equal(key, themeKey);
      if (blocked) throw new Error('Blocked storage');
      return raw;
    },
    setItem(key: string, value: string) { assert.equal(key, themeKey); if (blocked) throw new Error('Blocked storage'); raw = value; },
    removeItem(key: string) { assert.equal(key, themeKey); raw = null; },
  };
  const document = Object.assign(new EventTarget(), {
    documentElement: {
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
      style: {
        setProperty: (name: string, value: string) => values.set(name, value),
        removeProperty: (name: string) => values.delete(name),
        item: (i: number) => [...values.keys()][i],
        get length() { return values.size; },
      },
    },
  });
  const device = Object.assign(new EventTarget(), { matches: dark });
  const location = { search };
  const browser = Object.assign(new EventTarget(), { document, matchMedia: () => device, location, crypto: globalThis.crypto, fetch: globalThis.fetch });
  return { attributes, browser, device, document, location, storage, values };
}

const boot = readFileSync(new URL('../../public/theme/theme-boot.js', import.meta.url), 'utf8');
const copy = (mode: string, extra = {}) => JSON.stringify({ schema: 1, mode, theme: 'github', ...extra });
const invalidCopies = [null, 'not JSON', copy('dark', { schema: 2 }), copy('amber')];

function bootIn(fake: ReturnType<typeof page>) {
  runInNewContext(boot, {
    document: fake.document, localStorage: fake.storage, matchMedia: fake.browser.matchMedia,
    location: fake.location, URLSearchParams,
  });
}

test('the classic boot follows System and forces the other modes before the app', () => {
  for (const mode of themeModes) {
    const fake = page(copy(mode), mode === 'light');
    bootIn(fake);
    assert.equal(fake.attributes.get('data-mode'), mode === 'system' ? undefined : mode);
  }
  for (const raw of invalidCopies) {
    const fake = page(raw);
    bootIn(fake);
    assert.equal(fake.attributes.size, 0);
    assert.equal(fake.values.size, 0);
  }
  const blocked = page(copy('dark'), false, '', true);
  assert.doesNotThrow(() => bootIn(blocked));
  assert.equal(blocked.attributes.size, 0);
});

const tokyo = themePresets.find(({ id }) => id === 'tokyo-night')!;
const tokyoLight = resolvePalette(tokyo.light, 'light');
const tokyoDark = resolvePalette(tokyo.dark, 'dark');
const tokyoMaps = { theme: tokyo.id, light: tokyoLight, dark: tokyoDark };

test('the classic boot applies all 60 values before the app in each mode against both device schemes', () => {
  for (const dark of [false, true]) {
    for (const mode of themeModes) {
      const fake = page(copy(mode, tokyoMaps), dark);
      bootIn(fake);
      const final = themeForm(mode, fake.device) === 'dark' ? tokyoDark : tokyoLight;
      assert.equal(fake.values.size, 60);
      assert.deepEqual(Object.fromEntries(fake.values), Object.fromEntries(
        Object.entries(final).map(([name, value]) => ['--theme-' + name, value])));
    }
  }
});

test('boot and the module use the current form and skip invalid names and colours', () => {
  const maps = { light: { window: '#abcdef', text: '#EFab2312', Bad: '#ffffff', border: '#bad' }, dark: { window: '#111111' } };
  const light = page(copy('light', maps), true);
  bootIn(light);
  assert.deepEqual([...light.values], [['--theme-window', '#abcdef'], ['--theme-text', '#EFab2312']]);
  const read = readTheme(light.storage);
  assert.deepEqual(read?.light, { window: '#abcdef', text: '#EFab2312' });
  const dark = page(copy('system', maps), true);
  bootIn(dark);
  assert.deepEqual([...dark.values], [['--theme-window', '#111111']]);
  const recovery = page(copy('dark', maps), false, '?theme=default');
  bootIn(recovery);
  assert.equal(recovery.storage.getItem(themeKey), null);
  assert.equal(recovery.attributes.size + recovery.values.size, 0);
});

test('the module tolerates bad storage and can read, write, apply and clear a choice', () => {
  for (const raw of invalidCopies) assert.equal(readTheme(page(raw).storage), null);
  const storage = page().storage;
  writeTheme(storage, { mode: 'dark', theme: 'github' });
  assert.deepEqual(readTheme(storage), { schema: 1, mode: 'dark', theme: 'github' });
  const blocked = page(copy('dark'), false, '', true);
  assert.equal(readTheme(blocked.storage), null);
  assert.doesNotThrow(() => writeTheme(blocked.storage, { mode: 'dark', theme: 'github' }));
  const fake = page();
  for (const matches of [false, true]) {
    for (const mode of themeModes) assert.equal(themeForm(mode, { matches }), mode === 'system' ? matches ? 'dark' : 'light' : mode);
  }
  const document = fake.document as unknown as Document;
  applyMode(document, 'dark');
  assert.equal(fake.attributes.get('data-mode'), 'dark');
  applyMode(document, 'system');
  assert.equal(fake.attributes.size, 0);
  applyValues(document, { window: '#ffffff', Bad: '#ffffff', text: 'red' });
  assert.deepEqual([...fake.values], [['--theme-window', '#ffffff']]);
  applyValues(document);
  assert.equal(fake.values.size, 0);
});

test('the row paints optimistically, persists confirmed saves, and restores the saved choice on a refusal', async () => {
  const fake = page(copy('light'));
  let saved = { revision: 2, choice: { mode: 'light', theme: 'github' } };
  let refuse = false;
  fake.browser.fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.deepEqual(request.actor, { kind: 'person' });
    if (request.input.mode) {
      assert.equal(request.input.baseRevision, saved.revision);
      if (refuse) return Response.json({ ok: false, error: { message: 'Appearance changed elsewhere.' } }, { status: 409 });
      saved = { revision: saved.revision + 1, choice: { mode: request.input.mode, theme: 'github' } };
    }
    return Response.json({ ok: true, result: saved });
  };
  const row = createAppearance(fake.browser as unknown as Window, fake.storage as Storage);
  await setImmediate();
  assert.equal(row.read().choice.mode, 'light');
  const dark = row.choose('dark');
  assert.equal(row.read().feedback, 'saving');
  assert.equal(fake.attributes.get('data-mode'), 'dark');
  assert.equal(readTheme(fake.storage)?.mode, 'light');
  await dark;
  assert.equal(row.read().feedback, 'saved');
  assert.equal(readTheme(fake.storage)?.mode, 'dark');
  refuse = true;
  await row.choose('system');
  assert.equal(row.read().error, 'Appearance changed elsewhere.');
  assert.equal(row.read().choice.mode, 'dark');
  assert.equal(fake.attributes.get('data-mode'), 'dark');
  assert.equal(readTheme(fake.storage)?.mode, 'dark');
  await row.revert();
  assert.equal(row.read().error, undefined);
});

function withInstall(fake: ReturnType<typeof page>, choice: ThemeChoice) {
  let revision = 1;
  let refusal = false;
  const inputLog: Record<string, unknown>[] = [];
  fake.browser.fetch = async (url, init) => {
    const { input, actor } = JSON.parse(String(init?.body));
    assert.deepEqual(actor, { kind: 'person' });
    if (String(url).endsWith('.choose')) {
      inputLog.push(input);
      assert.equal(input.baseRevision, revision);
      if (refusal) return Response.json({ ok: false, error: { message: 'Appearance changed elsewhere.' } });
      choice = { mode: input.mode, theme: input.theme ?? choice.theme };
      revision++;
    }
    return Response.json({ ok: true, result: { choice, revision } });
  };
  return {
    appearance: createAppearance(fake.browser as unknown as Window, fake.storage as Storage),
    set serverChoice(next: ThemeChoice) { choice = next; revision++; },
    set refusal(next: boolean) { refusal = next; },
    inputLog,
  };
}

test('refresh keeps both maps, updates an older one, and recognizes device and other tab changes', async () => {
  const fake = page(copy('system', { ...tokyoMaps, light: { ...tokyoLight, window: '#aabbcc' } }));
  bootIn(fake);
  assert.equal(fake.values.get('--theme-window'), '#aabbcc');
  const install = withInstall(fake, { mode: 'system', theme: 'tokyo-night' });
  await setImmediate();
  assert.deepEqual(readTheme(fake.storage), { schema: 1, mode: 'system', ...tokyoMaps });
  assert.equal(fake.values.get('--theme-window'), tokyoLight.window);
  fake.browser.dispatchEvent(new Event('focus'));
  await setImmediate();
  assert.deepEqual(readTheme(fake.storage), { schema: 1, mode: 'system', ...tokyoMaps });
  fake.device.matches = true;
  fake.device.dispatchEvent(new Event('change'));
  assert.equal(fake.values.get('--theme-window'), tokyoDark.window);
  await install.appearance.choose('light');
  assert.equal(fake.attributes.get('data-mode'), 'light');
  assert.equal(fake.values.get('--theme-window'), tokyoLight.window);
  assert.equal('theme' in install.inputLog[0]!, false);

  install.serverChoice = { mode: 'system', theme: 'github' };
  writeTheme(fake.storage, { mode: 'system', theme: 'github' });
  fake.browser.dispatchEvent(Object.assign(new Event('storage'), { key: themeKey, newValue: fake.storage.getItem(themeKey) }));
  assert.equal(fake.values.size, 0);
  assert.equal(install.appearance.read().choice.theme, 'github');
  await setImmediate();
  assert.deepEqual(readTheme(fake.storage), { schema: 1, mode: 'system', theme: 'github' });
});

test('choosing a starter paints its active form and a refusal restores the confirmed theme on the right row', async () => {
  const fake = page(copy('dark'));
  const install = withInstall(fake, { mode: 'dark', theme: 'github' });
  await setImmediate();
  const saved = install.appearance.choose('dark', 'tokyo-night');
  assert.equal(fake.values.get('--theme-window'), tokyoDark.window);
  assert.equal(install.appearance.read().feedback, 'saving');
  assert.deepEqual(install.appearance.read().target, { row: 'theme', id: 'tokyo-night' });
  assert.deepEqual(readTheme(fake.storage), { schema: 1, mode: 'dark', theme: 'github' });
  await saved;
  assert.deepEqual(readTheme(fake.storage), { schema: 1, mode: 'dark', ...tokyoMaps });
  install.refusal = true;
  const refused = install.appearance.choose('dark', 'github');
  assert.equal(fake.values.size, 0);
  await refused;
  assert.equal(fake.values.get('--theme-window'), tokyoDark.window);
  assert.deepEqual(install.appearance.read().target, { row: 'theme', id: 'github' });
  assert.equal(install.appearance.read().error, 'Appearance changed elsewhere.');
  await install.appearance.revert();
  assert.equal(install.appearance.read().error, undefined);
});

test('an unknown choice falls back and is rewritten, and choosing a theme ends recovery', async () => {
  const fake = page(copy('light', { ...tokyoMaps, theme: 'unknown' }));
  bootIn(fake);
  const unknown = withInstall(fake, { mode: 'light', theme: 'unknown' });
  assert.equal(fake.values.size, 0);
  await setImmediate();
  assert.equal(unknown.appearance.read().choice.theme, 'github');
  assert.deepEqual(readTheme(fake.storage), { schema: 1, mode: 'light', theme: 'github' });

  const recovery = page(copy('dark', tokyoMaps), false, '?theme=default');
  bootIn(recovery);
  const recovered = withInstall(recovery, { mode: 'dark', theme: 'tokyo-night' });
  await setImmediate();
  assert.equal(recovered.appearance.read().choice.theme, 'github');
  assert.equal(recovery.storage.getItem(themeKey), null);
  await recovered.appearance.choose('system', 'tokyo-night');
  assert.equal(recovery.values.get('--theme-window'), tokyoLight.window);
  assert.deepEqual(readTheme(recovery.storage), { schema: 1, mode: 'system', ...tokyoMaps });
});

test('the rendered picker has accessible controls, two swatch strips per row and row-scoped save states', async (t) => {
  const vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false,
    logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] } });
  t.after(() => vite.close());
  const { AppearanceRows } = await vite.ssrLoadModule('/src/theme/AppearanceSection.tsx') as typeof import('./AppearanceSection.tsx');
  const section = settingsModel('appearance').current;
  assert.equal(section.id, 'appearance');
  const state = { choice: { mode: 'dark', theme: 'tokyo-night' } as const, canChoose: true, feedback: 'idle' as const };
  const appearance = { choose: async () => {}, revert: async () => {} };
  const render = (updates: Partial<AppearanceState> = {}) =>
    renderToStaticMarkup(createElement(AppearanceRows, { appearance, groups: section.groups, state: { ...state, ...updates } }));
  const markup = render();
  assert.match(markup, /role="radiogroup" aria-label="Theme"/);
  assert.equal([...markup.matchAll(/type="radio"/g)].length, 8);
  assert.match(markup, /aria-pressed="true"[^>]*>Dark<\/button>/);
  assert.match(markup, /<input(?=[^>]*\bvalue="tokyo-night")(?=[^>]*\schecked="")[^>]*>/);
  assert.equal([...markup.matchAll(/ checked=""/g)].length, 1);
  assert.doesNotMatch(markup, /\sstyle=|<script\b/);
  assert.doesNotMatch(markup, /role="status"/);
  for (const preset of themePresets) {
    const id = 'theme-' + preset.id;
    const row = markup.split(`data-setting="${id}"`)[1]!.split('class="theme-option"')[0]!;
    assert.ok(row.includes(`aria-label="${preset.name}" aria-describedby="setting-${id}-description"`));
    assert.ok(row.includes(preset.source.replaceAll("'", '&#x27;')));
    assert.equal([...row.matchAll(/class="theme-swatch"/g)].length, 20, id);
    assert.match(row, /data-form="light"[\s\S]*data-form="dark"/);
  }
  const target = { row: 'theme', id: 'tokyo-night' } as const;
  assert.match(render({ target, feedback: 'saving' }).split('data-setting="theme-tokyo-night"')[1]!, /role="status">Saving…/);
  assert.match(render({ target: { row: 'mode' }, feedback: 'saved' }), /role="status">Saved/);
  assert.match(render({ target, error: 'Appearance changed elsewhere.' }).split('data-setting="theme-tokyo-night"')[1]!,
    /role="alert">Appearance changed elsewhere.<\/span><button[^>]*>Revert<\/button>/);
});
