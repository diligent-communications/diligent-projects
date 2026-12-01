import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  stateFromReadAnswer,
  resultFromOperationAnswer,
  drawIssuedWithoutInvoice,
  changeOrderAddPending,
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
import { formatMoney, messageForCode, parseMoney, parsePercent, type DrawBook } from './model.ts';
import { drawsStatus } from '../shell/status.ts';
import { approvedContingencyText, buildDraftPacketPreview, remainingContingencyText } from './packet.ts';
import {
  base64ToBytes,
  billDocumentFromReadAnswer,
  bytesToBase64,
  commitDraftField,
  contingencyFormAfterAdd,
  draftAfterType,
  draftForSaved,
  draftIsOutdated,
  ownValue,
  readBillDocumentRequestFor,
  resolveDrawId,
  resolveLineId,
  withOwnValue,
  withoutDrawDrafts,
  billBytesMatch,
  commandKey,
  createJobWriter,
  offersReload,
  type CommandHandler,
  type CommandResult,
  type ContingencyForm,
  type FieldDraft,
} from './client.ts';
import { sha256HexBytes } from './packet.ts';
import { billDocumentBlobType, billDocumentOpenMode, billFileAccept, readBillDocumentView } from './vendor-bills.ts';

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
  assert.match(screen, /contingencyFormPending\(ownValue\(contingencyForms, formKey\(jobId, draw\.drawId\)\)\)/);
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

