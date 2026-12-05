import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer, get, type IncomingMessage } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { blockBillingStage } from '../checks/billing-stage-fault.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test, { type TestContext } from 'node:test';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import { faceDigest } from '../src/billing/engine.ts';
import type { InvoiceFace } from '../src/billing/model.ts';
import type { DrawPacketSnapshot } from '../src/draws/model.ts';
import { packetDigest } from '../src/draws/packet.ts';
import { estimatePacketDigest } from '../src/jobs/packet.ts';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import type { SavedTheme, ThemeList } from '../src/theme/theme.js';
import { backupRangeLimit, backupZip, type BackupManifest } from './backup.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { runOperation, type OperationAnswer } from './operations.ts';
import { billingStoreFor } from './billing-store.ts';
import { catchUpDrawInvoices } from './draw-invoices.ts';
import { drawsStoreFor } from './draws-store.ts';
import { catchUpInvoicePapers, catchUpStandalonePapers } from './paper-operations.ts';
import { paperStore } from './paper-store.ts';
import { crc32, planZip } from './zip.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { after as noticeFormAfter, before as noticeFormBefore } from 'node:test';

useSyntheticNoticeForm({ before: noticeFormBefore, after: noticeFormAfter });

const actor = { kind: 'agent', label: 'Synthetic backup test' } as const;
const at = '2026-12-01T20:00:00.000Z';
const jobId = 'SYN-BACKUP-1';
const jobIds = [jobId, 'SYN-BACKUP-2'];
const drawId = 'draw-1';
const customerId = 'customer-1';
const documentId = 'doc-plan';
const billId = 'bill-1';
const voidId = 'invoice-void';
const file = (name: string) => Buffer.from(name).toString('base64');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const exec = promisify(execFile);

function ok<T = { revision: number }>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(answer.operation + ' refused ' + answer.error.code + ': ' + answer.error.message);
  return answer.result as T;
}

async function start(t: TestContext, directory: string) {
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    void handleApi(store, request, response).catch((error) => {
      response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  return {
    store, url,
    call: (name: string, input: Record<string, unknown> = {}) => runOperation(store, name, input, actor, () => at, () => at.slice(0, 10)),
    async post(name: string, input: Record<string, unknown> = {}) {
      const response = await fetch(url + '/api/operations/' + name, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor, input }),
      });
      return { status: response.status, answer: await response.json() as OperationAnswer };
    },
  };
}

function housing(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'projects-backup-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, original: join(root, 'original'), restored: join(root, 'restored') };
}

function usedInstall({ call }: Awaited<ReturnType<typeof start>>) {
  ok(call('theme.choose', { baseRevision: 1, requestId: 'theme', mode: 'dark' }));
  ok(call('documents.load_wording', {
    baseRevision: 1, requestId: 'wording',
    pack: { schema: 'wording-pack/v1', source: 'Synthetic', papers: {
      'waiver.conditional_progress': { body: 'Synthetic progress wording used only in tests.' },
    } },
  }));
  const logo = readFileSync(new URL('../checks/pdf-proof/logo.png', import.meta.url));
  ok(call('billing.set_logo', {
    baseRevision: 1, requestId: 'logo', documentBase64: logo.toString('base64'),
    document: { fileName: 'synthetic-logo.png', mediaType: 'image/png' },
  }));
  ok(call('billing.create_customer', { customerId, requestId: 'customer', name: 'Synthetic Customer' }));
  const invoice = (operation: string, input: Record<string, unknown>) => ok(call('billing.' + operation, { invoiceId: voidId, ...input }));
  let rev = invoice('create_invoice', { customerId, requestId: 'invoice' }).revision;
  rev = invoice('put_invoice_line', {
    baseRevision: rev, requestId: 'invoice-line',
    line: { lineId: 'line-1', description: 'Synthetic material', amountCents: 10101 },
  }).revision;
  rev = invoice('update_invoice', { baseRevision: rev, requestId: 'invoice-tax', changes: { taxRateBps: 825 } }).revision;
  rev = invoice('issue_invoice', { baseRevision: rev, requestId: 'invoice-issue' }).revision;
  invoice('void_invoice', { baseRevision: rev, requestId: 'invoice-void', reason: 'Synthetic void' });

  for (const id of jobIds) {
    ok(call('job.create', { jobId: id, customerName: 'Synthetic Job', siteLabel: id }));
    ok(call('document.attach', {
      jobId: id, baseRevision: 1, requestId: 'attach-' + id, documentId,
      name: 'plan.txt', mediaType: 'text/plain', bytesBase64: file('Synthetic plan for ' + id),
    }));
  }
  ok(call('schedule.start', { jobId, requestId: 'schedule', anchorDate: '2026-12-01' }));
  rev = ok(call('estimate.start', { jobId, baseRevision: 2, requestId: 'estimate' })).revision;
  const { rows } = ok<{ rows: Array<{ kind: string; lineId: string; projection: { quantityStatus: string } }> }>(call('estimate.read', { jobId }));
  for (const row of rows) {
    if (row.kind === 'line' && row.projection.quantityStatus === 'missing') {
      rev = ok(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: 'quantity-' + row.lineId, lineId: row.lineId, quantity: 10 })).revision;
    }
  }
  ok(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'estimate-tax', taxRateBps: 0 }));
  const accepted = ok<{ book: { lines: Array<{ lineId: string; approvedCents: number }> } }>(
    call('estimate.accept', { jobId, requestId: 'accept', contingencyCents: 500_000 }),
  );
  const line = accepted.book.lines.find((row) => row.approvedCents >= 2000);
  assert.ok(line);
  rev = 1;
  const draw = (operation: string, input: Record<string, unknown>) => {
    rev = ok(call(operation, { jobId, baseRevision: rev, requestId: operation, ...input })).revision;
  };
  draw('contract.record_signed', {
    signedBy: 'Synthetic Signer', signedOn: '2020-01-01', documentBase64: file('Synthetic signed copy'),
    document: { fileName: 'signed.txt', mediaType: 'text/plain' },
  });
  draw('draws.register_bill', {
    source: 'manual_upload', bill: { billId, vendorLabel: 'Synthetic Vendor', billNumber: 'SYN-001', description: 'Synthetic materials', amountCents: 333 },
  });
  draw('draws.attach_bill_document', {
    billId, documentBase64: file('Synthetic vendor bill'), document: { fileName: 'bill.txt', mediaType: 'text/plain' },
  });
  draw('draws.create_draft', { drawId });
  draw('draws.set_line_amount', { drawId, lineId: line.lineId, currentCents: 1234 });
  return { jobId, drawId, baseRevision: rev, requestId: 'issue-draw', billToCustomerId: customerId };
}

function files(directory: string) {
  return new Map(readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const disk = join(entry.parentPath, entry.name);
      return [disk.slice(directory.length + 1).replaceAll('\\', '/'), readFileSync(disk)];
    }));
}

function extract(bytes: Buffer, root: string, directory: string) {
  const path = join(root, 'synthetic.zip');
  writeFileSync(path, bytes);
  mkdirSync(directory);
  if (process.platform === 'win32') execFileSync('tar.exe', ['-xf', path, '-C', directory]);
  else execFileSync('unzip', ['-q', path, '-d', directory]);
  const manifest = JSON.parse(readFileSync(join(directory, 'backup.json'), 'utf8')) as BackupManifest;
  renameSync(join(directory, 'backup.json'), join(root, 'backup.json'));
  return manifest;
}

