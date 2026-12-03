import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { jsPDF } from 'jspdf';
import { createServer, type ViteDevServer } from 'vite';
import {
  makeCostPlusContractPaper,
  makeFixedPriceContractPaper,
  renderContractFixturePdf,
  syntheticContractBusiness,
  syntheticContractWording,
  syntheticLongWording,
} from '../../checks/contract-paper-fixture.ts';
import { makeGolden } from '../../checks/paper-fixture.ts';
import { drawsStoreFor } from '../../server/draws-store.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import type { Business } from '../billing/model.ts';
import { estimatePacketDigest } from '../jobs/packet.ts';
import {
  composeContractPacket,
  ContractCompositionError,
  contractPacketFileName,
  contractPacketIdentity,
  contractPacketLayout,
  contractPacketReadiness,
  contractPacketTextMode,
  frameContractPacket,
  renderContractPacket,
  type AcceptedContractSource,
  type ContractPacketDocument,
} from './contract-packet.ts';
import { contractPaperLayout } from './contract-paper.ts';
import { paperFallbackFaces, type PaperCommand } from './paper-frame.ts';
import type { PaperFile, PaperLogo } from './paper.ts';
import { paperFallbackFonts, UnsupportedPaperText, type PaperFallbackFont } from './paper-text.ts';
import {
  frameProposalPaper,
  proposalPaper,
  proposalPaperIdentity,
  proposalTextMode,
  renderProposalPaper,
  type ProposalPaperDocument,
} from './proposal-paper.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const scriptFont = readFileSync(new URL('./fonts/AlexBrush-Regular.ttf', import.meta.url));
const readFallbackFont = (id: PaperFallbackFont) =>
  new Uint8Array(readFileSync(new URL(`./fonts/${paperFallbackFonts[id].file}`, import.meta.url)));

const png1x1A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const png1x1B = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const logoA: PaperLogo = { mediaType: 'image/png', width: 1, height: 1, bytesBase64: png1x1A };
const logoB: PaperLogo = { mediaType: 'image/png', width: 1, height: 1, bytesBase64: png1x1B };

const actor = { kind: 'agent', label: 'Synthetic contract composition test' } as const;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const textCommands = (page: readonly PaperCommand[]) => page.filter((cmd) => cmd.kind === 'text');
const pageText = (page: readonly PaperCommand[]) => textCommands(page).map((cmd) => cmd.value).join('\n');

function pdfStreams(bytes: Uint8Array): string[] {
  return [...latin1(bytes).matchAll(/\d+ 0 obj\s*<<\s*\/Length \d+\s*>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map((match) => match[1]!)
    .filter((stream) => stream.includes(' Tj'));
}

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) {
    assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  }
  return answer.result as T;
}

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

type AcceptedFixtureOptions = {
  jobId?: string;
  customerName?: string;
  siteLabel?: string;
  overview?: string;
  business?: Partial<Business>;
  pricing?: 'fixed_price' | 'cost_plus';
  costPlusLineIds?: string[];
  includeAllowances?: boolean;
  allowanceCount?: number;
  extraScopeItems?: number;
  uniformMarkupBps?: number;
  varyingSecondLineMarkupBps?: number;
  contingencyCents?: number | null;
  includeSchedule?: boolean;
  includeLogo?: boolean;
  acceptedAt?: string;
  today?: string;
  taxRateBps?: number;
};

type AcceptedFixtureResult = {
  directory: string;
  store: ReturnType<typeof createJobStore>;
  jobId: string;
  accepted: AcceptedContractSource;
  proposal: ProposalPaperDocument;
  standaloneProposalFile: PaperFile & { preview?: ProposalPaperDocument };
  standaloneProposalBytes: Uint8Array;
  standaloneProposalSha: string;
  call: (name: string, input?: Record<string, unknown>) => OperationAnswer;
};

