import { legacyEstimateForTest } from '../src/estimate/compatibility-fixture.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deriveDraft, projectLine, putItem, readEstimateDraft, renameEstimateLine, setQuantity, type EstimateTemplate } from '../src/estimate/model.ts';
import { proposalContent, putProposalRow, removeProposalRow, setProposalPlans, setProposalScheduleTemplate } from '../src/estimate/proposal.ts';
import { groupedEstimateRowId, pinSavedRevision, type Packet } from '../src/jobs/packet.ts';
import { localBusinessDate, type DrawBook } from '../src/draws/model.ts';
import { buildDraftPacketPreview } from '../src/draws/packet.ts';
import { drawPaper } from '../src/documents/draw-paper.ts';
import { drawsStoreFor } from './draws-store.ts';
import { adoptNewerServer, enqueue, keepDeviceEdits, localFromServer, nextSend, shownBook } from '../src/draws/offline-draft.ts';
import type { ProposalPaperDocument } from '../src/documents/proposal-paper.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { canonicalJson, readEstimateSnapshot, snapshotDifferences, type Actor, type JobSnapshot, type LocalRecord } from '../src/jobs/revision.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { catalogView, checkAppCreate, estimateOperations, httpStatus, operations, OperationFailure, runOperation, saveAppSnapshot, storeDocument, type OperationAnswer } from './operations.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { after as noticeFormAfter, before as noticeFormBefore } from 'node:test';

useSyntheticNoticeForm({ before: noticeFormBefore, after: noticeFormAfter });

const templateText = readFileSync(new URL('../src/estimate/template.json', import.meta.url), 'utf8');
const templateOnDisk = JSON.parse(templateText) as EstimateTemplate;
const agent: Actor = { kind: 'agent', label: 'Synthetic agent' };
const person: Actor = { kind: 'person' };