test('a used install archives and restores every store and issued fingerprint without changing originals', async (t) => {
  const { root, original, restored } = housing(t);
  const api = await start(t, original);
  const { invoice } = ok<{ invoice: { invoiceId: string } }>(api.call('draws.issue_draw', usedInstall(api)));
  const { theme: { id: _starter, ...copy } } = ok<{ theme: SavedTheme }>(api.call('theme.get', { id: 'gruvbox' }));
  const { revision, theme } = ok<{ revision: number; theme: SavedTheme }>(api.call('theme.save', {
    baseRevision: 2, requestId: 'backup-custom-theme', theme: { ...copy, name: 'Synthetic backup theme' },
  }));
  ok(api.call('theme.choose', { baseRevision: revision, requestId: 'backup-choose-custom', mode: 'dark', theme: theme.id }));
  const excluded = ['device-edits.json', 'jobs.json.tmp', 'documents/' + jobId + '/.staging-tmp', 'documents/' + jobId + '/.meta-tmp'].sort();
  for (const path of excluded) writeFileSync(join(original, path), 'Synthetic unsaved');
  const before = files(original);
  const { answer } = await api.post('backup.export');
  const manifest = ok<BackupManifest>(answer);
  assert.equal(manifest.schema, 'projects-backup/v1');
  assert.deepEqual(manifest.leftOut, excluded);
  assert.deepEqual(manifest.counts, { jobs: 2, schedules: 1, drawBooks: 1, invoices: 2, customers: 1, files: 17 });
  const expected = [...before].filter(([path]) => !excluded.includes(path)).sort(([a], [b]) => a < b ? -1 : 1);
  assert.deepEqual(manifest.entries, expected.map(([path, bytes]) => ({ path, byteLength: bytes.length, sha256: digest(bytes) })));
  assert.equal(manifest.totalBytes, expected.reduce((sum, [, bytes]) => sum + bytes.length, 0));
  const response = await fetch(api.url + '/api/backup');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename="projects-backup-\d{8}-\d{6}\.zip"$/);
  const archive = Buffer.from(await response.arrayBuffer());
  assert.equal(archive.length, Number(response.headers.get('content-length')));
  assert.deepEqual({ ...extract(archive, root, restored), madeAt: manifest.madeAt }, manifest);
  assert.deepEqual(files(restored), new Map(expected));
  assert.deepEqual(files(original), before);

  const recovery = await start(t, restored);
  const restoredTheme = ok<ThemeList>(recovery.call('theme.list'));
  assert.deepEqual(restoredTheme.chosenTheme, theme);
  const reads: Array<[string, Record<string, unknown>?]> = [
    ['job.list'], ['schedule.read', { jobId }], ['draws.get_book', { jobId }], ['draws.reprint_packet', { jobId, drawId }], ['paper.draw', { jobId, drawId, preview: true }], ['paper.estimate', { jobId, preview: true }],
    ['billing.get_settings'], ['billing.list_customers'], ['billing.list_invoices'], ['billing.reprint_invoice', { invoiceId: voidId }],
    ['billing.reprint_invoice', { invoiceId: invoice.invoiceId }], ['paper.invoice', { invoiceId: voidId, preview: true }],
    ['paper.invoice', { invoiceId: invoice.invoiceId, preview: true }],
    ['billing.read_logo'], ['theme.list'], ['documents.wording_status'],
    ['documents.read_wording', { paper: 'waiver.conditional_progress' }], ['draws.read_bill_document', { jobId, billId }],
    ['contract.read_signed_copy', { jobId }], ['preview.read', { jobId }], ['theme.get', { id: theme.id }],
  ];
  for (const id of jobIds) {
    reads.push(['job.read', { jobId: id }], ['document.read', { jobId: id, documentId }]);
    const { revision } = ok<{ revision: number; snapshot: JobSnapshot }>(api.call('job.read', { jobId: id }));
    for (let number = 1; number <= revision; number += 1) reads.push(['revision.read', { jobId: id, revision: number }]);
  }
  for (const [operation, input] of reads) {
    const initial = await api.post(operation, input);
    assert.equal(initial.status, 200, operation);
    assert.deepEqual(await recovery.post(operation, input), initial, operation);
  }
  // Verify the frozen records independently of the round-trip comparison.
  const packet = ok<{ data: DrawPacketSnapshot }>((await recovery.post('draws.reprint_packet', { jobId, drawId })).answer).data;
  assert.equal(packetDigest(packet), packet.digest);
  const issued = ok<{ face: InvoiceFace; digest: string }>((await recovery.post('billing.reprint_invoice', { invoiceId: invoice.invoiceId })).answer);
  const voided = ok<{ face: InvoiceFace; digest: string }>((await recovery.post('billing.reprint_invoice', { invoiceId: voidId })).answer);
  assert.equal(faceDigest(issued.face), issued.digest);
  assert.equal(faceDigest(voided.face), voided.digest);
  assert.equal(issued.face.totalCents, 1234);
  assert.equal(voided.face.totalCents, 10934);
  const preview = ok<{ packet: Parameters<typeof estimatePacketDigest>[0] }>((await recovery.post('preview.read', { jobId })).answer);
  assert.equal(estimatePacketDigest(preview.packet), preview.packet.digest);
});

test('a backpressured ZIP queues a write to both Draws and Billing and has a consistent restore point', async (t) => {
  const { root, original, restored } = housing(t);
  const api = await start(t, original);
  const issue = usedInstall(api);
  const largePath = 'documents/' + jobId + '/doc-large';
  const large = Buffer.alloc(20 * 1024 * 1024, 0x5c);
  writeFileSync(join(original, largePath), large);
  const before = files(original);
  const manifest = ok<BackupManifest>((await api.post('backup.export')).answer);
  const earlier = manifest.entries.find((entry) => entry.path === 'draws.json')!;
  const largeEntry = manifest.entries.find((entry) => entry.path === largePath)!;
  const chunks = [];
  for (let offset = 0; offset < large.length; offset += backupRangeLimit) {
    const { bytesBase64, byteLength, sha256 } = ok<{ bytesBase64: string; byteLength: number; sha256: string }>(
      (await api.post('backup.read_entry', { path: largePath, sha256: largeEntry.sha256, offset })).answer,
    );
    assert.equal(byteLength, large.length);
    assert.equal(sha256, digest(large));
    chunks.push(Buffer.from(bytesBase64, 'base64'));
  }
  assert.deepEqual(Buffer.concat(chunks), large);

  const paused = await new Promise<IncomingMessage>((resolve, reject) => {
    get(api.url + '/api/backup', (response) => { response.pause(); resolve(response); }).on('error', reject);
  });
  assert.equal(paused.statusCode, 200);
  const write = api.post('draws.issue_draw', issue);
  try {
    assert.equal(await Promise.race([write.then(() => 'written'), new Promise((resolve) => setTimeout(() => resolve('paused'), 100))]), 'paused');
    assert.deepEqual(files(original), before);
    const output: Buffer[] = [];
    for await (const bytes of paused) output.push(bytes as Buffer);
    assert.equal((await write).status, 200);
    extract(Buffer.concat(output), root, restored);
  } finally {
    paused.destroy();
    await write;
  }
  assert.deepEqual(files(restored), before);
  const after = files(original);
  const changed = [...after.keys()].filter((path) => !before.has(path) || !after.get(path)?.equals(before.get(path)!)).sort();
  const { sha256: drawSha } = ok<{ sha256: string }>((await api.post('paper.draw', { jobId, drawId })).answer);
  const { invoices } = ok<{ invoices: Array<{ invoiceId: string; kind: string }> }>((await api.post('billing.list_invoices', { jobId })).answer);
  const drawInvoiceId = invoices.find((item) => item.kind === 'draw')!.invoiceId;
  const { sha256: compositeSha } = ok<{ sha256: string }>((await api.post('paper.invoice', { invoiceId: drawInvoiceId })).answer);
  assert.notEqual(compositeSha, drawSha);
  assert.deepEqual(changed, [
    'billing.json', 'draws.json',
    `paper/${drawSha}/file.json`, `paper/${drawSha}/file.pdf`,
    `paper/${compositeSha}/file.json`, `paper/${compositeSha}/file.pdf`,
  ].sort());
  const recovery = await start(t, restored);
  for (const [name, input] of [['draws.reprint_packet', { jobId, drawId }], ['billing.list_invoices', { jobId }]] as const) {
    assert.notDeepEqual(await api.post(name, input), await recovery.post(name, input));
  }
  const stale = await api.post('backup.read_entry', { path: earlier.path, sha256: earlier.sha256 });
  assert.equal(stale.status, 409);
  assert.equal(!stale.answer.ok && stale.answer.error.code, 'backup_changed');
});

