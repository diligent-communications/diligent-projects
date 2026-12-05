import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { InvoiceFace } from '../src/billing/model.ts';
import { verifyFace } from '../src/billing/engine.ts';
import { drawHelperRows } from '../src/draws/engine.ts';
import { drawSheetRows } from '../src/draws/draws-sheet.ts';
import { groupedTaxablePart, splitBilledGrossCents } from '../src/draws/line-tax.ts';
import type { DrawBook, DrawLine, DrawPacketSnapshot } from '../src/draws/model.ts';
import { verifyPacket } from '../src/draws/packet.ts';
import { estimateRows, groupedEstimateAmounts, putItem, readEstimateDraft, type StructuredEstimate } from '../src/estimate/model.ts';
import { starterTemplate } from '../src/estimate/templates.ts';
import { buildPacket, estimatePacketDigest } from '../src/jobs/packet.ts';
import { estimateSheetRows } from '../src/ui/estimate-sheet.ts';
import { saveAppSnapshot } from './estimate-operations.ts';
import { createJobStore } from './job-store.ts';
import { runOperation } from './operations.ts';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-grouped-items-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const jobId = 'synthetic-grouped';
  const call = (name: string, fields: Record<string, unknown> = {}) =>
    runOperation(store, name, name.startsWith('billing.') ? fields : { jobId, ...fields }, { kind: 'agent' });
  const ok = <Result = { revision: number }>(name: string, fields?: Record<string, unknown>) => {
    const answer = call(name, fields);
    if (!answer.ok) assert.fail(`${answer.error.code}: ${answer.error.message}`);
    return answer.result as Result;
  };
  const refused = (name: string, fields: Record<string, unknown>, code: string) => {
    const answer = call(name, fields);
    assert.ok(!answer.ok);
    assert.equal(answer.error.code, code);
    if (code.startsWith('grouped_')) assert.match(answer.error.message, /Synthetic package/);
  };
  ok('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' });
  ok('estimate.start', { baseRevision: 1, requestId: 'start' });
  const { snapshot } = store.readJob(jobId)!;
  const baseline = readEstimateDraft(snapshot.draft!);
  // A line shares the item ID, which flat records allowed. They must never share one Draw identity.
  const itemId = 'group-scope';
  const category = baseline.categories[0]!;
  const lines = [500, 1500, 820].map((unitCostCents, index) => ({
    ...baseline.lines[0]!, lineId: [itemId, 'install', 'exempt'][index]!, itemId,
    categoryId: category.categoryId, name: ['Synthetic materials', 'Synthetic install', 'Synthetic exempt'][index]!,
    quantityThousandths: 1000, unitCostCents, markupBps: null, taxable: index < 2,
  }));
  const draft: StructuredEstimate = { ...baseline, defaultMarkupBps: 2000, taxRateBps: 825,
    categories: [category], items: [{ itemId, categoryId: category.categoryId, code: '0310', name: 'Synthetic package' }], lines,
  };
  const ordinary = { ...snapshot, draft };
  saveAppSnapshot(store, jobId, { baseRevision: 2, opId: 'seed', snapshot: ordinary }, { kind: 'person' });
  const put = (grouped: boolean, baseRevision: number, requestId: string) => ({ itemId, grouped, baseRevision, requestId });
  return { store, jobId, call, ok, refused, put, draft, ordinary };
}

