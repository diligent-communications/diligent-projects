import { wholeUnits } from '../src/estimate/compatibility-fixture.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { runCli } from './cli.ts';
import { callOperation } from './client.ts';
import { mcpStdioMessageLimit } from './mcp.ts';
import { trailingRequestId } from './mcp-stdio.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { estimateOperations, operations, type OperationAnswer } from '../server/operations.ts';
import { deriveDraft, readEstimateDraft, setQuantity, type EstimateDraft, type EstimateTemplate } from '../src/estimate/model.ts';
import { putProposalRow, removeProposalRow, setProposalPlans } from '../src/estimate/proposal.ts';
import { editProposalRow } from '../src/ui/estimate-sheet.ts';
import { readJobs } from '../src/jobs/list.ts';
import { createMemoryStore } from '../src/jobs/memory-store.ts';
import { customerFurnishedMovedText, customerFurnishedUnknown, customerFurnishedUnreadText, editCustomerFurnished, recordAfterApiRefresh, recordForOpenJob } from '../src/jobs/reconcile.ts';
import { keepBrowserCopy, keepTabCopy, saveStatusText, useOtherCopy, useOtherTab, withLocalSnapshot, type Actor, type JobSnapshot, type LocalRecord } from '../src/jobs/revision.ts';
import { flushJob, persistRecord, readSavedCustomerFurnished, refreshFromApi, removeSavedDocument, resetSyncForTests, useJobStorage } from '../src/jobs/sync.ts';
import { fetchPreviewPin } from '../src/ui/preview-pin.ts';
import { readPreviewPacket } from '../src/ui/preview-read.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const planPath = join(root, 'checks', 'fixtures', 'synthetic-plan.txt');
const planBytes = readFileSync(planPath);
const templateText = readFileSync(join(root, 'src', 'estimate', 'template.json'), 'utf8');
const template = JSON.parse(templateText) as EstimateTemplate;

type Call = (operation: string, input: Record<string, unknown>) => Promise<OperationAnswer>;

