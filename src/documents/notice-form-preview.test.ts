import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { noticeFormFill, noticeToCustomerForm, placeNoticeFormText } from './notice-form.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
let vite: ViteDevServer;
before(async () => {
  vite = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
  });
});
after(async () => {
  await vite?.close();
});

test('the screen preview names the original page and its filled values without retyping the agency form', async () => {
  const { FramedPaperPreview } = await vite.ssrLoadModule('/src/documents/PaperPreview.tsx') as typeof import('./PaperPreview.tsx');
  const fill = noticeFormFill(noticeToCustomerForm, {
    businessName: 'Sample Builder Co.', registrationNumber: 'SYNBLDR*001AB', registrationExpiration: 'December 31, 2027', bondOrDeposit: '$30,000.00',
  });
  const fields = placeNoticeFormText(noticeToCustomerForm, fill);
  const html = renderToStaticMarkup(createElement(FramedPaperPreview, {
    title: 'Contract',
    logoUrl: null,
    framed: { width: 612, height: 792, pages: [[{ kind: 'form', x: 0, y: 0, width: 612, height: 792, form: 'F625-030-000', revision: '12-2015', sha256: fill.sha256, fields }]] },
  }));
  assert.match(html, /aria-label="Contract, page 1 of 1"/);
  assert.match(html, /Notice to Customer/);
  assert.match(html, /Washington L&amp;I form F625-030-000 \(12-2015\)/);
  assert.match(html, /The original agency page prints here in the PDF, unchanged/);
  assert.equal(html.match(/\$30,000\.00/g)?.length, 2);
  assert.match(html, /Sample Builder Co\./);
  assert.match(html, /The customer signs and dates the original page at signing\./);
  assert.doesNotMatch(html, /I have received a copy/);
});
