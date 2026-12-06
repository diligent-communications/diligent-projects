import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { loadSyntheticNoticeForm, syntheticNoticeFormPdf, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { runOperation, type OperationAnswer } from '../server/operations.ts';
import { frameContractPacket, type ContractPacketDocument } from '../src/documents/contract-packet.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { PdfFile, type PdfValue } from '../src/documents/pdf-page-import.ts';

useSyntheticNoticeForm({ before, after });

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const actor = { kind: 'agent', label: 'Synthetic draft setup agent' } as const;
const inflate = (bytes: Uint8Array) => new Uint8Array(inflateSync(bytes));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const formIssue = 'Washington L&I Notice to Customer form F625-030-000 is not loaded in this install.';
const termsIssue = 'Contract terms are not loaded in Settings > Documents.';
const defectIssue = 'Construction defect notice (RCW 64.50.050) is not loaded in Settings > Documents.';

let vite: ViteDevServer;
before(async () => {
  vite = await createViteServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
  });
});
after(async () => {
  await vite?.close();
});

type Read = PaperFile & { preview?: ContractPacketDocument; kept?: boolean; readiness?: { customerReady: boolean; issues: string[] } };

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  return answer.result as T;
}

function refusal(answer: OperationAnswer) {
  assert.equal(answer.ok, false, `${answer.operation} should refuse`);
  if (answer.ok) return assert.fail();
  return answer.error;
}

/** Every file of the store with its size and digest, so a refusal can be shown to have written nothing. */
function snapshot(directory: string, folder = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(directory, folder)).sort()) {
    const relative = folder ? `${folder}/${name}` : name;
    const full = join(directory, relative);
    if (statSync(full).isDirectory()) Object.assign(out, snapshot(directory, relative));
    else out[relative] = `${statSync(full).size}:${sha(readFileSync(full))}`;
  }
  return out;
}

type PageInfo = { content: string; xobjects: Map<string, PdfValue> };

function readPages(bytes: Uint8Array): PageInfo[] {
  const file = new PdfFile(bytes, inflate);
  const rootDict = file.dict(file.trailer.entries.get('Root'), 'Catalog');
  const kids = file.resolve(file.dict(rootDict.entries.get('Pages'), 'Pages').entries.get('Kids')) as { items: PdfValue[] };
  return kids.items.map((kid) => {
    const page = file.dict(kid, 'Page');
    const contents = file.object((page.entries.get('Contents') as { num: number }).num);
    const resources = file.dict(page.entries.get('Resources'), 'Resources');
    const xobjects = resources.entries.get('XObject');
    return { content: latin1(file.decode(contents.value, contents.stream!)), xobjects: xobjects?.kind === 'dict' ? xobjects.entries : new Map() };
  });
}

const shown = (content: string) => [...content.matchAll(/\(((?:[^()\\]|\\.)*)\) Tj/g)].map((match) => match[1]!.replace(/\\([()\\])/g, '$1'));

