import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import type { OperationAnswer } from '../server/operations.ts';
import { issueBlockers } from '../src/draws/engine.ts';
import { callDrawsOperation, drawsBillingReads, readDrawsStanding } from '../src/draws/http-transport.ts';
import { readJobs, type JobListEntry } from '../src/jobs/list.ts';
import type { Packet } from '../src/jobs/packet.ts';
import { findScheduleTemplate } from '../src/schedule/templates.ts';
import { readContractStanding, readSignedCopy } from '../src/ui/contract-transport.ts';
import { readPreviewPacket, readPreviewSelection } from '../src/ui/preview-read.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const jobId = 'synthetic-proposal-to-draw';
const actor = 'Synthetic proposal agent';
const signer = { signedBy: 'Synthetic Customer', signedOn: '2020-02-29' };
const plan = Buffer.from('Synthetic marked-up plan');
const signedCopy = Buffer.from('Synthetic signed contract');
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

type Input = Record<string, unknown>;
type Call = (name: string, input: Input) => Promise<OperationAnswer>;
type Revision = { revision: number };
type FrozenPacket = Omit<Packet, 'contract'> & { digest: string; contract: { wording: string; terms: unknown } };
type Issue = Revision & { invoice: { invoiceId: string; number: string } };

function ok<T = Revision>(answer: { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }): T {
  if (!answer.ok) assert.fail(answer.error.code + ': ' + answer.error.message);
  return answer.result as T;
}

function refuses(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false);
  assert.equal(answer.error.code, code, answer.error.message);
}

