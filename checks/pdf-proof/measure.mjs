import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { readFixture } from './fixture.ts';

const [engine = 'jspdf', output, mode] = process.argv.slice(2);
const { makeProof } = engine === 'pdfkit' ? await import('./pdfkit.mjs') : await import('./jspdf.ts');
const input = await readFixture();
const bytes = await makeProof(input);
if (output) await writeFile(output, bytes);
const sha256 = createHash('sha256').update(bytes).digest('hex');
if (mode === 'hash-only') {
  console.log(sha256);
} else {
  const firstProcessHash = createHash('sha256').update(await makeProof(input)).digest('hex');
  const timings = [];
  for (let run = 0; run < 5; run += 1) {
    const start = performance.now();
    await makeProof({ ...input, pages: 10 });
    timings.push(Number((performance.now() - start).toFixed(1)));
  }
  console.log(JSON.stringify({ engine, bytes: bytes.byteLength, sha256, repeatsInProcess: sha256 === firstProcessHash, timings }));
}
