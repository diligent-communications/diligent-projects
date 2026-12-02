import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readThemeFile, themeFilename, themeFileText } from './theme-file.ts';
import { themeFileLimit, type SavedTheme } from './theme.js';

const fixture = readFileSync(new URL('../../checks/fixtures/synthetic-comms.theme.json', import.meta.url), 'utf8');
const workshop: SavedTheme = JSON.parse(fixture);
const filename = 'workshop.theme.json';
const file = (content: unknown) => new File([JSON.stringify(content)], filename);

test('a portable theme uses only the seven fields, pretty JSON, and a slug based on the name', () => {
  assert.equal(themeFilename('Workshop Dusk'), 'workshop-dusk.theme.json');
  assert.equal(themeFilename('  Étage!? / 42  '), 'étage-42.theme.json');
  assert.equal(themeFilename('!?'), 'theme.theme.json');
  const text = themeFileText({ ...workshop, ...{ revision: 2, choice: 'github' } });
  assert.equal(text, fixture.replaceAll('\r\n', '\n'));
  assert.deepEqual(Object.keys(JSON.parse(text)), ['kind', 'schema', 'id', 'name', 'startedFrom', 'light', 'dark']);
  assert.deepEqual(JSON.parse(text), workshop);
});

test('a sister-format file imports as a fresh copy and names are numbered within 64 characters', async () => {
  const { id: _id, ...theme } = workshop;
  assert.deepEqual(await readThemeFile(new File([fixture], filename), []), { ok: true, theme });
  assert.deepEqual(await readThemeFile(file(theme), [theme.name, theme.name + ' 2']),
    { ok: true, theme: { ...theme, name: theme.name + ' 3' } });
  const name = 'λ'.repeat(64);
  assert.deepEqual(await readThemeFile(file({ ...theme, name }), [name]),
    { ok: true, theme: { ...theme, name: 'λ'.repeat(62) + ' 2' } });
});

test('untrusted files are refused using the shared rule and a filename-specific reason', async () => {
  const missing = { ...workshop.light.seeds, accent: undefined };
  const cases: [File, string][] = [
    [new File(['{'], filename), 'is not a theme file.'],
    [file([]), 'is not a theme file.'],
    [file({ kind: 'other', records: [] }), 'is not a theme file.'],
    [file({ ...workshop, schema: 2 }), 'was made by a newer version.'],
    [file({ ...workshop, root: 'unexpected' }), 'has a field this app does not know: root.'],
    [file({ ...workshop, light: { ...workshop.light, set: { 'sidebar-glow': '#112233' } } }), 'has a colour name this app does not know: sidebar-glow.'],
    [file({ ...workshop, light: { ...workshop.light, seeds: missing } }), 'has a colour that is not a hex colour: light, accent.'],
    [file({ ...workshop, light: { ...workshop.light, set: { accent: 'url(https://example.invalid)' } } }), 'has a colour that is not a hex colour: light, accent.'],
    [file({ ...workshop, light: { ...workshop.light, set: { 'money-green-text': '#ff0000' } } }), 'has a green that is not a green: light, money-green-text.'],
    [new File([' '.repeat(themeFileLimit + 1)], filename), 'is too large to be a theme.'],
  ];
  for (const [input, reason] of cases) assert.deepEqual(await readThemeFile(input, []), { ok: false, message: filename + ' ' + reason });
});
