import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  contingencyFormPending,
  createCommandQueue,
  draftKey,
  emptyContingencyForm,
  freshAddIdentity,
  identityAfterOutcome,
  identityForSubmit,
  issueGate,
  liveDraft,
  newerState,
  nextScreenState,
  pendingForDraw,
  refusedDraft,
  runScreenCommand,
  textState,
  typedDraft,
  withDraft,
  type DraftTable,
  type ScreenState,
} from './client.ts';
import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { drawHelperRow, issueBlockers, profitStatus } from './engine.ts';
import { syntheticDrawBook } from './fixtures.ts';
import { parseMoney, parsePercent, type DrawBook } from './model.ts';
import { approvedContingencyText, buildDraftPacketPreview } from './packet.ts';
import { billDocumentBlobType, billDocumentOpenMode, billFileAccept } from './vendor-bills.ts';

const person = { kind: 'person' as const };

function run(book: DrawBook, command: DrawCommand): DrawBook {
  return applyDrawCommand(book, command, { actor: person, requestId: 'r', now: '2026-11-30T00:00:00.000Z', chargeId: 'chg-test' });
}

function draftBook(): DrawBook {
  let book = run(syntheticDrawBook(), { type: 'create_draft', drawId: 'd1' });
  book = run(book, { type: 'create_draft', drawId: 'd2' });
  book = run(book, { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 825 });
  return run(book, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 100_000 });
}

const taxState = (saved: number | null) => (text: string) => textState(text, saved, (typed) => parsePercent(typed));

test('review 1: a refused tax edit survives the packet preview and a Draw switch, and keeps Issue blocked', async () => {
  const book = draftBook();
  const key = draftKey('tax', 'd1');
  // The person types 825 over a saved 8.25%. The engine refuses it.
  let drafts: DraftTable = withDraft({}, key, typedDraft('825', '8.25', taxState(825)('825')));
  const refused = await runScreenCommand({ book, revision: null }, { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 82_500 }, { actor: person });
  assert.equal(refused.ok, false);
  drafts = withDraft(drafts, key, refusedDraft('825', '8.25', refused.error ?? ''));

  // The sheet unmounts (packet preview, or another Draw is chosen). Nothing clears the table, and the gate still sees it.
  assert.deepEqual(issueBlockers(book, 'd1'), []);
  assert.deepEqual(issueGate(issueBlockers(book, 'd1'), pendingForDraw(drafts, 'd1')), { canIssue: false, reasons: ['pending_edits'] });
  // Draw d2 does not inherit d1's edit; switching back to d1 still shows it.
  assert.deepEqual(pendingForDraw(drafts, 'd2'), {});
  const remounted = liveDraft(drafts, key, '8.25');
  assert.equal(remounted?.text, '825', 'the refused value is shown again, not the saved 8.25');
  assert.equal(remounted?.state, 'invalid');
  assert.match(remounted?.error ?? '', /tax rate/);

  // A line amount one cent over its ceiling is kept the same way.
  const amountKey = draftKey('amount', 'd1', 'ln-walls');
  const over = await runScreenCommand({ book, revision: null }, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 2_400_001 }, { actor: person });
  assert.equal(over.code, 'line_ceiling_exceeded');
  drafts = withDraft(drafts, amountKey, refusedDraft('24000.01', '1000.00', over.error ?? ''));
  assert.deepEqual(Object.keys(pendingForDraw(drafts, 'd1')).sort(), [amountKey, key].sort());

  // Locally unreadable text is pending too, with no banner at all.
  const unreadable = typedDraft('12,00x', '1000.00', textState('12,00x', 100_000, (text) => parseMoney(text) ?? 0));
  assert.equal(unreadable?.state, 'dirty');

  // Only fixing it (typing the saved value back) or Revert clears the block.
  drafts = withDraft(drafts, key, typedDraft('8.25', '8.25', taxState(825)('8.25')));
  drafts = withDraft(drafts, amountKey, null);
  assert.deepEqual(pendingForDraw(drafts, 'd1'), {});
  // Text that means the saved value (8.250 for 8.25) is kept as typed but blocks nothing.
  const sameValue = typedDraft('8.250', '8.25', taxState(825)('8.25'));
  assert.equal(sameValue?.state, null);
});