function withStore(run: (store: JobStore) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-operations-'));
  try {
    run(createJobStore(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function caller(store: JobStore, actor: Actor = agent) {
  return (name: string, input: Record<string, unknown>): OperationAnswer => runOperation(store, name, input, actor, () => '2026-01-02T03:04:05.000Z');
}

function ok(answer: OperationAnswer): Record<string, unknown> {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Record<string, unknown>;
}

function refused(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `${answer.operation} should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code);
  return answer;
}

function revisionOf(answer: OperationAnswer) {
  return ok(answer).revision as number;
}

function line(result: Record<string, unknown>, lineId: string) {
  const rows = result.rows as Array<Record<string, unknown>>;
  const row = rows.find((item) => item.kind === 'line' && item.lineId === lineId);
  if (!row) assert.fail(`missing line ${lineId}`);
  return row as { projection: Record<string, unknown>; helper: string; calculation: string };
}

test('a manually priced line with no quantity has the same charge in estimate summaries and acceptance', () => withStore((store) => {
  const jobId = 'SYN-MANUAL-PRICE';
  const call = (name: string, input: Record<string, unknown> = {}) => caller(store)(name, { jobId, ...input });
  ok(call('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' }));
  ok(call('estimate.start', { baseRevision: 1, requestId: 'start' }));
  ok(call('estimate.set_tax_rate', { baseRevision: 2, requestId: 'estimate-tax', taxRateBps: 0 }));
  refused(call('estimate.accept', { estimateRevision: 3, requestId: 'accept-unpriced' }), 'estimate_incomplete');

  ok(call('estimate.set_manual_cost', { baseRevision: 3, requestId: 'override', lineId: 'exterior-doors', manualCostCents: 12345 }));
  const estimate = ok(call('estimate.read'));
  const { quantityThousandths, proposedCostCents, usedCostCents, chargeBeforeTaxCents } = line(estimate, 'exterior-doors').projection;
  assert.deepEqual([quantityThousandths, proposedCostCents, usedCostCents, chargeBeforeTaxCents], [null, null, 12345, 13580]);
  const item = (estimate.items as Array<{ itemId: string }>).find(({ itemId }) => itemId === 'flooring-and-doors');
  assert.deepEqual(item, {
    itemId: 'flooring-and-doors', categoryId: 'flooring', code: '0910', name: 'Flooring and doors', grouped: false, allowance: false,
    lineIds: ['carpet', 'exterior-doors'], costCents: 12345, markupCents: 1235, chargeCents: 13580,
    incompleteCount: 0, overriddenCount: 1, taxableLineCount: 2, amounts: { afterMarkupCents: 13580, taxCents: 0, totalCents: 13580 },
  });
  const category = (estimate.categories as Array<{ categoryId: string }>).find(({ categoryId }) => categoryId === 'flooring');
  assert.deepEqual(category, {
    categoryId: 'flooring', code: '0900', name: 'Flooring', itemIds: ['flooring-and-doors'],
    costCents: 12345, markupCents: 1235, chargeCents: 13580, incompleteCount: 0, amounts: { afterMarkupCents: 13580, taxCents: 0, totalCents: 13580 },
  });
  assert.equal((estimate.total as { incompleteCount: number }).incompleteCount, 0);

  const accepted = ok(call('estimate.accept', { estimateRevision: 4, requestId: 'accept-priced' }));
  const approved = (accepted.book as { lines: Array<{ lineId: string; approvedCents: number }> }).lines;
  assert.equal(approved.find(({ lineId }) => lineId === 'exterior-doors')?.approvedCents, chargeBeforeTaxCents);
}));

test('the catalog lists every operation once, with its CLI command, MCP tool, HTTP route and a strict input schema except for estimate.accept', () => {
  const names = operations.map((operation) => operation.name);
  const tools = operations.map((operation) => operation.tool);
  assert.deepEqual(names.filter((name) => name.startsWith('contract.')).sort(), [
    'contract.attach_signed_copy', 'contract.keep_paper', 'contract.read', 'contract.read_signed_copy', 'contract.record_signed', 'contract.void_signing',
  ]);
  assert.deepEqual(names.filter((name) => name.startsWith('paper.')).sort(), [
    'paper.contract', 'paper.draw', 'paper.estimate', 'paper.invoice', 'paper.keep_progress_waiver', 'paper.letterhead', 'paper.progress_waiver',
  ]);
  assert.equal(new Set(names).size, names.length);
  assert.equal(new Set(tools).size, tools.length);
  assert.deepEqual(estimateOperations.map((operation) => operation.name).sort(), [
    'document.attach', 'document.read', 'document.remove', 'estimate.import', 'estimate.move_category', 'estimate.move_item', 'estimate.move_line',
    'estimate.put_category', 'estimate.put_item', 'estimate.put_line', 'estimate.read', 'estimate.reconnect', 'estimate.remove_category',
    'estimate.remove_item', 'estimate.remove_line', 'estimate.rename_category', 'estimate.rename_item', 'estimate.rename_line',
    'estimate.set_default_markup', 'estimate.set_manual_cost', 'estimate.set_owner_item', 'estimate.set_quantity', 'estimate.set_tax_rate', 'estimate.set_taxable',
    'estimate.start', 'job.create', 'job.read', 'job.set_warranty', 'job.update_details',
    'preview.read', 'proposal.put_row', 'proposal.remove_row', 'proposal.set_overview', 'proposal.set_plans', 'proposal.set_schedule_template',
    'revision.read', 'template.read',
  ]);
  for (const entry of catalogView()) {
    assert.equal(entry.cli, `projects ${entry.name}`);
    assert.equal(entry.http[0], `POST /api/operations/${entry.name}`);
    assert.match(entry.mcpTool, /^[a-z_]+$/);
    assert.equal((entry.inputSchema as { additionalProperties: boolean }).additionalProperties, entry.name === 'estimate.accept', entry.name);
    const required = (entry.inputSchema as { required: string[] }).required;
    // A job-scoped revisioned write leads with jobId, baseRevision and requestId. Billing records are not per job:
    // each Billing write leads with its own record ID (none for settings), then baseRevision and requestId.
    if (entry.revisioned && (entry.name.startsWith('documents.') || entry.name.startsWith('theme.'))) {
      assert.deepEqual(required.slice(0, 2), ['baseRevision', 'requestId'], entry.name);
      assert.ok(!required.includes('jobId'), entry.name);
    } else if (entry.revisioned && entry.name.startsWith('billing.')) {
      const leading = required.slice(0, required.indexOf('requestId') + 1);
      assert.deepEqual(leading.slice(-2), ['baseRevision', 'requestId'], entry.name);
      assert.ok(leading.length <= 3 && !required.includes('jobId'), entry.name);
    } else if (entry.revisioned) assert.deepEqual(required.slice(0, 3), ['jobId', 'baseRevision', 'requestId']);
    if (entry.access === 'read') assert.equal(required.includes('requestId'), false);
  }
});

test('job.list reads all saved jobs with their own details and Draw standing, without changing either store', () => withStore((store) => {
  const call = caller(store);
  assert.deepEqual(ok(call('job.list', {})), { jobs: [] });
  assert.deepEqual(readdirSync(store.directory), []);
  const acceptedId = 'SYN-LIST-ACCEPTED';
  const prospectId = 'SYN-LIST-PROSPECT';
  ok(call('job.create', { jobId: prospectId, customerName: 'Sample Prospect', siteLabel: '1 Synthetic Lane' }));
  ok(call('job.create', { jobId: acceptedId, customerName: 'Sample Accepted', siteLabel: '2 Synthetic Lane' }));
  const draft = deriveDraft(templateOnDisk, acceptedId);
  const priced = draft.lines.reduce((working, line) => setQuantity(working, line.lineId, 1), draft);
  const saved = store.readJob(acceptedId)!;
  const acceptedSnapshot = { ...saved.snapshot, draft: { ...priced, taxRateBps: 0 } };
  assert.equal(store.submit(acceptedId, { opId: 'sample-draft', baseRevision: 1, snapshot: acceptedSnapshot }).status, 'accepted');
  ok(call('estimate.accept', { jobId: acceptedId, requestId: 'sample-accept', contingencyCents: 12345 }));
  const files = ['jobs.json', 'draws.json'].map((name) => join(store.directory, name));
  const before = files.map((name) => readFileSync(name));
  const expected = {
    jobs: [
      { jobId: prospectId, customerName: 'Sample Prospect', siteLabel: '1 Synthetic Lane', stage: 'prospect' },
      { jobId: acceptedId, customerName: 'Sample Accepted', siteLabel: '2 Synthetic Lane', stage: 'accepted' },
    ],
  };
  assert.deepEqual(ok(call('job.list', {})), expected);
  assert.deepEqual(ok(caller(store, person)('job.list', {})), expected);
  refused(call('job.list', { jobId: prospectId }), 'invalid_input');
  assert.deepEqual(files.map((name) => readFileSync(name)), before);
}));

test('an agent runs the whole Estimate workflow through the shared layer with the app\'s rules', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-OPS';

  // Create, replay the same create, and refuse a different create for the same job ID.
  const created = ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '' }));
  assert.equal(created.revision, 1);
  assert.deepEqual(created.createdBy, agent);
  assert.equal(ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '' })).replayed, true);
  refused(call('job.create', { jobId, customerName: 'Someone Else' }), 'job_exists');

  // Starting needs the customer name and site address, as the app's Start estimate button does.
  refused(call('estimate.start', { jobId, baseRevision: 1, requestId: 'req-start-early' }), 'details_required');
  refused(call('document.attach', { jobId, baseRevision: 1, requestId: 'req-doc-early', name: 'plan.txt', bytesBase64: 'eA==' }), 'details_required');

  // A write without a base revision is a precondition failure, not a silent write.
  const missingBase = refused(call('job.update_details', { jobId, requestId: 'req-details', siteLabel: '100 Synthetic Street' }), 'base_revision_required');
  assert.equal(httpStatus(missingBase), 428);
  const details = ok(call('job.update_details', { jobId, baseRevision: 1, requestId: 'req-details', siteLabel: '100 Synthetic Street' }));
  assert.equal(details.revision, 2);
  assert.deepEqual((details.history as { actor: Actor }).actor, agent);
  assert.equal((details.snapshot as JobSnapshot).customerName, 'Synthetic Customer');

  // Attach: empty and non-base64 files are refused; a good file is stored, read back and verified.
  refused(call('document.attach', { jobId, baseRevision: 2, requestId: 'req-empty', name: 'empty.txt', bytesBase64: '' }), 'document_empty');
  refused(call('document.attach', { jobId, baseRevision: 2, requestId: 'req-bad64', name: 'plan.txt', bytesBase64: 'not base64!' }), 'invalid_input');
  // A name with only spaces is refused as the app's upload and /draft refuse it: a 400, with nothing saved or stored.
  const blankName = refused(call('document.attach', { jobId, baseRevision: 2, requestId: 'req-blank-name', documentId: 'doc-blank-name', name: '   ', bytesBase64: 'eA==' }), 'invalid_input');
  assert.equal(httpStatus(blankName), 400);
  if (!blankName.ok) assert.equal(blankName.error.details?.field, 'name');
  assert.equal(ok(call('job.read', { jobId })).revision, 2);
  assert.equal((ok(call('job.read', { jobId })).snapshot as JobSnapshot).documents.length, 0);
  assert.equal(store.readDocument(jobId, 'doc-blank-name'), null);
  const plan = Buffer.from('Synthetic plan: 1,200 sq ft single story.\n');
  const attachInput = { jobId, baseRevision: 2, requestId: 'req-plan', name: 'synthetic-plan.txt', mediaType: 'text/plain', bytesBase64: plan.toString('base64') };
  const attached = ok(call('document.attach', attachInput));
  assert.equal(attached.revision, 3);
  const [document] = (attached.snapshot as JobSnapshot).documents;
  assert.equal(document?.id, 'doc-req-plan');
  assert.equal(document?.byteLength, plan.length);
  const readBack = ok(call('document.read', { jobId, documentId: 'doc-req-plan' }));
  assert.equal(Buffer.from(readBack.bytesBase64 as string, 'base64').equals(plan), true);
  assert.equal(readBack.sha256Verified, true);
  // Retrying the attach returns the original saved result and adds no second document.
  const attachedAgain = ok(call('document.attach', attachInput));
  assert.equal(attachedAgain.replayed, true);
  assert.equal(attachedAgain.revision, 3);
  assert.equal(ok(call('job.read', { jobId })).revision, 3);
  assert.equal((ok(call('job.read', { jobId })).snapshot as JobSnapshot).documents.length, 1);

  // Start from the template; the template is unchanged before and after.
  assert.deepEqual(ok(call('template.read', {})), templateOnDisk);
  const started = ok(call('estimate.start', { jobId, baseRevision: 3, requestId: 'req-start' }));
  assert.equal(started.revision, 4);
  refused(call('estimate.start', { jobId, baseRevision: 4, requestId: 'req-start-again' }), 'estimate_exists');

  // Quantities: whole numbers only, 0 stays 0, null stays unknown, and a missing quantity is never priced as $0.
  refused(call('estimate.set_quantity', { jobId, baseRevision: 4, requestId: 'req-q-text', lineId: 'materials', quantity: '12' }), 'invalid_input');
  refused(call('estimate.set_quantity', { jobId, baseRevision: 4, requestId: 'req-q-frac', lineId: 'materials', quantity: 1.5 }), 'invalid_input');
  refused(call('estimate.set_quantity', { jobId, baseRevision: 4, requestId: 'req-q-neg', lineId: 'materials', quantity: -1 }), 'invalid_input');
  refused(call('estimate.set_quantity', { jobId, baseRevision: 4, requestId: 'req-q-line', lineId: 'no-such-line', quantity: 1 }), 'unknown_line');
  refused(call('estimate.set_quantity', { jobId, baseRevision: 4, requestId: 'req-q-big', lineId: 'materials', quantity: Number.MAX_SAFE_INTEGER }), 'amount_out_of_range');
  assert.equal(ok(call('job.read', { jobId })).revision, 4);
  const zero = ok(call('estimate.set_quantity', { jobId, baseRevision: 4, requestId: 'req-q-zero', lineId: 'carpet', quantity: 0 }));
  assert.equal((zero.snapshot as JobSnapshot).draft?.lines.find((item) => item.lineId === 'carpet')?.quantityThousandths, 0);
  let helper = ok(call('estimate.read', { jobId }));
  assert.equal(line(helper, 'exterior-doors').projection.chargeStatus, 'missing');
  assert.equal(line(helper, 'exterior-doors').projection.chargeBeforeTaxCents, null);
  assert.match((helper.total as { label: string }).label, /Partial estimate total \(1 incomplete line\)/);
  assert.deepEqual(helper.categories, [
    { categoryId: 'rough-carpentry', code: '0600', name: 'Rough carpentry', itemIds: ['framing'], costCents: 20000, markupCents: 2000, chargeCents: 22000, incompleteCount: 0, amounts: { afterMarkupCents: 22000, taxCents: 0, totalCents: 22000 } },
    { categoryId: 'flooring', code: '0900', name: 'Flooring', itemIds: ['flooring-and-doors'], costCents: 0, markupCents: 0, chargeCents: 0, incompleteCount: 1, amounts: { afterMarkupCents: 0, taxCents: 0, totalCents: 0 } },
  ]);
  assert.deepEqual(helper.items, [
    { itemId: 'framing', categoryId: 'rough-carpentry', code: '0610', name: 'Framing', grouped: false, allowance: false, lineIds: ['materials'], costCents: 20000, markupCents: 2000, chargeCents: 22000, incompleteCount: 0, overriddenCount: 0, taxableLineCount: 1, amounts: { afterMarkupCents: 22000, taxCents: 0, totalCents: 22000 } },
    { itemId: 'flooring-and-doors', categoryId: 'flooring', code: '0910', name: 'Flooring and doors', grouped: false, allowance: false, lineIds: ['carpet', 'exterior-doors'], costCents: null, markupCents: null, chargeCents: null, incompleteCount: 1, overriddenCount: 0, taxableLineCount: 2, amounts: { afterMarkupCents: 0, taxCents: 0, totalCents: 0 } },
  ]);
  const doors = ok(call('estimate.set_quantity', { jobId, baseRevision: 5, requestId: 'req-doors', lineId: 'exterior-doors', quantity: 2 }));
  assert.equal(doors.revision, 6);
  helper = ok(call('estimate.read', { jobId }));
  assert.equal(line(helper, 'exterior-doors').calculation, '2 × $450.00 = $900.00. Cost used $900.00, plus 10% markup = $990.00 charge.');
  assert.deepEqual(helper.total, { cents: 22000 + 0 + 99000, incompleteCount: 0, label: 'Estimate total', formatted: '$1,210.00' });

  // Override, recalculate, and reconnect.
  refused(call('estimate.set_manual_cost', { jobId, baseRevision: 6, requestId: 'req-m-frac', lineId: 'materials', manualCostCents: 250.5 }), 'invalid_input');
  ok(call('estimate.set_manual_cost', { jobId, baseRevision: 6, requestId: 'req-manual', lineId: 'materials', manualCostCents: 25000 }));
  ok(call('estimate.set_quantity', { jobId, baseRevision: 7, requestId: 'req-q-15', lineId: 'materials', quantity: 15 }));
  helper = ok(call('estimate.read', { jobId }));
  const overridden = line(helper, 'materials');
  assert.equal(overridden.helper, 'disconnected');
  assert.equal(overridden.projection.proposedCostCents, 30000);
  assert.equal(overridden.projection.usedCostCents, 25000);
  assert.equal(overridden.projection.chargeBeforeTaxCents, 27500);
  const reconnectInput = { jobId, baseRevision: 8, requestId: 'req-reconnect', lineId: 'materials' };
  const reconnected = ok(call('estimate.reconnect', reconnectInput));
  assert.equal(reconnected.revision, 9);
  helper = ok(call('estimate.read', { jobId }));
  assert.equal(line(helper, 'materials').helper, 'connected');
  assert.equal(line(helper, 'materials').projection.usedCostCents, 30000);

  // A stale write is refused and leaves the saved job as it was.
  const before = ok(call('job.read', { jobId }));
  const stale = refused(call('estimate.set_quantity', { jobId, baseRevision: 8, requestId: 'req-stale', lineId: 'carpet', quantity: 3 }), 'stale_base_revision');
  assert.equal(httpStatus(stale), 409);
  if (!stale.ok) assert.deepEqual(stale.error.details, { baseRevision: 8, serverRevision: 9 });
  assert.deepEqual(ok(call('job.read', { jobId })), before);

  // The same request again replays; the same request ID for a different request is refused.
  const replay = ok(call('estimate.reconnect', reconnectInput));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 9);
  assert.deepEqual(replay.snapshot, reconnected.snapshot);
  refused(call('estimate.reconnect', { ...reconnectInput, lineId: 'carpet' }), 'request_id_reused');
  assert.deepEqual(ok(call('job.read', { jobId })), before);

  // Remove a second document; the earlier revision still lists it.
  ok(call('document.attach', { jobId, baseRevision: 9, requestId: 'req-extra', name: 'extra.txt', bytesBase64: Buffer.from('extra').toString('base64') }));
  refused(call('document.remove', { jobId, baseRevision: 10, requestId: 'req-rm-missing', documentId: 'doc-missing' }), 'unknown_document');
  ok(call('document.remove', { jobId, baseRevision: 10, requestId: 'req-rm', documentId: 'doc-req-extra' }));
  assert.equal((ok(call('revision.read', { jobId, revision: 10 })).snapshot as JobSnapshot).documents.length, 2);
  assert.equal((ok(call('job.read', { jobId })).snapshot as JobSnapshot).documents.length, 1);

  // History names the agent on every revision; revision 1 names who created the job.
  const job = ok(call('job.read', { jobId }));
  const history = job.history as Array<{ revision: number; actor: Actor; operation: string }>;
  assert.deepEqual(history.map((entry) => entry.revision), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(history.every((entry) => entry.actor.kind === 'agent' && entry.actor.label === 'Synthetic agent'), true);
  assert.equal(history.find((entry) => entry.revision === 4)?.operation, 'estimate.start');
  assert.deepEqual(ok(call('revision.read', { jobId, revision: 1 })).savedBy, agent);
  refused(call('revision.read', { jobId, revision: 99 }), 'unknown_revision');

  // The template is still exactly the file on disk.
  assert.equal(readFileSync(new URL('../src/estimate/template.json', import.meta.url), 'utf8'), templateText);
  assert.deepEqual(ok(call('template.read', { templateId: 'rough-bid-starter' })), templateOnDisk);
}));

test('the preview of a saved revision is the app\'s pinned preview of that revision', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-PREVIEW';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', customerPhone: '555-0100', siteLabel: '100 Synthetic Street' }));
  refused(call('preview.read', { jobId }), 'estimate_not_started');
  ok(call('estimate.start', { jobId, baseRevision: 1, requestId: 'req-start' }));
  ok(call('estimate.set_manual_cost', { jobId, baseRevision: 2, requestId: 'req-manual', lineId: 'materials', manualCostCents: 25000 }));
  ok(call('estimate.set_quantity', { jobId, baseRevision: 3, requestId: 'req-q', lineId: 'exterior-doors', quantity: 2 }));
  for (const revision of [2, 3, 4]) {
    const saved = ok(call('revision.read', { jobId, revision }));
    const record: LocalRecord = {
      snapshot: saved.snapshot as JobSnapshot,
      baseRevision: revision,
      pending: null,
      conflict: null,
      tabNotice: null,
      saveState: 'synced',
      documentSync: {},
      documentLocal: {},
      pinnedPreview: null,
      localRevision: 7,
      stored: true,
      browserSaveError: false,
    };
    const app = pinSavedRevision(record, templateOnDisk).pinnedPreview?.packet;
    const preview = ok(call('preview.read', { jobId, revision }));
    assert.deepEqual(preview.packet, app);
    assert.equal(preview.signed, 'not_accepted');
  }
  const latest = ok(call('preview.read', { jobId }));
  assert.equal(latest.revision, 4);
  assert.equal((latest.labels as { contractorCharge: string }).contractorCharge, '$1,265.00');
  const business = { name: 'Synthetic Builder', address: '101 Synthetic Street', phone: '555-0100', email: '' };
  ok(call('documents.load_wording', { baseRevision: 1, requestId: 'preview-wording',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': { body: 'Proposed charge {contractAmount} for {customer}.' } } },
  }));
  loadSyntheticNoticeForm(call);
  ok(call('billing.update_settings', {
    baseRevision: 1, requestId: 'preview-settings',
    business: { ...business, signerName: 'Synthetic Signer', signerTitle: 'Manager' },
  }));
  const packet = ok(call('preview.read', { jobId, revision: 3 })).packet as Packet;
  assert.equal(packet.schema, 'estimate-packet/v2');
  assert.equal(packet.revision, 3);
  assert.deepEqual(packet.business, business);
  assert.deepEqual(packet.contract, {
    wording: 'Proposed charge $275.00 for Synthetic Customer.', signerName: 'Synthetic Signer', signerTitle: 'Manager', terms: null,
  });
}));

function appSave(store: JobStore, jobId: string, opId: string, baseRevision: number, snapshot: unknown) {
  return saveAppSnapshot(store, jobId, { opId, baseRevision, snapshot }, person, () => 'x');
}

function appRefusal(run: () => unknown, code: string, reason?: RegExp) {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof OperationFailure, `expected an operation refusal, got ${String(error)}`);
    assert.equal(error.code, code);
    if (reason) assert.match(error.message, reason);
    return;
  }
  assert.fail(`expected ${code}`);
}

function seedOwnerEstimate(store: JobStore, jobId: string, grouped: boolean) {
  const draft = deriveDraft(templateOnDisk, jobId);
  const base = draft.lines[0]!;
  return store.createJob(jobId, {
    jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '1 Synthetic Way', templateId: draft.templateId, documents: [],
    draft: { ...draft, taxRateBps: 0, categories: draft.categories.filter(({ categoryId }) => categoryId === base.categoryId),
      items: [{ itemId: 'framing-item', categoryId: base.categoryId, name: 'Framing', code: '' },
        { itemId: 'fixture-item', categoryId: base.categoryId, name: 'Fixture', code: '', grouped }],
      lines: [{ ...base, itemId: 'framing-item', lineId: 'framing', name: 'Framing', quantityThousandths: 1000, unitCostCents: 10000, markupBps: 0 },
        { ...base, itemId: 'fixture-item', lineId: 'fixture', name: 'Fixture', quantityThousandths: grouped ? 333 : 1000, unitCostCents: grouped ? 1 : 20000, markupBps: 2500 },
        ...(grouped ? [{ ...base, itemId: 'fixture-item', lineId: 'fixture-2', name: 'Fixture trim', quantityThousandths: 333, unitCostCents: 1, markupBps: 2500 }] : []),
      ],
    },
  });
}

test('owner marking preserves project cost, old snapshots, exact pricing on return and first acceptance history', () => withStore((store) => {
  const jobId = 'synthetic-owner-items';
  seedOwnerEstimate(store, jobId, false);
  const call = (name: string, input: Record<string, unknown> = {}) => caller(store)(name, { jobId, ...input });
  const mark = { lineId: 'fixture', ownerSupplied: true, requestId: 'mark', baseRevision: 1 };
  const before = ok(call('estimate.read'));
  assert.equal((before.amounts as { totalCents: number }).totalCents, 35000);
  refused(runOperation(store, 'estimate.set_owner_item', { jobId, ...mark }, person, undefined, undefined, false), 'forbidden');
  assert.equal(store.readJob(jobId)?.revision, 1);
  const saved = ok(call('estimate.set_owner_item', mark));
  assert.equal(saved.revision, 2);
  assert.equal(ok(call('estimate.set_owner_item', mark)).replayed, true);
  refused(call('estimate.set_owner_item', { ...mark, ownerSupplied: false }), 'request_id_reused');
  assert.deepEqual(ok(call('estimate.read')).projectCost, { cents: 30000, incompleteCount: 0 });
  const working = ok(call('preview.read')).packet as Packet;
  assert.equal(working.contractorChargeCents, 10000);
  assert.deepEqual(working.ownerPaid, [{ id: 'estimate:fixture', text: 'Fixture', costCents: 20000, responsibility: 'Owner', contractorChargeCents: 0 }]);
  const cached = structuredClone(store.readJob(jobId)!.snapshot);
  for (const row of cached.draft!.lines) delete row.ownerSupplied;
  cached.notes = 'Old browser revision with an unrelated edit';
  appSave(store, jobId, 'old-cache', 2, cached);
  assert.equal(store.readJob(jobId)?.snapshot.draft?.lines[1]?.ownerSupplied, true);
  const returned = ok(call('estimate.set_owner_item', { ...mark, ownerSupplied: false, requestId: 'return', baseRevision: 3 }));
  assert.deepEqual((returned.snapshot as JobSnapshot).draft?.lines, store.readRevision(jobId, 1)?.snapshot.draft?.lines);
  assert.equal((ok(call('preview.read')).packet as Packet).contractorChargeCents, 35000);
  ok(call('estimate.set_owner_item', { ...mark, requestId: 'mark-again', baseRevision: 4 }));
  const accepted = ok(call('estimate.accept', { estimateRevision: 5, requestId: 'accept' }));
  const book = accepted.book as DrawBook;
  assert.deepEqual(book.lines.map(({ lineId, approvedCents }) => [lineId, approvedCents]), [['framing', 10000]]);
  assert.deepEqual(book.ownerItems, [{ lineId: 'fixture', label: 'Fixture', costCents: 20000,
    dormant: { contractorCents: 25000, taxCents: 0, taxableGrossCents: 25000 }, children: [{ lineId: 'fixture', costCents: 20000 }] }]);
  const packet = ok(call('estimate.lock_status')).packet as Packet;
  const keptBefore = ok(call('paper.estimate', { revision: 5 })).sha256;
  assert.match(String(keptBefore), /^[a-f0-9]{64}$/);
  let revision = revisionOf(call('contract.record_signed', { baseRevision: accepted.revision, requestId: 'sign', signedBy: 'Synthetic Customer', signedOn: '2020-01-01' }));
  const signings = (ok(call('contract.read')).data as { signings: unknown[] }).signings;
  assert.equal(signings.length, 1);
  revision = revisionOf(call('draws.create_draft', { baseRevision: revision, requestId: 'create-draw', drawId: 'draw-1' }));
  const drawWrite = { baseRevision: revision, drawId: 'draw-1' };
  refused(call('draws.set_line_amount', { ...drawWrite, requestId: 'bill-owner', lineId: 'fixture', currentCents: 1 }), 'owner_item_not_billable');
  revision = revisionOf(call('draws.set_line_amount', { ...drawWrite, requestId: 'bill-contract', lineId: 'framing', currentCents: 2500 }));
  revision = revisionOf(call('draws.issue_draw', { ...drawWrite, baseRevision: revision, requestId: 'issue' }));
  const issued = ok(call('paper.draw', { drawId: 'draw-1' }));
  assert.match(String(issued.sha256), /^[a-f0-9]{64}$/);
  refused(call('estimate.set_owner_item', { ...mark, ownerSupplied: false, requestId: 'locked', baseRevision: 5 }), 'estimate_locked');
  const refusedUnlock = call('estimate.unlock', { baseRevision: revision, requestId: 'unlock', reason: 'Synthetic check' });
  ok(refusedUnlock);
  refused(call('estimate.set_owner_item', { ...mark, ownerSupplied: false, requestId: 'unlocked', baseRevision: 5 }), 'estimate_locked');
  assert.equal((ok(call('preview.read', { revision: 5 })).packet as Packet).digest, packet.digest);
  assert.equal(ok(call('paper.estimate', { revision: 5 })).sha256, keptBefore);
  assert.deepEqual((ok(call('contract.read')).data as { signings: unknown[] }).signings, signings);
  assert.deepEqual(ok(call('paper.draw', { drawId: 'draw-1' })).sha256, issued.sha256);
}));

test('owner marking uses the entire grouped row and keeps exact dormant cents and missing raw cost', () => withStore((store) => {
  const jobId = 'synthetic-owner-group';
  seedOwnerEstimate(store, jobId, true);
  const call = (name: string, input: Record<string, unknown> = {}) => caller(store)(name, { jobId, ...input });
  const inputs = { baseRevision: 1, requestId: 'group-owner', ownerSupplied: true };
  refused(call('estimate.set_owner_item', { ...inputs, lineId: 'fixture' }), 'invalid_input');
  const before = ok(call('preview.read')).packet as Packet;
  assert.equal(before.lines.find(({ id }) => id === groupedEstimateRowId('fixture-item'))?.chargeCents, 1);
  ok(call('estimate.set_owner_item', { ...inputs, itemId: 'fixture-item' }));
  refused(call('estimate.move_line', { lineId: 'framing', itemId: 'fixture-item', baseRevision: 2, requestId: 'mix', beforeLineId: null }), 'invalid_input');
  const returned = ok(call('estimate.set_owner_item', { ...inputs, ownerSupplied: false, itemId: 'fixture-item', baseRevision: 2, requestId: 'return' }));
  assert.equal(returned.revision, 3);
  assert.deepEqual((ok(call('preview.read')).packet as Packet).lines, before.lines);
  ok(call('estimate.set_owner_item', { ...inputs, itemId: 'fixture-item', baseRevision: 3, requestId: 'mark-again' }));
  ok(call('estimate.set_quantity', { lineId: 'fixture-2', quantityThousandths: null, baseRevision: 4, requestId: 'missing-cost' }));
  const packet = ok(call('preview.read')).packet as Packet;
  assert.equal(packet.ownerPaid[0]?.costCents, null);
  assert.equal(packet.ownerPaidUnknownCount, 1);
  const accepted = ok(call('estimate.accept', { estimateRevision: 5, requestId: 'accept' })).book as DrawBook;
  assert.deepEqual(accepted.ownerItems?.[0], { lineId: groupedEstimateRowId('fixture-item'), label: 'Fixture', costCents: null,
    dormant: null, children: [{ lineId: 'fixture', costCents: 0 }, { lineId: 'fixture-2', costCents: null }] });
}));

test('reaccepting owner items refreshes the Draw budget from the kept proposal while preserving the first basis and papers', () => withStore((store) => {
  const jobId = 'synthetic-owner-reaccept';
  seedOwnerEstimate(store, jobId, true);
  const call = (name: string, input: Record<string, unknown> = {}) => caller(store)(name, { jobId, ...input });
  const settings = caller(store);
  ok(settings('billing.update_settings', { baseRevision: 1, requestId: 'business', business: syntheticContractBusiness }));
  const { terms, defectNotice, customerNotice } = syntheticContractWording;
  ok(settings('documents.load_wording', { baseRevision: 1, requestId: 'wording', pack: {
    schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
    papers: {
      'contract.terms': { body: terms.body },
      'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
      'contract.customer_notice': { title: customerNotice.title, citation: customerNotice.citation, body: customerNotice.body, note: customerNotice.note },
    },
  } }));
  loadSyntheticNoticeForm(settings);
  let estimateRevision = revisionOf(call('estimate.put_line', {
    baseRevision: 1, requestId: 'price-fixture', lineId: 'fixture', quantityThousandths: 1000, unitCostCents: 15000,
  }));
  estimateRevision = revisionOf(call('estimate.put_line', {
    baseRevision: estimateRevision, requestId: 'price-trim', lineId: 'fixture-2', quantityThousandths: 1000, unitCostCents: 5000,
  }));
  const firstRevision = revisionOf(call('estimate.set_owner_item', {
    baseRevision: estimateRevision, requestId: 'mark', itemId: 'fixture-item', ownerSupplied: true,
  }));
  let drawRevision = revisionOf(call('estimate.accept', { estimateRevision: firstRevision, requestId: 'accept' }));
  const firstPacket = ok(call('estimate.lock_status')).packet as Packet;
  const firstBook = (ok(call('draws.get_book')).data as { book: DrawBook }).book;
  const groupId = groupedEstimateRowId('fixture-item');
  const dormant = { contractorCents: 25000, taxCents: 0, taxableGrossCents: 25000 };
  assert.deepEqual(firstBook.ownerItems, [{ lineId: groupId, label: 'Fixture', costCents: 20000, dormant,
    children: [{ lineId: 'fixture', costCents: 15000 }, { lineId: 'fixture-2', costCents: 5000 }] }]);
  assert.equal(firstPacket.ownerPaid[0]?.costCents, 20000);
  drawRevision = revisionOf(call('contract.keep_paper', {
    baseRevision: drawRevision, requestId: 'keep-contract', estimateRevision: firstRevision, packetDigest: firstPacket.digest,
  }));
  const firstContract = ok(call('paper.contract', { revision: firstRevision }));
  drawRevision = revisionOf(call('contract.record_signed', {
    baseRevision: drawRevision, requestId: 'sign', signedBy: 'Synthetic Customer', signedOn: '2020-01-01',
    estimateRevision: firstRevision, packetDigest: firstPacket.digest, contractPaperSha256: firstContract.sha256,
  }));
  const firstSignings = (ok(call('contract.read')).data as { signings: unknown[] }).signings;
  assert.equal(firstSignings.length, 1);
  const drawId = 'draw-1';
  drawRevision = revisionOf(call('draws.create_draft', { baseRevision: drawRevision, requestId: 'draft', drawId }));
  drawRevision = revisionOf(call('draws.set_line_amount', {
    baseRevision: drawRevision, requestId: 'bill', drawId, lineId: 'framing', currentCents: 2500,
  }));
  const issued = ok(call('draws.issue_draw', { baseRevision: drawRevision, requestId: 'issue', drawId }));
  const { invoiceId } = issued.invoice as { invoiceId: string };
  const papers = [
    ['paper.estimate', { revision: firstRevision }], ['paper.contract', { revision: firstRevision }],
    ['paper.draw', { drawId }], ['paper.invoice', { invoiceId }],
  ] as const;
  const readPapers = () => papers.map(([operation, input]) => {
    const { sha256, bytesBase64 } = ok(operation === 'paper.invoice' ? settings(operation, input) : call(operation, input));
    assert.match(String(sha256), /^[a-f0-9]{64}$/);
    assert.ok(typeof bytesBase64 === 'string' && bytesBase64.length > 0);
    return { sha256, bytesBase64 };
  });
  const originals = readPapers();

  ok(call('estimate.unlock', { baseRevision: issued.revision, requestId: 'unlock', reason: 'Revise the owner cost' }));
  refused(call('estimate.set_owner_item', { baseRevision: firstRevision, requestId: 'return', itemId: 'fixture-item', ownerSupplied: false }), 'estimate_locked');
  refused(call('estimate.put_item', { baseRevision: firstRevision, requestId: 'ungroup', itemId: 'fixture-item', grouped: false }), 'estimate_locked');
  estimateRevision = revisionOf(call('estimate.put_line', { baseRevision: firstRevision, requestId: 'revise-cost', lineId: 'fixture', unitCostCents: 17345 }));
  estimateRevision = revisionOf(call('estimate.rename_item', { baseRevision: estimateRevision, requestId: 'revise-label', itemId: 'fixture-item', name: 'Revised Fixture' }));
  ok(call('estimate.accept', { estimateRevision, requestId: 'reaccept' }));

  const revised = ok(call('estimate.lock_status')).packet as Packet;
  assert.notEqual(revised.digest, firstPacket.digest);
  assert.equal(revised.contractorChargeCents, 10000);
  assert.deepEqual(revised.ownerPaid.map(({ text, costCents }) => ({ text, costCents })), [{ text: 'Revised Fixture', costCents: 22345 }]);
  const { model } = ok(call('paper.estimate', { revision: estimateRevision, preview: true })).preview as ProposalPaperDocument;
  assert.deepEqual(model.ownerSupplied, [{ text: 'Revised Fixture', amount: '$223.45', costCents: 22345 }]);
  const contract = ok(call('paper.contract', { preview: true })).preview as { proposal: ProposalPaperDocument };
  assert.deepEqual(contract.proposal.model.ownerSupplied, model.ownerSupplied);
  const { book, summary } = ok(call('draws.get_book')).data as { book: DrawBook; summary: { contractCents: number } };
  assert.deepEqual(book.lines.map(({ lineId, approvedCents }) => [lineId, approvedCents]), [['framing', 10000]]);
  assert.equal(summary.contractCents, 10000);
  assert.deepEqual(book.ownerItems, [{ lineId: groupId, label: 'Revised Fixture', costCents: 22345, dormant,
    children: [{ lineId: 'fixture', costCents: 17345 }, { lineId: 'fixture-2', costCents: 5000 }] }]);
  assert.deepEqual(ok(call('preview.read', { revision: firstRevision })).packet, firstPacket);
  assert.deepEqual((ok(call('contract.read')).data as { signings: unknown[] }).signings, firstSignings);
  assert.deepEqual(readPapers(), originals);
}));

function acceptedOwnerFixture(store: JobStore, jobId: string) {
  const settings = caller(store);
  const call = (name: string, input: Record<string, unknown> = {}) => settings(name, { jobId, ...input });
  const record = () => drawsStoreFor(store).read(jobId)!;
  const write = (name: string, requestId: string, input: Record<string, unknown> = {}) =>
    call(name, { baseRevision: record().revision, requestId, ...input });
  const quote = (action: 'mark' | 'return', lineId = 'fixture') => {
    const { baseRevision, estimateRevision, packetDigest, signedCents, deltaCents } =
      ok(call('draws.owner_item_quote', { lineId, action }));
    return { baseRevision, estimateRevision, packetDigest, signedCents, deltaCents, lineId, action };
  };
  return { call, settings, record, write, quote };
}

test('accepted owner adjustment clears $25 once, returns exactly $250, and preserves signed and issued bytes', () => withStore((store) => {
  const jobId = 'synthetic-accepted-owner';
  seedOwnerEstimate(store, jobId, false);
  const { call, settings, record, write, quote } = acceptedOwnerFixture(store, jobId);
  ok(settings('billing.update_settings', { baseRevision: 1, requestId: 'business', business: syntheticContractBusiness }));
  const { terms, defectNotice, customerNotice } = syntheticContractWording;
  ok(settings('documents.load_wording', { baseRevision: 1, requestId: 'wording', pack: {
    schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
    papers: {
      'contract.terms': { body: terms.body },
      'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
      'contract.customer_notice': { title: customerNotice.title, citation: customerNotice.citation, body: customerNotice.body, note: customerNotice.note },
    },
  } }));
  loadSyntheticNoticeForm(settings);
  const estimateRevision = 1;
  ok(call('estimate.accept', { estimateRevision, requestId: 'accept', contingencyCents: 5000 }));
  const { digest: packetDigest } = ok(call('estimate.lock_status')).packet as Packet;
  ok(write('contract.keep_paper', 'keep', { estimateRevision, packetDigest }));
  const contractPaperSha256 = ok(call('paper.contract')).sha256;
  const document = { fileName: 'synthetic.txt', mediaType: 'text/plain' };
  const documentBase64 = Buffer.from('Synthetic signed copy').toString('base64');
  ok(write('contract.record_signed', 'sign', { estimateRevision, packetDigest, contractPaperSha256,
    signedBy: 'Synthetic Customer', signedOn: '2020-01-01', document, documentBase64 }));
  ok(write('draws.create_draft', 'historical', { drawId: 'historical' }));
  ok(write('draws.set_line_amount', 'older-amount', { drawId: 'historical', lineId: 'framing', currentCents: 1000 }));
  const { invoice } = ok(write('draws.issue_draw', 'issue', { drawId: 'historical' }));
  const { invoiceId } = invoice as { invoiceId: string };
  const readHistory = () => {
    const packet = ok(call('estimate.lock_status')).packet;
    const { signings } = ok(call('contract.read')).data as { signings: unknown[] };
    const copies = [
      ok(call('paper.estimate', { revision: estimateRevision })), ok(call('paper.contract', { revision: estimateRevision })),
      ok(call('paper.draw', { drawId: 'historical' })), ok(settings('paper.invoice', { invoiceId })),
    ].map(({ sha256, bytesBase64 }) => {
      assert.equal(createHash('sha256').update(Buffer.from(bytesBase64 as string, 'base64')).digest('hex'), sha256);
      return { sha256, bytesBase64 };
    });
    const signedCopy = ok(call('contract.read_signed_copy', { signingId: 'sign' })).data;
    return { packet, signings, copies, signedCopy, historical: record().book.draws[0], estimate: store.readJob(jobId) };
  };
  const historical = readHistory();
  ok(write('draws.add_change_order', 'change', { changeOrder: {
    changeOrderId: 'change', description: 'Synthetic added work', amountCents: 2500, taxable: false,
  } }));
  ok(write('draws.approve_change_order', 'approve-change', { changeOrderId: 'change', approvedBy: 'Synthetic Customer', approvedOn: '2020-01-01' }));
  const drawId = 'working';
  ok(write('draws.create_draft', 'draft', { drawId }));
  ok(write('draws.set_line_amount', 'fixture-amount', { drawId, lineId: 'fixture', currentCents: 2500 }));
  const laterDraft = 'later-draft';
  ok(write('draws.create_draft', 'later-draft', { drawId: laterDraft }));
  ok(write('draws.set_line_amount', 'later-amount', { drawId: laterDraft, lineId: 'fixture', currentCents: 315 }));
  const stale = quote('mark');
  ok(write('draws.set_line_amount', 'framing-amount', { drawId, lineId: 'framing', currentCents: 500 }));
  const before = record();
  const marked = { ...quote('mark'), requestId: 'mark' };
  const nonOwner = (name: string, input: Record<string, unknown>) => runOperation(store, name, { jobId, ...input }, person, undefined, undefined, false);
  refused(nonOwner('draws.owner_item_quote', { lineId: 'fixture', action: 'mark' }), 'forbidden');
  refused(nonOwner('draws.adjust_owner_item', marked), 'forbidden');
  assert.equal((ok(nonOwner('estimate.lock_status', {}))).canAdjustOwnerItems, false);
  refused(call('draws.adjust_owner_item', { ...stale, requestId: marked.requestId }), 'stale_base_revision');
  refused(call('draws.adjust_owner_item', { ...marked, deltaCents: -1 }), 'estimate_revision_changed');
  assert.deepEqual(record(), before);
  const saved = ok(call('draws.adjust_owner_item', marked));
  const book = record().book;
  // The change log's host business day is derived on every read and never written to the book.
  assert.deepEqual((ok(call('draws.get_book')).data as { ownerItemDays: unknown }).ownerItemDays,
    { mark: localBusinessDate('2026-01-02T03:04:05.000Z') });
  assert.equal('ownerItemDays' in book, false);
  assert.equal(saved.revision, before.revision + 1);
  const receipt = book.ownerItemAdjustments![0]!;
  assert.deepEqual(receipt.cleared, [
    { drawId, currentCents: 2500, percentCompleteBps: null },
    { drawId: laterDraft, currentCents: 315, percentCompleteBps: null },
  ]);
  assert.deepEqual([receipt.signedCents, receipt.deltaCents, receipt.owner.costCents, receipt.actor, receipt.at],
    [35000, -25000, 20000, agent, '2026-01-02T03:04:05.000Z']);
  assert.deepEqual(book.draws[1]?.entries, before.book.draws[1]?.entries.filter(({ lineId }) => lineId !== 'fixture'));
  assert.deepEqual(book.draws[2]?.entries, before.book.draws[2]?.entries.filter(({ lineId }) => lineId !== 'fixture'));
  assert.deepEqual(book.lines.map(({ lineId }) => lineId), ['framing', 'change']);
  const command = { type: 'set_line_amount', drawId, lineId: 'fixture', currentCents: 1700 } as const;
  const local = enqueue(localFromServer(jobId, { book: before.book, revision: before.revision, invoices: {} }), command, () => 'offline-amount');
  assert.ok(local.ok);
  const recovered = keepDeviceEdits(adoptNewerServer(local.record, { book, revision: record().revision, invoices: {} }), () => 'reviewed-amount');
  assert.deepEqual(shownBook(recovered).draws[1]?.entries, book.draws[1]?.entries);
  const next = nextSend(recovered)!;
  refused(call('draws.set_line_amount', { baseRevision: next.baseRevision, requestId: next.requestId, drawId, lineId: 'fixture', currentCents: 1700 }),
    'owner_item_not_billable');
  const reduced = { signedCents: 35000, operativeCents: 10000, adjustmentCents: -25000, basis: 'signed' };
  assert.deepEqual(ok(call('estimate.read')).projectCost, { cents: 30000, incompleteCount: 0 });
  assert.deepEqual(ok(call('estimate.read')).ownerContract, reduced);
  assert.equal(ok(call('estimate.read', { revision: estimateRevision })).ownerContract, undefined);
  for (const operation of ['draws.get_book', 'contract.read']) {
    assert.deepEqual((ok(call(operation)).data as { ownerContract: unknown }).ownerContract, reduced);
  }
  const draftPacket = buildDraftPacketPreview(book, drawId);
  assert.deepEqual(draftPacket.ownerAdjustments, { ...reduced, entries: [{ label: 'Fixture', at: receipt.at, deltaCents: -25000 }] });
  assert.equal(draftPacket.totals.contractCents, 17500);
  assert.deepEqual(draftPacket.invoiceLines?.map(({ lineId }) => lineId), ['framing']);
  const draftPaper = drawPaper(draftPacket, syntheticContractBusiness);
  const cover = draftPaper.sections?.[0];
  assert.ok(cover?.kind === 'page');
  const contractMetrics = cover.blocks.flatMap((block) => block.kind === 'metric-boxes' ? block.entries : []);
  assert.deepEqual(contractMetrics.slice(0, 3), [
    { label: 'Signed contract', value: '$350.00' }, { label: 'Operative contract', value: '$100.00' },
    { label: 'Working Draw allocation', value: '$175.00' },
  ]);
  assert.match(JSON.stringify(draftPaper), /Owner item adjustments/);
  assert.match(String(ok(call('paper.draw', { drawId })).sha256), /^[a-f0-9]{64}$/);
  refused(write('draws.set_line_amount', 'bill-owner', { drawId, lineId: 'fixture', currentCents: 1 }), 'owner_item_not_billable');
  assert.deepEqual(readHistory(), historical);

  const agreement = { adjustmentId: 'mark', document, documentBase64: '' };
  refused(write('draws.attach_owner_item_agreement', 'agreement', agreement), 'document_empty');
  assert.equal(record().revision, saved.revision);
  ok(write('draws.attach_owner_item_agreement', 'agreement', { ...agreement, documentBase64 }));
  assert.deepEqual((ok(call('draws.read_owner_item_agreement', { adjustmentId: 'mark' })).data as { bytesBase64: string }).bytesBase64, documentBase64);
  assert.deepEqual(record().book.ownerItemAdjustments, book.ownerItemAdjustments);

  ok(call('draws.adjust_owner_item', { ...quote('return'), requestId: 'return' }));
  const returned = record();
  assert.deepEqual(returned.book.lines, before.book.lines);
  assert.deepEqual(returned.book.draws[1]?.entries, book.draws[1]?.entries);
  assert.deepEqual(returned.book.draws[2]?.entries, book.draws[2]?.entries);
  assert.deepEqual(returned.book.ownerItemAdjustments?.map(({ deltaCents }) => deltaCents), [-25000, 25000]);
  assert.deepEqual(ok(call('estimate.read')).ownerContract, { signedCents: 35000, operativeCents: 35000, adjustmentCents: 0, basis: 'signed' });
  assert.equal(ok(call('draws.adjust_owner_item', marked)).replayed, true);
  assert.deepEqual(record(), returned);
  assert.deepEqual(readHistory(), historical);

  ok(call('draws.adjust_owner_item', { ...quote('mark'), requestId: 'mark-for-reacceptance' }));
  ok(write('estimate.unlock', 'unlock-without-edit', { reason: 'Synthetic check without editing the estimate' }));
  ok(call('estimate.accept', { estimateRevision, requestId: 'accept-without-edit' }));
  assert.equal((ok(call('estimate.lock_status')).packet as Packet).digest, packetDigest);
  assert.deepEqual(ok(call('estimate.read')).ownerContract, reduced);
  ok(write('estimate.unlock', 'unlock', { reason: 'Update unrelated proposal wording' }));
  const revised = revisionOf(call('proposal.set_overview', { baseRevision: estimateRevision, requestId: 'revise-overview', overview: 'Revised synthetic overview.' }));
  ok(call('estimate.accept', { estimateRevision: revised, requestId: 'accept-revised' }));
  const newLock = ok(call('estimate.lock_status'));
  const latest = newLock.packet as Packet;
  assert.deepEqual(latest.lines.map(({ id }) => id), ['framing'], 'new acceptance lists only contractor scope');
  assert.equal(latest.contractorChargeCents, 10000);
  assert.deepEqual(latest.ownerPaid.map(({ text, costCents }) => [text, costCents]), [['Fixture', 20000]]);
  assert.equal(readEstimateDraft(newLock.acceptedDraft as NonNullable<JobSnapshot['draft']>).lines.find(({ lineId }) => lineId === 'fixture')?.ownerSupplied, true);
  assert.equal(newLock.acceptedProjectCostCents, 30000);
  assert.equal((ok(call('paper.estimate', { revision: revised, preview: true })).preview as ProposalPaperDocument).model.ownerSupplied[0]?.text, 'Fixture');
  const composed = ok(call('paper.contract', { revision: revised, preview: true })).preview as { proposal: ProposalPaperDocument };
  assert.equal(composed.proposal.model.ownerSupplied[0]?.text, 'Fixture');
  assert.equal((ok(call('draws.get_book')).data as { summary: { contractCents: number } }).summary.contractCents, 17500);
  assert.equal((ok(call('estimate.read')).ownerContract as { operativeCents: number }).operativeCents, 10000);
  const newStanding = ok(call('contract.read')).data as { status: string; ownerContract: { signedCents: number; operativeCents: number }; signings: unknown[] };
  assert.equal(newStanding.status, 'needs_signature');
  assert.deepEqual(newStanding.ownerContract, { signedCents: 10000, operativeCents: 10000, adjustmentCents: 0, basis: 'accepted' });
  const newDraw = buildDraftPacketPreview(record().book, drawId);
  assert.equal(newDraw.ownerAdjustments?.basis, 'accepted');
  assert.ok(newDraw.ownerAdjustments?.entries.every((entry) => entry.includedInAcceptance));
  assert.match(JSON.stringify(drawPaper(newDraw, syntheticContractBusiness)), /Included in acceptance/);
  assert.deepEqual(newStanding.signings, historical.signings);
  assert.equal((ok(call('preview.read', { revision: estimateRevision })).packet as Packet).digest, packetDigest);
  assert.deepEqual(readHistory().copies, historical.copies);
  assert.deepEqual(ok(call('contract.read_signed_copy', { signingId: 'sign' })).data, historical.signedCopy);
  assert.equal(quote('return').deltaCents, 25000);
  ok(call('draws.adjust_owner_item', { ...quote('return'), requestId: 'return-after-reacceptance' }));
  assert.equal((ok(call('estimate.read')).ownerContract as { operativeCents: number }).operativeCents, 35000);
  assert.deepEqual(record().book.draws[1]?.entries, book.draws[1]?.entries);
}));

test('accepted owner adjustments use the exact taxable group and the first verified dormant basis', () => withStore((store) => {
  for (const initiallyOwned of [false, true]) {
    const jobId = initiallyOwned ? 'synthetic-dormant-owner' : 'synthetic-tax-owner';
    seedOwnerEstimate(store, jobId, true);
    const { call, quote, record } = acceptedOwnerFixture(store, jobId);
    let revision = 1;
    function edit(name: string, input: Record<string, unknown>) {
      revision = revisionOf(call(name, { baseRevision: revision, requestId: `estimate-${revision}`, ...input }));
    }
    edit('estimate.set_taxable', { lineIds: ['framing'], taxable: false });
    edit('estimate.set_tax_rate', { taxRateBps: 825 });
    edit('estimate.put_line', { lineId: 'fixture', quantityThousandths: 1000, unitCostCents: 15000 });
    edit('estimate.put_line', { lineId: 'fixture-2', quantityThousandths: 1000, unitCostCents: 5000 });
    if (initiallyOwned) edit('estimate.set_owner_item', { itemId: 'fixture-item', ownerSupplied: true });
    ok(call('estimate.accept', { estimateRevision: revision, requestId: 'accept' }));
    const groupId = groupedEstimateRowId('fixture-item');
    if (!initiallyOwned) {
      refused(call('draws.owner_item_quote', { lineId: 'fixture-2', action: 'mark' }), 'owner_item_target');
      const mark = quote('mark', groupId);
      assert.equal(mark.deltaCents, -27063);
      ok(call('draws.adjust_owner_item', { ...mark, requestId: 'mark' }));
      assert.deepEqual(record().book.ownerItems?.[0]?.children, [{ lineId: 'fixture', costCents: 15000 }, { lineId: 'fixture-2', costCents: 5000 }]);
    }
    const returned = quote('return', groupId);
    assert.equal(returned.deltaCents, 27063);
    ok(call('draws.adjust_owner_item', { ...returned, requestId: 'return' }));
    const group = record().book.lines.find(({ lineId }) => lineId === groupId)!;
    assert.equal(group.approvedCents, 27063);
    assert.equal(group.group?.taxableGrossCents, 27063);
    assert.deepEqual(group.group?.children.map(({ lineId }) => lineId), ['fixture', 'fixture-2']);
    assert.equal((ok(call('estimate.read')).ownerContract as { operativeCents: number }).operativeCents, 37063);
    if (initiallyOwned) {
      ok(call('estimate.unlock', { baseRevision: record().revision, requestId: 'revise-owner-budget', reason: 'Synthetic owner cost update' }));
      edit('estimate.put_line', { lineId: 'fixture', unitCostCents: 17500 });
      ok(call('estimate.accept', { estimateRevision: revision, requestId: 'accept-revised-budget' }));
      const lock = ok(call('estimate.lock_status'));
      const packet = lock.packet as Packet;
      assert.equal(packet.ownerPaid.length, 0, 'return stays in contractor scope on the new acceptance');
      assert.equal(packet.contractorChargeCents, 37063, 'the accepted contractor price uses its original dormant terms');
      assert.equal(lock.acceptedProjectCostCents, 32500, 'the revised raw project cost stays visible');
      assert.equal((ok(call('estimate.read')).ownerContract as { operativeCents: number }).operativeCents, 37063);
    }
  }
}));

test('accepted owner marking refuses issued billing even after void, reopen and draft removal', () => withStore((store) => {
  const jobId = 'synthetic-owner-with-issued-billing';
  seedOwnerEstimate(store, jobId, false);
  const { call, settings, record, write } = acceptedOwnerFixture(store, jobId);
  ok(call('estimate.accept', { estimateRevision: 1, requestId: 'accept' }));
  ok(write('contract.record_signed', 'sign', { signedBy: 'Synthetic Customer', signedOn: '2020-01-01' }));
  const drawId = 'issued-fixture';
  ok(write('draws.create_draft', 'draft', { drawId }));
  ok(write('draws.set_line_amount', 'fixture-amount', { drawId, lineId: 'fixture', currentCents: 2500 }));
  const { invoice } = ok(write('draws.issue_draw', 'issue', { drawId }));
  const { invoiceId } = invoice as { invoiceId: string };
  const check = () => {
    const before = record();
    refused(call('draws.owner_item_quote', { lineId: 'fixture', action: 'mark' }), 'owner_item_issued');
    assert.deepEqual(record(), before);
  };
  check();
  const { revision: baseRevision } = ok(settings('billing.get_invoice', { invoiceId })).invoice as { revision: number };
  ok(settings('billing.void_invoice', { invoiceId, baseRevision, requestId: 'void', reason: 'Synthetic correction' }));
  ok(write('draws.reopen_draw', 'reopen', { drawId }));
  check();
  ok(write('draws.remove_draft', 'remove', { drawId }));
  check();
  const path = join(store.directory, 'draws.json');
  const damaged = JSON.parse(readFileSync(path, 'utf8'));
  const issueRevision = record().history.find(({ operation }) => operation === 'draws.issue_draw')!.revision;
  delete damaged.jobs[jobId].snapshots[issueRevision];
  writeFileSync(path, JSON.stringify(damaged));
  refused(call('draws.owner_item_quote', { lineId: 'fixture', action: 'mark' }), 'owner_item_unverified');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), damaged);
}));

test('accepted owner marking leaves customer purchases and the exact Contingency return to their own operations', () => withStore((store) => {
  const jobId = 'synthetic-owner-interlocks';
  seedOwnerEstimate(store, jobId, false);
  const { call, record, write, quote } = acceptedOwnerFixture(store, jobId);
  ok(call('estimate.accept', { estimateRevision: 1, requestId: 'accept', contingencyCents: 1000 }));
  const drawId = 'working';
  ok(write('draws.create_draft', 'draft', { drawId }));
  ok(write('draws.set_line_amount', 'fixture-amount', { drawId, lineId: 'fixture', currentCents: 23723 }));
  const purchase = (sourceLineId: string | null, amountCents: number, available: number, customerDrawId: string) =>
    write('draws.record_customer_draw', customerDrawId, { sourceLineId, amountCents, customerDrawId,
      confirmedRevision: record().revision, confirmedAvailableCents: available, date: '2025-12-30', description: 'Synthetic purchase' });
  const reverse = (customerDrawId: string, amountCents: number) =>
    write('draws.reverse_customer_draw', `reverse-${customerDrawId}`, { customerDrawId, confirmedCents: amountCents, confirmedRevision: record().revision });
  ok(purchase('fixture', 100, 1277, 'fixture-purchase'));
  refused(call('draws.owner_item_quote', { action: 'mark', lineId: 'fixture' }), 'owner_item_customer_use');
  ok(reverse('fixture-purchase', 100));
  ok(write('draws.finish_line', 'finish', { drawId, lineId: 'fixture', confirmedRevision: record().revision, confirmedCents: 1277 }));
  refused(call('draws.owner_item_quote', { action: 'mark', lineId: 'fixture' }), 'owner_item_finished');
  const charge = { rowId: 'charge', description: 'Synthetic contractor charge', amountCents: 600, taxable: false, attributedLineId: 'fixture' };
  ok(write('draws.add_contingency_row', 'charge', { drawId, row: charge }));
  ok(purchase(null, 450, 1677, 'pool-purchase'));
  const reopen = () => write('draws.reopen_line', 'reopen', { drawId, lineId: 'fixture', confirmedRevision: record().revision, confirmedCents: 1277 });
  const tooShort = refused(reopen(), 'contingency_return_shortfall');
  assert.ok(!tooShort.ok);
  assert.equal(tooShort.error.details?.shortfallCents, 50);
  ok(reverse('pool-purchase', 450));
  const reopened = ok(reopen());
  const mark = quote('mark');
  assert.equal(mark.baseRevision, reopened.revision);
  ok(call('draws.adjust_owner_item', { ...mark, requestId: 'mark' }));
  const { book } = record();
  assert.deepEqual(book.lineFinishMovements?.map(({ kind, cents }) => [kind, cents]), [['release', 1277], ['return', 1277]]);
  assert.equal(book.draws[0]?.contingencyRows[0]?.amountCents, 600);
  assert.equal(buildDraftPacketPreview(book, drawId).contingency.rows[0]?.attributedLabel, 'Fixture');
  assert.equal(book.ownerItemAdjustments?.[0]?.deltaCents, -25000);
}));

test('app snapshot writes preserve omitted item specifications and apply explicit edits and clears', () => withStore((store) => {
  const jobId = 'synthetic-proposal-snapshot';
  const call = caller(store);
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' }));
  ok(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }));
  ok(call('proposal.set_overview', { jobId, baseRevision: 2, requestId: 'overview', overview: 'Synthetic overview.' }));
  ok(call('estimate.put_item', { jobId, baseRevision: 3, requestId: 'spec', itemId: 'framing', specification: 'Keep this synthetic specification.' }));
  ok(call('estimate.put_item', { jobId, baseRevision: 4, requestId: 'other-spec', itemId: 'flooring-and-doors', specification: 'Do not transfer this text.' }));

  const refreshed = store.readJob(jobId)!;
  const draft = readEstimateDraft(refreshed.snapshot.draft!);
  const items = draft.items.map((item) => {
    if (item.itemId !== 'framing') return item;
    // The baseline put_item rebuilt the item from known fields after a refresh to the current revision.
    const { itemId, categoryId, grouped } = item;
    return { itemId, categoryId, ...(grouped === undefined ? {} : { grouped }), code: '0615', name: 'Synthetic renamed frame' };
  });
  const legacy = { ...refreshed.snapshot, draft: { ...draft, items } };
  assert.equal(appSave(store, jobId, 'old-tab', refreshed.revision, legacy).status, 'accepted');
  const saved = () => readEstimateDraft(store.readJob(jobId)!.snapshot.draft!);
  const framing = () => saved().items.find(({ itemId }) => itemId === 'framing')!;
  assert.equal(framing().name, 'Synthetic renamed frame');
  assert.equal(framing().code, '0615');
  assert.equal(framing().specification, 'Keep this synthetic specification.');
  assert.equal(saved().proposal?.overview, 'Synthetic overview.');

  const edit = (opId: string, change: (current: ReturnType<typeof saved>) => ReturnType<typeof saved>) => {
    const current = store.readJob(jobId)!;
    const snapshot = { ...current.snapshot, draft: change(saved()) };
    assert.equal(appSave(store, jobId, opId, current.revision, snapshot).status, 'accepted');
  };
  edit('update-spec', (current) => putItem(current, { itemId: 'framing', specification: 'An intentional revision.' }));
  assert.equal(framing().specification, 'An intentional revision.');
  edit('clear-spec', (current) => putItem(current, { itemId: 'framing', specification: null }));
  assert.equal(framing().specification, null);
  const packet = ok(call('preview.read', { jobId })).packet as Packet;
  const item = packet.categories!.flatMap(({ items }) => items).find(({ itemId }) => itemId === 'framing')!;
  assert.equal(Object.hasOwn(item, 'specification'), false);

  edit('replace-item', (current) => ({
    ...current,
    items: current.items.map((item) => item.itemId === 'flooring-and-doors'
      ? { itemId: 'replacement', code: item.code, name: item.name, categoryId: item.categoryId }
      : item),
    lines: current.lines.map((line) => line.itemId === 'flooring-and-doors' ? { ...line, itemId: 'replacement' } : line),
  }));
  assert.ok(!saved().items.some(({ itemId }) => itemId === 'flooring-and-doors'));
  assert.equal(saved().items.find(({ itemId }) => itemId === 'replacement')?.specification, undefined);
}));

test('item allowance edits preserve old-client omissions, enforce strict validation and lock, and never change estimate totals', () => withStore((store) => {
  const jobId = 'synthetic-allowance-ops';
  const call = caller(store);
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' }));
  ok(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }));
  ok(call('estimate.set_quantity', { jobId, baseRevision: 2, requestId: 'doors', lineId: 'exterior-doors', quantity: 2 }));
  ok(call('estimate.set_tax_rate', { jobId, baseRevision: 3, requestId: 'tax', taxRateBps: 825 }));
  const before = { estimate: ok(call('estimate.read', { jobId })), packet: ok(call('preview.read', { jobId })).packet as Packet };
  assert.equal(Object.hasOwn(before.packet, 'allowances'), false);

  refused(call('estimate.put_item', { jobId, baseRevision: 4, requestId: 'bad-allowance', itemId: 'framing', allowance: 'yes' }), 'invalid_input');
  ok(call('estimate.put_item', { jobId, baseRevision: 4, requestId: 'mark-allowance', itemId: 'framing', allowance: true, specification: 'Synthetic framing budget.' }));
  const after = { estimate: ok(call('estimate.read', { jobId })), packet: ok(call('preview.read', { jobId })).packet as Packet };
  assert.deepEqual(after.estimate.amounts, before.estimate.amounts);
  assert.deepEqual(after.estimate.total, before.estimate.total);
  assert.equal((after.estimate.items as Array<{ itemId: string; allowance: boolean }>).find(({ itemId }) => itemId === 'framing')?.allowance, true);
  assert.equal(after.packet.contractorChargeCents, before.packet.contractorChargeCents);
  assert.deepEqual(after.packet.allowances, [{
    itemId: 'framing', categoryId: 'rough-carpentry', categoryCode: '0600', categoryName: 'Rough carpentry',
    code: '0610', name: 'Framing', specification: 'Synthetic framing budget.',
    budgetCents: 23_815, incomplete: false,
  }]);

  // App sync refuses a non-boolean allowance value.
  const current = store.readJob(jobId)!;
  const badSnapshot = structuredClone(current.snapshot);
  (badSnapshot.draft!.items![0] as Record<string, unknown>).allowance = 1;
  appRefusal(() => appSave(store, jobId, 'bad-app-allowance', current.revision, badSnapshot), 'invalid_input', /allowance must be a boolean/);

  // An older client rebuilds the item without the allowance field at the same base: the server keeps allowance: true.
  const draft = readEstimateDraft(current.snapshot.draft!);
  const legacyItems = draft.items.map((item) => {
    if (item.itemId !== 'framing') return item;
    const { allowance: _omitted, ...legacy } = item;
    return { ...legacy, code: '0615', name: 'Synthetic renamed framing' };
  });
  const legacySnapshot = { ...current.snapshot, draft: { ...draft, items: legacyItems } };
  assert.equal(appSave(store, jobId, 'legacy-omitted-allowance', current.revision, legacySnapshot).status, 'accepted');
  const savedItem = () => readEstimateDraft(store.readJob(jobId)!.snapshot.draft!).items.find(({ itemId }) => itemId === 'framing')!;
  assert.equal(savedItem().allowance, true);
  assert.equal(savedItem().code, '0615');
  assert.match(snapshotDifferences(legacySnapshot, store.readJob(jobId)!.snapshot).join(' '),
    /allowance: this tab has "not an allowance", the other copy has "allowance"\./);

  // Locking protects allowance from both catalog and app sync, while rename_item and legacy locked rename keep it.
  ok(call('estimate.accept', { jobId, requestId: 'accept' }));
  refused(call('estimate.put_item', { jobId, baseRevision: 6, requestId: 'locked-toggle', itemId: 'framing', allowance: false }), 'estimate_locked');
  const locked = store.readJob(jobId)!;
  appRefusal(() => appSave(store, jobId, 'locked-app-toggle', locked.revision, {
    ...locked.snapshot, draft: putItem(readEstimateDraft(locked.snapshot.draft!), { itemId: 'framing', allowance: false }),
  }), 'estimate_locked');
  ok(call('estimate.rename_item', { jobId, baseRevision: 6, requestId: 'locked-rename', itemId: 'framing', name: 'Synthetic framing allowance renamed' }));
  assert.equal(savedItem().allowance, true);
  const afterLockedRename = store.readJob(jobId)!;
  const legacyLockedRename = {
    ...afterLockedRename.snapshot,
    draft: {
      ...readEstimateDraft(afterLockedRename.snapshot.draft!),
      items: readEstimateDraft(afterLockedRename.snapshot.draft!).items.map((item) => {
        if (item.itemId !== 'framing') return item;
        const { allowance: _omitted, ...legacy } = item;
        return { ...legacy, name: 'Synthetic legacy locked rename' };
      }),
    },
  };
  assert.equal(appSave(store, jobId, 'legacy-locked-rename-allowance', afterLockedRename.revision, legacyLockedRename).status, 'accepted');
  assert.equal(savedItem().allowance, true);

  // After unlocking, explicit allowance: false clears the designation.
  ok(call('estimate.unlock', { jobId, baseRevision: 1, requestId: 'unlock', reason: 'Clear synthetic allowance' }));
  const unlocked = store.readJob(jobId)!;
  assert.equal(appSave(store, jobId, 'clear-allowance', unlocked.revision, {
    ...unlocked.snapshot, draft: putItem(readEstimateDraft(unlocked.snapshot.draft!), { itemId: 'framing', allowance: false }),
  }).status, 'accepted');
  assert.equal(savedItem().allowance, false);
  assert.equal(Object.hasOwn(ok(call('preview.read', { jobId })).packet as Packet, 'allowances'), false);
}));

test('app snapshot writes keep Customer to furnish rows an older client leaves out and clear them on an empty list', () => withStore((store) => {
  const jobId = 'synthetic-customer-furnished';
  const call = caller(store);
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' }));
  ok(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }));
  ok(call('estimate.set_quantity', { jobId, baseRevision: 2, requestId: 'price', lineId: 'exterior-doors', quantity: 3 }));
  ok(call('proposal.put_row', { jobId, baseRevision: 3, requestId: 'spec', list: 'specifications', rowId: 'spec', text: 'Synthetic specification' }));
  const before = { estimate: ok(call('estimate.read', { jobId })), packet: ok(call('preview.read', { jobId })).packet as Packet };
  ok(call('proposal.put_row', { jobId, baseRevision: 4, requestId: 'tile', list: 'customer_furnished', rowId: 'tile', text: 'Synthetic floor tile' }));
  ok(call('proposal.put_row', { jobId, baseRevision: 5, requestId: 'fixtures', list: 'customer_furnished', rowId: 'fixtures', text: 'Synthetic light fixtures' }));
  refused(call('proposal.put_row', { jobId, baseRevision: 6, requestId: 'priced', list: 'customer_furnished', rowId: 'tile', text: 'Synthetic floor tile', costCents: 0 }), 'invalid_input');
  const rows = [{ id: 'tile', text: 'Synthetic floor tile' }, { id: 'fixtures', text: 'Synthetic light fixtures' }];
  const furnished = () => store.readJob(jobId)!.snapshot.draft?.proposal?.customerFurnished;
  assert.deepEqual(furnished(), rows);
  const after = { estimate: ok(call('estimate.read', { jobId })), packet: ok(call('preview.read', { jobId })).packet as Packet };
  for (const key of ['amounts', 'total', 'rows', 'items', 'categories'] as const) assert.deepEqual(after.estimate[key], before.estimate[key]);
  const { customerFurnished, revision: _after, ...afterPacket } = after.packet;
  const { revision: _before, ...beforePacket } = before.packet;
  assert.deepEqual(customerFurnished, rows);
  assert.deepEqual(afterPacket, beforePacket);

  // An older bundle rebuilds the proposal without the list. At the current base, the saved rows stay.
  const current = store.readJob(jobId)!;
  const { customerFurnished: _omitted, ...legacyProposal } = current.snapshot.draft!.proposal!;
  const legacy = { ...current.snapshot, draft: { ...current.snapshot.draft!, proposal: { ...legacyProposal, specifications: [{ id: 'spec', text: 'Edited by an older tab' }] } } };
  assert.equal(appSave(store, jobId, 'legacy-omission', current.revision, legacy).status, 'accepted');
  assert.deepEqual(furnished(), rows);
  assert.deepEqual(store.readJob(jobId)!.snapshot.draft?.proposal?.specifications, [{ id: 'spec', text: 'Edited by an older tab' }]);
  assert.deepEqual(ok(call('revision.read', { jobId, revision: 7 })).snapshot, store.readJob(jobId)!.snapshot);
  assert.match(snapshotDifferences(legacy, store.readJob(jobId)!.snapshot).join(' '),
    /Customer to furnish: this tab has none, the other copy has "Synthetic floor tile", "Synthetic light fixtures"\./);

  // Removing the last row sends an empty list, which clears the saved rows.
  const saved = store.readJob(jobId)!;
  const cleared = removeProposalRow(removeProposalRow(saved.snapshot.draft!, 'customer_furnished', 'tile'), 'customer_furnished', 'fixtures');
  assert.equal(appSave(store, jobId, 'clear', saved.revision, { ...saved.snapshot, draft: cleared }).status, 'accepted');
  assert.deepEqual(furnished(), []);
  assert.equal(Object.hasOwn(ok(call('preview.read', { jobId })).packet as Packet, 'customerFurnished'), false);
  // An older client's omission after the clear keeps it cleared, and earlier revisions keep their rows.
  const clearedJob = store.readJob(jobId)!;
  const { customerFurnished: _empty, ...clearedLegacy } = clearedJob.snapshot.draft!.proposal!;
  assert.equal(appSave(store, jobId, 'legacy-after-clear', clearedJob.revision, {
    ...clearedJob.snapshot, draft: { ...clearedJob.snapshot.draft!, proposal: clearedLegacy } }).status, 'accepted');
  assert.deepEqual(furnished(), []);
  assert.deepEqual((ok(call('revision.read', { jobId, revision: 7 })).snapshot as JobSnapshot).draft?.proposal?.customerFurnished, rows);

  // While accepted, an older client's rename keeps the rows, and changing them is refused.
  ok(call('proposal.put_row', { jobId, baseRevision: 9, requestId: 'tile-again', list: 'customer_furnished', rowId: 'tile', text: 'Synthetic floor tile' }));
  ok(call('estimate.set_tax_rate', { jobId, baseRevision: 10, requestId: 'tax', taxRateBps: 0 }));
  ok(call('estimate.accept', { jobId, requestId: 'accept' }));
  const locked = store.readJob(jobId)!;
  const { customerFurnished: _lockedRows, ...lockedLegacy } = locked.snapshot.draft!.proposal!;
  const renamed = renameEstimateLine(locked.snapshot.draft!, 'exterior-doors', 'Synthetic renamed doors');
  assert.equal(appSave(store, jobId, 'legacy-locked-rename', locked.revision, { ...locked.snapshot, draft: { ...renamed, proposal: lockedLegacy } }).status, 'accepted');
  assert.deepEqual(furnished(), [rows[0]]);
  const lockedNow = store.readJob(jobId)!;
  appRefusal(() => appSave(store, jobId, 'locked-clear', lockedNow.revision, {
    ...lockedNow.snapshot, draft: removeProposalRow(lockedNow.snapshot.draft!, 'customer_furnished', 'tile') }), 'estimate_locked');
  refused(call('proposal.remove_row', { jobId, baseRevision: lockedNow.revision, requestId: 'locked-remove', list: 'customer_furnished', rowId: 'tile' }), 'estimate_locked');
  assert.deepEqual(furnished(), [rows[0]]);
}));

test('a pre-tax estimate normalizes on read and saves tax fields only on the next revision', () => withStore((store) => {
  const { snapshot } = JSON.parse(readFileSync(new URL('../checks/fixtures/estimate-before-tax.json', import.meta.url), 'utf8')) as { snapshot: JobSnapshot };
  const { jobId } = snapshot;
  store.createJob(jobId, snapshot);
  const path = join(store.directory, 'jobs.json');
  const before = readFileSync(path);
  const call = (name: string, input: Record<string, unknown> = {}) => caller(store)(name, { jobId, ...input });
  const original = ok(call('estimate.read'));
  assert.deepEqual(original.total, { cents: 121000, incompleteCount: 0, label: 'Estimate total', formatted: '$1,210.00' });
  assert.equal(original.taxApplied, false);
  assert.equal(original.taxRateBps, null);
  assert.deepEqual(original.amounts, { costCents: 110000, afterMarkupCents: 121000, taxCents: 0, totalCents: 121000 });
  assert.ok((original.rows as Array<{ kind: string; taxable?: boolean }>).filter(({ kind }) => kind === 'line').every(({ taxable }) => taxable));
  assert.deepEqual(ok(call('revision.read', { revision: 1 })).snapshot, snapshot);
  assert.deepEqual(readFileSync(path), before);

  const draft = readEstimateDraft(snapshot.draft!);
  const update = { ...snapshot, draft: { ...draft, taxRateBps: 0, lines: draft.lines.map((line) => ({
    ...line, taxable: line.lineId !== 'materials',
  })) } };
  assert.equal(appSave(store, jobId, 'person-tax', 1, update).status, 'accepted');
  assert.deepEqual(store.readJob(jobId)?.snapshot, update);
  const zero = ok(call('estimate.read'));
  assert.deepEqual(zero.total, original.total);
  assert.deepEqual(zero.amounts, original.amounts);
  assert.deepEqual(ok(call('revision.read', { revision: 1 })).snapshot, snapshot);
  assert.match(snapshotDifferences(update, snapshot).join(' '), /Tax rate.*0%.*not set.*Tax.*unticked.*ticked/);

  const saved = readFileSync(path);
  for (const [attempt, reason] of [
    [snapshot, /this estimate has newer fields; reload the app/],
    [{ ...update, draft: { ...update.draft, taxRateBps: 10001 } }, /taxRateBps/],
    [{ ...update, draft: { ...update.draft, lines: update.draft.lines.map((line) => ({ ...line, taxable: 'true' })) } }, /taxable/],
  ] as const) appRefusal(() => appSave(store, jobId, 'invalid-tax', 2, attempt), 'invalid_input', reason);
  assert.deepEqual(readFileSync(path), saved);
  const cleared = ok(call('estimate.set_tax_rate', { baseRevision: 2, requestId: 'clear-tax', taxRateBps: null }));
  assert.equal(cleared.revision, 3);
  assert.equal(ok(call('estimate.read')).taxRateBps, null);
  assert.deepEqual(ok(call('estimate.read')).amounts, original.amounts);
}));

test('proposal sync keeps its optional block and unknown costs, and acceptance protects every edit', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-PROPOSAL-LOCK';
  const documentId = 'synthetic-plan';
  const put = { list: 'owner_paid', rowId: 'permit', text: 'Building permit' };
  const snapshot = () => store.readJob(jobId)!.snapshot;
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  refused(call('proposal.put_row', { jobId, baseRevision: 1, requestId: 'early-row', ...put }), 'estimate_not_started');
  ok(call('document.attach', { jobId, baseRevision: 1, requestId: 'attach-plan', documentId, name: 'plan.txt', bytesBase64: 'eA==' }));
  ok(call('estimate.start', { jobId, baseRevision: 2, requestId: 'start' }));
  ok(call('estimate.set_quantity', { jobId, baseRevision: 3, requestId: 'price', lineId: 'exterior-doors', quantity: 3 }));
  ok(call('estimate.set_tax_rate', { jobId, baseRevision: 4, requestId: 'estimate-tax', taxRateBps: 0 }));
  const before = snapshot();
  assert.ok(before.draft);
  assert.equal(Object.hasOwn(before.draft, 'proposal'), false);
  assert.deepEqual(ok(call('estimate.read', { jobId })).proposal, proposalContent(before.draft));
  assert.equal(Object.hasOwn(snapshot().draft!, 'proposal'), false);

  const draft = setProposalPlans(
    putProposalRow(putProposalRow(before.draft, 'owner_paid', 'permit', 'Building permit'), 'exclusions', 'guards', 'Gutter guards', 15000),
    [documentId],
    new Set([documentId]),
  );
  const withProposal = { ...before, draft };
  assert.equal(appSave(store, jobId, 'with-proposal', 5, withProposal).status, 'accepted');
  assert.equal(appSave(store, jobId, 'with-proposal', 5, withProposal).status, 'accepted');
  assert.deepEqual(snapshot().draft?.proposal, draft.proposal);
  assert.deepEqual(snapshotDifferences(withProposal, before), [
    'Owner-paid costs: this tab has "Building permit" (amount unknown), the other copy has none.',
    'Exclusions: this tab has "Gutter guards" ($150.00), the other copy has none.',
    'Proposal plans: this tab has plan.txt, the other copy has none.',
  ]);
  assert.equal((ok(call('estimate.read', { jobId })).total as { cents: number }).cents, 170500);
  assert.equal((ok(call('preview.read', { jobId })).packet as { contractorChargeCents: number }).contractorChargeCents, 170500);
  appRefusal(() => appSave(store, jobId, 'drop-proposal', 6, before), 'invalid_input', /cannot remove the saved proposal/);
  appRefusal(() => appSave(store, jobId, 'unknown-plan', 6, {
    ...withProposal, draft: { ...draft, proposal: { ...draft.proposal, planDocumentIds: ['missing-plan'] } },
  }), 'invalid_input', /is not a document on this job/);
  assert.equal(store.readJob(jobId)!.revision, 6);

  const accepted = ok(call('estimate.accept', { jobId, requestId: 'accept' }));
  const { book } = ok(call('draws.get_book', { jobId })).data as { book: { lines: { lineId: string; approvedCents: number }[] } };
  assert.deepEqual(book.lines.map((line) => line.lineId), draft.lines.map((line) => line.lineId));
  assert.equal(book.lines.reduce((sum, line) => sum + line.approvedCents, 0), 170500);

  const changes = [
    ['proposal.put_row', { ...put, costCents: 0 }, putProposalRow(draft, 'owner_paid', 'permit', 'Building permit', 0)],
    ['proposal.remove_row', { list: 'owner_paid', rowId: 'permit' }, removeProposalRow(draft, 'owner_paid', 'permit')],
    ['proposal.set_schedule_template', { scheduleTemplateId: 'house-build-starter' }, setProposalScheduleTemplate(draft, 'house-build-starter')],
    ['proposal.set_plans', { plans: { documentIds: [] } }, setProposalPlans(draft, [], new Set([documentId]))],
  ] as const;
  for (const [operation, input, edited] of changes) {
    refused(call(operation, { jobId, baseRevision: 6, requestId: `locked-${operation}`, ...input }), 'estimate_locked');
    appRefusal(() => appSave(store, jobId, `app-locked-${operation}`, 6, { ...withProposal, draft: edited }), 'estimate_locked');
  }
  refused(call('document.remove', { jobId, baseRevision: 6, requestId: 'remove-locked', documentId }), 'estimate_locked');
  assert.deepEqual(snapshot(), withProposal);
  assert.equal(store.readJob(jobId)!.revision, 6);

  ok(call('estimate.unlock', { jobId, baseRevision: accepted.revision, requestId: 'unlock', reason: 'Synthetic scope correction' }));
  ok(call('proposal.put_row', { jobId, baseRevision: 6, requestId: 'known-zero', ...put, costCents: 0 }));
  const removed = ok(call('document.remove', { jobId, baseRevision: 7, requestId: 'remove-plan', documentId }));
  assert.equal(removed.revision, 8);
  assert.deepEqual(snapshot().documents, []);
  assert.deepEqual(snapshot().draft?.proposal?.planDocumentIds, []);
  assert.deepEqual(ok(call('estimate.read', { jobId, revision: 6 })).proposal, draft.proposal);
  assert.deepEqual(snapshot().draft?.proposal?.ownerPaid, [{ id: 'permit', text: 'Building permit', costCents: 0 }]);
}));

test('proposal operations reject missing identities and malformed rows or selectors without changing the saved estimate', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-PROPOSAL-INPUT';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  ok(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }));
  const edit = (name: string, inputs: Record<string, unknown>) => call(name, { jobId, baseRevision: 2, requestId: 'refused-edit', ...inputs });
  const before = store.readJob(jobId);
  assert.equal(httpStatus(refused(edit('proposal.set_plans', { plans: { documentIds: ['missing-plan'] } }), 'unknown_document')), 404);
  refused(edit('proposal.set_plans', { plans: { documentIds: ['repeat', 'repeat'] } }), 'invalid_input');
  assert.equal(httpStatus(refused(edit('proposal.set_schedule_template', { scheduleTemplateId: 'missing-schedule' }), 'unknown_schedule_template')), 404);
  assert.equal(httpStatus(refused(edit('proposal.remove_row', { list: 'specifications', rowId: 'missing-row' }), 'unknown_row')), 404);
  refused(edit('proposal.put_row', { list: 'specifications', rowId: 'row', text: '   ' }), 'invalid_input');
  refused(edit('proposal.put_row', { list: 'owner_obligations', rowId: 'row', text: 'Provide access.', costCents: 0 }), 'invalid_input');
  refused(edit('proposal.put_row', { list: 'exclusions', rowId: 'row', text: 'Landscaping', costCents: -1 }), 'invalid_input');
  assert.deepEqual(store.readJob(jobId), before);
}));

test('whole-snapshot saves are not an agent operation', () => withStore((store) => {
  const call = caller(store);
  ok(call('job.create', { jobId: 'SYN-JOB-SNAP', customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const current = ok(call('job.read', { jobId: 'SYN-JOB-SNAP' })).snapshot as JobSnapshot;
  refused(call('job.save_snapshot', { jobId: 'SYN-JOB-SNAP', baseRevision: 1, requestId: 'req-snap', snapshot: current }), 'unknown_operation');
  assert.equal(ok(call('job.read', { jobId: 'SYN-JOB-SNAP' })).revision, 1);
  refused(call('no.such_operation', {}), 'unknown_operation');
  refused(call('job.read', { jobId: 'SYN-JOB-SNAP', extra: true }), 'invalid_input');
  refused(call('job.read', { jobId: 'MISSING-JOB' }), 'unknown_job');
}));

test('the app\'s sync write is held to the same rules as each single edit, after the revision check', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-SYNC';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '' }));
  const blank = ok(call('job.read', { jobId })).snapshot as JobSnapshot;
  refused(call('estimate.start', { jobId, baseRevision: 1, requestId: 'r2' }), 'details_required');
  ok(call('job.update_details', { jobId, baseRevision: 1, requestId: 'req-site', siteLabel: '100 Synthetic Street' }));
  ok(call('estimate.start', { jobId, baseRevision: 2, requestId: 'req-start' }));
  const current = ok(call('job.read', { jobId })).snapshot as JobSnapshot;
  const draft = current.draft!;

  // Structure: unknown fields at any level, a foreign job ID and malformed values are refused before anything is read.
  appRefusal(() => appSave(store, jobId, 'op-1', 3, { ...current, extra: 1 }), 'invalid_input', /extra is not a snapshot field/);
  appRefusal(() => appSave(store, jobId, 'op-1', 3, { ...current, jobId: 'OTHER' }), 'invalid_input');
  appRefusal(() => appSave(store, jobId, 'op-1', 3, { ...current, draft: { ...draft, extra: 1 } }), 'invalid_input', /not a draft field/);
  appRefusal(() => appSave(store, jobId, 'op-1', 3, { ...current, draft: { ...draft, lines: [{ ...draft.lines[0], color: 'red' }, ...draft.lines.slice(1)] } }), 'invalid_input', /not a line field/);
  appRefusal(() => appSave(store, jobId, 'op-1', 3, { ...current, customerName: 'x'.repeat(501) }), 'invalid_input', /at most 500/);

  // Content: the template, the draft as a saved estimate of its own, the estimate range and stored document bytes.
  const changeLine = (patch: Record<string, unknown>) => ({ ...current, draft: { ...draft, lines: [{ ...draft.lines[0]!, ...patch }, ...draft.lines.slice(1)] } });
  appRefusal(() => appSave(store, jobId, 'op-1', 3, { ...current, templateId: 'no-such-template' }), 'invalid_input', /not a known template/);
  appRefusal(() => appSave(store, jobId, 'op-1', 3, { ...current, draft: { ...draft, templateId: 'other-template' } }), 'invalid_input', /must use the job template/);
  appRefusal(() => checkAppCreate(store, jobId, { ...current, draft: { ...legacyEstimateForTest(draft), lines: [] } }), 'invalid_input', /at least one line/);
  appRefusal(() => appSave(store, jobId, 'op-1', 3, { ...current, draft: { ...draft, lines: [draft.lines[0]!, ...draft.lines] } }), 'invalid_input', /listed twice/);
  appRefusal(() => appSave(store, jobId, 'op-1', 3, changeLine({ categoryId: '' })), 'invalid_input', /needs a categoryId/);
  appRefusal(() => appSave(store, jobId, 'op-1', 3, { ...current, draft: null }), 'invalid_input', /cannot remove the saved estimate/);
  const doors = (quantity: number, link: 'calculated' | 'overridden') => ({
    ...current,
    draft: { ...draft, lines: draft.lines.map((item) => item.lineId === 'exterior-doors' ? { ...item, quantityThousandths: quantity * 1000, manualCostCents: 100, link } : item) },
  });
  appRefusal(() => appSave(store, jobId, 'op-1', 3, doors(20_000_000, 'calculated')), 'amount_out_of_range', /outside the range/);
  const unstored = { id: 'doc-unstored', name: 'plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'a'.repeat(64) };
  appRefusal(() => appSave(store, jobId, 'op-1', 3, { ...current, documents: [unstored] }), 'invalid_input', /already stored on the local API/);
  assert.equal(ok(call('job.read', { jobId })).revision, 3);

  // A stale base is a conflict even when the content would also be refused, so the app can recover.
  const stale = appSave(store, jobId, 'op-stale', 2, doors(20_000_000, 'calculated'));
  assert.equal(stale.status, 'conflict');

  // Starting an estimate needs the customer name and site address, as Start estimate does.
  const otherJob = 'SYN-JOB-SYNC-2';
  ok(call('job.create', { jobId: otherJob, customerName: 'Synthetic Customer' }));
  const other = ok(call('job.read', { jobId: otherJob })).snapshot as JobSnapshot;
  appRefusal(() => appSave(store, otherJob, 'op-early', 1, { ...other, draft: { ...draft, jobId: otherJob } }), 'details_required');
  assert.equal(blank.draft, null);

  // A valid save is accepted and recorded as a person; the same op ID and snapshot replays it.
  const edited = doors(2, 'overridden');
  const saved = appSave(store, jobId, 'op-person', 3, edited);
  assert.equal(saved.status, 'accepted');
  const replay = appSave(store, jobId, 'op-person', 3, edited);
  assert.equal(replay.status, 'accepted');
  if (replay.status === 'accepted') assert.equal(replay.revision, 4);
  const history = ok(call('job.read', { jobId })).history as Array<{ actor: Actor; revision: number; operation: string }>;
  assert.deepEqual(history.at(-1), { revision: 4, actor: person, operation: 'app.sync_snapshot', requestId: 'op-person', at: 'x' });
}));

test('an 8 MB attachment is stored and read back, and anything larger is refused', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-BIG';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const limit = 8 * 1024 * 1024;
  const big = Buffer.alloc(limit, 7);
  big[0] = 1;
  big[limit - 1] = 255;
  const attached = ok(call('document.attach', { jobId, baseRevision: 1, requestId: 'req-big', name: 'big.bin', bytesBase64: big.toString('base64') }));
  assert.equal((attached.snapshot as JobSnapshot).documents[0]?.byteLength, limit);
  const readBack = ok(call('document.read', { jobId, documentId: 'doc-req-big' }));
  assert.equal(Buffer.from(readBack.bytesBase64 as string, 'base64').equals(big), true);
  const over = Buffer.alloc(limit + 1, 7);
  const refusal = refused(call('document.attach', { jobId, baseRevision: 2, requestId: 'req-over', name: 'over.bin', bytesBase64: over.toString('base64') }), 'document_too_large');
  assert.equal(httpStatus(refusal), 413);
  refused(call('document.attach', { jobId, baseRevision: 2, requestId: 'req-far-over', name: 'over.bin', bytesBase64: 'A'.repeat(12_000_000) }), 'document_too_large');
  // Long text that is not base64 is refused as input, not as a crash.
  refused(call('document.attach', { jobId, baseRevision: 2, requestId: 'req-bad-long', name: 'bad.bin', bytesBase64: `${'A'.repeat(8_000_000)}!AAA` }), 'invalid_input');
  refused(call('document.attach', { jobId, baseRevision: 2, requestId: 'req-pad', name: 'bad.bin', bytesBase64: 'AA=A' }), 'invalid_input');
  assert.equal(ok(call('job.read', { jobId })).revision, 2);
}));

test('reconnecting a line refuses a calculated cost outside the stored range', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-RANGE';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  ok(call('estimate.start', { jobId, baseRevision: 1, requestId: 'req-start' }));
  ok(call('estimate.set_manual_cost', { jobId, baseRevision: 2, requestId: 'req-manual', lineId: 'exterior-doors', manualCostCents: 100 }));
  // Accepted: the manual cost is used, so the stored amount is in range.
  ok(call('estimate.set_quantity', { jobId, baseRevision: 3, requestId: 'req-huge', lineId: 'exterior-doors', quantity: 20_000_000 }));
  const before = ok(call('job.read', { jobId }));
  refused(call('estimate.reconnect', { jobId, baseRevision: 4, requestId: 'req-reconnect', lineId: 'exterior-doors' }), 'amount_out_of_range');
  assert.deepEqual(ok(call('job.read', { jobId })), before);
  const helper = ok(call('estimate.read', { jobId }));
  assert.equal(line(helper, 'exterior-doors').helper, 'disconnected');
}));

test('a requestId reused with another base revision, input or actor is refused', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-REUSE';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  ok(call('job.update_details', { jobId, baseRevision: 1, requestId: 'req-phone', customerPhone: '555-0100' }));
  ok(call('job.update_details', { jobId, baseRevision: 2, requestId: 'req-other', customerPhone: '555-0101' }));
  // Same operation and inputs on a newer base: a different request, not a replay.
  const reused = refused(call('job.update_details', { jobId, baseRevision: 3, requestId: 'req-phone', customerPhone: '555-0100' }), 'request_id_reused');
  assert.equal(httpStatus(reused), 409);
  refused(caller(store, { kind: 'agent', label: 'Another agent' })('job.update_details', { jobId, baseRevision: 1, requestId: 'req-phone', customerPhone: '555-0100' }), 'request_id_reused');
  assert.equal(ok(call('job.update_details', { jobId, baseRevision: 1, requestId: 'req-phone', customerPhone: '555-0100' })).replayed, true);
  assert.equal(ok(call('job.read', { jobId })).revision, 3);
  refused(call('job.update_details', { jobId, baseRevision: 3, requestId: 'req-long', customerName: 'x'.repeat(501) }), 'invalid_input');
}));

test('a removed document ID cannot be reused for different bytes, so earlier revisions keep their file', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-REUSE-DOC';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const original = Buffer.from('original plan');
  ok(call('document.attach', { jobId, baseRevision: 1, requestId: 'req-a', documentId: 'doc-plan', name: 'plan.txt', bytesBase64: original.toString('base64') }));
  ok(call('document.remove', { jobId, baseRevision: 2, requestId: 'req-rm', documentId: 'doc-plan' }));
  const replaced = refused(call('document.attach', {
    jobId, baseRevision: 3, requestId: 'req-b', documentId: 'doc-plan', name: 'plan.txt', bytesBase64: Buffer.from('different plan').toString('base64'),
  }), 'document_id_exists');
  assert.equal(httpStatus(replaced), 409);
  assert.equal(ok(call('job.read', { jobId })).revision, 3);
  const kept = ok(call('document.read', { jobId, documentId: 'doc-plan' }));
  assert.equal(Buffer.from(kept.bytesBase64 as string, 'base64').equals(original), true);
  assert.equal(kept.onLatestRevision, false);
  // The same bytes again are the same file, so attaching them back is allowed.
  ok(call('document.attach', { jobId, baseRevision: 3, requestId: 'req-c', documentId: 'doc-plan', name: 'plan.txt', bytesBase64: original.toString('base64') }));
  // The app's upload route shares the rule.
  assert.throws(() => store.putDocument(jobId, { id: 'doc-plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' }, Buffer.from('other')), /document_id_exists/);
}));

test('document.read refuses bytes that do not match the stored record or the job\'s record', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-INTEGRITY';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  ok(call('document.attach', { jobId, baseRevision: 1, requestId: 'req-a', documentId: 'doc-plan', name: 'plan.txt', bytesBase64: Buffer.from('plan').toString('base64') }));
  const folder = join(store.directory, 'documents', jobId);
  // Same length, different bytes.
  writeFileSync(join(folder, 'doc-plan'), 'PLAN');
  const changed = refused(call('document.read', { jobId, documentId: 'doc-plan' }), 'document_integrity_mismatch');
  assert.equal(httpStatus(changed), 500);
  if (!changed.ok) assert.equal(changed.error.details?.source, 'stored record');
  // The stored record rewritten to match the new bytes still disagrees with the job's saved record.
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  writeFileSync(join(folder, 'doc-plan.json'), JSON.stringify({ id: 'doc-plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: sha('PLAN') }));
  const listed = refused(call('document.read', { jobId, documentId: 'doc-plan' }), 'document_integrity_mismatch');
  if (!listed.ok) assert.equal(listed.error.details?.source, 'job revision');
  // A shorter file is refused by length as well.
  writeFileSync(join(folder, 'doc-plan'), 'pla');
  refused(call('document.read', { jobId, documentId: 'doc-plan' }), 'document_integrity_mismatch');
}));

test('the parity checklist in docs/AGENT_OPERATIONS.md lists exactly the catalog, with its CLI command and MCP tool', () => {
  const doc = readFileSync(new URL('../docs/AGENT_OPERATIONS.md', import.meta.url), 'utf8');
  const rows = doc.split('\n').filter((row) => /^\| `[a-z_.]+` \|/.test(row));
  const listed = rows.map((row) => /^\| `([a-z_.]+)` \|/.exec(row)?.[1]);
  assert.deepEqual(listed.sort(), operations.map((operation) => operation.name).sort());
  for (const operation of operations) {
    const row = rows.find((item) => item.startsWith(`| \`${operation.name}\` |`)) ?? '';
    assert.match(row, new RegExp(`\| ${operation.access} \|`));
    assert.equal(row.includes(`\`projects ${operation.name}`), true, operation.name);
    assert.equal(row.includes(`\`${operation.tool}\``), true, operation.name);
    assert.equal(row.includes(`POST /api/operations/${operation.name}`), true, operation.name);
  }
});

