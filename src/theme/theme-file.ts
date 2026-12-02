import { themePresets } from './presets.js';
import { themeFileLimit, validateTheme, type SavedTheme, type ThemeFile } from './theme.js';
import { themeValues } from './values.js';

export function themeFilename(name: string): string {
  const slug = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
  return `${slug || 'theme'}.theme.json`;
}

export function themeFileText({ kind, schema, id, name, startedFrom, light, dark }: SavedTheme): string {
  return `${JSON.stringify({ kind, schema, id, name, startedFrom, light, dark }, null, 2)}\n`;
}

type ThemeFileError = { code?: string; message: string; details?: { path?: string; rule?: string; form?: string; value?: string } };

export function themeFileError(filename: string, { code, message, details }: ThemeFileError): string {
  if (code === 'theme_limit') return 'There are already 50 themes. Delete one first.';
  if (code === 'money_colour_outside_family' && details?.form && details.value) {
    const { form, value } = details;
    const family = value.split('-')[1];
    return `${filename} has a ${family} that is not a ${family}: ${form}, ${value}.`;
  }
  const path = details?.path?.split('.') ?? [];
  const form = path[1];
  const key = path.slice(3).join('.');
  switch (details?.rule) {
    case 'size': return `${filename} is too large to be a theme.`;
    case 'object':
    case 'kind': return `${filename} is not a theme file.`;
    case 'schema': return `${filename} was made by a newer version.`;
    case 'unknown_value': return `${filename} has a colour name this app does not know: ${key}.`;
    case 'unknown_field': {
      const prefix = ['light', 'dark'].includes(form ?? '') ? (path[2] === 'seeds' ? 3 : 2) : 1;
      return `${filename} has a field this app does not know: ${path.slice(prefix).join('.')}.`;
    }
    case 'seed_colour':
    case 'set_colour': return `${filename} has a colour that is not a hex colour: ${form}, ${key}.`;
    default: return `${filename}: ${message}`;
  }
}

type ThemeFileRead = { ok: true; theme: Omit<ThemeFile, 'id'> } | { ok: false; message: string };

export async function readThemeFile(file: Pick<File, 'name' | 'size' | 'text'>, names: readonly string[]): Promise<ThemeFileRead> {
  if (file.size > themeFileLimit) return { ok: false, message: `${file.name} is too large to be a theme.` };
  let checked: ReturnType<typeof validateTheme>;
  try {
    const value: unknown = JSON.parse(await file.text());
    checked = validateTheme(value, { values: themeValues, presets: themePresets });
    if (!checked.ok && checked.code === 'invalid_theme' && checked.details.rule === 'unknown_field') {
      // The shared check reports extra fields before kind. Other JSON documents still need the file-type message.
      if ((value as { kind?: string }).kind !== 'diligent.theme') return { ok: false, message: `${file.name} is not a theme file.` };
    }
  } catch {
    return { ok: false, message: `${file.name} is not a theme file.` };
  }
  if (!checked.ok) return { ok: false, message: themeFileError(file.name, checked) };
  const { id: _id, ...theme } = checked.theme;
  const original = theme.name;
  for (let number = 2; names.includes(theme.name); number++) {
    const suffix = ` ${number}`;
    theme.name = [...original].slice(0, 64 - suffix.length).join('').trimEnd() + suffix;
  }
  return { ok: true, theme };
}
