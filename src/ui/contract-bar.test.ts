import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import type { ContractStatus } from '../draws/contract.ts';
import type { ContractSigning } from '../draws/model.ts';
import { changeContract, type ContractStanding } from './contract-transport.ts';

let vite: ViteDevServer;
before(async () => {
  vite = await createServer({ root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent',
    appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
});
after(async () => { await vite?.close(); });

const signing: ContractSigning = {
  signingId: 'synthetic-signing', requestId: 'synthetic-signing', estimateRevision: 7, packetDigest: 'same-content',
  signedBy: 'Synthetic Owner', signedOn: '2026-11-01', recordedAt: '2026-11-02T00:00:00Z',
  actor: { kind: 'person' }, void: null, document: null,
};

function standing(status: ContractStatus, signings: ContractSigning[] = []): ContractStanding {
  return { jobId: 'synthetic-job', revision: status === 'not_accepted' ? null : 9, data: {
    status, acceptedRevision: status === 'not_accepted' ? null : 8,
    packetDigest: status === 'needs_signature' ? 'new-content' : 'same-content', signings,
  } };
}

test('the contract bar shows five states and the matching actions, including the same packet at a later revision', async () => {
  const { contractBarState } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as typeof import('./ContractBar.tsx');
  for (const [value, label, action, canVoid] of [
    [standing('not_accepted'), 'Not accepted', null, false],
    [standing('not_signed'), 'Not signed', 'record', false],
    [standing('needs_signature', [signing]), 'Signed revision 7 · needs a new signature', 'record', false],
    [standing('signed_copy_pending', [signing]), 'Signed by Synthetic Owner · 2026-11-01 · copy pending', 'attach', true],
    [standing('signed_copy_attached', [{ ...signing, document: { fileName: 'signed.pdf', mediaType: 'application/pdf', sha256: 'a'.repeat(64), byteLength: 100 } }]),
      'Signed by Synthetic Owner · 2026-11-01 · signed copy attached', 'open', true],
  ] as const) {
    const state = contractBarState(value);
    assert.equal(state.label, label);
    assert.equal(state.action, action);
    assert.equal(Boolean(state.signing), canVoid);
  }
});

test('the inline confirm can only write the job, Draw book revision, and acceptance that opened it', async () => {
  const { activeContractConfirmation } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as typeof import('./ContractBar.tsx');
  for (const [kind, original] of [['record', standing('not_signed')], ['void', standing('signed_copy_pending', [signing])]] as const) {
    const confirm = { kind, standing: original };
    assert.equal(activeContractConfirmation(confirm, original), confirm);
    assert.equal(activeContractConfirmation(confirm, { ...original, jobId: 'another-job' }), null);
    assert.equal(activeContractConfirmation(confirm, { ...original, revision: 10 }), null);
    assert.equal(activeContractConfirmation(confirm, { ...original, data: { ...original.data, acceptedRevision: 10 } }), null);
    assert.equal(activeContractConfirmation(confirm, { ...original, data: { ...original.data, packetDigest: 'another-packet' } }), null);
    assert.equal(activeContractConfirmation(confirm, standing('not_accepted')), null);
    const fetcher: typeof fetch = async (url, init) => {
      assert.equal(url, kind === 'record' ? '/api/operations/contract.record_signed' : '/api/operations/contract.void_signing');
      const { input, actor } = JSON.parse(String(init?.body));
      assert.deepEqual(actor, { kind: 'person' });
      assert.equal(input.jobId, original.jobId);
      assert.equal(input.baseRevision, original.revision);
      assert.ok(input.requestId);
      if (kind === 'record') assert.equal(input.estimateRevision, original.data.acceptedRevision);
      else assert.equal(input.reason, 'Synthetic correction');
      return Response.json({ ok: true });
    };
    const change = kind === 'record' ? { kind, signedBy: signing.signedBy, signedOn: signing.signedOn } as const
      : { kind, reason: 'Synthetic correction' } as const;
    assert.equal((await changeContract(confirm.standing, change, fetcher)).ok, true);
  }
});
