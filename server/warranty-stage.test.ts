import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Actor, JobSnapshot } from '../src/jobs/revision.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { httpStatus, runOperation, saveAppSnapshot, type OperationAnswer } from './operations.ts';

const agent: Actor = { kind: 'agent', label: 'Synthetic warranty agent' };
const person: Actor = { kind: 'person' };

function withStore(run: (store: JobStore) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-warranty-'));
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

function refused(answer: OperationAnswer, code: string, status?: number) {
  assert.equal(answer.ok, false, `${answer.operation} should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code, answer.error.message);
  if (status !== undefined) assert.equal(httpStatus(answer), status);
}

/** Every file in the store with its bytes, so "nothing was written" is shown on the files themselves. */
function storeBytes(store: JobStore, except: string[] = []) {
  const files: Record<string, string> = {};
  for (const name of readdirSync(store.directory, { recursive: true }) as string[]) {
    const path = join(store.directory, name);
    if (statSync(path).isFile() && !except.includes(name)) files[name] = readFileSync(path, 'base64');
  }
  return files;
}

function syntheticImport(jobId: string, extra: Record<string, unknown> = {}) {
  return {
    jobId,
    customerName: 'Synthetic Customer',
    siteLabel: '1 Synthetic Way',
    estimate: {
      defaultMarkupBps: 1000,
      taxRateBps: 0,
      categories: [{ categoryId: 'syn-site', code: 'S01', name: 'Synthetic Site' }],
      items: [{ itemId: 'syn-prep', categoryId: 'syn-site', code: 'S01.1', name: 'Synthetic Prep' }],
      lines: [{ lineId: 'syn-prep-ls', itemId: 'syn-prep', name: 'Synthetic lump sum', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100000, markupBps: null, taxable: false }],
    },
    ...extra,
  };
}

function listed(call: ReturnType<typeof caller>, jobId: string) {
  return (ok(call('job.list', {})).jobs as Array<Record<string, unknown>>).find((job) => job.jobId === jobId);
}

const entry = (jobId: string) => ({ jobId, customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Way' });

test('an imported warranty job is saved whole with its designation and lists as Warranty, with a known start date or none', () => withStore((store) => {
  const call = caller(store);
  const dated = ok(call('estimate.import', syntheticImport('SYN-W-DATED', { warranty: { startDate: '2025-05-01' } })));
  assert.equal(dated.revision, 1);
  assert.deepEqual(dated.warranty, { startDate: '2025-05-01' });
  const undated = ok(call('estimate.import', syntheticImport('SYN-W-UNDATED', { warranty: {} })));
  assert.deepEqual(undated.warranty, { startDate: null });
  ok(call('estimate.import', syntheticImport('SYN-W-NULL', { warranty: { startDate: null } })));

  // A new store over the same folder reads what was saved, as a reopened app does.
  const reopened = caller(createJobStore(store.directory), person);
  assert.deepEqual(listed(reopened, 'SYN-W-DATED'), { ...entry('SYN-W-DATED'), stage: 'warranty', contractStage: 'prospect', warranty: { startDate: '2025-05-01' } });
  assert.deepEqual(listed(reopened, 'SYN-W-UNDATED'), { ...entry('SYN-W-UNDATED'), stage: 'warranty', contractStage: 'prospect', warranty: { startDate: null } });
  assert.deepEqual(listed(reopened, 'SYN-W-NULL')?.warranty, { startDate: null });
  const read = ok(reopened('job.read', { jobId: 'SYN-W-DATED' }));
  assert.equal(read.revision, 1);
  assert.deepEqual(read.warranty, { startDate: '2025-05-01' });
  assert.deepEqual(ok(reopened('revision.read', { jobId: 'SYN-W-DATED', revision: 1 })).warranty, { startDate: '2025-05-01' });
  // The designation is a fact about the job, never part of the customer's snapshot or estimate.
  assert.equal(Object.hasOwn(read.snapshot as object, 'warranty'), false);
  // No Draw book, signature, invoice or kept paper comes with it.
  assert.deepEqual(readdirSync(store.directory).sort(), ['jobs.json']);
}));

test('the same warranty import replays, and a different designation for that job is refused without a write', () => withStore((store) => {
  const call = caller(store);
  const warranty = syntheticImport('SYN-W-REPLAY', { warranty: { startDate: '2025-05-01' } });
  ok(call('estimate.import', warranty));
  const before = storeBytes(store);
  const replay = ok(call('estimate.import', warranty));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.warranty, { startDate: '2025-05-01' });
  for (const other of [{}, { warranty: {} }, { warranty: { startDate: '2025-05-02' } }]) {
    refused(call('estimate.import', syntheticImport('SYN-W-REPLAY', other)), 'job_exists');
  }
  ok(call('estimate.import', syntheticImport('SYN-W-PLAIN')));
  refused(call('estimate.import', syntheticImport('SYN-W-PLAIN', { warranty: {} })), 'job_exists');
  assert.equal(storeBytes(store)['jobs.json'] === before['jobs.json'], false, 'only the plain import was added');
  assert.equal(listed(call, 'SYN-W-PLAIN')?.stage, 'prospect');

  // A later change does not turn the original import into a different one.
  ok(call('job.set_warranty', { jobId: 'SYN-W-REPLAY', baseRevision: 1, requestId: 'clear', warranty: false }));
  assert.equal(ok(call('estimate.import', warranty)).replayed, true);
  assert.equal(listed(call, 'SYN-W-REPLAY')?.stage, 'prospect');
}));

test('a warranty value that cannot be kept exactly refuses the whole import', () => withStore((store) => {
  const call = caller(store);
  for (const warranty of [
    { startDate: '2025-02-30' }, { startDate: '' }, { startDate: '5/1/2025' }, { startDate: 20250501 },
    { startDate: '2025-05-01', endDate: '2026-05-01' },
  ]) {
    refused(call('estimate.import', syntheticImport('SYN-W-BAD', { warranty })), 'invalid_input');
  }
  for (const warranty of [true, null, '2025-05-01']) {
    refused(call('estimate.import', syntheticImport('SYN-W-BAD', { warranty })), 'invalid_input');
  }
  assert.deepEqual(readdirSync(store.directory), []);
}));

test('a job saved without a designation lists and reads as it did before', () => withStore((store) => {
  const call = caller(store);
  ok(call('job.create', { jobId: 'SYN-W-OLD', customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Way' }));
  assert.deepEqual(listed(call, 'SYN-W-OLD'), { ...entry('SYN-W-OLD'), stage: 'prospect' });
  assert.equal(Object.hasOwn(ok(call('job.read', { jobId: 'SYN-W-OLD' })), 'warranty'), false);
  assert.equal(Object.hasOwn(ok(call('revision.read', { jobId: 'SYN-W-OLD', revision: 1 })), 'warranty'), false);
  assert.equal(readFileSync(join(store.directory, 'jobs.json'), 'utf8').includes('warrantyChanges'), false);
}));

test('job.set_warranty designates, corrects and removes through the job’s revision rules', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-W-SET';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Way' }));
  const created = ok(call('job.read', { jobId })).snapshot;
  const set = (baseRevision: number, requestId: string, fields: Record<string, unknown>) =>
    call('job.set_warranty', { jobId, baseRevision, requestId, ...fields });

  const first = ok(set(1, 'designate', { warranty: true }));
  assert.equal(first.revision, 2);
  assert.deepEqual(first.warranty, { startDate: null });
  assert.equal((first.history as { operation: string }).operation, 'job.set_warranty');
  assert.deepEqual(first.snapshot && (first.snapshot as JobSnapshot).customerName, 'Synthetic Customer');
  assert.deepEqual(listed(call, jobId), { ...entry(jobId), stage: 'warranty', contractStage: 'prospect', warranty: { startDate: null } });

  const before = storeBytes(store);
  const replay = ok(set(1, 'designate', { warranty: true }));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 2);
  assert.deepEqual(replay.warranty, { startDate: null });
  refused(set(1, 'designate', { warranty: true, startDate: '2025-05-01' }), 'request_id_reused', 409);
  refused(set(1, 'stale', { warranty: false }), 'stale_base_revision', 409);
  refused(set(2, 'again', { warranty: true }), 'warranty_unchanged', 409);
  refused(set(2, 'bad-date', { warranty: true, startDate: '2025-13-01' }), 'invalid_input');
  refused(set(2, 'date-on-removal', { warranty: false, startDate: '2025-05-01' }), 'invalid_input');
  refused(set(2, 'no-choice', {}), 'invalid_input');
  refused(call('job.set_warranty', { jobId: 'SYN-W-NONE', baseRevision: 1, requestId: 'none', warranty: true }), 'unknown_job', 404);
  assert.deepEqual(storeBytes(store), before, 'a replay or refusal writes nothing');

  assert.deepEqual(ok(set(2, 'date', { warranty: true, startDate: '2025-05-01' })).warranty, { startDate: '2025-05-01' });
  // Leaving the date out keeps the known one, so it cannot be lost by designating again.
  refused(set(3, 'kept', { warranty: true }), 'warranty_unchanged');
  assert.deepEqual(ok(set(3, 'unknown-date', { warranty: true, startDate: null })).warranty, { startDate: null });
  const removed = ok(set(4, 'remove', { warranty: false }));
  assert.equal(removed.warranty, null);
  assert.deepEqual(listed(call, jobId), { ...entry(jobId), stage: 'prospect' });
  assert.equal(Object.hasOwn(ok(call('job.read', { jobId })), 'warranty'), false);
  refused(set(5, 'remove-again', { warranty: false }), 'warranty_unchanged');

  // Each saved revision still reads the designation it had, and the customer's snapshot never changed.
  const at = (revision: number) => ok(call('revision.read', { jobId, revision }));
  assert.deepEqual([1, 2, 3, 4, 5].map((revision) => at(revision).warranty), [undefined, { startDate: null }, { startDate: '2025-05-01' }, { startDate: null }, undefined]);
  for (const revision of [2, 3, 4, 5]) assert.deepEqual(at(revision).snapshot, at(1).snapshot);
  assert.deepEqual(ok(call('job.read', { jobId })).snapshot, created);
}));

test('an app save after designation keeps it, and a later job edit keeps it', () => withStore((store) => {
  const call = caller(store, person);
  const jobId = 'SYN-W-SYNC';
  ok(call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Way' }));
  ok(call('job.set_warranty', { jobId, baseRevision: 1, requestId: 'designate', warranty: true, startDate: '2025-05-01' }));
  const snapshot = ok(call('job.read', { jobId })).snapshot as JobSnapshot;
  assert.equal(saveAppSnapshot(store, jobId, { opId: 'app-note', baseRevision: 2, snapshot: { ...snapshot, notes: 'Synthetic note' } }, person).status, 'accepted');
  ok(call('job.update_details', { jobId, baseRevision: 3, requestId: 'phone', customerPhone: '555-0100' }));
  assert.deepEqual(ok(call('job.read', { jobId })).warranty, { startDate: '2025-05-01' });
  assert.equal(listed(call, jobId)?.stage, 'warranty');
  // The snapshot itself has no warranty field, so the app cannot add or drop one.
  assert.throws(() => saveAppSnapshot(store, jobId, { opId: 'forged', baseRevision: 4, snapshot: { ...snapshot, warranty: null } }, person), /warranty is not a snapshot field/);
}));

test('designation leaves an unaccepted job with no Draw book and no way to bill', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-W-UNACCEPTED';
  ok(call('estimate.import', syntheticImport(jobId, { warranty: {} })));
  refused(call('draws.create_draft', { jobId, baseRevision: 1, requestId: 'draft', drawId: 'one' }), 'estimate_not_accepted', 409);
  refused(call('draws.issue_draw', { jobId, baseRevision: 1, requestId: 'issue', drawId: 'one' }), 'estimate_not_accepted', 409);
  refused(call('contract.record_signed', { jobId, baseRevision: 1, requestId: 'sign', signedBy: 'Synthetic Customer', signedOn: '2020-01-01' }), 'estimate_not_accepted', 409);
  // A Draws call reads document wording, which sets that file up on any new store. No Draw book or invoice appears.
  assert.deepEqual(readdirSync(store.directory).filter((name) => name !== 'wording.json'), ['jobs.json']);
}));

test('designating an accepted or signed job changes its listed stage and nothing it holds', () => withStore((store) => {
  const call = caller(store);
  const jobId = 'SYN-W-ACCEPTED';
  ok(call('estimate.import', syntheticImport(jobId)));
  ok(call('estimate.accept', { jobId, requestId: 'accept', estimateRevision: 1, contingencyCents: 5_000 }));
  assert.equal(listed(call, jobId)?.stage, 'accepted');
  const money = () => ({
    estimate: ok(call('estimate.read', { jobId })).amounts,
    lock: ok(call('estimate.lock_status', { jobId })),
    book: ok(call('draws.get_book', { jobId })),
    preview: ok(call('preview.read', { jobId, revision: 1 })).packet,
  });
  const accepted = money();
  const files = storeBytes(store, ['jobs.json']);

  ok(call('job.set_warranty', { jobId, baseRevision: 1, requestId: 'designate', warranty: true }));
  assert.deepEqual(listed(call, jobId), { ...entry(jobId), stage: 'warranty', contractStage: 'accepted', warranty: { startDate: null } });
  assert.deepEqual(money(), accepted);
  assert.deepEqual(storeBytes(store, ['jobs.json']), files, 'Draws, Billing and kept papers are byte for byte the same');

  // Signing and the Draw rules work as on any accepted job; the designation neither adds nor removes eligibility.
  const draw = (requestId: string, name: string, fields: Record<string, unknown>) => {
    const revision = (ok(call('draws.get_book', { jobId })) as { revision: number }).revision;
    return call(name, { jobId, baseRevision: revision, requestId, ...fields });
  };
  ok(draw('draft', 'draws.create_draft', { drawId: 'one' }));
  ok(draw('amount', 'draws.set_line_amount', { drawId: 'one', lineId: 'syn-prep-ls', currentCents: 1_000 }));
  refused(draw('unsigned-issue', 'draws.issue_draw', { drawId: 'one' }), 'contract_not_signed');
  ok(draw('sign', 'contract.record_signed', { signedBy: 'Synthetic Customer', signedOn: '2020-01-01' }));
  assert.deepEqual(listed(call, jobId), { ...entry(jobId), stage: 'warranty', contractStage: 'signed', warranty: { startDate: null } });
  const signedFiles = storeBytes(store, ['jobs.json']);
  ok(call('job.set_warranty', { jobId, baseRevision: 2, requestId: 'remove', warranty: false }));
  assert.deepEqual(listed(call, jobId), { ...entry(jobId), stage: 'signed' });
  assert.deepEqual(storeBytes(store, ['jobs.json']), signedFiles);
}));
