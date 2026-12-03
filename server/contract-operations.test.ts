import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { contractOpensBilling, readContract, recordContractSigning } from '../src/draws/contract.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { localBusinessDate, type Draw } from '../src/draws/model.ts';
import { estimatePacketDigest, type Packet } from '../src/jobs/packet.ts';
import { putItem, readEstimateDraft, setQuantity } from '../src/estimate/model.ts';
import { setProposalOverview } from '../src/estimate/proposal.ts';
import { snapshotDifferences, type JobSnapshot } from '../src/jobs/revision.ts';
import type { ScheduleDocument } from '../src/schedule/model.ts';
import { jobMoney } from '../src/ui/job-facts.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { httpStatus, OperationFailure, runOperation, saveAppSnapshot, type OperationAnswer } from './operations.ts';

const actor = { kind: 'agent' } as const;
const now = '2026-12-01T19:00:00.000Z';
const historical = JSON.parse(readFileSync(new URL('../checks/fixtures/estimate-before-tax.json', import.meta.url), 'utf8')) as {
  snapshot: JobSnapshot; packet: Packet & { digest: string }; contract: ReturnType<typeof readContract>;
};

function result(answer: OperationAnswer): unknown {
  if (!answer.ok) assert.fail(`${answer.error.code}: ${answer.error.message}`);
  return answer.result;
}

test('a Draw book saved before contract or acceptance history is readable without migration', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-old-contract-'));
  try {
    const store = createJobStore(directory);
    const book = syntheticDrawBook();
    const { jobId } = book;
    result(runOperation(store, 'job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' }, actor));
    writeFileSync(join(directory, 'draws.json'), JSON.stringify({
      schema: 'draws-store/v1', jobs: { [jobId]: { revision: 1, book, history: [], journal: {} } },
    }));
    assert.deepEqual(result(runOperation(store, 'contract.read', { jobId }, actor)), {
      jobId, revision: 1, data: { status: 'not_accepted', packetDigest: null, acceptedRevision: null, signings: [] },
    });
    const read = result(runOperation(store, 'draws.get_book', { jobId }, actor)) as { data: { book: { contract?: unknown } } };
    assert.equal(read.data.book.contract, undefined);
    assert.equal(contractOpensBilling(book, { acceptedRevision: null, packetDigest: null, locked: false }), true);
    const missing = runOperation(store, 'contract.read', { jobId: 'missing-synthetic-job' }, actor);
    assert.equal(httpStatus(missing), 404);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('contract packet identity keeps a live signing across revisions when the digest matches', () => {
  const book = syntheticDrawBook();
  const acceptance = { acceptedRevision: 2, packetDigest: 'a'.repeat(64), locked: true };
  const signed = recordContractSigning(book, acceptance, { signedBy: 'Synthetic Customer', signedOn: '2026-12-01' }, '2026-12-01', {
    actor, now, requestId: 'synthetic-signing',
  }).book;
  const samePacket = { ...acceptance, acceptedRevision: 3 };
  assert.equal(readContract(signed, samePacket).status, 'signed_copy_pending');
  assert.equal(contractOpensBilling(signed, samePacket), true);
  const changedPacket = { ...samePacket, packetDigest: 'b'.repeat(64) };
  assert.equal(readContract(signed, changedPacket).status, 'needs_signature');
  assert.equal(contractOpensBilling(signed, changedPacket), false);
});

const jobId = 'synthetic-accepted-packet';
type Preview = { accepted: boolean; currentAcceptance: boolean; signed: string; packet: Packet & { digest: string } };

function withEstimate(check: (store: JobStore, call: (name: string, input?: Record<string, unknown>) => Record<string, unknown>) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-accepted-packet-'));
  try {
    const store = createJobStore(directory);
    const call = (name: string, input: Record<string, unknown> = {}) =>
      result(runOperation(store, name, /^(billing|documents)\./.test(name) ? input : { jobId, ...input }, actor, () => now, () => '2026-12-01')) as Record<string, unknown>;
    call('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' });
    call('estimate.start', { baseRevision: 1, requestId: 'start' });
    const { snapshot } = store.readJob(jobId)!;
    const draft = { ...setQuantity(snapshot.draft!, 'exterior-doors', 3), taxRateBps: 0 };
    assert.equal(store.submit(jobId, { baseRevision: 2, opId: 'price', snapshot: { ...snapshot, draft } }).status, 'accepted');
    check(store, call);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('sample terms are marked in the working contract and cannot lock the estimate', () => withEstimate((store, call) => {
  call('documents.load_wording', { baseRevision: 1, requestId: 'sample-terms',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', sample: true, papers: { 'contract.terms': { body: 'Synthetic terms for {customer}.' } } },
  });
  const working = call('preview.read') as unknown as Preview;
  assert.equal(working.packet.contract?.wording, 'SAMPLE WORDING. NOT FOR USE.\n\nSynthetic terms for Synthetic Customer.');
  const saved = store.readJob(jobId);
  const refused = runOperation(store, 'estimate.accept', { jobId, requestId: 'accept' }, actor);
  assert.equal(httpStatus(refused), 422);
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, 'wording_is_sample');
  assert.deepEqual(refused.error.details, { paper: 'contract.terms' });
  assert.deepEqual(store.readJob(jobId), saved);
  assert.equal(drawsStoreFor(store).read(jobId), null);
  call('documents.remove_wording', { baseRevision: 2, requestId: 'remove-sample', paper: 'contract.terms' });
  call('estimate.accept', { requestId: 'accept' });
  const accepted = call('preview.read') as unknown as Preview;
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.packet.contract?.wording, '');
  assert.ok(working.packet.categories?.length);
  assert.deepEqual(accepted.packet.categories, working.packet.categories);
  assert.equal(accepted.packet.contractorChargeCents, working.packet.contractorChargeCents);
  assert.equal(estimatePacketDigest(accepted.packet), accepted.packet.digest);
}));

test('a historical frozen proposal and its recorded signing keep the original verified digest', () => withEstimate((store, call) => {
  call('estimate.accept', { requestId: 'accept' });
  call('contract.record_signed', {
    baseRevision: 1, requestId: 'sign', signedBy: 'Synthetic Customer', signedOn: '2020-01-01',
  });
  const path = join(store.directory, 'draws.json');
  const database = JSON.parse(readFileSync(path, 'utf8'));
  const { book } = database.jobs[jobId];
  // The fixture was issued and signed before tax fields existed. Keep its original envelope and signing together.
  const oldJobId = historical.snapshot.jobId;
  const job = store.readJob(jobId)!;
  store.createJob(oldJobId, historical.snapshot);
  database.jobs[oldJobId] = database.jobs[jobId];
  delete database.jobs[jobId];
  book.jobId = oldJobId;
  book.acceptedPackets[0].packet = historical.packet;
  book.contract.signings = historical.contract.signings;
  writeFileSync(path, JSON.stringify(database));
  const before = readFileSync(path);
  const oldCall = (name: string) => result(runOperation(store, name, { jobId: oldJobId }, actor)) as Record<string, unknown>;
  const { accepted, packet } = oldCall('preview.read') as unknown as Preview;
  assert.equal(accepted, true);
  assert.equal(estimatePacketDigest(packet), historical.packet.digest);
  assert.deepEqual(packet, historical.packet);
  assert.deepEqual(oldCall('contract.read').data, historical.contract);
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(store.readJob(jobId), job);
}));

test('issue 144 records read as saved and explicit reacceptance updates Draw prices with the original signing', () => withEstimate((store) => {
  const fixture = JSON.parse(readFileSync(new URL('../checks/fixtures/estimate-issue-144.json', import.meta.url), 'utf8')) as {
    revision: number; snapshot: JobSnapshot; packet: Packet & { digest: string };
    book: ReturnType<typeof syntheticDrawBook>; contract: ReturnType<typeof readContract>;
  };
  const { snapshot, revision, packet, book, contract } = fixture;
  const { jobId: oldJobId } = snapshot;
  store.createJob(oldJobId, snapshot);
  for (let baseRevision = 1; baseRevision < revision; baseRevision += 1) {
    assert.equal(store.submit(oldJobId, { baseRevision, opId: `synthetic-${baseRevision}`, snapshot }).status, 'accepted');
  }
  const path = join(store.directory, 'draws.json');
  writeFileSync(path, JSON.stringify({
    schema: 'draws-store/v1', jobs: { [oldJobId]: { revision: 2, book, history: [], journal: {} } },
  }));
  const before = readFileSync(path);
  const oldCall = (name: string, fields = {}) => result(runOperation(store, name, { jobId: oldJobId, ...fields }, actor)) as Record<string, unknown>;
  const read = oldCall('preview.read') as unknown as Preview;
  assert.equal(read.accepted, true);
  assert.deepEqual(read.packet, packet);
  assert.equal(estimatePacketDigest(read.packet), packet.digest);
  assert.deepEqual(oldCall('contract.read').data, contract);
  assert.deepEqual((oldCall('draws.get_book').data as { book: typeof book }).book.lines,
    book.lines.map((line, index) => ({ ...line, taxable: snapshot.draft!.lines[index]!.taxable })));
  assert.deepEqual(readFileSync(path), before);

  oldCall('estimate.unlock', { baseRevision: 2, requestId: 'review', reason: 'Review synthetic estimate' });
  oldCall('estimate.accept', { requestId: 'same-revision', estimateRevision: revision });
  assert.deepEqual((oldCall('preview.read') as unknown as Preview).packet, packet);
  assert.deepEqual(oldCall('contract.read').data, contract);
  const upgraded = (oldCall('draws.get_book').data as { book: typeof book }).book;
  assert.equal(upgraded.amountsIncludeTax, true);
  assert.deepEqual(upgraded.lines.map(({ lineId, approvedCents }) => [lineId, approvedCents]), [
    ['materials', 23_815], ['carpet', 0], ['exterior-doors', 99_000],
  ]);
}));

