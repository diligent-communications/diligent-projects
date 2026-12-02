import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createServer } from 'vite';
import { scheduleColumns } from '../schedule/schedule-sheet.ts';
import { estimateColumns } from '../ui/estimate-sheet.ts';
import { defaultView, type SheetColumn } from './layout.ts';

const bundle = readFileSync(new URL('../../public/grid/dilli-grid.browser.js', import.meta.url), 'utf8');

async function drawnColumns(columns: readonly SheetColumn[]) {
  // Run the real grid's presentation mount and capture the column definitions passed to Tabulator.
  const noop = () => {};
  const node = () => ({ append: noop, setAttribute: noop, addEventListener: noop });
  const titles: string[] = [];
  class Tabulator {
    constructor(_host: unknown, options: { columns: { title: string; visible: boolean }[] }) {
      for (const column of options.columns) {
        if (column.visible) titles.push(column.title);
      }
    }
    on() {}
  }
  const browser = { Tabulator, addEventListener: noop };
  const document = { defaultView: browser, documentElement: { ...node(), clientWidth: 1440 },
    createElement: node, querySelector: () => null, addEventListener: noop };
  const { create } = runInNewContext(bundle + '\nwindow.DilliGrid', { window: browser }) as {
    create(doc: unknown, options: object): { mount(): Promise<boolean> };
  };
  const first = columns[0]!.key;
  const grid = create(document, {
    table: 'test', presentation: true, sections: [{ name: 'rows' }], columns,
    defaultView: defaultView('wide', 1200, columns, { main: first, side: first, sideWidth: 0 }),
  });
  assert.equal(await grid.mount(), true);
  return titles;
}

test('the built grid receives all five desktop sheets in their approved column order', async () => {
  const vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)),
    configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
  try {
    const { jobColumns } = await vite.ssrLoadModule('/src/ui/jobs-list.tsx') as typeof import('../ui/jobs-list.tsx');
    const { customerColumns } = await vite.ssrLoadModule('/src/billing/CustomersScreen.tsx') as typeof import('../billing/CustomersScreen.tsx');
    const { registerColumns } = await vite.ssrLoadModule('/src/billing/InvoicesScreen.tsx') as typeof import('../billing/InvoicesScreen.tsx');
    const drawn = {
      jobs: await drawnColumns(jobColumns),
      customers: await drawnColumns(customerColumns),
      invoices: await drawnColumns(registerColumns),
      schedule: await drawnColumns(scheduleColumns),
      estimate: await drawnColumns(estimateColumns),
    };
    assert.deepEqual(drawn, {
      jobs: ['Job', 'Customer', 'Site', 'Stage'],
      customers: ['Name', 'Phone', 'Billing address'],
      invoices: ['Number', 'Date', 'Customer', 'For', 'Total', 'Status'],
      schedule: ['Confirmed', 'Task', 'Contractor', 'Start', 'Days', 'Finish', 'After', 'Done'],
      estimate: ['Code', 'Item', 'Lines', 'Qty', 'Unit', 'Unit cost', 'My cost', 'Markup', 'Tax', 'Total', 'Helper'],
    });
  } finally {
    await vite.close();
  }
});
