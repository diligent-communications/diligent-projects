import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { jsPDF } from 'jspdf';
import { identity, sampleBusiness } from '../../checks/paper-fixture.ts';
import { framePaper, paperFallbackFaces } from './paper-frame.ts';
import type { PaperDescription } from './paper.ts';
import { measurePaperText, paperFallbackFonts, UnsupportedPaperText,
  type PaperFallbackFont, type PaperTextRun } from './paper-text.ts';
import { renderPaper } from './render-paper.ts';

const textMode = 'latin-han-core-v1';
const script = readFileSync(new URL('./fonts/AlexBrush-Regular.ttf', import.meta.url));
const font = (id: PaperFallbackFont) => readFileSync(new URL(`./fonts/${paperFallbackFonts[id].file}`, import.meta.url));
const mixed = 'Café — Łukasz Dvořák 王小明 張雅婷 陈伟 Nguyễn Đặng 劉嘉儀 €5';
const paper: PaperDescription = {
  layout: { name: 'synthetic-proof', version: 1 },
  page: { size: 'letter', direction: 'upright' },
  letterhead: sampleBusiness,
  title: 'Łukasz 王小明',
  subject: 'Local text proof',
  shortName: 'Proof',
  blocks: [
    { kind: 'paragraph', parts: [mixed] },
    { kind: 'table', columns: [{ heading: 'Scope', weight: 3, kind: 'text' }, { heading: 'Amount', weight: 1, kind: 'money' }],
      rows: [{ cells: ['王小明張雅婷陈伟林志遠劉嘉儀趙欣怡'.repeat(6), 1234] }] },
  ],
};

test('opted-in frame uses identical regular and bold metrics for wrapping, right alignment, and positioned runs', () => {
  const { pages } = framePaper(paper, textMode);
  assert.deepEqual(paperFallbackFaces(pages).sort(), ['han-bold', 'han-regular', 'latin-bold', 'latin-regular']);
  const commands = pages.flatMap((page) => page.filter((command) => command.kind === 'text'));
  const title = commands.find((command) => command.value === paper.title)!;
  assert.ok(title.right && title.runs);
  assert.ok(Math.abs(title.runs.at(-1)!.x + title.runs.at(-1)!.width - title.x) < 1e-8);
  const scopeRows = commands.filter((command) => /^\p{Script=Han}+$/u.test(command.value));
  assert.ok(scopeRows.length > 1);
  for (const command of scopeRows) {
    assert.ok(command.runs);
    assert.ok(command.runs.at(-1)!.x + command.runs.at(-1)!.width <= 439);
  }
  for (const command of commands) {
    if (!command.runs) continue;
    assert.notEqual(command.face, 'script');
    const face = command.face === 'bold' ? 'bold' : 'plain';
    assert.equal(command.runs.map(({ value }) => value).join(''), command.value);
    for (const [index, run] of command.runs.entries()) {
      assert.ok(Math.abs(run.width - measurePaperText(run.value, command.size, face)) < 1e-8);
      if (index) {
        const prior: PaperTextRun = command.runs[index - 1]!;
        assert.ok(Math.abs(prior.x + prior.width - run.x) < 1e-8);
      }
    }
  }
  assert.ok(commands.some((command) => command.value === '$12.34' && !command.runs));
  assert.deepEqual(paperFallbackFaces(framePaper(paper).pages), []);
  assert.equal(paper.blocks[0]?.kind === 'paragraph' && paper.blocks[0].parts[0], mixed);
});

test('opted-in PDF requests every used face at most once, embeds ToUnicode mappings, and keeps Helvetica', () => {
  const requested: PaperFallbackFont[] = [];
  const bytes = renderPaper(jsPDF, paper, identity, script, {
    textMode, readFallbackFont: (id) => { requested.push(id); return font(id); },
  });
  assert.deepEqual(requested.sort(), ['han-bold', 'han-regular', 'latin-bold', 'latin-regular']);
  const pdf = Buffer.from(bytes).toString('latin1');
  for (const name of ['ProjectsLatin-Regular', 'ProjectsLatin-Bold', 'ProjectsHanCore-Regular', 'ProjectsHanCore-Bold', 'Helvetica']) {
    assert.ok(pdf.includes('/BaseFont /' + name), name);
  }
  // Read the emitted ToUnicode entries rather than passing when the SVG source merely contains the characters.
  const codes = new Set(Array.from(pdf.matchAll(/^<[\da-f]{4}>\s*<([\da-f]{4})>$/gim), (match) => Number.parseInt(match[1]!, 16)));
  for (const character of 'Łř王張陈ễĐặ劉趙') assert.ok(codes.has(character.codePointAt(0)!), character);
});