test('acceptance freezes the rate, ticks and tax-inclusive amounts in the packet digest', () => withEstimate((_store, call) => {
  call('documents.load_wording', { baseRevision: 1, requestId: 'tax-terms',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': { body: 'Price: {contractAmount}.' } } },
  });
  call('estimate.set_tax_rate', { baseRevision: 3, requestId: 'rate', taxRateBps: 840 });
  call('estimate.set_taxable', { baseRevision: 4, requestId: 'ticks', lineIds: ['exterior-doors'], taxable: false });
  call('estimate.accept', { estimateRevision: 5, requestId: 'accept' });
  const { packet } = call('preview.read') as unknown as Preview;
  assert.equal(packet.taxRateBps, 840);
  assert.deepEqual(packet.amounts, { costCents: 155_000, afterMarkupCents: 170_500, taxCents: 1848, totalCents: 172_348 });
  assert.deepEqual(packet.lines.map(({ id, taxable }) => [id, taxable]), [
    ['materials', true], ['carpet', true], ['exterior-doors', false],
  ]);
  assert.equal(packet.contractorChargeCents, 172_348);
  assert.equal(packet.contract?.wording, 'Price: $1,723.48.');
  assert.equal(estimatePacketDigest(packet), packet.digest);
  assert.notEqual(estimatePacketDigest({ ...packet, ...{ taxRateBps: 0 } }), packet.digest);
  const changedTicks = packet.lines.map((line) => ({ ...line, taxable: !line.taxable }));
  assert.notEqual(estimatePacketDigest({ ...packet, ...{ lines: changedTicks } }), packet.digest);
  const changedTax = packet.lines.map((line) => ({ ...line, taxCents: 1 }));
  assert.notEqual(estimatePacketDigest({ ...packet, ...{ lines: changedTax } }), packet.digest);
}));

test('acceptance freezes the proposal and contract, including Settings, schedule, renamed lines and removed plans', () => withEstimate((store, call) => {
  call('document.attach', { baseRevision: 3, requestId: 'plan', documentId: 'plan', name: 'synthetic-plan.txt', bytesBase64: 'eA==' });
  call('proposal.set_plans', { baseRevision: 4, requestId: 'select-plan', plans: { documentIds: ['plan'] } });
  call('proposal.set_schedule_template', { baseRevision: 5, requestId: 'template', scheduleTemplateId: 'house-build-starter' });
  call('proposal.put_row', { baseRevision: 6, requestId: 'permit', list: 'owner_paid', rowId: 'permit', text: 'Building permit', costCents: 50_000 });
  call('proposal.put_row', { baseRevision: 7, requestId: 'guards', list: 'exclusions', rowId: 'guards', text: 'Gutter guards', costCents: 15_000 });
  const business = { name: 'Synthetic Builder', address: '', phone: '', email: '' };
  call('documents.load_wording', { baseRevision: 1, requestId: 'wording',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': {
      body: '{business} agrees to {contractAmount} with {contingency} on {acceptedDate} for revision {estimateRevision}.',
    } } },
  });
  call('billing.update_settings', { baseRevision: 1, requestId: 'terms', business: {
    ...business, signerName: 'Synthetic Signer', signerTitle: 'Manager',
  } });
  const acceptance = { requestId: 'accept', estimateRevision: 8, contingencyCents: 50_000, costPlus: { lineIds: ['exterior-doors'] } };
  call('estimate.accept', acceptance);
  const first = call('preview.read') as unknown as Preview;
  assert.equal(first.signed, 'not_signed');
  assert.equal(first.packet.contractorChargeCents, 170_500);
  assert.equal(first.packet.ownerPaidKnownCents, 50_000);
  assert.equal(first.packet.exclusions[0]?.costCents, 15_000);
  assert.equal(first.packet.schedule?.id, 'house-build-starter');
  assert.deepEqual(first.packet.plans.map(({ name }) => name), ['synthetic-plan.txt']);
  assert.deepEqual(first.packet.business, business);
  assert.deepEqual(first.packet.contract, {
    wording: `Synthetic Builder agrees to $1,705.00 with $500.00 on ${localBusinessDate(now)} for revision 8.`,
    signerName: 'Synthetic Signer', signerTitle: 'Manager',
    terms: { pricing: 'fixed_price', contingencyCents: 50_000, costPlusLines: [{ lineId: 'exterior-doors', label: 'Exterior doors', markupBps: 1000 }] },
  });
  assert.match(first.packet.digest, /^[a-f0-9]{64}$/);
  assert.equal(first.packet.digest, estimatePacketDigest(first.packet));
  assert.equal(call('estimate.accept', acceptance).replayed, true);
  assert.deepEqual(call('estimate.lock_status').packet, first.packet);

  call('documents.load_wording', { baseRevision: 2, requestId: 'new-wording',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': { body: 'Changed wording for {contractAmount}.' } } },
  });
  call('billing.update_settings', { baseRevision: 2, requestId: 'new-terms', business: {
    name: 'Renamed Synthetic Builder', website: 'renamed.example.test', signerName: '', signerTitle: '',
  } });
  call('estimate.rename_line', { baseRevision: 8, requestId: 'rename', lineId: 'exterior-doors', name: 'Renamed exterior doors' });
  assert.deepEqual(call('preview.read'), first);
  assert.equal(first.currentAcceptance, true);
  const historical = { ...first, currentAcceptance: false };
  call('estimate.unlock', { baseRevision: 1, requestId: 'unlock', reason: 'Update synthetic proposal' });
  call('proposal.set_schedule_template', { baseRevision: 9, requestId: 'clear-template', scheduleTemplateId: null });
  call('document.remove', { baseRevision: 10, requestId: 'remove-plan', documentId: 'plan' });
  assert.deepEqual(call('estimate.lock_status').packet, first.packet);
  assert.deepEqual(call('preview.read', { revision: 8 }), historical);
  const working = call('preview.read') as unknown as Preview;
  assert.equal(working.accepted, false);
  assert.equal(working.currentAcceptance, false);
  assert.equal(working.packet.digest, undefined);
  assert.equal(working.packet.schedule, null);
  assert.deepEqual(working.packet.plans, []);
  call('estimate.accept', { requestId: 'accept-again', estimateRevision: 11 });
  const second = call('preview.read') as unknown as Preview;
  assert.notEqual(second.packet.digest, first.packet.digest);
  assert.equal(second.packet.contract?.wording, 'Changed wording for $1,705.00.');
  assert.equal(second.packet.business?.website, 'renamed.example.test');
  assert.deepEqual(call('preview.read', { revision: 8 }), historical);
  assert.deepEqual(call('preview.read', { revision: 11 }), second);
  call('documents.remove_wording', { baseRevision: 3, requestId: 'removed-terms', paper: 'contract.terms' });
  for (const accepted of [historical, second]) {
    const reprint = call('preview.read', { revision: accepted.packet.revision }) as unknown as Preview;
    assert.deepEqual(reprint, accepted);
    assert.equal(estimatePacketDigest(reprint.packet), reprint.packet.digest);
  }

  const path = join(store.directory, 'draws.json');
  const database = JSON.parse(readFileSync(path, 'utf8'));
  database.jobs[jobId].book.acceptedPackets[1].packet.contract.wording = 'Edited stored wording';
  writeFileSync(path, JSON.stringify(database));
  for (const operation of ['preview.read', 'estimate.lock_status', 'contract.read', 'contract.record_signed']) {
    const input = operation === 'contract.record_signed'
      ? { baseRevision: 3, requestId: 'tampered-signing', signedBy: 'Synthetic Customer', signedOn: '2026-12-01' }
      : {};
    const answer = runOperation(store, operation, { jobId, ...input }, actor);
    assert.equal(answer.ok, false, operation);
    if (!answer.ok) assert.equal(answer.error.code, 'packet_digest_mismatch', operation);
    assert.equal(httpStatus(answer), 422);
  }
  assert.equal(drawsStoreFor(store).read(jobId)?.revision, 3);
  assert.deepEqual(call('preview.read', { revision: 8 }), historical);
}));

