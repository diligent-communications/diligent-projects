import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  costPlusContractInput,
  draftMissingSetupContractInput,
  estimateDerivedContractInput,
  fixedPriceContractInput,
  longContractInput,
  makeCostPlusContractPaper,
  makeFixedPriceContractPaper,
  renderContractFixturePdf,
  syntheticAcceptedProposal,
  syntheticAllowances,
  syntheticContractBusiness,
  syntheticContractWording,
} from '../../checks/contract-paper-fixture.ts';
import { workedDrawPaper } from '../../checks/draw-paper-fixture.ts';
import { make, makeGolden, sampleBusiness } from '../../checks/paper-fixture.ts';
import { contractPaper, contractPaperFileName, contractPaperReadiness } from './contract-paper.ts';
import { drawPaper } from './draw-paper.ts';
import { framePaper, type PaperCommand } from './paper-frame.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
let vite: ViteDevServer;

before(async () => {
  vite = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
});

after(async () => {
  await vite?.close();
});

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const source = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const words = (page: readonly PaperCommand[]) => page.filter((command) => command.kind === 'text');
const pageText = (page: readonly PaperCommand[]) => words(page).map(({ value }) => value).join('\n');

function pdfStreams(bytes: Uint8Array): string[] {
  return [...source(bytes).matchAll(/\d+ 0 obj\s*<<\s*\/Length \d+\s*>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map((match) => match[1]!)
    .filter((stream) => stream.includes(' Tj'));
}

test('fixed-price agreement matches approved section order, typography, plain pricing, notices, and continuous numbering', () => {
  const paper = makeFixedPriceContractPaper();
  const framed = framePaper(paper);
  assert.equal(framed.width, 612);
  assert.equal(framed.height, 792);
  assert.equal(framed.pages.length, 5);
  assert.equal(paper.mark, undefined);

  const texts = framed.pages.map(pageText);
  // Page 1: Cover agreement with plain pricing and included allowances
  assert.match(texts[0]!, /Sample Builder Co\.\n9 Sample Road, Sampletown, WA/);
  assert.match(texts[0]!, /Construction agreement\nCedar Lane addition \/ Fixed price with allowances/);
  assert.match(texts[0]!, /Owners\nJordan and Alex Sample\nProject site\n100 Sample Lane, Sampletown, WA/);
  assert.match(texts[0]!, /Accepted proposal\nDecember 2, 2026 \/ attached at the end/);
  assert.match(texts[0]!, /What we’re building[\s\S]*Fixed scope\n\$61,660\.00\nAllowance budgets included below\n\$7,100\.00\nStarting contract price\n\$68,760\.00/);
  assert.match(texts[0]!, /Allowances in your price[\s\S]*Tile\n\$3,200\.00\nTile material for the bath floor and shower walls/);
  assert.match(texts[0]!, /Plumbing fixtures\n\$2,400\.00[\s\S]*Lighting fixtures\n\$1,500\.00/);
  assert.match(texts[0]!, /Included budgets reflect cost plus agreed markup and applicable tax\. Actual allowance cost is priced on the same\s+basis; a lower cost is credited in full and a higher cost is charged in full\./);
  assert.match(texts[0]!, /Agreement \/ 1 of 5$/);
  // Approved cover uses plain headings and rows, never dashboard cards or progress bars.
  assert.equal(framed.pages[0]!.filter((command) => command.kind === 'box' || command.kind === 'fill').length, 0);

  // Serif titles and subheadings on page 1
  const serifValues = words(framed.pages[0]!).filter((command) => command.face === 'serif').map((command) => command.value);
  assert.deepEqual(serifValues, ['Construction agreement', 'What we’re building', 'Allowances in your price']);

  // Page 2: Terms and signatures with optional additional owner
  assert.match(texts[1]!, /Terms and signatures\nCedar Lane addition/);
  assert.match(texts[1]!, /Synthetic Fixture Terms/);
  assert.match(texts[1]!, /Signatures\nOwner\nDate\nJordan and Alex Sample\nAdditional owner, if applicable\nDate\nContractor\nDate\nSample Builder Co\. · Avery Sample, Owner/);
  assert.match(texts[1]!, /Terms and signatures \/ 2 of 5$/);

  // Page 3: Conspicuous Construction defect notice (RCW 64.50.050)
  assert.match(texts[2]!, /Construction defect notice\nRCW 64\.50\.050/);
  assert.match(texts[2]!, /SYNTHETIC PLACEHOLDER TEXT ONLY/);
  assert.match(texts[2]!, /Construction defect notice \/ 3 of 5$/);
  const defectBodyWords = words(framed.pages[2]!).filter((command) => command.value.includes('SYNTHETIC') || command.value.includes('CONSPICUOUS'));
  assert.ok(defectBodyWords.length > 0 && defectBodyWords.every((command) => command.face === 'bold' && command.size >= 11));
  assert.ok(framed.pages[2]!.some((command) => command.kind === 'box' && command.ink === 'dark'));

  // Page 4: Separate Notice to Customer (RCW 18.27.114) with registration fields and receipt signature
  assert.match(texts[3]!, /Notice to Customer\nContractor registration disclosure \/ RCW 18\.27\.114/);
  assert.match(texts[3]!, /Contractor registration number\nSYNBLDR\*001AB/);
  assert.match(texts[3]!, /Registration expiration date\nDecember 31, 2027/);
  assert.match(texts[3]!, /Bond or deposit amount\n\$30,000\.00/);
  assert.match(texts[3]!, /I have received a copy of this disclosure statement\.\nCustomer signature\nDate/);
  assert.match(texts[3]!, /Notice to Customer \/ 4 of 5$/);

  // Page 5: Attached accepted proposal numbered continuously
  assert.match(texts[4]!, /Accepted proposal\nCedar Lane addition \/ December 2, 2026/);
  assert.match(texts[4]!, /Scope and specifications[\s\S]*Pricing[\s\S]*Starting contract price\n\$68,760\.00[\s\S]*Exclusions and owner responsibilities/);
  assert.match(texts[4]!, /Accepted proposal \/ 5 of 5$/);

  // PDF output: US Letter, Times-Roman + Helvetica, grayscale only, deterministic repeat bytes
  const bytes = renderContractFixturePdf(paper);
  const raw = source(bytes);
  assert.equal(raw.match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, 5);
  assert.match(raw, /\/BaseFont \/Times-Roman/);
  assert.match(raw, /\/BaseFont \/Helvetica/);
  assert.doesNotMatch(raw, /\/ColorSpace \/Device(?:RGB|CMYK)\b/);
  for (const stream of pdfStreams(bytes)) {
    assert.doesNotMatch(stream, /\s(?:rg|RG|k|K|cs|CS|scn?|SCN?)$/m);
    assert.ok(!stream.includes('\x00'), 'PDF stream must use WinAnsi encoding without UTF-16 fallback');
  }
  assert.equal(sha(renderContractFixturePdf(paper)), sha(bytes));
  assert.equal(contractPaperFileName('SYN-CEDAR-203'), 'contract-SYN-CEDAR-203.pdf');
});

test('fixed-price without allowances, optional additional owner omission, and siteLabel default project name work cleanly', () => {
  const base = fixedPriceContractInput();
  const paper = contractPaper({
    ...base,
    project: {
      ...base.project,
      projectName: '',
      includeAdditionalOwner: false,
    },
    pricing: {
      kind: 'fixed_price',
      fixedScopeCents: 6_166_000,
      startingContractPriceCents: 6_166_000,
      allowances: [],
    },
    attachedProposal: syntheticAcceptedProposal({ projectName: base.project.siteLabel, fixedScopeCents: 6_166_000, allowances: [] }),
  });
  const texts = framePaper(paper).pages.map(pageText);
  assert.equal(texts.length, 5);
  assert.match(texts[0]!, /Construction agreement\n100 Sample Lane, Sampletown, WA \/ Fixed price\n/);
  assert.doesNotMatch(texts[0]!, /Fixed price with allowances|Allowance budgets included below/);
  assert.match(texts[0]!, /Fixed scope\n\$61,660\.00\nStarting contract price\n\$61,660\.00/);
  assert.match(texts[0]!, /No allowances are included in this agreement\./);
  assert.doesNotMatch(texts[1]!, /Additional owner, if applicable/);
});

test('allowance basis reconciliation matches projectLine output and rejects mismatched or wrong-basis budgets', () => {
  const derived = estimateDerivedContractInput();
  assert.equal(derived.pricing.kind, 'fixed_price');
  // $2,000 raw + 20% MU = $2,400; + 8.25% tax = $2,598.00
  assert.equal(derived.pricing.allowances[0]!.includedBudgetCents, 259_800);
  // $1,500 raw + 20% MU = $1,800; + 8.25% tax = $1,948.50
  assert.equal(derived.pricing.allowances[1]!.includedBudgetCents, 194_850);
  const paper = contractPaper(derived);
  const cover = pageText(framePaper(paper).pages[0]!);
  assert.match(cover, /Allowance budgets included below\n\$4,546\.50/);
  assert.match(cover, /Tile\n\$2,598\.00/);
  assert.match(cover, /Plumbing fixtures\n\$1,948\.50/);

  // Reject raw-cost allowance budgets passed under a tax-and-markup-inclusive starting price
  assert.throws(
    () => contractPaper(fixedPriceContractInput({
      pricing: {
        kind: 'fixed_price',
        fixedScopeCents: 6_166_000,
        startingContractPriceCents: 6_876_000,
        allowances: [
          { ...syntheticAllowances[0]!, includedBudgetCents: 200_000 },
          syntheticAllowances[1]!,
          syntheticAllowances[2]!,
        ],
      },
    })),
    /equal the starting contract price on the same pricing basis/,
  );

  // Reject invalid pricing basis
  assert.throws(
    () => contractPaper(fixedPriceContractInput({
      pricing: {
        kind: 'fixed_price',
        fixedScopeCents: 6_166_000,
        startingContractPriceCents: 6_876_000,
        allowances: [
          // @ts-expect-error raw_cost is not an accepted starting-price basis
          { ...syntheticAllowances[0]!, pricingBasis: 'raw_cost' },
          syntheticAllowances[1]!,
          syntheticAllowances[2]!,
        ],
      },
    })),
    /cost_plus_markup_and_tax basis/,
  );
});

test('cost-plus agreement renders separate cover, never portrays planning estimate as fixed price, and keeps notices + proposal', () => {
  const paper = makeCostPlusContractPaper();
  const framed = framePaper(paper);
  assert.equal(framed.pages.length, 5);
  assert.equal(paper.mark, undefined);

  const texts = framed.pages.map(pageText);
  assert.match(texts[0]!, /Cost-plus agreement\nCedar Lane addition/);
  assert.match(texts[0]!, /How this job is priced/);
  assert.match(texts[0]!, /Planning estimate\n\$68,760\.00 \(planning estimate only, not a fixed price\)/);
  assert.match(texts[0]!, /Agreed contractor fee\n18%/);
  assert.match(texts[0]!, /Costs covered by this agreement\nSee the attached accepted proposal and contract terms for covered costs\./);
  assert.match(texts[0]!, /What goes with this agreement/);
  assert.doesNotMatch(texts[0]!, /Starting contract price|Allowances in your price|Fixed price/);
  assert.match(texts[0]!, /Agreement \/ 1 of 5$/);
  assert.match(texts[1]!, /Terms and signatures \/ 2 of 5$/);
  assert.match(texts[2]!, /Construction defect notice \/ 3 of 5$/);
  assert.match(texts[3]!, /Notice to Customer \/ 4 of 5$/);
  assert.match(texts[4]!, /Accepted proposal \/ 5 of 5$/);

  // Custom fee label (e.g. mixed line markups) and omitted planning estimate
  const variableFee = contractPaper(costPlusContractInput({
    pricing: {
      kind: 'cost_plus',
      planningEstimateCents: null,
      agreedFeeLabel: 'Per attached proposal',
    },
  }));
  const cover = pageText(framePaper(variableFee).pages[0]!);
  assert.match(cover, /Planning estimate\nNot stated \(not a fixed price\)/);
  assert.match(cover, /Agreed contractor fee\nPer attached proposal/);

  const bytes = renderContractFixturePdf(paper);
  assert.equal(source(bytes).match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, 5);
});

test('long terms, many allowances, multi-page notices, and multi-page proposals paginate cleanly with intact signatures and continuous numbering', () => {
  const input = longContractInput();
  const paper = contractPaper(input);
  const framed = framePaper(paper);
  const total = framed.pages.length;
  assert.ok(total >= 12, `Expected multi-page long packet, got ${total} pages`);

  const texts = framed.pages.map(pageText);
  // Every page has continuous overall numbering 1 of N .. N of N and never overlaps footer rule (y=740)
  for (const [index, page] of framed.pages.entries()) {
    const text = texts[index]!;
    assert.match(text, new RegExp(`\\/ ${index + 1} of ${total}$`), `Page ${index + 1} footer`);
    const bodyText = words(page).filter((command) => command.y < 740);
    for (const command of bodyText) {
      assert.ok(command.y <= 730, `Page ${index + 1} text "${command.value}" collided with footer at y=${command.y}`);
    }
  }

  // Continuation headings appear across overflowed cover, terms, customer notice, and proposal
  assert.ok(texts.some((t) => t.includes('Construction agreement (continued)')), 'cover continuation');
  assert.ok(texts.some((t) => t.includes('Terms and signatures (continued)')), 'terms continuation');
  assert.ok(texts.some((t) => t.includes('Notice to Customer (continued)')), 'customer notice continuation');
  assert.ok(texts.some((t) => t.includes('Accepted proposal (continued)')), 'proposal continuation');

  // All 44 synthetic clauses are present in full (zero clipping)
  const joined = texts.join('\n');
  assert.match(joined, /1\. Synthetic Agreement Clause 1/);
  assert.match(joined, /44\. Synthetic Agreement Clause 44/);

  // Main signatures block stays together on one page
  const sigPage = texts.find((t) => t.includes('Additional owner, if applicable'));
  assert.ok(sigPage);
  assert.match(sigPage, /Signatures[\s\S]*Owner[\s\S]*Additional owner, if applicable[\s\S]*Contractor/);

  // Notice to Customer receipt statement and signature stay together on one page
  const receiptPage = texts.find((t) => t.includes('Customer signature'));
  assert.ok(receiptPage);
  assert.match(receiptPage, /I have received a copy of this disclosure statement\.[\s\S]*Customer signature[\s\S]*Date/);

  // Table-pages attached proposal also participates in continuous numbering without mutating input proposal
  const proposalWithTable = syntheticAcceptedProposal({ includeTableSection: true });
  const beforeProposal = JSON.stringify(proposalWithTable);
  const composed = contractPaper(fixedPriceContractInput({ attachedProposal: proposalWithTable }));
  const composedTexts = framePaper(composed).pages.map(pageText);
  assert.equal(composedTexts.length, 6);
  assert.match(composedTexts[4]!, /Accepted proposal \/ 5 of 6$/);
  assert.match(composedTexts[5]!, /Accepted proposal \/ 6 of 6$/);
  assert.doesNotMatch(composedTexts[5]!, /Page 1 of 1/);
  assert.equal(JSON.stringify(proposalWithTable), beforeProposal);

  const bytes = renderContractFixturePdf(paper);
  assert.equal(source(bytes).match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, total);
});

test('draft, missing setup, and sample wording are never presented as customer-ready', () => {
  const draftInput = draftMissingSetupContractInput();
  const readiness = contractPaperReadiness(draftInput);
  assert.equal(readiness.customerReady, false);
  assert.equal(readiness.draft, true);
  assert.equal(readiness.sample, false);
  assert.ok(readiness.issues.length >= 7);

  assert.throws(
    () => contractPaper({ ...draftInput, requireCustomerReady: true }),
    /Contract paper is not customer-ready/,
  );

  const draftPaper = contractPaper(draftInput);
  assert.equal(draftPaper.mark, 'DRAFT');
  const draftFramed = framePaper(draftPaper);
  const draftTexts = draftFramed.pages.map(pageText);
  assert.ok(draftTexts.every((t) => t.startsWith('DRAFT\n')));
  assert.match(draftTexts[0]!, /DRAFT — NOT FOR SIGNATURE/);
  assert.match(draftTexts[0]!, /Draft preview — complete setup before customer use/);
  assert.match(draftTexts[0]!, /Contract terms are not loaded/);
  assert.match(draftTexts[0]!, /Contractor registration number is missing/);
  assert.match(draftTexts[0]!, /Accepted proposal is not attached/);
  assert.ok(draftTexts.some((t) => /Contract terms not loaded[\s\S]*NOT FOR SIGNATURE/.test(t)));
  assert.ok(draftTexts.some((t) => /Construction defect notice not loaded/.test(t)));
  assert.ok(draftTexts.some((t) => /Notice to Customer wording not loaded[\s\S]*NOT FOR SIGNATURE/.test(t)));

  // Watermark appears before readable text in every PDF page stream, and all strings use WinAnsi encoding (no UTF-16BE fallback)
  const draftPdf = renderContractFixturePdf(draftPaper);
  for (const stream of pdfStreams(draftPdf)) {
    const markAt = stream.indexOf('(DRAFT) Tj');
    assert.ok(markAt >= 0);
    assert.ok(markAt < stream.indexOf('(Sample Builder Co.) Tj'));
    assert.ok(!stream.includes('\x00'), 'Draft PDF stream must use WinAnsi encoding without UTF-16 fallback');
  }

  // Sample wording marks packet SAMPLE even when accepted date and registration are present
  const sampleInput = fixedPriceContractInput({
    business: syntheticContractBusiness,
    wording: {
      ...syntheticContractWording,
      defectNotice: { ...syntheticContractWording.defectNotice, sample: true },
    },
  });
  const sampleReadiness = contractPaperReadiness(sampleInput);
  assert.equal(sampleReadiness.customerReady, false);
  assert.equal(sampleReadiness.sample, true);
  const samplePaper = contractPaper(sampleInput);
  assert.equal(samplePaper.mark, 'SAMPLE');
  assert.match(pageText(framePaper(samplePaper).pages[0]!), /Sample wording preview — not customer-ready/);
});

test('PaperPreview renders contract pages as SVG with serif titles and continuous page numbers', async () => {
  const { PaperPreview } = await vite.ssrLoadModule('/src/documents/PaperPreview.tsx') as typeof import('./PaperPreview.tsx');
  const paper = makeFixedPriceContractPaper();
  const html = renderToStaticMarkup(createElement(PaperPreview, { paper, logoUrl: null }));
  assert.equal(html.match(/<svg /g)?.length, 5);
  assert.match(html, /font-family="Times, &#x27;Times New Roman&#x27;, Georgia, serif"[^>]*>Construction agreement<\/text>/);
  assert.match(html, /Agreement \/ 1 of 5/);
  assert.match(html, /Accepted proposal \/ 5 of 5/);
  assert.match(html, /SYNBLDR\*001AB/);
});

test('default letterhead-check and Draw packet PDF bytes remain unchanged', () => {
  assert.equal(sha(makeGolden()), '5593748940ee854e7cd08e1ade32ff59748a36abe2d879b1852f665b949631ee');
  const { second } = workedDrawPaper();
  const drawBytes = make(drawPaper(second, sampleBusiness));
  assert.equal(source(drawBytes).match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, 3);
  assert.doesNotMatch(source(drawBytes), /\/BaseFont \/Times-Roman/);
});