test('inventory reports a missing listed path by name and rejects invalid or unknown paths', async (t) => {
  const { original } = housing(t);
  const api = await start(t, original);
  writeFileSync(join(original, 'device-edits.json'), 'Synthetic live edit');
  writeFileSync(join(original, 'jobs.json.tmp'), 'Synthetic temp');
  assert.deepEqual(ok<BackupManifest>((await api.post('backup.export')).answer).entries, []);
  for (const [path, extra, status] of [
    ['../jobs.json', {}, 400], ['/jobs.json', {}, 400], ['C:\\jobs.json', {}, 400],
    ['jobs.json', { length: backupRangeLimit + 1 }, 400], ['jobs.json', { offset: -1 }, 400], ['unknown.txt', {}, 404],
  ] as const) {
    const reply = await api.post('backup.read_entry', { path, sha256: '0'.repeat(64), ...extra });
    assert.equal(reply.status, status, path);
    assert.equal(!reply.answer.ok && reply.answer.error.code, status === 404 ? 'backup_entry_unknown' : 'invalid_input');
  }
  const foreign = await fetch(api.url + '/api/backup', { headers: { origin: 'https://synthetic.invalid' } });
  assert.equal(foreign.status, 403);
  ok(api.call('job.create', { jobId, customerName: 'Synthetic Job', siteLabel: 'Synthetic Site' }));
  const listed = backupZip(original, new Date(at));
  rmSync(join(original, 'jobs.json'));
  assert.throws(() => Buffer.concat([...listed.chunks()]), /Could not read jobs\.json/);
});

test('the archive preserves unclaimed files under unclaimed/ and kept papers at their normal paths', async (t) => {
  const { root, original, restored } = housing(t);
  const api = await start(t, original);
  mkdirSync(join(original, 'misc'));
  const leftovers = [['.DS_Store', 'Synthetic Finder file'], ['misc/Thumbs.db', 'Synthetic thumbnails']] as const;
  for (const [path, content] of leftovers) writeFileSync(join(original, path), content);
  const paperBytes = Buffer.from('Synthetic kept PDF');
  const kept = paperStore(original).keep(paperBytes, {
    fileName: 'synthetic.pdf', layout: { name: 'letterhead-check', version: 1 }, madeAt: at,
  });
  const before = files(original);

  const backup = await fetch(api.url + '/api/backup');
  assert.equal(backup.status, 200);
  const manifest = extract(Buffer.from(await backup.arrayBuffer()), root, restored);
  const exported = ok<BackupManifest>((await api.post('backup.export')).answer);
  assert.deepEqual({ ...manifest, madeAt: exported.madeAt }, exported);
  assert.deepEqual(manifest.leftOut, []);
  assert.deepEqual(manifest.unclaimed, leftovers.map(([sourcePath, content]) => ({
    sourcePath, path: 'unclaimed/' + sourcePath, byteLength: Buffer.byteLength(content),
  })));
  assert.equal(manifest.counts.files, 2);
  for (const [sourcePath, content] of leftovers) {
    const path = 'unclaimed/' + sourcePath;
    const sha256 = digest(Buffer.from(content));
    assert.deepEqual(manifest.entries.find((entry) => entry.path === path), { path, sha256, byteLength: Buffer.byteLength(content) });
    assert.equal(readFileSync(join(restored, path), 'utf8'), content);
    const range = await api.post('backup.read_entry', { path, sha256, offset: 2, length: 5 });
    assert.equal(range.status, 200);
    const { bytesBase64 } = ok<{ bytesBase64: string }>(range.answer);
    assert.equal(Buffer.from(bytesBase64, 'base64').toString(), content.slice(2, 7));
    assert.equal((await api.post('backup.read_entry', { path: sourcePath, sha256 })).status, 404);
  }
  assert.deepEqual(paperStore(restored).read(kept.sha256), paperStore(original).read(kept.sha256));
  assert.deepEqual(files(original), before);
});

test('classic ZIP bytes and dates are stable and an oversized entry is refused by name', () => {
  const bytes = Buffer.from('abc');
  const zip = planZip([{ path: 'x.txt', byteLength: bytes.length, crc: crc32(bytes) }]);
  assert.equal(Buffer.concat([zip.local[0]!.header, bytes, ...zip.tail]).toString('hex'),
    '504b030414000008000000002100c2412435030000000300000005000000782e747874616263504b0102140014000008000000002100c24124350300000003000000050000000000000000000000000000000000782e747874504b0506000000000100010033000000260000000000');
  assert.throws(() => planZip([{ path: 'huge.dat', byteLength: 0x1_0000_0000, crc: 0 }]), /huge\.dat/);
});

test('a backup keeps every committed Draw invoice PDF whole, including the original of a void, or refuses by name', async (t) => {
  const { root, original, restored } = housing(t);
  const api = await start(t, original);
  const { invoice } = ok<{ invoice: { invoiceId: string; number: string } }>(api.call('draws.issue_draw', usedInstall(api)));
  ok(api.call('billing.void_invoice', { invoiceId: invoice.invoiceId, baseRevision: 1, requestId: 'void-packet', reason: 'Synthetic correction' }));
  const packet = ok<{ sha256: string }>(api.call('paper.draw', { jobId, drawId }));
  const voided = ok<{ sha256: string; bytesBase64: string }>(api.call('paper.draw', { jobId, drawId, invoiceId: invoice.invoiceId }));
  const billing = JSON.parse(readFileSync(join(original, 'billing.json'), 'utf8'));
  const stored = billing.invoices[invoice.invoiceId];
  const originalSha = stored.packetPaper.sha256 as string;
  assert.equal(stored.void.packetPaper.sha256, voided.sha256);
  assert.equal(packet.sha256, voided.sha256);
  assert.notEqual(originalSha, voided.sha256);
  // An interrupted keep leaves a staging pair that was never committed. It stays outside every output.
  const orphan = 'paper/.staging-' + originalSha + '-00000000-0000-4000-8000-000000000000';
  mkdirSync(join(original, orphan));
  writeFileSync(join(original, orphan, 'file.pdf'), 'Synthetic unpublished bytes');
  const before = files(original);
  const pairs = [originalSha, voided.sha256].map((sha256) => ['paper/' + sha256 + '/file.json', 'paper/' + sha256 + '/file.pdf']).flat();

  const manifest = ok<BackupManifest>((await api.post('backup.export')).answer);
  assert.deepEqual(manifest.leftOut, [orphan]);
  for (const path of pairs) assert.deepEqual(manifest.entries.find((entry) => entry.path === path), { path, byteLength: before.get(path)!.length, sha256: digest(before.get(path)!) });
  const response = await fetch(api.url + '/api/backup');
  assert.equal(response.status, 200);
  assert.deepEqual({ ...extract(Buffer.from(await response.arrayBuffer()), root, restored), madeAt: manifest.madeAt }, manifest);
  assert.equal(files(restored).has(orphan + '/file.pdf'), false);
  const recovery = await start(t, restored);
  for (const input of [{ jobId, drawId }, { jobId, drawId, invoiceId: invoice.invoiceId, preview: true }]) {
    assert.deepEqual(await recovery.post('paper.draw', input), await api.post('paper.draw', input));
  }
  for (const path of pairs) assert.deepEqual(readFileSync(join(restored, path)), before.get(path));

  const damage: Array<[string, string, (path: string) => void]> = [
    ['missing original PDF', 'paper/' + originalSha + '/file.pdf', (path) => rmSync(path)],
    ['same-length change to the void PDF', 'paper/' + voided.sha256 + '/file.pdf', (path) => {
      const bytes = readFileSync(path);
      bytes[bytes.length - 2] ^= 1;
      writeFileSync(path, bytes);
    }],
    ['another preview in the original metadata', 'paper/' + originalSha + '/file.json', (path) => {
      const metadata = JSON.parse(readFileSync(path, 'utf8'));
      metadata.preview.mark = 'SYNTHETIC';
      writeFileSync(path, JSON.stringify(metadata) + '\n');
    }],
    ['metadata naming another media type', 'paper/' + voided.sha256 + '/file.json', (path) => {
      const metadata = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...metadata, mediaType: 'text/plain' }) + '\n');
    }],
    ['original moved back to an uncommitted staging pair', 'paper/' + originalSha, (path) => renameSync(path, join(original, 'paper', '.staging-' + originalSha + '-11111111-1111-4111-8111-111111111111'))],
  ];
  const cli = join(root, 'refused.zip');
  for (const [label, path, change] of damage) {
    change(join(original, path));
    const damaged = files(original);
    const sha256 = path.split('/')[1]!;
    const expected = { invoiceId: invoice.invoiceId, number: invoice.number, paper: sha256 === originalSha ? 'invoice' : 'void', sha256 };
    // An agent holding the earlier manifest cannot finish it with changed or missing bytes.
    const listed = manifest.entries.find((entry) => entry.path === (/\.(pdf|json)$/.test(path) ? path : path + '/file.pdf'))!;
    const range = await api.post('backup.read_entry', { path: listed.path, sha256: listed.sha256 });
    assert.ok(!range.answer.ok && ['backup_changed', 'backup_entry_unknown'].includes(range.answer.error.code), label);
    const exported = await api.post('backup.export');
    assert.equal(exported.status, 503, label);
    assert.ok(!exported.answer.ok, label);
    assert.equal(exported.answer.error.code, 'backup_incomplete_invoice_paper', label);
    assert.match(exported.answer.error.message, new RegExp('invoice ' + invoice.number), label);
    assert.deepEqual(exported.answer.error.details, expected, label);
    const zip = await fetch(api.url + '/api/backup');
    assert.equal(zip.status, 503, label);
    assert.deepEqual(await zip.json(), { error: 'backup_incomplete_invoice_paper', code: 'backup_incomplete_invoice_paper', reason: exported.answer.error.message }, label);
    await assert.rejects(exec(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', 'backup.export', '--api', api.url, '--out', cli]),
      { code: 1, stderr: 'backup_incomplete_invoice_paper: ' + exported.answer.error.message + '\n' }, label);
    assert.equal(readdirSync(root).includes('refused.zip'), false, label);
    // A refused backup reads only: it neither renders again nor repairs, moves or replaces a file.
    assert.deepEqual(files(original), damaged, label);
    rmSync(original, { recursive: true });
    for (const [file, bytes] of before) {
      mkdirSync(join(original, file, '..'), { recursive: true });
      writeFileSync(join(original, file), bytes);
    }
    assert.equal((await api.post('backup.export')).status, 200, label);
  }
});

