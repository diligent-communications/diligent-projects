import assert from 'node:assert/strict';
import { billingStoreFor } from '../server/billing-store.ts';
import { drawsStoreFor } from '../server/draws-store.ts';
import type { JobStore } from '../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../server/operations.ts';
import type { ProgressWaiverFacts, ProgressWaiverOffer } from '../src/documents/progress-waiver-paper.ts';

export const fixtureActor = { kind: 'agent', label: 'Synthetic waiver fixture' } as const;
export const fixtureDay = '2026-12-04';
export const fixtureClock = () => fixtureDay + 'T20:00:00.000Z';
export const fixtureJobId = 'SYN-WAIVER';
export const fixtureFacts: ProgressWaiverFacts = {
  amountCents: 12500, payer: 'Example Payer ZZ', propertyOwner: 'Example Property Owner ZZ',
  claimant: 'Example Builder ZZ', signer: 'Example Agent ZZ', signerTitle: 'Authorized representative',
  projectName: 'Example Workshop ZZ', projectAddress: '125 Sample Lane', throughDate: '2026-11-30', executionDate: fixtureDay,
};

export function waiverResult<T = { revision: number }>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(answer.operation + ' refused ' + answer.error.code + ': ' + answer.error.message);
  return answer.result as T;
}

export function setWaiverFixtureWording(store: JobStore, state: 'ready' | 'sample', label = 'A') {
  const billing = billingStoreFor(store);
  return waiverResult(runOperation(store, 'documents.load_wording', {
    baseRevision: billing.wording.read(fixtureClock()).revision, requestId: 'synthetic-waiver-' + label + state,
    pack: { schema: 'wording-pack/v1', source: 'Synthetic test fixture', sample: state === 'sample', papers: {
      'waiver.unconditional_progress': { title: 'SYNTHETIC LAYOUT SAMPLE', body: '[BODY SLOT ' + label + '] {customer} · {amount} · {throughDate}' },
    } },
  }, fixtureActor, fixtureClock, () => fixtureDay));
}

export function buildWaiverFixture(store: JobStore, { readComposite = true } = {}) {
  const raw = (name: string, input: Record<string, unknown>, owner = true) =>
    runOperation(store, name, input, fixtureActor, fixtureClock, () => fixtureDay, owner);
  const call = <T = { revision: number }>(name: string, input: Record<string, unknown>) => waiverResult<T>(raw(name, input));
  const jobId = fixtureJobId;
  call('documents.load_wording', { baseRevision: 1, requestId: 'conditional-synthetic',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic test fixture', papers: {
      'waiver.conditional_progress': { body: '[CONDITIONAL PROGRESS FIXTURE]' },
      'waiver.conditional_final': { body: '[CONDITIONAL FINAL FIXTURE]' },
    } } });
  call('billing.update_settings', { baseRevision: 1, requestId: 'business', business: {
    name: fixtureFacts.claimant, signerName: fixtureFacts.signer, signerTitle: fixtureFacts.signerTitle,
  } });
  call('billing.create_customer', { customerId: 'synthetic-billed-to', requestId: 'customer', name: 'Example Bill To ZZ' });
  call('job.create', { jobId, customerName: 'Example Job Customer ZZ', siteLabel: fixtureFacts.projectAddress });
  let revision = call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }).revision;
  for (const row of call<{ rows: { kind: string; lineId: string; projection: { quantityStatus: string } }[] }>('estimate.read', { jobId }).rows) {
    if (row.kind === 'line' && row.projection.quantityStatus === 'missing') {
      revision = call('estimate.set_quantity', { jobId, baseRevision: revision, requestId: 'qty-' + row.lineId, lineId: row.lineId, quantity: 10 }).revision;
    }
  }
  call('estimate.set_tax_rate', { jobId, baseRevision: revision, requestId: 'tax', taxRateBps: 0 });
  const accepted = call<{ book: { lines: { lineId: string; approvedCents: number }[] } }>('estimate.accept', { jobId, requestId: 'accept' });
  const line = accepted.book.lines.find((line) => line.approvedCents >= 37500);
  assert.ok(line);
  call('contract.record_signed', { jobId, baseRevision: 1, requestId: 'record-synthetic-signing',
    signedBy: 'Example Signing Customer ZZ', signedOn: fixtureDay });

  function issue(drawId: string, amountCents = 12500, final = false) {
    let revision = drawsStoreFor(store).read(jobId)!.revision;
    function edit(operation: string, input: Record<string, unknown> = {}) {
      revision = call('draws.' + operation, { jobId, drawId, baseRevision: revision, requestId: drawId + '-' + operation, ...input }).revision;
    }
    edit('create_draft');
    if (final) edit('mark_draw_final', { final: true });
    if (amountCents > 0) edit('set_line_amount', { lineId: line!.lineId, currentCents: amountCents });
    edit('issue_draw', { billToCustomerId: 'synthetic-billed-to' });
    const invoiceId = drawsStoreFor(store).read(jobId)!.book.draws.find((draw) => draw.drawId === drawId)!.issue?.invoiceId;
    assert.ok(invoiceId);
    // Finish the ordinary invoice-paper publication before offering it as a source.
    if (readComposite) call('paper.invoice', { invoiceId });
    return invoiceId;
  }

  const drawId = 'synthetic-progress';
  const invoiceId = issue(drawId);
  function offer() { return call<ProgressWaiverOffer>('paper.progress_waiver', { invoiceId, offer: true }); }
  function confirm(offer: ProgressWaiverOffer, requestId = 'confirm-synthetic') {
    return { ...offer.selection, ...fixtureFacts, confirmedPaid: true, wordingSha256: offer.wording.sha256 ?? '0'.repeat(64), requestId };
  }
  return { raw, call, issue, offer, confirm, jobId, drawId, invoiceId };
}