test('an unchanged reacceptance carries its live signing, a changed packet needs a new one, and issued documents stay frozen', () => withEstimate((store, call) => {
  call('documents.load_wording', { baseRevision: 1, requestId: 'dated-terms',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': { body: 'Accepted on {acceptedDate}.' } } },
  });
  call('estimate.set_tax_rate', { baseRevision: 3, requestId: 'tax', taxRateBps: 825 });
  call('estimate.accept', { requestId: 'accept' });
  let drawRevision = 1;
  const write = (name: string, requestId: string, input: Record<string, unknown>) => {
    const answer = call(name, { requestId, baseRevision: drawRevision, ...input });
    drawRevision = answer.revision as number;
    return answer;
  };
  const drawId = 'draw-one';
  write('draws.create_draft', 'draft', { drawId });
  write('draws.set_line_amount', 'line', { drawId, lineId: 'materials', currentCents: 11_000 });
  const first = call('preview.read') as unknown as Preview;
  const signingInput = { signedBy: 'Synthetic Customer', signedOn: '2026-12-01' };
  const firstSigningBase = drawRevision;
  const signed = write('contract.record_signed', 'signed-first', signingInput).data as { signing: { estimateRevision: number; packetDigest: string } };
  assert.equal(signed.signing.estimateRevision, 4);
  assert.equal(signed.signing.packetDigest, first.packet.digest);
  assert.equal(call('preview.read').signed, 'signed_copy_pending');
  const { invoiceId } = write('draws.issue_draw', 'issue', { drawId }).invoice as { invoiceId: string };
  const recorded = () => {
    const { draw } = call('draws.get_draw', { drawId }).data as { draw: Draw };
    return {
      issued: draw.issue,
      packet: call('draws.reprint_packet', { drawId }).data,
      invoice: call('billing.reprint_invoice', { invoiceId }),
    };
  };
  const before = recorded();
  assert.match(before.issued?.snapshot.digest ?? '', /^[a-f0-9]{64}$/);
  const replay = call('contract.record_signed', { baseRevision: firstSigningBase, requestId: 'signed-first', ...signingInput });
  assert.equal(replay.replayed, true);
  assert.deepEqual(recorded(), before);
  write('contract.attach_signed_copy', 'copy-first', { document: { fileName: 'synthetic-signed.txt', mediaType: 'text/plain' }, documentBase64: 'eA==' });
  assert.equal(call('preview.read').signed, 'signed_copy_attached');
  assert.deepEqual(recorded(), before);
  write('estimate.unlock', 'unlock-unchanged', { reason: 'Review synthetic scope' });
  assert.equal((call('contract.read').data as { status: string }).status, 'signed_copy_attached');
  assert.equal(call('preview.read').signed, 'not_accepted');
  assert.equal(call('preview.read', { revision: 4 }).signed, 'signed_copy_attached');
  const later = result(runOperation(store, 'estimate.accept', { jobId, requestId: 'reaccept-unchanged' }, actor, () => '2026-12-02T19:00:00.000Z')) as { revision: number };
  drawRevision = later.revision;
  assert.deepEqual(call('preview.read').packet, first.packet);
  assert.equal(call('preview.read').signed, 'signed_copy_attached');
  write('estimate.unlock', 'unlock-changed', { reason: 'Change synthetic scope' });
  call('estimate.set_quantity', { baseRevision: 4, requestId: 'more-doors', lineId: 'exterior-doors', quantity: 4 });
  drawRevision = call('estimate.accept', { requestId: 'reaccept-changed' }).revision as number;
  const second = call('preview.read') as unknown as Preview;
  assert.equal(second.packet.contractorChargeCents, 238_150);
  assert.notEqual(second.packet.digest, first.packet.digest);
  assert.equal(second.signed, 'needs_signature');
  assert.equal(call('preview.read', { revision: 4 }).signed, 'signed_copy_attached');
  write('contract.record_signed', 'signed-second', signingInput);
  const contract = call('contract.read').data as { packetDigest: string; signings: { packetDigest: string }[] };
  assert.equal(contract.packetDigest, second.packet.digest);
  assert.deepEqual(contract.signings.map(({ packetDigest }) => packetDigest), [first.packet.digest, second.packet.digest]);
  assert.deepEqual(recorded(), before);
  write('contract.void_signing', 'void-second', { reason: 'Synthetic correction' });
  assert.equal(call('preview.read').signed, 'needs_signature');
  assert.deepEqual(recorded(), before);
}));

for (const changesWording of [false, true]) {
  test(`signed historical v2 packet on same-revision reacceptance with ${changesWording ? 'changed' : 'unchanged'} covered wording`, () => withEstimate((store, call) => {
    call('estimate.accept', { requestId: 'first-acceptance' });
    const first = call('preview.read') as unknown as Preview;
    assert.equal(first.packet.schema, 'estimate-packet/v2');
    assert.ok(first.packet.categories?.length);
    const { categories: _categories, ...preCategoryPacket } = first.packet;
    const legacyPacket = { ...preCategoryPacket, digest: estimatePacketDigest(preCategoryPacket) };
    const path = join(store.directory, 'draws.json');
    const database = JSON.parse(readFileSync(path, 'utf8'));
    database.jobs[jobId].book.acceptedPackets[0].packet = legacyPacket;
    writeFileSync(path, JSON.stringify(database));
    assert.deepEqual(call('preview.read').packet, legacyPacket);
    const signed = call('contract.record_signed', {
      baseRevision: 1, requestId: 'sign-old', signedBy: 'Synthetic Customer', signedOn: '2026-12-01',
    }).data as { signing: { packetDigest: string } };
    assert.equal(signed.signing.packetDigest, legacyPacket.digest);
    call('estimate.unlock', { baseRevision: 2, requestId: 'unlock-old', reason: 'Review scope' });
    if (changesWording) {
      call('documents.load_wording', { baseRevision: 1, requestId: 'change-terms',
        pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': { body: 'Changed synthetic terms.' } } },
      });
    }
    call('estimate.accept', { estimateRevision: legacyPacket.revision, requestId: 'reaccept-old' });
    const reaccepted = call('preview.read') as unknown as Preview;
    const packets = drawsStoreFor(store).read(jobId)!.book.acceptedPackets!;
    assert.equal(reaccepted.packet.revision, legacyPacket.revision);
    assert.equal(estimatePacketDigest(reaccepted.packet), reaccepted.packet.digest);
    assert.deepEqual(packets[0]!.packet, legacyPacket);
    if (changesWording) {
      assert.equal(packets.length, 2);
      assert.equal(reaccepted.packet.contract?.wording, 'Changed synthetic terms.');
      assert.ok(reaccepted.packet.categories?.length);
      assert.notEqual(reaccepted.packet.digest, legacyPacket.digest);
      assert.equal(reaccepted.signed, 'needs_signature');
    } else {
      assert.equal(packets.length, 1, 'an unchanged historical packet must not append a new signed version');
      assert.deepEqual(reaccepted.packet, legacyPacket);
      assert.equal(reaccepted.signed, 'signed_copy_pending');
    }
  }));
}