test('the Draws footer uses the pending edits that block Issue, and returns to Saved after add or revert', () => {
  const drawId = 'd1';
  const typed = { ...emptyContingencyForm(), description: 'Extra footing', amount: '12.00' };
  const pending = { [draftKey('contingency', drawId)]: contingencyFormPending(typed)! };
  assert.equal(issueGate([], pending).canIssue, false);
  const waiting = drawsStatus({ sending: 0, error: null, pending });
  assert.deepEqual([waiting.short, waiting.state, waiting.tone], ['Not saved', 'unsaved', 'attention']);
  assert.equal(waiting.detail, 'Not saved yet.');

  const funded = pendingForDraw(withDraft({}, draftKey('fund', '*'), typedDraft('6000.00', '5000.00', 'dirty')), drawId);
  assert.equal(issueGate([], funded).canIssue, false);
  assert.equal(drawsStatus({ sending: 0, error: null, pending: funded }).short, 'Not saved');
  assert.equal(drawsStatus({ sending: 1, error: null, pending: funded }).short, 'Saving', 'a write still out stays Saving');
  assert.equal(drawsStatus({ sending: 0, error: 'Refused.', pending: funded }).detail, 'Refused.', 'a refusal still names itself');

  const sent = { description: typed.description, amount: typed.amount, lineId: typed.lineId, costCode: typed.costCode };
  const added = contingencyFormAfterAdd(typed, sent, { identity: freshAddIdentity(), reset: true }, null);
  assert.equal(contingencyFormPending(added), null);
  assert.equal(drawsStatus({ sending: 0, error: null, pending: {} }).short, 'Saved');

  assert.equal(contingencyFormPending(emptyContingencyForm()), null);
  assert.equal(drawsStatus({ sending: 0, error: null, pending: pendingForDraw({}, drawId) }).short, 'Saved');

  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /issueGate\(issueBlockers\(book, draw\.drawId\), draftPending\)/);
  assert.match(screen, /drawsStatus\(\{ sending: inFlight, error, pending: draftPending,/);
  assert.match(screen, /className="row-narrow">\s*\{addButton\('phone'\)\}/);
});

test('a typed change order add row makes the Draws footer Not saved, and Add or clearing it returns to Saved', () => {
  const drawId = 'd1';
  const typed = { description: 'Extra panel', amount: '20.00' };
  const pending = { [draftKey('change-order', drawId)]: changeOrderAddPending(typed, null)! };
  assert.equal(issueGate([], pending).canIssue, false);
  const waiting = drawsStatus({ sending: 0, error: null, pending });
  assert.deepEqual([waiting.short, waiting.state], ['Not saved', 'unsaved']);

  const added = { description: '', amount: '' };
  assert.equal(changeOrderAddPending(added, null), null);
  assert.equal(drawsStatus({ sending: 0, error: null, pending: {} }).short, 'Saved');

  const typedAgain = { description: 'Temporary', amount: '' };
  assert.equal(changeOrderAddPending(typedAgain, null), 'dirty');
  assert.equal(drawsStatus({ sending: 0, error: null, pending: { [draftKey('change-order', drawId)]: 'dirty' } }).short, 'Not saved');
  const cleared = { description: '', amount: '' };
  assert.equal(changeOrderAddPending(cleared, null), null);
  assert.equal(drawsStatus({ sending: 0, error: null, pending: {} }).short, 'Saved');

  const refused = changeOrderAddPending({ description: 'Side panel', amount: '' }, 'Enter an amount.');
  assert.equal(refused, 'invalid');
  const refusedPending = { [draftKey('change-order', drawId)]: refused! };
  assert.equal(issueGate([], refusedPending).canIssue, false);
  assert.equal(drawsStatus({ sending: 0, error: null, pending: refusedPending }).short, 'Not saved');
  const reverted = { description: '', amount: '' };
  assert.equal(changeOrderAddPending(reverted, null), null);
  assert.equal(issueGate([], {}).canIssue, true);
  assert.equal(drawsStatus({ sending: 0, error: null, pending: {} }).short, 'Saved');

  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  const pane = readFileSync(new URL('./ChangeOrderPane.tsx', import.meta.url), 'utf8');
  assert.match(screen, /changeOrderAddPending\(changeOrders\.form, ownValue\(changeOrders\.errors, 'change-orders-add'\)/);
  assert.match(pane, /function revertAdd\(\) \{\s*addIdentity\.current = null;\s*setForm\(\{ description: '', amount: '' \}\);\s*setProblem\(addKey, null\);\s*\}/);
  assert.match(pane, /key === addKey \? controls\.revertAdd\(\) : controls\.setProblem\(key, null\)/);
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
  const packetSource = readFileSync(new URL('./DrawPacket.tsx', import.meta.url), 'utf8');
  assert.equal((packetSource.match(/approvedContingencyText\(packet\)/g) ?? []).length, 2);
});

/* ------------------------------------------------------------------ styles stay on the Draws screen */

test('every Draws style is scoped under .draws-screen and no class collides with the Estimate Bid Helper', () => {
  const css = readFileSync(new URL('./draws.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const headers = [...css.matchAll(/([^{};]+)\{/g)].map((match) => (match[1] ?? '').trim()).filter((header) => !header.startsWith('@'));
  assert.ok(headers.length > 50, 'rules were found');
  for (const header of headers) {
    for (const selector of header.split(',')) assert.match(selector.trim(), /^\.draws-screen(?![\w-])/, `scoped: ${selector.trim()}`);
  }
  assert.doesNotMatch(css, /(?<![\w-])\.helper-detail/, 'the Estimate Bid Helper class is not styled here');
  assert.doesNotMatch(css, /\.num(?![\w-])/, 'no generic .num rule');
  // Markup uses only the Draws names, so job.css `.helper-detail:not([open]) > :not(summary)` can never hide the expanded Draw Helper.
  for (const file of ['./DrawHelperPanel.tsx', './DrawsScreen.tsx', './DrawPacket.tsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    const tokens = [...source.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)].flatMap((match) => (match[1] ?? match[2] ?? '').split(/\s+/));
    for (const banned of ['helper-detail', 'num', 'helper-figures', 'helper-tile', 'helper-note']) assert.ok(!tokens.includes(banned), `${file} uses ${banned}`);
  }
  const panel = readFileSync(new URL('./DrawHelperPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /<div className="helper-fields">/, 'the fields of the open line sit in the shared pane block, never in an Estimate helper-detail');
  const estimate = readFileSync(new URL('../ui/job.css', import.meta.url), 'utf8');
  assert.match(estimate, /\.helper-detail:not\(\[open\]\)/, 'the rule this guards against still exists in the Estimate styles');
});

/* ------------------------------------------------------------------ typing while a write is out */

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** One money field driven exactly as the screen drives it: the draft table, typing, commits and saved-value changes. */
function moneyFieldHarness(initialSaved: string, normalize = false) {
  const key = draftKey('amount', 'd1', 'ln-walls');
  let table: DraftTable = {};
  let saved = initialSaved;
  const toText = normalize ? formatMoney : (cents: number) => (cents / 100).toFixed(2);
  return {
    key,
    table: () => table,
    draft: () => ownValue(table, key) ?? null,
    shown: () => liveDraft(table, key, saved)?.text ?? saved,
    discard() {
      table = withDraft(table, key, null);
    },
    type(text: string) {
      table = withDraft(table, key, draftAfterType(ownValue(table, key), text, saved, textState(text, parseMoney(saved) ?? 0, (typed) => parseMoney(typed) ?? 0)));
    },
    /** A render shows a new saved value; the field's effect runs (`draftForSaved`, as in useDraftField). */
    save(text: string) {
      saved = text;
      table = withDraft(table, key, draftForSaved(ownValue(table, key), saved));
    },
    commit(send: (cents: number) => Promise<string | null>) {
      return commitDraftField(
        {
          read: () => liveDraft(table, key, saved),
          update: (change) => {
            table = withDraft(table, key, change(ownValue(table, key) ?? null));
          },
          savedText: () => saved,
        },
        { parse: (typed) => parseMoney(typed) ?? 0, saved: parseMoney(saved) ?? 0, toText, send, normalize },
      );
    },
  };
}

test('the editable This Draw amount returns to currency formatting after committing zero', async () => {
  const field = moneyFieldHarness('$0.00', true);
  field.type('0');
  assert.equal(field.shown(), '0', 'the user can still type into a zero amount');
  assert.equal(await field.commit(async () => assert.fail('an equivalent amount needs no write')), true);
  assert.equal(field.shown(), '$0.00');
  assert.equal(field.draft(), null);

  field.save('$12.34');
  field.type('0');
  assert.equal(await field.commit(async (cents) => {
    assert.equal(cents, 0);
    field.save('$0.00');
    return null;
  }), true);
  assert.equal(field.shown(), '$0.00');

  field.type('999999');
  assert.equal(await field.commit(async () => 'Above the approved amount.'), false);
  assert.equal(field.shown(), '999999');
  assert.equal(field.draft()?.error, 'Above the approved amount.');
  assert.equal(drawsStatus({ sending: 0, error: field.draft()?.error ?? null }).short, 'Not saved');
  field.discard();
  assert.equal(field.shown(), '$0.00');
  assert.equal(drawsStatus({ sending: 0, error: field.draft()?.error ?? null }).short, 'Saved');
});

test('typing a newer value while a write is out keeps it pending; it never snaps back or clears the Issue gate', async () => {
  const field = moneyFieldHarness('0.00');
  const answer = deferred<string | null>();
  field.type('500');
  const done = field.commit(() => answer.promise);
  field.type('700');
  field.save('500.00'); // the server's book can land before the field hears the answer
  assert.equal(field.shown(), '700', 'the saved 500 does not replace newer typing');
  answer.resolve(null);
  await done;
  assert.equal(field.shown(), '700');
  assert.deepEqual(field.draft(), { text: '700', error: null, base: '500.00', state: 'dirty' });
  assert.equal(issueGate([], pendingForDraw(field.table(), 'd1')).canIssue, false, 'the unsent 700 still blocks Issue');

  // A refusal marks only the text that was sent; newer typing stays pending, without the old reason.
  const refusedField = moneyFieldHarness('0.00');
  const refusal = deferred<string | null>();
  refusedField.type('500');
  const refusedDone = refusedField.commit(() => refusal.promise);
  refusedField.type('700');
  refusal.resolve('A line would bill past its approved amount.');
  await refusedDone;
  assert.deepEqual(refusedField.draft(), { text: '700', error: null, base: '0.00', state: 'dirty', rebase: true }, 'it takes the next saved value shown as its base');

  // With no newer typing, a refusal keeps the sent text with its reason, and a save clears it.
  const plain = moneyFieldHarness('0.00');
  plain.type('500');
  await plain.commit(async () => 'Refused.');
  assert.deepEqual(plain.draft(), { text: '500', error: 'Refused.', base: '0.00', state: 'invalid', rebase: true });
  plain.type('400');
  const saving = plain.commit(async () => null);
  plain.save('400.00');
  await saving;
  assert.equal(plain.draft(), null);
});

test('0, then 500, then 0 again before the 500 answers sends the final 0', async () => {
  const field = moneyFieldHarness('0.00');
  const sent: number[] = [];
  const answers: ReturnType<typeof deferred<string | null>>[] = [];
  const send = (cents: number) => {
    sent.push(cents);
    const answer = deferred<string | null>();
    answers.push(answer);
    return answer.promise;
  };
  field.type('500');
  const first = field.commit(send);
  field.type('0');
  const second = field.commit(send);
  assert.deepEqual(sent, [50_000, 0], 'the 0 is compared with the 500 in flight, not with the 0 saved before it');
  // Committing the in-flight value again does not send it twice.
  const repeat = field.commit(send);
  assert.deepEqual(sent, [50_000, 0]);
  field.save('500.00');
  answers[0]?.resolve(null);
  await first;
  assert.equal(field.shown(), '0', 'an older answer never settles the newer value');
  assert.equal(issueGate([], pendingForDraw(field.table(), 'd1')).canIssue, false);
  field.save('0.00');
  answers[1]?.resolve(null);
  await Promise.all([second, repeat]);
  assert.equal(field.draft(), null);
  assert.equal(field.shown(), '0.00');
});

test('a Contingency add that answers after more typing keeps the new charge; the form clears only what was sent', () => {
  const identity = freshAddIdentity();
  const sent = { description: 'Extra blocking', amount: '200', lineId: '', costCode: '' };
  const latestSame: ContingencyForm = { ...emptyContingencyForm(), ...sent, identity };
  const saved = identityAfterOutcome(identity, { ok: true, code: null });
  const cleared = contingencyFormAfterAdd(latestSame, sent, saved, null);
  assert.equal(cleared.description, '');
  assert.equal(contingencyFormPending(cleared), null);

  const typedMeanwhile: ContingencyForm = { ...latestSame, description: 'Second charge', amount: '75' };
  const kept = contingencyFormAfterAdd(typedMeanwhile, sent, saved, null);
  assert.equal(kept.description, 'Second charge');
  assert.equal(kept.amount, '75');
  assert.equal(kept.identity, saved.identity, 'the next add is a new row and request');
  assert.notEqual(kept.identity.rowId, identity.rowId);
  assert.equal(contingencyFormPending(kept), 'dirty', 'the unadded charge still blocks Issue');

  const refused = identityAfterOutcome(identity, { ok: false, code: 'contingency_overdraw' });
  assert.equal(contingencyFormAfterAdd(latestSame, sent, refused, 'Too much.').error, 'Too much.');
  assert.equal(contingencyFormAfterAdd(typedMeanwhile, sent, refused, 'Too much.').error, null, 'a refusal is not pinned on content it never saw');

  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /contingencyFormAfterAdd\(latest, sent, after, refusal\)/);
  // The bill upload and bill correction forms are locked while their own save is out.
  assert.match(screen, /<fieldset className="draws-fieldset" disabled=\{uploading\}>/);
  assert.match(screen, /<fieldset className="draws-fieldset" disabled=\{saving\}>/);
});

/* ------------------------------------------------------------------ write queue */

test('the write queue joins a repeat only with the last write queued, so 100, 200, 100 ends on 100', async () => {
  const queue = createCommandQueue();
  let saved = 0;
  const runs: number[] = [];
  const firstGate = deferred<void>();
  const write = (value: number) =>
    queue.run(`set_line_amount|${value}`, async () => {
      runs.push(value);
      if (runs.length === 1) await firstGate.promise;
      saved = value;
      return value;
    });
  const answers = [write(100), write(200), write(100)];
  firstGate.resolve();
  assert.deepEqual(await Promise.all(answers), [100, 200, 100]);
  assert.deepEqual(runs, [100, 200, 100]);
  assert.equal(saved, 100);

  // A repeat of the last write (Enter then blur) is still one write.
  const enter = write(300);
  const blur = write(300);
  assert.equal(enter, blur);
  await Promise.all([enter, blur]);
  assert.deepEqual(runs, [100, 200, 100, 300]);
  assert.equal(queue.inFlight(), 0);
});

/* ------------------------------------------------------------------ bill files against the server */

test('a stored bill file is read back through draws.read_bill_document and shown with the download-only rule', () => {
  assert.deepEqual(readBillDocumentRequestFor('job-1', 'b1'), { name: 'draws.read_bill_document', input: { jobId: 'job-1', billId: 'b1' } });
  for (const size of [0, 1, 2, 3, 4, 5, 100, 1001]) {
    const bytes = new Uint8Array(size).map((_value, index) => (index * 37 + 11) & 255);
    assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes, `size ${size}`);
    assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString('base64'));
  }
  assert.throws(() => base64ToBytes('abc'));
  const bytes = new TextEncoder().encode('%PDF-1.4 synthetic bill');
  const answer = { ok: true as const, result: { data: { billId: 'b1', sha256: sha256HexBytes(bytes), bytesBase64: bytesToBase64(bytes), document: { fileName: 'b1.pdf', mediaType: 'application/pdf' } } } };
  const read = billDocumentFromReadAnswer(answer, sha256HexBytes);
  assert.deepEqual(read, { name: 'b1.pdf', mediaType: 'application/pdf', bytes });
  assert.equal(billDocumentFromReadAnswer({ ...answer, result: { data: { ...answer.result.data, sha256: '0'.repeat(64) } } }, sha256HexBytes), null, 'bytes that do not match the stored SHA-256 are refused');
  assert.equal(billDocumentFromReadAnswer({ ok: false, error: { code: 'unknown_document', message: 'x' } }, sha256HexBytes), null);
  // A feed bill with no file record still downloads, as bytes with no active type.
  assert.deepEqual(billDocumentFromReadAnswer({ ok: true, result: { data: { ...answer.result.data, document: null } } }, sha256HexBytes)?.mediaType, 'application/octet-stream');

  const pdf = { fileName: 'b1.pdf', mediaType: 'application/pdf' };
  assert.deepEqual(readBillDocumentView(pdf, { name: 'b1.pdf', mediaType: 'application/pdf' }), { fileName: 'b1.pdf', mode: 'open', blobType: 'application/pdf' });
  for (const active of [
    { name: 'b1.svg', mediaType: 'image/svg+xml' },
    { name: 'b1.html', mediaType: 'text/html' },
    { name: 'b1.xml', mediaType: 'application/xml' },
    { name: 'b1.pdf', mediaType: 'image/svg+xml' },
    { name: 'b1.svg', mediaType: 'application/pdf' },
  ]) {
    assert.deepEqual(readBillDocumentView(pdf, active).mode, 'download', JSON.stringify(active));
    assert.equal(readBillDocumentView(pdf, active).blobType, 'application/octet-stream');
  }
  assert.equal(readBillDocumentView({ fileName: 'b1.svg', mediaType: 'image/svg+xml' }, { name: 'b1.pdf', mediaType: 'application/pdf' }).mode, 'download', 'a stored active type never opens');
  assert.equal(readBillDocumentView(null, { name: 'b1.pdf', mediaType: 'application/pdf' }).mode, 'download');

  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /onReadBillDocument\?: \(billId: string, expectedSha256: string \| null\) => Promise<BillDocumentBytes \| null>;/);
  assert.match(screen, /read = await readDocument\(bill\.billId, bill\.documentSha256\);/);
  assert.match(screen, /if \(!read \|\| !billBytesMatch\(read, bill\.documentSha256, sha256HexBytes\)\)/);
  assert.match(screen, /readDocument=\{onReadBillDocument\}/);
  assert.match(screen, /const canOpen = stored != null \|\| \(readDocument != null && bill\.documentSha256 != null\);/);
  assert.match(screen, /const view = readBillDocumentView\(bill\.document, read\);/);
});

/* ------------------------------------------------------------------ deleted drafts, odd ids, jobs */

test('deleting a draft Draw drops its typed and refused values, so a new draft with the same id starts clean', () => {
  let table: DraftTable = {};
  table = withDraft(table, draftKey('amount', 'draft-2', 'ln-walls'), refusedDraft('999999', '0.00', 'Too much.'));
  table = withDraft(table, draftKey('tax', 'draft-2'), typedDraft('8.25', '', 'dirty'));
  table = withDraft(table, draftKey('amount', 'draft-1', 'ln-walls'), typedDraft('5', '0.00', 'dirty'));
  table = withDraft(table, draftKey('fund', '*'), typedDraft('10', '5000.00', 'dirty'));
  const after = withoutDrawDrafts(table, 'draft-2');
  assert.deepEqual(Object.keys(after).sort(), [draftKey('amount', 'draft-1', 'ln-walls'), draftKey('fund', '*')].sort());
  assert.deepEqual(Object.keys(pendingForDraw(after, 'draft-2')), [draftKey('fund', '*')], 'only the pool field (every Draw) remains');
  assert.equal(withoutDrawDrafts(after, 'draft-9'), after);
  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /updateJobDrafts\(\(table\) => withoutDrawDrafts\(table, removed\)\)/);
});

test('Draw ids such as constructor, toString and __proto__ are plain keys, never inherited values', () => {
  const forms: Record<string, ContingencyForm> = {};
  for (const id of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    assert.equal(ownValue(forms, id), undefined, id);
    assert.equal(contingencyFormPending(ownValue(forms, id)), null, id);
    assert.deepEqual(pendingForDraw({}, id), {}, id);
  }
  const set = withOwnValue(forms, '__proto__', { ...emptyContingencyForm(), amount: '5' });
  assert.equal(Object.getPrototypeOf(set), Object.prototype, 'the prototype is never replaced');
  assert.equal(ownValue(set, '__proto__')?.amount, '5');
  assert.equal(ownValue(withOwnValue(set, '__proto__', undefined), '__proto__'), undefined);
  const drafts = withDraft({}, draftKey('tax', 'constructor'), typedDraft('5', '', 'dirty'));
  assert.deepEqual(Object.keys(pendingForDraw(drafts, 'constructor')), [draftKey('tax', 'constructor')]);
  assert.equal(liveDraft({}, 'toString', ''), null);

  let book = run(syntheticDrawBook(), { type: 'create_draft', drawId: 'constructor' });
  book = run(book, { type: 'create_draft', drawId: 'toString' });
  assert.equal(resolveDrawId(book, 'constructor'), 'constructor');
  assert.equal(resolveDrawId(book, 'valueOf'), 'toString');

  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(screen, /contingencyForms\[|formsRef\.current\[|blockerText\[/, 'no plain-object lookup by id');
  assert.match(screen, /ownValue\(blockerText, code\)/);
});

test('a book for another job never replaces the one shown (the screen remounts per job), and a later first Draw is selected', () => {
  const jobA = { ...syntheticDrawBook(), jobId: 'job-a' };
  const jobB = { ...syntheticDrawBook(), jobId: 'job-b' };
  assert.equal(newerState({ book: jobA, revision: 3 }, { book: jobB, revision: 12 }).book.jobId, 'job-a', 'a late answer for another job is never shown');
  assert.equal(newerState({ book: jobA, revision: 12 }, { book: jobA, revision: 3 }).revision, 12);

  // No Draw yet: nothing is chosen. An agent then creates the first Draw: it is selected without any change event.
  assert.equal(resolveDrawId(jobA, null), null);
  const withDraw = run(jobA, { type: 'create_draft', drawId: 'agent-1' });
  assert.equal(resolveDrawId(withDraw, null), 'agent-1');
  const two = run(withDraw, { type: 'create_draft', drawId: 'agent-2' });
  assert.equal(resolveDrawId(two, 'agent-1'), 'agent-1', 'a chosen Draw stays chosen');
  assert.equal(resolveDrawId(run(two, { type: 'remove_draft', drawId: 'agent-2' }), 'agent-2'), 'agent-1', 'a removed Draw falls back to the newest');
  assert.equal(resolveLineId(jobA, 'gone'), jobA.lines[0]?.lineId);

  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /const drawId = resolveDrawId\(book, chosenDrawId\);/);
  assert.match(screen, /return <DrawsScreenForJob key=\{startBook\.jobId\} \{\.\.\.props\} \/>;/);
  assert.match(screen, /function formKey\(jobId: string, drawId: string\)/);
});

test('the Draw Helper shows the chosen This Draw amount and its charge with tax, and Vendor bills open before any Draw', () => {
  let book = run(syntheticDrawBook(), { type: 'create_draft', drawId: 'd1' });
  book = run(book, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 100_000 });
  const untaxed = drawHelperRow(book, 'd1', 'ln-walls');
  assert.equal(untaxed.actualDrawCents, 100_000);
  assert.equal(untaxed.actualTaxCents, null, 'no tax rate yet: missing, not $0');
  assert.equal(untaxed.actualCustomerChargeCents, null);
  const taxed = drawHelperRow(run(book, { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 825 }), 'd1', 'ln-walls');
  assert.equal(taxed.actualTaxCents, 8_250);
  assert.equal(taxed.actualCustomerChargeCents, 108_250);
  assert.equal(drawHelperRow(run(book, { type: 'set_tax_rate', drawId: 'd1', taxRateBps: 0 }), 'd1', 'ln-walls').actualCustomerChargeCents, 100_000);

  const panel = readFileSync(new URL('./DrawHelperPanel.tsx', import.meta.url), 'utf8');
  const figures = panel.slice(panel.indexOf('data-helper-figures="draw"'), panel.indexOf('data-helper-figures="profit"'));
  assert.ok(figures.includes('row.actualDrawCents') && figures.includes('row.actualCustomerChargeCents') && figures.includes('row.actualTaxCents'), 'shown for every open line, not only when it differs from a suggestion');
  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /\{!draw \|\| view === 'sheet' \? \(\s*<VendorBillPanel/);
  const conditional = screen.slice(screen.indexOf('{!draw ? ('), screen.indexOf('{!draw || view'));
  assert.ok(!conditional.includes('<VendorBillPanel'), 'Vendor bills are not inside the selected-Draw branch');
});

/* ------------------------------------------------------------------ one job's writes */

function jobWriterHarness(jobId: string, book: DrawBook, onCommand: CommandHandler) {
  let state: ScreenState = { book, revision: 4 };
  const shown: ScreenState[] = [];
  const outcomes: string[] = [];
  const writer = createJobWriter({
    jobId,
    getState: () => state,
    show: (next) => {
      state = next;
      shown.push(next);
    },
    onOutcome: (outcome) => outcomes.push(outcome.code ?? 'ok'),
    options: () => ({ actor: person, onCommand }),
  });
  return { writer, state: () => state, shown, outcomes };
}

test('a job switch closes that job’s writes: queued commands are never sent and late answers are never shown', async () => {
  const jobA = { ...draftBook(), jobId: 'job-a' };
  const jobB = { ...draftBook(), jobId: 'job-b' };
  // The same command for two jobs is two writes: the queue never joins B's change to A's running one.
  const same: DrawCommand = { type: 'mark_line_done', lineId: 'ln-walls', done: true };
  assert.notEqual(commandKey('job-a', same), commandKey('job-b', same));

  const sent: string[] = [];
  const firstAnswer = deferred<CommandResult>();
  const host: CommandHandler = (request, preview) => {
    sent.push(`${preview.jobId}:${request.command.type}`);
    return sent.length === 1 ? firstAnswer.promise : { ok: true, book: preview, revision: 5 };
  };
  const a = jobWriterHarness('job-a', jobA, host);
  const running = a.writer.run({ type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 120_000 });
  const queued = a.writer.run({ type: 'issue_draw', drawId: 'd1' });
  await Promise.resolve();
  assert.deepEqual(sent, ['job-a:set_line_amount']);

  // The person switches to job B: the job-A screen unmounts and closes its writer.
  a.writer.close();
  firstAnswer.resolve({ ok: true, book: run(jobA, { type: 'set_line_amount', drawId: 'd1', lineId: 'ln-walls', currentCents: 120_000 }), revision: 5 });
  const late = await running;
  const never = await queued;
  assert.equal(late.code, 'job_left');
  assert.equal(late.confirmed, false);
  assert.equal(never.code, 'job_left');
  assert.deepEqual(sent, ['job-a:set_line_amount'], 'the queued issue for job A was never sent after the switch');
  assert.deepEqual(a.shown, [], 'the late answer for job A is not shown');
  assert.deepEqual(a.outcomes, [], 'no banner or reload offer from the job that was left');

  // The job-B screen has its own writer and state; an answer the host returns for another job is dropped.
  const crossed = jobWriterHarness('job-b', jobB, () => ({ ok: true, book: jobA, revision: 9 }));
  const dropped = await crossed.writer.run(same);
  assert.equal(dropped.code, 'job_left');
  assert.equal(crossed.state().book.jobId, 'job-b');
  assert.deepEqual(crossed.shown, []);
  // A reload that answers with another job's book, or after close, is ignored.
  assert.equal(await crossed.writer.reload(() => ({ book: jobA, revision: 9 })), 'ignored');
  assert.equal(crossed.state().book.jobId, 'job-b');
  assert.equal(await crossed.writer.reload(() => ({ book: jobB, revision: 7 })), 'loaded');
  assert.equal(crossed.state().revision, 7);
  crossed.writer.close();
  assert.equal(await crossed.writer.reload(() => ({ book: jobB, revision: 8 })), 'ignored');
  assert.equal(crossed.state().revision, 7);

  // An open writer still shows its own job's answers.
  const b = jobWriterHarness('job-b', jobB, (_request, preview) => ({ ok: true, book: preview, revision: 5 }));
  const saved = await b.writer.run(same);
  assert.equal(saved.ok, true);
  assert.equal(b.state().revision, 5);
  assert.deepEqual(b.outcomes, ['ok']);

  // The screen is a thin wrapper keyed by job ID (fresh confirm-issue, bill form, drafts and queue per job)
  // whose writer closes on unmount.
  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /return <DrawsScreenForJob key=\{startBook\.jobId\} \{\.\.\.props\} \/>;/);
  assert.match(screen, /return \(\) => \{\s*writer\.close\(\);/);
  assert.doesNotMatch(screen, /draftsByJob|shownJobId|createCommandQueue/);
});

test('a refused write queued behind an earlier write for the same field stays visible and keeps blocking Issue', async () => {
  // A $10,000 line saved at 0.00. 500 is sent; 20000 is typed and queued behind it. The 500 is saved and the
  // queued 20000 is refused by the local check in the same microtask chain, before React renders the 500.
  const refusal = 'This amount would bill past the line’s approved amount.';
  const field = moneyFieldHarness('0.00');
  const firstWrite = deferred<string | null>();
  const sent: number[] = [];
  let tail: Promise<unknown> = Promise.resolve();
  const send = (cents: number): Promise<string | null> => {
    sent.push(cents);
    const answer = tail.then(() => (cents === 50_000 ? firstWrite.promise : refusal));
    tail = answer;
    return answer;
  };
  field.type('500');
  const first = field.commit(send);
  field.type('20000');
  const second = field.commit(send);
  assert.deepEqual(sent, [50_000, 2_000_000]);
  firstWrite.resolve(null);
  await Promise.all([first, second]);
  // No render yet: the field's saved text still reads 0.00.
  assert.equal(field.draft()?.text, '20000');
  // The next render shows the saved 500.00. The refused 20000 stays, with its reason, and blocks Issue.
  field.save('500.00');
  assert.equal(field.shown(), '20000');
  assert.deepEqual(field.draft(), { text: '20000', error: refusal, base: '500.00', state: 'invalid' });
  assert.equal(issueGate([], pendingForDraw(field.table(), 'd1')).canIssue, false);
  // Even a later saved change (an agent's edit) does not drop a refusal; only the person's edit or Revert does.
  field.save('600.00');
  assert.equal(field.shown(), '20000');
  assert.equal(draftIsOutdated(field.draft(), '600.00'), false);
  field.type('600.00');
  assert.equal(field.draft(), null);
  assert.equal(issueGate([], pendingForDraw(field.table(), 'd1')).canIssue, true);

  // Text typed while the refused write was out is kept too, based on the saved value the next render shows.
  const typing = moneyFieldHarness('0.00');
  const gate = deferred<string | null>();
  let chain: Promise<unknown> = Promise.resolve();
  const queued = (cents: number): Promise<string | null> => {
    const answer = chain.then(() => (cents === 50_000 ? gate.promise : 'Refused.'));
    chain = answer;
    return answer;
  };
  typing.type('500');
  const one = typing.commit(queued);
  typing.type('20000');
  const two = typing.commit(queued);
  typing.type('300');
  gate.resolve(null);
  await Promise.all([one, two]);
  typing.save('500.00');
  assert.deepEqual(typing.draft(), { text: '300', error: null, base: '500.00', state: 'dirty' });
  assert.equal(issueGate([], pendingForDraw(typing.table(), 'd1')).canIssue, false);
});

test('clearing % complete and leaving the field goes back to the saved percent, never a blank box', async () => {
  const key = draftKey('percent', 'd1', 'ln-walls');
  const pct = (bps: number | null) => (bps == null ? '' : String(bps / 100));
  let table: DraftTable = {};
  const saved = '50';
  const access = {
    read: () => liveDraft(table, key, saved),
    update: (change: (current: FieldDraft | null) => FieldDraft | null) => {
      table = withDraft(table, key, change(ownValue(table, key) ?? null));
    },
    savedText: () => saved,
  };
  const sent: (number | null)[] = [];
  const answer = deferred<string | null>();
  const options = {
    parse: (text: string) => parsePercent(text),
    saved: 5_000 as number | null,
    toText: pct,
    skip: (bps: number | null) => bps == null,
    send: (bps: number | null) => {
      sent.push(bps);
      return answer.promise;
    },
  };
  table = withDraft(table, key, draftAfterType(null, '', saved, null));
  assert.equal(liveDraft(table, key, saved)?.text, '', 'the box is blank while the person is typing');
  await commitDraftField(access, options);
  assert.equal(ownValue(table, key), undefined, 'after blur the draft is gone');
  assert.equal(liveDraft(table, key, saved)?.text ?? saved, '50', 'the box shows the saved 50% again');
  assert.deepEqual(sent, []);

  // With 60% still being sent, clearing the box goes back to the 60 being sent, still pending.
  table = withDraft(table, key, draftAfterType(null, '60', saved, 'dirty'));
  const sending = commitDraftField(access, options);
  table = withDraft(table, key, draftAfterType(ownValue(table, key), '', saved, null));
  await commitDraftField(access, options);
  assert.equal(ownValue(table, key)?.text, '60');
  assert.equal(ownValue(table, key)?.state, 'dirty');
  answer.resolve(null);
  await sending;
  assert.equal(ownValue(table, key), undefined);
  assert.deepEqual(sent, [6_000]);
});

test('against the server, a refusal by the screen’s own check offers to read the book again', async () => {
  const unfunded = run({ ...syntheticDrawBook(), contingency: { label: 'Contingency', fundedCents: null } }, { type: 'create_draft', drawId: 'd1' });
  let calls = 0;
  const outcome = await runScreenCommand(
    { book: unfunded, revision: 3 },
    { type: 'add_contingency_row', drawId: 'd1', row: { rowId: 'c1', description: 'Extra', amountCents: 5_000, attributedLineId: null, costCode: null } },
    {
      actor: person,
      onCommand: () => {
        calls += 1;
        return { ok: false, code: 'never' };
      },
    },
  );
  assert.equal(outcome.code, 'contingency_not_funded');
  assert.equal(outcome.checkedLocally, true);
  assert.equal(calls, 0, 'nothing was sent');
  assert.equal(offersReload(outcome, true), 'refresh', 'an agent may have funded Contingency since: offer a refresh');
  assert.equal(offersReload(outcome, false), null, 'standalone there is no server to read');
  assert.equal(offersReload({ ok: false, code: 'stale_base_revision' }, true), 'stale');
  assert.equal(offersReload({ ok: false, code: 'contingency_overdraw' }, true), null, 'a server refusal already used the server book');
  assert.equal(offersReload({ ok: true, code: null }, true), null);
  const screen = readFileSync(new URL('./DrawsScreen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /const offer = offersReload\(outcome, runOptions\.current\.onCommand != null\);[\s\S]*setFieldReload\(outcome\.ok \? null : \{ key: fieldKey, offer \}\);[\s\S]*setReloadOffer\(offer\);/);
  assert.match(screen, /\{reloadOffer === 'stale' \? 'Reload' : 'Refresh from server'\}/);
});

test('an unfunded pool reads "Not funded" for Remaining after this Draw, and bill files must match the bill record', () => {
  const unfunded = run({ ...syntheticDrawBook(), contingency: { label: 'Contingency', fundedCents: null } }, { type: 'create_draft', drawId: 'd1' });
  assert.equal(remainingContingencyText(buildDraftPacketPreview(unfunded, 'd1')), 'Not funded');
  const funded = run(unfunded, { type: 'fund_contingency', fundedCents: 0 });
  assert.equal(remainingContingencyText(buildDraftPacketPreview(funded, 'd1')), '$0.00', 'a funded, used-up pool is $0.00');
  const packetSource = readFileSync(new URL('./DrawPacket.tsx', import.meta.url), 'utf8');
  assert.match(packetSource, /<dt>Remaining after this Draw<\/dt>\s*<dd>\{remainingContingencyText\(packet\)\}<\/dd>/);

  const bytes = new TextEncoder().encode('%PDF-1.4 bill b1');
  const other = new TextEncoder().encode('%PDF-1.4 bill b2');
  const answer = { ok: true as const, result: { data: { sha256: sha256HexBytes(other), bytesBase64: bytesToBase64(other), document: { fileName: 'b2.pdf', mediaType: 'application/pdf' } } } };
  assert.ok(billDocumentFromReadAnswer(answer, sha256HexBytes), 'self-consistent answer');
  assert.equal(billDocumentFromReadAnswer(answer, sha256HexBytes, sha256HexBytes(bytes)), null, 'another bill’s file is refused');
  assert.ok(billDocumentFromReadAnswer(answer, sha256HexBytes, sha256HexBytes(other)));
  assert.equal(billBytesMatch({ bytes: other }, sha256HexBytes(bytes), sha256HexBytes), false);
  assert.equal(billBytesMatch({ bytes }, sha256HexBytes(bytes), sha256HexBytes), true);
  assert.equal(billBytesMatch({ bytes }, null, sha256HexBytes), false);
});

/* ------------------------------------------------------------------ Draw invoices on the Draws screen */

test('a Draw issued without its invoice is told apart, and Billing refusals keep the server words', () => {
  const lost = resultFromOperationAnswer({ ok: false, error: { code: 'draw_invoice_not_saved', message: 'Draw 1 is issued, but its invoice was not saved.', details: { drawIssued: true, drawNumber: 1 } } });
  assert.equal(lost.ok, false);
  if (!lost.ok) {
    assert.equal(lost.message, 'Draw 1 is issued, but its invoice was not saved.');
    assert.doesNotMatch(lost.message ?? '', /Nothing was saved/);
    assert.equal(drawIssuedWithoutInvoice({ ok: false, code: lost.code, details: lost.details }), true);
  }
  // A Billing refusal sent with drawIssued: the Draw is issued too.
  assert.equal(drawIssuedWithoutInvoice({ ok: false, code: 'invoice_number_taken', details: { drawIssued: true } }), true);
  // Refused before anything was saved: its own server message, and not "issued".
  for (const code of ['invoice_number_taken', 'draw_invoice_exists', 'unknown_customer']) {
    const refused = resultFromOperationAnswer({ ok: false, error: { code, message: `Server words for ${code}.` } });
    assert.equal(!refused.ok && refused.message, `Server words for ${code}.`, code);
    assert.equal(drawIssuedWithoutInvoice({ ok: false, code, details: undefined }), false, code);
  }
  // A Draws code keeps the screen's own words.
  const stale = resultFromOperationAnswer({ ok: false, error: { code: 'tax_rate_missing', message: 'server text' } });
  assert.equal(!stale.ok && stale.message, messageForCode('tax_rate_missing'));
  assert.equal(drawIssuedWithoutInvoice({ ok: true, code: null }), false);
});

test('the book read carries each issued Draw\'s invoice facts, and a write answer keeps the last ones read', () => {
  const book = draftBook();
  const invoices = { d1: { invoiceId: 'inv-1', number: 'SYN-0102', status: 'issued' as const, replacedByNumber: null } };
  const read = stateFromReadAnswer({ ok: true, result: { revision: 4, data: { book, invoices } } });
  assert.deepEqual(read?.invoices, invoices);
  assert.deepEqual(stateFromReadAnswer({ ok: true, result: { revision: 4, data: { book } } })?.invoices, {}, 'none issued yet');
  const afterWrite = newerState(read!, { book, revision: 5 });
  assert.equal(afterWrite.revision, 5);
  assert.deepEqual(afterWrite.invoices, invoices, 'a write answer has no facts: the last read ones stay');
  const voided = { d1: { ...invoices.d1, status: 'void' as const } };
  assert.deepEqual(newerState(afterWrite, { book, revision: 5, invoices: voided }).invoices, voided, 'a read at the same revision brings the new facts (voided in Billing)');
});

test('the Draws screen is one column as wide as the screen, so an issued invoice on a phone reflows instead of widening the page', () => {
  const css = readFileSync(new URL('./draws.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const at = css.indexOf('\n.draws-screen {');
  assert.ok(at >= 0, 'the screen rule is there');
  const rule = css.slice(at, css.indexOf('}', at));
  assert.match(rule, /display: grid;/);
  // An implicit auto column takes the 8.5 in invoice face's own width (816 px) at 360 px; minmax(0, 1fr) does not.
  assert.match(rule, /grid-template-columns: minmax\(0, 1fr\);/);
  const face = readFileSync(new URL('../billing/billing.css', import.meta.url), 'utf8');
  assert.match(face, /\.invoice-face \{[^}]*width: 8\.5in;[^}]*max-width: 100%;/, 'the face shrinks to its column');
});
