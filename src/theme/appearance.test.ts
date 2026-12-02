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
import { applyMode, applyValues, readTheme, resolvePalette, themeForm, themeKey, themeModes, validateTheme, writeTheme,
  type SavedTheme, type ThemeChoice, type ThemeList } from './theme.js';
import { themeValues } from './values.js';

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
const gruvbox = themePresets.find(({ id }) => id === 'gruvbox')!;
const workshop: SavedTheme = { kind: 'diligent.theme', schema: 1, id: 'theme_a0123456789b', name: 'Workshop',
  startedFrom: 'gruvbox', light: gruvbox.light, dark: gruvbox.dark };
const customOption = { kind: 'custom', id: workshop.id, name: workshop.name, startedFrom: workshop.startedFrom,
  seeds: { light: workshop.light.seeds, dark: workshop.dark.seeds } } as const;

test('import sends only a valid theme without its ID, keeps the choice and shows save refusals and warnings', async () => {
  const fake = page();
  const writes: unknown[] = [];
  const fixture = readFileSync(new URL('../../checks/fixtures/synthetic-comms.theme.json', import.meta.url), 'utf8');
  const theme = JSON.parse(fixture) as SavedTheme;
  const listed = { revision: 3, choice: { mode: 'dark', theme: 'github' }, themes: [{ ...customOption, name: theme.name }] };
  const warning = { form: 'light', check: 'contrast', pair: 'text-muted on sidebar', ratio: 1, least: 3, message: 'Muted text is hard to read.' };
  let refuse!: (response: Response) => void;
  let markSaveReached!: () => void;
  const refusal = new Promise<Response>((resolve) => { refuse = resolve; });
  const saveReached = new Promise<void>((resolve) => { markSaveReached = resolve; });
  fake.browser.fetch = async (url, options) => {
    if (url === '/api/operations/theme.list') return Response.json({ ok: true, result: listed });
    assert.equal(url, '/api/operations/theme.save');
    writes.push(JSON.parse(options!.body as string));
    if (writes.length === 1) {
      markSaveReached();
      return refusal;
    }
    return Response.json({ ok: true, result: { revision: 4, theme: { ...theme, id: 'theme_b0123456789b', name: 'Workshop Dusk 2' }, warnings: [warning] } });
  };
  const appearance = createAppearance(fake.browser as unknown as Window, fake.storage);
  await setImmediate();
  for (const bad of ['{', '[]', '{"kind":"diligent.theme","schema":2}', JSON.stringify({ ...theme, extra: true }),
    JSON.stringify({ ...theme, light: { ...theme.light, set: { accent: 'url(x)' } } }), ' '.repeat(65537)]) {
    await appearance.importTheme(new File([bad], 'bad.theme.json'));
    assert.equal(appearance.read().importStatus?.kind, 'refused');
  }
  assert.deepEqual(writes, []);
  const file = new File([fixture], 'workshop.theme.json');
  const pending = appearance.importTheme(file);
  assert.deepEqual(appearance.read().importStatus, { kind: 'saving' });
  await saveReached;
  refuse(Response.json({ ok: false, error: { code: 'theme_limit', message: 'The raw refusal.' } }));
  await pending;
  assert.deepEqual(appearance.read().importStatus, { kind: 'refused', message: 'There are already 50 themes. Delete one first.' });
  await appearance.importTheme(file);
  const { id: _id, ...portable } = theme;
  assert.equal(writes.length, 2);
  for (const write of writes) {
    const { input, actor } = write as { input: Record<string, unknown>; actor: unknown };
    assert.equal(input.baseRevision, 3);
    assert.equal(typeof input.requestId, 'string');
    assert.deepEqual(input.theme, { ...portable, name: 'Workshop Dusk 2' });
    assert.deepEqual(actor, { kind: 'person' });
  }
  assert.deepEqual(appearance.read().choice, listed.choice);
  assert.equal(appearance.read().customThemes.at(-1)?.name, 'Workshop Dusk 2');
  assert.deepEqual(appearance.read().importStatus, { kind: 'saved', warnings: [warning] });
});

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

