import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFixture } from './fixture.ts';
import { makeProof } from './jspdf.ts';
import { business, fixedIdentity, heading, letter, signer } from './layout.ts';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const input = await readFixture();
const bytes = await makeProof(input);

test('PDF proof has three readable Letter pages with the repeated heading and sample amounts', () => {
  const pdf = readProof(bytes);
  assert.equal(pdf.pages.length, 3);
  for (const [index, page] of pdf.pages.entries()) {
    assert.deepEqual(page.box, [0, 0, letter.width, letter.height]);
    const text = extractText(page.content, pdf.unicode);
    for (const word of [business, '100 Sample Way, Test City', 'Contact proof@example.invalid', `Page ${index + 1} of 3`]) {
      assert.ok(text.includes(word), word);
    }
    assert.equal(text.filter((part) => part === heading).length, 1);
    const rows = text.filter((part) => part.startsWith('Sample item '));
    assert.equal(rows.length, 22);
    for (const row of rows) assert.equal(text[text.indexOf(row) + 1], '$12.50');
    assert.equal(rows[0], `Sample item ${String(index * 22 + 1).padStart(2, '0')}`);
    assert.equal(rows.at(-1), `Sample item ${(index + 1) * 22}`);
    assert.ok(text.includes(['$275.00', '$550.00', '$825.00'][index]!));
    assert.equal(text.includes('VOID'), index === 1);
    assert.equal(text.includes(signer), index === 2);
  }
});

test('PDF proof embeds Allura and both grayscale logos, with only gray ink operators', () => {
  const pdf = readProof(bytes);
  const font = pdf.objects.find((object) => object.includes('/FontName /Allura'));
  assert.ok(font);
  const fontFile = readReference(font, 'FontFile2');
  assert.equal(readStream(pdf.objects[fontFile]!).slice(0, 4), '\x00\x01\x00\x00');
  assert.match(pdf.pages[2]!.content, new RegExp(`/${pdf.scriptKey} 24(?:\\.|\\s)[^\n]*\n[\\s\\S]*?<[^>]+> Tj`));

  const images = pdf.objects.filter((object) => object.includes('/Subtype /Image'));
  assert.equal(images.length, 2);
  for (const image of images) assert.match(image, /\/ColorSpace \/DeviceGray\b/);
  assert.doesNotMatch(images[0]!, /\/Filter \/DCTDecode\b/);
  assert.match(images[1]!, /\/Filter \/DCTDecode\b/);
  assert.deepEqual(pdf.pages.map(({ content }) => content.match(/\/I\d+ Do/g) ?? []), [['/I0 Do'], ['/I1 Do'], []]);

  for (const { content } of pdf.pages) {
    const operators = content.split(/\r?\n/).filter((line) => /^[-\d.]|^\//.test(line) && /\s(?:g|G|rg|RG|k|K|cs|CS|scn?|SCN?)$/.test(line));
    assert.ok(operators.length > 0);
    for (const line of operators) {
      assert.match(line, /^(?:0(?:\.\d*)?|1(?:\.0*)?) [gG]$/);
    }
  }
});

test('PDF proof preserves the supplied date and identity and repeats across Node processes', async () => {
  const pdf = Buffer.from(bytes).toString('latin1');
  assert.ok(pdf.includes("/CreationDate (D:20260102030405+00'00')"));
  assert.ok(pdf.includes(`/ID [ <${fixedIdentity.id}> <${fixedIdentity.id}> ]`));
  const digest = sha256(bytes);
  assert.equal(sha256(await makeProof(input)), digest);
  // The child is a second test invocation. PDF generation itself never spawns a process.
  const runner = fileURLToPath(new URL('./measure.mjs', import.meta.url));
  const secondProcess = execFileSync(process.execPath, ['--experimental-strip-types', runner, 'jspdf', '', 'hash-only'], { encoding: 'utf8' });
  assert.equal(secondProcess.trim(), digest);
});

// These readers cover the deliberately uncompressed fixture. They are not used on arbitrary PDFs.
function readProof(bytes: Uint8Array) {
  const pdf = Buffer.from(bytes).toString('latin1');
  const xrefOffset = Number(/startxref\s+(\d+)/.exec(pdf)?.[1]);
  assert.ok(xrefOffset > 0);
  const xref = pdf.slice(xrefOffset);
  const offsets = [...xref.matchAll(/^(\d{10}) 00000 n ?$/gm)].map((match) => Number(match[1]));
  const ordered = [...offsets].sort((a, b) => a - b);
  const ends = new Map(ordered.map((offset, index) => [offset, ordered[index + 1] ?? xrefOffset]));
  const objects = ['', ...offsets.map((offset) => pdf.slice(offset, ends.get(offset)))];
  const pages = objects.filter((object) => /\/Type \/Page\b/.test(object)).map((object) => {
    const box = /\/MediaBox \[([^\]]+)\]/.exec(object)?.[1];
    assert.ok(box);
    return { box: box.split(' ').map(Number), content: readStream(objects[readReference(object, 'Contents')]!) };
  });
  const scriptIndex = objects.findIndex((object) => object.includes('/ToUnicode'));
  assert.ok(scriptIndex > 0);
  const font = objects[scriptIndex]!;
  assert.match(font, /\/BaseFont \/Allura\b/);
  const resource = objects.find((object) => object.includes('/Font <<'));
  const scriptKey = new RegExp(`/(F\\d+) ${scriptIndex} 0 R`).exec(resource ?? '')?.[1];
  assert.ok(scriptKey);
  const cmap = readStream(objects[readReference(font, 'ToUnicode')]!);
  const mappings = /beginbfchar\s+([\s\S]+?)endbfchar/.exec(cmap)?.[1];
  assert.ok(mappings);
  const unicode = new Map([...mappings.matchAll(/<([\da-f]+)>\s*<([\da-f]+)>/gi)]
    .map(([, glyph, code]) => [glyph!.toLowerCase(), String.fromCharCode(Number.parseInt(code!, 16))]));
  return { objects, pages, unicode, scriptKey };
}

function readReference(object: string, key: string): number {
  const match = new RegExp(`/${key} (\\d+) 0 R`).exec(object);
  assert.ok(match, key);
  return Number(match[1]);
}

function readStream(object: string): string {
  const stream = /\nstream\r?\n([\s\S]+)\r?\nendstream/.exec(object)?.[1];
  assert.ok(stream);
  return stream;
}

function extractText(content: string, unicode: Map<string, string>): string[] {
  return [...content.matchAll(/(?:\(([^()]*)\)|<([\da-f]+)>) Tj/gi)].map(([, literal, hex]) => {
    if (literal !== undefined) return literal;
    return hex!.match(/.{4}/g)!.map((glyph) => {
      const letter = unicode.get(glyph.toLowerCase());
      assert.notEqual(letter, undefined, glyph);
      return letter;
    }).join('');
  });
}
