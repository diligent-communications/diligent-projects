import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(join(repo, path));

function files(directory: string, base = directory): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path, base) : [path.slice(base.length + 1).replaceAll('\\', '/')];
  });
}

test('the inline Contract viewer ships as a same-origin module worker under the unchanged page policy', async (t) => {
  const outDir = mkdtempSync(join(tmpdir(), 'projects-inline-viewer-build-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  await build({ root: repo, logLevel: 'silent', build: { outDir, emptyOutDir: true, reportCompressedSize: false } });
  const built = (path: string) => readFileSync(join(outDir, path));
  const all = files(outDir);

  // The policy the host sends is the one the repository records, with nothing added for the viewer.
  assert.deepEqual(built('_headers'), read('public/_headers'));
  const policy = /Content-Security-Policy: (.+)/.exec(built('_headers').toString())![1]!;
  assert.match(policy, /(^|; )script-src 'self'(;|$)/);
  assert.ok(!/unsafe-eval|wasm|worker-src|blob:[^;]*script|'unsafe-inline'/.test(policy.replace(/img-src[^;]*/, '')), policy);

  // One real file, served from the app's own origin, referenced by a plain path rather than inlined as data.
  const workers = all.filter((path) => /^assets\/pdf\.worker\.min-[\w-]+\.mjs$/.test(path));
  assert.equal(workers.length, 1, workers.join(', '));
  assert.ok(built(workers[0]!).length > 100_000);
  const scripts = all.filter((path) => path.endsWith('.js'));
  const referencing = scripts.filter((path) => built(path).includes(`/${workers[0]}`));
  assert.ok(referencing.length > 0, 'a script points at the worker file');
  for (const path of scripts) {
    assert.ok(!/data:(application|text)\/javascript/.test(built(path).toString()), `${path} inlines a script as data`);
  }

  // No WebAssembly, no run-time code generation in the viewer's engine or worker.
  assert.deepEqual(all.filter((path) => path.endsWith('.wasm')), []);
  for (const path of [workers[0]!, ...scripts.filter((name) => /^assets\/pdf-/.test(name))]) {
    assert.ok(!/\beval\s*\(|new Function\s*\(/.test(built(path).toString()), `${path} generates code at run time`);
  }

  // The engine's license travels with the app and matches the installed package byte for byte.
  assert.deepEqual(built('licenses/PDFjs-Apache-2.0.txt'), readFileSync(join(repo, 'node_modules/pdfjs-dist/LICENSE')));
});

test('the viewer asks PDF.js for the narrowest engine: no scripting, forms, annotations, wasm or fetches', () => {
  const source = read('src/ui/HostedContractPdf.tsx').toString();
  for (const required of ['useWasm: false', 'useWorkerFetch: false', 'enableXfa: false', 'stopAtErrors: true',
    'AnnotationMode.DISABLE', "{ type: 'module' }", 'maxPdfBytes', 'maxPages', 'maxCanvasSide']) {
    assert.ok(source.includes(required), `viewer keeps ${required}`);
  }
  for (const forbidden of ['eval(', 'new Function', 'createObjectURL', '<iframe', 'enableScripting', 'fetch(', 'http://', 'https://']) {
    assert.ok(!source.includes(forbidden), `viewer avoids ${forbidden}`);
  }
  assert.ok(/"pdfjs-dist": "6\.5\.438"/.test(read('package.json').toString()), 'one exact engine version');
});