test('review 1: a draft typed over an older saved value no longer applies once that value changes', () => {
  const key = draftKey('amount', 'd1', 'ln-walls');
  const drafts = withDraft({}, key, typedDraft('6000', '1000.00', 'dirty'));
  assert.equal(liveDraft(drafts, key, '1000.00')?.text, '6000');
  assert.equal(liveDraft(drafts, key, '2000.00'), null, '"Bill suggested" saved a new amount: the field shows it');
  assert.equal(withDraft(drafts, key, null)[key], undefined);
  assert.equal(withDraft(drafts, key, typedDraft('6000', '1000.00', 'dirty')), drafts, 'no change, same table');
});

test('review 1: the screen keeps drafts in its own table, not in field cleanup', () => {
  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  const panel = readFileSync(new URL('./DrawHelperPanel.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(screen, /usePendingReport|reportPending/, 'no unmount cleanup clears a pending edit');
  for (const field of ["draftKey('amount', drawId", "draftKey('percent', drawId", "draftKey('tax', draw.drawId)", "draftKey('fund', '*')"]) {
    assert.ok(screen.includes(field), field);
  }
  assert.match(screen, /pendingForDraw\(drafts, draw\.drawId\)/);
  assert.match(screen, /contingencyFormPending\(contingencyForms\[draw\.drawId\]\)/);
  assert.match(panel, /useDraftField\(draftKey,/);
});

test('review 2: an unadded or refused Contingency row and a refused funding change block Issue', () => {
  assert.equal(contingencyFormPending(undefined), null);
  assert.equal(contingencyFormPending(emptyContingencyForm()), null);
  assert.equal(contingencyFormPending({ ...emptyContingencyForm(), description: 'Extra footing' }), 'dirty');
  assert.equal(contingencyFormPending({ ...emptyContingencyForm(), amount: '120' }), 'dirty');
  assert.equal(contingencyFormPending({ ...emptyContingencyForm(), lineId: 'ln-walls' }), 'dirty');
  assert.equal(contingencyFormPending({ ...emptyContingencyForm(), amount: '120', error: 'This would spend more Contingency than is left in the pool.' }), 'invalid');

  // The funding field is scoped to every Draw: a refused pool amount blocks issuing any of them.
  const drafts = withDraft({}, draftKey('fund', '*'), refusedDraft('100.00', '5000.00', 'Contingency cannot be funded below what is already issued or reserved.'));
  for (const drawId of ['d1', 'd2']) {
    assert.deepEqual(issueGate([], pendingForDraw(drafts, drawId)).canIssue, false, drawId);
  }
  // Draw Helper fields (scope `-`) change no packet and never block issue.
  const helperOnly = withDraft({}, draftKey('markup', '-', 'ln-walls'), refusedDraft('x', '', 'Enter a markup percent with up to two decimals.'));
  assert.deepEqual(pendingForDraw(helperOnly, 'd1'), {});
});

test('review 3: writes run one at a time, a repeat of a running write is not sent twice, and the counter does not clear early', async () => {
  const counts: number[] = [];
  const queue = createCommandQueue((count) => counts.push(count));
  const order: string[] = [];
  let releaseFirst: () => void = () => undefined;
  const first = queue.run('a', () => new Promise<string>((resolve) => {
    order.push('a:start');
    releaseFirst = () => {
      order.push('a:end');
      resolve('a');
    };
  }));
  const repeat = queue.run('a', async () => {
    order.push('a:again');
    return 'again';
  });
  const second = queue.run('b', async () => {
    order.push('b:start');
    return 'b';
  });
  await Promise.resolve();
  assert.equal(queue.inFlight(), 2, 'Enter then blur: the repeat joins the running write');
  assert.deepEqual(order, ['a:start']);
  releaseFirst();
  assert.equal(await first, 'a');
  assert.equal(await repeat, 'a', 'the repeat gets the first answer');
  assert.equal(await second, 'b');
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start'], 'b started only after a finished');
  assert.equal(queue.inFlight(), 0);
  assert.deepEqual(counts, [1, 2, 1, 0], 'still busy after the first write finished');

  // A failed write does not stop the next one.
  const failing = queue.run('x', async () => {
    throw new Error('boom');
  });
  const after = queue.run('y', async () => 'y');
  await assert.rejects(failing);
  assert.equal(await after, 'y');
});

test('review 3: an older or refused answer never replaces the newer book on screen', () => {
  const book = syntheticDrawBook();
  const newer: ScreenState = { book: run(book, { type: 'create_draft', drawId: 'd1' }), revision: 5 };
  const older: ScreenState = { book, revision: 4 };
  assert.equal(nextScreenState(newer, { state: older, confirmed: false }), newer, 'a refusal without a server book keeps the screen');
  assert.equal(nextScreenState(newer, { state: older, confirmed: true }), newer, 'a confirmed but older book is ignored');
  const newest: ScreenState = { book, revision: 6 };
  assert.equal(nextScreenState(newer, { state: newest, confirmed: true }), newest);
  assert.equal(newerState(newer, older), newer);
  // Standalone states have no revision and simply follow the serialized order.
  const local: ScreenState = { book, revision: null };
  assert.equal(newerState({ book: newer.book, revision: null }, local), local);
});

test('review 3: a refused screen command is marked unconfirmed, so its captured state is never shown', async () => {
  const state: ScreenState = { book: draftBook(), revision: 3 };
  const stale = await runScreenCommand(state, { type: 'mark_line_done', lineId: 'ln-walls', done: true }, {
    actor: person,
    onCommand: () => ({ ok: false, code: 'stale_base_revision', serverRevision: 4 }),
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.confirmed, false);
  const shown: ScreenState = { book: state.book, revision: 4 };
  assert.equal(nextScreenState(shown, stale), shown);
  const down = await runScreenCommand(state, { type: 'mark_line_done', lineId: 'ln-walls', done: true }, {
    actor: person,
    onCommand: () => {
      throw new Error('offline');
    },
  });
  assert.equal(down.code, 'server_unreachable');
  assert.equal(down.confirmed, false);
});

test('review 4: a Contingency add keeps its request and row id until it is known to be saved', () => {
  const start = freshAddIdentity();
  assert.match(start.rowId, /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/);
  assert.match(start.requestId, /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/);
  const sent = identityForSubmit(start, '{"amountCents":120000}');
  assert.equal(sent.requestId, start.requestId);

  // No answer: the add may have been saved. The retry sends the same request and row.
  const lost = identityAfterOutcome(sent, { ok: false, code: 'server_unreachable' });
  assert.equal(lost.reset, false);
  assert.equal(lost.identity.rowId, sent.rowId);
  assert.equal(lost.identity.requestId, sent.requestId);
  const retry = identityForSubmit(lost.identity, '{"amountCents":120000}');
  assert.equal(retry.requestId, sent.requestId);
  assert.equal(retry.rowId, sent.rowId);

  // Changing the content needs a new request id, but the row id stays, so a saved first try is never charged again.
  const edited = identityForSubmit(lost.identity, '{"amountCents":130000}');
  assert.notEqual(edited.requestId, sent.requestId);
  assert.equal(edited.rowId, sent.rowId);
  // A content refusal after an uncertain try still keeps the row id.
  assert.equal(identityAfterOutcome(edited, { ok: false, code: 'description_required' }).identity.rowId, sent.rowId);

  // Stale, reused or existing: keep everything.
  for (const code of ['stale_base_revision', 'request_id_reused', 'contingency_row_exists']) {
    assert.deepEqual(identityAfterOutcome(sent, { ok: false, code }), { identity: sent, reset: false }, code);
  }
  // A definite content refusal with no uncertain try: nothing saved, so a fresh identity is safe.
  const refused = identityAfterOutcome(sent, { ok: false, code: 'contingency_overdraw' });
  assert.notEqual(refused.identity.rowId, sent.rowId);
  assert.equal(refused.reset, false, 'the typed charge stays in the form');
  // Saved: the form resets and the next charge gets new ids.
  const saved = identityAfterOutcome(retry, { ok: true, code: null });
  assert.equal(saved.reset, true);
  assert.notEqual(saved.identity.rowId, sent.rowId);
  assert.notEqual(saved.identity.requestId, sent.requestId);
});

test('review 4: the screen sends the form identity with the Contingency add', () => {
  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /row: \{ rowId: identity\.rowId, \.\.\.content \} \}, \{ requestId: identity\.requestId \}/);
  assert.doesNotMatch(screen, /rowId: localId\(/);
});

test('review 7: SVG, HTML and XML bill files are download-only, never opened in the app origin', () => {
  const download = [
    { fileName: 'bill.svg', mediaType: 'image/svg+xml' },
    { fileName: 'bill.png', mediaType: 'image/svg+xml' },
    { fileName: 'bill.svg', mediaType: 'image/png' },
    { fileName: 'bill.html', mediaType: 'text/html' },
    { fileName: 'bill.htm', mediaType: 'application/octet-stream' },
    { fileName: 'bill.xhtml', mediaType: 'application/xhtml+xml' },
    { fileName: 'bill.xml', mediaType: 'application/xml' },
    { fileName: 'bill.pdf', mediaType: 'text/xml' },
    { fileName: 'bill.pdf', mediaType: 'TEXT/HTML; charset=utf-8' },
    { fileName: 'bill.bin', mediaType: 'application/x-unknown' },
  ];
  for (const document of download) {
    assert.equal(billDocumentOpenMode(document), 'download', JSON.stringify(document));
    assert.equal(billDocumentBlobType(document), 'application/octet-stream', JSON.stringify(document));
  }
  for (const document of [
    { fileName: 'bill.pdf', mediaType: 'application/pdf' },
    { fileName: 'bill.jpg', mediaType: 'image/jpeg' },
    { fileName: 'bill.png', mediaType: 'image/png' },
    { fileName: 'bill.webp', mediaType: 'image/webp' },
  ]) {
    assert.equal(billDocumentOpenMode(document), 'open', JSON.stringify(document));
    assert.equal(billDocumentBlobType(document), document.mediaType);
  }
  assert.doesNotMatch(billFileAccept, /image\/\*|svg|html|xml/);
  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(screen, /accept="application\/pdf,image\/\*"/);
  assert.doesNotMatch(screen, /type: stored\.document\.mediaType/, 'the blob never carries the stored active type');
});

test('review 8: billing below recorded cost is a Red Loss even with no markup', () => {
  // $10,000 recorded cost, $1,000 billed, markup not set.
  assert.deepEqual(profitStatus(100_000, 1_000_000, null), { tone: 'red', label: 'Loss' });
  let book = run(syntheticDrawBook(), { type: 'create_draft', drawId: 'd1' });
  book = run(book, { type: 'set_markup', lineId: 'ln-walls', markupBps: null });
  book = run(book, { type: 'set_manual_cost', lineId: 'ln-walls', manualCostCents: 1_000_000 });
  book = run(book, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 100_000 });
  const row = drawHelperRow(book, 'd1', 'ln-walls');
  assert.equal(row.markupBps, null);
  assert.equal(row.profitToDateCents, -900_000);
  assert.deepEqual(row.status, { tone: 'red', label: 'Loss' });
  // Not at a loss, but no markup: the target comparison is not calculated.
  assert.deepEqual(profitStatus(1_000_000, 1_000_000, null), { tone: 'gray', label: 'Not calculated' });
  assert.deepEqual(profitStatus(1_200_000, 1_000_000, null), { tone: 'gray', label: 'Not calculated' });
  // No cost recorded: nothing can be said.
  assert.deepEqual(profitStatus(100_000, null, null), { tone: 'gray', label: 'Not calculated' });
  // With markup the existing bands stay the same.
  assert.deepEqual(profitStatus(900_000, 1_000_000, 1_200_000), { tone: 'red', label: 'Loss' });
  assert.deepEqual(profitStatus(1_000_000, 1_000_000, 1_200_000), { tone: 'yellow', label: 'Below target' });
  assert.deepEqual(profitStatus(1_200_000, 1_000_000, 1_200_000), { tone: 'gray', label: 'At target' });
  assert.deepEqual(profitStatus(1_200_001, 1_000_000, 1_200_000), { tone: 'green', label: 'Above target' });
});

test('an unfunded Contingency pool reads "Not funded" on the draft packet, not "$0.00 approved"', () => {
  const unfunded = run({ ...syntheticDrawBook(), contingency: { label: 'Contingency', fundedCents: null } }, { type: 'create_draft', drawId: 'd1' });
  const preview = buildDraftPacketPreview(unfunded, 'd1');
  assert.equal(preview.poolFunded, false);
  assert.equal(approvedContingencyText(preview), 'Not funded');
  const funded = run(unfunded, { type: 'fund_contingency', fundedCents: 0 });
  assert.equal(approvedContingencyText(buildDraftPacketPreview(funded, 'd1')), '$0.00', 'a deliberate $0 pool is funded');
  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.equal((screen.match(/approvedContingencyText\(packet\)/g) ?? []).length, 2);
});
