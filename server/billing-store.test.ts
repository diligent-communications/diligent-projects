import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createBillingStore, type BillingDatabase, type BillingWriteRequest, type StoredInvoice } from './billing-store.ts';

const actor = { kind: 'agent', label: 'Synthetic billing agent' } as const;
const at = '2027-03-01T12:00:00.000Z';
const request = (requestId: string, contentHash = `hash-${requestId}`): BillingWriteRequest =>
  ({ requestId, contentHash, meta: { actor, operation: 'billing.update_settings', at } });

/** A synthetic Billing store with one saved settings revision, and its billing.json path. */
function seeded(t: TestContext) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'projects-billing-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createBillingStore(directory);
  const accepted = store.write(request('seed'), (database) => {
    database.settings.business.name = 'Synthetic Builder';
    database.settings.revision += 1;
    return { subject: 'settings', revision: database.settings.revision, data: { name: 'Synthetic Builder' } };
  });
  assert.equal(accepted.status, 'accepted');
  return { directory, store, path: join(directory, 'billing.json') };
}

/** Rename the business; the change also bumps the settings revision, as an ordinary settings edit does. */
const rename = (name: string) => (database: BillingDatabase) => {
  database.settings.business.name = name;
  database.settings.revision += 1;
  return { subject: 'settings', revision: database.settings.revision, data: { name } };
};

/** This save's own stage beside billing.json: `billing.json.<uuid>.tmp` (see jobs-stage). */
const billingStagePattern = /^billing\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const billingStages = (ledger: string) => fs.readdirSync(join(ledger, '..')).filter((name) => billingStagePattern.test(name) || name.startsWith('.staging-billing+'));

/** Count every rename of this save's stage onto billing.json; `decide` names the code to fail with, or null. */
function heldLedger(t: TestContext, path: string, decide: (attempt: number) => string | null) {
  const realRename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === path) {
      assert.equal(join(String(from), '..'), join(path, '..'));
      assert.match(basename(String(from)), billingStagePattern);
      attempts += 1;
      const code = decide(attempts);
      if (code) throw Object.assign(new Error(`synthetic ${code} replacing billing.json`), { code, syscall: 'rename' });
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return { attempts: () => attempts };
}