test('optional proposal text follows revision, lock, freeze and signing rules', () => withEstimate((store, call) => {
  call('estimate.accept', { requestId: 'accept-old-text-shape' });
  const old = (call('preview.read') as unknown as Preview).packet;
  const itemSpecification = (packet: Packet) => packet.categories?.flatMap(({ items }) => items)
    .find(({ itemId }) => itemId === 'framing')?.specification;
  assert.equal(old.overview, undefined);
  assert.equal(itemSpecification(old), undefined);
  call('contract.record_signed', { baseRevision: 1, requestId: 'sign-old-text-shape', signedBy: 'Synthetic Customer', signedOn: '2026-12-01' });
  const overviewWrite = { jobId, baseRevision: 3, requestId: 'overview', overview: 'Synthetic overview\nSecond paragraph.' };
  const specificationWrite = { jobId, baseRevision: 4, requestId: 'specification', itemId: 'framing', specification: 'Synthetic specification.' };
  const { snapshot } = store.readJob(jobId)!;
  const draft = readEstimateDraft(snapshot.draft!);
  for (const [opId, update] of [
    ['app-overview', setProposalOverview(draft, overviewWrite.overview)],
    ['app-specification', putItem(draft, specificationWrite)],
  ] as const) {
    assert.throws(() => saveAppSnapshot(store, jobId, { opId, baseRevision: 3, snapshot: { ...snapshot, draft: update } },
      { kind: 'person' }, () => now), (error: unknown) => error instanceof OperationFailure && error.code === 'estimate_locked');
  }
  for (const [name, input] of [['proposal.set_overview', overviewWrite],
    ['estimate.put_item', { ...specificationWrite, baseRevision: 3 }]] as const) {
    const answer = runOperation(store, name, input, actor);
    assert.ok(!answer.ok);
    assert.equal(answer.error.code, 'estimate_locked');
  }
  call('estimate.unlock', { baseRevision: 2, requestId: 'unlock-old-shape', reason: 'Compare old proposal' });
  call('estimate.accept', { requestId: 'reaccept-old-text-shape' });
  assert.deepEqual(call('preview.read').packet, old);
  assert.equal(call('preview.read').signed, 'signed_copy_pending');
  call('estimate.unlock', { baseRevision: 4, requestId: 'unlock-for-text', reason: 'Add proposal text' });
  assert.equal(call('proposal.set_overview', overviewWrite).revision, 4);
  assert.equal(call('proposal.set_overview', overviewWrite).replayed, true);
  const stale = runOperation(store, 'estimate.put_item', { ...specificationWrite, baseRevision: 3 }, actor);
  assert.ok(!stale.ok);
  assert.equal(stale.error.code, 'stale_base_revision');
  call('estimate.put_item', specificationWrite);
  call('estimate.put_item', { baseRevision: 5, requestId: 'same-code', itemId: 'framing', code: '0610' });
  const working = (call('preview.read') as unknown as Preview).packet;
  assert.equal(working.overview, overviewWrite.overview);
  assert.equal(itemSpecification(working), specificationWrite.specification);
  assert.equal(working.contractorChargeCents, old.contractorChargeCents);
  call('estimate.accept', { requestId: 'accept-with-text' });
  const accepted = call('preview.read') as unknown as Preview;
  assert.equal(accepted.signed, 'needs_signature');
  assert.equal(accepted.packet.overview, working.overview);
  assert.equal(itemSpecification(accepted.packet), itemSpecification(working));
  assert.equal(accepted.packet.digest, estimatePacketDigest(accepted.packet));
  assert.notEqual(accepted.packet.digest, estimatePacketDigest({ ...accepted.packet, ...{ overview: 'Different text' } }));
  call('estimate.unlock', { baseRevision: 6, requestId: 'unlock-for-clear', reason: 'Clear proposal text' });
  call('proposal.set_overview', { baseRevision: 6, requestId: 'clear-overview', overview: null });
  call('estimate.put_item', { baseRevision: 7, requestId: 'clear-specification', itemId: 'framing', specification: null });
  const cleared = (call('preview.read') as unknown as Preview).packet;
  assert.equal(Object.hasOwn(cleared, 'overview'), false);
  assert.equal(itemSpecification(cleared), undefined);
  assert.deepEqual(call('preview.read', { revision: 6 }).packet, accepted.packet);
}));

test('Customer to furnish rows freeze as text only, change no amount and keep an unchanged acceptance signed', () => withEstimate((store, call) => {
  call('proposal.put_row', { baseRevision: 3, requestId: 'owner-zero', list: 'owner_paid', rowId: 'permit', text: 'Synthetic permit', costCents: 0 });
  call('proposal.put_row', { baseRevision: 4, requestId: 'exclusion-unknown', list: 'exclusions', rowId: 'guards', text: 'Synthetic gutter guards' });
  call('estimate.accept', { requestId: 'accept-without-facts' });
  const old = (call('preview.read') as unknown as Preview).packet;
  assert.equal(Object.hasOwn(old, 'customerFurnished'), false);
  assert.deepEqual(old.ownerPaid.map(({ costCents }) => costCents), [0]);
  assert.deepEqual(old.exclusions.map(({ costCents }) => costCents), [null]);
  const approved = () => drawsStoreFor(store).read(jobId)!.book.lines.map(({ lineId, approvedCents }) => [lineId, approvedCents]);
  const approvedBefore = approved();
  call('contract.record_signed', { baseRevision: 1, requestId: 'sign-without-facts', signedBy: 'Synthetic Customer', signedOn: '2026-12-01' });
  const furnished = { list: 'customer_furnished', rowId: 'tile', text: 'Synthetic floor tile, selected by the customer' };
  const locked = runOperation(store, 'proposal.put_row', { jobId, baseRevision: 5, requestId: 'locked-furnished', ...furnished }, actor);
  assert.ok(!locked.ok);
  assert.equal(locked.error.code, 'estimate_locked');

  // Unlocking and accepting again with no new facts keeps the packet, its digest and the live signing.
  call('estimate.unlock', { baseRevision: 2, requestId: 'unlock-unchanged', reason: 'Check unchanged packet' });
  call('estimate.accept', { requestId: 'reaccept-unchanged' });
  const unchanged = call('preview.read') as unknown as Preview;
  assert.deepEqual(unchanged.packet, old);
  assert.equal(unchanged.packet.digest, estimatePacketDigest(old));
  assert.equal(unchanged.signed, 'signed_copy_pending');

  call('estimate.unlock', { baseRevision: 4, requestId: 'unlock-for-furnished', reason: 'Add customer-furnished supply' });
  for (const costCents of [0, null]) {
    const priced = runOperation(store, 'proposal.put_row', { jobId, baseRevision: 5, requestId: `furnished-cost-${costCents}`, ...furnished, costCents }, actor);
    assert.ok(!priced.ok);
    assert.equal(priced.error.code, 'invalid_input');
  }
  call('proposal.put_row', { baseRevision: 5, requestId: 'furnished', ...furnished });
  call('proposal.put_row', { baseRevision: 6, requestId: 'furnished-second', list: 'customer_furnished', rowId: 'fixtures', text: 'Synthetic light fixtures' });
  const working = (call('preview.read') as unknown as Preview).packet;
  assert.deepEqual(working.customerFurnished, [
    { id: 'tile', text: furnished.text },
    { id: 'fixtures', text: 'Synthetic light fixtures' },
  ]);
  // Every amount, priced line, owner-paid cost and exclusion is the same as before the text was added.
  const { customerFurnished: _furnished, revision: _workingRevision, digest: _workingDigest, contract: _workingContract, ...workingRest } = working;
  const { revision: _oldRevision, digest: _oldDigest, contract: _oldContract, ...oldRest } = old;
  assert.deepEqual(workingRest, oldRest);

  call('estimate.accept', { requestId: 'accept-with-furnished' });
  const accepted = call('preview.read') as unknown as Preview;
  assert.equal(accepted.signed, 'needs_signature');
  assert.deepEqual(accepted.packet.customerFurnished, working.customerFurnished);
  assert.equal(accepted.packet.contractorChargeCents, old.contractorChargeCents);
  assert.deepEqual(accepted.packet.amounts, old.amounts);
  assert.equal(accepted.packet.digest, estimatePacketDigest(accepted.packet));
  assert.notEqual(accepted.packet.digest, estimatePacketDigest({ ...accepted.packet, ...{ customerFurnished: [] } }));
  assert.deepEqual(approved(), approvedBefore);
  assert.deepEqual(call('preview.read', { revision: 5 }).packet, old);

  // A deliberate clear of the last row leaves the working packet without the field.
  call('estimate.unlock', { baseRevision: 6, requestId: 'unlock-for-clear', reason: 'Clear customer-furnished supply' });
  call('proposal.remove_row', { baseRevision: 7, requestId: 'remove-tile', list: 'customer_furnished', rowId: 'tile' });
  call('proposal.remove_row', { baseRevision: 8, requestId: 'remove-fixtures', list: 'customer_furnished', rowId: 'fixtures' });
  assert.deepEqual(store.readJob(jobId)!.snapshot.draft?.proposal?.customerFurnished, []);
  assert.equal(Object.hasOwn((call('preview.read') as unknown as Preview).packet, 'customerFurnished'), false);
  assert.deepEqual(call('preview.read', { revision: 7 }).packet, accepted.packet);
}));

