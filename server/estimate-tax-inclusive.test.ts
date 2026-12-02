import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DrawBook } from '../src/draws/model.ts';
import { buildPacket, estimatePacketDigest } from '../src/jobs/packet.ts';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import { starterTemplate } from '../src/estimate/templates.ts';
import { readEstimateDraft } from '../src/estimate/model.ts';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation } from './operations.ts';

test('the worked estimate carries $1,899.00 through acceptance and the two original line IDs into Draws', () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-inclusive-'));
  try {
    const store = createJobStore(directory);
    const jobId = 'synthetic-estimate-inclusive';
    const call = (name: string, fields: Record<string, unknown> = {}) => runOperation(store, name, { jobId, ...fields }, { kind: 'agent' });
    const ok = (name: string, fields?: Record<string, unknown>) => {
      const answer = call(name, fields);
      if (!answer.ok) assert.fail(`${answer.error.code}: ${answer.error.message}`);
      return answer.result;
    };
    ok('job.create', { customerName: 'Synthetic Customer', siteLabel: 'Synthetic Site' });
    ok('estimate.start', { baseRevision: 1, requestId: 'start' });
    const saved = store.readJob(jobId)!;
    const draft = readEstimateDraft(saved.snapshot.draft!);
    const snapshot: JobSnapshot = { ...saved.snapshot, draft: { ...draft, defaultMarkupBps: 2000, taxRateBps: 825,
      lines: draft.lines.slice(0, 2).map((line, index) => ({ ...line, quantityThousandths: 1000,
        unitCostCents: index === 0 ? 100_000 : 50_000, markupBps: null, taxable: index === 0 })),
    } };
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
    const { book } = ok('estimate.accept', { estimateRevision: 3, requestId: 'accept' }) as { book: DrawBook };
    assert.deepEqual(book.lines.map(({ lineId, approvedCents }) => [lineId, approvedCents]), [['materials', 129_900], ['carpet', 60_000]]);
    const { packet } = ok('preview.read') as { packet: typeof working };
    assert.deepEqual(packet.amounts, amounts);
    assert.deepEqual(packet.lines, working.lines);
    assert.equal(packet.contractorChargeCents, 189_900);
    assert.equal(packet.digest, estimatePacketDigest(packet));
    assert.deepEqual((ok('estimate.lock_status') as { packet: typeof packet }).packet, packet);
    const { data } = ok('draws.get_book') as { data: { summary: { contractCents: number } } };
    assert.equal(data.summary.contractCents, 189_900);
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
        ...snapshot, draft: { ...draft, lines: [priced] },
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
