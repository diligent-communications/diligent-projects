/**
 * Billing through the shared catalog (`runOperation`), as the API, CLI and MCP run it: the number series, money,
 * freeze and void rules for standalone invoices. Synthetic data only.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { invoiceTotals } from '../src/billing/engine.ts';
import type { InvoiceFace } from '../src/billing/model.ts';
import type { Actor } from '../src/jobs/revision.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { billingOperations, catalogView, httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const agent: Actor = { kind: 'agent', label: 'Synthetic agent' };
const person: Actor = { kind: 'person' };
const directories: string[] = [];
after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function freshJobs(): JobStore {
  const directory = mkdtempSync(join(tmpdir(), 'billing-ops-'));
  directories.push(directory);
  return createJobStore(directory);
}

type Result = Record<string, any>;

function caller(jobs: JobStore, actor: Actor = agent) {
  return (name: string, input: Record<string, unknown>): OperationAnswer => runOperation(jobs, name, input, actor, () => '2026-11-30T12:00:00.000Z', () => '2026-11-30');
}

function ok(answer: OperationAnswer): Result {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Result;
}

function refused(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `${answer.operation} should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code, answer.error.message);
  return answer;
}

/** A customer and a ready-to-issue draft (one $100.00 line, tax 0%). Returns the draft's revision. */
function readyDraft(call: ReturnType<typeof caller>, invoiceId: string, customerId = 'cus-a') {
  if (!call('billing.get_customer', { customerId }).ok) ok(call('billing.create_customer', { requestId: `c-${customerId}`, customerId, name: 'Synthetic Customer A' }));
  ok(call('billing.create_invoice', { requestId: `new-${invoiceId}`, invoiceId, customerId }));
  ok(call('billing.put_invoice_line', { invoiceId, baseRevision: 1, requestId: `line-${invoiceId}`, line: { lineId: 'l1', description: 'Synthetic work', amountCents: 10_000 } }));
  return ok(call('billing.update_invoice', { invoiceId, baseRevision: 2, requestId: `tax-${invoiceId}`, changes: { taxRateBps: 0 } })).revision as number;
}

test('the catalog lists every Billing operation with the right access and destructive flags', () => {
  const names = billingOperations.map((operation) => operation.name).sort();
  assert.deepEqual(names, [
    'billing.create_customer', 'billing.create_invoice', 'billing.get_customer', 'billing.get_invoice', 'billing.get_settings', 'billing.history',
    'billing.issue_invoice', 'billing.list_customers', 'billing.list_invoices', 'billing.put_invoice_line', 'billing.remove_invoice',
    'billing.remove_invoice_line', 'billing.reprint_invoice', 'billing.update_customer', 'billing.update_invoice', 'billing.update_settings', 'billing.void_invoice',
  ]);
  const destructive = catalogView().filter((entry) => entry.name.startsWith('billing.') && entry.destructive).map((entry) => entry.name).sort();
  assert.deepEqual(destructive, ['billing.remove_invoice', 'billing.remove_invoice_line', 'billing.void_invoice']);
});

test('Documents refuse unknown fields in either waiver wording and Billing refuses typed wording without saving', () => {
  const call = caller(freshJobs());
  const before = ok(call('billing.get_settings', {}));
  assert.deepEqual(before.waivers, { progressText: '', finalText: '', signerName: '', signerTitle: '', enabled: false, progress: undefined, final: undefined });
  for (const [setting, paper] of [['progressText', 'waiver.conditional_progress'], ['finalText', 'waiver.conditional_final']] as const) {
    const answer = refused(call('billing.update_settings', {
      baseRevision: before.revision, requestId: `invalid-${setting}`, waivers: { [setting]: 'Synthetic {amout}.' },
    }), 'wording_moved');
    if (!answer.ok) assert.match(answer.error.message, /documents\.load_wording/);
    assert.equal(httpStatus(answer), 422);
    const typo = refused(call('documents.load_wording', { baseRevision: 1, requestId: `typo-${setting}`,
      pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { [paper]: { body: 'Synthetic {amout}.' } } },
    }), 'waiver_text_invalid');
    if (!typo.ok) assert.match(typo.error.message, /\{amout\}/);
    assert.equal(httpStatus(typo), 422);
  }
  assert.deepEqual(ok(call('billing.get_settings', {})), before);
});

