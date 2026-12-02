import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { parse, type Declaration } from 'postcss';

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

interface Entry {
  file: string;
  context: string[];
  selector: string;
  property: string;
  value: string;
}

function entries(file: string): Entry[] {
  const declarations: Entry[] = [];
  parse(readFileSync(new URL(file, src), 'utf8'), { from: file }).walkDecls((declaration: Declaration) => {
    const context: string[] = [];
    let selector = '';
    for (let parent = declaration.parent; parent && parent.type !== 'root'; parent = parent.parent) {
      if (parent.type === 'atrule') context.unshift(`@${parent.name} ${parent.params}`);
      if (parent.type === 'rule') selector = parent.selector.replace(/\s+/g, ' ');
    }
    declarations.push({ file, context, selector, property: declaration.prop, value: declaration.value });
  });
  return declarations;
}

function rootValues(files: Map<string, Entry[]>, dark: boolean, print: boolean): Map<string, string> {
  const root = new Map<string, string>();
  const main = readFileSync(new URL('main.tsx', src), 'utf8');
  // Conditional layout rules do not define the root colour palette. Match the import order of the shell.
  for (const [, file] of main.matchAll(/^import '\.\/([^']+\.css)';$/gm)) {
    for (const entry of files.get(file!) ?? []) {
      if (entry.selector !== ':root' || !entry.property.startsWith('--')) continue;
      const active = entry.context.every((condition) => {
        if (condition === `@media ${darkMedia}`) return dark;
        if (condition === '@media print') return print;
        return condition === '@media screen' && !print;
      });
      if (active) root.set(entry.property, entry.value);
    }
  }
  return root;
}

function resolve(value: string, root: Map<string, string>, chain: string[] = []): string {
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

export function colourSnapshot() {
  const files = new Map(stylesheets().sort().map((file) => [file, entries(file)]));
  const declarations = [...files.values()].flat();
  const screenRoots = [rootValues(files, false, false), rootValues(files, true, false)];
  const printRoots = [rootValues(files, false, true), rootValues(files, true, true)];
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
    const light = resolvedColours(resolve(value, roots[0]!));
    const dark = resolvedColours(resolve(value, roots[1]!));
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
