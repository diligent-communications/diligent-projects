import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { maxFilledDocxBytes } from '../src/documents/rendered-contract-completeness.ts';
import {
  contractConverterDocxMediaType,
  contractConverterErrorSchema,
  contractConverterPath,
  type ContractConverterTransportRequest,
} from './contract-converter.ts';
import {
  contractConverterEngineHost,
  createContainerConverterTransport,
  parseContractConverterContainer,
  runContainerCommand,
  type ContainerCommand,
  type ContainerCommandResult,
  type ContainerConverterTarget,
} from './contract-converter-container.ts';
import { listenerOptions, listenerUsage } from './listen-options.ts';

const containerId = 'ab'.repeat(32);
const imageId = `sha256:${'cd'.repeat(32)}`;
const dockerPath = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const target: ContainerConverterTarget = { dockerPath, containerId, imageId };

type Json = Record<string, any>;

/** What the engine reports for a converter container provisioned as the README says. */
function containerRecord(): Json {
  return {
    Id: containerId,
    Image: imageId,
    Platform: 'linux',
    State: { Status: 'running', Running: true, Paused: false, Restarting: false, Dead: false },
    HostConfig: {
      Binds: null, VolumesFrom: null, Links: null, NetworkMode: 'none', PortBindings: {}, PublishAllPorts: false,
      CapAdd: null, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], Privileged: false, ReadonlyRootfs: true,
      PidMode: '', IpcMode: 'private', UTSMode: '', UsernsMode: '', CgroupnsMode: 'private', GroupAdd: null,
      Devices: [], DeviceCgroupRules: null, DeviceRequests: null, Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=512m' },
      MaskedPaths: ['/proc/kcore', '/sys/firmware'], ReadonlyPaths: ['/proc/sys', '/proc/sysrq-trigger'],
    },
    Mounts: [],
    NetworkSettings: { Ports: {}, Networks: { none: {} } },
    Config: { User: 'converter', Env: ['PATH=/usr/bin', 'LANG=C.UTF-8'], Entrypoint: ['/usr/bin/tini', '--', '/srv/serve'], Cmd: null, WorkingDir: '/tmp' },
  };
}

function imageRecord(): Json {
  return { Id: imageId, Os: 'linux', Config: { User: 'converter', Env: ['PATH=/usr/bin', 'LANG=C.UTF-8'], Entrypoint: ['/usr/bin/tini', '--', '/srv/serve'], WorkingDir: '/tmp' } };
}

const ran = (code: number, stdout: string | Uint8Array = ''): ContainerCommandResult => ({
  code,
  stdout: typeof stdout === 'string' ? new TextEncoder().encode(stdout) : stdout,
});

const answered = (status: number, body: string, type = 'application/json; charset=utf-8') =>
  ran(0, `${JSON.stringify({ status, contentType: type })}\n${body}`);

type Call = { executable: string; args: string[]; input?: Uint8Array; maxOutputBytes: number; signal: AbortSignal };

/** An inert stand-in for the Docker CLI: it records each call and starts nothing. */
function stubDocker(options: { container?: Json | ContainerCommandResult; image?: Json | ContainerCommandResult; exec?: (call: Call) => ContainerCommandResult | Promise<ContainerCommandResult> } = {}) {
  const calls: Call[] = [];
  const reply = (value: Json | ContainerCommandResult) => ('code' in value && 'stdout' in value ? value as ContainerCommandResult : ran(0, JSON.stringify([value])));
  const run: ContainerCommand = async (executable, args, runOptions) => {
    const call = { executable, args: [...args], ...runOptions };
    calls.push(call);
    if (args.includes('container') && args.includes('inspect')) return reply(options.container ?? containerRecord());
    if (args.includes('image') && args.includes('inspect')) return reply(options.image ?? imageRecord());
    return options.exec ? options.exec(call) : answered(200, '{"ok":true}');
  };
  return { calls, run, execs: () => calls.filter((call) => call.args.includes('exec')) };
}

function request(overrides: Partial<ContractConverterTransportRequest> = {}): ContractConverterTransportRequest {
  return {
    method: 'POST',
    path: contractConverterPath,
    contentType: contractConverterDocxMediaType,
    body: new TextEncoder().encode('SYNTHETIC-DOCX-BYTES'),
    signal: new AbortController().signal,
    timeoutMs: 45_000,
    ...overrides,
  };
}

