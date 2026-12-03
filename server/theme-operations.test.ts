import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { themePresets } from '../src/theme/presets.js';
import type { SavedTheme, ThemeFile, ThemeInspection, ThemeList } from '../src/theme/theme.js';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, requestHash, runOperation, type OperationAnswer } from './operations.ts';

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

// ---------------------------------------------------------------------------------------------------------------
// A theme.json replacement that Windows still holds after the store's bounded retry

/** Count and optionally fail every rename onto theme.json; `decide` returns the code to fail with, or null. */
function heldThemeSave(t: TestContext, directory: string, decide: () => string | null) {
  const destination = join(directory, 'theme.json');
  const rename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === destination) {
      attempts += 1;
      const code = decide();
      if (code) throw Object.assign(new Error(`synthetic ${code} replacing ${destination}`), { code, syscall: 'rename' });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return { attempts: () => attempts };
}

/** Each save's own stage beside theme.json, `theme.json.<uuid>.tmp`, and its ownership record (see jobs-stage). */
const themeStagePattern = /^theme\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const themeStages = (directory: string) => fs.readdirSync(directory).filter((name) => themeStagePattern.test(name) || name.startsWith('.staging-theme+'));

/** A synthetic install with one custom theme, chosen in dark mode, at revision 3. */
function heldInstall(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-theme-held-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Synthetic theme agent' } as const;
  const call = (name: string, input: Record<string, unknown> = {}) => runOperation(store, 'theme.' + name, input, actor, () => '2027-01-02T03:04:05.000Z');
  const ok = <T = Record<string, unknown>>(name: string, input?: Record<string, unknown>) => {
    const answer = call(name, input);
    assert.ok(answer.ok, JSON.stringify(answer));
    return answer.result as T;
  };
  const { id: _starter, ...copy } = (ok<{ theme: SavedTheme }>('get', { id: 'gruvbox' })).theme;
  const custom = ok<{ theme: SavedTheme }>('save', { baseRevision: 1, requestId: 'seed-theme', theme: { ...copy, name: 'Synthetic seed' } }).theme;
  ok('choose', { baseRevision: 2, requestId: 'seed-choice', mode: 'dark', theme: custom.id });
  const disk = () => {
    const bytes = readFileSync(join(directory, 'theme.json'));
    const data = JSON.parse(bytes.toString('utf8')) as { revision: number; choice: unknown; customThemes: { id: string; name: string }[]; requests: Record<string, unknown>; history: { requestId: string }[] };
    return { bytes, revision: data.revision, choice: data.choice, themes: data.customThemes.map(({ id, name }) => [id, name]),
      receipts: Object.keys(data.requests).sort(), history: data.history.map(({ requestId }) => requestId) };
  };
  return { directory, store, call, ok, copy, custom, disk };
}

