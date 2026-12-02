import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ContractStatus } from '../src/draws/contract.ts';
import { callDrawsOperation, drawsBillingReads, readDrawsStanding } from '../src/draws/http-transport.ts';
import type { ContractSigning, DrawPacketSnapshot } from '../src/draws/model.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import type { OperationAnswer } from '../server/operations.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const actor = 'Synthetic contract agent';
const signedBy = 'Synthetic Customer';
const signedOn = '2020-02-29';
const copy = Buffer.from('Synthetic signed contract copy');
const copyDigest = createHash('sha256').update(copy).digest('hex');
const upload = { documentBase64: copy.toString('base64'), document: { fileName: 'signed.txt', mediaType: 'text/plain' } };

type Inputs = Record<string, unknown>;
type Call = (name: string, input: Inputs) => Promise<OperationAnswer>;
type Revision = { revision: number };
type ContractRead = { revision: number | null; data: { status: ContractStatus; acceptedRevision: number | null; packetDigest: string | null; signings: ContractSigning[] } };
type ContractWrite = Revision & { replayed: boolean; data: { signing: ContractSigning } };

function ok<T = Revision>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
}

function refuses(answer: OperationAnswer, code: string) {
  if (answer.ok) assert.fail(`${answer.operation} should refuse with ${code}`);
  assert.equal(answer.error.code, code, answer.error.message);
}

