import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { themePresets } from '../src/theme/presets.js';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation } from './operations.ts';

test('the installed choice validates, revisions and replays writes, and records the actor', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-theme-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const actor = { kind: 'agent', label: 'Synthetic agent' } as const;
  const at = '2027-01-02T03:04:05.000Z';
  const choose = (input: Record<string, unknown>, author: Parameters<typeof runOperation>[3] = actor) =>
    runOperation(store, 'theme.choose', input, author, () => at);
  const initial = { revision: 1, choice: { mode: 'system', theme: 'github' },
    themes: themePresets.map(({ id, name, source }) => ({ id, name, source })) };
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