function createAcceptedSyntheticJob(t: TestContext, options: AcceptedFixtureOptions = {}): AcceptedFixtureResult {
  const {
    jobId = 'SYN-CONTRACT-203',
    customerName = 'Jordan and Alex Sample',
    siteLabel = '100 Sample Lane, Sampletown, WA',
    overview = 'Build the addition and finish the new bath as described in the attached proposal.',
    business = syntheticContractBusiness,
    pricing = 'fixed_price',
    costPlusLineIds,
    includeAllowances = pricing === 'fixed_price',
    allowanceCount = 3,
    extraScopeItems = 0,
    uniformMarkupBps = pricing === 'cost_plus' ? 1800 : 2000,
    varyingSecondLineMarkupBps,
    contingencyCents = 0,
    includeSchedule = true,
    includeLogo = false,
    acceptedAt = '2026-12-02T20:00:00.000Z',
    today = '2026-12-02',
    taxRateBps = 825,
  } = options;

  const directory = mkdtempSync(join(tmpdir(), 'projects-contract-compose-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => acceptedAt, () => today);

  // Save business settings (notice: no contract terms/notices loaded in wording.json — estimate acceptance stays unblocked!)
  const settingsBusiness: Business = {
    name: business.name ?? syntheticContractBusiness.name,
    address: business.address ?? syntheticContractBusiness.address,
    phone: business.phone ?? syntheticContractBusiness.phone,
    email: business.email ?? syntheticContractBusiness.email,
    website: business.website ?? syntheticContractBusiness.website,
    signerName: business.signerName ?? syntheticContractBusiness.signerName,
    signerTitle: business.signerTitle ?? syntheticContractBusiness.signerTitle,
    contractorRegistrationNumber: business.contractorRegistrationNumber ?? null,
    contractorRegistrationExpirationDate: business.contractorRegistrationExpirationDate ?? null,
    contractorBondOrDepositCents: business.contractorBondOrDepositCents ?? null,
  };
  let billingRev = ok<{ revision: number }>(
    call('billing.update_settings', { baseRevision: 1, requestId: 'biz-setup', business: settingsBusiness }),
  ).revision;
  if (includeLogo) {
    billingRev = ok<{ revision: number }>(
      call('billing.set_logo', {
        baseRevision: billingRev,
        requestId: 'biz-logo',
        documentBase64: png1x1A,
        document: { fileName: 'sample-logo.png', mediaType: 'image/png' },
      }),
    ).revision;
  }

  ok(call('job.create', { jobId, customerName, siteLabel }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'est-start' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_default_markup', { jobId, baseRevision: rev, requestId: 'est-mu', markupBps: uniformMarkupBps })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'est-tax', taxRateBps })).revision;

  const est = ok<{
    categories: Array<{ categoryId: string }>;
    rows: Array<{ kind: string; lineId?: string; itemId?: string }>;
  }>(call('estimate.read', { jobId }));
  const categoryId = est.categories[0]!.categoryId;
  const lineRows = est.rows.filter((row): row is { kind: 'line'; lineId: string } => row.kind === 'line' && typeof row.lineId === 'string');

  for (const [index, row] of lineRows.entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', {
      jobId,
      baseRevision: rev,
      requestId: `qty-${index}`,
      lineId: row.lineId,
      quantity: 1,
    })).revision;
    if (pricing === 'cost_plus') {
      const lineMarkup = index === 1 && varyingSecondLineMarkupBps !== undefined ? varyingSecondLineMarkupBps : uniformMarkupBps;
      rev = ok<{ revision: number }>(call('estimate.put_line', {
        jobId,
        baseRevision: rev,
        requestId: `mu-line-${index}`,
        lineId: row.lineId,
        markupBps: lineMarkup,
      })).revision;
    }
  }

  if (includeAllowances) {
    const allowanceDefs = [
      { id: 'allow-tile', code: '0930', name: 'Tile', spec: 'Tile material for the bath floor and shower walls', costCents: 200_000 },
      { id: 'allow-plumbing', code: '0931', name: 'Plumbing fixtures', spec: 'Faucets, shower trim and bath fixtures', costCents: 150_000 },
      { id: 'allow-lighting', code: '0932', name: 'Lighting fixtures', spec: 'Decorative fixtures for the rooms in scope', costCents: 100_000 },
    ];
    for (let i = 0; i < allowanceCount; i += 1) {
      const def = allowanceDefs[i] ?? {
        id: `allow-extra-${i + 1}`,
        code: `09${30 + i}`,
        name: `Synthetic allowance category ${i + 1}`,
        spec: `Fixture allowance ${i + 1} included on the cost + markup + tax basis`,
        costCents: 80_000 + i * 10_000,
      };
      rev = ok<{ revision: number }>(call('estimate.put_item', {
        jobId,
        baseRevision: rev,
        requestId: `allow-item-${i}`,
        itemId: def.id,
        categoryId,
        code: def.code,
        name: def.name,
        allowance: true,
        specification: def.spec,
      })).revision;
      rev = ok<{ revision: number }>(call('estimate.put_line', {
        jobId,
        baseRevision: rev,
        requestId: `allow-line-${i}`,
        lineId: `${def.id}-line`,
        itemId: def.id,
        name: `${def.name} material`,
        unit: 'lot',
        quantityThousandths: 1000,
        unitCostCents: def.costCents,
        markupBps: null,
        taxable: true,
      })).revision;
    }
  }

  for (let i = 0; i < extraScopeItems; i += 1) {
    const itemId = `extra-scope-${i + 1}`;
    rev = ok<{ revision: number }>(call('estimate.put_item', {
      jobId,
      baseRevision: rev,
      requestId: `extra-item-${i}`,
      itemId,
      categoryId,
      code: `08${String(10 + i).padStart(2, '0')}`,
      name: `Synthetic finish package ${i + 1}`,
      specification: `Install synthetic finish assembly ${i + 1} across interior rooms with full trim alignment, subfloor leveling, and final protective sealing prior to owner walkthrough.`,
    })).revision;
    rev = ok<{ revision: number }>(call('estimate.put_line', {
      jobId,
      baseRevision: rev,
      requestId: `extra-line-${i}`,
      lineId: `${itemId}-line`,
      itemId,
      name: `Finish labor ${i + 1}`,
      unit: 'lot',
      quantityThousandths: 1000,
      unitCostCents: 45_000 + i * 5_000,
      markupBps: null,
      taxable: true,
    })).revision;
  }

  rev = ok<{ revision: number }>(call('proposal.set_overview', {
    jobId,
    baseRevision: rev,
    requestId: 'prop-ov',
    overview,
  })).revision;
  rev = ok<{ revision: number }>(call('proposal.put_row', {
    jobId,
    baseRevision: rev,
    requestId: 'prop-excl',
    list: 'exclusions',
    rowId: 'excl-1',
    text: 'Landscaping and exterior irrigation',
    costCents: 150_000,
  })).revision;
  rev = ok<{ revision: number }>(call('proposal.put_row', {
    jobId,
    baseRevision: rev,
    requestId: 'prop-furn',
    list: 'customer_furnished',
    rowId: 'furn-1',
    text: 'Owner provides freestanding bath mirror prior to trim installation.',
  })).revision;

  if (includeSchedule) {
    ok(call('schedule.start', { jobId, templateId: 'house-build-starter', anchorDate: '2027-01-11', requestId: 'sched-1' }));
  }

  const acceptInput: Record<string, unknown> = {
    jobId,
    requestId: 'accept-1',
    pricing,
    contingencyCents,
    ...(costPlusLineIds ? { costPlus: { lineIds: costPlusLineIds } } : {}),
  };
  ok(call('estimate.accept', acceptInput));

  const book = drawsStoreFor(store).read(jobId)?.book;
  assert.ok(book?.acceptedPackets?.length, 'Expected committed acceptedPackets entry');
  const accepted = book.acceptedPackets.at(-1)! as AcceptedContractSource;

  const standaloneProposalFile = ok<PaperFile & { preview?: ProposalPaperDocument }>(
    call('paper.estimate', { jobId, preview: true }),
  );
  assert.ok(standaloneProposalFile.preview, 'Expected frozen kept proposal preview');
  const standaloneProposalBytes = new Uint8Array(Buffer.from(standaloneProposalFile.bytesBase64, 'base64'));
  const standaloneProposalSha = sha(standaloneProposalBytes);
  assert.equal(standaloneProposalSha, standaloneProposalFile.sha256);

  return {
    directory,
    store,
    jobId,
    accepted,
    proposal: standaloneProposalFile.preview,
    standaloneProposalFile,
    standaloneProposalBytes,
    standaloneProposalSha,
    call,
  };
}

test('fixed-price acceptance with allowances composes approved contract + real kept Condensed proposal with continuous pages and byte-identical standalone proposal', (t) => {
  const fixture = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-FIXED-203',
    includeAllowances: true,
    allowanceCount: 3,
    includeLogo: true,
  });

  const beforeProposalJson = JSON.stringify(fixture.proposal);
  const beforeAcceptedJson = JSON.stringify(fixture.accepted);

  // Default projectName falls back to siteLabel; editable projectName overrides and freezes cleanly.
  const defaultNamed = composeContractPacket({
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    wording: syntheticContractWording,
    requireCustomerReady: true,
  });
  assert.equal(defaultNamed.subject, '100 Sample Lane, Sampletown, WA');
  assert.equal(defaultNamed.readiness.customerReady, true);
  assert.equal(defaultNamed.mark, undefined);

  const composed = composeContractPacket({
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    projectName: 'Cedar Lane addition',
    wording: {
      ...syntheticContractWording,
      terms: {
        sample: false,
        body: [
          '1. Synthetic Terms for {business} and {customer} at {jobSite}.',
          '2. Accepted on {acceptedDate} (revision {estimateRevision}) for {contractAmount}; Contingency: {contingency}.',
          syntheticContractWording.terms.body,
        ].join('\n\n'),
      },
    },
    requireCustomerReady: true,
  });

  assert.deepEqual(composed.layout, { name: 'contract-composed', version: 1 });
  assert.deepEqual(composed.layout, contractPacketLayout);
  assert.notEqual(composed.layout.name, contractPaperLayout.name);
  assert.deepEqual(composed.contract.layout, contractPaperLayout);
  assert.equal(composed.subject, 'Cedar Lane addition');
  assert.equal(composed.acceptance.jobId, 'SYN-FIXED-203');
  assert.equal(composed.acceptance.pricingKind, 'fixed_price');
  assert.equal(composed.acceptance.acceptedDate, '2026-12-02');
  assert.equal(composed.acceptance.packetDigest, fixture.accepted.packet.digest);

  const textMode = contractPacketTextMode(composed);
  assert.equal(textMode, 'latin-han-core-v1');
  const framed = frameContractPacket(composed, textMode);
  const standaloneFramed = frameProposalPaper(fixture.proposal, proposalTextMode(fixture.proposal));
  const contractCount = framed.pages.length - standaloneFramed.pages.length;
  assert.equal(contractCount, 4);
  assert.ok(standaloneFramed.pages.length >= 1);
  const total = framed.pages.length;

  const texts = framed.pages.map(pageText);
  // Page 1: Fixed-price cover with exact reconciled amounts and included allowances
  assert.match(texts[0]!, /Construction agreement\nCedar Lane addition \/ Fixed price with allowances/);
  assert.match(texts[0]!, /Owners\nJordan and Alex Sample\nProject site\n100 Sample Lane, Sampletown, WA/);
  assert.match(texts[0]!, /Accepted proposal\nDecember 2, 2026 \/ attached at the end/);
  // Verify exact allowance budgets: $2,000 + 20% MU + 8.25% tax = $2,598.00; $1,500 -> $1,948.50; $1,000 -> $1,299.00; total allowances = $5,845.50
  assert.match(texts[0]!, /Allowance budgets included below\n\$5,845\.50/);
  assert.match(texts[0]!, /Tile\n\$2,598\.00/);
  assert.match(texts[0]!, /Plumbing fixtures\n\$1,948\.50/);
  assert.match(texts[0]!, /Lighting fixtures\n\$1,299\.00/);
  assert.match(texts[0]!, new RegExp(`Starting contract price\\n\\${fixture.proposal.model.total.amount.replace(/\./g, '\\.')}`));
  assert.match(texts[0]!, new RegExp(`Agreement \\/ 1 of ${total}$`));

  // Page 2: Terms with expanded placeholders + signatures
  assert.match(texts[1]!, /1\. Synthetic Terms for Sample Builder Co\. and Jordan and Alex Sample at 100 Sample Lane, Sampletown, WA\./);
  assert.match(texts[1]!, /Accepted on 2026-12-02 \(revision \d+\)/);
  assert.match(texts[1]!, /Signatures[\s\S]*Owner[\s\S]*Additional owner, if applicable[\s\S]*Contractor/);
  assert.match(texts[1]!, new RegExp(`Terms and signatures \\/ 2 of ${total}$`));

  // Page 3 & 4: Conspicuous defect notice then Notice to Customer with registration fields
  assert.match(texts[2]!, /Construction defect notice\nRCW 64\.50\.050/);
  assert.match(texts[2]!, new RegExp(`Construction defect notice \\/ 3 of ${total}$`));
  assert.match(texts[3]!, /Notice to Customer\nContractor registration disclosure \/ RCW 18\.27\.114/);
  assert.match(texts[3]!, /Contractor registration number\nSYNBLDR\*001AB/);
  assert.match(texts[3]!, /Registration expiration date\nDecember 31, 2027/);
  assert.match(texts[3]!, /Bond or deposit amount\n\$30,000\.00/);
  assert.match(texts[3]!, new RegExp(`Notice to Customer \\/ 4 of ${total}$`));

  // Appended proposal pages: every command EXCEPT the trailing page number is 100% identical to standalone!
  for (let i = 0; i < standaloneFramed.pages.length; i += 1) {
    const appended: readonly PaperCommand[] = framed.pages[contractCount + i]!;
    const original: readonly PaperCommand[] = standaloneFramed.pages[i]!;
    assert.equal(appended.length, original.length);
    assert.deepEqual(appended.slice(0, -1), original.slice(0, -1), `Appended proposal page ${i + 1} content/wrapping/breaks must stay identical`);
    const footer = appended.at(-1)!;
    assert.equal(footer.kind, 'text');
    assert.equal(footer.value, `Accepted proposal / ${contractCount + i + 1} of ${total}`);
    assert.doesNotMatch(texts[contractCount + i]!, /Page \d+ of \d+/);
  }

  // No clipping across all pages (contract footer rule at y=740, proposal footer rule at y=762)
  for (let i = 0; i < contractCount; i += 1) {
    for (const cmd of textCommands(framed.pages[i]!)) {
      if (cmd.y >= 740) continue;
      assert.ok(cmd.y <= 730, `Contract page ${i + 1} text "${cmd.value}" collided with footer at y=${cmd.y}`);
    }
  }
  for (let i = 0; i < standaloneFramed.pages.length; i += 1) {
    for (const cmd of textCommands(framed.pages[contractCount + i]!)) {
      if (cmd.y >= 762) continue;
      assert.ok(cmd.y < 760, `Proposal page ${i + 1} text "${cmd.value}" collided with footer at y=${cmd.y}`);
    }
  }

  // Deterministic PDF output (Times-Roman + Helvetica, grayscale only, zero fallback fonts for WinAnsi)
  let fallbackReads = 0;
  const pdfBytes = renderContractPacket(jsPDF, composed, contractPacketIdentity(composed), scriptFont, {
    textMode,
    readFallbackFont: (id) => {
      fallbackReads += 1;
      return readFallbackFont(id);
    },
  });
  assert.equal(fallbackReads, 0, 'WinAnsi composed contract should not load fallback fonts');
  const raw = latin1(pdfBytes);
  assert.equal(raw.match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, total);
  assert.match(raw, /\/BaseFont \/Times-Roman/);
  assert.match(raw, /\/BaseFont \/Helvetica/);
  assert.doesNotMatch(raw, /\/ColorSpace \/Device(?:RGB|CMYK)\b/);
  for (const stream of pdfStreams(pdfBytes)) {
    assert.doesNotMatch(stream, /\s(?:rg|RG|k|K|cs|CS|scn?|SCN?)$/m);
    assert.ok(!stream.includes('\x00'), 'WinAnsi PDF stream must not fall back to UTF-16');
  }
  assert.equal(
    sha(renderContractPacket(jsPDF, composed, contractPacketIdentity(composed), scriptFont, { textMode, readFallbackFont })),
    sha(pdfBytes),
  );
  assert.equal(contractPacketFileName(fixture.jobId), 'contract-SYN-FIXED-203.pdf');

  // Input immutability and standalone stored proposal PDF remain byte-identical!
  assert.equal(JSON.stringify(fixture.proposal), beforeProposalJson);
  assert.equal(JSON.stringify(fixture.accepted), beforeAcceptedJson);
  const reReadProposal = ok<PaperFile>(fixture.call('paper.estimate', { jobId: fixture.jobId }));
  assert.equal(reReadProposal.sha256, fixture.standaloneProposalSha);
  const reRenderedStandalone = renderProposalPaper(
    jsPDF,
    fixture.proposal,
    proposalPaperIdentity(fixture.proposal),
    scriptFont,
    { textMode: proposalTextMode(fixture.proposal), readFallbackFont },
  );
  assert.equal(sha(reRenderedStandalone), fixture.standaloneProposalSha);
});

