import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorization, paperCommands, reprintWorked } from '../../checks/draw-paper-fixture.ts';
import { sampleBusiness } from '../../checks/paper-fixture.ts';
import { applyDrawCommand, type DrawCommand } from '../draws/commands.ts';
import { customerDrawSources } from '../draws/customer-draws.ts';
import { contingencyLedger, lineAvailability } from '../draws/engine.ts';
import { syntheticDrawBook } from '../draws/fixtures.ts';
import type { DrawBook } from '../draws/model.ts';
import { buildDraftPacketPreview } from '../draws/packet.ts';
import { drawPaper, finalBalanceSplit } from './draw-paper.ts';
import { framePaper } from './paper-frame.ts';

/** A synthetic fixed-price job: $71,700.00 of work, an optional pool, one issued progress Draw and a Final Draw draft. */
function finalJob(poolCents: number | null, finalAmounts: [string, number][], charge?: number) {
  const book = syntheticDrawBook(0);
  book.jobLabel = 'Training Cedar Annex';
  book.contingency.fundedCents = poolCents;
  const approved = [1_800_000, 3_600_000, 450_000, 900_000, 420_000];
  book.lines = book.lines.map((line, index) => ({ ...line, approvedCents: approved[index]! }));
  const amounts = (drawId: string, entries: [string, number][]): DrawCommand[] =>
    entries.map(([lineId, currentCents]) => ({ type: 'set_line_amount', drawId, lineId, currentCents }));
  const progress = paperCommands(book, [
    { type: 'create_draft', drawId: 'progress' },
    ...amounts('progress', [['ln-foundation', 1_800_000], ['ln-walls', 1_800_000]]),
    ...(charge ? [{ type: 'add_contingency_row', drawId: 'progress', row: {
      taxable: true, rowId: 'reserve-1', description: 'Added blocking', amountCents: charge, attributedLineId: null, costCode: '06-110',
    } } as DrawCommand] : []),
    { type: 'issue_draw', drawId: 'progress', issueDate: '2041-04-07' },
    { type: 'create_draft', drawId: 'final' },
    { type: 'mark_draw_final', drawId: 'final', final: true },
    ...amounts('final', finalAmounts),
  ], authorization);
  return { progress, draft: buildDraftPacketPreview(progress, 'final', authorization) };
}

const allRemaining: [string, number][] = [['ln-walls', 1_800_000], ['ln-grading', 450_000], ['ln-paint-a', 900_000], ['ln-paint-b', 420_000]];
const cover = (paper: ReturnType<typeof drawPaper>) => framePaper(paper).pages[0]!
  .flatMap((command) => command.kind === 'text' ? [command.value] : []).join('\n');

test('a fully billed Final Draw shows no remaining work and the unused Contingency on its own, from draft to issue', () => {
  const { progress, draft } = finalJob(1_015_000, allRemaining);
  assert.deepEqual(finalBalanceSplit(draft), { remainingWorkCents: 0, unusedContingencyCents: 1_015_000 });
  const issuedBook = paperCommands(progress, [{ type: 'issue_draw', drawId: 'final', issueDate: '2041-04-07' }], authorization);
  const issued = reprintWorked(issuedBook, 'final');
  for (const packet of [draft, issued]) {
    const facts = packet.paper!.cover;
    assert.deepEqual([facts.approvedCents, facts.balanceCents, facts.billedTenths],
      [8_185_000, 1_015_000, 876], 'the frozen cover facts keep the approved total, balance and share billed');
    const printed = cover(drawPaper(packet, sampleBusiness));
    assert.match(printed, /Approved contract\n\$81,850\.00\nPreviously billed\n\$36,000\.00\nRemaining work\n\$0\.00\nUnused Contingency\n\$10,150\.00/);
    assert.match(printed, /This Draw\n\$35,700\.00/);
    assert.match(printed, /87\.6% of approved contract billed through (DRAFT )?Final Draw 2  •  \$71,700\.00 total billed/);
    assert.doesNotMatch(printed, /Balance after this draw/);
  }
  const schedule = framePaper(drawPaper(issued, sampleBusiness)).pages[1]!
    .flatMap((command) => command.kind === 'text' ? [command.value] : []).join('\n');
  assert.match(schedule, /Unallocated Contingency\n\$10,150\.00\n\$0\.00\n\$0\.00\n\$10,150\.00\n\$10,150\.00\n\$0\.00/);
  assert.match(schedule, /Contract totals\n\$81,850\.00\n\$36,000\.00\n\$35,700\.00\n\$10,150\.00\n\$81,850\.00\n\$0\.00/);
});

