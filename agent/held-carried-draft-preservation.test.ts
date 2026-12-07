// Carried-draft identity and preservation safeguard on held Draw books:
// - Only an exact nonempty `transfer.carriedDraftId` matching a working draft on a `transfer.billingHold` book is
//   protected from draft deletion (`draws.remove_draft`), destructive amount overwrites on irreplaceable saved line
//   amounts (positive closed or over-limit amounts), and removal of unrestorable Contingency rows (unfunded,
//   overdrawn, or unstated tax).
// - Missing (`undefined`), explicit `null`, or blank `carriedDraftId` means NO named carried draft, so scratch drafts
//   created on a held book with no carried draft remain fully editable and deletable.
// - Safe note edits, reversible within-limit open amounts, reversible funded Contingency rows, scratch drafts beside a
//   named carried draft, ordinary unheld drafts, and durable held readbacks (`draws.get_book`, `draws.get_draw`,
//   `draws.read_history_original`) remain intact.
// - Synthetic persisted fixtures only (PR 313 approach); production import writers are unchanged.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cedarEstimateImport, cedarHistory, cedarJobId, files } from '../checks/history-transfer-fixture.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { httpStatus, runOperation, type OperationAnswer } from '../server/operations.ts';
import { isBillingHeld, type Actor } from '../src/draws/model.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const agent: Actor = { kind: 'agent', label: 'Synthetic carried-draft guard test' };
const now = () => '2026-12-07T12:00:00.000Z';
const today = () => '2026-12-07';

type StoredDrawsDb = {
  jobs: Record<string, { book: Record<string, any>; snapshots?: Record<string, Record<string, any>> }>;
};

function storeBytes(directory: string) {
  const kept: Record<string, string> = {};
  for (const name of readdirSync(directory, { recursive: true }) as string[]) {
    const path = join(directory, name);
    if (statSync(path).isFile()) kept[name] = readFileSync(path, 'base64');
  }
  return kept;
}

function ok<T = Record<string, any>>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
}

function refused(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `${answer.operation} expected refusal ${code}`);
  assert.equal(httpStatus(answer), 422, `${answer.operation} expected HTTP 422`);
  if (!answer.ok) assert.equal(answer.error.code, code);
}

function runCliSubprocess(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', ...args], { cwd: root }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? Number((error as { code: number }).code) : error ? 1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

function mutatePersistedBook(directory: string, jobId: string, mutate: (book: Record<string, any>) => void) {
  const path = join(directory, 'draws.json');
  const database = JSON.parse(readFileSync(path, 'utf8')) as StoredDrawsDb;
  const record = database.jobs[jobId];
  assert.ok(record, `expected persisted Draw book for ${jobId}`);
  mutate(record.book);
  for (const snapshot of Object.values(record.snapshots ?? {})) mutate(snapshot);
  writeFileSync(path, `${JSON.stringify(database)}\n`, 'utf8');
}

function seedCedarJob(directory: string, opts: { withDraft?: boolean } = {}) {
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, agent, now, today, true);
  const revision = ok<{ revision: number }>(call('estimate.import', cedarEstimateImport())).revision;
  for (const file of Object.values(files)) {
    ok(call('draws.keep_history_original', {
      jobId: cedarJobId,
      sha256: file.document.sha256,
      byteLength: file.document.byteLength,
      documentBase64: file.bytes.toString('base64'),
    }));
  }
  const history = cedarHistory();
  if (opts.withDraft === false) history.draft = null;
  const reviewedDigest = ok<{ historyDigest: string }>(
    call('draws.check_history', { jobId: cedarJobId, expectedEstimateRevision: revision, history }),
  ).historyDigest;
  ok(call('draws.import_history', {
    jobId: cedarJobId,
    requestId: 'import-cedar-1',
    expectedEstimateRevision: revision,
    reviewedDigest,
    history,
  }));
  return { store, call };
}

/**
 * Seed a synthetic held book with a named carried draft (`draw-4`) containing:
 * - `roof`: open line with an over-limit saved amount (149500 > 149499 max) + recorded cost so a suggestion exists
 * - `frame`: closed (`done: true`) line with a positive within-limit saved amount (3000; unused balance exists,
 *   yet ordinary editing cannot restore 3000 once lowered because the line is closed)
 * - `co1`: open line with a reversible within-limit saved amount (54125 <= 54125)
 * - `r3`: Contingency row (10000) on an overdrawn pool (funded 70000, issued 65000, draft 10000 -> remaining -5000)
 */
