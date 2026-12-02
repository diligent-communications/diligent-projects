import fontUrl from '../../src/documents/fonts/Allura-Regular.ttf?url&no-inline';
import jpegUrl from './logo.jpg?url&no-inline';
import pngUrl from './logo.png?url&no-inline';
import { fixedIdentity } from './layout.ts';

const button = document.querySelector('button')!;
const status = document.querySelector('[role="status"]')!;
const results = document.querySelector('ul')!;
const violations: string[] = [];
const objectUrls: string[] = [];
document.addEventListener('securitypolicyviolation', (event) => {
  violations.push(`${event.violatedDirective}: ${event.blockedURI} (${event.sourceFile}:${event.lineNumber})`);
});
button.addEventListener('click', async () => {
  button.disabled = true;
  status.textContent = 'Making proof PDF';
  const before = violations.length;
  try {
    const [{ makeProof }, font, png, jpeg] = await Promise.all([
      import('./jspdf.ts'),
      readBytes(fontUrl),
      readBytes(pngUrl),
      readBytes(jpegUrl),
    ]);
    const input = { ...fixedIdentity, font, png, jpeg, pages: 3 };
    const proof = await makeProof(input);
    const copy = new Uint8Array(proof);
    const sha = await crypto.subtle.digest('SHA-256', copy);
    const hash = Array.from(new Uint8Array(sha), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const timings = [];
    for (let count = 0; count < 5; count += 1) {
      const start = performance.now();
      await makeProof({ ...input, pages: 10 });
      timings.push((performance.now() - start).toFixed(1));
    }
    for (const url of objectUrls.splice(0)) URL.revokeObjectURL(url);
    results.replaceChildren();
    addResult(`${proof.byteLength} bytes`);
    const digest = document.createElement('code');
    digest.append('SHA-256 ');
    for (const part of hash.match(/.{16}/g) ?? []) digest.append(part, document.createElement('wbr'));
    addResult(digest);
    addResult(`Ten pages, five runs: ${timings.join(', ')} ms`);
    addResult(`CSP violations during generation: ${violations.length - before}`);
    if (before) addResult(`CSP before generation: ${violations.slice(0, before).join(', ')}`);
    const download = document.createElement('a');
    download.href = URL.createObjectURL(new Blob([copy], { type: 'application/pdf' }));
    objectUrls.push(download.href);
    download.download = 'pdf-engine-proof.pdf';
    download.textContent = 'Download proof PDF';
    addResult(download);
    results.hidden = false;
    status.textContent = violations.length > before ? `CSP violation: ${violations.slice(before).join(', ')}` : 'PDF ready';
  } catch (error) {
    status.textContent = `PDF failed: ${String(error)}`;
    console.error(error);
  } finally {
    button.disabled = false;
  }
});

function addResult(value: string | Node): void {
  const item = document.createElement('li');
  item.append(value);
  results.append(item);
}

async function readBytes(path: string): Promise<Uint8Array> {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`Could not load ${path} (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}