async function startApi() {
  const directory = mkdtempSync(join(tmpdir(), 'projects-agent-'));
  const store = createJobStore(directory);
  const server: Server = createServer((request, response) => {
    handleApi(store, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const api = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  return {
    api,
    store,
    async close() {
      server.close();
      await once(server, 'close');
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function runProjects(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], {
      cwd: root,
      env: { ...process.env, ...env },
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

function ok(answer: OperationAnswer): Record<string, unknown> {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Record<string, unknown>;
}

function refusedWith(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `${answer.operation} should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code);
}

function lineRow(estimate: Record<string, unknown>, lineId: string) {
  const row = (estimate.rows as Array<Record<string, unknown>>).find((item) => item.kind === 'line' && item.lineId === lineId);
  if (!row) assert.fail(`missing line ${lineId}`);
  return row as { helper: string; calculation: string; projection: Record<string, number | string | null> };
}

/** What the app shows on Preview for a saved revision: its own GET of the job, a synced record, and its own pin. */
async function appPreview(api: string, jobId: string) {
  const response = await fetch(`${api}/api/jobs/${jobId}`);
  const job = await response.json() as { revision: number; snapshot: JobSnapshot };
  const record: LocalRecord = {
    snapshot: job.snapshot,
    baseRevision: job.revision,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: true,
    browserSaveError: false,
  };
  const pin = await fetchPreviewPin(record, job.revision, () => true, (path, init) => fetch(new URL(String(path), api), init));
  assert.equal(pin.kind, 'ready');
  return { job, packet: pin.record.pinnedPreview?.packet };
}

function appJobs(api: string) {
  return readJobs((path, init) => fetch(new URL(String(path), api), init));
}

/**
 * The synthetic Estimate job, run the same way through any agent route. `attach` sends the plan the way that route
 * sends files. Returns the operations it used, for the coverage check.
 */
async function syntheticJob(call: Call, jobId: string, label: string, attach: (input: Record<string, unknown>) => Promise<OperationAnswer>) {
  const used = new Set<string>();
  const run: Call = async (operation, input) => {
    used.add(operation);
    return call(operation, input);
  };
  const expectedActor: Actor = { kind: 'agent', label };

  // 1. Create the job and update customer details.
  assert.equal(ok(await run('job.create', { jobId, customerName: 'Synthetic Customer', customerPhone: '555-0100', siteLabel: '100 Synthetic Street' })).revision, 1);
  const details = ok(await run('job.update_details', {
    jobId, baseRevision: 1, requestId: `${jobId}-details`, customerPhone: '555-0199',
    customerEmail: 'customer@example.test', notes: 'Synthetic note for the project team',
  }));
  assert.equal(details.revision, 2);
  const detailsRead = ok(await call('job.read', { jobId })).snapshot as JobSnapshot;
  assert.equal(detailsRead.customerEmail, 'customer@example.test');
  assert.equal(detailsRead.notes, 'Synthetic note for the project team');

  // 2. Attach the synthetic plan and read it back byte for byte.
  used.add('document.attach');
  const attachInput = { jobId, baseRevision: 2, requestId: `${jobId}-plan`, mediaType: 'text/plain' };
  const attached = ok(await attach(attachInput));
  assert.equal(attached.revision, 3);
  const documentId = (attached.snapshot as JobSnapshot).documents[0]?.id ?? '';
  assert.equal((attached.snapshot as JobSnapshot).documents[0]?.name, 'synthetic-plan.txt');
  const document = ok(await run('document.read', { jobId, documentId }));
  assert.equal(Buffer.from(document.bytesBase64 as string, 'base64').equals(planBytes), true);
  assert.equal(document.sha256Verified, true);

  // 3. Start from the reusable template without changing it.
  const templateBefore = ok(await run('template.read', {}));
  assert.deepEqual(templateBefore, template);
  assert.equal(ok(await run('estimate.start', { jobId, baseRevision: 3, requestId: `${jobId}-start` })).revision, 4);
  assert.deepEqual(ok(await run('template.read', { templateId: 'rough-bid-starter' })), templateBefore);
  assert.equal(readFileSync(join(root, 'src', 'estimate', 'template.json'), 'utf8'), templateText);

  // 4. Edit quantities, inspect the helper, override, recalculate and reconnect.
  const incomplete = ok(await run('estimate.read', { jobId }));
  assert.deepEqual((incomplete.items as Array<{ itemId: string }>).find((item) => item.itemId === 'flooring-and-doors'), {
    itemId: 'flooring-and-doors', categoryId: 'flooring', code: '0910', name: 'Flooring and doors', grouped: false, allowance: false,
    lineIds: ['carpet', 'exterior-doors'], costCents: null, markupCents: null, chargeCents: null, incompleteCount: 1, overriddenCount: 0, taxableLineCount: 2, amounts: { afterMarkupCents: 0, taxCents: 0, totalCents: 0 },
  });
  assert.equal((incomplete.categories as Array<{ categoryId: string; chargeCents: number }>).find((category) => category.categoryId === 'flooring')?.chargeCents, 0);
  ok(await run('estimate.set_quantity', { jobId, baseRevision: 4, requestId: `${jobId}-doors`, lineId: 'exterior-doors', quantity: 2 }));
  let estimate = ok(await run('estimate.read', { jobId }));
  assert.equal(lineRow(estimate, 'exterior-doors').calculation, '2 × $450.00 = $900.00. Cost used $900.00, plus 10% markup = $990.00 charge.');
  assert.equal((estimate.total as { formatted: string }).formatted, '$1,210.00');
  assert.deepEqual((estimate.items as Array<{ itemId: string }>).find((item) => item.itemId === 'flooring-and-doors'), {
    itemId: 'flooring-and-doors', categoryId: 'flooring', code: '0910', name: 'Flooring and doors', grouped: false, allowance: false,
    lineIds: ['carpet', 'exterior-doors'], costCents: 90000, markupCents: 9000, chargeCents: 99000, incompleteCount: 0, overriddenCount: 0, taxableLineCount: 2,
    amounts: { afterMarkupCents: 99000, taxCents: 0, totalCents: 99000 },
  });
  assert.equal((estimate.categories as Array<{ categoryId: string; chargeCents: number }>).find((category) => category.categoryId === 'flooring')?.chargeCents, 99000);
  ok(await run('estimate.set_manual_cost', { jobId, baseRevision: 5, requestId: `${jobId}-manual`, lineId: 'materials', manualCostCents: 25000 }));
  ok(await run('estimate.set_quantity', { jobId, baseRevision: 6, requestId: `${jobId}-materials`, lineId: 'materials', quantity: 15 }));
  estimate = ok(await run('estimate.read', { jobId }));
  assert.equal(lineRow(estimate, 'materials').helper, 'disconnected');
  assert.equal(lineRow(estimate, 'materials').projection.usedCostCents, 25000);
  assert.equal(lineRow(estimate, 'materials').projection.proposedCostCents, 30000);
  const reconnectInput = { jobId, baseRevision: 7, requestId: `${jobId}-reconnect`, lineId: 'materials' };
  const reconnected = ok(await run('estimate.reconnect', reconnectInput));
  assert.equal(reconnected.revision, 8);
  estimate = ok(await run('estimate.read', { jobId }));
  assert.equal(lineRow(estimate, 'materials').helper, 'connected');
  assert.equal(lineRow(estimate, 'materials').projection.usedCostCents, 30000);

  // 6. A stale write is refused without touching the saved job; a retry replays; a reused request ID is refused.
  const saved = ok(await run('job.read', { jobId }));
  refusedWith(await run('estimate.set_quantity', { jobId, baseRevision: 7, requestId: `${jobId}-stale`, lineId: 'carpet', quantity: 3 }), 'stale_base_revision');
  const replay = ok(await run('estimate.reconnect', reconnectInput));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 8);
  assert.deepEqual(replay.snapshot, reconnected.snapshot);
  refusedWith(await run('estimate.rename_line', { jobId, baseRevision: 8, requestId: `${jobId}-unknown-rename`, lineId: 'missing-line', name: 'Synthetic rename' }), 'unknown_line');
  const attachReplay = ok(await attach(attachInput));
  assert.equal(attachReplay.replayed, true);
  refusedWith(await run('estimate.reconnect', { ...reconnectInput, lineId: 'carpet' }), 'request_id_reused');
  assert.deepEqual(ok(await run('job.read', { jobId })), saved);
  assert.equal((saved.snapshot as JobSnapshot).documents.length, 1);

  // Remove a second document and save a whole snapshot, as the app's sync does.
  ok(await run('document.attach', { jobId, baseRevision: 8, requestId: `${jobId}-extra`, name: 'extra.txt', bytesBase64: Buffer.from('extra').toString('base64') }));
  ok(await run('document.remove', { jobId, baseRevision: 9, requestId: `${jobId}-remove`, documentId: `doc-${jobId}-extra` }));
  const current = ok(await run('job.read', { jobId })).snapshot as JobSnapshot;
  assert.equal(current.documents.length, 1);
  const siteSave = ok(await run('job.update_details', { jobId, baseRevision: 10, requestId: `${jobId}-site`, siteLabel: '101 Synthetic Street' }));
  assert.equal(siteSave.revision, 11);

  // 5. Every revision names this agent.
  const job = ok(await run('job.read', { jobId }));
  assert.deepEqual(job.createdBy, expectedActor);
  const history = job.history as Array<{ revision: number; actor: Actor }>;
  assert.deepEqual(history.map((entry) => entry.revision), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  for (const entry of history) assert.deepEqual(entry.actor, expectedActor);
  const revision4 = ok(await run('revision.read', { jobId, revision: 4 }));
  assert.deepEqual(revision4.savedBy, expectedActor);
  assert.equal((revision4.snapshot as JobSnapshot).draft?.lines.length, 3);

  // 7. The preview of the saved revision.
  const preview = ok(await run('preview.read', { jobId }));
  assert.equal(preview.revision, 11);
  const earlier = ok(await run('preview.read', { jobId, revision: 8 }));
  assert.equal(earlier.revision, 8);
  return { used, preview, earlier };
}

async function syntheticProposal(call: Call, api: string, jobId: string, used: Set<string>) {
  const initial = await appPreview(api, jobId);
  const documentId = initial.job.snapshot.documents[0]?.id;
  assert.ok(documentId);
  let baseRevision = initial.job.revision;
  async function edit(operation: string, fields: Record<string, unknown>) {
    const answer = ok(await call(operation, { jobId, baseRevision, requestId: `proposal-${baseRevision}`, ...fields }));
    assert.equal(answer.revision, baseRevision + 1);
    used.add(operation);
    baseRevision++;
  }

  await edit('estimate.set_owner_item', { lineId: 'materials', ownerSupplied: true });
  const ownerMarked = await appPreview(api, jobId);
  assert.equal(ownerMarked.job.snapshot.draft?.lines.find(({ lineId }) => lineId === 'materials')?.ownerSupplied, true);
  assert.equal(ownerMarked.packet?.ownerPaid.some(({ id }) => id === 'estimate:materials'), true);
  await edit('estimate.set_owner_item', { lineId: 'materials', ownerSupplied: false });

  await edit('proposal.set_overview', { overview: 'Synthetic renovation overview.' });
  await edit('estimate.put_item', { itemId: 'framing', specification: 'Fit the synthetic frame.', allowance: true });
  await edit('proposal.put_row', { list: 'specifications', rowId: 'finish', text: 'Use the listed finish.' });
  await edit('proposal.put_row', { list: 'owner_paid', rowId: 'permit', text: 'Building permit', costCents: 50000 });
  await edit('proposal.put_row', { list: 'owner_paid', rowId: 'other-permit', text: 'Street use permit' });
  await edit('proposal.put_row', { list: 'exclusions', rowId: 'landscape', text: 'Landscaping', costCents: null });
  await edit('proposal.put_row', { list: 'exclusions', rowId: 'guards', text: 'Gutter guards', costCents: 15000 });
  await edit('proposal.put_row', { list: 'owner_obligations', rowId: 'access', text: 'Provide site access.' });
  await edit('proposal.put_row', { list: 'exclusions', rowId: 'temporary', text: 'Temporary row' });
  await edit('proposal.remove_row', { list: 'exclusions', rowId: 'temporary' });
  await edit('proposal.set_schedule_template', { scheduleTemplateId: 'house-build-starter' });
  await edit('proposal.set_plans', { plans: { documentIds: [documentId] } });

  const estimate = ok(await call('estimate.read', { jobId }));
  assert.deepEqual(estimate.proposal, {
    overview: 'Synthetic renovation overview.',
    specifications: [{ id: 'finish', text: 'Use the listed finish.' }],
    ownerPaid: [
      { id: 'permit', text: 'Building permit', costCents: 50000 },
      { id: 'other-permit', text: 'Street use permit', costCents: null },
    ],
    exclusions: [
      { id: 'landscape', text: 'Landscaping', costCents: null },
      { id: 'guards', text: 'Gutter guards', costCents: 15000 },
    ],
    customerFurnished: [],
    ownerObligations: [{ id: 'access', text: 'Provide site access.' }],
    scheduleTemplateId: 'house-build-starter',
    planDocumentIds: [documentId],
  });
  const saved = await appPreview(api, jobId);
  assert.equal(saved.job.revision, baseRevision);
  assert.deepEqual(saved.job.snapshot.draft?.proposal, estimate.proposal);
  assert.deepEqual(saved.job.snapshot.draft?.lines, initial.job.snapshot.draft?.lines);
  assert.equal(saved.packet?.contractorChargeCents, initial.packet?.contractorChargeCents);
  const preview = ok(await call('preview.read', { jobId, revision: baseRevision }));
  assert.deepEqual(preview.packet, saved.packet);
  assert.equal(saved.packet?.schema, 'estimate-packet/v2');
  assert.equal(saved.packet?.overview, 'Synthetic renovation overview.');
  assert.equal(saved.packet?.categories?.flatMap(({ items }) => items).find(({ itemId }) => itemId === 'framing')?.specification, 'Fit the synthetic frame.');
  assert.equal(saved.packet?.categories?.flatMap(({ items }) => items).find(({ itemId }) => itemId === 'framing')?.allowance, true);
  assert.deepEqual(saved.packet?.allowances, [{
    itemId: 'framing', categoryId: 'rough-carpentry', categoryCode: '0600', categoryName: 'Rough carpentry',
    code: '0610', name: 'Framing', specification: 'Fit the synthetic frame.', budgetCents: null, incomplete: true,
  }]);
  assert.equal((estimate.items as Array<{ itemId: string; allowance: boolean }>).find(({ itemId }) => itemId === 'framing')?.allowance, true);
  assert.equal((estimate.items as Array<{ itemId: string; allowance: boolean }>).find(({ itemId }) => itemId === 'flooring-and-doors')?.allowance, false);
  assert.equal(saved.packet?.contractorChargeCents, 132000);
  assert.equal(saved.packet?.ownerPaidKnownCents, 50000);
  assert.equal(saved.packet?.ownerPaidUnknownCount, 1);
  assert.deepEqual(saved.packet?.exclusions, (estimate.proposal as { exclusions: unknown }).exclusions);
  assert.equal(saved.packet?.schedule?.phases.length, 4);
  assert.deepEqual(saved.packet?.plans, [{ id: documentId, name: 'synthetic-plan.txt', sha256: createHash('sha256').update(planBytes).digest('hex') }]);
}

async function syntheticEstimateEdits(call: Call, api: string, jobId: string, label: string, used: Set<string>) {
  let baseRevision = Number(ok(await call('job.read', { jobId })).revision);
  async function edit(name: string, fields: Record<string, unknown>) {
    const operation = `estimate.${name}`;
    const input = { jobId, baseRevision, requestId: `edit-${baseRevision}`, ...fields };
    const result = ok(await call(operation, input));
    assert.equal(result.revision, baseRevision + 1);
    assert.deepEqual((result.history as { actor: Actor }).actor, { kind: 'agent', label });
    baseRevision += 1;
    used.add(operation);
    return input;
  }

  // A whole working Estimate for another job in one write: revision 1, only the sent rows, and a replay writes nothing.
  // It carries an allowance budget held by its allowance line, a customer-furnished item and an exclusion.
  const imported = {
    jobId: `${jobId}-IMPORT`, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street',
    estimate: {
      defaultMarkupBps: 1000, taxRateBps: null,
      categories: [{ categoryId: 'imported', code: '0100', name: 'Imported scope' }],
      items: [
        { itemId: 'imported', categoryId: 'imported', code: '0110', name: 'Imported item', allowance: true,
          allowanceBudget: { lineId: 'imported-budget', quantityThousandths: 1000, unit: 'EA', unitCostCents: 2500 } },
        { itemId: 'furnished', categoryId: 'imported', code: '0120', name: 'Customer supplied item', customerFurnished: true },
      ],
      lines: [
        { lineId: 'imported-budget', itemId: 'imported', name: 'Allowance budget', unit: 'EA', quantityThousandths: 1000, unitCostCents: 2500, markupBps: null, taxable: true, allowance: true },
        { lineId: 'furnished-1', itemId: 'furnished', name: 'Supplied by customer', unit: 'EA', quantityThousandths: 3000, unitCostCents: 0, markupBps: null, taxable: true },
      ],
      exclusions: [{ rowId: 'imported-exclusion', text: 'Synthetic exclusion' }],
    },
  };
  const importedJob = ok(await call('estimate.import', imported));
  assert.deepEqual([importedJob.revision, importedJob.replayed], [1, false]);
  const importedDraft = (importedJob.snapshot as JobSnapshot).draft!;
  assert.deepEqual(importedDraft.items, [
    { ...imported.estimate.items[0], allowanceBudget: { lineId: 'imported-budget' } },
    imported.estimate.items[1],
  ]);
  assert.deepEqual(importedDraft.proposal?.exclusions, [{ id: 'imported-exclusion', text: 'Synthetic exclusion', costCents: null }]);
  const importedRead = ok(await call('estimate.read', { jobId: imported.jobId }));
  assert.deepEqual((importedRead.items as Array<Record<string, unknown>>)[0]!.allowanceBudget, imported.estimate.items[0]!.allowanceBudget);
  assert.equal(ok(await call('estimate.import', imported)).replayed, true);
  assert.equal(ok(await call('job.read', { jobId: imported.jobId })).revision, 1);
  refusedWith(await call('estimate.put_line', { jobId: imported.jobId, baseRevision: 1, requestId: 'price-furnished', lineId: 'furnished-1', unitCostCents: 100 }), 'imported_scope_conflict');
  used.add('estimate.import');
  const warranty = { jobId: imported.jobId, baseRevision: 1, requestId: 'imported-warranty', warranty: true };
  assert.deepEqual(ok(await call('job.set_warranty', warranty)).warranty, { startDate: null });
  assert.equal(ok(await call('job.set_warranty', warranty)).replayed, true);
  used.add('job.set_warranty');

  const category = await edit('put_category', { categoryId: 'sample', code: '1200', name: 'Sample scope' });
  assert.equal(ok(await call('estimate.put_category', category)).replayed, true);
  refusedWith(await call('estimate.put_category', { ...category, name: 'Changed request' }), 'request_id_reused');
  refusedWith(await call('estimate.rename_category', { jobId, baseRevision: category.baseRevision, requestId: 'stale-rename', categoryId: 'sample', name: 'Stale' }), 'stale_base_revision');
  await edit('put_item', { itemId: 'sample', categoryId: 'sample', code: '1210', name: 'First item' });
  await edit('put_item', { itemId: 'second', categoryId: 'sample', name: 'Second item' });
  await edit('put_line', { lineId: 'sample', itemId: 'sample', name: 'Decimal sample', unit: 'ft', unitCostCents: 800, taxable: false });
  await edit('put_line', { lineId: 'second', itemId: 'second', name: 'Disposable line', unitCostCents: 1, quantityThousandths: 2500, markupBps: 0 });
  await edit('put_line', { lineId: 'third', itemId: 'second', name: 'Disposable with item' });
  await edit('set_quantity', { lineId: 'sample', quantityThousandths: 12500 });
  await edit('set_default_markup', { markupBps: 1500 });
  await edit('rename_category', { categoryId: 'sample', name: 'Renamed scope' });
  await edit('rename_item', { itemId: 'sample', name: 'Renamed item' });
  await edit('move_category', { categoryId: 'sample', beforeCategoryId: 'rough-carpentry' });
  await edit('move_item', { itemId: 'sample', categoryId: 'flooring', beforeItemId: 'flooring-and-doors' });
  let estimate = ok(await call('estimate.read', { jobId }));
  assert.equal((estimate.categories as Array<{ categoryId: string }>)[0]?.categoryId, 'sample');
  assert.equal((estimate.items as Array<{ itemId: string; categoryId: string }>).find(({ itemId }) => itemId === 'sample')?.categoryId, 'flooring');
  const moved = (estimate.rows as Array<Record<string, unknown>>).find(({ lineId }) => lineId === 'sample');
  assert.deepEqual([moved?.categoryId, moved?.quantityThousandths, moved?.markupBps, moved?.markupSource], ['flooring', 12500, 1500, 'default']);
  assert.equal(Object.hasOwn(moved!, 'quantity'), false);
  assert.equal(lineRow(estimate, 'sample').projection.chargeBeforeTaxCents, 11500);
  assert.match(lineRow(estimate, 'sample').calculation, /^12\.5 × \$8\.00 = \$100\.00/);

  await edit('move_line', { lineId: 'sample', itemId: 'framing', beforeLineId: 'materials' });
  await edit('remove_line', { lineId: 'second' });
  await edit('remove_item', { itemId: 'second' });
  await edit('remove_item', { itemId: 'sample' });
  await edit('remove_category', { categoryId: 'sample' });
  const rate = await edit('set_tax_rate', { taxRateBps: 840 });
  assert.equal(ok(await call('estimate.set_tax_rate', rate)).replayed, true);
  const tick = await edit('set_taxable', { lineIds: ['materials', 'carpet'], taxable: false });
  assert.equal(ok(await call('estimate.set_taxable', tick)).replayed, true);
  refusedWith(await call('estimate.set_taxable', { ...tick, baseRevision, requestId: 'unknown-tax-line', lineIds: ['materials', 'absent'], taxable: true }), 'unknown_line');
  refusedWith(await call('estimate.set_tax_rate', { ...rate, baseRevision, requestId: 'bad-tax-rate', taxRateBps: 10_001 }), 'tax_rate_out_of_range');
  estimate = ok(await call('estimate.read', { jobId }));
  assert.deepEqual((estimate.items as Array<{ itemId: string; lineIds: string[] }>).find(({ itemId }) => itemId === 'framing')?.lineIds, ['sample', 'materials']);
  assert.ok(!(estimate.categories as Array<{ categoryId: string }>).some(({ categoryId }) => categoryId === 'sample'));
  assert.ok(!(estimate.rows as Array<{ lineId?: string }>).some(({ lineId }) => lineId === 'second' || lineId === 'third'));
  const app = await appPreview(api, jobId);
  assert.equal(app.job.revision, baseRevision);
  assert.equal(app.job.snapshot.draft?.defaultMarkupBps, 1500);
  assert.deepEqual(app.job.snapshot.draft?.lines.find(({ lineId }) => lineId === 'sample')?.itemId, 'framing');
  assert.equal(app.packet?.lines.find(({ id }) => id === 'sample')?.quantity, 12.5);
  assert.equal(app.packet?.lines.find(({ id }) => id === 'sample')?.taxable, false, 'put_line preserves an explicitly unticked line');
  assert.equal(app.packet?.lines.find(({ id }) => id === 'materials')?.taxable, false);
  assert.equal(app.packet?.taxRateBps, 840);
  assert.deepEqual(app.packet?.amounts, { costCents: 130_000, afterMarkupCents: 143_500, taxCents: 8_316, totalCents: 151_816 });
  assert.deepEqual(app.packet?.amounts, estimate.amounts);
  const doors = app.packet?.lines.find(({ id }) => id === 'exterior-doors');
  assert.deepEqual([doors?.chargeCents, doors?.taxCents, doors?.totalCents], [99_000, 8_316, 107_316]);
  assert.equal((estimate.total as { incompleteCount: number }).incompleteCount, 0);

  ok(await call('schedule.start', { jobId, requestId: 'start-schedule', anchorDate: '2040-06-04' }));
  ok(await call('estimate.accept', { jobId, requestId: 'accept-dated', estimateRevision: baseRevision }));
  const accepted = await readPreviewPacket(jobId, baseRevision, (path, init) => fetch(new URL(String(path), api), init));
  assert.ok(accepted?.digest);
  assert.equal(accepted.datedSchedule?.[0]?.tasks[0]?.start, '2040-06-04');
  assert.deepEqual(accepted.amounts, app.packet?.amounts);
  assert.deepEqual(accepted.allowances, [{
    itemId: 'framing', categoryId: 'rough-carpentry', categoryCode: '0600', categoryName: 'Rough carpentry',
    code: '0610', name: 'Framing', specification: 'Fit the synthetic frame.', budgetCents: 44_500, incomplete: false,
  }]);
  ok(await call('schedule.anchor.set', { jobId, baseRevision: 1, requestId: 'move-live-schedule', anchorDate: '2040-07-02' }));
  assert.deepEqual(ok(await call('preview.read', { jobId, revision: baseRevision })).packet, accepted);
}

test('an agent runs the synthetic Estimate job through the CLI, and its preview is the app\'s', async () => {
  const api = await startApi();
  try {
    // PROJECTS_ACTOR_KIND is not an option: every write below must still be recorded as an agent.
    const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent', PROJECTS_ACTOR_KIND: 'person' };
    const call: Call = async (operation, input) => {
      const args = operation === 'estimate.set_taxable' || operation === 'estimate.set_tax_rate'
        ? Object.entries(input).flatMap(([name, value]) => [`--${name}`, Array.isArray(value) ? JSON.stringify(value) : String(value)])
        : ['--input', JSON.stringify(input)];
      const result = await runProjects([operation, ...args], env);
      const answer = JSON.parse(result.stdout) as OperationAnswer;
      assert.equal(result.code, answer.ok ? 0 : 1);
      return answer;
    };
    const attach = async (input: Record<string, unknown>) => {
      // Flags rather than --input, and the plan read from disk with --file.
      const result = await runProjects([
        'document.attach', '--jobId', String(input.jobId), '--baseRevision', String(input.baseRevision),
        '--requestId', String(input.requestId), '--mediaType', String(input.mediaType), '--file', planPath,
      ], env);
      return JSON.parse(result.stdout) as OperationAnswer;
    };
    const { used, preview, earlier } = await syntheticJob(call, 'SYN-JOB-CLI', 'Synthetic CLI agent', attach);
    const newId = 'SYN-CLI-SECOND';
    ok(await call('job.create', { jobId: newId, customerName: 'Sample CLI Customer', siteLabel: '2 Synthetic Lane' }));
    const listed = ok(await call('job.list', {})).jobs;
    assert.deepEqual(listed, [
      { jobId: 'SYN-JOB-CLI', customerName: 'Synthetic Customer', siteLabel: '101 Synthetic Street', stage: 'prospect' },
      { jobId: newId, customerName: 'Sample CLI Customer', siteLabel: '2 Synthetic Lane', stage: 'prospect' },
    ]);
    assert.deepEqual(await appJobs(api.api), listed);

    const app = await appPreview(api.api, 'SYN-JOB-CLI');
    assert.equal(app.job.revision, 11);
    assert.deepEqual(preview.packet, app.packet);
    assert.deepEqual(ok(await call('revision.read', { jobId: 'SYN-JOB-CLI', revision: 11 })).snapshot, app.job.snapshot);
    assert.equal((earlier.packet as { revision: number }).revision, 8);

    // A person's edit in the app moves the job; the agent's write on the older revision is refused and the person's edit stays.
    const edited = { ...app.job.snapshot, customerName: 'Synthetic Customer Two' };
    const personSave = await fetch(`${api.api}/api/jobs/SYN-JOB-CLI/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ opId: 'op-app-edit', baseRevision: 11, snapshot: edited }),
    });
    assert.equal(personSave.status, 200);
    refusedWith(await call('job.update_details', { jobId: 'SYN-JOB-CLI', baseRevision: 11, requestId: 'late-agent-edit', customerName: 'Agent Name' }), 'stale_base_revision');
    const after = ok(await call('job.read', { jobId: 'SYN-JOB-CLI' }));
    assert.equal(after.revision, 12);
    assert.equal((after.snapshot as JobSnapshot).customerName, 'Synthetic Customer Two');
    const last = (after.history as Array<{ revision: number; requestId: string; actor: Actor; operation: string }>).at(-1);
    assert.equal(last?.revision, 12);
    assert.equal(last?.requestId, 'op-app-edit');
    assert.deepEqual(last?.actor, { kind: 'person' });
    assert.equal(last?.operation, 'app.sync_snapshot');

    // Usage errors never reach the API: unknown inputs, a fractional quantity, and a non-loopback address.
    const unknownFlag = await runProjects(['job.read', '--jobId', 'SYN-JOB-CLI', '--nope', '1'], env);
    assert.equal(unknownFlag.code, 2);
    const fraction = await runProjects(['estimate.set_quantity', '--jobId', 'SYN-JOB-CLI', '--baseRevision', '12', '--lineId', 'carpet', '--quantity', '1.5'], env);
    assert.equal(fraction.code, 2);
    const foreign = await runProjects(['job.read', '--jobId', 'SYN-JOB-CLI', '--api', 'http://example.invalid:5199'], env);
    assert.equal(foreign.code, 2);
    assert.equal(ok(await call('job.read', { jobId: 'SYN-JOB-CLI' })).revision, 12);
    const missingBase = await runProjects(['estimate.set_quantity', '--jobId', 'SYN-JOB-CLI', '--lineId', 'carpet', '--quantity', '0'], env);
    assert.equal(missingBase.code, 1);
    assert.equal((JSON.parse(missingBase.stdout) as { error: { code: string } }).error.code, 'base_revision_required');

    // The CLI cannot record a write as a person.
    const asPerson = await runProjects(['job.update_details', '--jobId', 'SYN-JOB-CLI', '--baseRevision', '12', '--customerPhone', '555-0111', '--actor-kind', 'person'], env);
    assert.equal(asPerson.code, 2);
    assert.equal(ok(await call('job.read', { jobId: 'SYN-JOB-CLI' })).revision, 12);
    const agentWrite = ok(await call('job.update_details', { jobId: 'SYN-JOB-CLI', baseRevision: 12, requestId: 'cli-agent-write', customerPhone: '555-0111' }));
    assert.deepEqual((agentWrite.history as { actor: Actor }).actor, { kind: 'agent', label: 'Synthetic CLI agent' });

    // A file over 8 MB gets the structured size refusal before it is sent, not "the API did not answer".
    const scratch = mkdtempSync(join(tmpdir(), 'projects-cli-'));
    try {
      const bigPath = join(scratch, 'too-big.bin');
      writeFileSync(bigPath, Buffer.alloc(9 * 1024 * 1024, 1));
      const tooBig = await runProjects(['document.attach', '--jobId', 'SYN-JOB-CLI', '--baseRevision', '13', '--file', bigPath], env);
      assert.equal(tooBig.code, 1);
      assert.equal((JSON.parse(tooBig.stdout) as { error: { code: string } }).error.code, 'document_too_large');
      assert.equal(ok(await call('job.read', { jobId: 'SYN-JOB-CLI' })).revision, 13);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }

    const help = await runProjects(['help'], env);
    assert.equal(help.code, 0);
    for (const operation of operations) assert.match(help.stdout, new RegExp(operation.name.replace('.', '\\.')));
    const catalog = JSON.parse((await runProjects(['catalog'], env)).stdout) as { operations: Array<{ name: string }> };
    assert.equal(catalog.operations.length, operations.length);
    await syntheticProposal(call, api.api, 'SYN-JOB-CLI', used);
    await syntheticEstimateEdits(call, api.api, 'SYN-JOB-CLI', 'Synthetic CLI agent', used);
    assert.deepEqual([...used].sort(), estimateOperations.map((operation) => operation.name).sort());
  } finally {
    await api.close();
  }
});

test('an agent runs the synthetic Estimate job through the MCP server, and its preview is the app\'s', async () => {
  const api = await startApi();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api.api, '--actor-label', 'Synthetic MCP agent'],
    cwd: root,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'synthetic-test-client', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), operations.map((operation) => operation.tool).sort());
    for (const tool of tools) {
      const operation = operations.find((item) => item.tool === tool.name);
      assert.equal(tool.annotations?.readOnlyHint, operation?.access === 'read');
      if (tool.name.startsWith('contract_')) {
        assert.equal(tool.annotations?.destructiveHint, tool.name === 'contract_void_signing', tool.name);
        assert.equal(tool.annotations?.idempotentHint, true, tool.name);
      }
      if (tool.name.startsWith('device_edits_')) {
        assert.equal(tool.annotations?.destructiveHint, tool.name === 'device_edits_act', tool.name);
        assert.equal(tool.annotations?.idempotentHint, true, tool.name);
      }
      assert.equal((tool.inputSchema as { additionalProperties?: boolean }).additionalProperties, operation?.name === 'estimate.accept', tool.name);
    }
    const call: Call = async (operation, input) => {
      const tool = operations.find((item) => item.name === operation)?.tool ?? operation;
      const result = await client.callTool({ name: tool, arguments: input });
      const answer = result.structuredContent as OperationAnswer;
      assert.equal(result.isError === true, !answer.ok);
      assert.deepEqual(JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '{}'), answer);
      return answer;
    };
    const attach = (input: Record<string, unknown>) => call('document.attach', { ...input, name: 'synthetic-plan.txt', bytesBase64: planBytes.toString('base64') });
    const { used, preview } = await syntheticJob(call, 'SYN-JOB-MCP', 'Synthetic MCP agent', attach);
    const newId = 'SYN-MCP-SECOND';
    ok(await call('job.create', { jobId: newId, customerName: 'Sample MCP Customer', siteLabel: '3 Synthetic Lane' }));
    const listed = ok(await call('job.list', {})).jobs;
    assert.deepEqual(listed, [
      { jobId: 'SYN-JOB-MCP', customerName: 'Synthetic Customer', siteLabel: '101 Synthetic Street', stage: 'prospect' },
      { jobId: newId, customerName: 'Sample MCP Customer', siteLabel: '3 Synthetic Lane', stage: 'prospect' },
    ]);
    assert.deepEqual(await appJobs(api.api), listed);

    const app = await appPreview(api.api, 'SYN-JOB-MCP');
    assert.deepEqual(preview.packet, app.packet);

    refusedWith(await call('estimate.set_quantity', { jobId: 'SYN-JOB-MCP', baseRevision: 11, requestId: 'mcp-text-qty', lineId: 'carpet', quantity: '2' }), 'invalid_input');
    const unknown = await client.callTool({ name: 'no_such_tool', arguments: {} });
    assert.equal(unknown.isError, true);
    await syntheticProposal(call, api.api, 'SYN-JOB-MCP', used);
    await syntheticEstimateEdits(call, api.api, 'SYN-JOB-MCP', 'Synthetic MCP agent', used);
    assert.deepEqual([...used].sort(), estimateOperations.map((operation) => operation.name).sort());
  } finally {
    await client.close();
    await api.close();
  }
});

