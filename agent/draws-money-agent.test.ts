/** The mixed Draws close-out through one API, the real CLI, MCP stdio, and the app's transports. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import type { OperationAnswer } from '../server/operations.ts';
import { callDrawsOperation, drawsBillingReads, readDrawsStanding } from '../src/draws/http-transport.ts';
import type { DrawBook, DrawPacketSnapshot } from '../src/draws/model.ts';
import { buildDraftPacketPreview, formatVariance, verifyPacket } from '../src/draws/packet.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
type Call = (operation: string, input: Record<string, unknown>) => Promise<OperationAnswer>;
type Write = { revision: number; replayed?: boolean; data?: unknown };
type Issue = Write & { invoice: { invoiceId: string; number: string }; data: { drawNumber: number; snapshot: DrawPacketSnapshot } };

function ok<T = Write>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
}

function refuses(answer: OperationAnswer, code: string) {
  if (answer.ok) assert.fail(`${answer.operation} should refuse with ${code}`);
  assert.equal(answer.error.code, code, answer.error.message);
  return answer.error.details;
}

test('the mixed money run issues both waivers and reissues the Final Draw under a new invoice number', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-draws-money-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => {
      response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error.message }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const appFetch = ((path, init) => fetch(`${api}${String(path)}`, init)) as typeof fetch;
  const stdio = new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api, '--actor-label', 'Synthetic money MCP'],
  });
  const client = new Client({ name: 'draws-money-test', version: '0.0.0' });
  const cliUsed = new Set<string>();
  const mcpUsed = new Set<string>();
  const cli: Call = async (name, input) => {
    cliUsed.add(name);
    const result = await new Promise<{ stdout: string; code: string | number }>((resolve) => {
      execFile(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', name, '--input', JSON.stringify(input)], {
        cwd: root, timeout: 30_000, env: { ...process.env, PROJECTS_API: api, PROJECTS_ACTOR_LABEL: 'Synthetic money CLI' },
      }, (error, stdout) => resolve({ stdout, code: error?.code ?? 0 }));
    });
    assert.ok(result.stdout, `${name} CLI exit ${result.code}`);
    const answer = JSON.parse(result.stdout) as OperationAnswer;
    assert.equal(result.code, answer.ok ? 0 : 1, name);
    return answer;
  };
  const mcp: Call = async (name, input) => {
    mcpUsed.add(name);
    const response = await client.callTool({ name: name.replaceAll('.', '_'), arguments: input });
    const answer = response.structuredContent as OperationAnswer;
    assert.ok(answer, JSON.stringify(response.content));
    assert.equal(response.isError === true, !answer.ok, name);
    return answer;
  };

  try {
    await client.connect(stdio);
    const jobId = 'synthetic-money-run';
    const billing = drawsBillingReads(jobId, appFetch);
    const settings = await billing.readSettings();
    assert.ok(settings.ok);
    const settingsWrite = { baseRevision: settings.value.revision, requestId: 'waiver-settings' };
    const waiverPack = (progress: string, final: string) => ({ schema: 'wording-pack/v1', source: 'Synthetic', papers: {
      'waiver.conditional_progress': { body: progress }, 'waiver.conditional_final': { body: final },
    } });
    refuses(await cli('documents.load_wording', { baseRevision: 1, requestId: 'bad-waiver', pack: waiverPack('{amout}', 'Synthetic final.') }), 'waiver_text_invalid');
    ok(await mcp('documents.load_wording', { baseRevision: 1, requestId: 'wording',
      pack: waiverPack('Progress for {invoiceNumber}: {amount}.', 'Final for {invoiceNumber}: {amount}.'),
    }));
    ok(await mcp('billing.update_settings', {
      ...settingsWrite, business: { name: 'Synthetic Building Company', signerName: 'Synthetic Signer', signerTitle: 'Sample Role' },
    }));

    ok(await cli('job.create', { jobId, customerName: 'Synthetic Customer A', siteLabel: 'Sample job site' }));
    const estimate = ok(await mcp('estimate.start', { jobId, baseRevision: 1, requestId: 'start-estimate' }));
    const priced = ok(await cli('estimate.set_quantity', { jobId, baseRevision: estimate.revision, requestId: 'price-doors', lineId: 'exterior-doors', quantity: 10 }));
    const rated = ok(await cli('estimate.set_tax_rate', { jobId, baseRevision: priced.revision, requestId: 'estimate-tax', taxRateBps: 825 }));
    const accepted = ok<Write & { book: DrawBook }>(await mcp('estimate.accept', {
      jobId, requestId: 'accept', estimateRevision: rated.revision, contingencyCents: 50_000,
      pricing: 'fixed_price', costPlus: { lineIds: ['materials'] },
    }));
    assert.deepEqual(accepted.book.lines.map(({ lineId, approvedCents, pricing }) => [lineId, approvedCents, pricing]), [
      ['materials', 23_815, 'cost_plus'], ['carpet', 0, 'fixed_price'], ['exterior-doors', 535_838, 'fixed_price'],
    ]);
    assert.equal(accepted.book.contingency.fundedCents, 50_000);
    let revision = ok<Write>(await cli('contract.record_signed', {
      jobId, baseRevision: accepted.revision, requestId: 'sign', signedBy: 'Synthetic Customer', signedOn: '2020-01-01',
    })).revision;
    const request = (requestId: string, fields: Record<string, unknown>) => ({ jobId, baseRevision: revision, requestId, ...fields });
    const write = async <T extends Write = Write>(call: Call, name: string, requestId: string, fields: Record<string, unknown>) => {
      const answer = ok<T>(await call(`draws.${name}`, request(requestId, fields)));
      revision = answer.revision;
      return answer;
    };
    const readDraft = async (drawId: string) => {
      const standing = await readDrawsStanding(jobId, appFetch);
      assert.equal(standing.kind, 'accepted');
      assert.equal(standing.state.revision, revision);
      return buildDraftPacketPreview(standing.state.book, drawId);
    };
    const readInvoice = async (invoiceId: string) => {
      const response = await billing.readInvoice(invoiceId);
      assert.ok(response.ok);
      return response.value;
    };
    const readPacket = async (drawId: string) => ok<{ data: DrawPacketSnapshot }>(await callDrawsOperation('draws.reprint_packet', { jobId, drawId }, appFetch)).data;
    const createDraw = async (drawId: string) => {
      await write(cli, 'create_draft', `create-${drawId}`, { drawId });
    };
    const amount = (call: Call, drawId: string, lineId: string, currentCents: number, id = `bill-${drawId}-${lineId}`) =>
      write(call, 'set_line_amount', id, { drawId, lineId, currentCents });
    const attachCost = async (billId: string, amountCents: number) => {
      await write(mcp, 'register_bill', `register-${billId}`, { source: 'synthetic_feed', bill: { billId, vendorLabel: 'Synthetic Supply', billNumber: billId, description: 'Materials', amountCents } });
      await write(cli, 'attach_bill', `attach-${billId}`, { billId, lineId: 'materials' });
    };
    const order = (changeOrderId: string, description: string, amountCents: number) => ({ changeOrder: { taxable: true, changeOrderId, description, amountCents } });
    const approve = (changeOrderId: string) => ({ changeOrderId, approvedBy: 'Synthetic Customer A', approvedOn: '2020-01-01' });

    refuses(await cli('draws.add_change_order', request('empty-order', order('co-1', 'Add a side door', 0))), 'change_order_amount_zero');
    const firstOrder = order('co-1', 'Add a side door', 100_000);
    await write(mcp, 'add_change_order', 'add-first-order', {
      changeOrder: { ...firstOrder.changeOrder, scheduleImpactDays: 0, scope: 'Training draft scope.' },
    });
    const firstApproval = { ...approve('co-1'), scheduleImpactDays: 1, scope: 'Fasten the synthetic jamb.' };
    const approval = request('approve-first-order', firstApproval);
    await write(cli, 'approve_change_order', 'approve-first-order', firstApproval);
    assert.equal(ok(await cli('draws.approve_change_order', approval)).replayed, true);
    refuses(await mcp('draws.update_change_order', request('locked-order-scope', { changeOrderId: 'co-1', changes: { scope: 'Try to alter it.' } })), 'change_order_not_draft');
    await attachCost('materials-one', 15_000);

    const first = 'progress';
    await createDraw(first);
    await write(cli, 'apply_percent_complete', 'doors-half', { drawId: first, lineId: 'exterior-doors', percentCompleteBps: 5000 });
    refuses(await mcp('draws.set_line_amount', request('cost-plus-first-over', { drawId: first, lineId: 'materials', currentCents: 17_862 })), 'line_ceiling_exceeded');
    await amount(cli, first, 'materials', 17_861);
    await amount(mcp, first, 'co-1', 60_000);
    await write(cli, 'add_contingency_row', 'contingency', { drawId: first, row: { taxable: true, rowId: 'overage', description: 'Synthetic extra work', amountCents: 12_000, attributedLineId: 'exterior-doors', costCode: null } });
    assert.equal((await readDraft(first)).totals.contractCents, 685_838);
    const progressInput = request('issue-progress', { drawId: first });
    const progressIssue = await write<Issue>(mcp, 'issue_draw', 'issue-progress', { drawId: first });
    const progress = await readInvoice(progressIssue.invoice.invoiceId);
    assert.deepEqual([progress.face.subtotalCents, progress.face.taxCents, progress.face.totalCents], [330_512, 27_268, 357_780]);
    assert.deepEqual(progress.face.lines.map((line) => [line.lineId, line.amountCents]), [
      ['exterior-doors', 247_500], ['materials', 16_500], ['co-1', 55_427], ['contingency:overage', 11_085],
    ]);
    assert.equal(progress.face.lines.reduce((total, line) => total + line.amountCents, 0), progress.face.subtotalCents);
    assert.equal(progress.face.waiver?.kind, 'conditional_progress');
    assert.equal(progress.face.waiver.amountCents, progress.face.totalCents);
    assert.equal(progress.face.waiver.body, 'Progress for INV-0001: $3,577.80.');
    assert.deepEqual(progress.face.packet, progressIssue.data.snapshot);
    const replay = ok<Issue>(await mcp('draws.issue_draw', progressInput));
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.invoice, progressIssue.invoice);

    await write(cli, 'add_change_order', 'add-second-order', order('co-2', 'Add a window', 50_000));
    await write(cli, 'update_change_order', 'edit-second-order', { changeOrderId: 'co-2', changes: { scope: 'Frame the training opening.' } });
    await write(mcp, 'approve_change_order', 'approve-second-order', { ...approve('co-2'), scheduleImpactDays: 2 });
    assert.deepEqual(await readPacket(first), progressIssue.data.snapshot);
    const changedSettings = await billing.readSettings();
    assert.ok(changedSettings.ok);
    ok(await cli('documents.load_wording', {
      baseRevision: 2, requestId: 'change-waivers',
      pack: waiverPack('Revised progress {amount}.', 'Revised final for {invoiceNumber}: {amount}.'),
    }));
    await write(mcp, 'rename_line', 'rename-doors', { lineId: 'exterior-doors', label: 'Renamed exterior doors' });
    await attachCost('materials-two', 6_000);
    assert.deepEqual(await readInvoice(progress.invoiceId), progress);

    const final = 'closeout';
    await createDraw(final);
    const nextDraft = await readDraft(final);
    assert.equal(nextDraft.totals.contractCents, 735_838);
    assert.equal(nextDraft.schema, 'draw-packet/v2');
    assert.deepEqual(nextDraft.changeOrders.map(({ number, remainingCents }) => [number, remainingCents]), [[1, 40_000], [2, 50_000]]);
    assert.deepEqual(nextDraft.changeOrders.map(({ scheduleImpactDays, scope }) => [scheduleImpactDays, scope]), [
      [1, 'Fasten the synthetic jamb.'], [2, 'Frame the training opening.'],
    ]);
    refuses(await cli('draws.set_line_amount', request('fixed-over', { drawId: final, lineId: 'exterior-doors', currentCents: 267_920 })), 'line_ceiling_exceeded');
    await amount(mcp, final, 'exterior-doors', 267_919);
    refuses(await mcp('draws.set_line_amount', request('cost-plus-final-over', { drawId: final, lineId: 'materials', currentCents: 7_146 })), 'line_ceiling_exceeded');
    await amount(cli, final, 'materials', 7_145);
    refuses(await cli('draws.set_line_amount', request('change-order-over', { drawId: final, lineId: 'co-1', currentCents: 40_001 })), 'line_ceiling_exceeded');
    await amount(mcp, final, 'co-1', 40_000);
    await amount(cli, final, 'co-2', 45_000);
    const firstMark = request('mark-final', { drawId: final, final: true });
    await write(mcp, 'mark_draw_final', 'mark-final', { drawId: final, final: true });
    assert.equal((await readDraft(final)).final, true);
    assert.equal(ok(await mcp('draws.mark_draw_final', firstMark)).replayed, true);
    await write(cli, 'mark_draw_final', 'unmark-final', { drawId: final, final: false });
    assert.equal((await readDraft(final)).final, undefined);
    await write(mcp, 'mark_draw_final', 'remark-final', { drawId: final, final: true });

    await write(cli, 'create_draft', 'other-draft', { drawId: 'other' });
    const other = refuses(await mcp('draws.issue_draw', request('other-open', { drawId: final })), 'final_other_drafts_open');
    assert.deepEqual(other?.drawIds, ['other']);
    await write(mcp, 'remove_draft', 'remove-other', { drawId: 'other' });
    const finalPreview = await readDraft(final);
    const finalIssue = await write<Issue>(cli, 'issue_draw', 'issue-final', { drawId: final });
    const closeout = await readInvoice(finalIssue.invoice.invoiceId);
    const packet = await readPacket(final);
    assert.ok(packet.final && verifyPacket(packet));
    assert.deepEqual(closeout.face.packet, packet);
    assert.deepEqual([packet.totals.subtotalCents, packet.totals.taxCents, closeout.face.totalCents], [332_622, 27_442, 360_064]);
    assert.equal(closeout.face.waiver?.kind, 'conditional_final');
    assert.equal(closeout.face.waiver.amountCents, closeout.face.totalCents);
    assert.equal(closeout.face.waiver.body, 'Revised final for INV-0002: $3,600.64.');
    assert.deepEqual(packet.totals.final, finalPreview.totals.final);
    assert.deepEqual(packet.totals.final, {
      'fixed-price': { approvedCents: 535_838, billedCents: 535_838, varianceCents: 0 },
      'cost-plus': { approvedCents: 23_815, billedCents: 25_006, varianceCents: 1_191 },
      'change-orders': { approvedCents: 150_000, billedCents: 145_000, varianceCents: -5_000 },
      contingency: { approvedCents: 50_000, billedCents: 12_000, varianceCents: -38_000 },
      contract: { approvedCents: 735_838, billedCents: 692_838, varianceCents: -43_000 },
      overall: { approvedCents: 759_653, billedCents: 717_844, varianceCents: -41_809 },
    });
    assert.equal(formatVariance(packet.totals.final!.overall.varianceCents), '−$418.09');
    assert.equal(formatVariance(packet.totals.final!['cost-plus'].varianceCents), '+$11.91');
    refuses(await mcp('draws.create_draft', request('after-final', { drawId: 'after' })), 'final_draw_issued');
    refuses(await cli('draws.void_change_order', request('void-billed', { changeOrderId: 'co-2', reason: 'Synthetic correction' })), 'change_order_billed');

    const invoice = ok<{ invoice: { revision: number } }>(await cli('billing.get_invoice', { invoiceId: closeout.invoiceId }));
    ok(await mcp('billing.void_invoice', { invoiceId: closeout.invoiceId, baseRevision: invoice.invoice.revision, requestId: 'void-final', reason: 'Synthetic correction' }));
    refuses(await cli('draws.create_draft', request('before-reopen', { drawId: 'after' })), 'final_draw_issued');
    await write(cli, 'reopen_draw', 'reopen-final', { drawId: final });
    assert.equal((await readDraft(final)).final, true);
    await amount(mcp, final, 'co-2', 40_000, 'correct-second-order');
    const replacementIssue = await write<Issue>(cli, 'issue_draw', 'reissue-final', { drawId: final });
    const replacement = await readInvoice(replacementIssue.invoice.invoiceId);
    assert.deepEqual([replacement.face.drawNumber, replacement.number, replacement.face.replacesNumber], [2, 'INV-0003', 'INV-0002']);
    assert.deepEqual([replacement.face.packet?.final, replacement.face.waiver?.kind, replacement.face.totalCents], [true, 'conditional_final', 355_064]);
    assert.equal(replacement.face.waiver?.body, 'Revised final for INV-0003: $3,550.64.');
    const voided = await readInvoice(closeout.invoiceId);
    assert.deepEqual([voided.status, voided.replacedByNumber, voided.face, voided.digest], ['void', 'INV-0003', closeout.face, closeout.digest]);
    assert.deepEqual(await readInvoice(progress.invoiceId), progress);

    await write(cli, 'add_change_order', 'add-paperwork', order('paperwork', 'Synthetic paperwork', 100));
    await write(mcp, 'update_change_order', 'amend-paperwork', { changeOrderId: 'paperwork', changes: { amountCents: 200 } });
    await write(cli, 'remove_change_order', 'discard-paperwork', { changeOrderId: 'paperwork' });
    await write(mcp, 'attach_change_order_document', 'attach-approval', {
      changeOrderId: 'co-1', documentBase64: Buffer.from('Synthetic approval').toString('base64'),
      document: { fileName: 'approval.txt', mediaType: 'text/plain' },
    });
    ok(await cli('draws.read_change_order_document', { jobId, changeOrderId: 'co-1' }));
    for (const operation of [
      'estimate.accept', 'draws.add_change_order', 'draws.update_change_order', 'draws.remove_change_order', 'draws.approve_change_order',
      'draws.void_change_order', 'draws.attach_change_order_document', 'draws.read_change_order_document', 'draws.mark_draw_final', 'billing.update_settings',
    ]) assert.ok(cliUsed.has(operation) || mcpUsed.has(operation), operation);
    assert.ok(cliUsed.has('draws.mark_draw_final') && mcpUsed.has('draws.mark_draw_final'));
  } finally {
    await client.close();
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});
