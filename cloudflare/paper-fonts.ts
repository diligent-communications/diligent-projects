/**
 * Hosted PDF font loader backed by Cloudflare Static Assets (`env.ASSETS`).
 *
 * Serves the existing audited font files from `/_paper-fonts/<file>` (emitted from
 * `src/documents/fonts/` during `vite build`) so multi-megabyte fallback fonts never inflate
 * the Worker script bundle. Loaded bytes are bounded, validated, and cached per isolate;
 * failed fetches are never cached.
 */
import { paperFallbackFonts, type PaperFallbackFont } from '../src/documents/paper-text.ts';
import { OperationFailure } from '../server/catalog.ts';
import type { PaperFontPort } from '../server/runtime-ports.ts';
import type { AssetFetcher } from './types.ts';

export const PAPER_FONT_ASSET_PREFIX = '/_paper-fonts';
export const SIGNATURE_FONT_FILE = 'AlexBrush-Regular.ttf';

/** Bounded maximum size per single audited font asset (4 MiB; largest audited Han font is ~2.92 MiB). */
export const MAX_PAPER_FONT_BYTES = 4 * 1024 * 1024;

export const AUDITED_PAPER_FONT_FILES: readonly string[] = [
  SIGNATURE_FONT_FILE,
  ...Object.values(paperFallbackFonts).map((entry) => entry.file),
];

const fontCache = new WeakMap<AssetFetcher, Map<string, Uint8Array>>();

function cacheFor(assets: AssetFetcher): Map<string, Uint8Array> {
  let cache = fontCache.get(assets);
  if (!cache) {
    cache = new Map();
    fontCache.set(assets, cache);
  }
  return cache;
}

async function fetchAuditedFont(assets: AssetFetcher, fileName: string, origin = 'https://assets.local'): Promise<Uint8Array> {
  const cache = cacheFor(assets);
  const existing = cache.get(fileName);
  if (existing) return existing;

  const url = `${origin}${PAPER_FONT_ASSET_PREFIX}/${encodeURIComponent(fileName)}`;
  let response: Response;
  try {
    response = await assets.fetch(new Request(url, { method: 'GET' }));
  } catch {
    throw new OperationFailure('paper_render_failed', `Required paper font ${fileName} could not be fetched from static assets.`);
  }
  if (!response.ok) {
    throw new OperationFailure('paper_render_failed', `Required paper font ${fileName} is unavailable in static assets (HTTP ${response.status}).`);
  }
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const parsed = Number.parseInt(declared, 10);
    if (Number.isFinite(parsed) && parsed > MAX_PAPER_FONT_BYTES) {
      throw new OperationFailure('paper_render_failed', `Paper font ${fileName} exceeds the allowed size limit.`);
    }
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_PAPER_FONT_BYTES) {
    throw new OperationFailure('paper_render_failed', `Paper font ${fileName} has invalid length (${buffer.byteLength} bytes).`);
  }
  const bytes = new Uint8Array(buffer);
  cache.set(fileName, bytes);
  return bytes;
}

/**
 * Prefetch the signature font and only the requested fallback fonts from `env.ASSETS`,
 * returning a synchronous `PaperFontPort` usable inside the shared PDF renderers.
 */
export async function loadHostedPaperFonts(
  assets: AssetFetcher | undefined,
  neededFallbacks: readonly PaperFallbackFont[] = [],
  origin = 'https://assets.local',
): Promise<PaperFontPort> {
  if (!assets) {
    throw new OperationFailure('paper_render_failed', 'Static assets binding is not available for paper fonts.');
  }
  const uniqueFallbacks = [...new Set(neededFallbacks)];
  const [signatureBytes, ...fallbackBytes] = await Promise.all([
    fetchAuditedFont(assets, SIGNATURE_FONT_FILE, origin),
    ...uniqueFallbacks.map((id) => fetchAuditedFont(assets, paperFallbackFonts[id].file, origin)),
  ]);
  const loadedFallbacks = new Map<PaperFallbackFont, Uint8Array>();
  uniqueFallbacks.forEach((id, index) => {
    loadedFallbacks.set(id, fallbackBytes[index]!);
  });

  return {
    signatureFont: () => signatureBytes,
    fallbackFont(id: PaperFallbackFont): Uint8Array {
      const bytes = loadedFallbacks.get(id);
      if (!bytes) {
        throw new OperationFailure('paper_render_failed', `Fallback paper font ${id} was not prefetched.`);
      }
      return bytes;
    },
  };
}