function seedHeldNamedCarriedDraft(directory: string) {
  const { store, call } = seedCedarJob(directory, { withDraft: true });
  mutatePersistedBook(directory, cedarJobId, (book) => {
    book.transfer = {
      ...book.transfer,
      billingHold: { reason: 'contract_and_funding_basis_pending', at: now() },
      carriedDraftId: 'draw-4',
    };
    // Make `roof` over-limit (149500 > 649499 - 500000 = 149499) and give it a recorded cost so a suggestion exists.
    const roof = book.lines.find((line: Record<string, any>) => line.lineId === 'roof');
    roof.manualCostCents = 400000;
    // Make `frame` closed (`done: true`) with positive saved amount 3000 while leaving approved headroom above prior+3000.
    const frame = book.lines.find((line: Record<string, any>) => line.lineId === 'frame');
    frame.approvedCents = 1350000;
    frame.done = true;
    const draw4 = book.draws.find((draw: Record<string, any>) => draw.drawId === 'draw-4');
    const roofEntry = draw4.entries.find((entry: Record<string, any>) => entry.lineId === 'roof');
    roofEntry.currentCents = 149500;
    const frameEntry = draw4.entries.find((entry: Record<string, any>) => entry.lineId === 'frame');
    if (frameEntry) frameEntry.currentCents = 3000;
    else draw4.entries.push({ lineId: 'frame', currentCents: 3000, percentCompleteBps: null });
    // Overdraw Contingency so `r3` (10000) cannot be re-added if removed (65000 issued + 10000 draft > 70000 funded).
    book.contingency.fundedCents = 70000;
  });
  return { store, call };
}

async function startLoopback(t: TestContext, directory: string) {
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  const client = new Client({ name: 'held-carried-draft-test', version: '0.0.0' });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    cwd: root,
    stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));
  return { store, api, client };
}