test('included allowance budgets freeze into new acceptances, keep Draw totals unchanged, and require re-signing only when changed', () => withEstimate((store, call) => {
  call('estimate.set_tax_rate', { baseRevision: 3, requestId: 'tax', taxRateBps: 825 });
  call('estimate.put_item', { baseRevision: 4, requestId: 'zero-item', itemId: 'zero-allowance', categoryId: 'flooring', code: '0940', name: 'Synthetic zero allowance', allowance: true });
  call('estimate.put_line', { baseRevision: 5, requestId: 'zero-line', lineId: 'zero-line', itemId: 'zero-allowance', name: 'Zero budget', quantityThousandths: 1000, unitCostCents: 0, markupBps: 0 });
  call('estimate.put_item', { baseRevision: 6, requestId: 'group-allowance', itemId: 'framing', grouped: true, allowance: true, specification: 'Synthetic framing allowance.' });
  const working = (call('preview.read') as unknown as Preview).packet;
  assert.deepEqual(working.allowances, [
    {
      itemId: 'framing', categoryId: 'rough-carpentry', categoryCode: '0600', categoryName: 'Rough carpentry',
      code: '0610', name: 'Framing', specification: 'Synthetic framing allowance.',
      budgetCents: 23_815, incomplete: false,
    },
    {
      itemId: 'zero-allowance', categoryId: 'flooring', categoryCode: '0900', categoryName: 'Flooring',
      code: '0940', name: 'Synthetic zero allowance',
      budgetCents: 0, incomplete: false,
    },
  ]);

  const acceptedWrite = call('estimate.accept', { requestId: 'accept-allowances' });
  const drawLines = (acceptedWrite.book as { lines: Array<{ approvedCents: number }> }).lines;
  assert.equal(drawLines.reduce((sum, line) => sum + line.approvedCents, 0), working.contractorChargeCents);

  const accepted = call('preview.read') as unknown as Preview;
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.currentAcceptance, true);
  assert.deepEqual(accepted.packet.allowances, working.allowances);
  assert.equal(accepted.packet.digest, estimatePacketDigest(accepted.packet));
  const { allowances: _withoutAllowances, ...stripped } = accepted.packet;
  assert.notEqual(estimatePacketDigest(stripped), accepted.packet.digest);

  const signing = call('contract.record_signed', { baseRevision: 1, requestId: 'sign', signedBy: 'Synthetic Customer', signedOn: '2026-12-01' });
  assert.equal((signing.data as { signing: { packetDigest: string } }).signing.packetDigest, accepted.packet.digest);

  // Unlock and reaccept without changing allowances: frozen packet and live signing remain intact.
  call('estimate.unlock', { baseRevision: 2, requestId: 'unlock-unchanged', reason: 'Synthetic review' });
  call('estimate.accept', { requestId: 'reaccept-unchanged' });
  const unchanged = call('preview.read') as unknown as Preview;
  assert.deepEqual(unchanged.packet, accepted.packet);
  assert.equal(unchanged.signed, 'signed_copy_pending');
  assert.equal(drawsStoreFor(store).read(jobId)!.book.acceptedPackets?.length, 1);

  // Unlock, clear one allowance flag, and accept again: digest changes, new signature is required, and prior packet stays readable.
  call('estimate.unlock', { baseRevision: 4, requestId: 'unlock-change', reason: 'Remove framing allowance designation' });
  call('estimate.put_item', { baseRevision: 7, requestId: 'clear-framing-allowance', itemId: 'framing', allowance: false });
  call('estimate.accept', { requestId: 'reaccept-changed', estimateRevision: 8 });
  const changed = call('preview.read') as unknown as Preview;
  assert.deepEqual(changed.packet.allowances?.map(({ itemId }) => itemId), ['zero-allowance']);
  assert.equal(changed.packet.contractorChargeCents, accepted.packet.contractorChargeCents);
  assert.notEqual(changed.packet.digest, accepted.packet.digest);
  assert.equal(changed.signed, 'needs_signature');
  assert.deepEqual(call('preview.read', { revision: 7 }).packet, accepted.packet);
}));

test('a 0-line allowance stays pending, refuses acceptance without touching storage, and accepts once priced (including entered $0.00)', () => withEstimate((store, call) => {
  call('estimate.set_tax_rate', { baseRevision: 3, requestId: 'tax', taxRateBps: 825 });
  call('estimate.put_item', { baseRevision: 4, requestId: 'empty-allowance', itemId: 'tile-allowance', categoryId: 'flooring', code: '0950', name: 'Synthetic tile allowance', allowance: true });

  const workingEstimate = call('estimate.read') as {
    categories: Array<{ categoryId: string; incompleteCount: number }>;
    items: Array<{ itemId: string; incompleteCount: number; chargeCents: number | null }>;
    total: { incompleteCount: number; label: string };
  };
  assert.equal(workingEstimate.items.find(({ itemId }) => itemId === 'tile-allowance')?.incompleteCount, 1);
  assert.equal(workingEstimate.items.find(({ itemId }) => itemId === 'tile-allowance')?.chargeCents, null);
  assert.equal(workingEstimate.categories.find(({ categoryId }) => categoryId === 'flooring')?.incompleteCount, 1);
  assert.equal(workingEstimate.total.incompleteCount, 1);
  assert.equal(workingEstimate.total.label, 'Partial estimate total (1 pending allowance)');

  const workingPreview = call('preview.read') as unknown as Preview & { labels: { charge: string; subtotal: string } };
  const previewCategory = workingPreview.packet.categories!.find(({ categoryId }) => categoryId === 'flooring')!;
  const previewItem = previewCategory.items.find(({ itemId }) => itemId === 'tile-allowance')!;
  assert.deepEqual([previewItem.allowance, previewItem.pricedTotalCents, previewItem.incomplete], [true, null, true]);
  assert.equal(previewCategory.incomplete, true);
  assert.deepEqual(workingPreview.packet.incomplete.map(({ id }) => id), ['tile-allowance']);
  assert.equal(workingPreview.labels.charge, 'Partial contractor proposed charge (incomplete estimate)');
  assert.deepEqual(workingPreview.packet.allowances, [{
    itemId: 'tile-allowance', categoryId: 'flooring', categoryCode: '0900', categoryName: 'Flooring',
    code: '0950', name: 'Synthetic tile allowance', budgetCents: null, incomplete: true,
  }]);

  const snapshotFiles = () => readdirSync(store.directory, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name }) => [name, readFileSync(join(store.directory, name))]);
  const filesBeforeRefusal = snapshotFiles();
  const refused = runOperation(store, 'estimate.accept', { jobId, requestId: 'accept-empty-allowance' }, actor);
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, 'estimate_incomplete');
  assert.equal(httpStatus(refused), 409);
  assert.deepEqual(refused.error.details, { itemIds: ['tile-allowance'] });
  assert.deepEqual(snapshotFiles(), filesBeforeRefusal, 'refused acceptance leaves every store file untouched');
  assert.equal(call('estimate.lock_status').locked, false);
  assert.equal(drawsStoreFor(store).read(jobId), null);

  // Entering an explicit $0.00 line resolves the allowance and permits acceptance and signing.
  call('estimate.put_line', {
    baseRevision: 5, requestId: 'zero-line', lineId: 'tile-zero', itemId: 'tile-allowance',
    name: 'Zero allowance budget', quantityThousandths: 1000, unitCostCents: 0, markupBps: 0,
  });
  const readyEstimate = call('estimate.read') as { total: { incompleteCount: number; label: string } };
  assert.equal(readyEstimate.total.incompleteCount, 0);
  assert.equal(readyEstimate.total.label, 'Estimate total');
  call('estimate.accept', { requestId: 'accept-zero-allowance' });
  const accepted = call('preview.read') as unknown as Preview;
  assert.equal(accepted.accepted, true);
  assert.deepEqual(accepted.packet.incomplete, []);
  assert.deepEqual(accepted.packet.allowances, [{
    itemId: 'tile-allowance', categoryId: 'flooring', categoryCode: '0900', categoryName: 'Flooring',
    code: '0950', name: 'Synthetic tile allowance', budgetCents: 0, incomplete: false,
  }]);
  call('contract.record_signed', { baseRevision: 1, requestId: 'sign-zero', signedBy: 'Synthetic Customer', signedOn: '2026-12-01' });

  // Removing the allowance item's last line after unlock refuses reacceptance and leaves Draw storage and history untouched.
  call('estimate.unlock', { baseRevision: 2, requestId: 'unlock-empty', reason: 'Edit tile allowance' });
  call('estimate.remove_line', { baseRevision: 6, requestId: 'remove-zero-line', lineId: 'tile-zero' });
  const drawsBeforeRefusal = readFileSync(join(store.directory, 'draws.json'), 'utf8');
  const refusedReaccept = runOperation(store, 'estimate.accept', { jobId, requestId: 'reaccept-empty-allowance' }, actor);
  assert.ok(!refusedReaccept.ok);
  assert.equal(refusedReaccept.error.code, 'estimate_incomplete');
  assert.deepEqual(refusedReaccept.error.details, { itemIds: ['tile-allowance'] });
  assert.equal(readFileSync(join(store.directory, 'draws.json'), 'utf8'), drawsBeforeRefusal);
  assert.equal(call('estimate.lock_status').locked, false);
  assert.deepEqual(call('preview.read', { revision: 6 }).packet, accepted.packet);

  // Restoring the entered $0.00 line allows reacceptance; reaccepting the same complete packet keeps history intact.
  call('estimate.put_line', {
    baseRevision: 7, requestId: 'restore-zero-line', lineId: 'tile-zero', itemId: 'tile-allowance',
    name: 'Zero allowance budget', quantityThousandths: 1000, unitCostCents: 0, markupBps: 0,
  });
  call('estimate.accept', { requestId: 'reaccept-restored-zero' });
  const restored = call('preview.read') as unknown as Preview;
  assert.equal(restored.accepted, true);
  assert.equal(restored.currentAcceptance, true);
  assert.deepEqual(restored.packet.allowances, accepted.packet.allowances);
  assert.deepEqual(call('preview.read', { revision: 6 }).packet, accepted.packet);
}));