test('the CLI and MCP share contract standing, signing identity, copies and void history without changing issued documents', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-contract-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => {
      response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error.message }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const appFetch = ((path, init) => fetch(`${api}${String(path)}`, init)) as typeof fetch;
  const transport = new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api, '--actor-label', actor],
  });
  const client = new Client({ name: 'contract-test', version: '0.0.0' });
  const cli = async (name: string, input: Inputs, file?: string): Promise<OperationAnswer> => {
    const args = ['--experimental-strip-types', 'agent/projects.ts', name, '--input', JSON.stringify(input)];
    if (file) args.push('--file', file);
    const { stdout, code } = await new Promise<{ stdout: string; code: number | string }>((resolve) => {
      execFile(process.execPath, args, {
        cwd: root, timeout: 30_000, env: { ...process.env, PROJECTS_API: api, PROJECTS_ACTOR_LABEL: actor },
      }, (error, stdout) => resolve({ stdout, code: error?.code ?? 0 }));
    });
    assert.ok(stdout, `${name} CLI exit ${code}`);
    const answer = JSON.parse(stdout) as OperationAnswer;
    assert.equal(code, answer.ok ? 0 : 1, name);
    return answer;
  };
  const mcp: Call = async (name, input) => {
    const response = await client.callTool({ name: name.replace('.', '_'), arguments: input });
    const answer = response.structuredContent as OperationAnswer;
    assert.ok(answer, JSON.stringify(response.content));
    assert.equal(response.isError === true, !answer.ok, name);
    return answer;
  };
  const jobId = 'synthetic-signing';
  const drawId = 'synthetic-first-draw';
  let revision = 0;
  const read = async (call: Call, status: ContractStatus) => {
    const result = ok<ContractRead>(await call('contract.read', { jobId }));
    assert.equal(result.data.status, status);
    assert.equal(result.revision, revision || null);
    return result.data;
  };
  const request = (requestId: string, fields: Inputs = {}) => ({ jobId, requestId, baseRevision: revision, ...fields });
  const drawWrite = async (name: string, requestId: string, fields: Inputs) => {
    const result = ok<Revision & { invoice?: { invoiceId: string } }>(await cli(name, request(requestId, fields)));
    revision = result.revision;
    return result;
  };

  try {
    await client.connect(transport);
    ok(await cli('job.create', { jobId, customerName: signedBy, siteLabel: 'Synthetic Job Site' }));
    assert.deepEqual(await read(cli, 'not_accepted'), { status: 'not_accepted', acceptedRevision: null, packetDigest: null, signings: [] });
    refuses(await mcp('contract.record_signed', { jobId, baseRevision: 1, requestId: 'too-early', signedBy, signedOn }), 'estimate_not_accepted');
    const started = ok(await mcp('estimate.start', { jobId, baseRevision: 1, requestId: 'start' }));
    const quantity = ok(await cli('estimate.set_quantity', { jobId, baseRevision: started.revision, requestId: 'price', lineId: 'exterior-doors', quantity: 3 }));
    const accept = async (estimateRevision: number, requestId: string) => {
      revision = ok(await mcp('estimate.accept', { jobId, requestId, estimateRevision })).revision;
    };
    const priced = ok(await cli('estimate.set_tax_rate', { jobId, baseRevision: quantity.revision, requestId: 'rate', taxRateBps: 825 }));
    await accept(priced.revision, 'accept');
    const accepted = await read(mcp, 'not_signed');
    assert.equal(accepted.acceptedRevision, priced.revision);
    const { packet } = ok<{ packet: { digest: string } }>(await mcp('preview.read', { jobId }));
    assert.match(packet.digest, /^[a-f0-9]{64}$/);
    assert.equal(accepted.packetDigest, packet.digest);
    const filePath = join(directory, 'signed.txt');
    await writeFile(filePath, copy);

    await drawWrite('draws.create_draft', 'new-draw', { drawId });
    await drawWrite('draws.set_line_amount', 'bill', { drawId, lineId: 'materials', currentCents: 11000 });
    const record = request('first-signing', { signedBy: ` ${signedBy} `, signedOn, estimateRevision: priced.revision });
    const first = ok<ContractWrite>(await cli('contract.record_signed', record));
    revision = first.revision;
    const { invoice } = await drawWrite('draws.issue_draw', 'issue', { drawId });
    assert.ok(invoice);
    const billing = drawsBillingReads(jobId, appFetch);
    const frozenDigests = async () => {
      const standing = await readDrawsStanding(jobId, appFetch);
      assert.equal(standing.kind, 'accepted');
      const draw = standing.state.book.draws.find((item) => item.drawId === drawId);
      assert.equal(draw?.status, 'issued');
      const face = await billing.readInvoice(invoice.invoiceId);
      assert.ok(face.ok);
      assert.equal(face.value.face.totalCents, 11000);
      assert.deepEqual([face.value.face.subtotalCents, face.value.face.taxCents], [10_162, 838]);
      const packet = ok<{ data: DrawPacketSnapshot }>(await callDrawsOperation('draws.reprint_packet', { jobId, drawId }, appFetch));
      return [createHash('sha256').update(JSON.stringify(draw)).digest('hex'), face.value.digest, packet.data.digest];
    };
    const frozen = await frozenDigests();
    for (const digest of frozen) assert.match(digest, /^[0-9a-f]{64}$/);
    const contract = async (call: Call, name: string, input: Inputs) => {
      const result = await call(`contract.${name}`, input);
      assert.deepEqual(await frozenDigests(), frozen, name);
      return result;
    };
    const status = (call: Call, value: ContractStatus) => read((name, input) => contract(call, name.slice('contract.'.length), input), value);

    const original = first.data.signing;
    assert.deepEqual(original, {
      signingId: 'first-signing', estimateRevision: priced.revision, packetDigest: packet.digest, signedBy, signedOn,
      recordedAt: original.recordedAt, actor: { kind: 'agent', label: actor }, requestId: 'first-signing', document: null, void: null,
    });
    assert.ok(Number.isFinite(Date.parse(original.recordedAt)));
    assert.deepEqual((await status(mcp, 'signed_copy_pending')).signings, [original]);
    refuses(await contract(mcp, 'record_signed', request('second-live', { signedBy, signedOn })), 'contract_already_signed');
    refuses(await contract(mcp, 'read_signed_copy', { jobId }), 'unknown_document');

    const attach = request('attach-first', { document: upload.document });
    const attached = ok<ContractWrite>(await contract((name, input) => cli(name, input, filePath), 'attach_signed_copy', attach));
    revision = attached.revision;
    const attachReplay = ok<ContractWrite>(await contract(mcp, 'attach_signed_copy', { ...attach, ...upload }));
    assert.equal(attachReplay.replayed, true);
    assert.deepEqual(attachReplay.data, attached.data);
    const replay = ok<ContractWrite>(await contract(mcp, 'record_signed', record));
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, first.revision);
    assert.deepEqual(replay.data, first.data);
    const storedCopy = { signingId: original.signingId, document: { ...upload.document, byteLength: copy.length, sha256: copyDigest }, sha256: copyDigest, bytesBase64: upload.documentBase64 };
    assert.deepEqual(ok<{ data: unknown }>(await contract(cli, 'read_signed_copy', { jobId })).data, storedCopy);
    assert.deepEqual(ok<{ data: unknown }>(await contract(mcp, 'read_signed_copy', { jobId })).data, storedCopy);
    assert.equal((await status(cli, 'signed_copy_attached')).signings.length, 1);
    refuses(await contract(mcp, 'attach_signed_copy', request('attach-duplicate', upload)), 'contract_document_exists');
    refuses(await contract(cli, 'void_signing', request('blank-reason', { reason: ' ' })), 'void_reason_required');

    await drawWrite('estimate.unlock', 'unlock-unchanged', { reason: 'Synthetic review' });
    await status(mcp, 'signed_copy_attached');
    refuses(await contract(mcp, 'record_signed', request('while-unlocked', { signedBy, signedOn })), 'estimate_unlocked');
    await accept(priced.revision, 'accept-unchanged');
    await status(cli, 'signed_copy_attached');
    await drawWrite('estimate.unlock', 'unlock-change', { reason: 'Synthetic price change' });
    const newPrice = ok(await mcp('estimate.set_quantity', { jobId, baseRevision: priced.revision, requestId: 'new-price', lineId: 'exterior-doors', quantity: 4 }));
    await accept(newPrice.revision, 'accept-changed');
    await status(mcp, 'needs_signature');
    refuses(await contract(cli, 'record_signed', request('future', { signedBy, signedOn: '9999-01-01' })), 'signed_date_invalid');
    refuses(await contract(mcp, 'record_signed', request('wrong-revision', { signedBy, signedOn, estimateRevision: newPrice.revision + 1 })), 'estimate_revision_changed');
    refuses(await contract(cli, 'read_signed_copy', { jobId }), 'unknown_document');
    assert.deepEqual(ok<{ data: unknown }>(await contract(mcp, 'read_signed_copy', { jobId, signingId: original.signingId })).data, storedCopy);
    const newSigning = ok<ContractWrite>(await contract(mcp, 'record_signed', request('new-signing', { signedBy, signedOn, ...upload })));
    revision = newSigning.revision;
    assert.equal(newSigning.data.signing.estimateRevision, newPrice.revision);
    assert.equal(newSigning.data.signing.document?.sha256, copyDigest);
    assert.equal((await status(cli, 'signed_copy_attached')).signings.length, 2);
    assert.deepEqual(await readdir(join(directory, 'bill-documents', jobId)), [copyDigest]);

    const voiding = request('void-new', { reason: ' Synthetic correction ' });
    const voided = ok<ContractWrite>(await contract(mcp, 'void_signing', voiding));
    revision = voided.revision;
    const voidAudit = voided.data.signing.void;
    assert.deepEqual(voidAudit, { voidedAt: voidAudit?.voidedAt, actor: { kind: 'agent', label: actor }, reason: 'Synthetic correction', requestId: 'void-new' });
    const voidReplay = ok<ContractWrite>(await contract(cli, 'void_signing', voiding));
    assert.equal(voidReplay.replayed, true);
    assert.deepEqual(voidReplay.data, voided.data);
    assert.equal((await status(mcp, 'needs_signature')).signings.length, 2);
    assert.equal(ok<{ data: { sha256: string } }>(await contract(cli, 'read_signed_copy', { jobId, signingId: newSigning.data.signing.signingId })).data.sha256, copyDigest);
  } finally {
    try {
      await client.close();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  }
});