test('unbilled work and unused Contingency print apart and add up to the balance', () => {
  const { draft } = finalJob(1_100_000, [['ln-walls', 1_000_000], ['ln-grading', 450_000], ['ln-paint-a', 900_000]], 85_000);
  const split = finalBalanceSplit(draft)!;
  assert.deepEqual(split, { remainingWorkCents: 1_220_000, unusedContingencyCents: 1_015_000 });
  assert.equal(split.remainingWorkCents! + split.unusedContingencyCents, draft.paper!.cover.balanceCents);
  assert.equal(split.unusedContingencyCents, draft.contingency.remainingAfterCents, 'the same pool the packet froze');
  const printed = cover(drawPaper(draft, sampleBusiness));
  assert.match(printed, /Remaining work\n\$12,200\.00\nUnused Contingency\n\$10,150\.00/);
});

test('the unused Contingency is the frozen pool fact, not a value read back from the printed row', () => {
  const { draft } = finalJob(1_015_000, allRemaining);
  const unallocated = draft.paper!.sections.at(-1)!.rows.at(-1)!;
  assert.equal(unallocated.values[3], draft.contingency.remainingAfterCents, 'the printed row and the frozen fact agree');
  const otherPool = { ...draft, contingency: { ...draft.contingency, remainingAfterCents: 400_000 } };
  assert.deepEqual(finalBalanceSplit(otherPool), { remainingWorkCents: 615_000, unusedContingencyCents: 400_000 });
});

test('a pool funded earlier and unfunded since still prints the split, with no unused Contingency', () => {
  const { progress } = finalJob(1_015_000, allRemaining);
  const unfunded = paperCommands(progress, [{ type: 'fund_contingency', fundedCents: null }], authorization);
  const draft = buildDraftPacketPreview(unfunded, 'final', authorization);
  assert.equal(draft.poolFunded, false);
  assert.equal(draft.paper!.pool, true, 'the pool it once had stays a frozen fact');
  assert.deepEqual(finalBalanceSplit(draft), { remainingWorkCents: 0, unusedContingencyCents: 0 });
  assert.equal(draft.paper!.cover.balanceCents, 0);
  const printed = cover(drawPaper(draft, sampleBusiness));
  assert.match(printed, /Approved contract\n\$71,700\.00\nPreviously billed\n\$36,000\.00\nRemaining work\n\$0\.00\nUnused Contingency\n\$0\.00/);
  assert.match(printed, /100\.0% of approved contract billed through DRAFT Final Draw 2/);
});

test('an unknown balance stays unknown as remaining work while the unused Contingency still prints', () => {
  const { draft } = finalJob(1_015_000, allRemaining);
  const unknown = { ...draft, paper: { ...draft.paper!, cover: { ...draft.paper!.cover, balanceCents: null } } };
  assert.deepEqual(finalBalanceSplit(unknown), { remainingWorkCents: null, unusedContingencyCents: 1_015_000 });
  assert.match(cover(drawPaper(unknown, sampleBusiness)), /Remaining work\nNot entered\nUnused Contingency\n\$10,150\.00/);
});

test('the packet freezes whether the job has ever had a pool, and only then', () => {
  const funded = finalJob(1_015_000, allRemaining);
  const issued = reprintWorked(paperCommands(funded.progress, [{ type: 'issue_draw', drawId: 'final', issueDate: '2041-04-07' }], authorization), 'final');
  const unfunded = buildDraftPacketPreview(
    paperCommands(funded.progress, [{ type: 'fund_contingency', fundedCents: null }], authorization), 'final', authorization);
  assert.equal(funded.draft.paper!.pool, true, 'funded now');
  assert.equal(issued.paper!.pool, true, 'frozen into the issued packet');
  assert.equal(unfunded.paper!.pool, true, 'funded earlier and unfunded since');
  assert.equal(reprintWorked(funded.progress, 'progress').paper!.pool, true, 'a progress Draw on the same job');
  assert.equal(Object.hasOwn(finalJob(null, allRemaining).draft.paper!, 'pool'), false, 'never had a pool: no field at all');
});