test('settings: default series INV-0001; the next number can only be raised and the prefix is checked', () => {
  const call = caller(freshJobs());
  const settings = ok(call('billing.get_settings', {}));
  assert.equal(settings.prefix, 'INV-');
  assert.equal(settings.nextNumber, 1);
  assert.equal(settings.nextNumberText, 'INV-0001');
  refused(call('billing.update_settings', { requestId: 's0', prefix: 'SYN-' }), 'base_revision_required');
  const bad = refused(call('billing.update_settings', { baseRevision: 1, requestId: 's1', prefix: 'SYN 1' }), 'prefix_invalid');
  assert.equal(httpStatus(bad), 422);
  const set = ok(call('billing.update_settings', { baseRevision: 1, requestId: 's2', prefix: 'SYN-', nextNumber: 101, business: { name: 'Sample Builder Co' } }));
  assert.equal(set.data.nextNumberText, 'SYN-0101');
  assert.equal(set.data.business.name, 'Sample Builder Co');
  refused(call('billing.update_settings', { baseRevision: 2, requestId: 's3', nextNumber: 100 }), 'next_number_too_low');
  refused(call('billing.update_settings', { baseRevision: 1, requestId: 's4', nextNumber: 200 }), 'stale_base_revision');
  refused(call('billing.update_settings', { baseRevision: 2, requestId: 's5', business: { name: 'x', fax: '1' } }), 'invalid_input');
});

test('same number on retry; a new issue is refused; a draft, refused issue or deleted draft uses no number; numbers are never reused', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  // A refused issue and a deleted draft use no number.
  ok(call('billing.create_customer', { requestId: 'c', customerId: 'cus-a', name: 'Synthetic Customer A' }));
  ok(call('billing.create_invoice', { requestId: 'empty', invoiceId: 'inv-empty', customerId: 'cus-a' }));
  refused(call('billing.issue_invoice', { invoiceId: 'inv-empty', baseRevision: 1, requestId: 'i-empty' }), 'invoice_empty');
  const dropRevision = readyDraft(call, 'inv-drop');
  ok(call('billing.remove_invoice', { invoiceId: 'inv-drop', baseRevision: dropRevision, requestId: 'drop' }));
  refused(call('billing.get_invoice', { invoiceId: 'inv-drop' }), 'unknown_invoice');
  assert.equal(ok(call('billing.get_settings', {})).nextNumber, 1);

  const revision = readyDraft(call, 'inv-1');
  const issue = { invoiceId: 'inv-1', baseRevision: revision, requestId: 'issue-1' };
  const first = ok(call('billing.issue_invoice', issue));
  assert.equal(first.data.invoice.number, 'INV-0001');
  const again = ok(call('billing.issue_invoice', issue));
  assert.equal(again.replayed, true);
  assert.equal(again.data.invoice.number, 'INV-0001');
  const second = refused(call('billing.issue_invoice', { ...issue, requestId: 'issue-1b' }), 'invoice_already_issued');
  if (!second.ok) assert.equal(second.error.details?.number, 'INV-0001');
  refused(call('billing.issue_invoice', { ...issue, baseRevision: issue.baseRevision + 1 }), 'request_id_reused');

  // Void INV-0001: the next issue takes INV-0002, never 0001 again, even after the prefix changes back and forth.
  ok(call('billing.void_invoice', { invoiceId: 'inv-1', baseRevision: first.revision, requestId: 'void-1', reason: 'Synthetic mistake' }));
  const two = readyDraft(call, 'inv-2');
  assert.equal(ok(call('billing.issue_invoice', { invoiceId: 'inv-2', baseRevision: two, requestId: 'issue-2' })).data.invoice.number, 'INV-0002');
  refused(call('billing.update_settings', { baseRevision: 1, requestId: 'lower', nextNumber: 1 }), 'next_number_too_low');
  assert.equal(ok(call('billing.get_settings', {})).revision, 1, 'issuing moves the counter, not the settings revision');
  const register = ok(call('billing.list_invoices', { status: 'issued' })).invoices as Result[];
  assert.deepEqual(register.map((row) => row.number), ['INV-0002']);
});

