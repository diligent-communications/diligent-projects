/**
 * Jobs on the grid, and the estimate packet as paper. Loaded through Vite's server-side module loader, as the
 * Billing screen tests are.
 */
import assert from 'node:assert/strict';
import { grownColumns } from '../grid/column-widths.ts';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { deriveDraft, freezeTemplate, setEstimateTaxRate, setEstimateTaxable, setQuantity, type EstimateTemplate } from '../estimate/model.ts';
import { proposalContent } from '../estimate/proposal.ts';
import { buildPacket, estimatePacketDigest, type Packet } from '../jobs/packet.ts';
import { findScheduleTemplate } from '../schedule/templates.ts';
import { routeFromHash } from '../shell/routes.ts';

const templateData: unknown = JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8'));

const root = fileURLToPath(new URL('../..', import.meta.url));
let vite: ViteDevServer;

before(async () => {
  vite = await createServer({ root, configFile: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
});

after(async () => {
  await vite?.close();
});

type ListModule = typeof import('./jobs-list.tsx');
type PacketModule = typeof import('./PacketPreview.tsx');
type JobPageModule = typeof import('./JobPage.tsx');

test('a Warranty job lists as Warranty, and the Stage choice shows only the jobs in that stage', async () => {
  const { jobRows, jobsInStage, stageChoices } = await vite.ssrLoadModule('/src/ui/jobs-list.tsx') as ListModule;
  const job = (jobId: string, stage: 'prospect' | 'accepted' | 'signed' | null) => ({ jobId, customerName: 'Sample Customer', siteLabel: '12 Test Lane', stage });
  const warranty = { jobId: 'SYN-JOB-W', customerName: 'Sample Customer', siteLabel: null, stage: 'warranty' as const, contractStage: 'signed' as const, warranty: { startDate: null } };
  const jobs = [job('SYN-JOB-P', 'prospect'), job('SYN-JOB-A', 'accepted'), job('SYN-JOB-S', 'signed'), warranty, job('SYN-JOB-U', null)];

  assert.equal(jobRows([warranty])[0]!.values.stage, 'Warranty');
  assert.deepEqual(stageChoices, ['All', 'Prospect', 'Accepted', 'Signed', 'Warranty']);
  assert.deepEqual(stageChoices.map((choice) => jobsInStage(jobs, choice).map(({ jobId }) => jobId)), [
    ['SYN-JOB-P', 'SYN-JOB-A', 'SYN-JOB-S', 'SYN-JOB-W', 'SYN-JOB-U'],
    ['SYN-JOB-P'],
    ['SYN-JOB-A'],
    // A signed job designated Warranty is listed as Warranty, not as Signed.
    ['SYN-JOB-S'],
    ['SYN-JOB-W'],
  ]);
});

test('the Job page shows Warranty over the money facts the job already had', async () => {
  const { JobPage } = await vite.ssrLoadModule('/src/ui/JobPage.tsx') as JobPageModule;
  const record = {
    snapshot: { jobId: 'SYN-JOB-W', customerName: 'Sample Customer', customerPhone: '', siteLabel: '12 Test Lane', templateId: 'rough-bid-starter', draft: null, documents: [] },
    baseRevision: 2, documentSync: {},
  } as unknown as Parameters<JobPageModule['JobPage']>[0]['record'];
  const nothing = async () => {};
  const page = (contractStage: 'prospect' | 'signed') => renderToStaticMarkup(createElement(JobPage, {
    record, standing: null, stage: 'warranty', contractStage, schedule: null,
    onStart() {}, onDetail() {}, onOpen: nothing, onRemove: nothing, onAttach: nothing, preview: null, fileError: '',
  }));

  const unaccepted = page('prospect');
  assert.match(unaccepted, /<span>Stage<\/span><strong>Warranty<\/strong>/);
  assert.match(unaccepted, /<span>Estimate<\/span><strong>No estimate yet<\/strong>/);
  assert.doesNotMatch(unaccepted, /<span>(Contract|Billed|Left)<\/span>/, 'no contract or billing facts for a job never accepted');

  const signed = page('signed');
  assert.match(signed, /<span>Stage<\/span><strong>Warranty<\/strong>/);
  assert.match(signed, /<span>Contract<\/span><strong>Unavailable<\/strong>/);
});

test('Jobs is a grid of job, customer, site and stage; a phone shows the job on two lines and its stage', async () => {
  const { jobRows, jobColumns, jobNarrow } = await vite.ssrLoadModule('/src/ui/jobs-list.tsx') as ListModule;
  assert.deepEqual(jobColumns.map((column) => [column.key, column.title]), [['job', 'Job'], ['customer', 'Customer'], ['site', 'Site'], ['stage', 'Stage']]);
  assert.deepEqual(jobNarrow, { main: 'job', side: 'stage', sideWidth: 76 });
  // Beside the 192 px sidebar at a 1280 px window, with the page's 16 px gutters, every column fits.
  assert.ok(jobColumns.reduce((sum, column) => sum + column.width, 0) <= 1280 - 192 - 32);
  for (const [room, site] of [[1681, 1027], [1201, 547]] as const) {
    assert.deepEqual(grownColumns(jobColumns, room, [], room, new Map([['customer', 366]])).map(({ width }) => width), [160, 366, site, 128]);
  }

  const rows = jobRows([
    { jobId: 'SYN-JOB-1', customerName: 'Sample Customer', siteLabel: '12 Test Lane', stage: 'prospect' },
    { jobId: 'SYN-JOB-2', customerName: '  ', siteLabel: null, stage: null },
  ]);
  assert.deepEqual(rows.map((row) => row.key), ['SYN-JOB-1', 'SYN-JOB-2']);
  assert.deepEqual(rows.map((row) => row.className), ['jobs-list-row', 'jobs-list-row'], 'not the Job page row class, which lays out a grid of its own');
  assert.deepEqual(rows[0]!.values, { job: 'SYN-JOB-1', customer: 'Sample Customer', site: '12 Test Lane', stage: 'Prospect' });
  assert.deepEqual(rows[1]!.values, { job: 'SYN-JOB-2', customer: null, site: null, stage: null });

  const cells = (index: number, key: string) => renderToStaticMarkup(createElement(Fragment, null, rows[index]!.cells[key]));
  assert.match(cells(0, 'job'), /<a class="row-title" href="#\/job\/SYN-JOB-1">SYN-JOB-1<span class="row-narrow job-row-detail"><span>Sample Customer<\/span><span class="job-row-site" aria-hidden="true">12 Test Lane<\/span><\/span><\/a>/);
  assert.match(cells(0, 'stage'), /<div class="cell cell-text cell-side"><span>Prospect<\/span><\/div>/);
  assert.match(cells(1, 'customer'), /<span class="money-missing">—<\/span>/, 'a missing customer is a dash');
  assert.match(cells(1, 'stage'), /<span class="money-missing">—<\/span>/, 'an unknown stage is a dash');

  const routeForRow = (index: number) => routeFromHash(/href="([^"]+)"/.exec(cells(index, 'job'))?.[1] ?? '');
  assert.deepEqual(routeForRow(0), { name: 'job', jobId: 'SYN-JOB-1' }, 'the first row opens its own job');
  assert.deepEqual(routeForRow(1), { name: 'job', jobId: 'SYN-JOB-2' }, 'the second row opens a different job');
});

test('the empty estimate packet is paper alone, with pricing and incomplete lines but no sample sections', async () => {
  const { PacketPreview } = await vite.ssrLoadModule('/src/ui/PacketPreview.tsx') as PacketModule;
  const template = freezeTemplate(templateData as EstimateTemplate);
  const snapshot = { jobId: 'SYN-JOB-1', customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '12 Test Lane', templateId: template.id, draft: deriveDraft(template, 'SYN-JOB-1'), documents: [] };
  const packet = buildPacket(snapshot, 3, template);
  const proposal = renderToStaticMarkup(createElement(PacketPreview, { packet, view: 'proposal' }));
  assert.match(proposal, /^<section class="packet" data-preview-revision="3"><article class="packet-sheet" data-page="letter" data-packet-view="proposal">/, 'the paper comes first');
  assert.doesNotMatch(proposal, /packet-toolbar|role="status"|Preview of saved revision/);
  assert.match(proposal, /data-packet="proposal"/);
  assert.match(proposal, /\$220\.00/);
  assert.match(proposal, /data-line="carpet".*\$0\.00 lower-cost carpet substitution/);
  assert.match(proposal, /data-incomplete="exterior-doors"/);
  assert.doesNotMatch(proposal, /Tax not applied|data-proposal-tax/, 'a working proposal with no chosen rate has no tax rows');
  assert.doesNotMatch(proposal, /sample|data-slice-limits|<svg|Specifications|Costs paid directly by the owner|Schedule template|Marked-up plans|Exclusions|Owner obligations/i);
  assert.doesNotMatch(proposal, /#[0-9a-fA-F]{3,8}\b|fill="|stroke="/, 'paper colors come from the shared tokens');
  const contract = renderToStaticMarkup(createElement(PacketPreview, { packet, view: 'contract' }));
  assert.match(contract, /data-packet="contract"/);
  assert.doesNotMatch(contract, /sample|data-slice-limits/i);

  // The packet shares the invoice face's page: width, margins, type size and title size.
  const rule = (css: string, selector: string) => {
    const at = css.indexOf(`\n${selector} {`);
    assert.ok(at >= 0, `${selector} is declared`);
    return css.slice(at, css.indexOf('}', at));
  };
  const billing = readFileSync(new URL('../billing/billing.css', import.meta.url), 'utf8');
  const estimate = readFileSync(new URL('./job.css', import.meta.url), 'utf8');
  const face = rule(billing, '.invoice-face');
  const sheet = rule(estimate, '.packet-sheet');
  for (const property of ['width', 'max-width', 'min-height', 'padding', 'font-size', 'line-height']) {
    const value = (body: string) => new RegExp(`\\n  ${property}: ([^;]+);`).exec(body)?.[1];
    assert.equal(value(sheet), value(face), `packet ${property} matches the invoice face`);
  }
  assert.match(billing, /\.invoice-ident h2 \{[^}]*font-size: 1\.6rem/);
  assert.match(rule(estimate, '.packet-sheet h1'), /font-size: 1\.6rem;/);
});

test('shared papers show tax-inclusive amounts and preserve both generations of historical print text', async () => {
  const { PacketPreview } = await vite.ssrLoadModule('/src/ui/PacketPreview.tsx') as PacketModule;
  const template = freezeTemplate(templateData as EstimateTemplate);
  const jobId = 'SYN-PAPER-TAX';
  const draft = setEstimateTaxable(setEstimateTaxRate(deriveDraft(template, jobId), 840), ['carpet'], false);
  const snapshot = { jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '12 Test Lane', templateId: template.id, draft, documents: [] };
  const packet = buildPacket(snapshot, 3, template);
  const proposal = renderToStaticMarkup(createElement(PacketPreview, { packet, view: 'proposal' }));
  assert.match(proposal, /data-line="materials".*data-label="Amount">\$238\.48/);
  assert.match(proposal, /data-contractor-charge="23848"[^>]*>\$238\.48/);
  assert.doesNotMatch(proposal, /data-proposal-tax|Total with tax|Tax not applied/);
  assert.equal(packet.incomplete.find(({ id }) => id === 'exterior-doors')?.taxable, true);
  assert.equal(packet.lines.find(({ id }) => id === 'carpet')?.taxable, false);
  const contract = renderToStaticMarkup(createElement(PacketPreview, { packet, view: 'contract' }));
  assert.match(contract, /data-contractor-charge="23848"[^>]*>\$238\.48.*data-label="Amount">\$238\.48/);
  assert.doesNotMatch(contract, /data-proposal-tax|Total with tax|Tax not applied/);
  const historical = JSON.parse(readFileSync(new URL('../../checks/fixtures/estimate-before-tax.json', import.meta.url), 'utf8')) as { packet: Packet };
  const old = renderToStaticMarkup(createElement(PacketPreview, { packet: historical.packet, view: 'proposal' }));
  assert.match(old, /data-contractor-charge="121000"[^>]*>\$1,210\.00/);
  assert.match(old, /Tax not applied/);
  assert.doesNotMatch(old, /data-proposal-tax|Total with tax/);
  const issue144 = JSON.parse(readFileSync(new URL('../../checks/fixtures/estimate-issue-144.json', import.meta.url), 'utf8')) as { packet: Packet };
  const oldTax = renderToStaticMarkup(createElement(PacketPreview, { packet: issue144.packet, view: 'proposal' }));
  assert.match(oldTax, /data-contractor-charge="121000"[^>]*>\$1,210\.00/);
  assert.match(oldTax, /data-proposal-tax="tax"><strong>Tax 8\.25% on \$220\.00<\/strong><strong>\$18\.15/);
  assert.match(oldTax, /data-proposal-tax="total-with-tax"><strong>Total with tax<\/strong><strong>\$1,228\.15/);
  for (const frozen of [historical.packet, issue144.packet]) {
    const paper = renderToStaticMarkup(createElement(PacketPreview, { packet: frozen, view: 'contract' }));
    assert.match(paper, /data-contractor-charge="121000"[^>]*>\$1,210\.00.*Tax not applied/);
  }
});

test('the proposal prints its saved sections and the contract prints frozen wording only after acceptance', async () => {
  const { PacketPreview } = await vite.ssrLoadModule('/src/ui/PacketPreview.tsx') as PacketModule;
  const template = freezeTemplate(templateData as EstimateTemplate);
  const draft = setQuantity(deriveDraft(template, 'SYN-PAPER'), 'exterior-doors', 3);
  draft.proposal = {
    ...proposalContent(draft),
    specifications: [{ id: 'finish', text: 'Provide a smooth finish.' }],
    ownerPaid: [{ id: 'permit', text: 'Building permit', costCents: 50000 }, { id: 'street', text: 'Street use permit', costCents: null }],
    exclusions: [{ id: 'guards', text: 'Gutter guards', costCents: 15000 }, { id: 'landscape', text: 'Landscaping', costCents: null }],
    ownerObligations: [{ id: 'access', text: 'Provide site access.' }],
    scheduleTemplateId: 'house-build-starter',
    planDocumentIds: ['plan-a'],
  };
  const snapshot = {
    jobId: 'SYN-PAPER', customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '12 Test Lane',
    templateId: template.id, draft, documents: [{ id: 'plan-a', name: 'synthetic-plan.txt', sha256: 'abc', mediaType: 'text/plain', byteLength: 3 }],
  };
  const business = { name: 'Synthetic Builder', address: '100 Test Lane', phone: '555-0100', email: 'builder@example.test', website: 'builder.example.test' };
  const packet = buildPacket(snapshot, 3, template, { business, contract: { text: 'Wording held for the contract.', signerName: '', signerTitle: '' } });
  const proposal = renderToStaticMarkup(createElement(PacketPreview, { packet, view: 'proposal' }));
  assert.deepEqual(Array.from(proposal.matchAll(/<h[12]>([^<>]+)<\/h[12]>/g), (match) => match[1]), [
    'Proposal', 'Specifications', 'Pricing', 'Costs paid directly by the owner', 'Schedule template', 'Marked-up plans', 'Exclusions', 'Owner obligations',
  ]);
  assert.match(proposal, /<h1>Proposal<\/h1>.*Synthetic Builder.*Synthetic Customer.*12 Test Lane/);
  assert.match(proposal, /builder@example\.test<\/div><div>builder\.example\.test<\/div>/);
  assert.match(proposal, /Contractor proposed charge.*data-contractor-charge="170500">\$1,705\.00/);
  assert.match(proposal, /Building permit.*\$500\.00.*>Owner<.*>\$0\.00</);
  assert.match(proposal, /Street use permit.*>Not known yet<.*>Owner<.*>\$0\.00</);
  assert.match(proposal, /Owner-paid costs, known \(1 not known yet\)<\/strong><span>\$500\.00/);
  assert.match(proposal, /Site and foundation.*Excavation.*>2<.*Site layout and stakes/);
  assert.match(proposal, /<h2>Marked-up plans<\/h2><p>synthetic-plan\.txt<\/p>/);
  assert.match(proposal, /Gutter guards · Known cost \$150\.00, not a contractor charge.*>Landscaping<\/p>/);
  assert.doesNotMatch(proposal, /<svg|sample|Wording held|\d{4}-\d{2}-\d{2}/i);
  const contract = renderToStaticMarkup(createElement(PacketPreview, { packet, view: 'contract' }));
  assert.match(contract, /builder@example\.test<\/div><div>builder\.example\.test<\/div>/);
  assert.match(contract, /Synthetic Builder.*Building permit.*\$500\.00.*Street use permit.*Not known yet.*Gutter guards.*Landscaping/);
  assert.match(contract, /<section class="no-print"><h2>Terms<\/h2><p class="contract-wording">Wording held for the contract\.<\/p><\/section>/);
  assert.doesNotMatch(contract, /sample/i);
  const samplePacket = { ...packet, contract: { ...packet.contract!, wording: 'SAMPLE WORDING. NOT FOR USE.\n\nSynthetic terms.' } };
  const sample = renderToStaticMarkup(createElement(PacketPreview, { packet: samplePacket, view: 'contract' }));
  assert.match(sample, /data-sample-contract="".*<section class="no-print"><h2>Terms<\/h2>.*SAMPLE WORDING\. NOT FOR USE\.[\s\S]*Synthetic terms\./);
  assert.match(contract, /<h2>Signatures<\/h2>.*Synthetic Customer.*Signature.*Date/);
  const digest = 'a'.repeat(64);
  const accepted = { ...packet, digest, contract: {
    wording: 'Wording held for the contract.',
    signerName: 'Synthetic Signer',
    signerTitle: 'Builder',
    terms: { pricing: 'fixed_price', contingencyCents: 50000, costPlusLines: [{ lineId: 'exterior-doors', markupBps: 825 }] },
  } } as unknown as typeof packet;
  const frozen = renderToStaticMarkup(createElement(PacketPreview, { packet: accepted, view: 'contract', estimateStatus: `Accepted estimate · ${digest}` }));
  assert.match(frozen, /data-print-identity="">Job SYN-PAPER\. Saved revision 3\. Accepted estimate · a{64}/);
  assert.match(frozen, /data-contractor-charge="170500">\$1,705\.00/);
  assert.match(frozen, /Fixed-Price.*8\.25% markup.*Contingency approved.*\$500\.00/);
  assert.doesNotMatch(frozen, /Tax not applied/);
  assert.match(frozen, /<h2>Terms<\/h2>.*Wording held for the contract\..*<h2>Signatures<\/h2>.*Synthetic Signer · Builder/);
});

test('proposal paper uses the selected packet’s dated schedule before its template', async () => {
  const { PacketPreview } = await vite.ssrLoadModule('/src/ui/PacketPreview.tsx') as PacketModule;
  const template = freezeTemplate(templateData as EstimateTemplate);
  const jobId = 'SYN-DATED-PAPER';
  const snapshot = { jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: 'Test Yard', templateId: template.id,
    draft: deriveDraft(template, jobId), documents: [] };
  const selected = { ...buildPacket(snapshot, 3, template), schedule: findScheduleTemplate('house-build-starter')! };
  const datedSchedule: NonNullable<Packet['datedSchedule']> = [
    { phaseId: 'empty', name: 'Empty phase', tasks: [] },
    { phaseId: 'mock', name: 'Mock setup', tasks: [
      { taskId: 'done', name: 'Inspect sample', status: 'done', start: '2040-07-01', finish: '2040-07-02' },
      { taskId: 'confirmed', name: 'Gather sample', status: 'confirmed', start: '2040-06-28', finish: '2040-07-03' },
      { taskId: 'tentative', name: 'Prepare sample', status: 'tentative', start: '2040-06-30', finish: '2040-07-01' },
    ] },
  ];
  const working = { ...selected, datedSchedule };
  const frozen = { ...working, digest: estimatePacketDigest(working) };
  const render = (packet: Packet, view: 'proposal' | 'contract' = 'proposal') =>
    renderToStaticMarkup(createElement(PacketPreview, { packet, view }));
  const section = (markup: string) => /<h2>Schedule<\/h2>(.*?)<\/section>/.exec(markup)?.[1] ?? '';
  const html = section(render(frozen));
  assert.equal(html, section(render(working)), 'the paper renders the same dated facts for the current and frozen packets');
  const columns = [...html.matchAll(/<th role="columnheader" scope="col" id="([^"]+)">([^<]+)<\/th>/g)];
  assert.deepEqual(columns.map(([, , label]) => label), ['Status', 'Task', 'Start', 'Finish']);
  assert.match(html, /<th role="rowheader" scope="rowgroup" colSpan="2" id="([^"]+)">Mock setup<\/th><td role="cell" colSpan="2" headers="\1"><time dateTime="2040-06-28">Jun 28, 2040<\/time> – <time dateTime="2040-07-03">Jul 3, 2040<\/time>/);
  for (const label of ['Start', 'Finish']) {
    const headerId = columns.find(([, , name]) => name === label)?.[1];
    assert.ok(headerId);
    const cells = [...html.matchAll(new RegExp(`<td role="cell" data-label="${label}" headers="([^"]+)">`, 'g'))];
    assert.equal(cells.length, 3);
    assert.ok(cells.every(([, headers]) => headers!.split(' ').includes(headerId)));
  }
  assert.match(html, /<strong>Done<\/strong>.*Inspect sample.*<time dateTime="2040-07-01">Jul 1, 2040<\/time>.*Confirmed.*Gather sample.*Tentative.*Prepare sample/);
  assert.doesNotMatch(html, /Empty phase|Workdays|Follows/);
  assert.doesNotMatch(render(frozen), /Schedule template|House build starter/);
  assert.doesNotMatch(render(frozen, 'contract'), /Inspect sample|data-schedule/);
  assert.equal(estimatePacketDigest(frozen), frozen.digest);

  assert.match(render(selected), /<h2>Schedule template<\/h2><p>House build starter<\/p>/);
  assert.equal(render({ ...selected, datedSchedule: datedSchedule.slice(0, 1) }), render(selected));
  assert.doesNotMatch(render({ ...selected, datedSchedule: [], schedule: null }), /data-schedule|<h2>Schedule/);
});