test('FramedPaperPreview renders composed contract + kept proposal pages as SVG', async (t) => {
  const fixture = createAcceptedSyntheticJob(t, { jobId: 'SYN-SVG-203' });
  const composed = composeContractPacket({
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    projectName: 'Cedar Lane addition',
    wording: syntheticContractWording,
    requireCustomerReady: true,
  });
  const textMode = contractPacketTextMode(composed);
  const framed = frameContractPacket(composed, textMode);
  const { FramedPaperPreview } = await vite.ssrLoadModule('/src/documents/PaperPreview.tsx') as typeof import('./PaperPreview.tsx');
  const html = renderToStaticMarkup(createElement(FramedPaperPreview, {
    title: composed.title,
    framed,
    logoUrl: null,
    textMode,
  }));
  assert.equal(html.match(/<svg /g)?.length, framed.pages.length);
  assert.match(html, /Construction agreement/);
  assert.match(html, /SYNBLDR\*001AB/);
  assert.match(html, /SPECIFICATIONS/);
  assert.match(html, new RegExp(`Accepted proposal \\/ ${framed.pages.length} of ${framed.pages.length}`));
});

test('cost-plus acceptance uses distinct Cost-Plus cover, recorded agreed fee, and preserves appended kept proposal', (t) => {
  const fixture = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-COSTPLUS-203',
    pricing: 'cost_plus',
    includeAllowances: false,
    uniformMarkupBps: 1850,
  });

  const composed = composeContractPacket({
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    projectName: 'Cedar Lane cost-plus build',
    wording: syntheticContractWording,
    requireCustomerReady: true,
  });
  assert.equal(composed.acceptance.pricingKind, 'cost_plus');
  assert.equal(composed.title, 'Cost-plus agreement');

  const framed = frameContractPacket(composed, contractPacketTextMode(composed));
  const standaloneFramed = frameProposalPaper(fixture.proposal, proposalTextMode(fixture.proposal));
  const contractCount = framed.pages.length - standaloneFramed.pages.length;
  assert.equal(contractCount, 4);
  const total = framed.pages.length;

  const cover = pageText(framed.pages[0]!);
  assert.match(cover, /Cost-plus agreement\nCedar Lane cost-plus build/);
  assert.match(cover, /How this job is priced/);
  assert.match(cover, new RegExp(`Planning estimate\\n\\${fixture.proposal.model.total.amount.replace(/\./g, '\\.')} \\(planning estimate only, not a fixed price\\)`));
  assert.match(cover, /Agreed contractor fee\n18\.5%/);
  assert.match(cover, /Costs covered by this agreement\nSee the attached accepted proposal and contract terms for covered costs\./);
  assert.doesNotMatch(cover, /Starting contract price|Allowances in your price|Fixed price/);
  assert.match(cover, new RegExp(`Agreement \\/ 1 of ${total}$`));

  // Appended proposal matches standalone except continuous page number
  for (let i = 0; i < standaloneFramed.pages.length; i += 1) {
    assert.deepEqual(framed.pages[contractCount + i]!.slice(0, -1), standaloneFramed.pages[i]!.slice(0, -1));
    assert.equal(framed.pages[contractCount + i]!.at(-1)!.kind, 'text');
    assert.equal((framed.pages[contractCount + i]!.at(-1) as Extract<PaperCommand, { kind: 'text' }>).value, `Accepted proposal / ${contractCount + i + 1} of ${total}`);
  }

  const pdfBytes = renderContractPacket(jsPDF, composed, contractPacketIdentity(composed), scriptFont, {
    textMode: contractPacketTextMode(composed),
    readFallbackFont,
  });
  assert.equal(latin1(pdfBytes).match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, total);
  assert.equal(
    sha(renderProposalPaper(jsPDF, fixture.proposal, proposalPaperIdentity(fixture.proposal), scriptFont, {
      textMode: proposalTextMode(fixture.proposal),
      readFallbackFont,
    })),
    fixture.standaloneProposalSha,
  );
});

