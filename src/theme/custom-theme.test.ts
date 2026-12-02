import assert from 'node:assert/strict';
import { test } from 'node:test';
import { themePresets } from './presets.js';
import { themeFileLimit, validateTheme, type ThemeFile } from './theme.js';
import { themeValues } from './values.js';

const gruvbox = themePresets.find(({ id }) => id === 'gruvbox')!;
const workshop = { kind: 'diligent.theme', schema: 1, name: 'Workshop', startedFrom: 'gruvbox',
  light: gruvbox.light, dark: gruvbox.dark,
} satisfies ThemeFile;
const validate = (file: unknown) => validateTheme(file, { values: themeValues, presets: themePresets });

test('the shared theme validator gives the rule and path for each invalid part', () => {
  for (const [file, rule, path] of [
    [[], 'object', '$'],
    [{ ...workshop, name: 'a'.repeat(themeFileLimit) }, 'size', '$'],
    [{ ...workshop, extra: 1 }, 'unknown_field', '$.extra'],
    [{ ...workshop, kind: 'theme' }, 'kind', '$.kind'],
    [{ ...workshop, schema: 2 }, 'schema', '$.schema'],
    [{ ...workshop, schema: '1' }, 'schema', '$.schema'],
    [{ ...workshop, name: ' ' }, 'name', '$.name'],
    [{ ...workshop, name: 'a'.repeat(65) }, 'name', '$.name'],
    [{ ...workshop, name: 'Two\nlines' }, 'name', '$.name'],
    [{ ...workshop, name: 12 }, 'name', '$.name'],
    [{ ...workshop, id: 12 }, 'id', '$.id'],
    [{ ...workshop, startedFrom: 'missing' }, 'started_from', '$.startedFrom'],
    [{ ...workshop, dark: undefined }, 'form', '$.dark'],
    [{ ...workshop, light: { ...workshop.light, extra: true } }, 'unknown_field', '$.light.extra'],
    [{ ...workshop, light: { set: {} } }, 'seeds', '$.light.seeds'],
    [{ ...workshop, light: { seeds: {} } }, 'seed_colour', '$.light.seeds.window'],
    [{ ...workshop, light: { seeds: { ...workshop.light.seeds, extra: '#101010' } } }, 'unknown_field', '$.light.seeds.extra'],
    [{ ...workshop, light: { seeds: { ...workshop.light.seeds, window: '#ffffff00' } } }, 'seed_colour', '$.light.seeds.window'],
    [{ ...workshop, light: { ...workshop.light, set: [] } }, 'set', '$.light.set'],
    [{ ...workshop, light: { ...workshop.light, set: { 'status-visible': '#ffffff' } } }, 'unknown_value', '$.light.set.status-visible'],
    [{ ...workshop, light: { ...workshop.light, set: { text: 'red' } } }, 'set_colour', '$.light.set.text'],
  ] as const) {
    const result = validate(file);
    assert.ok(!result.ok, path);
    assert.equal(result.code, 'invalid_theme', path);
    assert.deepEqual(result.details, { rule, path });
  }

  const result = validate({ ...workshop, name: '  Workshop  ', id: 'An ID the store must check',
    light: { seeds: { ...workshop.light.seeds, window: '#FBF1C7' }, set: { sidebar: '#EFE0B0', shadow: '#ABABAB00' } },
    dark: { seeds: workshop.dark.seeds },
  });
  assert.ok(result.ok);
  assert.equal(result.theme.id, 'An ID the store must check');
  assert.equal(result.theme.name, 'Workshop');
  assert.equal(result.theme.light.seeds.window, '#fbf1c7');
  assert.deepEqual(result.theme.light.set, { sidebar: '#efe0b0', shadow: '#ababab00' });
  assert.deepEqual(result.theme.dark, { seeds: workshop.dark.seeds });
});

test('money families check each resolved text, tint and edge, and hue distances only warn', () => {
  for (const [value, colour, hue, range] of [
    ['money-green-text', '#0000ff', 240, [80, 170]],
    ['money-yellow-tint', '#ff440080', 16, [30, 65]],
    ['money-red-edge', '#888888', null, [340, 15]],
  ] as const) {
    const result = validate({ ...workshop, dark: { ...workshop.dark, set: { [value]: colour } } });
    assert.ok(!result.ok);
    assert.equal(result.code, 'money_colour_outside_family');
    assert.deepEqual(result.details, { value, form: 'dark', hue, range });
  }
  const result = validate({ ...workshop, light: { ...workshop.light, set: {
    'money-green-text': '#487600', 'money-yellow-text': '#996100', 'money-red-text': '#992600',
  } } });
  assert.ok(result.ok);
  assert.equal(result.colours.light['money-green-text'], '#487600');
  const distances = result.warnings.filter(({ check }) => check === 'hue_distance');
  assert.deepEqual(distances.map(({ form, pair, least }) => [form, pair, least]), [
    ['light', 'yellow and red money hues', 25],
  ]);
  const nearby = validate({ ...workshop, light: { ...workshop.light, set: {
    'money-green-text': '#487600', 'money-yellow-text': '#998100',
  } } });
  assert.ok(nearby.ok);
  assert.ok(nearby.warnings.some(({ form, check, pair, ratio, least }) =>
    form === 'light' && check === 'hue_distance' && pair === 'green and yellow money hues' && ratio < least && least === 40));
});