test('grouping changes the billable unit, with one frozen paper and cumulative invoices at the issue figures', (t) => {
  const { store, jobId, ok, refused, put, draft, ordinary } = fixture(t);
  const original = buildPacket(ordinary, 3, starterTemplate);
  assert.deepEqual(original.lines.map((line) => line.totalCents), [650, 1949, 984]);
  assert.equal(original.contractorChargeCents, 3583);
  assert.equal(ok<{ items: { grouped: boolean }[] }>('estimate.read').items[0]?.grouped, false);
  const { revision: estimateRevision } = ok('estimate.put_item', put(true, 3, 'group'));
  const grouped = store.readJob(jobId)!.snapshot.draft!;
  const working = buildPacket({ ...ordinary, draft: grouped }, estimateRevision, starterTemplate);
  const amounts = { costCents: 2820, afterMarkupCents: 3384, taxCents: 198, totalCents: 3582 };
  assert.deepEqual(working.amounts, amounts);
  assert.equal(working.lines.length, 1);
  const [line] = working.lines;
  assert.ok(line);
  const lineId = line.id;
  assert.notEqual(lineId, draft.items[0]!.itemId);
  assert.deepEqual([line.name, line.totalCents, line.chargeCents, line.taxCents, line.group?.taxableGrossCents],
    ['Synthetic package', 3582, 3384, 198, 2598]);
  assert.deepEqual(line.group?.children, draft.lines.map(({ lineId, taxable }) => ({ lineId, taxable })));
  assert.equal(JSON.stringify(working).includes('Synthetic install'), false);
  const read = ok<{ items: { grouped: boolean; amounts: Omit<typeof amounts, 'costCents'> }[]; amounts: typeof amounts }>('estimate.read');
  assert.deepEqual(read.amounts, amounts);
  assert.deepEqual([read.items[0]?.grouped, read.items[0]?.amounts], [true, { afterMarkupCents: 3384, taxCents: 198, totalCents: 3582 }]);
  const sheet = estimateSheetRows(estimateRows(starterTemplate, grouped), readEstimateDraft(grouped), { open: new Set([draft.items[0]!.itemId]) });
  assert.deepEqual(sheet.filter((row) => row.kind === 'category' || row.kind === 'item' || row.kind === 'total').map((row) => row.totalCents), [3582, 3582, 3582]);
  assert.deepEqual(sheet.filter((row) => row.kind === 'line').map((row) => row.line.projection.totalCents), [650, 1949, 984]);

  refused('estimate.accept', { estimateRevision, requestId: 'cost-plus', pricing: 'cost_plus' }, 'grouped_item_cost_plus');
  refused('estimate.accept', { estimateRevision, requestId: 'cost-plus-child', costPlus: { lineIds: ['install'] } }, 'grouped_item_cost_plus');
  let { revision } = ok('estimate.accept', { estimateRevision, requestId: 'accept', contingencyCents: 1000 });
  const { packet } = ok<{ packet: typeof working }>('preview.read');
  assert.deepEqual(packet.lines, working.lines);
  assert.equal(packet.taxRateBps, 825);
  assert.equal(packet.digest, estimatePacketDigest(packet));
  assert.notEqual(estimatePacketDigest({ ...packet, lines: original.lines } as typeof packet), packet.digest);
  refused('estimate.put_item', put(false, estimateRevision, 'locked'), 'estimate_locked');
  assert.throws(() => saveAppSnapshot(store, jobId, { baseRevision: estimateRevision, opId: 'app-locked', snapshot: ordinary }, { kind: 'person' }),
    { code: 'estimate_locked' });
  const write = (name: string, requestId: string, fields: Record<string, unknown>) => {
    const answer = ok<{ revision: number; invoice?: { invoiceId: string } }>(name, { baseRevision: revision, requestId, ...fields });
    revision = answer.revision;
    return answer.invoice;
  };
  const getBook = () => ok<{ data: { book: DrawBook } }>('draws.get_book').data.book;
  assert.deepEqual(getBook().lines.map((row) => [row.lineId, row.label, row.costCode, row.approvedCents, row.group?.taxableGrossCents]),
    [[lineId, 'Synthetic package', '0310', 3582, 2598]]);
  write('contract.record_signed', 'signed', { signedBy: 'Synthetic Customer', signedOn: '2020-01-01' });
  write('draws.create_draft', 'first', { drawId: 'first' });
  write('draws.apply_percent_complete', 'percent', { drawId: 'first', lineId, percentCompleteBps: 3300 });
  write('draws.set_line_note', 'note', { drawId: 'first', lineId, note: 'Synthetic note' });
  refused('draws.set_line_amount', { baseRevision: revision, requestId: 'child', drawId: 'first', lineId: 'install', currentCents: 1 }, 'unknown_line');

  const finish = (drawId: string, expected: number[]) => {
    const { data: view } = ok<{ data: {
      helperRows: ReturnType<typeof drawHelperRows>; invoiceLines: InvoiceFace['lines']; totals: { taxableCents: number; grossCents: number };
    } }>('draws.get_draw', { drawId });
    const [row] = view.helperRows;
    assert.equal(view.helperRows.length, 1);
    assert.equal(row?.lineId, lineId);
    assert.equal(row?.group?.taxableGrossCents, 2598);
    assert.deepEqual(row?.group?.children.map((child) => child.costCents), [500, 1500, 820]);
    assert.deepEqual([row?.actualDrawCents, row?.unusedAllowanceCents, view.totals.taxableCents], [expected[0], expected[1], expected[2]]);
    const invoice = write('draws.issue_draw', `issue-${drawId}`, { drawId });
    assert.ok(invoice);
    const { data: paper } = ok<{ data: DrawPacketSnapshot }>('draws.reprint_packet', { drawId });
    const { face, digest } = ok<{ face: InvoiceFace; digest: string }>('billing.reprint_invoice', { invoiceId: invoice.invoiceId });
    assert.ok(verifyPacket(paper));
    assert.ok(verifyFace(face, digest));
    assert.deepEqual(view.invoiceLines, [{ lineId, description: 'Synthetic package', amountCents: expected[3], taxable: true }]);
    assert.deepEqual(face.lines, [{ ...view.invoiceLines[0]!, description: '0310 - Synthetic package — Synthetic package' }]);
    assert.deepEqual([face.taxCents, face.totalCents], [expected[4], expected[0]]);
    assert.deepEqual(paper.groups.flatMap(({ lines }) => lines.map(({ label, approvedCents }) => [label, approvedCents])), [['Synthetic package', 3582]]);
    return { face, paper };
  };
  const first = finish('first', [1182, 2400, 792, 1117, 65]);
  assert.equal(first.paper.groups[0]?.lines[0]?.note, 'Synthetic note');
  write('draws.create_draft', 'next', { drawId: 'next' });
  write('draws.set_line_amount', 'partial', { drawId: 'next', lineId, currentCents: 1_200 });
  const draftTax = () => ok<{ data: { invoiceLines: unknown; totals: unknown } }>('draws.get_draw', { drawId: 'next' }).data;
  const beforeFinish = draftTax();
  const signed = getBook().contract?.signings;
  assert.ok(signed?.length);
  write('draws.finish_line', 'release', { drawId: 'next', lineId, confirmedRevision: revision, confirmedCents: 1_200 });
  const afterFinish = draftTax();
  assert.deepEqual(afterFinish.invoiceLines, beforeFinish.invoiceLines);
  assert.deepEqual(afterFinish.totals, beforeFinish.totals);
  assert.equal(getBook().lines[0]?.group?.taxableGrossCents, 2598);
  write('draws.reopen_line', 'return', { drawId: 'next', lineId, confirmedRevision: revision, confirmedCents: 1_200 });
  assert.deepEqual(getBook().contract?.signings, signed);
  assert.deepEqual(ok<{ data: DrawPacketSnapshot }>('draws.reprint_packet', { drawId: 'first' }).data, first.paper);
  write('draws.bill_remainder', 'remainder', { drawId: 'next', lineId });
  const next = finish('next', [2400, 0, 1608, 2267, 133]);
  assert.equal(first.face.taxCents + next.face.taxCents, 198);
  write('draws.create_draft', 'attribution', { drawId: 'attribution' });
  write('draws.finish_line', 'done', { drawId: 'attribution', lineId, confirmedRevision: revision, confirmedCents: 0 });
  assert.equal(getBook().lines[0]?.done, true);

  write('draws.add_change_order', 'order', { changeOrder: { changeOrderId: 'order', description: 'Synthetic order',
    amountCents: 50, taxable: false, attributedLineId: 'install' } });
  write('draws.add_contingency_row', 'charge', { drawId: 'attribution', row: { rowId: 'charge', description: 'Synthetic charge',
    amountCents: 30, taxable: false, attributedLineId: 'exempt' } });
  const book = getBook();
  const rows = drawSheetRows(book, drawHelperRows(book, 'attribution'), book.draws, new Map(), true);
  const rowIndex = rows.findIndex((row) => row.kind === 'line' && row.line.lineId === lineId);
  assert.deepEqual(rows.slice(rowIndex + 1, rowIndex + 3).map((row) => [row.key, 'indented' in row && row.indented]),
    [['line:order', true], ['contingency:charge', true]]);
  write('estimate.unlock', 'unlock', { reason: 'Synthetic billed lock test' });
  refused('estimate.put_item', put(false, estimateRevision, 'already-billed'), 'grouped_item_billed');
  assert.throws(() => saveAppSnapshot(store, jobId, { baseRevision: estimateRevision, opId: 'app-toggle', snapshot: ordinary }, { kind: 'person' }),
    { code: 'grouped_item_billed', message: /Synthetic package/ });
  assert.deepEqual(ok<{ data: DrawPacketSnapshot }>('draws.reprint_packet', { drawId: 'first' }).data, first.paper);
});

