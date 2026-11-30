import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { EstimateTemplate } from '../src/estimate/model.ts';
import { pinSavedRevision } from '../src/jobs/packet.ts';
import type { Actor, JobSnapshot, LocalRecord } from '../src/jobs/revision.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { catalogView, httpStatus, operations, runOperation, type OperationAnswer } from './operations.ts';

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

test('the catalog lists every operation once, with its CLI command, MCP tool, HTTP route and a strict input schema', () => {
  const names = operations.map((operation) => operation.name);
  const tools = operations.map((operation) => operation.tool);
  assert.equal(new Set(names).size, names.length);
  assert.equal(new Set(tools).size, tools.length);
  assert.deepEqual(names.sort(), [
    'document.attach', 'document.read', 'document.remove', 'estimate.read', 'estimate.reconnect', 'estimate.set_manual_cost',
    'estimate.set_quantity', 'estimate.start', 'job.create', 'job.read', 'job.save_snapshot', 'job.update_details',
    'preview.read', 'revision.read', 'template.read',
  ]);
  for (const entry of catalogView()) {
    assert.equal(entry.cli, `projects ${entry.name}`);
    assert.equal(entry.http[0], `POST /api/operations/${entry.name}`);
    assert.match(entry.mcpTool, /^[a-z_]+$/);
    assert.equal((entry.inputSchema as { additionalProperties: boolean }).additionalProperties, false);
    const required = (entry.inputSchema as { required: string[] }).required;
    if (entry.revisioned) assert.deepEqual(required.slice(0, 3), ['jobId', 'baseRevision', 'requestId']);
    if (entry.access === 'read') assert.equal(required.includes('requestId'), false);
  }
});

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
  assert.equal((zero.snapshot as JobSnapshot).draft?.lines.find((item) => item.lineId === 'carpet')?.quantity, 0);
  let helper = ok(call('estimate.read', { jobId }));
  assert.equal(line(helper, 'exterior-doors').projection.chargeStatus, 'missing');
  assert.equal(line(helper, 'exterior-doors').projection.chargeBeforeTaxCents, null);
  assert.match((helper.total as { label: string }).label, /Partial estimate total \(1 incomplete line\)/);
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
    assert.equal(preview.signed, false);
  }
  const latest = ok(call('preview.read', { jobId }));
  assert.equal(latest.revision, 4);
  assert.equal((latest.labels as { contractorCharge: string }).contractorCharge, '$1,265.00');
}));

test('whole-snapshot saves are checked, keyed by the snapshot like the app\'s sync, and record who saved them', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-JOB-SNAP';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  const current = ok(call('job.read', { jobId })).snapshot as JobSnapshot;
  refused(call('job.save_snapshot', { jobId, baseRevision: 1, requestId: 'req-bad', snapshot: { ...current, jobId: 'OTHER' } }), 'invalid_input');
  const badLine = {
    ...current,
    draft: {
      jobId, templateId: 'rough-bid-starter', templateName: 'x', taxApplied: false,
      lines: [{ lineId: 'materials', categoryId: 'c', name: 'n', unit: 'u', note: '', quantity: 1, unitCostCents: 1, markupBps: 0, manualCostCents: null, link: 'overridden' }],
    },
  };
  refused(call('job.save_snapshot', { jobId, baseRevision: 1, requestId: 'req-bad-line', snapshot: badLine }), 'invalid_input');
  const edited = { ...current, customerPhone: '555-0123' };
  const saved = ok(call('job.save_snapshot', { jobId, baseRevision: 1, requestId: 'op-shared', snapshot: edited }));
  assert.equal(saved.revision, 2);
  // The app's sync route sending the same op ID and snapshot replays the same saved revision.
  const viaApp = store.submit(jobId, { opId: 'op-shared', baseRevision: 1, snapshot: edited }, { actor: person, operation: 'job.save_snapshot', at: 'x' });
  assert.equal(viaApp.status, 'accepted');
  if (viaApp.status === 'accepted') assert.equal(viaApp.revision, 2);
  // A person's save through the app is recorded as a person.
  const personSave = store.submit(jobId, { opId: 'op-person', baseRevision: 2, snapshot: { ...edited, siteLabel: '200 Synthetic Street' } }, { actor: person, operation: 'job.save_snapshot', at: 'x' });
  assert.equal(personSave.status, 'accepted');
  const history = ok(call('job.read', { jobId })).history as Array<{ actor: Actor; revision: number }>;
  assert.deepEqual(history.map((entry) => [entry.revision, entry.actor.kind]), [[2, 'agent'], [3, 'person']]);
  refused(call('no.such_operation', {}), 'unknown_operation');
  refused(call('job.read', { jobId, extra: true }), 'invalid_input');
  refused(call('job.read', { jobId: 'MISSING-JOB' }), 'unknown_job');
}));
