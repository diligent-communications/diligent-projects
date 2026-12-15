import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { basicColours, changeColour, colourCanShowThrough, copyTheme, draftChanged, resetForm, themeNameError, valueGroups, warningsByRow } from './editor.ts';
import { themePresets } from './presets.js';
import { resolvePalette, type SavedTheme } from './theme.js';
import { themeValues } from './values.js';

const neutral = themePresets.find(({ id }) => id === 'neutral')!;
const workshop: SavedTheme = { kind: 'diligent.theme', schema: 1, id: 'theme_000000000001', name: 'Workshop',
  startedFrom: neutral.id, light: neutral.light, dark: neutral.dark };

test('drafts update calculated values, keep overrides, reset a value and restore one saved form', () => {
  assert.equal(draftChanged(workshop, workshop), false);
  const override = changeColour(workshop, 'light', { value: 'header' }, '#303030');
  assert.equal(override.error, undefined);
  const seed = changeColour(override.theme, 'light', { seed: 'window' }, '#d2d2d2');
  assert.equal(seed.error, undefined);
  const calculated = resolvePalette({ seeds: seed.theme.light.seeds }, 'light');
  const resolved = resolvePalette(seed.theme.light, 'light');
  for (const { name } of themeValues) assert.equal(resolved[name], name === 'header' ? '#303030' : calculated[name], name);
  assert.equal(resolved.content, '#d2d2d2');
  assert.equal(draftChanged(workshop, seed.theme), true);
  const reset = changeColour(seed.theme, 'light', { value: 'header' });
  assert.equal(reset.error, undefined);
  assert.equal(resolvePalette(reset.theme.light, 'light').header, '#d2d2d2');
  assert.equal(reset.theme.light.set?.header, undefined);
  const dark = changeColour(reset.theme, 'dark', { seed: 'window' }, '#151515').theme;
  const restored = resetForm(dark, workshop, 'light');
  assert.deepEqual(restored.light, workshop.light);
  assert.deepEqual(restored.dark, dark.dark);
  assert.equal(draftChanged(workshop, resetForm(restored, workshop, 'dark')), false);
});

test('copying strips identity, preserves both palettes, and validates the trimmed name', () => {
  const copy = copyTheme(workshop, ' Workshop copy ');
  assert.equal(copy.id, undefined);
  assert.equal(copy.name, 'Workshop copy');
  assert.deepEqual(copy.light, workshop.light);
  assert.deepEqual(copy.dark, workshop.dark);
  assert.equal(copy.startedFrom, workshop.startedFrom);
  assert.equal(themeNameError('A'.repeat(64)), undefined);
  assert.equal(themeNameError('🎨'.repeat(64)), undefined);
  for (const name of [' ', 'A'.repeat(65), 'Two\nlines']) assert.ok(themeNameError(name));
});

test('advisory contrast applies to the edited form and money colours keep their last valid value', () => {
  const lowContrast = changeColour(workshop, 'light', { seed: 'muted' }, workshop.light.seeds.sidebar);
  assert.equal(lowContrast.error, undefined);
  assert.ok(warningsByRow(lowContrast.theme, 'light').get('seed-muted')?.some(({ pair }) => pair === 'text-muted on sidebar'));
  assert.equal(warningsByRow(lowContrast.theme, 'dark').size, 0);
  for (const seed of ['green', 'yellow', 'red'] as const) {
    const basic = changeColour(workshop, 'dark', { seed }, '#0077ff');
    assert.equal(basic.theme, workshop);
    assert.match(basic.error ?? '', /stays a .* hue from .* This one is /);
    for (const role of ['text', 'tint', 'edge']) {
      const advanced = changeColour(workshop, 'light', { value: `money-${seed}-${role}` }, '#0077ff');
      assert.equal(advanced.theme, workshop);
      assert.match(advanced.error ?? '', /stays a .* hue from /);
    }
  }
  assert.equal(colourCanShowThrough(workshop.dark, 'dark', 'backdrop'), true);
  assert.equal(changeColour(workshop, 'dark', { value: 'backdrop' }, '#abcdef90').theme.dark.set?.backdrop, '#abcdef90');
  assert.equal(changeColour(workshop, 'dark', { seed: 'window' }, '#abcdef90').theme, workshop);
  assert.equal(changeColour(workshop, 'dark', { value: 'text' }, '#abcdef90').theme, workshop);
});

