/**
 * Billing through the shared catalog (`runOperation`), as the API, CLI and MCP run it: the number series, money,
 * freeze and void rules for standalone invoices. Synthetic data only.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { invoiceTotals } from '../src/billing/engine.ts';
import { customerWrite, sendCustomerRequest, transitionCustomer, type CustomerState } from '../src/billing/new-customer-state.ts';
import { maxLogoBytes, type InvoiceFace } from '../src/billing/model.ts';
import type { Actor } from '../src/jobs/revision.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { requestHash } from './catalog.ts';
import { billingOperations, catalogView, httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const agent: Actor = { kind: 'agent', label: 'Synthetic agent' };
const person: Actor = { kind: 'person' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/mQAAAAASUVORK5CYII=', 'base64');
const logoInput = { document: { fileName: 'synthetic.png', mediaType: 'image/png' }, documentBase64: png.toString('base64') };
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
    'billing.create_customer', 'billing.create_invoice', 'billing.create_invoice_customer', 'billing.get_customer', 'billing.get_invoice', 'billing.get_settings', 'billing.history',
    'billing.issue_invoice', 'billing.list_customers', 'billing.list_invoices', 'billing.put_invoice_line', 'billing.read_logo', 'billing.remove_invoice',
    'billing.remove_invoice_line', 'billing.remove_logo', 'billing.reprint_invoice', 'billing.set_logo', 'billing.update_customer', 'billing.update_invoice', 'billing.update_settings', 'billing.void_invoice',
  ]);
  const destructive = catalogView().filter((entry) => entry.name.startsWith('billing.') && entry.destructive).map((entry) => entry.name).sort();
  assert.deepEqual(destructive, ['billing.remove_invoice', 'billing.remove_invoice_line', 'billing.remove_logo', 'billing.void_invoice']);
});

test('a populated standalone create saves one draft and its staged customer with one replayable history entry', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  ok(call('job.create', { jobId: 'SYN-JOB-PARITY', customerName: 'Synthetic Job' }));
  const input = {
    requestId: 'populated-invoice', jobId: 'SYN-JOB-PARITY',
    initial: {
      taxRateBps: 0, memo: 'Synthetic memo',
      newCustomer: { name: ' Synthetic Customer ', phone: '555-0101', email: 'customer@example.test', billingAddress: '1 Synthetic Ave' },
      lines: [
        { lineId: 'manual', description: 'Manual', amountCents: 100 },
        { lineId: 'half', description: 'Half-up', quantityThousandths: 500, unitPriceCents: 1, amountCents: 1 },
        { lineId: 'zero', description: 'Zero price', quantityThousandths: 1000, unitPriceCents: 0 },
      ],
    },
  };
  const { data, subject, revision } = ok(call('billing.create_invoice', input));
  assert.equal(revision, 1);
  assert.equal(data.invoice.number, null);
  assert.equal(data.invoice.revision, 1);
  assert.equal(data.invoice.draft.customerId, data.customer.customerId);
  assert.deepEqual(data.invoice.draft, {
    customerId: data.customer.customerId, jobId: input.jobId, taxRateBps: 0, memo: input.initial.memo,
    lines: [...input.initial.lines.slice(0, 2), { ...input.initial.lines[2], amountCents: 0 }],
  });
  assert.deepEqual(data.customer, { ...input.initial.newCustomer, name: 'Synthetic Customer', customerId: data.customer.customerId, revision: 1 });
  assert.deepEqual(data.totals, { subtotalCents: 101, taxRateBps: 0, taxCents: 0, totalCents: 101 });
  const replay = ok(call('billing.create_invoice', input));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data, data);
  refused(call('billing.create_invoice', { ...input, initial: { ...input.initial, memo: 'Conflicting intent' } }), 'request_id_reused');
  refused(caller(jobs, person)('billing.create_invoice', input), 'request_id_reused');
  const entries = ok(call('billing.history', {})).history;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].subject, subject);
  assert.equal(entries[0].relatedSubject, `customer:${data.customer.customerId}`);
  assert.equal(ok(call('billing.list_customers', {})).customers.length, 1);
  assert.equal(ok(call('billing.list_invoices', {})).invoices.length, 1);
  assert.equal(ok(call('billing.get_settings', {})).nextNumber, 1);
  const existing = ok(call('billing.create_invoice', {
    requestId: 'existing-customer', customerId: data.customer.customerId, initial: { taxRateBps: null, lines: input.initial.lines },
  })).data;
  assert.equal(existing.invoice.draft.customerId, data.customer.customerId);
  assert.deepEqual(existing.totals, { subtotalCents: 101, taxRateBps: null, taxCents: null, totalCents: null });
  assert.ok(existing.blockers.includes('tax_rate_missing'));
});

test('invalid initial keys, incomplete prices, duplicate IDs and overflowing totals change no Billing bytes', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  ok(call('billing.create_customer', { requestId: 'setup', customerId: 'existing', name: 'Synthetic Existing' }));
  const file = join(jobs.directory, 'billing.json');
  const bytes = readFileSync(file);
  const line = { lineId: 'first', description: 'Synthetic Line', amountCents: 100 };
  const initial = { newCustomer: { name: 'Synthetic Staged' }, taxRateBps: 0, lines: [line] };
  const bad: [Record<string, unknown>, string, string?][] = [
    [{ initial: { ...initial, discount: 0 } }, 'invalid_input', 'initial.discount'],
    [{ initial: { ...initial, taxRateBps: '0' } }, 'invalid_input', 'initial.taxRateBps'],
    [{ initial: { ...initial, lines: {} } }, 'invalid_input', 'initial.lines'],
    [{ initial: { ...initial, lines: [line, line] } }, 'invalid_input', 'initial.lines.1.lineId'],
    [{ initial: { ...initial, lines: [line, { ...line, lineId: 'line-two', discount: 0 }] } }, 'invalid_input', 'initial.lines.1.discount'],
    [{ initial: { ...initial, lines: [line, { ...line, lineId: 'line-two', description: ' ' }] } }, 'invalid_input', 'initial.lines.1.description'],
    [{ initial: { ...initial, lines: [line, { ...line, lineId: 'line-two', amountCents: 0 }] } }, 'invalid_input', 'initial.lines.1.amountCents'],
    [{ initial: { ...initial, lines: [line, { ...line, lineId: 'line-two', quantityThousandths: 1 }] } }, 'invalid_input', 'initial.lines.1.unitPriceCents'],
    [{ initial: { ...initial, lines: [line, { ...line, lineId: 'line-two', quantityThousandths: 500, unitPriceCents: 1 }] } }, 'invalid_input', 'initial.lines.1.amountCents'],
    [{ initial: { ...initial, lines: [line, { ...line, lineId: 'large', amountCents: Number.MAX_SAFE_INTEGER }] } }, 'amount_out_of_range'],
    [{ initial: { ...initial, newCustomer: { ...initial.newCustomer, customerId: 'override' } } }, 'invalid_input', 'initial.newCustomer.customerId'],
    [{ initial: { ...initial, newCustomer: { name: ' ' } } }, 'invalid_input', 'initial.newCustomer.name'],
    [{ initial, customerId: 'existing' }, 'invalid_input', 'initial.newCustomer'],
    [{ initial: {}, replacesInvoiceId: 'anything' }, 'invalid_input', 'initial'],
  ];
  for (const [input, code, field] of bad) {
    const answer = refused(call('billing.create_invoice', { requestId: 'same-uncommitted-id', ...input }), code);
    if (!answer.ok && field) assert.equal(answer.error.details?.field, field);
    assert.deepEqual(readFileSync(file), bytes, field ?? code);
  }
  const blank = ok(call('billing.create_invoice', { requestId: 'same-uncommitted-id' }));
  assert.deepEqual(blank.data.invoice.draft, { customerId: null, jobId: null, taxRateBps: null, memo: '', lines: [] });
  assert.equal(blank.data.invoice.revision, 1);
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

test('Washington notice details survive older whole-profile writes and clear one at a time', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  const legacyBusiness = {
    name: 'Synthetic Workshop', address: '1 Example Way', phone: '555-0100', email: 'builder@example.test',
    website: 'builder.example.test', signerName: 'Sample Signer', signerTitle: 'Sample Role',
  };
  const oldSettings = { revision: 7, business: legacyBusiness, prefix: 'SYN-', nextNumber: 24, logo: null };
  writeFileSync(join(jobs.directory, 'billing.json'), JSON.stringify({
    schema: 'billing-store/v1', settings: oldSettings, customers: {}, invoices: {}, requests: {}, history: [],
  }));
  const before = ok(call('billing.get_settings', {}));
  assert.deepEqual(before.business, legacyBusiness);
  const registration = {
    contractorRegistrationNumber: 'SYN-WA-0042',
    contractorRegistrationExpirationDate: '2028-02-29',
    contractorBondOrDepositCents: Number.MAX_SAFE_INTEGER,
  };
  const input = { baseRevision: before.revision, requestId: 'synthetic-registration', business: registration };
  const saved = ok(call('billing.update_settings', input));
  assert.deepEqual(saved.data.business, { ...legacyBusiness, ...registration });
  const profile = { ...legacyBusiness, phone: '555-0101' };
  const oldWriter = ok(call('billing.update_settings', {
    baseRevision: saved.revision, requestId: 'synthetic-legacy-writer',
    prefix: before.prefix, nextNumber: before.nextNumber, business: profile,
  }));
  assert.deepEqual(oldWriter.data.business, { ...profile, ...registration });
  const reopened = caller(createJobStore(jobs.directory));
  const expected = { ...oldWriter.data, nextNumberText: 'SYN-0024' };
  assert.deepEqual(ok(reopened('billing.get_settings', {})), expected);
  refused(reopened('billing.update_settings', { ...input, requestId: 'synthetic-stale' }), 'stale_base_revision');
  const replay = ok(reopened('billing.update_settings', input));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data.business, saved.data.business);
  const clear = ok(reopened('billing.update_settings', {
    baseRevision: oldWriter.revision, requestId: 'synthetic-clear-amount', business: { contractorBondOrDepositCents: null },
  }));
  assert.deepEqual(clear.data.business, { ...profile, ...registration, contractorBondOrDepositCents: null });
  assert.deepEqual(ok(reopened('billing.get_settings', {})).business, clear.data.business);
});

test('Washington notice settings reject invalid dates and cents without consuming the revision', () => {
  const call = caller(freshJobs());
  const before = ok(call('billing.get_settings', {}));
  const bad = [
    ['contractorRegistrationNumber', '  '],
    ['contractorRegistrationNumber', 'SYN\nREG'],
    ['contractorRegistrationNumber', 'X'.repeat(81)],
    ['contractorRegistrationExpirationDate', '2027-02-29'],
    ['contractorRegistrationExpirationDate', '2028-2-09'],
    ['contractorRegistrationExpirationDate', '2028-02-29T00:00:00Z'],
    ['contractorRegistrationExpirationDate', ''],
    ['contractorBondOrDepositCents', '1250'],
    ['contractorBondOrDepositCents', true],
    ['contractorBondOrDepositCents', -1],
    ['contractorBondOrDepositCents', 1250.5],
    ['contractorBondOrDepositCents', Number.MAX_SAFE_INTEGER + 1],
  ] as const;
  for (const [index, [field, value]] of bad.entries()) {
    const answer = refused(call('billing.update_settings', {
      baseRevision: before.revision, requestId: `synthetic-invalid-${index}`,
      business: { name: 'Never Saved Workshop', [field]: value },
    }), 'invalid_input');
    if (!answer.ok) assert.equal(answer.error.details?.field, `business.${field}`);
  }
  assert.deepEqual(ok(call('billing.get_settings', {})), before);
  const saved = ok(call('billing.update_settings', {
    baseRevision: before.revision, requestId: 'synthetic-zero',
    business: { contractorBondOrDepositCents: 0, contractorRegistrationExpirationDate: '2028-02-29' },
  }));
  assert.equal(saved.data.business.contractorBondOrDepositCents, 0);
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

test('standalone line extension rounds exact half cents once and preserves amount-only lines and replay', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  const invoiceId = 'mixed';
  let revision = readyDraft(call, invoiceId);
  const save = (requestId: string, line: Record<string, unknown>) => {
    const saved = ok(call('billing.put_invoice_line', { invoiceId, baseRevision: revision, requestId, line }));
    revision = saved.revision;
    return saved;
  };
  const old = { lineId: 'l1', description: 'Synthetic flat fee', amountCents: 10_000 };
  assert.deepEqual(save('flat-fee', old).data.invoice.draft.lines, [old]);
  const examples = [
    { quantityThousandths: 499, unitPriceCents: 1, amountCents: 0 },
    { quantityThousandths: 500, unitPriceCents: 1, amountCents: 1 },
    { quantityThousandths: 501, unitPriceCents: 1, amountCents: 1 },
    { quantityThousandths: 2125, unitPriceCents: 199, amountCents: 423 },
    { quantityThousandths: 0, unitPriceCents: 199, amountCents: 0 },
    { quantityThousandths: 2125, unitPriceCents: 0, amountCents: 0 },
  ];
  for (const [index, { amountCents, ...pair }] of examples.entries()) {
    const line = { lineId: `price-${index}`, description: 'Synthetic priced work', ...pair };
    const saved = save(`extend-${index}`, line);
    assert.deepEqual(saved.data.invoice.draft.lines.at(-1), { ...line, amountCents });
  }
  const input = {
    invoiceId, baseRevision: revision, requestId: 'echo-amount',
    line: { lineId: 'another-half', description: 'Half a cent', ...examples[1] },
  };
  const first = ok(call('billing.put_invoice_line', input));
  const restarted = caller(createJobStore(jobs.directory));
  const replay = ok(restarted('billing.put_invoice_line', input));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data, first.data);
  assert.deepEqual(replay.data.totals, { subtotalCents: 10_426, taxRateBps: 0, taxCents: 0, totalCents: 10_426 });
  assert.deepEqual(replay.data.invoice.draft.lines[0], old);
  refused(restarted('billing.put_invoice_line', { ...input, line: { ...input.line, quantityThousandths: 501 } }), 'request_id_reused');
});

test('standalone line pricing refuses invalid inputs without moving the revision or storing line facts', () => {
  const call = caller(freshJobs());
  const invoiceId = 'invalid-pricing';
  const baseRevision = readyDraft(call, invoiceId);
  const before = ok(call('billing.get_invoice', { invoiceId }));
  const pair = { quantityThousandths: 500, unitPriceCents: 1 };
  const invalidPricing = [
    {}, { amountCents: 0 }, { quantityThousandths: 500 }, { unitPriceCents: 0, amountCents: 1 },
    { ...pair, quantityThousandths: null }, { ...pair, quantityThousandths: -1 }, { ...pair, quantityThousandths: 0.5 },
    { ...pair, unitPriceCents: -1 }, { ...pair, unitPriceCents: 1.5 }, { ...pair, unitPriceCents: '1' },
    { ...pair, unitPriceCents: Number.MAX_SAFE_INTEGER + 1 }, { ...pair, amountCents: 0 }, { ...pair, amountCents: null },
  ];
  for (const [index, pricing] of invalidPricing.entries()) {
    refused(call('billing.put_invoice_line', {
      invoiceId, baseRevision, requestId: `invalid-${index}`, line: { lineId: 'bad', description: 'Invalid pricing', ...pricing },
    }), 'invalid_input');
  }
  const hugePair = { quantityThousandths: Number.MAX_SAFE_INTEGER, unitPriceCents: 1001 };
  refused(call('billing.put_invoice_line', {
    invoiceId, baseRevision, requestId: 'overflow', line: { lineId: 'bad', description: 'Overflow', ...hugePair },
  }), 'amount_out_of_range');
  assert.deepEqual(ok(call('billing.get_invoice', { invoiceId })), before);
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
  assert.equal(Object.hasOwn(before.face.seller, 'website'), false, 'the old face has the original letterhead shape');
  ok(call('billing.update_settings', { baseRevision: 2, requestId: 's2', prefix: 'NEW-', business: {
    name: 'Renamed Builder', website: 'builder.example.test', signerName: 'Synthetic Signer', signerTitle: 'Synthetic Role',
  } }));
  ok(call('billing.set_logo', { baseRevision: 3, requestId: 'later-logo', ...logoInput }));
  ok(call('job.update_details', { jobId: 'SYN-JOB-B1', baseRevision: 1, requestId: 'jd', siteLabel: '5 Other Street' }));
  const afterEdits = ok(call('billing.reprint_invoice', { invoiceId: 'inv-f' }));
  assert.deepEqual(afterEdits.face, before.face);
  assert.equal(afterEdits.digest, before.digest);
  const next = readyDraft(call, 'inv-new');
  const issuedAfter = ok(call('billing.issue_invoice', { invoiceId: 'inv-new', baseRevision: next, requestId: 'new-issue' }));
  assert.equal(issuedAfter.data.invoice.issue.face.seller.website, 'builder.example.test');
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
    baseRevision: before.revision, requestId: 'contract-save', business: { signerName: 'Sample Signer', signerTitle: 'Sample Role' },
  }));
  assert.deepEqual(saved.data.contract, { text: wording, signerName: 'Sample Signer', signerTitle: 'Sample Role' });
  assert.equal(saved.data.contract.text.includes('{contractAmount}'), true, 'the wording is stored as entered');
  assert.deepEqual(ok(call('billing.get_settings', {})).contract, saved.data.contract);

  const titleOnly = ok(call('billing.update_settings', {
    baseRevision: saved.revision, requestId: 'contract-title', business: { signerTitle: 'Sample Officer' },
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
    baseRevision: titleOnly.revision, requestId: 'contract-signer-long', business: { signerName: 'n'.repeat(201) },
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
  assert.deepEqual(settings.contract, { ...emptyContract, signerName: 'Sample Signer' });
  assert.equal(settings.revision, 4);
  assert.equal(settings.prefix, 'SYN-');
  assert.equal(settings.nextNumber, 7);
  assert.equal(settings.waivers.progressText, 'Synthetic progress.');
  assert.equal(settings.waivers.signerName, 'Sample Signer');
  const onDisk = JSON.parse(readFileSync(path, 'utf8')) as { settings: Record<string, unknown> };
  assert.equal(Object.hasOwn(onDisk.settings, 'contract'), false, 'reading does not rewrite the file');
});

test('business name and signer cannot match, and only business accepts signer writes', () => {
  const call = caller(freshJobs());
  const save = { baseRevision: 1, requestId: 'profile', business: {
    name: 'Sample Builder Co', website: 'builder.example.test', signerName: 'Sample Signer', signerTitle: 'Sample Role',
  } };
  const saved = ok(call('billing.update_settings', save));
  assert.equal(ok(call('billing.update_settings', save)).replayed, true);
  const current = ok(call('billing.get_settings', {}));
  assert.deepEqual(current.business, { address: '', phone: '', email: '', ...save.business });
  for (const group of ['waivers', 'contract']) {
    assert.equal(current[group].signerName, save.business.signerName);
    assert.equal(current[group].signerTitle, save.business.signerTitle);
    for (const field of ['signerName', 'signerTitle']) {
      const answer = refused(call('billing.update_settings', { baseRevision: 2, requestId: 'old-field', [group]: { [field]: 'Synthetic' } }), 'signer_moved');
      assert.equal(httpStatus(answer), 422);
      if (!answer.ok) assert.match(answer.error.message, /business\.signerName/);
    }
  }
  for (const business of [{ signerName: '   SAMPLE BUILDER co ' }, { name: '  sample signer ' }]) {
    const answer = refused(call('billing.update_settings', { baseRevision: 2, requestId: 'same-name', business }), 'signer_must_be_person');
    assert.equal(httpStatus(answer), 422);
  }
  for (const field of ['website', 'signerName', 'signerTitle']) {
    const tooLong = refused(call('billing.update_settings', { baseRevision: 2, requestId: 'long', business: { [field]: 'x'.repeat(201) } }), 'invalid_input');
    assert.equal(httpStatus(tooLong), 400);
  }
  assert.deepEqual(ok(call('billing.get_settings', {})), current);
  const cleared = ok(call('billing.update_settings', { baseRevision: saved.revision, requestId: 'clear', business: { website: '', signerName: '', signerTitle: '' } }));
  assert.deepEqual(cleared.data.business, { name: save.business.name, address: '', phone: '', email: '', website: '', signerName: '', signerTitle: '' });
});

test('the legacy waiver signer wins, the contract title fills a blank, and the displaced pair is kept on the next write', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  const path = join(jobs.directory, 'billing.json');
  const contract = { signerName: 'Other Synthetic Signer', signerTitle: 'Synthetic Manager', text: '' };
  const earlier = {
    schema: 'billing-store/v1',
    settings: {
      revision: 6, prefix: 'INV-', nextNumber: 2,
      business: { name: 'Sample Builder', address: '', phone: '', email: '' },
      waivers: { signerName: 'First Synthetic Signer', signerTitle: '', progressText: '', finalText: '' }, contract,
    },
    customers: {}, invoices: {}, requests: {}, history: [],
  };
  const original = JSON.stringify(earlier, null, 2);
  writeFileSync(path, original);
  const saved = ok(call('billing.get_settings', {}));
  assert.equal(saved.business.signerName, earlier.settings.waivers.signerName);
  assert.equal(saved.business.signerTitle, contract.signerTitle);
  assert.equal(readFileSync(path, 'utf8'), original);
  ok(call('billing.update_settings', { baseRevision: 6, requestId: 'first-write', business: { website: 'builder.example.test' } }));
  const disk = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(Object.hasOwn(disk.settings, 'contract'), false);
  assert.equal(Object.hasOwn(disk.settings, 'waivers'), false);
  assert.deepEqual(ok(call('billing.history', {})).history[0].note, {
    kind: 'legacy_contract_signer', signerName: contract.signerName, signerTitle: contract.signerTitle,
  });
  ok(call('billing.update_settings', { baseRevision: 7, requestId: 'clear-migrated', business: { signerName: '', signerTitle: '' } }));
  assert.equal(ok(call('billing.get_settings', {})).business.signerName, '');
  assert.equal(ok(call('billing.get_settings', {})).business.signerTitle, '');
  assert.equal(ok(call('billing.history', {})).history.filter((item: Result) => item.note).length, 1);
});

test('settings journals omit loaded wording and both old and new replays read the current wording store', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  const path = join(jobs.directory, 'billing.json');
  const load = (baseRevision: number, body: string) => ok(call('documents.load_wording', {
    baseRevision, requestId: `wording-${baseRevision}`,
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': { body } } },
  }));
  const firstWording = 'Synthetic paragraph at the first save.';
  const currentWording = 'Synthetic replacement wording.';
  load(1, firstWording);
  const request = { baseRevision: 1, requestId: 'signer-save', business: { signerName: 'Synthetic Signer' } };
  const first = ok(call('billing.update_settings', request));
  assert.equal(first.data.contract.text, firstWording);
  assert.equal(readFileSync(path, 'utf8').includes(firstWording), false);
  load(2, currentWording);
  const replay = ok(call('billing.update_settings', request));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.equal(replay.data.contract.text, currentWording);
  assert.equal(readFileSync(path, 'utf8').includes(currentWording), false);

  const database = JSON.parse(readFileSync(path, 'utf8'));
  database.requests[request.requestId] = {
    operation: 'billing.update_settings', payloadHash: requestHash('billing.update_settings', request, agent), subject: 'settings',
    revision: first.revision, data: { ...first.data, contract: { ...first.data.contract, text: 'Synthetic stale journal wording.' } },
  };
  const legacy = JSON.stringify(database, null, 2);
  writeFileSync(path, legacy);
  assert.equal(ok(call('billing.update_settings', request)).data.contract.text, currentWording);
  assert.equal(readFileSync(path, 'utf8'), legacy);
});

test('logo bytes are validated, read by digest, replaced and retained after removal', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  assert.equal(ok(call('billing.get_settings', {})).logo, null);
  assert.equal(httpStatus(refused(call('billing.read_logo', {}), 'logo_not_set')), 404);
  const input = { baseRevision: 1, requestId: 'upload', ...logoInput };
  for (const invalid of [
    { document: { ...input.document, mediaType: 'image/jpeg' } },
    { document: { ...input.document, mediaType: 'image/svg+xml' } },
    { document: { fileName: '../synthetic.png', mediaType: 'image/png' } },
    { documentBase64: '' },
    { documentBase64: 'broken*' },
    { documentBase64: png.subarray(0, 33).toString('base64') },
    { documentBase64: Buffer.alloc(maxLogoBytes + 1).toString('base64') },
  ]) {
    const answer = refused(call('billing.set_logo', { ...input, ...invalid }), 'logo_invalid');
    assert.equal(httpStatus(answer), 422);
    if (!answer.ok) assert.equal(answer.error.details?.reason, answer.error.message);
  }
  const saved = ok(call('billing.set_logo', input));
  const sha256 = createHash('sha256').update(png).digest('hex');
  const facts = { ...input.document, sha256, byteLength: png.length, width: 1, height: 1 };
  assert.deepEqual(saved.data.logo, facts);
  const replay = ok(call('billing.set_logo', input));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data.logo, facts);
  assert.equal(httpStatus(refused(call('billing.set_logo', { ...input, document: { ...input.document, fileName: 'other.png' } }), 'request_id_reused')), 409);
  assert.equal(httpStatus(refused(call('billing.set_logo', { ...input, requestId: 'stale-upload' }), 'stale_base_revision')), 409);
  assert.equal(httpStatus(refused(call('billing.remove_logo', { baseRevision: 1, requestId: 'stale' }), 'stale_base_revision')), 409);
  assert.deepEqual(ok(call('billing.get_settings', {})).logo, facts);
  assert.deepEqual(ok(call('billing.read_logo', {})), { document: facts, bytesBase64: input.documentBase64 });
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAMBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AH//Z', 'base64');
  const jpegSha = createHash('sha256').update(jpeg).digest('hex');
  const jpegDocument = { fileName: 'synthetic.jpg', mediaType: 'image/jpeg' };
  const replaced = ok(call('billing.set_logo', { document: jpegDocument, documentBase64: jpeg.toString('base64'), baseRevision: 2, requestId: 'replace' }));
  assert.deepEqual(replaced.data.logo, { ...jpegDocument, sha256: jpegSha, byteLength: jpeg.length, width: 3, height: 2 });
  assert.deepEqual(ok(call('billing.read_logo', {})), { document: replaced.data.logo, bytesBase64: jpeg.toString('base64') });
  const firstBlob = join(jobs.directory, 'billing-logos', sha256);
  const blob = join(jobs.directory, 'billing-logos', jpegSha);
  assert.deepEqual(readFileSync(firstBlob), png);
  assert.deepEqual(readFileSync(blob), jpeg);
  writeFileSync(blob, Buffer.alloc(jpeg.length));
  assert.equal(httpStatus(refused(call('billing.read_logo', {}), 'logo_digest_mismatch')), 503);
  writeFileSync(blob, jpeg);
  const removal = { baseRevision: 3, requestId: 'remove-logo' };
  assert.equal(ok(call('billing.remove_logo', removal)).data.logo, null);
  assert.equal(ok(call('billing.remove_logo', removal)).replayed, true);
  assert.equal(httpStatus(refused(call('billing.read_logo', {}), 'logo_not_set')), 404);
  assert.deepEqual(readFileSync(blob), jpeg);
});


test('create invoice customer saves both records once after a lost answer, including every optional field', async () => {
  const call = caller(freshJobs(), person);
  const invoiceId = 'inv-compound';
  ok(call('billing.create_invoice', { invoiceId, requestId: 'new-compound' }));
  const fields = { name: 'Synthetic Customer', phone: '555-0102', email: 'customer@example.invalid', billingAddress: '2 Sample Ave' };
  const opening: CustomerState = { target: { invoiceId, baseRevision: 1 }, draft: fields, phase: { kind: 'editing' } };
  const sending = transitionCustomer(opening, { type: 'submit', requestId: 'compound' });
  const request = customerWrite(opening, sending)!;
  const readInvoice = () => ok(call('billing.get_invoice', { invoiceId })).invoice;
  let firstAnswer: unknown;
  let attempts = 0;
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(url, '/api/operations/billing.create_invoice_customer');
    const answer = call('billing.create_invoice_customer', JSON.parse(String(init?.body)).input);
    if (++attempts === 1) {
      firstAnswer = ok(answer).data;
      throw new TypeError('Lost response after commit');
    }
    return Response.json(answer);
  };
  const lost = transitionCustomer(sending, { type: 'answer', answer: await sendCustomerRequest(request, fetcher) });
  assert.equal(lost.phase.kind, 'unconfirmed');
  const retry = customerWrite(lost, transitionCustomer(lost, { type: 'retry' }))!;
  const replay = await sendCustomerRequest(retry, fetcher);
  assert.ok(replay.ok);
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 2);
  assert.deepEqual(replay.data, firstAnswer);
  const { customer } = replay.data;
  assert.deepEqual(customer, { customerId: customer.customerId, revision: 1, ...fields });
  assert.equal(readInvoice().draft.customerId, customer.customerId);
  assert.equal(readInvoice().revision, 2);
  assert.deepEqual(ok(call('billing.list_customers', {})).customers, [customer]);
  const entries = ok(call('billing.history', {})).history.filter((entry: Result) => entry.requestId === 'compound');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].subject, `invoice:${invoiceId}`);
  assert.equal(entries[0].relatedSubject, `customer:${customer.customerId}`);
  refused(call('billing.create_invoice_customer', { ...JSON.parse(request.body).input, phone: '555-0103' }), 'request_id_reused');
  assert.equal(readInvoice().revision, 2);
});

test('blank names, stale drafts, issued invoices and void invoices leave the Billing file identical', () => {
  const jobs = freshJobs();
  const call = caller(jobs);
  const invoiceId = 'inv-refused';
  const baseRevision = readyDraft(call, invoiceId);
  const file = () => readFileSync(join(jobs.directory, 'billing.json'));
  function unchanged(name: string, input: Record<string, unknown>, code: string) {
    const before = file();
    const result = refused(call(name, input), code);
    assert.deepEqual(file(), before);
    return result;
  }
  for (const [op, target] of [['billing.create_customer', {}], ['billing.create_invoice_customer', { invoiceId, baseRevision }]] as const) {
    const result = unchanged(op, { ...target, requestId: 'blank', name: '   ' }, 'invalid_input');
    assert.ok(!result.ok);
    assert.equal(result.error.details?.field, 'name');
  }
  const create = { invoiceId, baseRevision: baseRevision - 1, requestId: 'refused', name: 'Synthetic Unassigned' };
  unchanged('billing.create_invoice_customer', create, 'stale_base_revision');
  const issued = ok(call('billing.issue_invoice', { invoiceId, baseRevision, requestId: 'issue', issueDate: '2026-11-30' }));
  unchanged('billing.create_invoice_customer', { ...create, baseRevision: issued.revision }, 'invoice_not_draft');
  const voided = ok(call('billing.void_invoice', { invoiceId, baseRevision: issued.revision, requestId: 'void', reason: 'Synthetic correction' }));
  unchanged('billing.create_invoice_customer', { ...create, baseRevision: voided.revision }, 'invoice_not_draft');
});

// ---------------------------------------------------------------------------------------------------------------
// A billing.json replacement that Windows still holds after the store's bounded retry

/** Count renames onto `destination()`; `decide` names the code to fail with, or null. */
function heldRename(t: TestContext, destination: () => string, decide: (attempt: number) => string | null) {
  const realRename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === destination()) {
      attempts += 1;
      const code = decide(attempts);
      if (code) throw Object.assign(new Error(`synthetic ${code} replacing a Billing file`), { code, syscall: 'rename' });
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

function savedLedger(jobs: JobStore) {
  const bytes = readFileSync(join(jobs.directory, 'billing.json'));
  const database = JSON.parse(bytes.toString('utf8')) as { settings: { revision: number }; customers: Record<string, unknown>; requests: Record<string, unknown>; history: { requestId: string }[] };
  return { bytes, settingsRevision: database.settings.revision, customers: Object.keys(database.customers).sort(), receipts: Object.keys(database.requests).sort(), history: database.history.map(({ requestId }) => requestId) };
}

const billingSaveBusyText = 'The change could not be saved because the Billing file is in use by another program. Nothing was saved. Try again.';

function assertBillingSaveBusy(answer: OperationAnswer, jobs: JobStore) {
  assert.ok(!answer.ok, JSON.stringify(answer));
  assert.deepEqual([answer.error.code, httpStatus(answer), answer.error.details, answer.error.message], ['billing_save_busy', 423, undefined, billingSaveBusyText]);
  const wire = JSON.stringify(answer);
  assert.equal(wire.includes(JSON.stringify(jobs.directory).slice(1, -1)) || wire.includes('synthetic'), false, 'no local path or rename error');
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`a Billing write held by ${code} on every attempt answers 423 billing_save_busy, saves nothing, then the same request saves once and replays`, (t) => {
    const jobs = freshJobs();
    const call = caller(jobs);
    ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seed', business: { name: 'Synthetic Builder' } }));
    const before = savedLedger(jobs);
    let held = true;
    const ledger = heldRename(t, () => join(jobs.directory, 'billing.json'), () => (held ? code : null));
    const settings = { baseRevision: before.settingsRevision, requestId: 'held-settings', business: { name: 'Synthetic Held Builder' } };
    const customer = { requestId: 'held-customer', customerId: 'cus-held', name: 'Synthetic Held Customer' };

    assertBillingSaveBusy(call('billing.update_settings', settings), jobs);
    assertBillingSaveBusy(call('billing.create_customer', customer), jobs);
    assert.equal(ledger.attempts(), 10, 'five bounded attempts for each write');
    // The previous billing.json bytes, settings revision, customers, receipts and history are unchanged.
    assert.deepEqual(savedLedger(jobs), before);
    assert.deepEqual(fs.readdirSync(jobs.directory).filter((name) => /^billing\.json\.[0-9a-f-]{36}\.tmp$/.test(name) || name.startsWith('.staging-billing+')), [],
      'each refused save removed its own stage, since Windows allowed it');
    // Validation, stale and reused-request refusals keep their answers without a save attempt.
    refused(call('billing.update_settings', { ...settings, requestId: 'held-bad', prefix: 'SYN 1' }), 'prefix_invalid');
    refused(call('billing.update_settings', { ...settings, requestId: 'held-stale', baseRevision: before.settingsRevision - 1 }), 'stale_base_revision');
    refused(call('billing.update_settings', { ...settings, requestId: 'seed' }), 'request_id_reused');
    assert.equal(ledger.attempts(), 10);

    held = false;
    const saved = ok(call('billing.update_settings', settings));
    assert.deepEqual([saved.revision, saved.replayed], [before.settingsRevision + 1, false]);
    assert.equal(ok(call('billing.update_settings', settings)).replayed, true);
    const created = ok(call('billing.create_customer', customer));
    assert.equal(created.replayed, false);
    assert.equal(ok(call('billing.create_customer', customer)).replayed, true);
    assert.equal(ledger.attempts(), 12, 'one save per commit, none per replay');
    const after = savedLedger(jobs);
    assert.deepEqual([after.history, after.customers], [['seed', 'held-settings', 'held-customer'], ['cus-held']]);
  });
}