test('estimate names matching the pool band do not make a job without a pool split its balance', () => {
  const book = syntheticDrawBook(0);
  book.jobLabel = 'Training Pool-Name Annex';
  book.contingency.fundedCents = null;
  book.categories = book.categories.map((category) => category.categoryId === 'cat-finish' ? { categoryId: category.categoryId, name: 'Contingency' } : category);
  book.lines = book.lines.map((line) => line.lineId === 'ln-paint-b' ? { ...line, label: 'Unallocated Contingency' } : line);
  const draft = buildDraftPacketPreview(paperCommands(book, [
    { type: 'create_draft', drawId: 'final' }, { type: 'mark_draw_final', drawId: 'final', final: true },
    ...book.lines.map((line): DrawCommand => ({ type: 'set_line_amount', drawId: 'final', lineId: line.lineId, currentCents: line.approvedCents })),
  ], authorization), 'final', authorization);
  const last = draft.paper!.sections.at(-1)!;
  assert.deepEqual([last.band, last.rows.at(-1)!.name], ['Contingency', 'Unallocated Contingency'], 'the names collide on the paper');
  assert.equal(finalBalanceSplit(draft), null);
  const printed = cover(drawPaper(draft, sampleBusiness));
  assert.match(printed, /Previously billed\n\$0\.00\nBalance after this draw\n\$0\.00/);
  assert.match(printed, /100\.0% billed through DRAFT Final Draw 1  •/);
  assert.doesNotMatch(printed, /Remaining work|Unused Contingency|of approved contract/);
});

test('a packet frozen before the pool fact existed keeps its single balance', () => {
  const { draft } = finalJob(1_015_000, allRemaining);
  const { pool: _pool, ...earlier } = draft.paper!;
  assert.equal(finalBalanceSplit({ ...draft, paper: earlier }), null);
  assert.match(cover(drawPaper({ ...draft, paper: earlier }, sampleBusiness)), /Balance after this draw\n\$10,150\.00/);
});

test('a job without a pool and every progress Draw keep the single balance and the original percent wording', () => {
  const { draft: noPool } = finalJob(null, allRemaining);
  assert.equal(finalBalanceSplit(noPool), null);
  const { progress } = finalJob(1_015_000, allRemaining);
  const progressDraw = reprintWorked(progress, 'progress');
  assert.ok(finalBalanceSplit(progressDraw), 'the pool is on the paper, but a progress Draw is not split');
  for (const [packet, balance, line] of [
    [noPool, '$0.00', /100\.0% billed through DRAFT Final Draw 2  •  \$71,700\.00 total billed/],
    [progressDraw, '$45,850.00', /44\.0% billed through Draw 1  •  \$36,000\.00 total billed/],
  ] as const) {
    const printed = cover(drawPaper(packet, sampleBusiness));
    assert.match(printed, new RegExp(`Previously billed\\n\\$[\\d,.]+\\nBalance after this draw\\n\\${balance}`));
    assert.match(printed, line);
    assert.doesNotMatch(printed, /Remaining work|Unused Contingency|of approved contract/);
  }
});

/*
 * Customer use (#96) on the approved current Final paper (#265, item 508 e15035 "Keep the current Final paper"). The paper
 * prints the unbilled pool and the unbilled work, frozen at issue; customer use lowers only the working availability.
 */
const allButPaintB: [string, number][] = [['ln-walls', 1_800_000], ['ln-grading', 450_000], ['ln-paint-a', 900_000]];

/** The synthetic job accepted and signed, so it is eligible for customer use and can still issue its Final. */
function signedFinalJob(poolCents: number | null): DrawBook {
  const actor = { kind: 'person' as const };
  const { progress } = finalJob(poolCents, allButPaintB);
  return {
    ...progress,
    estimateHistory: [{ kind: 'accepted', estimateRevision: 1, actor, at: '2041-04-01T12:00:00.000Z' }],
    contract: { signings: [{ signingId: 'synthetic-signing', estimateRevision: 1, packetDigest: null, signedBy: 'Synthetic Customer',
      signedOn: '2041-04-01', recordedAt: '2041-04-01T12:00:00.000Z', actor, requestId: 'synthetic-signing', document: null, void: null }] },
  };
}

function customerUse(book: DrawBook, sourceLineId: string | null, amountCents: number): DrawBook {
  const confirmedAvailableCents = customerDrawSources(book).find((source) => source.sourceLineId === sourceLineId)!.availableCents;
  return applyDrawCommand(book, {
    type: 'record_customer_draw', customerDrawId: `use-${sourceLineId ?? 'pool'}`, sourceLineId, amountCents,
    description: 'Synthetic customer purchase', date: '2041-04-06', confirmedRevision: 1, confirmedAvailableCents,
  }, { actor: { kind: 'person' }, requestId: `use-${sourceLineId ?? 'pool'}`, now: '2041-04-06T12:00:00.000Z', chargeId: '',
    baseRevision: 1, lineTransferOwner: true });
}

const issueFinal = (book: DrawBook) => reprintWorked(paperCommands(book, [{ type: 'issue_draw', drawId: 'final', issueDate: '2041-04-07' }], authorization), 'final');
const unallocatedRow = (packet: ReturnType<typeof buildDraftPacketPreview>) => packet.paper!.sections.at(-1)!.rows.at(-1)!;

