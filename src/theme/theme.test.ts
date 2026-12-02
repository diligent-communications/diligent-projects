import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { colourSnapshot, cssDeclarations, readColourBaseline } from '../../checks/theme-colours.ts';
import { themePrefix, themeSchema, themeValues } from './values.js';

const src = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, src), 'utf8').replaceAll('\r\n', '\n');
const dark = '(prefers-color-scheme: dark)';
const systemDark = ':root:where(:not([data-mode="light"]))';
const forcedLight = ':root:where([data-mode="light"])';
const forcedDark = ':root:where([data-mode="dark"])';
const primer = /--(?:(?:fg|bg|border)Color-|control-(?:transparent-)?bgColor-|overlay-backdrop-bgColor|shadow-floating-)[\w-]*/g;

// Frozen schema 1 as specified in issue #95.
const schema = [
  ["The frame", 'window content sidebar header tabs panel statusbar menu dialog backdrop'],
  ["Text", 'text text-muted text-on-accent'],
  ["Lines", 'border border-muted focus'],
  ["Accent", 'accent accent-text accent-tint'],
  ["Controls and states", 'control control-hover control-active input hover selected neutral-tint fill-muted'],
  ["The sheet", 'sheet sheet-header sheet-rule band-category band-category-text band-sub band-sub-text row-hover row-selected row-muted total'],
  ["Status", 'success-text success-tint success-edge attention-text attention-tint attention-edge danger-text danger-tint danger-edge done-text done-tint'],
  ["Money rows", 'money-green-text money-green-tint money-green-edge money-yellow-text money-yellow-tint money-yellow-edge money-red-text money-red-tint money-red-edge money-gray-text'],
  ["Shadow", 'shadow'],
];
const expectedRegistry = schema.flatMap(([group, names]) => names!.split(' ').map((name) => ({ name, group })));
const expectedProperties = expectedRegistry.map(({ name }) => `--theme-${name}`);
const primerEquivalents = {
  '--bgColor-default': 'window content header tabs panel menu dialog input sheet',
  '--bgColor-inset': 'sidebar statusbar',
  '--overlay-backdrop-bgColor': 'backdrop',
  '--fgColor-default': 'text band-sub-text',
  '--fgColor-muted': 'text-muted money-gray-text',
  '--fgColor-onEmphasis': 'text-on-accent band-category-text',
  '--borderColor-default': 'border',
  '--borderColor-muted': 'border-muted sheet-rule',
  '--borderColor-accent-emphasis': 'focus',
  '--bgColor-accent-emphasis': 'accent',
  '--fgColor-accent': 'accent-text',
  '--bgColor-accent-muted': 'accent-tint',
  '--control-bgColor-rest': 'control',
  '--control-bgColor-hover': 'control-hover',
  '--control-bgColor-active': 'control-active row-selected',
  '--control-transparent-bgColor-hover': 'hover',
  '--control-transparent-bgColor-selected': 'selected',
  '--bgColor-neutral-muted': 'neutral-tint',
  '--bgColor-muted': 'fill-muted sheet-header band-sub total',
  '--bgColor-emphasis': 'band-category',
  '--fgColor-success': 'success-text money-green-text',
  '--bgColor-success-muted': 'success-tint money-green-tint',
  '--borderColor-success-emphasis': 'success-edge money-green-edge',
  '--fgColor-attention': 'attention-text money-yellow-text',
  '--bgColor-attention-muted': 'attention-tint money-yellow-tint',
  '--borderColor-attention-emphasis': 'attention-edge money-yellow-edge',
  '--fgColor-danger': 'danger-text money-red-text',
  '--bgColor-danger-muted': 'danger-tint money-red-tint',
  '--borderColor-danger-emphasis': 'danger-edge money-red-edge',
  '--fgColor-done': 'done-text',
  '--bgColor-done-muted': 'done-tint',
};

function declarations(css: string, selector: string, media?: string): [property: string, value: string][] {
  const entries = cssDeclarations(css).filter((entry) =>
    entry.selector === selector.replace(/\s+/g, ' ') && entry.context.join(' ') === (media ? `@media ${media}` : ''));
  assert.ok(entries.length, `Missing ${selector} in ${media ?? 'the default palette'}`);
  return entries.map(({ property, value }) => [property, value]);
}

const themeCss = read('theme/theme.css');
const palette = (selector: string, media?: string) => declarations(themeCss, selector, media).filter(([name]) => name.startsWith(themePrefix));
const valuesCss = (media?: string) => media ? palette(systemDark, media) : palette(':root');

