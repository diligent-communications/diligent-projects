import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { themePresets } from '../src/theme/presets.js';
import { themeFileText } from '../src/theme/theme-file.ts';
import type { SavedTheme, ThemeInspection, ThemeList } from '../src/theme/theme.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';

test('the CLI and MCP operate on the same installed theme store, including a custom copy of a starter', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-theme-agent-'));
  const store = createJobStore(directory);
  const server = createServer((req, res) => {
    void handleApi(store, req, res).catch(() => res.writeHead(500).end());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const client = new Client({ name: 'synthetic-theme-client', version: '0.0.0' });
  const cli = <T = ThemeList>(...args: string[]) => new Promise<{ ok: boolean; result: T }>((resolve, reject) => {
    // The API runs in this process, so the child must be allowed to run while we answer.
    execFile(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', ...args, '--api', api], { cwd }, (error, stdout) => {
      if (error) { reject(error); return; }
      try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(parseError); }
    });
  });
  try {
    const before = await cli('theme.list');
    assert.equal(before.ok, true);
    assert.deepEqual(before.result.choice, { mode: 'system', theme: 'github' });
    const dark = await cli('theme.choose', '--baseRevision', String(before.result.revision), '--mode', 'dark');
    assert.equal(dark.ok, true);
    assert.deepEqual(dark.result.choice, { mode: 'dark', theme: 'github' });
    const cliTokyo = await cli('theme.choose', '--baseRevision', String(dark.result.revision), '--mode', 'dark', '--theme', 'tokyo-night');
    assert.equal(cliTokyo.ok, true);
    assert.deepEqual((await cli('theme.list')).result.choice, { mode: 'dark', theme: 'tokyo-night' });

    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
      cwd, stderr: 'pipe',
    }));
    const listed = await client.callTool({ name: 'theme_list', arguments: {} });
    assert.equal(listed.isError, false);
    assert.deepEqual((listed.structuredContent as { result: unknown }).result, {
      revision: cliTokyo.result.revision, choice: cliTokyo.result.choice,
      themes: themePresets.map(({ id, name, source }) => ({ id, name, source, kind: 'starter' })),
    });
    const system = await client.callTool({
      name: 'theme_choose', arguments: { baseRevision: cliTokyo.result.revision, requestId: 'synthetic-theme-mcp', mode: 'system', theme: 'github' },
    });
    assert.equal(system.isError, false);
    const { result } = system.structuredContent as { result: { choice: unknown; revision: number } };
    assert.deepEqual(result.choice, { mode: 'system', theme: 'github' });
    assert.equal(result.revision, cliTokyo.result.revision + 1);
    const mcpTokyo = await client.callTool({
      name: 'theme_choose', arguments: { baseRevision: result.revision, requestId: 'synthetic-tokyo-mcp', mode: 'system', theme: 'tokyo-night' },
    });
    assert.equal(mcpTokyo.isError, false);
    const afterTokyo = await client.callTool({ name: 'theme_list', arguments: {} });
    assert.equal(afterTokyo.isError, false);
    const tokyo = (afterTokyo.structuredContent as { result: typeof result }).result;
    assert.deepEqual(tokyo.choice, { mode: 'system', theme: 'tokyo-night' });
    assert.equal(tokyo.revision, result.revision + 1);
    const cliGithub = await cli('theme.choose', '--baseRevision', String(tokyo.revision), '--mode', 'system', '--theme', 'github');
    assert.equal(cliGithub.ok, true);
    assert.deepEqual(cliGithub.result.choice, { mode: 'system', theme: 'github' });

    const filename = join(directory, 'synthetic-theme-file.json');
    type ThemeResult = { revision: number; theme: SavedTheme } & ThemeInspection;
    const mcp = async <T,>(name: string, args: Record<string, unknown> = {}) => {
      const answer = await client.callTool({ name: 'theme_' + name, arguments: args });
      assert.equal(answer.isError, false, JSON.stringify(answer.content));
      return (answer.structuredContent as { result: T }).result;
    };
    const starter = await cli<ThemeResult>('theme.get', '--id', 'gruvbox');
    const { id: _id, ...copy } = starter.result.theme;
    writeFileSync(filename, JSON.stringify({ ...copy, name: 'Synthetic workshop' }));
    const saved = (await cli<ThemeResult>('theme.save', '--baseRevision', String(starter.result.revision), '--file', filename)).result;
    const { id } = saved.theme;
    assert.deepEqual(saved.warnings, []);
    assert.equal((await mcp<ThemeList>('list')).themes.at(-1)?.id, id);
    const selected = await mcp<ThemeList>('choose', { baseRevision: saved.revision, requestId: 'choose-workshop', mode: 'dark', theme: id });
    assert.deepEqual(selected.choice, { mode: 'dark', theme: id });
    const read = await mcp<ThemeResult>('get', { id });
    assert.deepEqual(read.theme, saved.theme);
    const updated = await mcp<ThemeResult>('save', { baseRevision: read.revision, requestId: 'warn-workshop', theme: {
      ...read.theme, dark: { ...read.theme.dark, set: { 'text-muted': read.theme.dark.seeds.sidebar } },
    } });
    assert.ok(updated.warnings.some(({ pair, form }) => pair === 'text-muted on sidebar' && form === 'dark'));
    assert.deepEqual((await cli<ThemeResult>('theme.get', '--id', id)).result.warnings, updated.warnings);
    const removed = await mcp<ThemeList>('remove', { baseRevision: updated.revision, requestId: 'remove-workshop', id });
    assert.deepEqual(removed.choice, { mode: 'dark', theme: 'github' });
    const next = await mcp<ThemeResult>('save', { baseRevision: removed.revision, requestId: 'another-workshop', theme: { ...copy, name: 'Synthetic spare' } });
    const afterRemove = await cli('theme.remove', '--baseRevision', String(next.revision), '--id', next.theme.id);
    assert.deepEqual(afterRemove.result.choice, removed.choice);
    assert.equal((await cli('theme.list')).result.themes.length, 8);
  } finally {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('portable theme files round-trip between two installs over the CLI and MCP stdio', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-theme-transfer-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  async function install(name: string) {
    const store = createJobStore(join(directory, name));
    const server = createServer((req, res) => {
      void handleApi(store, req, res).catch(() => res.writeHead(500).end());
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const api = `http://127.0.0.1:${address.port}`;
    const cli = <T,>(...args: string[]) => new Promise<{ result: T; error?: { code: string }; exit: number }>((resolve, reject) => {
      execFile(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', ...args, '--api', api], { cwd }, (error, stdout) => {
        try { resolve({ ...JSON.parse(stdout), exit: error?.code ?? 0 }); } catch (parseError) { reject(error ?? parseError); }
      });
    });
    const client = new Client({ name: 'synthetic-theme-transfer', version: '0.0.0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api], cwd, stderr: 'pipe',
    }));
    t.after(() => client.close());
    const mcp = async <T,>(tool: string, input: Record<string, unknown>) => {
      const answer = await client.callTool({ name: 'theme_' + tool, arguments: input });
      assert.equal(answer.isError, false, JSON.stringify(answer.content));
      return (answer.structuredContent as { result: T }).result;
    };
    return { cli, mcp };
  }
  const source = await install('source');
  const destination = await install('destination');
  type ThemeResult = { revision: number; theme: SavedTheme } & ThemeInspection;
  const { id: externalId, ...portable } = JSON.parse(readFileSync(join(cwd, 'checks/fixtures/synthetic-comms.theme.json'), 'utf8')) as SavedTheme;
  const { revision: sourceRevision } = await source.mcp<ThemeList>('list', {});
  const original = await source.mcp<ThemeResult>('save', { baseRevision: sourceRevision, requestId: 'source-file-theme', theme: portable });
  assert.notEqual(original.theme.id, externalId);
  assert.ok(original.warnings.length > 0);

  const output = join(directory, 'workshop-dusk.theme.json');
  const args = ['theme.get', '--id', original.theme.id, '--out', output];
  assert.equal((await source.cli(...args)).exit, 0);
  assert.equal((await source.cli(...args)).error?.code, 'file_exists');
  const exported = readFileSync(output, 'utf8');
  assert.equal(exported, themeFileText(original.theme));
  const { id: _cliId, ...cliTheme } = JSON.parse(exported) as SavedTheme;
  const importFile = join(directory, 'cli-import.theme.json');
  writeFileSync(importFile, JSON.stringify(cliTheme, null, 2) + '\n');
  const beforeCopy = await destination.cli<ThemeList>('theme.list');
  const cliSave = await destination.cli<ThemeResult>('theme.save', '--baseRevision', String(beforeCopy.result.revision), '--file', importFile);
  assert.equal(cliSave.exit, 0);
  const cliRead = await destination.cli<ThemeResult>('theme.get', '--id', cliSave.result.theme.id);
  assert.equal(cliRead.exit, 0);

  const mcpRead = await source.mcp<ThemeResult>('get', { id: original.theme.id });
  const mcpFile = join(directory, 'mcp-export.theme.json');
  writeFileSync(mcpFile, themeFileText(mcpRead.theme));
  const { id: _mcpId, ...mcpTheme } = JSON.parse(readFileSync(mcpFile, 'utf8')) as SavedTheme;
  const mcpSave = await destination.mcp<ThemeResult>('save', { baseRevision: cliSave.result.revision, requestId: 'mcp-file-theme', theme: mcpTheme });
  const mcpCopy = await destination.mcp<ThemeResult>('get', { id: mcpSave.theme.id });

  assert.equal(new Set([original.theme.id, cliRead.result.theme.id, mcpCopy.theme.id]).size, 3);
  assert.deepEqual((await destination.cli('theme.list')).result, await destination.mcp('list', {}));
  assert.deepEqual((await destination.mcp<ThemeList>('list', {})).choice, { mode: 'system', theme: 'github' });
  for (const form of ['light', 'dark'] as const) {
    assert.equal(Object.keys(original.colours[form]).length, 60);
    assert.deepEqual(cliRead.result.colours[form], original.colours[form]);
    assert.deepEqual(mcpCopy.colours[form], original.colours[form]);
  }
});
