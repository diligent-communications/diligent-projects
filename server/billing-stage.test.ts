import assert from 'node:assert/strict';
import fs, { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { backupManifest } from './backup.ts';
import { createJobStore } from './job-store.ts';
import { recoverBillingStages, recoverDrawsStages, recoverJobsStages } from './jobs-stage.ts';
import { httpStatus, runOperation } from './operations.ts';

// Each Billing save stages billing.json under its own name `billing.json.<uuid>.tmp`, owned by the record
// `.staging-billing+<uuid>` (length, SHA-256 and the identity taken at creation), the same custody as Jobs and Draws
// saves. A stage Windows still holds after a refused save is kept with its record and removed once released.

const actor = { kind: 'agent', label: 'Synthetic Billing stage test' } as const;
const stagePattern = /^billing\.json\.[0-9a-f-]{36}\.tmp$/;
const recordPattern = /^\.staging-billing\+[0-9a-f-]{36}$/;
const invoiceId = 'inv-synthetic-stage';

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-billing-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const jobs = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown>) => runOperation(jobs, name, input, actor, () => '2026-12-03T12:00:00.000Z', () => '2026-12-03');
  const must = (name: string, input: Record<string, unknown>) => {
    const answer = call(name, input);
    assert.ok(answer.ok, JSON.stringify(answer));
    return answer.result as { revision: number; replayed: boolean };
  };
  must('billing.update_settings', {
    baseRevision: 1, requestId: 'seller',
    business: { name: 'Synthetic Builder Co', address: '1 Example Way', phone: '555-0100', email: 'test@example.invalid', website: '', signerName: 'Avery Example', signerTitle: 'Owner' },
  });
  must('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Synthetic Buyer', billingAddress: '10 Oak St' });
  must('billing.create_invoice', { requestId: 'draft', invoiceId, customerId: 'buyer' });
  must('billing.put_invoice_line', { requestId: 'line', invoiceId, baseRevision: 1, line: { lineId: 'ln-1', description: 'Synthetic work', amountCents: 10_000 } });
  must('billing.update_invoice', { requestId: 'rate', invoiceId, baseRevision: 2, changes: { taxRateBps: 825 } });
  const ledger = join(directory, 'billing.json');
  const state = () => {
    const database = JSON.parse(readFileSync(ledger, 'utf8')) as { settings: { nextNumber: number }; requests: Record<string, unknown>; history: Array<{ requestId: string }>; invoices: Record<string, { status: string; number?: string | null }> };
    return { nextNumber: database.settings.nextNumber, receipts: Object.keys(database.requests).sort(), history: database.history.map((entry) => entry.requestId), invoice: database.invoices[invoiceId] };
  };
  return {
    directory, call, must, ledger, state,
    stages: () => readdirSync(directory).filter((name) => stagePattern.test(name)),
    records: () => readdirSync(directory).filter((name) => recordPattern.test(name)),
  };
}

function mockFs<K extends 'renameSync' | 'unlinkSync'>(t: TestContext, name: K, wrap: (real: typeof fs[K]) => typeof fs[K]) {
  const real = fs[name];
  const stub = t.mock.method(fs, name, wrap(real.bind(fs) as typeof fs[K]) as never);
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
}

/** Refuse the rename onto billing.json, and removal of a Billing stage, the way Windows does while it holds the stage. */
function holdStage(t: TestContext, directory: string, held: () => boolean) {
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held() && String(to) === join(directory, 'billing.json')) throw Object.assign(new Error('synthetic EBUSY replacing billing.json'), { code: 'EBUSY' });
    return real(from, to);
  }) as typeof fs.renameSync);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (held() && stagePattern.test(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
}

const issue = { invoiceId, baseRevision: 3, requestId: 'issue-held', issueDate: '2026-12-03' };

test('a held Billing stage keeps its record through a restart; the exact retry issues once with the next number; it is reclaimed once released', (t) => {
  const s = setup(t);
  const previous = readFileSync(s.ledger);
  const before = s.state();
  let held = true;
  holdStage(t, s.directory, () => held);
  const busy = s.call('billing.issue_invoice', issue);
  assert.ok(!busy.ok);
  assert.deepEqual([busy.error.code, httpStatus(busy)], ['billing_save_busy', 423]);
  assert.deepEqual(readFileSync(s.ledger), previous, 'the previous billing.json is unchanged: no receipt, history or number');
  assert.equal(before.nextNumber, 1);
  const [stage] = s.stages();
  assert.ok(stage, 'the held stage is kept');
  assert.equal(s.records().length, 1, 'with its ownership record');
  assert.deepEqual(recoverBillingStages(s.directory), { removed: 0, kept: 1 }, 'still held after a restart: kept');

  held = false;
  const stillHeld = new Set([stage!]);
  mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (stillHeld.has(basename(String(path)))) throw Object.assign(new Error('synthetic EBUSY removing'), { code: 'EBUSY' });
    return real(path);
  }) as typeof fs.unlinkSync);
  const issued = s.must('billing.issue_invoice', issue);
  assert.equal(issued.replayed, false);
  const after = s.state();
  assert.deepEqual([after.invoice?.status, after.invoice?.number, after.nextNumber], ['issued', 'INV-0001', 2], 'issued once, with the first number');
  assert.deepEqual(s.stages(), [stage], 'the older stage stays held and was never published');
  const committed = readFileSync(s.ledger);

  stillHeld.clear();
  assert.deepEqual(recoverBillingStages(s.directory), { removed: 1, kept: 0 });
  assert.deepEqual([s.stages(), s.records()], [[], []]);
  assert.deepEqual(readFileSync(s.ledger), committed, 'the committed ledger is preserved');
  const replay = s.must('billing.issue_invoice', issue);
  assert.equal(replay.replayed, true);
  assert.deepEqual(s.state().receipts.filter((id) => id === 'issue-held'), ['issue-held'], 'one receipt');
  assert.equal(s.state().nextNumber, 2, 'no second number');
});

