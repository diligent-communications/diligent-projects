import { existsSync, readFileSync, readdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, relative, sep } from 'node:path';

/** The built app's file kinds that are served; any other file in the folder (such as `_headers`) is not. */
const types = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.ttf', 'font/ttf'],
  ['.webmanifest', 'application/manifest+json'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

/** The page rules in the build's `_headers` file, read the way `vite preview` reads them (vite.config.ts). */
export function pageHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s+([A-Za-z-]+):\s*(.+?)\s*$/.exec(line);
    if (match) headers[match[1]!] = match[2]!;
  }
  return headers;
}

function header(request: IncomingMessage, name: string) {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

/**
 * Serve a built app (`npm run build`'s dist) on the listener's own origin, with the build's own page rules, so the
 * installed app, its service worker and the local API share one origin. Only GET and HEAD of a file that was in the
 * folder at start are answered, and only for a request addressed to exactly this origin.
 */
export function createAppFiles(webRoot: string, origin: string) {
  const host = new URL(origin).host;
  const rules = join(webRoot, '_headers');
  if (!existsSync(join(webRoot, 'index.html')) || !existsSync(rules)) {
    throw new Error(`${webRoot} is not a built app: index.html and _headers are needed (npm run build).`);
  }
  const headers = pageHeaders(readFileSync(rules, 'utf8'));
  if (!headers['Content-Security-Policy']) throw new Error(`${rules} has no Content-Security-Policy.`);
  const files = new Map<string, { path: string; type: string }>();
  for (const entry of readdirSync(webRoot, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const parts = relative(webRoot, path).split(sep);
    const type = types.get(entry.name.slice(entry.name.lastIndexOf('.')));
    if (!type || parts.some((part) => part.startsWith('.') || part.startsWith('_'))) continue;
    files.set('/' + parts.join('/'), { path, type });
  }
  files.set('/', files.get('/index.html')!);

  return function serveAppFile(request: IncomingMessage, response: ServerResponse) {
    const requestOrigin = header(request, 'origin');
    if (header(request, 'host') !== host || (requestOrigin && requestOrigin !== origin)) {
      response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'foreign_host' }));
      return;
    }
    const method = (request.method ?? 'GET').toUpperCase();
    const file = files.get(new URL(request.url || '/', origin).pathname);
    if (method !== 'GET' && method !== 'HEAD') {
      response.writeHead(405, { ...headers, allow: 'GET, HEAD' }).end();
      return;
    }
    if (!file) {
      response.writeHead(404, headers).end();
      return;
    }
    const body = readFileSync(file.path);
    response.writeHead(200, { ...headers, 'Content-Type': file.type, 'Content-Length': body.length });
    response.end(method === 'HEAD' ? undefined : body);
  };
}
