import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { jsPDF } from 'jspdf';
import {
  longProposalInput,
  makeLongProposalPaper,
  makeOrdinaryProposalPaper,
  makePreliminaryProposalPaper,
  ordinaryProposalInput,
  preliminaryProposalInput,
  renderProposalFixturePdf,
  syntheticProposalBusiness,
  templateOnlyMinimalProposalInput,
} from '../../checks/proposal-paper-fixture.ts';
import { applyEstimateEdit } from '../estimate/estimate-input.ts';
import { deriveDraft, freezeTemplate, setQuantity, type EstimateDraft, type EstimateTemplate } from '../estimate/model.ts';
import { buildPacket, type Packet } from '../jobs/packet.ts';
import type { JobSnapshot } from '../jobs/revision.ts';
import { paperFallbackFaces, type PaperCommand } from './paper-frame.ts';
import {
  measurePaperText,
  paperFallbackFonts,
  UnsupportedPaperText,
  type PaperFallbackFont,
  type PaperTextRun,
} from './paper-text.ts';
import {
  frameProposalPaper,
  proposalPaper,
  proposalPaperFileName,
  proposalPaperIdentity,
  proposalPaperLayout,
  proposalPaperReadiness,
  proposalTextMode,
  renderProposalPaper,
} from './proposal-paper.ts';

const scriptFont = readFileSync(new URL('./fonts/AlexBrush-Regular.ttf', import.meta.url));
const fallbackFont = (id: PaperFallbackFont) =>
  new Uint8Array(readFileSync(new URL(`./fonts/${paperFallbackFonts[id].file}`, import.meta.url)));

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const textCommands = (page: readonly PaperCommand[]) => page.filter((cmd) => cmd.kind === 'text');
const pageText = (page: readonly PaperCommand[]) => textCommands(page).map((cmd) => cmd.value).join('\n');

