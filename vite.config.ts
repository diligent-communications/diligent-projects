import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const AUDITED_PAPER_FONT_FILES = [
  'AlexBrush-Regular.ttf',
  'ProjectsLatin-Regular.ttf',
  'ProjectsLatin-Bold.ttf',
  'ProjectsHanCore-Regular.ttf',
  'ProjectsHanCore-Bold.ttf',
] as const;

/** Emit the existing audited PDF font assets into `dist/_paper-fonts/` for Cloudflare Static Assets (`env.ASSETS`). */
function emitPaperFontsPlugin(): Plugin {
  return {
    name: 'diligent-projects-paper-fonts',
    generateBundle() {
      for (const file of AUDITED_PAPER_FONT_FILES) {
        this.emitFile({
          type: 'asset',
          fileName: `_paper-fonts/${file}`,
          source: readFileSync(new URL(`./src/documents/fonts/${file}`, import.meta.url)),
        });
      }
    },
  };
}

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
  plugins: [react(), emitPaperFontsPlugin()],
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