test('an attach refused as job_too_large stores nothing and leaves its document ID free', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-FULL';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const folder = join(store.directory, 'documents', jobId);
  const filesInFolder = () => (existsSync(folder) ? readdirSync(folder).sort() : []);
  // A job already at the 200-document limit (written straight to the store, as an older app could have saved it).
  const listed = Array.from({ length: 200 }, (_, index) => ({ id: `doc-old-${index}`, name: 'old.txt', mediaType: 'text/plain', byteLength: 1, sha256: 'a'.repeat(64) }));
  const full = { ...store.readJob(jobId)!.snapshot, documents: listed };
  assert.equal(store.submit(jobId, { opId: 'op-full', baseRevision: 1, snapshot: full }, { actor: person, operation: 'test', at: 'now' }).status, 'accepted');

  const bytes = Buffer.from('synthetic plan bytes');
  const refusal = refused(call('document.attach', { jobId, baseRevision: 2, requestId: 'req-full', documentId: 'doc-new', name: 'plan.txt', bytesBase64: bytes.toString('base64') }), 'job_too_large');
  assert.equal(httpStatus(refusal), 413);
  assert.equal(store.readDocument(jobId, 'doc-new'), null, 'no bytes are stored under the refused document ID');
  assert.deepEqual(filesInFolder(), [], 'no staged or partial file is left behind');
  assert.equal(store.readJob(jobId)?.revision, 2);

  // A stale base also leaves nothing behind.
  refused(call('document.attach', { jobId, baseRevision: 1, requestId: 'req-stale', documentId: 'doc-new', name: 'plan.txt', bytesBase64: bytes.toString('base64') }), 'stale_base_revision');
  assert.deepEqual(filesInFolder(), []);

  // With room again, the same document ID takes different bytes: it was never burned.
  assert.equal(store.submit(jobId, { opId: 'op-room', baseRevision: 2, snapshot: { ...full, documents: listed.slice(1) } }, { actor: person, operation: 'test', at: 'now' }).status, 'accepted');
  const other = Buffer.from('different synthetic plan bytes');
  const attached = ok(call('document.attach', { jobId, baseRevision: 3, requestId: 'req-room', documentId: 'doc-new', name: 'plan.txt', bytesBase64: other.toString('base64') }));
  assert.equal(attached.revision, 4);
  assert.equal(store.readDocument(jobId, 'doc-new')?.bytes.equals(other), true);
  assert.deepEqual(filesInFolder(), ['doc-new', 'doc-new.json'], 'only the committed file and its record remain');
  assert.equal(Buffer.from(ok(call('document.read', { jobId, documentId: 'doc-new' })).bytesBase64 as string, 'base64').equals(other), true);
}));

