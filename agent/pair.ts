/**
 * `projects pair`: the explicit local launch that pairs a browser profile with the agent bridge.
 *
 *   npm run --silent projects -- pair [--open false] [--api URL]
 *
 * It asks the local API for a single-use handoff that is good for one minute, then opens the Projects app on the local
 * API's own origin in this computer's default browser, which pairs the profile that opens it. With `--open false` it
 * prints the pairing address instead, for the person to open in the profile they mean to pair. The handoff is not
 * printed when the browser is opened. This is not a catalog operation: an MCP client cannot pair a browser.
 */
import { spawn } from 'node:child_process';
import { apiAddress } from './client.ts';
import type { CliResult } from './cli.ts';

export type Opener = (url: string) => void;

/** Hand the address to the system's default browser without a shell parsing it. */
export function openInDefaultBrowser(url: string) {
  const [command, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function answer(code: number, body: object, stderr = ''): CliResult {
  return { code, stdout: `${JSON.stringify(body, null, 2)}\n`, stderr };
}

function refused(code: string, message: string, exit = 1) {
  return answer(exit, { ok: false, operation: 'pair', error: { code, message } }, `${code}: ${message}\n`);
}

export async function pairBrowser(argv: string[], env: Record<string, string | undefined>, open: Opener = openInDefaultBrowser): Promise<CliResult> {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]!;
    const value = argv[index + 1];
    if (!['--open', '--api'].includes(name) || value === undefined || flags.has(name)) {
      return refused('invalid_input', 'Usage: projects pair [--open true|false] [--api <local API address>]', 2);
    }
    flags.set(name, value);
  }
  const openFlag = flags.get('--open') ?? 'true';
  if (openFlag !== 'true' && openFlag !== 'false') return refused('invalid_input', '--open takes true or false.', 2);
  const api = apiAddress(flags.get('--api') ?? env.PROJECTS_API);
  if (!api) return refused('invalid_input', '--api must be this PC\'s local API address, such as http://127.0.0.1:5199.', 2);
  let response: Response;
  try {
    response = await fetch(`${api}/api/device-pairing/handoff`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return refused('api_unreachable', `The Projects local API did not answer at ${api}. Start it, then pair again.`);
  }
  const body = await response.json().catch(() => null) as { handoff?: unknown; expiresAt?: unknown; code?: unknown; reason?: unknown } | null;
  if (!response.ok || typeof body?.handoff !== 'string' || typeof body.expiresAt !== 'number') {
    return refused(typeof body?.code === 'string' ? body.code : 'pairing_unavailable',
      typeof body?.reason === 'string' ? body.reason : `The local API answered ${response.status} without a pairing link.`);
  }
  const pairUrl = `${api}/#pair=${body.handoff}`;
  const expiresAt = new Date(body.expiresAt).toISOString();
  if (openFlag === 'false') {
    return answer(0, { ok: true, operation: 'pair', result: { pairUrl, expiresAt, note: 'Open this address once, within a minute, in the browser profile to pair. Anyone who opens it first pairs their profile instead.' } });
  }
  try {
    open(pairUrl);
  } catch {
    return refused('browser_not_opened', 'The default browser could not be opened. Run projects pair --open false and open the address yourself.');
  }
  return answer(0, { ok: true, operation: 'pair', result: { opened: true, expiresAt, note: 'The Projects app opened in this computer\'s default browser. Its Settings, Agent access shows when the pairing is done.' } });
}
