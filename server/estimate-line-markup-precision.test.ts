// An exact line markup (`markupMicroPercent`, up to six decimal places of a percent) on the working Estimate: the
// one-save import, line edits, the app's sync, reads and the preview carry it unchanged. Fixed-Price acceptance keeps it
// (see exact-rate-acceptance.test.ts); Cost-Plus terms refuse it by name with nothing written. Synthetic data only.

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Actor, JobSnapshot } from '../src/jobs/revision.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { runOperation, saveAppSnapshot, type OperationAnswer } from './operations.ts';

const agent: Actor = { kind: 'agent', label: 'Synthetic precision agent' };
const person: Actor = { kind: 'person' };
const jobId = 'SYN-FINE-1';
// 12.345678% and 0.000001% as exact rates.
const fine = 12_345_678;
const tiny = 1;

type Row = Record<string, unknown>;

function withStore(run: (store: JobStore) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-fine-markup-'));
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

function fineImport(lines?: Row[]): Row {
  return {
    jobId,
    customerName: 'Synthetic Customer',
    siteLabel: '3 Synthetic Court, Sampletown',
    estimate: {
      defaultMarkupBps: 1000,
      taxRateBps: 1025,
      categories: [{ categoryId: 'syn-cat', code: 'S01', name: 'Synthetic Category' }],
      items: [{ itemId: 'syn-item', categoryId: 'syn-cat', code: 'S01.1', name: 'Synthetic Item' }],
      lines: lines ?? [
        { lineId: 'syn-fine', itemId: 'syn-item', name: 'Synthetic fine rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: null, markupMicroPercent: fine, taxable: true },
        { lineId: 'syn-tiny', itemId: 'syn-item', name: 'Synthetic tiny rate', unit: 'EA', quantityThousandths: 3000, unitCostCents: 3333, markupBps: null, markupMicroPercent: tiny, taxable: false },
        { lineId: 'syn-whole', itemId: 'syn-item', name: 'Synthetic whole rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 1235, taxable: true },
        { lineId: 'syn-zero', itemId: 'syn-item', name: 'Synthetic zero rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 5000, markupBps: 0, taxable: true },
        { lineId: 'syn-default', itemId: 'syn-item', name: 'Synthetic default rate', unit: 'LS', quantityThousandths: 1000, unitCostCents: 5000, markupBps: null, taxable: true },
      ],
    },
  };
}

function session(store: JobStore, payload: Row = fineImport()) {
  const call = (name: string, input: Row) => runOperation(store, name, input, agent, () => '2026-01-02T03:04:05.000Z');
  const imported = ok(call('estimate.import', payload));
  let revision = imported.revision as number;
  let n = 0;
  return {
    call,
    imported,
    get revision() { return revision; },
    edit(name: string, fields: Row) {
      const answer = call(name, { jobId, baseRevision: revision, requestId: `edit-${n += 1}`, ...fields });
      if (answer.ok) revision = (answer.result as Row).revision as number;
      return answer;
    },
    snapshot: () => ok(call('job.read', { jobId })).snapshot as JobSnapshot,
    read: () => ok(call('estimate.read', { jobId })),
    line: (id: string) => (ok(call('job.read', { jobId })).snapshot as JobSnapshot).draft!.lines.find((line) => line.lineId === id)! as Row,
  };
}

/** The answer is refused with this code and the store is byte for byte unchanged. */
function refusedWithoutWrite(store: JobStore, attempt: () => OperationAnswer, code: string, pattern?: RegExp) {
  const before = storeBytes(store);
  const answer = attempt();
  assert.equal(answer.ok, false, `should be refused with ${code}`);
  if (!answer.ok) {
    assert.equal(answer.error.code, code, answer.error.message);
    if (pattern) assert.match(answer.error.message, pattern);
  }
  assert.deepEqual(storeBytes(store), before, 'a refusal writes nothing');
  return answer.ok ? null : answer.error;
}

test('one import saves the exact rates in one revision and every read gives them back', () => withStore((store) => {
  const before = storeBytes(store);
  const s = session(store);
  assert.equal(s.imported.revision, 1);
  assert.deepEqual(Object.keys(storeBytes(store)).filter((name) => !Object.hasOwn(before, name)), ['jobs.json']);
  assert.deepEqual(s.line('syn-fine'), {
    lineId: 'syn-fine', itemId: 'syn-item', categoryId: 'syn-cat', name: 'Synthetic fine rate', unit: 'LS', note: '', unitCostCents: 100_000,
    markupBps: null, quantityThousandths: 1000, manualCostCents: null, link: 'calculated', taxable: true, markupMicroPercent: fine,
  });
  assert.equal(s.line('syn-tiny').markupMicroPercent, tiny);
  assert.equal(Object.hasOwn(s.line('syn-whole'), 'markupMicroPercent'), false);
  assert.equal(s.line('syn-zero').markupBps, 0);
  assert.equal(s.line('syn-default').markupBps, null);

  const rows = (s.read().rows as Row[]).filter((row) => row.kind === 'line');
  const row = (id: string) => rows.find((entry) => entry.lineId === id)!;
  assert.equal(row('syn-fine').markupBps, null);
  assert.equal(row('syn-fine').markupMicroPercent, fine);
  assert.equal(row('syn-fine').markupSource, 'line');
  assert.equal((row('syn-fine').projection as Row).chargeBeforeTaxCents, 112_346);
  assert.match(row('syn-fine').calculation as string, /plus 12\.345678% markup = \$1,123\.46 charge/);
  // 99.99 × 1.00000001 = 99.9900009999 → 99.99: the tiny rate is kept and used, and its effect rounds away.
  assert.equal((row('syn-tiny').projection as Row).chargeBeforeTaxCents, 9999);
  assert.equal(row('syn-tiny').markupMicroPercent, tiny);
  assert.equal(row('syn-whole').markupBps, 1235);
  assert.equal(Object.hasOwn(row('syn-whole'), 'markupMicroPercent'), false);
  assert.equal(row('syn-zero').markupSource, 'line');
  assert.equal(row('syn-default').markupSource, 'default');

  // Per line, then summed: (1,123.46 + 115.15) + 99.99 + (1,123.50 + 115.16) + (50.00 + 5.13) + (55.00 + 5.64).
  assert.equal((s.read().amounts as Row).totalCents, 269_303);
  assert.equal((ok(s.call('preview.read', { jobId })).packet as Row).contractorChargeCents, 269_303);

  // A repeat of the same import replays; a different exact rate is a different import.
  const replay = ok(s.call('estimate.import', fineImport()));
  assert.equal(replay.replayed, true);
  const other = fineImport();
  ((other.estimate as Row).lines as Row[])[0]!.markupMicroPercent = fine + 1;
  refusedWithoutWrite(store, () => s.call('estimate.import', other), 'job_exists');
}));

test('the import refuses an exact rate it cannot keep, before anything is written', () => withStore((store) => {
  const base = () => fineImport();
  const withLine = (change: Row) => {
    const payload = base();
    const lines = (payload.estimate as Row).lines as Row[];
    lines[0] = { ...lines[0]!, ...change };
    return payload;
  };
  const call = (payload: Row) => runOperation(store, 'estimate.import', payload, agent, () => '2026-01-02T03:04:05.000Z');
  refusedWithoutWrite(store, () => call(withLine({ markupBps: 1235 })), 'invalid_input', /markupMicroPercent/);
  refusedWithoutWrite(store, () => call(withLine({ markupMicroPercent: 12_340_000 })), 'invalid_input', /send it as markupBps/);
  refusedWithoutWrite(store, () => call(withLine({ markupMicroPercent: 0 })), 'invalid_input', /send it as markupBps/);
  refusedWithoutWrite(store, () => call(withLine({ markupMicroPercent: 12_345_678.5 })), 'invalid_input');
  refusedWithoutWrite(store, () => call(withLine({ markupMicroPercent: -12_345_678 })), 'invalid_input');
  refusedWithoutWrite(store, () => call(withLine({ markupMicroPercent: 10_000_000_001 })), 'invalid_input');
  refusedWithoutWrite(store, () => call(withLine({ markupMicroPercent: '12345678' })), 'invalid_input');
  refusedWithoutWrite(store, () => call(withLine({ markupMicroPercent: null })), 'invalid_input');
  assert.deepEqual(storeBytes(store), {});
}));

test('line edits keep the exact rate, and only a deliberate markup edit replaces it', () => withStore((store) => {
  const s = session(store);
  ok(s.edit('estimate.put_line', { lineId: 'syn-fine', unitCostCents: 120_000, note: 'Synthetic note' }));
  ok(s.edit('estimate.set_quantity', { lineId: 'syn-fine', quantityThousandths: 2000 }));
  ok(s.edit('estimate.rename_line', { lineId: 'syn-fine', name: 'Synthetic renamed' }));
  ok(s.edit('estimate.set_manual_cost', { lineId: 'syn-fine', manualCostCents: 50_000 }));
  ok(s.edit('estimate.reconnect', { lineId: 'syn-fine' }));
  ok(s.edit('estimate.set_taxable', { lineIds: ['syn-fine'], taxable: false }));
  assert.equal(s.line('syn-fine').markupMicroPercent, fine);
  assert.equal(s.line('syn-fine').markupBps, null);

  refusedWithoutWrite(store, () => s.edit('estimate.put_line', { lineId: 'syn-fine', markupBps: 1500, markupMicroPercent: fine }), 'invalid_input');
  refusedWithoutWrite(store, () => s.edit('estimate.put_line', { lineId: 'syn-fine', markupMicroPercent: 10_000 }), 'invalid_input', /send it as markupBps/);
  ok(s.edit('estimate.put_line', { lineId: 'syn-whole', markupMicroPercent: 1_234_567 }));
  assert.equal(s.line('syn-whole').markupMicroPercent, 1_234_567);
  assert.equal(s.line('syn-whole').markupBps, null);
  ok(s.edit('estimate.put_line', { lineId: 'syn-fine', markupBps: 0 }));
  assert.equal(Object.hasOwn(s.line('syn-fine'), 'markupMicroPercent'), false);
  assert.equal(s.line('syn-fine').markupBps, 0);
  ok(s.edit('estimate.put_line', { lineId: 'syn-whole', markupBps: null }));
  assert.equal(Object.hasOwn(s.line('syn-whole'), 'markupMicroPercent'), false);
  assert.equal(s.line('syn-whole').markupBps, null);
}));

test('the app sync carries the exact rate and refuses a copy that would store it twice or inexactly', () => withStore((store) => {
  const s = session(store);
  const saved = s.snapshot();
  const renamed: JobSnapshot = structuredClone(saved);
  renamed.draft!.lines[0]!.name = 'Synthetic renamed in the app';
  assert.equal(saveAppSnapshot(store, jobId, { opId: 'app-rename', baseRevision: 1, snapshot: renamed }, person).status, 'accepted');
  assert.equal(s.line('syn-fine').markupMicroPercent, fine);
  assert.equal(s.line('syn-fine').name, 'Synthetic renamed in the app');

  const variant = (change: Row) => {
    const copy: JobSnapshot = structuredClone(s.snapshot());
    Object.assign(copy.draft!.lines[0]!, change);
    return copy;
  };
  const sync = (snapshot: JobSnapshot) => () => {
    try {
      saveAppSnapshot(store, jobId, { opId: `app-${JSON.stringify(snapshot.draft!.lines[0])}`, baseRevision: 2, snapshot }, person);
      return { ok: true, operation: 'app.sync_snapshot', result: {} } as OperationAnswer;
    } catch (error) {
      return { ok: false, operation: 'app.sync_snapshot', error: { code: (error as { code: string }).code, message: (error as Error).message } } as OperationAnswer;
    }
  };
  refusedWithoutWrite(store, sync(variant({ markupBps: 1235 })), 'invalid_input', /markupMicroPercent/);
  refusedWithoutWrite(store, sync(variant({ markupMicroPercent: 12_340_000 })), 'invalid_input', /markupMicroPercent/);
  refusedWithoutWrite(store, sync(variant({ markupMicroPercent: 12.5 })), 'invalid_input', /markupMicroPercent/);
  refusedWithoutWrite(store, sync(variant({ markupMicroPercent: 10_000_000_001 })), 'invalid_input', /markupMicroPercent/);

  const reverted = variant({ markupBps: 1500 });
  delete (reverted.draft!.lines[0] as Row).markupMicroPercent;
  assert.equal(saveAppSnapshot(store, jobId, { opId: 'app-revert', baseRevision: 2, snapshot: reverted }, person).status, 'accepted');
  assert.equal(s.line('syn-fine').markupBps, 1500);
  assert.equal(Object.hasOwn(s.line('syn-fine'), 'markupMicroPercent'), false);
}));

test('Cost-Plus terms refuse exact-rate lines by name and write nothing; Fixed-Price acceptance and re-acceptance keep them', () => withStore((store) => {
  const s = session(store);
  const named = refusedWithoutWrite(store, () => s.call('estimate.accept', { jobId, requestId: 'accept-cost-plus', pricing: 'cost_plus', contingencyCents: 0 }), 'cost_plus_markup_exact',
    /^Lines syn-fine, syn-tiny have markups with more than two decimal places/);
  assert.deepEqual(named?.details?.lineIds, ['syn-fine', 'syn-tiny']);
  refusedWithoutWrite(store, () => s.call('estimate.accept', { jobId, requestId: 'accept-named', costPlus: { lineIds: ['syn-whole', 'syn-tiny'] }, contingencyCents: 0 }), 'cost_plus_markup_exact',
    /^Line syn-tiny has a markup with more than two decimal places/);
  refusedWithoutWrite(store, () => s.call('draws.get_book', { jobId }), 'estimate_not_accepted');

  // Fixed-Price acceptance keeps the exact rates and the estimate's own line amounts.
  const accepted = ok(s.call('estimate.accept', { jobId, requestId: 'accept-fine', contingencyCents: 0 }));
  const book = accepted.book as { lines: Array<{ lineId: string; markupBps: number | null; markupMicroPercent?: number; approvedCents: number }> };
  assert.deepEqual(book.lines.map(({ lineId, markupBps, markupMicroPercent }) => [lineId, markupBps, markupMicroPercent ?? null]),
    [['syn-fine', null, fine], ['syn-tiny', null, tiny], ['syn-whole', 1235, null], ['syn-zero', 0, null], ['syn-default', 1000, null]]);
  assert.equal(book.lines.reduce((sum, line) => sum + line.approvedCents, 0), 269_303);
  refusedWithoutWrite(store, () => s.edit('estimate.put_line', { lineId: 'syn-whole', markupMicroPercent: fine }), 'estimate_locked');

  // After unlocking, a new exact rate on a whole-rate line is accepted again at its exact amount.
  ok(s.call('estimate.unlock', { jobId, baseRevision: accepted.revision, requestId: 'unlock', reason: 'Synthetic rate correction' }));
  ok(s.edit('estimate.put_line', { lineId: 'syn-tiny', markupBps: null }));
  ok(s.edit('estimate.put_line', { lineId: 'syn-whole', markupMicroPercent: fine }));
  ok(s.call('estimate.accept', { jobId, requestId: 'reaccept-fine' }));
  const total = (s.read().amounts as Row).totalCents as number;
  const reaccepted = (ok(s.call('draws.get_book', { jobId })).data as Row).book as typeof book;
  assert.equal(reaccepted.lines.reduce((sum, line) => sum + line.approvedCents, 0), total);
  assert.equal((ok(s.call('preview.read', { jobId })).packet as Row).contractorChargeCents, total);
  // 99.99 at the 10% default is 109.99; 1,000.00 at 12.345678% is 1,123.46 plus 115.15 tax, 0.04 + 0.01 below 12.35%.
  assert.equal(total, 269_303 - 9999 + 10_999 - 4 - 1);
}));