test('an unbilled item can change its choice, while existing Cost-Plus terms refuse it', (t) => {
  const { store, jobId, ok, refused, put, ordinary } = fixture(t);
  const accepted = ok('estimate.accept', { requestId: 'accept', estimateRevision: 3 });
  ok('estimate.unlock', { baseRevision: accepted.revision, requestId: 'unlock', reason: 'Synthetic regroup' });
  const grouped = ok('estimate.put_item', put(true, 3, 'group'));
  const regrouped = ok<{ book: DrawBook; revision: number }>('estimate.accept', { requestId: 'regroup', estimateRevision: grouped.revision });
  assert.equal(regrouped.book.lines.length, 1);
  ok('estimate.unlock', { baseRevision: regrouped.revision, requestId: 'open-again', reason: 'Synthetic ungroup' });
  const ungrouped = ok('estimate.put_item', put(false, grouped.revision, 'ungroup'));
  const restored = ok<{ book: DrawBook }>('estimate.accept', { requestId: 'ungrouped', estimateRevision: ungrouped.revision });
  assert.deepEqual(restored.book.lines.map((line) => line.approvedCents), [650, 1949, 984]);

  const costJobId = 'synthetic-cost-plus';
  const created = runOperation(store, 'job.create', { jobId: costJobId, customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' }, { kind: 'agent' });
  assert.ok(created.ok);
  const snapshot = { ...ordinary, jobId: costJobId, draft: { ...ordinary.draft, jobId: costJobId } };
  saveAppSnapshot(store, costJobId, { baseRevision: 1, opId: 'cost-estimate', snapshot }, { kind: 'person' });
  const costPlus = ok('estimate.accept', { jobId: costJobId, requestId: 'accept-cost-plus', pricing: 'cost_plus' });
  refused('estimate.put_item', { ...put(true, 2, 'locked-cost-plus'), jobId: costJobId }, 'grouped_item_cost_plus');
  ok('estimate.unlock', { jobId: costJobId, baseRevision: costPlus.revision, requestId: 'unlock-cost-plus', reason: 'Synthetic test' });
  refused('estimate.put_item', { ...put(true, 2, 'group-cost-plus'), jobId: costJobId }, 'grouped_item_cost_plus');
  assert.equal(store.readJob(jobId)?.revision, ungrouped.revision);
});

test('grouping uses exact fractional costs and marked-up manual costs, leaves missing prices partial and splits whole-tax groups normally', (t) => {
  const { draft, ordinary } = fixture(t);
  const itemId = draft.items[0]!.itemId;
  const fractional = putItem({ ...draft, lines: draft.lines.map((line, index) => ({ ...line,
    quantityThousandths: 500, unitCostCents: 1,
    ...(index === 1 ? { link: 'overridden' as const, manualCostCents: 11 } : {}),
    ...(index === 2 ? { unitCostCents: null } : {}),
  })) }, { itemId, grouped: true });
  const amounts = groupedEstimateAmounts(fractional, fractional.lines);
  assert.deepEqual([amounts.afterMarkupCents, amounts.totalCents, amounts.taxCents, amounts.taxableGrossCents], [14, 15, 1, 15]);
  const packet = buildPacket({ ...ordinary, draft: fractional }, 3, starterTemplate);
  assert.deepEqual(packet.incomplete.map(({ name }) => name), ['Synthetic package']);
  assert.equal(packet.lines[0]?.totalCents, 15);

  const taxablePart = (grossCents: number, approvedCents: number, taxableGrossCents: number) => groupedTaxablePart(
    { approvedCents, group: { taxableGrossCents, children: [] } } satisfies Pick<DrawLine, 'approvedCents' | 'group'>, 0, grossCents)!;
  const part = taxablePart(40_000, 100_000, 54_125);
  assert.equal(part, 21_650);
  assert.deepEqual(splitBilledGrossCents(40_000, 825, part), { taxableNetCents: 20_000, netCents: 38_350, taxCents: 1650 });
  assert.equal(taxablePart(1182, 3582, 2598), 857);
  assert.equal(taxablePart(40_000, 100_000, 100_000), 40_000);
  assert.equal(taxablePart(40_000, 100_000, 0), 0);
  assert.equal(taxablePart(0, 0, 0), 0);
});

test('grouping changes only price rounding for calculated, manual-cost and default-markup children', (t) => {
  const { draft, ordinary } = fixture(t);
  const itemId = draft.items[0]!.itemId;
  const [calculated, manual, usesDefault] = draft.lines;
  assert.ok(calculated && manual && usesDefault);
  for (const { costs: [calculatedCost, manualCost, defaultCost], ordinaryPrices, groupedPrice, wholePrices } of [
    { costs: [1004, 10_002, 1005], ordinaryPrices: [1130, 12_002, 1307], groupedPrice: 14_438, wholePrices: false },
    { costs: [1000, 10_000, 1000], ordinaryPrices: [1125, 12_000, 1300], groupedPrice: 14_425, wholePrices: true },
  ] as const) {
    const priced: StructuredEstimate = { ...draft, defaultMarkupBps: 3000, lines: [
      { ...calculated, unitCostCents: calculatedCost, markupBps: 1250 },
      { ...manual, quantityThousandths: null, manualCostCents: manualCost, markupBps: 2000, link: 'overridden' },
      { ...usesDefault, unitCostCents: defaultCost, markupBps: null },
    ] };
    const ungrouped = buildPacket({ ...ordinary, draft: priced }, 3, starterTemplate);
    const grouped = buildPacket({ ...ordinary, draft: putItem(priced, { itemId, grouped: true }) }, 4, starterTemplate);
    const childPrices = ungrouped.lines.map((line) => line.chargeCents);
    const itemPrice = grouped.lines[0]?.chargeCents;
    assert.deepEqual(childPrices, ordinaryPrices);
    assert.equal(itemPrice, groupedPrice);
    const ungroupedTotal = childPrices.reduce((sum, price) => sum + price, 0);
    assert.ok(Math.abs(itemPrice - ungroupedTotal) < childPrices.length);
    if (wholePrices) assert.equal(itemPrice, ungroupedTotal);
  }
});