test('missing tax withholds tax and total and blocks issue; 0% issues with $0.00 tax; tax rounds half-up on the subtotal', () => {
  const call = caller(freshJobs());
  ok(call('billing.create_customer', { requestId: 'c', customerId: 'cus-a', name: 'Synthetic Customer A' }));
  ok(call('billing.create_invoice', { requestId: 'n', invoiceId: 'inv-t', customerId: 'cus-a' }));
  ok(call('billing.put_invoice_line', { invoiceId: 'inv-t', baseRevision: 1, requestId: 'l1', line: { lineId: 'a', description: 'Synthetic part one', amountCents: 1_000 } }));
  const draft = ok(call('billing.put_invoice_line', { invoiceId: 'inv-t', baseRevision: 2, requestId: 'l2', line: { lineId: 'b', description: 'Synthetic part two', amountCents: 1_000 } }));
  assert.deepEqual(draft.data.totals, { subtotalCents: 2_000, taxRateBps: null, taxCents: null, totalCents: null });
  assert.deepEqual(draft.data.blockers, ['tax_rate_missing']);
  refused(call('billing.issue_invoice', { invoiceId: 'inv-t', baseRevision: 3, requestId: 'i0' }), 'tax_rate_missing');
  const zero = ok(call('billing.update_invoice', { invoiceId: 'inv-t', baseRevision: 3, requestId: 't0', changes: { taxRateBps: 0 } }));
  assert.deepEqual(zero.data.totals, { subtotalCents: 2_000, taxRateBps: 0, taxCents: 0, totalCents: 2_000 });
  const issued = ok(call('billing.issue_invoice', { invoiceId: 'inv-t', baseRevision: 4, requestId: 'i1' }));
  assert.equal(issued.data.invoice.issue.face.taxCents, 0);
  assert.equal(issued.data.invoice.issue.face.totalCents, 2_000);

  // 8.25% of $1.00 is 8.25 cents -> 8; of $2.00 is 16.5 cents -> 17 (half-up); exactly at the half cent.
  assert.equal(invoiceTotals({ lines: [{ lineId: 'x', description: 'x', amountCents: 100 }], taxRateBps: 825 }).taxCents, 8);
  assert.equal(invoiceTotals({ lines: [{ lineId: 'x', description: 'x', amountCents: 200 }], taxRateBps: 825 }).taxCents, 17);
  // Half-up on the subtotal, not per line: two $1.00 lines at 8.25% are 16.5 cents -> 17 (per line would be 8 + 8 = 16).
  const twoLines = invoiceTotals({ lines: [{ lineId: 'x', description: 'x', amountCents: 100 }, { lineId: 'y', description: 'y', amountCents: 100 }], taxRateBps: 825 });
  assert.deepEqual(twoLines, { subtotalCents: 200, taxRateBps: 825, taxCents: 17, totalCents: 217 });
  // An out-of-range sum is refused, not rounded.
  ok(call('billing.create_invoice', { requestId: 'big', invoiceId: 'inv-big', customerId: 'cus-a' }));
  ok(call('billing.put_invoice_line', { invoiceId: 'inv-big', baseRevision: 1, requestId: 'b1', line: { lineId: 'a', description: 'Huge', amountCents: Number.MAX_SAFE_INTEGER } }));
  refused(call('billing.put_invoice_line', { invoiceId: 'inv-big', baseRevision: 2, requestId: 'b2', line: { lineId: 'b', description: 'Huge', amountCents: 1 } }), 'amount_out_of_range');
  refused(call('billing.put_invoice_line', { invoiceId: 'inv-big', baseRevision: 2, requestId: 'b3', line: { lineId: 'c', description: 'Zero', amountCents: 0 } }), 'invalid_input');
});

