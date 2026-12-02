import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from 'vite';
import projects from '../../vite.config.ts';

const compareModule = process.env.PROJECTS_PDFKIT_BROWSER_MODULE;
const localPath = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig(mergeConfig(projects, {
  resolve: {
    alias: compareModule ? [
      { find: /^\.\/jspdf\.ts$/, replacement: localPath('./pdfkit.mjs') },
      { find: /^pdfkit$/, replacement: compareModule },
      { find: /^pdfkit\/standard-fonts\/(Helvetica|HelveticaBold)$/, replacement: join(dirname(compareModule), 'standard-fonts', '$1.mjs') },
    ] : [],
  },
  build: {
    rolldownOptions: {
      input: { projects: localPath('../../index.html'), proof: localPath('./index.html') },
    },
  },
}));