test('staged document bytes are verified outside the store write, and a failed check leaves no file', () => withStore((store) => {
  const jobId = 'SYN-JOB-STAGE';
  store.createJob(jobId, { jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '100 Synthetic Street', templateId: 'rough-bid-starter', draft: null, documents: [] });
  const folder = join(store.directory, 'documents', jobId);
  const bytes = Buffer.from('synthetic bytes');
  // A hash that does not match the bytes: the read-back check refuses it and removes the temporary file.
  assert.throws(() => store.stageDocument(jobId, 'doc-bad', bytes, 'b'.repeat(64)), /document_write_unverified/);
  assert.deepEqual(readdirSync(folder), []);
  // A staged file that is discarded never takes its document ID.
  const staged = store.stageDocument(jobId, 'doc-later', bytes, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(readdirSync(folder).length, 1);
  staged.discard();
  staged.discard();
  assert.deepEqual(readdirSync(folder), []);
  assert.equal(store.readDocument(jobId, 'doc-later'), null);
  assert.throws(() => store.commitDocument(jobId, { id: 'doc-later', name: 'x', mediaType: 'text/plain', byteLength: bytes.length, sha256: staged.sha256 }, staged));
}));

test('document.read finds an earlier revision\'s record of a removed document from one read of the store', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-HISTORY-READ';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  ok(call('document.attach', { jobId, baseRevision: 1, requestId: 'req-plan', name: 'plan.txt', bytesBase64: Buffer.from('plan').toString('base64') }));
  ok(call('document.remove', { jobId, baseRevision: 2, requestId: 'req-remove', documentId: 'doc-req-plan' }));
  for (let index = 0; index < 5; index += 1) {
    ok(call('job.update_details', { jobId, baseRevision: 3 + index, requestId: `req-phone-${index}`, customerPhone: `555-010${index}` }));
  }
  const counting = { ...store, readSnapshots: (id: string) => { reads += 1; return store.readSnapshots(id); }, readRevision: () => assert.fail('no per-revision reads') };
  let reads = 0;
  const read = ok(runOperation(counting, 'document.read', { jobId, documentId: 'doc-req-plan' }, agent));
  assert.equal(read.onLatestRevision, false);
  assert.equal(Buffer.from(read.bytesBase64 as string, 'base64').toString(), 'plan');
  assert.equal(reads, 1);
  assert.deepEqual(store.readSnapshots(jobId).map((item) => item.revision), [8, 7, 6, 5, 4, 3, 2, 1]);
}));