test('a pre-freeze acceptance and signing still read by estimate revision without rewriting the book', () => withEstimate((store, call) => {
  call('estimate.accept', { requestId: 'accept' });
  const path = join(store.directory, 'draws.json');
  const oldRecord = JSON.parse(readFileSync(path, 'utf8'));
  delete oldRecord.jobs[jobId].book.acceptedPackets;
  delete oldRecord.jobs[jobId].snapshots['1'].acceptedPackets;
  writeFileSync(path, JSON.stringify(oldRecord));
  const before = readFileSync(path, 'utf8');
  assert.equal(call('estimate.lock_status').locked, true);
  assert.equal((call('preview.read') as unknown as Preview).packet.digest, undefined);
  assert.equal(call('preview.read').signed, 'not_signed');
  assert.equal(readFileSync(path, 'utf8'), before);
  const signing = call('contract.record_signed', { baseRevision: 1, requestId: 'signed', signedBy: 'Synthetic Customer', signedOn: '2026-12-01' });
  assert.equal((signing.data as { signing: { packetDigest: string | null } }).signing.packetDigest, null);
  assert.equal(call('preview.read').signed, 'signed_copy_pending');
  call('estimate.unlock', { baseRevision: 2, requestId: 'unlock', reason: 'Verify old signing' });
  call('estimate.accept', { requestId: 'new-accept' });
  assert.equal(call('preview.read').signed, 'signed_copy_pending');
}));
test('acceptance records the saved Schedule dates in its packet and keeps them on reacceptance', () => withEstimate((store, call) => {
  call('proposal.set_schedule_template', { baseRevision: 3, requestId: 'template', scheduleTemplateId: 'house-build-starter' });
  const workingBeforeSchedule = call('preview.read') as unknown as Preview;
  assert.equal(workingBeforeSchedule.packet.schedule?.id, 'house-build-starter');
  assert.equal(Object.hasOwn(workingBeforeSchedule.packet, 'datedSchedule'), false);
  call('schedule.start', { requestId: 'dated-schedule', anchorDate: '2040-06-04' });
  call('schedule.task.completion', { baseRevision: 1, requestId: 'done', taskId: 'site-layout', status: 'complete' });
  call('schedule.task.assign', { baseRevision: 2, requestId: 'assign', taskId: 'excavation', assignedContact: 'Synthetic contractor' });
  call('schedule.task.confirmation', { baseRevision: 3, requestId: 'confirm', taskId: 'excavation', status: 'confirmed' });
  const saved = call('schedule.read').schedule as ScheduleDocument;
  call('schedule.save', { baseRevision: 4, requestId: 'reorder', schedule: { ...saved, tasks: [...saved.tasks].reverse() } });
  const savedFiles = () => readdirSync(store.directory, { withFileTypes: true }).filter((file) => file.isFile())
    .map(({ name }) => [name, readFileSync(join(store.directory, name))]);
  const beforeRead = savedFiles();
  const working = call('preview.read') as unknown as Preview;
  assert.ok(working.packet.datedSchedule?.length, 'the default working read includes the saved dates');
  assert.deepEqual(working, { ...workingBeforeSchedule, packet: { ...workingBeforeSchedule.packet, datedSchedule: working.packet.datedSchedule } });
  assert.deepEqual(call('preview.read', { revision: 4 }), workingBeforeSchedule, 'an explicit Estimate revision does not read live dates');
  assert.deepEqual(savedFiles(), beforeRead, 'reading the packet does not write to any store');

  const input = { requestId: 'accept-dated', estimateRevision: 4 };
  call('estimate.accept', input);
  const accepted = (call('preview.read', { revision: 4 }) as unknown as Preview).packet;
  assert.equal(accepted.schedule?.id, 'house-build-starter', 'the older paper still has its selected template');
  const dated = accepted.datedSchedule;
  assert.ok(dated);
  assert.deepEqual(working.packet.datedSchedule, dated, 'working and accepted dates use the same order and status projection');
  assert.deepEqual(dated.map(({ phaseId, name }) => ({ phaseId, name })), saved.phases);
  for (const { phaseId, tasks } of dated) {
    assert.deepEqual(tasks.map(({ taskId, name, start, finish }) => ({ taskId, name, start, finish })),
      saved.tasks.filter((task) => task.phaseId === phaseId).reverse().map(({ taskId, name, start, finish }) => ({ taskId, name, start, finish })));
  }
  assert.deepEqual(dated[0]?.tasks.at(-1), {
    taskId: 'site-layout', name: 'Site layout and stakes', start: '2040-06-04', finish: '2040-06-04', status: 'done',
  });
  assert.equal(dated[0]?.tasks.find(({ taskId }) => taskId === 'excavation')?.status, 'confirmed');
  assert.equal(dated[0]?.tasks[0]?.status, 'tentative');
  assert.equal(estimatePacketDigest(accepted), accepted.digest);
  const { datedSchedule: _dated, ...withoutDates } = accepted;
  assert.notEqual(estimatePacketDigest(withoutDates), accepted.digest, 'the digest covers the dated facts');
  const signing = call('contract.record_signed', { baseRevision: 1, requestId: 'sign', signedBy: 'Synthetic Customer', signedOn: '2026-12-01' });
  assert.equal((signing.data as { signing: { packetDigest: string } }).signing.packetDigest, accepted.digest);

  call('schedule.task.rename', { baseRevision: 5, requestId: 'rename', taskId: 'site-layout', name: 'Updated synthetic task' });
  assert.equal(call('estimate.accept', input).replayed, true);
  assert.deepEqual(call('preview.read').packet, accepted);
  call('estimate.unlock', { baseRevision: 2, requestId: 'unlock', reason: 'Review synthetic proposal' });
  const unlocked = call('preview.read') as unknown as Preview;
  assert.equal(unlocked.accepted, false);
  assert.equal(unlocked.currentAcceptance, false);
  assert.equal(unlocked.packet.datedSchedule?.[0]?.tasks.at(-1)?.name, 'Updated synthetic task');
  assert.equal(Object.hasOwn(unlocked.packet, 'digest'), false);
  const historical = call('preview.read', { revision: 4 }) as unknown as Preview;
  assert.equal(historical.accepted, true);
  assert.equal(historical.currentAcceptance, false);
  assert.deepEqual(historical.packet, accepted);
  call('estimate.accept', { requestId: 'reaccept' });
  assert.deepEqual(call('preview.read').packet, accepted);
  assert.equal(call('preview.read').signed, 'signed_copy_pending');
  assert.equal(drawsStoreFor(store).read(jobId)!.book.acceptedPackets?.length, 1);

  call('estimate.unlock', { baseRevision: 4, requestId: 'unlock-for-change', reason: 'Revise project overview' });
  call('proposal.set_overview', { baseRevision: 4, requestId: 'overview', overview: 'Updated synthetic scope.' });
  call('estimate.accept', { requestId: 'accept-revised', estimateRevision: 5 });
  const latest = call('preview.read', { revision: 5 }) as unknown as Preview;
  assert.equal(latest.packet.datedSchedule?.[0]?.tasks.at(-1)?.name, 'Updated synthetic task');
  assert.equal(estimatePacketDigest(latest.packet), latest.packet.digest);
  assert.notEqual(latest.packet.digest, accepted.digest);
  assert.equal(latest.signed, 'needs_signature');
  assert.equal(latest.currentAcceptance, true);
  assert.deepEqual(call('preview.read', { revision: 4 }).packet, accepted);
  assert.equal(call('preview.read', { revision: 4 }).currentAcceptance, false);
}));