test('rendered editor uses shared rows, closed value groups, accessible warnings and swatches without inline CSS', async (t) => {
  const vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent',
    appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
  t.after(() => vite.close());
  const { ThemeEditorRows } = await vite.ssrLoadModule('/src/theme/ThemeEditor.tsx') as typeof import('./ThemeEditor.tsx');
  const noisy = changeColour(workshop, 'light', { seed: 'muted' }, workshop.light.seeds.sidebar).theme;
  const draft = changeColour(noisy, 'light', { value: 'header' }, '#fffffe').theme;
  const html = renderToStaticMarkup(createElement(ThemeEditorRows, { draft, form: 'light', rowVersion: 0, change: () => undefined }));
  assert.equal((html.match(/data-setting="seed-/g) ?? []).length, basicColours.length);
  assert.match(html, /type="color"[^>]*aria-label="Window colour picker"/);
  assert.match(html, /id="theme-seed-window-hex"[^>]*aria-label="Window colour hex value"/);
  assert.equal((html.match(/data-setting="value-/g) ?? []).length, 60);
  assert.equal((html.match(/<details class="settings-block theme-value-group"/g) ?? []).length, valueGroups.size);
  assert.doesNotMatch(html, /<details[^>]*\bopen=|\sstyle=|<script\b/);
  assert.match(html, /The frame <span[^>]*>· 1 set<\/span>/);
  assert.match(html, /<label[^>]*>Status bar<\/label><span[^>]*>The status bar\.<\/span>/);
  assert.match(html, /aria-label="Reset Header"[^>]*>Reset<\/button>/);
  assert.match(html, /\d+ colour warnings?/);
  assert.match(html, /aria-describedby="setting-seed-muted-description theme-seed-muted-hex-notes"/);
  assert.match(html, /role="status">Muted text on Sidebar reads at 1 to 1\. 4\.5 or more is easy to read\./);
});

test('a basic colour shows three warnings and discloses the remainder while the summary counts all', async (t) => {
  const vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent',
    appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
  t.after(() => vite.close());
  const { ThemeEditorRows } = await vite.ssrLoadModule('/src/theme/ThemeEditor.tsx') as typeof import('./ThemeEditor.tsx');
  const draft = changeColour(workshop, 'light', { seed: 'muted' }, workshop.light.seeds.sidebar).theme;
  const notices = warningsByRow(draft, 'light').get('seed-muted')!;
  assert.equal(notices.length, 14);
  const render = (subset: typeof notices) => renderToStaticMarkup(createElement(ThemeEditorRows, {
    draft, form: 'light', rowVersion: 0, change: () => undefined, notices: subset,
  }));
  const html = render(notices);
  const notes = /id="theme-seed-muted-hex-notes">(.*?)<\/div>/.exec(html)![1]!;
  const [visible, remaining] = notes.split('<details class="theme-warning-more">');
  assert.match(html, />14 colour warnings<\/button>/);
  assert.equal((visible!.match(/role="status"/g) ?? []).length, 3);
  assert.match(visible!, /Muted text on Content[\s\S]+Muted text on Sheet[\s\S]+Muted text on Sidebar/);
  assert.match(remaining!, /^<summary[^>]*>and 11 more<\/summary>/);
  assert.equal((remaining!.match(/role="status"/g) ?? []).length, 11);
  assert.doesNotMatch(render(notices.slice(0, 3)), /theme-warning-more/);
});
