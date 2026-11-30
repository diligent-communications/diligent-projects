import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { DrawsError, formatMoney, type DrawBook } from './model.ts';
import { groupLinesForPacket, packetDigest, reprintPacket, sha256Hex, syntheticPreviewInvoiceNumber, verifyPacket } from './packet.ts';

let sequence = 0;
function run(book: DrawBook, ...commands: DrawCommand[]): DrawBook {
  return commands.reduce((current, command) => {
    sequence += 1;
    return applyDrawCommand(current, command, {
      actor: { kind: 'agent', id: 'agent-synthetic' },
      requestId: `req-${sequence}`,
      now: '2026-11-30T12:00:00.000Z',
      chargeId: `chg-${sequence}`,
    });
  }, book);
}

test('the pure SHA-256 matches node:crypto for ASCII, Unicode and block-boundary inputs', () => {
  for (const text of ['', 'abc', 'Draw “Paint” — $1,200.00', 'x'.repeat(55), 'y'.repeat(56), 'z'.repeat(64), 'w'.repeat(1000)]) {
    assert.equal(sha256Hex(text), createHash('sha256').update(text, 'utf8').digest('hex'));
  }
});

test('split categories group under one heading in Draw-screen order; duplicate labels stay distinct', () => {
  const book = syntheticDrawBook();
  const groups = groupLinesForPacket(book, book.lines);
  assert.deepEqual(
    groups.map((group) => [group.heading, group.lines.map((line) => line.lineId)]),
    [
      ['Site work', ['ln-foundation', 'ln-grading']],
      ['Framing', ['ln-walls']],
      ['Finishes', ['ln-paint-a', 'ln-paint-b']],
    ],
  );
  const finishes = groups[2]?.lines ?? [];
  assert.equal(finishes[0]?.label, 'Paint');
  assert.equal(finishes[1]?.label, 'Paint');
  assert.notEqual(finishes[0]?.lineId, finishes[1]?.lineId);
});

test('an issued Draw reprints unchanged after later charges, row renames and edits', () => {
  let book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 825 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 800_000 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-paint-b', currentCents: 50_000 },
    { type: 'issue_draw', drawId: 'd1' },
  );
  const first = reprintPacket(book, 'd1');
  assert.equal(first.drawNumber, 1);
  assert.equal(first.invoiceNumber, 'PREVIEW-job-synthetic-1-D01');
  assert.equal(first.taxRateBps, 825);
  assert.equal(first.totals.subtotalCents, 850_000);
  assert.equal(first.totals.taxCents, 70_125);
  assert.equal(first.totals.customerChargeCents, 920_125);
  assert.equal(first.digest, packetDigest(first));
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.groups));
  const frozenJson = JSON.stringify(first);

  book = run(
    book,
    { type: 'rename_line', lineId: 'ln-foundation', label: 'Foundation and footings' },
    { type: 'rename_line', lineId: 'ln-paint-b', label: 'Paint touch-up' },
    { type: 'set_manual_cost', lineId: 'ln-foundation', manualCostCents: 700_000 },
    { type: 'mark_line_done', lineId: 'ln-paint-b', done: true },
    { type: 'create_draft', drawId: 'd2' },
    { type: 'set_tax_rate', drawId: 'd2', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 200_000 },
    { type: 'add_contingency_row', drawId: 'd2', row: { rowId: 'c1', description: 'Added drain line', amountCents: 120_000, attributedLineId: 'ln-foundation', costCode: null } },
    { type: 'issue_draw', drawId: 'd2' },
  );
  assert.equal(JSON.stringify(reprintPacket(book, 'd1')), frozenJson, 'the first Draw reprints byte-for-byte');

  const second = reprintPacket(book, 'd2');
  assert.equal(second.drawNumber, 2);
  const foundation = second.groups[0]?.lines[0];
  assert.equal(foundation?.label, 'Foundation and footings');
  assert.equal(foundation?.priorCents, 800_000);
  assert.equal(foundation?.currentCents, 200_000);
  assert.equal(foundation?.remainingCents, 0);
  assert.equal(second.contingency.rows[0]?.attributedLabel, 'Foundation and footings');
  assert.equal(second.contingency.remainingAfterCents, 380_000);

  // Tampering with a stored packet is detected instead of reprinted.
  const tampered = structuredClone(book);
  const stored = tampered.draws[0]?.issue?.snapshot;
  assert.ok(stored);
  stored.totals.customerChargeCents += 1;
  assert.equal(verifyPacket(stored), false);
  assert.throws(() => reprintPacket(tampered, 'd1'), (error: unknown) => error instanceof DrawsError && error.code === 'packet_digest_mismatch');
});

test('cover balance shows $0.00 when fully billed and $0.01 with one cent left; signed text keeps -$0.01', () => {
  const book = syntheticDrawBook();
  book.lines = book.lines.slice(0, 1);
  book.contingency.fundedCents = 0;
  const allBut = run(
    book,
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-foundation', currentCents: 999_999 },
    { type: 'issue_draw', drawId: 'd1' },
  );
  const penny = reprintPacket(allBut, 'd1');
  assert.equal(penny.totals.balanceBeforeTaxCents, 1);
  assert.equal(formatMoney(penny.totals.balanceBeforeTaxCents), '$0.01');

  const full = run(
    allBut,
    { type: 'create_draft', drawId: 'd2' },
    { type: 'set_tax_rate', drawId: 'd2', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd2', lineId: 'ln-foundation', currentCents: 1 },
    { type: 'issue_draw', drawId: 'd2' },
  );
  const cover = reprintPacket(full, 'd2');
  assert.equal(cover.totals.balanceBeforeTaxCents, 0);
  assert.equal(formatMoney(cover.totals.balanceBeforeTaxCents), '$0.00');
  assert.equal(cover.groups[0]?.lines[0]?.remainingCents, 0);

  // A negative balance cannot be issued: one more cent is refused, so -$0.01 never reaches a packet.
  assert.throws(
    () => run(full, { type: 'create_draft', drawId: 'd3' }, { type: 'set_line_amount', drawId: 'd3', lineId: 'ln-foundation', currentCents: 1 }),
    (error: unknown) => error instanceof DrawsError && error.code === 'line_ceiling_exceeded',
  );
  assert.equal(formatMoney(-1), '-$0.01');
});

test('the invoice number formatter is pluggable and the default is a clear preview', () => {
  assert.equal(syntheticPreviewInvoiceNumber({ jobId: 'job-x', drawId: 'd', drawNumber: 3 }), 'PREVIEW-job-x-D03');
  const book = run(
    syntheticDrawBook(),
    { type: 'create_draft', drawId: 'd1' },
    { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 },
    { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 1 },
  );
  const issued = applyDrawCommand(book, { type: 'issue_draw', drawId: 'd1' }, {
    actor: { kind: 'person', id: 'p' },
    requestId: 'r',
    now: '2026-11-30T00:00:00.000Z',
    chargeId: 'chg-custom',
    formatInvoiceNumber: ({ drawNumber }) => `TEST-${drawNumber}`,
  });
  assert.equal(reprintPacket(issued, 'd1').invoiceNumber, 'TEST-1');
  assert.equal(issued.draws[0]?.issue?.actor.kind, 'person');
});