test('accepted Schedule keeps only dated tasks and omits phases left empty', () => withEstimate((_store, call) => {
  call('schedule.start', { requestId: 'undated' });
  call('schedule.task.start', { baseRevision: 1, requestId: 'pin-flooring', taskId: 'flooring', start: '2040-06-04' });
  call('schedule.task.assign', { baseRevision: 2, requestId: 'assign', taskId: 'flooring', assignedContact: 'Synthetic contractor' });
  call('schedule.task.confirmation', { baseRevision: 3, requestId: 'confirm', taskId: 'flooring', status: 'confirmed' });
  call('schedule.task.completion', { baseRevision: 4, requestId: 'done', taskId: 'flooring', status: 'complete' });
  const working = (call('preview.read') as unknown as Preview).packet;
  call('estimate.accept', { requestId: 'accept' });
  const frozen = (call('preview.read', { revision: 3 }) as unknown as Preview).packet;
  assert.deepEqual(frozen.datedSchedule, [{
    phaseId: 'finish',
    name: 'Interior and finish',
    tasks: [{ taskId: 'flooring', name: 'Flooring', start: '2040-06-04', finish: '2040-06-06', status: 'done' }],
  }]);
  assert.deepEqual(working.datedSchedule, frozen.datedSchedule);
  assert.equal(estimatePacketDigest(frozen), frozen.digest);
}));

for (const selectedTemplate of [null, 'house-build-starter']) {
  test(`an undated saved Schedule keeps the accepted ${selectedTemplate ? 'template' : 'empty schedule'} fallback`, () => withEstimate((_store, call) => {
    if (selectedTemplate) call('proposal.set_schedule_template', { baseRevision: 3, requestId: 'template', scheduleTemplateId: selectedTemplate });
    const noSchedule = call('preview.read') as unknown as Preview;
    assert.equal(noSchedule.packet.schedule?.id ?? null, selectedTemplate);
    assert.equal(Object.hasOwn(noSchedule.packet, 'datedSchedule'), false);
    call('schedule.start', { requestId: 'undated' });
    assert.deepEqual(call('preview.read'), noSchedule, 'undated tasks do not replace the template or add an empty section');
    call('estimate.accept', { requestId: 'accept' });
    const frozen = (call('preview.read') as unknown as Preview).packet;
    assert.equal(frozen.schedule?.id ?? null, selectedTemplate);
    assert.equal(Object.hasOwn(frozen, 'datedSchedule'), false);
    assert.equal(estimatePacketDigest(frozen), frozen.digest);
    call('schedule.anchor.set', { baseRevision: 1, requestId: 'date-schedule', anchorDate: '2040-06-04' });
    call('estimate.unlock', { baseRevision: 1, requestId: 'unlock', reason: 'Review synthetic scope' });
    call('estimate.accept', { requestId: 'reaccept' });
    assert.deepEqual(call('preview.read').packet, frozen);
  }));
}

test('an unreadable required Schedule leaves both a first and a later acceptance unwritten', () => withEstimate((store, call) => {
  call('schedule.start', { requestId: 'dated', anchorDate: '2040-06-04' });
  const path = join(store.directory, 'schedules.json');
  const savedSchedule = readFileSync(path);
  const revisionOnly = call('preview.read', { revision: 3 });
  writeFileSync(path, '{');
  const preview = runOperation(store, 'preview.read', { jobId }, actor);
  assert.ok(!preview.ok);
  assert.equal(preview.error.code, 'store_damaged');
  assert.equal(httpStatus(preview), 503);
  assert.deepEqual(call('preview.read', { revision: 3 }), revisionOnly);
  const first = runOperation(store, 'estimate.accept', { jobId, requestId: 'accept' }, actor);
  assert.ok(!first.ok);
  assert.equal(first.error.code, 'store_damaged');
  assert.equal(drawsStoreFor(store).read(jobId), null);
  assert.equal(call('estimate.lock_status').locked, false);

  writeFileSync(path, savedSchedule);
  call('estimate.accept', { requestId: 'accept' });
  const accepted = call('preview.read');
  writeFileSync(path, '{');
  assert.deepEqual(call('preview.read'), accepted);
  assert.deepEqual(call('preview.read', { revision: 3 }), accepted);
  writeFileSync(path, savedSchedule);
  call('estimate.unlock', { baseRevision: 1, requestId: 'unlock', reason: 'Revise synthetic scope' });
  call('proposal.set_overview', { baseRevision: 3, requestId: 'overview', overview: 'Updated synthetic scope.' });
  const before = readFileSync(join(store.directory, 'draws.json'));
  const damaged = JSON.parse(savedSchedule.toString());
  delete damaged.schedules[jobId].document.tasks;
  writeFileSync(path, JSON.stringify(damaged));
  const revised = runOperation(store, 'estimate.accept', { jobId, requestId: 'accept-revised' }, actor);
  assert.ok(!revised.ok);
  assert.equal(revised.error.code, 'store_damaged');
  assert.equal(call('estimate.lock_status').locked, false);
  assert.deepEqual(readFileSync(join(store.directory, 'draws.json')), before);
  writeFileSync(path, savedSchedule);
  call('estimate.accept', { requestId: 'accept-revised' });
  assert.equal(call('estimate.lock_status').locked, true);
}));

test('same-revision pre-freeze acceptance keeps its historical template and revision-only signing', () => withEstimate((store, call) => {
  call('proposal.set_schedule_template', { baseRevision: 3, requestId: 'template', scheduleTemplateId: 'house-build-starter' });
  call('estimate.accept', { requestId: 'accept-old' });
  const path = join(store.directory, 'draws.json');
  const oldRecord = JSON.parse(readFileSync(path, 'utf8'));
  delete oldRecord.jobs[jobId].book.acceptedPackets;
  delete oldRecord.jobs[jobId].snapshots['1'].acceptedPackets;
  writeFileSync(path, JSON.stringify(oldRecord));
  const signing = call('contract.record_signed', { baseRevision: 1, requestId: 'sign-old', signedBy: 'Synthetic Customer', signedOn: '2026-12-01' });
  assert.equal((signing.data as { signing: { packetDigest: string | null } }).signing.packetDigest, null);
  const original = call('preview.read', { revision: 4 }) as unknown as Preview;
  assert.equal(original.currentAcceptance, true);
  assert.equal(original.packet.digest, undefined);
  assert.equal(original.packet.schedule?.id, 'house-build-starter');
  assert.equal(Object.hasOwn(original.packet, 'datedSchedule'), false);

  call('schedule.start', { requestId: 'dates-after-signing', anchorDate: '2040-06-04' });
  call('estimate.unlock', { baseRevision: 2, requestId: 'unlock-old', reason: 'Review synthetic estimate' });
  const working = call('preview.read') as unknown as Preview;
  assert.equal(working.currentAcceptance, false);
  assert.equal(working.accepted, true, 'the legacy acceptance-history signal is retained');
  assert.equal(working.packet.digest, undefined);
  assert.equal(working.packet.datedSchedule?.[0]?.tasks[0]?.start, '2040-06-04');
  assert.deepEqual(call('preview.read', { revision: 4 }), { ...original, currentAcceptance: false });
  call('estimate.accept', { requestId: 'repeat-old', estimateRevision: 4 });
  assert.deepEqual(call('preview.read'), original);
  assert.equal(original.signed, 'signed_copy_pending');
  assert.equal(drawsStoreFor(store).read(jobId)!.book.acceptedPackets?.length ?? 0, 0);

  const drawId = 'legacy-draw';
  call('draws.create_draft', { baseRevision: 4, requestId: 'draw', drawId });
  call('draws.set_line_amount', { baseRevision: 5, requestId: 'amount', drawId, lineId: 'materials', currentCents: 1000 });
  const blockers = () => (call('draws.get_draw', { drawId }).data as { blockers: string[] }).blockers;
  assert.deepEqual(blockers(), []);

  call('estimate.unlock', { baseRevision: 6, requestId: 'unlock-for-revision', reason: 'Revise project overview' });
  call('proposal.set_overview', { baseRevision: 4, requestId: 'overview', overview: 'Updated synthetic scope.' });
  call('estimate.accept', { requestId: 'accept-new', estimateRevision: 5 });
  const current = call('preview.read', { revision: 5 }) as unknown as Preview;
  assert.equal(current.packet.datedSchedule?.[0]?.tasks[0]?.start, '2040-06-04');
  assert.equal(current.signed, 'needs_signature');
  assert.deepEqual(call('preview.read', { revision: 4 }), { ...original, currentAcceptance: false });
  assert.deepEqual(blockers(), ['contract_not_signed']);
  const refused = runOperation(store, 'draws.issue_draw', { jobId, baseRevision: 8, requestId: 'issue-refused', drawId }, actor);
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, 'contract_not_signed');
  const signed = call('contract.record_signed', {
    baseRevision: 8, requestId: 'sign-new', estimateRevision: 5, signedBy: 'Synthetic Customer', signedOn: '2026-12-01',
  }).data as { signing: { packetDigest: string } };
  assert.equal(signed.signing.packetDigest, current.packet.digest);
  assert.deepEqual(blockers(), []);
}));