test('a ZIP aborts before its directory when a kept PDF changes after the preflight', async (t) => {
  const { original } = housing(t);
  const api = await start(t, original);
  ok(api.call('draws.issue_draw', usedInstall(api)));
  const { sha256 } = ok<{ sha256: string }>(api.call('paper.draw', { jobId, drawId }));
  const zip = backupZip(original, new Date(at));
  const path = join(original, 'paper', sha256, 'file.pdf');
  const bytes = readFileSync(path);
  bytes[bytes.length - 2] ^= 1;
  writeFileSync(path, bytes);
  const output: Buffer[] = [];
  assert.throws(() => { for (const chunk of zip.chunks()) output.push(chunk); }, (error: Error & { code?: string }) => error.code === 'backup_changed');
  assert.equal(Buffer.concat(output).includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])), false);
});

test('an issued Draw whose invoice is still being saved keeps its PDF in the backup too', async (t) => {
  const { original } = housing(t);
  const api = await start(t, original);
  const { invoice } = ok<{ invoice: { invoiceId: string } }>(api.call('draws.issue_draw', usedInstall(api)));
  const { sha256 } = ok<{ sha256: string }>(api.call('paper.draw', { jobId, drawId }));
  // The state after a Draw is saved and before its invoice: only the Draw book refers to the kept PDF.
  const path = join(original, 'billing.json');
  const billing = JSON.parse(readFileSync(path, 'utf8'));
  delete billing.invoices[invoice.invoiceId];
  writeFileSync(path, JSON.stringify(billing) + '\n');
  assert.equal((await api.post('backup.export')).status, 200);
  rmSync(join(original, 'paper', sha256, 'file.json'));
  const refused = await api.post('backup.export');
  assert.equal(refused.status, 503);
  assert.ok(!refused.answer.ok);
  assert.deepEqual(refused.answer.error.details, { jobId, drawId, paper: 'draw', sha256 });
  assert.match(refused.answer.error.message, /the kept PDF of Draw 1 of job SYN-BACKUP-1 is missing or damaged/);
});

test('paper.draw reads kept Draw metadata only while it names a PDF', async (t) => {
  const { original } = housing(t);
  const api = await start(t, original);
  ok(api.call('draws.issue_draw', usedInstall(api)));
  const input = { jobId, drawId, preview: true };
  const valid = await api.post('paper.draw', input);
  assert.equal(valid.status, 200);
  const kept = ok<{ sha256: string; mediaType: string }>(valid.answer);
  assert.equal(kept.mediaType, 'application/pdf');
  const path = join(original, 'paper', kept.sha256, 'file.json');
  const metadata = readFileSync(path);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(metadata.toString('utf8')), mediaType: 'text/plain' }) + '\n');
  const refused = await api.post('paper.draw', input);
  assert.equal(refused.status, 500);
  assert.ok(!refused.answer.ok);
  assert.equal(refused.answer.error.code, 'paper_file_damaged');
  assert.deepEqual(refused.answer.error.details, { sha256: kept.sha256 });
  writeFileSync(path, metadata);
  assert.deepEqual(await api.post('paper.draw', input), valid);
});

