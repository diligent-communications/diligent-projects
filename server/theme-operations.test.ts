import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { themePresets } from '../src/theme/presets.js';
import type { SavedTheme, ThemeFile, ThemeInspection, ThemeList } from '../src/theme/theme.js';
import { createJobStore } from './job-store.ts';
import { httpStatus, requestHash, runOperation } from './operations.ts';

test('the installed choice validates, revisions and replays writes, and records the actor', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-theme-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Synthetic agent' } as const;
  const at = '2027-01-02T03:04:05.000Z';
  const choose = (input: Record<string, unknown>, author: Parameters<typeof runOperation>[3] = actor) =>
    runOperation(store, 'theme.choose', input, author, () => at);
  const initial = { revision: 1, choice: { mode: 'system', theme: 'github' },
    themes: themePresets.map(({ id, name, source }) => ({ id, name, source, kind: 'starter' })) };
  assert.deepEqual(runOperation(store, 'theme.list', {}, actor), { ok: true, operation: 'theme.list', result: initial });
  const input = { baseRevision: 1, requestId: 'synthetic-theme-selection', mode: 'dark' };
  for (const [override, code, status] of [
    [{ mode: 'sepia' }, 'invalid_input', 400], [{ theme: 'missing' }, 'unknown_theme', 404],
    [{ baseRevision: undefined }, 'base_revision_required', 428], [{ baseRevision: 3 }, 'stale_base_revision', 409],
  ] as const) {
    const refusal = choose({ ...input, ...override });
    assert.ok(!refusal.ok);
    assert.equal(refusal.error.code, code);
    assert.equal(httpStatus(refusal), status);
  }
  const saved = { revision: 2, choice: { mode: 'dark', theme: 'github' }, requestId: input.requestId };
  assert.deepEqual(choose(input), { ok: true, operation: 'theme.choose', result: { ...saved, replayed: false } });
  assert.deepEqual(choose(input), { ok: true, operation: 'theme.choose', result: { ...saved, replayed: true } });
  for (const refusal of [choose({ ...input, mode: 'light' }), choose(input, { kind: 'person' })]) {
    assert.ok(!refusal.ok);
    assert.equal(refusal.error.code, 'request_id_reused');
    assert.equal(httpStatus(refusal), 409);
  }
  const after = createJobStore(directory);
  assert.deepEqual(runOperation(after, 'theme.list', {}, actor), {
    ok: true, operation: 'theme.list', result: { ...initial, revision: 2, choice: saved.choice },
  });
  const disk = JSON.parse(readFileSync(join(directory, 'theme.json'), 'utf8'));
  assert.deepEqual(disk.history, [{ actor, operation: 'theme.choose', at, requestId: input.requestId, revision: 2 }]);
  assert.equal(Object.keys(disk.requests).length, 1);
  for (const [index, { id }] of initial.themes.entries()) {
    const chosen = choose({ baseRevision: 2 + index, requestId: `synthetic-${id}`, mode: 'dark', theme: id });
    assert.ok(chosen.ok);
    assert.deepEqual((chosen.result as { choice: unknown }).choice, { mode: 'dark', theme: id });
  }
});

