import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { defaultContract } from '../src/billing/contract-wording.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { defaultSettings } from './billing-store.ts';
import { drawsStoreFor } from './draws-operations.ts';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';

// Setting up a missing wording.json (the first read of the document wording) while Windows holds it past the shared
// retry's last attempt answers the path-free 423 wording_save_busy from every workflow that reads the wording, before
// anything is committed. billing.update_settings sets the wording up after its change is validated and before
// billing.json is saved, so a refused setup leaves this request uncommitted.

const actor = { kind: 'agent', label: 'Synthetic wording setup test' } as const;
const jobId = 'job-synthetic-1';
const typedTerms = 'Synthetic contract terms typed in the earlier Settings screen.';

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-wording-setup-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const jobs = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) => runOperation(jobs, name, input, actor, () => '2026-12-03T12:00:00.000Z', () => '2026-12-03');
  const must = <T = { revision: number; replayed: boolean }>(name: string, input: Record<string, unknown> = {}) => {
    const answer = call(name, input);
    assert.ok(answer.ok, JSON.stringify(answer));
    return answer.result as T;
  };
  const billingPath = join(directory, 'billing.json');
  const wordingPath = join(directory, 'wording.json');
  const billing = () => readFileSync(billingPath);
  const ledger = () => JSON.parse(readFileSync(billingPath, 'utf8')) as {
    settings: { revision: number; nextNumber: number; business: { name: string } }; requests: Record<string, unknown>; invoices: Record<string, unknown>;
  };
  return { directory, jobs, call, must, billingPath, wordingPath, billing, ledger };
}

/** Refuse every rename onto wording.json the way Windows does while it holds the stage, and count the attempts. */
function holdWording(t: TestContext, directory: string, held: () => boolean) {
  const rename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === join(directory, 'wording.json')) {
      attempts += 1;
      if (held()) throw Object.assign(new Error('synthetic EBUSY replacing wording.json'), { code: 'EBUSY', syscall: 'rename' });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return { attempts: () => attempts };
}

function assertSetupBusy(answer: OperationAnswer, directory: string) {
  assert.ok(!answer.ok, JSON.stringify(answer));
  assert.deepEqual([answer.error.code, httpStatus(answer), answer.error.details], ['wording_save_busy', 423, undefined]);
  assert.match(answer.error.message, /^The document wording file could not be set up because Windows is still using it\. Try again shortly\.$/);
  const wire = JSON.stringify(answer);
  assert.equal(wire.includes(directory.replaceAll('\\', '\\\\')) || wire.includes('synthetic'), false, 'no local path or rename error');
}

const settingsChange = (requestId: string, baseRevision = 1) => ({ baseRevision, requestId, business: { name: 'Synthetic Builder Co' } });

test('billing.update_settings refuses a held wording setup before committing; the exact retry commits once and replays', (t) => {
  const s = setup(t);
  s.must('billing.create_customer', { requestId: 'seed-customer', customerId: 'cus-seed', name: 'Synthetic Customer', billingAddress: '1 Synthetic Road' });
  assert.equal(existsSync(s.wordingPath), false, 'a customer write does not set the wording up');
  const before = s.billing();
  let held = true;
  const save = holdWording(t, s.directory, () => held);

  assertSetupBusy(s.call('billing.update_settings', settingsChange('held-settings')), s.directory);
  assert.equal(save.attempts(), 5, 'the bounded schedule, once');
  assert.deepEqual(s.billing(), before, 'billing.json unchanged: settings revision, business and receipts');
  assert.equal(existsSync(s.wordingPath), false);

  held = false;
  const saved = s.must<{ revision: number; replayed: boolean; data: { business: { name: string } } }>('billing.update_settings', settingsChange('held-settings'));
  assert.deepEqual([saved.revision, saved.replayed, saved.data.business.name], [2, false, 'Synthetic Builder Co']);
  assert.equal(save.attempts(), 6, 'the wording was set up once, before the commit');
  const replay = s.must('billing.update_settings', settingsChange('held-settings'));
  assert.deepEqual(replay, { ...saved, replayed: true }, 'the replay keeps the response shape');
  assert.equal(save.attempts(), 6);
  const ledger = s.ledger();
  assert.deepEqual([ledger.settings.revision, Object.keys(ledger.requests).sort()], [2, ['held-settings', 'seed-customer']]);
  assert.equal((JSON.parse(readFileSync(s.wordingPath, 'utf8')) as { revision: number }).revision, 1);
});