test('a plain paper reads no fallback assets and a regular-only Latin block reads only its regular face', () => {
  const title = 'Synthetic paper';
  const plain = { ...paper, title, blocks: [] };
  const noFallback = () => { throw new Error('A plain paper must not load fallback fonts.'); };
  const current = renderPaper(jsPDF, plain, identity, script);
  assert.deepEqual(renderPaper(jsPDF, plain, identity, script, { textMode, readFallbackFont: noFallback }), current);
  const requested: PaperFallbackFont[] = [];
  renderPaper(jsPDF, { ...plain, blocks: [{ kind: 'paragraph', parts: ['Łukasz Dvořák'] }] }, identity, script, {
    textMode, readFallbackFont: (id) => { requested.push(id); return font(id); },
  });
  assert.deepEqual(requested, ['latin-regular']);
});

test('unsupported scalars are refused explicitly even when the wrapper would trim them', () => {
  for (const character of ['𠮷', '龘', '😀', 'Ж', 'あ', 'ح', '\u00A0', '\u00AD', '\u030C', '\uFE00', '\u2002', '\r']) {
    const bad = { ...paper, blocks: [{ kind: 'paragraph', parts: ['Training ' + character] }] } satisfies PaperDescription;
    assert.throws(() => renderPaper(jsPDF, bad, identity, script, {
      textMode, readFallbackFont: () => { assert.fail('Font loading preceded text validation'); },
    }), (error) => error instanceof UnsupportedPaperText && error.codePoint === character.codePointAt(0));
  }
  const blank = { ...paper, blocks: [{ kind: 'paragraph', parts: [{ name: 'x', value: '\u2002', blankWidth: 40 }] }] } satisfies PaperDescription;
  assert.throws(() => framePaper(blank, textMode), { name: 'UnsupportedPaperText' });
  const signature = { ...paper, blocks: [{ kind: 'signature', line: 'contractor', role: 'Contractor',
    signer: { signerName: '王小明', signerTitle: 'Owner' } }] } satisfies PaperDescription;
  assert.throws(() => framePaper(signature, textMode), { name: 'UnsupportedPaperText', codePoint: 0x738B });
  assert.throws(() => framePaper({ ...paper, sections: [] }, textMode), /block papers only/);
});

test('opted-in signer captions refuse no-break spaces before trimming', () => {
  for (const [line, signerName, signerTitle] of [
    ['contractor', 'Avery Example', 'Owner\u00A0'],
    ['claimant', 'Avery Example', '\u00A0'],
    ['contractor', '', '\u00A0'],
    ['claimant', 'Avery Example\u00A0', 'Owner'],
  ] as const) {
    const signed = { ...paper, blocks: [{ kind: 'signature', line, role: 'Signer',
      signer: { signerName, signerTitle } }] } satisfies PaperDescription;
    const expected = { name: 'UnsupportedPaperText', codePoint: 0x00A0 };
    assert.throws(() => framePaper(signed, textMode), expected);
    assert.throws(() => renderPaper(jsPDF, signed, identity, script, {
      textMode, readFallbackFont: () => { assert.fail('Font loading preceded signer validation'); },
    }), expected);

    const trimmed = { ...signed, blocks: [{ ...signed.blocks[0]!,
      signer: { signerName: signerName.trim(), signerTitle: signerTitle.trim() } }] };
    assert.deepEqual(framePaper(signed), framePaper(trimmed));
    assert.deepEqual(renderPaper(jsPDF, signed, identity, script), renderPaper(jsPDF, trimmed, identity, script));
  }
});

test('opted-in signer captions retain permitted surrounding whitespace handling', () => {
  const signed = { ...paper, blocks: [{ kind: 'signature', line: 'contractor', role: 'Signer',
    signer: { signerName: ' Avery Example ', signerTitle: ' \tOwner\r\n' } }] } satisfies PaperDescription;
  const commands = framePaper(signed, textMode).pages.flat();
  assert.ok(commands.some((command) => command.kind === 'text' && command.value === 'Avery Example · Owner'));
});