test('missing terms, notices, and registration stay a readiness state while estimate acceptance stays available; completing setup later unlocks customer-ready contract', (t) => {
  // Acceptance succeeds with zero contract wording and zero registration details.
  const fixture = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-SETUP-LATER',
    business: {
      ...syntheticContractBusiness,
      contractorRegistrationNumber: null,
      contractorRegistrationExpirationDate: null,
      contractorBondOrDepositCents: null,
    },
  });

  const missingInput = {
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: {
      contractorRegistrationNumber: null,
      contractorRegistrationExpirationDate: null,
      contractorBondOrDepositCents: null,
    },
    wording: { terms: null, defectNotice: null, customerNotice: null },
  };
  const readiness = contractPacketReadiness(missingInput);
  assert.equal(readiness.customerReady, false);
  assert.equal(readiness.draft, false);
  assert.equal(readiness.sample, false);
  assert.ok(readiness.issues.some((issue) => /Contract terms are not loaded/.test(issue)));
  assert.ok(readiness.issues.some((issue) => /Construction defect notice/.test(issue)));
  assert.ok(readiness.issues.some((issue) => /Notice to Customer/.test(issue)));
  assert.ok(readiness.issues.some((issue) => /Contractor registration number/.test(issue)));

  assert.throws(
    () => composeContractPacket({ ...missingInput, requireCustomerReady: true }),
    (error: unknown) => error instanceof ContractCompositionError && error.code === 'contract_not_ready',
  );

  // Draft preview succeeds, watermarks EVERY page (including appended proposal) with DRAFT, and keeps continuous numbering.
  const draftComposed = composeContractPacket(missingInput);
  assert.equal(draftComposed.mark, 'DRAFT');
  const draftFramed = frameContractPacket(draftComposed, contractPacketTextMode(draftComposed));
  for (const [index, page] of draftFramed.pages.entries()) {
    const text = pageText(page);
    assert.ok(text.startsWith('DRAFT\n'), `Page ${index + 1} must carry DRAFT watermark first`);
    assert.match(text, new RegExp(`\\/ ${index + 1} of ${draftFramed.pages.length}$`));
  }
  const draftPdf = renderContractPacket(jsPDF, draftComposed, contractPacketIdentity(draftComposed), scriptFont, {
    textMode: contractPacketTextMode(draftComposed),
    readFallbackFont,
  });
  for (const stream of pdfStreams(draftPdf)) {
    assert.ok(stream.indexOf('(DRAFT) Tj') >= 0, 'Every draft PDF page stream must carry DRAFT watermark');
  }

  // Sample wording marks packet SAMPLE and blocks customer-ready keep.
  const sampleInput = {
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    wording: {
      ...syntheticContractWording,
      customerNotice: { ...syntheticContractWording.customerNotice, sample: true },
    },
  };
  assert.equal(contractPacketReadiness(sampleInput).sample, true);
  assert.throws(
    () => composeContractPacket({ ...sampleInput, requireCustomerReady: true }),
    (error: unknown) => error instanceof ContractCompositionError && error.code === 'contract_not_ready',
  );
  const sampleComposed = composeContractPacket(sampleInput);
  assert.equal(sampleComposed.mark, 'SAMPLE');
  assert.ok(frameContractPacket(sampleComposed).pages.every((page) => pageText(page).startsWith('SAMPLE\n')));

  // Completing setup later against the SAME accepted estimate and kept proposal succeeds cleanly!
  const readyComposed = composeContractPacket({
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    projectName: 'Completed Setup Project Name',
    wording: syntheticContractWording,
    requireCustomerReady: true,
  });
  assert.equal(readyComposed.readiness.customerReady, true);
  assert.equal(readyComposed.mark, undefined);
  assert.equal(readyComposed.subject, 'Completed Setup Project Name');
  assert.equal(readyComposed.acceptance.packetDigest, fixture.accepted.packet.digest);
});