test('a selected custom theme persists both maps for boot, refreshes edits and falls back after removal', async () => {
  let remote: ThemeList = { revision: 4, choice: { mode: 'dark', theme: workshop.id }, themes: [customOption], chosenTheme: workshop };
  const fake = page();
  fake.browser.fetch = async (url, init) => {
    if (String(url).endsWith('.choose')) {
      const { input, actor } = JSON.parse(String(init?.body));
      assert.equal(input.baseRevision, remote.revision);
      assert.deepEqual(actor, { kind: 'person' });
      remote = { ...remote, revision: remote.revision + 1, choice: { mode: input.mode, theme: input.theme },
        chosenTheme: input.theme === workshop.id ? workshop : undefined };
      const { themes: _themes, ...choice } = remote;
      return Response.json({ ok: true, result: choice });
    }
    return Response.json({ ok: true, result: remote });
  };
  const row = createAppearance(fake.browser as unknown as Window, fake.storage as Storage);
  await setImmediate();
  assert.deepEqual(row.read().customThemes, [customOption]);
  assert.equal(row.read().choice.theme, workshop.id);
  const cached = readTheme(fake.storage)!;
  assert.deepEqual(Object.keys(cached.light!).length, 60);
  assert.deepEqual(Object.keys(cached.dark!).length, 60);
  for (const mode of ['light', 'dark'] as const) {
    const reload = page(copy(mode, { ...cached, mode }));
    bootIn(reload);
    assert.equal(reload.values.size, 60);
    assert.equal(reload.values.get('--theme-window'), cached[mode]!.window);
  }
  const recovery = page(fake.storage.getItem(themeKey), false, '?theme=default');
  bootIn(recovery);
  recovery.browser.fetch = fake.browser.fetch;
  const recovering = createAppearance(recovery.browser as unknown as Window, recovery.storage as Storage);
  await setImmediate();
  assert.equal(recovery.values.size, 0);
  assert.equal(recovery.storage.getItem(themeKey), null);
  assert.equal(recovering.read().choice.theme, 'github');

  await row.choose('dark', 'tokyo-night');
  assert.equal(readTheme(fake.storage)?.theme, 'tokyo-night');
  await row.choose('dark', workshop.id);
  assert.equal(readTheme(fake.storage)?.theme, workshop.id);
  remote = { ...remote, revision: remote.revision + 1, chosenTheme: { ...workshop,
    dark: { ...workshop.dark, set: { ...workshop.dark.set, window: '#24292e' } } } };
  fake.browser.dispatchEvent(new Event('focus'));
  await setImmediate();
  assert.equal(fake.values.get('--theme-window'), '#24292e');
  assert.equal(readTheme(fake.storage)?.dark?.window, '#24292e');

  remote = { revision: remote.revision + 1, choice: { mode: 'dark', theme: 'github' }, themes: [] };
  fake.browser.dispatchEvent(new Event('focus'));
  await setImmediate();
  assert.deepEqual(row.read().customThemes, []);
  assert.deepEqual(readTheme(fake.storage), { schema: 1, mode: 'dark', theme: 'github' });
  assert.equal(fake.values.size, 0);
});