test('the frozen face is unchanged after customer, settings and job edits, and a tampered face is refused', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  ok(call('job.create', { jobId: 'SYN-JOB-B1', customerName: 'Synthetic Customer A', siteLabel: '1 Synthetic Way' }));
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 's', business: { name: 'Sample Builder Co', address: '9 Sample Rd' } }));
  ok(call('billing.create_customer', { requestId: 'c', customerId: 'cus-a', name: 'Synthetic Customer A', billingAddress: '2 Sample Ave' }));
  refused(call('billing.create_invoice', { requestId: 'nj', invoiceId: 'inv-j', customerId: 'cus-a', jobId: 'SYN-JOB-NONE' }), 'unknown_job');
  ok(call('billing.create_invoice', { requestId: 'n', invoiceId: 'inv-f', customerId: 'cus-a', jobId: 'SYN-JOB-B1' }));
  ok(call('billing.put_invoice_line', { invoiceId: 'inv-f', baseRevision: 1, requestId: 'l', line: { lineId: 'a', description: 'Synthetic repair', amountCents: 25_000 } }));
  ok(call('billing.update_invoice', { invoiceId: 'inv-f', baseRevision: 2, requestId: 't', changes: { taxRateBps: 825, memo: 'Thank you.' } }));
  const issued = ok(call('billing.issue_invoice', { invoiceId: 'inv-f', baseRevision: 3, requestId: 'i' }));
  const face = issued.data.invoice.issue.face as InvoiceFace;
  assert.deepEqual(face.billTo, { customerId: 'cus-a', name: 'Synthetic Customer A', billingAddress: '2 Sample Ave' });
  assert.deepEqual(face.job, { jobId: 'SYN-JOB-B1', siteLabel: '1 Synthetic Way' });
  assert.equal(face.seller.name, 'Sample Builder Co');
  assert.equal(face.totalCents, 25_000 + 2_063);
  const before = ok(call('billing.reprint_invoice', { invoiceId: 'inv-f' }));

  ok(call('billing.update_customer', { customerId: 'cus-a', baseRevision: 1, requestId: 'cu', changes: { name: 'Renamed Customer', billingAddress: '' } }));
  ok(call('billing.update_settings', { baseRevision: 2, requestId: 's2', prefix: 'NEW-', business: { name: 'Renamed Builder' } }));
  ok(call('job.update_details', { jobId: 'SYN-JOB-B1', baseRevision: 1, requestId: 'jd', siteLabel: '5 Other Street' }));
  const afterEdits = ok(call('billing.reprint_invoice', { invoiceId: 'inv-f' }));
  assert.deepEqual(afterEdits.face, before.face);
  assert.equal(afterEdits.digest, before.digest);
  assert.deepEqual(ok(call('billing.list_invoices', { jobId: 'SYN-JOB-B1' })).invoices.map((row: Result) => row.invoiceId), ['inv-f']);

  // Tamper with the stored face: the reprint is refused, never returned.
  const path = join(jobs.directory, 'billing.json');
  const database = JSON.parse(readFileSync(path, 'utf8'));
  database.invoices['inv-f'].issue.face.totalCents = 1;
  writeFileSync(path, JSON.stringify(database));
  const tampered = refused(call('billing.reprint_invoice', { invoiceId: 'inv-f' }), 'invoice_face_mismatch');
  assert.equal(httpStatus(tampered), 503);
});

