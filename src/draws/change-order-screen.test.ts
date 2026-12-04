import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { activeChangeOrderConfirmation, commitDraftField, draftKey, emptyContingencyForm, operationRequestFor, typedDraft, type ChangeOrderConfirmation, type DraftAccess } from './client.ts';
import { drawsScreenHooks } from './http-transport.ts';
import { buildDraftPacketPreview, sha256HexBytes, verifyPacket } from './packet.ts';
import { drawSheetRows, lineKey } from './draws-sheet.ts';
import { addContingencyRow, createDraft, drawHelperRows, findLine, findDraw, setLineAmount, setLineNote } from './engine.ts';
import { addChangeOrder, updateChangeOrder } from './change-orders.ts';
import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { errorMessage, formatMoney, parseMoney, type DrawPacketSnapshot } from './model.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { drawColumnAmounts } from './sheet-figures.ts';

let vite: ViteDevServer;
before(async () => {
  vite = await createServer({
    configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
});
after(async () => { await vite?.close(); });

test('confirmation only applies to its own order and while that order is eligible', () => {
  const approval: ChangeOrderConfirmation = { type: 'approve_change_order', changeOrderId: 'co-a', approvedBy: 'Synthetic Customer', approvedOn: '2026-11-30' };
  const order = { changeOrderId: 'co-a', status: 'draft' } as const;
  assert.equal(activeChangeOrderConfirmation(approval, order, false), approval);
  assert.equal(activeChangeOrderConfirmation(approval, { ...order, changeOrderId: 'co-b' }, false), null);
  assert.equal(activeChangeOrderConfirmation(approval, { ...order, status: 'approved' }, false), null);
  const voiding: ChangeOrderConfirmation = { type: 'void_change_order', changeOrderId: 'co-a', reason: 'Scope changed' };
  assert.equal(activeChangeOrderConfirmation(voiding, { ...order, status: 'approved' }, true), voiding);
  assert.equal(activeChangeOrderConfirmation(voiding, { ...order, status: 'approved' }, false), null);
  const removal: ChangeOrderConfirmation = { type: 'remove_change_order', changeOrderId: 'co-a' };
  assert.equal(activeChangeOrderConfirmation(removal, order, false), removal);
  assert.equal(activeChangeOrderConfirmation(removal, { ...order, changeOrderId: 'co-b' }, false), null);
  assert.equal(activeChangeOrderConfirmation(removal, { ...order, status: 'approved' }, true), null);
  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /key=\{JSON\.stringify\(\[draw\.drawId, paneOrder\.changeOrderId\]\)\}/);
  const pane = readFileSync(new URL('./ChangeOrderPane.tsx', import.meta.url), 'utf8');
  assert.match(pane, /<button type="button"[^>]+disabled=\{busy\}\s+onClick=\{async \(\) => \{ const refusal = await controls\.apply\(active\)/);
});

test('change-order refusals produce a message underneath only their own sheet row', async () => {
  const { changeOrderMessageRow } = await vite.ssrLoadModule('/src/draws/ChangeOrderPane.tsx') as typeof import('./ChangeOrderPane.tsx');
  const controls = {
    errors: { 'line:co-a': 'This order has already billed.' },
    setProblem: () => {},
    addRow: { form: { ...emptyContingencyForm(), error: 'Enter an amount.' }, edit: () => {}, discard: () => {}, add: () => {} },
  };
  assert.deepEqual(changeOrderMessageRow('line:co-b', controls), []);
  assert.deepEqual(changeOrderMessageRow('line:co-a', controls).map(({ key, fallback }) => [key, fallback]), [['line:co-a:change-order-message', 'This order has already billed.']]);
  assert.deepEqual(changeOrderMessageRow('change-orders-add', controls).map(({ key, fallback }) => [key, fallback]), [['change-orders-add:change-order-message', 'Enter an amount.']]);
});

test('both add rows and editable amount cells use only the selected draft column', async () => {
  const { changeOrderSheetRows } = await vite.ssrLoadModule('/src/draws/ChangeOrderPane.tsx') as typeof import('./ChangeOrderPane.tsx');
  const { sheetRowsFor } = await vite.ssrLoadModule('/src/draws/DrawsSheet.tsx') as typeof import('./DrawsSheet.tsx');
  const book = createDraft(createDraft(syntheticDrawBook(), 'older'), 'selected');
  const draw = book.draws[1]!;
  const amounts = drawColumnAmounts(book, book.draws);
  const form = emptyContingencyForm();
  const noop = () => {};
  const context = {
    book, draw, amounts, form, locked: false, busy: false, drafts: {}, editForm: noop, add: noop, discard: noop, open: noop,
    apply: async () => null,
  };
  const rows = drawSheetRows(book, drawHelperRows(book, draw.drawId), book.draws, amounts, true);
  const line = rows.find((row) => row.kind === 'line')!;
  const [editable] = sheetRowsFor(line, context);
  assert.deepEqual(editable?.editable, ['draw:selected', 'percent', 'note']);
  const [contingency] = sheetRowsFor(rows.find((row) => row.kind === 'add')!, context);
  const [order] = changeOrderSheetRows(rows.find((row) => row.kind === 'change-order-add')!, {
    apply: context.apply, errors: {}, setProblem: noop, addRow: { form, edit: noop, discard: noop, add: noop },
  }, context)!;
  for (const row of [contingency, order]) assert.deepEqual(Object.keys(row!.cells).filter((key) => key.startsWith('draw:')), ['draw:selected']);
  const [issued] = sheetRowsFor(line, { ...context, locked: true, draw: { ...draw, status: 'issued' } });
  assert.deepEqual(issued?.editable, []);
  assert.doesNotMatch(renderToStaticMarkup(issued?.cells['draw:selected']), /Amount choices|<input/);
});

test('adding a draft order attribution preserves its sheet key, pending note text and editable cell', async () => {
  const { changeOrderSheetRows } = await vite.ssrLoadModule('/src/draws/ChangeOrderPane.tsx') as typeof import('./ChangeOrderPane.tsx');
  const { DraftContext } = await vite.ssrLoadModule('/src/draws/useDraft.ts') as typeof import('./useDraft.ts');
  const order = { changeOrderId: 'co-a', description: 'Extra panel', amountCents: 1234, taxable: false };
  const original = addChangeOrder(createDraft(syntheticDrawBook(), 'd1'), order);
  const moved = updateChangeOrder(original, order.changeOrderId, { attributedLineId: 'ln-foundation' });
  const form = emptyContingencyForm();
  const noop = () => {};
  const apply = async () => null;
  const pending = typedDraft('Panel deta', '', 'dirty')!;
  const drafts = { [draftKey('note', 'd1', order.changeOrderId)]: pending };
  const controls = { apply, errors: {}, setProblem: noop, addRow: { form, edit: noop, discard: noop, add: noop } };
  function renderDraft(book: typeof original) {
    const draw = book.draws[0]!;
    const amounts = drawColumnAmounts(book, book.draws);
    const sheet = drawSheetRows(book, drawHelperRows(book, draw.drawId), book.draws, amounts, true);
    const position = sheet.findIndex((row) => row.key === lineKey(order.changeOrderId));
    const [row] = changeOrderSheetRows(sheet[position]!, controls, { busy: false, locked: false, draw, amounts, apply, drafts, open: noop })!;
    const note = renderToStaticMarkup(createElement(DraftContext.Provider, {
      value: { drafts, setDraft: noop, updateDraft: noop },
    }, row!.cells.note));
    return { anchor: sheet[position - 1]?.key, row: row!, item: renderToStaticMarkup(row!.cells.item), note };
  }
  const before = renderDraft(original);
  const after = renderDraft(moved);
  assert.equal(before.anchor, 'band:change-orders');
  assert.equal(after.anchor, 'line:ln-foundation');
  assert.equal(before.row.key, after.row.key);
  assert.deepEqual(after.row.editable, ['note']);
  assert.doesNotMatch(before.item, /cell-indent/);
  assert.match(after.item, /cell-indent.*CO draft · Extra panel/);
  assert.match(after.note, /value="Panel deta"/);
  assert.equal(before.note, after.note);
});

test('an attributed Contingency charge keeps its second-line reference and its own amount', async () => {
  const { sheetRowsFor } = await vite.ssrLoadModule('/src/draws/DrawsSheet.tsx') as typeof import('./DrawsSheet.tsx');
  const book = addContingencyRow(createDraft(syntheticDrawBook(), 'd1'), 'd1', {
    rowId: 'synthetic-charge', taxable: false, description: 'Extra fasteners', amountCents: 1234, attributedLineId: 'ln-foundation', costCode: '0310',
  });
  const draw = book.draws[0]!;
  const amounts = drawColumnAmounts(book, book.draws);
  const row = drawSheetRows(book, drawHelperRows(book, draw.drawId), book.draws, amounts, true).find((row) => row.kind === 'contingency');
  assert.ok(row);
  const noop = () => {};
  const [rendered] = sheetRowsFor(row, {
    book, draw, amounts, locked: false, busy: false, drafts: {}, form: emptyContingencyForm(),
    apply: async () => null, open: noop, editForm: noop, add: noop, discard: noop,
  });
  assert.match(renderToStaticMarkup(rendered?.cells.item), /cell-indent.*Contingency · Extra fasteners.*row-narrow">For Foundation · Cost code 0310/);
  assert.match(renderToStaticMarkup(rendered?.cells['draw:d1']), /\$12\.34/);
});

test('the helper and the cell show the same draft Note and its saved amount marker', async () => {
  const { drawNoteProps, PanelNote, sheetRowsFor } = await vite.ssrLoadModule('/src/draws/DrawsSheet.tsx') as typeof import('./DrawsSheet.tsx');
  const { DraftContext } = await vite.ssrLoadModule('/src/draws/useDraft.ts') as typeof import('./useDraft.ts');
  const book = setLineNote(createDraft(syntheticDrawBook(), 'synthetic-storage-key'), 'synthetic-storage-key', 'ln-foundation', 'Forms stripped');
  const draw = book.draws[0]!;
  const amounts = drawColumnAmounts(book, book.draws);
  const rows = drawSheetRows(book, drawHelperRows(book, draw.drawId), book.draws, amounts, true);
  const row = rows.find(({ key }) => key === 'line:ln-foundation')!;
  const drafts = { [draftKey('note', draw.drawId, 'ln-foundation')]: typedDraft('Forms handed over', 'Forms stripped', 'dirty')! };
  const noop = () => {};
  const apply = async () => null;
  const [rendered] = sheetRowsFor(row, {
    book, draw, amounts, drafts, locked: false, busy: false, form: emptyContingencyForm(),
    apply, open: noop, editForm: noop, add: noop, discard: noop,
  });
  const inDraft = { value: { drafts, setDraft: noop, updateDraft: noop } };
  const fields = renderToStaticMarkup(createElement(DraftContext.Provider, inDraft,
    rendered?.cells.note, createElement(PanelNote, drawNoteProps(draw, 'ln-foundation', false, apply))));
  assert.equal(fields.match(/value="Forms handed over"/g)?.length, 2);
  const amount = renderToStaticMarkup(createElement(DraftContext.Provider, inDraft, rendered?.cells[`draw:${draw.drawId}`]));
  assert.match(amount, /class="draw-note-mark"[^>]*aria-label="Has a note"/);
});

test('Draws puts the same job figures above the sheet and keeps the picker in the header', async () => {
  const { DrawsScreen } = await vite.ssrLoadModule('/src/draws/DrawsScreen.tsx') as typeof import('./DrawsScreen.tsx');
  let book = setLineAmount(createDraft(syntheticDrawBook(), 'synthetic-issued'), 'synthetic-issued', 'ln-foundation', 500_000);
  book = applyDrawCommand(book, { type: 'issue_draw', drawId: 'synthetic-issued' }, {
    actor: { kind: 'person' }, requestId: 'synthetic-issue', now: '2026-11-30T12:00:00.000Z', chargeId: 'synthetic-issue',
  });
  book = createDraft(book, 'synthetic-working');
  const html = renderToStaticMarkup(createElement(DrawsScreen, { initialBook: book }));
  const header = html.slice(0, html.indexOf('</header>'));
  const summary = html.slice(html.indexOf('class="draws-job-summary'), html.indexOf('class="sheet-grid'));
  assert.match(header, /Draw 1, issued.*Draw 2, draft/);
  assert.doesNotMatch(header, /Contract|Billed|Contingency/);
  assert.match(summary, /Contract <strong[^>]*>\$48,000\.00<\/strong>.*Billed <strong[^>]*>\$5,000\.00<\/strong> \(10%\).*Left <strong[^>]*>\$43,000\.00<\/strong>.*Contingency.*\$5,000\.00 left/);
});

test('the change order helper styles its attribution and Void and omits missing cost figures', async () => {
  const { ChangeOrderPane } = await vite.ssrLoadModule('/src/draws/ChangeOrderPane.tsx') as typeof import('./ChangeOrderPane.tsx');
  const { DrawHelperPanel } = await vite.ssrLoadModule('/src/draws/DrawHelperPanel.tsx') as typeof import('./DrawHelperPanel.tsx');
  const { DraftContext } = await vite.ssrLoadModule('/src/draws/useDraft.ts') as typeof import('./useDraft.ts');
  let book = createDraft(syntheticDrawBook(), 'active-draw');
  book.lines[0]!.label = 'Framing labor for the upper floor of the synthetic workshop';
  book = addChangeOrder(book, { changeOrderId: 'order', description: 'Extra blocking', amountCents: 1234, taxable: false, attributedLineId: 'ln-foundation' });
  book = applyDrawCommand(book, { type: 'approve_change_order', changeOrderId: 'order', approvedBy: 'Synthetic Owner', approvedOn: '2026-11-29' }, {
    actor: { kind: 'person' }, requestId: 'synthetic-approval', now: '2026-11-30T12:00:00.000Z', chargeId: 'synthetic-approval',
  });
  const noop = () => {};
  const controls = { apply: async () => null, errors: {}, setProblem: noop, addRow: { form: emptyContingencyForm(), edit: noop, discard: noop, add: noop } };
  const row = drawHelperRows(book, 'active-draw').find(({ lineId }) => lineId === 'order')!;
  const pane = createElement(ChangeOrderPane, {
    order: book.changeOrders![0]!, lines: book.lines, canVoid: true, busy: false, controls, documents: new Map(),
  }, createElement(DrawHelperPanel, { row, locked: false, changeOrder: true,
    onUseSuggestion: noop, onOverride: async () => null, onManualCost: async () => null, onMarkup: async () => null }));
  const html = renderToStaticMarkup(createElement(DraftContext.Provider, { value: { drafts: {}, setDraft: noop, updateDraft: noop } }, pane));
  assert.match(html, /<dd class="draw-order-for">Framing labor for the upper floor of the synthetic workshop<\/dd>/);
  assert.match(html, /Profit status: .*Not figured.*class="button button-danger">Void…/);
  assert.doesNotMatch(html, /data-helper-figures="profit"|<dt>Suggested<\/dt>/);
  const css = readFileSync(new URL('./draws.css', import.meta.url), 'utf8');
  assert.match(css, /\.draw-order-for \{[^}]*overflow-wrap: anywhere;[^}]*white-space: normal;/);
});

for (const { name, typed, closes, amountCents } of [
  { name: 'saves the typed amount first', typed: '23.45', closes: true, amountCents: 2345 },
  { name: 'keeps the refused text and leaves the line open', typed: '10000.01', closes: false, amountCents: 0 },
]) {
  test(`Line finished on a Cost-Plus line ${name}`, async () => {
    const { finishDrawLine } = await vite.ssrLoadModule('/src/draws/DrawsSheet.tsx') as typeof import('./DrawsSheet.tsx');
    const lineId = 'ln-foundation';
    const drawId = 'd1';
    const fixture = syntheticDrawBook();
    Object.assign(findLine(fixture, lineId), { pricing: 'cost_plus', manualCostCents: 1_000_000, markupBps: 0 });
    let book = createDraft(fixture, drawId);
    const entry = () => findDraw(book, drawId).entries.find((line) => line.lineId === lineId);
    const calls: DrawCommand['type'][] = [];
    let draft = typedDraft(typed, formatMoney(0), 'dirty');
    const access: DraftAccess = {
      read: () => draft,
      savedText: () => formatMoney(entry()?.currentCents ?? 0),
      update: (change) => { draft = change(draft); },
    };
    const apply = async (command: DrawCommand) => {
      calls.push(command.type);
      try {
        book = applyDrawCommand(book, command, {
          actor: { kind: 'person', label: 'Synthetic person' }, requestId: 'test', now: '2026-11-30T12:00:00.000Z', chargeId: 'test',
        });
        return null;
      } catch (error) {
        return errorMessage(error);
      }
    };
    const commitAmount = () => commitDraftField(access, {
      parse: parseMoney, saved: 0, toText: formatMoney, normalize: true,
      send: (currentCents) => {
        assert.ok(currentCents !== null, 'the input is a number of cents');
        return apply({ type: 'set_line_amount', drawId, lineId, currentCents });
      },
    });
    await finishDrawLine(commitAmount, lineId, apply);
    assert.deepEqual(calls, closes ? ['set_line_amount', 'mark_line_done'] : ['set_line_amount']);
    assert.equal(findLine(book, lineId).done, closes);
    assert.equal(entry()?.currentCents ?? 0, amountCents);
    if (closes) assert.equal(draft?.error ?? null, null);
    else {
      assert.equal(draft?.text, typed);
      assert.match(draft?.error ?? '', /limit|allowance|approved/i);
    }
  });
}

test('the printed packet places a charged note beneath its line and renders the earlier packet without notes', async () => {
  const { DrawPacket } = await vite.ssrLoadModule('/src/draws/DrawPacket.tsx') as typeof import('./DrawPacket.tsx');
  const older: DrawPacketSnapshot = JSON.parse(readFileSync(new URL('../../checks/fixtures/draw-packet-before-items.json', import.meta.url), 'utf8'));
  assert.ok(verifyPacket(older));
  const oldHtml = renderToStaticMarkup(createElement(DrawPacket, { packet: older }));
  assert.match(oldHtml, /<th[^>]*>Materials<\/th>/);
  assert.doesNotMatch(oldHtml, /packet-line-note/);

  let book = createDraft(syntheticDrawBook(), 'd1');
  book = setLineNote(book, 'd1', 'ln-foundation', 'Forms stripped');
  book = setLineNote(book, 'd1', 'ln-grading', 'Uncharged note');
  book = setLineAmount(book, 'd1', 'ln-foundation', 100);
  const html = renderToStaticMarkup(createElement(DrawPacket, { packet: buildDraftPacketPreview(book, 'd1') }));
  assert.match(html, /Foundation<div class="draws-meta packet-line-note">Forms stripped<\/div><\/th>/);
  assert.doesNotMatch(html, /Uncharged note/);
});

test('signed copies go through the catalog and open only if the read matches the saved fingerprint', async () => {
  const bytes = new TextEncoder().encode('Synthetic signed copy');
  const sha256 = sha256HexBytes(bytes);
  const document = { fileName: 'signed-synthetic.txt', mediaType: 'text/plain', byteLength: bytes.length, sha256 };
  const bytesBase64 = Buffer.from(bytes).toString('base64');
  assert.deepEqual(operationRequestFor('job-synthetic', {
    command: { type: 'attach_change_order_document', changeOrderId: 'co-a', document }, requestId: 'req-a', baseRevision: 7, documentBytes: bytes,
  }), {
    name: 'draws.attach_change_order_document',
    input: { jobId: 'job-synthetic', requestId: 'req-a', baseRevision: 7, changeOrderId: 'co-a', documentBase64: bytesBase64, document: { fileName: document.fileName, mediaType: document.mediaType } },
  });
  const fetcher: typeof fetch = async (address, init) => {
    assert.equal(address, '/api/operations/draws.read_change_order_document');
    assert.deepEqual(JSON.parse(String(init?.body)), { input: { jobId: 'job-synthetic', changeOrderId: 'co-a' }, actor: { kind: 'person' } });
    return Response.json({ ok: true, result: { data: { document, sha256, bytesBase64 } } });
  };
  const { onReadChangeOrderDocument } = drawsScreenHooks('job-synthetic', fetcher);
  assert.deepEqual(await onReadChangeOrderDocument('co-a', sha256), { name: document.fileName, mediaType: document.mediaType, bytes });
  assert.equal(await onReadChangeOrderDocument('co-a', '0'.repeat(64)), null);
});