function pdfStreams(bytes: Uint8Array): string[] {
  return [...latin1(bytes).matchAll(/\d+ 0 obj\s*<<\s*\/Length \d+\s*>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map((match) => match[1]!)
    .filter((stream) => stream.includes(' Tj'));
}

test('ordinary Condensed proposal matches approved section order, typography, reconciliation, and deterministic grayscale PDF output', () => {
  const input = ordinaryProposalInput();
  const paper = proposalPaper(input);
  assert.deepEqual(paper.layout, proposalPaperLayout);
  assert.equal(paper.preliminary, false);
  assert.equal(paper.shortName, 'Customer packet');
  assert.equal(proposalPaperReadiness(input).acceptable, true);

  const framed = frameProposalPaper(paper);
  assert.equal(framed.width, 612);
  assert.equal(framed.height, 792);
  assert.ok(framed.pages.length >= 2, 'ordinary full fixture spans cleanly onto page 2');

  const fullText = framed.pages.map(pageText).join('\n---PAGE---\n');

  // Approved Condensed section order (exact headings and sequence)
  const expectedOrder = [
    'OVERVIEW',
    'SPECIFICATIONS',
    'CONTRACT TOTAL',
    'SCHEDULE',
    'ALLOWANCES',
    'EXCLUSIONS',
    'Customer to furnish',
    'Owner-supplied (not in contract)',
    'Owner obligations',
    'Plans',
  ];
  let cursor = -1;
  for (const heading of expectedOrder) {
    const pos = fullText.indexOf(heading, cursor + 1);
    assert.ok(pos > cursor, `expected heading "${heading}" in approved Condensed order`);
    cursor = pos;
  }

  // Every page repeats the PROJECT header, date, and Customer packet / Page N of M footer.
  for (const [index, page] of framed.pages.entries()) {
    const text = pageText(page);
    assert.match(text, /Synthetic Builder Co\./);
    assert.match(text, /PROJECT\nCedar Lane Workshop Remodel\nDec 2, 2026/);
    assert.match(text, new RegExp(`Customer packet\\nPage ${index + 1} of ${framed.pages.length}$`));
    // No content collides with the footer rule at y=762.
    for (const cmd of textCommands(page)) {
      if (cmd.value === 'Customer packet' || /^Page \d+ of \d+$/.test(cmd.value)) continue;
      assert.ok(cmd.y < 760, `content "${cmd.value}" at y=${cmd.y} must stay above footer rule`);
    }
  }

  // Grouped item shows parent scope and exact grouped total; internal breakdown stays off paper.
  assert.match(fullText, /0910\nDemonstration panel package/);
  assert.doesNotMatch(fullText, /Flooring material|Exterior doors|Fixture material budget|Tile setting labor/);

  // Known entered $0.00 prints $0.00 (never Price pending); included allowance prints (Allowance) + ALLOWANCES section once.
  assert.match(fullText, /0940\nFloor transition strip\n\$0\.00/);
  assert.match(fullText, /0930\nPlumbing fixtures \(Allowance\)\n\$2,598\.00/);
  assert.match(fullText, /ALLOWANCES\n0930\nPlumbing fixtures\n\$2,598\.00/);
  assert.match(fullText, /Allowance amounts shown repeat the budgets already included in Specifications\. Actual cost differences are/);

  // Contract total reconciles to sum of category subtotals, counts allowances once, and excludes outside amounts.
  const categorySum = paper.model.specifications!.categories.reduce((sum, cat) => sum + (cat.pricedCents ?? 0), 0);
  const allowanceSum = paper.model.allowances!.rows.reduce((sum, row) => sum + (row.budgetCents ?? 0), 0);
  assert.equal(paper.model.total.contractorChargeCents, input.packet.contractorChargeCents);
  assert.equal(paper.model.total.contractorChargeCents, categorySum);
  assert.equal(allowanceSum, 259_800);
  assert.ok(categorySum > allowanceSum, 'contract total includes allowances once without double-counting');
  assert.match(fullText, new RegExp(`CONTRACT TOTAL\\nBase estimate\\n\\${paper.model.total.amount.replace(/\./g, '\\.')}`));
  assert.match(fullText, /Sales tax is included where it applies\./);

  // Dated schedule takes precedence over selected template.
  assert.match(fullText, /SCHEDULE\nStatus\nTask\nStart\nFinish\nSite preparation\nApr 1, 2027 – Apr 2, 2027/);
  assert.match(fullText, /Done\nApr 1, 2027\nApr 2, 2027\nSet out work zones and floor protection/);
  assert.match(fullText, /Dates are our working plan and shift with weather, inspections and material lead times/);
  assert.doesNotMatch(fullText, /Starts after|Duration/);

  // Exclusions and Owner-supplied show typed amounts (including $0.00), omit untyped amounts, and stay out of contract total.
  assert.match(fullText, /• Municipal engineering review fees\n\$1,250\.00/);
  assert.match(fullText, /• Owner-retained salvage haul-off\n\$0\.00/);
  assert.match(fullText, /• Landscaping and exterior irrigation work\.(?!\n\$)/);
  assert.match(fullText, /Appliance package purchased directly from vendor\n\$4,500\.00/);
  assert.match(fullText, /Owner-supplied garage shelving unit\n\$0\.00/);
  assert.match(fullText, /Utility service transfer fees\.(?!\n\$)/);

  // Customer to furnish is text-only supply, distinct from priced tile installation line.
  assert.match(fullText, /Customer to furnish\nSupply not included\. Customer provides these items; quantities and selections to agree\. Installation only as listed/);
  assert.match(fullText, /Bath floor tile and accent border — delivered to site prior to tile setting\.(?!\n\$)/);
  assert.match(fullText, /0950\nInstall customer-furnished tile/);

  // Plans show filenames only; no internal IDs, hashes, revision labels, or install-local registration numbers.
  assert.match(fullText, /Plans\n• A1\.0-Floor-Plan\.pdf\n• S2\.1-Framing-Details\.pdf/);
  assert.doesNotMatch(fullText, /doc-plan-a1|aaaaaaa|Saved revision|Estimate revision|SYN-PROP-202|SYNBLDR\*999XY|Unlocked working copy/);

  // PDF output: US Letter, Helvetica, grayscale only, WinAnsi safe, deterministic repeat bytes.
  const bytes = renderProposalFixturePdf(paper);
  const raw = latin1(bytes);
  assert.equal(raw.match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, framed.pages.length);
  assert.match(raw, /\/BaseFont \/Helvetica/);
  assert.doesNotMatch(raw, /\/ColorSpace \/Device(?:RGB|CMYK)\b/);
  for (const stream of pdfStreams(bytes)) {
    assert.doesNotMatch(stream, /\s(?:rg|RG|k|K|cs|CS|scn?|SCN?)$/m);
    assert.ok(!stream.includes('\x00'), 'PDF stream must stay in WinAnsi without UTF-16 fallback');
  }
  assert.equal(sha(renderProposalFixturePdf(makeOrdinaryProposalPaper())), sha(bytes));
  assert.equal(proposalPaperFileName('SYN-PROP-202'), 'proposal-SYN-PROP-202.pdf');
});

test('preliminary proposal marks pending items and empty allowances distinctly from $0.00 and blocks acceptance', () => {
  const input = preliminaryProposalInput();
  const readiness = proposalPaperReadiness(input);
  assert.equal(readiness.preliminary, true);
  assert.equal(readiness.acceptable, false);
  assert.throws(
    () => proposalPaper({ ...input, mode: 'accepted' }),
    /A preliminary proposal cannot be accepted/,
  );
  assert.throws(
    () => proposalPaper({ ...input, requireAcceptedReady: true }),
    /A preliminary proposal cannot be accepted/,
  );

  const paper = makePreliminaryProposalPaper();
  assert.equal(paper.preliminary, true);
  assert.equal(paper.shortName, 'PRELIMINARY ESTIMATE');
  const framed = frameProposalPaper(paper);
  const fullText = framed.pages.map(pageText).join('\n---PAGE---\n');

  assert.match(fullText, /SPECIFICATIONS\nPreliminary estimate · prices pending/);
  // Incomplete category 0900 Flooring leaves subtotal blank while priced categories keep theirs.
  const flooringCat = paper.model.specifications!.categories.find((c) => c.code === '0900');
  assert.ok(flooringCat);
  assert.equal(flooringCat.incomplete, true);
  assert.equal(flooringCat.subtotal, '');
  const framingCat = paper.model.specifications!.categories.find((c) => c.code === '0600');
  assert.ok(framingCat && framingCat.incomplete === false && framingCat.subtotal.startsWith('$'));

  // Pending item + 0-line allowance show Price pending while entered $0.00 still shows $0.00.
  assert.match(fullText, /0940\nFloor transition strip\n\$0\.00/);
  assert.match(fullText, /0960\nCustom cabinetry finish\nPrice pending/);
  assert.match(fullText, /0970\nDecorative lighting \(Allowance\)\nPrice pending/);
  assert.match(fullText, /ALLOWANCES[\s\S]*0970\nDecorative lighting\nPrice pending/);
  assert.match(fullText, /PRELIMINARY TOTAL — NOT A FINAL CONTRACT PRICE\nPriced items only\n\$/);

  for (const [index, page] of framed.pages.entries()) {
    assert.match(pageText(page), new RegExp(`PRELIMINARY ESTIMATE\\nPage ${index + 1} of ${framed.pages.length}$`));
  }
  assert.equal(proposalPaperFileName('SYN-PROP-PRELIM', true), 'proposal-SYN-PROP-PRELIM-preliminary.pdf');

  // Renders cleanly to deterministic PDF bytes.
  const bytes = renderProposalFixturePdf(paper);
  assert.equal(sha(renderProposalFixturePdf(paper)), sha(bytes));
});

test('long proposal paginates cleanly, keeps first specification lines with item headings, and repeats schedule columns', () => {
  const paper = makeLongProposalPaper();
  const framed = frameProposalPaper(paper);
  assert.ok(framed.pages.length >= 4, `expected multi-page long proposal, got ${framed.pages.length} pages`);

  const texts = framed.pages.map(pageText);

  // SPECIFICATIONS repeats on continuation pages.
  const specPages = texts.filter((text) => text.includes('SPECIFICATIONS'));
  assert.ok(specPages.length >= 3, `expected SPECIFICATIONS across >=3 pages, got ${specPages.length}`);

  // No item heading sits orphaned at the bottom of a page without its first specification line.
  for (const page of framed.pages) {
    const bodyTexts = textCommands(page).filter((cmd) => cmd.y >= 100 && cmd.y < 760);
    const last = bodyTexts.at(-1);
    assert.ok(last, 'every page has body content');
    assert.doesNotMatch(last.value, /^Additional synthetic scope \d+$/, 'item heading must not be orphaned without its specification');
  }

  // SCHEDULE spans multiple pages and repeats BOTH SCHEDULE heading and Status/Task/Start/Finish column band.
  const scheduleColumnPages = texts.filter(
    (text) => text.includes('SCHEDULE') && text.includes('Status\nTask\nStart\nFinish'),
  );
  assert.ok(
    scheduleColumnPages.length >= 2,
    `expected SCHEDULE column header band repeated on continuation page, found on ${scheduleColumnPages.length} page(s)`,
  );

  // Continuous page numbering across all pages and zero overlap with footer rule.
  for (const [index, page] of framed.pages.entries()) {
    assert.match(texts[index]!, new RegExp(`Customer packet\\nPage ${index + 1} of ${framed.pages.length}$`));
    for (const cmd of textCommands(page)) {
      if (cmd.value === 'Customer packet' || /^Page \d+ of \d+$/.test(cmd.value)) continue;
      assert.ok(cmd.y < 760, `long proposal line "${cmd.value}" at y=${cmd.y} collided with footer`);
    }
  }

  const bytes = renderProposalFixturePdf(paper);
  assert.equal(latin1(bytes).match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, framed.pages.length);
  assert.equal(sha(renderProposalFixturePdf(proposalPaper(longProposalInput()))), sha(bytes));
});

test('template schedule fallback omits invented dates, empty sections are omitted, and 0% tax uses approved no-tax wording', () => {
  const input = templateOnlyMinimalProposalInput();
  const paper = proposalPaper(input);
  const framed = frameProposalPaper(paper);
  const fullText = framed.pages.map(pageText).join('\n');

  assert.equal(paper.model.overview, null);
  assert.equal(paper.model.allowances, null);
  assert.equal(paper.model.customerFurnished, null);
  assert.equal(paper.model.exclusions.length, 0);
  assert.equal(paper.model.ownerSupplied.length, 0);
  assert.equal(paper.model.ownerObligations.length, 0);
  assert.equal(paper.model.plans.length, 0);
  assert.equal(paper.model.schedule?.kind, 'template');

  assert.match(fullText, /SCHEDULE\nTask\nDuration\nStarts after/);
  assert.match(fullText, /No sales tax was applied\./);
  assert.doesNotMatch(fullText, /OVERVIEW|ALLOWANCES|EXCLUSIONS|Customer to furnish|Owner-supplied|Owner obligations|Plans|Dates are our working plan/);
  // Default project name falls back to siteLabel (never jobId).
  assert.match(fullText, /PROJECT\n50 Oak Lane, Sampletown, WA/);
  assert.doesNotMatch(fullText, /SYN-PROP-MIN/);
});

test('legacy v1 packet without categories or allowance facts renders saved lines without inferring missing historical fields', () => {
  const legacyPacket: Packet = {
    schema: 'estimate-packet/v1',
    jobId: 'SYN-LEGACY-1',
    customerName: 'Legacy Sample Owner',
    siteLabel: '12 Old Mill Road, Sampletown, WA',
    revision: 4,
    taxApplied: false,
    contractorChargeCents: 185_000,
    lines: [
      {
        id: 'l1',
        name: 'Historic porch repair',
        category: 'Carpentry',
        unit: 'lot',
        quantity: 1,
        costCents: 150_000,
        chargeCents: 185_000,
        explanation: null,
        responsibility: 'Contractor',
      },
    ],
    incomplete: [],
    specifications: [],
    ownerPaid: [],
    ownerPaidKnownCents: 0,
    ownerPaidUnknownCount: 0,
    schedule: null,
    plans: [],
    exclusions: [],
    ownerObligations: [],
    business: {
      name: 'Legacy Builder Co.',
      address: '1 Main Street',
      phone: '',
      email: 'legacy@example-builder.invalid',
      website: '',
    },
    contract: null,
  };

  const paper = proposalPaper({ packet: legacyPacket, date: '2026-11-15', mode: 'accepted' });
  const framed = frameProposalPaper(paper);
  const fullText = framed.pages.map(pageText).join('\n');

  assert.equal(paper.preliminary, false);
  assert.equal(paper.model.allowances, null);
  assert.equal(paper.model.customerFurnished, null);
  assert.match(fullText, /Carpentry\n\$1,850\.00\nHistoric porch repair\n\$1,850\.00/);
  assert.match(fullText, /CONTRACT TOTAL\nBase estimate\n\$1,850\.00\nNo sales tax was applied\./);
  assert.doesNotMatch(fullText, /\(Allowance\)|ALLOWANCES|Customer to furnish|SYN-LEGACY-1|revision/);

  // Immutability check: rendering working vs accepted copies does not mutate input packet or read external mutable state.
  const copyBefore = JSON.stringify(legacyPacket);
  const bytesA = renderProposalFixturePdf(paper);
  const bytesB = renderProposalFixturePdf(proposalPaper({ packet: legacyPacket, date: '2026-11-15', mode: 'working' }));
  assert.equal(JSON.stringify(legacyPacket), copyBefore);
  assert.equal(sha(bytesA), sha(bytesB));
});

test('opted-in Condensed proposal renders Latin Extended and core Han with exact metrics, ToUnicode, and pure WinAnsi fast path', () => {
  const ordinary = makeOrdinaryProposalPaper();
  const mode = proposalTextMode(ordinary);
  assert.equal(mode, 'latin-han-core-v1');
  assert.equal(proposalTextMode({ layout: { name: 'proposal-condensed', version: 2 } }), undefined);

  // Plain WinAnsi proposal loads zero fallback assets and stays byte-identical under opt-in textMode.
  const plainBaseline = renderProposalFixturePdf(ordinary);
  const plainOptedIn = renderProposalPaper(jsPDF, ordinary, proposalPaperIdentity(ordinary), scriptFont, {
    textMode: mode!,
    readFallbackFont: () => {
      assert.fail('Plain WinAnsi proposal must not load fallback fonts');
    },
  });
  assert.equal(sha(plainOptedIn), sha(plainBaseline));

  const base = ordinaryProposalInput();
  const mixedInput = {
    ...base,
    projectName: 'Łukasz Dvořák & 王小明 Porch Remodel',
    business: {
      ...base.business!,
      name: 'Čapek & 張雅婷 Synthetic Builders',
      address: '100 Māra Āboliņa Way\n林志遠区 Suite 200',
    },
    packet: {
      ...base.packet,
      overview:
        'Scope prepared for Nguyễn Đặng, İpek Şahin and 陳美華. ' +
        '王小明張雅婷陈伟林志遠劉嘉儀趙欣怡工程项目定制安装全部完成。',
      categories: base.packet.categories!.map((category, catIndex) =>
        catIndex === 0
          ? {
              ...category,
              name: `${category.name} — Čapek 工程`,
              items: category.items.map((item, itemIndex) =>
                itemIndex === 0
                  ? {
                      ...item,
                      name: `${item.name} · Łukasz 王小明`,
                      specification:
                        'Install framed partitions for Nguyễn Đặng and 劉嘉儀. ' +
                        '王小明張雅婷陈伟林志遠劉嘉儀趙欣怡黄慧玲陳美華工程项目说明。'.repeat(3),
                    }
                  : item,
              ),
            }
          : category,
      ),
      datedSchedule: base.packet.datedSchedule!.map((phase, phaseIndex) =>
        phaseIndex === 0
          ? {
              ...phase,
              name: `${phase.name} · 工程准备`,
              tasks: phase.tasks.map((task, taskIndex) =>
                taskIndex === 0 ? { ...task, name: `${task.name} (Łukasz / 陳美華)` } : task,
              ),
            }
          : phase,
      ),
      exclusions: [{ id: 'exc-mixed', text: 'Custom stonework by İpek Şahin & 趙欣怡', costCents: 150_000 }],
      plans: [{ id: 'plan-mixed', name: 'A1.0-Čapek-工程图.pdf', sha256: 'b'.repeat(64) }],
    },
  };
  const mixed = proposalPaper(mixedInput);

  // Without opt-in textMode, non-WinAnsi text is refused explicitly instead of silently dropped.
  assert.throws(
    () => frameProposalPaper(mixed),
    (error) => error instanceof UnsupportedPaperText && error.codePoint === 'Č'.codePointAt(0) && error.field === 'letterhead name',
  );
  // With opt-in textMode but missing readFallbackFont, rendering refuses explicitly before returning bytes.
  assert.throws(
    () => renderProposalPaper(jsPDF, mixed, proposalPaperIdentity(mixed), scriptFont, { textMode: mode! }),
    /requires fallback font\(s\).*pass readFallbackFont/,
  );

  const framed = frameProposalPaper(mixed, mode);
  assert.ok(framed.pages.length >= 2);
  assert.deepEqual(paperFallbackFaces(framed.pages).sort(), ['han-bold', 'han-regular', 'latin-bold', 'latin-regular']);

  for (const page of framed.pages) {
    for (const cmd of textCommands(page)) {
      if (cmd.value === 'PROJECT' || cmd.value === 'SPECIFICATIONS' || cmd.value === 'Customer packet' || /^\$[\d,]+\.\d{2}$/.test(cmd.value)) {
        assert.equal(cmd.runs, undefined, `Pure WinAnsi command "${cmd.value}" must stay in Base 14 Helvetica`);
      }
      if (cmd.value !== 'Customer packet' && !/^Page \d+ of \d+$/.test(cmd.value)) {
        assert.ok(cmd.y < 760, `content "${cmd.value}" at y=${cmd.y} must stay above footer rule`);
      }
      if (!cmd.runs) continue;
      const weight = cmd.face === 'bold' ? 'bold' : 'plain';
      assert.equal(cmd.runs.map(({ value }) => value).join(''), cmd.value);
      let cursor = cmd.runs[0]!.x;
      for (const run of cmd.runs) {
        assert.ok(Math.abs(run.x - cursor) < 1e-6);
        assert.ok(Math.abs(run.width - measurePaperText(run.value, cmd.size, weight)) < 1e-6);
        cursor += run.width;
      }
      if (cmd.right) {
        const lastRun: PaperTextRun = cmd.runs.at(-1)!;
        assert.ok(Math.abs(lastRun.x + lastRun.width - cmd.x) < 1e-6, `right-aligned "${cmd.value}" must end at x=${cmd.x}`);
      } else {
        assert.ok(cursor <= 584 + 1e-6, `left-aligned "${cmd.value}" overflowed page margin (end=${cursor})`);
      }
    }
  }

  const requested: PaperFallbackFont[] = [];
  const bytes = renderProposalPaper(jsPDF, mixed, proposalPaperIdentity(mixed), scriptFont, {
    textMode: mode!,
    readFallbackFont: (id) => {
      requested.push(id);
      return fallbackFont(id);
    },
  });
  assert.deepEqual(requested.sort(), ['han-bold', 'han-regular', 'latin-bold', 'latin-regular']);
  const raw = latin1(bytes);
  for (const name of ['ProjectsLatin-Regular', 'ProjectsLatin-Bold', 'ProjectsHanCore-Regular', 'ProjectsHanCore-Bold', 'Helvetica']) {
    assert.ok(raw.includes('/BaseFont /' + name), `missing embedded /BaseFont /${name}`);
  }
  const codes = new Set(Array.from(raw.matchAll(/^<[\da-f]{4}>\s*<([\da-f]{4})>$/gim), (match) => Number.parseInt(match[1]!, 16)));
  for (const character of 'ŁřČĀņễĐặİŞ王張工项目林陳劉趙') {
    assert.ok(codes.has(character.codePointAt(0)!), `ToUnicode missing ${character}`);
  }
  assert.equal(
    sha(renderProposalPaper(jsPDF, mixed, proposalPaperIdentity(mixed), scriptFont, { textMode: mode!, readFallbackFont: fallbackFont })),
    sha(bytes),
  );
});

test('unsupported glyphs, NBSP, and lone CR are refused explicitly before normalization or font loading across body, headings and labels', () => {
  const mode = 'latin-han-core-v1' as const;
  const neverReadFont = () => {
    assert.fail('Fallback font must not load before text validation completes');
  };

  for (const character of ['🏠', '𠮷', '龘', 'Ж', 'あ', 'ح', '\u00A0', '\u2002', '\u00AD', '\u030C', '\r']) {
    const input = ordinaryProposalInput();
    input.packet = { ...input.packet, overview: `Synthetic scope ${character} end` };
    const paper = proposalPaper(input);
    const matches = (error: unknown) =>
      error instanceof UnsupportedPaperText &&
      error.codePoint === character.codePointAt(0) &&
      error.field === 'overview' &&
      error.message.includes('overview');
    assert.throws(() => frameProposalPaper(paper, mode), matches, `mode U+${character.codePointAt(0)!.toString(16)}`);
    assert.throws(() => frameProposalPaper(paper), matches, `default U+${character.codePointAt(0)!.toString(16)}`);
    assert.throws(
      () => renderProposalPaper(jsPDF, paper, proposalPaperIdentity(paper), scriptFont, { textMode: mode, readFallbackFont: neverReadFont }),
      matches,
    );
  }

  // Raw pre-normalization checks: trailing/leading/whitespace-only NBSP and lone CR in headings, labels, captions and lists.
  const png1x1 = {
    mediaType: 'image/png' as const,
    width: 1,
    height: 1,
    bytesBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  };
  const rawCases: Array<{ label: string; expectedField: string; codePoint: number; mutate: (input: ReturnType<typeof ordinaryProposalInput>) => void }> = [
    {
      label: 'projectName trailing NBSP',
      expectedField: 'project name',
      codePoint: 0x00a0,
      mutate: (input) => { input.projectName = 'Cedar Porch\u00A0'; },
    },
    {
      label: 'projectName NBSP-only',
      expectedField: 'project name',
      codePoint: 0x00a0,
      mutate: (input) => { input.projectName = '\u00A0'; },
    },
    {
      label: 'siteLabel fallback lone CR',
      expectedField: 'project name',
      codePoint: 0x000d,
      mutate: (input) => {
        input.projectName = undefined;
        input.packet = { ...input.packet, siteLabel: '50 Oak\rLane' };
      },
    },
    {
      label: 'letterhead name trailing NBSP even when logo is present',
      expectedField: 'letterhead name',
      codePoint: 0x00a0,
      mutate: (input) => {
        input.logo = png1x1;
        input.business = { ...input.business!, name: 'Synthetic Builder\u00A0' };
      },
    },
    {
      label: 'letterhead address NBSP after newline',
      expectedField: 'letterhead address',
      codePoint: 0x00a0,
      mutate: (input) => { input.business = { ...input.business!, address: '100 Main St\n\u00A0Suite 2' }; },
    },
    {
      label: 'letterhead address lone CR',
      expectedField: 'letterhead address',
      codePoint: 0x000d,
      mutate: (input) => { input.business = { ...input.business!, address: '100 Main St\rSuite 2' }; },
    },
    {
      label: 'letterhead website NBSP-only (not dropped by businessLetterhead)',
      expectedField: 'letterhead website',
      codePoint: 0x00a0,
      mutate: (input) => { input.business = { ...input.business!, website: '\u00A0' }; },
    },
    {
      label: 'letterhead phone trailing CR',
      expectedField: 'letterhead phone',
      codePoint: 0x000d,
      mutate: (input) => { input.business = { ...input.business!, phone: '555-0100\r' }; },
    },
    {
      label: 'proposal date trailing NBSP',
      expectedField: 'proposal date',
      codePoint: 0x00a0,
      mutate: (input) => { input.date = '2026-12-02\u00A0'; },
    },
    {
      label: 'overview paragraph separator containing NBSP',
      expectedField: 'overview',
      codePoint: 0x00a0,
      mutate: (input) => { input.packet = { ...input.packet, overview: 'Paragraph 1\n\u00A0\nParagraph 2' }; },
    },
    {
      label: 'category heading lone CR',
      expectedField: 'specification category heading',
      codePoint: 0x000d,
      mutate: (input) => {
        input.packet = {
          ...input.packet,
          categories: input.packet.categories!.map((cat, idx) => (idx === 0 ? { ...cat, name: `${cat.name}\r` } : cat)),
        };
      },
    },
    {
      label: 'item code trailing NBSP',
      expectedField: 'specification item code',
      codePoint: 0x00a0,
      mutate: (input) => {
        input.packet = {
          ...input.packet,
          categories: input.packet.categories!.map((cat, idx) =>
            idx === 0 ? { ...cat, items: cat.items.map((item, j) => (j === 0 ? { ...item, code: `${item.code}\u00A0` } : item)) } : cat,
          ),
        };
      },
    },
    {
      label: 'schedule phase heading NBSP',
      expectedField: 'schedule phase heading',
      codePoint: 0x00a0,
      mutate: (input) => {
        input.packet = {
          ...input.packet,
          datedSchedule: input.packet.datedSchedule!.map((phase, idx) =>
            idx === 0 ? { ...phase, name: `Site\u00A0prep` } : phase,
          ),
        };
      },
    },
    {
      label: 'allowance code lone CR',
      expectedField: 'allowance code',
      codePoint: 0x000d,
      mutate: (input) => {
        input.packet = {
          ...input.packet,
          allowances: input.packet.allowances!.map((row, idx) => (idx === 0 ? { ...row, code: `${row.code}\r` } : row)),
        };
      },
    },
    {
      label: 'exclusion NBSP-only',
      expectedField: 'exclusion',
      codePoint: 0x00a0,
      mutate: (input) => {
        input.packet = { ...input.packet, exclusions: [{ id: 'exc-nbsp', text: '\u00A0', costCents: null }] };
      },
    },
    {
      label: 'plan filename trailing NBSP',
      expectedField: 'plan name',
      codePoint: 0x00a0,
      mutate: (input) => {
        input.packet = { ...input.packet, plans: [{ id: 'plan-nbsp', name: 'A1.0.pdf\u00A0', sha256: 'c'.repeat(64) }] };
      },
    },
  ];

  for (const rawCase of rawCases) {
    const input = ordinaryProposalInput();
    rawCase.mutate(input);
    const paper = proposalPaper(input);
    assert.throws(
      () => renderProposalPaper(jsPDF, paper, proposalPaperIdentity(paper), scriptFont, { textMode: mode, readFallbackFont: neverReadFont }),
      (error) =>
        error instanceof UnsupportedPaperText &&
        error.codePoint === rawCase.codePoint &&
        error.field === rawCase.expectedField,
      rawCase.label,
    );
  }
});

test('LF and CRLF produce equivalent Condensed layout and pagination while lone CR is refused', () => {
  const mode = 'latin-han-core-v1' as const;
  const overviewLines = Array.from({ length: 18 }, (_, i) => `Paragraph line ${i + 1}: synthetic multi-line scope detail.`);
  const lfOverview = `${overviewLines.slice(0, 9).join('\n')}\n\n${overviewLines.slice(9).join('\n')}`;
  const crlfOverview = lfOverview.replace(/\n/g, '\r\n');
  const crOverview = lfOverview.replace(/\n/, '\r');

  const baseLf = ordinaryProposalInput();
  baseLf.business = { ...baseLf.business!, address: '100 Mock Yard Lane\nSampletown, WA 98000' };
  baseLf.packet = {
    ...baseLf.packet,
    overview: lfOverview,
    categories: baseLf.packet.categories!.map((cat, idx) =>
      idx === 0
        ? {
            ...cat,
            items: cat.items.map((item, j) =>
              j === 0 ? { ...item, specification: 'Line A of specification.\nLine B of specification.' } : item,
            ),
          }
        : cat,
    ),
  };

  const baseCrlf = ordinaryProposalInput();
  baseCrlf.business = { ...baseCrlf.business!, address: '100 Mock Yard Lane\r\nSampletown, WA 98000' };
  baseCrlf.packet = {
    ...baseCrlf.packet,
    overview: crlfOverview,
    categories: baseCrlf.packet.categories!.map((cat, idx) =>
      idx === 0
        ? {
            ...cat,
            items: cat.items.map((item, j) =>
              j === 0 ? { ...item, specification: 'Line A of specification.\r\nLine B of specification.' } : item,
            ),
          }
        : cat,
    ),
  };

  const framedLf = frameProposalPaper(proposalPaper(baseLf), mode);
  const framedCrlf = frameProposalPaper(proposalPaper(baseCrlf), mode);
  assert.deepEqual(framedCrlf, framedLf, 'CRLF and LF must yield identical line layout, cursor positions, and pagination');

  const baseCr = ordinaryProposalInput();
  baseCr.packet = { ...baseCr.packet, overview: crOverview };
  assert.throws(
    () => frameProposalPaper(proposalPaper(baseCr), mode),
    (error) => error instanceof UnsupportedPaperText && error.codePoint === 0x000d && error.field === 'overview',
  );
});

const proposalTestTemplate = freezeTemplate(
  JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate,
);

function buildProposalTestSnapshot(draft: EstimateDraft): JobSnapshot {
  return {
    jobId: draft.jobId,
    customerName: 'Synthetic Regression Owner',
    customerPhone: '',
    siteLabel: '200 Regression Way, Sampletown, WA',
    templateId: proposalTestTemplate.id,
    draft,
    documents: [],
  };
}

test('preliminary priced-items total uses only displayed priced items, excludes hidden partial/untaxed amounts, and reconciles complete proposals', () => {
  // 1. Fresh deriveDraft with missing taxRateBps (null): all positive taxable items are pending -> total is Price pending (not untaxed charge).
  let allTaxPendingDraft: EstimateDraft = deriveDraft(proposalTestTemplate, 'SYN-TAX-NULL-ALL');
  allTaxPendingDraft = setQuantity(allTaxPendingDraft, 'exterior-doors', 1);
  const allTaxPendingPacket = buildPacket(buildProposalTestSnapshot(allTaxPendingDraft), 1, proposalTestTemplate);
  assert.equal(allTaxPendingPacket.taxRateBps, null);
  assert.ok((allTaxPendingPacket.contractorChargeCents ?? 0) > 0, 'buildPacket retains untaxed charge');
  const allTaxPendingInput = { packet: allTaxPendingPacket, business: syntheticProposalBusiness, date: '2026-12-02' };
  const allTaxPendingReadiness = proposalPaperReadiness(allTaxPendingInput);
  assert.equal(allTaxPendingReadiness.preliminary, true);
  assert.equal(allTaxPendingReadiness.acceptable, false);
  assert.ok(allTaxPendingReadiness.issues.some((issue) => /tax rate is missing/i.test(issue)));
  assert.throws(
    () => proposalPaper({ ...allTaxPendingInput, mode: 'accepted' }),
    /A preliminary proposal cannot be accepted:.*tax rate is missing/i,
  );
  const allTaxPendingPaper = proposalPaper(allTaxPendingInput);
  assert.equal(allTaxPendingPaper.preliminary, true);
  assert.equal(allTaxPendingPaper.model.total.contractorChargeCents, null);
  assert.equal(allTaxPendingPaper.model.total.amount, 'Price pending');
  assert.equal(allTaxPendingPaper.model.total.taxNote, 'Sales tax rate is not set yet; no sales tax was applied.');
  const allTaxPendingText = frameProposalPaper(allTaxPendingPaper).pages.map(pageText).join('\n');
  assert.match(allTaxPendingText, /PRELIMINARY TOTAL — NOT A FINAL CONTRACT PRICE\nPriced items only\nPrice pending/);
  assert.match(allTaxPendingText, /Sales tax rate is not set yet; no sales tax was applied\./);
  assert.doesNotMatch(allTaxPendingText, /\$715\.00|Sales tax is included where it applies/);

  // 2. Missing taxRateBps (null) with mixed non-taxable ($2.00), entered $0.00, mixed grouped (hidden 101c), and pending taxable item.
  let mixedTaxNullDraft: EstimateDraft = deriveDraft(proposalTestTemplate, 'SYN-TAX-NULL-MIX');
  mixedTaxNullDraft = setQuantity(mixedTaxNullDraft, 'exterior-doors', 1);
  mixedTaxNullDraft = applyEstimateEdit(mixedTaxNullDraft, { kind: 'putItem', entry: { itemId: 'framing', grouped: true } });
  mixedTaxNullDraft = applyEstimateEdit(mixedTaxNullDraft, {
    kind: 'putLine',
    entry: { lineId: 'grp-nontax', itemId: 'framing', name: 'Group labor', unit: 'lot', quantityThousandths: 500, unitCostCents: 201, markupBps: 0, taxable: false },
  });
  mixedTaxNullDraft = applyEstimateEdit(mixedTaxNullDraft, {
    kind: 'putItem',
    entry: { itemId: 'nontax-item', categoryId: 'rough-carpentry', code: '0620', name: 'Non-taxable labor' },
  });
  mixedTaxNullDraft = applyEstimateEdit(mixedTaxNullDraft, {
    kind: 'putLine',
    entry: { lineId: 'nontax-line', itemId: 'nontax-item', name: 'Labor', unit: 'lot', quantityThousandths: 1000, unitCostCents: 200, markupBps: 0, taxable: false },
  });
  mixedTaxNullDraft = applyEstimateEdit(mixedTaxNullDraft, {
    kind: 'putItem',
    entry: { itemId: 'zero-item', categoryId: 'flooring', code: '0945', name: 'Entered zero item' },
  });
  mixedTaxNullDraft = applyEstimateEdit(mixedTaxNullDraft, {
    kind: 'putLine',
    entry: { lineId: 'zero-line', itemId: 'zero-item', name: 'Zero line', unit: 'lot', quantityThousandths: 1000, unitCostCents: 0, markupBps: 0, taxable: true },
  });
  const mixedTaxNullPacket = buildPacket(buildProposalTestSnapshot(mixedTaxNullDraft), 2, proposalTestTemplate);
  const mixedTaxNullPaper = proposalPaper({ packet: mixedTaxNullPacket, business: syntheticProposalBusiness, date: '2026-12-02' });
  assert.equal(mixedTaxNullPaper.preliminary, true);
  assert.equal(mixedTaxNullPaper.model.total.contractorChargeCents, 200);
  assert.equal(mixedTaxNullPaper.model.total.amount, '$2.00');
  const mixedTaxNullText = frameProposalPaper(mixedTaxNullPaper).pages.map(pageText).join('\n');
  assert.match(mixedTaxNullText, /0945\nEntered zero item\n\$0\.00/);
  assert.match(mixedTaxNullText, /Priced items only\n\$2\.00/);

  // 3. Mixed priced + pending grouped item AND ungrouped multi-line item at 10% tax: hidden child charges excluded from Priced items only.
  let mixedChildDraft: EstimateDraft = deriveDraft(proposalTestTemplate, 'SYN-MIXED-CHILD');
  mixedChildDraft = applyEstimateEdit(mixedChildDraft, { kind: 'taxRate', value: 1000 });
  mixedChildDraft = setQuantity(mixedChildDraft, 'exterior-doors', 1);
  mixedChildDraft = applyEstimateEdit(mixedChildDraft, { kind: 'putItem', entry: { itemId: 'framing', grouped: true } });
  mixedChildDraft = applyEstimateEdit(mixedChildDraft, {
    kind: 'putLine',
    entry: { lineId: 'framing-missing', itemId: 'framing', name: 'Pending grouped child', unit: 'lot', quantityThousandths: null, unitCostCents: 50_000, markupBps: 0, taxable: true },
  });
  mixedChildDraft = applyEstimateEdit(mixedChildDraft, {
    kind: 'putItem',
    entry: { itemId: 'ungrouped-mix', categoryId: 'rough-carpentry', code: '0630', name: 'Mixed ungrouped scope' },
  });
  mixedChildDraft = applyEstimateEdit(mixedChildDraft, {
    kind: 'putLine',
    entry: { lineId: 'um-priced', itemId: 'ungrouped-mix', name: 'Priced child', unit: 'lot', quantityThousandths: 1000, unitCostCents: 10_000, markupBps: 0, taxable: true },
  });
  mixedChildDraft = applyEstimateEdit(mixedChildDraft, {
    kind: 'putLine',
    entry: { lineId: 'um-pending', itemId: 'ungrouped-mix', name: 'Pending child', unit: 'lot', quantityThousandths: null, unitCostCents: 10_000, markupBps: 0, taxable: true },
  });
  const mixedChildPacket = buildPacket(buildProposalTestSnapshot(mixedChildDraft), 3, proposalTestTemplate);
  const mixedChildPaper = proposalPaper({ packet: mixedChildPacket, business: syntheticProposalBusiness, date: '2026-12-02' });
  const flooringDisplayed = mixedChildPaper.model.specifications!.categories.find((c) => c.code === '0900')!.pricedCents!;
  assert.ok(mixedChildPacket.contractorChargeCents! > flooringDisplayed, 'packet total includes hidden partial children');
  assert.equal(mixedChildPaper.model.total.contractorChargeCents, flooringDisplayed);
  assert.equal(mixedChildPaper.model.total.amount, '$544.50');
  const mixedChildPdf = renderProposalFixturePdf(mixedChildPaper);
  assert.ok(mixedChildPdf.length > 0);
  const mixedChildText = frameProposalPaper(mixedChildPaper).pages.map(pageText).join('\n');
  assert.match(mixedChildText, /Priced items only\n\$544\.50/);

  // 4. Entered $0.00 as the only priced item alongside a pending item keeps $0.00 distinct from Price pending.
  let zeroOnlyDraft: EstimateDraft = deriveDraft(proposalTestTemplate, 'SYN-ZERO-ONLY');
  zeroOnlyDraft = applyEstimateEdit(zeroOnlyDraft, { kind: 'taxRate', value: 825 });
  zeroOnlyDraft = applyEstimateEdit(zeroOnlyDraft, {
    kind: 'putLine',
    entry: { lineId: 'materials', quantityThousandths: 1000, unitCostCents: 0, markupBps: 0, taxable: false },
  });
  // exterior-doors remains quantityThousandths: null -> pending in flooring category
  const zeroOnlyPacket = buildPacket(buildProposalTestSnapshot(zeroOnlyDraft), 1, proposalTestTemplate);
  const zeroOnlyPaper = proposalPaper({ packet: zeroOnlyPacket, business: syntheticProposalBusiness, date: '2026-12-02' });
  assert.equal(zeroOnlyPaper.preliminary, true);
  assert.equal(zeroOnlyPaper.model.total.contractorChargeCents, 0);
  assert.equal(zeroOnlyPaper.model.total.amount, '$0.00');
  assert.equal(zeroOnlyPaper.model.total.taxNote, 'No sales tax was applied.');

  // 5. Complete proposal reconciles displayed cents against packet total, category subtotals, and allowances, refusing any mismatch.
  const complete = ordinaryProposalInput();
  const mismatchedTotal = { ...complete, packet: { ...complete.packet, contractorChargeCents: complete.packet.contractorChargeCents! + 1 } };
  assert.equal(proposalPaperReadiness(mismatchedTotal).acceptable, false);
  assert.throws(() => proposalPaper(mismatchedTotal), /displayed scope total .* does not reconcile with packet contractor total/i);

  const mismatchedCategory = {
    ...complete,
    packet: {
      ...complete.packet,
      categories: complete.packet.categories!.map((cat, idx) =>
        idx === 0 ? { ...cat, pricedTotalCents: cat.pricedTotalCents! + 50 } : cat,
      ),
    },
  };
  assert.equal(proposalPaperReadiness(mismatchedCategory).acceptable, false);
  assert.throws(() => proposalPaper(mismatchedCategory), /Category ".*" subtotal .* does not reconcile with its displayed items/i);

  const mismatchedAllowance = {
    ...complete,
    packet: {
      ...complete.packet,
      allowances: complete.packet.allowances!.map((row, idx) =>
        idx === 0 ? { ...row, budgetCents: row.budgetCents! + 100 } : row,
      ),
    },
  };
  assert.equal(proposalPaperReadiness(mismatchedAllowance).acceptable, false);
  assert.throws(() => proposalPaper(mismatchedAllowance), /Allowance ".*" budget .* does not reconcile with its Specifications item amount/i);
});

test('regular zero-line item drives preliminary state, blank category subtotal, actionable readiness failure, and acceptance block', () => {
  let draft: EstimateDraft = deriveDraft(proposalTestTemplate, 'SYN-ZERO-LINE-REG');
  draft = applyEstimateEdit(draft, { kind: 'taxRate', value: 825 });
  draft = setQuantity(draft, 'exterior-doors', 1);
  draft = applyEstimateEdit(draft, {
    kind: 'putItem',
    entry: { itemId: 'regular-empty', categoryId: 'rough-carpentry', code: '0699', name: 'Unlined carpentry scope' },
  });
  const packet = buildPacket(buildProposalTestSnapshot(draft), 1, proposalTestTemplate);
  const rawItem = packet.categories.flatMap((c) => c.items).find((i) => i.itemId === 'regular-empty');
  assert.deepEqual({ pricedTotalCents: rawItem?.pricedTotalCents, incomplete: rawItem?.incomplete }, { pricedTotalCents: null, incomplete: false });

  const input = { packet, business: syntheticProposalBusiness, date: '2026-12-02' };
  const readiness = proposalPaperReadiness(input);
  assert.equal(readiness.preliminary, true);
  assert.equal(readiness.acceptable, false);
  assert.deepEqual(readiness.issues, ['1 scope item remains price pending.']);

  assert.throws(
    () => proposalPaper({ ...input, mode: 'accepted' }),
    /A preliminary proposal cannot be accepted: 1 scope item remains price pending\./,
  );
  assert.throws(
    () => proposalPaper({ ...input, requireAcceptedReady: true }),
    /A preliminary proposal cannot be accepted: 1 scope item remains price pending\./,
  );

  const paper = proposalPaper(input);
  assert.equal(paper.preliminary, true);
  assert.equal(paper.model.footerLeft, 'PRELIMINARY ESTIMATE');
  assert.equal(paper.model.total.heading, 'PRELIMINARY TOTAL — NOT A FINAL CONTRACT PRICE');
  assert.equal(paper.model.total.label, 'Priced items only');
  const roughCat = paper.model.specifications!.categories.find((c) => c.code === '0600')!;
  const floorCat = paper.model.specifications!.categories.find((c) => c.code === '0900')!;
  assert.equal(roughCat.incomplete, true);
  assert.equal(roughCat.subtotal, '');
  assert.equal(roughCat.pricedCents, null);
  assert.equal(floorCat.incomplete, false);
  assert.ok(floorCat.subtotal.startsWith('$'));

  const displayedSum = paper.model.specifications!.categories
    .flatMap((c) => c.items)
    .reduce((sum, item) => sum + (item.pricedCents ?? 0), 0);
  assert.equal(paper.model.total.contractorChargeCents, displayedSum);
  const fullText = frameProposalPaper(paper).pages.map(pageText).join('\n');
  assert.match(fullText, /SPECIFICATIONS\nPreliminary estimate · prices pending/);
  assert.match(fullText, /0699\nUnlined carpentry scope\nPrice pending/);
  assert.match(fullText, /PRELIMINARY ESTIMATE\nPage 1 of/);
  assert.ok(renderProposalFixturePdf(paper).length > 0);
});

test('tax wording distinguishes missing tax rate, known zero tax rate, positive rate with no taxable priced lines, and applied tax', () => {
  // 1. Positive tax rate (8.25%) where every priced line is non-taxable (amounts.taxCents === 0) -> No sales tax was applied.
  let nonTaxableDraft: EstimateDraft = deriveDraft(proposalTestTemplate, 'SYN-NONTAX-ALL');
  nonTaxableDraft = applyEstimateEdit(nonTaxableDraft, { kind: 'taxRate', value: 825 });
  nonTaxableDraft = setQuantity(nonTaxableDraft, 'exterior-doors', 1);
  for (const line of nonTaxableDraft.lines) {
    nonTaxableDraft = applyEstimateEdit(nonTaxableDraft, { kind: 'putLine', entry: { lineId: line.lineId, taxable: false } });
  }
  const nonTaxablePacket = buildPacket(buildProposalTestSnapshot(nonTaxableDraft), 1, proposalTestTemplate);
  assert.equal(nonTaxablePacket.taxRateBps, 825);
  assert.equal(nonTaxablePacket.amounts.taxCents, 0);
  const nonTaxablePaper = proposalPaper({ packet: nonTaxablePacket, business: syntheticProposalBusiness, date: '2026-12-02', mode: 'accepted', requireAcceptedReady: true });
  assert.equal(nonTaxablePaper.model.total.taxNote, 'No sales tax was applied.');
  const nonTaxableText = frameProposalPaper(nonTaxablePaper).pages.map(pageText).join('\n');
  assert.match(nonTaxableText, /No sales tax was applied\./);
  assert.doesNotMatch(nonTaxableText, /Sales tax is included where it applies\./);

  // 2. Known 0% tax rate -> No sales tax was applied (distinct from missing null).
  let zeroRateDraft: EstimateDraft = deriveDraft(proposalTestTemplate, 'SYN-TAX-ZERO');
  zeroRateDraft = applyEstimateEdit(zeroRateDraft, { kind: 'taxRate', value: 0 });
  zeroRateDraft = setQuantity(zeroRateDraft, 'exterior-doors', 1);
  const zeroRatePaper = proposalPaper({
    packet: buildPacket(buildProposalTestSnapshot(zeroRateDraft), 1, proposalTestTemplate),
    business: syntheticProposalBusiness,
    date: '2026-12-02',
    mode: 'accepted',
    requireAcceptedReady: true,
  });
  assert.equal(zeroRatePaper.model.total.taxNote, 'No sales tax was applied.');

  // 3. Missing tax rate (null) on all non-taxable items -> explicitly notes tax rate not set yet (not conflated with 0%).
  let nullRateNonTaxDraft: EstimateDraft = deriveDraft(proposalTestTemplate, 'SYN-TAX-NULL-NONTAX');
  nullRateNonTaxDraft = setQuantity(nullRateNonTaxDraft, 'exterior-doors', 1);
  for (const line of nullRateNonTaxDraft.lines) {
    nullRateNonTaxDraft = applyEstimateEdit(nullRateNonTaxDraft, { kind: 'putLine', entry: { lineId: line.lineId, taxable: false } });
  }
  const nullRateNonTaxPaper = proposalPaper({
    packet: buildPacket(buildProposalTestSnapshot(nullRateNonTaxDraft), 1, proposalTestTemplate),
    business: syntheticProposalBusiness,
    date: '2026-12-02',
  });
  assert.equal(nullRateNonTaxPaper.model.total.taxNote, 'Sales tax rate is not set yet; no sales tax was applied.');

  // 4. Positive tax rate (8.25%) where ONLY a pending grouped item has a taxable child while displayed priced item is non-taxable -> No sales tax was applied.
  let hiddenTaxDraft: EstimateDraft = deriveDraft(proposalTestTemplate, 'SYN-TAX-HIDDEN-PENDING');
  hiddenTaxDraft = applyEstimateEdit(hiddenTaxDraft, { kind: 'taxRate', value: 825 });
  hiddenTaxDraft = setQuantity(hiddenTaxDraft, 'exterior-doors', 1);
  hiddenTaxDraft = applyEstimateEdit(hiddenTaxDraft, { kind: 'putItem', entry: { itemId: 'framing', grouped: true } });
  hiddenTaxDraft = applyEstimateEdit(hiddenTaxDraft, {
    kind: 'putLine',
    entry: { lineId: 'framing-missing', itemId: 'framing', name: 'Pending part', unit: 'lot', quantityThousandths: null, unitCostCents: 10_000, markupBps: 0, taxable: true },
  });
  for (const line of hiddenTaxDraft.lines) {
    if (line.itemId !== 'framing') {
      hiddenTaxDraft = applyEstimateEdit(hiddenTaxDraft, { kind: 'putLine', entry: { lineId: line.lineId, taxable: false } });
    }
  }
  const hiddenTaxPacket = buildPacket(buildProposalTestSnapshot(hiddenTaxDraft), 1, proposalTestTemplate);
  assert.ok((hiddenTaxPacket.amounts.taxCents ?? 0) > 0, 'packet amounts include hidden tax from pending grouped item');
  const hiddenTaxPaper = proposalPaper({ packet: hiddenTaxPacket, business: syntheticProposalBusiness, date: '2026-12-02' });
  assert.equal(hiddenTaxPaper.preliminary, true);
  assert.equal(hiddenTaxPaper.model.total.taxNote, 'No sales tax was applied.');
});