function assertThemeSaveBusy(answer: OperationAnswer, directory: string) {
  assert.ok(!answer.ok, JSON.stringify(answer));
  assert.deepEqual([answer.error.code, httpStatus(answer), answer.error.details], ['theme_save_busy', 423, undefined]);
  assert.match(answer.error.message, /not saved.*Nothing changed\. Try the same change again/);
  const wire = JSON.stringify(answer);
  assert.equal(wire.includes(directory.replaceAll('\\', '\\\\')) || wire.includes('synthetic'), false, 'no local path or rename error');
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`theme writes held by ${code} on every attempt answer 423 theme_save_busy, then each same request saves once and replays`, (t) => {
    const { directory, call, ok, copy, custom, disk } = heldInstall(t);
    const before = disk();
    let held = true;
    const save = heldThemeSave(t, directory, () => (held ? code : null));
    const choose = { baseRevision: 3, requestId: 'held-choose', mode: 'light', theme: 'gruvbox' };
    const create = { baseRevision: 3, requestId: 'held-create', theme: { ...copy, name: 'Synthetic held' } };
    const replace = { baseRevision: 3, requestId: 'held-replace', theme: { ...custom, name: 'Synthetic renamed' } };
    const remove = { baseRevision: 3, requestId: 'held-remove', id: custom.id };

    for (const [name, input] of [['choose', choose], ['save', create], ['save', replace], ['remove', remove]] as const) {
      assertThemeSaveBusy(call(name, input), directory);
    }
    assert.equal(save.attempts(), 20, 'five bounded attempts for each of the four writes');
    // The previous theme.json bytes, revision, active selection, custom themes, receipts and history are unchanged.
    // Each refused save removed its own stage at once, since Windows allowed it; nothing else was written beside theme.json.
    assert.deepEqual(disk(), before);
    assert.deepEqual(themeStages(directory), []);
    // Validation, starter, unknown, stale and reused-request refusals keep their answers without a save attempt.
    for (const [name, input, refusal] of [
      ['choose', { ...choose, mode: 'sepia' }, 'invalid_input'],
      ['save', { ...create, theme: { ...copy, schema: 2 } }, 'invalid_theme'],
      ['remove', { ...remove, id: 'gruvbox' }, 'starter_read_only'],
      ['remove', { ...remove, id: 'theme_000000000000' }, 'unknown_theme'],
      ['choose', { ...choose, baseRevision: 2 }, 'stale_base_revision'],
      ['choose', { ...choose, requestId: 'seed-choice' }, 'request_id_reused'],
    ] as const) {
      const answer = call(name, input);
      assert.ok(!answer.ok);
      assert.equal(answer.error.code, refusal);
    }
    assert.equal(save.attempts(), 20);

    held = false;
    const chosen = ok<{ revision: number; replayed: boolean; choice: unknown }>('choose', choose);
    assert.deepEqual([chosen.revision, chosen.replayed, chosen.choice], [4, false, { mode: 'light', theme: 'gruvbox' }]);
    assert.deepEqual(ok('choose', choose), { ...chosen, replayed: true });
    const created = ok<{ revision: number; replayed: boolean; theme: SavedTheme }>('save', { ...create, baseRevision: 4 });
    assert.deepEqual([created.revision, created.replayed, created.theme.name], [5, false, 'Synthetic held']);
    assert.deepEqual(ok('save', { ...create, baseRevision: 4 }), { ...created, replayed: true });
    const replaced = ok<{ revision: number; theme: SavedTheme }>('save', { ...replace, baseRevision: 5 });
    assert.deepEqual([replaced.revision, replaced.theme.id, replaced.theme.name], [6, custom.id, 'Synthetic renamed']);
    const removed = ok('remove', { ...remove, baseRevision: 6 });
    assert.deepEqual(removed, { revision: 7, choice: { mode: 'light', theme: 'gruvbox' }, requestId: remove.requestId, replayed: false });
    assert.deepEqual(ok('remove', { ...remove, baseRevision: 6 }), { ...removed, replayed: true });
    assert.equal(save.attempts(), 24, 'one save for each committed write, none for a replay');
    const after = disk();
    assert.deepEqual(after.history, ['seed-theme', 'seed-choice', 'held-choose', 'held-create', 'held-replace', 'held-remove']);
    assert.deepEqual(after.themes, [[created.theme.id, 'Synthetic held']]);
    assert.deepEqual(themeStages(directory), [], 'no stage or ownership record is left');
  });
}

test('the same exact request held and then released commits once at its original base revision', (t) => {
  const { directory, ok, call, custom, disk } = heldInstall(t);
  let held = true;
  const save = heldThemeSave(t, directory, () => (held ? 'EBUSY' : null));
  const input = { baseRevision: 3, requestId: 'exact-remove', id: custom.id };
  assertThemeSaveBusy(call('remove', input), directory);
  held = false;
  const removed = ok('remove', input);
  assert.deepEqual(removed, { revision: 4, choice: { mode: 'dark', theme: 'github' }, requestId: 'exact-remove', replayed: false });
  assert.deepEqual(ok('remove', input), { ...removed, replayed: true });
  assert.equal(save.attempts(), 6);
  assert.deepEqual(disk().history, ['seed-theme', 'seed-choice', 'exact-remove']);
});

