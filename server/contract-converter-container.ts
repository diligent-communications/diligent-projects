/**
 * The local listener's no-port alternative for the verified original-template contract working preview.
 *
 * The converter is a container the operator provisioned beforehand, with no network and no published port. The
 * listener reaches it only through Docker Desktop's CLI: it checks the container, then runs one fixed forwarder
 * inside it that hands the filled DOCX, from standard input, to the converter service on the container's own
 * loopback. Which CLI, which container and which image come only from three launch flags (server/listen-options.ts).
 * Nothing is looked up by name, tag, request, environment or discovery.
 *
 * The boundary above it is unchanged: `createServerContractConverter` (one attempt, deadline, no retries, local
 * digest and evidence checks, completeness verifier). This file is only its `ContractConverterTransport`:
 *   - the CLI runs by absolute path with no shell and an environment of its own, against one local named pipe, so
 *     `PATH`, `DOCKER_HOST`, `DOCKER_CONTEXT`, proxy variables and Docker config cannot send the document elsewhere;
 *   - the container and its image are inspected before every conversion, and only full IDs are used;
 *   - the document travels on standard input only; arguments, errors and logs carry no document, path or job;
 *   - the forwarder is ended by `timeout` inside the container, because ending `docker exec` does not end it;
 *   - input, output, refusal bodies and concurrency are bounded, and the CLI's standard error is discarded.
 * Anyone who can control the Docker engine can read what is sent and forge what comes back. See the README.
 * Building the transport runs nothing.
 */
import { spawn } from 'node:child_process';
import { dirname, isAbsolute, win32 } from 'node:path';
import { maxFilledDocxBytes } from '../src/documents/rendered-contract-completeness.ts';
import { OperationFailure } from './catalog.ts';
import {
  contractConverterDocxMediaType,
  contractConverterErrorSchema,
  contractConverterPath,
  createServerContractConverter,
  defaultMaxConverterResponseBytes,
  type ContractConverterService,
  type ContractConverterTransport,
  type ContractConverterTransportRequest,
  type ContractConverterTransportResponse,
} from './contract-converter.ts';
import { nodeContractConverterCodecs } from './contract-template-store.ts';

export const contractConverterDockerFlag = '--contract-converter-docker';
export const contractConverterContainerFlag = '--contract-converter-container';
export const contractConverterImageFlag = '--contract-converter-image';

/** Docker Desktop's local Linux engine. No flag or variable changes it. */
export const contractConverterEngineHost = 'npipe:////./pipe/dockerDesktopLinuxEngine';

/** The forwarder's own limit inside the container, under the caller's 45 second deadline with its 2 second kill. */
const inContainerLimitSeconds = 40;
const internalServicePort = 3000;
const maxInspectBytes = 1024 * 1024;
const maxRefusalBytes = 64 * 1024;
const maxHeaderBytes = 1024;

export type ContainerConverterTarget = {
  readonly dockerPath: string;
  readonly containerId: string;
  readonly imageId: string;
};

