import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { stageJobsDatabase } from './jobs-stage.ts';
import { listenerOptions, listenerUsage } from './listen-options.ts';
import { claimFileName, claimKind } from './store-owner.ts';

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

const running = new WeakMap<TestContext, (() => Promise<unknown>)[]>();

/** A synthetic root whose listeners are all stopped before it is removed: Windows keeps a folder that is a live process's working folder. */
function scratchRoot(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'projects-installable-'));
  t.after(async () => {
    await Promise.all((running.get(t) ?? []).map((stop) => stop()));
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

/**
 * `darwin` runs the listener as macOS would: only the platform it reads changes, so it takes the macOS claim. `boundPort`
 * keeps a default start's origin at 5199 but binds another port, as server/listen.test.ts does, so the demo is not touched.
 */
type StartOptions = { darwin?: boolean; boundPort?: number };

function preloadFor(options: StartOptions) {
  const lines: string[] = [];
  if (options.darwin) lines.push("Object.defineProperty(process, 'platform', { value: 'darwin' });");
  if (options.boundPort) {
    lines.push("import { Server } from 'node:http';", 'const listen = Server.prototype.listen;',
      'Server.prototype.listen = function (port, host, ready) {',
      "  if (port !== 5199) throw new Error('unexpected port');",
      `  return listen.call(this, ${options.boundPort}, host, ready);`,
      '};');
  }
  return lines.length ? ['--import', `data:text/javascript,${encodeURIComponent(lines.join('\n'))}`] : [];
}

function start(t: TestContext, cwd: string, args: string[], options: StartOptions = {}) {
  const child = fork(entry, args, { cwd, silent: true, execArgv: ['--experimental-strip-types', ...preloadFor(options)] });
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
  const live = () => child.exitCode === null && child.signalCode === null;
  // Bounded: a listener that ignores the ordinary stop is ended outright, so teardown never waits on it.
  const stop = async () => {
    if (live()) child.kill();
    const late = setTimeout(() => { if (live()) child.kill('SIGKILL'); }, 5000);
    try {
      return await exited;
    } finally {
      clearTimeout(late);
    }
  };
  running.set(t, [...(running.get(t) ?? []), stop]);
  const started = Promise.race([ready, exited.then((result) => assert.fail(`listener exited: ${JSON.stringify(result)}`))]);
  started.catch(() => {}); // A start that is meant to fail is read through `exited` or `outcome` instead.
  // Whichever comes first: the readiness line, or the process ending.
  const outcome = Promise.race([ready.then((line) => ({ ready: line })), exited]);
  // An interrupted process: no shutdown path runs.
  const kill = () => { child.kill('SIGKILL'); };
  return { ready: started, exited, outcome, stop, kill };
}

test('a named origin serves the built app and the API, keeps its store through a restart, and a taken port starts nothing', { timeout: 30000 }, async (t) => {
  const root = scratchRoot(t);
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

/** Every file under a store and its bytes, to show that a refused start changed nothing. */
function snapshot(directory: string) {
  const files: Record<string, string> = {};
  for (const name of readdirSync(directory, { recursive: true }) as string[]) {
    const path = join(directory, name);
    if (statSync(path).isFile()) files[name] = readFileSync(path).toString('base64');
  }
  return files;
}

async function refused(port: number) {
  try {
    await send(port, '/api/jobs/none');
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ECONNREFUSED';
  }
}

for (const darwin of [false, true]) {
const claim = darwin ? 'the macOS file claim' : `this host's ${claimKind()} claim`;

test(`one data folder has one listener (${claim}): another port, or another name for the folder, is refused before any recovery`, { timeout: 60000 }, async (t) => {
  const root = scratchRoot(t);
  const store = join(root, 'stores', 'shared');
  // Each competing port is chosen just before its start: a port chosen early can be taken by a client connection meanwhile.
  const portA = await freePort();
  let portB = 0;
  const first = start(t, root, ['--port', String(portA), '--data', 'stores/shared'], { darwin });
  await first.ready;
  const created = await operation(portA, 'job.create', { jobId: 'SYN-OWNER-1', customerName: 'Synthetic Customer', siteLabel: '3 Synthetic Way' });
  assert.ok(created.ok, JSON.stringify(created));
  // A save of the first listener's that is still in flight: a competing start must not settle it.
  const inFlight = stageJobsDatabase(store, '{"jobs":{}}\n');
  const before = snapshot(store);
  assert.equal(before[claimFileName] === '', darwin, 'only the macOS claim is a file, and it stays empty');

  // The same folder by another name: a junction or link, and on Windows another casing.
  symlinkSync(join(root, 'stores'), join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const names = ['stores/shared', 'stores/other/../shared', 'alias/shared', resolve(store), ...(process.platform === 'win32' ? ['STORES/Shared'] : [])];
  for (const name of names) {
    portB = await freePort();
    const competing = start(t, root, ['--port', String(portB), '--data', name], { darwin });
    const lost = await competing.outcome;
    if ('ready' in lost) {
      await competing.stop();
      const changed = isDeepStrictEqual(snapshot(store), before) ? 'unchanged' : 'changed';
      assert.fail(`${name}: a second listener started on the open data folder (${lost.ready}); the in-flight stage is ${existsSync(inFlight.path) ? 'still there' : 'gone'} and the folder is ${changed}`);
    }
    assert.equal(lost.code, 1, name);
    assert.match(lost.stderr, new RegExp(`local api did not start on http://127\\.0\\.0\\.1:${portB}: data folder .+ is open in another listener`), name);
    assert.doesNotMatch(lost.stdout, /local api pid/, name);
    assert.ok(await refused(portB), `nothing answers on ${portB} after ${name}`);
    assert.deepEqual(snapshot(store), before, `${name}: no recovery and no write`);
    assert.ok(existsSync(inFlight.path), name);
  }

  // The first listener keeps the folder and still writes; another folder runs beside it.
  const started = await operation(portA, 'estimate.start', { jobId: 'SYN-OWNER-1', baseRevision: 1, requestId: 'synthetic-owner-start' });
  assert.ok(started.ok, JSON.stringify(started));
  const portC = await freePort();
  const other = start(t, root, ['--port', String(portC), '--data', 'stores/other'], { darwin });
  await other.ready;
  const otherJob = await operation(portC, 'job.create', { jobId: 'SYN-OTHER-1', customerName: 'Synthetic Customer', siteLabel: '4 Synthetic Way' });
  assert.ok(otherJob.ok, JSON.stringify(otherJob));
  assert.equal((await operation(portA, 'job.read', { jobId: 'SYN-OTHER-1' })).ok, false, 'the stores stay separate');
  const owned = await operation(portA, 'job.read', { jobId: 'SYN-OWNER-1' });
  await other.stop();

  // After an ordinary stop the folder opens again, here on the other port, and startup recovery runs.
  await first.stop();
  portB = await freePort();
  const next = start(t, root, ['--port', String(portB), '--data', 'stores/shared'], { darwin });
  await next.ready;
  assert.equal(existsSync(inFlight.path), false, 'the new owner recovered the stage');
  assert.deepEqual(await operation(portB, 'job.read', { jobId: 'SYN-OWNER-1' }), owned);

  // An interrupted process leaves nothing behind that keeps the folder closed.
  next.kill();
  assert.notEqual((await next.exited).code, 0);
  const portD = await freePort();
  const again = start(t, root, ['--port', String(portD), '--data', 'alias/shared'], { darwin });
  await again.ready;
  assert.deepEqual(await operation(portD, 'job.read', { jobId: 'SYN-OWNER-1' }), owned);
  await again.stop();
});

test(`the default start keeps port 5199 and data/, with one listener for it (${claim})`, { timeout: 30000 }, async (t) => {
  const root = scratchRoot(t);
  const data = join(root, 'data');
  const portA = await freePort();
  let portB = await freePort();
  const first = start(t, root, [], { darwin, boundPort: portA });
  assert.match(await first.ready, /^local api pid \d+ http:\/\/127\.0\.0\.1:5199$/);
  assert.equal(existsSync(join(data, claimFileName)), darwin);
  const created = await operation(portA, 'job.create', { jobId: 'SYN-DEFAULT-1', customerName: 'Synthetic Customer', siteLabel: '5 Synthetic Way' });
  assert.ok(created.ok, JSON.stringify(created));
  const before = snapshot(data);

  // A second default start in the same folder. Its port is free here, so only the claim can stop it.
  const competing = start(t, root, [], { darwin, boundPort: portB });
  const lost = await competing.outcome;
  assert.ok(!('ready' in lost), 'a second default listener started on data/');
  assert.equal(lost.code, 1);
  assert.match(lost.stderr, /local api did not start on http:\/\/127\.0\.0\.1:5199: data folder .+ is open in another listener/);
  assert.deepEqual(snapshot(data), before);

  const read = await operation(portA, 'job.read', { jobId: 'SYN-DEFAULT-1' });
  await first.stop();
  portB = await freePort();
  const restarted = start(t, root, [], { darwin, boundPort: portB });
  await restarted.ready;
  assert.deepEqual(await operation(portB, 'job.read', { jobId: 'SYN-DEFAULT-1' }), read, 'the same record after a restart');
  await restarted.stop();
});
}

test('a listener given a folder that is not a built app does not start', { timeout: 15000 }, async (t) => {
  const root = scratchRoot(t);
  mkdirSync(join(root, 'empty'));
  const port = await freePort();
  const run = start(t, root, ['--port', String(port), '--data', 'stores/x', '--web', 'empty']);
  const result = await run.exited;
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /is not a built app/);
  assert.equal(existsSync(join(root, 'stores')), false, 'nothing was created');
});