test('the CLI shows its generated requestId when the API does not answer, so the write can be checked and retried', async () => {
  const closed = createServer();
  closed.listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const address = closed.address();
  const api = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  closed.close();
  await once(closed, 'close');
  const result = await runProjects(['job.update_details', '--jobId', 'SYN-JOB-DOWN', '--baseRevision', '1', '--customerPhone', '555-0100'], { PROJECTS_API: api });
  assert.equal(result.code, 1);
  const answer = JSON.parse(result.stdout) as { ok: boolean; error: { code: string; message: string; details?: { requestId?: string } } };
  assert.equal(answer.error.code, 'api_unreachable');
  assert.match(answer.error.details?.requestId ?? '', /^req-[0-9a-f-]{36}$/);
  assert.match(answer.error.message, /same requestId/);
  const given = await runProjects(['job.update_details', '--jobId', 'SYN-JOB-DOWN', '--baseRevision', '1', '--requestId', 'req-mine', '--customerPhone', '555-0100'], { PROJECTS_API: api });
  assert.equal((JSON.parse(given.stdout) as { error: { details?: { requestId?: string } } }).error.details?.requestId, 'req-mine');
});

/** The app's sync code, with its relative /api requests sent to the test API and its browser store in memory. */
function appAgainst(api: string) {
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    const target = typeof url === 'string' && url.startsWith('/') ? `${api}${url}` : url;
    return realFetch(target, init);
  }) as typeof fetch;
  return {
    memory,
    restore() {
      globalThis.fetch = realFetch;
      resetSyncForTests();
    },
  };
}