test('held named carried draft refuses deletion and destructive amount/Contingency edits across catalog, HTTP, CLI and MCP with zero writes while preserving notes, reversible edits, scratch drafts and readbacks', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-carried-draft-guard-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { store, call } = seedHeldNamedCarriedDraft(directory);

  const persisted = drawsStoreFor(store).read(cedarJobId);
  assert.ok(persisted);
  assert.equal(isBillingHeld(persisted.book), true);
  const rev = persisted.revision;

  const { api, client } = await startLoopback(t, directory);
  const before = storeBytes(directory);

  // 1. Direct shared catalog refusals: over-limit open `roof`, positive closed `frame`, overdrawn Contingency `r3`, and deleting `draw-4`
  const catalogCases: Array<[string, Record<string, unknown>]> = [
    ['draws.set_line_amount', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-roof-0', drawId: 'draw-4', lineId: 'roof', currentCents: 0 }],
    ['draws.set_line_amount', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-roof-low', drawId: 'draw-4', lineId: 'roof', currentCents: 149000 }],
    ['draws.set_line_amount', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-roof-high', drawId: 'draw-4', lineId: 'roof', currentCents: 149501 }],
    ['draws.apply_percent_complete', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-roof-pct', drawId: 'draw-4', lineId: 'roof', percentCompleteBps: 9000 }],
    ['draws.bill_remainder', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-roof-rem', drawId: 'draw-4', lineId: 'roof' }],
    ['draws.apply_suggestion', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-roof-sug', drawId: 'draw-4', lineId: 'roof' }],
    ['draws.set_line_amount', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-frame-0', drawId: 'draw-4', lineId: 'frame', currentCents: 0 }],
    ['draws.apply_percent_complete', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-frame-pct', drawId: 'draw-4', lineId: 'frame', percentCompleteBps: 8000 }],
    ['draws.bill_remainder', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-frame-rem', drawId: 'draw-4', lineId: 'frame' }],
    ['draws.apply_suggestion', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-frame-sug', drawId: 'draw-4', lineId: 'frame' }],
    ['draws.remove_contingency_row', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-rm-r3', drawId: 'draw-4', rowId: 'r3' }],
    ['draws.remove_draft', { jobId: cedarJobId, baseRevision: rev, requestId: 'cat-rm-draft', drawId: 'draw-4' }],
  ];
  for (const [op, input] of catalogCases) {
    refused(call(op, input), 'carried_billing_held');
  }

  // 2. Real HTTP POST /api/operations/<name> refusals (HTTP 422)
  const httpCases: Array<[string, Record<string, unknown>]> = [
    ['draws.set_line_amount', { jobId: cedarJobId, baseRevision: rev, requestId: 'http-roof-0', drawId: 'draw-4', lineId: 'roof', currentCents: 0 }],
    ['draws.set_line_amount', { jobId: cedarJobId, baseRevision: rev, requestId: 'http-frame-0', drawId: 'draw-4', lineId: 'frame', currentCents: 0 }],
    ['draws.apply_percent_complete', { jobId: cedarJobId, baseRevision: rev, requestId: 'http-roof-pct', drawId: 'draw-4', lineId: 'roof', percentCompleteBps: 9000 }],
    ['draws.bill_remainder', { jobId: cedarJobId, baseRevision: rev, requestId: 'http-roof-rem', drawId: 'draw-4', lineId: 'roof' }],
    ['draws.apply_suggestion', { jobId: cedarJobId, baseRevision: rev, requestId: 'http-roof-sug', drawId: 'draw-4', lineId: 'roof' }],
    ['draws.remove_contingency_row', { jobId: cedarJobId, baseRevision: rev, requestId: 'http-rm-r3', drawId: 'draw-4', rowId: 'r3' }],
    ['draws.remove_draft', { jobId: cedarJobId, baseRevision: rev, requestId: 'http-rm-draft', drawId: 'draw-4' }],
  ];
  for (const [op, input] of httpCases) {
    const res = await fetch(`${api}/api/operations/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input, actor: agent }),
    });
    assert.equal(res.status, 422, `HTTP ${op} expected 422`);
    const body = await res.json() as OperationAnswer;
    assert.equal(body.ok, false);
    if (!body.ok) assert.equal(body.error.code, 'carried_billing_held');
  }

  // 3. Real CLI subprocess refusals (exit 1, carried_billing_held)
  const cliCases: Array<[string, string[]]> = [
    ['draws.set_line_amount', ['draws.set_line_amount', '--api', api, '--jobId', cedarJobId, '--baseRevision', String(rev), '--requestId', 'cli-roof-0', '--drawId', 'draw-4', '--lineId', 'roof', '--currentCents', '0']],
    ['draws.apply_percent_complete', ['draws.apply_percent_complete', '--api', api, '--jobId', cedarJobId, '--baseRevision', String(rev), '--requestId', 'cli-frame-pct', '--drawId', 'draw-4', '--lineId', 'frame', '--percentCompleteBps', '8000']],
    ['draws.bill_remainder', ['draws.bill_remainder', '--api', api, '--jobId', cedarJobId, '--baseRevision', String(rev), '--requestId', 'cli-roof-rem', '--drawId', 'draw-4', '--lineId', 'roof']],
    ['draws.apply_suggestion', ['draws.apply_suggestion', '--api', api, '--jobId', cedarJobId, '--baseRevision', String(rev), '--requestId', 'cli-roof-sug', '--drawId', 'draw-4', '--lineId', 'roof']],
    ['draws.remove_contingency_row', ['draws.remove_contingency_row', '--api', api, '--jobId', cedarJobId, '--baseRevision', String(rev), '--requestId', 'cli-rm-r3', '--drawId', 'draw-4', '--rowId', 'r3']],
    ['draws.remove_draft', ['draws.remove_draft', '--api', api, '--jobId', cedarJobId, '--baseRevision', String(rev), '--requestId', 'cli-rm-draft', '--drawId', 'draw-4']],
  ];
  for (const [label, args] of cliCases) {
    const cli = await runCliSubprocess(args);
    assert.equal(cli.code, 1, `CLI ${label} expected exit 1`);
    const cliBody = JSON.parse(cli.stdout) as OperationAnswer;
    assert.equal(cliBody.ok, false);
    if (!cliBody.ok) assert.equal(cliBody.error.code, 'carried_billing_held');
  }

  // 4. Real MCP stdio refusals (isError: true, carried_billing_held)
  const mcpCases: Array<[string, Record<string, unknown>]> = [
    ['draws_set_line_amount', { jobId: cedarJobId, baseRevision: rev, requestId: 'mcp-roof-0', drawId: 'draw-4', lineId: 'roof', currentCents: 0 }],
    ['draws_apply_percent_complete', { jobId: cedarJobId, baseRevision: rev, requestId: 'mcp-frame-pct', drawId: 'draw-4', lineId: 'frame', percentCompleteBps: 8000 }],
    ['draws_bill_remainder', { jobId: cedarJobId, baseRevision: rev, requestId: 'mcp-roof-rem', drawId: 'draw-4', lineId: 'roof' }],
    ['draws_apply_suggestion', { jobId: cedarJobId, baseRevision: rev, requestId: 'mcp-roof-sug', drawId: 'draw-4', lineId: 'roof' }],
    ['draws_remove_contingency_row', { jobId: cedarJobId, baseRevision: rev, requestId: 'mcp-rm-r3', drawId: 'draw-4', rowId: 'r3' }],
    ['draws_remove_draft', { jobId: cedarJobId, baseRevision: rev, requestId: 'mcp-rm-draft', drawId: 'draw-4' }],
  ];
  for (const [tool, args] of mcpCases) {
    const mcp = await client.callTool({ name: tool, arguments: args });
    assert.equal(mcp.isError, true, `MCP ${tool} expected isError`);
    const mcpBody = JSON.parse((mcp.content as Array<{ text: string }>)[0]!.text) as OperationAnswer;
    assert.equal(mcpBody.ok, false);
    if (!mcpBody.ok) assert.equal(mcpBody.error.code, 'carried_billing_held');
  }

  // 5. Prove ZERO persisted writes across all refusals
  assert.deepEqual(storeBytes(directory), before, 'refused carried-draft mutations must write nothing to disk');

  // 6. Durable held readbacks remain intact (draws.get_book, draws.get_draw, draws.read_history_original)
  const bookRead = ok<{ data: { book: { transfer?: { billingHold?: unknown; carriedDraftId?: string | null } } } }>(
    call('draws.get_book', { jobId: cedarJobId }),
  );
  assert.deepEqual(bookRead.data.book.transfer?.billingHold, { reason: 'contract_and_funding_basis_pending', at: now() });
  assert.equal(bookRead.data.book.transfer?.carriedDraftId, 'draw-4');

  const drawRead = ok<{ data: { draw: { drawId: string; entries: Array<{ lineId: string; currentCents: number }>; contingencyRows: Array<{ rowId: string }> } } }>(
    call('draws.get_draw', { jobId: cedarJobId, drawId: 'draw-4' }),
  );
  assert.equal(drawRead.data.draw.entries.find((entry) => entry.lineId === 'roof')?.currentCents, 149500);
  assert.equal(drawRead.data.draw.entries.find((entry) => entry.lineId === 'frame')?.currentCents, 3000);
  assert.equal(drawRead.data.draw.contingencyRows.some((row) => row.rowId === 'r3'), true);

  const origRead = ok<{ data: { sha256: string; bytesBase64: string } }>(
    call('draws.read_history_original', { jobId: cedarJobId, drawId: 'draw-1' }),
  );
  assert.equal(origRead.data.sha256, files.d1!.document.sha256);

  // 7. Safe note edits on locked rows preserve exact saved cents, reversible open `co1` stays editable,
  //    and a scratch draft beside the named carried draft can be created, edited and deleted.
  let nextRev = ok<{ revision: number }>(call('draws.set_line_note', {
    jobId: cedarJobId, baseRevision: rev, requestId: 'note-roof', drawId: 'draw-4', lineId: 'roof', note: 'Synthetic preserved over-limit note',
  })).revision;
  nextRev = ok<{ revision: number }>(call('draws.set_line_note', {
    jobId: cedarJobId, baseRevision: nextRev, requestId: 'note-frame', drawId: 'draw-4', lineId: 'frame', note: 'Synthetic preserved closed note',
  })).revision;
  // Reversible open line `co1` (54125 <= 54125) on `draw-4` stays editable and restorable.
  nextRev = ok<{ revision: number }>(call('draws.set_line_amount', {
    jobId: cedarJobId, baseRevision: nextRev, requestId: 'co1-lower', drawId: 'draw-4', lineId: 'co1', currentCents: 20000,
  })).revision;
  nextRev = ok<{ revision: number }>(call('draws.set_line_amount', {
    jobId: cedarJobId, baseRevision: nextRev, requestId: 'co1-restore', drawId: 'draw-4', lineId: 'co1', currentCents: 54125,
  })).revision;
  // Scratch draft beside `draw-4` can be created, edited, and deleted without affecting `draw-4`.
  nextRev = ok<{ revision: number }>(call('draws.create_draft', {
    jobId: cedarJobId, baseRevision: nextRev, requestId: 'scratch-create', drawId: 'draft-scratch',
  })).revision;
  nextRev = ok<{ revision: number }>(call('draws.set_line_amount', {
    jobId: cedarJobId, baseRevision: nextRev, requestId: 'scratch-edit', drawId: 'draft-scratch', lineId: 'co1', currentCents: 10000,
  })).revision;
  nextRev = ok<{ revision: number }>(call('draws.remove_draft', {
    jobId: cedarJobId, baseRevision: nextRev, requestId: 'scratch-delete', drawId: 'draft-scratch',
  })).revision;

  const finalBook = drawsStoreFor(store).read(cedarJobId)!.book;
  const finalDraw4 = finalBook.draws.find((draw) => draw.drawId === 'draw-4')!;
  assert.equal(finalDraw4.entries.find((entry) => entry.lineId === 'roof')?.currentCents, 149500);
  assert.equal(finalDraw4.entries.find((entry) => entry.lineId === 'roof')?.note, 'Synthetic preserved over-limit note');
  assert.equal(finalDraw4.entries.find((entry) => entry.lineId === 'frame')?.currentCents, 3000);
  assert.equal(finalDraw4.entries.find((entry) => entry.lineId === 'frame')?.note, 'Synthetic preserved closed note');
  assert.equal(finalBook.draws.some((draw) => draw.drawId === 'draft-scratch'), false);
});

test('held book with explicit null, absent, or blank carriedDraftId treats no draft as carried so scratch drafts stay editable and deletable', async (t) => {
  for (const variant of ['null', 'absent', 'blank'] as const) {
    const directory = mkdtempSync(join(tmpdir(), `projects-held-no-carried-${variant}-`));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const { store, call } = seedCedarJob(directory, { withDraft: false });
    mutatePersistedBook(directory, cedarJobId, (book) => {
      book.transfer = {
        ...book.transfer,
        billingHold: { reason: 'contract_and_funding_basis_pending', at: now() },
        ...(variant === 'null' ? { carriedDraftId: null } : variant === 'blank' ? { carriedDraftId: '   ' } : {}),
      };
      if (variant === 'absent') delete book.transfer.carriedDraftId;
    });

    const rev0 = drawsStoreFor(store).read(cedarJobId)!.revision;
    const rev1 = ok<{ revision: number }>(call('draws.create_draft', {
      jobId: cedarJobId, baseRevision: rev0, requestId: `${variant}-create`, drawId: 'draft-scratch',
    })).revision;
    const rev2 = ok<{ revision: number }>(call('draws.set_line_amount', {
      jobId: cedarJobId, baseRevision: rev1, requestId: `${variant}-amt`, drawId: 'draft-scratch', lineId: 'roof', currentCents: 10000,
    })).revision;
    const rev3 = ok<{ revision: number }>(call('draws.add_contingency_row', {
      jobId: cedarJobId, baseRevision: rev2, requestId: `${variant}-add-c`, drawId: 'draft-scratch',
      row: { rowId: 'c-scratch', description: 'Synthetic scratch contingency', amountCents: 5000, taxable: true, attributedLineId: null, costCode: null },
    })).revision;
    const rev4 = ok<{ revision: number }>(call('draws.remove_contingency_row', {
      jobId: cedarJobId, baseRevision: rev3, requestId: `${variant}-rm-c`, drawId: 'draft-scratch', rowId: 'c-scratch',
    })).revision;
    ok(call('draws.remove_draft', {
      jobId: cedarJobId, baseRevision: rev4, requestId: `${variant}-rm-draft`, drawId: 'draft-scratch',
    }));

    const after = drawsStoreFor(store).read(cedarJobId)!.book;
    assert.equal(isBillingHeld(after), true);
    assert.equal(after.draws.some((draw) => draw.drawId === 'draft-scratch'), false, `${variant}: scratch draft deleted`);
  }
});

test('held carried draft preserves unfunded and unstated-tax Contingency rows while allowing removal of reversible funded rows, and unheld ordinary drafts stay fully editable and deletable', async (t) => {
  // 1. Unfunded Contingency pool on held named carried draft refuses removal
  const dirUnfunded = mkdtempSync(join(tmpdir(), 'projects-carried-unfunded-'));
  t.after(() => rmSync(dirUnfunded, { recursive: true, force: true }));
  const unfunded = seedCedarJob(dirUnfunded, { withDraft: true });
  mutatePersistedBook(dirUnfunded, cedarJobId, (book) => {
    book.transfer = { ...book.transfer, billingHold: { reason: 'contract_and_funding_basis_pending', at: now() }, carriedDraftId: 'draw-4' };
    book.contingency.fundedCents = null;
  });
  const unfundedBefore = storeBytes(dirUnfunded);
  const revUnfunded = drawsStoreFor(unfunded.store).read(cedarJobId)!.revision;
  refused(unfunded.call('draws.remove_contingency_row', {
    jobId: cedarJobId, baseRevision: revUnfunded, requestId: 'rm-unfunded-r3', drawId: 'draw-4', rowId: 'r3',
  }), 'carried_billing_held');
  assert.deepEqual(storeBytes(dirUnfunded), unfundedBefore);

  // 2. Unstated-tax Contingency row on funded held named carried draft refuses removal; reversible boolean-tax row succeeds
  const dirTax = mkdtempSync(join(tmpdir(), 'projects-carried-tax-'));
  t.after(() => rmSync(dirTax, { recursive: true, force: true }));
  const taxCase = seedCedarJob(dirTax, { withDraft: true });
  mutatePersistedBook(dirTax, cedarJobId, (book) => {
    book.transfer = { ...book.transfer, billingHold: { reason: 'contract_and_funding_basis_pending', at: now() }, carriedDraftId: 'draw-4' };
    const draw4 = book.draws.find((draw: Record<string, any>) => draw.drawId === 'draw-4');
    draw4.contingencyRows.push({ rowId: 'r-unstated', description: 'Synthetic unstated tax row', amountCents: 2500, attributedLineId: null, costCode: null });
  });
  const revTax0 = drawsStoreFor(taxCase.store).read(cedarJobId)!.revision;
  const taxBefore = storeBytes(dirTax);
  refused(taxCase.call('draws.remove_contingency_row', {
    jobId: cedarJobId, baseRevision: revTax0, requestId: 'rm-unstated', drawId: 'draw-4', rowId: 'r-unstated',
  }), 'carried_billing_held');
  assert.deepEqual(storeBytes(dirTax), taxBefore);
  // Reversible funded row `r3` (taxable: true, remaining >= 0) CAN be removed on the same carried draft.
  ok(taxCase.call('draws.remove_contingency_row', {
    jobId: cedarJobId, baseRevision: revTax0, requestId: 'rm-reversible-r3', drawId: 'draw-4', rowId: 'r3',
  }));
  assert.equal(drawsStoreFor(taxCase.store).read(cedarJobId)!.book.draws.find((draw) => draw.drawId === 'draw-4')!.contingencyRows.some((row) => row.rowId === 'r3'), false);

  // 3. Ordinary unheld Cedar draft stays fully editable and deletable
  const dirUnheld = mkdtempSync(join(tmpdir(), 'projects-ordinary-unheld-'));
  t.after(() => rmSync(dirUnheld, { recursive: true, force: true }));
  const ordinary = seedCedarJob(dirUnheld, { withDraft: true });
  assert.equal(isBillingHeld(drawsStoreFor(ordinary.store).read(cedarJobId)!.book), false);
  const revU0 = drawsStoreFor(ordinary.store).read(cedarJobId)!.revision;
  const revU1 = ok<{ revision: number }>(ordinary.call('draws.set_line_amount', {
    jobId: cedarJobId, baseRevision: revU0, requestId: 'ord-amt', drawId: 'draw-4', lineId: 'roof', currentCents: 100000,
  })).revision;
  const revU2 = ok<{ revision: number }>(ordinary.call('draws.bill_remainder', {
    jobId: cedarJobId, baseRevision: revU1, requestId: 'ord-rem', drawId: 'draw-4', lineId: 'roof',
  })).revision;
  const revU3 = ok<{ revision: number }>(ordinary.call('draws.remove_contingency_row', {
    jobId: cedarJobId, baseRevision: revU2, requestId: 'ord-rm-r3', drawId: 'draw-4', rowId: 'r3',
  })).revision;
  ok(ordinary.call('draws.remove_draft', {
    jobId: cedarJobId, baseRevision: revU3, requestId: 'ord-rm-draft', drawId: 'draw-4',
  }));
  assert.equal(drawsStoreFor(ordinary.store).read(cedarJobId)!.book.draws.some((draw) => draw.drawId === 'draw-4'), false);
});
