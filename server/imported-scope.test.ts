// After an estimate import: the supported edits, the app's sync, the proposal packet and the Draw book keep an
// imported customer-furnished item outside contractor pricing and an allowance budget tied to the line that holds it.
// Synthetic data only.

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Actor, JobSnapshot } from '../src/jobs/revision.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { runOperation, saveAppSnapshot, type OperationAnswer } from './operations.ts';

const agent: Actor = { kind: 'agent', label: 'Synthetic scope agent' };
const person: Actor = { kind: 'person' };
const jobId = 'SYN-SCOPE-1';

type Row = Record<string, unknown>;

function withStore(run: (store: JobStore) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-scope-'));
  try {
    run(createJobStore(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function storeBytes(store: JobStore) {
  const files: Record<string, string> = {};
  for (const name of readdirSync(store.directory, { recursive: true }) as string[]) {
    const path = join(store.directory, name);
    if (statSync(path).isFile()) files[name] = readFileSync(path, 'base64');
  }
  return files;
}

function ok(answer: OperationAnswer): Row {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Row;
}

/** A job with one priced contractor item and one customer-furnished item whose lines are explicit zeros. */
function furnishedImport(id = jobId): Row {
  return {
    jobId: id,
    customerName: 'Synthetic Customer',
    siteLabel: '2 Synthetic Lane, Sampletown',
    estimate: {
      defaultMarkupBps: 1000,
      taxRateBps: 0,
      categories: [
        { categoryId: 'syn-work', code: 'W01', name: 'Synthetic Work' },
        { categoryId: 'syn-supply', code: 'C01', name: 'Synthetic Customer Supply' },
      ],
      items: [
        { itemId: 'syn-install', categoryId: 'syn-work', code: 'W01.1', name: 'Synthetic Install' },
        { itemId: 'syn-fixtures', categoryId: 'syn-supply', code: 'C01.1', name: 'Synthetic Fixtures', specification: 'Synthetic model by customer.', customerFurnished: true },
      ],
      lines: [
        { lineId: 'syn-install-1', itemId: 'syn-install', name: 'Synthetic install labor', unit: 'LS', quantityThousandths: 1000, unitCostCents: 50000, markupBps: null, taxable: false },
        { lineId: 'syn-fixtures-qty', itemId: 'syn-fixtures', name: 'Synthetic fixtures supplied', unit: 'EA', quantityThousandths: 6000, unitCostCents: 0, markupBps: null, taxable: false },
        { lineId: 'syn-fixtures-cost', itemId: 'syn-fixtures', name: 'Synthetic fixture value', unit: 'EA', quantityThousandths: 0, unitCostCents: 1500, markupBps: null, taxable: false },
      ],
    },
  };
}

/** A job whose allowance item's budget is held by its allowance line, beside a second, separately priced line. */
function allowanceImport(id = jobId, budget = true): Row {
  return {
    jobId: id,
    customerName: 'Synthetic Customer',
    siteLabel: '3 Synthetic Court, Sampletown',
    estimate: {
      defaultMarkupBps: 1000,
      taxRateBps: 0,
      categories: [{ categoryId: 'syn-finish', code: 'F01', name: 'Synthetic Finish' }],
      items: [
        { itemId: 'syn-tile', categoryId: 'syn-finish', code: 'F01.1', name: 'Synthetic Tile Allowance', allowance: true,
          ...(budget ? { allowanceBudget: { lineId: 'syn-tile-budget', quantityThousandths: 200000, unit: 'SF', unitCostCents: 450 } } : {}) },
        { itemId: 'syn-trim', categoryId: 'syn-finish', code: 'F01.2', name: 'Synthetic Trim' },
      ],
      lines: [
        { lineId: 'syn-tile-budget', itemId: 'syn-tile', name: 'Allowance budget', unit: 'SF', quantityThousandths: 200000, unitCostCents: 450, markupBps: null, taxable: false, ...(budget ? { allowance: true } : {}) },
        { lineId: 'syn-tile-setting', itemId: 'syn-tile', name: 'Synthetic setting labor', unit: 'LS', quantityThousandths: 1000, unitCostCents: 20000, markupBps: null, taxable: false },
        { lineId: 'syn-trim-1', itemId: 'syn-trim', name: 'Synthetic trim', unit: 'LF', quantityThousandths: 40000, unitCostCents: 300, markupBps: null, taxable: false },
      ],
    },
  };
}

function session(store: JobStore, payload: Row) {
  const call = (name: string, input: Row) => runOperation(store, name, input, agent, () => '2026-01-02T03:04:05.000Z');
  ok(call('estimate.import', payload));
  let revision = 1;
  let n = 0;
  const id = payload.jobId as string;
  return {
    call,
    /** A single edit on the latest revision; returns the answer and advances the revision when it is accepted. */
    edit(name: string, fields: Row) {
      const answer = call(name, { jobId: id, baseRevision: revision, requestId: `edit-${n += 1}`, ...fields });
      if (answer.ok) revision = (answer.result as Row).revision as number;
      return answer;
    },
    /** The edit is refused with imported_scope_conflict and the store is unchanged. */
    conflict(name: string, fields: Row, pattern: RegExp) {
      const before = storeBytes(store);
      const answer = this.edit(name, fields);
      assert.equal(answer.ok, false, `${name} ${JSON.stringify(fields)} should be refused`);
      if (!answer.ok) {
        assert.equal(answer.error.code, 'imported_scope_conflict', answer.error.message);
        assert.match(answer.error.message, pattern);
      }
      assert.deepEqual(storeBytes(store), before, 'a refused edit writes nothing');
    },
    snapshot: () => ok(call('job.read', { jobId: id })).snapshot as JobSnapshot,
    read: () => ok(call('estimate.read', { jobId: id })),
    get revision() { return revision; },
    set revision(value: number) { revision = value; },
  };
}

test('supported edits cannot price a customer-furnished item or make it owner-paid or an allowance', () => withStore((store) => {
  const s = session(store, furnishedImport());
  // Pricing a line through each supported path.
  s.conflict('estimate.put_line', { lineId: 'syn-fixtures-qty', unitCostCents: 100 }, /syn-fixtures.*syn-fixtures-qty/);
  s.conflict('estimate.put_line', { lineId: 'syn-fixtures-qty', unitCostCents: null }, /syn-fixtures-qty/);
  s.conflict('estimate.set_quantity', { lineId: 'syn-fixtures-cost', quantity: 2 }, /syn-fixtures-cost/);
  s.conflict('estimate.set_manual_cost', { lineId: 'syn-fixtures-qty', manualCostCents: 900 }, /syn-fixtures-qty/);
  s.conflict('estimate.put_line', { lineId: 'syn-fixtures-new', itemId: 'syn-fixtures', name: 'Synthetic priced add', unit: 'EA', quantityThousandths: 1000, unitCostCents: 2500, markupBps: null }, /syn-fixtures-new/);
  s.conflict('estimate.move_line', { lineId: 'syn-install-1', itemId: 'syn-fixtures', beforeLineId: null }, /syn-install-1/);
  // Owner-paid, allowance or grouped.
  s.conflict('estimate.set_owner_item', { lineId: 'syn-fixtures-qty', ownerSupplied: true }, /owner item/);
  s.conflict('estimate.put_item', { itemId: 'syn-fixtures', allowance: true }, /cannot be an allowance/);
  s.conflict('estimate.put_item', { itemId: 'syn-fixtures', grouped: true }, /cannot be grouped/);
  assert.equal(s.revision, 1);

  // Edits that keep it an explicit zero are ordinary edits.
  assert.ok(s.edit('estimate.set_quantity', { lineId: 'syn-fixtures-qty', quantity: 8 }).ok);
  assert.ok(s.edit('estimate.set_manual_cost', { lineId: 'syn-fixtures-cost', manualCostCents: 0 }).ok);
  assert.ok(s.edit('estimate.put_item', { itemId: 'syn-fixtures', name: 'Synthetic Fixtures Renamed', specification: 'Synthetic model, customer to confirm.' }).ok);
  assert.ok(s.edit('estimate.move_line', { lineId: 'syn-fixtures-cost', itemId: 'syn-install', beforeLineId: null }).ok);
  const item = (s.snapshot().draft!.items!.find(({ itemId }) => itemId === 'syn-fixtures')) as Row;
  assert.equal(item.customerFurnished, true);
  assert.equal(s.revision, 5);
}));

test('the app sync cannot price a customer-furnished item either, and saves nothing', () => withStore((store) => {
  const s = session(store, furnishedImport());
  const saved = s.snapshot();
  const priced = structuredClone(saved);
  (priced.draft!.lines.find(({ lineId }) => lineId === 'syn-fixtures-qty') as Row).unitCostCents = 100;
  const before = storeBytes(store);
  assert.throws(() => saveAppSnapshot(store, jobId, { opId: 'priced', baseRevision: 1, snapshot: priced }, person), /syn-fixtures-qty/);
  const moved = structuredClone(saved);
  (moved.draft!.lines.find(({ lineId }) => lineId === 'syn-install-1') as Row).itemId = 'syn-fixtures';
  (moved.draft!.lines.find(({ lineId }) => lineId === 'syn-install-1') as Row).categoryId = 'syn-supply';
  assert.throws(() => saveAppSnapshot(store, jobId, { opId: 'moved', baseRevision: 1, snapshot: moved }, person), /syn-install-1/);
  assert.deepEqual(storeBytes(store), before);
}));

test('the proposal packet lists a customer-furnished item only under Customer to furnish, outside every amount', () => withStore((store) => {
  const s = session(store, furnishedImport());
  assert.ok(s.edit('proposal.put_row', { list: 'customer_furnished', rowId: 'syn-text', text: 'Synthetic paint colors' }).ok);
  const packet = ok(s.call('preview.read', { jobId })).packet as Row;
  const categories = packet.categories as Array<{ categoryId: string; items: Array<{ itemId: string }> }>;
  assert.deepEqual(categories.map(({ categoryId }) => categoryId), ['syn-work']);
  assert.deepEqual(categories.flatMap(({ items }) => items.map(({ itemId }) => itemId)), ['syn-install']);
  assert.deepEqual((packet.lines as Row[]).map(({ id }) => id), ['syn-install-1']);
  assert.equal(packet.allowances, undefined);
  assert.deepEqual(packet.incomplete, []);
  assert.deepEqual(packet.customerFurnished, [
    { id: 'syn-text', text: 'Synthetic paint colors' },
    { id: 'estimate:syn-fixtures', text: 'Synthetic Fixtures: Synthetic model by customer.' },
  ]);
  assert.equal(packet.contractorChargeCents, 55000);
  assert.deepEqual(packet.ownerPaid, []);
}));

test('the Draw book leaves a customer-furnished item off, and it cannot be named as a Cost-Plus line', () => withStore((store) => {
  const s = session(store, furnishedImport());
  const refused = s.call('estimate.accept', { jobId, requestId: 'accept-cost-plus', costPlus: { lineIds: ['syn-fixtures-qty'] } });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.error.code, 'customer_furnished_not_billable');
  const accepted = ok(s.call('estimate.accept', { jobId, requestId: 'accept', contingencyCents: 0 }));
  const book = accepted.book as { lines: Array<{ lineId: string; approvedCents: number }>; categories: Array<{ categoryId: string }> };
  assert.deepEqual(book.lines.map(({ lineId }) => lineId), ['syn-install-1']);
  assert.deepEqual(book.categories.map(({ categoryId }) => categoryId), ['syn-work']);
  assert.equal(book.lines[0]!.approvedCents, 55000);
}));

test('an allowance budget is held by its line: edits to the line are edits to the budget', () => withStore((store) => {
  const s = session(store, allowanceImport());
  const budget = () => (s.read().items as Row[]).find(({ itemId }) => itemId === 'syn-tile')!.allowanceBudget;
  assert.deepEqual(budget(), { lineId: 'syn-tile-budget', quantityThousandths: 200000, unit: 'SF', unitCostCents: 450 });
  assert.ok(s.edit('estimate.set_quantity', { lineId: 'syn-tile-budget', quantity: 250 }).ok);
  assert.ok(s.edit('estimate.put_line', { lineId: 'syn-tile-budget', unit: 'SY', unitCostCents: 4050 }).ok);
  assert.deepEqual(budget(), { lineId: 'syn-tile-budget', quantityThousandths: 250000, unit: 'SY', unitCostCents: 4050 });
  // The saved job keeps only the reference, never a second copy of the numbers.
  assert.deepEqual((s.snapshot().draft!.items!.find(({ itemId }) => itemId === 'syn-tile') as Row).allowanceBudget, { lineId: 'syn-tile-budget' });
}));

test('an allowance budget line cannot be moved, overridden, made owner-paid or left on a non-allowance item; removing it removes the budget', () => withStore((store) => {
  const s = session(store, allowanceImport());
  s.conflict('estimate.move_line', { lineId: 'syn-tile-budget', itemId: 'syn-trim', beforeLineId: null }, /syn-tile-budget.*stay on that item/);
  s.conflict('estimate.set_manual_cost', { lineId: 'syn-tile-budget', manualCostCents: 100000 }, /manual cost/);
  s.conflict('estimate.set_owner_item', { lineId: 'syn-tile-budget', ownerSupplied: true }, /owner item/);
  s.conflict('estimate.put_item', { itemId: 'syn-tile', allowance: false }, /must stay an allowance/);
  assert.equal(s.revision, 1);
  // Other lines on the item, and the order of lines, are ordinary edits.
  assert.ok(s.edit('estimate.move_line', { lineId: 'syn-tile-setting', itemId: 'syn-tile', beforeLineId: 'syn-tile-budget' }).ok);
  assert.ok(s.edit('estimate.set_manual_cost', { lineId: 'syn-tile-setting', manualCostCents: 25000 }).ok);
  assert.ok(s.edit('estimate.remove_line', { lineId: 'syn-tile-budget' }).ok);
  const item = s.snapshot().draft!.items!.find(({ itemId }) => itemId === 'syn-tile') as Row;
  assert.equal(item.allowanceBudget, undefined);
  assert.equal(item.allowance, true);
  assert.equal((s.read().items as Row[]).find(({ itemId }) => itemId === 'syn-tile')!.allowanceBudget, undefined);
}));

test('the app sync keeps the budget with its line: a removed line removes it, a moved one is refused', () => withStore((store) => {
  const s = session(store, allowanceImport());
  const saved = s.snapshot();
  const moved = structuredClone(saved);
  (moved.draft!.lines.find(({ lineId }) => lineId === 'syn-tile-budget') as Row).itemId = 'syn-trim';
  assert.throws(() => saveAppSnapshot(store, jobId, { opId: 'moved', baseRevision: 1, snapshot: moved }, person), /syn-tile-budget/);
  const overridden = structuredClone(saved);
  Object.assign(overridden.draft!.lines.find(({ lineId }) => lineId === 'syn-tile-budget')!, { link: 'overridden', manualCostCents: 1 });
  assert.throws(() => saveAppSnapshot(store, jobId, { opId: 'overridden', baseRevision: 1, snapshot: overridden }, person), /manual cost/);
  // An older copy that removed the line and never knew the budget field.
  const removed = structuredClone(saved);
  removed.draft!.lines = removed.draft!.lines.filter(({ lineId }) => lineId !== 'syn-tile-budget');
  for (const item of removed.draft!.items! as Row[]) delete item.allowanceBudget;
  assert.equal(saveAppSnapshot(store, jobId, { opId: 'removed', baseRevision: 1, snapshot: removed }, person).status, 'accepted');
  assert.equal((s.snapshot().draft!.items!.find(({ itemId }) => itemId === 'syn-tile') as Row).allowanceBudget, undefined);
}));

test('proposal and contract amounts use the item’s priced total whether or not a budget names a line', () => withStore((store) => {
  const withBudget = session(store, allowanceImport('SYN-SCOPE-BUDGET'));
  const without = session(store, allowanceImport('SYN-SCOPE-PLAIN', false));
  const packet = (s: typeof withBudget, id: string) => {
    const read = ok(s.call('preview.read', { jobId: id })).packet as Row;
    return { allowances: read.allowances, categories: read.categories, lines: read.lines, amounts: read.amounts, contractorChargeCents: read.contractorChargeCents };
  };
  const budgeted = packet(withBudget, 'SYN-SCOPE-BUDGET');
  assert.deepEqual(budgeted, packet(without, 'SYN-SCOPE-PLAIN'));
  // The included budget is the whole item: the budget line ($900) plus its setting labor ($200), with 10% markup.
  assert.equal((budgeted.allowances as Row[])[0]!.budgetCents, 121000);
}));
