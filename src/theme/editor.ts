import { themePresets } from './presets.js';
import { inspectTheme, resolvePalette, validateTheme, type SavedTheme, type ThemeFile, type ThemeForm,
  type ThemeNotice, type ThemePalette, type ThemeSeeds } from './theme.js';
import { themeValues } from './values.js';

export const basicColours: readonly { name: keyof ThemeSeeds; label: string; description: string }[] = [
  { name: 'window', label: 'Window', description: 'The page and the working area.' },
  { name: 'sidebar', label: 'Sidebar', description: 'The sidebar and the status bar.' },
  { name: 'raised', label: 'Raised', description: 'Menus and dialogs.' },
  { name: 'border', label: 'Border', description: 'Lines between regions and around fields.' },
  { name: 'text', label: 'Text', description: 'Words.' },
  { name: 'muted', label: 'Muted text', description: 'Secondary words and icons.' },
  { name: 'accent', label: 'Accent', description: 'The current place, links and the main button.' },
  { name: 'green', label: 'Green', description: 'A good state, and more profit than planned.' },
  { name: 'yellow', label: 'Yellow', description: 'Needs a look, and less profit than planned.' },
  { name: 'red', label: 'Red', description: 'Wrong, and a loss.' },
];

function groupBy<T>(items: readonly T[], keyFor: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFor(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

export const valueGroups = groupBy(themeValues, ({ group }) => group);
export type ColourField = { seed: keyof ThemeSeeds } | { value: string };
const registry = { values: themeValues, presets: themePresets };
const moneySeeds = new Set(['green', 'yellow', 'red']);

export function themeNameError(name: string) {
  if (![...name.trim()].length || [...name.trim()].length > 64 || /[\r\n\u0085\u2028\u2029]/.test(name)) {
    return 'Use a name of 1 to 64 characters on one line.';
  }
}

export function copyTheme(theme: SavedTheme, name: string): ThemeFile {
  const { id: _id, ...copy } = theme;
  return { ...copy, name: name.trim() };
}

export function draftChanged(saved: SavedTheme, draft: SavedTheme) {
  if (saved.name !== draft.name) return true;
  return (['light', 'dark'] as const).some((form) => basicColours.some(({ name }) => saved[form].seeds[name] !== draft[form].seeds[name]) ||
    themeValues.some(({ name }) => saved[form].set?.[name] !== draft[form].set?.[name]));
}

export function resetForm(draft: SavedTheme, saved: SavedTheme, form: ThemeForm): SavedTheme {
  return { ...draft, [form]: saved[form] };
}

export function colourCanShowThrough(palette: ThemePalette, form: ThemeForm, name: string) {
  return palette.set?.[name]?.length === 9 || resolvePalette({ seeds: palette.seeds }, form)[name]?.length === 9;
}

export function colourMatches(value: string, alpha: boolean) {
  return /^#[\da-f]{6}$/i.test(value) || (alpha && /^#[\da-f]{8}$/i.test(value));
}

function colourError(draft: SavedTheme, label: string, seedFamily?: string) {
  // A hand-set edge can mask an invalid seed. Check the seed against the same family rule as its edge.
  const checked = validateTheme({ ...draft, name: 'Theme' }, registry);
  if (checked.ok) return;
  if (checked.code !== 'money_colour_outside_family') return checked.message;
  const { value, hue, range: [min, max] } = checked.details;
  const family = seedFamily ?? value.split('-')[1];
  return `${label} stays a ${family}: a hue from ${min}° to ${max}°. ${
    hue === null ? 'This colour has no hue.' : `This one is ${hue}°.`}`;
}

export function changeColour(draft: SavedTheme, form: ThemeForm, field: ColourField, hex?: string):
  { theme: SavedTheme; error?: never } | { theme: SavedTheme; error: string } {
  const palette = draft[form];
  const name = 'seed' in field ? field.seed : field.value;
  const label = ('seed' in field ? basicColours : themeValues).find((value) => value.name === name)?.label ?? name;
  const colour = hex?.toLowerCase();
  const alpha = 'value' in field && colourCanShowThrough(palette, form, name);
  if (colour !== undefined && !colourMatches(colour, alpha)) {
    return { theme: draft, error: alpha ? 'Enter # and six or eight hex digits.' : 'Enter # and six hex digits.' };
  }
  const set = { ...palette.set };
  const next = { ...palette, set };
  if ('seed' in field && colour !== undefined) {
    next.seeds = { ...palette.seeds, [field.seed]: colour };
    if (moneySeeds.has(name)) {
      const edge = { ...next, set: { ...set, [`money-${name}-edge`]: colour } };
      const error = colourError({ ...draft, [form]: edge }, label, name);
      if (error) return { theme: draft, error };
    }
  } else if ('value' in field) {
    if (colour === undefined) delete set[name];
    else set[name] = colour;
  }
  const theme = { ...draft, [form]: next };
  const error = colourError(theme, label);
  return error ? { theme: draft, error } : { theme };
}

const basicWarnings: Record<string, string> = { text: 'text', 'text-muted': 'muted' };
export function warningsByRow(theme: SavedTheme, form: ThemeForm, notices = inspectTheme(theme, themeValues).warnings) {
  function row(value: string) {
    const seed = basicWarnings[value];
    return seed && !Object.hasOwn(theme[form].set ?? {}, value) ? `seed-${seed}` : `value-${value}`;
  }
  return groupBy(notices.filter((notice) => notice.form === form), ({ pair, check }: ThemeNotice) => {
    if (check === 'hue_distance') return row(`money-${pair.split(' ')[0]}-text`);
    const [foreground = '', surface = ''] = pair.split(' on ');
    const set = theme[form].set ?? {};
    return row(Object.hasOwn(set, surface) && !Object.hasOwn(set, foreground) ? surface : foreground);
  });
}
