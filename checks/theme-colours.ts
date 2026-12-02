import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const src = new URL('../src/', import.meta.url);
const baseline = new URL('./fixtures/theme-colours.before.json', import.meta.url);
const shared = new Set(['theme/theme.css', 'design/theme-bridge.css']);
const darkMedia = '(prefers-color-scheme: dark)';
const colour = /#[\da-f]{3,8}\b|\b(?:transparent|currentcolor|black|white)\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(/i;
const variable = /var\((--[\w-]+)\)/g;

function stylesheets(dir = src, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = prefix + entry.name;
    if (entry.isDirectory()) return stylesheets(new URL(`${entry.name}/`, dir), `${path}/`);
    return path.endsWith('.css') ? [path] : [];
  });
}

interface Declaration {
  context: string[];
  selector: string;
  property: string;
  value: string;
}

/** Read declarations in the checked-in stylesheets, keeping each enclosing at-rule and selector. */
export function cssDeclarations(css: string): Declaration[] {
  const declarations: Declaration[] = [];
  const scopes: string[] = [];
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let depth = 0;
  let start = 0;
  for (const token of source.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[()[\]{};]/g)) {
    const symbol = token[0];
    if (symbol === '(' || symbol === '[') depth++;
    if (symbol === ')' || symbol === ']') depth--;
    if (depth || !['{', '}', ';'].includes(symbol)) continue;
    const chunk = source.slice(start, token.index).trim();
    start = token.index + 1;
    if (symbol === '{') {
      scopes.push(chunk);
      continue;
    }
    const declaration = /^([\w-]+)\s*:\s*([\s\S]+)$/.exec(chunk);
    const selector = scopes.find((scope) => !scope.startsWith('@'));
    if (declaration && selector) {
      declarations.push({
        context: scopes.filter((scope) => scope.startsWith('@')),
        selector: selector.replace(/\s+/g, ' '),
        property: declaration[1]!,
        value: declaration[2]!.replace(/\s*!important$/i, ''),
      });
    }
    if (symbol === '}') scopes.pop();
  }
  return declarations;
}

type Entry = Declaration & { file: string };
const systemDark = ':root:where(:not([data-mode="light"]))';
const forcedDark = ':root:where([data-mode="dark"])';
const paperFence = '.paper, .invoice-face, .packet-sheet, .draw-packet';
const paperSelector = /^(?:\.(?:paper|draw-packet|contract-signature-line)\b|\.packet-(?:sheet|table|running-head|item-note|parties|tax)\b|\.invoice-(?:face|ident|party|lines|packet|waiver)\b)/;
const drawsPaperSelector = /^\.draws-screen \.(?:draw-packet|draws-table(?:-wrap)?|draws-line-row|packet-(?:digest|lines|preview-badge)|contingency-rows)\b/;

export function isPaperSelector(selector: string): boolean {
  return selector.split(', ').every((part) => paperSelector.test(part) || drawsPaperSelector.test(part));
}

function rootValues(files: Map<string, Entry[]>, dark: boolean, print: boolean, forced: boolean): Map<string, string> {
  const root = new Map<string, string>();
  const main = readFileSync(new URL('main.tsx', src), 'utf8');
  // Conditional layout rules do not define the root colour palette. Match the import order of the shell.
  for (const [, file] of main.matchAll(/^import '\.\/([^']+\.css)';$/gm)) {
    for (const entry of files.get(file!) ?? []) {
      if (!entry.property.startsWith('--')) continue;
      if (entry.selector === forcedDark && (!forced || !dark)) continue;
      if (entry.selector === systemDark && forced) continue;
      if (![':root', forcedDark, systemDark].includes(entry.selector)) continue;
      const active = entry.context.every((condition) => {
        if (condition === `@media ${darkMedia}`) return forced && entry.file !== 'theme/theme.css' ? !dark : dark;
        if (condition === '@media print') return print;
        return condition === '@media screen' && !print;
      });
      if (active) root.set(entry.property, entry.value);
    }
  }
  return root;
}

function resolve(value: string, root: Map<string, string>, chain: string[] = []): string {
  const fallback = /^var\((--theme-[\w-]+),\s*([\s\S]+)\)$/.exec(value);
  if (fallback) {
    const preferred = root.get(fallback[1]!);
    if (preferred !== undefined) return resolve(preferred, root, [...chain, fallback[1]!]);
    return resolve(fallback[2]!, root, chain);
  }
  return value.replace(variable, (reference, name: string) => {
    const next = root.get(name);
    if (next === undefined) return reference; // Selector-local colours get their own snapshot entries.
    if (chain.includes(name)) throw new Error(`A colour variable refers to itself: ${[...chain, name].join(' -> ')}`);
    return resolve(next, root, [...chain, name]);
  });
}