test('custom theme writes share the appearance revision, preserve old history and replay the original results', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-custom-theme-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const path = join(directory, 'theme.json');
  const actor = { kind: 'agent', label: 'Synthetic theme author' } as const;
  const at = '2027-01-02T03:04:05.000Z';
  const oldInput = { mode: 'dark', requestId: 'old-theme-choice', baseRevision: 1 };
  const oldChoice = { mode: 'dark', theme: 'github' };
  const oldHistory = { actor, operation: 'theme.choose', at, requestId: oldInput.requestId, revision: 2 };
  writeFileSync(path, JSON.stringify({ schema: 'theme-store/v1', revision: 2, choice: oldChoice,
    requests: { [oldInput.requestId]: { choice: oldChoice, revision: 2, hash: requestHash('theme.choose', oldInput, actor) } },
    history: [oldHistory],
  }));
  const call = (name: string, input: Record<string, unknown> = {}) => runOperation(store, 'theme.' + name, input, actor, () => at);
  const ok = <T>(name: string, input?: Record<string, unknown>) => {
    const answer = call(name, input);
    assert.ok(answer.ok, JSON.stringify(answer));
    return answer.result as T;
  };
  const refused = (name: string, input: Record<string, unknown>, code: string, status: number) => {
    const answer = call(name, input);
    assert.ok(!answer.ok);
    assert.equal(answer.error.code, code);
    assert.equal(httpStatus(answer), status);
    return answer.error.details;
  };
  type Read = { revision: number; kind: 'starter' | 'custom'; theme: SavedTheme } & ThemeInspection;
  type Save = Omit<Read, 'kind'> & { requestId: string; replayed: boolean };
  const initial = ok<ThemeList>('list');
  assert.equal(initial.revision, 2);
  assert.deepEqual(initial.choice, oldChoice);
  assert.equal(initial.themes.length, 8);
  assert.deepEqual(ok('choose', oldInput), { choice: oldChoice, revision: 2, requestId: 'old-theme-choice', replayed: true });
  const starter = ok<Read>('get', { id: 'gruvbox' });
  assert.equal(starter.kind, 'starter');
  assert.deepEqual(starter.warnings, []);
  assert.deepEqual(Object.values(starter.colours).map((values) => Object.keys(values).length), [60, 60]);
  const { id: starterId, ...copy } = starter.theme;
  const theme: ThemeFile = { ...copy, name: '  Synthetic workshop  ' };
  const input = { baseRevision: 2, requestId: 'create-theme', theme };
  assert.deepEqual(refused('save', { ...input, theme: { ...theme, schema: 2 } }, 'invalid_theme', 400),
    { rule: 'schema', path: '$.schema' });
  assert.deepEqual(refused('save', { ...input, theme: { ...theme, light: { ...theme.light, set: { 'money-red-edge': '#888888' } } } },
    'money_colour_outside_family', 400), { value: 'money-red-edge', form: 'light', hue: null, range: [340, 15] });
  refused('save', { ...input, theme: { ...theme, id: starterId } }, 'starter_read_only', 409);
  refused('save', { ...input, theme: { ...theme, id: 'missing' } }, 'unknown_theme', 404);
  refused('get', { id: 'missing' }, 'unknown_theme', 404);
  const removal = { baseRevision: 2, requestId: 'try-remove' };
  refused('remove', { ...removal, id: starterId }, 'starter_read_only', 409);
  refused('remove', { ...removal, id: 'missing' }, 'unknown_theme', 404);
  refused('save', { ...input, baseRevision: undefined }, 'base_revision_required', 428);
  refused('save', { ...input, baseRevision: 1 }, 'stale_base_revision', 409);
  const saved = ok<Save>('save', input);
  const { id } = saved.theme;
  assert.match(id, /^theme_[0-9a-f]{12}$/);
  assert.equal(saved.revision, 3);
  assert.equal(saved.theme.name, 'Synthetic workshop');
  assert.deepEqual(saved.warnings, []);
  const choose = { baseRevision: 3, requestId: 'choose-custom', mode: 'dark', theme: id };
  const selection = ok<{ revision: number; choice: ThemeList['choice']; chosenTheme: SavedTheme }>('choose', choose);
  assert.deepEqual(selection.choice, { mode: 'dark', theme: id });
  assert.deepEqual(selection.chosenTheme, saved.theme);
  const replace = { baseRevision: 4, requestId: 'replace-theme', theme: {
    ...saved.theme, name: 'Workshop revised',
    light: { ...saved.theme.light, set: { 'text-muted': saved.theme.light.seeds.sidebar, 'money-green-edge': '#008040' } },
  } };
  const updated = ok<Save>('save', replace);
  assert.equal(updated.theme.id, id);
  assert.equal(updated.colours.light['money-green-edge'], '#008040');
  assert.ok(updated.warnings.some(({ form, check, pair, ratio, least, message }) =>
    form === 'light' && check === 'contrast' && pair === 'text-muted on sidebar' && ratio === 1 &&
    least === 4.5 && message.includes('Muted text on Sidebar')));
  assert.deepEqual(ok<Read>('get', { id }), { revision: 5, kind: 'custom', theme: updated.theme,
    colours: updated.colours, warnings: updated.warnings });
  const listed = ok<ThemeList>('list');
  assert.deepEqual(listed.chosenTheme, updated.theme);
  assert.deepEqual(listed.themes.at(-1), { id, name: 'Workshop revised', kind: 'custom', startedFrom: 'gruvbox',
    seeds: { light: updated.theme.light.seeds, dark: updated.theme.dark.seeds } });
  refused('save', { ...replace, theme: { ...replace.theme, name: 'Different request' } }, 'request_id_reused', 409);
  const remove = { baseRevision: 5, requestId: 'remove-theme', id };
  const removed = ok('remove', remove);
  assert.deepEqual(removed, { revision: 6, choice: oldChoice, requestId: remove.requestId, replayed: false });
  assert.deepEqual(ok('remove', remove), { ...removed as object, replayed: true });
  assert.deepEqual(ok('choose', choose), { ...selection, replayed: true });
  assert.deepEqual(ok('save', input), { ...saved, replayed: true });
  assert.deepEqual(ok('save', replace), { ...updated, replayed: true });
  assert.deepEqual(ok('list'), { ...initial, revision: 6 });
  const disk = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(disk.history, [oldHistory, ...[input, choose, replace, remove].map(({ requestId }, i) =>
    ({ actor, requestId, at, revision: i + 3, operation: ['theme.save', 'theme.choose', 'theme.save', 'theme.remove'][i] }))]);
});

test('up to 50 custom themes are kept in creation order, with an existing ID still editable at the limit', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-theme-limit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'person' } as const;
  const get = runOperation(store, 'theme.get', { id: 'gruvbox' }, actor);
  assert.ok(get.ok);
  const { id: _id, ...copy } = (get.result as { theme: SavedTheme }).theme;
  const save = (revision: number, name: string, id?: string) => runOperation(store, 'theme.save', {
    baseRevision: revision, requestId: `limit-${revision}`, theme: { ...copy, name, ...(id ? { id } : {}) },
  }, actor);
  const ids = Array.from({ length: 50 }, (_, i) => {
    const result = save(i + 1, `Theme ${i + 1}`);
    assert.ok(result.ok);
    return (result.result as { theme: SavedTheme }).theme.id;
  });
  const limit = save(51, 'Too many');
  assert.ok(!limit.ok);
  assert.equal(limit.error.code, 'theme_limit');
  assert.equal(httpStatus(limit), 409);
  assert.ok(save(51, 'New name', ids[0]).ok);
  const list = runOperation(store, 'theme.list', {}, actor);
  assert.ok(list.ok);
  assert.deepEqual((list.result as ThemeList).themes.slice(8).map(({ id, name }, i) => [id, name]),
    ids.map((id, i) => [id, i === 0 ? 'New name' : `Theme ${i + 1}`]));
});