test('long terms, many allowances, multi-page notices, and multi-page real Condensed proposal paginate cleanly without clipping', (t) => {
  const fixture = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-LONG-203',
    includeAllowances: true,
    allowanceCount: 10,
    extraScopeItems: 14,
  });

  const composed = composeContractPacket({
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    projectName: 'Cedar Lane long packet',
    wording: syntheticLongWording,
    requireCustomerReady: true,
  });
  const framed = frameContractPacket(composed, contractPacketTextMode(composed));
  const standaloneFramed = frameProposalPaper(fixture.proposal, proposalTextMode(fixture.proposal));
  const contractCount = framed.pages.length - standaloneFramed.pages.length;
  const total = framed.pages.length;

  assert.ok(contractCount >= 9, `Expected long contract sections to span >= 9 pages, got ${contractCount}`);
  assert.ok(standaloneFramed.pages.length >= 3, `Expected multi-page proposal >= 3 pages, got ${standaloneFramed.pages.length}`);

  const texts = framed.pages.map(pageText);
  for (let i = 0; i < total; i += 1) {
    assert.match(texts[i]!, new RegExp(`\\/ ${i + 1} of ${total}$`), `Page ${i + 1} continuous footer`);
    const cutoff = i < contractCount ? 740 : 762;
    const limit = i < contractCount ? 730 : 760;
    for (const cmd of textCommands(framed.pages[i]!)) {
      if (cmd.y >= cutoff) continue;
      assert.ok(cmd.y <= limit, `Page ${i + 1} text "${cmd.value}" collided with footer at y=${cmd.y}`);
    }
  }

  const joined = texts.join('\n');
  assert.match(joined, /1\. Synthetic Agreement Clause 1/);
  assert.match(joined, /44\. Synthetic Agreement Clause 44/);
  assert.ok(texts.some((text) => text.includes('Construction agreement (continued)')));
  assert.ok(texts.some((text) => text.includes('Terms and signatures (continued)')));
  assert.ok(texts.some((text) => text.includes('Notice to Customer (continued)')));

  // Signatures stay intact on one page; Notice to Customer receipt + signature stay intact on one page
  const sigPage = texts.find((text) => text.includes('Additional owner, if applicable'));
  assert.ok(sigPage && /Signatures[\s\S]*Owner[\s\S]*Additional owner, if applicable[\s\S]*Contractor/.test(sigPage));
  const receiptPage = texts.find((text) => text.includes('Customer signature'));
  assert.ok(receiptPage && /I have received a copy of this disclosure statement\.[\s\S]*Customer signature[\s\S]*Date/.test(receiptPage));

  const pdfBytes = renderContractPacket(jsPDF, composed, contractPacketIdentity(composed), scriptFont, {
    textMode: contractPacketTextMode(composed),
    readFallbackFont,
  });
  assert.equal(latin1(pdfBytes).match(/\/MediaBox \[0 0 612\. 792\.\]/g)?.length, total);
});

test('multilingual Latin Extended and core Han text renders cleanly across contract and proposal pages, and unsupported Unicode fails before font loads', (t) => {
  const fixture = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-I18N-203',
    customerName: '王小明 & Łukasz Kowalski',
    siteLabel: '100 Łódź Lane, 台北市信義區 100 號',
    overview: 'Renovate Česká kitchen and 陳美華 bath suite per attached proposal.',
    business: {
      ...syntheticContractBusiness,
      name: 'Søren 陳美華 Łódź Builders',
      address: '9 Česká Road, Sampletown, WA',
    },
    includeAllowances: true,
    allowanceCount: 1,
  });

  const composed = composeContractPacket({
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: {
      ...syntheticContractBusiness,
      name: 'Søren 陳美華 Łódź Builders',
      address: '9 Česká Road, Sampletown, WA',
    },
    wording: {
      ...syntheticContractWording,
      terms: {
        sample: false,
        body: 'Synthetic multilingual clause for Łódź, Česká, and 台北市信義區 (not real legal wording).',
      },
    },
    requireCustomerReady: true,
  });

  const textMode = contractPacketTextMode(composed)!;
  const framed = frameContractPacket(composed, textMode);
  assert.deepEqual(
    paperFallbackFaces(framed.pages).sort(),
    ['han-bold', 'han-regular', 'latin-bold', 'latin-regular'],
  );

  // Without textMode, non-WinAnsi text is explicitly refused rather than silently garbled.
  assert.throws(() => frameContractPacket(composed), UnsupportedPaperText);

  const requested: PaperFallbackFont[] = [];
  const pdfBytes = renderContractPacket(jsPDF, composed, contractPacketIdentity(composed), scriptFont, {
    textMode,
    readFallbackFont: (id) => {
      requested.push(id);
      return readFallbackFont(id);
    },
  });
  assert.deepEqual(requested.sort(), ['han-bold', 'han-regular', 'latin-bold', 'latin-regular']);
  const raw = latin1(pdfBytes);
  assert.ok(raw.includes('/BaseFont /ProjectsLatin-Regular'));
  assert.ok(raw.includes('/BaseFont /ProjectsLatin-Bold'));
  assert.ok(raw.includes('/BaseFont /ProjectsHanCore-Regular'));
  assert.ok(raw.includes('/BaseFont /ProjectsHanCore-Bold'));
  const codes = new Set(Array.from(raw.matchAll(/^<[\da-f]{4}>\s*<([\da-f]{4})>$/gim), (match) => Number.parseInt(match[1]!, 16)));
  for (const ch of 'ŁźČ陳美華王小明台北市信義區號') {
    assert.ok(codes.has(ch.codePointAt(0)!), `Missing ToUnicode mapping for ${ch}`);
  }

  // Unsupported Unicode scalars (emoji, NBSP, soft hyphen, lone CR, kana) throw UnsupportedPaperText before loading fallback fonts.
  for (const badChar of ['\u{1F552}', '\u00A0', '\u00AD', '\r', 'あ']) {
    const badComposed = composeContractPacket({
      accepted: fixture.accepted,
      proposal: fixture.proposal,
      business: syntheticContractBusiness,
      wording: {
        ...syntheticContractWording,
        terms: { sample: false, body: `Unsupported scalar ${badChar} in terms.` },
      },
      requireCustomerReady: true,
    });
    assert.throws(
      () => renderContractPacket(jsPDF, badComposed, contractPacketIdentity(badComposed), scriptFont, {
        textMode,
        readFallbackFont: () => {
          assert.fail('Fallback font must not load before unsupported text validation');
        },
      }),
      (error: unknown) => error instanceof UnsupportedPaperText && error.codePoint === badChar.codePointAt(0),
    );
  }

  // Non-WinAnsi text in a serif notice title is refused loudly (Base 14 Times-Roman has no fallback face).
  const badSerifTitle = composeContractPacket({
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    wording: {
      ...syntheticContractWording,
      defectNotice: { ...syntheticContractWording.defectNotice, title: 'Notice 陳' },
    },
    requireCustomerReady: true,
  });
  assert.throws(
    () => frameContractPacket(badSerifTitle, textMode),
    (error: unknown) => error instanceof UnsupportedPaperText && error.codePoint === '陳'.codePointAt(0),
  );
});

