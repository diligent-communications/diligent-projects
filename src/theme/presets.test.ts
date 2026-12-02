import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cssDeclarations } from '../../checks/theme-colours.ts';
import { themePresets } from './presets.js';
import { checkPalette, resolvePalette, type ThemeSeeds } from './theme.js';
import { themeValues } from './values.js';

const forms = ['light', 'dark'] as const;
const names = themeValues.map(({ name }) => name);
const seedNames = 'window sidebar raised border text muted accent green yellow red'.split(' ');
const colour = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/;

test('the eight starters follow picker order, use the 60 frozen names, and pass every check in both forms', () => {
  assert.deepEqual(themePresets.map(({ id, name, source }) => [id, name, source]), [
    ['github', 'GitHub', "Primer, GitHub's design system. The default"],
    ['github-high-contrast', 'GitHub High Contrast', "Primer's high contrast themes"],
    ['neutral', 'Neutral', "Tailwind's neutral greys"],
    ['modern', 'Modern', "Visual Studio Code's Light Modern and Dark Modern. Unofficial port"],
    ['catppuccin', 'Catppuccin', 'Catppuccin Latte and Mocha. Unofficial port'],
    ['tokyo-night', 'Tokyo Night', 'Tokyo Night Light and Tokyo Night. Unofficial port'],
    ['one', 'One', "Atom's One Light and One Dark. Unofficial port"],
    ['gruvbox', 'Gruvbox', 'Gruvbox light and dark. Unofficial port'],
  ]);
  for (const preset of themePresets) {
    for (const form of forms) {
      const label = `${preset.name} ${form}`;
      const palette = preset[form];
      assert.deepEqual(Object.keys(palette.seeds), seedNames, label);
      for (const value of Object.values(palette.seeds)) assert.match(value, /^#[0-9a-f]{6}$/, label);
      for (const [name, value] of Object.entries(palette.set)) {
        assert.ok(names.includes(name), `${label}: ${name}`);
        assert.match(value, colour, label);
      }
      const resolved = resolvePalette(palette, form);
      assert.deepEqual(Object.keys(resolved).sort(), [...names].sort(), label);
      assert.deepEqual(checkPalette(resolved), [], label);
    }
  }
});

test('the fixed GitHub palettes are the CSS defaults and the high contrast table from #122', () => {
  const css = cssDeclarations(readFileSync(new URL('./theme.css', import.meta.url), 'utf8'));
  // SHA-256 of the 60 high contrast hex values in the issue table, one column per form and one LF per value.
  const highContrast = {
    light: 'bec1e9917453a1dfa6c8e7e0448f5ba6312a7c7f9b0f7401f95850f926cc592b',
    dark: '238c2004628001caf926e6a830711080163ac0b7b32b9b85ca2293019d20a2b4',
  };
  for (const form of forms) {
    assert.deepEqual(themePresets[0]![form].set, Object.fromEntries(css.filter(({ property, selector }) =>
      property.startsWith('--theme-') && selector === (form === 'light' ? ':root' : ':root:where([data-mode="dark"])'))
      .map(({ property, value }) => [property.slice('--theme-'.length), value])));
    const high = themePresets[1]![form].set;
    assert.deepEqual(Object.keys(high), names);
    const sha = createHash('sha256').update(names.map((name) => high[name] + '\n').join('')).digest('hex');
    assert.equal(sha, highContrast[form]);
  }
});

const sample: ThemeSeeds = {
  window: '#ffffff', sidebar: '#eeeeee', raised: '#dddddd', border: '#789abc', text: '#123456',
  muted: '#595959', accent: '#0077ff', green: '#50c000', yellow: '#e3a622', red: '#ce4433',
};

test('the resolver derives each surface, rounds RGB and alpha bytes, and moves only lightness to find readable text', () => {
  const light = resolvePalette({ seeds: sample, set: { input: '#eeeeee' } }, 'light');
  for (const [value, surfaces] of [
    ['#ffffff', 'window content header tabs panel sheet band-category-text'],
    ['#eeeeee', 'sidebar statusbar input'],
    ['#dddddd', 'menu dialog'],
    ['#123456', 'text band-sub-text'],
    ['#595959', 'text-muted money-gray-text'],
    ['#789abc', 'border'],
    ['#0077ff', 'focus accent'],
    ['#789abcb3', 'border-muted sheet-rule'],
    ['#0d1117', 'text-on-accent'],
    ['#f6f7f8', 'control fill-muted sheet-header band-sub total'],
    ['#e7ebee', 'control-active row-selected'],
    ['#eef1f3', 'control-hover'],
    ['#2e4c6a', 'band-category'],
    ['#f8f9fa', 'row-muted'],
    ['#12345640', 'backdrop'],
    ['#12345614', 'hover'],
    ['#1234561f', 'selected'],
    ['#1234560a', 'row-hover'],
    ['#59595926', 'neutral-tint'],
    ['#0077ff1f', 'accent-tint done-tint'],
    ['#005dc7', 'accent-text done-text'],
    ['#50c000', 'success-edge money-green-edge'],
    ['#50c00026', 'success-tint money-green-tint'],
    ['#327900', 'success-text money-green-text'],
    ['#e3a622', 'attention-edge money-yellow-edge'],
    ['#e3a62226', 'attention-tint money-yellow-tint'],
    ['#8d6612', 'attention-text money-yellow-text'],
    ['#ce4433', 'danger-edge money-red-edge'],
    ['#ce443326', 'danger-tint money-red-tint'],
    ['#b73b2c', 'danger-text money-red-text'],
    ['#000000', 'shadow'],
  ] as const) {
    for (const name of surfaces.split(' ')) assert.equal(light[name], value, name);
  }
  const dark = resolvePalette({ seeds: {
    ...sample, window: '#111111', sidebar: '#222222', raised: '#333333', text: '#cccccc',
    muted: '#aaaaaa', accent: '#1f6feb', green: '#208000', yellow: '#996200', red: '#bd2918',
  }, set: {} }, 'dark');
  assert.equal(dark.backdrop, '#00000080');
  assert.equal(dark['band-category'], '#3a3a3a');
  assert.equal(dark['text-on-accent'], '#ffffff');
  assert.equal(dark['accent-text'], '#659cf1');
  assert.equal(dark['money-green-text'], '#269a00');
  assert.equal(dark['money-yellow-text'], '#bd7900');
  assert.equal(dark['money-red-text'], '#e64d3b');
  for (const values of [light, dark]) {
    for (const warning of checkPalette(values)) assert.notEqual('ratio' in warning, true, JSON.stringify(warning));
  }
});

test('the checker reports each insufficient pair and reports money hue failures and distances', () => {
  const flat = Object.fromEntries(names.map((name) => [name, '#ffffff']));
  const warnings = checkPalette(flat);
  const surfaces = 'content sheet sidebar header tabs panel statusbar menu dialog input sheet-header total row-muted fill-muted'.split(' ');
  const failedPairs = [
    ...['text', 'text-muted'].flatMap((text) => surfaces.map((surface) => `${text} on ${surface}`)),
    'band-category-text on band-category', 'band-sub-text on band-sub',
    ...['content', 'sidebar', 'menu', 'accent-tint'].map((surface) => `accent-text on ${surface}`),
    'text-on-accent on accent',
    ...['success', 'attention', 'danger', 'done', 'money-green', 'money-yellow', 'money-red'].map((status) =>
      `${status}-text on ${status}-tint`),
    'focus on content',
  ];
  assert.deepEqual(warnings.filter((warning) => 'ratio' in warning).sort((a, b) => a.pair.localeCompare(b.pair)),
    failedPairs.sort((a, b) => a.localeCompare(b)).map((pair) => ({ pair, ratio: 1, minimum: pair === 'focus on content' ? 3 : 4.5 })));
  assert.deepEqual(warnings.filter((warning) => 'hue' in warning).map(({ pair }) => pair),
    ['money-green-text hue', 'money-yellow-text hue', 'money-red-text hue']);
  const close = checkPalette({ ...flat, 'money-green-text': '#426000', 'money-yellow-text': '#606000', 'money-red-text': '#601800' });
  assert.deepEqual(close.filter((warning) => 'difference' in warning).map(({ pair, minimum }) => [pair, minimum]),
    [['green and yellow money hues', 40]]);
  assert.ok(warnings.some((warning) => 'difference' in warning &&
    warning.pair === 'yellow and red money hues' && warning.difference === 0 && warning.minimum === 25));
});