async function harness(t: TestContext, options: { wording: boolean; form: boolean }) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-draft-setup-'));
  const store = createJobStore(directory);
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, () => '2026-12-05T16:00:00.000Z', () => '2026-12-05');
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error: Error) => response.writeHead(500).end(error.message));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const client = new Client({ name: 'contract-draft-setup-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, stderr: 'pipe', args: ['--experimental-strip-types', 'agent/mcp-server.ts', '--api', api],
  }));

  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'business', business: { ...syntheticContractBusiness } }));
  if (options.wording) {
    const { terms, defectNotice, customerNotice } = syntheticContractWording;
    ok(call('documents.load_wording', { baseRevision: 1, requestId: 'wording', pack: {
      schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
      papers: {
        'contract.terms': { body: terms.body },
        'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body },
        'contract.customer_notice': { title: customerNotice.title, citation: customerNotice.citation, body: customerNotice.body, note: customerNotice.note },
      },
    } }));
  }
  if (options.form) loadSyntheticNoticeForm(call);
  const jobId = 'SYN-DRAFT-SETUP';
  ok(call('job.create', { jobId, customerName: 'Synthetic Family', siteLabel: '742 Cedar Lane' }));
  let revision = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' })).revision;
  revision = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: revision, requestId: 'tax', taxRateBps: 850 })).revision;
  const estimate = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [index, row] of estimate.rows.filter((candidate) => candidate.kind === 'line').entries()) {
    revision = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: revision, requestId: `q${index}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  const accepted = ok<{ revision: number }>(call('estimate.accept', { jobId, estimateRevision: revision, requestId: 'accept' }));
  const packetDigest = ok<{ packet: { digest: string } }>(call('estimate.lock_status', { jobId })).packet.digest;
  // The proposal is kept at acceptance's first read, as the app does before it offers a contract.
  ok(call('paper.estimate', { jobId }));
  const keep = (requestId: string) => call('contract.keep_paper', {
    jobId, baseRevision: accepted.revision, requestId, estimateRevision: revision, packetDigest,
  });
  const cli = (...args: string[]) => run(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', 'paper.contract', '--api', api, '--jobId', jobId, ...args], { cwd: root })
    .then((done) => ({ code: 0, stdout: done.stdout }), (error: { code: number; stdout: string }) => ({ code: error.code, stdout: error.stdout }));
  const mcp = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'paper_contract', arguments: { jobId, ...args } });
    return { isError: Boolean(result.isError), answer: (result.structuredContent ?? JSON.parse((result.content as Array<{ text: string }>)[0]!.text)) as OperationAnswer };
  };
  return { directory, jobId, call, keep, cli, mcp, revision };
}

test('both missing: plain paper.contract names the form first, then the wording, on every route, and writes nothing', async (t) => {
  const { directory, jobId, call, keep, cli, mcp, revision } = await harness(t, { wording: false, form: false });
  const before = snapshot(directory);
  const out = join(directory, 'scratch-contract.pdf');

  const http = refusal(call('paper.contract', { jobId }));
  assert.equal(http.code, 'paper_not_kept');
  const missing = (http.details as { missing: string[] }).missing;
  assert.equal(missing[0], formIssue);
  assert.deepEqual(missing.slice(1, 3), [termsIssue, defectIssue]);
  assert.deepEqual(http.details, { jobId, revision, missing });
  assert.equal(http.message, `This accepted estimate has no kept contract PDF. Setup is missing: ${missing.join(' ')}`);

  // Same refusal from the CLI (with and without --out) and from MCP; the CLI makes no output file.
  const cliPlain = await cli();
  const cliOut = await cli('--out', out);
  const viaMcp = await mcp({});
  assert.equal(cliPlain.code, 1);
  assert.equal(cliOut.code, 1);
  assert.equal(viaMcp.isError, true);
  for (const answer of [JSON.parse(cliPlain.stdout) as OperationAnswer, JSON.parse(cliOut.stdout) as OperationAnswer, viaMcp.answer]) {
    const error = refusal(answer);
    assert.equal(error.code, 'paper_not_kept');
    assert.deepEqual(error.details, http.details);
    assert.equal(error.message, http.message);
  }
  assert.equal(existsSync(out), false, 'a refused export creates no file');

  // Keep keeps its own form-first refusal, and nothing was written by any of it.
  const keepRefusal = refusal(keep('keep-both-missing'));
  assert.equal(keepRefusal.code, 'notice_form_unavailable');
  assert.deepEqual(keepRefusal.details, { form: 'F625-030-000', reason: 'missing' });
  assert.deepEqual(snapshot(directory), before);
});

test('form present, wording missing: the refusal names only the wording; Keep names the wording after the form', async (t) => {
  const { directory, jobId, call, keep, cli, mcp, revision } = await harness(t, { wording: false, form: true });
  const before = snapshot(directory);
  const out = join(directory, 'scratch-contract.pdf');

  const http = refusal(call('paper.contract', { jobId }));
  assert.equal(http.code, 'paper_not_kept');
  const missing = (http.details as { missing: string[] }).missing;
  assert.deepEqual(missing, [termsIssue, defectIssue]);
  assert.deepEqual(http.details, { jobId, revision, missing });
  const cliOut = await cli('--out', out);
  assert.equal(cliOut.code, 1);
  assert.deepEqual(refusal(JSON.parse(cliOut.stdout) as OperationAnswer).details, http.details);
  assert.deepEqual(refusal((await mcp({})).answer).details, http.details);
  assert.equal(existsSync(out), false);

  const keepRefusal = refusal(keep('keep-form-only'));
  assert.equal(keepRefusal.code, 'contract_not_ready');
  assert.deepEqual((keepRefusal.details as { issues: string[] }).issues.slice(0, 2), [termsIssue, defectIssue]);
  assert.deepEqual(snapshot(directory), before, 'no kept or exported file, and no store change, from any refusal');
});

test('the DRAFT preview holds a labelled placeholder for the agency page: same bytes on every route, never the filled original', async (t) => {
  const { directory, jobId, call, cli, mcp } = await harness(t, { wording: false, form: true });
  const before = snapshot(directory);

  const http = ok<Read>(call('paper.contract', { jobId, preview: true }));
  assert.equal(http.kept, false);
  assert.equal(http.preview?.mark, 'DRAFT');
  assert.deepEqual(http.readiness?.issues.slice(0, 2), [termsIssue, defectIssue]);
  const bytes = Buffer.from(http.bytesBase64, 'base64');
  assert.equal(sha(bytes), http.sha256);

  const outDirectory = mkdtempSync(join(tmpdir(), 'projects-draft-out-'));
  t.after(() => rmSync(outDirectory, { recursive: true, force: true }));
  const out = join(outDirectory, 'draft.pdf');
  const viaCli = ok<Read>(JSON.parse((await cli('--preview', 'true')).stdout) as OperationAnswer);
  const viaCliOut = ok<{ sha256: string }>(JSON.parse((await cli('--preview', 'true', '--out', out)).stdout) as OperationAnswer);
  const viaMcp = ok<Read>((await mcp({ preview: true })).answer);
  assert.equal(viaCli.sha256, http.sha256);
  assert.equal(viaCliOut.sha256, http.sha256);
  assert.equal(viaMcp.sha256, http.sha256);
  assert.equal(viaMcp.bytesBase64, http.bytesBase64);
  assert.deepEqual(readFileSync(out), bytes);

  // PDF: the agency page (the fourth) is the placeholder. It embeds no original, draws no filled value and is marked.
  const pages = readPages(bytes);
  assert.equal(pages.length, 5);
  assert.equal(pages.some((page) => page.content.includes('/OF0 Do') || page.xobjects.size > 0 && [...page.xobjects.keys()].some((key) => key.startsWith('OF'))), false);
  const agency = shown(pages[3]!.content);
  assert.ok(agency.includes('DRAFT PLACEHOLDER - NOT THE AGENCY FORM'));
  assert.ok(agency.includes('Notice to Customer'));
  assert.ok(agency.some((text) => text.startsWith('Notice to Customer / 4 of 5')));
  assert.ok(agency.includes('DRAFT'), 'the DRAFT watermark is on the agency page');
  assert.ok(pages.every((page) => shown(page.content).includes('DRAFT')), 'every page of the draft is marked');
  for (const value of [syntheticContractBusiness.name, syntheticContractBusiness.contractorRegistrationNumber ?? '']) {
    assert.equal(agency.some((text) => text.includes(value)), false, 'no filled form value is drawn');
  }

  // Screen: the same framing, drawn by the same preview component, shows the same placeholder and no original card.
  const framed = frameContractPacket(http.preview!, 'latin-han-core-v1');
  assert.equal(framed.pages.length, 5);
  assert.equal(framed.pages.flat().some((command) => command.kind === 'form'), false);
  const { ContractPaperPreview } = await vite.ssrLoadModule('/src/documents/ContractPaperPreview.tsx') as typeof import('../src/documents/ContractPaperPreview.tsx');
  const html = renderToStaticMarkup(createElement(ContractPaperPreview, { paper: http.preview!, logoUrl: null }));
  assert.match(html, /aria-label="[^"]*, page 4 of 5"/);
  assert.match(html, /DRAFT PLACEHOLDER - NOT THE AGENCY FORM/);
  assert.match(html, /The agency&#x27;s original page is not shown in a draft\./);
  assert.doesNotMatch(html, /The original agency page prints here in the PDF/);
  assert.doesNotMatch(html, /State Bond or Deposit/);
  assert.equal(html.includes(syntheticContractBusiness.contractorRegistrationNumber ?? ''), false);
  const screenText = framed.pages[3]!.flatMap((command) => (command.kind === 'text' ? [command.value] : []));
  assert.deepEqual(screenText.filter((text) => text !== 'DRAFT'), agency.filter((text) => text !== 'DRAFT'));

  assert.deepEqual(snapshot(directory), before, 'a preview writes nothing');
});

test('complete setup keeps the normal no-kept outcome, the original agency page and frozen bytes; a later draft never changes them', async (t) => {
  const { directory, jobId, call, keep, cli, mcp, revision } = await harness(t, { wording: true, form: true });

  // Nothing missing: the plain refusal is the ordinary one, with no setup named.
  const plain = refusal(call('paper.contract', { jobId }));
  assert.equal(plain.code, 'paper_not_kept');
  assert.equal(plain.message, 'This accepted estimate has no kept contract PDF.');
  assert.deepEqual(plain.details, { jobId, revision });
  assert.deepEqual(refusal(JSON.parse((await cli()).stdout) as OperationAnswer).details, plain.details);
  assert.deepEqual(refusal((await mcp({})).answer).details, plain.details);

  // A ready draft is not marked, so its agency page is the real original; no placeholder.
  const ready = ok<Read>(call('paper.contract', { jobId, preview: true }));
  assert.equal(ready.readiness?.customerReady, true);
  assert.equal(ready.preview?.mark, undefined);

  ok(keep('keep'));
  const kept = ok<Read>(call('paper.contract', { jobId }));
  const keptBytes = Buffer.from(kept.bytesBase64, 'base64');
  const pages = readPages(keptBytes);
  assert.equal(pages.length, 5);
  assert.ok(pages[3]!.content.includes('/OF0 Do'), 'the kept agency page is the carried original');
  assert.equal(shown(pages[3]!.content).some((text) => text.includes('PLACEHOLDER')), false);
  assert.equal(shown(pages[3]!.content).includes('DRAFT'), false, 'the original page stays unmarked');
  assert.equal(latin1(keptBytes).includes('DRAFT PLACEHOLDER'), false);
  const framedKept = frameContractPacket(ok<Read>(call('paper.contract', { jobId, preview: true })).preview!);
  assert.equal(framedKept.pages.flat().filter((command) => command.kind === 'form').length, 1);

  // Setup now changes under it: the kept bytes do not, on any route, and the plain read still serves them.
  const wording = ok<{ revision: number }>(call('documents.wording_status'));
  ok(call('documents.remove_wording', { baseRevision: wording.revision, requestId: 'remove-terms', paper: 'contract.terms' }));
  const again = ok<Read>(call('paper.contract', { jobId }));
  assert.equal(again.sha256, kept.sha256);
  assert.equal(again.bytesBase64, kept.bytesBase64);
  assert.equal(ok<Read>((await mcp({})).answer).sha256, kept.sha256);
  assert.equal(ok<Read>(JSON.parse((await cli()).stdout) as OperationAnswer).sha256, kept.sha256);
  assert.ok(existsSync(join(directory, 'paper', kept.sha256, 'file.pdf')));
  assert.equal(sha(readFileSync(join(directory, 'paper', kept.sha256, 'file.pdf'))), kept.sha256);
});

test('a refused plain export writes no wording or business store file even when wording.json was never set up', async (t) => {
  const { directory, jobId, call, cli, mcp } = await harness(t, { wording: false, form: false });
  // An install whose wording.json has not been set up yet: only legacy Settings in billing.json can supply wording.
  rmSync(join(directory, 'wording.json'), { force: true });
  assert.equal(existsSync(join(directory, 'wording.json')), false);
  const before = snapshot(directory);
  const out = join(directory, 'scratch-contract.pdf');

  const http = refusal(call('paper.contract', { jobId }));
  assert.equal(http.code, 'paper_not_kept');
  assert.equal((http.details as { missing: string[] }).missing[0], formIssue, 'the form is still named first');
  assert.equal((await cli('--out', out)).code, 1);
  assert.equal((await mcp({})).isError, true);
  assert.equal(existsSync(out), false);
  assert.equal(existsSync(join(directory, 'wording.json')), false, 'the refusal never sets wording.json up');
  assert.deepEqual(snapshot(directory), before, 'every file of the store is unchanged');
});

test('a value valid for Settings but too wide for the agency widget keeps the DRAFT preview and the refusal diagnosis; the customer-ready original still refuses it', async (t) => {
  const { directory, jobId, call, keep, cli, mcp } = await harness(t, { wording: false, form: true });
  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  // 40 capital Ws fit Settings (80 characters) and are wider than the agency field even at its smallest size.
  ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'wide', business: { contractorRegistrationNumber: 'W'.repeat(40) } }));
  const before = snapshot(directory);

  const refused = refusal(call('paper.contract', { jobId }));
  assert.equal(refused.code, 'paper_not_kept');
  assert.deepEqual((refused.details as { missing: string[] }).missing, [termsIssue, defectIssue]);
  assert.deepEqual(refusal((await mcp({})).answer).details, refused.details);

  const draft = ok<Read>(call('paper.contract', { jobId, preview: true }));
  assert.equal(draft.preview?.mark, 'DRAFT');
  const pages = readPages(Buffer.from(draft.bytesBase64, 'base64'));
  assert.equal(pages.length, 5);
  assert.ok(shown(pages[3]!.content).includes('DRAFT PLACEHOLDER - NOT THE AGENCY FORM'));
  assert.equal(pages.some((page) => page.content.includes('/OF0 Do')), false);
  assert.equal(ok<Read>(JSON.parse((await cli('--preview', 'true')).stdout) as OperationAnswer).sha256, draft.sha256);
  assert.equal(ok<Read>((await mcp({ preview: true })).answer).sha256, draft.sha256);
  const { ContractPaperPreview } = await vite.ssrLoadModule('/src/documents/ContractPaperPreview.tsx') as typeof import('../src/documents/ContractPaperPreview.tsx');
  assert.match(renderToStaticMarkup(createElement(ContractPaperPreview, { paper: draft.preview!, logoUrl: null })), /DRAFT PLACEHOLDER - NOT THE AGENCY FORM/);
  assert.equal(refusal(keep('keep-wide-draft')).code, 'contract_not_ready');
  assert.deepEqual(snapshot(directory), before, 'no refusal or preview wrote anything');

  // Wording complete: the packet is customer-ready and would print the original, so the fit is refused by name and nothing is kept.
  const { terms, defectNotice } = syntheticContractWording;
  const wording = ok<{ revision: number }>(call('documents.wording_status'));
  ok(call('documents.load_wording', { baseRevision: wording.revision, requestId: 'wide-wording', pack: {
    schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
    papers: { 'contract.terms': { body: terms.body }, 'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body } },
  } }));
  const ready = snapshot(directory);
  for (const answer of [call('paper.contract', { jobId, preview: true }), keep('keep-wide-ready')]) {
    const error = refusal(answer);
    assert.equal(error.code, 'notice_form_value_too_long');
    assert.deepEqual(error.details, { form: 'F625-030-000', field: 'Registration Number' });
  }
  assert.deepEqual(snapshot(directory), ready, 'the customer-ready refusals keep nothing');
});

test('a saved Settings value the agency field cannot print (nonbreaking hyphen) keeps the DRAFT preview and the named refusal; the original-form Keep still rejects it before writing', async (t) => {
  const { directory, jobId, call, keep, cli, mcp } = await harness(t, { wording: false, form: true });
  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  // U+2011 is accepted by Settings and is outside the agency field's Times-Roman WinAnsi set.
  ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'hyphen', business: { contractorRegistrationNumber: 'SYNTH\u2011REG\u2011123' } }));
  const before = snapshot(directory);

  const refused = refusal(call('paper.contract', { jobId }));
  assert.equal(refused.code, 'paper_not_kept');
  assert.deepEqual((refused.details as { missing: string[] }).missing, [termsIssue, defectIssue]);
  assert.deepEqual(refusal((await mcp({})).answer).details, refused.details);

  const draft = ok<Read>(call('paper.contract', { jobId, preview: true }));
  assert.equal(draft.preview?.mark, 'DRAFT');
  const pages = readPages(Buffer.from(draft.bytesBase64, 'base64'));
  assert.equal(pages.length, 5);
  assert.ok(shown(pages[3]!.content).includes('DRAFT PLACEHOLDER - NOT THE AGENCY FORM'));
  assert.equal(pages.some((page) => page.content.includes('/OF0 Do')), false);
  assert.equal(ok<Read>(JSON.parse((await cli('--preview', 'true')).stdout) as OperationAnswer).sha256, draft.sha256);
  assert.equal(ok<Read>((await mcp({ preview: true })).answer).sha256, draft.sha256);
  const { ContractPaperPreview } = await vite.ssrLoadModule('/src/documents/ContractPaperPreview.tsx') as typeof import('../src/documents/ContractPaperPreview.tsx');
  assert.match(renderToStaticMarkup(createElement(ContractPaperPreview, { paper: draft.preview!, logoUrl: null })), /DRAFT PLACEHOLDER - NOT THE AGENCY FORM/);
  assert.equal(refusal(keep('keep-hyphen-draft')).code, 'contract_not_ready');
  assert.deepEqual(snapshot(directory), before, 'no refusal or preview wrote anything');

  // Wording complete: the original would be printed, so the unsupported character is refused by name before anything is written.
  const { terms, defectNotice } = syntheticContractWording;
  const wording = ok<{ revision: number }>(call('documents.wording_status'));
  ok(call('documents.load_wording', { baseRevision: wording.revision, requestId: 'hyphen-wording', pack: {
    schema: 'wording-pack/v1', source: 'Synthetic legal pack', sample: false,
    papers: { 'contract.terms': { body: terms.body }, 'contract.defect_notice': { title: defectNotice.title, citation: defectNotice.citation, body: defectNotice.body } },
  } }));
  const ready = snapshot(directory);
  for (const answer of [call('paper.contract', { jobId, preview: true }), keep('keep-hyphen-ready')]) {
    const error = refusal(answer);
    assert.equal(error.code, 'contract_text_unsupported');
    assert.deepEqual(error.details, { field: 'Registration Number', codePoint: 0x2011, unicode: 'U+2011' });
  }
  assert.deepEqual(snapshot(directory), ready, 'the original-form refusals keep and write nothing');
});