test('standalone invoice backup archives verified staged issue and void bytes at canonical paths, refuses corruption, and restores without the renderer', async (t) => {
  const { root, original, restored } = housing(t);
  const api = await start(t, original);
  ok(api.call('billing.update_settings', {
    baseRevision: 1,
    requestId: 'seller',
    business: { name: 'Synthetic Builder Co', address: '1 Example Way', phone: '555-0100', email: 'test@example.invalid', website: '', signerName: 'Avery Example', signerTitle: 'Owner' },
  }));
  ok(api.call('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Łukasz Dvořák / 王小明', billingAddress: '10 Oak St' }));
  const invoiceId = 'standalone-custody';
  ok(api.call('billing.create_invoice', { requestId: 'draft', invoiceId, customerId: 'buyer' }));
  ok(api.call('billing.put_invoice_line', { requestId: 'line', invoiceId, baseRevision: 1, line: { lineId: 'ln-1', description: 'Synthetic work 張雅婷', amountCents: 10_000 } }));
  ok(api.call('billing.update_invoice', { requestId: 'rate', invoiceId, baseRevision: 2, changes: { taxRateBps: 825 } }));

  // 1. Pre-commit failure: uncommitted staging stays excluded and unreadable through backup.read_entry.
  const unblockLedger = blockBillingStage();
  assert.throws(() => api.call('billing.issue_invoice', { invoiceId, baseRevision: 3, requestId: 'precommit-fail', issueDate: '2026-12-01' }), { code: 'EISDIR' });
  unblockLedger();
  const uncommittedDir = readdirSync(join(original, 'paper')).find((name) => name.startsWith('.staging-invoice-'));
  assert.ok(uncommittedDir);
  const uncommittedSha = uncommittedDir.slice('.staging-invoice-'.length);
  const beforeCommitManifest = ok<BackupManifest>((await api.post('backup.export')).answer);
  assert.ok(beforeCommitManifest.leftOut.includes(`paper/${uncommittedDir}`));
  assert.equal(beforeCommitManifest.entries.some((entry) => entry.path.startsWith('paper/')), false);
  const unownedRead = await api.post('backup.read_entry', { path: `paper/${uncommittedSha}/file.pdf`, sha256: uncommittedSha });
  assert.equal(unownedRead.status, 404);
  assert.ok(!unownedRead.answer.ok && unownedRead.answer.error.code === 'backup_entry_unknown');
  rmSync(join(original, 'paper', uncommittedDir), { recursive: true });

  // 2. Post-commit / pre-publication interruption on issue: verified staged pair is archived once at canonical paths.
  const realRename = fs.renameSync;
  const blockPublish = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.staging-invoice-')) throw new Error('Simulated crash before canonical publish');
    realRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    ok(api.call('billing.issue_invoice', { invoiceId, baseRevision: 3, requestId: 'issue-staged', issueDate: '2026-12-01' }));
  } finally {
    blockPublish.mock.restore();
    syncBuiltinESMExports();
  }
  const billingAfterIssue = JSON.parse(readFileSync(join(original, 'billing.json'), 'utf8'));
  const issueSha = billingAfterIssue.invoices[invoiceId].issue.paper.sha256 as string;
  const issuePreviewSha = billingAfterIssue.invoices[invoiceId].issue.paper.previewSha256 as string;
  assert.equal(billingAfterIssue.invoices[invoiceId].issue.paperStaged, true);
  assert.equal(fs.existsSync(join(original, 'paper', issueSha)), false);
  const stagedDiskBefore = files(original);

  const stagedManifest = ok<BackupManifest>((await api.post('backup.export')).answer);
  assert.deepEqual(files(original), stagedDiskBefore, 'backup.export must not mutate disk or publish');
  assert.equal(stagedManifest.leftOut.includes(`paper/.staging-invoice-${issueSha}`), false);
  const stagedPdfEntry = stagedManifest.entries.find((entry) => entry.path === `paper/${issueSha}/file.pdf`);
  const stagedMetaEntry = stagedManifest.entries.find((entry) => entry.path === `paper/${issueSha}/file.json`);
  assert.ok(stagedPdfEntry && stagedMetaEntry);
  assert.equal(stagedPdfEntry.sha256, issueSha);

  // ZIP from staged state restores canonical paths and exact billing.json, and recovers without the renderer.
  const stagedZipResponse = await fetch(api.url + '/api/backup');
  assert.equal(stagedZipResponse.status, 200);
  const stagedZipBytes = Buffer.from(await stagedZipResponse.arrayBuffer());
  const issueRestored = join(root, 'restored-staged-issue');
  assert.deepEqual({ ...extract(stagedZipBytes, root, issueRestored), madeAt: stagedManifest.madeAt }, stagedManifest);
  assert.equal(digest(readFileSync(join(issueRestored, 'paper', issueSha, 'file.pdf'))), issueSha);
  const restoredMeta = readFileSync(join(issueRestored, 'paper', issueSha, 'file.json'));
  assert.equal(digest(restoredMeta), stagedMetaEntry.sha256);
  assert.equal(JSON.parse(restoredMeta.toString('utf8')).sha256, issueSha);
  assert.equal(JSON.parse(readFileSync(join(issueRestored, 'billing.json'), 'utf8')).invoices[invoiceId].issue.paperStaged, true);

  // Restore into fresh storage and block font/PDF rendering: canonical pair clears paperStaged and reprints exact PDF.
  const realReadFileSync = fs.readFileSync;
  const blockFonts = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof realReadFileSync>) => {
    if (String(args[0]).endsWith('.ttf')) throw new Error('Renderer font loading is blocked in restore proof');
    return realReadFileSync(...args);
  });
  syncBuiltinESMExports();
  try {
    const restoredApi = await start(t, issueRestored);
    catchUpStandalonePapers(billingStoreFor(restoredApi.store), (_id, error) => { throw error; });
    const clearedBilling = JSON.parse(readFileSync(join(issueRestored, 'billing.json'), 'utf8'));
    assert.equal(clearedBilling.invoices[invoiceId].issue.paperStaged, undefined);
    const reprinted = ok<{ sha256: string; bytesBase64: string }>((await restoredApi.post('paper.invoice', { invoiceId })).answer);
    assert.equal(reprinted.sha256, issueSha);
    assert.equal(digest(Buffer.from(reprinted.bytesBase64, 'base64')), issueSha);
  } finally {
    blockFonts.mock.restore();
    syncBuiltinESMExports();
  }

  // Same-length mutation of staged PDF after backupZip preflight aborts before central directory.
  const liveZip = backupZip(original, new Date(at));
  const stagedPdfPath = join(original, 'paper', `.staging-invoice-${issueSha}`, 'file.pdf');
  const origStagedPdf = readFileSync(stagedPdfPath);
  const mutatedStagedPdf = Buffer.from(origStagedPdf);
  mutatedStagedPdf[mutatedStagedPdf.length - 2] ^= 1;
  writeFileSync(stagedPdfPath, mutatedStagedPdf);
  const zipChunks: Buffer[] = [];
  assert.throws(() => { for (const chunk of liveZip.chunks()) zipChunks.push(chunk); },
    (error: Error & { code?: string }) => error.code === 'backup_changed');
  assert.equal(Buffer.concat(zipChunks).includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])), false);
  writeFileSync(stagedPdfPath, origStagedPdf);

  // Agent backup.read_entry succeeds across stage-to-final publication when bytes are unchanged.
  const prePublishRead = await api.post('backup.read_entry', { path: stagedPdfEntry.path, sha256: stagedPdfEntry.sha256 });
  assert.equal(prePublishRead.status, 200);
  // Publish to canonical, leaving paperStaged stale first to test stale marker after publication.
  renameSync(join(original, 'paper', `.staging-invoice-${issueSha}`), join(original, 'paper', issueSha));
  const acrossPublishRead = await api.post('backup.read_entry', { path: stagedPdfEntry.path, sha256: stagedPdfEntry.sha256 });
  assert.equal(acrossPublishRead.status, 200);
  assert.deepEqual(acrossPublishRead.answer, prePublishRead.answer);
  const staleMarkerManifest = ok<BackupManifest>((await api.post('backup.export')).answer);
  assert.equal(staleMarkerManifest.entries.filter((entry) => entry.path === stagedPdfEntry.path).length, 1);
  assert.equal(JSON.parse(readFileSync(join(original, 'billing.json'), 'utf8')).invoices[invoiceId].issue.paperStaged, true);

  // 3. Post-commit / pre-publication interruption on void: original canonical + void staged both archived at canonical paths.
  const blockVoidPublish = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.staging-invoice-')) throw new Error('Simulated crash before void publish');
    realRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    ok(api.call('billing.void_invoice', { invoiceId, baseRevision: 4, requestId: 'void-staged', reason: 'Synthetic void' }));
  } finally {
    blockVoidPublish.mock.restore();
    syncBuiltinESMExports();
  }
  const billingAfterVoid = JSON.parse(readFileSync(join(original, 'billing.json'), 'utf8'));
  const voidSha = billingAfterVoid.invoices[invoiceId].void.paper.sha256 as string;
  assert.equal(billingAfterVoid.invoices[invoiceId].void.paperStaged, true);
  assert.notEqual(voidSha, issueSha);
  const voidStagedSnapshot = files(original);

  const voidManifest = ok<BackupManifest>((await api.post('backup.export')).answer);
  for (const sha of [issueSha, voidSha]) {
    assert.ok(voidManifest.entries.some((entry) => entry.path === `paper/${sha}/file.pdf` && entry.sha256 === sha));
    assert.ok(voidManifest.entries.some((entry) => entry.path === `paper/${sha}/file.json`));
  }

  // Reassemble every entry via backup.read_entry into fresh storage and verify exact restore without renderer.
  for (const entry of voidManifest.entries) {
    const read = await api.post('backup.read_entry', { path: entry.path, sha256: entry.sha256 });
    assert.equal(read.status, 200, entry.path);
    const bytes = Buffer.from(ok<{ bytesBase64: string }>(read.answer).bytesBase64, 'base64');
    assert.equal(digest(bytes), entry.sha256, entry.path);
    mkdirSync(join(restored, entry.path, '..'), { recursive: true });
    writeFileSync(join(restored, entry.path), bytes);
  }
  const blockFontsVoid = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof realReadFileSync>) => {
    if (String(args[0]).endsWith('.ttf')) throw new Error('Renderer font loading is blocked in void restore proof');
    return realReadFileSync(...args);
  });
  syncBuiltinESMExports();
  try {
    const restoredVoidApi = await start(t, restored);
    catchUpStandalonePapers(billingStoreFor(restoredVoidApi.store), (_id, error) => { throw error; });
    assert.equal(JSON.parse(readFileSync(join(restored, 'billing.json'), 'utf8')).invoices[invoiceId].void.paperStaged, undefined);
    assert.equal(ok<{ sha256: string }>((await restoredVoidApi.post('paper.invoice', { invoiceId })).answer).sha256, voidSha);
    assert.equal(digest(readFileSync(join(restored, 'paper', issueSha, 'file.pdf'))), issueSha);
    assert.equal(JSON.parse(readFileSync(join(restored, 'paper', issueSha, 'file.json'), 'utf8')).sha256, issueSha);
    assert.ok(issuePreviewSha.length === 64);
  } finally {
    blockFontsVoid.mock.restore();
    syncBuiltinESMExports();
  }

  // 4. Corrupt or missing staged/canonical standalone papers refuse manifest, ZIP and CLI --out with 503 without mutating disk.
  const voidStagedPath = `paper/.staging-invoice-${voidSha}`;
  const cases: Array<[string, 'invoice' | 'void', string, () => void]> = [
    ['corrupt staged void PDF', 'void', voidSha, () => {
      const p = join(original, voidStagedPath, 'file.pdf');
      const b = readFileSync(p);
      b[b.length - 2] ^= 1;
      writeFileSync(p, b);
    }],
    ['missing staged void pair', 'void', voidSha, () => rmSync(join(original, voidStagedPath), { recursive: true })],
    ['corrupt canonical original PDF on voided invoice', 'invoice', issueSha, () => {
      const p = join(original, 'paper', issueSha, 'file.pdf');
      const b = readFileSync(p);
      b[b.length - 2] ^= 1;
      writeFileSync(p, b);
    }],
    ['standalone issue promising kept layout without paper ref', 'invoice', 'undefined', () => {
      const p = join(original, 'billing.json');
      const db = JSON.parse(readFileSync(p, 'utf8'));
      delete db.invoices[invoiceId].issue.paper;
      writeFileSync(p, JSON.stringify(db) + '\n');
    }],
  ];
  const cliOut = join(root, 'standalone-refused.zip');
  for (const [label, kind, expectedSha, corrupt] of cases) {
    corrupt();
    const damagedDisk = files(original);
    const exported = await api.post('backup.export');
    assert.equal(exported.status, 503, label);
    assert.ok(!exported.answer.ok && exported.answer.error.code === 'backup_incomplete_invoice_paper', label);
    assert.equal(exported.answer.error.details?.invoiceId, invoiceId, label);
    assert.equal(exported.answer.error.details?.paper, kind, label);
    if (expectedSha !== 'undefined') assert.equal(exported.answer.error.details?.sha256, expectedSha, label);
    const zipResp = await fetch(api.url + '/api/backup');
    assert.equal(zipResp.status, 503, label);
    assert.deepEqual(await zipResp.json(), {
      error: 'backup_incomplete_invoice_paper',
      code: 'backup_incomplete_invoice_paper',
      reason: exported.answer.error.message,
    }, label);
    await assert.rejects(
      exec(process.execPath, ['--experimental-strip-types', 'agent/projects.ts', 'backup.export', '--api', api.url, '--out', cliOut]),
      { code: 1, stderr: 'backup_incomplete_invoice_paper: ' + exported.answer.error.message + '\n' },
      label,
    );
    assert.equal(readdirSync(root).includes('standalone-refused.zip'), false, label);
    assert.deepEqual(files(original), damagedDisk, label);
    // Restore original snapshot for the next case.
    rmSync(original, { recursive: true });
    for (const [file, bytes] of voidStagedSnapshot) {
      mkdirSync(join(original, file, '..'), { recursive: true });
      writeFileSync(join(original, file), bytes);
    }
    assert.equal((await api.post('backup.export')).status, 200, label);
  }
});

