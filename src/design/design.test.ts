import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const here = new URL('./', import.meta.url);
const repo = new URL('../../', import.meta.url);
const unix = (text: string) => text.replaceAll('\r\n', '\n');
const read = (path: string, base = here) => unix(readFileSync(new URL(path, base), 'utf8'));
const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** A copied file: a comment of Projects' own, then the copied block byte for byte. */
function copiedBlock(file: string): string {
  const text = readFileSync(new URL(file, here), 'utf8');
  const end = text.indexOf('*/\n');
  assert.ok(text.startsWith('/*') && end > 0, `${file} starts with its comment`);
  return text.slice(end + 3);
}

function pinned(): Map<string, { bytes: number; sha256: string }> {
  const record = read('PINNED.md').replaceAll('\r\n', '\n');
  return new Map(Array.from(record.matchAll(/^\| `([^`]+)` \| [^|]+ \| (\d+) \| `([0-9a-f]{64})` \|$/gm), ([, file, bytes, sha]) => [file!, { bytes: Number(bytes), sha256: sha! }]));
}

test('the copied token and grid-variable blocks match their recorded hashes', () => {
  const record = pinned();
  assert.deepEqual([...record.keys()].sort(), ['grid-vars.css', 'tokens.css']);
  // The values recorded when the copy was taken from Diligent Communications at ef01c51.
  assert.equal(record.get('tokens.css')?.sha256, '51b6777093389c0f5006ded684bc86e34f85ddc474149b34f2f6b2859260673b');
  assert.equal(record.get('grid-vars.css')?.sha256, 'a4870d2373fb09ca665df19e72111e3e9b0049c8f7596b0c27f86729875e8f84');
  for (const [file, want] of record) {
    const block = Buffer.from(copiedBlock(file), 'utf8');
    assert.equal(block.length, want.bytes, `${file}: the copied block has the recorded size`);
    assert.equal(createHash('sha256').update(block).digest('hex'), want.sha256, `${file}: the copied block has the recorded SHA-256`);
  }
  assert.match(read('LICENSE-PRIMER'), /MIT License[\s\S]*GitHub Inc\./);
});

/** Every stylesheet under src, by path from src. */
function stylesheets(dir = new URL('../', import.meta.url), prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return stylesheets(new URL(`${entry.name}/`, dir), `${prefix}${entry.name}/`);
    return entry.name.endsWith('.css') ? [`${prefix}${entry.name}`] : [];
  });
}

test('no raw colour outside the two token files: every other rule names a token', () => {
  const files = stylesheets();
  assert.ok(files.includes('ui/estimate.css') && files.includes('schedule/schedule.css') && files.includes('draws/draws.css') && files.includes('billing/billing.css'), 'the four area stylesheets are read');
  const raw = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(|:\s*(?:[^;{}]*\s)?(?:white|black)\s*(?:;|\}|!)/;
  for (const file of files) {
    if (file === 'design/tokens.css' || file === 'design/projects.css') continue;
    const css = withoutComments(unix(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')));
    const hit = css.split('\n').find((line) => raw.test(line));
    assert.equal(hit, undefined, `${file} holds a raw colour: ${hit?.trim()}`);
  }
});

/** The light values of every colour token, from the copied block. */
function lightTokens(): Map<string, string> {
  const block = copiedBlock('tokens.css');
  const light = block.slice(0, block.indexOf('@media (prefers-color-scheme: dark)'));
  return new Map(Array.from(light.matchAll(/^\s+(--(?:fgColor|bgColor|borderColor|control-bgColor|control-transparent-bgColor|overlay|shadow)[\w-]*):\s*([^;]+);$/gm), ([, name, value]) => [name!, value!.trim()]));
}

function declarations(css: string, selector: string): Map<string, string> {
  const at = css.indexOf(selector);
  assert.ok(at >= 0, `${selector} is declared`);
  const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
  return new Map(Array.from(body.matchAll(/(--[\w-]+):\s*([^;]+);/g), ([, name, value]) => [name!, value!.trim()]));
}

test('paper stays white: inside the fence and in print every colour token has its light value', () => {
  const projects = withoutComments(read('projects.css'));
  const light = lightTokens();
  assert.ok(light.size >= 25, 'the light colour tokens were read');
  const fence = declarations(projects, '.paper,\n.invoice-face,\n.packet-sheet,\n.draw-packet {');
  const print = declarations(projects, '@media print {\n  :root {');
  for (const [name, value] of light) {
    assert.equal(fence.get(name), value, `paper: ${name}`);
    assert.equal(print.get(name), value, `print: ${name}`);
  }
  // The pages keep the colours they were approved with.
  assert.equal(fence.get('--ink'), '#1c1917');
  assert.equal(fence.get('--surface'), '#ffffff');
  assert.equal(fence.get('--line'), '#d6d3d1');
});

/** Relative luminance contrast of a colour (with alpha) laid over an opaque background. */
function contrast(text: string, tint: string, page: string): number {
  const parse = (hex: string) => {
    const h = hex.slice(1);
    const rgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    return { rgb, alpha: h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1 };
  };
  const base = parse(page).rgb;
  const fill = parse(tint);
  const under = fill.rgb.map((value, i) => value * fill.alpha + base[i]! * (1 - fill.alpha));
  const lum = (rgb: number[]) => {
    const [r, g, b] = rgb.map((value) => {
      const v = value / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const a = lum(parse(text).rgb);
  const b = lum(under);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('each tone: its status word on its tint reads at 4.5 to 1 or better, in light and in dark', () => {
  const tokens = withoutComments(copiedBlock('tokens.css'));
  const projects = withoutComments(read('projects.css'));
  const themes = {
    light: new Map([...declarations(tokens, ':root {'), ...declarations(projects, ':root {')]),
    dark: new Map([...declarations(tokens, '@media (prefers-color-scheme: dark) {\n  :root {'), ...declarations(projects, '@media (prefers-color-scheme: dark) {\n  :root {')]),
  };
  const sheet = withoutComments(read('sheet.css'));
  const tones = Array.from(sheet.matchAll(/^\.tone-(\w+) \{ --tone-fg: var\((--[\w-]+)\); --tone-fill: (?:var\((--[\w-]+)\)|transparent);/gm), ([, tone, fg, fill]) => ({ tone: tone!, fg: fg!, fill: fill ?? '--bgColor-neutral-muted' }));
  assert.deepEqual(tones.map((one) => one.tone), ['green', 'yellow', 'red', 'gray']);
  for (const [theme, values] of Object.entries(themes)) {
    for (const tone of tones) {
      const ratio = contrast(values.get(tone.fg)!, values.get(tone.fill)!, values.get('--bgColor-default')!);
      assert.ok(ratio >= 4.5, `${theme} ${tone.tone}: ${ratio.toFixed(2)} to 1`);
    }
  }
});

test('shared sheet rules: money never wraps, rows are 36 px, and print hides the shell', () => {
  const sheet = withoutComments(read('sheet.css'));
  assert.match(sheet, /\.money,\s*\.sheet-grid \.cell-money \{[^}]*white-space: nowrap;[^}]*\}/);
  assert.doesNotMatch(sheet, /money[^{]*\{[^}]*white-space: normal/);
  assert.match(sheet, /--dg-row-min-height: calc\(var\(--base-size-32\) \+ var\(--base-size-4\)\);/);
  const paper = withoutComments(read('paper.css'));
  assert.match(paper, /@page \{ size: letter; margin: 0\.75in; \}/);
  for (const part of ['.bar', '.view-head', '.job-tabs', '.helper-pane', '.status-bar']) assert.ok(paper.includes(part), `print hides ${part}`);
  assert.match(paper, /display: none !important;/);
});

test("the page's rules: _headers is as written, the preview server sends it, and the page has no inline code", () => {
  const headers = read('public/_headers', repo).replaceAll('\r\n', '\n');
  assert.equal(headers, [
    '/*',
    "  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: no-referrer',
    '  Cache-Control: no-cache',
    '',
  ].join('\n'));
  const config = read('vite.config.ts', repo);
  assert.match(config, /preview: \{[\s\S]*headers: pageHeaders\(\)/, 'vite preview sends the same headers');
  assert.doesNotMatch(config.slice(config.indexOf('server: {'), config.indexOf('preview: {')), /headers/, 'the dev server does not');

  const page = read('index.html', repo);
  assert.doesNotMatch(page, /<style/i);
  assert.doesNotMatch(page, /\sstyle=/i);
  assert.doesNotMatch(page, /\son[a-z]+=/i);
  for (const match of page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    assert.match(match[1]!, /\ssrc="/, 'every script is a file');
    assert.equal(match[2]!.trim(), '', 'no script has inline code');
  }
  // The grid loads as Comms loads it: its stylesheets, then its two deferred scripts, before the app.
  const order = ['/grid/tabulator.min.css', '/grid/dilli-grid.css', '/grid/tabulator.min.js', '/grid/dilli-grid.browser.js', '/src/main.tsx'].map((path) => page.indexOf(path));
  assert.ok(order.every((at) => at > 0), 'the grid files and the app are named');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'in that order');
  assert.match(page, /<script defer src="\/grid\/tabulator\.min\.js"><\/script>/);
  assert.match(page, /<script defer src="\/grid\/dilli-grid\.browser\.js"><\/script>/);
});

test('the service worker caches the grid files, under a new cache name', () => {
  const worker = read('public/sw.js', repo);
  assert.match(worker, /const CACHE = 'estimate-shell-v6';/);
  assert.match(worker, /path\.startsWith\('\/assets\/'\) \|\| path\.startsWith\('\/grid\/'\)/);
});

test('paper text is dark on a white page in both themes: the fence sets the text and page colour itself', () => {
  // A colour inherited from the screen keeps the screen theme's ink, so redefining the tokens alone is not enough.
  const projects = withoutComments(read('projects.css'));
  const selector = '.paper,\n.invoice-face,\n.packet-sheet,\n.draw-packet {';
  const body = projects.slice(projects.indexOf(selector), projects.indexOf('}', projects.indexOf(selector)));
  assert.match(body, /\n  color: var\(--ink\);/);
  assert.match(body, /\n  background-color: var\(--surface\);/);
  const fence = declarations(projects, selector);
  const ratio = contrast(fence.get('--ink')!, fence.get('--surface')!, fence.get('--surface')!);
  assert.ok(ratio >= 7, `ink on paper: ${ratio.toFixed(2)} to 1`);
});

test("Schedule keeps its wide sheet from 1280 px, with the Task column at least as wide as before the sidebar", () => {
  // Before the shell, at a 1280 px window, the sheet sat in the .estimate-app wrapper at its 1120 px cap: a table of
  // about 1086 px and a Task column of about 166 px. The shell's sidebar (from 1000 px) now takes its width beside the
  // page, so from 1280 px until the wrapper reaches its cap again the sheet takes that room back from its own gutters
  // and fixed columns. The switch to the card layout stays where it was, below 1280 px.
  const tokens = copiedBlock('tokens.css');
  const size32 = Number(/--base-size-32: ([\d.]+)rem;/.exec(tokens)?.[1]) * 16;
  const sidebar = Number(/--sidebar-width: calc\(var\(--base-size-32\) \* (\d+)\);/.exec(tokens)?.[1]) * size32;
  assert.equal(sidebar, 192);
  assert.match(withoutComments(read('ui.css')), /@media \(min-width: 1000px\) \{\s*\.app-shell \{\s*display: grid;\s*grid-template-columns: var\(--sidebar-width\)/);
  const estimate = withoutComments(read('../ui/estimate.css'));
  const wrapper = /\.estimate-app \{\s*max-width: (\d+)px;\s*margin: 0 auto;\s*padding: (\d+)px;/.exec(estimate);
  assert.deepEqual([Number(wrapper?.[1]), Number(wrapper?.[2])], [1120, 16]);

  const schedule = withoutComments(read('../schedule/schedule.css'));
  const queries = Array.from(schedule.matchAll(/@media \(([^)]*)\)(?: and \(([^)]*)\))? \{/g), ([, a, b]) => [a, b].filter(Boolean).join(' and '));
  assert.ok(queries.includes('min-width: 1280px'), 'the wide sheet starts at 1280 px, as on main');
  assert.ok(queries.includes('max-width: 1279px'), 'the card layout is below 1280 px, as on main');

  const columns = (css: string) => new Map(Array.from(css.matchAll(/\.schedule-table col\.(w-[a-z]+) \{ width: (\d+)px; \}/g), ([, name, px]) => [name!, Number(px)]));
  const base = columns(schedule.slice(0, schedule.indexOf('@media')));
  // A date column is used twice (Start and Finish).
  const fixed = (widths: Map<string, number>) => [...widths].reduce((sum, [name, px]) => sum + (name === 'w-date' ? 2 * px : px), 0);
  assert.equal(fixed(base), 920);
  const tight = schedule.slice(schedule.indexOf('@media (min-width: 1280px) and (max-width: 1327px) {'));
  assert.ok(tight.length > 0, 'the sheet takes its room back from 1280 px to 1327 px');
  const block = tight.slice(0, tight.indexOf('\n}'));
  const gutter = Number(/\.estimate-app\.schedule-shell \{ padding-left: (\d+)px; padding-right: \1px; \}/.exec(block)?.[1]);
  const narrowed = new Map([...base, ...columns(block)]);

  // Table width at a window width: the page beside the sidebar and a 16 px scrollbar, the wrapper's cap and gutters,
  // and the table's 1 px borders. Measured in the browser: 1086 px at the cap, 1055 px at 1280 px.
  const table = (window: number, pad: number) => Math.min(window - sidebar - 16, Number(wrapper![1])) - 2 * pad - 2;
  const taskBefore = table(1280 + sidebar, 16) - fixed(base);
  assert.equal(taskBefore, 166, 'Task before the sidebar, at the cap');
  const taskAt1280 = table(1280, gutter) - fixed(narrowed);
  assert.ok(taskAt1280 >= taskBefore, `Task at a 1280 px window: ${taskAt1280} px`);
  // From 1328 px the wrapper is at its cap again with its usual gutters and columns.
  assert.ok(table(1328, 16) >= 1120 - 2 * 16 - 2);
});
