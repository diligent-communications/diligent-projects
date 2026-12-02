import { applyDrawCommand, type DrawCommand } from '../src/draws/commands.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import type { ChangeOrderDetails, DrawAuthorization, DrawBook } from '../src/draws/model.ts';
import { buildDraftPacketPreview, reprintPacket } from '../src/draws/packet.ts';

export const authorization: DrawAuthorization = {
  body: 'Synthetic review sentence one.\nSynthetic review sentence two.', sample: false,
};

export function reprintWorked(book: DrawBook, drawId: string) {
  const packet = reprintPacket(book, drawId);
  if (packet.schema !== 'draw-packet/v2' || !packet.paper) throw new Error('Expected a v2 paper fixture.');
  return { ...packet, paper: packet.paper };
}

export function paperCommands(book: DrawBook, commands: DrawCommand[], wording?: DrawAuthorization, orderWording?: DrawAuthorization) {
  return commands.reduce((next, command, index) => applyDrawCommand(next, command, {
    actor: { kind: 'agent' }, requestId: `paper-test-${index}`, now: '2041-04-07T12:00:00.000Z',
    chargeId: `paper-charge-${index}`, authorization: wording,
    changeOrderAuthorization: orderWording,
  }), book);
}

export function workedDrawPaper(orderDetails: Partial<Record<number, ChangeOrderDetails>> = {}, orderWording?: DrawAuthorization, mixedInvoiceTax = false) {
  const book = syntheticDrawBook(825);
  book.jobLabel = 'Training Workshop';
  book.categories[0]!.code = '1100';
  book.contingency.fundedCents = 2777;
  book.lines = [
    ...[[217, 'Face panel'], [6682, 'Entry frame'], [1783, 'Door fitting'], [1583, 'Electrical check'], [3582, 'Cabinet set']].map(([cents, label], i) => ({
      ...book.lines[0]!, lineId: `scope-${i + 1}`, label: String(label), approvedCents: Number(cents),
      itemId: `item-${i + 1}`, itemCode: `111${i + 1}`, itemName: `Joinery ${i + 1}`,
    })),
    { ...book.lines[1]!, lineId: 'cost-entry', label: 'Finish supplies', approvedCents: 4806,
      pricing: 'cost_plus', itemId: 'supplies', itemCode: '2101', itemName: 'Finishing' },
  ];
  if (mixedInvoiceTax) book.lines[2]!.taxable = false;
  book.lines[4]!.group = { taxableGrossCents: mixedInvoiceTax ? 2596 : 3582, children: [{ lineId: 'cabinet-child', costCents: 3000, name: 'Cabinet component' }] };
  const commands: DrawCommand[] = [];
  for (const [number, amountCents, description] of [[1, 4531, 'Add window stops'], [2, 1839, 'Fit vent grille']] as const) {
    const changeOrderId = `order-${number}`;
    commands.push({ type: 'add_change_order', changeOrder: { changeOrderId, amountCents, description, taxable: true, ...orderDetails[number] } },
      { type: 'approve_change_order', changeOrderId, approvedBy: 'Synthetic Customer', approvedOn: '2041-04-06' });
  }
  const amounts = (drawId: string, entries: [string, number][]): DrawCommand[] =>
    entries.map(([lineId, currentCents]) => ({ type: 'set_line_amount', drawId, lineId, currentCents }));
  commands.push({ type: 'create_draft', drawId: 'first' }, ...amounts('first', [['scope-1', 109], ['scope-2', 2506], ['scope-3', 446]]),
    { type: 'issue_draw', drawId: 'first', issueDate: '2041-04-07' });
  const beforeCosts = paperCommands(book, commands, authorization, orderWording);
  const progress = paperCommands(beforeCosts, [
    { type: 'set_manual_cost', lineId: 'cost-entry', manualCostCents: 1002 },
    { type: 'create_draft', drawId: 'second' },
    ...amounts('second', [['scope-1', 54], ['scope-2', 2004], ['scope-3', 666], ['scope-5', 1182], ['cost-entry', 1302], ['order-1', 1985]]),
    { type: 'set_line_note', drawId: 'second', lineId: 'scope-1', note: 'Finish checked during the mock inspection.' },
    { type: 'set_line_note', drawId: 'second', lineId: 'scope-4', note: 'This is a synthetic unbilled note.' },
    { type: 'add_contingency_row', drawId: 'second', row: {
      taxable: true, rowId: 'reserve-1', description: 'Extra threshold', amountCents: 1589, attributedLineId: 'scope-3', costCode: '1113',
    } },
  ], authorization, orderWording);
  const first = reprintWorked(progress, 'first');
  const draft = buildDraftPacketPreview(progress, 'second', authorization, orderWording);
  const final = paperCommands(progress, [
    { type: 'issue_draw', drawId: 'second', issueDate: '2041-04-07' },
    { type: 'set_manual_cost', lineId: 'cost-entry', manualCostCents: 2232 },
    { type: 'set_manual_cost', lineId: 'cost-entry', manualCostCents: 3700 },
    { type: 'create_draft', drawId: 'third' },
    { type: 'mark_draw_final', drawId: 'third', final: true },
    ...amounts('third', [
      ['scope-1', 54], ['scope-2', 2172], ['scope-3', 671], ['scope-4', 1583], ['scope-5', 2400], ['cost-entry', 3505],
      ['order-1', 2546], ['order-2', 1839],
    ]),
    { type: 'add_contingency_row', drawId: 'third', row: {
      taxable: true, rowId: 'reserve-2', description: 'Extra trim', amountCents: 1188, attributedLineId: null, costCode: '1115',
    } },
  ], authorization, orderWording);
  return { first, beforeCosts, draft, progress, second: reprintWorked(final, 'second'), final, third: buildDraftPacketPreview(final, 'third', authorization, orderWording) };
}

export function overflowDrawPaper() {
  const book = syntheticDrawBook(0);
  book.jobLabel = 'Training Shop Expansion';
  book.lines = Array.from({ length: 38 }, (_, i) => ({
    ...book.lines[0]!, lineId: `example-${i + 1}`, label: `Training task ${String(i + 1).padStart(2, '0')}`,
    itemCode: `31${i + 10}`, itemName: `Example assembly ${i + 1}`, approvedCents: 500 + 2 * i,
  }));
  return paperCommands(book, [
    { type: 'create_draft', drawId: 'overflow' },
    ...book.lines.map((line): DrawCommand => ({
      type: 'set_line_amount', drawId: 'overflow', lineId: line.lineId, currentCents: line.approvedCents / 2,
    })),
    { type: 'issue_draw', drawId: 'overflow', issueDate: '2041-04-07' },
  ], authorization);
}