function newAppRecord(jobId: string): LocalRecord {
  return {
    snapshot: { jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '100 Synthetic Street', templateId: template.id, draft: null, documents: [] },
    baseRevision: null,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: false,
    browserSaveError: false,
  };
}

async function appEdit(memory: ReturnType<typeof createMemoryStore>, jobId: string, change: (snapshot: JobSnapshot) => JobSnapshot) {
  const stored = await memory.store.loadRecord(jobId);
  if (!stored) assert.fail('no app record');
  const saved = await persistRecord(withLocalSnapshot(stored, change(stored.snapshot)));
  assert.equal(saved.stored, true);
  return flushJob(jobId);
}

test('the app\'s saved copy picks up an agent\'s writes, and its saved-revision preview is the agent\'s', async () => {
  const api = await startApi();
  const app = appAgainst(api.api);
  const jobId = 'SYN-JOB-SHARED';
  const agentCall = async (operation: string, input: Record<string, unknown>) => {
    const result = await runProjects([operation, '--input', JSON.stringify(input)], { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic agent' });
    return JSON.parse(result.stdout) as OperationAnswer;
  };
  try {
    // A person creates the job and starts the estimate in the app; it syncs as revision 2.
    await app.memory.store.saveRecord(newAppRecord(jobId), 'sync');
    assert.equal((await flushJob(jobId))?.baseRevision, 1);
    const started = await appEdit(app.memory, jobId, (snapshot) => ({ ...snapshot, draft: deriveDraft(template, jobId) }));
    assert.equal(started?.baseRevision, 2);
    assert.equal(started?.saveState, 'synced');
    assert.equal((await refreshFromApi(jobId)).status, 'current');

    // An agent edits a quantity and attaches the plan.
    ok(await agentCall('estimate.set_quantity', { jobId, baseRevision: 2, requestId: 'agent-doors', lineId: 'exterior-doors', quantity: 2 }));
    ok(await agentCall('document.attach', { jobId, baseRevision: 3, requestId: 'agent-plan', name: 'synthetic-plan.txt', bytesBase64: planBytes.toString('base64') }));
    const agentPreview = ok(await agentCall('preview.read', { jobId }));
    assert.equal(agentPreview.revision, 4);

    // Opening the job (or returning to the tab) loads the newer saved revision into the app's copy.
    const refreshed = await refreshFromApi(jobId);
    assert.equal(refreshed.status, 'refreshed');
    assert.equal(refreshed.record?.baseRevision, 4);
    assert.equal(saveStatusText(refreshed.record!), 'Synced to the local API, revision 4.');
    assert.equal(refreshed.record?.snapshot.draft?.lines.find((line) => line.lineId === 'exterior-doors')?.quantityThousandths, 2000);
    // The agent's plan is fetched into the browser by the next sync, without a new revision.
    const synced = await flushJob(jobId);
    assert.equal(synced?.baseRevision, 4);
    assert.equal(synced?.saveState, 'synced');
    assert.equal(synced?.documentLocal['doc-agent-plan'], true);
    assert.equal(Buffer.from(await app.memory.store.loadFile(jobId, 'doc-agent-plan') ?? new ArrayBuffer(0)).equals(planBytes), true);
    // "Preview this saved revision" in the app is the agent's preview.read of the same revision.
    const appPin = await fetchPreviewPin(synced!, 4, () => true, (path, init) => fetch(new URL(String(path), api.api), init));
    assert.equal(appPin.kind, 'ready');
    const pinned = appPin.record.pinnedPreview;
    assert.equal(pinned?.revision, 4);
    assert.deepEqual(pinned?.packet, agentPreview.packet);

    // A copy with an unsaved edit keeps it; its sync then shows the agent's newer revision as a conflict.
    const stored = await app.memory.store.loadRecord(jobId);
    await persistRecord(withLocalSnapshot(stored!, { ...stored!.snapshot, customerPhone: '555-0199' }));
    ok(await agentCall('job.update_details', { jobId, baseRevision: 4, requestId: 'agent-name', customerName: 'Agent Customer' }));
    assert.equal((await refreshFromApi(jobId)).status, 'skipped');
    assert.equal((await app.memory.store.loadRecord(jobId))?.snapshot.customerPhone, '555-0199');
    const conflicted = await flushJob(jobId);
    assert.equal(conflicted?.conflict?.serverRevision, 5);
    assert.equal(conflicted?.conflict?.serverSnapshot.customerName, 'Agent Customer');
    assert.equal(conflicted?.snapshot.customerPhone, '555-0199');
  } finally {
    app.restore();
    await api.close();
  }
});

test('reopening a legacy acknowledged estimate restores omitted item specification and allowance flags', async () => {
  const api = await startApi();
  const app = appAgainst(api.api);
  const jobId = 'SYN-PROPOSAL-LEGACY-REOPEN';
  const savedText = 'Keep the saved synthetic specification.';
  const spec = (snapshot: JobSnapshot) => snapshot.draft?.items?.find(({ itemId }) => itemId === 'framing')?.specification;
  const allowance = (snapshot: JobSnapshot) => snapshot.draft?.items?.find(({ itemId }) => itemId === 'framing')?.allowance;
  try {
    await app.memory.store.saveRecord(newAppRecord(jobId), 'sync');
    assert.equal((await flushJob(jobId))?.baseRevision, 1);
    assert.equal((await appEdit(app.memory, jobId, (snapshot) => ({ ...snapshot, draft: deriveDraft(template, jobId) })))?.baseRevision, 2);
    ok(await callOperation(api.api, 'estimate.put_item', {
      jobId, baseRevision: 2, requestId: 'specification', itemId: 'framing', specification: savedText, allowance: true,
    }, { kind: 'agent' }));
    assert.equal((await refreshFromApi(jobId)).status, 'refreshed');
    const acknowledged = await appEdit(app.memory, jobId, (snapshot) => {
      const draft = readEstimateDraft(snapshot.draft!);
      // A baseline item rename reconstructs the item without fields it does not know about.
      const items = draft.items.map((item) => {
        if (item.itemId !== 'framing') return item;
        const { specification: _specification, allowance: _allowance, ...legacy } = item;
        return { ...legacy, name: 'Renamed synthetic framing' };
      });
      return { ...snapshot, draft: { ...draft, items } };
    });
    assert.equal(acknowledged?.baseRevision, 4);
    assert.equal(acknowledged?.saveState, 'synced');
    assert.equal(spec(acknowledged!.snapshot), undefined);
    assert.equal(allowance(acknowledged!.snapshot), undefined);
    assert.equal(spec(api.store.readJob(jobId)!.snapshot), savedText);
    assert.equal(allowance(api.store.readJob(jobId)!.snapshot), true);

    const shown = recordForOpenJob(null, await app.memory.store.loadRecord(jobId))!;
    const held = await refreshFromApi(jobId, { hold: () => true });
    assert.equal(held.status, 'skipped');
    assert.equal(spec((await app.memory.store.loadRecord(jobId))!.snapshot), undefined);
    assert.equal(allowance((await app.memory.store.loadRecord(jobId))!.snapshot), undefined);
    const edited = withLocalSnapshot(shown, { ...shown.snapshot, customerPhone: '555-0199' });
    await persistRecord(edited);
    assert.equal((await refreshFromApi(jobId)).status, 'skipped');
    assert.equal((await app.memory.store.loadRecord(jobId))!.snapshot.customerPhone, '555-0199');
    assert.equal((await app.memory.store.loadRecord(jobId))!.pending?.snapshot.customerPhone, '555-0199');

    // Reopen the original acknowledged browser copy, independent of the pending-edit scenario.
    const reopened = createMemoryStore();
    useJobStorage(reopened.store);
    await reopened.store.saveRecord(shown, 'sync');
    const displayed = recordForOpenJob(null, await reopened.store.loadRecord(jobId))!;
    let holdChecks = 0;
    assert.equal((await refreshFromApi(jobId, { hold: () => ++holdChecks > 1 })).status, 'skipped');
    assert.equal(spec((await reopened.store.loadRecord(jobId))!.snapshot), undefined);
    const refreshed = await refreshFromApi(jobId);
    assert.equal(refreshed.status, 'refreshed');
    assert.equal(recordAfterApiRefresh(displayed, refreshed, true), displayed);
    const after = recordAfterApiRefresh(displayed, refreshed);
    assert.equal(after.baseRevision, 4);
    assert.equal(spec(after.snapshot), savedText);
    assert.equal(allowance(after.snapshot), true);
    assert.equal(after.snapshot.draft?.items?.find(({ itemId }) => itemId === 'framing')?.name, 'Renamed synthetic framing');
    assert.equal(spec((await reopened.store.loadRecord(jobId))!.snapshot), savedText);
    assert.equal(allowance((await reopened.store.loadRecord(jobId))!.snapshot), true);
    const alreadyCurrent = await refreshFromApi(jobId);
    assert.equal(alreadyCurrent.status, 'current');
    assert.equal(spec(recordAfterApiRefresh(displayed, alreadyCurrent).snapshot), savedText);
    assert.equal(allowance(recordAfterApiRefresh(displayed, alreadyCurrent).snapshot), true);
    assert.equal(recordAfterApiRefresh(edited, alreadyCurrent), edited);
    const different = { ...displayed, snapshot: { ...displayed.snapshot, customerName: 'Different synthetic customer' } };
    assert.equal(recordAfterApiRefresh(different, alreadyCurrent), different);
    const cleared = structuredClone(displayed);
    cleared.snapshot.draft!.items!.find(({ itemId }) => itemId === 'framing')!.specification = null;
    assert.equal(recordAfterApiRefresh(cleared, alreadyCurrent), cleared);
    const clearedAllowance = structuredClone(displayed);
    clearedAllowance.snapshot.draft!.items!.find(({ itemId }) => itemId === 'framing')!.allowance = false;
    assert.equal(recordAfterApiRefresh(clearedAllowance, alreadyCurrent), clearedAllowance);

    const pin = await fetchPreviewPin(after, 4, () => true);
    assert.equal(pin.kind, 'ready');
    const packet = pin.record.pinnedPreview?.packet;
    assert.equal(packet?.categories?.flatMap(({ items }) => items).find(({ itemId }) => itemId === 'framing')?.specification, savedText);
    assert.equal(packet?.allowances?.[0]?.itemId, 'framing');
    assert.equal(api.store.readJob(jobId)?.revision, 4);
  } finally {
    app.restore();
    await api.close();
  }
});

test('an upgraded browser copy reads back Customer to furnish rows an older bundle left out, and a deliberate clear stays cleared', async () => {
  const api = await startApi();
  const app = appAgainst(api.api);
  const jobId = 'SYN-FURNISHED-LEGACY-REOPEN';
  const rows = [{ id: 'tile', text: 'Synthetic floor tile' }, { id: 'fixtures', text: 'Synthetic light fixtures' }];
  const furnished = (snapshot: JobSnapshot) => snapshot.draft?.proposal?.customerFurnished;
  try {
    await app.memory.store.saveRecord(newAppRecord(jobId), 'sync');
    assert.equal((await flushJob(jobId))?.baseRevision, 1);
    assert.equal((await appEdit(app.memory, jobId, (snapshot) => ({
      ...snapshot, draft: putProposalRow(deriveDraft(template, jobId), 'specifications', 'spec', 'Synthetic specification'),
    })))?.baseRevision, 2);
    for (const [index, row] of rows.entries()) {
      ok(await callOperation(api.api, 'proposal.put_row', {
        jobId, baseRevision: 2 + index, requestId: `furnished-${row.id}`, list: 'customer_furnished', rowId: row.id, text: row.text,
      }, { kind: 'agent' }));
    }
    assert.equal((await refreshFromApi(jobId)).status, 'refreshed');
    // An older bundle rebuilds the proposal at revision 4 without the list it does not know.
    const acknowledged = await appEdit(app.memory, jobId, (snapshot) => {
      const { customerFurnished: _rows, ...legacy } = snapshot.draft!.proposal!;
      return { ...snapshot, customerPhone: '555-0142', draft: { ...snapshot.draft!, proposal: legacy } };
    });
    assert.equal(acknowledged?.baseRevision, 5);
    assert.equal(acknowledged?.saveState, 'synced');
    assert.equal(furnished(acknowledged!.snapshot), undefined);
    assert.deepEqual(furnished(api.store.readJob(jobId)!.snapshot), rows);

    // Unsent edits on that copy stay until they are saved; nothing replaces them.
    const shown = recordForOpenJob(null, await app.memory.store.loadRecord(jobId))!;
    const edited = withLocalSnapshot(shown, { ...shown.snapshot, customerPhone: '555-0199' });
    await persistRecord(edited);
    assert.equal((await refreshFromApi(jobId)).status, 'skipped');
    assert.equal((await app.memory.store.loadRecord(jobId))!.pending?.snapshot.customerPhone, '555-0199');

    // Reopening the acknowledged copy at the same revision reads the saved rows back.
    const reopened = createMemoryStore();
    useJobStorage(reopened.store);
    await reopened.store.saveRecord(shown, 'sync');
    const displayed = recordForOpenJob(null, await reopened.store.loadRecord(jobId))!;
    const refreshed = await refreshFromApi(jobId);
    assert.equal(refreshed.status, 'refreshed');
    assert.equal(recordAfterApiRefresh(displayed, refreshed, true), displayed);
    const after = recordAfterApiRefresh(displayed, refreshed);
    assert.equal(after.baseRevision, 5);
    assert.deepEqual(furnished(after.snapshot), rows);
    assert.equal(after.snapshot.customerPhone, '555-0142');
    const alreadyCurrent = await refreshFromApi(jobId);
    assert.equal(alreadyCurrent.status, 'current');
    assert.equal(recordAfterApiRefresh(edited, alreadyCurrent), edited);
    const different = { ...displayed, snapshot: { ...displayed.snapshot, customerName: 'Different synthetic customer' } };
    assert.equal(recordAfterApiRefresh(different, alreadyCurrent), different);
    const pin = await fetchPreviewPin(after, 5, () => true);
    assert.equal(pin.kind, 'ready');
    assert.deepEqual(pin.record.pinnedPreview?.packet.customerFurnished, rows);

    // Removing both rows on the screen sends an empty list, which clears them, and a refresh keeps the clear.
    const clearedRecord = await appEdit(reopened, jobId, (snapshot) => ({ ...snapshot, draft: removeProposalRow(
      removeProposalRow(snapshot.draft!, 'customer_furnished', 'tile'), 'customer_furnished', 'fixtures') }));
    assert.equal(clearedRecord?.baseRevision, 6);
    assert.deepEqual(furnished(api.store.readJob(jobId)!.snapshot), []);
    assert.equal((await refreshFromApi(jobId)).status, 'current');
    assert.deepEqual(furnished((await reopened.store.loadRecord(jobId))!.snapshot), []);
  } finally {
    app.restore();
    await api.close();
  }
});

test('an upgraded Customer to furnish edit over a legacy cache lands on the saved rows, and a refused read loses nothing', async () => {
  const api = await startApi();
  const app = appAgainst(api.api);
  const jobId = 'SYN-FURNISHED-UNKNOWN-EDIT';
  const saved = [{ id: 'tile', text: 'Synthetic floor tile' }, { id: 'fixtures', text: 'Synthetic light fixtures' }];
  const sink = { id: 'sink', text: 'Synthetic utility sink' };
  const furnished = (snapshot: JobSnapshot) => snapshot.draft?.proposal?.customerFurnished;
  const server = () => api.store.readJob(jobId)!;
  const loaded = async (id = jobId) => (await app.memory.store.loadRecord(id))!;
  const put = (id: string, text: string) => (draft: EstimateDraft) =>
    editProposalRow(draft, false, { kind: 'put', list: 'customer_furnished', id, field: { text, amount: '' } });
  const remove = (id: string) => (draft: EstimateDraft) => editProposalRow(draft, false, { kind: 'remove', list: 'customer_furnished', id });
  // The screen applies the edited draft as a local edit, exactly as its updateDraft does.
  let applied = 0;
  const apply = (id = jobId) => async (draft: EstimateDraft) => {
    applied += 1;
    const latest = await loaded(id);
    await persistRecord(withLocalSnapshot(latest, { ...latest.snapshot, draft }));
  };
  let reads = 0;
  const readSaved = (id = jobId) => () => {
    reads += 1;
    return readSavedCustomerFurnished(id);
  };
  const offline = async <T>(run: () => Promise<T>) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new TypeError('Synthetic unreachable API'))) as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  try {
    await app.memory.store.saveRecord(newAppRecord(jobId), 'sync');
    assert.equal((await flushJob(jobId))?.baseRevision, 1);
    assert.equal((await appEdit(app.memory, jobId, (snapshot) => ({
      ...snapshot, draft: putProposalRow(deriveDraft(template, jobId), 'specifications', 'spec', 'Synthetic specification'),
    })))?.baseRevision, 2);
    for (const [index, row] of saved.entries()) {
      ok(await callOperation(api.api, 'proposal.put_row', {
        jobId, baseRevision: 2 + index, requestId: `furnished-${row.id}`, list: 'customer_furnished', rowId: row.id, text: row.text,
      }, { kind: 'agent' }));
    }
    assert.equal((await refreshFromApi(jobId)).status, 'refreshed');
    // An older bundle acknowledges revision 5 without the list, while the API keeps the saved rows.
    const acknowledged = await appEdit(app.memory, jobId, (snapshot) => {
      const { customerFurnished: _rows, ...legacy } = snapshot.draft!.proposal!;
      return { ...snapshot, customerPhone: '555-0142', draft: { ...snapshot.draft!, proposal: legacy } };
    });
    assert.equal(acknowledged?.baseRevision, 5);
    assert.deepEqual(furnished(server().snapshot), saved);

    // The refresh that would read the rows back is held, and an unrelated edit is waiting to sync.
    assert.equal((await refreshFromApi(jobId, { hold: () => true })).status, 'skipped');
    const waiting = await loaded();
    await persistRecord(withLocalSnapshot(waiting, { ...waiting.snapshot, customerPhone: '555-0199' }));
    let record = await loaded();
    assert.equal(record.pending?.snapshot.customerPhone, '555-0199');
    assert.equal(customerFurnishedUnknown(record), true);
    // The published editor applied the add straight to this copy: the absent list read as empty and replaced the rows.
    assert.deepEqual(furnished({ ...record.snapshot, draft: put(sink.id, sink.text)(record.snapshot.draft!) }), [sink]);

    // The saved rows cannot be read: nothing changes, and the waiting edit stays.
    assert.equal(await offline(() => editCustomerFurnished(() => record, readSaved(), put(sink.id, sink.text), apply())), customerFurnishedUnreadText);
    // A read from another revision is refused the same way.
    assert.equal(await editCustomerFurnished(() => record, async () => ({ revision: 6, rows: [] }), put(sink.id, sink.text), apply()), customerFurnishedMovedText);
    assert.equal(applied, 0);
    record = await loaded();
    assert.equal(furnished(record.snapshot), undefined);
    assert.equal(record.pending?.snapshot.customerPhone, '555-0199');
    assert.equal(server().revision, 5);
    assert.deepEqual(furnished(server().snapshot), saved);

    // Trying again with the API reachable adds the row to the saved rows, and the waiting edit syncs with it.
    assert.equal(await editCustomerFurnished(() => record, readSaved(), put(sink.id, sink.text), apply()), null);
    assert.equal((await flushJob(jobId))?.baseRevision, 6);
    assert.deepEqual(furnished(server().snapshot), [...saved, sink]);
    assert.equal(server().snapshot.customerPhone, '555-0199');
    assert.equal(server().snapshot.draft?.proposal?.specifications[0]?.text, 'Synthetic specification');

    // A known list is edited without reading again: an edit replaces its row, and removing every row clears the list.
    record = await loaded();
    const readsBefore = reads;
    assert.equal(await editCustomerFurnished(() => record, readSaved(), put('tile', 'Synthetic floor tile and grout'), apply()), null);
    assert.equal((await flushJob(jobId))?.baseRevision, 7);
    assert.deepEqual(furnished(server().snapshot), [{ id: 'tile', text: 'Synthetic floor tile and grout' }, saved[1], sink]);
    for (const id of ['tile', 'fixtures', 'sink']) {
      record = await loaded();
      assert.equal(await editCustomerFurnished(() => record, readSaved(), remove(id), apply()), null);
    }
    assert.equal((await flushJob(jobId))?.baseRevision, 8);
    assert.deepEqual(furnished(server().snapshot), []);
    assert.equal(reads, readsBefore);
    assert.equal((await refreshFromApi(jobId)).status, 'current');
    assert.deepEqual(furnished((await loaded()).snapshot), []);

    // A proposal started on this copy knows its list is empty, so its first row is added even while offline.
    const fresh = 'SYN-FURNISHED-FIRST-ADD';
    await app.memory.store.saveRecord(newAppRecord(fresh), 'sync');
    assert.equal((await flushJob(fresh))?.baseRevision, 1);
    assert.equal((await appEdit(app.memory, fresh, (snapshot) => ({ ...snapshot, draft: deriveDraft(template, fresh) })))?.baseRevision, 2);
    const first = await loaded(fresh);
    assert.equal(first.snapshot.draft?.proposal, undefined);
    assert.equal(await offline(() => editCustomerFurnished(() => first, readSaved(fresh), put(sink.id, sink.text), apply(fresh))), null);
    assert.equal(reads, readsBefore);
    assert.equal((await flushJob(fresh))?.baseRevision, 3);
    assert.deepEqual(furnished(api.store.readJob(fresh)!.snapshot), [sink]);
  } finally {
    app.restore();
    await api.close();
  }
});

