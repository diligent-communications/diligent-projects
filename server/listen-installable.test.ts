import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stageJobsDatabase } from './jobs-stage.ts';
import { listenerOptions, listenerUsage } from './listen-options.ts';

const entry = fileURLToPath(new URL('./listen.ts', import.meta.url));
const repo = fileURLToPath(new URL('../', import.meta.url));
const actor = { kind: 'agent', label: 'Synthetic install check' } as const;

test('with no arguments the listener keeps port 5199 and data/; a second origin must name its own store', () => {
  const cwd = resolve(tmpdir(), 'projects-options');
  assert.deepEqual(listenerOptions([], cwd), { port: 5199, directory: join(cwd, 'data'), webRoot: null, configured: false });
  assert.deepEqual(listenerOptions(['--web', 'dist'], cwd), { port: 5199, directory: join(cwd, 'data'), webRoot: join(cwd, 'dist'), configured: false });
  assert.deepEqual(listenerOptions(['--port', '24659', '--data', 'stores/trial', '--web', 'dist'], cwd), {
    port: 24659, directory: join(cwd, 'stores', 'trial'), webRoot: join(cwd, 'dist'), configured: true,
  });
  for (const args of [['--port', '24659'], ['--data', 'stores/trial']]) {
    assert.throws(() => listenerOptions(args, cwd), /--port and --data go together/);
  }
  for (const port of ['5199', '5197', '80', '65536', '0', '24659.5', '-1', '0x5FF', '1e4']) {
    assert.throws(() => listenerOptions(['--port', port, '--data', 'stores/trial'], cwd), /--port must be/, port);
  }
  for (const data of ['data', './data/', join(cwd, 'data')]) {
    assert.throws(() => listenerOptions(['--port', '24659', '--data', data], cwd), /other than data\//, data);
  }
  if (process.platform === 'win32') assert.throws(() => listenerOptions(['--port', '24659', '--data', 'DATA'], cwd), /other than data\//);
  for (const args of [['--port'], ['--port', '--data'], ['--port', '24659', '--port', '24660'], ['--host', '0.0.0.0'], ['--web', '']]) {
    assert.throws(() => listenerOptions(args, cwd), (error) => (error as Error).message === listenerUsage, args.join(' '));
  }
});

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, 'close');
  return port;
}

type Answer = { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer };

