import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The page rules the host sends (public/_headers), read from that file so the preview server sends exactly the
 * same ones and the assembled check runs under them. The dev server does not: hot reload injects styles.
 */
export function pageHeaders(text = readFileSync(new URL('./public/_headers', import.meta.url), 'utf8')): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s+([A-Za-z-]+):\s*(.+?)\s*$/.exec(line);
    if (match) headers[match[1]!] = match[2]!;
  }
  return headers;
}

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5197,
    strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:5199' },
  },
  preview: {
    host: '127.0.0.1',
    port: 5197,
    strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:5199' },
    headers: pageHeaders(),
  },
});