test('an estimate started from an older template still syncs from the app after the template changes', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-OLD-TEMPLATE';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  ok(call('estimate.start', { jobId, baseRevision: 1, requestId: 'req-start' }));
  const started = ok(call('job.read', { jobId })).snapshot as JobSnapshot;
  // An estimate copied from an earlier template: a different price, note and markup on its first line, and one line
  // fewer than today's template.json.
  const flat = legacyEstimateForTest(started.draft!);
  const first = flat.lines[0]!;
  const olderFor = (id: string) => ({
    ...structuredClone(flat),
    jobId: id,
    lines: [
      { ...first, unitCostCents: first.unitCostCents + 1234, note: 'Older template note', markupBps: first.markupBps + 100, quantity: 3 },
      ...flat.lines.slice(1, -1),
    ],
  });
  assert.notEqual(olderFor(jobId).lines.length, started.draft!.lines.length);

  // Saved in the store, as an older release saved it: edits from the app sync.
  const oldJob = 'SYN-JOB-OLD-TEMPLATE-2';
  store.createJob(oldJob, { ...structuredClone(started), jobId: oldJob, draft: olderFor(oldJob) });
  const saved = store.readJob(oldJob)!.snapshot;
  assert.equal(appSave(store, oldJob, 'op-phone', 1, { ...saved, customerPhone: '555-0100' }).status, 'accepted');
  const structured = store.readJob(oldJob)!.snapshot;
  const withQuantity = setQuantity(structured.draft!, first.lineId, 5);
  assert.equal(appSave(store, oldJob, 'op-qty', 2, { ...structured, draft: withQuantity }).status, 'accepted');
  assert.equal(store.readJob(oldJob)!.snapshot.draft!.lines[0]!.quantityThousandths, 5000);

  // Started offline, or in a tab running an older bundle, on a job the API already has without an estimate: the first
  // sync of that estimate is accepted as it is, not refused against today's template.
  const draftless = 'SYN-JOB-OLD-TEMPLATE-3';
  ok(call('job.create', { jobId: draftless, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const blank = ok(call('job.read', { jobId: draftless })).snapshot as JobSnapshot;
  const offline = olderFor(draftless);
  assert.equal(appSave(store, draftless, 'op-offline', 1, { ...blank, draft: offline }).status, 'accepted');
  assert.deepEqual(store.readJob(draftless)!.snapshot.draft, readEstimateSnapshot({ ...blank, draft: offline }).draft);
  // A newly started estimate still needs the customer name and site address.
  const noSite = 'SYN-JOB-OLD-TEMPLATE-4';
  ok(call('job.create', { jobId: noSite, customerName: 'Synthetic Customer', siteLabel: '' }));
  const noSiteBlank = ok(call('job.read', { jobId: noSite })).snapshot as JobSnapshot;
  appRefusal(() => appSave(store, noSite, 'op-no-site', 1, { ...noSiteBlank, draft: olderFor(noSite) }), 'details_required');
  assert.equal(store.readJob(noSite)!.revision, 1);

  // "Keep this browser's copy" with an older-template estimate over a newer saved estimate is accepted, keeping the
  // browser's typed quantities rather than stranding them after the conflict panel is gone.
  const kept = 'SYN-JOB-OLD-TEMPLATE-5';
  ok(call('job.create', { jobId: kept, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  ok(call('estimate.start', { jobId: kept, baseRevision: 1, requestId: 'req-start-new' }));
  const newer = ok(call('job.read', { jobId: kept })).snapshot as JobSnapshot;
  const browser = readEstimateSnapshot({ ...newer, draft: olderFor(kept) }).draft;
  assert.equal(appSave(store, kept, 'op-keep-browser', 2, { ...newer, draft: browser }).status, 'accepted');
  assert.deepEqual(store.readJob(kept)!.snapshot.draft, browser);
  assert.equal(store.readJob(kept)!.snapshot.draft!.lines[0]!.quantityThousandths, 3000);
}));

test('document IDs fit the store: the schema stops at 76 characters and a long requestId gets a hashed default ID', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-LONG-ID';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const bytesBase64 = Buffer.from('plan').toString('base64');
  // The longest documentId the schema allows is stored and read back.
  const longest = `d${'x'.repeat(75)}`;
  assert.equal(longest.length, 76);
  ok(call('document.attach', { jobId, baseRevision: 1, requestId: 'req-longest', documentId: longest, name: 'plan.txt', bytesBase64 }));
  assert.equal(ok(call('document.read', { jobId, documentId: longest })).onLatestRevision, true);
  // One more character is refused by the schema as invalid input, with nothing saved.
  const tooLong = refused(call('document.attach', { jobId, baseRevision: 2, requestId: 'req-77', documentId: `${longest}x`, name: 'plan.txt', bytesBase64 }), 'invalid_input');
  if (!tooLong.ok) assert.doesNotMatch(tooLong.error.message, /characters IDs do not allow/);
  refused(call('document.read', { jobId, documentId: `${longest}x` }), 'invalid_input');
  assert.equal(ok(call('job.read', { jobId })).revision, 2);
  // A requestId of the longest allowed length gets a default document ID that fits, and a retry gets the same one.
  const requestId = `r${'q'.repeat(80)}`;
  assert.equal(requestId.length, 81);
  const attached = ok(call('document.attach', { jobId, baseRevision: 2, requestId, name: 'plan.txt', bytesBase64 }));
  assert.equal(ok(call('document.attach', { jobId, baseRevision: 2, requestId, name: 'plan.txt', bytesBase64 })).replayed, true);
  const documents = (attached.snapshot as JobSnapshot).documents;
  const added = documents[documents.length - 1]!;
  assert.ok(added.id.length <= 76, added.id);
  assert.match(added.id, /^doc-[0-9a-f]{64}$/);
  assert.equal(ok(call('document.read', { jobId, documentId: added.id })).onLatestRevision, true);
  // A short requestId keeps the readable doc-<requestId> default.
  const short = ok(call('document.attach', { jobId, baseRevision: 3, requestId: 'req-short', name: 'plan.txt', bytesBase64 }));
  assert.equal((short.snapshot as JobSnapshot).documents.some((document) => document.id === 'doc-req-short'), true);
}));

test('IDs named like object prototype members are ordinary IDs', () => withStore((store) => {
  const call = caller(store);
  // Reading a job that does not exist is unknown_job, not a server error.
  refused(call('job.read', { jobId: 'constructor' }), 'unknown_job');
  refused(call('job.read', { jobId: 'toString' }), 'unknown_job');
  // A job can be named constructor, and a requestId named toString is a fresh request, not a reused one.
  ok(call('job.create', { jobId: 'constructor', customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  assert.equal(ok(call('job.update_details', { jobId: 'constructor', baseRevision: 1, requestId: 'toString', customerPhone: '555-0100' })).revision, 2);
  assert.equal(ok(call('job.update_details', { jobId: 'constructor', baseRevision: 1, requestId: 'toString', customerPhone: '555-0100' })).replayed, true);
  ok(call('job.update_details', { jobId: 'constructor', baseRevision: 2, requestId: 'hasOwnProperty', customerPhone: '555-0101' }));
  assert.equal(ok(call('job.read', { jobId: 'constructor' })).revision, 3);
  // The app's routes use the same store lookups.
  assert.equal(store.readJob('valueOf'), null);
  assert.deepEqual(store.apply('toString', { opId: 'op-1', baseRevision: 1, contentHash: 'x' }, (current) => current), { status: 'rejected', reason: 'unknown_job' });
}));

/** A saved estimate copied from an earlier template: one line fewer than today's template.json, other fixed values, and a retired category. */
function olderTemplateSnapshot(started: JobSnapshot, jobId: string): JobSnapshot {
  const draft = legacyEstimateForTest(started.draft!);
  const lines = draft.lines.slice(0, -1).map((line, index) => ({
    ...line,
    quantity: line.quantity ?? 1,
    ...(index === 0 ? { unitCostCents: line.unitCostCents + 1234, markupBps: line.markupBps + 100, note: 'Older template note', categoryId: 'retired-category' } : {}),
  }));
  return { ...structuredClone(started), jobId, draft: { ...draft, jobId, templateName: 'Older template name', lines } };
}

test('estimate.read shows a saved estimate\'s own lines, never a line the template gained later, and agrees with preview.read', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-READ-OLD';
  ok(call('job.create', { jobId: 'SYN-JOB-READ-NEW', customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  ok(call('estimate.start', { jobId: 'SYN-JOB-READ-NEW', baseRevision: 1, requestId: 'req-start' }));
  const started = ok(call('job.read', { jobId: 'SYN-JOB-READ-NEW' })).snapshot as JobSnapshot;
  const older = olderTemplateSnapshot(started, jobId);
  const missingLine = started.draft!.lines.at(-1)!.lineId;
  store.createJob(jobId, older);

  const estimate = ok(call('estimate.read', { jobId }));
  const rows = estimate.rows as Array<{ kind: string; lineId?: string; categoryId?: string; name?: string }>;
  assert.deepEqual(rows.filter((row) => row.kind === 'line').map((row) => row.lineId), older.draft!.lines.map((item) => item.lineId));
  assert.equal(rows.some((row) => row.lineId === missingLine), false, 'today\'s added line is not shown');
  // A category today's template does not have is named by the saved draft's own category ID.
  assert.equal(rows.find((row) => row.kind === 'category' && row.categoryId === 'retired-category')?.name, 'retired-category');
  const total = estimate.total as { incompleteCount: number; label: string; cents: number };
  assert.equal(total.incompleteCount, 0);
  assert.equal(total.label, 'Estimate total');
  refused(call('estimate.set_quantity', { jobId, baseRevision: 1, requestId: 'req-missing', lineId: missingLine, quantity: 1 }), 'unknown_line');

  const preview = ok(call('preview.read', { jobId }));
  const packet = preview.packet as { incomplete: unknown[]; lines: Array<{ id: string; category: string }> };
  assert.equal(packet.incomplete.length, total.incompleteCount, 'estimate.read and preview.read agree on completeness');
  assert.equal(packet.lines.find((item) => item.id === older.draft!.lines[0]!.lineId)?.category, 'retired-category');
}));

test('a flat estimate reads without changing the jobs file, then accepts, signs, bills and upgrades only at its first job edit', () => withStore((store) => {
  const jobId = 'SYN-LEGACY-DISK';
  const starter: JobSnapshot = {
    jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '100 Synthetic Street',
    templateId: templateOnDisk.id, draft: deriveDraft(templateOnDisk, jobId), documents: [],
  };
  const original = olderTemplateSnapshot(starter, jobId);
  const flat = { ...original, draft: { ...original.draft!, taxRateBps: 0, lines: original.draft!.lines.map((line) => ({ ...line, taxable: true })) } };
  store.createJob(jobId, flat);
  const file = join(store.directory, 'jobs.json');
  const bytes = readFileSync(file);
  const call = (name: string, input: Record<string, unknown> = {}) => ok(caller(store)(name, { jobId, ...input }));
  const before = call('estimate.read');
  const migrated = readEstimateDraft(flat.draft!);
  const originalLines = migrated.lines.map((line) => projectLine(line, migrated.defaultMarkupBps));
  const charge = originalLines.reduce((sum, line) => sum + line.chargeBeforeTaxCents!, 0);
  assert.deepEqual(call('job.read').snapshot, { ...readEstimateSnapshot(flat), customerEmail: '', notes: '' });
  assert.deepEqual(call('revision.read', { revision: 1 }).snapshot, flat);
  assert.deepEqual((before.rows as Array<{ kind: string; projection: unknown }>).filter(({ kind }) => kind === 'line').map(({ projection }) => projection), originalLines);
  assert.deepEqual(before.total, { cents: charge, incompleteCount: 0, label: 'Estimate total', formatted: '$358.97' });
  assert.equal((call('preview.read').packet as Packet).contractorChargeCents, charge);
  assert.deepEqual(readFileSync(file), bytes);

  let revision = call('estimate.accept', { requestId: 'accept', estimateRevision: 1 }).revision as number;
  const packet = call('preview.read', { revision: 1 }).packet as Packet & { digest: string };
  assert.match(packet.digest, /^[a-f0-9]{64}$/);
  revision = call('contract.record_signed', { requestId: 'sign', baseRevision: revision, signedBy: 'Synthetic Customer', signedOn: '2020-01-01' }).revision as number;
  const signing = call('contract.read').data;
  const drawId = 'draw-1';
  for (const [name, fields] of [
    ['create_draft', {}],
    ['set_line_amount', { lineId: 'materials', currentCents: 100 }],
    ['issue_draw', {}],
  ] as const) {
    revision = call(`draws.${name}`, { drawId, baseRevision: revision, requestId: name, ...fields }).revision as number;
  }
  const issued = call('draws.reprint_packet', { drawId }).data;
  const frozenFiles = readdirSync(store.directory).filter((name) => name.endsWith('.json') && name !== 'jobs.json');
  const frozen = frozenFiles.map((name) => readFileSync(join(store.directory, name)));
  assert.ok(frozenFiles.length >= 2, 'Draw and billing files were written');
  assert.deepEqual(readFileSync(file), bytes, 'acceptance and Draw writes leave the job file untouched');

  const rename = call('estimate.rename_line', { baseRevision: 1, requestId: 'name', lineId: 'materials', name: 'Renamed materials' });
  assert.equal(rename.revision, 2);
  assert.equal(store.readJob(jobId)?.snapshot.draft?.lines[0]?.itemId, 'materials');
  assert.equal(store.readJob(jobId)?.snapshot.draft?.items?.[0]?.name, 'Materials');
  assert.deepEqual(call('estimate.read').total, before.total);
  assert.deepEqual(call('estimate.read', { revision: 1 }), before);
  assert.deepEqual(call('revision.read', { revision: 1 }).snapshot, flat);
  assert.notDeepEqual(readFileSync(file), bytes);
  assert.deepEqual(call('preview.read', { revision: 1 }).packet, packet);
  assert.deepEqual(call('contract.read').data, signing);
  assert.deepEqual(call('draws.reprint_packet', { drawId }).data, issued);
  assert.deepEqual(frozenFiles.map((name) => readFileSync(join(store.directory, name))), frozen);
}));

test('each catalog line edit can be the first write to a flat estimate', () => withStore((store) => {
  const call = caller(store);
  const edits = [
    ['set_quantity', { quantity: 4 }],
    ['set_manual_cost', { manualCostCents: 12345 }],
    ['reconnect', {}],
    ['rename_line', { name: 'Renamed materials' }],
  ] as const;
  for (const [edit, fields] of edits) {
    const jobId = `SYN-LEGACY-${edit}`;
    const flat = olderTemplateSnapshot({
      jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '100 Synthetic Street',
      templateId: templateOnDisk.id, draft: deriveDraft(templateOnDisk, jobId), documents: [],
    }, jobId);
    store.createJob(jobId, flat);
    const input = { jobId, baseRevision: 1, requestId: 'edit', lineId: 'materials', ...fields };
    const saved = ok(call(`estimate.${edit}`, input));
    assert.equal(saved.revision, 2);
    assert.deepEqual((saved.snapshot as JobSnapshot).draft?.items, readEstimateSnapshot(flat).draft?.items);
    assert.deepEqual(ok(call('revision.read', { jobId, revision: 1 })).snapshot, flat);
    assert.equal(ok(call(`estimate.${edit}`, input)).replayed, true);
  }
}));

test('locked flat estimates accept an unchanged app sync or a line rename as their first structured job write', () => withStore((store) => {
  for (const name of ['Materials', 'Renamed materials']) {
    const jobId = name === 'Materials' ? 'SYN-LOCK-UNCHANGED' : 'SYN-LOCK-RENAME';
    const original = olderTemplateSnapshot({
      jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '100 Synthetic Street',
      templateId: templateOnDisk.id, draft: deriveDraft(templateOnDisk, jobId), documents: [],
    }, jobId);
    const flat = { ...original, draft: { ...original.draft!, taxRateBps: 0, lines: original.draft!.lines.map((line) => ({ ...line, taxable: true })) } };
    store.createJob(jobId, flat);
    ok(caller(store)('estimate.accept', { jobId, requestId: 'accept' }));
    const copy = { ...flat, draft: { ...flat.draft!, lines: flat.draft!.lines.map((line) => line.lineId === 'materials' ? { ...line, name } : line) } };
    assert.equal(appSave(store, jobId, 'save-locked', 1, copy).status, 'accepted');
    assert.equal(store.readJob(jobId)?.snapshot.draft?.items?.[0]?.name, 'Materials');
    assert.equal(store.readJob(jobId)?.snapshot.draft?.lines[0]?.name, name);
    assert.deepEqual(store.readRevision(jobId, 1)?.snapshot, flat);
  }
}));

test('flat legacy estimate reads and line renames match across the app and catalog', () => withStore((store) => {
  const call = caller(store);
  const legacyJob = (jobId: string) => olderTemplateSnapshot({
    jobId, customerName: 'Sample Customer', customerPhone: '', siteLabel: 'Sample Site',
    templateId: templateOnDisk.id, draft: deriveDraft(templateOnDisk, jobId), documents: [],
  }, jobId);
  const app = legacyJob('SYN-APP-RENAME');
  const catalog = legacyJob('SYN-CATALOG-RENAME');
  store.createJob(app.jobId, app);
  store.createJob(catalog.jobId, catalog);
  const appRead = readEstimateSnapshot(app);
  assert.equal(canonicalJson(ok(call('job.read', { jobId: app.jobId })).snapshot), canonicalJson({ ...appRead, customerEmail: '', notes: '' }));
  const estimate = ok(call('estimate.read', { jobId: app.jobId }));
  const estimateCategories = (estimate.categories as Array<Record<string, unknown>>).map(({ categoryId, code, name }) => ({ categoryId, code, name }));
  assert.equal(canonicalJson(estimateCategories), canonicalJson(appRead.draft?.categories));
  const estimateItems = (estimate.items as Array<Record<string, unknown>>).map(({ itemId, categoryId, code, name }) => ({ itemId, categoryId, code, name }));
  assert.equal(canonicalJson(estimateItems), canonicalJson(appRead.draft?.items));

  const lineId = 'materials';
  const name = 'Renamed materials';
  const edited = renameEstimateLine(appRead.draft!, lineId, name);
  assert.equal(appSave(store, app.jobId, 'app-rename', 1, { ...app, draft: edited }).status, 'accepted');
  const result = ok(call('estimate.rename_line', { jobId: catalog.jobId, baseRevision: 1, requestId: 'op-rename', lineId, name }));
  const saved = (result.snapshot as JobSnapshot).draft!;
  assert.equal(canonicalJson({ ...saved, jobId: app.jobId }), canonicalJson(store.readJob(app.jobId)?.snapshot.draft));
  assert.equal(saved.items?.find(({ itemId }) => itemId === lineId)?.name, 'Materials');
  assert.equal(saved.lines.find((line) => line.lineId === lineId)?.name, name);
  assert.deepEqual(store.readRevision(catalog.jobId, 1)?.snapshot, catalog);
}));

test('pricing distinguishes a pending unit cost, manual price, deliberate zero and resolved default markup at acceptance', () => withStore((store) => {
  const jobId = 'SYN-DECIMAL-PRICE';
  const call = (name: string, input: Record<string, unknown> = {}) => caller(store)(name, { jobId, ...input });
  ok(call('job.create', { customerName: 'Sample Customer', siteLabel: 'Sample Site' }));
  ok(call('estimate.start', { baseRevision: 1, requestId: 'start' }));
  let revision = 2;
  const edit = (name: string, fields: Record<string, unknown>) => {
    const result = ok(call(`estimate.${name}`, { baseRevision: revision, requestId: `pricing-${revision}`, ...fields }));
    revision = Number(result.revision);
  };
  edit('set_tax_rate', { taxRateBps: 0 });
  const lineId = 'exterior-doors';
  edit('put_line', { lineId, quantityThousandths: 12500, unitCostCents: null, markupBps: null });
  let view = ok(call('estimate.read'));
  assert.equal(line(view, lineId).projection.chargeBeforeTaxCents, null);
  const pending = (view.items as Array<{ itemId: string; chargeCents: number | null; incompleteCount: number }>).find(({ itemId }) => itemId === 'flooring-and-doors');
  assert.equal(pending?.chargeCents, null);
  assert.equal(pending?.incompleteCount, 1);
  assert.equal((view.total as { incompleteCount: number }).incompleteCount, 1);
  refused(call('estimate.accept', { requestId: 'pending' }), 'estimate_incomplete');
  edit('set_manual_cost', { lineId, manualCostCents: 100 });
  assert.equal(line(ok(call('estimate.read')), lineId).projection.chargeBeforeTaxCents, 110);
  edit('reconnect', { lineId });
  assert.equal(line(ok(call('estimate.read')), lineId).projection.chargeBeforeTaxCents, null);
  edit('put_line', { lineId, unitCostCents: 0 });
  assert.equal(line(ok(call('estimate.read')), lineId).projection.chargeBeforeTaxCents, 0);
  edit('set_default_markup', { markupBps: 2000 });
  edit('put_line', { lineId, unitCostCents: 800 });
  view = ok(call('estimate.read'));
  assert.equal(line(view, lineId).projection.chargeBeforeTaxCents, 12000);
  assert.equal(line(view, 'materials').projection.chargeBeforeTaxCents, 22000);
  const accepted = ok(call('estimate.accept', { requestId: 'accept' }));
  const approved = (accepted.book as { lines: Array<{ lineId: string; markupBps: number }> }).lines;
  assert.equal(approved.find((line) => line.lineId === lineId)?.markupBps, 2000);
  assert.equal(approved.find((line) => line.lineId === 'materials')?.markupBps, 1000);
  assert.equal((ok(call('preview.read')).packet as Packet).lines.find(({ id }) => id === lineId)?.quantity, 12.5);
}));

test('all estimate edit refusals preserve the revision and accepted edits allow only the three renames', () => withStore((store) => {
  const jobId = 'SYN-EDIT-REFUSALS';
  const call = (name: string, input: Record<string, unknown> = {}) => caller(store)(name, { jobId, ...input });
  ok(call('job.create', { customerName: 'Sample Customer', siteLabel: 'Sample Site' }));
  ok(call('estimate.start', { baseRevision: 1, requestId: 'start' }));
  const refuses = (name: string, fields: Record<string, unknown>, code: string, status: number, baseRevision = 2) => {
    const answer = refused(call(`estimate.${name}`, { baseRevision, requestId: `refuse-${name}`, ...fields }), code);
    assert.equal(httpStatus(answer), status);
    return answer;
  };
  for (const [name, fields, code, status] of [
    ['move_category', { categoryId: 'rough-carpentry', beforeCategoryId: 'missing' }, 'unknown_category', 404],
    ['remove_item', { itemId: 'missing' }, 'unknown_item', 404],
    ['remove_line', { lineId: 'missing' }, 'unknown_line', 404],
    ['remove_category', { categoryId: 'flooring' }, 'category_not_empty', 409],
    ['put_category', { categoryId: 'new' }, 'invalid_input', 400],
    ['put_category', { categoryId: 'flooring', code: 'x'.repeat(21) }, 'invalid_input', 400],
    ['put_item', { itemId: 'framing', categoryId: 'flooring' }, 'invalid_input', 400],
    ['put_line', { lineId: 'materials', itemId: 'flooring-and-doors' }, 'invalid_input', 400],
    ['put_line', { lineId: 'materials', unit: 'x'.repeat(41) }, 'invalid_input', 400],
    ['put_line', { lineId: 'materials', unitCostCents: Number.MAX_SAFE_INTEGER }, 'amount_out_of_range', 400],
    ['set_default_markup', { markupBps: 1000001 }, 'invalid_input', 400],
    ['set_tax_rate', { taxRateBps: -1 }, 'tax_rate_out_of_range', 422],
    ['set_tax_rate', { taxRateBps: 10001 }, 'tax_rate_out_of_range', 422],
    ['set_taxable', { lineIds: [], taxable: false }, 'invalid_input', 400],
    ['set_taxable', { lineIds: Array(501).fill('materials'), taxable: false }, 'invalid_input', 400],
    ['set_taxable', { lineIds: ['materials', 'missing-1', 'missing-2'], taxable: false }, 'unknown_line', 404],
    ['put_line', { lineId: 'materials', taxable: 0 }, 'invalid_input', 400],
    ['set_quantity', { lineId: 'materials', quantity: 1, quantityThousandths: null }, 'invalid_input', 400],
    ['set_quantity', { lineId: 'materials', quantityThousandths: 0.5 }, 'invalid_input', 400],
    ['set_quantity', { lineId: 'materials', quantityThousandths: 1, baseRevision: undefined }, 'base_revision_required', 428],
  ] as const) {
    const result = refuses(name, fields, code, status);
    if (code.startsWith('unknown_') && !result.ok) assert.match(result.error.message, /missing/);
    if (name === 'set_taxable' && code === 'unknown_line' && !result.ok) assert.deepEqual(result.error.details, { lineId: 'missing-1' });
  }
  assert.equal(store.readJob(jobId)?.revision, 2);
  ok(call('estimate.set_quantity', { baseRevision: 2, requestId: 'price', lineId: 'exterior-doors', quantity: 0 }));
  ok(call('estimate.set_tax_rate', { baseRevision: 3, requestId: 'estimate-tax', taxRateBps: 0 }));
  ok(call('estimate.accept', { requestId: 'accept' }));
  const frozen = ok(call('preview.read')).packet;
  const snapshot = store.readJob(jobId)!.snapshot;
  const draft = readEstimateDraft(snapshot.draft!);
  for (const edited of [
    { ...draft, taxRateBps: 840 },
    { ...draft, lines: draft.lines.map((line) => ({ ...line, taxable: !line.taxable })) },
  ]) appRefusal(() => appSave(store, jobId, 'locked-tax', 4, { ...snapshot, draft: edited }), 'estimate_locked');
  for (const [name, fields] of [
    ['set_default_markup', { markupBps: 1000 }],
    ['set_tax_rate', { taxRateBps: 840 }],
    ['set_taxable', { lineIds: ['materials'], taxable: false }],
    ['put_category', { categoryId: 'flooring', name: 'Same amounts' }],
    ['move_category', { categoryId: 'flooring', beforeCategoryId: null }],
    ['remove_category', { categoryId: 'flooring' }],
    ['put_item', { itemId: 'framing', name: 'Same amounts' }],
    ['move_item', { itemId: 'framing', beforeItemId: null }],
    ['remove_item', { itemId: 'framing' }],
    ['put_line', { lineId: 'materials', name: 'Same amounts', taxable: false }],
    ['move_line', { lineId: 'materials', beforeLineId: null }],
    ['remove_line', { lineId: 'materials' }],
    ['set_quantity', { lineId: 'materials', quantityThousandths: 10000 }],
  ] as const) refuses(name, fields, 'estimate_locked', 409, 4);
  ok(call('estimate.rename_category', { baseRevision: 4, requestId: 'category', categoryId: 'flooring', name: 'Renamed category' }));
  ok(call('estimate.rename_item', { baseRevision: 5, requestId: 'item', itemId: 'framing', name: 'Renamed item' }));
  ok(call('estimate.rename_line', { baseRevision: 6, requestId: 'line', lineId: 'materials', name: 'Renamed line' }));
  assert.equal(store.readJob(jobId)?.revision, 7);
  assert.deepEqual(ok(call('preview.read')).packet, frozen);
}));

test('the app\'s create keeps an estimate started from an older template, as after the API\'s data was lost', () => withStore((store) => {
  const call = caller(store);
  ok(call('job.create', { jobId: 'SYN-JOB-CREATE-NEW', customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  ok(call('estimate.start', { jobId: 'SYN-JOB-CREATE-NEW', baseRevision: 1, requestId: 'req-start' }));
  const started = ok(call('job.read', { jobId: 'SYN-JOB-CREATE-NEW' })).snapshot as JobSnapshot;
  const jobId = 'SYN-JOB-CREATE-OLD';
  const older = olderTemplateSnapshot(started, jobId);
  assert.deepEqual(checkAppCreate(store, jobId, older), readEstimateSnapshot(older));

  // The draft is still checked as a saved estimate of its own.
  const twice = { ...older, draft: { ...older.draft!, lines: [...older.draft!.lines, older.draft!.lines[0]!] } };
  appRefusal(() => checkAppCreate(store, jobId, twice), 'invalid_input', /listed twice/);
  const huge = { ...older, draft: { ...older.draft!, lines: older.draft!.lines.map((item, index) => index === 0 ? { ...item, quantity: 1_000_000_000_000 } : item) } };
  appRefusal(() => checkAppCreate(store, jobId, huge), 'invalid_input', /outside the range/);
  const fraction = { ...older, draft: { ...older.draft!, lines: older.draft!.lines.map((item, index) => index === 0 ? { ...item, unitCostCents: 1.5 } : item) } };
  appRefusal(() => checkAppCreate(store, jobId, fraction), 'invalid_input', /whole cents/);
  const otherTemplate = { ...older, draft: { ...older.draft!, templateId: 'some-other-template' } };
  appRefusal(() => checkAppCreate(store, jobId, otherTemplate), 'invalid_input', /job template/);
  // A carried estimate is not newly started: the app starts one only once the customer name and site address are
  // filled in, and either may be cleared later, as job.update_details and the sync write allow. Create keeps it as is.
  const cleared = { ...older, customerName: '', siteLabel: '' };
  assert.deepEqual(checkAppCreate(store, jobId, cleared), readEstimateSnapshot(cleared));
}));

test('media types must be legal Content-Type values, and document.remove takes the same 76-character document ID', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-MEDIA';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const bytesBase64 = Buffer.from('plan').toString('base64');
  const illegal = ['text/plain\r\nx-injected: 1', 'text/plain\n', 'text/plaín', 'text/日本', 'text/plain; charset=utf-8', 'text plain', 'text', `a/${'b'.repeat(126)}`];
  illegal.forEach((mediaType, index) => {
    refused(call('document.attach', { jobId, baseRevision: 1, requestId: `req-bad-${index}`, name: 'plan.txt', bytesBase64, mediaType }), 'invalid_input');
  });
  assert.equal(store.readJob(jobId)!.revision, 1);
  ok(call('document.attach', { jobId, baseRevision: 1, requestId: 'req-ok', name: 'plan.txt', bytesBase64, mediaType: 'application/vnd.synthetic+json' }));

  type Schema = { properties: Record<string, { pattern?: string }> };
  const schemaOf = (name: string) => catalogView().find((entry) => entry.name === name)!.inputSchema as Schema;
  const attachId = schemaOf('document.attach').properties.documentId!.pattern;
  assert.equal(schemaOf('document.remove').properties.documentId!.pattern, attachId);
  assert.equal(schemaOf('document.read').properties.documentId!.pattern, attachId);
  refused(call('document.remove', { jobId, baseRevision: 2, requestId: 'req-rm-77', documentId: `d${'x'.repeat(76)}` }), 'invalid_input');
}));

test('a document ID re-attached with the same bytes keeps one name and media type everywhere', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-REATTACH';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const bytesBase64 = Buffer.from('plan').toString('base64');
  ok(call('document.attach', { jobId, baseRevision: 1, requestId: 'req-1', documentId: 'doc-plan', name: 'plan.txt', mediaType: 'text/plain', bytesBase64 }));
  ok(call('document.remove', { jobId, baseRevision: 2, requestId: 'req-rm', documentId: 'doc-plan' }));
  const changes = [{ name: 'renamed.txt', mediaType: 'text/plain' }, { name: 'plan.txt', mediaType: 'application/octet-stream' }];
  changes.forEach((changed, index) => {
    const answer = refused(call('document.attach', { jobId, baseRevision: 3, requestId: `req-changed-${index}`, documentId: 'doc-plan', bytesBase64, ...changed }), 'document_id_exists');
    assert.equal(httpStatus(answer), 409);
  });
  assert.equal(store.readJob(jobId)!.revision, 3);
  // The same bytes, name and media type re-attach cleanly, and every read agrees.
  ok(call('document.attach', { jobId, baseRevision: 3, requestId: 'req-again', documentId: 'doc-plan', name: 'plan.txt', mediaType: 'text/plain', bytesBase64 }));
  const listed = (ok(call('job.read', { jobId })).snapshot as JobSnapshot).documents.find((item) => item.id === 'doc-plan');
  const read = ok(call('document.read', { jobId, documentId: 'doc-plan' })).document as { name: string; mediaType: string };
  assert.deepEqual({ name: read.name, mediaType: read.mediaType }, { name: listed!.name, mediaType: listed!.mediaType });
}));

function attachmentFixture(store: JobStore) {
  const jobId = 'SYN-JOB-METADATA';
  const call = (operation: string, input: Record<string, unknown> = {}) => caller(store)(operation, { jobId, ...input });
  ok(call('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' }));
  const documentId = 'doc-synthetic';
  const bytes = Buffer.from('synthetic plan\n');
  const path = join(store.directory, 'documents', jobId, documentId);
  const attach = { baseRevision: 1, requestId: 'attach', documentId, name: 'plan.txt', mediaType: 'text/plain', bytesBase64: bytes.toString('base64') };
  return { call, jobId, bytes, path, sidecar: `${path}.json`, attach };
}

function observeMetadataRenames(t: TestContext, sidecar: string, beforeRename: () => void) {
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === sidecar) beforeRename();
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
}

test('document attach and app upload leave a sidecar intact when its read fails', (t) => withStore((store) => {
  const { call, jobId, bytes, path, sidecar, attach } = attachmentFixture(store);
  ok(call('document.attach', attach));
  const original = store.readDocument(jobId, attach.documentId)!.document;
  ok(call('document.remove', { documentId: attach.documentId, baseRevision: 2, requestId: 'remove' }));
  const metadata = readFileSync(sidecar);
  const jobBytes = readFileSync(join(store.directory, 'jobs.json'));
  const busy = Object.assign(new Error('sidecar locked'), { code: 'EBUSY' });
  const permanent = Object.assign(new Error('sidecar read failed'), { code: 'EIO' });
  const read = fs.readFileSync;
  let failure: Error | undefined = busy;
  const reader = t.mock.method(fs, 'readFileSync', (file: Parameters<typeof read>[0], options?: Parameters<typeof read>[1]) => {
    if (file === sidecar && failure) {
      const error = failure;
      failure = undefined; // A later read could succeed after the lock releases.
      throw error;
    }
    return options === undefined ? read(file) : read(file, options);
  });
  observeMetadataRenames(t, sidecar, () => assert.fail('a failed read must not authorize a rename'));
  t.after(() => {
    reader.mock.restore();
    syncBuiltinESMExports();
  });

  const conflict = { ...attach, baseRevision: 3, requestId: 'changed-name', name: 'other.txt' };
  assert.throws(() => call('document.attach', conflict), (error) => error === busy);
  refused(call('document.attach', conflict), 'document_id_exists');
  failure = permanent;
  assert.throws(() => storeDocument(store, jobId, { ...original, name: 'other.txt' }, bytes), (error) => error === permanent);
  assert.deepEqual(readFileSync(sidecar), metadata);
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readFileSync(join(store.directory, 'jobs.json')), jobBytes);
  assert.deepEqual(readdirSync(join(store.directory, 'documents', jobId)).sort(), ['doc-synthetic', 'doc-synthetic.json']);
}));

test('document attach answers a retryable refusal after bounded record publication attempts and recovers missing metadata with the same request', (t) => withStore((store) => {
  const { call, jobId, bytes, path, sidecar, attach } = attachmentFixture(store);
  const folder = join(store.directory, 'documents', jobId);
  const locked = Object.assign(new Error('sidecar rename locked'), { code: 'EBUSY' });
  const jobBytes = readFileSync(join(store.directory, 'jobs.json'));
  let attempts = 0;
  let blocked = true;
  observeMetadataRenames(t, sidecar, () => {
    attempts += 1;
    if (blocked) throw locked;
  });

  // A sharing violation on every bounded attempt: the retryable refusal, nothing saved to the job.
  assert.equal(httpStatus(refused(call('document.attach', attach), 'attachment_publication_busy')), 423);
  assert.equal(attempts, 5);
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(existsSync(sidecar), false);
  assert.deepEqual(readFileSync(join(store.directory, 'jobs.json')), jobBytes);
  const stages = readdirSync(folder).filter((name) => name.startsWith('.meta-'));
  assert.equal(stages.length, 1);
  refused(call('document.read', { documentId: attach.documentId }), 'unknown_document');
  refused(call('document.attach', { ...attach, bytesBase64: Buffer.from('changed bytes').toString('base64') }), 'document_id_exists');

  blocked = false;
  assert.equal(revisionOf(call('document.attach', attach)), 2);
  const replay = ok(call('document.attach', attach));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 2);
  assert.equal(attempts, 6);
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readdirSync(folder).sort(), ['doc-synthetic', 'doc-synthetic.json', ...stages].sort());
  assert.equal(store.readJob(jobId)?.revision, 2);
}));

