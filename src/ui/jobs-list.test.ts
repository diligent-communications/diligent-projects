/**
 * Jobs on the grid, and the estimate packet as paper. Loaded through Vite's server-side module loader, as the
 * Billing screen tests are.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { deriveDraft, freezeTemplate, type EstimateTemplate } from '../estimate/model.ts';
import { buildPacket } from '../jobs/packet.ts';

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

test('Jobs is a grid of job, customer, site and stage; a phone shows the job on two lines and its stage', async () => {
  const { jobRows, jobColumns, jobNarrow } = await vite.ssrLoadModule('/src/ui/jobs-list.tsx') as ListModule;
  assert.deepEqual(jobColumns.map((column) => [column.key, column.title]), [['job', 'Job'], ['customer', 'Customer'], ['site', 'Site'], ['stage', 'Stage']]);
  assert.deepEqual(jobNarrow, { main: 'job', side: 'stage', sideWidth: 112 });
  // Beside the 192 px sidebar at a 1280 px window, with the page's 16 px gutters, every column fits.
  assert.ok(jobColumns.reduce((sum, column) => sum + column.width, 0) <= 1280 - 192 - 32);

  const opened: string[] = [];
  const rows = jobRows([
    { jobId: 'SYN-JOB-1', customerName: 'Sample Customer', siteLabel: '12 Test Lane', stage: 'prospect' },
    { jobId: 'SYN-JOB-2', customerName: '  ', siteLabel: null, stage: null },
  ], (jobId) => opened.push(jobId));
  assert.deepEqual(rows.map((row) => row.key), ['SYN-JOB-1', 'SYN-JOB-2']);
  assert.deepEqual(rows.map((row) => row.className), ['jobs-list-row', 'jobs-list-row'], 'not the Job page row class, which lays out a grid of its own');
  assert.deepEqual(rows[0]!.values, { job: 'SYN-JOB-1', customer: 'Sample Customer', site: '12 Test Lane', stage: 'Prospect' });
  assert.deepEqual(rows[1]!.values, { job: 'SYN-JOB-2', customer: null, site: null, stage: null });

  const cells = (index: number, key: string) => renderToStaticMarkup(createElement(Fragment, null, rows[index]!.cells[key]));
  assert.match(cells(0, 'job'), /<a class="row-title" href="#\/job\/SYN-JOB-1">SYN-JOB-1<span class="row-narrow-inline"> · Sample Customer<\/span><\/a><span class="row-narrow">12 Test Lane<\/span>/);
  assert.match(cells(0, 'stage'), /<div class="cell cell-text cell-side"><span>Prospect<\/span><\/div>/);
  assert.match(cells(1, 'customer'), /<span class="money-missing">—<\/span>/, 'a missing customer is a dash');
  assert.match(cells(1, 'stage'), /<span class="money-missing">—<\/span>/, 'an unknown stage is a dash');

  const link = rows[0]!.cells.job as { props: { children: [{ props: { onClick: (event: { preventDefault(): void }) => void } }] } };
  let prevented = false;
  link.props.children[0].props.onClick({ preventDefault: () => { prevented = true; } });
  assert.ok(prevented);
  assert.deepEqual(opened, ['SYN-JOB-1'], 'the job link opens the job through the app, not by the address alone');
});

test('the estimate packet is paper alone: no toolbar or status line, and the plan sketch takes the paper colours', async () => {
  const { PacketPreview } = await vite.ssrLoadModule('/src/ui/PacketPreview.tsx') as PacketModule;
  const template = freezeTemplate(templateData as EstimateTemplate);
  const snapshot = { jobId: 'SYN-JOB-1', customerName: 'Sample Customer', customerPhone: '', siteLabel: '12 Test Lane', templateId: template.id, draft: deriveDraft(template, 'SYN-JOB-1'), documents: [] };
  const packet = buildPacket(snapshot, 3, template);
  const proposal = renderToStaticMarkup(createElement(PacketPreview, { packet, view: 'proposal' }));
  assert.match(proposal, /^<section class="packet" data-preview-revision="3"><article class="packet-sheet" data-page="letter" data-packet-view="proposal">/, 'the paper comes first');
  assert.doesNotMatch(proposal, /packet-toolbar|role="status"|Preview of saved revision/);
  assert.match(proposal, /data-packet="proposal"/);
  assert.match(proposal, /<rect class="plan-page"/);
  assert.doesNotMatch(proposal, /#[0-9a-fA-F]{3,8}\b|fill="|stroke="/, 'no raw colour in the sketch');
  const contract = renderToStaticMarkup(createElement(PacketPreview, { packet, view: 'contract' }));
  assert.match(contract, /data-packet="contract"/);

  // The packet shares the invoice face's page: width, margins, type size and title size.
  const rule = (css: string, selector: string) => {
    const at = css.indexOf(`\n${selector} {`);
    assert.ok(at >= 0, `${selector} is declared`);
    return css.slice(at, css.indexOf('}', at));
  };
  const billing = readFileSync(new URL('../billing/billing.css', import.meta.url), 'utf8');
  const estimate = readFileSync(new URL('./estimate.css', import.meta.url), 'utf8');
  const face = rule(billing, '.invoice-face');
  const sheet = rule(estimate, '.packet-sheet');
  for (const property of ['width', 'max-width', 'min-height', 'padding', 'font-size', 'line-height']) {
    const value = (body: string) => new RegExp(`\\n  ${property}: ([^;]+);`).exec(body)?.[1];
    assert.equal(value(sheet), value(face), `packet ${property} matches the invoice face`);
  }
  assert.match(billing, /\.invoice-ident h2 \{[^}]*font-size: 1\.6rem/);
  assert.match(rule(estimate, '.packet-sheet h1'), /font-size: 1\.6rem;/);
});