const failure = (code: string, reason: string, check?: string) => (error: unknown) => {
  const seen = error as { code?: string; message?: string; details?: { reason?: string; check?: string } };
  assert.equal(seen.code, code, String(error));
  assert.equal(seen.details?.reason, reason, String(error));
  if (check !== undefined) assert.equal(seen.details?.check, check, String(error));
  const shown = JSON.stringify({ message: seen.message, details: seen.details });
  assert.doesNotMatch(shown, /docker\.exe|npipe|resources|SYNTHETIC-DOCX|abababab|cdcdcdcd/i, 'no path, ID or document in the refusal');
  return true;
};

test('the container is named only by three exact launch values, never by a name, short ID, tag or relative path', () => {
  assert.deepEqual(parseContractConverterContainer({ dockerPath, containerId, imageId }), target);
  const perUser = 'D:\\Apps\\DockerDesktop\\resources\\bin\\docker.exe';
  assert.equal(parseContractConverterContainer({ ...target, dockerPath: perUser }).dockerPath, perUser);
  for (const bad of ['my-converter', containerId.slice(0, 12), containerId.toUpperCase(), `${containerId}0`, ` ${containerId}`, '']) {
    assert.throws(() => parseContractConverterContainer({ ...target, containerId: bad }), /--contract-converter-container must be/, bad);
  }
  for (const bad of ['converter:latest', 'cd'.repeat(32), `sha256:${'cd'.repeat(31)}`, `registry.test/converter@${imageId}`, imageId.toUpperCase()]) {
    assert.throws(() => parseContractConverterContainer({ ...target, imageId: bad }), /--contract-converter-image must be/, bad);
  }
  for (const bad of [
    'docker', 'docker.exe', 'resources\\bin\\docker.exe', '\\resources\\bin\\docker.exe', '\\\\server\\share\\resources\\bin\\docker.exe',
    '\\\\?\\C:\\Docker\\resources\\bin\\docker.exe', 'C:resources\\bin\\docker.exe', 'C:\\Docker\\resources\\bin\\podman.exe', 'C:\\Docker\\docker.exe',
    'C:\\Docker\\x\\..\\resources\\bin\\docker.exe', 'C:/Docker/resources/bin/docker.exe', 'C:\\Docker\\resources\\bin\\docker.cmd', '/usr/bin/docker',
  ]) {
    assert.throws(() => parseContractConverterContainer({ ...target, dockerPath: bad }), /--contract-converter-docker must be/, bad);
  }
});

test('the listener takes the loopback converter or the container converter, never both and never part of one', () => {
  const cwd = join(tmpdir(), 'projects-container-options');
  const trio = ['--contract-converter-docker', dockerPath, '--contract-converter-container', containerId, '--contract-converter-image', imageId];
  const plain = listenerOptions([], cwd);
  assert.equal('contractConverterContainer' in plain, false);
  assert.equal('contractConverter' in plain, false);
  assert.equal('contractConverterContainer' in listenerOptions(['--contract-converter', 'http://127.0.0.1:24700'], cwd), false);
  const chosen = listenerOptions(['--port', '24659', '--data', 'stores/trial', ...trio], cwd);
  assert.deepEqual(chosen.contractConverterContainer, target);
  assert.equal('contractConverter' in chosen, false);
  for (let skip = 0; skip < trio.length; skip += 2) {
    const partial = [...trio.slice(0, skip), ...trio.slice(skip + 2)];
    assert.throws(() => listenerOptions(partial, cwd), /go together/, partial.join(' '));
  }
  assert.throws(() => listenerOptions(trio.slice(0, 2), cwd), /go together/);
  assert.throws(() => listenerOptions([...trio, '--contract-converter', 'http://127.0.0.1:24700'], cwd), /one converter/);
  assert.throws(() => listenerOptions([...trio.slice(0, 2), '--contract-converter', 'http://127.0.0.1:24700'], cwd), /one converter/);
  assert.throws(() => listenerOptions([...trio, ...trio.slice(2, 4)], cwd), (error) => (error as Error).message === listenerUsage);
});

