import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyFace } from '../src/billing/engine.ts';
import type { InvoiceFace } from '../src/billing/model.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import issuedBeforeLineTax from '../src/draws/issued-before-tax.fixture.json' with { type: 'json' };
import type { DrawBook, DrawPacketSnapshot } from '../src/draws/model.ts';
import { verifyPacket } from '../src/draws/packet.ts';
import { buildPacket, estimatePacketDigest } from '../src/jobs/packet.ts';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import { starterTemplate } from '../src/estimate/templates.ts';
import { estimateRows, readEstimateDraft } from '../src/estimate/model.ts';
import { estimateSheetRows } from '../src/ui/estimate-sheet.ts';
import { jobMoney } from '../src/ui/job-facts.ts';
import { billingStoreFor } from './billing-store.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation } from './operations.ts';

test('the worked taxable estimate carries $1,899.00 into Draws and issues a $949.50 invoice', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-inclusive-'));
  try {
    const store = createJobStore(directory);
    const jobId = 'synthetic-estimate-inclusive';
    const call = (name: string, fields: Record<string, unknown> = {}) => runOperation(store, name,
      name.startsWith('billing.') ? fields : { jobId, ...fields }, { kind: 'agent' });
    const ok = (name: string, fields?: Record<string, unknown>) => {
      const answer = call(name, fields);
      if (!answer.ok) assert.fail(`${answer.error.code}: ${answer.error.message}`);
      return answer.result;
    };
    ok('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' });
    ok('estimate.start', { baseRevision: 1, requestId: 'start' });
    const saved = store.readJob(jobId)!;
    const draft = readEstimateDraft(saved.snapshot.draft!);
    const workingDraft = { ...draft, defaultMarkupBps: 2000, taxRateBps: 825,
      lines: draft.lines.slice(0, 2).map((line, index) => ({ ...line, quantityThousandths: 1000,
        unitCostCents: index === 0 ? 100_000 : 50_000, markupBps: null, taxable: index === 0 })),
    };
    const snapshot: JobSnapshot = { ...saved.snapshot, draft: workingDraft };
    store.apply(jobId, { baseRevision: 2, opId: 'example', contentHash: 'worked-example' }, () => snapshot);
    const working = buildPacket(snapshot, 3, starterTemplate);
    assert.deepEqual(working.lines.map(({ id, chargeCents, taxCents, totalCents }) => [id, chargeCents, taxCents, totalCents]), [
      ['materials', 120_000, 9_900, 129_900], ['carpet', 60_000, 0, 60_000],
    ]);
    const amounts = { costCents: 150_000, afterMarkupCents: 180_000, taxCents: 9_900, totalCents: 189_900 };
    assert.deepEqual(working.amounts, amounts);
    assert.equal(working.contractorChargeCents, 189_900);
    const read = ok('estimate.read') as { amounts: unknown };
    assert.deepEqual(read.amounts, amounts);
    const sheetTotal = estimateSheetRows(estimateRows(starterTemplate, workingDraft), workingDraft).find((row) => row.kind === 'total');
    assert.equal(sheetTotal?.totalCents, 189_900);
    const jobEstimate = jobMoney(snapshot, { kind: 'prospect' }, 'prospect');
    assert.deepEqual(jobEstimate, { kind: 'estimate', cents: sheetTotal.totalCents, partial: false });
    const { book, revision } = ok('estimate.accept', { estimateRevision: 3, requestId: 'accept' }) as { book: DrawBook; revision: number };
    const jobContract = jobMoney(snapshot, { kind: 'accepted', state: { book, revision, invoices: {} }, source: 'server' }, 'accepted');
    assert.equal(jobContract.kind === 'contract' && jobContract.summary?.contractCents, sheetTotal.totalCents);
    assert.equal(book.amountsIncludeTax, true);
    assert.equal(book.taxRateBps, 825);
    assert.deepEqual(book.lines.map(({ lineId, approvedCents }) => [lineId, approvedCents]), [['materials', 129_900], ['carpet', 60_000]]);
    const { packet } = ok('preview.read') as { packet: typeof working };
    assert.deepEqual(packet.amounts, amounts);
    assert.deepEqual(packet.lines, working.lines);
    assert.equal(packet.contractorChargeCents, 189_900);
    assert.equal(packet.digest, estimatePacketDigest(packet));
    assert.deepEqual((ok('estimate.lock_status') as { packet: typeof packet }).packet, packet);
    const { data } = ok('draws.get_book') as { data: { summary: { contractCents: number } } };
    assert.equal(data.summary.contractCents, 189_900);
    let baseRevision = revision;
    const write = (name: string, requestId: string, fields: Record<string, unknown>) => {
      const answer = ok(name, { baseRevision, requestId, ...fields }) as { revision: number; invoice?: { invoiceId: string } };
      baseRevision = answer.revision;
      return answer;
    };
    write('contract.record_signed', 'sign', { signedBy: 'Synthetic Customer', signedOn: '2020-01-01' });
    const drawId = 'worked-draw';
    write('draws.create_draft', 'draft', { drawId });
    for (const lineId of ['materials', 'carpet']) {
      write('draws.apply_percent_complete', `half-${lineId}`, { drawId, lineId, percentCompleteBps: 5000 });
    }
    const { invoice } = write('draws.issue_draw', 'issue', { drawId });
    assert.ok(invoice);
    const { data: drawPacket } = ok('draws.reprint_packet', { drawId }) as { data: DrawPacketSnapshot };
    assert.equal(verifyPacket(drawPacket), true);
    assert.deepEqual(drawPacket.groups.flatMap(({ lines }) => lines.map(({ approvedCents, priorCents, currentCents, remainingCents }) =>
      [approvedCents, priorCents, currentCents, remainingCents])), [[129_900, 0, 64_950, 64_950], [60_000, 0, 30_000, 30_000]]);
    assert.deepEqual([drawPacket.totals.contractCents, drawPacket.totals.priorBilledCents, drawPacket.totals.balanceCents], [189_900, 0, 94_950]);
    const { face, digest } = ok('billing.reprint_invoice', { invoiceId: invoice.invoiceId }) as { face: InvoiceFace; digest: string };
    assert.equal(verifyFace(face, digest), true);
    assert.deepEqual(face.packet, drawPacket);
    assert.deepEqual(face.lines.map(({ amountCents, taxable }) => [amountCents, taxable ?? false]), [[60_000, true], [30_000, false]]);
    assert.deepEqual([face.subtotalCents, drawPacket.totals.taxableCents, face.taxCents, face.totalCents], [90_000, 60_000, 4_950, 94_950]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('reissue uses the newly accepted Tax choices and rate while preserving the voided papers', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-reissue-tax-'));
  try {
    const store = createJobStore(directory);
    const jobId = 'synthetic-reissue-tax';
    const ok = (name: string, fields: Record<string, unknown>) => {
      const answer = runOperation(store, name, name.startsWith('billing.') ? fields : { jobId, ...fields }, { kind: 'person' });
      if (!answer.ok) assert.fail(`${answer.error.code}: ${answer.error.message}`);
      return answer.result as { revision: number; invoice?: { invoiceId: string } };
    };
    const reprint = (invoiceId: string) => ok('billing.reprint_invoice', { invoiceId }) as unknown as {
      face: InvoiceFace; digest: string; status: string; replacedByInvoiceId: string | null;
    };
    ok('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' });
    let { revision: estimateRevision } = ok('estimate.start', { baseRevision: 1, requestId: 'start' });
    const edit = (op: string, requestId: string, fields: Record<string, unknown>) => {
      ({ revision: estimateRevision } = ok(`estimate.${op}`, { baseRevision: estimateRevision, requestId, ...fields }));
    };
    edit('set_quantity', 'doors', { lineId: 'exterior-doors', quantity: 3 });
    edit('set_taxable', 'initial-ticks', { lineIds: ['materials', 'exterior-doors'], taxable: true });
    edit('set_tax_rate', 'initial-rate', { taxRateBps: 825 });
    let { revision } = ok('estimate.accept', { estimateRevision, requestId: 'accept' });
    const write = (name: string, requestId: string, fields: Record<string, unknown>) => {
      const answer = ok(name, { baseRevision: revision, requestId, ...fields });
      revision = answer.revision;
      return answer;
    };
    const signing = { signedBy: 'Synthetic Customer', signedOn: '2020-01-01' };
    const drawId = 'progress';
    write('contract.record_signed', 'sign', signing);
    write('draws.create_draft', 'draft', { drawId });
    write('draws.set_line_amount', 'amount-materials', { drawId, lineId: 'materials', currentCents: 10_825 });
    write('draws.set_line_amount', 'amount-doors', { drawId, lineId: 'exterior-doors', currentCents: 11_000 });
    const { invoice: original } = write('draws.issue_draw', 'issue', { drawId });
    assert.ok(original);
    const issued = reprint(original.invoiceId);
    const packet = issued.face.packet;
    assert.ok(packet);
    assert.equal(verifyPacket(packet), true);
    assert.equal(verifyFace(issued.face, issued.digest), true);
    assert.deepEqual([issued.face.taxRateBps, issued.face.subtotalCents, issued.face.taxCents, issued.face.totalCents], [825, 20_162, 1_663, 21_825]);
    assert.deepEqual(issued.face.lines.map(({ lineId, taxable }) => [lineId, taxable]), [['materials', true], ['exterior-doors', true]]);

    ok('billing.void_invoice', { invoiceId: original.invoiceId, baseRevision: 1, requestId: 'void', reason: 'Synthetic tax correction' });
    write('estimate.unlock', 'unlock', { reason: 'Synthetic tax correction' });
    edit('set_taxable', 'change-tick', { lineIds: ['materials'], taxable: false });
    edit('set_tax_rate', 'change-rate', { taxRateBps: 1000 });
    ({ revision } = ok('estimate.accept', { estimateRevision, requestId: 'reaccept' }));
    write('contract.record_signed', 'sign-reaccepted', signing);
    write('draws.reopen_draw', 'reopen', { drawId });
    const { invoice: replacement } = write('draws.issue_draw', 'reissue', { drawId });
    assert.ok(replacement);
    const reissued = reprint(replacement.invoiceId).face;
    assert.equal(reissued.replacesNumber, issued.face.number);
    assert.deepEqual(reissued.lines.map(({ amountCents, taxable }) => [amountCents, taxable ?? false]), [[10_825, false], [10_000, true]]);
    assert.deepEqual([reissued.taxRateBps, reissued.subtotalCents, reissued.taxCents, reissued.totalCents], [1000, 20_825, 1_000, 21_825]);

    const archived = reprint(original.invoiceId);
    assert.equal(archived.status, 'void');
    assert.equal(archived.replacedByInvoiceId, replacement.invoiceId);
    assert.equal(archived.digest, issued.digest);
    assert.deepEqual(archived.face, issued.face);
    assert.deepEqual(archived.face.packet, packet);
    assert.equal(verifyFace(archived.face, issued.digest), true);
    assert.equal(verifyPacket(archived.face.packet!), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a saved pre-inclusive book protects its issued Draw and can issue again after reacceptance', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-reaccept-inclusive-'));
  try {
    const store = createJobStore(directory);
    const face = issuedBeforeLineTax.face as InvoiceFace;
    const originalPacket = face.packet;
    assert.ok(originalPacket);
    const { digest } = issuedBeforeLineTax;
    const { jobId, drawId, chargeId, issuedAt, issueDate, drawNumber } = originalPacket;
    const oldBook = syntheticDrawBook(825);
    const call = (name: string, fields: Record<string, unknown>) => runOperation(store, name,
      name.startsWith('billing.') ? fields : { jobId, ...fields }, { kind: 'person' });
    const ok = (name: string, fields: Record<string, unknown> = {}) => {
      const answer = call(name, fields);
      if (!answer.ok) assert.fail(`${answer.error.code}: ${answer.error.message}`);
      return answer.result as { revision: number; data: unknown; invoice?: { invoiceId: string } };
    };
    ok('job.create', { customerName: originalPacket.customerLabel, siteLabel: originalPacket.jobLabel });
    ok('estimate.start', { baseRevision: 1, requestId: 'start' });
    const { snapshot } = store.readJob(jobId)!;
    const draft = readEstimateDraft(snapshot.draft!);
    const items = oldBook.categories.map(({ categoryId, name }) => ({ itemId: `item-${categoryId}`, categoryId, code: '', name }));
    const lines = oldBook.lines.map(({ lineId, categoryId, label, approvedCents }) => ({
      ...draft.lines[0]!, lineId, categoryId, itemId: `item-${categoryId}`, name: label,
      quantityThousandths: 1000, unitCostCents: approvedCents, markupBps: 0, taxable: true,
    }));
    store.apply(jobId, { baseRevision: 2, opId: 'legacy-estimate', contentHash: 'legacy-estimate' }, () => ({
      ...snapshot, draft: { ...draft, taxRateBps: 825, categories: oldBook.categories.map((category) => ({ ...category, code: '' })), items, lines },
    }));
    const accepted = ok('estimate.accept', { estimateRevision: 3, requestId: 'accept', contingencyCents: oldBook.contingency.fundedCents });
    const signing = ok('contract.record_signed', { baseRevision: accepted.revision, requestId: 'sign', signedBy: 'Sample Customer', signedOn: '2020-01-01' });
    const actor = { kind: 'person' } as const;
    const invoiceId = 'archived-invoice';
    const issued = {
      drawId, status: 'issued' as const, contingencyRows: originalPacket.contingency.rows,
      entries: originalPacket.groups.flatMap(({ lines: group }) => group.map(({ lineId, currentCents }) => ({ lineId, currentCents, percentCompleteBps: null }))),
      issue: { drawNumber, chargeId, invoiceId, issuedAt, actor, requestId: 'archived-issue', snapshot: originalPacket },
    };
    const draws = drawsStoreFor(store);
    const archived = draws.apply(jobId, { baseRevision: signing.revision, requestId: 'archived-draw', contentHash: 'archived-draw',
      meta: { actor, operation: 'fixture', at: issuedAt } }, (book) => ({
      book: { ...book, amountsIncludeTax: undefined, lines: book.lines.map((line, index) => ({ ...line, approvedCents: oldBook.lines[index]!.approvedCents })), draws: [issued] }, data: null,
    }));
    assert.equal(archived.status, 'accepted');
    const billing = billingStoreFor(store);
    billing.write({ requestId: 'archived-invoice', contentHash: 'archived-invoice', meta: { actor, operation: 'fixture', at: issuedAt } }, (database) => {
      database.invoices[invoiceId] = {
        invoiceId, kind: 'draw', revision: 1, status: 'issued', number: face.number, sequence: 102,
        draft: { customerId: face.billTo.customerId, jobId, lines: face.lines, taxRateBps: face.taxRateBps, memo: face.memo },
        issue: { issuedAt, issueDate, actor, requestId: issued.issue.requestId, face, digest },
        void: null, replacesInvoiceId: null, replacedByInvoiceId: null, source: { jobId, drawId, drawNumber },
      };
      return { subject: `invoice:${invoiceId}`, revision: 1, data: null };
    });
    const oldPrints = () => {
      const packet = ok('draws.reprint_packet', { drawId }).data as DrawPacketSnapshot;
      const invoice = ok('billing.reprint_invoice', { invoiceId }) as unknown as { face: InvoiceFace; digest: string };
      assert.equal(verifyPacket(packet), true);
      assert.equal(verifyFace(invoice.face, invoice.digest), true);
      assert.deepEqual([packet, invoice.face, invoice.digest], [originalPacket, face, digest]);
    };
    oldPrints();
    assert.equal(draws.read(jobId)?.book.amountsIncludeTax, undefined);
    assert.equal(draws.read(jobId)?.book.lines[0]?.approvedCents, 1_000_000);
    const nextId = 'new-draw';
    let { revision } = ok('draws.create_draft', { baseRevision: archived.revision, requestId: 'draft', drawId: nextId });
    ({ revision } = ok('draws.set_line_amount', { baseRevision: revision, requestId: 'amount', drawId: nextId, lineId: 'ln-foundation', currentCents: 10_000 }));
    const refused = call('draws.issue_draw', { baseRevision: revision, requestId: 'old-issue', drawId: nextId });
    assert.equal(httpStatus(refused), 422);
    assert.ok(!refused.ok);
    assert.equal(refused.error.code, 'estimate_tax_inclusive_required');
    assert.equal(draws.read(jobId)?.revision, revision);
    ok('estimate.unlock', { baseRevision: revision, requestId: 'unlock', reason: 'Update the synthetic billable amounts' });
    ({ revision } = ok('estimate.accept', { estimateRevision: 3, requestId: 'reaccept' }));
    const upgraded = draws.read(jobId)?.book;
    assert.equal(upgraded?.amountsIncludeTax, true);
    assert.equal(upgraded?.lines[0]?.approvedCents, 1_082_500);
    assert.deepEqual(upgraded?.draws[0], issued);
    const next = ok('draws.issue_draw', { baseRevision: revision, requestId: 'new-issue', drawId: nextId });
    assert.ok(next.invoice);
    const nextPacket = ok('draws.reprint_packet', { drawId: nextId }).data as DrawPacketSnapshot;
    assert.equal(nextPacket.amountsIncludeTax, true);
    assert.equal(nextPacket.groups[0]?.lines[0]?.priorCents, 649_500);
    assert.deepEqual([nextPacket.totals.subtotalCents, nextPacket.totals.taxCents, nextPacket.totals.customerChargeCents], [9_238, 762, 10_000]);
    oldPrints();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('accept distinguishes a missing rate, chosen zero and an all-exempt estimate', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-tax-required-'));
  try {
    const store = createJobStore(directory);
    for (const taxable of [true, false]) {
      const jobId = taxable ? 'synthetic-taxable' : 'synthetic-exempt';
      const call = (name: string, fields: Record<string, unknown> = {}) => runOperation(store, name, { jobId, ...fields }, { kind: 'agent' });
      assert.ok(call('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' }).ok);
      assert.ok(call('estimate.start', { baseRevision: 1, requestId: 'start' }).ok);
      const { snapshot } = store.readJob(jobId)!;
      const draft = readEstimateDraft(snapshot.draft!);
      const priced = { ...draft.lines[0]!, taxable };
      store.apply(jobId, { baseRevision: 2, opId: 'example', contentHash: 'rate-example' }, () => ({
        ...snapshot,
        draft: { ...draft, items: draft.items.filter(({ itemId }) => itemId === priced.itemId), lines: [priced] },
      }));
      const input = { estimateRevision: 3, requestId: 'accept' };
      const first = call('estimate.accept', input);
      if (taxable) {
        assert.equal(httpStatus(first), 422);
        assert.ok(!first.ok);
        assert.equal(first.error.code, 'tax_rate_missing');
        assert.equal(store.readJob(jobId)?.revision, 3);
        const book = call('draws.get_book');
        assert.ok(!book.ok);
        assert.equal(book.error.code, 'estimate_not_accepted');
        assert.ok(call('estimate.set_tax_rate', { baseRevision: 3, requestId: 'zero', taxRateBps: 0 }).ok);
        assert.ok(call('estimate.accept', { ...input, estimateRevision: 4 }).ok);
      } else {
        assert.ok(first.ok);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