test('stale, reused and invalid settings requests keep their refusals and set nothing up', (t) => {
  const s = setup(t);
  s.must('billing.create_customer', { requestId: 'seed-customer', customerId: 'cus-seed', name: 'Synthetic Customer', billingAddress: '1 Synthetic Road' });
  const before = s.billing();
  const save = holdWording(t, s.directory, () => true);
  const refused = (answer: OperationAnswer, status: number, code: string) => {
    assert.ok(!answer.ok, JSON.stringify(answer));
    assert.deepEqual([answer.error.code, httpStatus(answer)], [code, status]);
  };
  refused(s.call('billing.update_settings', settingsChange('stale-settings', 7)), 409, 'stale_base_revision');
  refused(s.call('billing.update_settings', settingsChange('seed-customer')), 409, 'request_id_reused');
  refused(s.call('billing.update_settings', { ...settingsChange('bad-prefix'), prefix: 'INV_' }), 422, 'prefix_invalid');
  refused(s.call('billing.update_settings', { baseRevision: 1 }), 400, 'invalid_input');
  assert.equal(save.attempts(), 0, 'no wording setup was attempted');
  assert.deepEqual(s.billing(), before);
  assert.equal(existsSync(s.wordingPath), false);
});

test('typed legacy wording: another Billing write refuses a held import before committing, then imports the stored text once', (t) => {
  const s = setup(t);
  writeFileSync(s.billingPath, JSON.stringify({
    schema: 'billing-store/v1', customers: {}, invoices: {}, requests: {}, history: [],
    settings: { ...defaultSettings(), contract: { ...defaultContract, text: typedTerms } },
  }));
  const before = s.billing();
  let held = true;
  const save = holdWording(t, s.directory, () => held);
  const customer = { requestId: 'legacy-customer', customerId: 'cus-legacy', name: 'Synthetic Customer', billingAddress: '1 Synthetic Road' };
  assertSetupBusy(s.call('billing.create_customer', customer), s.directory);
  assert.deepEqual(s.billing(), before, 'the typed legacy settings are still stored, and no receipt');

  held = false;
  const saved = s.must('billing.create_customer', customer);
  assert.equal(saved.replayed, false);
  assert.deepEqual(s.must('billing.create_customer', customer), { ...saved, replayed: true });
  const wording = JSON.parse(readFileSync(s.wordingPath, 'utf8')) as { revision: number; papers: Record<string, { slots: { body: string } }>; history: { requestId: string }[] };
  assert.equal(wording.papers['contract.terms']?.slots.body, typedTerms, 'imported from the stored legacy settings');
  assert.deepEqual(wording.history.map(({ requestId }) => requestId), ['legacy-settings']);
  assert.deepEqual(Object.keys(s.ledger().requests), ['legacy-customer']);
});

test('draws.issue_draw refuses a held wording setup with 423 before the Draw or an invoice number is committed', (t) => {
  const s = setup(t);
  const draws = drawsStoreFor(s.jobs);
  const created = draws.create(jobId, { requestId: 'create-book', contentHash: 'create-book', meta: { actor, operation: 'draws.create_book', at: '2026-12-03T12:00:00.000Z' } },
    () => ({ book: syntheticDrawBook(825), data: null }));
  assert.equal(created.status, 'accepted');
  s.must('billing.create_customer', { requestId: 'cus-a', customerId: 'cus-a', name: 'Synthetic Customer A', billingAddress: '1 Sample Road' });
  const revision = () => draws.read(jobId)!.revision;
  s.must('draws.create_draft', { jobId, requestId: 'draft-d1', baseRevision: revision(), drawId: 'd1' });
  s.must('draws.set_line_amount', { jobId, requestId: 'amount-d1', baseRevision: revision(), drawId: 'd1', lineId: 'ln-foundation', currentCents: 10_000 });
  assert.equal(existsSync(s.wordingPath), false);
  const drawsBefore = readFileSync(join(s.directory, 'draws.json'));
  const billingBefore = s.billing();
  let held = true;
  holdWording(t, s.directory, () => held);
  const issue = { jobId, requestId: 'issue-d1', baseRevision: revision(), drawId: 'd1' };
  assertSetupBusy(s.call('draws.issue_draw', issue), s.directory);
  assert.deepEqual(readFileSync(join(s.directory, 'draws.json')), drawsBefore, 'the Draw is not issued');
  assert.deepEqual(s.billing(), billingBefore, 'no invoice and no number taken');

  held = false;
  const issued = s.must<{ replayed: boolean; invoice: { number: string } }>('draws.issue_draw', issue);
  assert.deepEqual([issued.replayed, issued.invoice.number], [false, 'INV-0001']);
  const replay = s.must<{ replayed: boolean; invoice: { number: string } }>('draws.issue_draw', issue);
  assert.deepEqual([replay.replayed, replay.invoice.number], [true, 'INV-0001']);
  assert.equal(s.ledger().settings.nextNumber, 2, 'one number');
});