test('every call goes to the pinned local engine with full IDs, after both inspections, with the document on stdin only', async () => {
  const docker = stubDocker();
  const transport = createContainerConverterTransport(target, { run: docker.run });
  const response = await transport(request());
  assert.equal(response.status, 200);
  assert.equal(response.contentType, 'application/json; charset=utf-8');
  assert.equal(new TextDecoder().decode(response.bodyBytes), '{"ok":true}');

  assert.equal(docker.calls.length, 3);
  const pinned = ['--config', 'C:\\Program Files\\Docker\\Docker\\resources\\bin', '--host', contractConverterEngineHost];
  assert.equal(contractConverterEngineHost, 'npipe:////./pipe/dockerDesktopLinuxEngine');
  for (const call of docker.calls) {
    assert.equal(call.executable, dockerPath);
    assert.deepEqual(call.args.slice(0, 4), pinned);
    assert.doesNotMatch(call.args.join(' '), /SYNTHETIC-DOCX|tcp:|http:\/\/(?!127\.0\.0\.1)|--context/);
  }
  assert.deepEqual(docker.calls[0]!.args.slice(4), ['container', 'inspect', containerId]);
  assert.deepEqual(docker.calls[1]!.args.slice(4), ['image', 'inspect', imageId]);
  const exec = docker.calls[2]!.args.slice(4);
  assert.deepEqual(exec.slice(0, 9), ['exec', '-i', containerId, '/usr/bin/timeout', '--kill-after=2s', '40s', '/usr/bin/python3', '-I', '-c']);
  assert.match(exec[9]!, /HTTPConnection\('127\.0\.0\.1', 3000/);
  assert.match(exec[9]!, /'\/v1\/convert-and-extract'/);
  assert.deepEqual(exec.slice(10), [String(maxFilledDocxBytes), String(24 * 1024 * 1024), '40']);
  assert.equal(new TextDecoder().decode(docker.calls[2]!.input), 'SYNTHETIC-DOCX-BYTES');
  assert.equal(docker.calls[0]!.input, undefined);
  assert.ok(docker.calls[2]!.maxOutputBytes <= 24 * 1024 * 1024 + 1024);

  // The container is inspected again for the next conversion, and the in-container bound follows a shorter deadline.
  await transport(request({ timeoutMs: 3000 }));
  assert.equal(docker.calls.length, 6);
  assert.equal(docker.calls[5]!.args[9], '3s');
});

test('a wrong, stopped or loosened container is refused before any document leaves the listener', async () => {
  const cases: [string, (container: Json, image: Json) => void, string][] = [
    ['another container', (c) => { c.Id = 'ef'.repeat(32); }, 'identity'],
    ['wrong image', (c) => { c.Image = `sha256:${'ef'.repeat(32)}`; }, 'image'],
    ['wrong image record', (_c, i) => { i.Id = `sha256:${'ef'.repeat(32)}`; }, 'image'],
    ['not linux', (c) => { c.Platform = 'windows'; }, 'image'],
    ['stopped', (c) => { c.State = { Status: 'exited', Running: false, Paused: false, Restarting: false, Dead: false }; }, 'running'],
    ['paused', (c) => { c.State.Paused = true; }, 'running'],
    ['restarting', (c) => { c.State.Restarting = true; }, 'running'],
    ['bridge network mode', (c) => { c.HostConfig.NetworkMode = 'bridge'; }, 'network'],
    ['host network', (c) => { c.HostConfig.NetworkMode = 'host'; }, 'network'],
    ['shared container network', (c) => { c.HostConfig.NetworkMode = `container:${'ef'.repeat(32)}`; }, 'network'],
    ['network connected later', (c) => { c.NetworkSettings.Networks = { bridge: {} }; }, 'network'],
    ['second network', (c) => { c.NetworkSettings.Networks.extra = {}; }, 'network'],
    ['published port', (c) => { c.HostConfig.PortBindings = { '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '3000' }] }; }, 'ports'],
    ['publish all', (c) => { c.HostConfig.PublishAllPorts = true; }, 'ports'],
    ['live mapped port', (c) => { c.NetworkSettings.Ports = { '3000/tcp': [{ HostIp: '0.0.0.0', HostPort: '49152' }] }; }, 'ports'],
    ['host IPC', (c) => { c.HostConfig.IpcMode = 'host'; }, 'namespaces'],
    ['shareable IPC', (c) => { c.HostConfig.IpcMode = 'shareable'; }, 'namespaces'],
    ['host PID', (c) => { c.HostConfig.PidMode = 'host'; }, 'namespaces'],
    ['host UTS', (c) => { c.HostConfig.UTSMode = 'host'; }, 'namespaces'],
    ['host user namespace', (c) => { c.HostConfig.UsernsMode = 'host'; }, 'namespaces'],
    ['host cgroup namespace', (c) => { c.HostConfig.CgroupnsMode = 'host'; }, 'namespaces'],
    ['linked container', (c) => { c.HostConfig.Links = ['/other:/converter/other']; }, 'namespaces'],
    ['bind mount', (c) => { c.HostConfig.Binds = ['C:\\data:/data']; }, 'mounts'],
    ['Docker socket', (c) => { c.Mounts = [{ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' }]; }, 'mounts'],
    ['declared mount', (c) => { c.HostConfig.Mounts = [{ Type: 'volume', Target: '/data' }]; }, 'mounts'],
    ['volumes from', (c) => { c.HostConfig.VolumesFrom = ['other']; }, 'mounts'],
    ['writable space elsewhere', (c) => { c.HostConfig.Tmpfs = { '/tmp': '', '/opt': '' }; }, 'mounts'],
    ['writable root', (c) => { c.HostConfig.ReadonlyRootfs = false; }, 'read_only_root'],
    ['privileged', (c) => { c.HostConfig.Privileged = true; }, 'privileges'],
    ['added capability', (c) => { c.HostConfig.CapAdd = ['NET_ADMIN']; }, 'privileges'],
    ['capabilities kept', (c) => { c.HostConfig.CapDrop = null; }, 'privileges'],
    ['only some dropped', (c) => { c.HostConfig.CapDrop = ['NET_RAW']; }, 'privileges'],
    ['new privileges allowed', (c) => { c.HostConfig.SecurityOpt = null; }, 'privileges'],
    ['seccomp off', (c) => { c.HostConfig.SecurityOpt = ['no-new-privileges', 'seccomp=unconfined']; }, 'privileges'],
    // `--security-opt systempaths=unconfined` is not listed in SecurityOpt; it empties these two lists.
    ['system paths unmasked', (c) => { c.HostConfig.MaskedPaths = []; }, 'privileges'],
    ['system paths writable', (c) => { c.HostConfig.ReadonlyPaths = null; }, 'privileges'],
    ['host device', (c) => { c.HostConfig.Devices = [{ PathOnHost: '/dev/kmsg' }]; }, 'privileges'],
    ['device rule', (c) => { c.HostConfig.DeviceCgroupRules = ['a *:* rwm']; }, 'privileges'],
    ['device request', (c) => { c.HostConfig.DeviceRequests = [{ Count: -1 }]; }, 'privileges'],
    ['extra group', (c) => { c.HostConfig.GroupAdd = ['0']; }, 'privileges'],
    ['root user', (c, i) => { c.Config.User = 'root'; i.Config.User = 'root'; }, 'privileges'],
    ['uid zero', (c, i) => { c.Config.User = '0:1000'; i.Config.User = '0:1000'; }, 'privileges'],
    ['no user', (c, i) => { c.Config.User = ''; i.Config.User = ''; }, 'privileges'],
    ['user override', (c) => { c.Config.User = 'someone'; }, 'process'],
    ['entrypoint override', (c) => { c.Config.Entrypoint = ['/bin/sh']; }, 'process'],
    ['command override', (c) => { c.Config.Cmd = ['-c', 'true']; }, 'process'],
    ['environment override', (c) => { c.Config.Env = [...c.Config.Env, 'LD_PRELOAD=/tmp/x.so']; }, 'process'],
    ['working folder override', (c) => { c.Config.WorkingDir = '/var'; }, 'process'],
    ['unreadable settings', (c) => { delete c.HostConfig; }, 'network'],
  ];
  for (const [label, loosen, check] of cases) {
    const container = containerRecord();
    const image = imageRecord();
    loosen(container, image);
    const docker = stubDocker({ container, image });
    await assert.rejects(
      () => createContainerConverterTransport(target, { run: docker.run })(request()),
      failure('contract_converter_unavailable', 'container_refused', check),
      label,
    );
    assert.equal(docker.execs().length, 0, `${label}: no document was sent`);
    assert.equal(docker.calls.some((call) => call.input !== undefined), false, label);
  }
});

test('a missing container, engine outage or unreadable inspection fails closed with one attempt and no fallback', async () => {
  for (const [label, options, expected] of [
    ['no such container', { container: ran(1, '[]') }, 1],
    ['not JSON', { container: ran(0, 'nope') }, 1],
    ['empty list', { container: ran(0, '[]') }, 1],
    ['two records', { container: ran(0, JSON.stringify([containerRecord(), containerRecord()])) }, 1],
    ['no such image', { image: ran(1, '[]') }, 2],
  ] as const) {
    const docker = stubDocker(options);
    await assert.rejects(
      () => createContainerConverterTransport(target, { run: docker.run })(request()),
      failure('contract_converter_unavailable', 'container_unavailable'),
      label,
    );
    assert.equal(docker.calls.length, expected, label);
  }
  let attempts = 0;
  const missingCli: ContainerCommand = async () => { attempts += 1; throw Object.assign(new Error(`spawn ${dockerPath} ENOENT`), { code: 'ENOENT' }); };
  await assert.rejects(() => createContainerConverterTransport(target, { run: missingCli })(request()), failure('contract_converter_unavailable', 'docker_unavailable'));
  assert.equal(attempts, 1);
});

test('input, output, error bodies and concurrency are bounded', async () => {
  const docker = stubDocker();
  const transport = createContainerConverterTransport(target, { run: docker.run });
  for (const bad of [
    request({ body: new Uint8Array(0) }),
    request({ body: new Uint8Array(maxFilledDocxBytes + 1) }),
    request({ path: '/health' as typeof contractConverterPath }),
    request({ method: 'GET' as 'POST' }),
    request({ contentType: 'text/plain' as typeof contractConverterDocxMediaType }),
  ]) {
    await assert.rejects(() => transport(bad), failure('contract_converter_failed', 'request_out_of_bounds'));
  }
  assert.equal(docker.calls.length, 0, 'an out-of-bounds request never reaches the engine');

  for (const [label, result, code, reason] of [
    ['in-container deadline', ran(124), 'contract_converter_timeout', 'in_container_timeout'],
    ['in-container kill', ran(137), 'contract_converter_timeout', 'in_container_timeout'],
    ['oversize answer', ran(3), 'contract_converter_failed', 'response_too_large'],
    ['service down', ran(1, 'Traceback /tmp/work/input.docx'), 'contract_converter_unavailable', 'exec_failed'],
    ['container removed after inspection', ran(1), 'contract_converter_unavailable', 'exec_failed'],
    ['no header', ran(0, '{"ok":true}'), 'contract_converter_failed', 'invalid_exec_output'],
    ['bad status', ran(0, '{"status":"200"}\n{}'), 'contract_converter_failed', 'invalid_exec_output'],
  ] as const) {
    const failing = stubDocker({ exec: () => result });
    await assert.rejects(() => createContainerConverterTransport(target, { run: failing.run })(request()), failure(code, reason), label);
    assert.equal(failing.execs().length, 1, `${label}: no retry`);
  }

  // A refusal body keeps only its code: the service's words can carry file paths.
  const refusing = stubDocker({ exec: () => answered(422, JSON.stringify({ schema: contractConverterErrorSchema, error: { code: 'conversion_failed', message: 'failed on /tmp/work/req-1/input.docx' } })) });
  const refusal = await createContainerConverterTransport(target, { run: refusing.run })(request());
  assert.equal(refusal.status, 422);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(refusal.bodyBytes)), { schema: contractConverterErrorSchema, error: { code: 'conversion_failed' } });
  for (const body of ['<html>/etc/passwd</html>', JSON.stringify({ schema: contractConverterErrorSchema, error: { code: '/tmp/x', message: 'y' } }), 'x'.repeat(70_000)]) {
    const odd = stubDocker({ exec: () => answered(500, body, 'text/html') });
    const answer = await createContainerConverterTransport(target, { run: odd.run })(request());
    assert.equal(answer.status, 500);
    assert.equal(answer.bodyBytes?.byteLength, 0);
  }

  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const slow = stubDocker({ exec: async () => { await held; return answered(200, '{}'); } });
  const one = createContainerConverterTransport(target, { run: slow.run });
  const first = one(request());
  const second = await one(request());
  assert.equal(second.status, 503);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(second.bodyBytes)), { schema: contractConverterErrorSchema, error: { code: 'service_busy' } });
  release();
  assert.equal((await first).status, 200);
  assert.equal(slow.execs().length, 1, 'the busy request started nothing');
  assert.equal((await one(request())).status, 200, 'the slot is free again');
});

test('the deadline signal reaches every command and frees the slot, and an aborted request starts nothing', async () => {
  const controller = new AbortController();
  const docker = stubDocker({
    exec: (call) => new Promise((_resolve, reject) => { call.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); }),
  });
  const transport = createContainerConverterTransport(target, { run: docker.run });
  const pending = transport(request({ signal: controller.signal }));
  const settled = assert.rejects(() => pending);
  while (docker.execs().length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(docker.calls.every((call) => call.signal === controller.signal), true);
  controller.abort();
  await settled;
  await assert.rejects(() => transport(request({ signal: AbortSignal.abort() })));
  assert.equal(docker.execs().length, 1);
});

test('the real command runner uses no shell, no PATH and no inherited Docker settings, and ends what it starts', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'projects-container-runner-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const script = (code: string) => ['-e', code];

  const hostile = { DOCKER_HOST: 'tcp://192.0.2.1:2375', DOCKER_CONTEXT: 'remote', DOCKER_CONFIG: folder, HTTP_PROXY: 'http://192.0.2.1:1', NODE_OPTIONS: '--no-warnings' };
  const before = new Map(Object.keys(hostile).map((name) => [name, process.env[name]]));
  Object.assign(process.env, hostile);
  t.after(() => {
    for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  const env = await runContainerCommand(process.execPath, script('process.stdout.write(Object.keys(process.env).join(","))'), { signal, maxOutputBytes: 65_536 });
  assert.equal(env.code, 0);
  assert.doesNotMatch(new TextDecoder().decode(env.stdout), /DOCKER_|PROXY|NODE_OPTIONS/i);

  const echoed = await runContainerCommand(process.execPath, script('process.stderr.write("secret path"); process.stdin.pipe(process.stdout); process.stdin.on("end", () => process.exitCode = 7)'), { signal, maxOutputBytes: 64, input: new TextEncoder().encode('stdin only') });
  assert.equal(echoed.code, 7);
  assert.equal(new TextDecoder().decode(echoed.stdout), 'stdin only', 'stderr is discarded');

  await assert.rejects(
    () => runContainerCommand(process.execPath, script('process.stdout.write("x".repeat(100000)); setInterval(() => {}, 1000)'), { signal, maxOutputBytes: 1024 }),
    failure('contract_converter_failed', 'response_too_large'),
  );

  // At the deadline the child is ended, so it never does what it would have done a moment later.
  const marker = join(folder, 'still-running');
  const controller = new AbortController();
  const started = join(folder, 'started');
  const late = runContainerCommand(
    process.execPath,
    script(`const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(started)}, String(process.pid)); setTimeout(() => fs.writeFileSync(${JSON.stringify(marker)}, "x"), 1500)`),
    { signal: controller.signal, maxOutputBytes: 64 },
  );
  const settled = assert.rejects(() => late, /aborted/);
  while (!existsSync(started) || readFileSync(started, 'utf8') === '') await new Promise((resolve) => setTimeout(resolve, 10));
  const pid = Number(readFileSync(started, 'utf8'));
  controller.abort();
  await settled;
  assert.throws(() => process.kill(pid, 0), 'the process is gone when the call settles');
  assert.equal(existsSync(marker), false);

  await assert.rejects(() => runContainerCommand('docker', [], { signal, maxOutputBytes: 64 }), /absolute/, 'a bare name is never looked up on PATH');
  await assert.rejects(() => runContainerCommand(join(dirname(process.execPath), 'no-such-docker.exe'), [], { signal, maxOutputBytes: 64 }), /ENOENT/);
});
