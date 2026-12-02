import { themePresets } from './presets.js';
import { themeSchema, themeValues } from './values.js';

export const themeKey = 'diligent.theme.v1';
export const themeFileLimit = 64 * 1024;
export const customThemeId = /^theme_[0-9a-f]{12}$/;
export const themeModes = Object.freeze(['system', 'light', 'dark']);
export const defaultChoice = Object.freeze({ mode: 'system', theme: 'github' });
export const deviceScheme = '(prefers-color-scheme: dark)';

function validValues(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return [];
  return Object.entries(values).filter(([name, colour]) =>
    /^[a-z-]+$/.test(name) && typeof colour === 'string' && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(colour));
}

export function readTheme(storage) {
  try {
    const copy = JSON.parse(storage.getItem(themeKey));
    if (copy?.schema !== 1 || typeof copy.theme !== 'string' || !themeModes.includes(copy.mode)) return null;
    const { schema, mode, theme } = copy;
    return {
      schema, mode, theme,
      ...(copy.light === undefined ? {} : { light: Object.fromEntries(validValues(copy.light)) }),
      ...(copy.dark === undefined ? {} : { dark: Object.fromEntries(validValues(copy.dark)) }),
    };
  } catch {
    return null;
  }
}

export function writeTheme(storage, choice) {
  try {
    storage.setItem(themeKey, JSON.stringify({ ...choice, schema: 1 }));
  } catch {
    // The installed choice still works for the current visit.
  }
}

export function themeForm(mode, device) {
  return mode === 'system' ? (device.matches ? 'dark' : 'light') : mode;
}

export function applyMode(document, mode) {
  const root = document.documentElement;
  if (mode === 'system') root.removeAttribute('data-mode');
  else root.setAttribute('data-mode', mode);
}

export function applyValues(document, values) {
  const { style } = document.documentElement;
  for (let i = style.length - 1; i >= 0; i--) {
    const property = style.item(i);
    if (property.startsWith('--theme-')) style.removeProperty(property);
  }
  for (const [name, colour] of validValues(values)) style.setProperty('--theme-' + name, colour);
}

export function watchDevice(device, update) {
  device.addEventListener('change', update);
  return () => device.removeEventListener('change', update);
}

const byte = (value) => Math.round(value).toString(16).padStart(2, '0');
const rgb = (colour) => [1, 3, 5].map((offset) => Number.parseInt(colour.slice(offset, offset + 2), 16));
const hex = (channels) => '#' + channels.map(byte).join('');
const tint = (colour, percent) => colour + byte(percent * 255 / 100);
function mix(colour, base, percent) {
  const background = rgb(base);
  return hex(rgb(colour).map((channel, i) => (channel * percent + background[i] * (100 - percent)) / 100));
}

function composite(colour, base) {
  const alpha = colour.length === 9 ? Number.parseInt(colour.slice(7), 16) / 255 : 1;
  return rgb(colour).map((channel, i) => channel * alpha + base[i] * (1 - alpha));
}