test('every edit of an issued or void invoice is refused; void then reissue links both ways', () => {
  const call = caller(freshJobs());
  const revision = readyDraft(call, 'inv-1');
  refused(call('billing.reprint_invoice', { invoiceId: 'inv-1' }), 'invoice_not_issued');
  refused(call('billing.void_invoice', { invoiceId: 'inv-1', baseRevision: revision, requestId: 'v0', reason: 'x' }), 'invoice_not_issued');
  refused(call('billing.create_invoice', { requestId: 'early', replacesInvoiceId: 'inv-1' }), 'invoice_not_void');
  const issued = ok(call('billing.issue_invoice', { invoiceId: 'inv-1', baseRevision: revision, requestId: 'i1' }));
  const face = issued.data.invoice.issue.face;

  const edits: Array<[string, Record<string, unknown>]> = [
    ['billing.update_invoice', { changes: { memo: 'late' } }],
    ['billing.put_invoice_line', { line: { lineId: 'l2', description: 'More', amountCents: 5 } }],
    ['billing.remove_invoice_line', { lineId: 'l1' }],
    ['billing.remove_invoice', {}],
  ];
  const tryEdits = (base: number, tag: string) => {
    for (const [name, extra] of edits) {
      const answer = refused(call(name, { invoiceId: 'inv-1', baseRevision: base, requestId: `${tag}-${name}`, ...extra }), 'invoice_not_draft');
      if (!answer.ok) assert.match(answer.error.message, /void/i);
      assert.equal(httpStatus(answer), 409);
    }
  };
  tryEdits(issued.revision, 'issued');

  const voided = ok(call('billing.void_invoice', { invoiceId: 'inv-1', baseRevision: issued.revision, requestId: 'v1', reason: 'Wrong amount' }));
  assert.equal(voided.data.invoice.status, 'void');
  tryEdits(voided.revision, 'void');
  refused(call('billing.void_invoice', { invoiceId: 'inv-1', baseRevision: voided.revision, requestId: 'v2', reason: 'again' }), 'invoice_already_void');
  refused(call('billing.issue_invoice', { invoiceId: 'inv-1', baseRevision: voided.revision, requestId: 'i-again' }), 'invoice_not_draft');
  const reprint = ok(call('billing.reprint_invoice', { invoiceId: 'inv-1' }));
  assert.equal(reprint.status, 'void');
  assert.equal(reprint.void.reason, 'Wrong amount');
  assert.deepEqual(reprint.face, face, 'the face is unchanged apart from status');

  const corrected = ok(call('billing.create_invoice', { requestId: 'fix', invoiceId: 'inv-1b', replacesInvoiceId: 'inv-1' }));
  assert.deepEqual(corrected.data.invoice.draft, issued.data.invoice.draft, 'the corrected draft copies the voided one');
  refused(call('billing.create_invoice', { requestId: 'fix-2', replacesInvoiceId: 'inv-1' }), 'invoice_already_replaced');
  const fixed = ok(call('billing.put_invoice_line', { invoiceId: 'inv-1b', baseRevision: 1, requestId: 'fl', line: { lineId: 'l1', description: 'Synthetic work', amountCents: 9_000 } }));
  const reissued = ok(call('billing.issue_invoice', { invoiceId: 'inv-1b', baseRevision: fixed.revision, requestId: 'i1b' }));
  assert.equal(reissued.data.invoice.number, 'INV-0002');
  assert.equal(reissued.data.invoice.issue.face.replacesNumber, 'INV-0001');
  assert.equal(reissued.data.replacesNumber, 'INV-0001');
  const old = ok(call('billing.reprint_invoice', { invoiceId: 'inv-1' }));
  assert.equal(old.replacedByNumber, 'INV-0002');
  assert.deepEqual(old.face, face);
  const rows = ok(call('billing.list_invoices', {})).invoices as Result[];
  assert.deepEqual(rows.map((row) => [row.number, row.status, row.replacedByNumber, row.replacesNumber]), [
    ['INV-0001', 'void', 'INV-0002', null],
    ['INV-0002', 'issued', null, 'INV-0001'],
  ]);
});

test('per-record revisions: a customer edit never makes an invoice edit stale; history records the actor', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  const revision = readyDraft(call, 'inv-1');
  ok(call('billing.update_customer', { customerId: 'cus-a', baseRevision: 1, requestId: 'cu', changes: { phone: '555-0100' } }));
  ok(caller(jobs, person)('billing.update_invoice', { invoiceId: 'inv-1', baseRevision: revision, requestId: 'memo', changes: { memo: 'Synthetic memo' } }));
  refused(call('billing.update_invoice', { invoiceId: 'inv-1', baseRevision: revision, requestId: 'memo-stale', changes: { memo: 'x' } }), 'stale_base_revision');
  refused(call('billing.create_customer', { requestId: 'dup', customerId: 'cus-a', name: 'Another' }), 'customer_exists');
  refused(call('billing.update_invoice', { invoiceId: 'inv-1', baseRevision: revision + 1, requestId: 'who', changes: { customerId: 'cus-none' } }), 'unknown_customer');
  const history = ok(call('billing.history', {})).history as Result[];
  assert.deepEqual(history.at(-1)?.actor, person);
  assert.equal(history.at(-1)?.subject, 'invoice:inv-1');
  assert.deepEqual(history[0]?.actor, agent);
});

const emptyContract = { text: '', signerName: '', signerTitle: '' };

