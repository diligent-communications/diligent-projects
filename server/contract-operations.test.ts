import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { contractOpensBilling, readContract, recordContractSigning } from '../src/draws/contract.ts';
import { syntheticDrawBook } from '../src/draws/fixtures.ts';
import { createJobStore } from './job-store.ts';
import { httpStatus, runOperation, type OperationAnswer } from './operations.ts';

const actor = { kind: 'agent' } as const;
const now = '2026-12-01T19:00:00.000Z';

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