const dockerPathPattern = /^[A-Za-z]:\\(?:[^\\/:*?"<>|\u0000-\u001f]+\\)*resources\\bin\\docker\.exe$/i;

/** The one accepted spelling of each launch value, or a clear refusal. Reads and runs nothing. */
export function parseContractConverterContainer(raw: ContainerConverterTarget): ContainerConverterTarget {
  const { dockerPath, containerId, imageId } = raw;
  if (!dockerPathPattern.test(dockerPath) || win32.normalize(dockerPath) !== dockerPath) {
    throw new Error(`${contractConverterDockerFlag} must be the full local path of Docker Desktop's CLI, ending in \\resources\\bin\\docker.exe.`);
  }
  if (!/^[0-9a-f]{64}$/.test(containerId)) {
    throw new Error(`${contractConverterContainerFlag} must be the full 64 character container ID, not a name or a short ID.`);
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) {
    throw new Error(`${contractConverterImageFlag} must be the full image ID, sha256: and 64 characters, not a name, tag or digest reference.`);
  }
  return { dockerPath, containerId, imageId };
}

export type ContainerCommandResult = { readonly code: number | null; readonly stdout: Uint8Array };

export type ContainerCommand = (
  executable: string,
  args: readonly string[],
  options: { input?: Uint8Array; maxOutputBytes: number; signal: AbortSignal },
) => Promise<ContainerCommandResult>;

function failed(reason: string, message: string) {
  return new OperationFailure('contract_converter_failed', message, { reason });
}

function unavailable(reason: string, message: string, check?: string) {
  return new OperationFailure('contract_converter_unavailable', message, { reason, ...(check ? { check } : {}) });
}

const tooLarge = () => failed('response_too_large', 'The local contract converter answered with more than the allowed size.');

/**
 * Run one program by absolute path: no shell, no PATH lookup, none of this process's variables, standard error
 * discarded and standard output bounded. On abort or overflow the process is ended, and the call settles only after
 * it has gone.
 */
export const runContainerCommand: ContainerCommand = (executable, args, { input, maxOutputBytes, signal }) =>
  new Promise((resolve, reject) => {
    if (!isAbsolute(executable)) {
      reject(new Error('The Docker CLI path must be absolute on this computer.'));
      return;
    }
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    // Windows adds a few system variables of its own; PATH is named so the caller's is not among them.
    const child = spawn(executable, [...args], {
      cwd: dirname(executable),
      env: { PATH: dirname(executable) },
      shell: false,
      windowsHide: true,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let total = 0;
    let stopped: Error | null = null;
    const stop = (reason: Error) => {
      stopped ??= reason;
      child.kill('SIGKILL');
      child.stdout?.destroy();
    };
    const onAbort = () => stop(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout!.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxOutputBytes) stop(tooLarge());
      else chunks.push(chunk);
    });
    child.on('error', (error) => {
      if (child.pid !== undefined) return;
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      if (stopped) reject(stopped);
      else resolve({ code, stdout: new Uint8Array(Buffer.concat(chunks)) });
    });
    if (input) {
      child.stdin!.on('error', () => {
        // A child that ends before reading everything is reported by its exit code.
      });
      child.stdin!.end(input);
    }
  });

/**
 * The only program run inside the container. Standard input is the document; standard output is one header line, then
 * the service's body. Its arguments are the three numeric limits. `-I` keeps the writable working folder off the
 * import path.
 */
const forwarder = [
  'import http.client, json, sys',
  'max_in, max_out, seconds = (int(value) for value in sys.argv[1:4])',
  'body = sys.stdin.buffer.read(max_in + 1)',
  'if not body or len(body) > max_in:',
  '    sys.exit(2)',
  `connection = http.client.HTTPConnection('127.0.0.1', ${internalServicePort}, timeout=seconds + 5)`,
  `connection.request('POST', '${contractConverterPath}', body=body, headers={'Content-Type': '${contractConverterDocxMediaType}', 'Accept': 'application/json'})`,
  'response = connection.getresponse()',
  `limit = max_out if response.status == 200 else ${maxRefusalBytes}`,
  'answer = response.read(limit + 1)',
  'if len(answer) > limit:',
  '    if response.status == 200:',
  '        sys.exit(3)',
  "    answer = b''",
  "head = json.dumps({'status': response.status, 'contentType': (response.getheader('Content-Type') or '')[:120]})",
  "sys.stdout.buffer.write(head.encode('ascii') + b'\\n' + answer)",
].join('\n');

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

/** Docker writes an empty setting as null, absent, `[]` or `{}`. */
const empty = (value: unknown) =>
  value === null || value === undefined || (Array.isArray(value) && value.length === 0) || (isRecord(value) && Object.keys(value).length === 0);

const sameSetting = (a: unknown, b: unknown) => JSON.stringify(empty(a) ? null : a) === JSON.stringify(empty(b) ? null : b);

function nonRootUser(user: unknown) {
  if (typeof user !== 'string') return false;
  const name = user.split(':', 1)[0]!.trim();
  return name !== '' && name !== 'root' && !/^0+$/.test(name);
}

const noNewPrivileges = new Set(['no-new-privileges', 'no-new-privileges:true', 'no-new-privileges=true']);

/** The first property of the inspected container that is not what a provisioned converter has, or null. */
function refusedCheck(container: Record<string, unknown>, image: Record<string, unknown>, target: ContainerConverterTarget): string | null {
  const state = record(container.State);
  const host = record(container.HostConfig);
  const network = record(container.NetworkSettings);
  const config = record(container.Config);
  const built = record(image.Config);
  const checks: [string, () => boolean][] = [
    ['identity', () => container.Id === target.containerId],
    ['image', () => container.Image === target.imageId && image.Id === target.imageId && container.Platform === 'linux' && image.Os === 'linux'],
    ['running', () => state.Status === 'running' && state.Running === true && state.Paused === false && state.Restarting === false && state.Dead === false],
    // The mode says how it was created; the attached networks say what it can reach now.
    ['network', () => host.NetworkMode === 'none' && isRecord(network.Networks) && Object.keys(network.Networks).every((name) => name === 'none')],
    ['ports', () => host.PublishAllPorts === false && empty(host.PortBindings) && Object.values(record(network.Ports)).every(empty)],
    ['namespaces', () => host.PidMode === '' && (host.IpcMode === 'private' || host.IpcMode === 'none') && host.UTSMode === ''
      && host.UsernsMode === '' && host.CgroupnsMode === 'private' && empty(host.Links)],
    ['mounts', () => empty(host.Binds) && empty(host.Mounts) && empty(host.VolumesFrom) && Array.isArray(container.Mounts) && container.Mounts.length === 0
      && Object.keys(record(host.Tmpfs)).every((path) => path === '/tmp')],
    ['read_only_root', () => host.ReadonlyRootfs === true],
    ['privileges', () => host.Privileged === false && empty(host.CapAdd) && Array.isArray(host.CapDrop) && host.CapDrop.includes('ALL')
      && Array.isArray(host.SecurityOpt) && host.SecurityOpt.length > 0 && host.SecurityOpt.every((option) => noNewPrivileges.has(String(option)))
      && empty(host.Devices) && empty(host.DeviceCgroupRules) && empty(host.DeviceRequests) && empty(host.GroupAdd) && nonRootUser(config.User)
      // `systempaths=unconfined` is not listed above: it empties these two lists instead.
      && !empty(host.MaskedPaths) && !empty(host.ReadonlyPaths)],
    // It runs what the image was built to run: no replaced entrypoint, command, user, variables or working folder.
    ['process', () => ['User', 'Entrypoint', 'Cmd', 'Env', 'WorkingDir'].every((key) => sameSetting(config[key], built[key]))],
  ];
  return checks.find(([, passes]) => !passes())?.[0] ?? null;
}

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const refusalAnswer = (status: number, body: Uint8Array): ContractConverterTransportResponse => ({ status, contentType: 'application/json', bodyBytes: body });

/** A refusal keeps its code only. The service's own message can carry in-container file paths. */
function codeOnlyRefusal(body: Uint8Array): Uint8Array {
  if (body.byteLength <= maxRefusalBytes) {
    try {
      const parsed = record(JSON.parse(new TextDecoder().decode(body)));
      const code = record(parsed.error).code;
      if (parsed.schema === contractConverterErrorSchema && typeof code === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(code)) {
        return encode({ schema: contractConverterErrorSchema, error: { code } });
      }
    } catch {
      // Not the service's error body, so nothing of it is kept.
    }
  }
  return new Uint8Array(0);
}

function readForwarderOutput(stdout: Uint8Array): ContractConverterTransportResponse {
  const end = stdout.subarray(0, maxHeaderBytes).indexOf(0x0a);
  let header: Record<string, unknown> = {};
  if (end > 0) {
    try {
      header = record(JSON.parse(new TextDecoder().decode(stdout.subarray(0, end))));
    } catch {
      // Refused below.
    }
  }
  const { status, contentType } = header;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599 || typeof contentType !== 'string') {
    throw failed('invalid_exec_output', 'The local contract converter returned an unreadable answer.');
  }
  const body = stdout.subarray(end + 1);
  return status === 200 ? { status, contentType, bodyBytes: body } : refusalAnswer(status, codeOnlyRefusal(body));
}

/**
 * A `ContractConverterTransport` into the one named container. One conversion at a time; another that arrives
 * meanwhile is answered busy and starts nothing.
 */
export function createContainerConverterTransport(
  target: ContainerConverterTarget,
  options: { run?: ContainerCommand } = {},
): ContractConverterTransport {
  const { dockerPath, containerId, imageId } = parseContractConverterContainer(target);
  const run = options.run ?? runContainerCommand;
  // The CLI's own folder holds no config.json, so no saved context, header or plugin setting applies.
  const engine = ['--config', win32.dirname(dockerPath), '--host', contractConverterEngineHost];
  let busy = false;

  async function docker(args: string[], request: ContractConverterTransportRequest, maxOutputBytes: number, input?: Uint8Array) {
    request.signal.throwIfAborted();
    try {
      return await run(dockerPath, [...engine, ...args], { maxOutputBytes, signal: request.signal, ...(input ? { input } : {}) });
    } catch (error) {
      if (request.signal.aborted || error instanceof OperationFailure) throw error;
      throw unavailable('docker_unavailable', 'Docker Desktop could not be run for the local contract converter.');
    }
  }

  async function inspect(kind: 'container' | 'image', id: string, request: ContractConverterTransportRequest) {
    const result = await docker([kind, 'inspect', id], request, maxInspectBytes);
    if (result.code === 0) {
      try {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(result.stdout));
        if (Array.isArray(parsed) && parsed.length === 1 && isRecord(parsed[0])) return parsed[0];
      } catch {
        // Refused below.
      }
    }
    throw unavailable('container_unavailable', 'The local contract converter container is not available.');
  }

  return async (request) => {
    if (
      request.method !== 'POST' || request.path !== contractConverterPath || request.contentType !== contractConverterDocxMediaType
      || request.body.byteLength === 0 || request.body.byteLength > maxFilledDocxBytes
    ) {
      throw failed('request_out_of_bounds', 'The local contract converter takes only a bounded filled contract document.');
    }
    request.signal.throwIfAborted();
    if (busy) return refusalAnswer(503, encode({ schema: contractConverterErrorSchema, error: { code: 'service_busy' } }));
    busy = true;
    try {
      const container = await inspect('container', containerId, request);
      const image = await inspect('image', imageId, request);
      const check = refusedCheck(container, image, { dockerPath, containerId, imageId });
      if (check) {
        throw unavailable('container_refused', 'The local contract converter container did not pass its identity and isolation check, so nothing was sent to it.', check);
      }
      const seconds = Math.max(1, Math.min(inContainerLimitSeconds, Math.ceil(request.timeoutMs / 1000)));
      const result = await docker(
        ['exec', '-i', containerId, '/usr/bin/timeout', '--kill-after=2s', `${seconds}s`, '/usr/bin/python3', '-I', '-c', forwarder,
          String(maxFilledDocxBytes), String(defaultMaxConverterResponseBytes), String(seconds)],
        request,
        defaultMaxConverterResponseBytes + maxHeaderBytes,
        request.body,
      );
      if (result.code === 124 || result.code === 137) {
        throw new OperationFailure('contract_converter_timeout', 'The local contract converter was stopped at its time limit. No automatic retry was attempted.', { reason: 'in_container_timeout' });
      }
      if (result.code === 3) throw tooLarge();
      if (result.code !== 0) throw unavailable('exec_failed', 'The local contract converter did not complete the request.');
      return readForwarderOutput(result.stdout);
    } finally {
      busy = false;
    }
  };
}

/** The qualified server converter over the named container. Runs nothing until a preview asks. */
export function createContainerContractConverter(
  target: ContainerConverterTarget,
  options: { timeoutMs?: number; run?: ContainerCommand } = {},
): ContractConverterService {
  return createServerContractConverter({
    transport: createContainerConverterTransport(target, options.run ? { run: options.run } : {}),
    codecs: nodeContractConverterCodecs,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}