test('a theme write held briefly is waited out and saves one revision', (t) => {
  const { directory, ok, disk } = heldInstall(t);
  let failures = 2;
  const save = heldThemeSave(t, directory, () => (failures-- > 0 ? 'EACCES' : null));
  const chosen = ok<{ revision: number; replayed: boolean }>('choose', { baseRevision: 3, requestId: 'brief-choose', mode: 'system' });
  assert.deepEqual([chosen.revision, chosen.replayed], [4, false]);
  assert.equal(save.attempts(), 3);
  assert.deepEqual(disk().history, ['seed-theme', 'seed-choice', 'brief-choose']);
});

test('another theme save error gets one attempt and keeps its own error', (t) => {
  const { directory, call, disk } = heldInstall(t);
  const before = disk();
  const save = heldThemeSave(t, directory, () => 'EIO');
  assert.throws(() => call('choose', { baseRevision: 3, requestId: 'eio-choose', mode: 'light' }),
    (error) => (error as NodeJS.ErrnoException).code === 'EIO' && (error as Error).message.startsWith('synthetic EIO'));
  assert.equal(save.attempts(), 1);
  assert.deepEqual(disk(), before);
});

const root = fileURLToPath(new URL('..', import.meta.url));

function runProjects(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], {
      cwd: root, env: { ...process.env, ...env }, timeout: 30_000,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

test('over the local API and the projects CLI, a held theme save answers 423 theme_save_busy, then the same request saves once', async (t) => {
  const { directory, store, custom, disk } = heldInstall(t);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { if (server.listening) server.close(); });
  const address = server.address();
  const api = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  // Plain node:http with no pooled agent: fetch's pooled socket can trip a libuv assertion under --test-force-exit on Windows.
  const post = (input: Record<string, unknown>) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sent = httpRequest(`${api}/api/operations/theme.choose`, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (answer) => {
      let text = '';
      answer.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => resolve({ status: answer.statusCode ?? 0, text }));
    });
    sent.on('error', reject);
    sent.end(JSON.stringify({ input, actor: { kind: 'person' } }));
  });
  let held = true;
  const save = heldThemeSave(t, directory, () => (held ? 'EPERM' : null));
  const appChoose = { baseRevision: 3, requestId: 'app-choose', mode: 'light' };
  const busy = await post(appChoose);
  assert.equal(busy.status, 423);
  assertThemeSaveBusy(JSON.parse(busy.text) as OperationAnswer, directory);
  const env = { PROJECTS_API: api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
  const cliRemove = ['theme.remove', '--input', JSON.stringify({ baseRevision: 3, requestId: 'cli-remove', id: custom.id })];
  const cliBusy = await runProjects(cliRemove, env);
  assert.equal(cliBusy.code, 1);
  assert.match(cliBusy.stderr, /^theme_save_busy: /);
  assert.equal(save.attempts(), 10);

  held = false;
  // The agent's exact request commits once and then replays.
  const removed = await runProjects(cliRemove, env);
  assert.equal(removed.code, 0, removed.stderr);
  assert.deepEqual([JSON.parse(removed.stdout).result.revision, JSON.parse(removed.stdout).result.replayed], [4, false]);
  assert.equal(JSON.parse((await runProjects(cliRemove, env)).stdout).result.replayed, true);
  // The app's held choice was based on revision 3, so its exact repeat now meets the existing stale rule; the app
  // itself always sends a fresh request at the revision it has just read.
  const stale = await post(appChoose);
  assert.equal(stale.status, 409);
  assert.equal((JSON.parse(stale.text) as OperationAnswer & { ok: false }).error.code, 'stale_base_revision');
  const chosen = await post({ ...appChoose, baseRevision: 4, requestId: 'app-choose-2' });
  assert.equal(chosen.status, 200);
  assert.equal(save.attempts(), 12);
  assert.deepEqual(disk().history, ['seed-theme', 'seed-choice', 'cli-remove', 'app-choose-2']);
  const closed = once(server, 'close');
  server.close();
  await closed;
});