test('the rendered picker has accessible controls, two swatch strips per row and row-scoped save states', async (t) => {
  const vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false,
    logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] } });
  t.after(() => vite.close());
  const { AppearanceRows } = await vite.ssrLoadModule('/src/theme/AppearanceSection.tsx') as typeof import('./AppearanceSection.tsx');
  const section = settingsModel('appearance').current;
  assert.equal(section.id, 'appearance');
  const state: AppearanceState = { choice: { mode: 'dark', theme: 'tokyo-night' }, customThemes: [], canChoose: true, feedback: 'idle' };
  const appearance = { choose: async () => {}, revert: async () => {}, importTheme: async () => {},
    getTheme: async () => ({ ok: true as const, result: { kind: 'custom' as const, revision: 1, theme: workshop,
      colours: { light: {}, dark: {} }, warnings: [] } }),
    saveTheme: async () => ({ ok: false as const, error: { message: 'Unavailable' } }),
    removeTheme: async () => ({ ok: false as const, error: { message: 'Unavailable' } }) };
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
    assert.ok(row.includes(`aria-label="Export ${preset.name}"`));
    assert.doesNotMatch(row.split('popover="auto"')[0]!, />Export<\/button>/);
    assert.match(row, /popover="auto"[^>]*><button[^>]*>Duplicate<\/button><button[^>]*>Export<\/button><\/div>/);
  }
  const target = { row: 'theme', id: 'tokyo-night' } as const;
  assert.match(render({ target, feedback: 'saving' }).split('data-setting="theme-tokyo-night"')[1]!, /role="status">Saving…/);
  assert.match(render({ target: { row: 'mode' }, feedback: 'saved' }), /role="status">Saved/);
  assert.match(render({ target, error: 'Appearance changed elsewhere.' }).split('data-setting="theme-tokyo-night"')[1]!,
    /role="alert">Appearance changed elsewhere.<\/span><button[^>]*>Revert<\/button>/);

  const empty = markup.split('data-settings-group="your-themes"')[1]!;
  assert.match(empty, /<h3>Your themes<\/h3><div class="theme-group-actions"><button[^>]*>Import<\/button><button[^>]*>New theme<\/button>/);
  assert.match(empty, /No themes of your own yet\./);
  assert.match(empty, /hidden="" type="file" accept="\.json"/);
  assert.doesNotMatch(empty, /type="radio"/);
  const custom = render({ choice: { mode: 'dark', theme: workshop.id }, customThemes: [customOption] });
  assert.equal([...custom.matchAll(/role="radiogroup"/g)].length, 1);
  assert.equal([...custom.matchAll(/name="appearance-theme"/g)].length, 9);
  assert.equal([...custom.matchAll(/ checked=""/g)].length, 1);
  const customRow = custom.split('data-settings-group="your-themes"')[1]!;
  assert.match(customRow, /<h3>Your themes<\/h3>/);
  assert.match(customRow, /Started from Gruvbox/);
  assert.match(customRow, /aria-label="Export Workshop"/);
  assert.match(customRow, /<a href="#\/settings\/appearance\/theme\/theme_a0123456789b">Edit<\/a><button[^>]*>Duplicate<\/button><button[^>]*>Export<\/button><button[^>]*>Delete<\/button>/);
  assert.match(customRow, /<input(?=[^>]*\bvalue="theme_a0123456789b")(?=[^>]*\schecked="")[^>]*>/);
  assert.equal([...customRow.matchAll(/class="theme-swatch"/g)].length, 20);
  assert.match(render({ importStatus: { kind: 'saving' } }), /role="status">Saving…/);
  assert.match(render({ importStatus: { kind: 'refused', message: 'workshop.theme.json is not a theme file.' } }),
    /role="alert">workshop\.theme\.json is not a theme file\./);
  const warnings = ['a', 'b', 'c', 'd'].map((pair) => ({ form: 'light' as const, check: 'contrast' as const,
    pair, ratio: 1, least: 3, message: `Warning ${pair}.` }));
  const saved = render({ importStatus: { kind: 'saved', warnings } });
  assert.match(saved, /Saved with 4 warnings<div>Warning a\.<\/div><div>Warning b\.<\/div><div>Warning c\.<\/div>/);
  assert.doesNotMatch(saved, /Warning d\./);
});