test('composition boundary validates frozen association, legacy/damaged inputs, mixed pricing, ambiguous Cost-Plus fees, and preserves existing signing and paper paths', (t) => {
  const fixed = createAcceptedSyntheticJob(t, { jobId: 'SYN-VAL-FIXED', includeLogo: true });
  const otherJob = createAcceptedSyntheticJob(t, { jobId: 'SYN-VAL-OTHER', siteLabel: '200 Other Road, WA' });

  const expectCode = (fn: () => unknown, code: string) => {
    assert.throws(fn, (error: unknown) => {
      assert.ok(error instanceof ContractCompositionError, `Expected ContractCompositionError(${code}), got ${String(error)}`);
      assert.equal(error.code, code);
      return true;
    });
  };

  // 1. Missing and damaged proposals
  expectCode(() => composeContractPacket({ accepted: fixed.accepted, proposal: null }), 'proposal_missing');
  expectCode(() => composeContractPacket({ accepted: fixed.accepted, proposal: undefined }), 'proposal_missing');
  expectCode(
    () => composeContractPacket({ accepted: fixed.accepted, proposal: { ...fixed.proposal, layout: { name: 'proposal-condensed', version: 2 } as unknown as ProposalPaperDocument['layout'] } }),
    'proposal_damaged',
  );
  expectCode(
    () => composeContractPacket({ accepted: fixed.accepted, proposal: { ...fixed.proposal, preliminary: true } }),
    'proposal_damaged',
  );
  expectCode(
    () => composeContractPacket({ accepted: fixed.accepted, proposal: { ...fixed.proposal, page: { size: 'letter', direction: 'wide' } as unknown as ProposalPaperDocument['page'] } }),
    'proposal_damaged',
  );

  // 2. Frozen association & tampering
  expectCode(() => composeContractPacket({ accepted: fixed.accepted, proposal: otherJob.proposal }), 'proposal_mismatch');

  const tamperedAmountProposal = structuredClone(fixed.proposal);
  tamperedAmountProposal.model.total.contractorChargeCents = (tamperedAmountProposal.model.total.contractorChargeCents ?? 0) + 100;
  expectCode(() => composeContractPacket({ accepted: fixed.accepted, proposal: tamperedAmountProposal }), 'proposal_mismatch');

  const tamperedDateProposal = structuredClone(fixed.proposal);
  tamperedDateProposal.model.date = 'Nov 15, 2026';
  expectCode(() => composeContractPacket({ accepted: fixed.accepted, proposal: tamperedDateProposal }), 'proposal_mismatch');

  const tamperedLetterheadProposal = structuredClone(fixed.proposal);
  tamperedLetterheadProposal.letterhead.name = 'Different Builder LLC';
  expectCode(() => composeContractPacket({ accepted: fixed.accepted, proposal: tamperedLetterheadProposal }), 'proposal_mismatch');

  const tamperedDigestAccepted = structuredClone(fixed.accepted);
  tamperedDigestAccepted.packet.customerName = 'Tampered Owner';
  expectCode(() => composeContractPacket({ accepted: tamperedDigestAccepted, proposal: fixed.proposal }), 'packet_digest_mismatch');

  const wrongRevisionAccepted = structuredClone(fixed.accepted);
  wrongRevisionAccepted.estimateRevision += 1;
  expectCode(() => composeContractPacket({ accepted: wrongRevisionAccepted, proposal: fixed.proposal }), 'acceptance_invalid');

  // 3. Legacy v1 and pre-category v2 packets
  const legacyV1 = structuredClone(fixed.accepted);
  (legacyV1.packet as { schema: string }).schema = 'estimate-packet/v1';
  expectCode(() => composeContractPacket({ accepted: legacyV1, proposal: fixed.proposal }), 'legacy_packet_unsupported');

  const preCategoryV2 = structuredClone(fixed.accepted);
  delete preCategoryV2.packet.categories;
  preCategoryV2.packet.digest = estimatePacketDigest(preCategoryV2.packet);
  expectCode(() => composeContractPacket({ accepted: preCategoryV2, proposal: fixed.proposal }), 'legacy_packet_unsupported');

  // 4. Logo conflict when frozen proposal already has a logo; matching logo succeeds
  expectCode(
    () => composeContractPacket({ accepted: fixed.accepted, proposal: fixed.proposal, business: syntheticContractBusiness, wording: syntheticContractWording, logo: logoB }),
    'logo_conflict',
  );
  assert.ok(
    composeContractPacket({ accepted: fixed.accepted, proposal: fixed.proposal, business: syntheticContractBusiness, wording: syntheticContractWording, logo: logoA }),
  );

  // 5. Unknown wording field refused cleanly
  expectCode(
    () => composeContractPacket({
      accepted: fixed.accepted,
      proposal: fixed.proposal,
      business: syntheticContractBusiness,
      wording: { ...syntheticContractWording, terms: { sample: false, body: 'Bad {unknownField} token.' } },
    }),
    'wording_invalid',
  );

  // 6. Real mixed fixed-price + Cost-Plus acceptance refused cleanly (no approved representation)
  const estLines = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(fixed.call('estimate.read', { jobId: fixed.jobId }));
  const firstLineId = estLines.rows.find((row): row is { kind: 'line'; lineId: string } => row.kind === 'line' && typeof row.lineId === 'string')!.lineId;
  const mixed = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-MIXED-203',
    pricing: 'fixed_price',
    costPlusLineIds: [firstLineId],
    includeAllowances: false,
  });
  expectCode(
    () => composeContractPacket({ accepted: mixed.accepted, proposal: mixed.proposal, business: syntheticContractBusiness, wording: syntheticContractWording }),
    'mixed_pricing_unsupported',
  );

  // 7. Cost-Plus with varying line markups refused as ambiguous; missing markup refused; Cost-Plus with allowances refused
  const varyingCostPlus = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-CP-VARY-203',
    pricing: 'cost_plus',
    includeAllowances: false,
    uniformMarkupBps: 1500,
    varyingSecondLineMarkupBps: 2200,
  });
  assert.throws(
    () => composeContractPacket({
      accepted: varyingCostPlus.accepted,
      proposal: varyingCostPlus.proposal,
      business: syntheticContractBusiness,
      wording: syntheticContractWording,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ContractCompositionError);
      assert.equal(error.code, 'cost_plus_fee_ambiguous');
      assert.deepEqual(error.details?.markupBpsRates, [1500, 2200]);
      return true;
    },
  );

  const costPlusWithAllowances = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-CP-ALLOW-203',
    pricing: 'cost_plus',
    includeAllowances: true,
    allowanceCount: 1,
  });
  expectCode(
    () => composeContractPacket({
      accepted: costPlusWithAllowances.accepted,
      proposal: costPlusWithAllowances.proposal,
      business: syntheticContractBusiness,
      wording: syntheticContractWording,
    }),
    'cost_plus_allowances_unsupported',
  );

  const missingFeeCostPlus = structuredClone(varyingCostPlus.accepted);
  missingFeeCostPlus.packet.contract.terms.costPlusLines = missingFeeCostPlus.packet.contract.terms.costPlusLines.map((line) => ({
    ...line,
    markupBps: null,
  }));
  missingFeeCostPlus.packet.digest = estimatePacketDigest(missingFeeCostPlus.packet);
  expectCode(
    () => composeContractPacket({ accepted: missingFeeCostPlus, proposal: varyingCostPlus.proposal }),
    'cost_plus_fee_missing',
  );

  const mismatchCostPlusLines = structuredClone(varyingCostPlus.accepted);
  mismatchCostPlusLines.packet.contract.terms.costPlusLines = mismatchCostPlusLines.packet.contract.terms.costPlusLines.slice(0, 1);
  mismatchCostPlusLines.packet.digest = estimatePacketDigest(mismatchCostPlusLines.packet);
  expectCode(
    () => composeContractPacket({ accepted: mismatchCostPlusLines, proposal: varyingCostPlus.proposal }),
    'cost_plus_lines_mismatch',
  );

  // 8. Earlier signing path and existing synthetic contract/letterhead fixtures remain completely intact
  const signingRead = ok<{ data: { status: string; packetDigest: string } }>(fixed.call('contract.read', { jobId: fixed.jobId }));
  assert.equal(signingRead.data.status, 'not_signed');
  assert.equal(signingRead.data.packetDigest, fixed.accepted.packet.digest);
  const drawRev = ok<{ revision: number }>(fixed.call('draws.get_book', { jobId: fixed.jobId })).revision;
  ok(fixed.call('contract.record_signed', {
    jobId: fixed.jobId,
    baseRevision: drawRev,
    requestId: 'sign-1',
    signedBy: 'Jordan Sample',
    signedOn: '2026-12-02',
  }));
  assert.equal(
    ok<{ data: { status: string } }>(fixed.call('contract.read', { jobId: fixed.jobId })).data.status,
    'signed_copy_pending',
  );
  assert.equal(sha(makeGolden()), '5593748940ee854e7cd08e1ade32ff59748a36abe2d879b1852f665b949631ee');
  assert.ok(renderContractFixturePdf(makeFixedPriceContractPaper()).length > 0);
  assert.ok(renderContractFixturePdf(makeCostPlusContractPaper()).length > 0);
});