test('active pool customer use leaves the pooled Final split on the unbilled pool while working availability drops', () => {
  const signed = signedFinalJob(1_015_000);
  const used = customerUse(signed, null, 5_000);
  assert.deepEqual([contingencyLedger(signed).remainingCents, contingencyLedger(used).remainingCents, contingencyLedger(used).customerUsedCents],
    [1_015_000, 1_010_000, 5_000], 'the working pool drops by the customer use');
  const preview = buildDraftPacketPreview(used, 'final', authorization);
  assert.deepEqual(preview, buildDraftPacketPreview(signed, 'final', authorization), 'customer use changes no paper fact');
  const issued = issueFinal(used);
  for (const packet of [preview, issued]) {
    assert.deepEqual(finalBalanceSplit(packet), { remainingWorkCents: 420_000, unusedContingencyCents: 1_015_000 });
    assert.equal(packet.paper!.cover.balanceCents, 1_435_000);
    const unallocated = unallocatedRow(packet);
    assert.deepEqual([unallocated.name, unallocated.values[0], unallocated.values[3]], ['Unallocated Contingency', 1_015_000, 1_015_000]);
    assert.match(cover(drawPaper(packet, sampleBusiness)), /Previously billed\n\$36,000\.00\nRemaining work\n\$4,200\.00\nUnused Contingency\n\$10,150\.00/);
  }
});

test('active line customer use stays in the Final remaining work while the line working balance drops', () => {
  const signed = signedFinalJob(1_015_000);
  const paintB = signed.lines.find((line) => line.lineId === 'ln-paint-b')!;
  const used = customerUse(signed, 'ln-paint-b', 5_000);
  assert.deepEqual([lineAvailability(signed, paintB).remainingCents, lineAvailability(used, paintB).remainingCents], [420_000, 415_000]);
  assert.equal(contingencyLedger(used).remainingCents, 1_015_000, 'line use does not touch the pool');
  assert.throws(() => paperCommands(used, [{ type: 'set_line_amount', drawId: 'final', lineId: 'ln-paint-b', currentCents: 415_001 }]),
    { code: 'line_customer_draw_limit' }, 'the contractor cannot bill the customer use');
  const preview = buildDraftPacketPreview(used, 'final', authorization);
  assert.deepEqual(preview, buildDraftPacketPreview(signed, 'final', authorization));
  for (const packet of [preview, issueFinal(used)]) {
    assert.deepEqual(finalBalanceSplit(packet), { remainingWorkCents: 420_000, unusedContingencyCents: 1_015_000 });
    assert.match(cover(drawPaper(packet, sampleBusiness)), /Remaining work\n\$4,200\.00\nUnused Contingency\n\$10,150\.00/);
  }
});

test('a job without a pool keeps the single Final balance, including line customer use', () => {
  const signed = signedFinalJob(null);
  const used = customerUse(signed, 'ln-paint-b', 5_000);
  const paintB = used.lines.find((line) => line.lineId === 'ln-paint-b')!;
  assert.equal(lineAvailability(used, paintB).remainingCents, 415_000);
  for (const packet of [buildDraftPacketPreview(used, 'final', authorization), issueFinal(used)]) {
    assert.equal(finalBalanceSplit(packet), null);
    assert.equal(Object.hasOwn(packet.paper!, 'pool'), false);
    const printed = cover(drawPaper(packet, sampleBusiness));
    assert.match(printed, /Previously billed\n\$36,000\.00\nBalance after this draw\n\$4,200\.00/);
    assert.match(printed, /billed through (DRAFT )?Final Draw 2  •  \$67,500\.00 total billed/);
    assert.doesNotMatch(printed, /Remaining work|Unused Contingency|of approved contract/);
  }
});

test('a Final is not issued while another open draft reserves pool money, so no reservation reaches its paper', () => {
  const book = paperCommands(signedFinalJob(1_015_000), [
    { type: 'create_draft', drawId: 'other' },
    { type: 'add_contingency_row', drawId: 'other', row: {
      taxable: true, rowId: 'other-charge', description: 'Synthetic later fixture', amountCents: 25_000, attributedLineId: null, costCode: '06-110',
    } },
  ], authorization);
  assert.deepEqual([contingencyLedger(book).reservedDraftCents, contingencyLedger(book).remainingCents], [25_000, 990_000]);
  assert.throws(() => issueFinal(book), { code: 'final_other_drafts_open' });
  const alone = paperCommands(book, [{ type: 'remove_draft', drawId: 'other' }]);
  assert.deepEqual(finalBalanceSplit(issueFinal(alone)), { remainingWorkCents: 420_000, unusedContingencyCents: contingencyLedger(alone).remainingCents });
});