test('keeping estimate edits after a browser or tab conflict also saves the proposal from the other copy', async () => {
  const api = await startApi();
  const app = appAgainst(api.api);
  try {
    for (const mode of ['browser', 'tab'] as const) {
      const jobId = `SYN-PROPOSAL-KEEP-${mode}`;
      const agentCall = (operation: string, input: Record<string, unknown>) =>
        callOperation(api.api, operation, { jobId, ...input }, { kind: 'agent' });
      await app.memory.store.saveRecord(newAppRecord(jobId), 'sync');
      await flushJob(jobId);
      const started = await appEdit(app.memory, jobId, (snapshot) => ({ ...snapshot, draft: deriveDraft(template, jobId) }));
      assert.ok(started?.snapshot.draft);
      const edited = withLocalSnapshot(started, {
        ...started.snapshot,
        draft: setQuantity(started.snapshot.draft, 'exterior-doors', 4),
      });
      assert.equal(edited.snapshot.draft?.proposal, undefined);

      const documentId = 'doc-proposal-plan';
      ok(await agentCall('document.attach', { baseRevision: 2, requestId: 'attach', documentId, name: 'synthetic-plan.txt', bytesBase64: planBytes.toString('base64') }));
      ok(await agentCall('proposal.put_row', { baseRevision: 3, requestId: 'permit', list: 'owner_paid', rowId: 'permit', text: 'Building permit', costCents: 50000 }));
      const saved = ok(await agentCall('proposal.set_plans', { baseRevision: 4, requestId: 'select-plan', plans: { documentIds: [documentId] } })).snapshot as JobSnapshot;

      if (mode === 'tab') assert.equal((await refreshFromApi(jobId)).status, 'refreshed');
      const attempted = await persistRecord(edited);
      const conflicted = mode === 'tab' ? attempted : await flushJob(jobId);
      assert.ok(mode === 'tab' ? conflicted?.tabNotice : conflicted?.conflict);
      assert.ok(conflicted);
      const other = mode === 'tab' ? useOtherTab(conflicted, await app.memory.store.loadRecord(jobId)) : useOtherCopy(conflicted);
      assert.deepEqual(other.snapshot, saved);

      const keep = mode === 'tab' ? keepTabCopy : keepBrowserCopy;
      const ownProposal = putProposalRow(edited.snapshot.draft!, 'specifications', 'finish', 'Keep this finish.');
      assert.deepEqual(keep({ ...conflicted, snapshot: { ...conflicted.snapshot, draft: ownProposal } }).snapshot.draft?.proposal, ownProposal.proposal);

      assert.equal((await persistRecord(keep(conflicted), 'resolution')).stored, true);
      const synced = await flushJob(jobId);
      const job = api.store.readJob(jobId);
      assert.equal(synced?.saveState, 'synced');
      assert.equal(synced?.pending, null);
      assert.equal(job?.revision, 6);
      assert.deepEqual(job?.snapshot.draft?.lines, edited.snapshot.draft?.lines);
      assert.deepEqual(job?.snapshot.draft?.proposal, saved.draft?.proposal);
      assert.deepEqual(job?.snapshot.documents, saved.documents);
    }
  } finally {
    app.restore();
    await api.close();
  }
});

