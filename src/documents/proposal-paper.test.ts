import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  longProposalInput,
  makeLongProposalPaper,
  makeOrdinaryProposalPaper,
  makePreliminaryProposalPaper,
  ordinaryProposalInput,
  preliminaryProposalInput,
  renderProposalFixturePdf,
  templateOnlyMinimalProposalInput,
} from '../../checks/proposal-paper-fixture.ts';
import type { Packet } from '../jobs/packet.ts';
import type { PaperCommand } from './paper-frame.ts';
import {
  frameProposalPaper,
  proposalPaper,
  proposalPaperFileName,
  proposalPaperLayout,
  proposalPaperReadiness,
} from './proposal-paper.ts';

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