/** Compare the shadow channels as their original eight-digit hex values. */
function resolvedColours(value: string): string {
  return value.replace(/rgb\(from (#[\da-f]{6}) r g b \/ calc\((\d+) \/ 255\)\)/gi,
    (_, rgb: string, alpha: string) => rgb + Number(alpha).toString(16).padStart(2, '0'));
}

export function colourSnapshot(forced = false) {
  const files = new Map(stylesheets().sort().map((file) => [
    file, cssDeclarations(readFileSync(new URL(file, src), 'utf8')).map((entry): Entry => ({ file, ...entry })),
  ]));
  const declarations = [...files.values()].flat();
  const screenRoots = [rootValues(files, false, false, forced), rootValues(files, true, false, forced)];
  const printRoots = [rootValues(files, false, true, forced), rootValues(files, true, true, forced)];
  const paper = declarations.filter(({ file, selector, property }) =>
    file === 'design/projects.css' && selector === paperFence && property.startsWith('--'));
  const drawsAliases = declarations.filter(({ file, selector, property }) =>
    file === 'draws/draws.css' && selector === '.draws-screen, .draws-screen .draw-packet' && property.startsWith('--d-'));
  const colourNames = new Set(declarations.filter(({ value }) => colour.test(value)).map(({ property }) => property));
  // Recognize indirect uses of selector-local aliases, even though those aliases have no value on :root.
  let previousSize = 0;
  while (previousSize !== colourNames.size) {
    previousSize = colourNames.size;
    for (const { property, value } of declarations) {
      if ([...value.matchAll(variable)].some(([, name]) => colourNames.has(name!))) colourNames.add(property);
    }
  }
  const snapshot: Record<string, [light: string, dark: string][]> = {};
  for (const { file, context, selector, property, value } of declarations) {
    if (shared.has(file) || property.startsWith('--theme-') ||
      ((file === 'design/projects.css') && ['--shadow-small', '--shadow-large'].includes(property))) continue;
    const roots = context.includes('@media print') ? printRoots : screenRoots;
    const resolveInScope = (root: Map<string, string>) => {
      // The pinned declarations are overridden by the screen bridge. Compare the value the grid actually reads.
      if (file === 'design/grid-vars.css' && root.has(property)) return resolve(root.get(property)!, root);
      const onPaper = isPaperSelector(selector);
      const aliases = file === 'draws/draws.css' && selector.startsWith('.draws-screen');
      if (!onPaper && !aliases) return resolve(value, root);
      const scope = new Map(root);
      for (const entry of onPaper ? paper : []) scope.set(entry.property, entry.value);
      for (const entry of aliases ? drawsAliases : []) scope.set(entry.property, entry.value);
      return resolve(value, scope);
    };
    const light = resolvedColours(resolveInScope(roots[0]!));
    const dark = resolvedColours(resolveInScope(roots[1]!));
    if (!colour.test(light) && !colour.test(dark) &&
      ![...value.matchAll(variable)].some(([, name]) => colourNames.has(name!))) continue;
    const key = [file, ...context, selector, property].join(' | ');
    (snapshot[key] ??= []).push([light, dark]);
  }
  return snapshot;
}

export function readColourBaseline(): ReturnType<typeof colourSnapshot> {
  const snapshot: ReturnType<typeof colourSnapshot> = JSON.parse(readFileSync(baseline, 'utf8'));
  // The old large light shadow began with a transparent ring. Its new shape omits that layer.
  for (const [key, pairs] of Object.entries(snapshot)) {
    if (!key.endsWith(' | box-shadow') || !key.startsWith('design/ui.css | ')) continue;
    for (const pair of pairs) pair[0] = pair[0].replace(/^0 0 0 1px #[\da-f]{6}00, /, '');
  }
  return snapshot;
}

if (import.meta.main) {
  const lines = Object.entries(colourSnapshot()).map(([key, values]) => `  ${JSON.stringify(key)}: ${JSON.stringify(values)}`);
  writeFileSync(baseline, `{\n${lines.join(',\n')}\n}\n`);
}
