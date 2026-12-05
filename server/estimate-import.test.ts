import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalJson, type Actor, type JobSnapshot } from '../src/jobs/revision.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { runOperation, saveAppSnapshot, type OperationAnswer } from './operations.ts';

const agent: Actor = { kind: 'agent', label: 'Synthetic import agent' };
const person: Actor = { kind: 'person' };

function withStore(run: (store: JobStore) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-import-'));
  try {
    run(createJobStore(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function caller(store: JobStore) {
  return (name: string, input: Record<string, unknown>): OperationAnswer => runOperation(store, name, input, agent, () => '2026-01-02T03:04:05.000Z');
}

function ok(answer: OperationAnswer): Record<string, unknown> {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Record<string, unknown>;
}

function refused(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `${answer.operation} should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code, answer.error.message);
  return answer.ok ? null : answer.error;
}

/** Every file in the store with its bytes, so a refusal can be shown to have written nothing. */
function storeBytes(store: JobStore) {
  const files: Record<string, string> = {};
  for (const name of readdirSync(store.directory, { recursive: true }) as string[]) {
    const path = join(store.directory, name);
    if (statSync(path).isFile()) files[name] = readFileSync(path, 'base64');
  }
  return files;
}

// A small synthetic estimate covering each approved field: two categories; an item with specification text, an
// allowance item whose budget names its allowance line, a separate line allowance flag on a plain item, a
// customer-furnished item with zero-priced lines and a plain item; quantities with decimals, explicit zero and missing; a pending price; markup that follows the default,
// an explicit zero and an explicit rate; taxable and untaxed lines; and two exclusions, one with an amount.
function syntheticImport(jobId = 'SYN-IMPORT-1') {
  return {
    jobId,
    customerName: 'Synthetic Customer',
    customerPhone: '555-0100',
    siteLabel: '1 Synthetic Way, Sampletown',
    estimate: {
      defaultMarkupBps: 1700,
      taxRateBps: 1025,
      categories: [
        { categoryId: 'syn-site', code: 'S01', name: 'Synthetic Site' },
        { categoryId: 'syn-finish', code: 'S02', name: 'Synthetic Finish' },
      ],
      items: [
        { itemId: 'syn-prep', categoryId: 'syn-site', code: 'S01.1', name: 'Synthetic Prep', allowance: false, specification: 'Synthetic specification text.' },
        { itemId: 'syn-fixtures', categoryId: 'syn-finish', code: 'S02.1', name: 'Synthetic Fixture Allowance', allowance: true, specification: null,
          allowanceBudget: { lineId: 'syn-fixtures-budget', quantityThousandths: 4000, unit: 'EA', unitCostCents: 12550 } },
        { itemId: 'syn-owner-tile', categoryId: 'syn-finish', code: 'S02.2', name: 'Synthetic Tile Supplied By Customer', allowance: false, customerFurnished: true },
        { itemId: 'syn-paint', categoryId: 'syn-finish', code: '', name: 'Synthetic Paint' },
      ],
      lines: [
        { lineId: 'syn-prep-ls', itemId: 'syn-prep', name: 'Synthetic lump sum', unit: 'LS', quantityThousandths: 1000, unitCostCents: 123456, markupBps: null, taxable: true },
        { lineId: 'syn-prep-ea', itemId: 'syn-prep', name: 'Synthetic each', unit: 'EA', quantityThousandths: 2500, unitCostCents: 1999, markupBps: 0, taxable: false, note: 'Synthetic note' },
        { lineId: 'syn-fixtures-budget', itemId: 'syn-fixtures', name: 'Allowance budget', unit: 'EA', quantityThousandths: 4000, unitCostCents: 12550, markupBps: null, taxable: true, allowance: true },
        { lineId: 'syn-fixtures-labor', itemId: 'syn-fixtures', name: 'Synthetic install labor', unit: 'LS', quantityThousandths: 1000, unitCostCents: 30000, markupBps: 1500, taxable: true },
        { lineId: 'syn-owner-tile-0', itemId: 'syn-owner-tile', name: 'Synthetic tile by customer', unit: 'SF', quantityThousandths: 120000, unitCostCents: 0, markupBps: null, taxable: true },
        { lineId: 'syn-paint-zero', itemId: 'syn-paint', name: 'Synthetic touch-up', unit: 'LS', quantityThousandths: 0, unitCostCents: 5000, markupBps: null, taxable: true, allowance: true },
        { lineId: 'syn-paint-pending', itemId: 'syn-paint', name: 'Synthetic paint, price pending', unit: 'LS', quantityThousandths: null, unitCostCents: null, markupBps: null, taxable: true },
      ],
      exclusions: [
        { rowId: 'syn-ex-1', text: 'Synthetic exclusion without an amount' },
        { rowId: 'syn-ex-2', text: 'Synthetic exclusion with an amount', costCents: 0 },
      ],
    },
  };
}

type ImportInput = ReturnType<typeof syntheticImport>;

function refusedWithoutWrite(change: (input: ImportInput) => void, code: string, pattern?: RegExp) {
  withStore((store) => {
    const input = syntheticImport();
    change(input);
    const before = storeBytes(store);
    const error = refused(caller(store)('estimate.import', input as unknown as Record<string, unknown>), code);
    if (pattern) assert.match(error?.message ?? '', pattern);
    assert.deepEqual(storeBytes(store), before, 'a refused import writes nothing');
    refused(caller(store)('job.read', { jobId: input.jobId }), 'unknown_job');
  });
}

test('an estimate import saves the job and its working Estimate as one revision with no template rows', () => withStore((store) => {
  const call = caller(store);
  const input = syntheticImport();
  const answer = ok(call('estimate.import', input));
  assert.equal(answer.revision, 1);
  assert.equal(answer.replayed, false);

  const job = ok(call('job.read', { jobId: input.jobId }));
  assert.equal(job.revision, 1);
  const snapshot = job.snapshot as JobSnapshot;
  assert.equal(snapshot.customerName, input.customerName);
  assert.equal(snapshot.siteLabel, input.siteLabel);
  assert.equal(snapshot.customerPhone, input.customerPhone);
  const draft = snapshot.draft!;
  assert.equal(draft.defaultMarkupBps, 1700);
  assert.equal(draft.taxRateBps, 1025);
  // Only the sent rows, in the sent order: nothing from the template. The budget is kept as the line it names.
  assert.deepEqual(draft.categories, input.estimate.categories);
  assert.deepEqual(draft.items, input.estimate.items.map((item) => item.allowanceBudget
    ? { ...item, allowanceBudget: { lineId: item.allowanceBudget.lineId } } : item));
  assert.deepEqual(draft.lines!.map(({ lineId }) => lineId), input.estimate.lines.map(({ lineId }) => lineId));
  for (const sent of input.estimate.lines) {
    const saved = draft.lines!.find(({ lineId }) => lineId === sent.lineId)!;
    const category = input.estimate.items.find(({ itemId }) => itemId === sent.itemId)!.categoryId;
    assert.deepEqual(saved, { note: '', ...sent, categoryId: category, manualCostCents: null, link: 'calculated' });
  }
  assert.deepEqual(draft.proposal?.exclusions, [
    { id: 'syn-ex-1', text: 'Synthetic exclusion without an amount', costCents: null },
    { id: 'syn-ex-2', text: 'Synthetic exclusion with an amount', costCents: 0 },
  ]);
  assert.deepEqual(draft.proposal?.customerFurnished, []);

  // The imported Estimate reads back through estimate.read with its import-only fields.
  const estimate = ok(call('estimate.read', { jobId: input.jobId }));
  const items = estimate.items as Array<Record<string, unknown>>;
  assert.deepEqual(items.find(({ itemId }) => itemId === 'syn-fixtures')?.allowanceBudget, input.estimate.items[1]!.allowanceBudget);
  assert.equal(items.find(({ itemId }) => itemId === 'syn-owner-tile')?.customerFurnished, true);
  const rows = estimate.rows as Array<Record<string, unknown>>;
  assert.equal(rows.find(({ lineId }) => lineId === 'syn-fixtures-budget')?.allowance, true);
  assert.equal(rows.find(({ lineId }) => lineId === 'syn-fixtures-labor')?.allowance, undefined);
  assert.equal(rows.find(({ lineId }) => lineId === 'syn-paint-zero')?.allowance, true);
  assert.equal(estimate.revision, 1);
}));

test('the same import again replays the saved job; a different one for the same job is refused and writes nothing', () => withStore((store) => {
  const call = caller(store);
  const input = syntheticImport();
  ok(call('estimate.import', input));
  const saved = storeBytes(store);
  const again = ok(call('estimate.import', structuredClone(input)));
  assert.equal(again.replayed, true);
  assert.equal(again.revision, 1);
  assert.deepEqual(storeBytes(store), saved);

  const different = syntheticImport();
  different.estimate.lines[0]!.unitCostCents = 123457;
  refused(call('estimate.import', different), 'job_exists');
  assert.deepEqual(storeBytes(store), saved);
  assert.equal(ok(call('job.read', { jobId: input.jobId })).revision, 1);
}));

test('an import cannot replace a job created another way', () => withStore((store) => {
  const call = caller(store);
  ok(call('job.create', { jobId: 'SYN-IMPORT-1', customerName: 'Synthetic Customer', siteLabel: '1 Synthetic Way, Sampletown' }));
  const saved = storeBytes(store);
  refused(call('estimate.import', syntheticImport()), 'job_exists');
  assert.deepEqual(storeBytes(store), saved);
}));

test('the imported Estimate prices exactly as the same Estimate entered one edit at a time', () => withStore((store) => {
  const call = caller(store);
  const input = syntheticImport();
  // The single-edit path cannot set the import-only fields, which do not price anything; leave them out of both.
  for (const item of input.estimate.items as Array<Record<string, unknown>>) {
    delete item.allowanceBudget;
    delete item.customerFurnished;
  }
  for (const line of input.estimate.lines as Array<Record<string, unknown>>) delete line.allowance;
  ok(call('estimate.import', input));

  const jobId = 'SYN-EDITS-1';
  ok(call('job.create', { jobId, customerName: input.customerName, customerPhone: input.customerPhone, siteLabel: input.siteLabel }));
  let revision = 1;
  let n = 0;
  const step = (name: string, fields: Record<string, unknown>) => {
    revision = ok(call(name, { jobId, baseRevision: revision, requestId: `edit-${n += 1}`, ...fields })).revision as number;
  };
  step('estimate.start', {});
  const seeded = (ok(call('job.read', { jobId })).snapshot as JobSnapshot).draft!;
  step('estimate.set_default_markup', { markupBps: input.estimate.defaultMarkupBps });
  step('estimate.set_tax_rate', { taxRateBps: input.estimate.taxRateBps });
  for (const category of input.estimate.categories) step('estimate.put_category', category);
  for (const item of input.estimate.items) step('estimate.put_item', item);
  for (const line of input.estimate.lines) step('estimate.put_line', line);
  for (const { rowId, text, costCents } of input.estimate.exclusions as Array<{ rowId: string; text: string; costCents?: number }>) {
    step('proposal.put_row', { list: 'exclusions', rowId, text, ...(costCents === undefined ? {} : { costCents }) });
  }
  for (const { itemId } of seeded.items!) step('estimate.remove_item', { itemId });
  for (const { categoryId } of seeded.categories!) step('estimate.remove_category', { categoryId });

  const imported = ok(call('estimate.read', { jobId: input.jobId }));
  const edited = ok(call('estimate.read', { jobId }));
  const priced = (view: Record<string, unknown>) => canonicalJson({
    amounts: view.amounts, projectCost: view.projectCost, total: view.total, categories: view.categories, items: view.items, rows: view.rows,
  });
  assert.equal(priced(imported), priced(edited));
  assert.ok(revision > 20, 'the single-edit path took many revisions');
}));

test('missing values stay missing and an explicit zero stays zero', () => withStore((store) => {
  const call = caller(store);
  ok(call('estimate.import', syntheticImport()));
  const lines = (ok(call('job.read', { jobId: 'SYN-IMPORT-1' })).snapshot as JobSnapshot).draft!.lines as Array<Record<string, unknown>>;
  const byId = new Map(lines.map((line) => [line.lineId, line]));
  assert.equal(byId.get('syn-paint-zero')!.quantityThousandths, 0);
  assert.equal(byId.get('syn-paint-pending')!.quantityThousandths, null);
  assert.equal(byId.get('syn-paint-pending')!.unitCostCents, null);
  assert.equal(byId.get('syn-owner-tile-0')!.unitCostCents, 0);
  assert.equal(byId.get('syn-prep-ea')!.markupBps, 0);
  assert.equal(byId.get('syn-prep-ls')!.markupBps, null);
}));

test('an import is refused, writing nothing, when a value cannot be kept exactly', () => {
  refusedWithoutWrite((input) => { (input.estimate.lines[0] as Record<string, unknown>).unitCostCents = 12345.5; }, 'invalid_input', /unitCostCents/);
  refusedWithoutWrite((input) => { (input.estimate.lines[0] as Record<string, unknown>).quantityThousandths = 1000.5; }, 'invalid_input', /quantityThousandths/);
  refusedWithoutWrite((input) => { (input.estimate.lines[0] as Record<string, unknown>).markupBps = 1700.5; }, 'invalid_input', /markupBps/);
  refusedWithoutWrite((input) => { (input.estimate as Record<string, unknown>).taxRateBps = 1025.5; }, 'invalid_input', /taxRateBps/);
  refusedWithoutWrite((input) => { (input.estimate as Record<string, unknown>).taxRateBps = 10001; }, 'invalid_input', /taxRateBps/);
  refusedWithoutWrite((input) => { (input.estimate.lines[0] as Record<string, unknown>).unitCostCents = -1; }, 'invalid_input', /unitCostCents/);
  refusedWithoutWrite((input) => { (input.estimate.items[1] as Record<string, unknown>).allowanceBudget = { lineId: 'syn-fixtures-budget', quantityThousandths: 4000, unit: 'EA', unitCostCents: 125.5 }; }, 'invalid_input', /allowanceBudget/);
  // Text the Estimate would trim or clear is refused rather than changed.
  refusedWithoutWrite((input) => { input.estimate.items[0]!.name = ' Synthetic Prep'; }, 'invalid_input', /syn-prep/);
  refusedWithoutWrite((input) => { input.estimate.lines[0]!.name = 'Synthetic lump sum '; }, 'invalid_input', /syn-prep-ls/);
  refusedWithoutWrite((input) => { input.estimate.items[0]!.specification = ''; }, 'invalid_input', /syn-prep/);
  refusedWithoutWrite((input) => { input.estimate.lines[0]!.name = ''; }, 'invalid_input', /syn-prep-ls/);
  refusedWithoutWrite((input) => {
    input.estimate.lines[0]!.quantityThousandths = 9_000_000_000_000;
    input.estimate.lines[0]!.unitCostCents = 9_000_000_000_000;
  }, 'amount_out_of_range');
});

test('an import is refused, writing nothing, when a field is missing, unknown or duplicated', () => {
  refusedWithoutWrite((input) => { delete (input.estimate.lines[0] as Record<string, unknown>).quantityThousandths; }, 'invalid_input', /quantityThousandths/);
  refusedWithoutWrite((input) => { delete (input.estimate.lines[0] as Record<string, unknown>).unitCostCents; }, 'invalid_input', /unitCostCents/);
  refusedWithoutWrite((input) => { delete (input.estimate.lines[0] as Record<string, unknown>).taxable; }, 'invalid_input', /taxable/);
  refusedWithoutWrite((input) => { delete (input.estimate as Record<string, unknown>).taxRateBps; }, 'invalid_input', /taxRateBps/);
  refusedWithoutWrite((input) => { (input.estimate.lines[0] as Record<string, unknown>).verified = true; }, 'invalid_input', /verified/);
  refusedWithoutWrite((input) => { (input.estimate.items[0] as Record<string, unknown>).excluded = false; }, 'invalid_input', /excluded/);
  refusedWithoutWrite((input) => { (input.estimate as Record<string, unknown>).settings = {}; }, 'invalid_input', /settings/);
  refusedWithoutWrite((input) => { (input as Record<string, unknown>).customerEmail = 'syn@example.invalid'; }, 'invalid_input', /customerEmail/);
  refusedWithoutWrite((input) => { input.estimate.categories.push({ ...input.estimate.categories[0]! }); }, 'invalid_input', /syn-site/);
  refusedWithoutWrite((input) => { input.estimate.items.push({ ...input.estimate.items[3]! }); }, 'invalid_input', /syn-paint/);
  refusedWithoutWrite((input) => { input.estimate.lines.push({ ...input.estimate.lines[0]! }); }, 'invalid_input', /syn-prep-ls/);
  refusedWithoutWrite((input) => { input.estimate.exclusions.push({ ...input.estimate.exclusions[0]! }); }, 'invalid_input', /syn-ex-1/);
  refusedWithoutWrite((input) => { input.estimate.items[0]!.categoryId = 'syn-missing'; }, 'invalid_input', /syn-missing/);
  refusedWithoutWrite((input) => { input.estimate.lines[0]!.itemId = 'syn-missing'; }, 'invalid_input', /syn-missing/);
  refusedWithoutWrite((input) => { input.estimate.categories = []; input.estimate.items = []; input.estimate.lines = []; }, 'invalid_input', /line/);
});

test('an import needs the customer name and site address, as a newly started estimate does', () => {
  refusedWithoutWrite((input) => { input.customerName = ''; }, 'details_required');
  refusedWithoutWrite((input) => { input.siteLabel = '   '; }, 'details_required');
});

test('an allowance budget is kept as the allowance line it names, and must equal that line', () => {
  refusedWithoutWrite((input) => { input.estimate.items[1]!.allowance = false; }, 'invalid_input', /syn-fixtures.*allowance/);
  // The budget must name its line, and that line must be on the item and marked as allowance scope.
  refusedWithoutWrite((input) => { delete (input.estimate.items[1]!.allowanceBudget as Record<string, unknown>).lineId; }, 'invalid_input', /lineId/);
  refusedWithoutWrite((input) => { input.estimate.items[1]!.allowanceBudget!.lineId = 'syn-prep-ls'; }, 'invalid_input', /syn-fixtures/);
  refusedWithoutWrite((input) => { input.estimate.items[1]!.allowanceBudget!.lineId = 'syn-missing'; }, 'invalid_input', /syn-fixtures/);
  refusedWithoutWrite((input) => { delete (input.estimate.lines[2] as Record<string, unknown>).allowance; }, 'invalid_input', /syn-fixtures-budget.*allowance: true/);
  // A budget that differs from its line would be a second budget: refused, not saved beside it.
  refusedWithoutWrite((input) => { input.estimate.items[1]!.allowanceBudget!.quantityThousandths = 5000; }, 'invalid_input', /must equal line syn-fixtures-budget/);
  refusedWithoutWrite((input) => { input.estimate.items[1]!.allowanceBudget!.unit = 'LS'; }, 'invalid_input', /must equal line syn-fixtures-budget/);
  refusedWithoutWrite((input) => { input.estimate.items[1]!.allowanceBudget!.unitCostCents = 12551; }, 'invalid_input', /must equal line syn-fixtures-budget/);
  refusedWithoutWrite((input) => { (input.estimate.lines[2] as Record<string, unknown>).allowance = false; }, 'invalid_input', /allowance/);
});

test('a line allowance flag is its own field: it needs no budget, and an item may have none or several', () => withStore((store) => {
  const call = caller(store);
  const input = syntheticImport();
  // Several flagged lines on the budget item, a flagged line on an item that is not an allowance, and an allowance
  // item with flagged lines but no budget.
  (input.estimate.lines[3] as Record<string, unknown>).allowance = true;
  input.estimate.items[3]!.allowance = true;
  ok(call('estimate.import', input));
  const draft = (ok(call('job.read', { jobId: input.jobId })).snapshot as JobSnapshot).draft!;
  const flagged = draft.lines.filter((line) => (line as Record<string, unknown>).allowance === true).map(({ lineId }) => lineId);
  assert.deepEqual(flagged, ['syn-fixtures-budget', 'syn-fixtures-labor', 'syn-paint-zero']);
  assert.deepEqual((draft.items!.find(({ itemId }) => itemId === 'syn-fixtures') as Record<string, unknown>).allowanceBudget, { lineId: 'syn-fixtures-budget' });
  assert.equal((draft.items!.find(({ itemId }) => itemId === 'syn-paint') as Record<string, unknown>).allowanceBudget, undefined);
  // An allowance item with no flagged line at all stays an allowance without a budget.
  const plain = syntheticImport('SYN-IMPORT-2');
  delete (plain.estimate.items[1] as Record<string, unknown>).allowanceBudget;
  delete (plain.estimate.lines[2] as Record<string, unknown>).allowance;
  ok(call('estimate.import', plain));
}));

test('a customer-furnished item stays unpriced customer scope, never priced or owner-paid work', () => {
  refusedWithoutWrite((input) => { input.estimate.lines[4]!.unitCostCents = 100; }, 'invalid_input', /syn-owner-tile/);
  refusedWithoutWrite((input) => { input.estimate.lines[4]!.unitCostCents = null; }, 'invalid_input', /syn-owner-tile/);
  refusedWithoutWrite((input) => { input.estimate.items[2]!.allowance = true; }, 'invalid_input', /syn-owner-tile/);
  refusedWithoutWrite((input) => { (input.estimate.items[2] as Record<string, unknown>).customerFurnished = false; }, 'invalid_input', /customerFurnished/);
  refusedWithoutWrite((input) => { (input.estimate.lines[4] as Record<string, unknown>).allowance = true; }, 'invalid_input', /syn-owner-tile/);
  refusedWithoutWrite((input) => { (input.estimate.items[2] as Record<string, unknown>).grouped = true; }, 'invalid_input', /syn-owner-tile/);

  withStore((store) => {
    const call = caller(store);
    ok(call('estimate.import', syntheticImport()));
    const read = ok(call('estimate.read', { jobId: 'SYN-IMPORT-1' }));
    const item = (read.items as Array<Record<string, unknown>>).find(({ itemId }) => itemId === 'syn-owner-tile')!;
    assert.equal(item.chargeCents, 0);
    assert.deepEqual(item.amounts, { afterMarkupCents: 0, taxCents: 0, totalCents: 0 });
    const row = (read.rows as Array<Record<string, unknown>>).find(({ lineId }) => lineId === 'syn-owner-tile-0')!;
    assert.equal(row.ownerSupplied, undefined);
  });
});

test('import-only fields survive single edits and older app copies, and the app cannot set or change them', () => withStore((store) => {
  const call = caller(store);
  ok(call('estimate.import', syntheticImport()));
  const jobId = 'SYN-IMPORT-1';
  let revision = 1;
  revision = ok(call('estimate.put_item', { jobId, baseRevision: revision, requestId: 'rename-fixtures', itemId: 'syn-fixtures', name: 'Synthetic Fixtures' })).revision as number;
  revision = ok(call('estimate.put_item', { jobId, baseRevision: revision, requestId: 'rename-tile', itemId: 'syn-owner-tile', code: 'S02.9' })).revision as number;
  revision = ok(call('estimate.put_line', { jobId, baseRevision: revision, requestId: 'budget-note', lineId: 'syn-fixtures-budget', note: 'Synthetic' })).revision as number;
  revision = ok(call('estimate.rename_line', { jobId, baseRevision: revision, requestId: 'budget-name', lineId: 'syn-fixtures-budget', name: 'Allowance budget line' })).revision as number;
  const afterEdits = (ok(call('job.read', { jobId })).snapshot as JobSnapshot).draft!;
  const item = (itemId: string) => afterEdits.items!.find((entry) => entry.itemId === itemId) as Record<string, unknown>;
  assert.deepEqual(item('syn-fixtures').allowanceBudget, { lineId: 'syn-fixtures-budget' });
  assert.equal(item('syn-owner-tile').customerFurnished, true);
  assert.equal((afterEdits.lines!.find(({ lineId }) => lineId === 'syn-fixtures-budget') as Record<string, unknown>).allowance, true);

  // An older app copy rebuilds items and lines without these fields: the saved values are kept.
  const saved = ok(call('job.read', { jobId })).snapshot as JobSnapshot;
  const older = structuredClone(saved);
  for (const entry of older.draft!.items! as Array<Record<string, unknown>>) {
    delete entry.allowanceBudget;
    delete entry.customerFurnished;
  }
  for (const entry of older.draft!.lines as Array<Record<string, unknown>>) delete entry.allowance;
  const synced = saveAppSnapshot(store, jobId, { opId: 'older-copy', baseRevision: revision, snapshot: older }, person);
  assert.equal(synced.status, 'accepted');
  revision += 1;
  const kept = (ok(call('job.read', { jobId })).snapshot as JobSnapshot).draft!;
  assert.deepEqual(canonicalJson(kept), canonicalJson(saved.draft));

  // The app's sync cannot add, change or newly set these fields.
  const changed = structuredClone(saved);
  (changed.draft!.items!.find(({ itemId }) => itemId === 'syn-fixtures') as Record<string, unknown>).allowanceBudget = { lineId: 'syn-fixtures-labor' };
  assert.throws(() => saveAppSnapshot(store, jobId, { opId: 'changed-budget', baseRevision: revision, snapshot: changed }, person), /estimate\.import/);
  const added = structuredClone(saved);
  (added.draft!.items!.find(({ itemId }) => itemId === 'syn-paint') as Record<string, unknown>).customerFurnished = true;
  assert.throws(() => saveAppSnapshot(store, jobId, { opId: 'added-furnished', baseRevision: revision, snapshot: added }, person), /estimate\.import/);
  const line = structuredClone(saved);
  (line.draft!.lines.find(({ lineId }) => lineId === 'syn-fixtures-labor') as Record<string, unknown>).allowance = true;
  assert.throws(() => saveAppSnapshot(store, jobId, { opId: 'added-line-flag', baseRevision: revision, snapshot: line }, person), /estimate\.import/);
  assert.equal(ok(call('job.read', { jobId })).revision, revision);
}));