test('proposal to signed contract to Draw through the real CLI, MCP and app transports', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'projects-gaps-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => {
      response.writeHead(500).end(error.message);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = 'http://127.0.0.1:' + address.port;
  const appFetch = ((path, init) => fetch(api + String(path), init)) as typeof fetch;
  const client = new Client({ name: 'projects-gaps-test', version: '0.0.0' });
  t.after(async () => {
    try {
      await client.close();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  const cli = async (name: string, input: Input, file?: string): Promise<OperationAnswer> => {
    const args = ['--experimental-strip-types', 'agent/projects.ts', name, '--input', JSON.stringify(input)];
    if (file) args.push('--file', file);
    const { stdout, code } = await new Promise<{ stdout: string; code: number | string }>((resolve) => {
      execFile(process.execPath, args, {
        cwd: root, timeout: 30_000, env: { ...process.env, PROJECTS_API: api, PROJECTS_ACTOR_LABEL: actor },
      }, (error, stdout) => resolve({ stdout, code: error?.code ?? 0 }));
    });
    assert.ok(stdout, name + ' CLI exit ' + code);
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
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe',
    args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api, '--actor-label', actor],
  }));

  let jobRevision = 1;
  let drawRevision = 0;
  const edit = async (call: Call, name: string, requestId: string, fields: Input) => {
    jobRevision = ok(await call(name, { jobId, baseRevision: jobRevision, requestId, ...fields })).revision;
  };
  const drawRequest = (requestId: string, fields: Input = {}) => ({ jobId, baseRevision: drawRevision, requestId, ...fields });
  const write = async <T extends Revision = Revision>(call: Call, name: string, requestId: string, fields: Input) => {
    const result = ok<T>(await call(name, drawRequest(requestId, fields)));
    drawRevision = result.revision;
    return result;
  };
  const accept = async (call: Call, requestId: string) => {
    drawRevision = ok(await call('estimate.accept', {
      jobId, requestId, estimateRevision: jobRevision, pricing: 'fixed_price', contingencyCents: 50_000,
    })).revision;
  };
  const stage = async (expected: JobListEntry['stage']) => {
    const rows = await readJobs(appFetch);
    assert.equal(rows?.find((row) => row.jobId === jobId)?.stage, expected);
  };
  const standing = async (status: string) => {
    const read = await readContractStanding(jobId, appFetch);
    if (!read.ok) assert.fail(read.message);
    assert.equal(read.value.revision, drawRevision);
    assert.equal(read.value.data.status, status);
    return read.value.data;
  };
  const prepareDraw = async (drawId: string) => {
    await write(mcp, 'draws.create_draft', 'new-' + drawId, { drawId });
    await write(cli, 'draws.set_line_amount', 'amount-' + drawId, { drawId, lineId: 'materials', currentCents: 5_500 });
  };
  const blockers = async (drawId: string, expected: string[]) => {
    const fromApp = await readDrawsStanding(jobId, appFetch);
    assert.equal(fromApp.kind, 'accepted');
    assert.equal(fromApp.state.revision, drawRevision);
    assert.deepEqual(issueBlockers(fromApp.state.book, drawId), expected);
    const fromApi = ok<{ data: { blockers: string[] } }>(await callDrawsOperation('draws.get_draw', { jobId, drawId }, appFetch));
    assert.deepEqual(fromApi.data.blockers, expected);
  };

  const contractPack = (body: string) => ({ schema: 'wording-pack/v1', source: 'Synthetic', papers: { 'contract.terms': { body } } });
  refuses(await mcp('documents.load_wording', { baseRevision: 1, requestId: 'invalid-wording', pack: contractPack('{amout}') }), 'contract_text_invalid');
  ok(await cli('documents.load_wording', { baseRevision: 1, requestId: 'initial-wording', pack: contractPack('Contract amount is {contractAmount}.') }));
  const settings = ok(await cli('billing.update_settings', {
    baseRevision: 1, requestId: 'settings',
    business: { name: 'Synthetic Builder', address: '100 Synthetic Way', signerName: 'Synthetic Signer', signerTitle: 'Manager' },
  }));
  ok(await mcp('job.create', { jobId }));
  await edit(cli, 'job.update_details', 'details', { customerName: signer.signedBy, siteLabel: 'Synthetic Job Site' });
  await edit(mcp, 'document.attach', 'plan', { documentId: 'plan', name: 'synthetic-plan.txt', bytesBase64: plan.toString('base64') });
  await edit(cli, 'estimate.start', 'start', {});
  await edit(mcp, 'estimate.set_quantity', 'doors', { lineId: 'exterior-doors', quantity: 3 });
  await edit(cli, 'estimate.set_tax_rate', 'estimate-tax', { taxRateBps: 825 });
  await stage('prospect');
  await edit(cli, 'proposal.put_row', 'specification', { list: 'specifications', rowId: 'spec', text: 'Use the listed finish.' });
  await edit(mcp, 'proposal.put_row', 'permit', { list: 'owner_paid', rowId: 'permit', text: 'Building permit', costCents: 50_000 });
  await edit(cli, 'proposal.put_row', 'unknown', { list: 'owner_paid', rowId: 'street', text: 'Street use permit' });
  await edit(mcp, 'proposal.put_row', 'guards', { list: 'exclusions', rowId: 'guards', text: 'Gutter guards', costCents: 15_000 });
  await edit(cli, 'proposal.put_row', 'landscaping', { list: 'exclusions', rowId: 'landscaping', text: 'Landscaping' });
  await edit(mcp, 'proposal.put_row', 'access', { list: 'owner_obligations', rowId: 'access', text: 'Provide site access.' });
  await edit(cli, 'proposal.put_row', 'furnished-tile', { list: 'customer_furnished', rowId: 'tile', text: 'Floor tile, selected by the customer' });
  await edit(mcp, 'proposal.put_row', 'furnished-fixtures', { list: 'customer_furnished', rowId: 'fixtures', text: 'Light fixtures' });
  await edit(cli, 'proposal.put_row', 'furnished-sink', { list: 'customer_furnished', rowId: 'sink', text: 'Utility sink' });
  await edit(mcp, 'proposal.remove_row', 'remove-sink', { list: 'customer_furnished', rowId: 'sink' });
  for (const [transport, costCents] of [[cli, 0], [mcp, null]] as const) {
    refuses(await transport('proposal.put_row', {
      jobId, baseRevision: jobRevision, requestId: `furnished-amount-${costCents}`, list: 'customer_furnished', rowId: 'tile', text: 'Floor tile', costCents,
    }), 'invalid_input');
  }
  await edit(cli, 'proposal.put_row', 'temporary', { list: 'specifications', rowId: 'temporary', text: 'Temporary specification' });
  await edit(mcp, 'proposal.remove_row', 'remove-temporary', { list: 'specifications', rowId: 'temporary' });
  await edit(cli, 'proposal.set_schedule_template', 'schedule', { scheduleTemplateId: 'house-build-starter' });
  await edit(mcp, 'proposal.set_plans', 'choose-plan', { plans: { documentIds: ['plan'] } });

  const { packet: proposal } = ok<{ packet: Packet }>(await cli('preview.read', { jobId }));
  assert.deepEqual(await readPreviewPacket(jobId, jobRevision, appFetch), proposal);
  assert.equal(proposal.contractorChargeCents, 184_566);
  assert.equal(proposal.lines.reduce((sum, line) => sum + line.chargeCents, 0), 170_500);
  assert.deepEqual(proposal.ownerPaid.map(({ text, costCents, contractorChargeCents }) => [text, costCents, contractorChargeCents]), [
    ['Building permit', 50_000, 0], ['Street use permit', null, 0],
  ]);
  assert.equal(proposal.ownerPaidKnownCents, 50_000);
  assert.equal(proposal.ownerPaidUnknownCount, 1);
  assert.deepEqual(proposal.exclusions.map(({ text, costCents }) => [text, costCents]), [['Gutter guards', 15_000], ['Landscaping', null]]);
  assert.deepEqual(proposal.schedule, findScheduleTemplate('house-build-starter'));
  assert.deepEqual(proposal.plans, [{ id: 'plan', name: 'synthetic-plan.txt', sha256: sha256(plan) }]);
  assert.deepEqual(proposal.specifications.map(({ text }) => text), ['Use the listed finish.']);
  assert.deepEqual(proposal.ownerObligations.map(({ text }) => text), ['Provide site access.']);
  assert.deepEqual(proposal.customerFurnished, [{ id: 'tile', text: 'Floor tile, selected by the customer' }, { id: 'fixtures', text: 'Light fixtures' }]);
  assert.doesNotMatch(JSON.stringify(proposal), /Sample/i);

  ok(await mcp('schedule.start', { jobId, requestId: 'start-dated', anchorDate: '2040-06-04' }));
  const dated = ok<{ packet: Packet; accepted: boolean; currentAcceptance: boolean }>(await cli('preview.read', { jobId }));
  assert.deepEqual(ok(await mcp('preview.read', { jobId })), dated);
  assert.equal(dated.accepted, false);
  assert.equal(dated.currentAcceptance, false);
  assert.equal(dated.packet.datedSchedule?.[0]?.tasks[0]?.start, '2040-06-04');
  assert.deepEqual(dated.packet.schedule, proposal.schedule);
  assert.deepEqual(await readPreviewSelection(jobId, jobRevision, appFetch, true), { packet: dated.packet, currentAcceptance: false });
  assert.deepEqual(await readPreviewPacket(jobId, jobRevision, appFetch), proposal);
  assert.equal(await readPreviewSelection(jobId, jobRevision, async () => { throw new TypeError('transport unavailable'); }, true), null);

  const originalRevision = jobRevision;
  await accept(mcp, 'accept');
  await stage('accepted');
  refuses(await cli('proposal.put_row', { jobId, baseRevision: jobRevision, requestId: 'locked-edit', list: 'specifications', rowId: 'spec', text: 'Changed' }), 'estimate_locked');
  const { packet: first } = ok<{ packet: FrozenPacket }>(await mcp('preview.read', { jobId }));
  assert.match(first.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(first.contract.terms, { pricing: 'fixed_price', contingencyCents: 50_000, costPlusLines: [] });
  assert.equal(first.contract.wording, 'Contract amount is $1,845.66.');
  assert.deepEqual(first.datedSchedule, dated.packet.datedSchedule);
  assert.deepEqual(first.customerFurnished, proposal.customerFurnished);
  assert.equal(first.contractorChargeCents, proposal.contractorChargeCents);
  assert.deepEqual(await readPreviewPacket(jobId, originalRevision, appFetch), first);
  await prepareDraw('first');
  await blockers('first', ['contract_not_signed']);
  const unsigned = drawRequest('try-unsigned', { drawId: 'first' });
  refuses(await cli('draws.issue_draw', unsigned), 'contract_not_signed');
  refuses(await mcp('draws.issue_draw', unsigned), 'contract_not_signed');
  await blockers('first', ['contract_not_signed']);
  assert.deepEqual(ok<{ invoices: unknown[] }>(await mcp('billing.list_invoices', { jobId })).invoices, []);

  refuses(await cli('contract.record_signed', drawRequest('future', { ...signer, signedOn: '9999-01-01' })), 'signed_date_invalid');
  const signingRequest = drawRequest('sign-first', { ...signer, estimateRevision: originalRevision });
  const signature = ok<Revision & { data: unknown }>(await mcp('contract.record_signed', signingRequest));
  drawRevision = signature.revision;
  refuses(await cli('contract.record_signed', drawRequest('duplicate-sign', signer)), 'contract_already_signed');
  const replay = ok<typeof signature & { replayed: boolean }>(await cli('contract.record_signed', signingRequest));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data, signature.data);
  assert.equal((await standing('signed_copy_pending')).packetDigest, first.digest);
  await stage('signed');
  const listed = ok<{ jobs: JobListEntry[] }>(await cli('job.list', {}));
  assert.equal(listed.jobs[0]?.stage, 'signed');
  assert.deepEqual(ok(await mcp('job.list', {})), listed);
  await blockers('first', []);

  const file = join(directory, 'signed-contract.txt');
  await writeFile(file, signedCopy);
  await write((name, input) => cli(name, input, file), 'contract.attach_signed_copy', 'attach', {});
  const document = { fileName: 'signed-contract.txt', mediaType: 'text/plain' };
  refuses(await mcp('contract.attach_signed_copy', drawRequest('attach-again', { document, documentBase64: signedCopy.toString('base64') })), 'contract_document_exists');
  const attached = (await standing('signed_copy_attached')).signings[0];
  assert.ok(attached);
  const copy = ok<{ data: { sha256: string; bytesBase64: string } }>(await mcp('contract.read_signed_copy', { jobId })).data;
  assert.equal(copy.sha256, sha256(signedCopy));
  assert.deepEqual(Buffer.from(copy.bytesBase64, 'base64'), signedCopy);
  const appCopy = await readSignedCopy(jobId, attached, appFetch);
  assert.ok(appCopy.ok);
  assert.deepEqual(Buffer.from(appCopy.value.bytes), signedCopy);

  const issued = await write<Issue>(cli, 'draws.issue_draw', 'issue-first', { drawId: 'first' });
  assert.equal(issued.invoice.number, 'INV-0001');
  const reprint = () => drawsBillingReads(jobId, appFetch).readInvoice(issued.invoice.invoiceId);
  const invoice = await reprint();
  assert.ok(invoice.ok);
  assert.equal(invoice.value.face.totalCents, 5_500);
  assert.deepEqual([invoice.value.face.subtotalCents, invoice.value.face.taxCents], [5_081, 419]);

  await write(mcp, 'estimate.unlock', 'unlock-unchanged', { reason: 'Review synthetic estimate' });
  await accept(cli, 'accept-unchanged');
  await standing('signed_copy_attached');
  await stage('signed');
  assert.deepEqual(await readPreviewPacket(jobId, originalRevision, appFetch), first);

  ok(await mcp('documents.load_wording', { baseRevision: 2, requestId: 'changed-wording', pack: contractPack('New amount {contractAmount}.') }));
  ok(await mcp('billing.update_settings', { baseRevision: settings.revision, requestId: 'change-settings',
    business: { name: 'Renamed Synthetic Builder' },
  }));
  await edit(cli, 'estimate.rename_line', 'rename', { lineId: 'materials', name: 'Renamed Materials' });
  assert.deepEqual(await readPreviewPacket(jobId, originalRevision, appFetch), first);
  await write(mcp, 'estimate.unlock', 'unlock-change', { reason: 'Update synthetic scope' });
  await standing('signed_copy_attached');
  await stage('signed');
  await edit(cli, 'proposal.set_schedule_template', 'clear-template', { scheduleTemplateId: null });
  await edit(mcp, 'document.remove', 'remove-plan', { documentId: 'plan' });
  assert.deepEqual(await readPreviewPacket(jobId, originalRevision, appFetch), first);
  await prepareDraw('unlocked');
  const unlocked = await write<Issue>(mcp, 'draws.issue_draw', 'issue-while-unlocked', { drawId: 'unlocked' });
  assert.equal(unlocked.invoice.number, 'INV-0002');

  await edit(cli, 'estimate.set_quantity', 'four-doors', { lineId: 'exterior-doors', quantity: 4 });
  await accept(mcp, 'accept-change');
  const second = await readPreviewPacket(jobId, jobRevision, appFetch);
  assert.equal(second?.contractorChargeCents, 238_150);
  assert.match(second?.digest ?? '', /^[a-f0-9]{64}$/);
  assert.notEqual(second?.digest, first.digest);
  assert.equal(second?.contract?.wording, 'New amount $2,381.50.');
  assert.equal((await standing('needs_signature')).packetDigest, second?.digest);
  await stage('accepted');
  await prepareDraw('changed');
  await blockers('changed', ['contract_not_signed']);
  refuses(await mcp('draws.issue_draw', drawRequest('changed-unsigned', { drawId: 'changed' })), 'contract_not_signed');
  await write(cli, 'contract.record_signed', 'sign-new', signer);
  await blockers('changed', []);
  assert.deepEqual((await standing('signed_copy_pending')).signings.map(({ packetDigest }) => packetDigest), [first.digest, second?.digest]);
  const changed = await write<Issue>(mcp, 'draws.issue_draw', 'issue-changed', { drawId: 'changed' });
  assert.equal(changed.invoice.number, 'INV-0003');

  await write(cli, 'contract.void_signing', 'void-new', { reason: 'Synthetic correction' });
  await stage('accepted');
  await prepareDraw('after-void');
  await blockers('after-void', ['contract_not_signed']);
  refuses(await cli('draws.issue_draw', drawRequest('try-after-void', { drawId: 'after-void' })), 'contract_not_signed');
  assert.deepEqual(await readPreviewPacket(jobId, originalRevision, appFetch), first);
  assert.deepEqual(await reprint(), invoice);
});
