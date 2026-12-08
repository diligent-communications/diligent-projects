import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  contractConverterContainerFlag,
  contractConverterDockerFlag,
  contractConverterImageFlag,
  parseContractConverterContainer,
  type ContainerConverterTarget,
} from './contract-converter-container.ts';
import { contractConverterFlag, parseContractConverterTarget } from './contract-converter-local.ts';

/** The local API's own port, and the page port `npm run dev` and `npm run preview` use. Neither is open to a second origin. */
export const defaultApiPort = 5199;
const reservedPorts = new Set([5197, defaultApiPort]);

export type ListenerOptions = {
  /** The loopback port the listener binds. */
  port: number;
  /** The data folder this listener is the only writer of. */
  directory: string;
  /** A built web app (`npm run build`'s dist) served on the same origin as the API, or null for the API alone. */
  webRoot: string | null;
  /** True when `--port` and `--data` named a second origin and its own store. */
  configured: boolean;
  /** The owned local converter's loopback origin, named only by `--contract-converter`. Absent means the verified working preview is not configured. */
  contractConverter?: string;
  /** The pre-provisioned local converter container, named only by the three container flags. Never set with `contractConverter`. */
  contractConverterContainer?: ContainerConverterTarget;
};

const containerFlags = [contractConverterDockerFlag, contractConverterContainerFlag, contractConverterImageFlag];

export const listenerUsage = 'usage: listen.ts [--port <1024-65535> --data <folder>] [--web <built app folder>] [--contract-converter http://127.0.0.1:<port> | --contract-converter-docker <docker.exe path> --contract-converter-container <container ID> --contract-converter-image <image ID>]';

function sameFolder(a: string, b: string) {
  const real = (path: string) => (existsSync(path) ? realpathSync.native(path) : path);
  const fold = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);
  return fold(a) === fold(b) || fold(real(a)) === fold(real(b));
}

/**
 * Read the listener's arguments. With none, it is the default listener: port 5199 and `data/` under the working
 * folder, as `npm run api` has always been. `--port` and `--data` go together, so a second origin always names its
 * own store and the default store keeps the default port. The listener's claim on the resolved folder
 * (server/store-owner.ts), not the port, is what makes it the folder's only writer. `--web` adds the built app on the
 * same origin. The verified original-template working preview is turned on by one of two converters:
 * `--contract-converter` names a loopback port (server/contract-converter-local.ts), or the three
 * `--contract-converter-docker`, `-container` and `-image` flags name a provisioned container with no port
 * (server/contract-converter-container.ts). With neither the listener is exactly as it was. Anything else, including
 * both or part of the three, is refused before any file is touched.
 */
export function listenerOptions(args: readonly string[], cwd: string): ListenerOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]!;
    const value = args[index + 1];
    if (!['--port', '--data', '--web', contractConverterFlag, ...containerFlags].includes(flag) || values.has(flag) || value === undefined || value === '' || value.startsWith('--')) {
      throw new Error(listenerUsage);
    }
    values.set(flag, value);
  }
  const base = baseOptions(values, cwd);
  const converter = values.get(contractConverterFlag);
  const named = containerFlags.filter((flag) => values.has(flag));
  if (named.length > 0) {
    if (converter !== undefined) {
      throw new Error(`Name one converter: ${contractConverterFlag} (a loopback port) or the container flags, not both.`);
    }
    if (named.length !== containerFlags.length) throw new Error(`${containerFlags.join(', ')} go together.`);
    return {
      ...base,
      contractConverterContainer: parseContractConverterContainer({
        dockerPath: values.get(contractConverterDockerFlag)!,
        containerId: values.get(contractConverterContainerFlag)!,
        imageId: values.get(contractConverterImageFlag)!,
      }),
    };
  }
  // The converter is checked against the port this listener will bind, so it can never be pointed at itself.
  return converter === undefined ? base : { ...base, contractConverter: parseContractConverterTarget(converter, [...reservedPorts, base.port]) };
}

/** The port, data folder and built app the flags name; the converter flag is read by the caller. */
function baseOptions(values: ReadonlyMap<string, string>, cwd: string): ListenerOptions {
  const defaultDirectory = resolve(cwd, 'data');
  const webRoot = values.has('--web') ? resolve(cwd, values.get('--web')!) : null;
  const portText = values.get('--port');
  const dataText = values.get('--data');
  if (portText === undefined && dataText === undefined) {
    return { port: defaultApiPort, directory: defaultDirectory, webRoot, configured: false };
  }
  if (portText === undefined || dataText === undefined) {
    throw new Error('--port and --data go together: another origin names its own data folder, and data/ keeps port 5199.');
  }
  const port = /^\d{1,5}$/.test(portText) ? Number(portText) : NaN;
  if (!(port >= 1024 && port <= 65535) || reservedPorts.has(port)) {
    throw new Error('--port must be a whole number from 1024 to 65535 other than 5197 and 5199.');
  }
  const directory = resolve(cwd, dataText);
  if (sameFolder(directory, defaultDirectory)) {
    throw new Error('--data must name a folder other than data/, which belongs to the default listener on port 5199.');
  }
  return { port, directory, webRoot, configured: true };
}
