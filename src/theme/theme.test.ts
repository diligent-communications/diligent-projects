import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { colourSnapshot, cssDeclarations, isPaperSelector, readColourBaseline } from '../../checks/theme-colours.ts';
import { themePrefix, themeSchema, themeValues } from './values.js';

const src = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, src), 'utf8').replaceAll('\r\n', '\n');
const dark = '(prefers-color-scheme: dark)';
const systemDark = ':root:where(:not([data-mode="light"]))';
const forcedLight = ':root:where([data-mode="light"])';
const forcedDark = ':root:where([data-mode="dark"])';
const primer = /--(?:(?:fg|bg|border)Color-|control-(?:transparent-)?bgColor-|overlay-|shadow-floating-)[\w-]*/g;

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
  const additionalPrimer = {
    '--bgColor-danger-muted': ['#ffebe9', '#f851491a'],
    '--borderColor-success-emphasis': ['#1a7f37', '#238636'],
    '--borderColor-attention-emphasis': ['#9a6700', '#9e6a03'],
    '--borderColor-danger-emphasis': ['#cf222e', '#da3633'],
  };
  for (const media of [undefined, dark]) {
    const originals = new Map([
      ...declarations(read('design/tokens.css'), ':root', media),
      ...Object.entries(additionalPrimer).map(([name, values]): [string, string] => [name, values[media ? 1 : 0]!]),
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

const stylesheets = readdirSync(src, { recursive: true, withFileTypes: true })
  .filter((file) => file.isFile() && file.name.endsWith('.css'))
  .map((file) => relative(fileURLToPath(src), join(file.parentPath, file.name)).split(sep).join('/'));
const pinned = new Set(['design/tokens.css', 'design/grid-vars.css']);
const pageColours = ['--paper', '--ink', '--muted', '--surface', '--line', '--band', '--select', '--override', '--override-surface'];

test('only the pinned copies name Primer colours', () => {
  for (const file of stylesheets) {
    if (pinned.has(file)) continue;
    assert.doesNotMatch(read(file).replace(/\/\*[\s\S]*?\*\//g, ''), primer, file);
  }
});

test('legacy colour reads belong to fixed papers and only the grid defines paper and ink outside them', () => {
  const legacy = /var\(\s*--(?:paper|ink|muted|surface|line|band|select|override|override-surface)(?=[\s,)])/;
  for (const file of stylesheets) {
    for (const { selector, property, value } of cssDeclarations(read(file))) {
      if (isPaperSelector(selector)) continue;
      assert.doesNotMatch(value, legacy, selector + ' in ' + file);
      if (!pageColours.includes(property)) continue;
      const grid = file === 'design/grid-vars.css' || file === 'design/theme-bridge.css';
      assert.ok(grid && ['--paper', '--ink'].includes(property), property + ' in ' + file);
    }
  }
});

test('the screen bridge contains exactly the eleven pinned grid aliases', () => {
  const bridge = cssDeclarations(read('design/theme-bridge.css'));
  const grid = {
    '--paper': 'sheet', '--dg-row-alt': 'sheet', '--ink': 'text', '--ink-mid': 'text-muted',
    '--border': 'border', '--accent': 'accent-text', '--on-accent': 'text-on-accent', '--late': 'attention-text',
    '--dg-header-bg': 'sheet-header', '--dg-row-rule-color': 'sheet-rule', '--dg-column-rule-color': 'sheet-rule',
  };
  assert.equal(bridge.length, Object.keys(grid).length);
  for (const { selector, context } of bridge) {
    assert.equal(selector, ':root');
    assert.deepEqual(context, ['@media screen']);
  }
  assert.deepEqual(Object.fromEntries(bridge.map(({ property, value }) => [property, value])),
    Object.fromEntries(Object.entries(grid).map(([name, theme]) => [name, 'var(--theme-' + theme + ')'])));
  assert.match(read('main.tsx'), /import '\.\/design\/tokens\.css';\nimport '\.\/theme\/theme\.css';\nimport '\.\/design\/grid-vars\.css';[\s\S]*import '\.\/design\/theme-bridge\.css';/);
});

test('paper and print use all 60 light values and paper keeps its nine approved colours', () => {
  const css = read('design/projects.css');
  const page = declarations(css, '.paper,\n.invoice-face,\n.packet-sheet,\n.draw-packet');
  const print = declarations(css, ':root', 'print');
  assert.equal(new Map(page).get('color-scheme'), 'light');
  assert.equal(new Map(print).get('color-scheme'), 'light');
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

test('category bands use their own text colour and accent controls keep theirs', () => {
  const band = '.sheet-grid [data-grid-host] .tabulator-row.row-band-category .tabulator-cell';
  assert.equal(new Map(declarations(read('design/sheet.css'), band)).get('color'), 'var(--theme-band-category-text)');
  const thumb = '.documents-switch[aria-checked="true"]::before';
  assert.equal(new Map(declarations(read('design/settings.css'), thumb)).get('background'), 'var(--theme-text-on-accent)');
});

test('all retained colours resolve to the before values, even with the opposite device scheme', () => {
  const before = readColourBaseline();
  const after = colourSnapshot();
  const forced = colourSnapshot(true);
  for (const file of ['design/sheet.css', 'ui/job.css', 'draws/draws.css', 'billing/billing.css', 'design/settings.css']) {
    assert.ok(Object.keys(before).some((key) => key.startsWith(file + ' | ')), file);
  }
  for (const [selector, surface, fallback] of [
    ['.app-main', 'content', 'window'], ['.view-head', 'header', 'content'], ['.job-tabs', 'tabs', 'content'],
  ]) {
    assert.equal(new Map(declarations(read('design/ui.css'), selector)).get('background'),
      'var(--theme-' + surface + ', var(--theme-' + fallback + '))', selector);
  }

  // The home mark is the pigeon picture now, so the letter tile's two colours are gone.
  for (const key of ['schedule/schedule.css | .cal-grid td.is-weekend | background',
    'schedule/schedule.css | .cal-count | color',
    'design/ui.css | .home-mark | background', 'design/ui.css | .home-mark | color']) {
    assert.ok(before[key], key);
    assert.equal(after[key], undefined, key);
    delete before[key];
  }
  // The Schedule receipt check briefly takes the place of the synced status dot.
  before['schedule/schedule.css | .status-dot:has(.schedule-save-check) | background'] = [['transparent', 'transparent']];
  before['schedule/schedule.css | .schedule-save-check | color'] = [['#1a7f37', '#3fb950']];
  const jobScreen = 'design/ui.css | @media (min-width: 601px) | .view-job-screen | ';
  before[jobScreen + 'border-inline-start'] = [['0.0625rem solid #d1d9e0', '0.0625rem solid #3d444d']];
  before[jobScreen + 'color'] = [['#59636e', '#9198a1']];
  // The same disclosure can open in a constrained desktop header as well as on a phone.
  for (const property of ['border-top', 'background', 'box-shadow']) {
    const phone = `design/ui.css | @media (max-width: 600px) | .view-tail[data-open] | ${property}`;
    const disclosure = `design/ui.css | .view-head:not([data-measuring]) .view-tail[data-open] | ${property}`;
    assert.ok(before[phone], phone);
    before[disclosure] = before[phone]!;
    delete before[phone];
  }
  const inactiveAmount = 'billing/billing.css | .draft-lines .draft-amount:has(.draft-amount-text):not(:focus-within) .cell-edit input | color';
  before[inactiveAmount] = [['transparent', 'transparent']];
  // The pricing columns put Unit price in the right-hand cell that carries the same narrow-layout divider.
  const narrowInvoice = 'billing/billing.css | @media screen and (max-width: 700px) | .draft-lines ';
  const priorDivider = narrowInvoice + '.col-amount | border-left';
  const pricedDivider = narrowInvoice + '.col-unit-price | border-left';
  assert.ok(before[priorDivider]);
  assert.equal(after[priorDivider], undefined);
  before[pricedDivider] = before[priorDivider]!;
  delete before[priorDivider];
  const jobFacts = 'ui/job.css | ';
  before[jobFacts + '.job-facts | background'] = [['#f6f8fa', '#151b23']];
  before[jobFacts + '.job-facts | border-block'] = [['0.0625rem solid #d1d9e0', '0.0625rem solid #3d444d']];
  before[jobFacts + '.job-fact | color'] = [['#59636e', '#9198a1']];
  before[jobFacts + '.job-fact strong | color'] = [['#1f2328', '#f0f6fc']];
  before[jobFacts + '.job-confirm-count | color'] = [['#59636e', '#9198a1']];
  before[jobFacts + '@media (max-width: 600px) | .job-fact + .job-fact | border-top'] = [['0.0625rem solid #d1d9e0b3', '0.0625rem solid #3d444db3']];

  const datedBand = 'ui/job.css | .packet-table[data-schedule="dated"] thead th, .packet-table[data-schedule="dated"] .packet-schedule-phase > * | ';
  before[datedBand + 'background'] = [['#f5f5f4', '#f5f5f4']];
  before[datedBand + 'color'] = [['#1c1917', '#1c1917']];
  const narrowPaper = 'design/paper.css | @media screen and (max-width: 700px) | .packet-sheet ';
  before[narrowPaper + '.packet-schedule-date-label | color'] = [['#57534e', '#57534e']];
  before[narrowPaper + '[data-schedule="dated"] .packet-schedule-phase td | color'] = [['#1c1917', '#1c1917']];

  const sheetBar = 'design/sheet.css | ';
  before[sheetBar + '.sheet-choice | border'] = [['0.0625rem solid #d1d9e0', '0.0625rem solid #3d444d']];
  before[sheetBar + '.sheet-choice | background'] = [['#ffffff', '#0d1117']];
  before[sheetBar + '.sheet-choice | color'] = [['#1f2328', '#f0f6fc']];
  before[sheetBar + '.sheet-choice select | background'] = [['#ffffff', '#0d1117']];
  before[sheetBar + '.sheet-bar-status | color'] = [['#59636e', '#9198a1']];
  before[sheetBar + '.sheet-choices-menu | border'] = [['0.0625rem solid #d1d9e0', '0.0625rem solid #3d444d']];
  before[sheetBar + '.sheet-choices-menu | background'] = [['#ffffff', '#0d1117']];
  before[sheetBar + '.sheet-choices-menu | color'] = [['#1f2328', '#f0f6fc']];
  before[sheetBar + '.sheet-choices-menu | box-shadow'] = [['0 40px 80px 0 #25292e3d', '0 0 0 1px #3d444d, 0 24px 48px 0 #010409']];

  const contractKeep = 'ui/job.css | ';
  before[contractKeep + '.contract-keep-row | border-bottom'] = [['1px solid #d1d9e0', '1px solid #3d444d']];
  before[contractKeep + '.contract-keep-field | color'] = [['#59636e', '#9198a1']];
  before[contractKeep + '.contract-keep-note | color'] = [['#59636e', '#9198a1']];
  before[contractKeep + '.contract-template-bar | border-bottom'] = [['1px solid #d1d9e0', '1px solid #3d444d']];
  before[contractKeep + '.contract-template-inputs summary | color'] = [['#59636e', '#9198a1']];
  before[contractKeep + '.contract-template-key | color'] = [['#1f2328', '#f0f6fc']];
  before[contractKeep + '.contract-keep-field .input[aria-invalid="true"], .contract-template-entry .input[aria-invalid="true"] | border-color'] = [['#cf222e', '#da3633']];
  before[contractKeep + '.contract-template-entry-error | color'] = [['#d1242f', '#f85149']];
  // The phone category band's Add item keeps the light button face, so it takes the button text colour.
  before['ui/job.css | @media (max-width: 600px) | .estimate-screen .estimate-category-title > button:nth-child(2) | color'] = [['#1f2328', '#f0f6fc']];

  // Print-only Draws sheet rules always resolve to the fixed light print palette under either device scheme.
  const drawsPrint = 'draws/draws.css | @media print | .draws-screen ';
  for (const [rule, value] of [
    ['.draws-sheet-print | color', '#1f2328'],
    ['.draws-sheet-print | background', '#ffffff'],
    ['.draws-sheet-print-notice | border', '1px solid #9a6700'],
    ['.draws-sheet-print-notice | background', '#fff8c5'],
    ['.draws-sheet-print-notice | color', '#9a6700'],
    ['.draws-sheet-print-job-summary | border-top', '1px solid #d1d9e0'],
    ['.draws-sheet-print-job-summary | border-bottom', '1px solid #d1d9e0'],
    ['.draws-sheet-print-job-summary | color', '#59636e'],
    ['.draws-sheet-print-job-summary strong | color', '#1f2328'],
    ['.draws-sheet-print-held | border', '1px solid #d1d9e0'],
    ['.draws-sheet-print-held | background', '#f6f8fa'],
    ['.draws-sheet-print-held dt | color', '#59636e'],
    ['.draws-sheet-print-section-head | border-bottom', '1px solid #d1d9e0'],
    ['.draws-sheet-print-section-range | color', '#1f2328'],
    ['.draws-sheet-print-section-count | color', '#59636e'],
    ['.draws-sheet-print-table thead th | border-bottom', '1.5px solid #1f2328'],
    ['.draws-sheet-print-table thead th.is-selected-draw | background', '#ddf4ff'],
    ['.draws-sheet-print-table thead th.is-selected-draw | color', '#0969da'],
    ['.draws-sheet-print-table td.is-selected-draw | background', '#ddf4ff'],
    ['.draws-sheet-print-sub | color', '#59636e'],
    ['.draws-sheet-print-table thead th.is-selected-draw .draws-sheet-print-sub | color', '#0969da'],
    ['.draws-sheet-print-tag | color', '#59636e'],
    ['.draws-sheet-print-table tr.row-band-category th | background', '#25292e'],
    ['.draws-sheet-print-table tr.row-band-category th | color', '#ffffff'],
    ['.draws-sheet-print-table tr.row-band-sub th | background', '#f6f8fa'],
    ['.draws-sheet-print-table tr.row-band-sub th | color', '#1f2328'],
    ['.draws-sheet-print-table tr.is-total th, .draws-screen .draws-sheet-print-table tr.is-total td | background', '#f6f8fa'],
    ['.draws-sheet-print-table tr.is-total th, .draws-screen .draws-sheet-print-table tr.is-total td | border-top', '1.5px solid #1f2328'],
    ['.draws-sheet-print-table tr.is-total th, .draws-screen .draws-sheet-print-table tr.is-total td | border-bottom', '1.5px solid #1f2328'],
    ['.draws-sheet-print-table tr.is-closed th | color', '#59636e'],
  ] as const) {
    before[drawsPrint + rule] = [[value, value]];
  }

  const authGate = 'ui/hosted-auth-gate.css | ';
  before[authGate + '.hosted-auth-shell | background'] = [['#ffffff', '#0d1117']];
  before[authGate + '.hosted-auth-shell | color'] = [['#1f2328', '#f0f6fc']];
  before[authGate + '.hosted-auth-panel | background'] = [['#ffffff', '#0d1117']];
  before[authGate + '.hosted-auth-panel | border'] = [['0.0625rem solid #d1d9e0', '0.0625rem solid #3d444d']];
  before[authGate + '.hosted-auth-heading | color'] = [['#1f2328', '#f0f6fc']];
  before[authGate + '.hosted-auth-copy | color'] = [['#59636e', '#9198a1']];


  const retired = Object.keys(before).filter((key) => !(key in after));
  assert.equal(retired.length, 85);
  for (const key of retired) {
    const [file, ...parts] = key.split(' | ');
    const property = parts.pop()!;
    const selector = parts.join(' | ');
    const removed =
      (file === 'design/projects.css' && !!property.match(primer)) ||
      (file === 'design/ui.css' && selector === ':root' && pageColours.includes(property)) ||
      (file === 'draws/draws.css' && selector === '.draws-screen, .draws-screen .draw-packet' && property === '--d-band') ||
      (file === 'theme/appearance.css' && selector === '@media screen | .sheet-grid .row-band-category' && property === '--fgColor-onEmphasis');
    assert.ok(removed, key);
    delete before[key];
  }
  assert.deepEqual(after, before);
  assert.deepEqual(forced, after);
});