test('draw invoice composite backup archives intermediate, staged issue and void bytes at canonical paths, refuses corruption, and restores without the renderer', async (t) => {
  const { root, original, restored } = housing(t);
  const api = await start(t, original);
  const issue = usedInstall(api);

  // 1. Two-store interruption: draws.json commits packet + prepared composite, before billing.json writes the invoice.
  const unblockLedger = blockBillingStage();
  const partial = await api.post('draws.issue_draw', issue);
  unblockLedger();
  assert.equal(partial.status, 503);
  assert.ok(!partial.answer.ok && partial.answer.error.code === 'draw_invoice_not_saved');

  const drawsMid = JSON.parse(readFileSync(join(original, 'draws.json'), 'utf8'));
  const drawIssue = drawsMid.jobs[jobId].book.draws.find((item: { drawId: string }) => item.drawId === drawId).issue;
  const drawInvoiceId = drawIssue.invoiceId as string;
  const packetSha = drawIssue.paper.sha256 as string;
  const compositeSha = drawIssue.preparedInvoice.invoicePaper.sha256 as string;
  assert.equal(drawIssue.preparedInvoice.invoiceLayout, 1);
  assert.notEqual(compositeSha, packetSha);
  assert.equal(fs.existsSync(join(original, 'paper', compositeSha)), false);
  assert.equal(fs.existsSync(join(original, 'paper', `.staging-invoice-${compositeSha}`, 'file.pdf')), true);
  assert.equal(JSON.parse(readFileSync(join(original, 'billing.json'), 'utf8')).invoices[drawInvoiceId], undefined);
  const midDiskBefore = files(original);

  // Backup during the intermediate two-store crash window archives BOTH packet and staged composite at canonical paths.
  const midManifest = ok<BackupManifest>((await api.post('backup.export')).answer);
  assert.deepEqual(files(original), midDiskBefore, 'intermediate backup.export must not mutate disk');
  assert.equal(midManifest.leftOut.includes(`paper/.staging-invoice-${compositeSha}`), false);
  for (const sha of [packetSha, compositeSha]) {
    assert.ok(midManifest.entries.some((entry) => entry.path === `paper/${sha}/file.pdf` && entry.sha256 === sha));
    assert.ok(midManifest.entries.some((entry) => entry.path === `paper/${sha}/file.json`));
  }

  // backup.read_entry resolves the intermediate staged composite at its canonical path before Billing writes.
  const midRead = await api.post('backup.read_entry', { path: `paper/${compositeSha}/file.pdf`, sha256: compositeSha });
  assert.equal(midRead.status, 200);
  assert.equal(digest(Buffer.from(ok<{ bytesBase64: string }>(midRead.answer).bytesBase64, 'base64')), compositeSha);

  // ZIP from the intermediate window restores canonical files and completes startup catch-up without the renderer.
  const midZipResponse = await fetch(api.url + '/api/backup');
  assert.equal(midZipResponse.status, 200);
  const midZipBytes = Buffer.from(await midZipResponse.arrayBuffer());
  const midRestored = join(root, 'restored-mid-draw');
  assert.deepEqual({ ...extract(midZipBytes, root, midRestored), madeAt: midManifest.madeAt }, midManifest);
  assert.equal(digest(readFileSync(join(midRestored, 'paper', compositeSha, 'file.pdf'))), compositeSha);
  const realReadFileSync = fs.readFileSync;
  const blockFontsMid = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof realReadFileSync>) => {
    if (String(args[0]).endsWith('.ttf')) throw new Error('Renderer font loading is blocked in Draw restore proof');
    return realReadFileSync(...args);
  });
  syncBuiltinESMExports();
  try {
    const restoredMidApi = await start(t, midRestored);
    const caught = catchUpDrawInvoices(billingStoreFor(restoredMidApi.store), drawsStoreFor(restoredMidApi.store), at);
    assert.deepEqual(caught.failed, []);
    assert.equal(caught.issued.some((item) => item.invoiceId === drawInvoiceId), true);
    catchUpInvoicePapers(billingStoreFor(restoredMidApi.store), (_id, error) => { throw error; });
    const restoredBilling = JSON.parse(readFileSync(join(midRestored, 'billing.json'), 'utf8'));
    assert.equal(restoredBilling.invoices[drawInvoiceId].issue.paper.sha256, compositeSha);
    assert.equal(restoredBilling.invoices[drawInvoiceId].issue.paperStaged, undefined);
    const readBack = ok<{ sha256: string; bytesBase64: string }>((await restoredMidApi.post('paper.invoice', { invoiceId: drawInvoiceId })).answer);
    assert.equal(readBack.sha256, compositeSha);
    assert.equal(digest(Buffer.from(readBack.bytesBase64, 'base64')), compositeSha);
  } finally {
    blockFontsMid.mock.restore();
    syncBuiltinESMExports();
  }

  // Missing or corrupt staged composite during the intermediate window refuses backup with 503 and mutates nothing.
  const stagedCompositePdf = join(original, 'paper', `.staging-invoice-${compositeSha}`, 'file.pdf');
  const origCompositeBytes = readFileSync(stagedCompositePdf);
  const damagedBytes = Buffer.from(origCompositeBytes);
  damagedBytes[damagedBytes.length - 2] ^= 1;
  writeFileSync(stagedCompositePdf, damagedBytes);
  const midDamagedDisk = files(original);
  const midRefused = await api.post('backup.export');
  assert.equal(midRefused.status, 503);
  assert.ok(!midRefused.answer.ok && midRefused.answer.error.code === 'backup_incomplete_invoice_paper');
  assert.deepEqual(midRefused.answer.error.details, { jobId, drawId, invoiceId: drawInvoiceId, paper: 'draw_invoice', sha256: compositeSha });
  assert.deepEqual(files(original), midDamagedDisk);
  writeFileSync(stagedCompositePdf, origCompositeBytes);

  // 2. Finish the Draw invoice, verify backup.read_entry works across stage-to-final rename, then interrupt void publish.
  const finished = await api.post('draws.finish_invoice', { jobId, drawId, invoiceId: drawInvoiceId });
  assert.equal(finished.status, 200);
  const afterPublishRead = await api.post('backup.read_entry', { path: `paper/${compositeSha}/file.pdf`, sha256: compositeSha });
  assert.equal(afterPublishRead.status, 200);
  assert.deepEqual(afterPublishRead.answer, midRead.answer);

  const realRename = fs.renameSync;
  const blockVoidPublish = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.staging-invoice-')) throw new Error('Simulated crash before Draw void composite publish');
    realRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const voided = await api.post('billing.void_invoice', {
      invoiceId: drawInvoiceId, baseRevision: 1, requestId: 'void-draw-staged', reason: 'Synthetic Draw void',
    });
    assert.equal(voided.status, 200);
  } finally {
    blockVoidPublish.mock.restore();
    syncBuiltinESMExports();
  }
  const billingVoided = JSON.parse(readFileSync(join(original, 'billing.json'), 'utf8'));
  const drawRec = billingVoided.invoices[drawInvoiceId];
  const voidPacketSha = drawRec.void.packetPaper.sha256 as string;
  const voidCompositeSha = drawRec.void.paper.sha256 as string;
  assert.equal(drawRec.void.paperStaged, true);
  assert.equal(new Set([packetSha, compositeSha, voidPacketSha, voidCompositeSha]).size, 4);

  // Same-length mutation of staged Draw void composite after backupZip preflight aborts before central directory.
  const voidStagedPdfPath = join(original, 'paper', `.staging-invoice-${voidCompositeSha}`, 'file.pdf');
  const origVoidComposite = readFileSync(voidStagedPdfPath);
  const liveZip = backupZip(original, new Date(at));
  const mutatedVoid = Buffer.from(origVoidComposite);
  mutatedVoid[mutatedVoid.length - 2] ^= 1;
  writeFileSync(voidStagedPdfPath, mutatedVoid);
  const zipChunks: Buffer[] = [];
  assert.throws(() => { for (const chunk of liveZip.chunks()) zipChunks.push(chunk); },
    (error: Error & { code?: string }) => error.code === 'backup_changed');
  assert.equal(Buffer.concat(zipChunks).includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])), false);
  writeFileSync(voidStagedPdfPath, origVoidComposite);

  // Reassemble all 4 Draw PDFs + stores via backup.read_entry and restore without the renderer.
  const voidManifest = ok<BackupManifest>((await api.post('backup.export')).answer);
  for (const sha of [packetSha, compositeSha, voidPacketSha, voidCompositeSha]) {
    assert.ok(voidManifest.entries.some((entry) => entry.path === `paper/${sha}/file.pdf` && entry.sha256 === sha));
    assert.ok(voidManifest.entries.some((entry) => entry.path === `paper/${sha}/file.json`));
  }
  for (const entry of voidManifest.entries) {
    const read = await api.post('backup.read_entry', { path: entry.path, sha256: entry.sha256 });
    assert.equal(read.status, 200, entry.path);
    const bytes = Buffer.from(ok<{ bytesBase64: string }>(read.answer).bytesBase64, 'base64');
    assert.equal(digest(bytes), entry.sha256, entry.path);
    mkdirSync(join(restored, entry.path, '..'), { recursive: true });
    writeFileSync(join(restored, entry.path), bytes);
  }
  const blockFontsVoid = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof realReadFileSync>) => {
    if (String(args[0]).endsWith('.ttf')) throw new Error('Renderer font loading is blocked in Draw void restore proof');
    return realReadFileSync(...args);
  });
  syncBuiltinESMExports();
  try {
    const restoredVoidApi = await start(t, restored);
    catchUpInvoicePapers(billingStoreFor(restoredVoidApi.store), (_id, error) => { throw error; });
    assert.equal(JSON.parse(readFileSync(join(restored, 'billing.json'), 'utf8')).invoices[drawInvoiceId].void.paperStaged, undefined);
    assert.equal(ok<{ sha256: string }>((await restoredVoidApi.post('paper.invoice', { invoiceId: drawInvoiceId })).answer).sha256, voidCompositeSha);
    assert.equal(ok<{ sha256: string }>((await restoredVoidApi.post('paper.draw', { jobId, drawId, invoiceId: drawInvoiceId })).answer).sha256, voidPacketSha);
    assert.equal(digest(readFileSync(join(restored, 'paper', compositeSha, 'file.pdf'))), compositeSha);
    assert.equal(digest(readFileSync(join(restored, 'paper', packetSha, 'file.pdf'))), packetSha);
  } finally {
    blockFontsVoid.mock.restore();
    syncBuiltinESMExports();
  }

  // 3. Legacy Draw invoice (packetPaper only, no issue.paper/invoiceLayout) and old pending preparedInvoice back up cleanly.
  const billingPath = join(original, 'billing.json');
  const db = JSON.parse(readFileSync(billingPath, 'utf8'));
  const legacyDraw = structuredClone(db.invoices[drawInvoiceId]);
  legacyDraw.invoiceId = 'inv-legacy-draw';
  legacyDraw.number = 'INV-0099';
  legacyDraw.sequence = 99;
  legacyDraw.status = 'issued';
  legacyDraw.void = null;
  delete legacyDraw.issue.paper;
  delete legacyDraw.issue.paperStaged;
  delete legacyDraw.issue.invoiceLayout;
  db.invoices['inv-legacy-draw'] = legacyDraw;
  writeFileSync(billingPath, JSON.stringify(db) + '\n');
  const drawsPath = join(original, 'draws.json');
  const drawsDb = JSON.parse(readFileSync(drawsPath, 'utf8'));
  const oldPending = structuredClone(drawsDb.jobs[jobId].book.draws.find((item: { drawId: string }) => item.drawId === drawId));
  oldPending.drawId = 'old-pending';
  oldPending.issue.invoiceId = 'inv-old-pending-not-in-billing';
  delete oldPending.issue.preparedInvoice.invoicePaper;
  delete oldPending.issue.preparedInvoice.invoiceLayout;
  drawsDb.jobs[jobId].book.draws.push(oldPending);
  writeFileSync(drawsPath, JSON.stringify(drawsDb) + '\n');
  assert.equal((await api.post('backup.export')).status, 200);
});