function saved(path: string) {
  const bytes = fs.readFileSync(path);
  const database = JSON.parse(bytes.toString('utf8')) as BillingDatabase;
  return { bytes, revision: database.settings.revision, receipts: Object.keys(database.requests).sort(), history: database.history.map(({ requestId }) => requestId) };
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a Billing write held by ${code} briefly commits one revision, and its replay renames nothing`, (t) => {
    const { store, path } = seeded(t);
    const ledger = heldLedger(t, path, (attempt) => (attempt <= 2 ? code : null));
    let changes = 0;
    const accepted = store.write(request('brief'), (database) => {
      changes += 1;
      return rename('Synthetic Builder Two')(database);
    });
    assert.equal(accepted.status, 'accepted');
    assert.equal(ledger.attempts(), 3);
    assert.equal(changes, 1, 'the change runs once; only the rename is retried');
    assert.deepEqual(billingStages(path), [], 'no stage or ownership record is left');
    assert.deepEqual(saved(path).history, ['seed', 'brief']);
    const replay = store.write(request('brief'), () => assert.fail('a replay must not run the change'));
    assert.deepEqual(replay, { ...accepted, replayed: true });
    assert.equal(ledger.attempts(), 3);
  });

  test(`a Billing write held by ${code} on every attempt keeps the exact error and the saved ledger, then the same request commits once`, (t) => {
    const { directory, store, path } = seeded(t);
    const before = saved(path);
    let held = true;
    const ledger = heldLedger(t, path, () => (held ? code : null));
    let thrown: unknown;
    assert.throws(() => store.write(request('held'), rename('Synthetic Held Builder')), (error) => {
      thrown = error;
      return (error as NodeJS.ErrnoException).code === code && (error as Error).message === `synthetic ${code} replacing billing.json`;
    });
    assert.ok(thrown);
    assert.equal(ledger.attempts(), 5, 'the shared bounded schedule');
    // The previous bytes, settings revision, journal receipts and history are unchanged. This save's own stage was
    // removed at once, since Windows allowed it; nothing else was written beside billing.json.
    assert.deepEqual(saved(path), before);
    assert.deepEqual(billingStages(path), []);

    held = false;
    const reopened = createBillingStore(directory);
    const accepted = reopened.write(request('held'), rename('Synthetic Held Builder'));
    assert.equal(accepted.status === 'accepted' && accepted.replayed, false);
    assert.equal(ledger.attempts(), 6);
    assert.deepEqual(saved(path).history, ['seed', 'held']);
    assert.equal(saved(path).revision, before.revision + 1);
    assert.deepEqual(reopened.write(request('held'), () => assert.fail('a replay must not run the change')), { ...accepted, replayed: true });
    assert.deepEqual(billingStages(path), []);
    assert.equal(store.read().settings.business.name, 'Synthetic Held Builder');
  });
}

test('another Billing rename error gets one attempt and keeps its exact error', (t) => {
  const { store, path } = seeded(t);
  const before = saved(path);
  const ledger = heldLedger(t, path, () => 'EIO');
  assert.throws(() => store.write(request('eio'), rename('Synthetic EIO Builder')),
    (error) => (error as NodeJS.ErrnoException).code === 'EIO' && (error as Error).message === 'synthetic EIO replacing billing.json');
  assert.equal(ledger.attempts(), 1);
  assert.deepEqual(saved(path), before);
});

test('a sharing-class failure writing the temporary ledger is its own error, with no rename and no receipt', (t) => {
  const { store, path } = seeded(t);
  const before = saved(path);
  const ledger = heldLedger(t, path, () => null);
  const realOpen = fs.openSync;
  const held = Object.assign(new Error('synthetic EBUSY creating the billing.json stage'), { code: 'EBUSY', syscall: 'open' });
  // Each save creates its own stage `billing.json.<uuid>.tmp`; refuse creating it.
  const stub = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (billingStagePattern.test(basename(String(args[0])))) throw held;
    return realOpen(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  assert.throws(() => store.write(request('temp'), rename('Synthetic Temp Builder')), (error) => error === held);
  assert.equal(ledger.attempts(), 0);
  assert.deepEqual(saved(path), before);
});

test('the invoice paper handoff saves through the same bounded replacement and keeps the ledger when it runs out', (t) => {
  const { directory, store, path } = seeded(t);
  // A synthetic issued invoice that still needs its paper attached, written through an ordinary ledger write.
  store.write(request('issue'), (database) => {
    database.invoices['inv-synthetic'] = { invoiceId: 'inv-synthetic', issue: { invoiceLayout: 1 }, void: null } as unknown as StoredInvoice;
    return { subject: 'invoice:inv-synthetic', revision: 1, data: null };
  });
  const before = saved(path);
  const reference = { sha256: 'a'.repeat(64), previewSha256: 'b'.repeat(64) };
  let held = true;
  const ledger = heldLedger(t, path, () => (held ? 'EPERM' : null));
  assert.throws(() => store.attachInvoicePaper('inv-synthetic', reference), (error) => (error as NodeJS.ErrnoException).code === 'EPERM');
  assert.equal(ledger.attempts(), 5);
  assert.deepEqual(saved(path), before);
  assert.equal(store.read().invoices['inv-synthetic']?.issue?.paper, undefined);

  held = false;
  assert.deepEqual(createBillingStore(directory).attachInvoicePaper('inv-synthetic', reference), reference);
  assert.equal(ledger.attempts(), 6);
  const issue = store.read().invoices['inv-synthetic']?.issue;
  assert.deepEqual([issue?.paper, issue?.paperStaged], [reference, true]);
  assert.deepEqual(store.attachInvoicePaper('inv-synthetic', { ...reference, sha256: 'c'.repeat(64) }), reference, 'an attached paper is kept');
  store.markInvoicePaperPublished('inv-synthetic', 'issue', reference.sha256);
  assert.equal(ledger.attempts(), 7);
  assert.equal(store.read().invoices['inv-synthetic']?.issue?.paperStaged, undefined);
});

test('an exhausted direct write and an exhausted paper handoff are marked billingSaveHeld; other errors are not', (t) => {
  const { directory, store, path } = seeded(t);
  store.write(request('issue'), (database) => {
    database.invoices['inv-synthetic'] = { invoiceId: 'inv-synthetic', issue: { invoiceLayout: 1 }, void: null } as unknown as StoredInvoice;
    return { subject: 'invoice:inv-synthetic', revision: 1, data: null };
  });
  let code: string | null = 'EBUSY';
  heldLedger(t, path, () => code);
  let thrown: unknown;
  assert.throws(() => store.write(request('held'), rename('Synthetic Held Builder')), (error) => { thrown = error; return true; });
  assert.equal((thrown as { billingSaveHeld?: unknown }).billingSaveHeld, true);
  assert.equal(Object.keys(thrown as object).includes('billingSaveHeld'), false, 'the mark is not enumerable');
  assert.throws(() => store.attachInvoicePaper('inv-synthetic', { sha256: 'a'.repeat(64), previewSha256: 'b'.repeat(64) }),
    (error) => (error as NodeJS.ErrnoException).code === 'EBUSY' && (error as { billingSaveHeld?: unknown }).billingSaveHeld === true);
  code = 'EIO';
  assert.throws(() => createBillingStore(directory).write(request('eio'), rename('Synthetic EIO')),
    (error) => (error as NodeJS.ErrnoException).code === 'EIO' && (error as { billingSaveHeld?: unknown }).billingSaveHeld === undefined);
});
