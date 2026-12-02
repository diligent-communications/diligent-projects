import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { encode } from 'fast-png';
import { framePaper } from './paper-frame.ts';
import { make, makeGolden, sampleBusiness } from '../../checks/paper-fixture.ts';
import { letterheadCheck } from './paper-layouts.ts';
import type { PaperDescription, PaperLogo } from './paper.ts';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const source = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

function pages(bytes: Uint8Array): string[] {
  return [...source(bytes).matchAll(/\d+ 0 obj\s*<<\s*\/Length \d+\s*>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map((match) => match[1]!).filter((stream) => stream.includes(' Tj'));
}

function threePages(mark: PaperDescription['mark']): PaperDescription {
  const check = letterheadCheck(sampleBusiness);
  const columns = [
    { heading: 'Scope of work', weight: 3, kind: 'text' },
    { heading: 'Amount', weight: 1, kind: 'money' },
  ] as const;
  const rows = Array.from({ length: 70 }, (_, index) => ({
    cells: [`Test item ${index + 1} ${index === 28 ? 'long word '.repeat(18) + 'wrapped here' : ''}`, index === 0 ? null : index * 123],
  }));
  return {
    ...check,
    mark,
    number: 'SAMPLE-001',
    blocks: [
      { kind: 'heading', text: 'Details' },
      { kind: 'table', columns, rows: [{ band: 'Sample band' }, ...rows] },
      { kind: 'heading', text: 'Additional details' },
      { kind: 'box', parts: ['Box text'] },
    ],
  };
}

test('three Letter pages repeat their header and footer, repeat the table heading, and keep each row together', () => {
  const paper = threePages('DRAFT');
  const bytes = make(paper);
  const pdfPages = pages(bytes);
  assert.equal(pdfPages.length, 3);
  for (const [i, page] of pdfPages.entries()) {
    for (const part of ['Example Paper Works', '100 Sample Way', '555-0100', 'SAMPLE-001', `Page ${i + 1} of 3`, 'Scope of work']) {
      assert.ok(page.includes(part), `Page ${i + 1}: ${part}`);
    }
    assert.equal(page.match(/Scope of work/g)?.length, 1);
  }
  assert.match(pdfPages[0]!, /Not entered/);
  assert.match(pdfPages[0]!, /\$1\.23/);
  assert.ok(pdfPages.some((page) => page.includes('Test item 29') && page.includes('wrapped here')));
  assert.ok(pdfPages.every((page) => page.includes('Additional details') === page.includes('Box text')));
  assert.equal(pdfPages.flatMap((page) => [...page.matchAll(/Test item \d+/g)]).length, 70);
  assert.equal(source(bytes).match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, 3);

  const wide = make({ ...paper, page: { size: 'letter', direction: 'wide' } });
  assert.ok(pages(wide).length > 1);
  assert.equal(source(wide).match(/\/MediaBox \[0 0 792\. 612\.\]/g)?.length, pages(wide).length);
});

test('a heading moves to the next page with the first table row', () => {
  const paper = letterheadCheck(sampleBusiness);
  const { pages: layout } = framePaper({
    ...paper,
    blocks: [
      { kind: 'paragraph', parts: [Array.from({ length: 43 }, () => 'Filler').join('\n')] },
      { kind: 'heading', text: 'Kept together' },
      { kind: 'table', columns: [{ heading: 'Column', weight: 1, kind: 'text' }], rows: [{ cells: ['First row'] }] },
    ],
  });
  assert.equal(layout.length, 2);
  assert.deepEqual(layout.map((page) => page.filter((command) => command.kind === 'text' &&
    ['Kept together', 'Column', 'First row'].includes(command.value)).length), [0, 3]);
});

test('all marks are below readable text, every drawing operator and logo use grayscale', () => {
  if (false) {
    // @ts-expect-error Paper blocks cannot request a drawing colour.
    const colored: PaperDescription['blocks'][number] = { kind: 'heading', text: 'Colour', color: 'red' };
    void colored;
  }
  const png = encode({ width: 2, height: 1, channels: 4, data: Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 160) });
  const logo: PaperLogo = { mediaType: 'image/png', width: 2, height: 1, bytesBase64: Buffer.from(png).toString('base64') };
  for (const mark of ['DRAFT', 'VOID', 'SAMPLE'] as const) {
    const paper = threePages(mark);
    const bytes = make({ ...paper, letterhead: { ...paper.letterhead, logo } });
    assert.match(source(bytes), /\/ColorSpace \/DeviceGray\b/);
    assert.doesNotMatch(source(bytes), /\/ColorSpace \/Device(?:RGB|CMYK)\b/);
    for (const content of pages(bytes)) {
      assert.ok(content.indexOf(`(${mark}) Tj`) >= 0);
      assert.ok(content.indexOf(`(${mark}) Tj`) < content.indexOf('(Scope of work) Tj'));
      assert.match(content, /\/I0 Do/);
      assert.doesNotMatch(content, /\s(?:rg|RG|k|K|cs|CS|scn?|SCN?)$/m);
      assert.match(content, /\s[gG]$/m);
    }
  }
});

test('a JPEG logo prints inside its physical bounds with a grayscale image object', () => {
  const jpeg = readFileSync(new URL('../../checks/pdf-proof/logo.jpg', import.meta.url));
  const width = 160;
  const height = 88;
  const paper = letterheadCheck(sampleBusiness, { mediaType: 'image/jpeg', width, height, bytesBase64: jpeg.toString('base64') });
  const logo = framePaper(paper).pages[0]!.find((command) => command.kind === 'logo');
  assert.ok(logo && logo.width <= 150 && logo.height <= 34);
  assert.match(source(make(paper)), /\/ColorSpace \/DeviceGray\b/);
  assert.doesNotMatch(source(make(paper)), /Example Paper Works/);
});

test('only a named contractor or claimant uses the script face, and missing signatures are blank', () => {
  const paper = letterheadCheck(sampleBusiness);
  const [page] = framePaper({
    ...paper,
    blocks: [
      ...paper.blocks,
      { kind: 'signature', line: 'claimant', role: 'Claimant signature', signer: { signerName: 'Riley Example', signerTitle: 'Owner' } },
      { kind: 'signature', line: 'other', role: 'Customer signature', signer: { signerName: 'Example Customer', signerTitle: '' } },
      { kind: 'signature', line: 'claimant', role: 'Other claimant' },
    ],
  }).pages;
  assert.deepEqual(page!.flatMap((command) => command.kind === 'text' && command.face === 'script' ? [command.value] : []),
    ['Avery Example', 'Riley Example']);
  const signedPdf = source(make(paper));
  assert.match(signedPdf, /\/BaseFont \/AlexBrush/);
  assert.match(signedPdf, /Avery Example/);
  assert.match(signedPdf, /Contractor signature/);
  const unsignedPdf = source(make(letterheadCheck({ ...sampleBusiness, signerName: '' })));
  assert.doesNotMatch(unsignedPdf, /\/BaseFont \/AlexBrush|Avery Example|\(Owner\)/);
  assert.match(unsignedPdf, /Contractor signature/);
  assert.match(signedPdf, /\/CreationDate \(D:20260102030405\+00'00'\)/);
  assert.match(signedPdf, /\/ID \[ <0123456789ABCDEF0123456789ABCDEF> <0123456789ABCDEF0123456789ABCDEF> \]/);
});

test('letterhead-check/1 golden matches repeat generation and a separate Node process', () => {
  const golden = '5593748940ee854e7cd08e1ade32ff59748a36abe2d879b1852f665b949631ee';
  assert.equal(sha(makeGolden()), golden);
  assert.equal(sha(makeGolden()), golden);
  const script = `import { createHash } from 'node:crypto'; import { makeGolden } from './checks/paper-fixture.ts';
    process.stdout.write(createHash('sha256').update(makeGolden()).digest('hex'));`;
  const second = execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8',
  });
  assert.equal(second, golden);
});