test('document attach preserves a saved payload occupying another attachment’s metadata path', (t) => withStore((store) => {
  const { call, jobId, bytes, path, sidecar, attach } = attachmentFixture(store);
  const failed = Object.assign(new Error('sidecar rename locked'), { code: 'EBUSY' });
  let blockFirstPublication = true;
  observeMetadataRenames(t, sidecar, () => {
    if (blockFirstPublication) throw failed;
  });
  refused(call('document.attach', attach), 'attachment_publication_busy');
  blockFirstPublication = false;

  const otherBytes = Buffer.from('second synthetic payload\n');
  const other = {
    ...attach, requestId: 'attach-second',
    documentId: `${attach.documentId}.json`, name: 'other.txt', bytesBase64: otherBytes.toString('base64'),
  };
  assert.equal(revisionOf(call('document.attach', other)), 2);
  assert.equal(revisionOf(call('document.remove', { baseRevision: 2, requestId: 'remove-second', documentId: other.documentId })), 3);
  const jobBytes = readFileSync(join(store.directory, 'jobs.json'));
  const otherSidecar = readFileSync(`${sidecar}.json`);
  const folder = join(store.directory, 'documents', jobId);
  const files = readdirSync(folder).sort();

  refused(call('document.attach', { ...attach, baseRevision: 3 }), 'document_id_exists');
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readFileSync(sidecar), otherBytes);
  assert.deepEqual(readFileSync(`${sidecar}.json`), otherSidecar);
  assert.deepEqual(readdirSync(folder).sort(), files);
  const read = ok(call('document.read', { documentId: other.documentId }));
  assert.equal(read.bytesBase64, other.bytesBase64);
  const replay = ok(call('document.attach', other));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 2);
  assert.deepEqual(readFileSync(join(store.directory, 'jobs.json')), jobBytes);
}));

