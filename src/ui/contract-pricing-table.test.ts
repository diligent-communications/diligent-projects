/**
 * The contract Pricing table uses the proposal's column widths, on screen and in print.
 * Money and headings stay whole; a frozen packet's figures do not change.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { cssDeclarations } from '../../checks/theme-colours.ts';
import type { Packet } from '../jobs/packet.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
let vite: ViteDevServer;

before(async () => {
  vite = await createServer({ root, configFile: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
});

after(async () => {
  await vite?.close();
});

function declarations(css: string, selector: string, media = ''): Map<string, string> {
  const found = new Map<string, string>();
  for (const entry of cssDeclarations(css)) {
    if (entry.selector !== selector || entry.context.join(' ') !== media) continue;
    found.set(entry.property, entry.value);
  }
  assert.ok(found.size > 0, `${selector} in ${media || 'the default sheet'}`);
  return found;
}

function same(left: Map<string, string>, right: Map<string, string>, properties: string[]) {
  for (const property of properties) assert.equal(right.get(property), left.get(property), property);
}

const amountSelector = (paper: 'proposal' | 'contract') =>
  `[data-packet="${paper}"] .packet-table:not([data-schedule]) th:last-child, [data-packet="${paper}"] .packet-table:not([data-schedule]) td:last-child`;
const quantitySelector = (paper: 'proposal' | 'contract') =>
  `[data-packet="${paper}"] .packet-table:not([data-schedule]) th:nth-child(2), [data-packet="${paper}"] .packet-table:not([data-schedule]) td[data-quantity]`;

test('the contract pricing columns match the proposal, and money does not wrap', () => {
  const proposal = read('./job.css');
  const paper = read('../design/paper.css');
  const phone = '@media screen and (max-width: 700px)';
  same(
    declarations(proposal, amountSelector('proposal')),
    declarations(paper, amountSelector('contract')),
    ['width', 'padding-right', 'text-align', 'white-space', 'overflow-wrap'],
  );
  same(
    declarations(proposal, quantitySelector('proposal')),
    declarations(paper, quantitySelector('contract')),
    ['width', 'white-space', 'overflow-wrap'],
  );
  const responsibility = declarations(paper, '.packet-sheet :is([data-pricing], [data-owner-paid]) tr > :nth-child(3)', '@media print, (min-width: 701px)');
  assert.equal(responsibility.get('width'), '8rem');
  assert.equal(responsibility.get('white-space'), 'nowrap');

  const proposalRow = '.packet-sheet [data-packet="proposal"] .packet-table tbody tr';
  const contractRow = '.packet-sheet [data-packet="contract"] .packet-table tbody tr';
  same(declarations(paper, proposalRow, phone), declarations(paper, contractRow, phone),
    ['display', 'grid-template-columns', 'grid-template-areas', 'min-height']);

  const money = declarations(paper,
    '.packet-sheet [data-packet="contract"] .packet-table:not([data-schedule]) tbody tr > td:last-child, .packet-sheet [data-packet="contract"] .packet-table[data-owner-paid] tbody tr > td:nth-child(2)',
    phone);
  assert.equal(money.get('white-space'), 'nowrap');
  assert.equal(money.get('overflow-wrap'), 'normal');
});

const packet: Packet = {
  schema: 'estimate-packet/v2',
  digest: 'b'.repeat(64),
  jobId: 'SYN-JOB-156',
  customerName: 'Synthetic Customer',
  siteLabel: '12 Test Lane',
  revision: 4,
  taxRateBps: 0,
  contractorChargeCents: 170500,
  lines: [
    {
      id: 'zero',
      name: 'Carpet alternate kept at no charge',
      category: 'Finish',
      unit: 'each',
      quantity: 1,
      costCents: 0,
      chargeCents: 0,
      totalCents: 0,
      explanation: 'Lower-cost alternate.',
      responsibility: 'Contractor',
    },
    {
      id: 'doors',
      name: 'Exterior door and tempered sidelight package for the street elevation',
      category: 'Openings',
      unit: 'sq ft',
      quantity: 12.5,
      costCents: 148500,
      chargeCents: 148500,
      totalCents: 148500,
      explanation: null,
      responsibility: 'Contractor',
    },
    {
      id: 'windows',
      name: 'Window unit',
      category: 'Openings',
      unit: 'each',
      quantity: 2,
      costCents: 22000,
      chargeCents: 22000,
      totalCents: 22000,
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
  business: null,
  contract: { wording: 'Synthetic terms.', signerName: 'Synthetic Signer', signerTitle: 'Builder', terms: null },
};

test('a frozen contract prints the same pricing figures, with the proposal column hooks', async () => {
  const { PacketPreview } = await vite.ssrLoadModule('/src/ui/PacketPreview.tsx') as typeof import('./PacketPreview.tsx');
  const contract = renderToStaticMarkup(createElement(PacketPreview, { packet, view: 'contract' }));
  const proposal = renderToStaticMarkup(createElement(PacketPreview, { packet, view: 'proposal' }));
  assert.match(contract, /<table class="packet-table" data-pricing="">/);
  assert.match(contract, /data-quantity="12\.5">12\.5 sq ft</);
  for (const amount of ['$0.00', '$220.00', '$1,485.00']) {
    assert.ok(contract.includes(`data-label="Amount">${amount}`), amount);
    assert.ok(proposal.includes(`data-label="Amount">${amount}`), amount);
  }
  assert.match(contract, /Exterior door and tempered sidelight package for the street elevation/);
  assert.match(contract, /data-contractor-charge="170500"[^>]*>\$1,705\.00/);
  assert.match(contract, /<h2>Terms<\/h2>.*Synthetic terms\./);
  const pricing = /<h3>Pricing<\/h3>([\s\S]*?)<\/table>/.exec(contract)?.[1] ?? '';
  assert.match(pricing, /<th scope="col">Item<\/th><th scope="col">Quantity<\/th><th scope="col">Responsibility<\/th><th scope="col">Amount<\/th>/);
  assert.doesNotMatch(pricing, /\$1,48(?!5)|\$220\.(?!00)/);
});