test('an earlier fixed billing.json.tmp and an unowned lookalike are never overwritten or removed', (t) => {
  const s = setup(t);
  const legacy = join(s.directory, 'billing.json.tmp');
  writeFileSync(legacy, readFileSync(s.ledger));
  const lookalike = join(s.directory, 'billing.json.0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f.tmp');
  writeFileSync(lookalike, readFileSync(s.ledger));
  const bytes = readFileSync(legacy);
  s.must('billing.create_customer', { requestId: 'buyer-2', customerId: 'buyer-2', name: 'Second Synthetic Buyer', billingAddress: '11 Oak St' });
  assert.deepEqual(recoverBillingStages(s.directory), { removed: 0, kept: 0 });
  assert.deepEqual(readFileSync(legacy), bytes, 'the earlier fixed temp file is not reused or overwritten');
  assert.deepEqual(readFileSync(lookalike), bytes);
});

test('a replaced, changed or hard-linked stage, a damaged or mismatched record, or a linked data folder keeps the stage', (t) => {
  const cases: Array<[string, (stage: string, record: string, directory: string) => void]> = [
    ['stage replaced by a same-content file', (stage) => {
      writeFileSync(`${stage}.replacement`, readFileSync(stage));
      renameSync(`${stage}.replacement`, stage);
    }],
    ['stage bytes changed', (stage) => writeFileSync(stage, Buffer.alloc(readFileSync(stage).length, 0x20))],
    ['stage with a second link', (stage, _record, directory) => linkSync(stage, join(directory, 'outside-link'))],
    ['damaged record', (_stage, record) => writeFileSync(record, 'not json')],
    ['record for another length', (_stage, record) => writeFileSync(record, readFileSync(record, 'utf8').replace(/"byteLength":\d+/, '"byteLength":1'))],
    ['Draws schema in a Billing record', (_stage, record) => writeFileSync(record, readFileSync(record, 'utf8').replace('billing-stage/v1', 'draws-stage/v1'))],
  ];
  for (const [name, change] of cases) {
    const s = setup(t);
    let held = true;
    holdStage(t, s.directory, () => held);
    assert.equal(s.call('billing.issue_invoice', issue).ok, false);
    held = false;
    const stage = join(s.directory, s.stages()[0]!);
    const record = join(s.directory, s.records()[0]!);
    change(stage, record, s.directory);
    const bytes = readFileSync(stage);
    assert.equal(recoverBillingStages(s.directory).removed, 0, name);
    assert.deepEqual(readFileSync(stage), bytes, `${name}: the stage stays`);
    assert.ok(existsSync(record), `${name}: the record stays`);
  }

  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('billing.issue_invoice', issue).ok, false);
  held = false;
  const outside = mkdtempSync(join(tmpdir(), 'projects-billing-link-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(s.directory, join(outside, 'data'), 'junction');
  assert.deepEqual(recoverBillingStages(join(outside, 'data')), { removed: 0, kept: 0 }, 'a linked data folder is not entered');
  assert.equal(s.stages().length, 1);
});

test('Jobs, Draws and Billing recovery each settle only their own records, and backups leave out both Billing names', (t) => {
  const s = setup(t);
  let held = true;
  holdStage(t, s.directory, () => held);
  assert.equal(s.call('billing.issue_invoice', issue).ok, false);
  held = false;
  assert.deepEqual(recoverJobsStages(s.directory), { removed: 0, kept: 0 });
  assert.deepEqual(recoverDrawsStages(s.directory), { removed: 0, kept: 0 });
  assert.equal(s.stages().length, 1);
  const manifest = backupManifest(s.directory, '2026-12-03T00:00:00.000Z');
  const archived = JSON.stringify([manifest.entries, manifest.unclaimed]);
  assert.equal(archived.includes('billing.json.'), false);
  assert.equal(archived.includes('.staging-billing+'), false);
  assert.ok(manifest.leftOut.includes(s.stages()[0]!));
  assert.ok(manifest.leftOut.includes(s.records()[0]!));
  assert.deepEqual(recoverBillingStages(s.directory), { removed: 1, kept: 0 });
});