// ---------------------------------------------------------------------------------------------------------------
// Jobs and Estimate saves when Windows still holds jobs.json after the store's bounded retry.

/** Decide each rename onto jobs.json; count the attempts. */
function heldJobsSave(t: TestContext, store: JobStore, decide: () => string | null) {
  const destination = join(store.directory, 'jobs.json');
  const rename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === destination) {
      attempts += 1;
      const code = decide();
      if (code) throw Object.assign(new Error(`synthetic ${code} replacing ${destination}`), { code, syscall: 'rename' });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return { attempts: () => attempts };
}

function savedJob(store: JobStore, jobId: string) {
  const bytes = readFileSync(join(store.directory, 'jobs.json'));
  const job = (JSON.parse(bytes.toString('utf8')) as { jobs: Record<string, { revision: number; history: { opId: string }[]; operations?: Record<string, unknown> }> }).jobs[jobId]!;
  return { bytes, revision: job.revision, history: job.history.map(({ opId }) => opId), receipts: Object.keys(job.operations ?? {}).sort() };
}

function assertJobSaveBusy(answer: OperationAnswer, jobId: string, directory: string) {
  refused(answer, 'job_save_busy');
  assert.equal(httpStatus(answer), 423);
  if (!answer.ok) {
    assert.deepEqual(answer.error.details, { jobId });
    assert.match(answer.error.message, /not committed.*Send the same request again/);
    assert.equal(answer.error.message.includes(directory), false, 'no local path is exposed');
  }
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a revisioned job write held by ${code} on every attempt answers 423 job_save_busy, then the same request saves once`, (t) => withStore((store) => {
    const call = caller(store);
    const jobId = 'SYN-JOB-HELD';
    ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
    const before = savedJob(store, jobId);
    let held = true;
    const save = heldJobsSave(t, store, () => (held ? code : null));
    const update = { jobId, baseRevision: 1, requestId: 'held-update', siteLabel: '200 Synthetic Street' };

    assertJobSaveBusy(call('job.update_details', update), jobId, store.directory);
    assert.equal(save.attempts(), 5, 'the store\'s bounded schedule');
    // The previous database, revision, history and receipt table are unchanged.
    const after = savedJob(store, jobId);
    assert.deepEqual(after, before);
    // A stale or changed request is still answered by the existing rules, without a save attempt.
    refused(call('job.update_details', { ...update, baseRevision: 2, requestId: 'held-stale' }), 'stale_base_revision');
    assert.equal(save.attempts(), 5);

    held = false;
    assert.equal(revisionOf(call('job.update_details', update)), 2);
    const replay = ok(call('job.update_details', update));
    assert.deepEqual([replay.revision, replay.replayed], [2, true]);
    assert.equal(save.attempts(), 6);
    assert.deepEqual(savedJob(store, jobId).history, ['held-update']);
  }));
}

test('job.create held through every attempt answers 423 job_save_busy, then the same request creates the job once', (t) => withStore((store) => {
  const call = caller(store);
  const create = { jobId: 'SYN-JOB-NEW', customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' };
  ok(call('job.create', { ...create, jobId: 'SYN-JOB-OTHER' }));
  const before = readFileSync(join(store.directory, 'jobs.json'));
  let held = true;
  const save = heldJobsSave(t, store, () => (held ? 'EBUSY' : null));
  assertJobSaveBusy(call('job.create', create), create.jobId, store.directory);
  assert.equal(save.attempts(), 5);
  assert.deepEqual(readFileSync(join(store.directory, 'jobs.json')), before);
  assert.equal(store.readJob(create.jobId), null);

  held = false;
  const created = ok(call('job.create', create));
  assert.deepEqual([created.revision, created.replayed], [1, false]);
  assert.equal(ok(call('job.create', create)).replayed, true);
  assert.equal(save.attempts(), 6);
}));

test('an Estimate write held briefly is waited out and saves one revision', (t) => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-BRIEF';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  let failures = 2;
  const save = heldJobsSave(t, store, () => (failures-- > 0 ? 'EACCES' : null));
  assert.equal(revisionOf(call('estimate.start', { jobId, baseRevision: 1, requestId: 'brief-start' })), 2);
  assert.equal(save.attempts(), 3);
  assert.deepEqual(savedJob(store, jobId).history, ['brief-start']);
}));

test('another job save error gets one attempt and keeps its own error', (t) => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-EIO';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const before = savedJob(store, jobId);
  const save = heldJobsSave(t, store, () => 'EIO');
  assert.throws(() => call('job.update_details', { jobId, baseRevision: 1, requestId: 'eio-update', siteLabel: '200 Synthetic Street' }),
    (error) => (error as NodeJS.ErrnoException).code === 'EIO' && !(error instanceof OperationFailure));
  assert.equal(save.attempts(), 1);
  assert.deepEqual(savedJob(store, jobId), before);
}));