test('backup preserves kept contract PDF + preview, restores without the renderer, and refuses corrupted or mismatched contract custody', async (t) => {
  const { root, original, restored } = housing(t);
  const api = await start(t, original);
  ok(api.call('billing.update_settings', { baseRevision: 1, requestId: 'biz-contract', business: syntheticContractBusiness }));
  ok(api.call('documents.load_wording', {
    baseRevision: 1,
    requestId: 'wording-contract',
    pack: {
      schema: 'wording-pack/v1',
      source: 'Synthetic legal pack',
      sample: false,
      papers: {
        'contract.terms': { body: syntheticContractWording.terms.body },
        'contract.defect_notice': {
          title: syntheticContractWording.defectNotice.title,
          citation: syntheticContractWording.defectNotice.citation,
          body: syntheticContractWording.defectNotice.body,
        },
        'contract.customer_notice': {
          title: syntheticContractWording.customerNotice.title,
          citation: syntheticContractWording.customerNotice.citation,
          body: syntheticContractWording.customerNotice.body,
          note: syntheticContractWording.customerNotice.note,
        },
      },
    },
  }));
  loadSyntheticNoticeForm(api.call);
  ok(api.call('job.create', { jobId, customerName: 'Synthetic Contract Owner', siteLabel: '100 Backup Cedar Ln' }));
  let rev = ok<{ revision: number }>(api.call('estimate.start', { jobId, baseRevision: 1, requestId: 'est-start' })).revision;
  rev = ok<{ revision: number }>(api.call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'est-tax', taxRateBps: 825 })).revision;
  const est = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(api.call('estimate.read', { jobId }));
  for (const [i, row] of est.rows.filter((r): r is { kind: 'line'; lineId: string } => r.kind === 'line' && typeof r.lineId === 'string').entries()) {
    rev = ok<{ revision: number }>(api.call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q-${i}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  ok(api.call('estimate.accept', { jobId, requestId: 'accept-contract', pricing: 'fixed_price', contingencyCents: 0 }));
  const lock = ok<{ acceptedRevision: number; packet: { digest: string } }>(api.call('estimate.lock_status', { jobId }));
  const bookRev = ok<{ revision: number }>(api.call('draws.get_book', { jobId })).revision;

  const keptWrite = ok<{
    data: { paper: { sha256: string; previewSha256: string }; proposalSha256: string; projectName: string };
  }>(api.call('contract.keep_paper', {
    jobId,
    baseRevision: bookRev,
    requestId: 'keep-contract-1',
    estimateRevision: lock.acceptedRevision,
    packetDigest: lock.packet.digest,
    projectName: 'Backup Cedar Addition',
  }));
  const contractSha = keptWrite.data.paper.sha256;
  const proposalSha = keptWrite.data.proposalSha256;
  assert.notEqual(contractSha, proposalSha);

  const before = files(original);
  const manifest = ok<BackupManifest>((await api.post('backup.export')).answer);
  for (const sha of [proposalSha, contractSha]) {
    assert.ok(manifest.entries.some((entry) => entry.path === `paper/${sha}/file.pdf` && entry.sha256 === sha));
    assert.ok(manifest.entries.some((entry) => entry.path === `paper/${sha}/file.json`));
  }

  // Restore ZIP into a fresh directory and block .ttf font reads to prove kept reads never re-render.
  const zipRes = await fetch(api.url + '/api/backup');
  assert.equal(zipRes.status, 200);
  assert.deepEqual({ ...extract(Buffer.from(await zipRes.arrayBuffer()), root, restored), madeAt: manifest.madeAt }, manifest);
  const realReadFileSync = fs.readFileSync;
  const blockFonts = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof realReadFileSync>) => {
    if (String(args[0]).endsWith('.ttf')) throw new Error('Renderer font loading blocked in contract restore proof');
    return realReadFileSync(...args);
  });
  syncBuiltinESMExports();
  try {
    const recovery = await start(t, restored);
    const origPdf = await api.post('paper.contract', { jobId });
    const restoredPdf = await recovery.post('paper.contract', { jobId });
    assert.equal(restoredPdf.status, 200);
    assert.deepEqual(restoredPdf.answer, origPdf.answer);
    const origPreview = await api.post('paper.contract', { jobId, preview: true });
    const restoredPreview = await recovery.post('paper.contract', { jobId, preview: true });
    assert.equal(restoredPreview.status, 200);
    assert.deepEqual(restoredPreview.answer, origPreview.answer);
  } finally {
    blockFonts.mock.restore();
    syncBuiltinESMExports();
  }

  // Every custody damage case refuses backup.export (503) without mutating disk.
  const damageCases: Array<[string, () => void]> = [
    ['missing kept contract PDF', () => rmSync(join(original, 'paper', contractSha, 'file.pdf'))],
    ['1-bit corrupted contract PDF', () => {
      const p = join(original, 'paper', contractSha, 'file.pdf');
      const b = readFileSync(p);
      b[b.length - 2] ^= 1;
      writeFileSync(p, b);
    }],
    ['tampered contract preview JSON', () => {
      const p = join(original, 'paper', contractSha, 'file.json');
      const m = JSON.parse(readFileSync(p, 'utf8'));
      m.preview.subject = 'Tampered Subject';
      writeFileSync(p, JSON.stringify(m) + '\n');
    }],
    ['wrong layout identity (plain contract-packet instead of contract-composed)', () => {
      const p = join(original, 'paper', contractSha, 'file.json');
      const m = JSON.parse(readFileSync(p, 'utf8'));
      m.layout = { name: 'contract-packet', version: 1 };
      writeFileSync(p, JSON.stringify(m) + '\n');
    }],
    ['contractPaper pointing to proposal PDF instead of contract-composed PDF', () => {
      const p = join(original, 'draws.json');
      const db = JSON.parse(readFileSync(p, 'utf8'));
      db.jobs[jobId].book.acceptedPackets[0].contractPaper = db.jobs[jobId].book.acceptedPackets[0].proposalPaper;
      writeFileSync(p, JSON.stringify(db) + '\n');
    }],
    ['contractProposalPaper mismatching accepted proposalPaper', () => {
      const p = join(original, 'draws.json');
      const db = JSON.parse(readFileSync(p, 'utf8'));
      db.jobs[jobId].book.acceptedPackets[0].contractProposalPaper.sha256 = 'f'.repeat(64);
      writeFileSync(p, JSON.stringify(db) + '\n');
    }],
    ['contractLayout present without contractPaper reference', () => {
      const p = join(original, 'draws.json');
      const db = JSON.parse(readFileSync(p, 'utf8'));
      delete db.jobs[jobId].book.acceptedPackets[0].contractPaper;
      writeFileSync(p, JSON.stringify(db) + '\n');
    }],
  ];

  for (const [label, mutate] of damageCases) {
    mutate();
    const damagedDisk = files(original);
    const refused = await api.post('backup.export');
    assert.equal(refused.status, 503, label);
    assert.ok(!refused.answer.ok, label);
    assert.equal(refused.answer.error.code, 'backup_incomplete_invoice_paper', label);
    assert.equal(refused.answer.error.details?.paper, 'contract', label);
    assert.deepEqual(files(original), damagedDisk, `refused backup must not mutate disk (${label})`);

    rmSync(original, { recursive: true });
    for (const [rel, bytes] of before) {
      mkdirSync(join(original, rel, '..'), { recursive: true });
      writeFileSync(join(original, rel), bytes);
    }
    assert.equal((await api.post('backup.export')).status, 200, `clean restore after ${label}`);
  }
});