test('a sync write the API refuses is not resent forever: the next edit replaces it', async () => {
  const api = await startApi();
  const app = appAgainst(api.api);
  const jobId = 'SYN-JOB-REFUSED';
  try {
    await app.memory.store.saveRecord(newAppRecord(jobId), 'sync');
    assert.equal((await flushJob(jobId))?.baseRevision, 1);
    await appEdit(app.memory, jobId, (snapshot) => ({ ...snapshot, draft: deriveDraft(template, jobId) }));
    const synced = await app.memory.store.loadRecord(jobId);
    assert.equal(synced?.baseRevision, 2);
    const syncedDraft = readEstimateDraft(synced!.snapshot.draft!);
    // A copy the API refuses: a line whose calculated charge is outside the stored range, already frozen as sent.
    const outOfRange: JobSnapshot = {
      ...synced!.snapshot,
      draft: { ...syncedDraft, lines: syncedDraft.lines.map((line) => line.lineId === 'exterior-doors' ? { ...line, quantityThousandths: 20_000_000_000 } : line) },
    };
    await app.memory.store.saveRecord({
      ...synced!,
      snapshot: outOfRange,
      pending: { opId: 'op-refused', snapshot: outOfRange, submitted: true },
      saveState: 'local',
      localRevision: synced!.localRevision + 1,
    }, 'sync');
    const refused = await flushJob(jobId);
    assert.equal(refused?.saveState, 'offline');
    assert.equal(refused?.syncError, 'rejected');
    assert.equal(refused?.pending?.submitted, false);
    assert.notEqual(refused?.pending?.opId, 'op-refused');
    assert.equal(api.store.readJob(jobId)?.revision, 2);

    // The person fixes the quantity; that edit replaces the refused copy and syncs.
    const fixed = await appEdit(app.memory, jobId, (snapshot) => ({
      ...snapshot, draft: setQuantity(snapshot.draft!, 'exterior-doors', 2),
    }));
    assert.equal(fixed?.saveState, 'synced');
    assert.equal(fixed?.baseRevision, 3);
    assert.equal(api.store.readJob(jobId)?.snapshot.draft?.lines.find((line) => line.lineId === 'exterior-doors')?.quantityThousandths, 2000);
  } finally {
    app.restore();
    await api.close();
  }
});