test('explicit acceptedDate validates timezone-independent calendar day matching acceptedAt and proposal date', (t) => {
  // Simulate a frozen acceptance recorded at 2026-12-03T01:30:00.000Z in Pacific time (Dec 2, 2026 local day),
  // regardless of the host timezone running this test.
  const base = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-TZ-203',
    acceptedAt: '2026-12-02T20:00:00.000Z',
    today: '2026-12-02',
  });
  const crossTzAccepted: AcceptedContractSource = {
    ...base.accepted,
    acceptedAt: '2026-12-03T01:30:00.000Z',
  };
  const crossTzProposal = proposalPaper({
    packet: { ...crossTzAccepted.packet, contract: null },
    business: base.proposal.letterhead,
    logo: base.proposal.letterhead.logo,
    date: '2026-12-02',
    mode: 'accepted',
    requireAcceptedReady: true,
  });

  // Without explicit acceptedDate, resolver deterministically picks the matching +/- 1 day calendar date from proposal.model.date.
  const composedAuto = composeContractPacket({
    accepted: crossTzAccepted,
    proposal: crossTzProposal,
    business: syntheticContractBusiness,
    wording: syntheticContractWording,
    requireCustomerReady: true,
  });
  assert.equal(composedAuto.acceptance.acceptedDate, '2026-12-02');

  // Explicit matching acceptedDate produces identical document and identity.
  const composedExplicit = composeContractPacket({
    accepted: crossTzAccepted,
    proposal: crossTzProposal,
    business: syntheticContractBusiness,
    wording: syntheticContractWording,
    acceptedDate: '2026-12-02',
    requireCustomerReady: true,
  });
  assert.equal(contractPacketIdentity(composedAuto).id, contractPacketIdentity(composedExplicit).id);

  // Explicit date outside +/- 1 day or mismatching proposal date is refused.
  assert.throws(
    () => composeContractPacket({
      accepted: crossTzAccepted,
      proposal: crossTzProposal,
      acceptedDate: '2026-11-28',
    }),
    (error: unknown) => error instanceof ContractCompositionError && error.code === 'acceptance_invalid',
  );
  assert.throws(
    () => composeContractPacket({
      accepted: crossTzAccepted,
      proposal: crossTzProposal,
      acceptedDate: '2026-12-03',
    }),
    (error: unknown) => error instanceof ContractCompositionError && error.code === 'proposal_mismatch',
  );
});