test('a Billing write held briefly is waited out and saves one revision', (t) => {
  const jobs = freshJobs();
  const call = caller(jobs);
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seed', business: { name: 'Synthetic Builder' } }));
  const ledger = heldRename(t, () => join(jobs.directory, 'billing.json'), (attempt) => (attempt <= 2 ? 'EPERM' : null));
  const saved = ok(call('billing.update_settings', { baseRevision: 2, requestId: 'brief', business: { name: 'Synthetic Brief Builder' } }));
  assert.deepEqual([saved.revision, ledger.attempts()], [3, 3]);
  assert.deepEqual(savedLedger(jobs).history, ['seed', 'brief']);
});

test('another Billing rename error and a held stage write keep their own errors, with nothing saved', (t) => {
  const jobs = freshJobs();
  const call = caller(jobs);
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seed', business: { name: 'Synthetic Builder' } }));
  const before = savedLedger(jobs);
  let mode: 'eio' | 'stage' = 'eio';
  const ledger = heldRename(t, () => join(jobs.directory, 'billing.json'), () => (mode === 'eio' ? 'EIO' : null));
  assert.throws(() => call('billing.update_settings', { baseRevision: 2, requestId: 'eio', business: { name: 'Synthetic EIO' } }),
    (error) => (error as NodeJS.ErrnoException).code === 'EIO' && (error as Error).message === 'synthetic EIO replacing a Billing file');
  assert.equal(ledger.attempts(), 1);
  mode = 'stage';
  const realOpen = fs.openSync;
  const stageError = Object.assign(new Error('synthetic EBUSY writing the Billing stage'), { code: 'EBUSY', syscall: 'open' });
  // Each save creates its own stage `billing.json.<uuid>.tmp`; refuse creating it.
  const stub = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (/^billing\.json\.[0-9a-f-]{36}\.tmp$/.test(String(args[0]).split(/[\\/]/).pop()!)) throw stageError;
    return realOpen(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(() => call('billing.update_settings', { baseRevision: 2, requestId: 'stage', business: { name: 'Synthetic Stage' } }), (error) => error === stageError);
  assert.equal(ledger.attempts(), 1);
  assert.deepEqual(savedLedger(jobs), before);
});

test('the logo stays its own publication: a held logo rename is logo_save_busy, and a held ledger after the logo is billing_save_busy', (t) => {
  const jobs = freshJobs();
  const call = caller(jobs);
  const logoSha = createHash('sha256').update(png).digest('hex');
  const logoPath = join(jobs.directory, 'billing-logos', logoSha);
  let target: 'logo' | 'ledger' | 'none' = 'logo';
  heldRename(t, () => (target === 'logo' ? logoPath : join(jobs.directory, 'billing.json')), () => (target === 'none' ? null : 'EBUSY'));
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seed', business: { name: 'Synthetic Builder' } }));
  const before = savedLedger(jobs);
  // The logo publication is held: it keeps its own answer (its refusal and cleanup are separate work), nothing saved.
  let logoAnswer: OperationAnswer | undefined;
  try {
    logoAnswer = call('billing.set_logo', { baseRevision: 2, requestId: 'logo-held', ...logoInput });
  } catch {
    logoAnswer = undefined;
  }
  assert.ok(logoAnswer && !logoAnswer.ok);
  if (logoAnswer && !logoAnswer.ok) assert.deepEqual([logoAnswer.error.code, httpStatus(logoAnswer)], ['logo_save_busy', 423], 'the logo publication answers for itself, not as a ledger save');
  assert.deepEqual(savedLedger(jobs), before);
  // The logo publishes, then the ledger save is held: the retryable refusal; the content-addressed logo is unreferenced.
  target = 'ledger';
  const setLogo = { baseRevision: 2, requestId: 'logo-ledger-held', ...logoInput };
  assertBillingSaveBusy(call('billing.set_logo', setLogo), jobs);
  assert.ok(existsSync(logoPath));
  assert.deepEqual(savedLedger(jobs), before);
  // The same request after release commits once, reusing the stored logo, and then replays.
  target = 'none';
  const saved = ok(call('billing.set_logo', setLogo));
  assert.deepEqual([saved.revision, saved.replayed], [3, false]);
  assert.equal(ok(call('billing.set_logo', setLogo)).replayed, true);
  assert.equal(ok(call('billing.get_settings', {})).logo?.sha256, logoSha);
});