test('theme schema 1 has the 60 ordered names and groups in both palettes', () => {
  assert.equal(themeSchema, 1);
  assert.equal(themePrefix, '--theme-');
  assert.deepEqual(themeValues.map(({ name, group }) => ({ name, group })), expectedRegistry);
  for (const { label, description } of themeValues) {
    assert.ok(label.trim());
    assert.ok(description.trim() && !description.includes('\n'));
  }
  for (const media of [undefined, dark]) {
    const values = valuesCss(media);
    assert.deepEqual(values.map(([name]) => name), expectedProperties);
    for (const [, value] of values) assert.match(value, /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/);
  }
  assert.deepEqual(palette(forcedDark), valuesCss(dark));
  assert.deepEqual(cssDeclarations(themeCss).filter(({ property }) => property.startsWith(themePrefix)).map(({ property }) => property),
    [...expectedProperties, ...expectedProperties, ...expectedProperties]);
  for (const file of ['theme/theme.css', 'theme/values.js', 'theme/theme.js', 'theme/presets.js', '../public/theme/theme-boot.js']) {
    assert.doesNotMatch(read(file), /\bimport\b|\burl\s*\(/i);
  }
  assert.doesNotMatch(read('theme/values.js'), /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|color-mix)a?\(/i);
});

test('explicit modes hold against the device scheme and set the browser scheme', () => {
  assert.deepEqual(declarations(themeCss, forcedLight), [['color-scheme', 'light']]);
  assert.equal(new Map(declarations(themeCss, forcedDark)).get('color-scheme'), 'dark');
  assert.equal(new Map(declarations(themeCss, systemDark, dark)).get('color-scheme'), 'dark');
});

test('both theme palettes retain the Primer defaults and the two reserved row colours', () => {
  for (const media of [undefined, dark]) {
    const originals = new Map([
      ...declarations(read('design/tokens.css'), ':root', media),
      ...declarations(read('design/projects.css'), ':root', media),
    ]);
    const palette = new Map(valuesCss(media));
    for (const [original, names] of Object.entries(primerEquivalents)) {
      assert.ok(originals.has(original), original);
      for (const name of names.split(' ')) assert.equal(palette.get(themePrefix + name), originals.get(original), name);
    }
    assert.equal(palette.get('--theme-shadow'), originals.get('--shadow-floating-small')?.match(/-3px (#[0-9a-f]{6})[0-9a-f]{2},/)?.[1]);
    assert.equal(palette.get('--theme-row-hover'), palette.get('--theme-text') + '0a');
    assert.equal(palette.get('--theme-row-muted'), media ? '#14181e' : '#f8f8f9');
  }
});

test('the browser-ready shared files match their recorded LF byte counts and hashes', () => {
  const record = read('theme/SHARED.md');
  assert.match(record, /Theme schema: 1/);
  const files = [...record.matchAll(/^\| `([^\x60]+)` \| (\d+) \| `([0-9a-f]{64})` \|$/gm)];
  assert.deepEqual(files.map(([, file]) => file), ['theme.css', 'values.js', 'theme.js', 'theme-boot.js', 'presets.js', 'LICENSE-THEMES']);
  for (const [, file, bytes, sha] of files) {
    const value = read(file === 'theme-boot.js' ? `../public/theme/${file}` : `theme/${file}`);
    assert.equal(Buffer.byteLength(value), Number(bytes), file);
    assert.equal(createHash('sha256').update(value).digest('hex'), sha, file);
  }
});

test('the shell names theme surfaces and the screen bridge covers remaining Primer consumers', () => {
  for (const file of ['design/ui.css', 'schedule/schedule.css', 'design/paper.css']) {
    assert.doesNotMatch(read(file), primer, file);
  }
  const bridge = declarations(read('design/theme-bridge.css'), ':root', 'screen');
  const aliases = new Map(bridge);
  for (const file of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.css')) continue;
    const path = join(file.parentPath, file.name);
    for (const { value } of cssDeclarations(readFileSync(path, 'utf8'))) {
      for (const name of value.match(primer) ?? []) assert.ok(aliases.has(name), `${name} in ${file.name}`);
    }
  }
  for (const [name, value] of bridge) {
    const target = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
    assert.ok(target && [...expectedProperties, '--shadow-small', '--shadow-large'].includes(target), name);
    assert.ok(!name.startsWith('--rs-'), name);
  }
  const grid = {
    '--paper': 'sheet', '--dg-row-alt': 'sheet', '--ink': 'text', '--ink-mid': 'text-muted',
    '--border': 'border', '--accent': 'accent-text', '--on-accent': 'text-on-accent', '--late': 'attention-text',
    '--dg-header-bg': 'sheet-header', '--dg-row-rule-color': 'sheet-rule', '--dg-column-rule-color': 'sheet-rule',
  };
  for (const [name, theme] of Object.entries(grid)) assert.equal(aliases.get(name), `var(--theme-${theme})`, name);
  assert.match(read('main.tsx'), /import '\.\/design\/tokens\.css';\nimport '\.\/theme\/theme\.css';\nimport '\.\/design\/grid-vars\.css';[\s\S]*import '\.\/design\/theme-bridge\.css';/);
});

test('paper and print use all 60 light values and paper keeps its nine approved colours', () => {
  const css = read('design/projects.css');
  const page = declarations(css, '.paper,\n.invoice-face,\n.packet-sheet,\n.draw-packet');
  const print = declarations(css, ':root', 'print');
  assert.deepEqual(page.filter(([name]) => name.startsWith(themePrefix)), valuesCss());
  assert.deepEqual(print.filter(([name]) => name.startsWith(themePrefix)), valuesCss());
  assert.equal([...css.slice(css.indexOf('@media print')).matchAll(/--theme-[a-z-]+: #[0-9a-f]+ !important;/g)].length, 60);
  const fixed = new Map(page);
  for (const [name, value] of Object.entries({
    '--paper': '#fafaf9', '--ink': '#1c1917', '--muted': '#57534e', '--surface': '#ffffff',
    '--line': '#d6d3d1', '--band': '#f5f5f4', '--select': '#e7e5e4', '--override': '#9f1239',
    '--override-surface': '#fff1f2',
  })) assert.equal(fixed.get(name), value, name);
});

test('screen category bands use the band text value without changing the control alias', () => {
  const picker = declarations(read('theme/appearance.css'), '.sheet-grid .row-band-category', 'screen');
  assert.deepEqual(picker, [['--fgColor-onEmphasis', 'var(--theme-band-category-text)']]);
  const bridge = new Map(declarations(read('design/theme-bridge.css'), ':root', 'screen'));
  assert.equal(bridge.get('--fgColor-onEmphasis'), 'var(--theme-text-on-accent)');
});

test('shell, paper and area colours resolve to the before values, even with the opposite device scheme', () => {
  const areas = ['design/sheet.css', 'ui/job.css', 'draws/draws.css', 'billing/billing.css', 'design/settings.css'];
  const files = ['design/ui.css', 'design/projects.css', 'design/paper.css', 'design/grid-vars.css', 'schedule/schedule.css', ...areas];
  const fromScope = (snapshot: ReturnType<typeof colourSnapshot>) =>
    Object.fromEntries(Object.entries(snapshot).filter(([key]) => files.includes(key.split(' | ')[0]!)));
  const before = fromScope(readColourBaseline());
  const forced = fromScope(colourSnapshot(true));
  const after = fromScope(colourSnapshot());
  for (const file of areas) assert.ok(Object.keys(before).some((key) => key.startsWith(`${file} | `)), file);
  for (const [selector, surface, fallback] of [
    ['.app-main', 'content', 'window'], ['.view-head', 'header', 'content'], ['.job-tabs', 'tabs', 'content'],
  ]) {
    const key = `design/ui.css | ${selector} | background`;
    assert.ok(declarations(read('design/ui.css'), selector).some(([property, value]) =>
      property === 'background' && value === `var(--theme-${surface}, var(--theme-${fallback}))`), selector);
    // The transparent surfaces inherited these exact backgrounds before the fallback rules.
    before[key] = [['#ffffff', '#0d1117']];
  }
  // Draws now uses the shared column rule and intentionally adds a tint to the selected column.
  const gridSelector = '.draws-screen .sheet-grid [data-grid-host]';
  const grid = `draws/draws.css | ${gridSelector}`;
  delete before[`${grid} .tabulator-row:not(.row-band-category):not(.row-message) .tabulator-cell.dg-col-suggested, .draws-screen .sheet-grid [data-grid-host] .tabulator-col.dg-col-suggested | border-left`];
  const ruleBefore = ['.row-band-category', '.row-band-sub', '.row-message'].map((row) =>
    `${gridSelector} ${row} .col-rule-before`).join(', ');
  before[`draws/draws.css | ${ruleBefore} | border-left-color`] = [['transparent', 'transparent']];
  const selectedHeader = `${grid} .tabulator .tabulator-header .is-selected-draw`;
  before[`${selectedHeader} | background`] = [['#ddf4ff', '#388bfd1a']];
  before[`${selectedHeader} | color`] = [['#0969da', '#4493f8']];
  const selectedCell = `${grid} .tabulator .tabulator-row:not(.row-band-category):not(.row-band-sub):not(.row-message) .is-selected-draw`;
  before[`${selectedCell} | --draw-selection-tint`] = [['color-mix(in srgb, #0969da 11%, transparent)', 'color-mix(in srgb, #4493f8 11%, transparent)']];
  const cellBackground = 'linear-gradient(var(--draw-selection-tint), var(--draw-selection-tint)), linear-gradient(var(--tone-fill, transparent), var(--tone-fill, transparent))';
  before[`${selectedCell} | background`] = [[`${cellBackground}, #ffffff`, `${cellBackground}, #0d1117`]];
  before[`${grid} .is-later-draw, .draws-screen .sheet-grid .draw-zero | color`] = [['#59636e', '#9198a1']];
  assert.deepEqual(after, before);
  assert.deepEqual(forced, after);
});