test('nonblank-frozen-first wording preserves already-expanded acceptance wording without double expansion and falls back when blank', (t) => {
  const fixture = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-WORDING-PROVENANCE',
    customerName: 'Jordan {contractAmount} & {literalNote} Sample',
    includeAllowances: false,
  });

  // 1. Frozen nonblank wording wins over input.wording.terms (even sample or different wording) and is NOT expanded a second time.
  const withFrozenTerms = structuredClone(fixture.accepted);
  withFrozenTerms.packet.contract.wording = 'Frozen agreement for Jordan {contractAmount} & {literalNote} Sample at $1,705.00.';
  withFrozenTerms.packet.digest = estimatePacketDigest(withFrozenTerms.packet);

  const composedFromFrozen = composeContractPacket({
    accepted: withFrozenTerms,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    wording: {
      terms: { sample: true, body: 'Later sample replacement {unknownToken} that must be ignored.' },
      defectNotice: syntheticContractWording.defectNotice,
      customerNotice: syntheticContractWording.customerNotice,
    },
    requireCustomerReady: true,
  });
  assert.equal(composedFromFrozen.readiness.customerReady, true);
  assert.equal(composedFromFrozen.readiness.sample, false);
  const frozenText = frameContractPacket(composedFromFrozen, contractPacketTextMode(composedFromFrozen))
    .pages.map(pageText).join('\n');
  assert.match(frozenText, /Frozen agreement for Jordan \{contractAmount\} & \{literalNote\} Sample at \$1,705\.00\./);
  assert.doesNotMatch(frozenText, /Later sample replacement/);

  // 2. Sample-stamped frozen wording is refused as sample rather than silently accepted.
  const withSampleFrozen = structuredClone(fixture.accepted);
  withSampleFrozen.packet.contract.wording = 'SAMPLE WORDING. NOT FOR USE.\n\nOld sample prose.';
  withSampleFrozen.packet.digest = estimatePacketDigest(withSampleFrozen.packet);
  assert.equal(contractPacketReadiness({
    accepted: withSampleFrozen,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    wording: syntheticContractWording,
  }).sample, true);
  assert.throws(
    () => composeContractPacket({
      accepted: withSampleFrozen,
      proposal: fixture.proposal,
      business: syntheticContractBusiness,
      wording: syntheticContractWording,
      requireCustomerReady: true,
    }),
    (error: unknown) => error instanceof ContractCompositionError && error.code === 'contract_not_ready',
  );

  // 3. Blank frozen wording falls back to newly loaded non-sample wording and expands placeholders once.
  assert.equal(fixture.accepted.packet.contract.wording, '');
  const composedFromLate = composeContractPacket({
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    wording: {
      terms: { sample: false, body: 'Late loaded terms for {customer} totaling {contractAmount}.' },
      defectNotice: syntheticContractWording.defectNotice,
      customerNotice: syntheticContractWording.customerNotice,
    },
    requireCustomerReady: true,
  });
  const lateText = frameContractPacket(composedFromLate, contractPacketTextMode(composedFromLate))
    .pages.map(pageText).join('\n');
  assert.match(lateText, /Late loaded terms for Jordan \{contractAmount\} & \{literalNote\} Sample totaling \$/);
});

test('stored-preview and allowance integrity guards refuse tampered allowances, wrong layouts, and malformed composed documents', (t) => {
  const fixture = createAcceptedSyntheticJob(t, {
    jobId: 'SYN-GUARDS-203',
    includeAllowances: true,
    allowanceCount: 2,
  });

  const expectCode = (fn: () => unknown, code: string) => {
    assert.throws(fn, (error: unknown) => {
      assert.ok(error instanceof ContractCompositionError, `Expected ContractCompositionError(${code}), got ${String(error)}`);
      assert.equal(error.code, code);
      return true;
    });
  };

  // Reachable allowance_mismatch guards (matching proposal rebuilt for the same mutated packet so proposal reconciliation passes).
  const missingAllowanceAccepted = structuredClone(fixture.accepted);
  missingAllowanceAccepted.packet.allowances = missingAllowanceAccepted.packet.allowances!.slice(0, 1);
  missingAllowanceAccepted.packet.digest = estimatePacketDigest(missingAllowanceAccepted.packet);
  const missingAllowanceProposal = proposalPaper({
    packet: { ...missingAllowanceAccepted.packet, contract: null },
    business: fixture.proposal.letterhead,
    logo: fixture.proposal.letterhead.logo,
    date: '2026-12-02',
    mode: 'accepted',
    requireAcceptedReady: true,
  });
  expectCode(
    () => composeContractPacket({ accepted: missingAllowanceAccepted, proposal: missingAllowanceProposal, business: syntheticContractBusiness, wording: syntheticContractWording }),
    'allowance_mismatch',
  );

  const duplicateAllowanceAccepted = structuredClone(fixture.accepted);
  duplicateAllowanceAccepted.packet.allowances = [
    duplicateAllowanceAccepted.packet.allowances![0]!,
    duplicateAllowanceAccepted.packet.allowances![0]!,
  ];
  duplicateAllowanceAccepted.packet.digest = estimatePacketDigest(duplicateAllowanceAccepted.packet);
  const duplicateAllowanceProposal = proposalPaper({
    packet: { ...duplicateAllowanceAccepted.packet, contract: null },
    business: fixture.proposal.letterhead,
    logo: fixture.proposal.letterhead.logo,
    date: '2026-12-02',
    mode: 'accepted',
    requireAcceptedReady: true,
  });
  expectCode(
    () => composeContractPacket({ accepted: duplicateAllowanceAccepted, proposal: duplicateAllowanceProposal, business: syntheticContractBusiness, wording: syntheticContractWording }),
    'allowance_mismatch',
  );

  // Reachable composed_document_invalid guards on stored previews passed to frameContractPacket.
  const valid = composeContractPacket({
    accepted: fixture.accepted,
    proposal: fixture.proposal,
    business: syntheticContractBusiness,
    wording: syntheticContractWording,
    requireCustomerReady: true,
  });

  const plainContractLayoutDoc = structuredClone(valid);
  (plainContractLayoutDoc as { layout: unknown }).layout = contractPaperLayout;
  expectCode(() => frameContractPacket(plainContractLayoutDoc), 'composed_document_invalid');

  const wrongInnerContractLayout = structuredClone(valid);
  (wrongInnerContractLayout.contract as { layout: unknown }).layout = contractPacketLayout;
  expectCode(() => frameContractPacket(wrongInnerContractLayout), 'composed_document_invalid');

  const missingSectionDoc = structuredClone(valid);
  missingSectionDoc.contract.sections = missingSectionDoc.contract.sections!.slice(0, 3);
  expectCode(() => frameContractPacket(missingSectionDoc), 'composed_document_invalid');

  const preliminaryProposalDoc = structuredClone(valid);
  preliminaryProposalDoc.proposal.preliminary = true;
  expectCode(() => frameContractPacket(preliminaryProposalDoc), 'composed_document_invalid');
});