function luminance(channels) {
  const [r, g, b] = channels.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

function contrast(text, surface, base = surface) {
  const background = composite(surface, rgb(base));
  const foreground = luminance(composite(text, background));
  const backing = luminance(background);
  return (Math.max(foreground, backing) + 0.05) / (Math.min(foreground, backing) + 0.05);
}

function hsl(colour) {
  const [r, g, b] = rgb(colour).map((channel) => channel / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const spread = max - min;
  const lightness = (max + min) / 2;
  if (!spread) return { hue: 0, saturation: 0, lightness };
  const sector = max === r ? (g - b) / spread : max === g ? 2 + (b - r) / spread : 4 + (r - g) / spread;
  return { hue: (sector * 60 + 360) % 360, saturation: spread / (1 - Math.abs(2 * lightness - 1)), lightness };
}

function fromHsl(hue, saturation, lightness) {
  const amplitude = saturation * Math.min(lightness, 1 - lightness);
  return hex([0, 8, 4].map((offset) => {
    const k = (offset + hue / 30) % 12;
    return 255 * (lightness - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  }));
}

function readable(colour, form, surfaces, base) {
  const { hue, saturation, lightness } = hsl(colour);
  const direction = form === 'light' ? -1 : 1;
  let candidate = colour;
  for (let step = 1; step <= 100; step++) {
    if (surfaces.every((surface) => contrast(candidate, surface, base) >= 4.5)) break;
    const next = Math.min(1, Math.max(0, lightness + direction * step / 100));
    candidate = fromHsl(hue, saturation, next);
    if (next === 0 || next === 1) break;
  }
  return candidate;
}

function onEmphasis(background) {
  const white = '#ffffff';
  const ink = '#0d1117';
  return contrast(white, background) >= contrast(ink, background) ? white : ink;
}

const tones = [
  ['success', 'green'],
  ['attention', 'yellow'],
  ['danger', 'red'],
];

/** Resolve both hand-set and calculated forms without relying on a stylesheet or the browser. */
export function resolvePalette({ seeds, set }, form) {
  const { window, sidebar, raised, border, text, muted, accent } = seeds;
  const light = form === 'light';
  const accentTint = tint(accent, 12);
  const accentText = readable(accent, form, [window, sidebar, raised, accentTint], window);
  const control = mix(text, window, 4);
  const active = mix(text, window, 10);
  const category = mix(text, window, light ? 88 : 22);
  const rule = tint(border, 70);
  const values = {
    window, content: window, sidebar, header: window, tabs: window, panel: window, statusbar: sidebar,
    menu: raised, dialog: raised, backdrop: light ? tint(text, 25) : '#00000080',
    text, 'text-muted': muted, 'text-on-accent': onEmphasis(accent),
    border, 'border-muted': rule, focus: accent, accent, 'accent-text': accentText, 'accent-tint': accentTint,
    control, 'control-hover': mix(text, window, 7), 'control-active': active, input: window,
    hover: tint(text, 8), selected: tint(text, 12), 'neutral-tint': tint(muted, 15), 'fill-muted': control,
    sheet: window, 'sheet-header': control, 'sheet-rule': rule,
    'band-category': category, 'band-category-text': onEmphasis(category), 'band-sub': control, 'band-sub-text': text,
    'row-hover': tint(text, 4), 'row-selected': active, 'row-muted': mix(text, window, 3), total: control,
    'done-text': accentText, 'done-tint': accentTint, 'money-gray-text': muted, shadow: '#000000',
  };
  for (const [status, family] of tones) {
    const colour = seeds[family];
    const surface = tint(colour, 15);
    const word = readable(colour, form, [surface], window);
    for (const name of [status, 'money-' + family]) {
      values[name + '-text'] = word;
      values[name + '-tint'] = surface;
      values[name + '-edge'] = colour;
    }
  }
  return { ...values, ...set };
}

const textSurfaces = [
  'content', 'sheet', 'sidebar', 'header', 'tabs', 'panel', 'statusbar', 'menu', 'dialog',
  'input', 'sheet-header', 'total', 'row-muted', 'fill-muted',
];
const moneyRanges = { green: [80, 170], yellow: [30, 65], red: [340, 15] };

function hueInRange(hue, [min, max]) {
  return min <= max ? hue >= min && hue <= max : hue >= min || hue <= max;
}

/** Check the surface pairs and the colour families used alongside money status words. */
export function checkPalette(values) {
  const warnings = [];
  function check(text, surface, minimum = 4.5, backing = 'content') {
    const ratio = contrast(values[text], values[surface], values[backing]);
    if (ratio < minimum) warnings.push({ pair: text + ' on ' + surface, ratio, minimum });
  }
  for (const surface of textSurfaces) {
    check('text', surface, 4.5, 'window');
    check('text-muted', surface, 4.5, 'window');
  }
  check('band-category-text', 'band-category');
  check('band-sub-text', 'band-sub');
  for (const surface of ['content', 'sidebar', 'menu', 'accent-tint']) check('accent-text', surface);
  check('text-on-accent', 'accent');
  for (const status of ['success', 'attention', 'danger', 'done']) check(status + '-text', status + '-tint');
  check('focus', 'content', 3);

  const hues = {};
  for (const [family, range] of Object.entries(moneyRanges)) {
    const word = 'money-' + family + '-text';
    check(word, 'money-' + family + '-tint', 4.5, 'sheet');
    const { hue, saturation } = hsl(values[word]);
    hues[family] = hue;
    if (!saturation || !hueInRange(hue, range)) warnings.push({ pair: word + ' hue', hue, range });
  }
  for (const [first, second, minimum] of [['green', 'yellow', 40], ['yellow', 'red', 25]]) {
    const distance = Math.abs(hues[first] - hues[second]);
    const difference = Math.min(distance, 360 - distance);
    if (difference < minimum) warnings.push({ pair: first + ' and ' + second + ' money hues', difference, minimum });
  }
  return warnings;
}

const seedNames = ['window', 'sidebar', 'raised', 'border', 'text', 'muted', 'accent', 'green', 'yellow', 'red'];
const labels = new Map(themeValues.map(({ name, label }) => [name, label]));
const forms = ['light', 'dark'];
const sixDigits = /^#[0-9a-f]{6}$/i;
const sixOrEightDigits = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
const round = (value) => Math.round(value * 100) / 100;

/** Return the final colours and all advisory checks in the saved-theme response format. */
export function inspectTheme(theme) {
  const colours = {};
  const warnings = [];
  for (const form of forms) {
    const values = resolvePalette(theme[form], form);
    colours[form] = values;
    for (const warning of checkPalette(values)) {
      const { pair, minimum: least } = warning;
      if ('ratio' in warning) {
        const [text, surface] = pair.split(' on ');
        const ratio = round(warning.ratio);
        const subject = text === 'text-muted' ? 'Muted text' : labels.get(text);
        warnings.push({ form, check: 'contrast', pair, ratio, least,
          message: `${subject} on ${labels.get(surface)} reads at ${ratio} to 1. A ratio of ${least} to 1 or more is easier to read.` });
      } else if ('difference' in warning) {
        const ratio = round(warning.difference);
        const names = pair.replace(' money hues', '');
        warnings.push({ form, check: 'hue_distance', pair, ratio, least,
          message: `The ${names} money hues are ${ratio}° apart and are easier to distinguish at ${least}° or more.` });
      }
    }
  }
  return { colours, warnings };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (rule, path, message) => ({ ok: false, code: 'invalid_theme', details: { rule, path }, message });

function unexpected(object, names, path) {
  const extra = Object.keys(object).find((key) => !names.includes(key));
  return extra === undefined ? undefined : invalid('unknown_field', path + '.' + extra, 'This field is not part of a theme.');
}

/** Validate and normalize an untrusted theme file. ID ownership is decided by the caller. */
export function validateTheme(file) {
  if (!isObject(file)) return invalid('object', '$', 'A theme must be a JSON object.');
  if (new TextEncoder().encode(JSON.stringify(file)).length > themeFileLimit) {
    return invalid('size', '$', 'A theme must be at most 64 KB as JSON.');
  }
  const extra = unexpected(file, ['kind', 'schema', 'id', 'name', 'startedFrom', ...forms], '$');
  if (extra) return extra;
  if (file.kind !== 'diligent.theme') return invalid('kind', '$.kind', 'The kind must be diligent.theme.');
  if (file.schema !== themeSchema) return invalid('schema', '$.schema', 'This app does not know this theme schema.');
  const name = typeof file.name === 'string' ? file.name.trim() : '';
  if (!name || [...name].length > 64 || /[\r\n\u0085\u2028\u2029]/.test(name)) {
    return invalid('name', '$.name', 'Use a name of 1 to 64 characters on one line.');
  }
  if (Object.hasOwn(file, 'id') && typeof file.id !== 'string') {
    return invalid('id', '$.id', 'The theme ID must be text.');
  }
  if (Object.hasOwn(file, 'startedFrom') && !themePresets.some(({ id }) => id === file.startedFrom)) {
    return invalid('started_from', '$.startedFrom', 'The starting theme must be one of the eight starters.');
  }
  const theme = { kind: file.kind, schema: file.schema, name,
    ...(Object.hasOwn(file, 'id') ? { id: file.id } : {}),
    ...(Object.hasOwn(file, 'startedFrom') ? { startedFrom: file.startedFrom } : {}) };
  for (const form of forms) {
    const path = '$.' + form;
    const palette = file[form];
    if (!isObject(palette)) return invalid('form', path, 'A theme needs both a light and a dark form.');
    const extraField = unexpected(palette, ['seeds', 'set'], path);
    if (extraField) return extraField;
    if (!isObject(palette.seeds)) return invalid('seeds', path + '.seeds', 'A form needs all ten seed colours.');
    const extraSeed = unexpected(palette.seeds, seedNames, path + '.seeds');
    if (extraSeed) return extraSeed;
    const seeds = {};
    for (const seed of seedNames) {
      const value = palette.seeds[seed];
      if (typeof value !== 'string' || !sixDigits.test(value)) {
        return invalid('seed_colour', path + '.seeds.' + seed, 'A seed colour must be a six-digit hex colour.');
      }
      seeds[seed] = value.toLowerCase();
    }
    const set = {};
    if (Object.hasOwn(palette, 'set')) {
      if (!isObject(palette.set)) return invalid('set', path + '.set', 'Set must be an object of theme colours.');
      for (const [key, value] of Object.entries(palette.set)) {
        if (!labels.has(key)) return invalid('unknown_value', path + '.set.' + key, 'This is not a theme value.');
        if (typeof value !== 'string' || !sixOrEightDigits.test(value)) {
          return invalid('set_colour', path + '.set.' + key, 'A theme value must be a six- or eight-digit hex colour.');
        }
        set[key] = value.toLowerCase();
      }
    }
    theme[form] = { seeds, ...(Object.hasOwn(palette, 'set') ? { set } : {}) };
  }
  const inspected = inspectTheme(theme);
  for (const form of forms) {
    for (const [family, range] of Object.entries(moneyRanges)) {
      for (const role of ['text', 'tint', 'edge']) {
        const value = `money-${family}-${role}`;
        const { hue, saturation } = hsl(inspected.colours[form][value]);
        if (!saturation || !hueInRange(hue, range)) {
          return { ok: false, code: 'money_colour_outside_family', details: { value, form, hue: saturation ? round(hue) : null, range },
            message: `${labels.get(value)} in the ${form} form must stay in the ${family} colour family.` };
        }
      }
    }
  }
  return { ok: true, theme, ...inspected };
}