test('contract wording saves and reads back, and a misspelt field is refused by name', () => {
  const call = caller(freshJobs());
  const before = ok(call('billing.get_settings', {}));
  assert.deepEqual(before.contract, emptyContract);

  const wording = 'Synthetic terms for {business}, {customer}, {jobSite}, {contractAmount}, {contingency}, {estimateRevision} and {acceptedDate}.';
  const load = (baseRevision: number, requestId: string, paper: string, body: string) => call('documents.load_wording', {
    baseRevision, requestId, pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { [paper]: { body } } },
  });
  const moved = refused(call('billing.update_settings', {
    baseRevision: before.revision, requestId: 'contract-text-moved', contract: { text: wording },
  }), 'wording_moved');
  if (!moved.ok) assert.match(moved.error.message, /documents\.load_wording/);
  assert.equal(httpStatus(moved), 422);
  const typo = refused(load(1, 'contract-typo', 'contract.terms', 'Synthetic {amout}.'), 'contract_text_invalid');
  assert.equal(httpStatus(typo), 422);
  if (!typo.ok) {
    assert.match(typo.error.message, /\{amout\}/);
    assert.equal(typo.error.details?.field, 'amout');
  }
  assert.deepEqual(ok(call('billing.get_settings', {})).contract, emptyContract, 'a refusal writes nothing');

  ok(load(1, 'contract-wording', 'contract.terms', wording));
  const saved = ok(call('billing.update_settings', {
    baseRevision: before.revision, requestId: 'contract-save', contract: { signerName: 'Sample Signer', signerTitle: 'Sample Role' },
  }));
  assert.deepEqual(saved.data.contract, { text: wording, signerName: 'Sample Signer', signerTitle: 'Sample Role' });
  assert.equal(saved.data.contract.text.includes('{contractAmount}'), true, 'the wording is stored as entered');
  assert.deepEqual(ok(call('billing.get_settings', {})).contract, saved.data.contract);

  const titleOnly = ok(call('billing.update_settings', {
    baseRevision: saved.revision, requestId: 'contract-title', contract: { signerTitle: 'Sample Officer' },
  }));
  assert.deepEqual(titleOnly.data.contract, { text: wording, signerName: 'Sample Signer', signerTitle: 'Sample Officer' });

  ok(load(2, 'waiver-keeps-contract', 'waiver.conditional_progress', 'Synthetic progress.'));
  const waiverOnly = ok(call('billing.get_settings', {}));
  assert.equal(waiverOnly.contract.text, wording, 'a waiver edit leaves the contract wording');
  assert.equal(waiverOnly.waivers.progressText, 'Synthetic progress.');

  refused(load(3, 'contract-long', 'contract.terms', 'x'.repeat(20_001)), 'invalid_input');
  ok(load(3, 'contract-limit', 'contract.terms', 'y'.repeat(20_000)));
  assert.equal(ok(call('billing.get_settings', {})).contract.text.length, 20_000);
  refused(call('billing.update_settings', {
    baseRevision: titleOnly.revision, requestId: 'contract-signer-long', contract: { signerName: 'n'.repeat(201) },
  }), 'invalid_input');
  assert.equal(ok(call('billing.get_settings', {})).contract.signerName, 'Sample Signer');
});

test('an older settings record with no contract block still reads', () => {
  const jobs = freshJobs();
  const path = join(jobs.directory, 'billing.json');
  const stored = {
    schema: 'billing-store/v1',
    settings: {
      revision: 4,
      prefix: 'SYN-',
      nextNumber: 7,
      business: { name: 'Sample Builder', address: '', phone: '', email: '' },
      waivers: { progressText: 'Synthetic progress.', finalText: '', signerName: 'Sample Signer', signerTitle: '' },
    },
    customers: {},
    invoices: {},
    requests: {},
    history: [],
  };
  writeFileSync(path, `${JSON.stringify(stored)}\n`);
  const settings = ok(caller(jobs)('billing.get_settings', {}));
  assert.deepEqual(settings.contract, emptyContract);
  assert.equal(settings.revision, 4);
  assert.equal(settings.prefix, 'SYN-');
  assert.equal(settings.nextNumber, 7);
  assert.equal(settings.waivers.progressText, 'Synthetic progress.');
  assert.equal(settings.waivers.signerName, 'Sample Signer');
  const onDisk = JSON.parse(readFileSync(path, 'utf8')) as { settings: Record<string, unknown> };
  assert.equal(Object.hasOwn(onDisk.settings, 'contract'), false, 'reading does not rewrite the file');
});
