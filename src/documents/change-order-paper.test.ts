import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorization, paperCommands, reprintWorked, workedDrawPaper } from '../../checks/draw-paper-fixture.ts';
import { make, sampleBusiness } from '../../checks/paper-fixture.ts';
import { drawPaper } from './draw-paper.ts';
import { framePaper } from './paper-frame.ts';
import { buildDraftPacketPreview, verifyPacket, type DrawPacketView } from '../draws/packet.ts';

const wording = { body: 'Synthetic shop authorization fixture.', sample: false };
const pageText = (packet: DrawPacketView) => framePaper(drawPaper(packet, sampleBusiness)).pages
  .map((page) => page.flatMap((command) => command.kind === 'text' ? [command.value] : []).join('\n'));

test('billed change orders follow the Schedule, include prior orders, and leave approved unbilled orders off the cover', () => {
  const result = workedDrawPaper({ 2: { scheduleImpactDays: 2, scope: 'Add a screen behind the vent.' } }, wording);
  const expanded = paperCommands(result.final, [
    { type: 'add_change_order', changeOrder: { taxable: false, changeOrderId: 'order-3', description: 'Move a bracket', amountCents: 1200, scheduleImpactDays: 0 } },
    { type: 'approve_change_order', changeOrderId: 'order-3', approvedBy: 'Offline Acceptor', approvedOn: '2041-04-06',
      scheduleImpactDays: 1, scope: 'Reuse the fasteners.' },
    { type: 'set_line_amount', drawId: 'third', lineId: 'order-3', currentCents: 600 },
    { type: 'add_change_order', changeOrder: { taxable: false, changeOrderId: 'order-4', description: 'Unbilled order', amountCents: 1200 } },
    { type: 'approve_change_order', changeOrderId: 'order-4', approvedBy: 'Offline Acceptor', approvedOn: '2041-04-06' },
  ]);
  const next = buildDraftPacketPreview(expanded, 'third', authorization, wording);
  const [cover, schedule, first, second, third] = pageText(next);
  assert.equal(pageText(next).length, 5);
  assert.match(cover!, /Change Order 1, Change Order 2, Change Order 3 are attached to this packet\./);
  assert.doesNotMatch(cover!, /Change Order 4/);
  assert.match(schedule!, /Schedule of Values[\s\S]*Unbilled order/);
  assert.match(first!, /CHANGE ORDER\nChange Order 1\nDRAFT NOT FOR SIGNATURE/);
  assert.match(first!, /Included with\nDRAFT Final Draw 3\nNot issued/);
  assert.match(first!, /PRICE CHANGE\n\$45\.31\nSCHEDULE IMPACT\nNone\nSTATUS\nApproved/);
  assert.match(first!, /Scope of the change\nNo description recorded for this change order\.\nApproval\nApproved/);
  assert.match(second!, /Change Order 2[\s\S]*\+2 days[\s\S]*Add a screen behind the vent\./);
  assert.match(third!, /Change Order 3[\s\S]*\+1 day\n[\s\S]*Reuse the fasteners\./);
  assert.doesNotMatch([first, second, third].join('\n'), /Authorization|SAMPLE|Offline Acceptor|2041-04-06/);
  assert.match(Buffer.from(make(drawPaper(next, sampleBusiness))).toString('latin1'), /\(CHANGE ORDER\) Tj/);
});

test('issued layout shows the Draw date and business signer and digests the optional wording', () => {
  const { second, progress } = workedDrawPaper({ 1: { scheduleImpactDays: 0, scope: '  Fit stops at both jambs.  ' } }, wording);
  const orderPage = framePaper(drawPaper(second, sampleBusiness)).pages[2]!;
  const printed = pageText(second)[2]!;
  assert.match(printed, /Included with\nDraw 2\nApril 7, 2041/);
  assert.match(printed, /SCHEDULE IMPACT\nNone/);
  assert.match(printed, /Scope of the change\nFit stops at both jambs\./);
  assert.match(printed, /Authorization\nSynthetic shop authorization fixture\./);
  assert.doesNotMatch(printed, /Synthetic Customer|April 6, 2041|Not issued|DRAFT/);
  assert.deepEqual(orderPage.flatMap((command) => command.kind === 'text' && command.face === 'script' ? [command.value] : []), ['Avery Example']);
  assert.ok(verifyPacket(second));
  assert.equal(verifyPacket({ ...second, paper: { ...second.paper, changeOrderAuthorization: undefined } }), false);
  assert.equal(verifyPacket({ ...second, changeOrders: second.changeOrders.map((order) => ({ ...order, scheduleImpactDays: 5 })) }), false);
  const withoutWording = reprintWorked(paperCommands(progress, [{ type: 'issue_draw', drawId: 'second' }]), 'second');
  assert.match(pageText(withoutWording)[2]!, /Authorization\nCustomer signature \/ printed name/);
  assert.doesNotMatch(pageText(withoutWording)[2]!, /Synthetic shop authorization fixture/);
});

test('sample order wording marks packets with order pages and blocks issue only when used', () => {
  const { progress, first } = workedDrawPaper();
  const sample = { ...wording, sample: true };
  const draft = buildDraftPacketPreview(progress, 'second', undefined, sample);
  assert.equal(drawPaper(first, sampleBusiness).mark, undefined);
  assert.ok(pageText(draft).every((page) => page.startsWith('SAMPLE\n')));
  assert.throws(() => paperCommands(progress, [{ type: 'issue_draw', drawId: 'second' }], undefined, sample),
    { code: 'wording_is_sample', details: { paper: 'change_order.authorization' } });
  assert.throws(() => paperCommands(progress, [{ type: 'update_change_order', changeOrderId: 'order-1', changes: { scope: 'Altered after approval' } }]),
    { code: 'change_order_not_draft' });
});

test('extended scope stops within 26 lines and leaves the issued signature on the page', () => {
  const scope = Array.from({ length: 30 }, (_, index) => `Synthetic scope line ${index + 1}.`).join('\n');
  const { second } = workedDrawPaper({ 1: { scope } }, wording);
  const page = pageText(second)[2]!;
  assert.equal(page.match(/Synthetic scope line/g)?.length, 26);
  assert.match(page, /Synthetic scope line 26\.…/);
  assert.doesNotMatch(page, /Synthetic scope line 27\./);
  const framed = framePaper(drawPaper(second, sampleBusiness)).pages[2]!;
  const signatureBox = framed.filter((element) => element.kind === 'box').at(-1);
  assert.ok(signatureBox?.kind === 'box');
  assert.ok(signatureBox.y + signatureBox.height < 768);
});