test('a document attached in the app is uploaded before the sync write that lists it', async () => {
  const api = await startApi();
  const app = appAgainst(api.api);
  const jobId = 'SYN-JOB-APP-DOC';
  try {
    // Attached before the first create succeeded: the create carries no documents, then the upload and the sync follow.
    const record = newAppRecord(jobId);
    const sha256 = createHash('sha256').update(planBytes).digest('hex');
    record.snapshot.documents = [{ id: 'doc-app-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: planBytes.length, sha256 }];
    record.documentSync = { 'doc-app-plan': 'browser' };
    record.documentLocal = { 'doc-app-plan': true };
    await app.memory.store.saveFile(jobId, 'doc-app-plan', planBytes.buffer.slice(planBytes.byteOffset, planBytes.byteOffset + planBytes.byteLength));
    await app.memory.store.saveRecord(record, 'sync');
    const done = await flushJob(jobId);
    assert.equal(done?.saveState, 'synced');
    assert.equal(done?.baseRevision, 2);
    assert.equal(done?.documentSync['doc-app-plan'], 'server');
    const job = api.store.readJob(jobId);
    assert.deepEqual(api.store.readRevision(jobId, 1)?.snapshot.documents, []);
    assert.equal(job?.snapshot.documents[0]?.sha256, sha256);
    assert.equal(api.store.readDocument(jobId, 'doc-app-plan')?.bytes.equals(planBytes), true);
  } finally {
    app.restore();
    await api.close();
  }
});

test('a job with documents finishes its first sync and its restore on the real API after a detail was cleared', async () => {
  let api = await startApi();
  resetSyncForTests();
  const memory = createMemoryStore();
  useJobStorage(memory.store);
  const realFetch = globalThis.fetch;
  // The API address can change mid-test, as when the local API's data folder is lost and it starts empty.
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => realFetch(typeof url === 'string' && url.startsWith('/') ? `${api.api}${url}` : url, init)) as typeof fetch;
  const sha256 = createHash('sha256').update(planBytes).digest('hex');
  const plan = { id: 'doc-app-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', byteLength: planBytes.length, sha256 };
  const draftWithPlan = (jobId: string) => setProposalPlans(
    putProposalRow(deriveDraft(template, jobId), 'specifications', 'finish', 'Use the listed finish.'),
    [plan.id],
    new Set([plan.id]),
  );
  const planBuffer = () => planBytes.buffer.slice(planBytes.byteOffset, planBytes.byteOffset + planBytes.byteLength);
  const post = async (path: string, body: unknown) => {
    const response = await realFetch(`${api.api}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  try {
    // First sync: offline, the plan was attached and the estimate started with both details filled in, then the site
    // address was cleared before the job ever reached the API.
    const firstJob = 'SYN-JOB-FIRST-CLEARED';
    const record = newAppRecord(firstJob);
    record.snapshot = { ...record.snapshot, siteLabel: '', draft: draftWithPlan(firstJob), documents: [plan] };
    record.documentSync = { [plan.id]: 'browser' };
    record.documentLocal = { [plan.id]: true };
    await memory.store.saveFile(firstJob, plan.id, planBuffer());
    await memory.store.saveRecord(record, 'sync');
    const first = await flushJob(firstJob);
    assert.equal(first?.syncError, undefined);
    assert.equal(first?.saveState, 'synced');
    assert.equal(first?.baseRevision, 2);
    assert.equal(api.store.readJob(firstJob)?.snapshot.siteLabel, '');
    assert.deepEqual(api.store.readJob(firstJob)?.snapshot.documents, [plan]);
    assert.deepEqual(api.store.readRevision(firstJob, 1)?.snapshot.draft?.proposal?.planDocumentIds, []);
    assert.deepEqual(api.store.readJob(firstJob)?.snapshot.draft, record.snapshot.draft);
    assert.deepEqual(first?.snapshot.draft, record.snapshot.draft);

    // An older bundle may send a draft without proposal content. It cannot erase the saved block.
    const droppedDraft = deriveDraft(template, firstJob);
    const dropped = await post(`/api/jobs/${firstJob}/draft`, {
      opId: 'op-drop-proposal', baseRevision: 2, snapshot: { ...api.store.readJob(firstJob)!.snapshot, draft: droppedDraft },
    });
    assert.equal(dropped.status, 400);
    assert.equal(dropped.body.error, 'invalid_snapshot');

    // The details rule still holds after that first sync: a document newly listed with the site address empty is refused.
    const extra = { ...plan, id: 'doc-app-extra', name: 'extra-plan.txt' };
    assert.equal((await post(`/api/jobs/${firstJob}/documents`, { document: extra, bytesBase64: planBytes.toString('base64') })).status, 200);
    const newlyListed = await post(`/api/jobs/${firstJob}/draft`, { opId: 'op-extra', baseRevision: 2, snapshot: { ...api.store.readJob(firstJob)!.snapshot, documents: [plan, extra] } });
    assert.equal(newlyListed.status, 409);
    assert.equal(newlyListed.body.error, 'details_required');
    assert.equal(api.store.readJob(firstJob)?.revision, 2);

    // Restore: a job saved with its plan and both details has the customer name cleared and synced, then the API loses its data.
    const restoredJob = 'SYN-JOB-RESTORE-CLEARED';
    const saved = newAppRecord(restoredJob);
    saved.snapshot = { ...saved.snapshot, draft: draftWithPlan(restoredJob), documents: [plan] };
    saved.documentSync = { [plan.id]: 'browser' };
    saved.documentLocal = { [plan.id]: true };
    await memory.store.saveFile(restoredJob, plan.id, planBuffer());
    await memory.store.saveRecord(saved, 'sync');
    assert.equal((await flushJob(restoredJob))?.saveState, 'synced');
    const cleared = await appEdit(memory, restoredJob, (snapshot) => ({ ...snapshot, customerName: '' }));
    assert.equal(cleared?.saveState, 'synced');
    assert.equal(api.store.readJob(restoredJob)?.revision, 3);
    await api.close();
    api = await startApi();
    const restored = await appEdit(memory, restoredJob, (snapshot) => ({ ...snapshot, customerPhone: '555-0100' }));
    assert.equal(restored?.syncError, undefined);
    assert.equal(restored?.saveState, 'synced');
    const job = api.store.readJob(restoredJob);
    assert.equal(job?.snapshot.customerName, '');
    assert.equal(job?.snapshot.customerPhone, '555-0100');
    assert.deepEqual(job?.snapshot.documents, [plan]);
    assert.equal(api.store.readDocument(restoredJob, plan.id)?.bytes.equals(planBytes), true);
    assert.notEqual(job?.snapshot.draft, null);
    assert.deepEqual(api.store.readRevision(restoredJob, 1)?.snapshot.draft?.proposal?.planDocumentIds, []);
    assert.deepEqual(job?.snapshot.draft, saved.snapshot.draft);
    assert.deepEqual(restored?.snapshot.draft, saved.snapshot.draft);

    // The browser's remove action sends the document list and proposal plan list in the same saved revision.
    assert.ok(restored);
    await removeSavedDocument(restored, plan.id);
    const afterRemoval = await flushJob(restoredJob);
    const storedAfterRemoval = api.store.readJob(restoredJob);
    assert.equal(afterRemoval?.saveState, 'synced');
    assert.equal(storedAfterRemoval?.revision, job!.revision + 1);
    assert.deepEqual(storedAfterRemoval?.snapshot.documents, []);
    assert.deepEqual(storedAfterRemoval?.snapshot.draft?.proposal, { ...saved.snapshot.draft?.proposal, planDocumentIds: [] });
    assert.deepEqual(afterRemoval?.snapshot, storedAfterRemoval?.snapshot);
  } finally {
    globalThis.fetch = realFetch;
    resetSyncForTests();
    await api.close();
  }
});

test('document.read --out exports the verified Original without changing the saved Job', async (t) => {
  const api = await startApi();
  const client = new Client({ name: 'synthetic-document-output', version: '1' });
  t.after(async () => {
    await client.close();
    await api.close();
  });
  const scratch = mkdtempSync(join(tmpdir(), 'projects-document-output-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const jobId = 'SYN-DOCUMENT-OUTPUT';
  const bytes = Buffer.from([0x78]);
  const bytesBase64 = bytes.toString('base64');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const document = { id: 'doc-original', name: 'original.bin', mediaType: 'application/octet-stream', byteLength: 1, sha256 };
  const actor = { kind: 'agent' as const, label: 'Synthetic document export' };
  ok(await callOperation(api.api, 'job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' }, actor));
  ok(await callOperation(api.api, 'document.attach', {
    jobId, documentId: document.id, baseRevision: 1, requestId: 'attach-original',
    name: document.name, mediaType: document.mediaType, bytesBase64,
  }, actor));
  const storedOriginal = join(api.store.directory, 'documents', jobId, document.id);
  const savedPaths = [join(api.store.directory, 'jobs.json'), storedOriginal, `${storedOriginal}.json`];
  const before = savedPaths.map((path) => readFileSync(path));

  const read = (documentId: string, ...flags: string[]) => runProjects([
    'document.read', '--jobId', jobId, '--documentId', documentId, ...flags,
  ], { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: actor.label });
  const metadata = { jobId, document, onLatestRevision: true, sha256Verified: true };
  const plain = await read(document.id);
  assert.equal(plain.code, 0, plain.stderr);
  const answer = JSON.parse(plain.stdout);
  assert.deepEqual(answer, { ok: true, operation: 'document.read', result: { ...metadata, bytesBase64 } });

  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api.api],
    cwd: root,
  }));
  const mcp = await client.callTool({ name: 'document_read', arguments: { jobId, documentId: document.id } });
  assert.equal(mcp.isError, false);
  assert.deepEqual(mcp.structuredContent, answer);

  const destination = join(scratch, document.name);
  const exported = await read(document.id, '--out', destination);
  assert.equal(exported.code, 0, `${exported.stderr.trim()} (output directory: ${JSON.stringify(readdirSync(scratch))})`);
  assert.deepEqual(JSON.parse(exported.stdout), {
    ok: true, operation: 'document.read', result: { ...metadata, path: destination, byteLength: 1, sha256 },
  });
  assert.deepEqual(readFileSync(destination), bytes);

  const previous = Buffer.from('previous export');
  writeFileSync(destination, previous);
  const exists = await read(document.id, '--out', destination);
  assert.equal(exists.code, 1);
  refusedWith(JSON.parse(exists.stdout), 'file_exists');
  assert.deepEqual(readFileSync(destination), previous);

  for (const flags of [['--out', join(scratch, 'missing.bin')], ['--out', destination, '--overwrite', 'true']]) {
    const refused = await read('doc-missing', ...flags);
    assert.equal(refused.code, 1);
    refusedWith(JSON.parse(refused.stdout), 'unknown_document');
  }
  assert.deepEqual(readFileSync(destination), previous);

  const replaced = await read(document.id, '--out', destination, '--overwrite', 'true');
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.equal(replaced.stdout, exported.stdout);
  assert.deepEqual(readFileSync(destination), bytes);
  assert.deepEqual(readdirSync(scratch), [document.name]);
  assert.deepEqual(savedPaths.map((path) => readFileSync(path)), before);

  const removed = ok(await callOperation(api.api, 'document.remove', {
    jobId, documentId: document.id, baseRevision: 2, requestId: 'remove-original',
  }, actor));
  assert.equal(removed.revision, 3);
  assert.deepEqual((removed.snapshot as JobSnapshot).documents, []);
  const afterRemoval = savedPaths.map((path) => readFileSync(path));
  assert.deepEqual(afterRemoval.slice(1), before.slice(1));

  const historicalPath = join(scratch, 'historical.bin');
  const historical = await read(document.id, '--out', historicalPath);
  assert.equal(historical.code, 0, historical.stderr);
  assert.deepEqual(JSON.parse(historical.stdout), {
    ok: true, operation: 'document.read',
    result: { ...metadata, onLatestRevision: false, path: historicalPath, byteLength: 1, sha256 },
  });
  assert.deepEqual(readFileSync(historicalPath), bytes);
  assert.deepEqual(readdirSync(scratch).sort(), ['historical.bin', document.name]);
  assert.deepEqual(savedPaths.map((path) => readFileSync(path)), afterRemoval);
});

test('document.read --out refuses unverified responses and stays local', async (t) => {
  const jobId = 'SYN-DOCUMENT-OUTPUT';
  const documentId = 'doc-original';
  const bytes = Buffer.from([0x78]);
  const bytesBase64 = bytes.toString('base64');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const document = { id: documentId, name: 'original.bin', mediaType: 'application/octet-stream', byteLength: 1, sha256 };
  const metadata = { jobId, document, onLatestRevision: true, sha256Verified: true };
  const result = { ...metadata, bytesBase64 };
  const valid = { ok: true, operation: 'document.read', result };

  // Inject the local API response to exercise the CLI's own identity and byte checks.
  let reply: unknown = valid;
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(reply));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const env = { PROJECTS_API: `http://127.0.0.1:${address.port}` };
  const args = ['document.read', '--jobId', jobId, '--documentId', documentId];

  const scratch = mkdtempSync(join(tmpdir(), 'projects-document-output-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const newFile = join(scratch, 'new.bin');
  const existing = join(scratch, 'existing.bin');
  const control = await runProjects([...args, '--out', existing], env);
  assert.equal(control.code, 0, control.stderr);
  assert.deepEqual(JSON.parse(control.stdout), {
    ...valid, result: { ...metadata, path: existing, byteLength: 1, sha256 },
  });
  assert.deepEqual(readFileSync(existing), bytes);

  const previous = Buffer.from('previous export');
  writeFileSync(existing, previous);
  const assertRefused = async (name: string, response: unknown, run: typeof runProjects = runCli) => {
    reply = response;
    for (const flags of [['--out', existing, '--overwrite', 'true'], ['--out', newFile]]) {
      const cli = await run([...args, ...flags], env);
      const remaining = readFileSync(existing);
      assert.equal(cli.code, 1, `${name} (existing bytes ${remaining.toString('hex')}): ${cli.stdout || cli.stderr}`);
      const answer = JSON.parse(cli.stdout) as OperationAnswer;
      assert.equal(!answer.ok && answer.error.code, 'file_unverified', name);
      assert.deepEqual(readdirSync(scratch), ['existing.bin'], name);
      assert.deepEqual(remaining, previous, name);
    }
  };

  const otherBytes = Buffer.from([0x79]);
  await assertRefused('mismatched Job ID', {
    ...valid,
    result: {
      ...result,
      jobId: 'SYN-OTHER-JOB',
      bytesBase64: otherBytes.toString('base64'),
      document: { ...document, sha256: createHash('sha256').update(otherBytes).digest('hex') },
    },
  }, runProjects);
  await assertRefused('missing operation', { ...valid, operation: undefined });
  await assertRefused('wrong operation', { ...valid, operation: 'document.attach' });

  const otherDigest = '0'.repeat(64);
  const cases = [
    ['missing Job ID', { jobId: undefined }],
    ['Job ID differs in case', { jobId: jobId.toLowerCase() }],
    ['missing document ID', { document: { ...document, id: undefined } }],
    ['mismatched document ID', { document: { ...document, id: 'doc-other' } }],
    ['document ID differs in case', { document: { ...document, id: documentId.toUpperCase() } }],
    ['missing verification', { sha256Verified: undefined }],
    ['false verification', { sha256Verified: false }],
    ['non-boolean verification', { sha256Verified: 'true' }],
    ['missing descriptor despite valid top-level proof', { document: undefined, byteLength: 1, sha256 }],
    ['missing length', { document: { ...document, byteLength: undefined } }],
    ['missing digest', { document: { ...document, sha256: undefined } }],
    ['malformed length', { document: { ...document, byteLength: '1' } }],
    ['malformed digest', { document: { ...document, sha256: 'invalid' } }],
    ['length differs from bytes', { document: { ...document, byteLength: 2 } }],
    ['digest differs from bytes', { document: { ...document, sha256: otherDigest } }],
    ['top-level length conflicts', { byteLength: 2 }],
    ['top-level digest conflicts', { sha256: otherDigest }],
    ['corrupted base64', { bytesBase64: `${bytesBase64}!` }],
  ] as const;
  for (const [name, changes] of cases) {
    await assertRefused(name, { ...valid, result: { ...result, ...changes } });
  }

  const directoryBeforeHosted = readdirSync(scratch);
  const existingBeforeHosted = readFileSync(existing);
  let hostedRequests = 0;
  server.on('request', () => { hostedRequests += 1; });
  const hosted = await runCli(['--hosted', ...args, '--out', newFile], env);
  assert.equal(hosted.code, 2, hosted.stderr);
  assert.equal(hosted.stderr, 'There is no operation named --hosted. Run "projects help" to list them.\n');
  assert.equal(hostedRequests, 0);
  assert.throws(() => readFileSync(newFile), { code: 'ENOENT' });
  assert.deepEqual(readFileSync(existing), existingBeforeHosted);
  assert.deepEqual(readdirSync(scratch), directoryBeforeHosted);
  assert.deepEqual(readdirSync(scratch), ['existing.bin']);
});

test('an 8 MB document attaches and reads back over real MCP stdio, and oversize requests are refused without ending the session', async () => {
  const api = await startApi();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api.api, '--actor-label', 'Synthetic MCP agent'],
    cwd: root,
    stderr: 'pipe',
    // An 8 MB document.read answer is about 11.2 MB on one line, over the SDK client's 10 MiB default.
    maxBufferSize: mcpStdioMessageLimit,
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  let closed = false;
  const client = new Client({ name: 'synthetic-test-client', version: '0.0.0' });
  client.onclose = () => {
    closed = true;
  };
  const jobId = 'SYN-JOB-MCP-BIG';
  const answerOf = (result: Awaited<ReturnType<typeof client.callTool>>) => JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '{}') as OperationAnswer;
  try {
    await client.connect(transport);
    ok(answerOf(await client.callTool({ name: 'job_create', arguments: { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' } })));

    // Exactly 8 MiB of varied bytes: 11,184,812 base64 characters in one request.
    const limit = 8 * 1024 * 1024;
    const big = Buffer.alloc(limit);
    for (let index = 0; index < limit; index += 1) big[index] = (index * 31 + (index >> 8)) & 0xff;
    const sha256 = createHash('sha256').update(big).digest('hex');
    const attached = await client.callTool({ name: 'document_attach', arguments: { jobId, baseRevision: 1, requestId: 'mcp-big', name: 'big.bin', bytesBase64: big.toString('base64') } });
    assert.equal(attached.isError, false);
    const attachedAnswer = ok(answerOf(attached));
    const listed = (attachedAnswer.snapshot as JobSnapshot).documents[0];
    assert.equal(listed?.byteLength, limit);
    assert.equal(listed?.sha256, sha256);
    assert.deepEqual(attached.structuredContent, answerOf(attached), 'a small answer also carries structuredContent');

    const read = await client.callTool({ name: 'document_read', arguments: { jobId, documentId: 'doc-mcp-big' } });
    assert.equal(read.isError, false);
    assert.equal(read.structuredContent, undefined, 'the large answer is sent once, as text');
    const readAnswer = ok(answerOf(read));
    assert.equal(readAnswer.sha256Verified, true);
    assert.equal(Buffer.from(readAnswer.bytesBase64 as string, 'base64').equals(big), true);

    // One byte over 8 MiB reaches the operation and is refused cleanly.
    const over = await client.callTool({ name: 'document_attach', arguments: { jobId, baseRevision: 2, requestId: 'mcp-over', name: 'over.bin', bytesBase64: Buffer.alloc(limit + 1, 7).toString('base64') } });
    assert.equal(over.isError, true);
    refusedWith(answerOf(over), 'document_too_large');

    // A request over the server's message limit is answered with a protocol error; the session stays open.
    await assert.rejects(
      client.callTool({ name: 'document_attach', arguments: { jobId, baseRevision: 2, requestId: 'mcp-huge', name: 'huge.bin', bytesBase64: 'A'.repeat(mcpStdioMessageLimit + 1024) } }),
      (error: Error & { code?: number }) => error.code === -32600 && /limit/.test(error.message),
    );
    assert.match(stderr, /over this MCP server's 16777216-byte limit/);

    // The same session keeps working, and nothing was saved by the refused requests.
    const job = ok(answerOf(await client.callTool({ name: 'job_read', arguments: { jobId } })));
    assert.equal(job.revision, 2);
    assert.equal(closed, false);
    assert.deepEqual(api.store.readJob(jobId)?.snapshot.documents.map((document) => document.id), ['doc-mcp-big']);
  } finally {
    await client.close();
    await api.close();
  }
});

test('the MCP stdio transport finds the request id at the end of a skipped message', () => {
  assert.equal(trailingRequestId('..."params":{"arguments":{"x":"AAAA"}},"jsonrpc":"2.0","id":7}'), 7);
  assert.equal(trailingRequestId('...,"jsonrpc":"2.0","id":"req-\\"9"}'), 'req-"9');
  assert.equal(trailingRequestId('AAAAAAAAAAAAAAAA'), null);
});

test('the CLI refuses a file over 8 MB as document_too_large before reading or sending it, even above 36 MB', async () => {
  // Nothing listens on this port, so any request would come back as api_unreachable.
  const closed = createServer();
  closed.listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const address = closed.address();
  const env = { PROJECTS_API: `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}` };
  closed.close();
  await once(closed, 'close');
  const scratch = mkdtempSync(join(tmpdir(), 'projects-cli-huge-'));
  try {
    const hugePath = join(scratch, 'huge.bin');
    writeFileSync(hugePath, '');
    truncateSync(hugePath, 37 * 1024 * 1024);
    const result = await runCli(['document.attach', '--jobId', 'SYN-JOB-1', '--baseRevision', '1', '--mediaType', 'application/pdf', '--file', hugePath], env);
    assert.equal(result.code, 1);
    const answer = JSON.parse(result.stdout) as { ok: boolean; operation: string; error: { code: string; message: string } };
    assert.equal(answer.ok, false);
    assert.equal(answer.operation, 'document.attach');
    assert.equal(answer.error.code, 'document_too_large');
    assert.doesNotMatch(result.stdout + result.stderr, /api_unreachable|may have been saved/);

    // Exactly 8 MB is not refused locally: it is sent, and here the API does not answer.
    const atLimit = join(scratch, 'at-limit.bin');
    writeFileSync(atLimit, '');
    truncateSync(atLimit, 8 * 1024 * 1024);
    const sent = await runCli(['document.attach', '--jobId', 'SYN-JOB-1', '--baseRevision', '1', '--mediaType', 'application/pdf', '--file', atLimit], env);
    assert.equal((JSON.parse(sent.stdout) as { error: { code: string } }).error.code, 'api_unreachable');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('the CLI refuses flags named after Object.prototype members as unknown, before any request', async () => {
  const env = { PROJECTS_API: 'http://127.0.0.1:1' };
  for (const flag of ['__proto__', 'toString', 'constructor', 'hasOwnProperty']) {
    const result = await runCli(['job.read', '--jobId', 'SYN-JOB-1', `--${flag}`, '5'], env);
    assert.equal(result.code, 2, `--${flag} should be refused`);
    assert.ok(result.stderr.includes(`--${flag} is not an input of job.read`), result.stderr);
  }
});


test('a number that is not a plain whole number is refused through CLI flags, CLI --input and MCP, and the saved quantity is unchanged', async () => {
  const api = await startApi();
  const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
  const jobId = 'SYN-JOB-HUGE-NUMBER';
  const answerOf = (result: { stdout: string }) => JSON.parse(result.stdout) as OperationAnswer;
  const savedQuantity = () => wholeUnits(api.store.readJob(jobId)!.snapshot.draft!.lines.find((line) => line.lineId === 'materials')!.quantityThousandths);
  const nines = '9'.repeat(400);
  const mcp = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api.api, '--actor-label', 'Synthetic MCP agent'], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    ok(answerOf(await runCli(['job.create', '--jobId', jobId, '--customerName', 'Synthetic Customer', '--siteLabel', '100 Synthetic Street'], env)));
    ok(answerOf(await runCli(['estimate.start', '--jobId', jobId, '--baseRevision', '1'], env)));
    ok(answerOf(await runCli(['estimate.set_quantity', '--jobId', jobId, '--baseRevision', '2', '--lineId', 'materials', '--quantity', '7'], env)));
    assert.equal(savedQuantity(), 7);

    // A flag: 400 nines would read as Infinity, and 2^53 + 1 would be rounded. Both are refused before any request.
    for (const quantity of [nines, `-${nines}`, '9007199254740993']) {
      const flag = await runCli(['estimate.set_quantity', '--jobId', jobId, '--baseRevision', '3', '--lineId', 'materials', '--quantity', quantity], env);
      assert.equal(flag.code, 2);
      refusedWith(answerOf(flag), 'invalid_input');
      assert.match(flag.stderr, /--quantity must be a whole number from/);
    }

    // --input: every number is checked as text before parsing. JSON.parse would read 1e400 and 400 nines as Infinity,
    // 1e-400 as 0, and the long fractions as whole numbers; 1.0 and 1e3 are refused as the flags refuse them.
    const refused = ['1e400', nines, `-${nines}`, '1e-400', '2.0000000000000001', '0.99999999999999999999', '9007199254740991.4', '1.0', '1e3'];
    for (const quantity of refused) {
      const raw = await runCli(['estimate.set_quantity', '--input', `{"jobId":"${jobId}","baseRevision":3,"requestId":"huge-${quantity.length}","lineId":"materials","quantity":${quantity}}`], env);
      assert.equal(raw.code, 1, quantity);
      refusedWith(answerOf(raw), 'invalid_input');
      assert.match(raw.stdout, /must be a whole number from -9007199254740991 to 9007199254740991 written as plain digits/);
      assert.equal(savedQuantity(), 7);
    }
    // A caller of the shared client that passes Infinity itself is still refused unsent.
    const direct = await callOperation(api.api, 'estimate.set_quantity', { jobId, baseRevision: 3, requestId: 'direct-infinity', lineId: 'materials', quantity: Infinity }, { kind: 'agent' });
    refusedWith(direct, 'invalid_input');
    assert.match(JSON.stringify(direct), /input\.quantity is not a finite number/);

    // MCP: raw protocol lines, since an SDK client would itself turn Infinity into null before sending.
    const lines: string[] = [];
    let buffered = '';
    mcp.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      let newline = buffered.indexOf('\n');
      while (newline !== -1) {
        lines.push(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
      }
    });
    type RawReply = { id?: number; result?: { isError?: boolean; content: Array<{ text: string }> }; error?: { code: number; message: string } };
    const reply = async (id: number) => {
      for (let waited = 0; waited < 300; waited += 1) {
        const found = lines.map((line) => JSON.parse(line) as RawReply).find((message) => message.id === id);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return assert.fail(`no MCP reply to request ${id}`);
    };
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'synthetic-raw-client', version: '0.0.0' } } })}\n`);
    await reply(1);
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    refused.forEach((quantity, index) => {
      mcp.stdin.write(`{"jsonrpc":"2.0","id":${index + 2},"method":"tools/call","params":{"name":"estimate_set_quantity","arguments":{"jobId":"${jobId}","baseRevision":3,"requestId":"mcp-huge-${index}","lineId":"materials","quantity":${quantity}}}}\n`);
    });
    for (let index = 0; index < refused.length; index += 1) {
      const message = await reply(index + 2);
      assert.equal(message.result?.isError, true, refused[index]);
      const answer = JSON.parse(message.result?.content[0]?.text ?? '{}') as OperationAnswer;
      assert.equal(answer.operation, 'estimate.set_quantity');
      refusedWith(answer, 'invalid_input');
      assert.match(JSON.stringify(answer), /must be a whole number from -9007199254740991 to 9007199254740991 written as plain digits/);
    }
    // Another request holding such a number is refused with a protocol error, and the session keeps working.
    mcp.stdin.write('{"jsonrpc":"2.0","id":40,"method":"tools/list","params":{"_meta":{"progressToken":1.5}}}\n');
    assert.equal((await reply(40)).error?.code, -32602);
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 41, method: 'tools/list', params: {} })}\n`);
    assert.equal((await reply(41)).error, undefined);

    // Nothing was saved by any refused call: the quantity is still 7, at the same revision.
    assert.equal(savedQuantity(), 7);
    assert.equal(api.store.readJob(jobId)!.revision, 3);

    // A reused requestId cannot replay with a differently spelled number: the spelling is refused before parsing.
    const reuse = (quantity: string) => runCli(['estimate.set_quantity', '--input', `{"jobId":"${jobId}","baseRevision":3,"requestId":"spelled-2","lineId":"materials","quantity":${quantity}}`], env);
    const first = ok(answerOf(await reuse('2')));
    assert.equal(first.revision, 4);
    for (const spelling of ['2.0000000000000001', '2.0', '2e0']) {
      const again = answerOf(await reuse(spelling));
      refusedWith(again, 'invalid_input');
      assert.equal(JSON.stringify(again).includes('replayed'), false, spelling);
    }
    assert.equal(ok(answerOf(await reuse('2'))).replayed, true);
    assert.equal(savedQuantity(), 2);
    assert.equal(api.store.readJob(jobId)!.revision, 4);
  } finally {
    mcp.kill();
    await api.close();
  }
});

test('New customer returns identical records through the app HTTP, CLI and MCP routes', async () => {
  const app = await startApi();
  const cli = await startApi();
  const mcp = await startApi();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', mcp.api, '--actor-label', 'Synthetic MCP'],
    cwd: root, stderr: 'pipe',
  });
  const client = new Client({ name: 'synthetic-customer-test', version: '0.0.0' });
  try {
    await client.connect(transport);
    const http = async (api: string, name: string, input: Record<string, unknown>): Promise<OperationAnswer> => {
      const response = await fetch(`${api}/api/operations/${name}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input, actor: { kind: 'person' } }),
      });
      return await response.json() as OperationAnswer;
    };
    const cliCall = async (name: string, input: Record<string, unknown>): Promise<OperationAnswer> => {
      const result = await runProjects([name, ...Object.entries(input).flatMap(([key, value]) => [`--${key}`, String(value)])], {
        PROJECTS_API: cli.api,
      });
      assert.equal(result.code, 0, result.stderr || result.stdout);
      return JSON.parse(result.stdout) as OperationAnswer;
    };
    const mcpCall = async (name: string, input: Record<string, unknown>): Promise<OperationAnswer> => {
      const result = await client.callTool({ name: name.replace('.', '_'), arguments: input });
      assert.equal(Boolean(result.isError), false, JSON.stringify(result.content));
      return result.structuredContent as OperationAnswer;
    };
    const invoiceId = 'inv-parity';
    for (const { api } of [app, cli, mcp]) {
      ok(await http(api, 'billing.create_invoice', { invoiceId, requestId: 'draft-parity' }));
    }
    const fields = { name: 'Synthetic Parity', billingAddress: '10 Sample Ave', phone: '555-0104', email: 'parity@example.invalid' };
    for (const [name, input] of [
      ['billing.create_customer', { ...fields, requestId: 'direct-parity' }],
      ['billing.create_invoice_customer', { ...fields, invoiceId, baseRevision: 1, requestId: 'compound-parity' }],
    ] as const) {
      const expected = ok(await http(app.api, name, input)).data;
      assert.deepEqual(ok(await cliCall(name, input)).data, expected);
      assert.deepEqual(ok(await mcpCall(name, input)).data, expected);
    }
    const customers = ok(await http(app.api, 'billing.list_customers', {}));
    assert.deepEqual(ok(await cliCall('billing.list_customers', {})), customers);
    assert.deepEqual(ok(await mcpCall('billing.list_customers', {})), customers);
    const invoice = ok(await http(app.api, 'billing.get_invoice', { invoiceId }));
    assert.deepEqual(ok(await cliCall('billing.get_invoice', { invoiceId })), invoice);
    assert.deepEqual(ok(await mcpCall('billing.get_invoice', { invoiceId })), invoice);
  } finally {
    await client.close();
    await Promise.all([app.close(), cli.close(), mcp.close()]);
  }
});