test('an editor preview paints only this tab, restoring the installed choice and publishing only a confirmed save', async () => {
  const first = page();
  const second = page();
  let writeCount = 0;
  const storage = { ...first.storage, setItem(key: string, value: string) { writeCount++; first.storage.setItem(key, value); } };
  const writes: { name: string; input: Record<string, unknown> }[] = [];
  let chosen = workshop;
  let revision = 4;
  let choice = { mode: 'dark', theme: workshop.id };
  const fetchTheme: typeof fetch = async (url, options) => {
    const name = String(url).split('.').at(-1)!;
    const { input, actor } = JSON.parse(options!.body as string);
    assert.deepEqual(actor, { kind: 'person' });
    if (name === 'list') return Response.json({ ok: true, result: { revision, choice, chosenTheme: chosen, themes: [customOption] } });
    writes.push({ name, input });
    if (input.baseRevision !== revision) return Response.json({ ok: false, error: { code: 'stale_base_revision', message: 'Changed elsewhere.' } });
    revision++;
    if (name === 'remove') {
      choice = { ...choice, theme: 'github' };
      return Response.json({ ok: true, result: { revision, choice } });
    }
    assert.equal(name, 'save');
    chosen = input.theme;
    return Response.json({ ok: true, result: { revision, theme: chosen, colours: { light: {}, dark: {} }, warnings: [
      { form: 'dark', pair: 'text-muted on sidebar', message: 'Advisory check.' },
    ] } });
  };
  first.browser.fetch = fetchTheme;
  second.browser.fetch = fetchTheme;
  const tab = createAppearance(first.browser as unknown as Window, storage);
  const observer = createAppearance(second.browser as unknown as Window, storage);
  await setImmediate();
  const before = first.storage.getItem(themeKey);
  writeCount = 0;

  const draft = { ...workshop, dark: { ...workshop.dark, set: { ...workshop.dark.set, window: '#242424' } } };
  tab.paintPreview({ form: 'light', values: { ...resolvePalette(draft.light, 'light'), window: '#dedede' } });
  assert.equal(first.attributes.get('data-mode'), 'light');
  assert.equal(first.values.get('--theme-window'), '#dedede');
  assert.equal(second.attributes.get('data-mode'), 'dark');
  assert.equal(second.values.get('--theme-window'), resolvePalette(workshop.dark, 'dark').window);
  first.browser.dispatchEvent(new Event('focus'));
  second.browser.dispatchEvent(new Event('focus'));
  await setImmediate();
  assert.equal(first.values.get('--theme-window'), '#dedede');
  assert.equal(first.storage.getItem(themeKey), before);
  assert.equal(writeCount, 0);
  assert.equal(writes.length, 0);
  tab.paintPreview();
  assert.equal(first.attributes.get('data-mode'), 'dark');
  assert.equal(first.values.get('--theme-window'), resolvePalette(workshop.dark, 'dark').window);

  const stale = await tab.saveTheme(draft, 3);
  assert.equal(stale.ok ? null : stale.error.code, 'stale_base_revision');
  assert.equal(writeCount, 0);
  const saved = await tab.saveTheme(draft, 4);
  assert.ok(saved.ok);
  assert.equal(saved.result.warnings[0]?.form, 'dark');
  assert.deepEqual(writes[1]?.input.theme, draft);
  assert.equal(writes[1]?.input.baseRevision, 4);
  assert.equal(typeof writes[1]?.input.requestId, 'string');
  assert.equal(writeCount, 1);
  assert.equal(readTheme(storage)?.dark?.window, '#242424');
  second.browser.dispatchEvent(Object.assign(new Event('storage'), { key: themeKey, newValue: first.storage.getItem(themeKey) }));
  assert.equal(second.values.get('--theme-window'), '#242424');
  assert.equal(observer.read().choice.theme, workshop.id);
  const reload = page(first.storage.getItem(themeKey));
  bootIn(reload);
  assert.equal(reload.values.get('--theme-window'), '#242424');

  assert.ok((await tab.removeTheme(workshop.id)).ok);
  assert.equal(first.values.size, 0);
  assert.deepEqual(readTheme(storage), { schema: 1, mode: 'dark', theme: 'github' });
});

test('Draws renders the status word with transparent money tints in a valid custom theme', async (t) => {
  const vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false,
    logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] } });
  t.after(() => vite.close());
  const { StatusWord } = await vite.ssrLoadModule('/src/draws/DrawHelperPanel.tsx') as typeof import('../draws/DrawHelperPanel.tsx');
  const clearTints = { 'money-green-tint': '#407b5800', 'money-yellow-tint': '#a5761400', 'money-red-tint': '#9d000600' };
  const valid = validateTheme({ ...workshop, light: { ...workshop.light, set: { ...workshop.light.set, ...clearTints } },
    dark: { ...workshop.dark, set: { ...workshop.dark.set, ...clearTints } } }, { values: themeValues, presets: themePresets });
  assert.ok(valid.ok);
  const fake = page(copy('light', { theme: workshop.id, ...valid.colours }));
  bootIn(fake);
  for (const [value, tint] of Object.entries(clearTints)) {
    assert.equal(fake.values.get('--theme-' + value), tint);
    assert.ok(tint.endsWith('00'), 'the sheet backing shows through this tint');
  }
  for (const [tone, label] of [['red', 'Loss'], ['yellow', 'Below target'], ['green', 'Above target']] as const) {
    const markup = renderToStaticMarkup(createElement(StatusWord, { row: { status: { tone, label } } }));
    assert.equal(markup, `<span class="status-text tone-${tone}">${label}</span>`);
  }
});
