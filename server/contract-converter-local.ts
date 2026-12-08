/**
 * The local listener's opt-in seam for the verified original-template contract working preview.
 *
 * The converter is an owned, isolated service the local launcher operator starts and names on the listener's command
 * line (`--contract-converter http://127.0.0.1:<port>`, server/listen-options.ts). Nothing else can name it: no
 * request, page, environment variable, discovery or default supplies a target, and with no flag the listener keeps
 * its existing behaviour (server/listen.ts passes no converter, so `paper.contract` renders as it always has).
 *
 * The boundary is the qualified one, unchanged: `createServerContractConverter` (fixed route, one attempt, 45 second
 * deadline, no retries, local digest and evidence checks, then the reviewed completeness verifier) over
 * `createFetchContractConverterTransport`. This file adds only the Node fetcher beneath that transport, and it is
 * deliberately narrower than `fetch`:
 *   - one literal loopback address and port, fixed at construction; any other URL, method or body is refused;
 *   - its own `http.Agent`, never the global agent or `globalThis.fetch`, so `HTTP_PROXY`, `NODE_USE_ENV_PROXY` and
 *     the like cannot redirect a document through a proxy;
 *   - `http.request` never follows a redirect: a 3xx answer is just a refused status, and `Location` is never read;
 *   - no credentials, cookies or ambient headers, and no connection reuse.
 * Constructing the service opens no socket and sends nothing, so a converter that is down or wrong affects only the
 * working preview that asks for it, and no health probe ever carries a document.
 */
import { Agent, request } from 'node:http';
import { Readable } from 'node:stream';
import {
  contractConverterPath,
  createFetchContractConverterTransport,
  createServerContractConverter,
  type ContractConverterService,
  type FetchLike,
} from './contract-converter.ts';
import { nodeContractConverterCodecs } from './contract-template-store.ts';

export const contractConverterFlag = '--contract-converter';
export const contractConverterTargetUsage = `${contractConverterFlag} must be http://127.0.0.1:<port> with the port of the owned local converter: a literal loopback address, an explicit port from 1024 to 65535, no path, query, credentials or other host, and not this listener's own port.`;

const targetPattern = /^http:\/\/127\.0\.0\.1:([0-9]{1,5})$/;

/**
 * The one accepted spelling of a converter target, or a clear refusal. `refusedPorts` are the ports that can never be
 * the converter: this listener's own, so it cannot send a document to itself, and the page ports.
 */
export function parseContractConverterTarget(raw: string, refusedPorts: readonly number[] = []): string {
  const match = targetPattern.exec(raw);
  const port = match ? Number(match[1]) : NaN;
  if (!match || !(port >= 1024 && port <= 65535) || String(port) !== match[1] || refusedPorts.includes(port)) {
    throw new Error(contractConverterTargetUsage);
  }
  return `http://127.0.0.1:${port}`;
}

const bodylessStatuses = new Set([204, 205, 304]);

/** A `FetchLike` that can reach exactly `POST <origin>/v1/convert-and-extract` and nothing else. */
export function createLoopbackConverterFetcher(origin: string): FetchLike {
  const target = parseContractConverterTarget(origin);
  const port = Number(new URL(target).port);
  const endpoint = new URL(contractConverterPath, target).toString();
  const agent = new Agent({ keepAlive: false, maxSockets: 1 });
  return {
    fetch(input, init) {
      return new Promise<Response>((resolveResponse, reject) => {
        const body = init?.body;
        const signal = init?.signal;
        if (String(input) !== endpoint || init?.method !== 'POST' || !(body instanceof Uint8Array) || init.redirect !== 'error') {
          reject(new Error('The contract converter fetcher only sends the converter route.'));
          return;
        }
        const headers: Record<string, string> = {};
        for (const [name, value] of new Headers(init.headers)) headers[name] = value;
        const outgoing = request({
          agent,
          host: '127.0.0.1',
          port,
          path: contractConverterPath,
          method: 'POST',
          headers,
          ...(signal ? { signal } : {}),
        }, (incoming) => {
          const answer = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (Array.isArray(value)) for (const item of value) answer.append(name, item);
            else if (value !== undefined) answer.set(name, value);
          }
          const status = incoming.statusCode ?? 502;
          resolveResponse(new Response(
            bodylessStatuses.has(status) ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>),
            { status, headers: answer },
          ));
        });
        outgoing.on('error', reject);
        outgoing.end(body);
      });
    },
  };
}

/** The qualified server converter for the named loopback target. Opens no connection until a preview asks. */
export function createLocalContractConverter(target: string, options: { timeoutMs?: number } = {}): ContractConverterService {
  const origin = parseContractConverterTarget(target);
  return createServerContractConverter({
    transport: createFetchContractConverterTransport(createLoopbackConverterFetcher(origin), { internalOrigin: origin }),
    codecs: nodeContractConverterCodecs,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}
