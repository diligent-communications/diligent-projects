import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { createAppearance } from './appearance.ts';
import { applyMode, applyValues, readTheme, themeForm, themeKey, themeModes, writeTheme } from './theme.js';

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
  const jsx = readFileSync(new URL('./AppearanceSection.tsx', import.meta.url), 'utf8');
  assert.match(jsx, /aria-pressed=\{state\.choice\.mode === mode\}/);
  assert.match(jsx, /refusal=\{state\.error \? \{ message: state\.error, revert: /);
  assert.match(jsx, /'Saving…' : 'Saved'/);
});