test('private job notes stay out of proposals, contracts, frozen acceptance, Draw packets and invoices', () => withEstimate((store, call) => {
  const notes = 'SYNTHETIC PRIVATE NOTE 4186';
  const before = store.readJob(jobId)!;
  const old = call('job.read').snapshot as JobSnapshot;
  assert.equal(old.customerEmail, '');
  assert.equal(old.notes, '');
  assert.deepEqual(store.readJob(jobId), before);
  const refusal = runOperation(store, 'job.update_details', {
    jobId, baseRevision: 3, requestId: 'oversize', notes: 'x'.repeat(10_001),
  }, actor);
  assert.equal(refusal.ok, false);
  if (!refusal.ok) assert.match(refusal.error.message, /notes.*at most 10000 characters/);

  call('job.update_details', { baseRevision: 3, requestId: 'add-notes', customerEmail: 'customer@example.test', notes });
  const withNotes = store.readJob(jobId)!.snapshot;
  assert.ok(snapshotDifferences(withNotes, before.snapshot).includes('Email differs.'));
  assert.ok(snapshotDifferences(withNotes, before.snapshot).includes('Private notes differ.'));
  assert.equal(withNotes.notes, notes);
  call('documents.load_wording', { baseRevision: 1, requestId: 'terms',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': { body: 'Terms for {customer}.' } } },
  });
  const working = call('preview.read') as unknown as Preview;
  assert.ok(working.packet.contract);
  assert.doesNotMatch(JSON.stringify(working.packet.contract), /SYNTHETIC PRIVATE NOTE 4186/);
  const { contract: _contract, ...proposal } = working.packet;
  assert.doesNotMatch(JSON.stringify(proposal), /SYNTHETIC PRIVATE NOTE 4186/);

  call('estimate.accept', { requestId: 'accept' });
  const accepted = call('preview.read') as unknown as Preview;
  assert.ok(accepted.accepted);
  assert.doesNotMatch(JSON.stringify(accepted.packet), /SYNTHETIC PRIVATE NOTE 4186/);
  assert.doesNotMatch(JSON.stringify(drawsStoreFor(store).read(jobId)!.book.acceptedPackets), /SYNTHETIC PRIVATE NOTE 4186/);

  const drawId = 'draw-one';
  call('draws.create_draft', { baseRevision: 1, requestId: 'draft', drawId });
  call('draws.set_line_amount', { baseRevision: 2, requestId: 'amount', drawId, lineId: 'materials', currentCents: 11_000 });
  call('contract.record_signed', { baseRevision: 3, requestId: 'signed', signedBy: 'Synthetic Customer', signedOn: '2026-12-01' });
  const { invoiceId } = call('draws.issue_draw', { baseRevision: 4, requestId: 'issue', drawId }).invoice as { invoiceId: string };
  assert.doesNotMatch(JSON.stringify(call('draws.reprint_packet', { drawId })), /SYNTHETIC PRIVATE NOTE 4186/);
  assert.doesNotMatch(JSON.stringify(call('billing.reprint_invoice', { invoiceId })), /SYNTHETIC PRIVATE NOTE 4186/);

  const { data } = call('draws.get_book') as { data?: unknown };
  const { summary } = data as { summary: unknown };
  const { book, revision } = drawsStoreFor(store).read(jobId)!;
  const money = jobMoney(withNotes, { kind: 'accepted', source: 'server', state: { book, revision, invoices: {} } }, 'signed');
  assert.equal(money.kind, 'contract');
  if (money.kind === 'contract') assert.deepEqual(money.summary, summary);
}));

// ---------------------------------------------------------------------------------------------------------------
// A signed copy Windows still holds after the Draw bill-document store's bounded retry

/** Fail every rename onto a stored bill document while `held()` says so; count those renames. */
function heldSignedCopies(t: TestContext, store: JobStore, held: () => boolean) {
  const folder = join(store.directory, 'bill-documents');
  const realRename = fs.renameSync;
  let attempts = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).startsWith(folder)) {
      attempts += 1;
      if (held()) throw Object.assign(new Error('synthetic EBUSY publishing a signed copy'), { code: 'EBUSY', syscall: 'rename' });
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

function assertCopyBusy(answer: OperationAnswer, store: JobStore) {
  assert.ok(!answer.ok, JSON.stringify(answer));
  assert.deepEqual([answer.error.code, httpStatus(answer), answer.error.details], ['document_write_busy', 423, undefined]);
  assert.equal(answer.error.message, 'The file could not be saved. It may be in use by another program. Try again.');
  const wire = JSON.stringify(answer);
  assert.equal(wire.includes(JSON.stringify(store.directory).slice(1, -1)) || wire.includes('synthetic EBUSY'), false, 'no local path or rename error');
}

test('a held signed copy answers 423 for contract.record_signed and contract.attach_signed_copy, saves nothing, then the same request commits once and replays', (t) => withEstimate((store, call) => {
  call('estimate.accept', { requestId: 'accept' });
  const draws = drawsStoreFor(store);
  const saved = () => {
    const record = draws.read(jobId)!;
    return { bytes: readFileSync(join(store.directory, 'draws.json')), revision: record.revision, contract: record.book.contract ?? null, history: record.history.map((entry) => entry.requestId) };
  };
  let held = true;
  const renames = heldSignedCopies(t, store, () => held);
  const run = (name: string, input: Record<string, unknown>) => runOperation(store, name, { jobId, ...input }, actor, () => now, () => '2026-12-01');
  const copy = (text: string) => ({ document: { fileName: 'synthetic-signed.txt', mediaType: 'text/plain' }, documentBase64: Buffer.from(text).toString('base64') });

  // A signing recorded together with its copy: nothing is signed while the copy cannot be published.
  const before = saved();
  const signing = { requestId: 'signed-with-copy', baseRevision: before.revision, signedBy: 'Synthetic Customer', signedOn: '2026-12-01', ...copy('synthetic signed copy one') };
  assertCopyBusy(run('contract.record_signed', signing), store);
  assert.equal(renames.attempts(), 5, 'the shared bounded schedule');
  assert.deepEqual(saved(), before);
  assert.equal((result(run('contract.read', {})) as { data: { status: string } }).data.status, 'not_signed');
  // Validation and stale refusals keep their answers without a publication attempt.
  const invalid = run('contract.record_signed', { ...signing, requestId: 'signed-invalid', document: { fileName: 'x.txt' } });
  assert.ok(!invalid.ok);
  assert.equal(invalid.error.code, 'document_invalid');
  const stale = run('contract.record_signed', { ...signing, requestId: 'signed-stale', baseRevision: before.revision + 5 });
  assert.ok(!stale.ok);
  assert.equal(stale.error.code, 'stale_base_revision');
  assert.equal(renames.attempts(), 5);

  held = false;
  const recorded = result(run('contract.record_signed', signing)) as { revision: number; replayed: boolean };
  assert.deepEqual([recorded.revision, recorded.replayed], [before.revision + 1, false]);
  assert.equal((result(run('contract.record_signed', signing)) as { replayed: boolean }).replayed, true);
  assert.equal(renames.attempts(), 6, 'one publication for the commit, none for the replay');
  assert.equal((result(run('contract.read', {})) as { data: { status: string } }).data.status, 'signed_copy_attached');

  // A copy attached later to a signing recorded without one.
  const voided = result(run('contract.void_signing', { requestId: 'void', baseRevision: recorded.revision, reason: 'Synthetic re-sign' })) as { revision: number };
  const resigned = result(run('contract.record_signed', { requestId: 'signed-later', baseRevision: voided.revision, signedBy: 'Synthetic Customer', signedOn: '2026-12-01' })) as { revision: number };
  const pending = saved();
  held = true;
  const attach = { requestId: 'attach-later', baseRevision: resigned.revision, ...copy('synthetic signed copy two') };
  assertCopyBusy(run('contract.attach_signed_copy', attach), store);
  assert.equal(renames.attempts(), 11);
  assert.deepEqual(saved(), pending);
  assert.equal((result(run('contract.read', {})) as { data: { status: string } }).data.status, 'signed_copy_pending');

  held = false;
  const attached = result(run('contract.attach_signed_copy', attach)) as { revision: number; replayed: boolean };
  assert.deepEqual([attached.revision, attached.replayed], [resigned.revision + 1, false]);
  assert.equal((result(run('contract.attach_signed_copy', attach)) as { replayed: boolean }).replayed, true);
  assert.equal(renames.attempts(), 12);
  const read = result(run('contract.read_signed_copy', {})) as { data: { bytesBase64: string } };
  assert.equal(Buffer.from(read.data.bytesBase64, 'base64').toString(), 'synthetic signed copy two');
}));