function send(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<Answer>((resolveAnswer, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', agent: false, headers: options.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolveAnswer({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

async function operation(port: number, name: string, input: Record<string, unknown>) {
  const answer = await send(port, `/api/operations/${name}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor, input }),
  });
  return JSON.parse(answer.body.toString('utf8')) as { ok: boolean; result?: Record<string, unknown>; error?: { code: string } };
}

function builtApp(root: string) {
  // The page rules, manifest and icons are the repository's own; the page is a stand-in for the Vite output.
  const web = join(root, 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  cpSync(join(repo, 'public', '_headers'), join(web, '_headers'));
  cpSync(join(repo, 'public', 'manifest.webmanifest'), join(web, 'manifest.webmanifest'));
  cpSync(join(repo, 'public', 'icons'), join(web, 'icons'), { recursive: true });
  cpSync(join(repo, 'public', 'sw.js'), join(web, 'sw.js'));
  writeFileSync(join(web, 'index.html'), '<!doctype html><link rel="manifest" href="/manifest.webmanifest"><script type="module" src="/assets/app.js"></script>\n');
  writeFileSync(join(web, 'assets', 'app.js'), 'export {};\n');
  writeFileSync(join(web, 'assets', '.hidden.js'), 'export {};\n');
  return web;
}

function start(t: TestContext, cwd: string, args: string[]) {
  const child = fork(entry, args, { cwd, silent: true, execArgv: ['--experimental-strip-types'] });
  let stdout = '';
  let stderr = '';
  let announce!: (line: string) => void;
  const ready = new Promise<string>((resolveReady) => { announce = resolveReady; });
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    const line = /local api pid [^\n]*/.exec(stdout);
    if (line) announce(line[0].trim());
  });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const exited = once(child, 'close').then(([code]) => ({ code: code as number | null, stdout, stderr }));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    return exited;
  };
  t.after(stop);
  const started = Promise.race([ready, exited.then((result) => assert.fail(`listener exited: ${JSON.stringify(result)}`))]);
  started.catch(() => {}); // A start that is meant to fail is read through `exited` instead.
  return { ready: started, exited, stop };
}

test('a named origin serves the built app and the API, keeps its store through a restart, and a taken port starts nothing', { timeout: 30000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'projects-installable-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const web = builtApp(root);
  const store = join(root, 'stores', 'synthetic-trial');
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const args = ['--port', String(port), '--data', 'stores/synthetic-trial', '--web', 'web'];

  const first = start(t, root, args);
  assert.equal(await first.ready, `local api pid ${(await first.ready).split(' ')[3]} ${origin} data ${store} app ${web}`);
  assert.equal(existsSync(join(root, 'data')), false, 'the default store is not touched');

  // The built app, on the API's own origin, under the build's own page rules.
  const csp = /Content-Security-Policy: (.+)/.exec(readFileSync(join(web, '_headers'), 'utf8'))![1]!.trim();
  const page = await send(port, '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['content-security-policy'], csp);
  assert.match(csp, /manifest-src 'self'/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(page.body, readFileSync(join(web, 'index.html')));
  const manifest = await send(port, '/manifest.webmanifest');
  assert.equal(manifest.headers['content-type'], 'application/manifest+json');
  assert.equal(JSON.parse(manifest.body.toString('utf8')).id, '/');
  const icon = await send(port, '/icons/projects-512.png');
  assert.equal(icon.headers['content-type'], 'image/png');
  assert.deepEqual(icon.body, readFileSync(join(web, 'icons', 'projects-512.png')));
  assert.equal((await send(port, '/sw.js')).headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal((await send(port, '/assets/app.js', { headers: { origin } })).status, 200);
  assert.equal((await send(port, '/assets/app.js', { method: 'HEAD' })).body.length, 0);
  for (const path of ['/_headers', '/assets/.hidden.js', '/missing.js', '/../package.json']) {
    const missing = await send(port, path);
    assert.equal(missing.status, 404, path);
    assert.equal(missing.headers['content-security-policy'], csp, path);
  }
  assert.equal((await send(port, '/', { method: 'POST' })).status, 405);
  assert.equal((await send(port, '/', { headers: { host: `localhost:${port}` } })).status, 403, 'only this exact origin');
  assert.equal((await send(port, '/', { headers: { host: '127.0.0.1:5199' } })).status, 403);
  assert.equal((await send(port, '/assets/app.js', { headers: { origin: 'http://127.0.0.1:5197' } })).status, 403);
  // The API keeps its own routes and guard.
  assert.equal((await send(port, '/api/jobs/none', { headers: { host: 'example.test' } })).status, 403);

  const created = await operation(port, 'job.create', { jobId: 'SYN-INSTALL-1', customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Way' });
  assert.ok(created.ok, JSON.stringify(created));
  const before = await operation(port, 'job.read', { jobId: 'SYN-INSTALL-1' });
  assert.ok(before.ok, JSON.stringify(before));
  assert.ok(existsSync(join(store, 'jobs.json')), 'the write landed in the named store');
  const jobsBytes = readFileSync(join(store, 'jobs.json'));

  // A second start on the same port declines before any store work.
  const loser = start(t, root, args);
  const lost = await loser.exited;
  assert.equal(lost.code, 1);
  assert.match(lost.stderr, new RegExp(`local api did not start on ${origin.replaceAll('.', '\\.')}: .*EADDRINUSE`));
  assert.doesNotMatch(lost.stdout, /local api pid/);
  assert.deepEqual(readFileSync(join(store, 'jobs.json')), jobsBytes);

  await first.stop();
  // An interrupted save's owned stage, left in the named store while the listener is stopped.
  const left = stageJobsDatabase(store, '{"jobs":{}}\n');
  const stageNames = readdirSync(store).filter((name) => name.startsWith('.staging-jobs+') || /^jobs\.json\..+\.tmp$/.test(name));
  assert.equal(stageNames.length, 2, stageNames.join(', '));
  assert.ok(existsSync(left.path));

  const second = start(t, root, args);
  assert.match(await second.ready, new RegExp(`${origin.replaceAll('.', '\\.')} data `));
  assert.equal(existsSync(left.path), false, 'startup recovery ran on the named store');
  assert.deepEqual(readdirSync(store).filter((name) => stageNames.includes(name)), []);
  assert.deepEqual(readFileSync(join(store, 'jobs.json')), jobsBytes, 'the saved jobs are unchanged by recovery');
  const after = await operation(port, 'job.read', { jobId: 'SYN-INSTALL-1' });
  assert.deepEqual(after, before, 'the same job, revision and values after a restart');
  await second.stop();
});

test('a listener given a folder that is not a built app does not start', { timeout: 15000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'projects-installable-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'empty'));
  const port = await freePort();
  const run = start(t, root, ['--port', String(port), '--data', 'stores/x', '--web', 'empty']);
  const result = await run.exited;
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /is not a built app/);
  assert.equal(existsSync(join(root, 'stores')), false, 'nothing was created');
});
