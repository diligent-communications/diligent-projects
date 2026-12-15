import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';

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

test('the copied token and grid-variable blocks and shared shell values match their recorded hashes', () => {
  const record = pinned();
  assert.deepEqual([...record.keys()].sort(), ['grid-vars.css', 'shell.css', 'tokens.css']);
  // The values recorded when the copy was taken from Diligent Communications at ef01c51.
  assert.equal(record.get('tokens.css')?.sha256, '51b6777093389c0f5006ded684bc86e34f85ddc474149b34f2f6b2859260673b');
  assert.equal(record.get('grid-vars.css')?.sha256, 'a4870d2373fb09ca665df19e72111e3e9b0049c8f7596b0c27f86729875e8f84');
  for (const [file, want] of record) {
    const block = Buffer.from(file === 'shell.css' ? read(file).split('\n').slice(1).join('\n') : copiedBlock(file), 'utf8');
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

test('no raw colour outside the token and theme files: every other rule names a token', () => {
  const files = stylesheets();
  assert.ok(files.includes('ui/job.css') && files.includes('schedule/schedule.css') && files.includes('draws/draws.css') && files.includes('billing/billing.css'), 'the four area stylesheets are read');
  const raw = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(|:\s*(?:[^;{}]*\s)?(?:white|black)\s*(?:;|\}|!)/;
  for (const file of files) {
    if (file === 'design/tokens.css' || file === 'design/projects.css' || file === 'theme/theme.css') continue;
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

test('paper and print keep both original light shadow shapes', () => {
  const projects = withoutComments(read('projects.css'));
  const light = lightTokens();
  const fence = declarations(projects, '.paper,\n.invoice-face,\n.packet-sheet,\n.draw-packet {');
  const print = declarations(projects, '@media print {\n  :root {');
  for (const shape of ['small', 'large']) {
    const value = light.get('--shadow-floating-' + shape);
    assert.ok(value, shape);
    assert.equal(fence.get('--shadow-' + shape), value, 'paper: ' + shape);
    assert.equal(print.get('--shadow-' + shape), value, 'print: ' + shape);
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
  const palette = read('src/theme/theme.css', repo);
  const themes = {
    light: new Map(declarations(palette, ':root {')),
    dark: new Map(declarations(palette, ':root:where([data-mode="dark"]) {')),
  };
  const sheet = withoutComments(read('sheet.css'));
  const tones = Array.from(sheet.matchAll(/^\.tone-(\w+) \{ --tone-fg: var\((--[\w-]+)\); --tone-fill: (?:var\((--[\w-]+)\)|transparent);/gm), ([, tone, fg, fill]) => ({ tone: tone!, fg: fg!, fill: fill ?? '--theme-neutral-tint' }));
  assert.deepEqual(tones.map((one) => one.tone), ['green', 'yellow', 'red', 'gray']);
  for (const [theme, values] of Object.entries(themes)) {
    for (const tone of tones) {
      const ratio = contrast(values.get(tone.fg)!, values.get(tone.fill)!, values.get('--theme-sheet')!);
      assert.ok(ratio >= 4.5, `${theme} ${tone.tone}: ${ratio.toFixed(2)} to 1`);
    }
    // Disabled buttons (such as Save settings) use muted tokens instead of lowering opacity, so they stay readable.
    const disabledRatio = contrast(values.get('--theme-text-muted')!, values.get('--theme-fill-muted')!, values.get('--theme-sheet')!);
    assert.ok(disabledRatio >= 4.5, `${theme} disabled button: ${disabledRatio.toFixed(2)} to 1`);
  }
  const ui = withoutComments(read('ui.css'));
  assert.match(ui, /\.button:disabled \{[^}]*background: var\(--theme-fill-muted\);[^}]*color: var\(--theme-text-muted\);[^}]*\}/);
  assert.doesNotMatch(ui, /\.button:disabled \{[^}]*opacity:/);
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
    "  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: no-referrer',
    '  Cache-Control: no-cache',
    '',
  ].join('\n'));
  const config = read('vite.config.ts', repo);
  assert.match(config, /preview: \{[\s\S]*headers: pageHeaders\(\)/, 'vite preview sends the same headers');
  assert.doesNotMatch(config.slice(config.indexOf('server: {'), config.indexOf('preview: {')), /headers/, 'the dev server does not');

  const page = read('index.html', repo);
  assert.match(page, /<head>\s*<meta charset="UTF-8"\s*\/?>\s*<script src="\/theme\/theme-boot\.js"><\/script>/,
    'the parser-blocking classic boot script is first after the charset');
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

test('the service worker caches the grid and theme files, under a new cache name', () => {
  const worker = read('public/sw.js', repo);
  assert.match(worker, /const CACHE = 'estimate-shell-v10';/);
  assert.match(worker, /path\.startsWith\('\/assets\/'\) \|\| path\.startsWith\('\/grid\/'\) \|\| path\.startsWith\('\/theme\/'\)/);
});

test('the page links its web app manifest, and the service worker keeps the manifest and every icon it names', async () => {
  const page = read('index.html', repo);
  assert.match(page, /<link rel="manifest" href="\/manifest\.webmanifest" \/>/);
  assert.match(page, /<link rel="icon" href="\/icons\/projects-16\.png" sizes="16x16" type="image\/png" \/>/);
  assert.match(page, /<link rel="icon" href="\/icons\/projects-32\.png" sizes="32x32" type="image\/png" \/>/);
  const manifest = JSON.parse(read('public/manifest.webmanifest', repo));
  assert.equal(manifest.id, '/', 'a stable identity on its origin');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/', 'every hash route is in scope');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.name, 'Diligent Projects');
  assert.equal(manifest.short_name, 'Projects');
  const worker = read('public/sw.js', repo);
  const kept = JSON.parse(/const APP_FILES = (\[[^\]]*\]);/.exec(worker)![1]!.replaceAll("'", '"').replace(/,\s*\]$/, ']'));
  // The icons the manifest names, plus the small ones the tab and the shell use, are all kept for an offline start.
  const manifestIcons: { src: string; sizes: string; type: string; purpose: string }[] = manifest.icons;
  const small = [16, 32, 48].map((size) => `/icons/projects-${size}.png`);
  assert.deepEqual([...kept].sort(), ['/manifest.webmanifest', ...manifestIcons.map((icon) => icon.src), ...small].sort());
  assert.match(worker, /new Set\(\['\/', '\/sw\.js', \.\.\.APP_FILES\]\)/);
  assert.deepEqual(manifestIcons, [
    { src: '/icons/projects-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/projects-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/projects-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ]);

  // The shell's mark and the sign-in mark are pictures named by the product text beside them, so they carry no alt text.
  for (const file of ['src/shell/AppShell.tsx', 'src/ui/HostedAuthGate.tsx']) {
    const source = read(file, repo);
    const marks = [...source.matchAll(/<img className="(?:home-mark|hosted-auth-mark)" src="([^"]+)"([^>]*)\/>/g)];
    assert.ok(marks.length > 0, file);
    for (const [, src, rest] of marks) {
      assert.ok(kept.includes(src), `${file}: ${src} is kept by the service worker`);
      assert.match(rest!, / alt="" /);
    }
  }
});

test('each icon is the approved pigeon at its size: launcher tiles, a padded maskable and small-size marks', async () => {
  const { decodePng } = await import('../../checks/app-icons.ts');
  const decodeIcon = (file: Buffer, name: string) => {
    assert.equal(file.toString('latin1', 12, 16), 'IHDR', `${name}: first chunk must be IHDR`);
    return decodePng(file);
  };
  const load = (name: string) => decodeIcon(readFileSync(new URL(`public/icons/${name}`, repo)), name);
  const reddish = (p: Uint8Array, at: number) => p[at]! > 200 && p[at + 1]! < 60 && p[at + 2]! < 60;
  const cream = (p: Uint8Array, at: number) => p[at]! > 225 && p[at + 1]! > 220 && p[at + 2]! > 205;
  const green = (p: Uint8Array, at: number) => p[at + 1]! > 55 && p[at + 1]! - p[at]! > 18 && p[at + 1]! - p[at + 2]! > 25;
  const count = (p: Uint8Array, test: (p: Uint8Array, at: number) => boolean) => {
    let n = 0;
    for (let at = 0; at < p.length; at += 4) if (p[at + 3] === 255 && test(p, at)) n++;
    return n;
  };
  for (const [name, size, expectedRgbaSha256] of [
    ['projects-16.png', 16],
    ['projects-32.png', 32],
    ['projects-48.png', 48],
    ['projects-192.png', 192, '76c5d2947c7a826619adbb49a4c54ec0c2dba8e5cb12c016287b53a99708c632'],
    ['projects-512.png', 512, '0b244e02653c4c9d8197425547a74e3e54b9876902c9150e23ee6acb8bcc1339'],
  ] as const) {
    const { size: side, pixels } = load(name);
    assert.equal(side, size, name);
    // Pin the decoded launcher pixels so PNG encoding changes can preserve the approved artwork.
    if (expectedRgbaSha256) {
      assert.equal(createHash('sha256').update(pixels).digest('hex'), expectedRgbaSha256, `${name}: exact decoded launcher RGBA`);
    }
    assert.ok(pixels[3]! < 100, `${name}: a rounded tile, its corner is mostly clear`);
    assert.equal(pixels[((size >> 1) * size + (size >> 1)) * 4 + 3], 255, `${name}: the middle is solid`);
    assert.ok(count(pixels, reddish) >= size * size / 100, `${name}: the red cape shows`);
    assert.ok(count(pixels, cream) >= size, `${name}: the cream outline shows`);
    assert.ok(count(pixels, green) > 0, `${name}: the green calendar shows`);
  }

  // A maskable icon is full bleed and keeps the whole pigeon inside the centre circle of 80 percent of its width.
  const maskable = load('projects-maskable-512.png');
  assert.equal(maskable.size, 512);
  const { pixels } = maskable;
  let farthest = 0;
  for (let y = 0; y < 512; y++) {
    for (let x = 0; x < 512; x++) {
      const at = (y * 512 + x) * 4;
      assert.equal(pixels[at + 3], 255, 'no clear pixel on a maskable icon');
      if (pixels[at]! + pixels[at + 1]! + pixels[at + 2]! > 90) farthest = Math.max(farthest, Math.hypot(x - 255.5, y - 255.5));
    }
  }
  assert.ok(farthest <= 0.4 * 512, `the artwork reaches ${farthest.toFixed(1)} of the 204.8 pixel safe radius`);
  assert.ok(count(pixels, reddish) > 1000, 'the red cape shows on the maskable icon');
  assert.ok(count(pixels, green) > 1000, 'the green calendar shows on the maskable icon');

  // Change only the first chunk type and its CRC, leaving the decoded pixels intact.
  const missingHeader = readFileSync(new URL('public/icons/projects-512.png', repo));
  missingHeader.write('tEST', 12, 'latin1');
  const crcOffset = 16 + missingHeader.readUInt32BE(8);
  missingHeader.writeUInt32BE(crc32(missingHeader.subarray(12, crcOffset)), crcOffset);
  assert.throws(() => decodeIcon(missingHeader, 'projects-512.png'), /first chunk must be IHDR/);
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

test("Schedule's sheet is the grid at every desktop width and fits under the helper at 1280 px", async () => {
  const { DEFAULT_SHELL_LAYOUT, helperBeside, helperWidth, sidebarWidth } = await import('../shell/resize.ts');
  const tokens = copiedBlock('tokens.css');
  const size32 = Number(/--base-size-32: ([\d.]+)rem;/.exec(tokens)?.[1]) * 16;
  const sidebar = Number(/--sidebar-width: calc\(var\(--base-size-32\) \* (\d+)\);/.exec(tokens)?.[1]) * size32;
  assert.equal(sidebar, 192);
  assert.equal(sidebarWidth(DEFAULT_SHELL_LAYOUT), sidebar);
  const ui = withoutComments(read('ui.css'));
  assert.match(ui, /@media \(min-width: 1000px\) \{\s*\.app-shell \{\s*display: grid;\s*grid-template-columns: var\(--sidebar-panel-width, var\(--sidebar-width\)\)/);
  const helper = Number(/--helper-width: calc\(var\(--base-size-32\) \* (\d+)\);/.exec(ui)?.[1]) * size32;
  assert.equal(helper, 288, 'the pane at 1280 px');
  assert.equal(helperWidth(DEFAULT_SHELL_LAYOUT, 1280), helper);
  const gutter = Number(/\.estimate-app \{\s*max-width: \d+px;\s*margin: 0 auto;\s*padding: (\d+)px;/.exec(ui)?.[1]);
  assert.equal(gutter, 16);

  const schedule = withoutComments(read('../schedule/schedule.css'));
  assert.match(schedule, /\.estimate-app\.schedule-shell \{\s*max-width: none;\s*\}/, 'the sheet takes the full width, as Estimate');
  const queries = Array.from(schedule.matchAll(/@media ([^{]+)\{/g), ([, query]) => query!.trim());
  assert.deepEqual([...new Set(queries)].sort(), [
    '(max-width: 600px)',
    '(max-width: 600px), (pointer: coarse)',
    '(min-width: 601px)',
    '(prefers-reduced-motion: no-preference)',
    '(prefers-reduced-motion: reduce)',
    'screen and (min-width: 1000px) and (pointer: fine)',
  ], 'the extra desktop breakpoint is for calendar height');
  const motionDeclarations = Array.from(
    schedule.matchAll(/^@media \(prefers-reduced-motion: (no-preference|reduce)\) \{([\s\S]*?)^\}/gm),
    ([, preference, body]) => [preference, [...body!.matchAll(/(?:^|[;{])\s*([\w-]+)\s*:/g)].map(([, property]) => property)],
  );
  assert.deepEqual(motionDeclarations, [
    ['no-preference', ['animation', 'animation', 'opacity', 'transform', 'opacity', 'transform']],
    ['reduce', ['transition']],
  ], 'motion preferences introduce no layout declarations');
  const desktopCalendar = schedule.slice(schedule.indexOf('@media screen and (min-width: 1000px)'), schedule.indexOf('.cal-entry-date'));
  assert.match(desktopCalendar, /\.app-content:has\(\.schedule-calendar\)/, 'calendar alone uses the shell content height');
  assert.doesNotMatch(desktopCalendar, /sheet-grid|schedule-table/);
  assert.doesNotMatch(schedule, /\.schedule-table|grid-template-columns: repeat\(4/, 'no table and no card layout');

  const { scheduleColumns } = await import('../schedule/schedule-sheet.ts');
  assert.equal(helperBeside(1280, 1280, sidebar, helper, 15), false);
  const room = 1280 - sidebar - 2 * gutter - 2;
  assert.equal(room, 1054);
  const total = scheduleColumns.reduce((sum, column) => sum + column.width, 0);
  assert.ok(total <= room - 15, `the eight columns take ${total} px of ${room - 15}`);
  assert.ok(scheduleColumns.find((column) => column.key === 'task')!.width >= 280, 'Task keeps the desktop name floor');
});

test('the compact header never hides a dialog its actions open: an open modal that is not drawn would lock the page', () => {
  const ui = withoutComments(read('ui.css'));
  assert.match(ui, /\.view-head:has\(\.view-meta > :not\(\.status-word, \[data-void-detail\]\), \.view-actions > :not\(\.button-main, \[data-head-primary="phone"\], dialog\)\) \.view-more/);
  assert.match(ui, /\.view-actions:not\(:has\(> :is\(\.button-main, \[data-head-primary\], dialog\[open\]\)\)\)/);
  assert.doesNotMatch(ui, /:has\([^)]*:has\(/, 'CSS forbids nested :has() selectors');
  const rules = Array.from(ui.matchAll(/([^{}]+)\{([^{}]*)\}/g), ([, selector, body]) => ({ selector: selector!.trim(), body: body! }));
  const hiding = rules.filter((rule) => /display:\s*none/.test(rule.body) && /\.view-actions\s*>/.test(rule.selector));
  assert.ok(hiding.length > 0, 'the phone rule that hides the header actions was found');
  for (const rule of hiding) {
    // Split the list at its own commas, not those inside :not(…) or :has(…).
    const selectors = rule.selector.split(/,(?![^(]*\))/);
    for (const selector of selectors.filter((one) => /\.view-actions\s*>/.test(one))) {
      assert.match(selector, /:not\([^)]*\bdialog\b[^)]*\)/, `a dialog is excluded from: ${selector.trim()}`);
    }
  }
});

test('sheets use their own working width with the shell panels open, closed or resized', async () => {
  const { grownColumns } = await import('../grid/layout.ts');
  const { DEFAULT_SHELL_LAYOUT, helperBeside, helperWidth, sidebarWidth } = await import('../shell/resize.ts');
  const app = read('../ui/JobApp.tsx');
  const css = ['../ui/job.css', '../schedule/schedule.css', '../billing/billing.css', '../draws/draws.css', 'ui.css'].map((file) => withoutComments(read(file))).join('\n');
  const uncapped = (shell: string) => new RegExp(`\.estimate-app\.${shell} \{[^}]*max-width: none;`).test(css);
  // Each sheet's columns, and the page (shell) JobApp draws it in.
  const sheets = [
    { file: '../ui/estimate-sheet.ts', shell: 'estimate-shell' },
    { file: '../schedule/schedule-sheet.ts', shell: 'schedule-shell' },
    { file: '../draws/draws-sheet.ts', shell: 'draws-shell' },
    { file: '../ui/jobs-list.tsx', shell: 'jobs-shell' },
    { file: '../billing/InvoicesScreen.tsx', shell: 'billing-shell' },
    { file: '../billing/CustomersScreen.tsx', shell: 'billing-shell' },
  ];
  for (const sheet of sheets) {
    assert.ok(app.includes(`estimate-app ${sheet.shell}`), `${sheet.shell} is a page JobApp draws`);
    if (/grow: true/.test(read(sheet.file))) assert.ok(uncapped(sheet.shell), `${sheet.file} grows a column, so its page ${sheet.shell} must not be capped`);
  }
  assert.equal(uncapped('draws-shell'), true, 'the Draws page is not capped');
  assert.equal(uncapped('estimate-shell'), true);

  const columns = [{ key: 'item', title: 'Item', type: 'text' as const, width: 120, grow: true }];
  const dockedWidth = (viewport: number, layout: typeof DEFAULT_SHELL_LAYOUT) => {
    const sidebar = sidebarWidth(layout);
    const helper = helperWidth(layout, viewport);
    return helperBeside(viewport, viewport, sidebar, helper, 0) ? helper : 0;
  };
  const sheetWidth = (viewport: number, open: boolean, cap = Infinity, layout = DEFAULT_SHELL_LAYOUT) =>
    Math.min(cap, viewport - sidebarWidth(layout) - (open ? dockedWidth(viewport, layout) : 0)) - 32 - 2;
  for (const viewport of [1280, 1366, 1440, 1536, 1600, 1920]) {
    for (const layout of [DEFAULT_SHELL_LAYOUT, { sidebarWidth: 230, collapsed: false, helperWidth: 444 }]) {
      const closed = grownColumns(columns, sheetWidth(viewport, false, Infinity, layout))[0]!.width;
      const open = grownColumns(columns, sheetWidth(viewport, true, Infinity, layout))[0]!.width;
      assert.equal(closed - open, dockedWidth(viewport, layout), `${viewport} px: only a docked panel takes sheet width`);
    }
  }
  for (const open of [false, true]) {
    const capped = sheetWidth(1440, open, 1120);
    assert.equal(grownColumns(columns, capped)[0]!.width, capped, 'the cap simply changes the room measured by the grid');
  }
});

test('settings rows size controls independently and stack the label at phone widths', () => {
  const css = withoutComments(read('settings.css'));
  assert.match(css, /\.settings-row\s*\{[^}]*gap:[^;]+ 16px;[^}]*min-height: 44px;[^}]*padding-block: 9px;/);
  assert.match(css, /\.settings-label\s*\{[^}]*flex: 1 1 200px;/);
  assert.match(css, /\.settings-control\s*\{\s*flex: none;/);
  const fieldWidths = Object.fromEntries(Array.from(
    css.matchAll(/\[data-control-kind="([\w-]+)"\] \.form-input \{\s*width: ([^;]+);/g),
    ([, kind, width]) => [kind, width],
  ));
  assert.deepEqual(fieldWidths, { number: '96px', 'short-text': '240px', 'long-text': '352px', select: 'auto' });
  assert.match(css, /\.documents-switch\s*\{[^}]*width: 36px;[^}]*height: 20px;/);
  assert.match(css, /@media \(max-width: 600px\)\s*\{\s*\.settings-label\s*\{\s*flex-basis: 100%;/);
});
